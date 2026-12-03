// 0.1.23 (owner's mainnet test, 2026-12-03): a chosen job's "Submit room result for $0.13" was signed and sent,
// and its transaction expired unconfirmed. It never landed and nothing was spent, but the wallet only logged that
// the outcome was unknown and answered "The worker could not confirm this action. Refresh the jobs before trying
// again." Its one signed attempt stayed in the job's journal, so the Submit was offered nowhere and the job read
// "Your agent is working on this job." until Refresh jobs. Now the wallet checks the attempt at once: landed is
// the yes gone through, not landed (or refused on chain) is cleared with plain words and the step is offered again
// (its next quote says the last try did not go through), and pending is kept, said, shown on the job's row and
// settled by itself once its blockhash runs out. One signed attempt at a time stays the rule.
import { afterEach, expect, it } from "vitest";
import path from "node:path";
import { loadState } from "@tetsuo-ai/agenc-worker";
import type { WalletEvent } from "../src/client/protocol.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };
const EARN = { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 };

/** What the network does with the next sends: "drop" one without an answer, or "land" it and lose the answer. */
type Next = "drop" | "land-then-lose" | null;

async function setup(options: { pending?: () => boolean } = {}) {
  const sends = { next: null as Next, count: 0 };
  world = await startWorld({
    earn: EARN,
    // While `pending`, the network has not told whether a send landed: its blockhash has not run out yet.
    chain: base => ({ ...base, workOutcome: receipt => options.pending?.() ? Promise.resolve("pending" as const) : base.workOutcome!(receipt) }),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const next = sends.next;
      sends.next = null;
      if (next === "drop") throw new Error("The connection closed before the network answered.");
      sends.count++;
      const result = await base.sendAndConfirm(tx, guard);
      if (next === "land-then-lose") throw new Error("The connection closed after the network confirmed it.");
      return result;
    } }),
  });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const job = await sandbox.postOpenJob({ title: "Write a haiku about autumn leaves", instructions: "Write one haiku.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  return { wallet, sandbox, id, task: job.task, sends };
}

const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));
const row = async (task: string) => (await world!.wallet.listJobs({ role: "working" }, true)).find(job => job.task === task);

async function roomResult(id: string, task: string) {
  const { wallet } = world!;
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  return eventually(async () => {
    const held = (await wallet.openWork(id)).held;
    return held?.canSubmit && held.resultHash;
  });
}

it("says a Submit that never reached the network did not go through, offers it again at once, and sends the next one once", async () => {
  const { wallet, id, task, sends } = await setup();
  await roomResult(id, task);
  const first = await wallet.quoteWork(id, task, "submit");
  expect(first.lastTry).toBeUndefined();
  const worker = await world!.balance(first.job.worker);
  sends.next = "drop";
  const before = sends.count;
  await expect(wallet.decideWork(first.id, true)).rejects.toThrow(
    "The submission did not reach the network. Nothing was sent and nothing was spent. Submit it again.");
  // Cleared at once: no refresh, no wait for the worker's own reconciliation. Nothing landed or was spent.
  expect(journal(id).openClaim?.chosenAttempt).toBeUndefined();
  expect(journal(id).submissions).toEqual([]);
  expect(await world!.balance(first.job.worker)).toBe(worker);
  expect((await wallet.openWork(id)).held?.canSubmit).toBe(true);
  expect(await row(task)).toMatchObject({ status: "working", resultReady: true, statusText: "Your agent is working on this job." });
  expect((await row(task))?.sending).toBeUndefined();
  // The Submit comes back saying the last try did not go through, and the next yes sends one transaction.
  const second = await wallet.quoteWork(id, task, "submit");
  expect(second.lastTry).toBe("not_landed");
  expect(await wallet.decideWork(second.id, true)).toEqual({ approved: true });
  expect(sends.count - before).toBe(1);
  expect(journal(id).openClaim).toBeNull();
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(await row(task)).toMatchObject({ status: "delivered" });
  expect((await row(task))?.resultReady).toBeUndefined();
}, 30_000);

it("keeps a Submit the network has not confirmed, says so, shows it on the job's row, and settles it by itself once its blockhash runs out", async () => {
  let pending = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  sends.next = "drop";
  pending = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(
    "The submission was sent, but the network has not confirmed it yet. Market checks again by itself. If it did not go through, Submit comes back in Waiting for you.");
  // One signed attempt at a time: it is kept, and nothing else is offered while it can still land.
  const signature = journal(id).openClaim?.chosenAttempt?.signature;
  expect(signature).toBeTruthy();
  expect(await row(task)).toMatchObject({ status: "working", sending: "submit", statusText: "Submitting. Waiting for the network to confirm." });
  expect((await row(task))?.resultReady).toBeUndefined();
  expect((await wallet.openWork(id)).held?.canSubmit).toBe(false);
  await expect(wallet.quoteWork(id, task, "submit")).rejects.toThrow();
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(journal(id).openClaim?.chosenAttempt?.signature).toBe(signature);
  // Its blockhash runs out and it never landed: Market learns it by itself and says so, with no refresh.
  const events: WalletEvent[] = [];
  const stop = wallet.on(event => events.push(event));
  pending = false;
  await eventually(async () => journal(id).openClaim?.chosenAttempt === undefined);
  await eventually(async () => events.some(event => event.type === "overview"));
  expect(events).toContainEqual({ type: "job", jobId: `earn_${id}_${task}` });
  stop();
  expect(await row(task)).toMatchObject({ status: "working", resultReady: true });
  const again = await wallet.quoteWork(id, task, "submit");
  expect(again.lastTry).toBe("not_landed");
  expect(await wallet.decideWork(again.id, true)).toEqual({ approved: true });
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
}, 30_000);

