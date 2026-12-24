// 0.1.23 (owner's mainnet test, 2026-12-03, "Write a haiku about spring rain"): the person said yes to "Take job for
// $0.45". About 50 s later the wallet answered only "The worker could not confirm this action. Refresh the jobs before
// trying again." (its cause: "The worker could not confirm the claim. Refresh the jobs list."). The claim never
// landed and nothing moved: the take had ended before its claim was handed to the network, and the worker dropped
// why. One way the code ends a take so: the dollar price the room's budget was set at moved before the send (the
// wallet reads it again for the yes), and the take's admission refused it. Now such a take says it did not reach the
// network, logs why, and its card comes back by itself; a take the network has not confirmed says "Taking the job.";
// its row says so from the moment its claim is written ahead; a read of the claim that fails after the send keeps it
// pending, never "taken", and it is settled by itself either way.
//
// 0.1.35 (2026-12-18, a 1 USDC job): any move of the SOL price during a take refused it. A move now counts only when it
// gives the job another model budget in cents, and the take then tries once more by itself before it says so.
import { afterEach, expect, it } from "vitest";
import path from "node:path";
import type { Address } from "@solana/kit";
import { ExecutorBudgetError, loadState } from "@tetsuo-ai/agenc-worker";
import { findTaskJobSpecPda, getTaskDecoder, getTaskJobSpecDecoder } from "@tetsuo-ai/marketplace-sdk";
import type { WorkerQuote } from "../src/client/types.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };
const EARN = { executor, chosenRoomEnabled: () => true, pollIntervalMs: 100 };

const NOT_SENT = "The take did not reach the network. Nothing was sent and nothing was spent. Take it again.";
const TAKING = "Taking the job. Waiting for the network to confirm.";

/** What the network does with the next send: "drop" it without an answer, or "land" it and lose the answer. */
type Next = "drop" | "land-then-lose" | null;

