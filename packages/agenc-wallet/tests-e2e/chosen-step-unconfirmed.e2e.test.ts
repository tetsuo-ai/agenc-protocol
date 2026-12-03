// 0.1.23 (owner's mainnet test, 2026-12-03): a chosen job's "Submit room result for $0.13" was signed and sent,
// and its transaction expired unconfirmed. It never landed and nothing was spent, but the wallet only logged that
// the outcome was unknown and answered "The worker could not confirm this action. Refresh the jobs before trying
// again." Its one signed attempt stayed in the job's journal, so the Submit was offered nowhere and the job read
// "Your agent is working on this job." until Refresh jobs. Now the wallet checks the attempt at once: landed is
// the yes gone through, not landed (or refused on chain) is cleared with plain words and the step is offered again
// (its next quote says the last try did not go through), and pending is kept, said, shown on the job's row and
// settled by itself once its blockhash runs out. One signed attempt at a time stays the rule.
//
// 0.1.24 (2026-12-03, mainnet): two first Submits did not go through (one expired unlanded, one refused in its
// preflight) and each one sent again by hand landed. A first Submit known not to have reached the network
// now goes once more by itself, under the same yes, on a new blockhash. At most one try lands; a second one that
// does not go through either is said as before.
import { afterEach, expect, it } from "vitest";
import path from "node:path";
import {
  getSignatureFromTransaction, SolanaError, SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
} from "@solana/kit";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { getTaskSubmissionDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import type { WalletEvent } from "../src/client/protocol.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };
const EARN = { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 };

/**
 * What the network does with the next sends, in order: "drop" one without an answer, "expire" (drop it, and its
 * blockhash runs out before it could land), "land" it and lose the answer, or refuse it in the node's preflight,
 * before it is passed on: "stale" for a blockhash the node does not know, "refuse" for a simulation that fails
 * (out of compute units).
 */
type Next = "drop" | "expire" | "land-then-lose" | "stale" | "refuse" | null;

/** A node's preflight refusal as Kit reads it from the RPC's -32002 answer. */
function preflight(next: "stale" | "refuse"): SolanaError {
  return new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, {
    accounts: null, fee: null, loadedAccountsDataSize: null, loadedAddresses: null,
    logs: next === "stale" ? [] : ["Program log: Instruction: SubmitTaskResult", "Program consumed 200000 of 200000 compute units"],
    postBalances: null, postTokenBalances: null, preBalances: null, preTokenBalances: null, replacementBlockhash: null,
    returnData: null, unitsConsumed: next === "stale" ? 0n : 200_000n,
    cause: next === "stale" ? new SolanaError(SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND)
      : new SolanaError(SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED, { index: 3 }),
  });
}

