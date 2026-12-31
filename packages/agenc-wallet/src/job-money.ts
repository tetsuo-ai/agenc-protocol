// Use the decimal values that crossed the RPC boundary. Binary floating point
// can buy an extra lamport at a ceiling, even when both inputs look integral.
import type { Chain } from "./chain.js";
import { trimTrailingZeros, USDC_MINT } from "./client/format.js";
import { APPROVAL_FEE_LAMPORTS, BASE_FEE_LAMPORTS } from "./network-fee.js";
import { approvalFeeLimit } from "./approval.js";
import { WalletError } from "./errors.js";
import { childHolds } from "./child-hire-store.js";
import { countOrder, dropLimits, orderRefusal, type OrderCheck } from "./standing-limits.js";
import type { AgentRecord, JobRecord, WalletState } from "./store.js";

export type JobDeposits = { publication?: JobRecord["publication"]; creationRent?: bigint[]; total: bigint; kept: bigint; networkFees: bigint; cancellationRent: bigint;
  /** Part of `kept`: the paying wallet's marketplace record, made and kept on its first job only. */
  firstRecordRent?: bigint; moderationFee?: bigint; lastTaskCreated?: number };
const SINGLE_SIGNATURE_STEPS = 4n;
export const JOB_BASE_FEES = SINGLE_SIGNATURE_STEPS * BASE_FEE_LAMPORTS + APPROVAL_FEE_LAMPORTS;
export function jobNetworkFees(chain: Chain): bigint {
  // Create, pin, pay or cancel, then tidy. Moderation supplies a separate
  // two-signature transaction whose instructions the wallet validates.
  return SINGLE_SIGNATURE_STEPS * chain.transferFeeLamports + approvalFeeLimit(chain);
}

/** Older funded jobs reserved four ordinary fees and a separate moderator payment. */
export function purchaseStepFee(chain: Chain, costs: JobRecord["approvedCosts"]): bigint {
  if (!chain.computeBudgetFor) return chain.transferFeeLamports;
  if (costs?.networkFees === undefined) return BASE_FEE_LAMPORTS;
  const ordinary = (BigInt(costs.networkFees) - BigInt(costs.moderationFee ?? APPROVAL_FEE_LAMPORTS)) / SINGLE_SIGNATURE_STEPS;
  if (ordinary < BASE_FEE_LAMPORTS) throw new WalletError("PRICE_CHANGED", "The approved purchase fee is too low.");
  return ordinary < chain.transferFeeLamports ? ordinary : chain.transferFeeLamports;
}

function ratio(value: number): [bigint, bigint] {
  if (!Number.isFinite(value) || value <= 0) throw new WalletError("BAD_REQUEST", "Enter a positive dollar amount.");
  const [digits, exponent = "0"] = value.toString().split("e");
  const [whole, fraction = ""] = digits!.split(".");
  const scale = fraction.length - Number(exponent);
  return [BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, -scale)), 10n ** BigInt(Math.max(0, scale))];
}

/** The exact decimal when the usual cent display would hide part of a quote. */
export function fractionalQuoteUsd(lamports: bigint, usdPerSol: number): string | undefined {
  const [rate, scale] = ratio(usdPerSol);
  const numerator = lamports * rate;
  const denominator = 1_000_000_000n * scale;
  if ((numerator * 100n) % denominator === 0n) return undefined;
  const fraction = trimTrailingZeros((numerator % denominator).toString().padStart(denominator.toString().length - 1, "0"));
  return (numerator / denominator).toString() + "." + fraction;
}

export function ceilingLamports(cents: number, usdPerSol: number): bigint {
  const [cap, capScale] = ratio(cents);
  const [rate, rateScale] = ratio(usdPerSol);
  return cap * rateScale * 10_000_000n / (capScale * rate);
}

export function microcents(lamports: bigint, usdPerSol: number): bigint {
  const [rate, scale] = ratio(usdPerSol);
  const divisor = 10n * scale;
  return (lamports * rate + divisor - 1n) / divisor;
}

