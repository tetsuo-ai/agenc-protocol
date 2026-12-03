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
// preflight) and each one sent again by hand landed. A first Submit or Give back the node refused in its preflight
// for a blockhash it did not know never left the node: it now goes once more by itself, under the same yes, on a new
// blockhash. After an expiry nothing is signed again by itself (lead decision after review): the attempt stays with
// the wallet's own look and the card comes back with words, as in 0.1.23. At most one try lands.
import { afterEach, expect, it } from "vitest";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import {
  getSignatureFromTransaction, SolanaError, SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
} from "@solana/kit";
import { loadState, saveState } from "@tetsuo-ai/agenc-worker";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, getTaskSubmissionDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import type { WalletEvent } from "../src/client/protocol.js";
import type { WalletState } from "../src/store.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };
const EARN = { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 };

/**
 * What the network does with the next sends, in order: "drop" one without an answer, "expire" (drop it, and its
 * blockhash runs out before it could land), "land" it and lose the answer, or refuse it in the node's preflight,
 * before it is passed on: "stale" for a blockhash the node does not know, "ran-out" for one that ran out (so the
 * next try reads a new one), "refuse" for a simulation that fails (out of compute units).
 */
type Next = "drop" | "expire" | "land-then-lose" | "stale" | "ran-out" | "refuse" | null;

/** A node's preflight refusal as Kit reads it from the RPC's -32002 answer. */
function preflight(next: "stale" | "refuse"): SolanaError {
  return new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, {
    accounts: null, fee: null, loadedAccountsDataSize: null, loadedAddresses: null,
    logs: next === "stale" ? [] : [`Program ${AGENC_COORDINATION_PROGRAM_ADDRESS} invoke [1]`, "Program log: Instruction: SubmitTaskResult",
      `Program ${AGENC_COORDINATION_PROGRAM_ADDRESS} consumed 200000 of 200000 compute units`],
    postBalances: null, postTokenBalances: null, preBalances: null, preTokenBalances: null, replacementBlockhash: null,
    returnData: null, unitsConsumed: next === "stale" ? 0n : 200_000n,
    cause: next === "stale" ? new SolanaError(SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND)
      : new SolanaError(SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED, { index: 3 }),
  });
}

/** The signatures of the work charges the agent holds now. */
function heldCharges(id: string): string[] {
  const state = JSON.parse(readFileSync(path.join(world!.dataDir, "state.json"), "utf8")) as WalletState;
  return state.agents[id]!.refills.flatMap(charge => charge.work && charge.signature ? [charge.signature] : []);
}

