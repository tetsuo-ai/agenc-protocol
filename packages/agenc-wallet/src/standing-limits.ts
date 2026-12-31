// What an agent may do alone, set once by its owner (`client/limits.ts`), and what it has used of it.
//
// The limits are a yes given in advance. They stand in for the owner on the paths an owner's yes already takes
// (`decideWork`, `reserveJobSpend`, the review payment) and are counted in the same journal write that reserves the
// step there. So after a stop at any moment every step that could have left is counted, once, and a step that was
// never signed is not.
//
// Everything here works on the agent's record alone. What it compares are facts the wallet read itself: the verified
// job text, its own quote, the chain's clock and the prices it read.
import { getCompiledTransactionMessageDecoder, type Address, type Transaction } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, CREATE_SERVICE_LISTING_DISCRIMINATOR, RECORD_LISTING_MODERATION_DISCRIMINATOR,
  REGISTER_AGENT_DISCRIMINATOR, UPDATE_SERVICE_LISTING_DISCRIMINATOR,
  type SendOptions, type SignedTransaction,
} from "@tetsuo-ai/marketplace-sdk";
import { requiredDeliveryFiles, outputAgreementFromSpec, type OutputAgreement } from "./client/job-exchange.js";
import type { Chain } from "./chain.js";
import type { JobRecord } from "./store.js";
import { roomRequirements, type OpenWork, type WorkerState } from "@tetsuo-ai/agenc-worker";
import { USDC_MINT } from "./client/format.js";
import type { AgentPolicy, WorkerQuote } from "./client/types.js";
import { MAX_LIMITS_MS, WORK_KINDS, type BotLimits, type LimitsEnd, type LimitsInput, type LimitsView, type WorkKind } from "./client/limits.js";
import { WalletError } from "./errors.js";
import { checkAgentUpdates } from "./public-entry.js";
import { BASE_FEE_LAMPORTS } from "./network-fee.js";
import { decimal } from "./price-ceiling.js";
import { passesOn } from "./transport-scope.js";
import { workerMint } from "./worker-jobs.js";

/** A claim made under the limits. */
export interface StandingClaim {
  /** The signed claim. */
  signature: string;
  task: string;
  at: number;
  /** The deposit in US cents, rounded up, at the higher of the prices it was checked at. */
  cents: number;
  /** Rent the claim pays and never gets back, until the claim is known to have landed. */
  kept: string;
  /** Kept free for delivering the job or giving it back. */
  finish: string;
  /** "sent": nobody knows yet. "held": it landed and the deposit is out. Then the deposit came back, or it did not. */
  state: "sent" | "held" | "back" | "lost";
  /**
   * The step that delivers the job or gives it back, signed and not yet known. `back`: whether it brings the deposit home,
   * null when it moves none and the claim goes on. `finish`: what was kept free until then, for another try if it never lands.
   */
  closing?: { signature: string; back: boolean | null; finish?: string };
}

/** An order (a hire or a post) made under the limits, by its job id. */
export interface StandingOrder {
  at: number;
  cents: number;
  /** The price it was counted with, in base units. An own payment is never for more. */
  units: string;
  mint?: string;
  /** Rent that does not come back (`cancellation`: the part only a cancel pays), and the most all its steps may cost in fees. */
  kept: string;
  cancellation: string;
  fees: string;
  /** Fees of its steps that are known to be paid. */
  paidFees: string;
  /** The transaction that made it on the marketplace, once signed. Words instead when only the order itself was found there. */
  creation?: string;
  /**
   * "back": the whole price came back, so it is free again. "gone": it never reached the marketplace and uses nothing, not
   * even its place. It is remembered, because its task can still show up there (`followOrder`).
   */
  state: "open" | "paid" | "back" | "gone";
  /** Its job is tidied: its true network cost is counted. */
  settled?: true;
}

/** A signed step whose outcome nobody knows yet. */
export interface StandingStep {
  fee: string;
  /** Covered by that order's own fees. */
  order?: string;
  /** For a step nothing else follows: how to ask the network about it. */
  receipt?: { at: number; lastValidBlockHeight: string; signedTransaction: string };
}

export interface StandingRecord {
  limits: BotLimits;
  /** When the owner switched them off. The counts stay for what is under way. */
  offAt?: number;
  /** The wallet switched them off itself: its records were older than the chain (`missedStep`), so the counts are too low. */
  behind?: true;
  claims: StandingClaim[];
  orders: Record<string, StandingOrder>;
  /** By signature. */
  steps: Record<string, StandingStep>;
  /** Network cost that is known. */
  spentLamports: string;
}

/**
 * The newest transactions an agent's wallet signed, each written down before it left, and since when (the chain's clock, ms).
 * `others`: those of the newest on the chain that somebody else paid for. `upTo`: the newest one on the chain when a longer
 * comparison found nothing missing, so none before it is compared again.
 */
export interface SignedSteps { since: number; last: string[]; others?: string[]; upTo?: string }

