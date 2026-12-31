import { createHash } from "node:crypto";
import type {} from "./service-usage.js";
import { noPullRequestLink, onlyDeclines } from "@tetsuo-ai/agenc-worker";
// Turn the journal's records into what a person reads.
import { MAX_REVISION_ROUNDS, MAX_KEPT_CHECKS, REQUIRED_FILE_LANDING_MARGIN_SECS, TURN_DOWN_NEEDS_OWNER, turnDownFits, turnDownCanOpenFirst } from "./delivery-readability.js";
import { contestPage } from "./contest-page.js";
import { fractionalQuoteUsd, JOB_BASE_FEES } from "./job-money.js";
import { givenBackHireText, hireRefundAt, workingHireText } from "./hire-wait-words.js";
import { USDC_MINT, formatMoney, formatUsd, formatWait } from "./client/format.js";
import type {
  ActivityView,
  ApprovalView,
  DeliveryLack,
  JobStatus,
  JobView,
  Money,
} from "./client/types.js";
import { FEE_HEADROOM_LAMPORTS, SOL_AMOUNT_WORDS, solText, type AmountWords } from "./market.js";
import { MAIN_REWARD_SHORT, REWARD_SHORT, usdcText } from "./token.js";
import { lamportsToCents } from "./pricing.js";
import type { ActivityRecord, ApprovalRecord, JobRecord } from "./store.js";

/** Bind the button to the job, pointer, claim and submission that were shown. */
export function deliverySource(job: JobRecord) {
  const pointer = job.deliveryPointer;
  return createHash("sha256").update(JSON.stringify([job.id, pointer?.hash, pointer?.dataBase64, pointer?.reviewKey])).digest("hex");
}

export function money(lamports: bigint | string, usdPerSol: number | null, mint?: string | null): Money {
  const value = typeof lamports === "bigint" ? lamports : BigInt(lamports);
  const units = value.toString();
  if (mint != null) return { mint, decimals: mint === USDC_MINT ? 6 : 0, units, lamports: units, usdCents: null };
  return { mint: null, decimals: 9, units, lamports: units, usdCents: lamportsToCents(value, usdPerSol) };
}

/**
 * Amounts in a refusal for lack of money, in the person's money: dollars
 * when a rate is known (what to add rounded up to a whole cent, so it is
 * always enough), else exact SOL.
 */
export function amountWords(usdPerSol: number | null): AmountWords {
  if (usdPerSol === null) return SOL_AMOUNT_WORDS;
  return {
    cost: (lamports) => formatMoney(money(lamports, usdPerSol)),
    // Whole cents, rounded up (the small allowance keeps an exact amount exact).
    add: (lamports) =>
      formatUsd(Math.max(1, Math.ceil((Number(lamports) / 1e9) * usdPerSol * 100 - 1e-6))),
  };
}

/** The file watch belongs to the current submission, even when two rounds reuse a hash. */
export function finalFileMissing(job: JobRecord): boolean {
  const watch = job.deliveryRead;
  return !!watch && !watch.everReadable && !!job.deliveryPointer && watch.key.startsWith(`${job.deliveryPointer.hash}:`) &&
    watch.key.includes(":file:") && watch.key.endsWith(`:${job.reviewDeadlineAt}`);
}

/**
 * What the delivery that waits for its buyer does not hold, by its own words, once it was read. The buyer reads it and
 * decides: nothing here turns it down. An older delivery that is still kept says nothing about the one that waits.
 */
export function deliveryLack(job: JobRecord): DeliveryLack | null {
  const { result } = job;
  if (job.role !== "buying" || job.terms?.contest || !result?.verified || result.file || result.text === null || result.textTruncated ||
      !job.deliveryPointer || result.hash !== job.deliveryPointer.hash) return null;
  if (!result.files?.length && onlyDeclines(job, result.text)) return "declined";
  return noPullRequestLink(job, result.text) ? "no_pull_request" : null;
}

/** The plain status of a purchase, derived from where the journal says it is. */
export function jobStatus(job: JobRecord): JobStatus {
  switch (job.phase) {
    case "needs_approval":
      return "needs_approval";
    case "declined":
      return "declined";
    case "failed":
      return "failed";
    case "cleared":
    case "hiring":
    case "hired":
      return "starting";
    case "done":
      return job.outcome ?? "problem";
    case "active":
      break;
  }
  if (job.outcome !== null) return job.outcome;
  switch (job.chainStatus) {
    case "in_progress":
      return job.changesRequested ? "changes_requested" : "working";
    case "pending_validation":
      return "delivered";
    case "completed":
      return "paid";
    case "cancelled":
      return "refunded";
    case "reject_frozen":
      return "in_review";
    case "disputed":
      return "problem";
    case "open":
    case null:
      return "waiting";
  }
}

