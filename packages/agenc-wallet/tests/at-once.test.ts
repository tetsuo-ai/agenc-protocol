// What one step needs is asked for in one moment. What was not asked for with it is read as always, and nothing is made up.
import { expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { atOnce, gathering, inPassing, lookForWindow, RENT } from "../src/at-once.js";
import { createRpcChain, type Chain, type RawAccount } from "../src/chain.js";
import { RpcBusyError, RpcCallLog, type RpcLimit } from "../src/rpc-limit.js";

const [A, B, C] = ["A", "B", "C"].map(letter => letter.repeat(43)) as [Address, Address, Address];
const row = (lamports: bigint, data = new Uint8Array()): RawAccount => ({ data, owner: C, lamports });
const rent = (lamports: bigint, years: number) => { const data = Buffer.alloc(17); data.writeBigUInt64LE(lamports, 0); data.writeDoubleLE(years, 8); return row(1n, data); };

/** `asked` is what was asked for so far, one entry for each moment. */
function network(rows: Record<string, RawAccount | null | undefined>, more: object = {}) {
  const asked: string[] = [];
  let open = false;
  const ask = (what: string) => {
    if (open) { asked[asked.length - 1] += ` ${what}`; return; }
    asked.push(what);
    open = true;
    queueMicrotask(() => { open = false; });
  };
  const read = (how: string) => async (key: Address) => { ask(`${how} ${key === RENT ? "R" : key[0]}`); return rows[key] === undefined && key in rows ? undefined : rows[key] ?? null; };
  const chain = { network: "localnet", transferFeeLamports: 5_000n, readRawAccount: read("raw"), readAccountInfo: read("info"), readAccount: async (key: Address) => (await read("data")(key))?.data ?? null,
    getBalance: async (key: Address) => (await read("balance")(key))?.lamports ?? 0n, clusterTime: async () => { ask("clock"); return 1_800_000_000; }, getMinimumBalanceForRentExemption: async (space: number) => { ask(`rent ${space}`); return 6n; },
    readRawAccounts: async (keys: readonly Address[]) => { ask(`${keys.length} rows`); return keys.map(key => rows[key] ?? null); }, ...more } as unknown as Chain;
  return { chain, asked };
}

it("asks for everything in one moment, answers every kind of read from it, and asks for what was not in it", async () => {
  const { chain, asked } = network({ [RENT]: rent(3_480n, 2), [A]: row(7n, Uint8Array.of(1)), [B]: null, [C]: row(9n) }), one = await atOnce(chain, [RENT, A, B, A]);
  expect(asked).toEqual(["clock raw R raw A raw B"]);
  expect([await one.readRawAccount(A), await one.readAccountInfo(A), await one.readAccount(A), await one.getBalance(A)]).toEqual([row(7n, Uint8Array.of(1)), { ...row(7n, Uint8Array.of(1)), executable: false }, Uint8Array.of(1), 7n]);
  // Nothing is there, and that is known, too.
  expect([await one.readRawAccount(B), await one.readAccountInfo(B), await one.readAccount(B), await one.getBalance(B)]).toEqual([null, null, null, 0n]);
  expect(await one.readRawAccounts([B, A])).toEqual([null, row(7n, Uint8Array.of(1))]);
  expect(await one.clusterTime({ fresh: true })).toBe(1_800_000_000);
  // What the network itself answers for an empty wallet and for a token account.
  expect([await one.getMinimumBalanceForRentExemption(0), await one.getMinimumBalanceForRentExemption(165)]).toEqual([890_880n, 2_039_280n]);
  expect([one.network, one.transferFeeLamports]).toEqual(["localnet", 5_000n]);
  expect(asked).toHaveLength(1);
  expect([await one.getBalance(C), await one.readRawAccount(C), await one.readRawAccounts([A, C])]).toEqual([9n, row(9n), [row(7n, Uint8Array.of(1)), row(9n)]]);
  // Whoever needs a newer row than a certain one is never given an old one.
  await one.readRawAccounts([A], 5);
  expect(asked.slice(1)).toEqual(["balance C", "raw C", "2 rows", "1 rows"]);
  // The next step has a look of its own.
  await atOnce(chain, [A]);
  expect(asked.at(-1)).toBe("clock raw A");
});

it("asks the network for the rent when the look had none, and takes no answer that lacks a row", async () => {
  const { chain, asked } = network({ [RENT]: rent(0n, 2), [A]: row(7n), [B]: undefined });
  expect(await (await atOnce(chain, [RENT, A])).getMinimumBalanceForRentExemption(0)).toBe(6n);
  expect(await (await atOnce(chain, [A])).getMinimumBalanceForRentExemption(0)).toBe(6n);
  expect(asked).toEqual(["clock raw R raw A", "rent 0", "clock raw A", "rent 0"]);
  await expect(atOnce(chain, [A, B])).rejects.toMatchObject({ code: "NETWORK" });
});

it("leaves out what is held for other jobs, and checks the program's revision in the same look", async () => {
  const { chain, asked } = network({ [A]: row(700n) }, { spendable: (_payer: Address, lamports: bigint) => lamports - 200n, assertSigningRevision: async () => { throw new Error("asked again"); } });
  const one = await atOnce(chain, [A]);
  expect(await one.getBalance(A)).toBe(500n);
  expect((await one.readRawAccount(A))!.lamports).toBe(700n);
  // The marketplace's settings are not there, so the program says no revision: nothing would be signed.
  await expect(one.assertSigningRevision!()).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  expect(asked.slice(1).every(what => what.startsWith("raw "))).toBe(true);
  expect((await atOnce(network({}).chain, [A])).assertSigningRevision).toBeUndefined();
});

it("lets a check of a pass take a free turn, and wait in line when the wallet's other calls hold them all", async () => {
  const waits: (string | undefined)[] = [];
  let full = true, paused = false;
  const limit = { pausedUntil: 0, calls: new RpcCallLog(), get paused() { return paused; }, run: async (call: () => Promise<unknown>, options?: { wait?: string }) => {
    waits.push(options?.wait);
    if (options?.wait === "poll" && (full || paused)) throw new RpcBusyError(Date.now() + 1_000, paused);
    return call();
  } } as unknown as RpcLimit;
  const pass = inPassing(createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", limit,
    transport: async ({ payload }) => ({ jsonrpc: "2.0", id: "1", result: { context: { slot: 1 }, value: (payload as { params: [string[]] }).params[0].map(() => null) } }) as never }));
  expect(await pass.readRawAccounts([A, B])).toEqual([null, null]);
  expect(waits.splice(0)).toEqual(["poll", "bounded"]);
  full = false;
  expect(await pass.readRawAccounts([A, B])).toEqual([null, null]);
  expect(waits.splice(0)).toEqual(["poll"]);
  // The connection itself turns calls away: a check does not insist.
  paused = true;
  await expect(pass.readRawAccounts([A, B])).rejects.toMatchObject({ code: "NETWORK" });
  expect(waits).toEqual(["poll"]);
});