async function setup(options: { pending?: () => boolean; lagging?: () => boolean } = {}) {
  /**
   * `plan`: what happens to the next sends. `count`: sends that reached the network. `signatures`: every send's.
   * `refuseOutcomeRead`: the outcome read that many reads from now is turned away (429).
   */
  const sends = { plan: [] as Next[], count: 0, signatures: [] as string[], refuseOutcomeRead: 0 };
  const log: string[] = [];
  const submission = getTaskSubmissionDiscriminatorBytes();
  const isSubmission = (data: Uint8Array | null) => data !== null && submission.every((byte, i) => data[i] === byte);
  world = await startWorld({
    earn: EARN,
    config: { log: line => log.push(line) },
    // While `pending`, the network has not told whether a send landed: its blockhash has not run out yet. While
    // `lagging`, the reads lag the chain: two empty status reads past the last valid height say "expired", and a
    // landed delivery's account is not seen yet.
    chain: base => ({ ...base,
      workOutcome: receipt => sends.refuseOutcomeRead > 0 && --sends.refuseOutcomeRead === 0
        ? Promise.reject(new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers: new Headers(), message: "Too Many Requests", statusCode: 429 }))
        : options.pending?.() ? Promise.resolve("pending" as const)
        : options.lagging?.() ? Promise.resolve("expired" as const) : base.workOutcome!(receipt),
      readAccount: async account => {
        const data = await base.readAccount(account);
        return options.lagging?.() && isSubmission(data) ? null : data;
      } }),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const next = sends.plan.shift() ?? null;
      sends.signatures.push(getSignatureFromTransaction(tx));
      if (next === "expire") world!.sandbox.market.expireBlockhash();
      if (next === "drop" || next === "expire") throw new Error("The connection closed before the network answered.");
      if (next === "stale" || next === "refuse") throw preflight(next);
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
  return { wallet, sandbox, id, task: job.task, sends, log };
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

it("sends a first Submit that never reached the network once more by itself, on a new blockhash, and it lands once", async () => {
  // 13:17 CET: a first Submit "expired after submission", never landed, and the one sent again by hand landed.
  const { wallet, id, task, sends, log } = await setup();
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const balances = await Promise.all(quote.balances.map(row => world!.balance(row.account)));
  const before = sends.signatures.length;
  sends.plan = ["expire"];
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  // Two signatures under the one yes: the one that ran out, then one on a new blockhash that landed.
  const tried = sends.signatures.slice(before);
  expect(tried).toHaveLength(2);
  expect(tried[0]).not.toBe(tried[1]);
  // Every balance moved as the quote said, once: only the second try reached the network.
  for (const [i, row] of quote.balances.entries())
    expect(await world!.balance(row.account) - balances[i]!).toBe(BigInt(row.net.lamports));
  expect(journal(id).openClaim).toBeNull();
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(await row(task)).toMatchObject({ status: "delivered" });
  expect(log.some(line => line.includes("did not reach the network; sending it once more on a new blockhash"))).toBe(true);
  expect(log.some(line => line.includes(`the submit ${tried[0]} did not go through: `) && line.includes("The connection closed before the network answered."))).toBe(true);
  // The yes is spent: it sends nothing more.
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
  expect(sends.signatures.length - before).toBe(2);
}, 30_000);

it("keeps a dropped first Submit pending and signs nothing more while only empty reads say it expired, until the chain proves it", async () => {
  // Review of 0.1.24 (P1): two empty status reads past the last valid height are not proof. The dropped send's
  // blockhash is still valid here, so its saved bytes could still land.
  const { wallet, id, task, sends } = await setup();
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["drop"];
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  expect(sends.signatures.length - before).toBe(1);
  const kept = journal(id).openClaim?.chosenAttempt;
  expect(kept?.signature).toBe(sends.signatures.at(-1));
  // Its exact bytes are kept with it, for that proof.
  expect(kept?.signedTransaction).toEqual(expect.any(String));
  expect((await wallet.openWork(id)).held?.canSubmit).toBe(false);
  // The blockhash runs out: now it is proven, cleared, and offered again; nothing was spent.
  world!.sandbox.market.expireBlockhash();
  await eventually(async () => journal(id).openClaim?.chosenAttempt === undefined, 10_000);
  expect((await wallet.quoteWork(id, task, "submit")).lastTry).toBe("not_landed");
  expect(sends.signatures.length - before).toBe(1);
}, 30_000);

it("never signs again a first Submit that landed while a lost answer and lagging reads hid it", async () => {
  // Review of 0.1.24 (P1): its answer was lost (as behind a 429), and status and account reads lag. Signing again
  // would cost another fee, or submit again if the buyer had asked for changes meanwhile.
  let lagging = false;
  const { wallet, id, task, sends } = await setup({ lagging: () => lagging });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["land-then-lose"];
  lagging = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  expect(sends.signatures.length - before).toBe(1);
  expect(journal(id).openClaim?.chosenAttempt?.signature).toBe(sends.signatures.at(-1));
  lagging = false;
  await eventually(async () => journal(id).submissions.length === 1, 10_000);
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(sends.signatures.length - before).toBe(1);
}, 30_000);

it("sends a first Submit the node refused for an unknown blockhash once more at once, while the network's status still says pending", async () => {
  // 19:20 CET: "Transaction simulation failed" with nothing more logged. A preflight refusal never leaves the node.
  let pending = false;
  const { wallet, id, task, sends, log } = await setup({ pending: () => pending });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["stale"];
  pending = true;
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  // Here the newest blockhash did not change, so the second try is the same transaction sent again: one signature.
  expect(sends.signatures.length - before).toBe(2);
  // What the node's simulation said is in the log, not only "Transaction simulation failed".
  expect(log.some(line => line.includes("SolanaError #-32002: Transaction simulation failed <- SolanaError #7050008: Blockhash not found"))).toBe(true);
  pending = false;
  await eventually(async () => journal(id).submissions.length === 1);
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
}, 30_000);

it("says at once that a Submit refused in its preflight for another reason was not sent, does not send it again, and logs why", async () => {
  let pending = false;
  const { wallet, id, task, sends, log } = await setup({ pending: () => pending });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const worker = await world!.balance(quote.job.worker);
  const before = sends.signatures.length;
  sends.plan = ["refuse"];
  pending = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(
    "The submission did not reach the network. Nothing was sent and nothing was spent. Submit it again.");
  // One try only: the same simulation would fail the same way.
  expect(sends.signatures.length - before).toBe(1);
  expect(journal(id).openClaim?.chosenAttempt).toBeUndefined();
  expect(await world!.balance(quote.job.worker)).toBe(worker);
  const line = log.find(entry => entry.includes("did not go through"));
  expect(line).toContain("Computational budget exceeded (instruction #4); 200000 compute units");
  expect(line).toContain("program logs: Program log: Instruction: SubmitTaskResult | Program consumed 200000 of 200000 compute units");
  pending = false;
  expect((await wallet.quoteWork(id, task, "submit")).lastTry).toBe("not_landed");
}, 30_000);

it("says a Submit whose two tries never reached the network did not go through, offers it again at once, and sends the next one once", async () => {
  const { wallet, id, task, sends } = await setup();
  await roomResult(id, task);
  const first = await wallet.quoteWork(id, task, "submit");
  expect(first.lastTry).toBeUndefined();
  const worker = await world!.balance(first.job.worker);
  // Each try is dropped and its blockhash runs out, so the chain proves it never landed.
  sends.plan = ["expire", "expire"];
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
  sends.plan = ["drop"];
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
  // Its blockhash runs out and it never landed: Market learns it by itself and says so, with no refresh. Not before
  // (0.1.24): until then the dropped send could still land.
  const events: WalletEvent[] = [];
  const stop = wallet.on(event => events.push(event));
  world!.sandbox.market.expireBlockhash();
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
  sends.plan = ["drop"];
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
  world!.sandbox.market.expireBlockhash();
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
  sends.plan = ["land-then-lose"];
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
  sends.plan = ["drop"];
  await expect(wallet.decideWork(claim.id, true)).rejects.toThrow(
    "The take did not reach the network. Nothing was sent and nothing was spent. Take it again.");
  // Never taken: the job is free again, and its next Take card says the last try did not go through.
  expect(journal(id).openClaim).toBeNull();
  expect((await wallet.openWork(id)).jobs.map(job => job.task)).toEqual([task]);
  const retake = await wallet.quoteWork(id, task, "claim");
  expect(retake.lastTry).toBe("not_landed");
  await wallet.decideWork(retake.id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
  // A release whose outcome is not known yet is kept and said, and its row says so.
  const release = await wallet.quoteWork(id, task, "release");
  sends.plan = ["drop"];
  pending = true;
  await expect(wallet.decideWork(release.id, true)).rejects.toThrow(
    "The release was sent, but the network has not confirmed it yet. Market checks again by itself. If it did not go through, you can give the job back again.");
  expect(await row(task)).toMatchObject({ sending: "release", statusText: "Giving the job back. Waiting for the network to confirm." });
  expect((await wallet.openWork(id)).held?.canRelease).toBe(false);
  world!.sandbox.market.expireBlockhash();
  pending = false;
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
  expect((await wallet.quoteWork(id, task, "release")).lastTry).toBe("not_landed");
  expect(journal(id).submissions).toEqual([]);
}, 30_000);

it("holds a claim that landed although its send had no answer, and the room starts on it", async () => {
  const { wallet, id, task, sends } = await setup();
  const claim = await wallet.quoteWork(id, task, "claim");
  sends.plan = ["land-then-lose"];
  expect(await wallet.decideWork(claim.id, true)).toEqual({ approved: true });
  expect(journal(id).openClaim).toMatchObject({ task, phase: expect.stringMatching(/^(claimed|executed)$/) });
  expect(await eventually(async () => (await wallet.openWork(id)).held?.resultHash)).toMatch(/^[a-f0-9]{64}$/);
}, 30_000);

it("settles at once a send the wallet knows never reached the network, while the network's status still says pending", async () => {
  let pending = false;
  let neverLands = false;
  const sends = { plan: [] as Next[], count: 0, tried: 0 };
  world = await startWorld({
    earn: EARN,
    chain: base => ({ ...base,
      workOutcome: receipt => pending ? Promise.resolve("pending" as const) : base.workOutcome!(receipt),
      sendNeverLands: async receipt => neverLands || base.sendNeverLands!(receipt) }),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const next = sends.plan.shift() ?? null;
      sends.tried++;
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
  // status cannot say yet: proof that it never lands is enough, at once. So for its second try, sent by itself.
  sends.plan = ["drop", "drop"];
  pending = true;
  neverLands = true;
  const before = sends.tried;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(
    "The submission did not reach the network. Nothing was sent and nothing was spent. Submit it again.");
  expect(sends.tried - before).toBe(2);
  expect(journal(id).openClaim?.chosenAttempt).toBeUndefined();
  expect((await wallet.openWork(id)).held?.canSubmit).toBe(true);
}, 30_000);

it("still sends the second try when the charge check after the first is turned away", async () => {
  // Review of 0.1.24: that check runs between the two tries; a 429 on it ended the yes with a network error, and the
  // second try never started. Its charge stays reserved for the next check.
  const { wallet, id, task, sends, log } = await setup();
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["expire"];
  // The first outcome read settles the first try; the next one is the charge check.
  sends.refuseOutcomeRead = 2;
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(sends.refuseOutcomeRead).toBe(0);
  expect(sends.signatures.length - before).toBe(2);
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(log.some(line => line.includes("checking the submit's charge: SolanaError #8100002: HTTP error (429)"))).toBe(true);
}, 30_000);
