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
// preflight) and each one sent again by hand landed. Nothing is signed again without the person (lead decision after
// review): not after an expiry, nor after a refusal, which does not prove the bytes never reached the network. The
// attempt keeps its record and its charge until it is known, and the card comes back on the 0.1.23 rule, with words.
import { afterEach, expect, it } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import {
  getSignatureFromTransaction, SolanaError, type Address, type ReadonlyUint8Array, SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
} from "@solana/kit";
import { loadState, saveState } from "@tetsuo-ai/agenc-worker";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, getTaskClaimDiscriminatorBytes, getTaskSubmissionDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import type { WalletEvent } from "../src/client/protocol.js";
import { createRpcChain, type Chain } from "../src/chain.js";
import { RpcLimit } from "../src/rpc-limit.js";
import { WalletError } from "../src/errors.js";
import type { WalletState } from "../src/store.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const executor = { argv: [process.execPath, "-e", "require('node:fs').writeSync(1, 'Room output')", "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };
const EARN = { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 };

/**
 * What the network does with the next sends, in order: "drop" one without an answer, "expire" (drop it, and its
 * blockhash runs out before it could land), "land" it and lose the answer, refuse it in the node's preflight ("stale"
 * for a blockhash the node does not know, "refuse" for a simulation that fails, out of compute units), or
 * "drop-behind": drop it, and from then on every read comes from nodes behind the claim's creation.
 */
type Next = "drop" | "expire" | "land-then-lose" | "stale" | "refuse" | "drop-behind" | null;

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

/** A connection turning a call away, with words it chose that carry its key. */
const KEY = "s3cr3tVALUE0123456789";
const turnedAway = () => new WalletError("NETWORK", "The network could not be reached. Try again in a moment.", {
  cause: new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers: new Headers(), message: `Too Many Requests; X-API-Key: ${KEY}`, statusCode: 429 }) });

async function setup(options: { pending?: (receipt: { signedTransaction?: string }) => boolean; lagging?: () => boolean; unreadable?: () => boolean;
  unproven?: () => boolean; clockRead?: () => Promise<void> } = {}) {
  /**
   * `plan`: what happens to the next sends. `count`: sends that reached the network. `signatures`: every send's.
   * `refuseOutcomeRead`: the outcome read that many reads from now is turned away (429). `behind`: reads come from
   * nodes behind the claim's creation. `unreadAfterLoss`: after a send whose answer is lost, that many reads of its
   * delivery are turned away. `unreadAll`: every read of a claim or a delivery is turned away. `statusTurnedAway`:
   * every status read is turned away, in words that carry the connection's key.
   */
  const sends = { plan: [] as Next[], count: 0, signatures: [] as string[], refuseOutcomeRead: 0, behind: false,
    unreadAfterLoss: 0, unread: 0, unreadAll: false, statusTurnedAway: false };
  const log: string[] = [];
  const submission = getTaskSubmissionDiscriminatorBytes();
  const claim = getTaskClaimDiscriminatorBytes();
  const is = (kind: ReadonlyUint8Array, data: Uint8Array | null) => data !== null && kind.every((byte, i) => data[i] === byte);
  const refused = () => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers: new Headers(), message: "Too Many Requests", statusCode: 429 });
  world = await startWorld({
    earn: EARN,
    config: { log: line => log.push(line) },
    // While `pending`, the network has not told whether a send landed: its blockhash has not run out yet. While
    // `lagging`, the reads lag the chain: two empty status reads past the last valid height say "expired", and a
    // landed delivery's account is not seen yet. While `unreadable`, every status read is turned away (429). Every
    // single-account reader (a finalized one too, where there is one) sees what such reads see. While `unproven`, no
    // send can be proven never to land (the payer's history does not reach back far enough).
    chain: base => {
      const read = (reader: (account: Address) => Promise<Uint8Array | null>) => async (account: Address) => {
        const data = await reader(account);
        if ((is(claim, data) || is(submission, data)) && sends.unreadAll) throw turnedAway();
        if (is(submission, data) && sends.unread > 0) {
          sends.unread -= 1;
          throw refused();
        }
        return (options.lagging?.() && is(submission, data)) || (sends.behind && is(claim, data)) ? null : data;
      };
      const readers = Object.fromEntries(Object.entries(base).flatMap(([key, value]) => /^read(Finalized)?Account$/.test(key) &&
        typeof value === "function" ? [[key, read(account => (value as Chain["readAccount"]).call(base, account))]] : []));
      return { ...base, ...readers,
        ...(options.clockRead && { async clusterTime() { await options.clockRead!(); return base.clusterTime(); } }),
        sendNeverLands: receipt => options.unproven?.() ? Promise.resolve(false) : base.sendNeverLands!(receipt),
        workOutcome: receipt => sends.statusTurnedAway ? Promise.reject(turnedAway())
          : (sends.refuseOutcomeRead > 0 && --sends.refuseOutcomeRead === 0) || options.unreadable?.() ? Promise.reject(refused())
          : options.pending?.(receipt) ? Promise.resolve("pending" as const)
          : options.lagging?.() ? Promise.resolve("expired" as const) : base.workOutcome!(receipt) } as Chain;
    },
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const next = sends.plan.shift() ?? null;
      sends.signatures.push(getSignatureFromTransaction(tx));
      if (next === "expire") world!.sandbox.market.expireBlockhash();
      if (next === "drop-behind") sends.behind = true;
      if (next === "drop" || next === "expire" || next === "drop-behind") throw new Error("The connection closed before the network answered.");
      if (next === "stale" || next === "refuse") throw preflight(next);
      sends.count++;
      const result = await base.sendAndConfirm(tx, guard);
      if (next === "land-then-lose") {
        sends.unread = sends.unreadAfterLoss;
        throw new Error("The connection closed after the network confirmed it.");
      }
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

it.each(["claim", "submit"] as const)("retries a short refusal on the approved %s clock read before signing once", async action => {
  let now = 0;
  const reads: number[] = [];
  const decision = new AsyncLocalStorage<boolean>();
  const rpc = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid",
    limit: new RpcLimit({ ratePerSecond: Infinity, burst: 1, now: () => now, sleep: async ms => { now += ms; } }),
    transport: async ({ payload }) => {
      reads.push(now);
      if (reads.length === 1) throw turnedAway().cause;
      return { jsonrpc: "2.0", id: (payload as { id: string }).id, result: { context: { slot: 1 }, value: 1 } } as never;
    },
  });
  const { wallet, id, task, sends } = await setup({
    clockRead: async () => {
      if (decision.getStore() && !reads.length) await rpc.getBalance(AGENC_COORDINATION_PROGRAM_ADDRESS);
    },
  });
  if (action === "submit") await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, action);
  const before = sends.signatures.length;
  await expect(decision.run(true, () => wallet.decideWork(quote.id, true))).resolves.toEqual({ approved: true });
  expect(reads).toEqual([0, 1_000]);
  expect(sends.signatures.length - before).toBe(1);
  if (action === "claim") expect(journal(id).openClaim?.task).toBe(task);
  else expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
}, 30_000);