async function setup() {
  const sends = { next: null as Next, count: 0 };
  /** Dollars per SOL. Every read moves it by `step`, as a live price feed does between reads. */
  const price = { usd: 151, step: 0, onRead: () => {} };
  /** The first round's budgets the room was asked about, in cents, and what it does about one. */
  const room = { asked: [] as number[], check: (_cents: number) => {} };
  /** While set, the network has not told whether a send landed: its blockhash has not run out yet. */
  const network = { pending: false, failClaimReads: null as string | null, blockhash: null as Promise<void> | null, extraRent: 0n };
  const log: string[] = [];
  world = await startWorld({
    earn: { ...EARN, checkExecutionReady: async ({ admission }) => {
      const cents = admission?.firstRoundCents;
      if (cents === undefined) return;
      room.asked.push(cents);
      room.check(cents);
    } },
    config: { prices: { solUsd: async () => { price.onRead(); return price.usd += price.step; } }, log: line => { log.push(line); } },
    chain: base => ({
      ...base,
      workOutcome: receipt => network.pending ? Promise.resolve("pending" as const) : base.workOutcome!(receipt),
      // AgenC's connection refusing reads of the claim (429), as on the owner's PC that day.
      readAccount: async (account: Address) => {
        if (network.failClaimReads !== null && account === network.failClaimReads) throw new Error("HTTP error (429): Too Many Requests");
        return base.readAccount(account);
      },
      getMinimumBalanceForRentExemption: async space => await base.getMinimumBalanceForRentExemption(space) + network.extraRent,
    }),
    transport: base => ({ ...base,
      // While `blockhash` is set, the take waits before it is signed (a slow connection).
      getLatestBlockhash: async () => { await network.blockhash; return base.getLatestBlockhash(); },
      async sendAndConfirm(tx, guard) {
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
  const job = await sandbox.postOpenJob({ title: "Write a haiku about spring rain", instructions: "Write one haiku.", rewardLamports: 45n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  return { wallet, id, task: job.task, sends, price, room, network, log };
}

const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));
const row = async (task: string) => (await world!.wallet.listJobs({ role: "working" }, true)).find(job => job.task === task);
const claimAccountOf = (quote: WorkerQuote) => quote.flows!.find(flow => flow.label === "Claim rent")!.to;
/** The take card the wallet offers again by itself, not `before`. */
const takeCardBack = (id: string, task: string, before: string) => eventually(async () =>
  world!.wallet.pendingWork().find(quote => quote.agentId === id && quote.action === "claim" && quote.job.task === task && quote.id !== before));

it("says a take stopped before its claim was sent did not reach the network, and offers it again by itself", async () => {
  const { wallet, id, task, sends, price, room, log } = await setup();
  const quote = await wallet.quoteWork(id, task, "claim");
  const worker = await world!.balance(quote.job.worker);
  const before = sends.count;
  room.asked.length = 0;
  // The incident: the dollar price moves while the take is under way and gives the room another budget at every read, so
  // the take's admission refuses it before the send, and refuses its second try too.
  price.step = -4;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(NOT_SENT);
  price.step = 0;
  expect(room.asked).toHaveLength(2);
  // Nothing was signed, sent or spent, and the job was never held.
  expect(sends.count).toBe(before);
  expect(journal(id).openClaim).toBeNull();
  expect(await world!.balance(quote.job.worker)).toBe(worker);
  expect(await row(task)).toBeUndefined();
  // Why it stopped is in the log now (it was dropped): the price its budget was set at moved before the send.
  expect(log.find(line => line.includes("a take was not sent"))).toContain("the price its budget was set at moved");
  // Its card comes back by itself, without Refresh jobs, saying the last try did not go through.
  const again = await takeCardBack(id, task, quote.id);
  expect(again.lastTry).toBe("not_landed");
  expect(await wallet.decideWork(again.id, true)).toEqual({ approved: true });
  expect(sends.count - before).toBe(1);
  expect(journal(id).openClaim).toMatchObject({ task });
  expect(await row(task)).toMatchObject({ status: "working" });
  expect((await row(task))?.sending).toBeUndefined();
}, 30_000);

it.each([
  ["falls and leaves the same budget", -0.02],
  ["rises", 4],
])("takes a job at once while the price %s", async (_move, step) => {
  const { wallet, id, task, sends, price, room } = await setup();
  const quote = await wallet.quoteWork(id, task, "claim");
  expect(quote.job.modelBudgetCents).toBe(67);
  const before = sends.count;
  room.asked.length = 0;
  price.step = step;
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(sends.count - before).toBe(1);
  // Once, and with no more than its card said.
  expect(room.asked).toEqual([51]);
  expect(journal(id).openClaim).toMatchObject({ task, modelBudget: { totalCents: 67 } });
}, 30_000);

it.each(["while the room is checked", "after its claim was written ahead"])(
  "tries a take once more by itself when the price moves %s and gives the room another budget", async when => {
  const { wallet, id, task, sends, price, room, network, log } = await setup();
  const quote = await wallet.quoteWork(id, task, "claim");
  const before = sends.count;
  room.asked.length = 0;
  if (when.startsWith("while")) room.check = () => { price.usd = 144; };
  let sign = () => {};
  if (when.startsWith("after")) network.blockhash = new Promise(resolve => { sign = resolve; });
  const decided = wallet.decideWork(quote.id, true);
  if (when.startsWith("after")) {
    await eventually(async () => journal(id).openClaim?.phase === "claiming");
    // The jobs list is read meanwhile, and the price with it.
    price.usd = 144;
    await wallet.openWork(id);
    network.blockhash = null;
    sign();
  }
  expect(await decided).toEqual({ approved: true });
  expect(room.asked.at(0)).toBe(51);
  expect(room.asked.at(-1)).toBe(48);
  expect(sends.count - before).toBe(1);
  expect(journal(id).openClaim).toMatchObject({ task, modelBudget: { totalCents: 64 } });
  expect(log.some(line => line.includes("a take was not sent"))).toBe(false);
}, 30_000);

it.each(["the room cannot work for the new budget", "an approved amount changed too"])(
  "ends a take whose price moved as before when %s", async why => {
  const { wallet, id, task, sends, price, room, network, log } = await setup();
  const quote = await wallet.quoteWork(id, task, "claim");
  const worker = await world!.balance(quote.job.worker);
  const before = sends.count;
  room.asked.length = 0;
  if (why.startsWith("the room")) {
    room.check = cents => {
      price.usd = 144;
      if (cents < 51) throw new ExecutorBudgetError("This job pays too little for the model chosen for paid jobs.");
    };
  } else {
    // The second price read after the room's check is the one for the yes. The first try has its amounts by then.
    let reads = 0;
    price.onRead = () => {
      if (!room.asked.length || ++reads !== 2) return;
      price.usd = 144;
      network.extraRent = 1_000n;
    };
  }
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(NOT_SENT);
  expect(room.asked).toEqual([51, 48]);
  expect(sends.count).toBe(before);
  expect(journal(id).openClaim).toBeNull();
  expect(await world!.balance(quote.job.worker)).toBe(worker);
  expect(log.find(line => line.includes("a take was not sent"))).toMatch(/price .*moved/);
}, 30_000);

it("keeps a take whose claim could not be read after a send that did not land, says it waits for the network, and offers it again once known", async () => {
  const { wallet, id, task, sends, network } = await setup();
  const quote = await wallet.quoteWork(id, task, "claim");
  network.failClaimReads = claimAccountOf(quote);
  sends.next = "drop";
  const before = sends.count;
  // The read after the send fails, so whether it landed is not known yet: pending, never "taken" and never "refresh".
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(TAKING);
  expect(journal(id).openClaim).toMatchObject({ task, phase: "claiming" });
  expect(await row(task)).toMatchObject({ status: "working", sending: "claim", statusText: TAKING });
  expect(sends.count).toBe(before);
  // The reads work again: it never landed, it is cleared and its card comes back by itself.
  network.failClaimReads = null;
  const again = await takeCardBack(id, task, quote.id);
  expect(again.lastTry).toBe("not_landed");
  expect(journal(id).openClaim).toBeNull();
  expect(await row(task)).toBeUndefined();
  expect(await wallet.decideWork(again.id, true)).toEqual({ approved: true });
  expect(sends.count - before).toBe(1);
}, 30_000);

it("keeps a take that landed while its claim could not be read, and holds it once the claim is read, with no card again", async () => {
  const { wallet, id, task, sends, network } = await setup();
  const quote = await wallet.quoteWork(id, task, "claim");
  network.failClaimReads = claimAccountOf(quote);
  network.pending = true;
  sends.next = "land-then-lose";
  const before = sends.count;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(TAKING);
  expect(sends.count - before).toBe(1);
  expect(await row(task)).toMatchObject({ sending: "claim", statusText: TAKING });
  network.failClaimReads = null;
  network.pending = false;
  // Known landed: held as a confirmed claim, and the room starts on it.
  await eventually(async () => journal(id).openClaim?.phase !== "claiming" && journal(id).openClaim?.task === task);
  await eventually(async () => (await row(task))?.sending === undefined);
  expect(await eventually(async () => (await wallet.openWork(id)).held?.resultHash)).toMatch(/^[a-f0-9]{64}$/);
  expect(wallet.pendingWork().some(card => card.action === "claim")).toBe(false);
}, 30_000);

it("says a take the network has not confirmed is being taken, and holds a claim that landed although its answer was lost", async () => {
  const { wallet, id, task, sends, network } = await setup();
  const first = await wallet.quoteWork(id, task, "claim");
  sends.next = "drop";
  network.pending = true;
  await expect(wallet.decideWork(first.id, true)).rejects.toThrow(TAKING);
  // One signed attempt at a time: no card while it can still land.
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(wallet.pendingWork().some(card => card.action === "claim")).toBe(false);
  network.pending = false;
  const again = await takeCardBack(id, task, first.id);
  expect(again.lastTry).toBe("not_landed");
  sends.next = "land-then-lose";
  expect(await wallet.decideWork(again.id, true)).toEqual({ approved: true });
  expect(journal(id).openClaim).toMatchObject({ task });
  expect((await row(task))?.sending).toBeUndefined();
}, 30_000);

it("says the take is under way on its row from the moment its claim is written ahead, before it is signed", async () => {
  const { wallet, id, task, network } = await setup();
  const quote = await wallet.quoteWork(id, task, "claim");
  let go!: () => void;
  network.blockhash = new Promise(resolve => { go = resolve; });
  const decided = wallet.decideWork(quote.id, true);
  await eventually(async () => journal(id).openClaim?.phase === "claiming");
  // Nothing is signed yet, and the job is not taken: its row says the take, never that the agent is working on it.
  expect(journal(id).openClaim?.claimTransactionSignature).toBeUndefined();
  expect(await row(task)).toMatchObject({ status: "working", sending: "claim", statusText: TAKING });
  network.blockhash = null;
  go();
  expect(await decided).toEqual({ approved: true });
  expect(await row(task)).toMatchObject({ status: "working", statusText: "Your agent is working on this job." });
  expect((await row(task))?.sending).toBeUndefined();
}, 30_000);

it.each(["was never sent", "never landed"])("says that the only try of a one-job profile is over when its take %s, and offers the job no more", async how => {
  const { id, task, sends, network } = await setup();
  const { chain } = world!.sandbox;
  const chosen = getTaskDecoder().decode((await chain.readAccount(task))!);
  const spec = getTaskJobSpecDecoder().decode((await chain.readAccount((await findTaskJobSpecPda({ task }))[0]))!);
  const worker = (await world!.wallet.overview()).agents.find(agent => agent.id === id)!.address;
  await world!.wallet.close();
  const wallet = world!.wallet = await world!.reopen({ earn: { ...EARN, checkExecutionReady: async () => {}, oneJob: {
    task, worker, buyer: chosen.creator, rewardLamports: String(45n * CENT), generation: "0",
    specHash: Buffer.from(spec.jobSpecHash).toString("hex"), expiresAt: Date.now() + 60_000,
  } } });
  wallet.chooseWork(id, true);
  await eventually(async () => (await wallet.openWork(id, 0, task).catch(() => null))?.jobs.length === 1);
  const quote = await wallet.quoteWork(id, task, "claim");
  const before = await world!.balance(worker);
  if (how === "never landed") sends.next = "drop";
  else {
    network.blockhash = Promise.reject(new Error("fetch failed"));
    network.blockhash.catch(() => {});
  }
  // The rule for one job allows no second try, so "Take it again" would never work.
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(
    "The take did not go through. At most its network fee was spent. This profile tries a job only once, and its try for this job is over. Select another job.");
  network.blockhash = null;
  expect(await world!.balance(worker)).toBe(before);
  expect(journal(id).openClaim).toBeNull();
  expect(await wallet.openWork(id, 0, task)).toMatchObject({ jobs: [],
    eligibility: { code: "policy", message: expect.stringContaining("tries a job only once"), retryable: false } });
  await expect(wallet.quoteWork(id, task, "claim")).rejects.toThrow();
  expect(wallet.pendingWork()).toEqual([]);
}, 30_000);