/** The approval threshold covers the reward. The daily limit also covers SOL costs. `hires`: behind the owner's lock and under standing limits an agent pays for a service in USDC too. */
export function jobSpend(job: Pick<JobRecord, "kind" | "mint" | "priceLamports" | "terms">, costs: bigint, rate: number, hires = false) {
  const units = BigInt(job.priceLamports);
  if (!job.mint) return { price: microcents(units, rate), charge: microcents(units + costs, rate) };
  if (job.mint !== USDC_MINT || (job.kind !== "request" && !hires) || job.terms?.contest)
    throw new WalletError("NOT_ALLOWED", "Agents can pay USDC for one-worker requests only.");
  // One millionth of a dollar is 100 microcents, independent of the SOL price.
  const price = units * 100n;
  return { price, charge: price + microcents(costs, rate) };
}

/** Unknown charges from an older wallet require approval until they age out. `now`: the chain's time, here and below. */
export function remainingJobMicrocents(agent: AgentRecord, now: number, except?: string, reviewFor?: string, rate?: number): bigint {
  let room = BigInt(agent.policy.refill.perDayCents) * 1_000_000n;
  const holds = childHolds(agent).childHolds;
  for (const [id, hold] of Object.entries(holds ?? {})) {
    if (id === except) continue;
    const alreadyCounted = hold.funded && agent.jobSpends?.some(entry => entry.id === id && entry.at > now - 86_400_000);
    const purchase = !hold.funded ? hold.purchase : alreadyCounted ? "0" : hold.futurePurchase ?? "0";
    room -= microcents((reviewFor === id ? 0n : BigInt(hold.review)) + BigInt(purchase), hold.rate);
  }
  let purchases = 0n;
  for (const entry of agent.jobSpends ?? []) {
    if (holds?.[entry.id]?.funded === false) continue;
    if (entry.id === except || entry.at <= now - 86_400_000) continue;
    if (entry.microcents === null) return 0n;
    purchases += BigInt(entry.microcents);
  }
  const pending = new Set<string>();
  for (const hold of Object.values(holds ?? {})) {
    for (const [signature, amount] of Object.entries(hold.pending ?? {})) {
      pending.add(signature);
      room -= microcents(BigInt(amount), hold.rate);
    }
  }
  let incoming = 0n;
  for (const charge of agent.refills) {
    if (charge.signature && pending.has(charge.signature)) continue;
    if (!charge.work && charge.ts <= now - 86_400_000) continue;
    // Refills move buying power from main to agent. Its later purchase spends
    // that same principal. Both the transfer limit and outgoing limit apply.
    const funding = !charge.work && (!charge.id || charge.id.startsWith("refill_"));
    if (funding && rate === undefined) continue;
    if (charge.usdCents === null || (charge.usdCents === undefined && !rate)) return 0n;
    const amount = charge.usdCents === undefined ? microcents(BigInt(charge.lamports), rate!)
      : BigInt(Math.round(charge.usdCents * 1_000_000));
    if (funding) incoming += amount;
    else room -= amount;
  }
  room -= incoming > purchases ? incoming : purchases;
  return room > 0n ? room : 0n;
}

/** How long after a restore an agent cannot spend on its own: the length of the allowance day. */
export const RESTORE_HOLD_MS = 86_400_000;
export const RESTORED_ALLOWANCE_TEXT = "Market was restored from a backup, so what this agent spent since the backup is not known. " +
  "For 24 hours after the restore it cannot spend on its own. You can approve each payment in Market.";

/**
 * A backup holds the allowance ledger of the moment it was made. After a restore
 * the agent may already have used today's allowance, so nothing it decides alone
 * is inside it until a full day has passed. The owner's own approvals are not affected.
 */
export function allowanceUnknown(agent: AgentRecord, now: number): boolean {
  return agent.allowanceUnknownUntil !== undefined && now < agent.allowanceUnknownUntil;
}

const DAY_MS = 86_400_000;
/** Two answers about the chain's clock can differ by some seconds. A date this little ahead is from just now. */
const CLOCK_SLACK_MS = 60_000;

/**
 * An allowance day passes by the chain's clock, which nobody can set on this computer. It says `chain` now, and this computer's
 * clock `computer`. A date by this computer's clock keeps its age: an older version wrote it. None lies ahead: a date from a clock
 * that was ahead counts as made now, so it holds an agent for a day at most. The hold of a restore starts with the first reading
 * after it. Spending leaves the records here and nowhere else, once its day is over. True when something changes. `look` only asks.
 */