it("never signs again a first Submit that landed while a lost answer and lagging reads hid it", async () => {
  // Review of 0.1.24 (P1): its answer was lost (as behind a 429), and status and account reads lag. On the 0.1.23
  // rule its card comes back and the person decides; nothing is signed again by itself, and once the reads catch up
  // the delivery is recorded.
  let lagging = false;
  const { wallet, id, task, sends, log } = await setup({ lagging: () => lagging });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["land-then-lose"];
  lagging = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/not confirmed it yet/);
  expect(log.some(line => line.includes("did not go through"))).toBe(false);
  expect(journal(id).openClaim?.chosenAttempt?.signature).toBe(sends.signatures.at(-1));
  expect(sends.signatures.length - before).toBe(1);
  lagging = false;
  await eventually(async () => journal(id).submissions.length === 1, 10_000);
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(sends.signatures.length - before).toBe(1);
}, 30_000);

it("keeps a first Submit the node refused in its preflight, and its charge, and signs nothing more by itself", async () => {
  // 19:20 CET: "Transaction simulation failed" with nothing more logged, and the one sent again by hand landed. Lead
  // decision after review of 0.1.24: a refusal does not prove the bytes never reached the network (a gateway can lose
  // one node's answer and pass them to another node that refuses them). Nothing is signed again without the person.
  let pending = false;
  const { wallet, id, task, sends, log } = await setup({ pending: () => pending });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["stale"];
  pending = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  expect(sends.signatures.length - before).toBe(1);
  const signature = sends.signatures.at(-1)!;
  expect(journal(id).openClaim?.chosenAttempt?.signature).toBe(signature);
  expect(heldCharges(id)).toEqual([signature]);
  // What the node's simulation said is in the log, not only "Transaction simulation failed".
  expect(log.some(line => line.includes("SolanaError #-32002 (preflight refused) unitsConsumed 0 <- SolanaError #7050008 (blockhash not found)"))).toBe(true);
  // Its blockhash runs out: proven never landed, the card comes back, and the person's next yes sends it once.
  world!.sandbox.market.expireBlockhash();
  pending = false;
  await eventually(async () => journal(id).openClaim?.chosenAttempt === undefined, 10_000);
  const again = await wallet.quoteWork(id, task, "submit");
  expect(again.lastTry).toBe("not_landed");
  expect(await wallet.decideWork(again.id, true)).toEqual({ approved: true });
  expect(sends.signatures.length - before).toBe(2);
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
}, 30_000);