declare module "./store.js" {
  interface AgentRecord {
    standing?: StandingRecord;
    /** Kept behind the owner's lock only, where the computer's folder can come back older (`missedStep`). */
    signed?: SignedSteps;
  }
}

type Standing = { standing?: StandingRecord };

// ---------------------------------------------------------------- setting them

const MOST_CENTS = 100_000_000;
const MOST_TIMES = 1_000;

function bad(message: string): never {
  throw new WalletError("BAD_REQUEST", message);
}
const whole = (value: unknown, least: number, most: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= least && value <= most;

/** The owner's choice, checked. `now` is the chain's clock in ms. */
export function newLimits(input: LimitsInput, now: number, id: string): BotLimits {
  if (typeof input !== "object" || input === null) bad("Choose the limits first.");
  const { until, networkLamports, work, buy } = input;
  if (!whole(until, now + 1, Number.MAX_SAFE_INTEGER)) bad("Choose an end that lies ahead.");
  if (until > now + MAX_LIMITS_MS) bad("Limits can run for 31 days at most.");
  if (typeof networkLamports !== "string" || !/^[1-9][0-9]{0,11}$/.test(networkLamports)) bad("Choose the most network cost.");
  if (work === undefined || buy === undefined || (work === null && buy === null)) bad("Choose what the agent may do alone, or switch the limits off.");
  if (work !== null) {
    if (typeof work !== "object" || !Array.isArray(work.kinds) || work.kinds.length === 0 || new Set(work.kinds).size !== work.kinds.length ||
        !work.kinds.every(kind => WORK_KINDS.includes(kind))) bad("Choose the kinds of jobs the agent may take.");
    if (!whole(work.jobs, 1, MOST_TIMES)) bad("Choose how many jobs the agent may take, from 1 to 1000.");
    if (!whole(work.perJobCents, 1, MOST_CENTS) || !whole(work.totalCents, 1, MOST_CENTS)) bad("Choose the most to put at risk per job and in total.");
    if (work.totalCents < work.perJobCents) bad("The most at risk in total cannot be less than the most per job.");
    if (!whole(work.minPayCents, 0, MOST_CENTS)) bad("Choose the least a job must pay.");
  }
  if (buy !== null) {
    if (typeof buy !== "object" || !whole(buy.orders, 1, MOST_TIMES)) bad("Choose how many orders the agent may make, from 1 to 1000.");
    if (!whole(buy.perOrderCents, 1, MOST_CENTS) || !whole(buy.totalCents, 1, MOST_CENTS)) bad("Choose the most to spend per order and in total.");
    if (buy.totalCents < buy.perOrderCents) bad("The most to spend in total cannot be less than the most per order.");
    if (typeof buy.payAlone !== "boolean") bad("Choose whether the agent may pay for its orders.");
  }
  return {
    id, setAt: now, until, networkLamports,
    work: work && { kinds: [...work.kinds], jobs: work.jobs, perJobCents: work.perJobCents, totalCents: work.totalCents, minPayCents: work.minPayCents },
    buy: buy && { orders: buy.orders, perOrderCents: buy.perOrderCents, totalCents: buy.totalCents, payAlone: buy.payAlone },
  };
}

/** New limits start all counts at zero. */
export function standingRecord(limits: BotLimits): StandingRecord {
  return { limits, claims: [], orders: {}, steps: {}, spentLamports: "0" };
}

// ---------------------------------------------------------------- amounts

/** US cents of an amount as an exact fraction. A USDC is a dollar whatever SOL costs. */
function cents(units: bigint, rate: number, mint?: string): [bigint, bigint] {
  if (mint !== undefined) {
    if (mint !== USDC_MINT) throw new WalletError("NOT_ALLOWED", "Unsupported job currency.");
    return [units, 10_000n];
  }
  if (!Number.isFinite(rate) || rate <= 0) throw new WalletError("NETWORK", "Dollar prices are not available right now, so the limits cannot be checked.");
  const [digits, scale] = decimal(rate);
  return [units * digits, 10_000_000n * scale];
}
const number = (value: bigint) => Number(value > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : value);

/** What leaves or is put at risk: the highest of the prices, rounded up. */
export function mostCents(units: bigint, rates: readonly number[], mint?: string): number {
  return Math.max(...rates.map(rate => { const [n, d] = cents(units, rate, mint); return number((n + d - 1n) / d); }));
}
/** What comes in: the lowest of the prices, rounded down. */
export function leastCents(units: bigint, rates: readonly number[], mint?: string): number {
  return Math.min(...rates.map(rate => { const [n, d] = cents(units, rate, mint); return number(n / d); }));
}

const sum = (values: Iterable<string | bigint>) => { let total = 0n; for (const value of values) total += BigInt(value); return total; };
const atRisk = (record: StandingRecord) => record.claims.reduce((total, claim) => total + (claim.state === "back" ? 0 : claim.cents), 0);
/** The orders that take a place: all but those that never reached the marketplace. */
const placed = (orders: Record<string, StandingOrder>) => Object.values(orders).filter(order => order.state !== "gone");
const spending = (record: StandingRecord) => placed(record.orders).reduce((total, order) => total + (order.state === "back" ? 0 : order.cents), 0);

/** Network cost that is known, or reserved and not known yet. */
export function networkUsed(record: StandingRecord): bigint {
  const pending = Object.values(record.steps);
  let used = BigInt(record.spentLamports) + sum(pending.filter(step => step.order === undefined).map(step => step.fee));
  for (const claim of record.claims) {
    if (claim.state === "sent") used += BigInt(claim.kept) + BigInt(claim.finish);
    else if (claim.state === "held") used += BigInt(claim.finish);
  }
  for (const [id, order] of Object.entries(record.orders)) {
    if (order.settled || order.state === "gone") continue;
    // Its steps are covered by what was quoted for them. A step sent again can cost more than that.
    const signed = BigInt(order.paidFees) + sum(pending.filter(step => step.order === id).map(step => step.fee));
    used += BigInt(order.kept) + (signed > BigInt(order.fees) ? signed : BigInt(order.fees));
  }
  return used;
}

// ---------------------------------------------------------------- what a job asks for

const KIND_WORDS: Record<WorkKind, string> = {
  text: "text jobs", files: "jobs that need files", pull_request: "jobs that need a pull request", contest: "contests",
  service: "orders for your own service",
};

/**
 * What the limits must name for a job, from its verified text. A contest that needs files needs both, and a job that pays
 * only the first of several agents counts as one. An order for an own service needs only "service": the owner approved
 * what that service hands over. Null when the text cannot be read.
 */
export function workKinds(job: { request: string; criteria: readonly string[]; contest: boolean; race?: boolean; listing?: string | null | undefined }): WorkKind[] | null {
  if (job.listing) return ["service"];
  if (typeof job.request !== "string" || !Array.isArray(job.criteria) || !job.criteria.every(line => typeof line === "string")) return null;
  let agreement: OutputAgreement | undefined;
  try { agreement = outputAgreementFromSpec({ acceptance: [...job.criteria] }); } catch { return null; }
  const kinds: WorkKind[] = [];
  if (job.contest || job.race) kinds.push("contest");
  if (roomRequirements({ request: job.request, acceptance: job.criteria }).publish) kinds.push("pull_request");
  if (requiredDeliveryFiles(agreement)) kinds.push("files");
  return kinds.length > 0 ? kinds : ["text"];
}

// ---------------------------------------------------------------- the checks

/** A dollar amount in the words the bot uses everywhere. */
const dollars = (cents: number) => `${(cents / 100).toFixed(2)} USDC`;
/** The same for one amount of a quote. One in SOL is only worth that much. */
const worth = (cents: number, mint: string | undefined) => mint === undefined ? `worth ${dollars(cents)}` : dollars(cents);

/** A claim as the wallet quoted it. */
export interface ClaimFacts {
  kinds: WorkKind[] | null;
  mint?: string;
  deposit: bigint;
  /** The pay after the marketplace's share. */
  payout: bigint;
  /** Its fee, the rent it never gets back, and the most the later delivery may cost in fees. */
  fee: bigint;
  kept: bigint;
  finish: bigint;
}

/** What the limits weigh, from the verified job behind a claim's quote. `finish`: the most one later step costs. */
export function claimFacts(job: OpenWork, finish: bigint): ClaimFacts {
  const mint = workerMint(job);
  return { kinds: workKinds(job), ...(mint !== undefined && { mint }), deposit: BigInt(job.deposit), payout: BigInt(job.payout),
    fee: BigInt(job.simulation.fee), kept: BigInt(job.recordRent), finish };
}

/** Whether a delivery or a give-back brings the deposit back to the worker. Null when it moves none. */
export function depositReturns(quote: Pick<WorkerQuote, "flows" | "job">): boolean | null {
  const flow = quote.flows.find(row => row.label.startsWith("Claim deposit"));
  return flow === undefined ? null : flow.to === quote.job.worker;
}

/** An order as the wallet quoted it. */
export interface OrderFacts { mint?: string; price: bigint; kept: bigint; cancellation: bigint; fees: bigint }

export function orderFacts(job: Pick<JobRecord, "mint" | "priceLamports" | "approvedCosts" | "hireFees">): OrderFacts {
  const costs = job.approvedCosts;
  if (!costs?.networkFees) throw new WalletError("NOT_AVAILABLE", "Refresh the quote to get the current costs.");
  return { ...(job.mint !== undefined && { mint: job.mint }), price: BigInt(job.priceLamports), kept: BigInt(costs.kept),
    cancellation: BigInt(costs.cancellationRent ?? "0"), fees: BigInt(costs.networkFees) - BigInt(job.hireFees ?? 0) };
}
/** What `reserveJobSpend` needs to weigh an order by standing limits. `now`: the chain's clock in ms. */
export interface OrderCheck { order: OrderFacts; rates: readonly number[]; now: number }

/** What ends everything under these limits, also a payment for an order that is still open. */
function over(record: StandingRecord, now: number): "time" | "network" | null {
  if (now >= record.limits.until) return "time";
  return BigInt(record.limits.networkLamports) - BigInt(record.spentLamports) < BASE_FEE_LAMPORTS ? "network" : null;
}

/** Said to the owner when the wallet switched the limits off itself. */
export const RECORDS_BEHIND = "The records on this computer were older than the marketplace, so the limits were switched off. Look at the orders and jobs, then set the limits again.";

/** Why nothing new may happen under these limits now, or null. */
function closed(record: StandingRecord | undefined, now: number): string | null {
  if (record === undefined) return "No limits are set, so the owner decides.";
  if (record.behind) return "The records on this computer were older than the marketplace, so the limits are off and the owner decides.";
  if (record.offAt !== undefined) return "The limits are switched off, so the owner decides.";
  const end = over(record, now);
  return end === null ? null : end === "time" ? "The time of the limits is over, so the owner decides."
    : "The network cost of the limits is used up, so the owner decides.";
}

function tooMuchNetwork(record: StandingRecord, more: bigint): string | null {
  return networkUsed(record) + more > BigInt(record.limits.networkLamports)
    ? "The network cost left in the limits does not cover this." : null;
}

/** Why the agent may not put a service on offer for this network fee, or null. Limits that are over say nothing here. Taking one off always may. */
export function offerFeeRefusal(record: StandingRecord | undefined, fee: bigint, now: number): string | null {
  if (record === undefined || record.offAt !== undefined || now >= record.limits.until) return null;
  return networkUsed(record) + fee <= BigInt(record.limits.networkLamports) ? null
    : "The network cost left in the limits does not cover putting this on offer, so the owner decides.";
}

/** Why this claim is outside the limits, in one sentence, or null. `rates`: every price it was seen at. */
export function claimRefusal(record: StandingRecord | undefined, claim: ClaimFacts, rates: readonly number[], now: number): string | null {
  const over = closed(record, now);
  if (over !== null) return over;
  const { limits: { work } } = record!;
  if (work === null) return "The limits do not cover taking jobs.";
  if (claim.kinds === null) return "What this job accepts could not be read, so the owner decides.";
  const missing = claim.kinds.find(kind => !work.kinds.includes(kind));
  if (missing !== undefined) return `The limits do not cover ${KIND_WORDS[missing]}.`;
  if (record!.claims.length >= work.jobs) return `The limits allow ${work.jobs} job${work.jobs === 1 ? "" : "s"}, and ${work.jobs === 1 ? "it is" : "all are"} used.`;
  const deposit = mostCents(claim.deposit, rates, claim.mint);
  if (deposit > work.perJobCents) return `The deposit is ${worth(deposit, claim.mint)}. The limits allow ${dollars(work.perJobCents)} per job.`;
  const risk = atRisk(record!) + deposit;
  if (risk > work.totalCents) return `With this job ${dollars(risk)} would be at risk. The limits allow ${dollars(work.totalCents)}.`;
  const pay = leastCents(claim.payout, rates, claim.mint);
  // The owner set the price of an own service. This is the least that other jobs must pay.
  if (pay < work.minPayCents && !claim.kinds.includes("service")) return `The pay is ${worth(pay, claim.mint)}. The limits ask for at least ${dollars(work.minPayCents)}.`;
  return tooMuchNetwork(record!, claim.fee + claim.kept + claim.finish);
}

/** Why this order is outside the limits, or null. The order `except` is weighed anew, not twice. */
export function orderRefusal(record: StandingRecord | undefined, order: OrderFacts, rates: readonly number[], now: number, except?: string): string | null {
  const over = closed(record, now);
  if (over !== null) return over;
  const { limits: { buy } } = record!;
  if (buy === null) return "The limits do not cover buying.";
  const { [except ?? ""]: _same, ...orders } = record!.orders;
  const others = { ...record!, orders };
  if (placed(orders).length >= buy.orders) return `The limits allow ${buy.orders} order${buy.orders === 1 ? "" : "s"}, and ${buy.orders === 1 ? "it is" : "all are"} used.`;
  const price = mostCents(order.price, rates, order.mint);
  if (price > buy.perOrderCents) return `The price is ${worth(price, order.mint)}. The limits allow ${dollars(buy.perOrderCents)} per order.`;
  const total = spending(others) + price;
  if (total > buy.totalCents) return `With this order ${dollars(total)} would be spent. The limits allow ${dollars(buy.totalCents)}.`;
  return tooMuchNetwork(others, order.kept + order.fees);
}

/** Why the agent may not pay for this order alone, or null. */
export function paymentRefusal(record: StandingRecord | undefined, jobId: string, price: bigint, mint: string | undefined, now: number): string | null {
  const over = closed(record, now);
  if (over !== null) return over;
  if (!record!.limits.buy?.payAlone) return "The limits leave every payment to the owner.";
  const order = Object.hasOwn(record!.orders, jobId) ? record!.orders[jobId] : undefined;
  if (order?.state !== "open") return "This order was not made under these limits, so the owner pays for it.";
  if ((order.mint ?? undefined) !== mint || price > BigInt(order.units)) return "The price is not the one this order was counted with, so the owner decides.";
  return null;
}

/** Said when the owner saved other limits while a step was being checked. */
export const LIMITS_CHANGED = "The owner changed the limits meanwhile. Ask again.";

/** What an agent hears when a step is outside its limits. The quote stays for the owner. */
export function outsideLimits(reason: string): WalletError {
  return new WalletError("APPROVAL_REQUIRED", reason);
}

// ---------------------------------------------------------------- counting, in the write that reserves the step

/** The claim leaves now. One signature is one claim. */
export function countClaim(agent: Standing, claim: ClaimFacts, sent: { signature: string; task: string; at: number }, rates: readonly number[]): void {
  const record = agent.standing!;
  if (record.claims.some(entry => entry.signature === sent.signature)) return;
  record.claims.push({ ...sent, cents: mostCents(claim.deposit, rates, claim.mint), kept: claim.kept.toString(), finish: claim.finish.toString(), state: "sent" });
  record.steps[sent.signature] = { fee: claim.fee.toString() };
}

/**
 * A delivery or a give-back leaves now, by the agent or by the owner's yes. It ends the claim of that job, when the
 * claim was made under these limits. `fee` only for a step the agent signs alone: the owner's own yes covers its cost.
 */
export function countFinish(agent: Standing, step: { signature: string; task: string; back: boolean | null; fee?: bigint }): void {
  const record = agent.standing;
  if (record === undefined) return;
  const claim = record.claims.find(entry => entry.task === step.task && (entry.state === "held" || entry.state === "sent"));
  if (claim) claim.closing = { signature: step.signature, back: step.back, finish: claim.closing?.finish ?? claim.finish };
  if (step.fee === undefined) return;
  record.steps[step.signature] = { fee: step.fee.toString() };
  // From here its true fee is counted instead of what was kept free for it.
  if (claim) claim.finish = "0";
}

/** The order is reserved, before anything is signed for it. Again for the same job: weighed anew, counted once. */
export function countOrder(agent: Standing, jobId: string, order: OrderFacts, rates: readonly number[], at: number): void {
  agent.standing!.orders[jobId] = { at, cents: mostCents(order.price, rates, order.mint), units: order.price.toString(), ...(order.mint !== undefined && { mint: order.mint }),
    kept: order.kept.toString(), cancellation: order.cancellation.toString(), fees: order.fees.toString(), paidFees: "0", state: "open" };
}

/** The order leaves now: it counts at the highest price it was checked at, not at the one it was reserved with. */
export function raiseOrder(agent: Standing, jobId: string, rates: readonly number[]): void {
  const orders = agent.standing?.orders ?? {};
  const order = Object.hasOwn(orders, jobId) ? orders[jobId] : undefined;
  if (order) order.cents = Math.max(order.cents, mostCents(BigInt(order.units), rates, order.mint));
}

/** The order never reached the marketplace: nothing of it is used but the fees it paid. */
function giveUpOrder(record: StandingRecord, order: StandingOrder, jobId: string): void {
  record.spentLamports = (BigInt(record.spentLamports) + BigInt(order.paidFees)).toString();
  for (const step of Object.values(record.steps)) if (step.order === jobId) delete step.order;
  order.paidFees = "0";
  order.state = "gone";
  delete order.creation;
}

/** The order goes back to the owner: it is not one of the agent's any more. */
export function dropOrder(agent: Standing, jobId: string): void {
  const record = agent.standing;
  const order = record && Object.hasOwn(record.orders, jobId) ? record.orders[jobId] : undefined;
  if (!record || !order) return;
  giveUpOrder(record, order, jobId);
  delete record.orders[jobId];
}

/**
 * A transaction the agent's wallet signed on its own is about to leave. The first one of an order makes it. What the
 * owner decided is not written here, and the steps of a job (`countClaim`, `countFinish`) count themselves.
 */
export function countStep(agent: Standing, signature: string, step: StandingStep): void {
  const record = agent.standing!;
  record.steps[signature] = step;
  const order = step.order === undefined ? undefined : record.orders[step.order];
  if (order) order.creation ??= signature;
}

/** The order follows its job, in the write that changes the job. */
export function followOrder(agent: Standing | undefined, job: Pick<JobRecord, "id" | "phase" | "outcome" | "tidied">): void {
  const record = agent?.standing;
  const order = record && Object.hasOwn(record.orders, job.id) ? record.orders[job.id] : undefined;
  if (!record || !order || order.settled) return;
  if (job.phase === "failed") {
    // Nothing was ever signed for it. With a signature the network's answer frees it (`settleStep`).
    if (order.creation === undefined && order.state === "open") giveUpOrder(record, order, job.id);
    return;
  }
  // Given up, and its task stands on the marketplace after all: found late, or sent before this wallet's folder came back
  // some minutes older. It counts again, whatever is left. So does one whose recorded end did not happen.
  if (order.state === "gone" || job.outcome === null) order.state = "open";
  // It stands there, so no later step of it is the one that makes it.
  if (["hired", "active", "done"].includes(job.phase)) order.creation ??= "found on the marketplace";
  if (job.outcome === "paid") order.state = "paid";
  else if (job.outcome === "refunded") order.state = "back";
  if (!job.tidied || order.state === "open") return;
  // All its steps are done. What the quote kept for a cancel is the rent of the wallet's one cancel record: a paid order
  // did not need it, and neither did one that was cancelled after another.
  const recorded = Object.values(record.orders).some(other => other !== order && other.settled && other.state === "back" && other.cancellation !== "0");
  const kept = BigInt(order.kept) - (order.state === "paid" || recorded ? BigInt(order.cancellation) : 0n);
  record.spentLamports = (BigInt(record.spentLamports) + kept + BigInt(order.paidFees)).toString();
  for (const step of Object.values(record.steps)) if (step.order === job.id) delete step.order;
  order.settled = true;
}

// ---------------------------------------------------------------- records that came back older

/** How many of its newest transactions a wallet remembers, and how many of the newest on the chain it compares with them. */
const REMEMBERED = 64;
export const COMPARED = 12;
/** A transaction signed right before the wallet began to remember can still land for a while after that. */
const LANDING_MS = 120_000;

/** Every transaction of the agent's wallet, in the moment it is signed and before it leaves. */
export function rememberSigned(agent: { signed?: SignedSteps }, signature: string): void {
  if (agent.signed && !agent.signed.last.includes(signature)) agent.signed.last = [...agent.signed.last, signature].slice(-REMEMBERED);
}

/** Beyond the newest ones a comparison reads this many rows at once, and in one look at most this many pages and receipts. */
const PAGE_ROWS = 100;
const LOOK_PAGES = 10;
const LOOK_RECEIPTS = 25;

/** Where a comparison that takes several looks goes on: with what came before `before`. `top`: the newest one it covers. */
export interface ComparedSoFar { top?: string; before?: string; others?: string[] }

/**
 * Whether this wallet paid for a transaction that its records do not know. Every one it signs is written down before it
 * leaves, so the records are older than the chain then: the computer's folder came back some minutes older, or a copy of
 * this wallet runs elsewhere. Payments of others are looked at once and prove nothing. They can fill the newest places, so
 * then it goes on until one that this wallet knew when it opened (`known`), and throws while that takes another look.
 * `records` is read after the network has answered: a step this wallet signed meanwhile is in its records, and can be in the
 * answer as well. `others` and `upTo` are for the next start: who paid for a transaction never changes.
 */
export async function missedStep(records: () => SignedSteps, address: Address, chain: Pick<Chain, "recentSignatures" | "accountChange">,
  known: ReadonlySet<string> = new Set(records().last), place: ComparedSoFar = {}): Promise<{ missed: boolean; others: string[]; upTo?: string }> {
  const others = place.others ?? [];
  if (!chain.recentSignatures || !chain.accountChange) return { missed: false, others };
  const later = (cause?: unknown): never => {
    throw new WalletError("NETWORK", "The wallet's records could not be compared with the network yet. Try again in a moment.", { cause });
  };
  type Row = { signature: string; at: number | null };
  const before = ({ at }: Row) => at !== null && at < records().since + LANDING_MS;
  let receipts = 0;
  const payer = async (row: Row): Promise<"known" | "other" | "missing"> => {
    const signed = records();
    if (signed.last.includes(row.signature) || before(row)) return "known";
    if (signed.others?.includes(row.signature)) return "other";
    receipts += 1;
    const change = await chain.accountChange!(address, row.signature).catch(later) ?? later();
    return BigInt(change.payerFee) > 0n ? "missing" : "other";
  };
  /** Nothing older than this row is compared: the wallet knew it when it opened, or an earlier comparison came this far. */
  const reached = (row: Row) => known.has(row.signature) || row.signature === records().upTo || before(row);
  if (place.before === undefined) {
    const rows = await chain.recentSignatures(address, COMPARED).catch(later);
    for (const row of rows) {
      const who = await payer(row);
      if (who === "missing") return { missed: true, others };
      if (who === "other") others.push(row.signature);
    }
    if (rows.length < COMPARED || rows.some(reached)) return { missed: false, others };
    Object.assign(place, { top: rows[0]!.signature, before: rows.at(-1)!.signature, others });
    receipts = 0;
  }
  for (let page = 0; page < LOOK_PAGES; page += 1) {
    const rows = await chain.recentSignatures(address, PAGE_ROWS, place.before).catch(later);
    for (const row of rows) {
      if (reached(row)) return { missed: false, others, upTo: place.top! };
      if (receipts >= LOOK_RECEIPTS) return later();
      if (await payer(row) === "missing") return { missed: true, others };
      place.before = row.signature;
    }
    if (rows.length < PAGE_ROWS) return { missed: false, others, upTo: place.top! };
  }
  return later();
}

// ---------------------------------------------------------------- what became of a step

/** "expired": proven never to have landed, so nothing was spent. "failed": the network refused it and kept the fee. */
export type StepOutcome = "landed" | "failed" | "expired";

/** The network answered for a signed step. */
export function settleStep(agent: Standing, signature: string, outcome: StepOutcome): void {
  const record = agent.standing;
  if (record === undefined) return;
  const spend = (lamports: string) => { record.spentLamports = (BigInt(record.spentLamports) + BigInt(lamports)).toString(); };
  const step = record.steps[signature];
  if (step) {
    delete record.steps[signature];
    if (outcome !== "expired") {
      const order = step.order === undefined ? undefined : record.orders[step.order];
      if (order && !order.settled) order.paidFees = (BigInt(order.paidFees) + BigInt(step.fee)).toString();
      else spend(step.fee);
    }
    // The order was never made, so its price and its place are free again.
    const made = step.order === undefined ? undefined : record.orders[step.order];
    if (outcome !== "landed" && made?.creation === signature) giveUpOrder(record, made, step.order!);
  }
  const claim = record.claims.find(entry => entry.signature === signature);
  if (claim?.state === "sent") {
    // A claim that never happened frees its place, its deposit and what was kept for it.
    if (outcome !== "landed") record.claims.splice(record.claims.indexOf(claim), 1);
    else {
      claim.state = "held";
      spend(claim.kept);
      claim.kept = "0";
    }
  }
  const ending = record.claims.find(entry => entry.closing?.signature === signature);
  if (ending) {
    const { back, finish } = ending.closing!;
    if (outcome !== "landed") {
      // It has to be sent again, so its cost is kept free again.
      ending.finish = finish ?? ending.finish;
      delete ending.closing;
    } else if (back === null) delete ending.closing;
    else {
      // It ended, so it had landed, whatever is still unknown about its own signature.
      spend(ending.kept);
      ending.kept = "0";
      endClaim(ending, back);
    }
  }
}

function endClaim(claim: StandingClaim, back: boolean): void {
  claim.state = back ? "back" : "lost";
  claim.finish = "0";
  delete claim.closing;
}

/**
 * Claims that ended without a step of this wallet, as the worker's journal tells. A delivered job is settled with its
 * deposit back (a contest returns it only then). A claim that is closed any other way counts as lost: nothing shows
 * that its deposit came back.
 */
export function endedClaims(agent: Standing, worker: Pick<WorkerState, "openClaim" | "submissions" | "failedJobs">): boolean {
  let changed = false;
  for (const claim of agent.standing?.claims ?? []) {
    if (claim.state !== "held" || claim.closing || worker.openClaim?.task === claim.task) continue;
    const delivered = worker.submissions.find(row => row.task === claim.task);
    const back = delivered ? (delivered.settled ? true : undefined)
      : worker.failedJobs.some(job => job.task === claim.task && job.claimReleased) ? false : undefined;
    if (back === undefined) continue;
    endClaim(claim, back);
    changed = true;
  }
  return changed;
}

// ---------------------------------------------------------------- the view

/**
 * Limits never travel in a backup: after a restore they are off. The daily amount from before them, which they had
 * replaced, does not stand in for them again: the agent asks until its owner decides anew. True when there were any.
 */
export function dropLimits(state: { agents?: Record<string, Standing & { policy?: AgentPolicy }> }): boolean {
  let dropped = false;
  for (const agent of Object.values(state.agents ?? {})) {
    if (agent.standing === undefined) continue;
    delete agent.standing;
    agent.policy = { askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } };
    dropped = true;
  }
  return dropped;
}

