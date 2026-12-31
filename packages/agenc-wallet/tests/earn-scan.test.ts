import { getAddressDecoder, type Address } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, findTaskJobSpecPda, TASK_DISCRIMINATOR, TASK_JOB_SPEC_DISCRIMINATOR, TASK_JOB_SPEC_TASK_OFFSET, TASK_STATUS_OFFSET, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { describe, expect, it } from "vitest";
import { SharedScan, base58, classifyScan, scanReaderFor, type HirePickup, type ScanFilter, type ScanReader, type ScanRow, type ScanStand } from "../src/earn-scan.js";
import { createRpcChain } from "../src/chain.js";
import { RPC_UNITS } from "../src/rpc-limit.js";
import { TASK_DESCRIPTION_OFFSET } from "../src/records.js";

const task = (status: number): ScanFilter[] => [
  { memcmp: { offset: 0, bytes: Uint8Array.from(TASK_DISCRIMINATOR) } },
  { memcmp: { offset: TASK_STATUS_OFFSET, bytes: Uint8Array.of(status) } },
];
const pins: ScanFilter[] = [{ memcmp: { offset: 0, bytes: Uint8Array.from(TASK_JOB_SPEC_DISCRIMINATOR) } }];
const row = (address: string): ScanRow => ({ address, data: new Uint8Array([1]) });

/** A chain with Open tasks and pins that a test changes; counts every read and the units they cost. */
function fakeChain() {
  const state = { open: ["a", "b"], inProgress: [] as string[], pending: [] as string[], pins: ["a"] };
  const calls: string[] = [];
  const reader: ScanReader = {
    async rows(filters) {
      const kind = classifyScan(filters)!;
      calls.push(`rows:${kind}`);
      return state[kind === "pins" ? "pins" : kind].map(row);
    },
    async keys(filters) {
      const kind = classifyScan(filters)!;
      calls.push(`keys:${kind}`);
      return [...state[kind === "pins" ? "pins" : kind]];
    },
  };
  const units = () => calls.reduce((sum, call) => sum + 5, 0);
  return { state, calls, reader, units };
}

/** One sweep as the watcher makes it. */
async function sweep(source: { getProgramAccounts(o: { filters: ScanFilter[] }): Promise<ScanRow[]> }) {
  const open = await source.getProgramAccounts({ filters: task(TaskStatus.Open) });
  const progress = await source.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
  const pending = await source.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
  const pinned = await source.getProgramAccounts({ filters: pins });
  return { open: open.map(r => r.address), progress, pending, pinned: pinned.map(r => r.address) };
}

const stand = (over: Partial<Record<keyof ScanStand, boolean>> = {}): ScanStand => ({
  looking: () => over.looking ?? true, automatic: () => over.automatic ?? true, urgent: () => over.urgent ?? false,
});
const MIN = 60_000;