it("keeps a Submit refused in its preflight for another reason until it is known, does not send it again, and logs why", async () => {
  let pending = false;
  const { wallet, id, task, sends, log } = await setup({ pending: () => pending });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const worker = await world!.balance(quote.job.worker);
  const before = sends.signatures.length;
  sends.plan = ["refuse"];
  pending = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  // One try only, kept until it is known: a refusal alone proves nothing (lead decision after review of 0.1.24).
  expect(sends.signatures.length - before).toBe(1);
  expect(journal(id).openClaim?.chosenAttempt?.signature).toBe(sends.signatures.at(-1));
  expect(await world!.balance(quote.job.worker)).toBe(worker);
  const line = log.find(entry => entry.includes("awaiting confirmation"));
  expect(log.some(entry => entry.includes("did not go through"))).toBe(false);
  expect(line).toContain("SolanaError #-32002 (preflight refused) unitsConsumed 200000 <- SolanaError #4615038 (compute budget exceeded) index 3");
  expect(line).toContain("program logs: AgenC invoke [1] | Instruction: SubmitTaskResult | AgenC consumed 200000 of 200000 compute units");
  world!.sandbox.market.expireBlockhash();
  pending = false;
  await eventually(async () => journal(id).openClaim?.chosenAttempt === undefined, 10_000);
  expect((await wallet.quoteWork(id, task, "submit")).lastTry).toBe("not_landed");
  expect(sends.signatures.length - before).toBe(1);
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
  const { wallet, id, task, sends, log } = await setup();
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  sends.plan = ["land-then-lose"];
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(log.some(entry => entry.includes("did not go through"))).toBe(false);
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

it("brings back the card of a Submit saved without its bytes (0.1.23) once its blockhash runs out, as 0.1.23 did", async () => {
  // Lead decision after review of 0.1.24: nothing is signed again without the person, so the card comes back on the
  // 0.1.23 rule (a blockhash run out by the confirmed height, and no status for the signature with history), with no
  // proof from the payer's finalized history and no saved bytes needed; even when the charge that kept them is gone.
  let pending = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending, unproven: () => true });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  sends.plan = ["drop"];
  pending = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  const signature = journal(id).openClaim!.chosenAttempt!.signature;
  await wallet.close();
  // As 0.1.23 saved it: no bytes in the journal, and no charge left with them.
  const saved = journal(id);
  delete saved.openClaim!.chosenAttempt!.signedTransaction;
  saveState(path.join(world!.dataDir, "earn", id), saved);
  const file = path.join(world!.dataDir, "state.json");
  const records = JSON.parse(readFileSync(file, "utf8")) as WalletState;
  records.agents[id]!.refills = records.agents[id]!.refills.filter(row => row.signature !== signature);
  writeFileSync(file, JSON.stringify(records));
  world!.sandbox.market.expireBlockhash();
  pending = false;
  world!.wallet = await world!.reopen({ chosenStepCheckMs: 50 });
  await eventually(async () => journal(id).openClaim?.chosenAttempt === undefined, 10_000);
  expect((await world!.wallet.quoteWork(id, task, "submit")).lastTry).toBe("not_landed");
  expect(sends.signatures.at(-1)).toBe(signature);
}, 30_000);

it("records a Submit that landed while every status read is turned away, from its delivery on chain", async () => {
  // Review of 0.1.24: a status read that failed skipped the accounts, so a landed Submit stayed pending.
  let unreadable = false;
  const { wallet, id, task, sends, log } = await setup({ unreadable: () => unreadable });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const before = sends.signatures.length;
  sends.plan = ["land-then-lose"];
  unreadable = true;
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(sends.signatures.length - before).toBe(1);
  expect(journal(id).openClaim).toBeNull();
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(await row(task)).toMatchObject({ status: "delivered" });
  expect(log.some(line => line.includes("did not go through"))).toBe(false);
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

it("never lets the worker go from a claim it cannot see while its Give back's status still says pending", async () => {
  // Review of 0.1.24: two reads from nodes behind the claim's creation answered "no claim", and a Give back that never
  // landed was taken as landed: the worker let go of a live claim. A Give back settles from its status only.
  let pending = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending });
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
  const release = await wallet.quoteWork(id, task, "release");
  const before = sends.signatures.length;
  sends.plan = ["drop-behind"];
  pending = true;
  await expect(wallet.decideWork(release.id, true)).rejects.toThrow(/has not confirmed it yet/);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(journal(id).openClaim).toMatchObject({ task, chosenAttempt: { signature: sends.signatures.at(-1) } });
  expect(journal(id).failedJobs).toEqual([]);
  // The reads catch up and its blockhash runs out: never landed, and the Give back comes back.
  sends.behind = false;
  world!.sandbox.market.expireBlockhash();
  pending = false;
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease, 10_000);
  expect(sends.signatures.length - before).toBe(1);
}, 30_000);