const OFF: LimitsView = Object.freeze({ limits: null, state: "off", endedBy: null, left: null });

/**
 * Why nothing new can ever happen under these limits again, or null. A deposit that is out, an order that can still be
 * refunded and a cost that is only reserved can come back, so they are missing in `left` and end nothing.
 */
function ended(record: StandingRecord, now: number): LimitsEnd | null {
  const { work, buy } = record.limits;
  const end = over(record, now);
  if (end !== null) return end;
  const landed = record.claims.filter(claim => claim.state !== "sent");
  const lost = landed.reduce((total, claim) => total + (claim.state === "lost" ? claim.cents : 0), 0);
  const workEnd = work === null ? null : landed.length >= work.jobs ? "jobs" : lost >= work.totalCents ? "risk" : undefined;
  const orders = placed(record.orders);
  const open = orders.some(order => order.state === "open");
  const paid = orders.reduce((total, order) => total + (order.state === "paid" ? order.cents : 0), 0);
  const buyEnd = buy === null ? null
    // While an order is open the agent may still have to pay for it, or its price comes back.
    : open ? undefined : orders.length >= buy.orders ? "orders" : paid >= buy.totalCents ? "spend" : undefined;
  if (workEnd === undefined || buyEnd === undefined) return null;
  return workEnd ?? buyEnd;
}

