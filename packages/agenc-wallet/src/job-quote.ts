import { OUTPUT_AGREEMENT_CRITERION } from "./client/job-exchange.js";
import { ceilingLamports, microcents, type JobDeposits } from "./job-money.js";
import type { HirePayoutQuote } from "./client/hire-quote.js";
import { sellerProceeds } from "./seller-terms.js";
import { money } from "./views.js";
import { jobIdentity } from "./job-terms.js";
import { values } from "@tetsuo-ai/marketplace-sdk";
import { FEE_HEADROOM_LAMPORTS, type ListingTerms } from "./market.js";
import { WalletError } from "./errors.js";
import { formatMoney } from "./client/format.js";
import type { SeenService } from "./client/protocol.js";
import type { ServiceView } from "./client/types.js";
import type { ApprovalRecord, JobRecord } from "./store.js";

export function jobCosts(deposits: JobDeposits) {
  const fees = deposits.kept + deposits.networkFees;
  const returned = deposits.total - FEE_HEADROOM_LAMPORTS - deposits.kept - deposits.networkFees;
  return { fees, returned, extra: returned + fees };
}

export function checkPriceLimit(lamports: bigint, cap: number | undefined, rate: number | null, mint?: string): void {
  if (cap === undefined) return;
  if (rate === null) throw new WalletError("NETWORK", "Dollar prices are not available right now, so the price limit cannot be checked.");
  if (lamports > (mint ? ceilingLamports(cap, 1) / 1000n : ceilingLamports(cap, rate))) throw new WalletError("PRICE_CHANGED", "The service costs more than the price limit.");
}

/** Refuse a service that is not what the agent's last look at it showed. */
export function checkSeen(seen: SeenService | undefined, terms: Pick<ListingTerms, "mint" | "priceLamports" | "specHash" | "deliverySecs">, rate: number | null): void {
  if (seen === undefined) return;
  const price = terms.priceLamports.toString();
  if (seen.price !== price || seen.mint !== terms.mint)
    throw new WalletError("PRICE_CHANGED", `This service costs ${formatMoney(money(price, rate, terms.mint))} now, not what it cost when you looked. Nothing was spent. Look it up again before you hire it.`);
  if ((seen.specHash !== undefined && seen.specHash !== values.bytesToHex(terms.specHash)) || (seen.deliverySecs !== undefined && seen.deliverySecs !== terms.deliverySecs))
    throw new WalletError("PRICE_CHANGED", "This service changed its description or its delivery time since you looked. Nothing was spent. Look it up again before you hire it.");
}

/** Recover the absent cap of a pre-upgrade chat hire when its stored inputs prove it. */
export function legacyRefreshLimit(job: JobRecord): number | undefined {
  if (job.kind === "hire" && job.terms && job.inputFingerprint) {
    // Newer jobs end their checks with the wallet-written output agreement, which the
    // caller's fingerprinted input did not contain.
    const written = job.acceptance?.filter(line => !line.startsWith(OUTPUT_AGREEMENT_CRITERION));
    const acceptances = written && written.length !== job.acceptance!.length
      ? [job.acceptance, written, ...(written.length === 0 ? [undefined] : [])] : [job.acceptance];
    for (const acceptance of acceptances) {
      const input = { request: job.request, listing: job.listing, ...(acceptance !== undefined && { acceptance }) };
      for (const deadline of [{}, { deadline: job.terms.deadline }]) {
        for (const review of [{}, { reviewWindowSecs: job.terms.reviewWindowSecs }]) {
          if (jobIdentity({ ...input, ...deadline, ...review }, false) === job.inputFingerprint) return undefined;
        }
      }
    }
  }
  return job.maxPriceCents;
}

/**
 * The dollar limit the buyer gave, if any. A quote without one binds the lamport
 * price and its expiry: the dollar total it showed is a display at the quote's
 * rate, so a later SOL/USD move alone must not refuse the unchanged price.
 */
export function buyerPriceLimit(job: JobRecord): number | undefined {
  return job.buyerMaxPriceCents === undefined ? legacyRefreshLimit(job) : job.buyerMaxPriceCents ?? undefined;
}

/**
 * The rate an agent's daily allowance is charged at: the higher of the rate the
 * quote showed and the rate when the money moves, so a purchase never counts
 * for less than either value.
 */