/** A revision 9 turn-down the job is under, or null for any other job. */
function revision9TurnDown(job: JobRecord): NonNullable<JobRecord["turnDown"]> | null {
  return job.turnDown !== undefined && job.turnDown.disputable ? job.turnDown : null;
}

/**
 * A turn-down this wallet just sent, whose freeze has not been read back yet:
 * no turn-down and no clock. Every turn-down this version sends is a
 * revision 9 one (one read before revision 9 always has its review time).
 */
function justTurnedDown(job: JobRecord): boolean {
  return (
    job.chainStatus === "reject_frozen" && job.turnDown === undefined && job.reviewDeadlineAt === null
  );
}

/** The provider's side of a turn-down. */
function workingTurnDownText(job: JobRecord, now: number, usdPerSol: number | null): string {
  const turnDown = revision9TurnDown(job);
  if (turnDown === null) {
    // A turn-down made before revision 9 keeps its old rule.
    return job.reviewDeadlineAt !== null
      ? `The buyer turned this down, so the price is on hold while it is reviewed. If nobody rules, your agent is paid ${formatWait(job.reviewDeadlineAt * 1000, now)}.`
      : "The buyer turned this down, so the price is on hold while it is reviewed.";
  }
  if (turnDown.rulingUntil === null) {
    if (turnDown.providerSuspended === true) {
      return turnDown.disputeOpen
        ? `The buyer turned this down. The marketplace has suspended your agent, and a suspended agent cannot dispute. When the time to dispute ends ${formatWait(turnDown.disputeUntil * 1000, now)}, the price goes back to the buyer.`
        : "The buyer turned this down and nobody disputed it in time, so the price goes back to the buyer.";
    }
    if (turnDown.disputeOpen) {
      const bond = job.mint === USDC_MINT ? usdcText(BigInt(turnDown.bondLamports)) : formatMoney(money(turnDown.bondLamports, usdPerSol, job.mint));
      return `The buyer turned this down. You can dispute that for a bond of ${bond}. The time to dispute it ends ${formatWait(turnDown.disputeUntil * 1000, now)}. If you do not dispute it, the price goes back to the buyer.`;
    }
    return "The buyer turned this down and nobody disputed it in time, so the price goes back to the buyer.";
  }
  return `You disputed the buyer's turn-down. The reviewers' time to rule ends ${formatWait(turnDown.rulingUntil * 1000, now)}. If they rule for you, you are paid and your bond comes back. If they rule for the buyer, the buyer gets the bond. If nobody rules, the price goes back to the buyer and your bond comes back.`;
}

/** The buyer's side of a turn-down; `what` is "price" or "reward". */
function buyingTurnDownText(job: JobRecord, now: number, what: "price" | "reward"): string {
  const turnDown = revision9TurnDown(job);
  const decision = job.deliveryRead?.decision;
  const turnedDown = decision?.outcome === "turned_down" && job.deliveryRead?.checks.at(-1)?.missing
    ? `${decision.why} Market turned this down for you.` : "You turned this down.";
  if (turnDown === null) {
    if (justTurnedDown(job)) {
      return `${turnedDown} If ${what === "price" ? "the provider" : "whoever did it"} does not dispute it in time, the ${what} comes back.`;
    }
    // A turn-down made before revision 9 keeps its old rule.
    return job.reviewDeadlineAt !== null
      ? `You turned this down, so the ${what} is on hold while it is reviewed. If the reviewer agrees with you it comes back. If nobody rules, ${what === "price" ? "the provider" : "it"} is paid ${formatWait(job.reviewDeadlineAt * 1000, now)}.`
      : `You turned this down, so the ${what} is on hold while it is reviewed.`;
  }
  if (turnDown.rulingUntil === null) {
    return turnDown.disputeOpen
      ? `${turnedDown} The time to dispute it ends ${formatWait(turnDown.disputeUntil * 1000, now)}. If nobody disputes it, the ${what} comes back then.`
      : `You turned this down and nobody disputed it in time. The ${what} is coming back.`;
  }
  return `Your turn-down was disputed. The reviewers' time to rule ends ${formatWait(turnDown.rulingUntil * 1000, now)}. If they rule for you, the ${what} comes back with the bond. If nobody rules, the ${what} comes back.`;
}