/** Same kit RPC and account decoders the wallet uses, with a tiny program. */
async function rpcScan(indexed = false) {
  const rows = new Map<Address, Buffer>();
  const calls: string[] = [];
  const tasks: Address[] = [], specs: Address[] = [];
  const next = { short: false, hold: false, frozen: false, wrongOwner: false, noContext: false, refuse: false, now: 0 };
  for (const [i, status] of [TaskStatus.Open, TaskStatus.InProgress, TaskStatus.PendingValidation, TaskStatus.Completed].entries()) {
    const bytes = Buffer.alloc(32, i + 1);
    const task = getAddressDecoder().decode(bytes);
    const [spec] = await findTaskJobSpecPda({ task });
    tasks.push(task);
    specs.push(spec);
    const data = Buffer.alloc(TASK_STATUS_OFFSET + 1);
    data.set(TASK_DISCRIMINATOR);
    data[TASK_STATUS_OFFSET] = status;
    rows.set(task, data);
    rows.set(spec, Buffer.from([...TASK_JOB_SPEC_DISCRIMINATOR, ...bytes]));
  }
  const account = (data: Buffer) => ({ data: [data.toString("base64"), "base64"], lamports: 2,
    owner: next.wrongOwner ? tasks[0] : AGENC_COORDINATION_PROGRAM_ADDRESS, executable: false });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const { method, params, id } = payload as { method: string; params: [Address[], {
        filters: { memcmp: { offset: number; bytes: string } }[]; withContext?: boolean;
        dataSlice?: { offset: number; length: number }; minContextSlot?: number;
      }]; id: string };
      calls.push(method);
      const [keys, options] = params;
      const context = { slot: 77 };
      let result: unknown;
      if (method === "getProgramAccounts") {
        if (next.refuse && options.withContext)
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Unsupported scan" } } as never;
        const slice = options.dataSlice;
        const value = [...rows].filter(([, data]) => options.filters.every(({ memcmp: m }) => {
          const bytes = Buffer.from(m.bytes, "base64");
          return data.subarray(Number(m.offset), Number(m.offset) + bytes.length).equals(bytes);
        })).map(([pubkey, data]) => ({ pubkey, account: account(slice ?
          data.subarray(Number(slice.offset), Number(slice.offset) + Number(slice.length)) : data) }));
        result = options.withContext && !next.noContext ? { context, value } : value;
        if (next.hold) next.frozen = true;
      } else {
        expect(method).toBe("getMultipleAccounts");
        expect(Number(options.minContextSlot)).toBe(77);
        expect(keys).toHaveLength(6);
        const value = keys.map(key => rows.has(key) ? account(rows.get(key)!) : null);
        result = { context, value: next.short ? value.slice(1) : value };
      }
      return { jsonrpc: "2.0", id, result } as never;
    } });
  const reader = scanReaderFor(chain.gpa, undefined,
    indexed ? { keys: async kind => kind === "pins" ? specs.slice(0, 3) : tasks.slice(0, 1) } : undefined,
    (keys, slot) => chain.readRawAccounts(keys as Address[], slot));
  const scan = new SharedScan({ reader, now: () => next.now });
  const source = (looking: boolean, pickup?: HirePickup) => scan.sourceFor({ ...stand({ looking }), held: () => next.frozen },
    chain.gpa, pickup) as unknown as Parameters<typeof sweep>[0];
  return { calls, rows, tasks, specs, reader, source, next };
}

describe("Earns on the wallet RPC", () => {
  it.each([
    { looking: true, indexed: false, ceiling: 2016 },
    { looking: false, indexed: false, ceiling: 1008 },
    { looking: true, indexed: true, ceiling: 672 },
    { looking: false, indexed: true, ceiling: 336 },
  ])("caps a day of five-minute idle sweeps at $ceiling units (looking=$looking, index=$indexed)", async ({ looking, indexed, ceiling }) => {
    const { source, calls, next } = await rpcScan(indexed);
    const s = source(looking);
    for (; next.now < 24 * 60 * MIN; next.now += 5 * MIN) await sweep(s);
    expect(calls.reduce((n, method) => n + RPC_UNITS[method]!, 0)).toBeLessThanOrEqual(ceiling);
  });

  it("uses a fresh status and pin batch for the hire even during a shared sweep", async () => {
    const { source, calls, rows, tasks, specs } = await rpcScan(true);
    await sweep(source(false));
    calls.length = 0;
    rows.delete(specs[0]!);
    const open = rows.get(tasks[0]!)!;
    open.fill(7, TASK_DESCRIPTION_OFFSET, TASK_DESCRIPTION_OFFSET + 64);
    const noticed = new Set<string>();
    let rechecks = 0;
    const pickup = { tasks: noticed, listingHashes: new Set(["07".repeat(32)]), missingPin: () => { ++rechecks; } };
    expect((await sweep(source(false, pickup))).pinned).toEqual(specs.slice(1, 3));
    expect(calls).toEqual(["getProgramAccounts", "getMultipleAccounts"]);
    expect([...noticed]).toEqual([tasks[0]]);
    expect(rechecks).toBe(1);
  });

  it("reads just live tasks and their pins, catches a changed pin next sweep, and rejects incomplete answers", async () => {
    const { source, calls, next, tasks, specs, rows, reader } = await rpcScan();
    const s = source(true);
    const first = await sweep(s);
    expect(first).toMatchObject({ open: [tasks[0]], progress: [{ address: tasks[1] }],
      pending: [{ address: tasks[2] }], pinned: specs.slice(0, 3) });
    expect(calls).toEqual(["getProgramAccounts", "getMultipleAccounts"]);
    rows.delete(specs[1]!);
    next.now += MIN;
    expect((await sweep(s)).pinned).toEqual([specs[0], specs[2]]);
    next.short = true;
    await expect(reader.snapshot!(stand())).rejects.toMatchObject({ cause: { message: "Incomplete account batch." } });
    next.short = false;
    next.wrongOwner = true;
    await expect(reader.snapshot!(stand())).rejects.toThrow("Invalid task account.");
  });

  it("resets the failure count after a good snapshot between JSON-RPC refusals", async () => {
    const { source, calls, next, specs } = await rpcScan();
    const s = source(true);
    for (let i = 0; i < 2; i++) {
      next.refuse = true;
      expect((await sweep(s)).pinned).toEqual(specs);
      calls.length = 0;
      next.now += MIN;
      next.refuse = false;
      expect((await sweep(s)).pinned).toEqual(specs.slice(0, 3));
      expect(calls.splice(0)).toEqual(["getProgramAccounts", "getMultipleAccounts"]);
      next.now += MIN;
    }
  });

  it("stops before the batch if a hold begins during the status scan", async () => {
    const { source, calls, next } = await rpcScan();
    const s = source(true);
    next.hold = true;
    for (let i = 0; i < 2; i++) {
      await expect(sweep(s)).rejects.toThrow("Discovery paused");
      expect(calls.splice(0)).toEqual(["getProgramAccounts"]);
      next.frozen = false;
      next.now += MIN;
    }
    next.hold = false;
    await sweep(s);
    expect(calls).toEqual(["getProgramAccounts", "getMultipleAccounts"]);
  });

  it("falls back to the original filters above fifty live tasks without probing twice on later sweeps", async () => {
    const { source, calls, rows, tasks, next } = await rpcScan();
    for (let i = 5; i <= 55; i++)
      rows.set(getAddressDecoder().decode(Buffer.alloc(32, i)), rows.get(tasks[0]!)!);
    const s = source(true);
    expect((await sweep(s)).open).toHaveLength(52);
    expect(calls).toEqual(Array(5).fill("getProgramAccounts"));
    next.now += MIN;
    expect((await sweep(s)).open).toHaveLength(52);
    expect(calls).toEqual(Array(7).fill("getProgramAccounts"));
  });

  it("uses the original filters when the provider ignores withContext", async () => {
    const { source, calls, tasks, next } = await rpcScan();
    next.noContext = true;
    expect((await sweep(source(true))).open).toEqual([tasks[0]]);
    expect(calls).toEqual(Array(5).fill("getProgramAccounts"));
  });
});

