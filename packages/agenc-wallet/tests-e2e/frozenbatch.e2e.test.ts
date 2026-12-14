// Turned-down buying jobs on hold: the pass reads all of them together, whatever their number.
import { afterEach, expect, it, vi } from "vitest";
import { PollPolicy } from "../src/poll-policy.js";
import { confirmDecision, REVIEW_ALLOWANCE, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection } from "./rpc-standin.js";

const realTimeout = setTimeout;
let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

/**
 * Fake time moves in 1 s steps. A pass reads in real time, and under load its calls can take far more than the 3 ms
 * beat: the fake clock then ran on while the pass was still reading, so calls fell seconds after the pass began and
 * the clock sample went older than 1 s. With `calls`, the fake clock holds after a step until the calls have been
 * still for 3 beats of 5 ms, so a pass lives inside the fake second it began in, however slow the machine is.
 */
async function advance(w: World, ms: number, calls?: () => number) {
  for (let left = ms; left > 0; left -= 1_000) {
    w.sandbox.advanceClock(1);
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, 3));
    if (calls === undefined) continue;
    for (let still = 0, seen = calls(); still < 3;) {
      await new Promise<void>(resolve => realTimeout(resolve, 5));
      const now = calls();
      if (now === seen) still += 1; else { still = 0; seen = now; }
    }
  }
}

/** `jobs` turned-down buying jobs, nothing due, Market closed (walletTickSeconds 300): the calls of `minutes` minutes. */
export async function frozenJobsCalls(jobs: number, minutes: number) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  world = await startWorld({
    config: { now: () => Date.now(), log: () => {} },
    chain: chain => chainThrough(chain, () => connection.base),
  });
  const { wallet, sandbox, listing } = world;
  const agent = await wallet.createAgent("My assistant");
  await wallet.setPolicy(agent.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(agent.id, { usdCents: 300 * jobs });
  const ids: string[] = [];
  for (let i = 0; i < jobs; i++) {
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: `A haiku ${i}.` });
    await sandbox.workOnce();
    await wallet.getJob(job.id, true);
    expect((await confirmDecision(wallet, job.id, "reject")).status).toBe("in_review");
    ids.push(job.id);
  }
  await world.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const policy = new PollPolicy(() => Date.now());
  policy.set({ looking: false, walletTickSeconds: 300 });
  world.wallet = await world.reopen({ polls: policy });
  world.wallet.setPolls({ looking: false, visible: false, backgroundPolling: true });
  world.wallet.start();
  await advance(world, 60_000);
  for (let seen = -1; seen !== connection.calls.length;) { seen = connection.calls.length; await new Promise<void>(r => realTimeout(r, 150)); }
  connection.calls.length = 0;
  await advance(world, minutes * 60_000, () => connection.calls.length);
  const byMethod = connection.calls.reduce<Record<string, number>>((m, c) => (m[c.method] = (m[c.method] ?? 0) + 1, m), {});
  return { count: connection.calls.length, byMethod, ids };
}

it("the idle pass costs about the same for one and for three turned-down jobs", async () => {
  const one = await frozenJobsCalls(1, 10);
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  const three = await frozenJobsCalls(3, 10);
  console.log(`FROZENBATCH 1 job ${one.count} ${JSON.stringify(one.byMethod)}; 3 jobs ${three.count} ${JSON.stringify(three.byMethod)}`);
  // No repeat until the 15 minute check. The jobs' accounts come in the same getMultipleAccounts calls whatever their number,
  // and no job is read one by one. The clock rides with the jobs when needed.
  expect(three.byMethod.readRawAccounts).toBe(one.byMethod.readRawAccounts);
  expect(three.byMethod.readRawAccount ?? 0).toBe(0);
  expect(three.byMethod.readAccountInfo ?? 0).toBe(0);
  expect(three.byMethod.clusterTime ?? 0).toBeLessThanOrEqual(4);
}, 900_000);

it("a provider dispute on one of three turned-down jobs is seen at the 15 minute check", async () => {
  const r = await frozenJobsCalls(3, 1);
  const w = world!;
  const held = await w.wallet.getJob(r.ids[1]!, true);
  expect(held.turnDown?.disputed).toBe(false);
  await w.sandbox.disputeTurnDown({ task: held.task as never, providerAgent: held.provider as never });
  w.sandbox.advanceClock(300);
  await vi.advanceTimersByTimeAsync(300_000);
  await new Promise<void>(resolve => realTimeout(resolve, 200));
  expect((await w.wallet.listJobs({ role: "buying" }, true)).find(j => j.id === held.id)?.turnDown?.disputed).toBe(false);
  w.sandbox.advanceClock(600);
  await vi.advanceTimersByTimeAsync(600_000);
  // The pass reads in real time: wait for it (up to 30 s) instead of a fixed 50 ms that a loaded machine overruns.
  type Row = { id: string; turnDown?: { disputed?: boolean } };
  const list = async () => (await w.wallet.listJobs({ role: "buying" }, true)) as unknown as Row[];
  for (let waited = 0; waited < 30_000 && !(await list()).find(j => j.id === r.ids[1])?.turnDown?.disputed; waited += 50) await new Promise<void>(resolve => realTimeout(resolve, 50));
  const rows = await list();
  expect(rows.find(j => j.id === r.ids[1])?.turnDown?.disputed).toBe(true);
  expect(rows.find(j => j.id === r.ids[0])?.turnDown?.disputed).toBe(false);
}, 600_000);

it("three turned-down jobs are all settled to the buyer by the pass when the window ends", async () => {
  const r = await frozenJobsCalls(3, 1);
  const w = world!;
  const agentAddress = (await w.wallet.overview()).agents[0]!.address;
  const before = await w.balance(agentAddress);
  for (let i = 0; i < 74 * 12; i++) {
    w.sandbox.advanceClock(300);
    await vi.advanceTimersByTimeAsync(300_000);
    await new Promise<void>(resolve => realTimeout(resolve, 2));
    const states = await Promise.all(r.ids.map(async id => (await w.wallet.getJob(id, true)).status));
    if (states.every(s => s === "refunded")) break;
  }
  for (const id of r.ids) expect((await w.wallet.getJob(id, true)).status).toBe("refunded");
  expect((await w.balance(agentAddress)) - before).toBeGreaterThan(0n);
  expect((await w.wallet.overview()).agents[0]!.held.lamports).toBe("0");
}, 900_000);