/** `now`: the chain's clock in ms. */
export function limitsView(record: StandingRecord | undefined, now: number): LimitsView {
  if (record === undefined || record.offAt !== undefined) return { ...OFF, ...(record?.behind && { note: RECORDS_BEHIND }) };
  const { limits } = record;
  const endedBy = ended(record, now);
  const network = BigInt(limits.networkLamports) - networkUsed(record);
  const left = (most: number | undefined, used: number) => Math.max(0, (most ?? 0) - used);
  return {
    limits: structuredClone(limits), state: endedBy === null ? "on" : "ended", endedBy,
    left: {
      ms: Math.max(0, limits.until - now), networkLamports: (network > 0n ? network : 0n).toString(),
      jobs: left(limits.work?.jobs, record.claims.length), riskCents: left(limits.work?.totalCents, atRisk(record)),
      orders: left(limits.buy?.orders, placed(record.orders).length), spendCents: left(limits.buy?.totalCents, spending(record)),
    },
  };
}

// ---------------------------------------------------------------- one step, from its first check to its signature

/**
 * Stands in for the owner's yes while one step goes through. It is asked before the step starts, again with the
 * chain's clock and a fresh price right before the signature, and once more in the moment the step is counted. The
 * highest price and the latest time it ever saw count, so nothing that moves meanwhile can carry a step past a limit.
 */