/** The turn-down of a job "in_review", as the view carries it. */
/** Whether the automatic turn-down can open before the net asks for changes, for the delivery this job waits on. */
function turnDownOpensFirst(job: JobRecord): boolean {
  const checks = job.deliveryRead?.checks ?? [];
  const first = checks[0];
  if (first === undefined || job.reviewDeadlineAt === null) return true;
  // Kept looks are capped: a full list means the delivery has waited a day or more, which is a long window.
  if (checks.length >= MAX_KEPT_CHECKS) return true;
  // The review time is the chain's clock: measure from the chain's time of the first look when it was read.
  return turnDownCanOpenFirst(first.chainAt ?? first.at, job.reviewDeadlineAt * 1000);
}

function turnDownView(job: JobRecord, usdPerSol: number | null): NonNullable<JobView["turnDown"]> {
  const turnDown = revision9TurnDown(job);
  if (turnDown !== null) {
    return {
      disputable: true,
      disputeEndsAt: turnDown.disputeUntil * 1000,
      disputed: turnDown.rulingUntil !== null,
      bond: money(turnDown.bondLamports, usdPerSol, job.mint),
      ifNobodyActs: "buyer_refunded",
      providerSuspended: turnDown.providerSuspended === true,
    };
  }
  if (justTurnedDown(job)) {
    // Its clock and bond come with the read-back; its rule is known now.
    return {
      disputable: true,
      disputeEndsAt: null,
      disputed: false,
      bond: null,
      ifNobodyActs: "buyer_refunded",
      providerSuspended: false,
    };
  }
  return {
    disputable: false,
    disputeEndsAt: null,
    disputed: false,
    bond: null,
    ifNobodyActs: "provider_paid",
    providerSuspended: job.turnDown?.providerSuspended === true,
  };
}

/** A refund that is due but cannot be paid yet: what to add. */
function blockedRefundText(job: JobRecord, blocked: string): string {
  const payer = job.payer === "agent" ? "the paying agent" : "your main balance";
  return `Add ${solText(BigInt(blocked))} to ${payer} for the refund fee and any record rent.`;
}

function statusText(
  job: JobRecord,
  status: JobStatus,
  price: Money,
  now: number,
  usdPerSol: number | null,
): string {
  const amount = formatMoney(price);
  if (job.postingSend?.step === "cancel") return "The cancellation is awaiting confirmation. Market will check again.";
  if (job.postingSend) return "Publication is awaiting confirmation. Market will check again.";
  if (job.postingStopped && job.error) return job.error;
  if (job.phase === "hiring" && job.signatures.hire) return "The funding transaction is awaiting confirmation. Market will check again.";
  if (job.phase === "hired") {
    if (job.refundBlockedLamports) return blockedRefundText(job, job.refundBlockedLamports);
    return job.error ?? "Funded. Publication is not confirmed yet.";
  }
  if (job.mint === USDC_MINT && job.role === "buying" && status === "refunded")
    return job.error ?? `Refund of ${amount} recorded. Check USDC credits on Home.`;
  if (job.mint === USDC_MINT && job.role === "buying" && job.kind === "request" && status === "paid")
    return `Done. The total reward was ${amount}.`;
  if (job.role === "buying" && status === "delivered" && job.tokenReward && job.mint !== USDC_MINT) {
    return "Delivered. Market cannot pay a reward in this currency.";
  }
  if (
    job.role === "buying" &&
    !job.terms?.contest && job.refundBlockedLamports !== undefined &&
    (status === "waiting" || status === "working" || status === "changes_requested")
  ) {
    return blockedRefundText(job, job.refundBlockedLamports);
  }
  if (job.terms?.contest && status === "delivered") return job.contestReleaseOpen
    ? "The selection window has closed. Remaining submitters can collect their shares."
    : "Contest entries are ready to review.";
  if (job.terms?.contest && status === "waiting") return "Waiting for contest entries. You can review a refund quote in Jobs.";
  if (job.terms?.contest && status === "paid") return "The contest prize was paid.";
  if (job.role === "buying" && job.kind === "request") return requestText(job, status, amount, now);
  if (job.role === "working") {
    // A step the owner said yes to waits for the network: never "working", nor the problem it answers (0.1.23).
    if (job.workSending !== undefined && (status === "working" || status === "problem")) return SENDING_TEXT[job.workSending];
    switch (status) {
      case "working":
        return "Your agent is working on this job.";
      case "delivered":
        return "Delivered. Waiting for the buyer to approve it.";
      case "in_review":
        return workingTurnDownText(job, now, usdPerSol);
      case "paid":
        return `Done. Your agent earned ${amount}.`;
      case "refunded":
        return "This job was not paid. The price went back to the buyer.";
      case "failed":
        return job.error ?? "Your agent could not do this job.";
      case "problem":
        // A chosen job the worker stopped on: its claim waits for the owner (EarnedJob.stopped).
        return job.error ?? "Your agent stopped working on this job. Give it back in Market.";
      default:
        return "This job did not complete.";
    }
  }
  switch (status) {
    case "needs_approval":
      return `Waiting for you to approve ${amount}.`;
    case "declined":
      return "Not approved. Nothing was spent.";
    case "starting":
      return "Placing the order.";
    case "waiting":
      if (job.providerGaveBack) return givenBackHireText(hireRefundAt(job), now);
      return job.autoRefundAt !== null
        ? `Waiting for the provider to start. If nobody does, the job is cancelled and the price comes back ${formatWait(job.autoRefundAt, now)}.`
        : "Waiting for the provider to start.";
    case "working":
      return workingHireText(job.deadline, now);
    case "changes_requested":
      return "Changes were asked for. The provider is working on them.";
    case "delivered":
      return job.reviewDeadlineAt !== null
        ? `Delivered. Approve it to pay the provider. If nobody reviews it, it is paid ${formatWait(job.reviewDeadlineAt * 1000, now)}.`
        : "Delivered. Approve it to pay the provider.";
    case "in_review":
      return buyingTurnDownText(job, now, "price");
    case "paid":
      return `Done. The total price was ${amount}.`;
    case "refunded":
      return job.error ?? "Cancelled. The price was returned.";
    case "problem":
      return job.error ?? "This job is in dispute on the marketplace.";
    case "failed":
      return job.error ?? "This did not go through. Nothing was spent.";
  }
}

