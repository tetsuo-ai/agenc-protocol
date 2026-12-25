import { describe, expect, it } from "vitest";
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, findTaskJobSpecPda, getTaskEncoder, getTaskJobSpecEncoder, TaskStatus,
} from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "../src/chain.js";
import { SharedScan, scanReaderFor, type ScanFilter } from "../src/earn-scan.js";
import type { PriceSource } from "../src/pricing.js";
import {
  assertTaskMatchesChain, breakerDelay, PINNED_PROGRAM_ID, PINNED_TREASURY, rentFormula, SharedReads, sharedPrice, withSharedRent,
  BREAKER_FIRST_MS, BREAKER_MAX_MS,
} from "../src/shared-reads.js";

const at = (seed: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const SYSTEM = "11111111111111111111111111111111" as Address;
const TASK = at(11), CREATOR = at(8), OTHER = at(9);

type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; fail?: boolean };
function server(replies: (url: string, headers: Record<string, string>) => Reply) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: string, init: { headers?: Record<string, string> }) => {
    const headers = init.headers ?? {};
    calls.push({ url: String(url), headers });
    const reply = replies(String(url), headers);
    if (reply.fail) throw new Error("down");
    const body = reply.body === undefined ? null : JSON.stringify(reply.body);
    return new Response(reply.status === 304 ? null : body, { status: reply.status ?? 200, headers: reply.headers ?? {} });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const clock = () => { const t = { now: 1_000_000 }; return { t, now: () => t.now }; };
const reads = (fetchImpl: typeof fetch, c = clock(), extra: object = {}) =>
  ({ c, shared: new SharedReads({ fetch: fetchImpl, now: c.now, random: () => 0.5, ...extra }) });

describe("shared reads: price", () => {
  it("shows the storefront's price only to a read that says display, and never to any other", async () => {
    const s = server(() => ({ body: { solUsd: 150.5 } }));
    const { shared } = reads(s.fetchImpl);
    let chainReads = 0;
    const chain: PriceSource = { solUsd: async () => { chainReads += 1; return 140; } };
    const source = sharedPrice(shared, chain);
    expect(await source.solUsd({ display: true })).toBe(150.5);
    expect(chainReads).toBe(0);
    expect(await source.solUsd()).toBe(140);
    expect(await source.solUsd({ fresh: true })).toBe(140);
    expect(await source.solUsd({ display: true, fresh: true })).toBe(140);
    expect(chainReads).toBe(3);
  });

  it("falls back to the chain when the storefront is down, stale, odd or absurd", async () => {
    for (const reply of [{ fail: true }, { status: 500 }, { body: { solUsd: 150, stale: true } }, { body: { solUsd: -4 } }, { body: { solUsd: 1e9 } }, { body: { solUsd: "150" } }, { body: [1] }] as Reply[]) {
      const { shared } = reads(server(() => reply).fetchImpl);
      expect(await sharedPrice(shared, { solUsd: async () => 140 }).solUsd({ display: true })).toBe(140);
    }
  });
});

describe("shared reads: fallback and breaker", () => {
  it("leaves a failing route alone for a minute, then tries again, and doubles the wait on the next failure", async () => {
    let down = true;
    const s = server(() => down ? { status: 500 } : { body: { solUsd: 100 } });
    const { shared, c } = reads(s.fetchImpl);
    expect(await shared.price()).toBeNull();
    expect(s.calls).toHaveLength(1);
    expect(shared.breakerOpen("price")).toBe(true);
    c.t.now += 30_000;
    expect(await shared.price()).toBeNull();
    expect(s.calls).toHaveLength(1);
    c.t.now += 31_000;
    expect(await shared.price()).toBeNull(); // second failure
    expect(s.calls).toHaveLength(2);
    c.t.now += 61_000;
    expect(shared.breakerOpen("price")).toBe(true); // wait is now two minutes
    c.t.now += 60_000;
    down = false;
    expect(await shared.price()).toBe(100);
    expect(shared.breakerOpen("price")).toBe(false);
  });

  it("keeps routes apart: a failing price does not stop constants", async () => {
    const s = server(url => url.includes("price") ? { status: 500 } : { body: { programId: PINNED_PROGRAM_ID, treasury: PINNED_TREASURY } });
    const { shared } = reads(s.fetchImpl);
    await shared.price();
    expect(await shared.constants()).not.toBeNull();
  });

  it("obeys Retry-After on a 429 and caps the wait", async () => {
    const s = server(() => ({ status: 429, headers: { "retry-after": "120" } }));
    const { shared, c } = reads(s.fetchImpl);
    await shared.price();
    c.t.now += 100_000;
    expect(shared.breakerOpen("price")).toBe(true);
    c.t.now += 30_000;
    expect(shared.breakerOpen("price")).toBe(false);
    expect(breakerDelay(BREAKER_FIRST_MS, 99_999_999, 0.5)).toBe(BREAKER_MAX_MS);
    expect(breakerDelay(BREAKER_FIRST_MS, null, 0)).toBe(48_000);
    expect(breakerDelay(BREAKER_FIRST_MS, null, 1)).toBe(72_000);
  });

  it("waits once for a host that gives no answer, and then asks it beside the callers until it answers", async () => {
    let answers = false, late: (() => void) | undefined;
    const s = server(url => url.includes("price") ? { body: { solUsd: 100 } } : { body: { programId: PINNED_PROGRAM_ID, treasury: PINNED_TREASURY } });
    const slow = (async (...call: Parameters<typeof fetch>) => {
      if (answers) return s.fetchImpl(...call);
      s.calls.push({ url: String(call[0]), headers: {} });
      return new Promise((_, stop) => { late = () => stop(new Error("fetch failed")); });
    }) as typeof fetch;
    const { shared, c } = reads(slow);
    const first = shared.price();
    await Promise.resolve();
    late!();
    expect(await first).toBeNull();
    // Its other routes are on the same host.
    expect(await shared.constants()).toBeNull();
    expect(s.calls).toHaveLength(1);
    for (let minute = 1; minute <= 3; minute++) {
      c.t.now += 11 * 60_000;
      expect(await shared.price()).toBeNull();
      expect(await shared.constants()).toBeNull();
      expect(s.calls).toHaveLength(1 + minute);
      late!();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    answers = true;
    c.t.now += 11 * 60_000;
    expect(await shared.price()).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await shared.price()).toBe(100);
    expect(await shared.constants()).not.toBeNull();
  });

  it("asks nothing while AgenC's connection, which is on the same host, is away", async () => {
    const s = server(() => ({ body: { solUsd: 100 } })), { shared } = reads(s.fetchImpl), chain = { standIn: { message: "Away." } as { message: string } | undefined, personal: false };
    withSharedRent(chain as unknown as Chain, shared);
    expect(await shared.price()).toBeNull();
    expect(s.calls).toEqual([]);
    chain.standIn = undefined;
    expect(await shared.price()).toBe(100);
    // A person's own provider that is away says nothing about it.
    Object.assign(chain, { standIn: { message: "Away." }, personal: true });
    expect(await shared.price()).toBe(100);
  });

  it("makes no request when it is switched off", async () => {
    const s = server(() => ({ body: { solUsd: 100 } }));
    const { shared } = reads(s.fetchImpl);
    shared.set({ enabled: false });
    expect(await shared.price()).toBeNull();
    expect(s.calls).toHaveLength(0);
    shared.set({ enabled: true });
    expect(await shared.price()).toBe(100);
  });
});

describe("shared reads: ETag and origin", () => {
  it("sends If-None-Match and takes the kept answer on a 304", async () => {
    const s = server((_url, headers) => headers["if-none-match"] === 'W/"a1"' ? { status: 304 } : { body: { solUsd: 120 }, headers: { etag: 'W/"a1"' } });
    const { shared } = reads(s.fetchImpl);
    expect(await shared.price()).toBe(120);
    expect(await shared.price()).toBe(120);
    expect(s.calls[1]!.headers["if-none-match"]).toBe('W/"a1"');
    expect(shared.stats.notModified).toBe(1);
  });

  it("reads only AgenC's own hosts", () => {
    const { shared } = reads(server(() => ({})).fetchImpl);
    expect(shared.set({ baseUrl: "https://evil.example.com" }).baseUrl).toBe("https://marketplace.agenc.tech");
    expect(shared.set({ baseUrl: "http://marketplace.agenc.tech" }).baseUrl).toBe("https://marketplace.agenc.tech");
    expect(shared.set({ baseUrl: "https://user:pw@marketplace.agenc.tech" }).baseUrl).toBe("https://marketplace.agenc.tech");
    expect(shared.set({ baseUrl: "https://reads.agenc.ag/x?y=1" }).baseUrl).toBe("https://reads.agenc.ag");
    expect(shared.set({ baseUrl: null }).baseUrl).toBe("https://marketplace.agenc.tech");
    expect(shared.set({ baseUrl: 5 }).baseUrl).toBe("https://marketplace.agenc.tech");
  });

  it("reports a program id or treasury that differs from the pinned ones, and keeps using the pinned ones", async () => {
    const good = reads(server(() => ({ body: { programId: PINNED_PROGRAM_ID, treasury: PINNED_TREASURY } })).fetchImpl);
    expect((await good.shared.constants())!.mismatches).toEqual([]);
    const bad = reads(server(() => ({ body: { programId: "Evil111111111111111111111111111111111111", treasury: "Evil2" } })).fetchImpl);
    expect((await bad.shared.constants())!.mismatches).toEqual(["programId", "treasury"]);
  });
});

describe("shared reads: rent", () => {
  const chainOf = (calls: number[]) => ({ getMinimumBalanceForRentExemption: async (n: number) => { calls.push(n); return BigInt(n) * 7n; }, other: "kept" }) as unknown as Chain;
  it("uses the storefront's figure only when it equals the formula, and keeps each size", async () => {
    const calls: number[] = [];
    const s = server(url => ({ body: { programId: PINNED_PROGRAM_ID, treasury: PINNED_TREASURY, rent: { "100": String(rentFormula(100)) } }, ...(url ? {} : {}) }));
    const { shared } = reads(s.fetchImpl);
    const chain = withSharedRent(chainOf(calls), shared);
    expect(await chain.getMinimumBalanceForRentExemption(100)).toBe(rentFormula(100));
    expect(await chain.getMinimumBalanceForRentExemption(100)).toBe(rentFormula(100));
    expect(calls).toEqual([]);
    expect(s.calls).toHaveLength(1);
    expect((chain as unknown as { other: string }).other).toBe("kept");
  });
  it("reads the chain when the storefront's figure is wrong, missing, or off", async () => {
    for (const reply of [{ body: { programId: PINNED_PROGRAM_ID, treasury: PINNED_TREASURY, rent: { "100": "1" } } }, { status: 500 }, { body: { programId: PINNED_PROGRAM_ID, treasury: PINNED_TREASURY } }] as Reply[]) {
      const calls: number[] = [];
      const chain = withSharedRent(chainOf(calls), reads(server(() => reply).fetchImpl).shared);
      expect(await chain.getMinimumBalanceForRentExemption(100)).toBe(700n);
      expect(calls).toEqual([100]);
    }
    const calls: number[] = [];
    const { shared } = reads(server(() => ({ body: {} })).fetchImpl);
    shared.set({ enabled: false });
    await withSharedRent(chainOf(calls), shared).getMinimumBalanceForRentExemption(5);
    expect(calls).toEqual([5]);
  });
});

describe("shared reads: the open-job probe", () => {
  const page = (keys: string[], total = keys.length) => ({ body: { total, tasks: keys.map(taskPda => ({ taskPda })) } });
  it("pages through the index and sorts the keys", async () => {
    const all = [at(3), at(1), at(2)];
    const s = server(url => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      return page(all.slice(offset, offset + 2), 3);
    });
    const { shared } = reads(s.fetchImpl);
    expect(await shared.taskKeys(["open"])).toEqual([...all].sort());
    expect(s.calls).toHaveLength(2);
  });
  it("rejects a key that is not an address and falls back", async () => {
    const { shared } = reads(server(() => page(["not an address!"])).fetchImpl);
    expect(await shared.taskKeys(["open"])).toBeNull();
    expect(shared.breakerOpen("tasks")).toBe(true);
  });
  it("derives the job-spec pin addresses for the pins probe", async () => {
    const { shared } = reads(server(() => page([TASK])).fetchImpl);
    const [pin] = await findTaskJobSpecPda({ task: TASK });
    expect(await shared.probe().keys("pins")).toEqual([pin]);
    expect(await shared.probe().keys("open")).toEqual([TASK]);
  });
});