it("gathers what many jobs ask for while one request is under way, and keeps together what one of them asks for at once", async () => {
  const key = (n: number) => String(n).padStart(43, "K") as Address, asked: (readonly Address[])[] = [];
  let answer: (() => void) | undefined, wrong = false;
  const base = { readRawAccounts: async (keys: readonly Address[]) => {
    asked.push(keys);
    await new Promise<void>(resolve => { answer = resolve; });
    if (wrong) throw new Error("The network is away.");
    return keys.map(at => row(BigInt(at.replace(/^K+/, ""))));
  }, readRawAccount: async (at: Address) => (await base.readRawAccounts([at]))[0]! };
  const chain = gathering(base as unknown as Chain), next = async () => { while (!answer) await new Promise(resolve => setImmediate(resolve)); const go = answer; answer = undefined; go(); };
  const lamports = async (keys: Address[]) => (await chain.readRawAccounts(keys)).map(one => Number(one!.lamports));
  // The first one goes at once. Thirty jobs with four accounts each ask while it is under way.
  const first = lamports([key(1), key(2)]);
  while (!answer) await new Promise(resolve => setImmediate(resolve));
  const jobs = Array.from({ length: 30 }, (_, i) => lamports([1, 2, 3, 4].map(n => key(10 * i + n))));
  await next();
  expect(await first).toEqual([1, 2]);
  await next(); await next();
  expect(await Promise.all(jobs)).toEqual(Array.from({ length: 30 }, (_, i) => [1, 2, 3, 4].map(n => 10 * i + n)));
  expect(asked.map(keys => keys.length)).toEqual([2, 100, 20]);
  for (let i = 0; i < 30; i++) expect(asked.slice(1).filter(keys => keys.includes(key(10 * i + 1)))).toEqual([expect.arrayContaining([2, 3, 4].map(n => key(10 * i + n)))]);
  // One that goes wrong is told to everybody who was in it, and the next ones are read again.
  wrong = true;
  const lost = [lamports([key(1)]), chain.readRawAccount(key(2))].map(one => expect(one).rejects.toThrow("away"));
  await next();
  await Promise.all(lost);
  wrong = false;
  const again = chain.readRawAccount(key(7));
  await next();
  expect((await again)!.lamports).toBe(7n);
});