it("logs a chosen step's failed check by its kind and codes, never in the connection's words", async () => {
  // Review of 0.1.24: a settlement read's error reached the service log in its own words, which a connection can fill
  // with its key.
  const { wallet, id, task, sends, log } = await setup();
  const claim = await wallet.quoteWork(id, task, "claim");
  sends.plan = ["drop"];
  // Every status read is turned away, in words that carry the connection's key: here, the check after the take.
  sends.statusTurnedAway = true;
  await wallet.decideWork(claim.id, true).catch(() => null);
  sends.statusTurnedAway = false;
  expect(log.find(entry => entry.includes("checking a chosen step:")))
    .toBe(`earn ${id}: checking a chosen step: WalletError NETWORK <- SolanaError #8100002 (HTTP error) statusCode 429`);
}, 30_000);

it("still reads a Submit's status when the read of its delivery is turned away", async () => {
  // Review of 0.1.24: a 429 on a fallback account read ended the settlement before the status was read.
  const { wallet, id, task, sends } = await setup();
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  sends.plan = ["land-then-lose"];
  sends.unreadAfterLoss = 1;
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(sends.unread).toBe(0);
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
}, 30_000);

it("brings a refused Give back's card back once its blockhash runs out, with no proof from finalized history", async () => {
  // Review of 0.1.24 (P1): the card waited for the payer's finalized history to prove the bytes never landed; while
  // it could not, the pending attempt blocked a new Give back and its deposit's refund time could pass.
  let pending = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending, unproven: () => true });
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
  const release = await wallet.quoteWork(id, task, "release");
  const before = sends.signatures.length;
  sends.plan = ["stale"];
  pending = true;
  await expect(wallet.decideWork(release.id, true)).rejects.toThrow(/has not confirmed it yet/);
  world!.sandbox.market.expireBlockhash();
  pending = false;
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease, 10_000);
  expect((await wallet.quoteWork(id, task, "release")).lastTry).toBe("not_landed");
  expect(sends.signatures.length - before).toBe(1);
}, 30_000);

it("lets the worker go when the network confirms its Give back, even while status reads are turned away", async () => {
  // Review of 0.1.24: after a confirmed Give back the worker asked for its status again; with those reads turned
  // away (429) it stayed pending, and the job held, although the network had confirmed it.
  let unreadable = false;
  const { wallet, id, task } = await setup({ unreadable: () => unreadable });
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
  const release = await wallet.quoteWork(id, task, "release");
  unreadable = true;
  expect(await wallet.decideWork(release.id, true)).toEqual({ approved: true });
  expect(journal(id).openClaim).toBeNull();
  expect(journal(id).failedJobs).toMatchObject([{ task, cause: "released", claimReleased: true }]);
}, 30_000);

it("settles a Submit on restart from its status while the reads of its claim and delivery are turned away", async () => {
  // Review of 0.1.24: restart's reconciliation read the claim, the job and the delivery first, and one turned away
  // ended it before the status was read.
  let pending = false;
  let lagging = false;
  const { wallet, id, task, sends } = await setup({ pending: () => pending, lagging: () => lagging });
  await roomResult(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  sends.plan = ["land-then-lose"];
  pending = true;
  lagging = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/has not confirmed it yet/);
  await wallet.close();
  // The status says landed now. Only the worker's own reconciliation looks: the wallet's own look waits ten minutes.
  pending = false;
  lagging = false;
  sends.unreadAll = true;
  world!.wallet = await world!.reopen({ chosenStepCheckMs: 600_000 });
  await eventually(async () => journal(id).submissions.length === 1, 10_000);
  sends.unreadAll = false;
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
}, 30_000);

it("keeps a Submit the buyer accepted while its reply was lost and no status was left, and tracks its payout", async () => {
  // Review of 0.1.24 (P1): acceptance closed the claim and the delivery's accounts, and a status read past the
  // blockhash said nothing of the send: the expiry rule cleared the delivery, and the paid job left the worker's ledger.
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
  // The buyer accepts before the worker looks again, and no status is left for the send: it reads as run out.
  await job.approve();
  pending = false;
  await eventually(async () => journal(id).submissions.length === 1, 10_000);
  expect(journal(id).submissions.map(entry => entry.task)).toEqual([task]);
  expect(journal(id).failedJobs).toEqual([]);
  // The Submit and the buyer's acceptance: nothing was signed again.
  expect(sends.signatures.length - before).toBe(2);
}, 30_000);
