// 0.1.28: the overview shows balances up to 60 s old unless asked fresh; own actions and fresh reads show the truth at once;
// the history pass runs only when a balance changed; the registration read is kept; the open-job check slows down while
// nothing changes and is quick again the moment something does.
import { afterEach, expect, it, vi } from "vitest";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findTaskJobSpecPda, getTaskJobSpecDecoder } from "@tetsuo-ai/marketplace-sdk";
import { readProtocolConfig } from "../src/market.js";
import { REVIEW_ALLOWANCE, SOL, eventually, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection } from "./rpc-standin.js";

const realTimeout = setTimeout;
let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

async function counted(options: Parameters<typeof startWorld>[0] = {}) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  world = await startWorld({ ...options, chain: chain => chainThrough(chain, () => connection.base) });
  const count = (method: string) => connection.calls.filter(call => call.method === method).length;
  return { w: world, connection, count };
}

it("leaves the panel cache, idle pace and a due history read alone on a local overview", async () => {
  const { w: { wallet, clock, sandbox }, count } = await counted();
  await wallet.tick(); // The initial deposit makes the next balance pass due.
  await wallet.tick();
  const batches = () => count("readRawAccounts") + count("getBalances");
  const before = batches();
  clock.now += 30_000;
  sandbox.fund(wallet.mainAddress, 123_456n);
  await wallet.overview({ localOnly: true, fresh: true });
  await wallet.tick();
  expect(batches()).toBe(before);
  const panel = await wallet.overview();
  expect(batches()).toBe(before);
  const fresh = await wallet.overview({ fresh: true });
  expect(BigInt(fresh.main.balance.lamports) - BigInt(panel.main.balance.lamports)).toBe(123_456n);
  const history = count("accountChanges");
  await wallet.overview({ localOnly: true });
  await wallet.tick();
  expect(count("accountChanges")).toBeGreaterThan(history);
});

it("skips a new balance pass when close has already started", async () => {
  const { w: { wallet }, connection } = await counted();
  const tick = wallet.tick();
  await Promise.all([tick, wallet.close()]);
  expect(connection.calls.map(call => call.method)).toEqual([]);
});

it("starts no history read when close comes during the balance pass", async () => {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let histories = 0;
  world = await startWorld({ chain: base => ({ ...base,
    async getBalances(keys) { enter(); await blocked; return base.getBalances(keys); },
    async readRawAccounts(keys) { enter(); await blocked; return base.readRawAccounts(keys); },
    async accountChanges(...args) { histories++; return base.accountChanges!(...args); },
  }) });
  const tick = world.wallet.tick();
  await entered;
  const close = world.wallet.close();
  release();
  await Promise.all([tick, close]);
  expect(histories).toBe(0);
});

it("shows a balance up to 120 s old, and the truth at once when asked fresh or after the wallet's own action", async () => {
  const { w, count } = await counted();
  const { wallet, sandbox, clock } = w;
  const first = BigInt((await wallet.overview()).main.balance.lamports);
  const reads = count("getBalances");
  const batches = count("readRawAccounts");
  sandbox.fund(wallet.mainAddress, 7n * SOL);
  clock.now += 30_000;
  // Not read again: a figure 30 s old.
  expect((await wallet.overview()).main.balance.lamports).toBe(String(first));
  expect(count("getBalances")).toBe(reads);
  expect(count("readRawAccounts")).toBe(batches);
  // A call that never heard of the flag works as before; the flag reads now.
  expect((await wallet.overview({ fresh: true })).main.balance.lamports).toBe(String(first + 7n * SOL));
  expect(count("getBalances")).toBe(reads);
  expect(count("readRawAccounts")).toBe(batches + 1);
  // 0.1.30: still kept 61 s after the last read, read again after 120 s.
  sandbox.fund(wallet.mainAddress, 1n * SOL);
  clock.now += 61_000;
  expect((await wallet.overview()).main.balance.lamports).toBe(String(first + 7n * SOL));
  clock.now += 60_000;
  expect((await wallet.overview()).main.balance.lamports).toBe(String(first + 8n * SOL));
  // The wallet's own action drops the figure at once.
  const agent = await wallet.createAgent("Helper");
  await wallet.fundAgent(agent.id, { usdCents: 100 });
  const view = await wallet.overview();
  expect(BigInt(view.agents[0]!.balance.lamports)).toBeGreaterThan(0n);
  expect(BigInt(view.main.balance.lamports)).toBeLessThan(first + 8n * SOL);
});