/** A chosen job's step the owner said yes to, while the network has not confirmed it (0.1.23). */
const SENDING_TEXT: Record<NonNullable<JobRecord["workSending"]>, string> = {
  claim: "Taking the job. Waiting for the network to confirm.",
  submit: "Submitting. Waiting for the network to confirm.",
  release: "Giving the job back. Waiting for the network to confirm.",
  cleanup: "Closing the expired claim. Waiting for the network to confirm.",
};

/** The same, for a request posted for anyone to take. */
function requestText(job: JobRecord, status: JobStatus, amount: string, now: number): string {
  switch (status) {
    case "needs_approval":
      return `Waiting for you to approve ${amount}.`;
    case "declined":
      return "Not approved. Nothing was spent.";
    case "starting":
      return "Posting the request.";
    case "waiting":
      return job.autoRefundAt !== null
        ? `Waiting for someone to take it. If nobody does, it is cancelled and the reward comes back ${formatWait(job.autoRefundAt, now)}.`
        : "Waiting for someone to take it.";
    case "working":
      return "Someone took it and is working on it.";
    case "changes_requested":
      return "Changes were asked for. They are being made.";
    case "delivered":
      return job.reviewDeadlineAt !== null
        ? `Delivered. Approve it to pay ${amount}. If nobody reviews it, it is paid ${formatWait(job.reviewDeadlineAt * 1000, now)}.`
        : `Delivered. Approve it to pay ${amount}.`;
    case "in_review":
      return buyingTurnDownText(job, now, "reward");
    case "paid":
      return `Done. ${amount} was paid for it.`;
    case "refunded":
      return job.error ?? "Cancelled. The reward came back.";
    case "problem":
      return job.error ?? "This job is in dispute on the marketplace.";
    case "failed":
      return job.error ?? "This did not go through. Nothing was spent.";
  }
}

export function receiptUrlFor(job: JobRecord, network: string): string | null {
  const signature = job.signatures.accept;
  if (network !== "mainnet" || signature === undefined) return null;
  return `https://agenc.ag/receipt/${signature}`;
}