async function setup(options: { pending?: () => boolean; lagging?: () => boolean; unreadable?: () => boolean } = {}) {
  /**
   * `plan`: what happens to the next sends. `count`: sends that reached the network. `signatures`: every send's.
   * `held`: the work charges the agent held at each send. `refuseOutcomeRead`: the outcome read that many reads from
   * now is turned away (429).
   */
  const sends = { plan: [] as Next[], count: 0, signatures: [] as string[], held: [] as string[][], refuseOutcomeRead: 0, id: "" };
  const log: string[] = [];
  const submission = getTaskSubmissionDiscriminatorBytes();
  const isSubmission = (data: Uint8Array | null) => data !== null && submission.every((byte, i) => data[i] === byte);
  const refused = () => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers: new Headers(), message: "Too Many Requests", statusCode: 429 });
  world = await startWorld({
    earn: EARN,
    config: { log: line => log.push(line) },
    // While `pending`, the network has not told whether a send landed: its blockhash has not run out yet. While
    // `lagging`, the reads lag the chain: two empty status reads past the last valid height say "expired", and a
    // landed delivery's account is not seen yet. While `unreadable`, every status read is turned away (429).
    chain: base => ({ ...base,
      workOutcome: receipt => (sends.refuseOutcomeRead > 0 && --sends.refuseOutcomeRead === 0) || options.unreadable?.()
        ? Promise.reject(refused())
        : options.pending?.() ? Promise.resolve("pending" as const)
        : options.lagging?.() ? Promise.resolve("expired" as const) : base.workOutcome!(receipt),
      readAccount: async account => {
        const data = await base.readAccount(account);
        return options.lagging?.() && isSubmission(data) ? null : data;
      } }),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const next = sends.plan.shift() ?? null;
      sends.signatures.push(getSignatureFromTransaction(tx));
      if (sends.id) sends.held.push(heldCharges(sends.id));
      if (next === "expire" || next === "ran-out") world!.sandbox.market.expireBlockhash();
      if (next === "drop" || next === "expire") throw new Error("The connection closed before the network answered.");
      if (next === "stale" || next === "ran-out" || next === "refuse") throw preflight(next === "refuse" ? next : "stale");
      sends.count++;
      const result = await base.sendAndConfirm(tx, guard);
      if (next === "land-then-lose") throw new Error("The connection closed after the network confirmed it.");
      return result;
    } }),
  });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  sends.id = id;
  wallet.chooseWork(id, true);
  const job = await sandbox.postOpenJob({ title: "Write a haiku about autumn leaves", instructions: "Write one haiku.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  return { wallet, sandbox, id, task: job.task, job, sends, log };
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

it("sends a first Submit the node refused for a blockhash that ran out once more by itself, on a new one, reading nothing first", async () => {
  // 19:20 CET: "Transaction simulation failed", and the one sent again by hand landed. Review of 0.1.24: reads between
  // the two tries (the first try's status, the charge check) could be turned away (429), and the first try's charge,
  // still held, could make the second try's balance check refuse it. The refusal itself proves the first try never
  // left the node: its charge goes with it, and nothing is read before the second try.
  const { wallet, id, task, sends, log } = await setup();
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const balances = await Promise.all(quote.balances.map(row => world!.balance(row.account)));
  const before = sends.signatures.length;
  sends.plan = ["ran-out"];
  sends.refuseOutcomeRead = 1;
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  // Two signatures under the one yes: the refused one, then one on a new blockhash that landed.
  const tried = sends.signatures.slice(before);
  expect(tried).toHaveLength(2);
  expect(tried[0]).not.toBe(tried[1]);
  // When the second try went out, only its own charge was held.
  expect(sends.held.at(-1)).toEqual([tried[1]]);
  // Every balance moved as the quote said, once: only the second try reached the network.
  for (const [i, row] of quote.balances.entries())
    expect(await world!.balance(row.account) - balances[i]!).toBe(BigInt(row.net.lamports));
  expect(journal(id).openClaim).toBeNull();
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(await row(task)).toMatchObject({ status: "delivered" });
  expect(log.some(line => line.includes("the node refused the submit before passing it on; sending it once more on a new blockhash"))).toBe(true);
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
  expect(log.some(line => line.includes("SolanaError #-32002 (preflight refused) unitsConsumed 0 <- SolanaError #7050008 (blockhash not found)"))).toBe(true);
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
  expect(line).toContain("SolanaError #-32002 (preflight refused) unitsConsumed 200000 <- SolanaError #4615038 (compute budget exceeded) index 3");
  expect(line).toContain("program logs: AgenC invoke [1] | Instruction: SubmitTaskResult | AgenC consumed 200000 of 200000 compute units");
  pending = false;
  expect((await wallet.quoteWork(id, task, "submit")).lastTry).toBe("not_landed");
}, 30_000);

it("says a Submit that never reached the network did not go through, signs nothing more by itself, offers it again at once, and sends the next one once", async () => {
  // 13:17 CET: a first Submit "expired after submission", never landed, and the one sent again by hand landed. Lead
  // decision after review of 0.1.24: an expiry, even one the chain proves, is no reason to sign again by itself.
  const { wallet, id, task, sends, log } = await setup();
  await roomResult(id, task);
  const first = await wallet.quoteWork(id, task, "submit");
  expect(first.lastTry).toBeUndefined();
  const worker = await world!.balance(first.job.worker);
  // The try is dropped and its blockhash runs out, so the chain proves it never landed.
  sends.plan = ["expire"];
  const before = sends.count;
  const signed = sends.signatures.length;
  await expect(wallet.decideWork(first.id, true)).rejects.toThrow(
    "The submission did not reach the network. Nothing was sent and nothing was spent. Submit it again.");
  expect(sends.signatures.length - signed).toBe(1);
  // Its kind only: an error's own words stay out of the log.
  expect(log).toContain(`earn ${id}: the submit ${sends.signatures.at(-1)} did not go through: AgencError <- Error`);
  expect(log.some(line => line.includes("once more"))).toBe(false);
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
  // status cannot say yet: proof that it never lands is enough to say so at once, never to sign again by itself.
  sends.plan = ["drop"];
  pending = true;
  neverLands = true;
  const before = sends.tried;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(
    "The submission did not reach the network. Nothing was sent and nothing was spent. Submit it again.");
  expect(sends.tried - before).toBe(1);
  expect(journal(id).openClaim?.chosenAttempt).toBeUndefined();
  expect((await wallet.openWork(id)).held?.canSubmit).toBe(true);
}, 30_000);

it("keeps a Submit saved without its bytes (0.1.23) pending once its blockhash runs out, unless its charge kept them", async () => {
  // Lead decision after review of 0.1.24: empty status reads past the last valid height do not prove a send never
  // lands; its saved bytes can. A Submit that 0.1.23 saved has none in the job's journal.
  let pending = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  sends.plan = ["drop"];
  pending = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  const signature = journal(id).openClaim!.chosenAttempt!.signature;
  await wallet.close();
  // As 0.1.23 saved it: no bytes in the journal, none with its charge.
  const saved = journal(id);
  delete saved.openClaim!.chosenAttempt!.signedTransaction;
  saveState(path.join(world!.dataDir, "earn", id), saved);
  const file = path.join(world!.dataDir, "state.json");
  const records = JSON.parse(readFileSync(file, "utf8")) as WalletState;
  const charge = records.agents[id]!.refills.find(row => row.signature === signature)!;
  const bytes = charge.work!.signedTransaction!;
  delete charge.work!.signedTransaction;
  writeFileSync(file, JSON.stringify(records));
  world!.sandbox.market.expireBlockhash();
  pending = false;
  world!.wallet = await world!.reopen({ chosenStepCheckMs: 50 });
  await eventually(async () => (await world!.wallet.openWork(id).catch(() => null))?.held);
  expect(await row(task)).toMatchObject({ sending: "submit" });
  // Its status now reads as run out, again and again, and nothing proves it never landed: it stays.
  await new Promise(resolve => setTimeout(resolve, 1_500));
  expect(journal(id).openClaim?.chosenAttempt?.signature).toBe(signature);
  // Its charge kept the bytes: proven, cleared, and offered again. Nothing more was signed.
  await world!.wallet.close();
  charge.work!.signedTransaction = bytes;
  writeFileSync(file, JSON.stringify(records));
  world!.wallet = await world!.reopen({ chosenStepCheckMs: 50 });
  await eventually(async () => journal(id).openClaim?.chosenAttempt === undefined, 10_000);
  expect((await world!.wallet.quoteWork(id, task, "submit")).lastTry).toBe("not_landed");
  expect(sends.signatures.at(-1)).toBe(signature);
}, 30_000);

it("records a Submit that landed while every status read is turned away, from its delivery on chain", async () => {
  // Review of 0.1.24: a status read that failed skipped the accounts, so a landed Submit stayed pending.
  let unreadable = false;
  const { wallet, id, task, sends } = await setup({ unreadable: () => unreadable });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["land-then-lose"];
  unreadable = true;
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(sends.signatures.length - before).toBe(1);
  expect(journal(id).openClaim).toBeNull();
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
}, 30_000);

it("finds by itself, on chain, a Submit that landed while its status still says pending", async () => {
  // Review of 0.1.24: the wallet's own look read only the status, so a landed Submit whose status lagged stayed
  // pending until the worker's own loop came round.
  let pending = false;
  let lagging = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending, lagging: () => lagging });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["land-then-lose"];
  pending = true;
  lagging = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  await wallet.close();
  // The worker now reconciles only every 10 minutes: only the wallet's own look can settle the step.
  world!.wallet = await world!.reopen({ earn: { ...EARN, pollIntervalMs: 600_000 }, chosenStepCheckMs: 50 });
  await eventually(async () => (await world!.wallet.openWork(id).catch(() => null))?.held);
  expect(await row(task)).toMatchObject({ sending: "submit" });
  // The worker's first pass on reopening is over before the delivery can be read.
  await new Promise(resolve => setTimeout(resolve, 1_000));
  lagging = false;
  await eventually(async () => journal(id).submissions.length === 1, 10_000);
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(sends.signatures.length - before).toBe(1);
}, 30_000);

