// busy-due: a pending worker quote (a Take card) waits for the person. Nobody looking: it is read at the idle pace, it
// does not keep the 20 s pass, and reading the pending list does not read the chain each time. Looking: as before.
import { afterEach, expect, it, vi } from "vitest";

// The cards' time is on the machine's monotonic clock (/proc/uptime), which fake timers do not move: a test moves it here.
const clock = vi.hoisted(() => ({ skewMs: 0 }));
vi.mock("@tetsuo-ai/agenc-worker", async importOriginal => {
  const original = await importOriginal<typeof import("@tetsuo-ai/agenc-worker")>();
  return { ...original, monotonicMs: () => original.monotonicMs() + clock.skewMs };
});
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection } from "./rpc-standin.js";

const realTimeout = setTimeout;
const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };
let world: World | undefined;
afterEach(async () => { clock.skewMs = 0; vi.useRealTimers(); await world?.wallet.close(); world = undefined; });

/** One pending claim quote; 10 minutes at the server's 20 s tick; the app asks for the cards every 20 s (readPendingWork). */
async function measure(looking: boolean, minutes = 10) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  world = await startWorld({ chain: chain => chainThrough(chain, () => connection.base), config: { now: () => Date.now() },
    earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 3_600_000 } });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const job = await sandbox.postOpenJob({ title: "Job", instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  await wallet.quoteWork(id, job.task, "claim");
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  wallet.setPolls({ looking, walletTickSeconds: 20 });
  wallet.start();
  const step = async () => { await vi.advanceTimersByTimeAsync(5_000); await new Promise<void>(r => realTimeout(r, 3)); };
  for (let i = 0; i < 12; i++) await step();
  connection.calls.length = 0;
  let own = 0;
  for (let i = 0; i < minutes * 12; i++) {
    await step();
    if (i % 4 === 3) {
      const before = connection.calls.length;
      await wallet.readPendingWork();
      // The app's own read is part of the cost: it is counted.
      own += connection.calls.length - before;
    }
  }
  return { calls: connection.calls.length, own, pending: wallet.pendingWork().length };
}

// Old source (d7f62660), 10 minutes: nobody looking 420 calls (60 of them the app's own list reads); looking 420. New: 12 and about 14.
it("a Take card nobody looks at: a few calls in 10 minutes, not a pass every 20 s", async () => {
  const run = await measure(false);
  expect(run.pending).toBe(1);
  expect(run.calls).toBeLessThanOrEqual(40);
}, 240_000);

it("a Take card in a looking window is read once a minute, not every 5 s", async () => {
  const run = await measure(true);
  expect(run.pending).toBe(1);
  // 10 minutes: about one read a minute (the old source: 420).
  expect(run.calls).toBeGreaterThanOrEqual(8);
  expect(run.calls).toBeLessThanOrEqual(30);
}, 240_000);

it("three cards are one call per refresh, and the list reads at most once a minute while looking", async () => {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  world = await startWorld({ chain: chain => chainThrough(chain, () => connection.base), config: { now: () => Date.now() },
    earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 3_600_000 } });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const jobs = [];
  for (let i = 0; i < 3; i++) jobs.push(await sandbox.postOpenJob({ title: `Job ${i}`, instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 }));
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 3);
  for (const j of jobs) await wallet.quoteWork(id, j.task, "claim");
  expect(wallet.pendingWork().length).toBe(3);
  wallet.setPolls({ looking: true });
  vi.useFakeTimers({ toFake: ["Date"] });
  const count = async () => { connection.calls.length = 0; await wallet.readPendingWork(); return connection.calls.map(c => c.method); };
  // Just read when the cards were made: answered from that read.
  expect(await count()).toEqual([]);
  vi.setSystemTime(Date.now() + 61_000);
  // Old source: clusterTime and readRawAccounts, two calls (and one more per card where the batch did not hold).
  expect(await count()).toEqual(["readRawAccounts"]);
  vi.setSystemTime(Date.now() + 20_000);
  expect(await count()).toEqual([]);
}, 120_000);

it("a decision on a card gone stale still reads first and refuses a job no longer claimable", async () => {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  world = await startWorld({ chain: chain => chainThrough(chain, () => connection.base), config: { now: () => Date.now() },
    earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 3_600_000 } });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const job = await sandbox.postOpenJob({ title: "Job", instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  const card = await wallet.quoteWork(id, job.task, "claim");
  wallet.setPolls({ looking: false });
  // The job runs out on the chain; the card is not re-read (the list answers from its last read inside one idle pace).
  sandbox.advanceClock(7_300);
  const listed = await wallet.readPendingWork();
  expect(listed.length).toBe(1);
  const before = connection.calls.length;
  await expect(wallet.decideWork(card.id, true)).rejects.toThrow(/no longer|expired|ended|available/i);
  expect(connection.calls.length).toBeGreaterThan(before);
}, 120_000);

it("finding 5: an expired card nobody reads is dropped by the pass and the wallet is back at the idle pace within a wake", async () => {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  world = await startWorld({ chain: chain => chainThrough(chain, () => connection.base), config: { now: () => Date.now() },
    earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 3_600_000 } });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const job = await sandbox.postOpenJob({ title: "Job", instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  await wallet.quoteWork(id, job.task, "claim");
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date", "performance"] });
  wallet.setPolls({ looking: false, walletTickSeconds: 20, historySeconds: 3600 });
  wallet.start();
  const step = async () => { await vi.advanceTimersByTimeAsync(5_000); await new Promise<void>(r => realTimeout(r, 3)); };
  // The card's time (up to 5 minutes) passes on the monotonic clock; nobody reads the list.
  clock.skewMs += 6 * 60_000;
  for (let i = 0; i < 12 * 2; i++) await step();
  connection.calls.length = 0;
  for (let i = 0; i < 12 * 5; i++) await step();
  // The next 5 minutes: idle pace (1 h here), so almost nothing. Before: a full pass every 20 s (hundreds of calls).
  expect(wallet.pendingWork()).toEqual([]);
  expect(connection.calls.length).toBeLessThanOrEqual(10);
}, 240_000);