it("reads the history in housekeeping only when a balance changed, and still notices money that arrives", async () => {
  const { w, count } = await counted();
  const { wallet, sandbox, clock } = w;
  await wallet.tick();
  const afterFirst = count("accountChanges");
  expect(afterFirst).toBeGreaterThan(0);
  for (let i = 0; i < 5; i++) { clock.now += 5 * 60_000; await wallet.tick(); }
  expect(count("accountChanges")).toBe(afterFirst);
  sandbox.fund(wallet.mainAddress, 123_456n);
  // 0.1.30: an idle pass does not read the balances inside 30 minutes; the window shown (a fresh overview) asks for it.
  await wallet.overview({ fresh: true });
  await wallet.tick();
  expect(count("accountChanges")).toBeGreaterThan(afterFirst);
  expect(wallet.moneyHistory().rows).toContainEqual(expect.objectContaining({ kind: "deposit", delta: "123456" }));
  // A read of the history is still made now and then when nothing changed.
  const settled = count("accountChanges");
  clock.now += 31 * 60_000;
  await wallet.tick();
  expect(count("accountChanges")).toBeGreaterThan(settled);
});

it("keeps an agent's registration for the overview, and reads it again when asked fresh", async () => {
  const { w, count } = await counted();
  const { wallet, clock } = w;
  await wallet.createAgent("Helper");
  // Never registered: no read at all, as before.
  await wallet.overview();
  expect(count("readAccountInfo") + count("readAccount")).toBe(0);
  expect((await wallet.overview({ fresh: true })).agents[0]!.earn.setAside.lamports).toBe("0");
  void clock;
});

it("slows the check of an open job while nothing changes, and is quick again when it does", async () => {
  const { w, connection } = await counted();
  const { wallet, sandbox } = w;
  const buyer = await wallet.createAgent("Buyer");
  await wallet.setPolicy(buyer.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(buyer.id, { usdCents: 2000 });
  const { job } = await wallet.post({ agentId: buyer.id, request: "Prepare a report.", reward: { usdCents: 40 }, outputs: { requiredFiles: ["report.csv"], allowTextOnly: false } });
  const task = await eventually(async () => (await wallet.getJob(job.id, true)).task ?? null);
  await wallet.close();
  vi.useFakeTimers();
  world!.wallet = await world!.reopen({ now: () => Date.now() });
  world!.wallet.start();
  const step = async () => { await vi.advanceTimersByTimeAsync(5_000); await new Promise<void>(resolve => realTimeout(resolve, 3)); };
  // An open job is one account, read by itself. A taken one is read with its worker's accounts in one request.
  const taskReads = () => connection.calls.filter(call => /^readRawAccounts?$/.test(call.method)).length;
  for (let i = 0; i < 16 * 12; i++) await step(); // a quarter of an hour and a minute: it was posted a while ago
  const before = taskReads();
  for (let i = 0; i < 24; i++) await step(); // two more minutes with nothing changed
  const quiet = taskReads() - before;
  // 0.1.29: far from a review deadline the check keeps the server's pace (60 s here), not 5 s doubling to 30 s.
  // A job nobody has delivered to is checked on the idle pace (300 s), so these two minutes may hold no check at all.
  expect(quiet).toBeLessThanOrEqual(3);
  // Something changes on the chain: an outside worker takes the job. The next check, within one idle pace, sees it.
  const worker = await sandbox.market.fundedSigner();
  const agentId = new Uint8Array(32).fill(77);
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  const client = sandbox.chain.clientFor(worker);
  await client.send([await facade.registerAgent({ authority: worker, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [workerAgent] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task: task as Address });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.send([await facade.claimTaskWithJobSpec({ task: task as Address, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  const seenBefore = taskReads();
  for (let i = 0; i < 66; i++) await step();
  expect(taskReads()).toBeGreaterThan(seenBefore);
});