it("records a Submit that landed and was already sent back for changes while its status said pending", async () => {
  // Review of 0.1.24: a matching delivery the buyer had already sent back for changes was not taken as landed, so
  // the job waited on a step that had gone through.
  let pending = false;
  let lagging = false;
  const { wallet, id, task, job, sends } = await setup({ pending: () => pending, lagging: () => lagging });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["land-then-lose"];
  pending = true;
  lagging = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  await job.requestChanges();
  lagging = false;
  await eventually(async () => journal(id).submissions.length === 1, 10_000);
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  // The Submit and the buyer's request for changes: nothing was signed again.
  expect(sends.signatures.length - before).toBe(2);
}, 30_000);

it("lets the worker go when a Give back's claim is closed on chain while its status still says pending", async () => {
  // Review of 0.1.24: a Give back was settled from its status alone, so a landed one could hold the worker.
  let pending = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending });
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
  const release = await wallet.quoteWork(id, task, "release");
  const before = sends.signatures.length;
  sends.plan = ["land-then-lose"];
  pending = true;
  expect(await wallet.decideWork(release.id, true)).toEqual({ approved: true });
  expect(sends.signatures.length - before).toBe(1);
  expect(journal(id).openClaim).toBeNull();
  expect((await wallet.openWork(id)).held).toBeFalsy();
}, 30_000);