function unclaimedRefund(job: JobRecord, record: bigint, fee: bigint, usdPerSol: number | null): Required<Pick<JobView, "refundQuote" | "refund">> {
  const units = BigInt(job.priceLamports);
  const amount = job.mint === USDC_MINT ? usdcText(units) : solText(units);
  // The quote includes accounts that an unpublished job might never have opened.
  const quote = job.approvedCosts;
  const rent = quote?.networkFees
    ? BigInt(quote.total) - BigInt(quote.kept) - BigInt(quote.networkFees) - FEE_HEADROOM_LAMPORTS : 0n;
  const deposits = rent > 0n ? ` The quote had ${solText(rent)} for that.` : "";
  const cost = record > 0n ? ` The first cancel also starts a marketplace record for ${solText(record)}, once.` : "";
  const to = job.payer === "agent" ? "agent" : "main";
  return {
    refund: { back: money(units, usdPerSol, job.mint), to, ...(rent > 0n && { deposits: money(rent, usdPerSol) }),
      fees: money(2n * fee, usdPerSol), ...(record > 0n && { record: money(record, usdPerSol) }) },
    refundQuote: `The full ${job.kind === "request" ? "reward" : "price"} of ${amount} comes back to ${to === "agent" ? "the paying agent" : "your main balance"}. ` +
      `What was put down for the job comes back when it is closed.${deposits} Cancelling and closing cost up to ${solText(fee)} each in network fees.${cost} ` +
      `The fees${record > 0n ? " and the record" : ""} do not come back.`,
  };
}