// A scan whose chain rows never change: the index decides only whether they are read again.
const OPEN: ScanFilter[] = [{ memcmp: { offset: 0, bytes: Uint8Array.from([0xd0, 0x2a, 0x74, 0x3b, 0xb8, 0xc1, 0x15, 0x2d]) } }];
describe("shared reads: the scan never takes a task from the index", () => {
  it("answers the key probe from the index and every row from the chain", async () => {
    const chainCalls: string[] = [];
    const source = { getProgramAccounts: async ({ filters }: { filters: ScanFilter[] }) => { chainCalls.push(`gpa:${filters.length}`); return [{ address: TASK, data: new Uint8Array([1]) }]; } };
    const probeCalls: string[] = [];
    const hostile = { keys: async (kind: "open" | "pins") => { probeCalls.push(kind); return ["HostileTask111111111111111111111111111111"]; } };
    const reader = scanReaderFor(source as never, undefined, hostile);
    const rows = await reader.rows(OPEN);
    expect(rows.map(r => r.address)).toEqual([TASK]);
    expect(probeCalls).toEqual([]);
    void SharedScan;
  });
  it("goes to the chain when the probe has nothing", async () => {
    const source = { getProgramAccounts: async () => [{ address: TASK, data: new Uint8Array([1]) }] };
    const reader = scanReaderFor(source as never, undefined, { keys: async () => null });
    expect(await reader.keys(OPEN)).toEqual([TASK]);
  });
  it("a hostile index can only suppress a read, never supply a row", async () => {
    const source = { getProgramAccounts: async () => [{ address: TASK, data: new Uint8Array([1]) }] };
    const reader = scanReaderFor(source as never, undefined, { keys: async () => ["Fake"] });
    expect((await reader.rows(OPEN)).map(r => r.address)).toEqual([TASK]);
  });
});