it("looks at a pending step again by itself while the worker's own loop is slow, after the job list shows it", async () => {
  let pending = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  sends.next = "drop";
  pending = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  await wallet.close();
  // The worker now reconciles only every 10 minutes: only the wallet's own look can settle the step.
  world!.wallet = await world!.reopen({ earn: { ...EARN, pollIntervalMs: 600_000 }, chosenStepCheckMs: 50 });
  const reopened = world!.wallet;
  await eventually(async () => (await reopened.openWork(id).catch(() => null))?.held);
  expect(await row(task)).toMatchObject({ sending: "submit" });
  const events: WalletEvent[] = [];
  const stop = reopened.on(event => events.push(event));
  pending = false;
  await eventually(async () => journal(id).openClaim?.chosenAttempt === undefined, 10_000);
  await eventually(async () => events.some(event => event.type === "overview"));
  stop();
  expect((await reopened.openWork(id)).held?.canSubmit).toBe(true);
  expect((await reopened.quoteWork(id, task, "submit")).lastTry).toBe("not_landed");
}, 30_000);

it("records a Submit that landed although its send had no answer, as a confirmed send", async () => {
  const { wallet, id, task, sends } = await setup();
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  sends.next = "land-then-lose";
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(sends.count).toBeGreaterThan(0);
  expect(journal(id).openClaim).toBeNull();
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(await row(task)).toMatchObject({ status: "delivered" });
}, 30_000);

it("says the same for taking a job and giving one back, and offers them again", async () => {
  let pending = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending });
  const claim = await wallet.quoteWork(id, task, "claim");
  sends.next = "drop";
  await expect(wallet.decideWork(claim.id, true)).rejects.toThrow(
    "The claim did not reach the network. Nothing was sent and nothing was spent. Take the job again.");
  // Never taken: the job is free again, and its next Take card says the last try did not go through.
  expect(journal(id).openClaim).toBeNull();
  expect((await wallet.openWork(id)).jobs.map(job => job.task)).toEqual([task]);
  const retake = await wallet.quoteWork(id, task, "claim");
  expect(retake.lastTry).toBe("not_landed");
  await wallet.decideWork(retake.id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
  // A release whose outcome is not known yet is kept and said, and its row says so.
  const release = await wallet.quoteWork(id, task, "release");
  sends.next = "drop";
  pending = true;
  await expect(wallet.decideWork(release.id, true)).rejects.toThrow(
    "The release was sent, but the network has not confirmed it yet. Market checks again by itself. If it did not go through, you can give the job back again.");
  expect(await row(task)).toMatchObject({ sending: "release", statusText: "Giving the job back. Waiting for the network to confirm." });
  expect((await wallet.openWork(id)).held?.canRelease).toBe(false);
  pending = false;
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
  expect((await wallet.quoteWork(id, task, "release")).lastTry).toBe("not_landed");
  expect(journal(id).submissions).toEqual([]);
}, 30_000);

it("holds a claim that landed although its send had no answer, and the room starts on it", async () => {
  const { wallet, id, task, sends } = await setup();
  const claim = await wallet.quoteWork(id, task, "claim");
  sends.next = "land-then-lose";
  expect(await wallet.decideWork(claim.id, true)).toEqual({ approved: true });
  expect(journal(id).openClaim).toMatchObject({ task, phase: expect.stringMatching(/^(claimed|executed)$/) });
  expect(await eventually(async () => (await wallet.openWork(id)).held?.resultHash)).toMatch(/^[a-f0-9]{64}$/);
}, 30_000);

it("settles at once a send the wallet knows never reached the network, while the network's status still says pending", async () => {
  let pending = false;
  let neverLands = false;
  const sends = { next: null as Next, count: 0 };
  world = await startWorld({
    earn: EARN,
    chain: base => ({ ...base,
      workOutcome: receipt => pending ? Promise.resolve("pending" as const) : base.workOutcome!(receipt),
      sendNeverLands: async receipt => neverLands || base.sendNeverLands!(receipt) }),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const next = sends.next;
      sends.next = null;
      if (next === "drop") throw new Error("The connection closed before the network answered.");
      sends.count++;
      return base.sendAndConfirm(tx, guard);
    } }),
  });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const job = await sandbox.postOpenJob({ title: "Write a haiku about autumn leaves", instructions: "Write one haiku.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  await roomResult(id, job.task);
  const quote = await wallet.quoteWork(id, job.task, "submit");
  // The send gave up before it was handed to the connection (the wallet's own record proves it), and the network's
  // status cannot say yet: proof that it never lands is enough, at once.
  sends.next = "drop";
  pending = true;
  neverLands = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(
    "The submission did not reach the network. Nothing was sent and nothing was spent. Submit it again.");
  expect(journal(id).openClaim?.chosenAttempt).toBeUndefined();
  expect((await wallet.openWork(id)).held?.canSubmit).toBe(true);
}, 30_000);