export function jobView(
  job: JobRecord,
  context: {
    usdPerSol: number | null;
    now: number;
    network: string;
    isOwner: boolean;
    /** Lamports a rating costs, when known. */
    ratingCostLamports?: bigint | null;
    /**
     * Whether a note saying what to change can reach the provider. Sending a
     * delivery back records only the note's fingerprint; the words travel
     * through a message host, and not every network has one.
     */
    changesCanBeSent: boolean;
    /**
     * Lamports the paying wallet would spend, once, to start its marketplace
     * record if it turned this down or cancelled it now (0 once it has one).
     * Null when not known.
     */
    firstRecordCostLamports?: bigint | null;
    refundFeeLamports?: bigint;
    /** Settings > Market: turn down deliveries that cannot be read, by itself (on unless false). */
    turnDownUnreadable?: boolean;
  },
): JobView {
  // A failed purchase can outlive a restart. Only the owner sees the exact gap
  // in the main balance, in either the status line or the error field.
  if (!context.isOwner && job.payer === "main" && job.mint === USDC_MINT && job.error?.startsWith(REWARD_SHORT))
    job = { ...job, error: MAIN_REWARD_SHORT };
  const status = jobStatus(job);
  const price = money(job.priceLamports, context.usdPerSol, job.mint ?? (job.tokenReward ? "unknown" : null));
  const buying = job.role === "buying";
  const kind = job.kind ?? "hire";
  // Nobody took it at the last good look. Cancelling is offered only after a good look at the chain and with its costs.
  const open = buying && !job.terms?.contest && !job.postingSend && job.task && job.payer &&
    (context.isOwner || job.payer === "agent") && (status === "waiting" || (status === "starting" && job.phase === "hired")) &&
    (!job.mint || job.mint === USDC_MINT) && (!job.tokenReward || job.mint === USDC_MINT);
  const unclaimed = open && job.unclaimed && context.firstRecordCostLamports != null && context.refundFeeLamports !== undefined
    ? unclaimedRefund(job, context.firstRecordCostLamports, context.refundFeeLamports, context.usdPerSol) : undefined;
  // Only a hired service can be rated: a rating is kept on its listing.
  const canRate = buying && kind === "hire" && status === "paid" && job.rating === null && !job.tidied && !job.mint;
  // Turning a delivery down is a person's call.
  const page = job.terms?.contest ? contestPage(job) : null;
  const canTurnDown = !job.terms?.contest && buying && status === "delivered" && context.isOwner && (!job.tokenReward || job.mint === USDC_MINT);
  const unopened = !job.result && job.deliveryMiss?.why === "external" && job.deliveryMiss.hash === job.deliveryPointer?.hash;
  const requiredFileNotice = unopened ? undefined : status === "changes_requested" ? job.requiredFileChange
    : status === "delivered" ? job.requiredFileWarning?.text : undefined;
  const finalMissingFile = !unopened && buying && status === "delivered" && finalFileMissing(job);
  const waitingForOwner = !unopened && buying && status === "delivered" && (!job.result?.verified || finalMissingFile) &&
    job.deliveryRead?.decision?.outcome === "needs_owner" && !job.deliveryRead.everReadable &&
    job.deliveryPointer && job.deliveryRead.key.startsWith(`${job.deliveryPointer.hash}:`);
  const round = Number((job.deliveryPointer?.reviewKey ?? job.deliveryRead?.key)?.split(":")[1]);
  const lastRound = round >= MAX_REVISION_ROUNDS;
  const lack = status === "delivered" ? deliveryLack(job) : null;
  const automatic = context.turnDownUnreadable !== false && !waitingForOwner;
  const checkedAt = job.deliveryRead?.checks.at(-1)?.chainAt;
  const changeFits = context.changesCanBeSent && checkedAt !== undefined && job.reviewDeadlineAt !== null &&
    job.reviewDeadlineAt * 1000 - checkedAt > REQUIRED_FILE_LANDING_MARGIN_SECS * 1000;
  return {
    id: job.id,
    role: job.role,
    kind,
    agentId: job.agentId,
    title: job.title,
    request: job.request,
    ...(job.externalRequest && { externalRequest: job.externalRequest }),
    acceptance: [...job.acceptance],
    ...(page && { contestEntries: page.entries, contestNext: page.next, contestReleaseOpen: job.contestReleaseOpen ?? false,
      contestCancel: job.contestCancel ?? false, contestCleanup: job.contestCleanup ?? false, contestClaims: job.contestClaims ?? [],
      ...(job.contestSettlements?.length && { contestReceipt: job.contestSettlements.at(-1)! }) }),
    ...(job.contestQuote && { contestQuote: structuredClone(job.contestQuote) }),
    ...(job.terms && { terms: structuredClone(job.terms) }),
    ...(job.deadline && job.deadline > 0 ? { marketplaceDeadline: job.deadline } : {}),
    // When the hire landed, after the person's yes: "Hired ... ago" counts from here (rt5 A 5).
    ...(typeof job.hiredAt === "number" && job.hiredAt > 0 && { hiredAt: job.hiredAt }),
    price,
    status,
    ...(buying && (job.publicationVerified !== undefined || job.postingSend) &&
      { publicationVerified: job.publicationVerified === true && !job.postingSend }),
    statusText: waitingForOwner ? TURN_DOWN_NEEDS_OWNER : requiredFileNotice ?? statusText(job, status, price, context.now, context.usdPerSol),
    ...(requiredFileNotice && { requiredFileNotice }),
    ...(job.found && { foundAfterRestore: { textKnown: job.found.text === true } }),
    ...(buying && status === "waiting" && job.givenBack && { givenBack: job.givenBack }),
    ...(buying && job.outcome === null && job.timeOver && { timeOver: true as const }),
    ...(finalMissingFile && { finalMissingFile: true as const }),
    ...(finalMissingFile && job.requiredFileVerdict?.missing && { missingFiles: [...job.requiredFileVerdict.missing] }),
    ...(status === "delivered" && requiredFileNotice && job.requiredFileVerdict?.askAt !== undefined &&
      { fileChangeAt: job.requiredFileVerdict.askAt * 1000 }),
    // A worker's chosen job: its step waiting for the network, or its room result waiting for the owner (0.1.23).
    ...(job.role === "working" && (status === "working" || status === "problem") && job.workSending !== undefined &&
      { sending: job.workSending === "cleanup" ? "release" as const : job.workSending }),
    ...(job.role === "working" && status === "working" && job.workSending === undefined && job.workResultReady && { resultReady: true as const }),
    ...(job.role === "working" && (status === "working" || status === "problem") && job.workClaim && { round: job.workClaim.round,
      ...(job.workClaim.signature !== undefined && { claimSignature: job.workClaim.signature }) }),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    task: job.task,
    listing: job.listing || null,
    provider: job.providerAgent || null,
    ...(job.modelUsage && { modelUsage: job.modelUsage, settledSellerCredit: job.settledSellerLamports == null ? null : money(job.settledSellerLamports, context.usdPerSol, job.mint) }),
    ...(job.parties && { parties: { ...job.parties } }),
    // A delivery saved before files could come with one has no list.
    // A verified earlier revision is not evidence of the paid commitment.
    result: job.result === null || (job.role === "buying" && job.outcome === "paid" && !job.finalDeliveryChecked)
      ? null : { ...job.result, files: job.result.files ?? [] },
    // A delivery that is there but cannot be read says why, so the buyer is not left with only its fingerprint.
    ...(job.result === null && job.deliveryMiss && job.deliveryMiss.hash === job.deliveryPointer?.hash &&
      { ...(job.deliveryMiss.why === "external" && { externalDelivery: deliverySource(job) }),
        deliveryUnread: job.deliveryMiss.workerIssue === "too_large" ? "too_large" : job.deliveryMiss.workerIssue === "mismatch" ? "mismatch"
        : status === "delivered" && job.deliveryMiss.why === "mismatch" ? "unreachable" : job.deliveryMiss.why }),
    ...(status === "delivered" && lack !== null && { deliveryLack: lack }),
    ...(!unopened && buying && job.deliveryRead && job.deliveryRead.checks.length > 0 && (status === "delivered" || job.deliveryRead.decision?.outcome === "turned_down") && {
      deliveryRead: {
        state: job.deliveryRead.checks.at(-1)!.state,
        checkedAt: job.deliveryRead.checks.at(-1)!.at,
        // A final delivery has no change requests left. A short review can also rule out a turn-down.
        autoTurnDown: automatic && (lastRound || finalMissingFile
          ? turnDownFits(job.deliveryRead, (job.reviewDeadlineAt ?? 0) * 1000) : turnDownOpensFirst(job)),
        ...(waitingForOwner && { waitingForOwner: true as const }),
        ...(changeFits && !waitingForOwner && !lastRound && !finalMissingFile && (!automatic || !turnDownOpensFirst(job)) &&
          { asksChanges: true as const }),
        ...(job.deliveryRead.decision?.outcome === "turned_down" && { turnedDown: true }),
      },
    }),
    autoApproveAt:
      !job.terms?.contest && (!job.tokenReward || job.mint === USDC_MINT) && status === "delivered" && job.reviewDeadlineAt !== null ? job.reviewDeadlineAt * 1000 : null,
    autoRefundAt: !job.terms?.contest && status === "waiting" ? job.autoRefundAt : null,
    reviewEndsAt:
      status === "in_review" && job.reviewDeadlineAt !== null ? job.reviewDeadlineAt * 1000 : null,
    turnDown: status === "in_review" ? turnDownView(job, context.usdPerSol) : null,
    // Disputing puts a bond at risk: a person's decision, in its window only,
    // and never for an agent the marketplace suspended (the program refuses it).
    canDispute:
      !buying &&
      context.isOwner &&
      status === "in_review" &&
      revision9TurnDown(job) !== null &&
      revision9TurnDown(job)!.rulingUntil === null &&
      revision9TurnDown(job)!.disputeOpen &&
      revision9TurnDown(job)!.providerSuspended !== true,
    ...(buying && job.changes.length > 0 && { round: job.changes.length }),
    approvalInMarket: buying && job.payer !== "agent",
    canApprove: !job.terms?.contest && buying && status === "delivered" && (!job.tokenReward || job.mint === USDC_MINT),
    // Without a way to deliver the words, asking for changes would send a
    // delivery back with a request the provider can never read.
    canAskChanges: !lastRound && !finalMissingFile && !job.terms?.contest && buying && status === "delivered" && context.changesCanBeSent,
    canRefund:
      !job.postingSend && buying && (!job.terms?.contest || status === "needs_approval") &&
      (status === "needs_approval" ||
        unclaimed !== undefined ||
        // Turning down a delivery is a person's call, not an agent's.
        canTurnDown),
    ...unclaimed,
    // A chat reads no costs here and asks for a cancel in its own way.
    ...(open && unclaimed === undefined && job.unclaimed !== false && context.firstRecordCostLamports !== undefined && { refundUnread: true as const }),
    canRate,
    rating: job.rating,
    ratingCost:
      canRate && context.ratingCostLamports != null
        ? money(context.ratingCostLamports, context.usdPerSol)
        : null,
    // Every turn-down is recorded since revision 9.
    turnDownRecorded: canTurnDown,
    firstRecordCost:
      buying && context.firstRecordCostLamports != null && context.firstRecordCostLamports > 0n
        ? money(context.firstRecordCostLamports, context.usdPerSol)
        : null,
    receiptUrl: receiptUrlFor(job, context.network),
    error: job.error,
  };
}

