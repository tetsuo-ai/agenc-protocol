// An agent-paid buying job that was turned down and is on hold: with nothing due, the wallet reads it only in its pass.
import { appendFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { PollPolicy } from "../src/poll-policy.js";
import { confirmDecision, REVIEW_ALLOWANCE, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection } from "./rpc-standin.js";

const realTimeout = setTimeout;
const note = (line: string) => { if (process.env.PACE_OUT) appendFileSync(process.env.PACE_OUT, line + "\n"); };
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

/** Lets a test make every account read fail (`on`) and notes when one did (`threw`). */
export interface ReadFailure { on: boolean; threw: number }

export async function frozenCalls(minutes: number, stacks = false, withFiles = false, fail?: ReadFailure) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  const log: Array<{ at: number; method: string; args: string; stack: string }> = [];
  world = await startWorld({
    config: { now: () => Date.now(), log: () => {} },
    chain: chain => {
      const counted = chainThrough(chain, () => connection.base);
      return new Proxy(counted, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (fail?.on && (key === "readRawAccount" || key === "readRawAccounts")) { fail.threw = Date.now(); throw new Error("the account could not be read"); }
          if (stacks) log.push({ at: Date.now(), method: String(key), args: JSON.stringify(args, (_k, v) => typeof v === "bigint" ? String(v) : v)?.slice(0, 90) ?? "", stack: (new Error().stack ?? "").split("\n").filter(l => /wallet\/src|agenc-wallet\/src/.test(l)).slice(0, 6).map(l => l.trim().replace(/\(.*src\//, "(")).join(" < ") });
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      } });
    },
  });
  const { wallet, sandbox, listing } = world;
  const agent = await wallet.createAgent("My assistant");
  await wallet.setPolicy(agent.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(agent.id, { usdCents: 300 });
  const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku.", ...(withFiles && { outputs: { requiredFiles: ["haiku.txt"], allowTextOnly: false } }) });
  await sandbox.workOnce();
  await wallet.getJob(job.id, true);
  const turned = await confirmDecision(wallet, job.id, "reject");
  expect(turned.status).toBe("in_review");
  await world.wallet.close();
  const t00 = Date.now();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const policy = new PollPolicy(() => Date.now());
  policy.set({ looking: false, walletTickSeconds: 300 });
  world.wallet = await world.reopen({ polls: policy });
  world.wallet.setPolls({ looking: false, visible: false, backgroundPolling: true });
  const events: string[] = [];
  world.wallet.on(e => events.push(`${Math.round((Date.now() - t00) / 1000)}s ${JSON.stringify(e)}`));
  world.wallet.start();
  await advance(world, 60_000);
  for (let seen = -1; seen !== connection.calls.length;) { seen = connection.calls.length; await new Promise<void>(r => realTimeout(r, 150)); }
  connection.calls.length = 0;
  log.length = 0;
  events.length = 0;
  const t0 = Date.now();
  await advance(world, minutes * 60_000, () => connection.calls.length);
  return { events, count: connection.calls.length, byMethod: connection.calls.reduce<Record<string, number>>((m, c) => (m[c.method] = (m[c.method] ?? 0) + 1, m), {}), log, t0, job };
}

// A turned-down job with required files used to be read again 5 s after every pass by the required-file check
// (7 calls: the task and the delivery twice, the clock, the worker agent). Nothing is left to protect on it.
it("a frozen job with required files is read only in the pass", async () => {
  const plain = await frozenCalls(10, true, false);
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  const files = await frozenCalls(10, true, true);
  console.log(`BURSTC without files ${plain.count} calls, with files ${files.count} calls`);
  expect(files.count).toBe(plain.count);
  // Every call belongs to a pass (the pass at +240 s and at +540 s): none comes seconds after one.
  const offsets = files.log.map(l => Math.round((l.at - files.t0) / 1000));
  expect(offsets.every(o => [240, 540].some(pass => o >= pass && o <= pass + 2))).toBe(true);
  // Startup can emit a different number of coalesced overview notices.
  // During the measured interval nothing changed and no job was due.
  expect(files.events).toEqual([]);
  expect(files.byMethod.readRawAccounts ?? 0).toBe(0);
}, 600_000);

it("a frozen job with required files still settles by itself when the dispute window ends", async () => {
  const r = await frozenCalls(1, false, true);
  const w = world!;
  const price = BigInt(r.job.price.lamports);
  const agentAddress = (await w.wallet.overview()).agents[0]!.address;
  const before = await w.balance(agentAddress);
  for (let i = 0; i < 74 * 12; i++) {
    w.sandbox.advanceClock(300);
    await vi.advanceTimersByTimeAsync(300_000);
    await new Promise<void>(resolve => realTimeout(resolve, 2));
    if ((await w.wallet.getJob(r.job.id, true)).status === "refunded") break;
  }
  const settled = await w.wallet.getJob(r.job.id, true);
  expect(settled.status).toBe("refunded");
  expect((await w.balance(agentAddress)) - before).toBeGreaterThanOrEqual(price - 5_000n);
  expect((await w.wallet.overview()).agents[0]!.held.lamports).toBe("0");
}, 600_000);

it("a dispute by the provider on a frozen job with required files is seen at the 15 minute check", async () => {
  const r = await frozenCalls(1, false, true);
  const w = world!;
  const held = await w.wallet.getJob(r.job.id, true);
  expect(held.turnDown?.disputed).toBe(false);
  await w.sandbox.disputeTurnDown({ task: held.task as never, providerAgent: held.provider as never });
  w.sandbox.advanceClock(300);
  await vi.advanceTimersByTimeAsync(300_000);
  await new Promise<void>(resolve => realTimeout(resolve, 200));
  expect((await w.wallet.listJobs({ role: "buying" }, true)).find(j => j.id === held.id)?.turnDown?.disputed).toBe(false);
  w.sandbox.advanceClock(600);
  await vi.advanceTimersByTimeAsync(600_000);
  await new Promise<void>(resolve => realTimeout(resolve, 50));
  // The wallet's own record, with no look from a person: the pass wrote it.
  expect(((await w.wallet.listJobs({ role: "buying" }, true)) as unknown as Array<{ id: string; turnDown?: { disputed?: boolean } }>).find(j => j.id === r.job.id)?.turnDown?.disputed).toBe(true);
}, 600_000);

// r2 finding 4: the "review end plus 10 minutes" gate holds a delivery waiting for review only. A turned-down job
// whose read failed settles at the next pass after the window ends, not one pass later.
it("r2 finding 4: a turned-down job whose read failed settles at the next pass after the window ends", async () => {
  const fail: ReadFailure = { on: false, threw: 0 };
  const r = await frozenCalls(1, false, false, fail);
  const w = world!;
  const price = BigInt(r.job.price.lamports);
  const agentAddress = (await w.wallet.overview()).agents[0]!.address;
  const before = await w.balance(agentAddress);
  const step = async () => { w.sandbox.advanceClock(300); await vi.advanceTimersByTimeAsync(300_000); await new Promise<void>(resolve => realTimeout(resolve, 3)); };
  // 80 hours with every read failing: the window (72 h) ends, passes fail and are gated.
  fail.on = true;
  for (let i = 0; i < 80 * 12; i++) await step();
  // Wait for a failed read, then let reads work: the failure record is fresh.
  for (let i = 0; i < 4 && fail.on; i++) { const seen = fail.threw; await step(); if (fail.threw > seen) fail.on = false; }
  expect(fail.on).toBe(false);
  const threwAt = fail.threw;
  let settledAfter = -1;
  for (let i = 1; i <= 80 && settledAfter < 0; i++) {
    w.sandbox.advanceClock(30);
    await vi.advanceTimersByTimeAsync(30_000);
    await new Promise<void>(resolve => realTimeout(resolve, 3));
    if ((await w.balance(agentAddress)) - before >= price - 5_000n) settledAfter = Date.now() - threwAt;
  }
  note(`r2 finding 4: settled ${settledAfter / 1000} s after the last failed read`);
  expect(settledAfter).toBeGreaterThan(0);
  // The next pass settles it. With the gate on this job too, that pass only clears the failure and the settle waits for the one after (840 s).
  expect(settledAfter).toBeLessThanOrEqual(700_000);
}, 900_000);