export function allowanceRate(fresh: number, quoted: number | null | undefined): number {
  return quoted !== null && quoted !== undefined && quoted > fresh ? quoted : fresh;
}

/** Snapshot a job and its matching approval together. Both panel and agent requests use this quote. */
export function buildJobQuote(record: JobRecord, input: {
  approvalId: string;
  payer: "main" | "agent";
  service: ServiceView | null;
  deposits: JobDeposits;
  protocolFeeBps: number;
  rentTerms?: string;
  rate: number | null;
  now: number;
  expiresAt: number;
}): { job: JobRecord; approval: ApprovalRecord } {
  const { approvalId, payer, deposits, protocolFeeBps, rate, now, expiresAt } = input;
  const cost = jobCosts(deposits);
  let { service } = input;
  let hire: HirePayoutQuote | undefined;
  if (service) {
    if (!service.listingVersion || service.operator === undefined || service.operatorFeeBps === undefined) {
      throw new WalletError("NOT_AVAILABLE", "The listing terms are incomplete. Request a fresh hire quote.");
    }
    const price = BigInt(record.priceLamports);
    const proceeds = sellerProceeds(price, service.operatorFeeBps, protocolFeeBps, rate, record.mint);
    hire = {
      listingVersion: service.listingVersion, price: money(price, rate, record.mint),
      operator: service.operator, operatorFeeBps: service.operatorFeeBps, operatorFee: proceeds.operatorFee,
      marketplaceFeeBps: protocolFeeBps, maximumMarketplaceFee: proceeds.marketFee!,
      minimumSellerNet: proceeds.sellerNet!,
      minimumSellerNetIfOperatorCannotReceive: proceeds.sellerNetIfForfeited ?? proceeds.sellerNet!,
    };
    service = { ...service, proceeds };
  }
  const job = {
    ...record, payer, approvalId,
    ...(hire && record.terms && { terms: { ...record.terms, hire } }),
    ...(!record.mint && rate !== null && { maxPriceCents: record.maxPriceCents ?? Number(microcents(BigInt(record.priceLamports), rate)) / 1_000_000 }),
    approvedCosts: { ...(deposits.moderationFee !== undefined && { moderationFee: deposits.moderationFee.toString() }), ...(input.rentTerms && { rentTerms: input.rentTerms }), networkFees: deposits.networkFees.toString(), cancellationRent: deposits.cancellationRent.toString(), total: deposits.total.toString(), kept: deposits.kept.toString(), protocolFeeBps, expiresAt },
  };
  const approval: ApprovalRecord = {
    id: approvalId,
    ...(job.mint && {mint: job.mint}),
    ...(job.unpriced && { unpriced: true }),
    jobId: job.id,
    agentId: job.agentId,
    kind: job.kind ?? "hire",
    service: service === null ? null : {
      ...service,
      ...(service.details !== "ready" && { summary: null, details: "unavailable" }),
      price: money(job.priceLamports, rate, job.mint),
      marketFee: { bps: protocolFeeBps, amount: money(BigInt(job.priceLamports) * BigInt(protocolFeeBps) / 10_000n, rate, job.mint) },
    },
    request: job.request,
    ...(job.contestRegistration && { contestRegistration: job.contestRegistration }),
    acceptance: job.acceptance,
    ...(job.terms && { terms: job.terms }),
    ...(job.maxPriceCents !== undefined && { maxPriceCents: job.maxPriceCents }),
    priceLamports: job.priceLamports,
    depositsLamports: cost.extra.toString(),
    keptLamports: cost.fees.toString(),
    fromMainLamports: payer === "main" ? ((job.mint ? 0n : BigInt(job.priceLamports)) + cost.extra).toString() : "0",
    protocolFeeBps,
    networkFees: deposits.networkFees.toString(),
    ...(deposits.moderationFee !== undefined && { moderationFee: deposits.moderationFee.toString() }),
    retainedRent: (deposits.kept - deposits.cancellationRent - BigInt(record.contestRegistration?.rent ?? "0") - BigInt(record.contestRegistration?.stake ?? "0")).toString(),
    cancellationRent: deposits.cancellationRent.toString(),
    ...(deposits.firstRecordRent !== undefined && deposits.firstRecordRent > 0n && { firstRecordRent: deposits.firstRecordRent.toString() }),
    quoteRate: rate,
    createdAt: now,
    expiresAt,
    status: "pending",
  };
  return { job, approval };
}