export class StandingGate {
  /** The refusal, once one of its checks said no. */
  refusal: WalletError | undefined;
  /** Set in the last moment before the step is handed to the network. From then on a copy may be out, so nothing is refused any more. */
  passed = false;
  readonly rates: number[];
  #now: number;

  constructor(
    /** Why the journal as it stands refuses the step, or null. */
    private readonly refused: (rates: readonly number[], now: number) => string | null,
    /** The price now, or every price the step is weighed at. */
    private readonly rate: () => Promise<number | readonly number[]>,
    start: { rates: readonly number[]; now: number },
  ) {
    this.rates = [...start.rates];
    this.#now = start.now;
    this.check();
  }

  check(): void {
    if (this.passed) return;
    const reason = this.refused(this.rates, this.#now);
    if (reason === null) return;
    this.refusal = outsideLimits(reason);
    throw this.refusal;
  }

  /** The chain's clock, in seconds, as it was just read. */
  at(seconds: number): void {
    this.#now = Math.max(this.#now, seconds * 1000);
    this.check();
  }

  async fresh(seconds: number): Promise<void> {
    this.rates.push(...[await this.rate()].flat());
    this.at(seconds);
  }

  /** The last check, in the moment the step leaves. */
  pass(): void {
    this.check();
    this.passed = true;
  }
}

/**
 * Registering, and making, changing or checking a service: the owner approved each with its own quote, and the wallet
 * does it later in the background. Its cost is not the agent's to spend.
 */
const APPROVED_SETUP = [REGISTER_AGENT_DISCRIMINATOR, CREATE_SERVICE_LISTING_DISCRIMINATOR,
  UPDATE_SERVICE_LISTING_DISCRIMINATOR, RECORD_LISTING_MODERATION_DISCRIMINATOR].map(tag => Buffer.from(Uint8Array.from(tag)));

/** The accounts a signed transaction names, or null for a step of the setup the owner approved. */
export function stepAccounts(transaction: Transaction): ReadonlySet<string> | null {
  // Check every update first. A different setup instruction in the same transaction cannot cover a public change.
  const { message, hasUpdate } = checkAgentUpdates(transaction, "send");
  const setup = hasUpdate || message.instructions.some(ix =>
    message.staticAccounts[ix.programAddressIndex] === AGENC_COORDINATION_PROGRAM_ADDRESS &&
    APPROVED_SETUP.some(tag => tag.equals(Buffer.from(ix.data ?? []).subarray(0, tag.length))));
  return setup ? null : new Set<string>(message.staticAccounts);
}

/**
 * The wallet's chain, telling `signed` of every transaction in the moment it is signed and before it leaves, whoever
 * built it: the worker, a purchase, or the marketplace's moderator with this wallet as its payer. `clock` hears every
 * answer about the chain's clock.
 */
export function watchedChain(chain: Chain, signed: (payer: Address, transaction: Transaction, lastValidBlockHeight?: bigint) => void,
  clock?: (seconds: number) => void): Chain {
  const clientFor: Chain["clientFor"] = (signer, options) => {
    const client = chain.clientFor(signer, options);
    return new Proxy({} as typeof client, {
      get(_, key) {
        const method = Reflect.get(client, key, client);
        if (typeof method !== "function") return method;
        return (input: unknown, sending?: SendOptions) => method.call(client, input, { ...sending, onSigned: (transaction: SignedTransaction) => {
          signed(signer.address, transaction, transaction.lifetimeConstraint.lastValidBlockHeight);
          sending?.onSigned?.(transaction);
        } });
      },
    });
  };
  const sendSigned: Chain["sendSigned"] = async transaction => {
    signed(getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).staticAccounts[0]!, transaction);
    return chain.sendSigned(transaction);
  };
  const clusterTime: Chain["clusterTime"] = passesOn(async options => {
    const seconds = await chain.clusterTime(options);
    clock?.(seconds);
    return seconds;
  }, chain.clusterTime);
  return Object.create(chain, { clientFor: { value: clientFor }, sendSigned: { value: sendSigned }, clusterTime: { value: clusterTime } }) as Chain;
}