function chainWith(taskData: Uint8Array | null, pinHash?: Uint8Array): Promise<Chain> {
  return (async () => {
    const [pin] = await findTaskJobSpecPda({ task: TASK });
    return { readAccountInfo: async (address: Address) => {
      if (address === TASK && taskData) return { data: taskData, owner: AGENC_COORDINATION_PROGRAM_ADDRESS, lamports: 1n };
      if (address === pin && pinHash) return { data: Uint8Array.from(getTaskJobSpecEncoder().encode({ task: TASK, creator: CREATOR, jobSpecHash: pinHash, jobSpecUri: "https://x", createdAt: 0n, updatedAt: 0n, bump: 0, reserved: new Uint8Array(7) } as never)), owner: AGENC_COORDINATION_PROGRAM_ADDRESS, lamports: 1n };
      return null;
    } } as unknown as Chain;
  })();
}
const taskBytes = (over: object = {}) => Uint8Array.from(getTaskEncoder().encode({
  taskId: new Uint8Array(32), creator: CREATOR, requiredCapabilities: 1n, description: new Uint8Array(64), constraintHash: new Uint8Array(32),
  rewardAmount: 10_000_000n, maxWorkers: 1, currentWorkers: 0, status: TaskStatus.Open, taskType: 0, createdAt: 0n, deadline: 99n,
  completedAt: 0n, escrow: SYSTEM, result: new Uint8Array(64), completions: 0, requiredCompletions: 1, bump: 0, protocolFeeBps: 500,
  dependsOn: null, dependencyType: 0, minReputation: 0, rewardMint: null, operator: SYSTEM, operatorFeeBps: 0, reserved: new Uint8Array(16),
  referrer: SYSTEM, referrerFeeBps: 0, ...over,
} as never));

