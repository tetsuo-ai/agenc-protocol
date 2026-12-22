// The refund time of an open job (0.1.35). The chain's clock counts whole seconds, so the same deadline came out some
// milliseconds apart each time that clock was read. On 0.1.34 each of those saved the whole wallet state and announced a
// change, and the open card read the job again for good.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { getTaskDecoder, getTaskMarkerDecoder, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import type { RawAccount } from "../src/chain.js";
import { PollPolicy } from "../src/poll-policy.js";
import { StateStore } from "../src/store.js";
import { approvedPost, MARKER_SPACE, startWorld, type World } from "./harness.js";

const realTimeout = setTimeout;
let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

const stateOf = (w: World) => readFileSync(join(w.dataDir, "state.json"), "utf8");
const refundTime = (w: World, id: string): number => JSON.parse(stateOf(w)).jobs[id].autoRefundAt;
const request = { request: "Write a short report.", reward: { usdCents: 50 } };

/** A look at the job, past the ten minutes one reading of the chain's clock serves, with this computer's clock off by `drift`. */
async function look(w: World, id: string, drift: number) {
  w.clock.now += 12 * 60_000 + drift;
  w.sandbox.advanceClock(12 * 60);
  return w.wallet.getJob(id, true);
}

it("saves and announces nothing when the clock moves an open job's refund time by less than a minute", async () => {
  const w = world = await startWorld();
  const { id } = await approvedPost(w.wallet, request);
  await look(w, id, 0);
  const before = stateOf(w);
  const events: unknown[] = [];
  w.wallet.on(event => events.push(event));
  for (const drift of [7, 412, -3, 1_000, -1_000, 1_000]) await look(w, id, drift);
  expect(events).toEqual([]);
  expect(stateOf(w)).toBe(before);
});

it("saves a refund time that moved by a minute, also in small steps", async () => {
  const w = world = await startWorld();
  const { id } = await approvedPost(w.wallet, request);
  await look(w, id, 0);
  const first = refundTime(w, id);
  const events: unknown[] = [];
  w.wallet.on(event => events.push(event));
  await look(w, id, 59_999);
  expect(refundTime(w, id)).toBe(first);
  expect(events).toEqual([]);
  await look(w, id, 1);
  expect(refundTime(w, id)).toBe(first + 60_000);
  expect(events).toContainEqual({ type: "job", jobId: id });
  await look(w, id, -90_000);
  expect(refundTime(w, id)).toBe(first - 30_000);
});

// Kept up to a minute off, the saved time no longer says when to look: the look is timed by the chain's own deadline.
// So it is after two looks that did not find the job (the first pass and the one five minutes later).
it.each([["when the saved time is almost a minute early", -55_000, 0], ["when the saved time is almost a minute late", 55_000, 0],
  ["after two looks without the job's account", 0, 2]])("refunds at the chain's deadline %s", async (_case, off, looksWithout) => {
  let hidden: string | undefined, unseen = looksWithout;
  const see = (keys: readonly Address[], rows: (RawAccount | null)[]) => {
    const at = keys.indexOf(hidden as Address);
    if (at < 0 || unseen === 0) return rows;
    unseen--;
    return rows.map((row, i) => i === at ? null : row);
  };
  const w = world = await startWorld({ config: { now: () => Date.now() }, chain: base => ({
    ...base,
    async readRawAccount(account) { return see([account], [await base.readRawAccount(account)])[0]!; },
    async readRawAccounts(keys, slot) { return see(keys, await base.readRawAccounts(keys, slot)); },
  }) });
  const { id, task } = await approvedPost(w.wallet, request);
  await w.wallet.close();
  const deadline = JSON.parse(stateOf(w)).jobs[id].requestDeadline as number;
  // Seven minutes before the deadline, so that no look of the ordinary pace (every five minutes) comes near it.
  const left = deadline - await w.sandbox.chain.clusterTime() - 7 * 60;
  w.sandbox.advanceClock(left);
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  vi.setSystemTime(Date.now() + left * 1000);
  const store = StateStore.open(join(w.dataDir, "state.json"), Date.now());
  store.update(draft => { draft.jobs[id]!.autoRefundAt = Date.now() + 7 * 60_000 + off; });
  store.close();
  const polls = new PollPolicy(() => Date.now());
  w.wallet = await w.reopen({ polls });
  hidden = task!;
  w.wallet.setPolls({ looking: false, visible: false, backgroundPolling: true });
  w.wallet.start();
  const step = async () => {
    w.sandbox.advanceClock(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise<void>(resolve => realTimeout(resolve, 5));
  };
  const status = async () => (await w.wallet.listJobs({ role: "buying" }, true)).find(job => job.id === id)?.status;
  for (let i = 0; i < 7 * 60 - 1; i++) await step();
  expect(await status()).toBe("waiting");
  expect(refundTime(w, id)).toBe(Date.now() + 1_000 + off);
  expect(unseen).toBe(0);
  let late = 0;
  for (; await status() === "waiting" && late < 120; late++) await step();
  expect(await status()).toBe("refunded");
  // The wallet checks every five seconds which job is due.
  expect(late).toBeLessThanOrEqual(8);
  // The wallet tidies a refunded job right away. On a busy computer only the job's marker is left by now.
  const record = (await w.sandbox.chain.readAccount(task as Address))!;
  expect((record.length === MARKER_SPACE ? getTaskMarkerDecoder() : getTaskDecoder()).decode(record).status).toBe(TaskStatus.Cancelled);
}, 60_000);