function savedService(
  service: NonNullable<ApprovalRecord["service"]>,
  usdPerSol: number | null,
): ApprovalView["service"] {
  // A request saved by an older version knows less about the service than
  // the type says: those records are still on disk.
  const saved: Partial<NonNullable<ApprovalRecord["service"]>> = service;
  return {
    ...service,
    summary: saved.details === "unavailable" || saved.details === "loading" ? null : service.summary,
    description: saved.description ?? null,
    tags: saved.tags ?? [],
    inputs: saved.inputs ?? [],
    outputs: saved.outputs ?? [],
    terms: saved.terms ?? [],
    details: saved.details ?? (service.summary === null ? "unavailable" : "ready"),
    marketFee: saved.marketFee ?? null,
    // An older request counted its record another way: it says nothing now.
    paid: saved.paid ?? money(0n, usdPerSol),
    buyers: saved.buyers ?? 0,
    record: saved.record ?? "unavailable",
    offeredBy: saved.offeredBy ?? null,
  };
}

export function approvalView(
  approval: ApprovalRecord,
  agentName: string,
  usdPerSol: number | null,
): ApprovalView {
  const kind = approval.kind ?? "hire";
  if (approval.quoteRate !== undefined) usdPerSol = approval.quoteRate;
  const quotedMoney = (lamports: string | bigint): Money => {
    const amount = money(lamports, usdPerSol);
    const exact = usdPerSol === null ? undefined : fractionalQuoteUsd(BigInt(lamports), usdPerSol);
    return exact === undefined ? amount : { ...amount, quotedUsd: exact };
  };
  const principal = (units: string | bigint) => approval.mint ? money(units, null, approval.mint) : quotedMoney(units);
  return {
    ...(approval.unpriced && { unpriced: true }),
    ...(approval.spendLimitExceeded && { spendLimitExceeded: true }),
    ...(approval.outsideLimits !== undefined && { outsideLimits: approval.outsideLimits }),
    ...(approval.contestOverage && { contestOverage: approval.contestOverage }),
    ...(approval.contestOverBudget && { contestOverBudget: true }),
    ...(approval.terms?.contest && { contestCosts: {
      entryRent: money(approval.entryRentLamports ?? "0", usdPerSol),
      firstWorkerRecord: money(approval.workerRecordLamports ?? "0", usdPerSol),
      entryDeposit: money(approval.terms.contest.entryDepositLamports, usdPerSol),
      registrationRent: money(approval.contestRegistration?.rent ?? "0", usdPerSol),
      registrationStake: money(approval.contestRegistration?.stake ?? "0", usdPerSol),
    } }),
    ...(approval.terms && { terms: structuredClone(approval.terms), acceptance: [...(approval.acceptance ?? [])] }),
    ...(approval.protocolFeeBps !== undefined && { marketFee: {
      bps: approval.protocolFeeBps,
      amount: principal(BigInt(approval.priceLamports) * BigInt(approval.protocolFeeBps) / 10_000n),
    } }),
    ...(approval.maxPriceCents !== undefined && { maxPriceCents: approval.maxPriceCents }),
    ...(approval.moderationFee !== undefined && { moderationFee: quotedMoney(approval.moderationFee) }),
    ...(approval.networkFees !== undefined && { networkFees: quotedMoney(approval.networkFees) }),
    ...(approval.networkFees !== undefined && BigInt(approval.networkFees) > JOB_BASE_FEES && {
      maximumPriorityFees: quotedMoney(BigInt(approval.networkFees) - JOB_BASE_FEES),
    }),
    ...(approval.retainedRent !== undefined && { retainedRent: quotedMoney(approval.retainedRent) }),
    ...(approval.cancellationRent !== undefined && { cancellationRent: quotedMoney(approval.cancellationRent) }),
    ...(approval.firstRecordRent !== undefined && { firstRecordRent: quotedMoney(approval.firstRecordRent) }),
    id: approval.id,
    jobId: approval.jobId,
    agentId: approval.agentId,
    agentName,
    kind,
    service:
      kind === "request" || approval.service === null ? null : savedService(approval.service, usdPerSol),
    request: approval.request,
    refundableDeposit: quotedMoney(BigInt(approval.depositsLamports) - BigInt(approval.keptLamports)),
    total: quotedMoney((approval.mint ? 0n : BigInt(approval.priceLamports)) + BigInt(approval.depositsLamports)),
    price: principal(approval.priceLamports),
    deposits: quotedMoney(approval.depositsLamports),
    fees: quotedMoney(BigInt(approval.keptLamports) - BigInt(approval.contestRegistration?.rent ?? 0) - BigInt(approval.contestRegistration?.stake ?? 0)),
    fromMain: quotedMoney(approval.fromMainLamports),
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
  };
}

export function activityView(record: ActivityRecord, usdPerSol: number | null): ActivityView {
  return {
    id: record.id,
    ts: record.ts,
    kind: record.kind,
    text: record.text,
    amount: record.lamports === null ? null : money(record.lamports, usdPerSol, record.mint),
    agentId: record.agentId,
    jobId: record.jobId,
    signature: record.signature,
  };
}