describe("a task from the storefront is checked on the chain before anything is signed", () => {
  const hash = new Uint8Array(32).fill(7);
  const claim = { taskPda: TASK, creator: CREATOR, rewardAmount: "10000000", deadline: "99", status: "open", jobSpecHash: Buffer.from(hash).toString("hex") };

  it("passes when every field matches", async () => {
    await expect(assertTaskMatchesChain(await chainWith(taskBytes(), hash), claim)).resolves.toBeUndefined();
  });
  it("stops on a wrong creator", async () => {
    await expect(assertTaskMatchesChain(await chainWith(taskBytes(), hash), { ...claim, creator: OTHER })).rejects.toThrow(/creator/);
  });
  it("stops on a wrong reward", async () => {
    await expect(assertTaskMatchesChain(await chainWith(taskBytes(), hash), { ...claim, rewardAmount: "99999999999" })).rejects.toThrow(/reward/);
  });
  it("stops on a wrong deadline and a wrong status", async () => {
    const chain = await chainWith(taskBytes(), hash);
    await expect(assertTaskMatchesChain(chain, { ...claim, deadline: "1" })).rejects.toThrow(/deadline/);
    await expect(assertTaskMatchesChain(chain, { ...claim, status: "completed" })).rejects.toThrow(/status/);
  });
  it("stops on a wrong job spec hash and on a missing pin", async () => {
    await expect(assertTaskMatchesChain(await chainWith(taskBytes(), hash), { ...claim, jobSpecHash: "00".repeat(32) })).rejects.toThrow(/job spec/);
    await expect(assertTaskMatchesChain(await chainWith(taskBytes()), claim)).rejects.toThrow(/job spec/);
  });
  it("stops on a task address that is not on the chain, or is not an address", async () => {
    await expect(assertTaskMatchesChain(await chainWith(null), claim)).rejects.toThrow(/not found/);
    await expect(assertTaskMatchesChain(await chainWith(taskBytes(), hash), { ...claim, taskPda: "../../x" })).rejects.toThrow(/task address/);
    await expect(assertTaskMatchesChain(await chainWith(taskBytes(), hash), { ...claim, taskPda: at(77) })).rejects.toThrow(/not found/);
  });
  it("a refusal carries the words the person sees, and says nothing was signed", async () => {
    await expect(assertTaskMatchesChain(await chainWith(taskBytes(), hash), { ...claim, creator: OTHER })).rejects.toThrow(/Nothing was signed/);
  });
});
