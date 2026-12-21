import { address } from "@solana/kit";
import type { MethodParams } from "./client/protocol.js";
import type { ReviewQuote } from "./client/reviews.js";
import { USDC_MINT } from "./client/format.js";
import type { JobRecord } from "./store.js";
import { WalletError } from "./errors.js";

export type BoundPost = MethodParams<"jobs.approveBoundPost">;

/** Restrict this pilot to a single public, main-funded 1 USDC request, without a rating. */
export function boundPostPayees(
  b: BoundPost["binding"], job: JobRecord, q: ReviewQuote,
  host: { network: string; main: string; payer: string; child: boolean; now: number },
) {
  function refuse(): never {
    throw new WalletError("PRICE_CHANGED", "Reopen the post and review its current recipients and price.");
  }
  if (!b || host.network !== "mainnet" || host.child || job.role !== "buying" || job.kind !== "request" ||
      job.agentId !== "" || job.listing !== "" || !job.terms || job.terms.contest || job.terms.hire ||
      job.terms.admission || job.terms.inquiry || job.terms.listingDurationSecs !== null ||
      job.terms.reviewWindowSecs !== 86_400 || job.terms.eligibility?.minReputation !== 0 ||
      job.terms.eligibility.requiredCapabilities !== "1" || !job.providerAgent ||
      job.payer !== "main" || b.main !== host.main || host.payer !== b.main || q.payer !== b.main ||
      job.mint !== USDC_MINT || job.priceLamports !== "1000000" || job.providerAgent !== b.provider ||
      !b.task || job.task !== b.task || "listing" in b || !/^[a-f0-9]{64}$/.test(b.jobSpecHash) ||
      job.jobSpecHashHex !== b.jobSpecHash ||
      !Number.isSafeInteger(b.expiresAt) || b.expiresAt <= host.now || b.expiresAt > host.now + 60_000 ||
      b.expiresAt > q.reviewEndsAt || !q.submissionBound || q.submissionCount !== 1 || q.canPay !== true ||
      q.fee.mint !== null || BigInt(q.fee.lamports) < 5_000n || BigInt(q.fee.lamports) > 55_000n || b.workerAuthority === b.treasury ||
      b.main === b.workerAuthority || b.main === b.treasury) refuse();
  try {
    return { workerAuthority: address(b.workerAuthority), treasury: address(b.treasury) };
  } catch { return refuse(); }
}