function setup(over: Partial<Record<keyof ScanStand, boolean>> = {}) {
  const chain = fakeChain();
  const clock = { now: 1_000_000 };
  const scan = new SharedScan({ reader: chain.reader, now: () => clock.now });
  const fallback = { getProgramAccounts: async () => { chain.calls.push("fallback"); return []; } } as never;
  const source = (s = stand(over), pickup?: HirePickup) => scan.sourceFor(s, fallback, pickup) as unknown as Parameters<typeof sweep>[0];
  return { chain, clock, source };
}

describe("classifying sweep reads", () => {
  it("knows the four reads and nothing else", () => {
    expect(classifyScan(task(TaskStatus.Open))).toBe("open");
    expect(classifyScan(task(TaskStatus.InProgress))).toBe("inProgress");
    expect(classifyScan(task(TaskStatus.PendingValidation))).toBe("pending");
    expect(classifyScan(pins)).toBe("pins");
    expect(classifyScan([...task(TaskStatus.Open), { dataSize: 10 }])).toBeNull();
    expect(classifyScan(task(TaskStatus.Completed))).toBeNull();
    expect(classifyScan([{ dataSize: 10 }])).toBeNull();
  });
});

describe("the shared scan", () => {
  it("finds jobs through filtered reads and stops trying snapshots after two consecutive failures", async () => {
    const { chain, clock, source } = setup();
    const { reader, calls, state } = chain;
    reader.snapshot = async () => { calls.push("snapshot"); throw new Error("Status scan refused."); };
    const s = source();
    const full = ["rows:open", "rows:inProgress", "rows:pending", "rows:pins"];
    const first = await sweep(s);
    expect(first).toMatchObject({ open: ["a", "b"], pinned: ["a"] });
    expect(calls.splice(0)).toEqual(["snapshot", ...full]);
    clock.now += MIN;
    expect(await sweep(s)).toEqual(first);
    expect(calls.splice(0)).toEqual(["snapshot", "keys:open", "keys:pins"]);
    clock.now += MIN;
    state.open.push("c");
    state.pins.push("c");
    expect(await sweep(s)).toMatchObject({ open: ["a", "b", "c"], pinned: ["a", "c"] });
    expect(calls).toEqual(["keys:open", ...full]);
  });

  it("only requests another look for an unpinned hire on the observed service", async () => {
    const { chain, source } = setup();
    const hire = (id: number, listing: number, buyer: number): ScanRow => {
      const data = new Uint8Array(TASK_DESCRIPTION_OFFSET + 64);
      data.fill(listing, TASK_DESCRIPTION_OFFSET, TASK_DESCRIPTION_OFFSET + 32);
      data.fill(buyer, TASK_DESCRIPTION_OFFSET + 32);
      return { address: base58(new Uint8Array(32).fill(id)), data };
    };
    const open = [hire(1, 7, 9), hire(2, 8, 9), hire(3, 7, 0)];
    const pin = new Uint8Array(TASK_JOB_SPEC_TASK_OFFSET + 32).fill(1, TASK_JOB_SPEC_TASK_OFFSET);
    chain.reader.rows = async filters => {
      switch (classifyScan(filters)) {
        case "open": return open;
        case "pins": return [{ address: "pin", data: pin }];
        default: return [];
      }
    };
    let requests = 0;
    const pickup = { listingHashes: new Set(["07".repeat(32)]), missingPin: () => { requests++; } };
    await sweep(source(stand(), pickup));
    expect(requests).toBe(0);
    open.push(hire(4, 7, 9));
    const seller = source(stand(), pickup);
    await sweep(seller);
    expect(requests).toBe(1);
    await sweep(seller);
    await sweep(source(stand(), "recheck"));
    expect(requests).toBe(1);
  });

  it("suspends discovery during a daily hold, including cached candidates, while other reads still work", async () => {
    const { chain, clock, source } = setup();
    let held = true;
    const worker = { ...stand({ urgent: true }), held: () => held };
    const s = source(worker);
    await expect(sweep(s)).rejects.toThrow("Discovery paused");
    expect(chain.calls).toEqual([]);
    held = false;
    expect((await sweep(s)).open).toEqual(["a", "b"]);
    chain.calls.length = 0;
    held = true;
    clock.now += MIN;
    await expect(sweep(s)).rejects.toThrow("Discovery paused");
    clock.now += 60 * MIN;
    await expect(sweep(s)).rejects.toThrow("Discovery paused");
    expect(chain.calls).toEqual([]);
    await s.getProgramAccounts({ filters: [{ dataSize: 10 }] });
    expect(chain.calls).toEqual(["fallback"]);
    held = false;
    chain.state.open.push("c");
    expect((await sweep(s)).open).toEqual(["a", "b", "c"]);
  });

  it("does not publish an empty snapshot when the hold begins during a sweep", async () => {
    const { chain, source } = setup();
    const s = source({ ...stand(), held: () => chain.calls.includes("rows:pins") });
    await expect(sweep(s)).rejects.toThrow("Discovery paused");
    expect(chain.calls.at(-1)).toBe("rows:pins");
  });

  it("reads everything the first time, then asks only two key sets while nothing changed", async () => {
    const { chain, clock, source } = setup();
    const s = source();
    const first = await sweep(s);
    expect(first.open).toEqual(["a", "b"]);
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
    chain.calls.length = 0;
    clock.now += MIN;
    const second = await sweep(s);
    expect(second).toEqual(first);
    expect(chain.calls).toEqual(["keys:open", "keys:pins"]);
  });

  it("a new open task or a new pin brings the full read at once", async () => {
    const { chain, clock, source } = setup();
    const s = source();
    await sweep(s);
    chain.calls.length = 0;
    chain.state.open.push("c");
    clock.now += MIN;
    expect((await sweep(s)).open).toEqual(["a", "b", "c"]);
    expect(chain.calls).toEqual(["keys:open", "rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
    chain.calls.length = 0;
    chain.state.pins.push("b");
    clock.now += MIN;
    expect((await sweep(s)).pinned).toEqual(["a", "b"]);
    expect(chain.calls).toEqual(["keys:open", "keys:pins", "rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
  });

  it("reads in full at least every fifteen minutes while somebody looks", async () => {
    const { chain, clock, source } = setup();
    const s = source();
    await sweep(s);
    chain.calls.length = 0;
    for (let minute = 5; minute < 15; minute += 5) { clock.now += 5 * MIN; await sweep(s); }
    expect(chain.calls.every(call => call.startsWith("keys:"))).toBe(true);
    chain.calls.length = 0;
    clock.now += 5 * MIN;
    await sweep(s);
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
  });

  it("with nobody looking, an automatic agent is probed every ten minutes and read in full every thirty", async () => {
    const { chain, clock, source } = setup({ looking: false });
    const s = source();
    await sweep(s);
    chain.calls.length = 0;
    for (let minute = 1; minute <= 9; minute++) { clock.now += MIN; await sweep(s); }
    expect(chain.calls).toEqual([]);
    clock.now += MIN;
    await sweep(s);
    expect(chain.calls).toEqual(["keys:open", "keys:pins"]);
    chain.calls.length = 0;
    clock.now += 10 * MIN; await sweep(s);
    chain.calls.length = 0;
    clock.now += 10 * MIN;
    await sweep(s);
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
  });

  it("an urgent agent keeps the pace it had while nobody looks", async () => {
    const { chain, clock, source } = setup({ looking: false, urgent: true });
    const s = source();
    await sweep(s);
    chain.calls.length = 0;
    clock.now += MIN;
    await sweep(s);
    expect(chain.calls).toEqual(["keys:open", "keys:pins"]);
  });

  it("an agent that lets the person choose makes no calls while nobody looks, and reads when they do", async () => {
    const { chain, clock, source } = setup({ looking: false, automatic: false });
    const hidden = source();
    const nothing = await sweep(hidden);
    expect(nothing.open).toEqual([]);
    expect(chain.calls).toEqual([]);
    clock.now += 60 * MIN;
    await sweep(hidden);
    expect(chain.calls).toEqual([]);
    clock.now += MIN;
    const shown = source(stand({ looking: true, automatic: false }));
    expect((await sweep(shown)).open).toEqual(["a", "b"]);
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
  });

  it("agents asking together share one sweep", async () => {
    const { chain, source } = setup();
    const [one, two] = [source(), source()];
    const [a, b] = await Promise.all([sweep(one), sweep(two)]);
    expect(a).toEqual(b);
    expect(chain.calls.filter(call => call === "rows:open")).toHaveLength(1);
  });

  it("reads a hire past an overlapping sweep once, then shares again", async () => {
    const { chain, source } = setup();
    const other = source();
    await other.getProgramAccounts({ filters: task(TaskStatus.Open) });
    chain.state.open.push("new");
    chain.state.pins.push("new");
    const seller = source(stand({ urgent: true }), "recheck");
    chain.calls.length = 0;
    expect(await sweep(seller)).toMatchObject({ open: ["a", "b", "new"], pinned: ["a", "new"] });
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
    // The overlap still owns its original Open snapshot.
    expect((await sweep(other)).open).toEqual(["a", "b"]);
    await sweep(other);
    chain.calls.length = 0;
    expect((await sweep(seller)).open).toEqual(["a", "b", "new"]);
    expect(chain.calls).toEqual(["keys:open", "keys:pins"]);
  });

  it("a failed read is asked again, not kept", async () => {
    const { chain, source } = setup();
    let fail = true;
    const real = chain.reader.rows;
    chain.reader.rows = async filters => { if (fail && classifyScan(filters) === "open") { fail = false; throw new Error("429"); } return real(filters); };
    const s = source();
    await expect(sweep(s)).rejects.toThrow("429");
    expect((await sweep(s)).open).toEqual(["a", "b"]);
  });

  it("other reads go straight through", async () => {
    const { chain, source } = setup();
    await source().getProgramAccounts({ filters: [{ dataSize: 5 }] });
    expect(chain.calls).toEqual(["fallback"]);
  });

  it("returns copies, so a caller cannot change the cache", async () => {
    const { clock, source } = setup();
    const s = source();
    const first = await s.getProgramAccounts({ filters: task(TaskStatus.Open) });
    first.length = 0;
    await s.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
    await s.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
    await s.getProgramAccounts({ filters: pins });
    clock.now += MIN;
    expect((await s.getProgramAccounts({ filters: task(TaskStatus.Open) })).map(r => r.address)).toEqual(["a", "b"]);
  });
});