it("takes one look for everything a window asks for while another look is under way", async () => {
  const key = (n: number) => String(n).padStart(43, "K") as Address, asked: { keys: string[]; wait: string | undefined }[] = [];
  let away = false, full = false;
  const limit = { pausedUntil: 0, paused: false, calls: new RpcCallLog(), run: async (call: () => Promise<unknown>, options?: { wait?: string }) => {
    // On a personal connection this is said when no turn was free for a while.
    if (full && options?.wait === "display") throw new RpcBusyError(Date.now() + 1_000, false);
    asked.push({ keys: [], wait: options?.wait });
    return call();
  } } as unknown as RpcLimit;
  const clock = Buffer.alloc(40); clock.writeBigInt64LE(1_800_000_000n, 32);
  const chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", limit, transport: async ({ payload }) => {
    const keys = (payload as { params: [string[]] }).params[0], mine = asked.at(-1)!;
    mine.keys = keys;
    await new Promise(resolve => setTimeout(resolve, 5));
    if (away) throw new Error("fetch failed");
    return { jsonrpc: "2.0", id: "1", result: { context: { slot: 1 }, value: keys.map(at => ({ data: [(at.startsWith("SysvarC") ? clock : Buffer.alloc(0)).toString("base64"), "base64"], owner: C, lamports: Number(/^K+(\d+)$/.exec(at)?.[1] ?? 1), executable: false })) } } as never;
  } });
  const look = lookForWindow(chain), figures = async (n: number) => { const one = await look([RENT, ...[1, 2, 3, 4].map(i => key(10 * n + i))]); return [await one.clusterTime(), Number((await one.readRawAccount(key(10 * n + 1)))!.lamports)]; };
  const all = Array.from({ length: 30 }, (_, i) => i + 1);
  expect(await Promise.all(all.map(figures))).toEqual(all.map(n => [1_800_000_000, 10 * n + 1]));
  // 120 accounts of thirty deliveries, the rent and the clock in each request, and what belongs to one delivery comes at once.
  expect(asked.map(({ keys }) => keys.length)).toEqual([98, 26]);
  for (const n of all) expect(asked.filter(({ keys }) => keys.includes(key(10 * n + 1)))).toEqual([{ wait: "display", keys: expect.arrayContaining([2, 3, 4].map(i => key(10 * n + i))) }]);
  // One that goes wrong is told to everybody in it. The next one is read again.
  away = true;
  await Promise.all([figures(1), figures(2)].map(one => expect(one).rejects.toMatchObject({ code: "NETWORK" })));
  away = false; full = true; asked.length = 0;
  expect(await figures(1)).toEqual([1_800_000_000, 11]);
  expect(asked.map(({ wait }) => wait)).toEqual(["bounded"]);
});