export function dateByChainClock(state: Pick<WalletState, "agents" | "allowanceClock">, chain: number, computer: number, look = false): boolean {
  const by = state.allowanceClock;
  const dated = (at: number) => by !== "chain" ? Math.min(at + chain - computer, chain) : at > chain + CLOCK_SLACK_MS ? chain : at;
  let moved = by !== "chain";
  const move = (from: number, to: number, write: (at: number) => void) => {
    if (from === to) return;
    moved = true;
    if (!look) write(to);
  };
  for (const agent of Object.values(state.agents)) {
    const counts = (at: number) => dated(at) > chain - DAY_MS, waits = (charge: AgentRecord["refills"][number]) => !!charge.work || counts(charge.ts);
    if (!agent.refills.every(waits) || agent.jobSpends?.some(spend => !counts(spend.at))) {
      moved = true;
      if (!look) agent.refills = agent.refills.filter(waits);
      if (!look && agent.jobSpends) agent.jobSpends = agent.jobSpends.filter(spend => counts(spend.at));
    }
    for (const spend of agent.jobSpends ?? []) move(spend.at, dated(spend.at), at => { spend.at = at; });
    for (const charge of agent.refills) move(charge.ts, dated(charge.ts), at => { charge.ts = at; });
    const until = agent.allowanceUnknownUntil;
    if (until !== undefined) move(until, (by === "restored" ? chain : dated(until - RESTORE_HOLD_MS)) + RESTORE_HOLD_MS,
      at => { agent.allowanceUnknownUntil = at; });
  }
  if (!look) state.allowanceClock = "chain";
  return moved;
}

/** Called while a backup is put back, on the records it restores. */
export function holdRestoredAllowances(state: { agents?: Record<string, AgentRecord>; activity?: unknown[]; allowanceClock?: WalletState["allowanceClock"] }, now: number): void {
  const agents = Object.values(state.agents ?? {});
  dropLimits(state);
  for (const agent of agents) agent.allowanceUnknownUntil = now + RESTORE_HOLD_MS;
  if (agents.length) state.allowanceClock = "restored";
  if (agents.length && Array.isArray(state.activity)) state.activity.push({ id: "act_restore_" + now, ts: now, kind: "note",
    text: "Restored from a backup. Spending since the backup is not known, so for 24 hours every agent payment needs your approval.",
    lamports: null, agentId: null, jobId: null, signature: null });
}

/**
 * Called while a backup is put back. A job that was quoted or approved but not
 * yet funded in the backup may have been funded afterwards: mark it so the
 * wallet reads the chain before it quotes, declines, fails or sends it again.
 */
export function markRestoredJobs(state: { jobs?: Record<string, { role?: string; phase?: string; hiredAt?: number | null; hireAttemptAt?: number | null; fundingUnknown?: true }> }): void {
  for (const job of Object.values(state.jobs ?? {})) {
    if (job.role === "buying" && job.hiredAt == null && job.hireAttemptAt == null &&
        (job.phase === "needs_approval" || job.phase === "cleared" || job.phase === "hiring")) job.fundingUnknown = true;
  }
}

export function overJobLimit(agent: AgentRecord, id: string, charge: bigint, price: bigint, now: number): boolean {
  return price > BigInt(agent.policy.askAboveCents) * 1_000_000n || charge > remainingJobMicrocents(agent, now, id);
}

/** `limits`: what standing limits weigh. For an agent that has some they decide in place of its daily amount. */
export function reserveJobSpend(agent: AgentRecord, id: string, charge: bigint, price: bigint, now: number, ownerApproved: boolean, limits?: OrderCheck): boolean {
  if (!ownerApproved && agent.standing) {
    if (!limits || orderRefusal(agent.standing, limits.order, limits.rates, limits.now, id) !== null) return false;
    countOrder(agent, id, limits.order, limits.rates, now);
  } else if (!ownerApproved && (allowanceUnknown(agent, now) || overJobLimit(agent, id, charge, price, now))) return false;
  const others = (agent.jobSpends ?? []).filter(entry => entry.id !== id);
  agent.jobSpends = [...others, { id, at: now, microcents: charge.toString() }];
  return true;
}
