import { checkDraftWords, wordChecks, WordCheckError } from "./contentReview.js";
import { setTimeout as delay } from "node:timers/promises";
import { boundPostPayees, type BoundPost } from "./bound-post.js";
import { contactText, parseContact } from "./client/public-contact.js";
import { MarketContacts } from "./market-contacts.js";
import { withContactDecision } from "./public-entry.js";
import { claimFacts, claimRefusal, countClaim, countFinish, countStep, depositReturns, dropOrder, endedClaims, followOrder, limitsView, missedStep, type ComparedSoFar, newLimits, orderFacts, orderRefusal, outsideLimits, paymentRefusal, LIMITS_CHANGED, raiseOrder, rememberSigned, settleStep, StandingGate, standingRecord, stepAccounts, watchedChain, type ClaimFacts } from "./standing-limits.js";
import { STANDING_CAPABILITIES, type LimitsInput, type LimitsView } from "./client/limits.js";
import { PollPolicy, type PollSettings } from "./poll-policy.js";
import type { SharedReads } from "./shared-reads.js";
import { offerFeeRefusal } from "./standing-limits.js";
import { feeQuote, operationFee, withFeeLimit } from "./priority-fee.js";
import { checkingOffer, forWorkAction, WorkDisplays } from "./simulation-previews.js";
import { BASE_FEE_LAMPORTS } from "./network-fee.js";
import { assertNewClaimsOpen, watchPaidClaims, type PaidExecutions, type ClaimActivity } from "./update-handover.js";
import { fileCorrectionAllowed } from "./service-usage.js";
import { publishTaskReview } from "./task-review-publication.js";
import { reviewBytes, type SignedTaskReview, type TaskReview } from "./client/task-review.js";
import { isTransferRequest, type CreditQuote, type CreditRequest, type HistoryQuery, type HistoryRow } from "./client/money-operations.js";
import { creditRequest, creditTerms, creditText, listCredits } from "./usdc-credits.js";
import type { TransferReservation } from "./operation-receipts.js";
import { contestStake } from "./contest-retirement.js";
import { classifyChange, historyUnfinished, indexChange, indexAccountChanges, fillPostDebit, jobReceipts, usdcRefundActivity, type AccountChange, type HistoryReads } from "./money-history.js";
import { catchUp, historyBehind } from "./history-live.js";
import { canRetryOperation, operationId, operationFingerprint, reconcileOperation, sendOperation, operationMemo, type MoneyOperation, type TransferRequest, type TransferQuote, type RatingQuote } from "./operation-receipts.js";
import type { ShownDelivery } from "./client/job-exchange.js";
import { verifiedNames, deliveryParts, textMayBeFile, requireShownDelivery, currentSubmission, verifiedEvidence, readEvidenceChunk, acknowledgeEvidenceChunk, requireInspection, ANY_FILE, checkPublicFiles, missingFiles, missingPublicFiles, requireOutputFiles } from "./delivery-evidence.js";
import { reviewerScope, roomImportEvidence, type RequiredFileCheck, type RoomImportScope } from "./delivery-evidence.js";
import { localExchangeHistory, rememberExchange } from "./exchange-history.js";
import { JobExchangeSession } from "./job-exchange-session.js";
import { ExchangeRelay } from "./exchange-relay.js";
import { approvedRecipient } from "./private-inputs.js";
import { walletRoomWork } from "./room-work.js";
import { ExchangeJournal, JobExchange, approvedOutputs, approvedPrivateInputs, approvedRequirement, confirmedParties, stagePrivateInputs, privateRequirementFromSpec, privateOutputPointer, openBuyerOutput, openLegacyBuyerOutput, digest, type Parties, type PrivateBundle } from "./private-inputs.js";
import type { DeliveryBinding, DeliveryChunkAck, OutputAgreement, PrivateInputPart } from "./client/job-exchange.js";
import { DEFAULT_OUTPUT_AGREEMENT, OutputAgreementError, checkOutputAgreement, outputAgreementCriterion, outputAgreementFromSpec, requiredDeliveryFiles } from "./client/job-exchange.js";
import { startProviderHeartbeat, type ServingListing } from "./client/provider-heartbeat.js";
import { CHOOSE_MODEL_AGAIN, DEFAULT_EARN_IDLE_POLL_INTERVAL_MS } from "./earn.js";
import { pendingBusinessPayments, restoredBusiness, stagedBusiness, requireFreshRehearsals, unresolvedChildDispatch } from "./business-backup.js";
import { checkBusinessRoom, restoredSeller } from "./business-room.js";
import { jobTried, ONE_TRY_OVER, missingPullRequest, onlyDeclines, buildPrompt, chosenResult, provedRoomResult, recordRoomResult, recordTakeCard, takeCard, type OpenClaim, correctChosenWork, decodeTaskDescription, isOwnResult, JobSpecError, keepOwnResult, ownResultTerms, OwnResultRefused, previousOwnText } from "@tetsuo-ai/agenc-worker";
import { draftOutbox, prepareOutbox, pruneOutbox } from "./outbox.js";
import { deliveryText, givenFiles, ownDelivery, ownDeliveryWithFiles } from "./own-delivery.js";
import { checkWorkFiles, correctionInputs, hasDeliveryFiles, inspectWorkChunk, workFileSource } from "./work-inspection.js";
import { readJobParties } from "./job-parties.js";
import { projectInbox } from "./action-inbox.js";
import type { PortableBusiness, RecoveryView } from "./client/business.js";
import { withPurchaseStep, reconcilePurchaseSends, finishChildReserve } from "./child-publication.js";
import { pendingDebit, pendingFunding, reservedForPayer, reservationSigner, spendingChain } from "./child-reservations.js";
import { withChildSettlement, remainingChildFees, reconcileChildSettlement } from "./child-settlement.js";
import { childRatingSigner } from "./child-rating.js";
import { deliveredChildShare, signChildShare, stageChildShare } from "./child-share.js";
import { ChildHires, childDigest, childPolicyFor, readChildEvidence, refuseChild, sameGrant } from "./child-hire.js";
import { childForJob, childHolds, childOwnsKey, childState } from "./child-hire-store.js";
import { ExecutorBudgetError, ExecutorCapabilityError, ExecutorError, parseJobBrief } from "@tetsuo-ai/agenc-worker";
// The wallet: one main balance, one small wallet per agent, and a journal of
// every job. It accepts plain requests ("hire this", "approve that"), decides
// whether the agent's own allowance covers them or a person must say yes,
// and then builds, signs and follows the marketplace transactions itself.
//
// An agent can never name a destination, an amount to send, or a transaction.
// The worst a compromised agent can do is spend the allowance in its own
// wallet on marketplace jobs, each of which is escrowed and refundable.
import { recordSent } from "./sent-records.js";
import { disputeMovedLamports, disputeNoteText, hireMovedLamports, turnDownNoteText } from "./money-words.js";
import { paymentBackLamports, paymentBackNoteText, tidiedNoteText } from "./money-words.js";
import { abortableTransport, fundedOfferId, inTransportScope, scopeAdapterRequests, listingRequest, transportSignal, withListingOperation, type ListingOperation, type AllowanceCharge, type PendingListingSend } from "./transport-scope.js";
import { describeSendFailure, thrownAt } from "./send-refusal.js";
import { recordListingCreation, recordSellerDecision, sellerReceipt } from "./seller-operation.js";
import { saveSellerOffer, type SellerEffect, type SellerDecision } from "./seller-decision.js";
import { checkHireOperator, checkOfferOperator, checkOperator } from "./payable-operator.js";
import { fillCatalogTerms, reducesListingCapacity, resolveTerms, sameChainTerms, sellerProceeds, storedTerms } from "./seller-terms.js";
import { sellerListingSpec, SUPPLIER_CURRENCY } from "./seller-terms.js";
import { readListingsNow } from "./listing-now.js";
import { sameFundingLamports, sameServiceAdmission } from "./seller-funding-match.js";
import { readServiceRehearsal } from "./service-rehearsal.js";
import { fractionalQuoteUsd } from "./job-money.js";
import { findAgentStatsPda, findCreatorStatsPda, findHireRecordPda, findModerationConfigPda, findProtocolConfigPda, findTaskJobSpecPda, getAgentStatsSize } from "@tetsuo-ai/marketplace-sdk";
import type { PublicContact, SeenService, SellerOfferInput } from "./client/protocol.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  getBase64EncodedWireTransaction, type Transaction,
  getSignatureFromTransaction, getTransactionDecoder, createNoopSigner, address, type Address, type Instruction, type KeyPairSigner, type Signature, type TransactionSigner } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, facade, findHireRatingPda,
  AGENC_COORDINATION_ERROR__COOLDOWN_NOT_ELAPSED, extractCustomProgramErrorCode,
  AgencError, failedTokenPayment, TokenPaymentShortfall, type SendOptions,
  SubmissionStatus,
  TaskStatus,
  directClaimState,
  findClaimPda,
  getTaskClaimDecoder,
  getTaskClaimDiscriminatorBytes,
  getTaskMarkerSize,
  taskThread,
  values,
  getTaskModerationSize,
} from "@tetsuo-ai/marketplace-sdk";
import { childHireActions } from "./child-hire-store.js";
import { workerMint, workerJob, workAddress, quoteTransfers, transfersAsShown, workAuthorizationTerms, releaseQuoteLifetime } from "./worker-jobs.js";
import type { WorkerQuote, WorkAction } from "./client/types.js";
import { deadlineFromChain, monotonicMs, readClaimAccountRentMinimums, loadState as loadWorkerState, saveState as saveWorkerState, type SubmissionIntent, type WorkerDispatch, heldWorkEligibility, workEligibility, browseOpenWork, openWorkFacts, heldWork, takeOpenWork, ChosenWorkRefused, ChosenTakeNotSent, finishChosenWork, type OpenWork, type HeldWork, readReviewEnvelope, decodeHostedBrief, fetchAndVerifyJobSpec, heldJobText, OutsideJobText, isAgencContentUri, SELLER_SETUP_KEPT, oneLook, type Seen, settleChosenSend, pendingChosenSend, type ChosenSend, type ChosenSendOutcome, type WorkerContext, type WorkerAgent } from "@tetsuo-ai/agenc-worker";
import { atOnce, signingLook, withSigningLook, beforeItIsMade, freeTurn, gathering, inPassing, lookForWindow, RENT } from "./at-once.js";
import { assertionFailed, laterRentWithinApproval, readHireRent } from "./money-assertions.js";
import { deliveryNotice, type ReviewHistory } from "./review-history.js";
import type { HistoryLook } from "./settlement.js";
import { MAX_REVISION_ROUNDS, decisionName, disputeReceiptMatches, type DisputeEvidence, lostText, noteEndedText, noteReceiptMatches, noteStateText, prepareReviewFiles, publishCheckedFiles, savedNote, reviewChargeCents, quoteReview, reviewAccounts, reviewRead, reviewAttachments, reviewNote } from "./review.js";
import { CONTEST_FILE_OWNER, DELIVERY_UNREAD_WORDS, unreadableDeliveryWords } from "./client/types.js";
import { REQUIRED_FILE_LANDING_MARGIN_SECS, AUTO_TURN_DOWN_MIN_GAP_MS, CHANGE_REQUEST_WITHIN_MS, AUTO_TURN_DOWN_NOTE, AUTO_TURN_DOWN_WITHIN_MS, TURN_DOWN_NEEDS_OWNER, autoTurnDownGate, newWatch, nextReviewLook, recordCheck, turnDownCanOpenFirst, type ReadCheck, type ReadWatch } from "./delivery-readability.js";
import { DeliveryLooks, type DeliveryLook } from "./delivery-looks.js";
import type { ReviewAction, ReviewAttachment, ReviewConfirmation, ReviewDraft, ReviewQuote, ReviewRecord } from "./client/reviews.js";
import { SYSTEM_PROGRAM_ADDRESS, historyNotOffered, isNetworkTrouble, pollRead, readFor, scopedChainReads, transferInstruction, type Chain, type RawAccount } from "./chain.js";
import { DEFAULT_MAX_PAUSE_MS, DEFAULT_PAUSE_MS, isRefusal, RpcBusyError, withClaimPriority } from "./rpc-limit.js";
import { approvedSend, askedFor, CONFIRMATION_BUDGET_MS, currentApproval, signedRpc, fullAllowance, MoreUnits, newDispatch, PreflightRefusal, retryCompute, sendDeadlines, unitRefused } from "./approved-send.js";

/**
 * Find the limiter's own error and its retry time, or for balances a direct refusal. On the wallet's chain it arrives wrapped
 * in WalletError("NETWORK") (chain.ts network()), so the top error alone is not enough.
 */
function rpcBusy(error: unknown, includeRefusals = false): (Error & { retryAt?: number }) | undefined {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 6; depth += 1) {
    if (current instanceof RpcBusyError || current.name === "RpcBusyError" || (includeRefusals && isRefusal(current))) return current;
    current = current.cause;
  }
  return undefined;
}
import { deliveryFileType, deliveryFileProblem, type DeliveryFile } from "./client/delivery-files.js";
import { exactAmount, formatMoney } from "./client/format.js";
import { MAIN_REWARD_SHORT, USDC, pendingCredit, readToken, requireUsdc, requireWallet, rentReader, tokenLedger, ledger, allowlist, ata, checkedBatch, mintTerms, tokenAccount, tokenInput, tokenRent, tokenEntry, paymentAccounts, usdcText, usdcTransferAccounts, usdcTransferInstructions } from "./token.js";
import { type PriceInput, MAX_FRAME_BYTES, MAX_LISTING_DELIVERY_SECS, type MethodParams, type MethodResult, type AmountInput, type WalletEvent } from "./client/protocol.js";
import { identifyEntry, entrantCosts, contestClaims, archiveContestEntries, contestPostCosts, liveContestEntries, sendContest, contestUnavailable } from "./contest.js";
import { contestPage, contestReceipts } from "./contest-page.js";
import { asShown, contestPlan } from "./contest-decision.js";
import { beforeContestExpiry, contestSigner } from "./contest-deadline.js";
import type { ContestAction, ContestEntry, ContestQuote } from "./client/types.js";
import { ceilingLamports, jobNetworkFees, jobSpend, overJobLimit, purchaseStepFee, microcents, remainingJobMicrocents, reserveJobSpend, type JobDeposits } from "./job-money.js";
import { allowanceUnknown, dateByChainClock, RESTORED_ALLOWANCE_TEXT } from "./job-money.js";
import { briefReview, jobIdentity, publishedAcceptance, resolveJobTerms, type TermsInput } from "./job-terms.js";
import { legacyRefreshLimit, buildJobQuote, checkPriceLimit, checkSeen, jobCosts, buyerPriceLimit, allowanceRate } from "./job-quote.js";
import type { JobTerms, ServiceView } from "./client/types.js";
import { WALLET_CAPABILITIES } from "./client/types.js";
import type {
  ActivityKind,
  ActivityView,
  AgentPolicy,
  AgentView,
  ApprovalView,
  EarnFundingQuote,
  JobStatus,
  JobResult,
  JobView,
  Money,
  OfferView,
  WalletOverview,
} from "./client/types.js";
import {
  APPROVAL_FEE_LAMPORTS,
  approvalCost, approvalFeeLimit, quoteModerationBudget,
  signApproval,
  type ApprovalTarget,
} from "./approval.js";
import {
  EarnHost,
  KeyDoorUnavailable,
  maximumOfferPrice,
  failureWords,
  repeatedWords,
  type EarnedJob,
  type EarnNotice,
  type EarnOptions,
  type PassedChecks,
} from "./earn.js";
import { firstPartyAccounts } from "./first-party.js";
import { Attendance, ATTEND_MAX_SECS, ATTENDANCE_CHECK_MS, ATTENDANCE_QUICK_TRIES, ATTENDANCE_RETRY_MS, WHILE_ASLEEP_LEAST_SECS } from "./attendance.js";
import { checkBackup, createBackup, readBackupFile, writeBackupFile } from "./backup.js";
import { describeError, WalletError } from "./errors.js";
import { jobListPreview } from "./list-preview.js";
import { countRatingSpend, servedHireRating, servedHireRatingRead } from "./rating-views.js";
import {
  canRateHire, landedRating,
  DEFAULT_REVIEW_WINDOW_SECS,
  FEE_HEADROOM_LAMPORTS,
  findListingGate,
  offerApproval,
  candidateModerators,
  type ListingModerators,
  findTaskGate,
  cancelAccounts,
  deliveryAccounts,
  gateAccounts,
  orderAccounts,
  turnDownAccounts,
  hireLanded,
  inspectJob,
  deliveredStands,
  inspectTurnDown,
  observeAccounts,
  observeJobs,
  settledOperatorPayment,
  activationState, inspectFunding,
  LISTING_ACCOUNT_SPACE,
  LISTING_NAME_MAX_BYTES,
  listingAddressFor,
  providerHasRecord,
  purchaseDeposits,
  ratingCost,
  isRetiredAgent,
  listingsOf,
  readAgent,
  readHireableListing,
  hireableListingTerms,
  shownEnd,
  EndNotShown,
  readListing,
  readProgramAccount,
  readTask,
  readProtocolConfig,
  prepareTidy, requestDeposits,
  requestLanded,
  requestWorker,
  requestWorkers,
  sendActivation,
  LaterRentRose,
  TASK_JOB_SPEC_SPACE,
  sendApproval,
  sendCancel,
  solText,
  sendChangesRequest,
  cancelShortfall,
  creatorRecordCost,
  disputeDeposit,
  sendDisputeTurnDown,
  sendFrozenExpiry, waiverPlan,
  sendCreateListing,
  sendHire,
  sendListingState,
  sendRating,
  sendRejectAndFreeze,
  sendRequest,
  sendListingStates,
  sendRetireAgent,
  sendTidy,
  sendUpdateListing,
  taskAddressFor,
  readTurnDownOnChain,
  readSubmission,
  waitingHires,
  type AmountWords,
  type ListingTerms,
  type RequestIntent,
  type TurnDownOnChain,
  snapshotReader,
} from "./market.js";
import { busyServiceText, hireRefundAt } from "./hire-wait-words.js";
import { listingIsFull } from "./listing-slot.js";
import { addPrice, centsToLamports, incomingPrice, lamportsToCents, outgoingPrice, PRICE_CACHE_MS, PRICE_RETRY_MS, pricesOfDay, type PriceSource } from "./pricing.js";
import { publicSettlements } from "./record-cache.js";
import { createRecordKeeper, type RecordKeeper } from "./records.js";
import {
  buildJobSpec,
  inPublishedForm,
  jobSpecHash,
  normalizeJobSpecText,
  tidyText,
  type CatalogRow,
  MAX_PROVIDER_BYTES,
  decodeResultPointer, isOutsideDelivery,
  deliveryMissError,
  type DeliveryMiss,
  type MarketServices,
  type ApprovalPayment,
  type PublishedJob,
  type PublishOptions,
  newReadBackBudget,
  NotInStore,
} from "./services.js";
import type { AgentRegistration } from "@tetsuo-ai/marketplace-sdk";
import {
  acquireServiceLock,
  admitWaitingRequest,
  StateStore,
  type ApprovalRecord,
  type AgentRecord,
  type ChainTaskStatus,
  type JobRecord,
  type OfferRecord,
  type RenewalCost,
  type WalletState,
  agentOffers,
  wantedDeliverySecs,
} from "./store.js";
import { admitQuotedService, minimumPriceMessage, serviceEconomics } from "./service-economics.js";
import { purchaseAdmission, purchaseCriteria, refuseReservedPurchase, type PurchaseAdmission, type PurchaseAttachments } from "./purchase-admission.js";
import { readAvailability, currentListingIdentity, publishListingMessage, readListingExchange, verifyAgreedTerms } from "./listing-inquiry.js";
import { HEARTBEAT_TTL, publicListingBrief, type ListingAgreement, type ListingIdentity, type ListingMessage } from "./client/listing-exchange.js";
import { ServiceDiscovery, recordRow, type ServiceContext } from "./service-discovery.js";
import { priceCeiling } from "./price-ceiling.js";
import { providerCannotFundText, serviceNeedsMoney } from "./service-needs-money.js";
import { SERVICE_HOLD_APPROVAL, SERVICE_HOLD_RATING, SERVICE_HOLD_REFUSAL, serviceHoldLamports } from "./service-hold.js";
import { DISCOVERY_CAPABILITY } from "./client/discovery.js";
import { KeyVault, syncFolder } from "./vault.js";
import { OWNER_GUARD_CAPABILITIES, OwnerGuard } from "./owner-guard.js";
import { finalityRequest } from "./finality.js";
import type { FinalityRow } from "./client/owner-guard.js";
import { ownerIsHere } from "./owner-seal.js";
import { checkRecoveryCode, refuseUnfinishedRestore, withoutPermissions } from "./owner-restore.js";
import { FoundOrders, requireOrderText, searchOrders } from "./found-orders.js";
import { deliverySource, activityView, amountWords, approvalView, jobStatus, jobView, money } from "./views.js";

const MAIN_KEY = "main";
/** Behind the owner's lock the main key is closed: files staged for an order are kept under a key of their own. */
const STAGING_KEY = "staging";
const AGENT_SHORT = "The agent's balance is too low for this.";
type Spendable = { sol: bigint; usdc: bigint };
/** What the checks of an order go by: one look at the chain, and the price of SOL in the same moment. */
type OrderLook = { chain: Chain; rate: number | null };
type OrderChecks = {
  words: Promise<void>;
  look: Chain;
  before: number;
  reading?: { at: number; ready: Promise<OrderLook>; revision: number };
};
/** What the price of a request goes by, with the accounts that were read. */
type PriceLook = OrderLook & { accounts: readonly Address[] };
/** What is missing for an order, to the last unit. Zero or less: enough is there. */
const lacking = (job: JobRecord, deposits: bigint, has: Spendable): Spendable => ({
  sol: (job.mint ? 0n : BigInt(job.priceLamports)) + deposits - has.sol, usdc: job.mint ? BigInt(job.priceLamports) - has.usdc : 0n });
const OWNER_PAID_TEXT = "Your own balance paid for this order before it was locked. AgenC only follows it: paying, cancelling and taking money back need your passphrase.";
/**
 * A payment for a safety check that was sent is given this long to show up
 * before another one is asked for. Longer than a transaction can stay alive.
 */
const APPROVAL_SETTLE_MS = 120_000;
/** A hire that may have been sent is given this long to show up on-chain. */
const HIRE_RECONCILE_GRACE_MS = 150_000;
/** A hire the network was too busy to take is sent again at most this many times. */
const HIRE_BUSY_RETRIES = 8;
const CREATION_TRIES = 3;
/** A hired job that cannot be posted is refunded after this long. */
const POSTING_GIVE_UP_MS = 30 * 60_000;

type WorkQuoteEntry = {
  quote: WorkerQuote;
  prices: Map<string, bigint>;
  workSizes: Map<string, number>;
  workKeys: Set<Address>;
  terms: string;
  deadline: number;
  generation: string;
  taskGeneration: string | null;
  claim: Address;
  claimedAt: number | null;
  quotedAtChain: number;
  /** The price it was quoted at, and for a claim what standing limits weigh. */
  rate: number;
  claiming: ClaimFacts | undefined;
  /** What it read, for the first check of its own step a moment later. The last one before the signature reads afresh. */
  seen: Seen;
};
/** A signed step of an agent under limits is asked after once the network had time to answer. */
const STANDING_STEP_MS = 90_000;
const WORK_QUOTE_EXPIRED = "That job quote has expired.";
const WORK_JOB_EXPIRED = "This job expired. Open Jobs to see the actions available now.";
const WORK_JOB_RELEASED = "This job was given back.";
const WORK_JOB_UNAVAILABLE = "This job is no longer available for that action.";
const WORK_JOB_REASSIGNED = "This job is no longer assigned to this worker.";
const CHECK_SELLER_CREDIT = "The owner can check and collect credits in Market. On Home, choose Check USDC credits.";

/**
 * The claim clock in a timer or in a pass nobody awaits, where a throw would end the whole wallet. One that cannot be
 * read counts as past every deadline: a card is dropped, and nothing is sent on a guess.
 */
function clockOrPast(): number {
  try { return monotonicMs(); } catch { return Infinity; }
}

/**
 * A chosen step whose send ended without an answer (0.1.23: on mainnet a
 * Submit expired unconfirmed and the person was told nothing). The wallet
 * checks what became of its one signed attempt and says it, by the step: it
 * did not reach the network ("expired": its blockhash expired and the
 * signature is not on chain), the network refused it ("failed": only its fee
 * was spent), or the network has not confirmed it yet ("pending": it can
 * still land, so nothing is offered again until Market knows).
 */
type ChosenStep = "claim" | "submit" | "release" | "cleanup";
/**
 * 0.1.23 (owner's mainnet test, 2026-12-03, "Write a haiku about spring rain"): a take that ended before its claim
 * was handed to the network read only "The worker could not confirm this action. Refresh the jobs before trying
 * again." A take is said as a Submit is: not sent ("did not reach the network"), still pending ("Taking the job."),
 * and its card comes back by itself when nothing was sent (`#offerTakeAgain`).
 */
const CHOSEN_STEP_NOT_LANDED: Record<ChosenStep, string> = {
  claim: "The take did not reach the network. Nothing was sent and nothing was spent. Take it again.",
  submit: "The submission did not reach the network. Nothing was sent and nothing was spent. Submit it again.",
  release: "The release did not reach the network. Nothing was sent and nothing was spent. Give the job back again.",
  cleanup: "The cleanup did not reach the network. Nothing was sent and nothing was spent. Close the expired claim again.",
};
const CHOSEN_STEP_REFUSED: Record<ChosenStep, string> = {
  claim: "The network refused the claim. Only its network fee was spent. Check the job before taking it again.",
  submit: "The network refused the submission. Only its network fee was spent. Submit it again.",
  release: "The network refused the release. Only its network fee was spent. Give the job back again.",
  cleanup: "The network refused the cleanup. Only its network fee was spent. Close the expired claim again.",
};
const CHOSEN_STEP_PENDING: Record<ChosenStep, string> = {
  claim: "Taking the job. Waiting for the network to confirm.",
  submit: "The submission was sent, but the network has not confirmed it yet. Market checks again by itself. If it did not go through, Submit comes back in Waiting for you.",
  release: "The release was sent, but the network has not confirmed it yet. Market checks again by itself. If it did not go through, you can give the job back again.",
  cleanup: "The cleanup was sent, but the network has not confirmed it yet. Market checks again by itself. If it did not go through, you can close the expired claim again.",
};
/** How many rows of its history a wallet reads at once when it asks itself whether it registered before, and how many receipts in one look. */
const REGISTRATION_ROWS = 100;
const REGISTRATION_RECEIPTS = 25;
/** A pending chosen step is looked at again this often at first, while its blockhash runs out (about 150 blocks). */
const CHOSEN_STEP_CHECK_MS = 15_000;
const CHOSEN_STEP_QUICK_CHECKS = 8;
/** Then four times as seldom (once a minute), and after this many looks the worker's own reconciliation is left to it. */
const CHOSEN_STEP_CHECKS = 40;

/** A hire stopped before a later account would cost more than approved. */
/** The agreed outputs a public job spec names. A malformed agreement is refused. */
function publishedOutputs(spec: Record<string, unknown>): OutputAgreement | undefined {
  try { return outputAgreementFromSpec(spec); }
  catch { throw new WalletError("NOT_ALLOWED", "This job's agreed outputs are invalid. Review it in Market."); }
}

function publicListingWork(spec:Record<string,unknown>) {
  const metadata = Buffer.from(JSON.stringify(spec));
  const outputs = publishedOutputs(spec) ?? DEFAULT_OUTPUT_AGREEMENT;
  const listing = (spec.custom as {listingMetadata?:{displayName?:string; fulfilment?:{minimumModelCents?:number}}})?.listingMetadata;
  const terms = {deadline:1_900_000_000, reviewWindowSecs:604800, eligibility:null, listingDurationSecs:31_536_000};
  const hire = buildJobSpec({title:listing?.displayName ?? "",request:"x",acceptance:[outputAgreementCriterion(outputs)],
    listing:"1".repeat(44) as Address,terms});
  const published = {schemaVersion:1,kind:hire.kind,title:hire.title,shortDescription:"x",fullDescription:null,
    acceptanceCriteria:hire.acceptance,deliverables:[hire.deliverable],constraints:null,attachments:[],
    execution:{sandbox:"default"},custom:null,context:{}};
  const commitment = decodeTaskDescription(new Uint8Array(64).fill(1));
  const size = (job:object) => Buffer.byteLength(JSON.stringify(buildPrompt(commitment,Buffer.from(JSON.stringify(job)),null,metadata)));
  return {promptBytes:Math.max(size(hire),size(published)), minimumModelCents: listing?.fulfilment?.minimumModelCents, ...outputs};
}

/** Why the wallet refuses a purchase's agreed outputs, in words for the person or the agent. */
function refusedOutputsText(error: unknown): string {
  return error instanceof OutputAgreementError && error.message.startsWith("\"")
    ? error.message
    : "Name up to eight distinct required files and say whether a text-only delivery is accepted.";
}

function laterRentText(request: boolean) {
  return request
    ? "The network's account deposits rose after you approved this request, so it was cancelled and the reward came back."
    : "The network's account deposits rose after you approved this job, so it was cancelled and the price returned.";
}
/** A provider who started is given this long past the deadline to deliver. */
const NO_SHOW_GRACE_SECS = 120;
/**
 * How long to wait before sending the settlement of a turned-down job again.
 * The first one may still be on its way, or the other side may have sent it.
 */
const FROZEN_SETTLE_RETRY_MS = 120_000;
/** Tries, and the gap between them, to read a turn-down back right after it lands. */
const FREEZE_READ_BACK_TRIES = 3;
const FREEZE_READ_BACK_GAP_MS = 500;
const MAX_RESULT_TEXT = 20_000;
/**
 * True when a delivery's text is an SVG drawing: after an optional byte-order
 * mark, XML declaration, comments and doctype, the document opens with <svg>.
 */
function isDrawing(text: string): boolean {
  let rest = text.trimStart();
  for (let step = 0; step < 6; step += 1) {
    const close = rest.startsWith("<?") ? "?>" : rest.startsWith("<!--") ? "-->" : /^<!doctype/i.test(rest) ? ">" : null;
    if (close === null) break;
    const end = rest.indexOf(close);
    if (end === -1) return false;
    rest = rest.slice(end + close.length).trimStart();
  }
  if (!/^<svg[\s/>]/i.test(rest)) return false;
  // A Markdown report can start with an inline drawing. Require the drawing to fill the caption.
  const svg = rest.trimEnd();
  const open = svg.indexOf(">");
  return open > 0 && (svg[open - 1] === "/" ? open === svg.length - 1 :
    svg.toLowerCase().indexOf("</svg>") === svg.length - 6 && svg.length > 6);
}

/** Balances shown by an overview are kept this long; a wallet event or a fresh read drops them sooner. */
const BALANCE_CACHE_MS = 120_000;
/** An overview waits for a person's yes that is on its way at most this long. */
const YES_FIRST_MS = 30_000;

/** A pass with no open work reads the balances (and so notices a deposit) at most this often, unless something asked sooner. */
const IDLE_BALANCE_PASS_MS = 30 * 60_000;
/** A read that failed (the figures shown are old ones) is tried again soon, as before. */
const OFFLINE_BALANCE_CACHE_MS = 4_000;
/** A balance read that is lost this soon is tried once more before the panel says that the network is away. */
const QUICK_FAILURE_MS = 5_000;
/** The dollar figure beside amounts the panel shows is kept this long. Amounts that bind money never use it. */
const DISPLAY_RATE_TTL_MS = 5 * 60_000;
/** An agent's marketplace record, as the overview shows it, is kept this long. */
const REGISTRATION_CACHE_MS = 10 * 60_000;
const CLOCK_OFFSET_MS = 10 * 60_000;
/** A fresh overview keeps a registration read less than this long ago (focus flicker was 4 reads each time). */
const FRESH_REGISTRATION_MIN_MS = 30_000;
/**
 * Behind the owner's lock the first message starts everything, and it waits for its answer. For this long after a start the
 * passes nobody asked for leave the history of the money and the look at older records for later. A step that needs the
 * records looks at them itself.
 */
const SETTLING_IN_MS = 15_000;
/** So long the last place of a service waits for the stars that are named in a chat. The computer of a bot sleeps soon after its last answer, and only the buyer can give the place free. */
const CHAT_STARS_MS = 45_000;
/** Minimum gap for a job awaiting its first submission. */
const FAST_CHECK_IDLE_MIN_MS = 5_000;
const MARKET_JOB_MS = 60_000;
const IDLE_JOB_MS = 5 * 60_000;
/** So long after a job was taken it is looked at as often as the connection allows. Most are done by then, and one that takes hours loses nothing by a minute. */
const UNDER_WAY_MS = 30 * 60_000;
/** The same after a hire or a post, until an agent takes it. */
const JUST_ORDERED_MS = 15 * 60_000;
/** A saved refund time stays while the chain's clock gives one less than this away from it. */
const REFUND_TIME_SLACK_MS = 60_000;
/** An end this wallet booked is taken back when the marketplace still does not show it this long after it first did not. */
const END_DOUBT_MS = 60_000;
/** How long after its last deadline the deposits of a paid job wait for a delivery that cannot be downloaded. */
const UNREAD_PAID_WAIT_SECS = 7 * 24 * 60 * 60;
/** How the line about a refund in USDC starts when its transaction is not known. */
const REFUND_RECORDED = "Refund recorded for ";
const FROZEN_JOB_MS = 15 * 60_000;
/** While someone looks, the cards waiting for the person are read from the chain at most this often. */
const QUOTE_REFRESH_LOOKING_MS = 60_000;
/** The clock's account: read with the cards, one call. */
const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");
/** Overview events reach listeners at most this often (a trailing one follows). */
const OVERVIEW_EVENT_GAP_MS = 2_000;
/** The wallet logs how many calls it made to the connection this often. */
const RPC_SUMMARY_MS = 10 * 60_000;
/**
 * How long after a job gives money back to the main balance a read of that
 * balance may still be from before: a connection can lag a little. Only a
 * read this much later counts the money in.
 */
const BALANCE_SETTLE_MS = 60_000;
/** After a restore, "not funded" counts for a job once the chain has said it this long. */
const UNFUNDED_AGAIN_MS = 3 * 60_000;
const STALE_PRICE_MS = 6 * 60 * 60_000;
/** A paused connected listing resumes only when its first turn is affordable at a rate this much lower. */
const RESUME_MARGIN = 0.02;
/**
 * How long a list of services waits for the record of who offers them and
 * what buyers paid them, when that is being read. The rest is filled in when
 * the list is read again.
 */
const RECORD_WAIT_MS = 4_000;
/**
 * How long a terms read (`jobs.reviewRecord` with `termsOnly`) waits for a decision's costs: the quote
 * and, for a payment, the check of its required files. A quote is about 13 Solana calls, and AgenC's
 * connection can be down to 1.5 a second (`server-minute.ts`), so its old 3 s never finished on mainnet
 * and no turn-down, change request, dispute or payment could be confirmed from Market (0.1.22 K).
 */
const REVIEW_TERMS_MS = 40_000;
/** The record's history read: room for the pages and receipts of readReviewHistory (review-history.ts) plus the queue. */
const REVIEW_HISTORY_MS = 9_000;
/** What one try to publish the note of a decision gets. A silent store has a quarter of it to itself, then the registry is asked beside it. */
const NOTE_TRY_MS = 30_000;
/** How long the answer to a decision waits for its note, and the least a change request waits for it before it is sent. */
const NOTE_SHORT_WAIT_MS = 5_000;
/** For this long a note is tried every few minutes, and for this long in a row the store may refuse one before that counts as its last word. */
const NOTE_PATIENCE_MS = 24 * 60 * 60_000;
/** Why a look for a delivery ended without an answer. */
const LOOK_ENDED = new Error("A person decides about this job.");
/** Answers about the bytes themselves: too large, or of a kind the store does not take. */
const REFUSED_BYTES: readonly number[] = [413, 415, 422];
/** How long the owner's word after a restore waits for what was signed before it. The later passes look up the rest. */
const RESTORED_LOOK_MS = 20_000;
/** How long the list of restored work waits for one answer of the network. */
const RESTORED_READ_MS = 5_000;
/** How long the marketplace's fee rate is used before it is read again. */
const FEE_RATE_TTL_MS = 10 * 60_000;
/** After the fee rate could not be read, how long before it is tried again. */
const FEE_RATE_RETRY_MS = 5_000;
/** A paying wallet that has no marketplace record yet: its first-record cost is read again after this long (was 60 s). */
const RECORD_COST_TTL_MS = 5 * 60_000;
/** The marketplace's catalog hides a service priced below this. */
const MIN_OFFER_PRICE_LAMPORTS = 1_000n;
/** How long an agent gets to deliver a job hired from its own service. */
const OFFER_DELIVERY_SECS = 60 * 60;

function checkOfferDelivery(seconds: number | undefined): void {
  if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_LISTING_DELIVERY_SECS)) {
    throw new WalletError("BAD_REQUEST", "Set a delivery period from 1 second to 365 days.");
  }
}
const RETIRED_OFFER = "This service was taken off for good. Offer a new one instead.";
const RETIRED_AGAIN = "The marketplace says this service was taken off for good. Offer it again if you still want it.";
/** Why a service is off offer while nobody is here to do its orders (`EarnOptions.attended`). */
const UNATTENDED = "Your bot takes no orders for this service right now. It goes back on offer when it does.";
/** The marketplace's safety check is asked at most this often per service. */
const OFFER_CHECK_RETRY_MS = 60_000;
type ApprovalRead = Awaited<ReturnType<typeof offerApproval>>;

/** Chain seconds. A late upgrade never puts the migration behind the normal three-day window. */
function approvalSchedule(listing: string, previous: OfferRecord["approval"], read: ApprovalRead): OfferRecord["approval"] {
  if (!read?.latest) return undefined;
  const { endsAt, undated } = read.latest;
  const due = endsAt - 3 * DAY_SECS;
  if (!undated) return { endsAt, renewAt: due };
  if (previous?.endsAt === endsAt) return previous;
  const spread = createHash("sha256").update(listing).digest().readUIntBE(0, 3) % (2 * DAY_SECS);
  return { endsAt, renewAt: Math.min(due, read.now + spread) };
}
/**
 * What the safety checks of one service may cost in a day: so many payments, and so much in all. A passed check is paid
 * once, so only a check that does not last or an owner who rewrites the words often comes near.
 */
const OFFER_CHECKS_PER_DAY = 12;
const OFFER_CHECK_LAMPORTS_PER_DAY = 40_000_000n;
/** The same words are paid for again after APPROVAL_SETTLE_MS, then after twice that, and so on up to this. */
const OFFER_CHECK_LONGEST_WAIT_MS = 60 * 60_000;
const OFFER_CHECKS_SPENT = "This service's safety check was paid for several times today. Market tries again tomorrow.";
/**
 * For this long after a listing is created or its check is first asked, the check's result
 * is also read between housekeeping passes: it usually passes within seconds, and a
 * once-a-minute pass left a passed service off offer for up to 90 seconds. Only the result
 * is read there: one service, of any agent, at most every OFFER_GATE_READ_MS for the whole
 * wallet. A read costs 1 call (the cluster time) plus 2 for the marketplace's own moderator
 * and 3 for each other registered one (the moderators themselves are read at most every
 * OFFER_MODERATORS_TTL_MS). With 2 other registered moderators that is 9 calls a read, so
 * at most 54 a minute however many agents and services wait (measured in
 * offer-check-pace.e2e.test.ts), against the AgenC connection's 120 weighted calls a minute.
 * A passed check adds one read of the listing. The check is still asked at most every
 * OFFER_CHECK_RETRY_MS.
 */
const OFFER_CHECK_FAST_WINDOW_MS = 2 * 60_000;
const OFFER_CHECK_FAST_MS = 5_000;
/** A failing step is not tried again once the review end and this much time have passed (by the chain's clock). */
const FAILED_STEP_GRACE_MS = 10 * 60_000;

/** A balance or allowance check that can recover before the review deadline. */
class ReviewFundingShortfall extends WalletError {}

/**
 * The time an automatic change request may still go out (0.1.24): its last check sets it from the review time left,
 * less the landing margin, and a send still waiting for its turn when it runs out is given up, nothing sent.
 */
function landingWindow() {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    signal: controller.signal,
    until(seconds: number) {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new WalletError("NOT_ALLOWED", "Too little time remains to ask for changes.")),
        Math.max(0, seconds) * 1000);
      timer.unref?.();
    },
    close() {
      clearTimeout(timer);
    },
  };
}
/**
 * How long before its review deadline a delivery that still cannot be read is sent back by itself (0.1.23: outside
 * workers recorded only their delivery's fingerprint, published it nowhere, and the deadline would have paid them).
 * Late, so a provider that publishes late, or a delivery store that answers again, still has its delivery read and
 * paid, and the person can decide by hand first. Early enough that a wallet looking once a minute (every five while
 * idle), or one that was asleep for a while, still sends it with far more than the landing margin left, and that a
 * send that fails is tried again on later passes before the deadline.
 */
const UNREAD_CHANGE_BEFORE_SECS = CHANGE_REQUEST_WITHIN_MS / 1000;
/**
 * 0.1.37: a delivery that is one plain text, for a job that names one text file. The marketplace's command line hands a
 * file in that way, so the person reads it and may pay for it. Without their answer the wallet asks for changes, as for
 * any missing file: once a third of the review time is gone, and with at least this much of it left to start from. A
 * third, so a computer that is off up to 16 hours a day still gets its chance to ask within a one-day review.
 */
const TEXT_AS_FILE_ASK_SECS = 3 * 60 * 60;
function textAsFileAskAt(deadline: number, windowSecs: number) {
  return deadline - Math.max(TEXT_AS_FILE_ASK_SECS, Math.ceil(windowSecs * 2 / 3));
}
const TOO_LATE_TO_ASK = "There is too little time left to safely ask for changes. Review it in Market now.";
/**
 * How often a send for an unreadable delivery that did not go (the money, the costs or the note host not there just
 * now) is tried again: each try reads the decision's costs, about 13 Solana calls, and housekeeping looks every minute.
 */
const UNREAD_CHANGE_RETRY_MS = 10 * 60_000;
/**
 * How long a delivery stays unreadable before it is sent back, when its whole review time is shorter than the margin
 * above: one recorded moments ago may still be on its way to where deliveries are read from. Not waited for when less
 * time than that is left. In the last minutes a send that did not go is tried on every pass.
 */
const UNREAD_SETTLE_SECS = 10 * 60;

// Let a worker's HTTPS download finish (up to 30 s) before the ordinary three-second file check expires.
function fileCheckTimeout(data: Uint8Array) {
  return decodeResultPointer(data).startsWith("https://") ? 33_000 : undefined;
}
const UNREAD_LAST_TRIES_SECS = 15 * 60;
/**
 * 0.1.31: how long before the change-request window opens (and after the review time ends) the looks for a delivery
 * waiting for review stop waiting, measured by the chain's clock as last read. The margin covers a clock read minutes ago.
 */
const DECISION_LOOK_MARGIN_MS = 10 * 60_000;
/** 0.1.31: a look at least this old is taken again before an automatic change request publishes or sends anything. */
const FRESH_LOOK_MS = 60_000;
const FILE_CHANGED = "The file at the provider's address changed or is gone. Nothing was paid.";
const CHECK_FILE = "Check the file in Market before you pay.";
function requireFileCheck(hash: string | null | undefined, checkedFile: string | undefined) {
  if (!hash || checkedFile !== hash) throw new WalletError("NOT_ALLOWED", CHECK_FILE);
}

function storeUnavailable() {
  return new WalletError("NOT_AVAILABLE", "The store did not respond. Check the entry again.", { retryable: true });
}

function contestReadError(miss: DeliveryMiss | undefined, recordedFile: boolean) {
  if (!miss || miss === "unreachable") return storeUnavailable();
  if (recordedFile) return new WalletError("NOT_ALLOWED", FILE_CHANGED);
  return new WalletError("NOT_FOUND", DELIVERY_UNREAD_WORDS[miss]);
}

/** Recheck a file at signing if the send was queued. Keep the payer's own key and deadline checks.
 * The SDK wraps errors from the signer, so give the caller the original refusal. */
function fileSigner(payer: KeyPairSigner, check?: () => Promise<void>) {
  let refusal: unknown;
  const signer: KeyPairSigner = !check ? payer : Object.create(payer, { signTransactions: {
    enumerable: true, value: async (...args: Parameters<KeyPairSigner["signTransactions"]>) => {
      try { await check(); } catch (error) { refusal = error; throw error; }
      return payer.signTransactions(...args);
    },
  } });
  return { signer, failed(error: unknown): never { throw refusal ?? error; } };
}

/**
 * 0.1.31: a turn-down whose quote read gave up waits for the job's next pass only while that pass will have this much time
 * beside the landing margin: for its reads, the note and the send of either decision, and a few more tries.
 */
const NEXT_PASS_ROOM_MS = 3 * 60_000;
/** 0.1.31: while a turn-down waits for its next pass the timer wakes at least this often, whatever the pace (`#nextWakeMs`). */
const DEFERRED_WAKE_MS = 20_000;
/**
 * 0.1.31: the quote read of an automatic decision waits 3 s, as before, and 3 s more for each read of the same job before it
 * that gave up in a row, at most 15 s (`#automaticQuote`).
 */
const AUTO_QUOTE_FIRST_MS = 3_000;
const AUTO_QUOTE_LONGEST_MS = 15_000;
/**
 * What the readability watch did with the turn-down at this pass. `deferred` (0.1.31): its gate holds, but its quote read
 * gave up, so it is weighed again at the job's next pass and no change is asked meanwhile.
 */
type TurnDownStep = "sent" | "kept" | "deferred" | "needs_owner";
interface AutomaticTurnDown {
  beforeSend: () => Promise<void>;
  abandon: AbortSignal;
  onLimit: () => void;
}
/** Only a change request can ask the worker to upload again. */
const UNREAD_WORDS = Object.freeze({
  too_large: {
    turnDown: DELIVERY_UNREAD_WORDS.too_large,
    note: DELIVERY_UNREAD_WORDS.too_large,
    notice: DELIVERY_UNREAD_WORDS.too_large,
  },
  unpublished: {
    turnDown: AUTO_TURN_DOWN_NOTE,
    note: "Nothing was uploaded for this delivery, only its fingerprint. Upload it to be paid.",
    notice: "Asked for changes by itself: nothing was uploaded for this delivery, only its fingerprint, and it was about to be paid.",
  },
  mismatch: {
    turnDown: "What was uploaded for this delivery is not what its fingerprint records.",
    note: "What was uploaded for this delivery is not what its fingerprint records. Upload it again to be paid.",
    notice: "Asked for changes by itself: what was uploaded for this delivery is not what was recorded, and it was about to be paid.",
  },
  unreachable: {
    turnDown: "The delivery could not be opened at your address, and Market has no copy of it.",
    note: "The delivery could not be opened at your address. Upload it to be paid.",
    notice: "Asked for changes. The worker's address could not be opened and the delivery was missing from Market.",
  },
});
/** Reads of the same bytes in another claim or round cannot decide this review. */
function deliveryReviewKey(hash: string, round: number, generation: string | undefined, deadlineSecs: number, file = false) {
  return `${hash}:${round}:${file ? "file:" : ""}${generation}:${deadlineSecs}`;
}
function missingFileNote(names: string): string {
  return names === ANY_FILE ? "This job asks for a file. The delivery has none." : `Missing required file: ${names}.`;
}
const requiredFileDeadline = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
});


const OFFER_GATE_READ_MS = 10_000;
const OFFER_MODERATORS_TTL_MS = 60_000;
/** Steps one housekeeping pass may take for one offer (create, update, switch, check). */
const OFFER_STEPS_PER_PASS = 4;
/**
 * Services one agent may offer. The marketplace has no limit, but each one
 * keeps a deposit for good and every hire of any of them is done by the same
 * agent, one at a time.
 */
const MAX_OFFERS_PER_AGENT = 10;
/** How many earlier jobs may still wait for payment while a new hire is taken. */
const OFFER_SPARE_JOBS = 4n;
const DAY_SECS = 24 * 60 * 60;
/** Less than this from somebody else, far below a cent, stands in the money history only. As lines of the activity such amounts would push the rest out. */
const LEAST_LISTED_LAMPORTS = 50_000n;
/** How long whoever takes a posted request has to deliver, unless it says otherwise. */
const DEFAULT_REQUEST_DAYS = 7;

/** How long a quote for posting a request from the main balance is trusted. */
const POST_COST_TTL_MS = 10 * 60_000;
const LISTING_STATE_ACTIVE = 0;
const LISTING_STATE_PAUSED = 1;
const LISTING_STATE_RETIRED = 2;
/** `AgentRegistration.status` of an agent the marketplace suspended. */
const AGENT_STATUS_SUSPENDED = 3;

/** What the marketplace's record of an earning agent says about stopping it for good. */
interface RegistrationFacts {
  /** Its deposit for taking jobs. */
  stake: bigint;
  /** Jobs it holds: taken and not yet paid, or given up and not yet let go. */
  activeTasks: number;
  /** Turned-down work of its, or disputes, a reviewer has not settled. */
  disputes: number;
  /** Retired already: it can never take a job again. */
  retired: boolean;
  /** Suspended by the marketplace: it cannot be retired until that is lifted. */
  suspended: boolean;
}

/** What a service costs that does not come back, in lamports; null when it could not be read. */
interface ServiceCosts {
  /** Putting one more service on offer. */
  offer: bigint | null;
  /** Saving new words for a service already on the marketplace. */
  words: bigint | null;
}

/**
 * A marketplace step during retirement, in plain words when it fails: the
 * marketplace refusing it is said as such; anything else is the network,
 * and every step is safe to try again.
 */
async function unreachable<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof WalletError) throw error;
    // The program's own error code; anything else may be the network, even a
    // send whose outcome is unknown, which trying again settles.
    if (error instanceof AgencError && error.code !== null) {
      throw new WalletError("NOT_ALLOWED", "The marketplace refused this step right now.", { cause: error });
    }
    throw new WalletError(
      "NETWORK",
      "Market could not reach the marketplace right now. Try again in a moment.",
      { cause: error },
    );
  }
}

function registrationFacts(account: AgentRegistration): RegistrationFacts {
  return {
    stake: account.stake,
    activeTasks: account.activeTasks,
    disputes: account.disputesAsDefendant + account.activeDisputeVotes,
    retired: isRetiredAgent(account),
    suspended: Number(account.status) === AGENT_STATUS_SUSPENDED,
  };
}

/** The prices of a list are asked for right after each other. For so long they share one look, unless this wallet's money moves. */
const PRICE_LOOK_MS = 10_000;
/** How often a payment or refund without a known transaction is looked for again. Two such looks cost little, one a second would not. */
const PAYMENT_LOOK_MS = 10_000;
/** A look at one delivered job waits behind the worker's other steps, but the bot that asked waits no longer than this. */
const DELIVERED_WAIT_MS = 4_000;
/** So long a job that went on is waited for by the look itself, behind the answer. */
const SETTLED_WAIT_MS = 60_000;

export interface WalletConfig {
  parentExecutions?: PaidExecutions;
  /** Local site relay for isolated practice profiles. */
  reviewRelay?: typeof fetch;
  /** Absolute folder for the vault, the journal and the earn ledgers. */
  dataDir: string;
  /** Unlocks the vault. Held by the host (an OS keychain), never stored here. */
  unlockSecret: Uint8Array;
  /** The owner's lock (owner-guard.ts). An enrolled wallet opens only with it. */
  ownerGuard?: boolean;
  chain: Chain;
  services: MarketServices;
  prices: PriceSource;
  /** Inject a local listing relay for practice fixtures. */
  listingRelay?: typeof fetch;
  earn?: EarnOptions;
  now?: () => number;
  /** Tests with a manual clock advance it here instead of sleeping. */
  waitForCreation?: (ms: number) => Promise<void>;
  /**
   * Milliseconds that only run forward, for what a changed clock must not move. Default: since this computer started, sleep
   * included. Where a test gives `now` its time passes here too, unless it gives this as well.
   */
  boot?: () => number;
  /** Diagnostic sink. Lines may contain addresses; never show them in a panel. */
  log?: (line: string) => void;
  /** Optional earlier refund timeout for unstarted hires. Default: the on-chain delivery deadline. */
  autoRefundAfterMs?: number;
  /** An approval nobody answers lapses after this long. Default 30 minutes. */
  approvalTtlMs?: number;
  /** How long a buyer has to review before a delivery pays itself. Default 24 hours. */
  reviewWindowSecs?: bigint;
  /** How long a paid job stays open for a rating before it is tidied. Default 1 hour. */
  rateWindowMs?: number;
  /** Deadline per listing transport request or confirmation wait. Default 30 seconds. */
  listingTimeoutMs?: number;
  /** How long a terms read (`jobs.reviewRecord` with `termsOnly`) waits for a decision's costs. Default 40 seconds. */
  reviewTermsMs?: number;
  /**
   * How often a chosen job's step that waits for the network is looked at again at first (0.1.23). Default 15
   * seconds, then once a minute.
   */
  chosenStepCheckMs?: number;
  /**
   * The owner-only folder of the wallet's own socket. A private job's per-run exchange socket and token file are
   * made there, so whatever keeps other programs away from the wallet's socket keeps them away from these too.
   */
  privateSocketDir?: string;
  /** How fast housekeeping may poll, as the host passes it (`polls.set`). Default: the built-in pace. */
  polls?: PollPolicy;
  /** Reads shared by everyone, from AgenC's storefront (shared-reads.ts). Without it every read goes to the chain. */
  shared?: SharedReads;
}

type BalanceRead = "cached" | "panel" | "refresh" | "pass";

interface BalanceSnapshot {
  at: number;
  values: Map<string, bigint>;
  /** Only verified ATAs from the same batch as these SOL balances. */
  usdc: ReadonlyMap<string, { units: bigint; frozen: boolean }> | null;
  offline: boolean;
  rpcBusy?: boolean;
}

const paidBy = (signature: string | null | undefined): JobRecord["signatures"] => signature ? { accept: signature } : {};

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString("base64url")}`;
}

function sameOfferTerms(left: OfferRecord, right: OfferRecord): boolean {
  return left.mint === right.mint && JSON.stringify(storedTerms(left)) === JSON.stringify(storedTerms(right));
}

function clearOfferFundingWait(offer: OfferRecord): void {
  if (offer.status !== "awaiting_approval") return;
  offer.status = "getting_ready";
  offer.error = null;
  delete offer.reconciledForLive;
}

function clampName(value: string): string {
  const name = tidyText(value, 40);
  if (name === null) throw new WalletError("BAD_REQUEST", "Give the agent a name.");
  return name;
}

function assertPolicy(policy: AgentPolicy): AgentPolicy {
  const cents = (value: unknown, label: string): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100_000_000) {
      throw new WalletError("BAD_REQUEST", `${label} must be a dollar amount of zero or more.`);
    }
    return Math.round(value);
  };
  if (typeof policy !== "object" || policy === null || typeof policy.refill !== "object") {
    throw new WalletError("BAD_REQUEST", "Those settings are not valid.");
  }
  return {
    askAboveCents: cents(policy.askAboveCents, "The approval limit"),
    refill: {
      enabled: policy.refill.enabled === true,
      topUpToCents: cents(policy.refill.topUpToCents, "The top-up amount"),
      perDayCents: cents(policy.refill.perDayCents, "The daily top-up limit"),
    },
  };
}

function toAddress(value: string, what: string): Address {
  try {
    return address(value);
  } catch {
    throw new WalletError("BAD_REQUEST", `That ${what} is not valid.`);
  }
}

function reclaimTooMuch(agent: AgentRecord, asset: "SOL" | "USDC") {
  return new WalletError("NOT_ENOUGH_MONEY", `That is too much to give back from ${agent.name}'s ${asset} balance.`);
}

/** Compare base units in the same currency. Dollar figures are for display. */
function atMost(now: Money, limit: Money): boolean {
  return now.mint === limit.mint && now.decimals === limit.decimals &&
    now.units === now.lamports && limit.units === limit.lamports && BigInt(now.lamports) <= BigInt(limit.lamports);
}

type AccountCosts = Pick<CreditQuote, "fee" | "rent" | "createRecipientAccount">;
function accountCostsAsShown(now: AccountCosts, shown: AccountCosts): boolean {
  return (!now.createRecipientAccount || shown.createRecipientAccount) &&
    atMost(now.fee, shown.fee) && atMost(now.rent, shown.rent);
}

/** Even for "all" the instructions send only the credit on the card. */
function sameTransfer(quote: TransferQuote, fresh: TransferQuote): boolean {
  return (quote.asset ?? "SOL") === fresh.asset && quote.kind === fresh.kind && quote.network === fresh.network &&
    quote.payer === fresh.payer && quote.recipient === fresh.recipient && atMost(quote.credit, fresh.credit) &&
    atMost(quote.retained, fresh.retained) && (quote.asset !== "USDC" ? atMost(fresh.fee, quote.fee) :
      fresh.asset === "USDC" && quote.feePayer === fresh.feePayer && accountCostsAsShown(fresh, quote) &&
      atMost(quote.retainedSol, fresh.retainedSol));
}

function postingDebit(chain: Chain, job: JobRecord, step: "approval" | "activate" | "cancel"): string {
  if (step === "cancel") return String(purchaseStepFee(chain, job.approvedCosts) + BigInt(job.approvedCosts?.cancellationRent ?? 0));
  const parts = job.publication;
  if (!parts) return job.approvedCosts?.total ?? String(purchaseStepFee(chain, job.approvedCosts));
  return String(BigInt(parts.activate) + (step === "approval" ? BigInt(parts.approval) : 0n));
}

// SDK send errors can wrap a NETWORK error. Neither an RPC simulation
// refusal nor an expired quote authorizes another signature.
function postNetworkError(error: unknown): boolean {
  if (!currentApproval()?.posting || error instanceof PreflightRefusal) return false;
  for (let link = error, depth = 0; link instanceof Error && depth < 8; link = link.cause, depth++) {
    if (link instanceof WalletError) return link.code === "NETWORK" && link.retryable !== false;
    if (link instanceof AgencError && link.code !== null) return false;
  }
  return isNetworkTrouble(error);
}

function hasPendingPurchase(job: JobRecord | undefined): boolean {
  return !!job?.postingSend || (job?.phase === "hiring" && !!job.signatures.hire);
}

/** Only after proof that these bytes cannot fund the job. Keep its task address. */
function clearCreationSend(job: JobRecord) {
  job.hireAttemptAt = null;
  delete job.signatures.hire;
  delete job.hireFailed;
  delete job.fundingPayer;
  delete job.hireLastValidBlockHeight;
  delete job.hireTransaction;
}

/** Bids and disputes can give the same answer. Only a task creation belongs here. */
function creationCooldown(error: unknown, unsigned = false): boolean {
  let link = error, code: number | null = null;
  for (let depth = 0; link && typeof link === "object" && depth < 16; depth++) {
    // An adapter can wrap a signed failure. Do not treat it as a free simulation.
    if (unsigned && "signature" in link && link.signature != null) return false;
    const { context, logs, cause } = link as { context?: { err?: unknown }; logs?: string[]; cause?: unknown };
    code ??= link instanceof AgencError && link.code !== null ? link.code :
      extractCustomProgramErrorCode(context?.err ?? link, Array.isArray(logs) ? logs : []);
    link = cause;
  }
  return (!unsigned || link == null) && code === AGENC_COORDINATION_ERROR__COOLDOWN_NOT_ELAPSED;
}

/** Outside a creation cooldown a program rejection is final. */
function creationFailure(error: unknown, signed?: string): "refused" | "failed" | "unknown" {
  if (error instanceof AgencError && error.code !== null) return "failed";
  if (signed) return "unknown";
  // An adapter may wrap a signed failure in a network error.
  let link = error;
  let network = isNetworkTrouble(error);
  for (let depth = 0; link && typeof link === "object" && depth < 16; depth++) {
    if ("signature" in link && link.signature != null) return "unknown";
    if (link instanceof AgencError && link.code !== null) return "unknown";
    if ("code" in link && link.code === "ECONNREFUSED") network = true;
    link = "cause" in link ? link.cause : undefined;
  }
  if (link != null) return "unknown";
  if (network) return "refused";
  if (error instanceof AgencError || error instanceof TokenPaymentShortfall ||
      (error instanceof WalletError && error.code === "NOT_ENOUGH_MONEY")) return "failed";
  return "unknown";
}

/** Whether the SDK vouches that nothing was sent. Every error of it about a transaction that may be out names the signature. */
function nothingSent(error: unknown): boolean {
  for (let link = error, depth = 0; link instanceof Error && depth < 16; link = link.cause, depth++)
    if (link instanceof AgencError) return link.signature === null;
  return false;
}

function didNotReachMarketplace(what: "order" | "request"): string {
  return `The ${what} did not reach the marketplace. Nothing was spent.`;
}

/** The network checked the transaction first and did not send it, so it cost nothing, not even a fee. */
function refusedBeforeSending(error: unknown, what: "order" | "request"): string {
  if (!(error instanceof AgencError)) return didNotReachMarketplace(what);
  if (failedTokenPayment(error) === "reward" ||
      [error.errorName ?? "", error.message, ...error.logs].some(line => /insufficient (funds|lamports)|InsufficientFunds/i.test(line)))
    return `There was not enough money for the ${what}. Nothing was spent.`;
  if (assertionFailed(error) || /Price|Version|ListingChanged|Mismatch/i.test(error.errorName ?? ""))
    return "The terms changed. Nothing was spent. Get a new quote.";
  return error.code === null ? didNotReachMarketplace(what) : `The marketplace did not accept the ${what}. Nothing was spent.`;
}

function hireFailureText(error: unknown, what: "order" | "request", usdcPayer?: string, signed = false): string {
  if (!signed) {
    if (usdcPayer && error instanceof TokenPaymentShortfall) {
      const missing = error.shortfall ? `${error.shortfall.display} more` : "more USDC";
      return `${usdcPayer} needs ${missing} for the reward. Fees and rent use SOL.`;
    }
    if (error instanceof WalletError && error.code === "NOT_ENOUGH_MONEY") return error.message;
    if (isNetworkTrouble(error)) return what === "order"
      ? "The network was too busy to place the order. Nothing was spent."
      : "The network was too busy to post the request. Nothing was spent.";
    return refusedBeforeSending(error, what);
  }
  if (usdcPayer && error instanceof AgencError && failedTokenPayment(error) === "reward")
    return `${usdcPayer} had too little USDC for the reward. A SOL fee may apply. Review a new quote.`;
  if (usdcPayer && assertionFailed(error))
    return "The quoted terms changed. A SOL fee may apply. Review a new quote.";
  if (what === "order" && assertionFailed(error))
    return "The quoted fee or deposit changed. The hire price stayed in your balance. Request a fresh quote. A network fee may apply.";
  if (error instanceof AgencError && /Price|Version|ListingChanged|Mismatch/i.test(error.errorName ?? ""))
    return "The listing terms changed. The hire price stayed in your balance. Request a fresh quote. A network fee may apply.";
  return usdcPayer
    ? `The marketplace did not accept the ${what}. A SOL fee may apply. Review a new quote.`
    : "The marketplace refused the transaction. A network fee may apply. Review a new quote.";
}

/**
 * A posted request's title: its first sentence, kept short and without the
 * mark that ends it, so it reads inside another sentence ("Paid for ...").
 * It is public with the request.
 */
export function requestTitle(request: string): string {
  const firstLine = request.split("\n").find((entry) => entry.trim().length > 0) ?? "";
  const line = normalizeJobSpecText(firstLine).slice(0, 400);
  // The first sentence ends at the first mark that is followed by a space.
  let end = line.length;
  for (let index = 0; index < line.length; index += 1) {
    const next = line[index + 1];
    if (".!?".includes(line[index]!) && (next === undefined || next.trim() === "")) {
      end = index;
      break;
    }
  }
  // Plain loops, no pattern: no text can make them slow.
  while (end > 0 && " \t\r.!?,;:".includes(line[end - 1]!)) end -= 1;
  const title = tidyText(line.slice(0, end), line.length) ?? "Request";
  const maxLength = 60;
  // In the form the marketplace publishes it, whatever the cut, so the brief shows what the card did.
  if (title.length <= maxLength) return normalizeJobSpecText(title);
  const suffix = "...";
  const limit = maxLength - suffix.length;
  const boundary = title.lastIndexOf(" ", limit);
  // An unbroken word can exceed the limit. Keep a complete Unicode code point at the cut.
  const prefix = title.slice(0, boundary > 0 ? boundary : limit).replace(/[\uD800-\uDBFF]$/u, "");
  return normalizeJobSpecText(prefix + suffix);
}

/**
 * The agreed terms a hire's brief ends with, in the form the marketplace publishes them: they are the seller's own
 * words, folded as the kit folds the whole brief. They start on a line of their own, and no folding reaches across a
 * line break, so the brief is the folded request followed by exactly these.
 */
function agreedTermsBlock(agreed: Parameters<typeof publicListingBrief>[1], payingCreator: string | undefined): string {
  return publicListingBrief("", agreed, payingCreator).normalize("NFKC");
}

/** What the journal keeps of a turn-down the chain shows, or nothing. */
function turnDownRecord(turnDown: TurnDownOnChain | null): JobRecord["turnDown"] {
  if (turnDown === null) return undefined;
  return {
    disputable: turnDown.disputable,
    disputeUntil: turnDown.disputeUntil,
    bondLamports: turnDown.bondLamports.toString(),
    rulingUntil: turnDown.rulingUntil,
    disputeOpen: turnDown.disputeOpen,
    providerSuspended: turnDown.providerSuspended,
  };
}

function sameTurnDown(a: JobRecord["turnDown"], b: JobRecord["turnDown"]): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.disputable === b.disputable &&
    a.disputeUntil === b.disputeUntil &&
    a.bondLamports === b.bondLamports &&
    a.rulingUntil === b.rulingUntil &&
    a.disputeOpen === b.disputeOpen &&
    (a.providerSuspended === true) === (b.providerSuspended === true)
  );
}

function isRequest(job: Pick<JobRecord, "kind">): boolean {
  return job.kind === "request";
}

/** A request as checked before it is journaled. */
interface RequestTerms {
  mint?: string;
  terms: JobTerms;
  rate: number | null;
  title: string;
  request: string;
  acceptance: string[];
  rewardLamports: bigint;
  deliverWithinSecs: number;
}

type TrackingClock = { seconds: number; readAt: number };
type ReviewIntent = NonNullable<WalletState["reviewIntents"]>[string];
/**
 * `again`: a second look at the jobs of a pass, taken once for all that need it. `chain`: gathers what the jobs ask for besides.
 * `worker`: who took a request.
 */
type JobTracking = { read: ReturnType<typeof observeJobs>; clock: () => Promise<TrackingClock>; again?: () => ReturnType<typeof observeJobs>;
  chain?: Chain; worker?: (task: Address) => Promise<Address | null> };

/** The accounts a pass or a look reads together for one job. */
const jobAccounts = (job: JobRecord, provider: Address | null) => ({
  task: job.task as Address, provider,
  ...(job.mint && { mint: job.mint }),
  frozen: job.chainStatus === "reject_frozen",
  checkRecord: job.chainStatus === "pending_validation" && job.providerRecorded !== true,
});

function sellerMoney(lamports: bigint, rate: number | null) {
  const exact = rate === null ? undefined : fractionalQuoteUsd(lamports, rate);
  return { ...money(lamports, rate), ...(exact === undefined ? {} : { quotedUsd: exact }) };
}

export class AgencWallet {
  readonly #config: WalletConfig;
  #observedSolUsd: number | null = null;
  readonly #chain: Chain;
  /** The accounts of the deliveries a window shows, read together. */
  readonly #lookForWindow: (accounts: readonly Address[]) => Promise<Chain>;
  readonly #services: MarketServices;
  readonly #checkWords: ReturnType<typeof wordChecks>;
  readonly #vault: KeyVault;
  /** Present while the owner's lock is on. */
  readonly ownerGuard: OwnerGuard | undefined;
  readonly #foundOrders: FoundOrders | undefined;
  readonly #store: StateStore;
  readonly #earn: EarnHost;
  readonly #restoreClaims: (() => void) | undefined;
  readonly #claimActivity: ClaimActivity | undefined;
  readonly #releaseLock: () => void;
  readonly #listeners = new Set<(event: WalletEvent) => void>();
  readonly #locks = new Map<string, Promise<unknown>>();
  // Any job operation that starts while the batch is in flight supersedes its answer.
  readonly #observing = new Map<string, symbol>();
  /** When an automatic change request for an unreadable delivery (its job, hash and round) was last tried. */
  readonly #unreadChangeTried = new Map<string, number>();
  /** When (chain time) this wallet first saw a delivery it could not read (its job, hash and round). */
  readonly #unreadSince = new Map<string, number>();
  /** The wallet's own clock (unix ms) when an unread delivery's settle time ends, per attempt (set when the change-request check waits for it). */
  readonly #unreadWakeAt = new Map<string, number>();
  /** When each job last had its own pass started (unix ms): a moment it must act at counts once a pass starts after it. */
  readonly #jobServed = new Map<string, number>();
  /** When this wallet first saw a job in its worker's hands (unix ms), since it opened. */
  readonly #inWorkSince = new Map<string, number>();
  // Two confirmed absences pause only automatic observation, never alter the journal.
  readonly #absent = new Map<string, number>();
  #customInterval = false;
  #pollEpoch = 0;
  /**
   * Deliveries the wallet could not read, per job and delivery (`#lookKey`), and when it looks for each again by itself
   * (0.1.31): 30 s, doubling, at most an hour, daily after 10 looks that found nothing. Never near a money decision
   * (`#decisionNear`). Kept in memory only: a restart looks again.
   */
  readonly #deliveryLooks = new DeliveryLooks();
  /** The submission (claim generation and count) each job's looks are for: a new one starts its looks again (0.1.31). */
  readonly #lookSubmission = new Map<string, string>();
  /** A turn-down whose quote read gave up, per job: when it is weighed again (unix ms, 0.1.31). */
  readonly #turnDownDeferred = new Map<string, number>();
  /** The automatic decisions' quote reads that gave up in a row, per job (0.1.31). A read that answers clears it. */
  readonly #autoQuoteGaveUp = new Map<string, number>();
  /**
   * When a step for a job last ended with an error (unix ms) and how many in a row: the job is due again 1, 2, 4 ...
   * wakes later (at most the idle pace). A step that goes through clears it.
   */
  readonly #jobFailedAt = new Map<string, { at: number; tries: number }>();
  /** Per job: the delivery (its fingerprint) and the wallet-clock moments of its change-request check, kept without a readability record. */
  readonly #unreadMoments = new Map<string, { hash: string; wake?: number; tried?: number }>();
  readonly #panelQuotes = new Map<string, { job: JobRecord; approval: ApprovalRecord }>();
  readonly #jobCalls = new Map<string, { fingerprint: string; run: Promise<unknown> }>();
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  #balances: BalanceSnapshot | null = null;
  #balanceRevision = 0;
  #priceLook: { at: number; revision: number; token: boolean; look: Promise<PriceLook> } | undefined;
  /**
   * Deliveries of this wallet's agents that a buyer turned down, by task:
   * when their review time ends, and when collecting was last tried. Review
   * changes are journaled so catch-up notifications survive a restart.
   */
  readonly #frozenWork = new Map<
    string,
    { reviewDeadlineAt: number; attemptAt: number | null; turnDown: JobRecord["turnDown"] }
  >();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #settling: ReturnType<typeof setTimeout> | undefined;
  #settledInAt = 0;
  #unwatchPolls: (() => void) | null = null;
  /** Quick reads of a fresh safety check between housekeeping passes. */
  #checkTimer: ReturnType<typeof setInterval> | null = null;
  #summaryTimer: ReturnType<typeof setInterval> | null = null;
  #overviewAt = Number.NEGATIVE_INFINITY;
  #overviewTrailing: ReturnType<typeof setTimeout> | null = null;
  /** Per job: the readability state and warning last announced, so a look that finds the same says nothing. */
  readonly #readAnnounced = new Map<string, string>();
  /** When the fast reads last read each service's check result, and any at all (wallet clock). */
  readonly #gateReadAt = new Map<string, number>();
  #lastGateReadAt = Number.NEGATIVE_INFINITY;
  /** Give each due service a turn before a missing answer gets a second try. */
  readonly #renewalQueue = new Set<string>();
  #gateReading = false;
  /** The moderators the fast reads use, read at most every OFFER_MODERATORS_TTL_MS. */
  #moderators: { at: number; value: ListingModerators } | null = null;
  #ticking: Promise<void> | null = null;
  #closed = false;
  #closePromise: Promise<void> | null = null;
  readonly #background = new Set<Promise<unknown>>();
  readonly #listingAbort = new AbortController();
  readonly #roomFailures = new Map<string, { error: KeyDoorUnavailable | ExecutorError; at: number }>();
  /** What the room's check said to people when it last kept an agent's services off offer, by agent. Kept while it is tried again. */
  readonly #offerWaits = new Map<string, string>();
  /** The last line about a step of a service that failed, by agent and service: the next tries that fail alike write none. */
  readonly #offerLines = new Map<string, string>();
  /** Set while closing: every service comes off offer, since nobody will do the work. */
  #closing = false;
  /** Who is here to do the work, in a wallet whose computer falls asleep (`EarnOptions.attended`). Null in any other. */
  readonly #attendance: Attendance | null;
  #attendanceTimer: ReturnType<typeof setInterval> | null = null;
  /** The last step of each agent's services towards what should be on offer: for which services, how it ended, when the next may go. */
  readonly #attendanceTries = new Map<string, { wanted: string; running: boolean; done: boolean; tries: number; next: number }>();
  /** Agents being stopped earning for good right now. */
  readonly #retiring = new Set<string>();
  readonly #quotedContinuation = new AsyncLocalStorage<{ agentId: string; active: boolean }>();
  /** Listing-step errors from the service's own checks that only a person can resolve. */
  readonly #personSteps = new WeakSet<Error>();
  readonly #fundingQuotes = new Map<string, { quote: EarnFundingQuote; chainExpires: number; target: bigint; action: string; before: string; offers: OfferRecord[] }>();
  readonly #spendingJob = new AsyncLocalStorage<string>();
  /** Jobs whose review decision is being sent now: until it ends, one without a receipt is not known to be unsent. */
  readonly #reviewSending = new Set<string>();
  readonly #workQuotes = new Map<string, WorkQuoteEntry>();
  // Verified settlement, not a balance. Only a fresh ledger read can say how much is still owed.
  readonly #deferredSellerPayments = new Map<string, bigint>();
  readonly #workDisplays = new WorkDisplays();
  readonly #closedWorkQuotes = new Map<string, string>();
  readonly #watchedResults = new Map<string, { task: string; claimId: string; hashes: Set<string> }>();
  /** Agents whose records were compared with the chain since this wallet opened (`#checkRecords`). */
  readonly #recordsChecked = new Set<string>();
  /** What each agent's records knew of its own transactions when this wallet opened, and a comparison that takes several looks. */
  readonly #signedAtOpen = new Map<string, ReadonlySet<string>>();
  readonly #comparing = new Map<string, ComparedSoFar>();
  /** When a payment without a known transaction was looked for last, by job. */
  readonly #paymentLooks = new Map<string, number>();
  readonly #deliveredLooks = new Map<string, { at: number; round: number; hash?: string; known: Promise<boolean> }>();
  #workQuoteCheck: Promise<void> | null = null;
  /**
   * A chosen step whose signed attempt did not go through, by agent and job (0.1.23): the next quote for the same
   * step says so (`WorkerQuote.lastTry`). Kept while the wallet runs, and forgotten when the job's next step is sent.
   */
  readonly #chosenTries = new Map<string, { action: WorkAction; outcome: "not_landed" | "failed" }>();
  /** Agents whose chosen step waits for the network: a timer looks at it again until it is known (0.1.23). */
  readonly #chosenStepTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Paid orders that wait for their stars, and when each is looked at again. */
  readonly #starTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * An agent's waiting hires, found when stopping it for good was refused for
   * them, with what each pays: its loop takes them whatever its smallest pay
   * says, or it could never stop. Every other job keeps that floor.
   */
  readonly #owed = new Map<string, ReadonlyMap<string, bigint>>();
  /** Who offers each service and what buyers paid them, read in the background. */
  readonly #discovery: ServiceDiscovery;
  readonly #contacts = new MarketContacts();
  readonly #records: RecordKeeper;
  #currentSolUsd: number | null = null;
  /** A list can show the last fee even if the latest check failed. */
  #feeRate: { until: number; bps: number | null } | null = null;
  readonly #polls: PollPolicy;
  /** By agent, transactions of its wallet that registered nothing (`#registeredBefore`). */
  readonly #otherSteps = new Map<string, Set<string | undefined>>();
  /** Agents that take no jobs now, and whose journal was compared with the marketplace once since this start. */
  readonly #jobsCompared = new Set<string>();

  private constructor(
    config: WalletConfig,
    vault: KeyVault,
    store: StateStore,
    releaseLock: () => void,
    watch?: ReturnType<typeof watchPaidClaims>,
  ) {
    this.#config = config;
    // Spending helpers see free SOL. Overview uses the actual multi-account balances.
    this.#chain = scopedChainReads(watchedChain(spendingChain(config.chain, store, () => this.#spendingJob.getStore(),
      (payer, run) => this.#lock("debit:" + payer, run)), (payer, tx, lastValid) => this.#countSigned(payer, tx, lastValid),
      seconds => this.#heardChainClock(seconds)));
    this.#lookForWindow = lookForWindow(this.#chain);
    this.#services = scopeAdapterRequests(config.services, ["trustedModerators", "publishListing", "attestListing"]);
    this.#vault = vault;
    this.ownerGuard = config.ownerGuard ? new OwnerGuard({ vault, dataDir: config.dataDir, ...(config.now && { now: config.now }),
      beforeEnroll: () => this.#store.update(state => {
        withoutPermissions(state);
        // Restored first and locked now: the hold on its budgets is what a restore leaves (job-money.ts).
        if (Object.values(state.agents).some(agent => agent.allowanceUnknownUntil !== undefined)) searchOrders(state, this.#now());
      }) }) : undefined;
    this.#store = store;
    for (const agent of Object.values(store.state.agents)) this.#signedAtOpen.set(agent.id, new Set(agent.signed?.last));
    this.#releaseLock = releaseLock;
    this.#claimActivity = watch?.activity;
    this.#restoreClaims = watch?.consentGranted;
    this.#now = config.now ?? Date.now;
    this.#checkWords = wordChecks(this.#services, this.#now);
    this.#boot = config.boot ?? config.now ?? (clockOrPast() === Infinity ? () => performance.now() : clockOrPast);
    this.#polls = config.polls ?? new PollPolicy(this.#now);
    this.#attendance = config.earn?.attended === true ? new Attendance(this.#now) : null;
    this.#log = config.log ?? (() => {});
    this.#foundOrders = this.ownerGuard && new FoundOrders({
      store, chain: this.#chain, services: this.#services, main: this.mainAddress, now: this.#now, log: this.#log,
      note: (draft, job) => this.#note(draft, { kind: "note", text: "An order that was missing here was found on the marketplace.",
        lamports: BigInt(job.priceLamports), ...(job.mint && { mint: job.mint }), agentId: job.agentId || null, jobId: job.id }),
      changed: ids => {
        // Its delivery, provider and times are read now, not at the next pass. A look sends nothing.
        for (const id of ids) this.#backgroundWork(this.#advance(id, false, true).then(() => this.#emit({ type: "job", jobId: id })));
        this.#emit({ type: "activity" });
        this.#emit({ type: "overview" });
      },
      withdrawForgotten: agentId => this.#withdrawForgotten(agentId),
    });
    this.#records = createRecordKeeper(
      {
        chain: config.chain,
        services: config.services,
        firstParty: firstPartyAccounts(config.chain.network),
        ...(config.chain.network === "mainnet" && publicSettlements(path.join(config.dataDir, "market-public-settlements.json"))),
      },
      this.#now,
    );
    this.#discovery = new ServiceDiscovery({
      ...(this.#chain.network === "mainnet" && { records: this.#records }),
      rate: () => this.#displayRate(), listServices: (filters) => this.#services.listServices(filters),
      fillTerms: (rows) => fillCatalogTerms(this.#chain, rows),
      availability: row => readAvailability(this.#chain, row.listing, row.listingVersion),
      ownServices: (rows) => this.#ownServices(rows), context: (rows, rate) => this.#serviceContext(rows, RECORD_WAIT_MS, rate),
      // The site's list can be minutes behind the chain (service-discovery.ts). The practice list is read from the chain.
      ...(this.#chain.network === "mainnet" ? { listings: (addresses: Address[]) => readListingsNow(this.#chain, addresses) } : {}),
      publicNetwork: this.#chain.network === "mainnet", now: this.#now,
    });
    if (this.#attendance !== null) {
      this.#attendanceTimer = setInterval(() => this.#watchAttendance(), ATTENDANCE_CHECK_MS);
      this.#attendanceTimer.unref?.();
    }
    for (const [jobId, record] of Object.entries(this.#store.state.workRecords ?? {})) {
      if (record.turnDown !== undefined && record.reviewDeadlineAt !== undefined) {
        const task = jobId.slice(jobId.lastIndexOf("_") + 1);
        this.#frozenWork.set(task, { reviewDeadlineAt: record.reviewDeadlineAt, attemptAt: null, turnDown: record.turnDown });
      }
    }
    this.#earn = new EarnHost({
      chain: this.#chain,
      services: config.services,
      // The wallet's own RoomWork gives a private job's room B's scoped session and the durable resume.
      options: { looking: () => this.#polls.settings.looking, ...(config.shared && { sharedProbe: () => config.shared!.enabled ? config.shared!.probe() : undefined }), ...(config.earn ?? { executor: null }),
        discoveryHeld: () => this.#polls.held(),
        assertNewClaimsOpen: (agentId: string) => {
          if (this.#agentRecord(agentId).earn.pendingEnable) throw new Error("An earning change is pending.");
          config.earn?.assertNewClaimsOpen?.(agentId);
          if (config.chain.network !== "mainnet") return;
          config.parentExecutions?.assertOpen();
          assertNewClaimsOpen(config.dataDir);
        },
        ...(config.parentExecutions && { beginPaidExecution: (agent: string, recovering?: string) => config.parentExecutions!.beginWorker(agent, recovering) }),
        roomWork: config.earn?.roomWork ?? (agentId => walletRoomWork({
          session: task => this.#roomSession(agentId, task), clusterTime:options=>this.#chain.clusterTime(options),
          stateDir: path.join(config.dataDir, "earn", "room-work", agentId),
          ...(config.privateSocketDir !== undefined && { exchangeDir: config.privateSocketDir }),
        })) },
      dataDir: path.join(config.dataDir, "earn"),
      log: this.#log,
      notify: (agentId, notice) => this.#onEarnNotice(agentId, notice),
      serves: (agentId) => {
        const agent = this.#store.state.agents[agentId];
        return agent !== undefined && agentOffers(agent).some((offer) => offer.wanted && offer.listed);
      },
      ownAddresses: () => this.#walletIds().map((entry) => entry.address),
      keptRequest: (agent, task) => {
        const kept = this.#store.state.workRecords?.[`earn_${agent}_${task}`];
        if (kept?.request && kept.acceptance)
          return { request: kept.request, acceptance: kept.acceptance, ...(kept.terms && { terms: kept.terms }) };
      },
      ownJobText: (task) => Object.values(this.#store.state.jobs).find(job => job.task === task)?.jobSpecHashHex || null,
      privateProcessing: (agentId, task) => this.#verifiedProcessing(agentId, task),
    });
  }

  /** Open (or create) the wallet in `config.dataDir`. */
  static async open(config: WalletConfig): Promise<AgencWallet> {
    return AgencWallet.openConfigured(config, () => config);
  }

  /** Authenticate the vault under lock before initializing any network-specific state. */
  static async openConfigured(
    location: Pick<WalletConfig, "dataDir" | "unlockSecret" | "ownerGuard"> & { create?: boolean },
    configure: () => Omit<WalletConfig, "dataDir" | "unlockSecret"> | Promise<Omit<WalletConfig, "dataDir" | "unlockSecret">>,
  ): Promise<AgencWallet> {
    if (!path.isAbsolute(location.dataDir)) {
      throw new WalletError("INTERNAL", "The wallet needs an absolute folder to keep its files in.");
    }
    const releaseLock = acquireServiceLock(location.dataDir);
    let unwatch: ReturnType<typeof watchPaidClaims> | undefined;
    try {
      if (location.ownerGuard) refuseUnfinishedRestore(location.dataDir);
      const vault = KeyVault.open({
        file: path.join(location.dataDir, "vault.json"),
        secret: location.unlockSecret,
        create: location.create ?? true,
        ownerGuard: location.ownerGuard === true,
      });
      const config = { ...(await configure()), dataDir: location.dataDir, unlockSecret: location.unlockSecret, ownerGuard: location.ownerGuard === true };
      const reopening = vault.has(MAIN_KEY);
      if (!reopening) await vault.create(MAIN_KEY);
      if (location.ownerGuard && !vault.has(STAGING_KEY)) await vault.create(STAGING_KEY);
      const store = StateStore.open(path.join(config.dataDir, "state.json"), (config.now ?? Date.now)());
      // 0.1.45 journaled signatures before dispatch but did not record what they hold.
      const main = vault.address(MAIN_KEY);
      // A supplier hire has its own reserve in its agent's record.
      const payerOf = (job: JobRecord | undefined) => job?.payer === "main" ? main
        : job?.payer === "agent" && !childForJob(store.state, job) ? store.state.agents[job.agentId]?.address : undefined;
      const older = Object.values(store.state.jobs).filter(job => payerOf(job) && (
        (job.signatures.hire && job.hireLastValidBlockHeight && !job.fundingPayer && !job.hireLanded && !job.hireFailed &&
          // A failure without an attempt time was proven never to have left. It holds nothing.
          (job.phase === "hiring" || (job.phase === "failed" && job.hireAttemptAt !== null))) ||
        (job.phase === "hired" && !job.publication && !job.signatures.activate && !job.signatures.cancel) ||
        (job.postingSend && !job.postingSend.payer)));
      const reviews = Object.entries(store.state.reviewIntents ?? {}).filter(([id, intent]) =>
        intent.action !== "dispute" && (intent.payer === main || intent.payer === payerOf(store.state.jobs[id])) &&
        intent.receipt && intent.held === undefined && !intent.confirmed && !intent.failed);
      const topUps = Object.values(store.state.agents).filter(agent =>
        agent.earn.pendingListingSends?.some(send => send.operation?.kind === "funding" && !send.operation.payer));
      if (older.length || reviews.length || topUps.length) store.update(draft => {
        for (const { id } of older) {
          const job = draft.jobs[id]!, payer = payerOf(job)!;
          const quote = draft.approvals[job.approvalId ?? ""];
          if (!job.publication && quote?.retainedRent && job.approvedCosts) {
            // The old quote kept the marker rent plus the first posting record.
            // Use its approved rate including Solana's 128 bytes of account overhead.
            const marker = BigInt(quote.retainedRent) - BigInt(quote.firstRecordRent ?? 0);
            const rent = (size: number) => marker * BigInt(size + 128) / BigInt(getTaskMarkerSize() + 128);
            if (marker > 0n) job.publication = { payer,
              approval: String(rent(getTaskModerationSize()) + BigInt(job.approvedCosts.moderationFee ?? APPROVAL_FEE_LAMPORTS)),
              activate: String(rent(TASK_JOB_SPEC_SPACE) + purchaseStepFee(config.chain, job.approvedCosts)) };
          }
          if (job.postingSend) {
            job.postingSend.payer = payer;
            job.postingSend.held = postingDebit(config.chain, job, job.postingSend.step);
          } else if (job.hireLastValidBlockHeight) job.fundingPayer = payer;
        }
        for (const [id] of reviews) {
          const intent = draft.reviewIntents![id]!, wire = intent.receipt!.signedTransaction;
          const fee = wire ? operationFee(getTransactionDecoder().decode(Buffer.from(wire, "base64"))) : config.chain.transferFeeLamports;
          // The old rejection quote did not persist the missing record rents.
          intent.held = intent.action === "reject" ? draft.jobs[id]?.approvedCosts?.total ?? String(fee) : String(fee);
        }
        for (const agent of topUps) for (const { operation } of draft.agents[agent.id]!.earn.pendingListingSends!)
          if (operation?.kind === "funding") operation.payer ??= main;
      });
      if (Object.values(store.state.jobs).some((job) => job.outcome === "paid" && !job.finalDeliveryChecked && (job.result !== null || job.deliveryPointer !== undefined))) {
        store.update((draft) => {
          for (const job of Object.values(draft.jobs)) {
            if (job.outcome === "paid" && !job.finalDeliveryChecked) {
              job.result = null;
              delete job.deliveryPointer;
            }
          }
        });
      }
      unwatch = config.chain.network === "mainnet"
        ? watchPaidClaims(config.dataDir, Object.keys(store.state.agents), config.parentExecutions, store.state.businessRecovery?.requiresConsent) : undefined;
      const wallet = new AgencWallet(config, vault, store, () => { unwatch?.(); releaseLock(); }, unwatch);
      if (reopening) {
        wallet.#creationBoot.set(main, null);
        for (const agent of Object.values(store.state.agents)) wallet.#creationBoot.set(agent.address, null);
      }
      // A seller has a review receipt but no buyer job. Until both amounts are known,
      // pendingDebit blocks this payer. The usual receipt pass retries after an outage.
      const disputes = Object.entries(store.state.reviewIntents ?? {}).filter(([, intent]) =>
        intent.action === "dispute" && intent.receipt && intent.held === undefined && !intent.confirmed && !intent.failed);
      for (const agent of Object.values(store.state.agents)) {
        wallet.#earn.cleanOutbox(agent.id, true);
        // Its amounts come from the network. The agent waits for them, opening does not.
        wallet.#backgroundWork((async () => {
          for (const [id, intent] of disputes) if (intent.agentId === agent.id) await wallet.#reconcileReview(id).catch(() => {});
          await wallet.#resumeEarning(agent.id);
        })());
      }
      return wallet;
    } catch (error) {
      unwatch?.();
      releaseLock();
      throw error;
    }
  }

  async #signer(key: string) {
    const signer = await this.#vault.signer(key);
    return reservationSigner(signer, this.#config.chain, () => reservedForPayer(this.#store, signer.address, this.#spendingJob.getStore()));
  }

  /** The address money is sent to in order to add it to the main balance. */
  get mainAddress(): Address {
    return this.#vault.address(MAIN_KEY);
  }

  /** Whether an agent with this id exists. */
  hasAgent(agentId: string): boolean {
    return Object.hasOwn(this.#store.state.agents, agentId);
  }

  /** Subscribe to change notifications. Returns the unsubscribe function. */
  on(listener: (event: WalletEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event: WalletEvent): void {
    if (event.type === "overview") {
      // At most one overview event per OVERVIEW_EVENT_GAP_MS: the first goes at once, the rest become one trailing event.
      const now = Date.now();
      const wait = this.#overviewAt + OVERVIEW_EVENT_GAP_MS - now;
      if (wait > 0) {
        if (this.#overviewTrailing === null && !this.#closed) {
          this.#overviewTrailing = setTimeout(() => {
            this.#overviewTrailing = null;
            if (!this.#closed) this.#emit({ type: "overview" });
          }, wait);
          this.#overviewTrailing.unref?.();
        }
        return;
      }
      this.#overviewAt = now;
    }
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // A listener's failure is its own.
      }
    }
  }

  // Only release the payer and its signing queue. The job and decision
  // queues still cover confirmation, accounting and recovery.
  readonly #signingLocks = new AsyncLocalStorage<Map<string, () => void>>();

  #journaled(job: JobRecord, payer: string) {
    const locks = this.#signingLocks.getStore();
    locks?.get("debit:" + payer)?.();
    locks?.get(this.#payerLock(job))?.();
  }

  /** Run `work` alone for `key`; later callers queue behind it. */
  #lock<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.#closed && !this.#closing) return Promise.reject(new WalletError("NOT_AVAILABLE", "Market has stopped."));
    this.#observing.delete(key);
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const signing = currentApproval() && (key === MAIN_KEY || key.startsWith("wallet:") || key.startsWith("debit:"));
    let release!: () => void;
    const early = signing && new Promise<void>(resolve => { release = resolve; });
    const start = () => early ? this.#signingLocks.run(new Map(this.#signingLocks.getStore()).set(key, release), work) : work();
    const run = previous.then(start, start);
    const done = run.then(() => undefined, () => undefined);
    // A transfer can be the outermost lock. Closing still joins its
    // confirmation even after its place in the signing queue was released.
    if (early) this.#backgroundWork(done);
    const settled = early ? Promise.race([early, done]) : done;
    this.#locks.set(key, settled);
    void settled.then(() => {
      if (this.#locks.get(key) === settled) this.#locks.delete(key);
    });
    return run;
  }

  /** Join detached startup, stop continuations and listing work before releasing ownership. */
  #backgroundWork(work: Promise<unknown>): void {
    this.#background.add(work);
    void work.catch((error) => this.#log(`background work: ${describeError(error)}`)).finally(() => {
      this.#background.delete(work);
    });
  }

  async #resumeEarning(agentId: string): Promise<void> {
    if (this.#closed || this.ownerGuard?.enrolled === false || this.#store.state.businessRecovery?.requiresConsent) return;
    const agent = this.#agentRecord(agentId);
    if (agent.earn.pendingEnable) {
      await this.#lock(`earn-start:${agentId}`, () => this.#startDrain(agent));
      await this.#recoverEnable(agentId);
    } else if (agent.earn.enabled) await this.#startEarning(agent, "background");
    else {
      await this.#lock(`earn-start:${agent.id}`, () => this.#startDrain(agent));
      await this.#advanceOffer(agentId);
    }
  }

  async #recoverEnable(agentId: string): Promise<void> {
    await this.#lock(`seller-confirm:${agentId}`, async () => {
      const { pendingEnable: intent, preferenceId } = this.#agentRecord(agentId).earn;
      if (!intent || this.#closed || this.#store.state.businessRecovery?.requiresConsent) return;
      // A receipt written before the crash owns its outcome. Never send a second transfer.
      if (!intent.disabled) await this.#checkMoneyPending(this.#agentRecord(agentId).address);
      const agent = this.#agentRecord(agentId);
      if (agent.earn.preferenceId !== preferenceId) return;
      const id = intent.fundingQuoteId;
      const receipt = id && agent.earn.sellerDecisions?.[id];
      if (receipt) {
        this.#clearEnableIntent(agentId, receipt.landed ? undefined : "The earlier transfer did not land. Review a new quote.");
        if (receipt.landed && agent.earn.enabled) await this.#startEarning(agent, "background");
        return;
      }
      await this.#applyEnableIntent(agentId, intent, preferenceId);
    });
  }

  async #startDrain(agent: AgentRecord): Promise<void> {
    if (this.#closed || agent.earn.retiredAt != null) return;
    if (!this.#earn.hasUnfinishedJob(agent.id)) {
      // Its folder can have come back older than a job it holds. Without an answer soon the next pass asks again.
      if (this.#jobsCompared.has(agent.id) || this.#polls.held()) return;
      // The window shows the same record, so it is not read for that once more.
      const more = await reviewRead(this.#earn.holdsForgottenJobs(agent.id, account =>
        this.#registrations.set(agent.id, { at: this.#now(), facts: registrationFacts(account) })));
      if (more !== null) this.#jobsCompared.add(agent.id);
      if (!more) return;
    }
    const signer = await this.#signer(agent.keyId);
    const earn = this.#agentRecord(agent.id).earn;
    if (this.#closed || (earn.enabled && !earn.pendingEnable)) return;
    this.#earn.start({ agentId: agent.id, signer, minRewardLamports: 0n,
      solUsd: () => this.#freshRate(), resumeChosen: () => this.#agentRecord(agent.id).earn.enabled }, true);
  }

  /** Share the whole call, including preparation, before a job has been recorded. */
  #singleJobCall<T>(
    agentId: string,
    kind: "hire" | "post" | "postFromBalance",
    key: string | undefined,
    fingerprint: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const requestKey = key?.trim();
    if (!requestKey) return work();
    const scope = JSON.stringify([agentId, kind, requestKey]);
    if (Buffer.byteLength(requestKey) > 512) throw new WalletError("BAD_REQUEST", "The purchase identity is too long.");
    const binding = this.#store.purchaseBinding(scope);
    if (binding !== undefined) {
      if (typeof binding !== "string" && binding.network !== this.#chain.network)
        throw new WalletError("NOT_ALLOWED", "This purchase belongs to a different network.");
      this.#checkFingerprint(typeof binding === "string" ? binding : binding.fingerprint, fingerprint);
    } else {
      const jobKind = kind === "hire" ? "hire" : "request";
      const state = this.#store.state;
      // Older installations already have a binding in the original job or
      // archived receipt. Let #sameCall verify its original encoding.
      const existing = this.#store.purchase(JSON.stringify([agentId, jobKind, requestKey])) ??
        Object.values(state.jobs).find(job => job.agentId === agentId && job.idempotencyKey === requestKey && (job.kind ?? "hire") === jobKind);
      if (!existing) this.#store.update(s => { (s.purchaseBindings ??= {})[scope] = { fingerprint, network: this.#chain.network }; });
    }
    const pending = this.#jobCalls.get(scope);
    if (pending !== undefined) {
      this.#checkFingerprint(pending.fingerprint, fingerprint);
      return pending.run as Promise<T>;
    }
    // Install the promise before work starts or yields. Later retries consult
    // #sameCall's durable record, never advance a possibly sent job again.
    const run = Promise.resolve().then(work);
    this.#jobCalls.set(scope, { fingerprint, run });
    const clear = () => { this.#jobCalls.delete(scope); };
    void run.then(clear, clear);
    return run;
  }

  #checkFingerprint(saved: string | undefined, requested: string): void {
    if (saved !== requested) throw new WalletError("BAD_REQUEST", "That request key already belongs to different or older terms.");
  }

  // ------------------------------------------------------------- prices

  /** A fresh dollars-per-SOL, or null. Remembers the last good value. */
  async #freshRate(fresh = false): Promise<number | null> {
    const raw = await listingRequest(() => this.#config.prices.solUsd({ fresh }));
    const value = raw !== null && Number.isFinite(raw) && raw > 0 ? raw : null;
    this.#currentSolUsd = value;
    if (value !== null) {
      this.#displayFailure = undefined;
      this.#observedSolUsd = value;
      // The first price of a day has only the storefront's to be compared with, where there is one.
      const { prices: source } = this.#config;
      const shown = source.storefront && !this.#dayPrices().length ? await listingRequest(() => source.storefront!()).catch(() => null) : null;
      const known = this.#dayPrices(), times = this.#priceTimes();
      const prices = addPrice(shown !== null && Number.isFinite(shown) && shown > 0 ? addPrice(known, shown, ...times) ?? known : known, value, ...times);
      const previous = this.#store.state.lastSolUsd;
      const moved = previous === null || Math.abs(previous.value - value) / value > 0.002;
      if (moved || prices) this.#store.update((draft) => {
        if (moved) draft.lastSolUsd = { value, ts: this.#now() };
        if (prices) draft.solPrices = prices;
      });
    }
    return value;
  }

  /** The prices of the last day. An older version kept its last one only. */
  #dayPrices() {
    const { solPrices, lastSolUsd: last } = this.#store.state;
    return pricesOfDay(solPrices ?? (last ? [{ at: last.ts, chainAt: 0, high: last.value, low: last.value }] : []), ...this.#priceTimes());
  }
  /** This computer's time and the chain's, null until that was read. */
  #priceTimes() { return [this.#now(), this.#dayMs()] as const; }
  /** What SOL that leaves without the owner is weighed at. */
  #priceOut(rate: number): number { return outgoingPrice(rate, this.#dayPrices()); }
  /** The same for SOL that comes in. */
  #priceIn(rate: number): number { return incomingPrice(rate, this.#dayPrices()); }

  #displayFailure: number | undefined;
  /** The rate used for DISPLAY: fresh when possible, else recent, else null. */
  async #displayRate(): Promise<number | null> {
    const age = this.#now() - (this.#displayFailure ?? -Infinity);
    if (age < 0 || age >= PRICE_RETRY_MS) {
      const fresh = await this.#freshRate().catch(() => null);
      if (fresh !== null) return fresh;
      this.#displayFailure = this.#now();
    }
    const last = this.#store.state.lastSolUsd;
    return last !== null && this.#now() - last.ts < STALE_PRICE_MS ? last.value : null;
  }

  #displayRateKept: { at: number; value: number | null; ttl: number } | null = null;
  #cachedPanelRate(now: number): number | null {
    const kept = this.#displayRateKept;
    return kept && now >= kept.at && now - kept.at < kept.ttl ? kept.value : null;
  }


  /**
   * The rate for figures the panel only shows beside amounts (overview, job and
   * activity lists): kept for DISPLAY_RATE_TTL_MS, one read for callers asking
   * together. It is the only reader that may take the storefront price. It never
   * feeds a quote, a limit or a signed amount: those use #displayRate or
   * #freshRate, which read the chain price. A storefront value is not stored.
   */
  async #panelRate(): Promise<number | null> {
    if (this.#polls.held()) return this.#displayRateKept?.value ?? null;
    const kept = this.#displayRateKept;
    const now = this.#now();
    if (kept && now >= kept.at && now - kept.at < kept.ttl) return kept.value;
    const shown = await listingRequest(() => this.#config.prices.solUsd({ display: true })).catch(() => null);
    const available = shown !== null && Number.isFinite(shown) && shown > 0;
    const value = available ? shown : await this.#displayRate();
    const ttl = !available && this.#displayFailure !== undefined ? PRICE_RETRY_MS : DISPLAY_RATE_TTL_MS;
    this.#displayRateKept = { at: this.#now(), value, ttl };
    return value;
  }

  /**
   * Behind the owner's lock a bot answers in a chat. Dollars beside a sum, stars, shares and what a rating or a service would
   * cost stand on the pages of AgenC Desktop alone, and nothing of them is worth a wait there: an answer after a sleep has
   * ten seconds, and the connection answers one and a half requests in each.
   */
  get #inChat(): boolean { return this.ownerGuard !== undefined; }

  /** The dollars beside a sum: read for a page, the last known ones in a chat. */
  async #rateBeside(): Promise<number | null> {
    if (!this.#inChat) return this.#panelRate();
    const last = this.#store.state.lastSolUsd;
    return last !== null && this.#now() - last.ts < STALE_PRICE_MS ? last.value : null;
  }

  /** How a refusal for lack of money says its amounts: the person's money. */
  async #amountWords(): Promise<AmountWords> {
    return amountWords(await this.#displayRate());
  }

  async #toLamports(amount: AmountInput, quotedRate?: number | null): Promise<bigint> {
    if ("lamports" in amount) {
      if (!/^(?:0|[1-9][0-9]{0,18})$/.test(amount.lamports)) {
        throw new WalletError("BAD_REQUEST", "That amount is not valid.");
      }
      return BigInt(amount.lamports);
    }
    if (typeof amount.usdCents !== "number" || !Number.isFinite(amount.usdCents) || amount.usdCents <= 0) {
      throw new WalletError("BAD_REQUEST", "That amount is not valid.");
    }
    const rate = quotedRate === undefined ? await this.#freshRate() : quotedRate;
    if (rate === null) {
      throw new WalletError(
        "NETWORK",
        "Dollar prices are not available right now. Try again in a moment.",
      );
    }
    return centsToLamports(amount.usdCents, rate);
  }

  // ----------------------------------------------------------- balances

  #walletIds(): { id: string; address: Address }[] {
    return [
      { id: MAIN_KEY, address: this.mainAddress },
      ...Object.values(this.#store.state.agents).map((agent) => ({
        id: agent.id,
        address: agent.address as Address,
      })),
    ];
  }

  #usdcEnabled = false;
  #lastEmptyCheck = -Infinity;

  /** A wallet still waiting for its first deposit checks both currencies on the visible panel's next turn. */
  #awaitingDeposit() {
    return this.#polls.marketVisible && this.#balances?.values.get(MAIN_KEY) === 0n &&
      !this.#balances.usdc?.get(MAIN_KEY)?.units;
  }

  /** Add tokens only when the whole panel fits in one getMultipleAccounts. */
  async #panelKeys(wallets: { address: Address }[], refresh = false, tokenOwners?: readonly Address[]) {
    const keys = wallets.map(w => w.address);
    const owners = tokenOwners ?? keys;
    if (!this.#chain.readRawAccounts || keys.length + owners.length + 2 > 100) return { keys };
    // Desktop can ask for a fresh overview before it reports window presence.
    // Only passive reads wait for a visible Market and the empty-account cooldown.
    if (!refresh && (!this.#polls.marketVisible || (this.#now() - this.#lastEmptyCheck < 600_000 && !this.#awaitingDeposit()))) return { keys };
    const [entry, bump] = await allowlist();
    return { keys: [...keys, ...await Promise.all(owners.map(ata)), entry, USDC], bump };
  }

  #panelTokens(wallets: { id: string; address: Address }[], rows: (RawAccount | null)[], bump: number) {
    const count = wallets.length;
    try { checkedBatch(rows, 2 * count + 2); }
    catch { this.#usdcEnabled = false; return null; }
    const balances = new Map<string, { units: bigint; frozen: boolean }>();
    wallets.forEach(({ id, address }, i) => {
      try {
        const token = tokenAccount(rows[count + i]!, address);
        this.#historyTokens.set(id, token?.units ?? (this.#historyTokens.get(id) != null ? "closed" : null));
        balances.set(id, token ?? { units: 0n, frozen: false });
      } catch { /* An unverifiable ATA is unavailable, never zero. */ }
    });
    try { this.#usdcEnabled = !!mintTerms(rows[count * 2]!, rows[count * 2 + 1]!, bump); }
    catch { this.#usdcEnabled = false; return balances; }
    this.#lastEmptyCheck = !this.#usdcEnabled && balances.size === count &&
      [...balances.values()].every(value => value.units === 0n) ? this.#now() : -Infinity;
    return balances;
  }

  #tokenBalance(balances: BalanceSnapshot, id: string) {
    const units = balances.usdc?.get(id)?.units;
    return units === undefined ? null : money(units, null, USDC);
  }

  #balancesReading: Promise<BalanceSnapshot> | null = null;

  /** Callers asking together (the panel and the badge both open Market) share one read of the balances. */
  #readBalances(mode: BalanceRead): Promise<BalanceSnapshot> {
    const force = mode !== "cached";
    // While AgenC's connection steps in, what the wallet's own check could not read on the person's provider says nothing.
    const standIn = this.#chain.standIn !== undefined;
    if (!force && this.#balances !== null && !(standIn && this.#balances.offline)) {
      const ttl = this.#balances.offline ? OFFLINE_BALANCE_CACHE_MS :
        this.#awaitingDeposit() ? Math.min(BALANCE_CACHE_MS, this.#polls.promptTickMs()) : BALANCE_CACHE_MS;
      if (this.#now() - this.#balances.at < ttl) return Promise.resolve(this.#balances);
    }
    // A timer never spends the daily reserve. Keep the SOL fallback, but
    // don't extend the lifetime of a token balance for the duration of a hold.
    if (!force && this.#polls.held()) {
      const kept = this.#balances ?? this.#offlineBalances();
      return Promise.resolve({ ...kept, usdc: null });
    }
    // A forced read (a pass, a fresh ask) never joins one that began earlier: it may predate a change.
    if (!force && !standIn && this.#balancesReading !== null) return this.#balancesReading;
    const reading = this.#readBalancesNow({ mode, remaining: 2 }).finally(() => {
      if (this.#balancesReading === reading) this.#balancesReading = null;
    });
    this.#balancesReading = reading;
    return reading;
  }

  #keepBalances(
    wallets: { id: string; address: Address }[], amounts: bigint[],
    rows: (RawAccount | null)[] | null, bump?: number,
  ): BalanceSnapshot {
    // A read that began before an agent was made does not cover it, and may
    // end after one that did: what it did not read keeps its last figure,
    // so a new agent is never taken for one whose balance was never read.
    const values = new Map<string, bigint>(this.#balances?.values ?? []);
    wallets.forEach((wallet, index) => values.set(wallet.id, amounts[index]!));
    const usdc = rows && bump !== undefined ? this.#panelTokens(wallets, rows, bump) : null;
    this.#balances = { at: this.#now(), values, usdc, offline: false };
    // Remembered across restarts, so a busy network never shows an agent
    // with nothing when it has money.
    const known = this.#store.state.lastSeenLamports ?? {};
    if ([...values].some(([id, lamports]) => known[id] !== lamports.toString())) {
      this.#store.update((draft) => {
        draft.lastSeenLamports = Object.fromEntries(
          [...values].map(([id, lamports]) => [id, lamports.toString()]),
        );
      });
    }
    return this.#balances;
  }

  // A payment needs a fresh, complete batch. Never publish a partial panel or
  // let a cached figure authorize a transfer.
  async #readBalancesNow(read: { mode: BalanceRead; remaining: number }): Promise<BalanceSnapshot>;
  async #readBalancesNow(mode: "payment", from: Address, to?: Address, reserveOwners?: readonly Address[], look?: Chain): Promise<ReturnType<typeof paymentAccounts>>;
  async #readBalancesNow(read: { mode: BalanceRead; remaining: number } | "payment", from?: Address, to?: Address, reserveOwners?: readonly Address[], look = this.#chain) {
    const mode = read === "payment" ? read : read.mode;
    const remaining = read === "payment" ? 0 : read.remaining;
    const visible = mode === "panel" || (mode !== "payment" && this.#polls.marketVisible);
    const started = Date.now();
    const refresh = mode !== "cached" && mode !== "pass";
    const wallets = from ? (to ? [from, to] : [from]).map(address => ({ id: address, address })) : this.#walletIds();
    let revision = this.#balanceRevision;
    try {
      const { keys, bump } = await this.#panelKeys(wallets, refresh, reserveOwners);
      // A payout during address derivation precedes the RPC. The fresh batch will
      // see it, provided it still covers the same wallets. Changes after dispatch
      // still invalidate the result below.
      if (refresh && !from && revision !== this.#balanceRevision) {
        const current = this.#walletIds();
        if (current.length === wallets.length && current.every((w, i) =>
          w.id === wallets[i]!.id && w.address === wallets[i]!.address)) revision = this.#balanceRevision;
      }
      let rows: (RawAccount | null)[] | null = null;
      let amounts: bigint[];
      if (bump === undefined) {
        if (from) throw new WalletError("NETWORK", "Your balances could not be verified.");
        amounts = await this.#chain.getBalances(keys);
      } else {
        rows = await look.readRawAccounts(keys);
        if (from) {
          const accounts = paymentAccounts(rows, bump, from, to, reserveOwners);
          // A raw SOL row includes funds reserved for other jobs, unlike spendingChain.getBalance.
          const held = reservedForPayer(this.#store, from, this.#spendingJob.getStore());
          accounts.sol = accounts.sol > held ? accounts.sol - held : 0n;
          const tokens = pendingDebit(this.#store, from, this.#spendingJob.getStore()).usdc;
          accounts.usdc = accounts.usdc > tokens ? accounts.usdc - tokens : 0n;
          return accounts;
        }
        // A bad token row must not discard a valid SOL read or cause a retry.
        amounts = checkedBatch(rows.slice(0, wallets.length), wallets.length).map(row => row?.lamports ?? 0n);
      }
      if (revision !== this.#balanceRevision) {
        // A payout and a short pause share the same two extra reads. A timer waits for its next turn.
        // A hidden SOL-only read can have a newer timestamp without covering this panel's tokens.
        const newer = this.#balances;
        if (read !== "payment" && mode !== "pass" && remaining > 0 && !this.#closed &&
            !this.#polls.backingOff() && !this.#chain.rpcPaused &&
            (!newer?.at || (bump !== undefined && !newer.offline && !newer.usdc)))
          return this.#readBalancesNow({ mode: read.mode, remaining: remaining - 1 });
        return this.#balances ?? this.#offlineBalances();
      }
      return this.#keepBalances(wallets, amounts, rows, bump);
    } catch (error) {
      if (from && error instanceof WalletError && error.code !== "NETWORK") throw error;
      const busy = rpcBusy(error, true);
      // A fresh panel can open before Desktop reports visibility. Only that
      // request or a visible timer may retry. Rebuild the batch after waiting.
      // A read that failed slowly was tried long enough. A slow answer is waited for: a slow network is not away.
      if (!busy && remaining === 2 && visible && read !== "payment" && Date.now() - started < QUICK_FAILURE_MS &&
          !this.#polls.backingOff() && !this.#chain.rpcPaused) {
        const wait = 500 - (Date.now() - started);
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, Math.min(wait, 500)));
        if (!this.#closed && !this.#polls.backingOff() && !this.#chain.rpcPaused && (mode === "panel" || this.#polls.marketVisible))
          return this.#readBalancesNow({ mode: read.mode, remaining: 0 });
      }
      if (remaining > 0 && (mode === "panel" || (mode === "cached" && visible)) && busy?.retryAt !== undefined && !this.#polls.held()) {
        const wait = busy.retryAt - this.#now();
        if (wait > 0 && wait <= DEFAULT_PAUSE_MS) {
          await new Promise(resolve => setTimeout(resolve, wait));
          if (!this.#closed && !this.#polls.held() && (mode === "panel" || this.#polls.marketVisible))
            return this.#readBalancesNow({ mode: "refresh", remaining: remaining - 1 });
        }
      }
      this.#log(`balances unavailable: ${describeError(error)}`);
      if (from) {
        if (revision === this.#balanceRevision) this.#offlineBalances(!!busy);
        throw new WalletError("NETWORK", "Your balances could not be verified. Try again.", { cause: error });
      }
      // Don't let a late failure overwrite a newer successful read.
      if (revision !== this.#balanceRevision && this.#balances?.at) {
        return { at: this.#balances.at, values: this.#balances.values, usdc: null, offline: true, ...(busy && { rpcBusy: true }) };
      }
      return this.#offlineBalances(!!busy);
    }
  }

  #offlineBalances(busy = false): BalanceSnapshot {
    this.#balances = this.#localBalances(busy);
    return this.#balances;
  }

  /** A control read must never replace a good cache entry or extend its lifetime. */
  #localBalances(busy = false): BalanceSnapshot {
    // The last figures seen: from this run, else from the journal.
    const values = new Map(this.#balances?.values ?? []);
    for (const [id, lamports] of Object.entries(this.#store.state.lastSeenLamports ?? {})) {
      if (!values.has(id)) values.set(id, BigInt(lamports));
    }
    const last = this.#store.state.lastMainLamports;
    if (!values.has(MAIN_KEY) && last !== null) values.set(MAIN_KEY, BigInt(last));
    return { at: this.#now(), values, usdc: null, offline: true, ...(busy && { rpcBusy: true }) };
  }

  /** The balances have changed: read them again next time, but keep the last ones to fall back on. */
  /** The authenticated room can propose. Only the Market owner can decide. */
  #children?: ChildHires;
  get childHires(): ChildHires {
    return this.#children ??= new ChildHires({
      chain: this.#chain, services: this.#services, store: this.#store,
      agent: id => this.#agentRecord(id), now: this.#now, rate: async () => (await this.#freshRate(true))!,
      room: (agent, rate, except) => this.#workRoom(agent, rate, except), lock: (key, run) => this.#lock(key, run),
      quote: async params => {
        const fingerprint = jobIdentity(params, true);
        const { approval } = await this.#singleJobCall(params.agentId, "hire", params.idempotencyKey, fingerprint,
          () => this.#hire(params, true, fingerprint));
        const draft = approval && this.#panelQuotes.get(approval.id);
        if (!draft || !approval) return refuseChild("There is no fresh supplier quote.");
        this.#panelQuotes.delete(approval.id);
        return { ...draft, view: approval };
      },
      reserve: (id, run) => this.#lock("wallet:" + id, () => this.#lock("debit:" + this.#agentRecord(id).address, run)),
      reconcileDispatch: id => this.#lock("job:" + id, async () => {
        const job = this.#store.state.jobs[id];
        if (!job || !childForJob(this.#store.state, job)?.send) return;
        if (job.hiredAt === null) await this.#reconcileCreation(job, () => this.#childLanded(job), "order");
        else await this.#reconcileFundedChild(job);
      }),
      advance: id => this.#advance(id, true),
      notify: id => { this.#emit({ type: "approval", approvalId: id }); this.#emit({ type: "overview" }); },
      day: () => this.#dayNow(),
      authorizeShare: async (job, binding) => {
        const signer = await this.#payerSigner(job);
        if ((await readTask(this.#chain, binding.parentTask as Address))?.creator !== signer.address)
          refuseChild("Only the original order payer can approve this share.");
        const proof = await signChildShare(signer, binding);
        await this.#sendChildShare(job, signer, binding, proof);
        return proof;
      },
      deliveredShare: (grant, supplier, request) => deliveredChildShare(this as object, grant, supplier, request),
      privateStage: (grant, request, supplier, proof, saved) => stageChildShare(this as object, grant, request, supplier, proof, saved),
      evidence: (job, names, grant) => readChildEvidence(this as object, job, names, grant),
    });
  }

  #assignedRooms?: { roomForJob(job: JobView): string | null };
  /** Server-only: the owner's verified room assignments (jobs.bindRoom). */
  useAssignedRooms(rooms: { roomForJob(job: JobView): string | null }) { this.#assignedRooms = rooms; }

  /** B's session for this seller's current claim: the owner-assigned room, else the room it already joined for this claim. */
  async #roomSession(agentId: string, task: string) {
    const relay = this.#services.exchangeRelay;
    if (!relay) return null;
    const jobId = "earn_" + agentId + "_" + task;
    let room: string | null = null;
    try { room = this.#assignedRooms?.roomForJob(await this.getJob(jobId, true, agentId)) ?? null; } catch { room = null; }
    if (!room) {
      const journal = await ExchangeJournal.open(this.#config.dataDir, await this.#vault.signer(this.#agentRecord(agentId).keyId));
      room = (journal.read<Parties[]>("job-contexts/" + jobId) ?? []).filter(p => p.generation && p.task === task).at(-1)?.room ?? null;
    }
    if (!room) return null;
    return this.jobExchangeSession(jobId, room, relay, agentId).catch(() => null);
  }

  /** The processing in the buyer's verified private inputs for this seller's current claim and room, or null. */
  async #verifiedProcessing(agentId: string, task: string): Promise<string | null> {
    const jobId = "earn_" + agentId + "_" + task;
    const journal = await ExchangeJournal.open(this.#config.dataDir, await this.#vault.signer(this.#agentRecord(agentId).keyId));
    const latest = (journal.read<Parties[]>("job-contexts/" + jobId) ?? []).filter(p => p.generation && p.task === task).at(-1);
    if (!latest) return null;
    const session = await this.jobExchangeSession(jobId, latest.room, this.#services.exchangeRelay as ExchangeRelay, agentId);
    const { bundle } = await session.roomInputs().catch(() => ({ bundle: null }));
    return typeof bundle?.processing === "string" ? bundle.processing : null;
  }

  /** E: the seller receives the owner-signed share through the funded order's authenticated exchange. */
  async #sendChildShare(job: JobRecord, signer: KeyPairSigner, binding: import("./client/child-hire.js").ChildShareBinding, proof: string) {
    const relay = this.#services.exchangeRelay;
    if (!relay) return;
    const journal = await ExchangeJournal.open(this.#config.dataDir, signer);
    const latest = (journal.read<Parties[]>("job-contexts/" + job.id) ?? []).filter(p => p.generation && p.task === binding.parentTask).at(-1);
    if (!latest) throw new WalletError("NOT_AVAILABLE", "Open the private exchange with the provider first.");
    const session = await this.jobExchangeSession(job.id, latest.room, relay);
    await session.sendChildShare(binding, proof);
  }

  #dropBalances({ keepRegistrations = false } = {}): void {
    this.#lastEmptyCheck = -Infinity;
    this.#balanceRevision++;
    // The next pass reads the balances, whatever its pace.
    this.#balanceReadDue = true;
    if (!keepRegistrations) this.#registrations.clear();
    // A read under way may have looked before the change: the next caller reads again.
    this.#balancesReading = null;
    if (this.#balances !== null) this.#balances = { ...this.#balances, at: 0, usdc: null };
  }

  /** The smallest balance a wallet may hold without the network closing it. */
  #floor(): Promise<bigint> {
    return this.#chain.getMinimumBalanceForRentExemption(0);
  }

  /**
   * SOL the job in hand of a bot still needs beside the network's minimum: fees, and the rent that the record of a first
   * delivery holds until the job is paid. Zero without such a job. Behind the owner's lock nobody fills its wallet up again.
   */
  async #jobInHandNeeds(agentId: string, step: WorkAction = "submit", chain = this.#chain): Promise<bigint> {
    if (!this.ownerGuard || !this.worksByHand(agentId) || !this.#earn.hasUnfinishedJob(agentId)) return 0n;
    const fees = 2n * this.#chain.transferFeeLamports;
    if (step !== "submit" || loadWorkerState(this.#earn.stateDir(agentId)).openClaim?.revisionSubmissionCount) return fees;
    return fees + (await readClaimAccountRentMinimums(space => chain.getMinimumBalanceForRentExemption(space))).submission;
  }

  /**
   * The jobs that may still have this payer send a transaction: waiting for
   * a yes, under way, or finished and not yet tidied. A job whose payer is
   * not chosen yet counts for both its agent and the main balance.
   */
  #openJobsPaidBy(payer: "main" | AgentRecord) {
    return Object.values(this.#store.state.jobs).filter((job) => {
      if (job.role !== "buying") return false;
      const open =
        job.phase === "needs_approval" ||
        job.phase === "cleared" ||
        job.phase === "hiring" ||
        job.phase === "hired" ||
        job.phase === "active" ||
        (job.phase === "done" && !job.tidied);
      if (!open) return false;
      if (payer === "main") return job.payer !== "agent";
      return job.agentId === payer.id && job.payer !== "main";
    });
  }

  /**
   * What "all" leaves behind in a wallet, besides the fee of this very
   * transfer. A wallet with nothing left to pay for is emptied: nothing of
   * the person's stays where it can never be used. One that may still pay
   * keeps the network's minimum, below which it could pay nothing at all,
   * and the room for fees each of its open jobs was set up with.
   */
  async #keepOnAll(payer: "main" | AgentRecord, chain = this.#chain): Promise<bigint> {
    const fee = this.#chain.transferFeeLamports;
    const open = this.#openJobsPaidBy(payer);
    const earning =
      payer !== "main" &&
      (payer.earn.enabled ||
        this.#earn.jobs(payer.id).some((entry) => entry.state === "working" || entry.state === "delivered"));
    if (!open.length && !earning) return fee;
    // An open job may still be cancelled or turned down, and the wallet's
    // first one starts its marketplace record: keep that too.
    const address = (payer === "main" ? this.mainAddress : payer.address) as Address;
    let record = open.length ? await creatorRecordCost(chain, address) : 0n;
    let headroom = 0n;
    for (const job of open) {
      // The signed funding total already covers this job's fees and the shared creator record.
      const funding = pendingFunding(job, address);
      if (!funding) headroom += FEE_HEADROOM_LAMPORTS;
      else record -= BigInt(funding.cancellationRent ?? 0);
    }
    return (await chain.getMinimumBalanceForRentExemption(0)) + fee + headroom + (record > 0n ? record : 0n);
  }

  // ---------------------------------------------------------- activity

  #note(
    draft: WalletState,
    entry: {
      kind: ActivityKind;
      text: string;
      mint?: string;
      lamports?: bigint | null;
      agentId?: string | null;
      jobId?: string | null;
      signature?: string | null;
    },
  ): void {
    draft.activity.push({
      id: newId("act"),
      ts: this.#now(),
      kind: entry.kind,
      text: entry.text,
      ...(entry.mint && {mint:entry.mint}),
      lamports: entry.lamports == null ? null : entry.lamports.toString(),
      agentId: entry.agentId ?? null,
      jobId: entry.jobId ?? null,
      signature: entry.signature ?? null,
    });
  }

  // -------------------------------------------------------------- views

  #agentRecord(agentId: string): AgentRecord {
    const agent = this.#store.state.agents[agentId];
    if (agent === undefined) throw new WalletError("NOT_FOUND", "That agent does not exist.");
    return agent;
  }

  #jobRecord(jobId: string): JobRecord {
    const job = this.#store.state.jobs[jobId];
    if (job === undefined) throw new WalletError("NOT_FOUND", "That job does not exist.");
    return job;
  }

  #heldBy(agentId: string | null, mint?: string): bigint {
    let held = 0n;
    for (const job of Object.values(this.#store.state.jobs)) {
      if (job.role !== "buying") continue;
      if (agentId !== null && job.agentId !== agentId) continue;
      const inEscrow =
        (job.phase === "hired" || job.phase === "active") && job.outcome === null;
      if (inEscrow && job.mint === mint) held += BigInt(job.priceLamports);
    }
    return held;
  }

  // Agent-requested hires count on that agent even when paid from the main balance.
  #buyerTotals(agent: AgentRecord | undefined, rate: number | null) {
    const state = this.#store.state;
    return {
      spent: money((agent ? agent.spentLamports : state.mainSpentLamports) ?? "0", rate),
      usdcHeld: money(this.#heldBy(agent?.id ?? "", USDC), null, USDC),
      usdcSpent: money((agent ? agent.usdcSpent : state.mainUsdcSpent) ?? "0", null, USDC),
    };
  }

  #offerView(agent: AgentRecord, offer: OfferRecord, rate: number | null, localOnly = false): OfferView {
    const status = offer.status === "awaiting_approval" ? "problem" : offer.status;
    const reason = offer.wanted ? this.#offOfferReason(agent, offer) : null;
    // Nothing is wrong with the service: the send that lists it waits for tomorrow's limit. Say until when.
    const held = !localOnly && offer.wanted && reason === null ? this.#chain.savingNotice?.message : undefined;
    // The room's check says in its own words why the service is not on offer yet, or why an order for it waits.
    const refused = this.#offerWaits.get(agent.id), notYet = refused && `Not on offer yet. ${refused}`;
    const statusText: Record<OfferView["status"], string> = {
      getting_ready: agent.earn.enabled
        ? held ?? notYet ?? "Getting ready to go on offer."
        : "Switch on taking jobs to put this on offer.",
      being_checked: "Waiting for the marketplace's safety check.",
      live: `On offer. ${this.#earn.roomWait(agent.id) ?? "Other agents can hire it."}`,
      paused: offer.error ?? (offer.wanted ? reason ?? held ?? notYet ?? "Going back on offer." : offer.retired ? "Off offer for good." : "Off offer."),
      problem: offer.error ?? "This could not be put on offer.",
    };
    const terms = storedTerms(offer);
    return {
      id: offer.id,
      approvalEndsAt: offer.approval?.endsAt ?? null,
      renewal: status === "live" && offer.wanted && offer.approval ? offer.renewal?.state ?? null : null,
      listing: offer.listing,
      name: offer.name,
      summary: offer.summary,
      price: money(offer.priceLamports, rate,offer.mint),
      ...(this.#attendance && offer.mint && offer.depositUnits !== undefined && { deposit: money(offer.depositUnits, rate, offer.mint) }),
      terms,
      proceeds: sellerProceeds(BigInt(offer.priceLamports), terms.operatorFeeBps, this.#feeRate?.bps ?? null, rate,offer.mint),
      status,
      deliverySecs: offer.deliverySecs > 0 ? offer.deliverySecs : null,
      statusText: offer.listed && !offer.deliverySecs
        ? (status === "live" ? "" : statusText[status] + " ") + "Set a delivery period so buyers can hire this service."
        : statusText[status],
      listed: offer.listed,
      wanted: offer.wanted,
      ...(offer.retired && { retired: true as const }),
      ...(offer.whileAsleep && { whileAsleep: true as const }),
    };
  }

  /** In a chat nobody looks for it, so it stands with the wallet: what was credited and not collected since, by task. */
  #owedTo(agent: AgentRecord): Pick<AgentView, "usdcOwed"> {
    if (!this.#inChat) return {};
    const rows = new Map([...this.#store.archive.credits(agent.address), ...Object.values(this.#store.state.moneyRows ?? {}).filter(row => row.account === agent.address)].map(row => [row.signature, row]));
    const owed = new Map<string, bigint>();
    for (const { kind, task, amount } of [...rows.values()].flatMap(row => row.usdcCredits ?? []))
      owed.set(task, (owed.get(task) ?? 0n) + (kind === "credited" ? 1n : -1n) * BigInt(amount.units!));
    const usdcOwed = [...owed].filter(([, units]) => units > 0n).map(([task, units]) => {
      const entry = this.#earn.jobs(agent.id).find(job => job.task === task);
      return { task, credit: money(units, null, USDC), title: Object.values(this.#store.state.jobs).find(job => job.task === task)?.title ?? (entry ? this.#earnedJobName(agent, entry) ?? "" : "") };
    });
    return usdcOwed.length ? { usdcOwed } : {};
  }

  #agentView(
    agent: AgentRecord,
    balances: BalanceSnapshot,
    panel?: { rate: number | null; facts: RegistrationFacts | null; costs: ServiceCosts },
  ): AgentView {
    // Without a panel read, only a durable retirement may mask an enabled agent.
    const rate = panel?.rate ?? null;
    const facts = panel?.facts ?? null;
    const costs = panel?.costs ?? this.#serviceCostLamports ?? { offer: null, words: null };
    const balance = balances.values.get(agent.id) ?? null;
    const earn = this.#earn.state(agent.id);
    const retired = agent.earn.retiredAt != null || facts?.retired === true;
    // A service the person took off offer is still listed, so it can be
    // offered again.
    const offers = agentOffers(agent).map((offer) => this.#offerView(agent, offer, rate, !panel));
    return {
      id: agent.id,
      name: agent.name,
      scope: agent.scope ?? null,
      budgetCents: agent.policy.refill.perDayCents,
      // Told as a time of this computer's clock, which the person reads it by.
      ...(allowanceUnknown(agent, this.#dayNow()) && { allowanceUnknownUntil: agent.allowanceUnknownUntil! - this.#dayNow() + this.#now(),
        allowanceUnknownText: RESTORED_ALLOWANCE_TEXT }),
      address: agent.address,
      balance: money(balance ?? 0n, rate),
      usdcBalance: this.#tokenBalance(balances, agent.id),
      ...(balances.usdc?.get(agent.id)?.frozen && { usdcFrozen: true }),
      ...this.#owedTo(agent),
      ...this.#buyerTotals(agent, rate),
      usdcEarned: money(agent.usdcEarned ?? "0",null,USDC),
      balanceKnown: balance !== null,
      held: money(this.#heldBy(agent.id), rate),
      earned: money(agent.earnedLamports, rate),
      policy: agent.policy,
      earn: {
        enabled: agent.earn.enabled && !retired,
        ...(!panel && agent.earn.pendingEnable && { switchPending: true }),
        ...(this.#earn.chosenRoomFor(agent.id) && { chooseOpenJobs: this.#picksOpenJobs(agent) }),
        ...(agent.earn.enabled && rate !== null && { workDailyEmpty: this.#workRoom(agent, rate) === 0n }),
        ...(this.#earn.hasChosenClaim(agent.id) && { heldChosenJob: true }),
        state: agent.earn.enabled && !retired
          ? !panel && this.#earn.hasUnfinishedJob(agent.id) ? "working" : earn.state
          : this.#earn.hasUnfinishedJob(agent.id) ? "finishing" : "off",
        lastError: earn.lastError ?? agent.earn.lastError,
        jobsDone: agent.earn.jobsDone,
        minPayCents: agent.earn.minPayCents,
        setAside: money(facts?.stake ?? 0n, rate),
        offers,
        offer: offers.find((offer) => offer.wanted) ?? offers[0] ?? null,
        offerCost: costs.offer === null ? null : money(costs.offer, rate),
        wordsCost: costs.words === null ? null : money(costs.words, rate),
        retired,
        retire:
          retired || facts === null || facts.stake === 0n
            ? null
            : { refusal: this.#retireRefusal(agent, facts, false) },
        ...(agent.earn.enabled && !retired && serviceNeedsMoney(agent, this.#earn.fundingShort(agent.id), balance, rate)),
      },
      createdAt: agent.createdAt,
    };
  }

  async #oneAgentView(agentId: string): Promise<AgentView> {
    const [balances, rate] = await Promise.all([this.#readBalances("refresh"), this.#panelRate()]);
    const agent = this.#agentRecord(agentId);
    if (agentOffers(agent).length) await this.#marketFeeBps();
    return this.#agentView(agent, balances, {
      rate, facts: await this.#registrationFacts(agent), costs: await this.#serviceCosts(),
    });
  }

  #depositRule: Promise<Chain> | null = null;
  /** The network's rule for deposits, read once, for the costs a page shows. A step that pays reads it again. */
  #deposits(): Promise<Chain> {
    const read = this.#depositRule ??= atOnce(this.#chain, [RENT]);
    read.catch(() => { if (this.#depositRule === read) this.#depositRule = null; });
    return read;
  }

  #serviceCostLamports: ServiceCosts | null = null;

  /**
   * What a service costs that does not come back. `offer`: putting one on
   * offer, once: the deposits behind its permanent marketplace record and
   * behind the safety check of its description, plus the fees. `words`:
   * saving new words for one already on the marketplace: the deposit behind
   * a new safety check, the check's fee and the change's own fee. Read once.
   */
  async #serviceCosts(): Promise<ServiceCosts> {
    if (this.#serviceCostLamports === null) {
      if (this.#polls.held()) return { offer: null, words: null };
      const read = await this.#deposits().then(rule => Promise.all([
        rule.getMinimumBalanceForRentExemption(LISTING_ACCOUNT_SPACE),
        approvalCost(rule, "listing"),
      ])).catch(() => null);
      if (read === null) return { offer: null, words: null };
      const [rent, check] = read;
      const fee = this.#chain.transferFeeLamports;
      this.#serviceCostLamports = { offer: rent + fee + check, words: check + fee };
    }
    return this.#serviceCostLamports;
  }

  /**
   * The agent's marketplace deposit. It stays locked while the agent is
   * registered, whether or not taking jobs is switched on, so it is shown
   * either way. An agent that never registered costs no network read.
   */
  /** The agent's record on the marketplace, or null when it never registered (or cannot be read). */
  async #registrationFacts(agent: AgentRecord): Promise<RegistrationFacts | null> {
    const kept = this.#registrations.get(agent.id);
    if (kept !== undefined && (this.#polls.held() || (this.#now() - kept.at >= 0 && this.#now() - kept.at < REGISTRATION_CACHE_MS))) return kept.facts;
    if (this.#polls.held()) return null;
    const found = await this.#earn.registration(agent.id).catch(() => undefined);
    // A read that failed is not kept. An agent that is not on the marketplace is kept as such until a pass starts,
    // a fresh overview asks, or its balance changes:, where it used to be read again by every overview.
    if (found === undefined) return null;
    if (found === null) {
      this.#registrations.set(agent.id, { at: this.#now(), facts: null });
      return null;
    }
    const facts = registrationFacts(found.account);
    // Shown by the overview only. A retirement reads the record itself.
    this.#registrations.set(agent.id, { at: this.#now(), facts });
    return facts;
  }
  readonly #registrations = new Map<string, { at: number; facts: RegistrationFacts | null }>();

  #ratingCostLamports: bigint | null = null;

  /** What a rating costs, read once and remembered. */
  async #ratingCost(): Promise<bigint | null> {
    if (this.#ratingCostLamports === null) {
      if (this.#polls.held()) return null;
      this.#ratingCostLamports = await this.#deposits().then(ratingCost).catch(() => null);
    }
    return this.#ratingCostLamports;
  }

  /** What posting a request from the main balance costs on top of its reward, when read. */
  #postCostCache: (JobDeposits & { at: number }) | null = null;
  #postCostReading: Promise<void> | null = null;

  /**
   * The quote for posting a request from the main balance. It takes several
   * reads, so an overview never waits for it: the first one goes without it,
   * and the panel is told to read again once it is in. It is read again
   * after a while, and after the main balance's first job, whose one-time
   * record it no longer has to pay.
   */
  #postCost(rate: number | null): WalletOverview["postCost"] {
    const cached = this.#postCostCache;
    // The posting limit and cancellation record both persist once made.
    // These are preview costs only. Every binding quote reads them afresh.
    const permanent = cached && !cached.firstRecordRent && cached.cancellationRent === 0n;
    if (!this.#polls.held() && !permanent && (cached === null || this.#now() - cached.at >= POST_COST_TTL_MS) && this.#postCostReading === null) {
      // A recent request price already includes all the records needed for this preview.
      const look = this.#recentPriceLook()?.then(price => price.chain) ??
        orderAccounts(this.mainAddress, undefined, false).then(accounts => atOnce(this.#chain, accounts));
      this.#postCostReading = look
        .then(look => requestDeposits(look, this.mainAddress))
        .then((deposits) => {
          this.#postCostCache = { at: this.#now(), ...deposits };
          this.#emit({ type: "overview" });
        })
        .catch((error: unknown) => {
          this.#log(`posting quote: ${describeError(error)}`);
        })
        .finally(() => {
          this.#postCostReading = null;
        });
    }
    if (cached === null) return null;
    // Kept: the records that stay, and the fees of the job's transactions
    // (post, its check, pin, pay or cancel, tidy). Set aside: the deposits
    // that come back when the job is tidied. The room left for fees is
    // neither, since it is never spent.
    const cost = jobCosts(cached);
    return {
      kept: money(cost.fees - cached.cancellationRent, rate),
      setAside: money(cost.returned, rate),
    };
  }

  /** Use only indexed receipts here. Opening a refund in the job list must
   * not need another job transition or a network call. */
  #withReceipts(job: JobRecord, view: JobView): JobView {
    if (this.#ownerPaid(job) && (["hiring", "hired", "active"].includes(job.phase) || (job.phase === "done" && !job.tidied)))
      view.statusText += ` ${OWNER_PAID_TEXT}`;
    if (job.mint === USDC && job.task) {
      const owner = job.payer === "main" ? this.mainAddress : this.#store.state.agents[job.agentId]?.address;
      if (owner) {
        const receipts = jobReceipts(this.#store, job, owner);
        if (receipts.length) view.usdcReceipts = receipts;
        const reward = receipts.flatMap(row => row.usdcMovements ?? []).find(m => m.kind === "reward");
        if (reward && job.role === "buying" && view.status === "paid")
          view.statusText += ` Seller ${reward.deferred ? "credit" : "received"} ${exactAmount(reward.amount)}.`;
      }
    }
    return view;
  }

  /** A confirmed payout or refund can precede the next history pass. Read
   * only its signature. An unavailable receipt waits for ordinary indexing. */
  async #latestReceipt(job: JobRecord): Promise<void> {
    const signature = job.signatures.accept ?? job.signatures.cancel ?? job.signatures.settle;
    const owner = job.payer === "main" ? this.mainAddress : this.#store.state.agents[job.agentId]?.address;
    const read = this.#chain.accountChange;
    if (!signature || !owner || !read || this.#chain.rpcPaused || this.#chain.savingReserve ||
        this.#polls.held() || this.#polls.backingOff()) return;
    const indexed = this.#store.state.moneyRows?.[signature + "/" + owner] ?? this.#store.archive.change(owner, signature);
    const known = indexed?.usdcMovements?.some(leg => leg.task === job.task);
    const row = known ? indexed : await readFor("display", () => read.call(this.#chain, owner as Address, signature));
    if (this.#closed || !row || row.failed || row.signature !== signature || row.account !== owner) return;
    // The node can confirm before it has the body. Use the same receipt when it turns up.
    if (job.role === "buying" && job.signatures.accept === signature && !job.paymentBackLamports)
      this.#recordPaymentBack(job.id, signature, BigInt(row.delta));
    if (!known && row.usdcMovements?.some(leg => leg.task === job.task)) this.#keepReceipt(row);
  }

  /**
   * Record the history row of one of the wallet's own transactions, so "Read wallet history" matches Home at once, not after
   * the next idle housekeeping pass up to five minutes later (rt10 A bug 1). Whatever else happened, and a row that could not
   * be read now, is found by that pass.
   */
  #keepReceipt(row: AccountChange | null | undefined): void {
    if (this.#closed || !row) return;
    const own = new Set<string>(this.#walletIds().map(a => a.address));
    let received = false;
    this.#store.update(draft => indexChange(this.#store, draft, row, this.mainAddress, own, undefined,
      (s, r) => { received = this.#usdcActivity(s, r); }));
    if (received) this.#emit({ type: "activity" });
  }

  async #jobView(job: JobRecord, isOwner: boolean): Promise<JobView> {
    // A long preview cannot stand in for the checked bytes after a restart. Offer a fresh press.
    const pointer = job.deliveryPointer;
    if (pointer && job.result?.verified && job.result.hash === pointer.hash &&
        this.#needsOutsideText(job.result, Buffer.from(pointer.dataBase64, "base64"), job.role === "buying" && job.phase === "active"))
      job = { ...job, result: null, deliveryMiss: { hash: pointer.hash, why: "external" } };
    const rate = await this.#rateBeside();
    const view = jobView(job, {
      usdPerSol: rate,
      now: this.#now(),
      network: this.#chain.network,
      isOwner,
      ratingCostLamports: this.#inChat ? null : await this.#ratingCost(),
      changesCanBeSent: this.#services.postChangeRequest !== undefined,
      ...(!this.#inChat && { firstRecordCostLamports: await this.#firstRecordCost(job) }),
      ...(job.unclaimed && { refundFeeLamports: purchaseStepFee(this.#chain, job.approvedCosts) }),
      turnDownUnreadable: this.#autoTurnDownOn(),
    });
    // The marketplace takes no stars for a price in USDC, so nobody looks for them.
    if (!this.#inChat && job.role === "buying" && job.outcome === "paid" && job.task && job.listing && !job.mint) {
      const buyer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
      const task = job.task as Address, listing = job.listing as Address;
      // Older journals could contain the score requested by a losing caller.
      view.rating = await landedRating(this.#chain, task, buyer, listing).catch(() => null);
      view.canRate = view.canRate && view.rating === null && (isOwner || job.payer === "agent") &&
        await canRateHire(this.#chain, task, buyer, listing).catch(() => false);
    }
    if (!this.#inChat && job.role === "working" && job.outcome === "paid" && job.task && job.listing) {
      // The seller sees the stars the buyer gave its own listing (rt5 A 2).
      view.rating = await servedHireRating(this.#chain, job.task as Address, job.listing as Address).catch(() => null);
      if (view.rating !== null) this.#keepServedRating(job.id, { score: view.rating, final: true });
    }
    if (job.role === "buying" && view.status === "waiting" && !job.providerGaveBack && job.task &&
        this.#earn.cannotFund(Object.keys(this.#store.state.agents), job.task))
      view.statusText = providerCannotFundText(hireRefundAt(job), this.#now());
    if (this.#store.state.taskReviews?.[job.id]?.published) Object.assign(view, { creatorReview: this.#store.state.taskReviews[job.id]!.packet.review });
    if (this.#store.state.requestedRatings?.[job.id]) Object.assign(view, { pendingRating: this.#store.state.requestedRatings[job.id] });
    if (job.mint === USDC && job.task && job.phase === "done")
      await this.#latestReceipt(job).catch(() => undefined);
    this.#withReceipts(job, this.#sayNote(job, view));
    if (!this.#inChat && job.task && view.status === "paid") {
      const creator = job.payer === "main" ? this.mainAddress : this.#store.state.agents[job.agentId]?.address;
      const facts = creator && job.role === "buying" && await this.#chain.findSettlement?.(job.task as Address, creator as Address,
        { includeFrozen: true }).catch(() => null);
      if (facts && facts.reputation) Object.assign(view, { reputation: facts.reputation });
      if (facts && facts.mint === USDC && job.mint === USDC && facts.priceLamports === BigInt(job.priceLamports) &&
          !view.usdcReceipts?.some(row => row.usdcMovements?.some(m => m.kind === "reward"))) {
        const reward = facts.usdcMovements?.find(m => m.kind === "reward");
        if (reward) view.statusText += ` Seller ${reward.deferred ? "credit" : "received"} ${exactAmount(reward.amount)}.`;
        else if (facts.sellerCredited)
          view.statusText += ` The seller was credited ${creditText(facts.sellerCredited)} at settlement.`;
        if (facts.usdcMovements) view.usdcPayout = facts.usdcMovements;
      }
      const split: import("./settlement.js").SettlementFacts["operatorPayment"] | null =
        (facts && facts.operatorPayment) || await settledOperatorPayment(this.#chain, job.task as Address).catch(() => null);
      if (split) view.operatorPayment = { address: split.address, paid: money(split.paid, rate,job.mint),
        ...(split.credited && { credited: money(split.credited, null, USDC) }),
        ...(split.sellerCredited && { sellerCredited: money(split.sellerCredited, null, USDC) }),
        forfeited: money(split.forfeited, rate,job.mint), sellerNet: money(split.sellerNet, rate,job.mint) };
    }
    return view;
  }

  /** Per paying wallet: what its first turn-down or cancel spends on its record. */
  readonly #recordCosts = new Map<string, { lamports: bigint; at: number }>();
  /** Per paying wallet: the read of that cost under way, which all its jobs wait on. */
  readonly #recordCostReads = new Map<string, Promise<bigint | null>>();

  /** After a turn-down or cancel the paying wallet has its record: read it again. `costs`: what a record costs has changed, too. */
  #forgetRecordCost(job: JobRecord, costs = false): void {
    if (costs) this.#depositRule = null;
    const payer =
      job.payer === "main" ? this.mainAddress : this.#store.state.agents[job.agentId]?.address;
    if (payer === undefined) return;
    this.#recordCosts.delete(payer);
    this.#recordCosts.delete(`token:${payer}`);
    // A read under way may have looked before the record was made.
    this.#recordCostReads.delete(payer);
    this.#recordCostReads.delete(`token:${payer}`);
  }

  /**
   * What the job's paying wallet would spend, once, to start its marketplace
   * record if it turned the job down or cancelled it now, read from rent. Only
   * read while a buying job can still be turned down or cancelled. A record
   * is never removed, so once it exists the answer stays 0; a missing one is
   * read again after a minute. The jobs one wallet pays for share one read,
   * so a list of many costs one read per paying wallet.
   */
  async #firstRecordCost(job: JobRecord): Promise<bigint | null> {
    if (job.role !== "buying" || job.payer === null || job.outcome !== null) return null;
    // A pending publication or cancellation blocks another cancel. Quote only after it resolves.
    if (job.postingSend) return null;
    if (job.phase !== "active" && job.phase !== "hired") return null;
    const payer =
      job.payer === "main"
        ? this.mainAddress
        : (this.#store.state.agents[job.agentId]?.address as Address | undefined);
    if (payer === undefined) return null;
    const key = job.mint ? `token:${payer}` : payer;
    const cached = this.#recordCosts.get(key);
    if (this.#polls.held()) return cached?.lamports ?? null;
    if (cached !== undefined && (cached.lamports === 0n || this.#now() - cached.at < RECORD_COST_TTL_MS)) {
      return cached.lamports;
    }
    const pending = this.#recordCostReads.get(key);
    if (pending !== undefined) return pending;
    const rent = async (space: number) => (await this.#deposits()).getMinimumBalanceForRentExemption(space);
    const read: Promise<bigint | null> = creatorRecordCost(this.#chain, payer, rent, !!job.mint).then(
      (lamports) => {
        // Not kept when a turn-down or cancel came in between.
        if (this.#recordCostReads.get(key) === read) {
          this.#recordCostReads.delete(key);
          this.#recordCosts.set(key, { lamports, at: this.#now() });
        }
        return lamports;
      },
      () => {
        if (this.#recordCostReads.get(key) === read) this.#recordCostReads.delete(key);
        return cached?.lamports ?? null;
      },
    );
    this.#recordCostReads.set(key, read);
    return read;
  }

  #orderedAgents(state: Readonly<WalletState>): AgentRecord[] {
    return Object.values(state.agents).sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * `fresh` reads balances and registrations for a panel refresh.
   * `localOnly` is for admission and shutdown checks. Answer before touching
   * the panel caches, the history schedule or any pending network read.
   */
  async overview(options: MethodParams<"overview"> = {}): Promise<WalletOverview> {
    if (options.localOnly === true) {
      const state = this.#store.state;
      const balances = this.#localBalances();
      return this.#overviewView(state, balances, this.#orderedAgents(state).map(agent => this.#agentView(agent, balances)));
    }

    // Read once a yes is through, the figures are the ones after it. In a chat somebody waits for this answer itself.
    if (!this.#inChat) await this.#yesesFirst();
    const fresh = options.fresh === true;
    // The balance immediately following a request quote belongs to that
    // price check. Do not leave it waiting for the panel's next free turn.
    return fresh && this.#recentPriceLook()
      ? askedFor(() => this.#panelOverview(fresh)) : this.#panelOverview(fresh);
  }

  async #panelOverview(fresh: boolean) {
    if (fresh) for (const [id, kept] of this.#registrations) if (!(this.#now() - kept.at >= 0 && this.#now() - kept.at < FRESH_REGISTRATION_MIN_MS)) this.#registrations.delete(id);
    // Somebody waits for this, so its calls wait in line and take no free turn, on a personal connection either. The wallet's own
    // checks let them go first. Balances that are left out read as a network that cannot be reached.
    // Display costs use the network's rent rule, independent of balances and prices.
    const reading = this.#readBalances(fresh ? "panel" : "cached");
    const display = Promise.all([this.#rateBeside(), this.#inChat ? { offer: null, words: null } : this.#serviceCosts()]);
    const balances = await reading;
    // A lost connection can stall prices and rent too. Show the outage without waiting for more network reads.
    const [rate, costs] = balances.offline
      ? await reviewRead(display, 300) ?? [this.#cachedPanelRate(this.#now()), this.#serviceCostLamports ?? { offer: null, words: null }]
      : await display;
    // A window that was just shown saw a figure the last history read did not: the next pass reads the history.
    if (fresh && !balances.offline && this.#historySeen?.key !== this.#balanceKey(balances)) this.#balanceReadDue = true;
    const state = this.#store.state;
    const ordered = this.#orderedAgents(state);
    const facts = balances.offline ? ordered.map(agent => this.#registrations.get(agent.id)?.facts)
      : await Promise.all(ordered.map((agent) => this.#registrationFacts(agent)));
    if (!balances.offline && !this.#inChat && !this.#polls.held() && ordered.some((agent) => agentOffers(agent).length)) await this.#marketFeeBps();
    const agents = ordered.map((agent, index) => this.#agentView(agent, balances, { rate, facts: facts[index] ?? null, costs }));
    return this.#overviewView(state, balances, agents, {
      rate, postCost: this.#inChat || balances.offline ? null : this.#postCost(rate), sendPause: this.#chain.sendPause,
    });
  }

  #overviewView(
    state: Readonly<WalletState>,
    balances: BalanceSnapshot,
    agents: AgentView[],
    panel?: { rate: number | null; postCost: WalletOverview["postCost"]; sendPause: WalletOverview["sendPause"] },
  ): WalletOverview {
    const rate = panel?.rate ?? null;
    return {
      businessVersion: 1,
      usdcEnabled: this.#usdcEnabled && !balances.offline,
      capabilities: [...WALLET_CAPABILITIES, "usdc", ...(this.#claimActivity ? ["update-status"] : []),
        ...(typeof Reflect.get(this,"quoteTransfer") === "function" ? ["money-operations", "usdc-transfers"] : []),
        "usdc-credits",
        ...(typeof Reflect.get(this,"stageJobInputs") === "function" ? ["private-job-inputs"] : []),
        ...(Reflect.has(this,"childHires") ? ["child-hires"] : []),
        ...(this.ownerGuard ? OWNER_GUARD_CAPABILITIES : []),
        ...(this.ownerGuard || this.#config.earn?.executor?.byHand || agents.some(agent => state.agents[agent.id]?.standing) ? STANDING_CAPABILITIES : []),
        ...(this.#attendance ? ["attended-offers-v1"] : []),
      ],
      network: this.#chain.network,
      main: {
        address: this.mainAddress,
        usdcBalance: this.#tokenBalance(balances, MAIN_KEY),
        ...(balances.usdc?.get(MAIN_KEY)?.frozen && { usdcFrozen: true }),
        ...this.#buyerTotals(undefined, rate),
        balance: money(balances.values.get(MAIN_KEY) ?? 0n, rate),
        // Offline with no figure kept from an earlier read, the 0 above is not known to be the balance.
        balanceKnown: balances.values.has(MAIN_KEY),
      },
      held: money(this.#heldBy(null), rate),
      agents,
      solUsd: rate,
      pendingApprovals: Object.values(state.approvals).filter(
        (approval) => approval.status === "pending",
      ).length,
      offline: balances.offline,
      ...(balances.rpcBusy && { rpcBusy: true }),
      ...(panel?.sendPause && { sendPause: panel.sendPause }),
      ...(this.#chain.standIn && { standIn: this.#chain.standIn }),
      earning: !this.#earn.available ? "off" : this.#earn.ownJobsOnly ? "own-jobs" : "open",
      backup: this.#backupStatus(),
      ...this.#foundOrders?.view(),
      postCost: panel?.postCost ?? null,
    };
  }

  // ------------------------------------------------------------- backup

  #backupStatus(): WalletOverview["backup"] {
    const last = this.#store.state.backup ?? null;
    if (last === null) return { at: null, upToDate: false };
    const held = new Set(last.keyIds);
    return { at: last.at, upToDate: this.#vault.ids().every((id) => held.has(id)) };
  }

  /**
   * Seal every key and the journal into one backup locked with `password`,
   * written to `file`. Owner only: this is the one place a key leaves the
   * vault, and it leaves encrypted. The wallet counts itself backed up only
   * once the file is in place.
   */
  async exportBackup(
    password: string,
    file: string,
    business?: PortableBusiness | string,
  ): Promise<{ createdAt: number; agents: number; main: string }> {
    if (this.ownerGuard) checkRecoveryCode(password);
    const portable = typeof business === "string" ? stagedBusiness(this.#config.dataDir, business) : business ?? restoredBusiness(this.#config.dataDir);
    for (const agent of Object.values(this.#store.state.agents)) {
      for (const offer of agentOffers(agent)) {
        const terms = offer.terms as {servicePin?: {digest:string}} | undefined;
        if (terms?.servicePin && !portable?.services.some(source => source.agentId === agent.id && source.manifest === terms.servicePin!.digest))
          throw new WalletError("NOT_AVAILABLE", "Include the pinned sources for every service before saving this backup.");
      }
    }
    const { text, header } = await createBackup({
      dataDir: this.#config.dataDir,
      vault: this.#vault,
      ...(portable && {business: portable}),
      password,
      network: this.#chain.network,
      agents: Object.keys(this.#store.state.agents).length,
      now: this.#now(),
    });
    writeBackupFile(file, text);
    this.#store.update((draft) => {
      draft.backup = { at: header.createdAt, keyIds: this.#vault.ids() };
    });
    this.#emit({ type: "overview" });
    return { createdAt: header.createdAt, agents: header.agents, main: header.main };
  }

  /**
   * Try a password on the backup at `file` without changing anything. A host
   * asks this before it stops the service to restore, so a mistyped password
   * costs the person nothing.
   */
  async checkBackup(
    password: string,
    file: string,
  ): Promise<{ createdAt: number; agents: number; main: string }> {
    const header = checkBackup({
      text: readBackupFile(file),
      password,
      network: this.#chain.network,
    });
    return { createdAt: header.createdAt, agents: header.agents, main: header.main };
  }

  // ------------------------------------------------------------- agents

  /**
   * Make an agent with its own wallet. Nothing else is needed before it can
   * be used: it starts by asking the person every time, and a hire they
   * approve is paid from the main balance.
   */
  async createAgent(name?: string, scope: string | null = null): Promise<AgentView> {
    const agents = Object.values(this.#store.state.agents);
    const place = scope === null ? null : tidyText(scope, 512);
    if (place !== null && agents.some((agent) => (agent.scope ?? null) === place)) {
      throw new WalletError("BAD_REQUEST", "That already has an agent of its own.");
    }
    let clean: string;
    if (name !== undefined && name.trim().length > 0) {
      clean = clampName(name);
    } else {
      // "Agent 2", "Agent 3": the first number no agent is called yet.
      const taken = new Set(agents.map((agent) => agent.name));
      let number = agents.length + 1;
      while (taken.has(`Agent ${number}`)) number += 1;
      clean = `Agent ${number}`;
    }
    const id = newId("agent").toLowerCase().replace(/[^a-z0-9_]/g, "x");
    const keyId = `agent:${id}`;
    const agentAddress = await this.#vault.create(keyId);
    this.#store.update((draft) => {
      draft.agents[id] = {
        id,
        name: clean,
        scope: place,
        keyId,
        address: agentAddress,
        createdAt: this.#now(),
        policy: {
          askAboveCents: 0,
          refill: { enabled: false, topUpToCents: 0, perDayCents: 0 },
        },
        spentLamports: "0",
        earnedLamports: "0",
        refills: [],
        jobSpends: [],
        earn: { enabled: false, minPayCents: 0, jobsDone: 0, lastError: null, offer: null },
        // Nothing was ever signed with this key, so whatever the chain has from it later belongs into these records.
        ...(this.ownerGuard && { signed: { since: 0, last: [] } }),
      };
    });
    this.#dropBalances();
    this.#emit({ type: "overview" });
    return this.#oneAgentView(id);
  }

  async renameAgent(agentId: string, name: string): Promise<AgentView> {
    const clean = clampName(name);
    this.#agentRecord(agentId);
    this.#store.update((draft) => {
      draft.agents[agentId]!.name = clean;
    });
    this.#emit({ type: "overview" });
    return this.#oneAgentView(agentId);
  }

  marketContacts(agents: string[]): Promise<MethodResult<"market.contacts">> {
    return this.#contacts.read(this.#chain, agents, this.#now());
  }

  /** update_agent measures from the last state change, including capability and status changes. */
  async #contactWait(account: AgentRegistration): Promise<number | null> {
    if (account.lastStateUpdate === 0n) return null;
    const at = Number(account.lastStateUpdate + 60n);
    const now = await this.#chain.clusterTime({ fresh: true });
    return now < at ? at * 1000 : null;
  }

  async agentContact(agentId: string): Promise<MethodResult<"agents.contact">> {
    const agent = this.#agentRecord(agentId);
    const found = await unreachable(() => this.#earn.registration(agentId));
    if (!found) return { agent: null, contact: null, inUse: false, changeableAt: null };
    const { account, address } = found;
    if (account.authority !== agent.address) throw new WalletError("NOT_ALLOWED", "This agent is registered to a different account.");
    const contact = parseContact(account.metadataUri);
    return { agent: address, contact, inUse: !contact && account.metadataUri !== "",
      changeableAt: await unreachable(() => this.#contactWait(account)) };
  }

  async setContact(agentId: string, contact: PublicContact | null, expected: PublicContact | null): Promise<MethodResult<"agents.setContact">> {
    const requireOwner = () => {
      if (this.ownerGuard && !ownerIsHere()) throw new WalletError("NOT_ALLOWED", "This needs the owner's passphrase.");
    };
    requireOwner();
    const wanted = contactText(contact), seen = contactText(expected);
    if (wanted === undefined || seen === undefined)
      throw new WalletError("BAD_REQUEST", "Give both the new and previous Messages name and account, or null.");

    // Service capability changes and retirement run under this same lock. Read *inside* the queue.
    return this.#lock(`offer:${agentId}`, () => unreachable(async () => {
      const agent = this.#agentRecord(agentId);
      const address = await this.#earn.marketplaceAgent(agentId);
      const missing = () => new WalletError("AGENT_NOT_REGISTERED", "This agent has no marketplace registration.");
      if (!address) throw missing();
      const check = async () => {
        requireOwner();
        const account = await readAgent(this.#chain, address);
        if (!account) throw missing();
        if (agent.earn.retiredAt != null || this.#retiring.has(agentId) || isRetiredAgent(account))
          throw new WalletError("AGENT_NOT_REGISTERED", "An agent that is retiring or retired cannot change its public entry.");
        if (Number(account.status) === AGENT_STATUS_SUSPENDED)
          throw new WalletError("AGENT_NOT_REGISTERED", "A suspended agent cannot change its public entry.");
        if (account.authority !== agent.address) throw new WalletError("NOT_ALLOWED", "This agent is registered to a different account.");
        if (account.metadataUri && !parseContact(account.metadataUri))
          throw new WalletError("CONTACT_FIELD_IN_USE", "This agent already uses its public entry for something else.");
        if (account.metadataUri !== seen)
          throw new WalletError("CONTACT_CHANGED", "The public entry changed. Read it again before deciding.");
        if (wanted === seen) return;
        const retryAt = await this.#contactWait(account);
        if (retryAt !== null)
          throw new WalletError("CONTACT_TOO_SOON", "Wait one minute after the last change to this agent.", { retryAt });
      };
      await check();
      if (wanted === seen) return { contact: parseContact(wanted), signature: null };

      const signer = await this.#signer(agent.keyId);
      const instruction = facade.updateAgent({ agent: address, authority: signer, metadataUri: wanted });
      let signature: string | null = null;
      try {
        // Check the field again after waiting for the payer and fee estimate, before the blockhash and signature.
        const sent = await withContactDecision(address, signer.address, wanted, () => inTransportScope({
          signal: AbortSignal.timeout(CONFIRMATION_BUDGET_MS), beforeSend: check, sending() {}, confirmed() {},
        }, () => this.#chain.clientFor(signer).send([instruction], {
          maxRetries: 0, assertAuthorized: requireOwner,
          onSigned: tx => { signature = getSignatureFromTransaction(tx); },
        })));
        signature = sent.signature;
      } catch (error) {
        if (!signature) {
          if (error instanceof Error && error.cause instanceof WalletError) throw error.cause;
          throw error;
        }
        // A missing answer is not proof of failure. Never sign a replacement or consult the public cache here.
        const after = await readAgent(this.#chain, address).catch(() => null);
        if (after?.authority !== signer.address || after.metadataUri !== wanted)
          throw new WalletError("CONTACT_UNCONFIRMED", "Market could not confirm the change. Check the public entry again.", { signature });
      } finally {
        if (signature) {
          this.#contacts.forget(address);
          this.#dropBalances();
          this.#emit({ type: "overview" });
          this.#emit({ type: "activity" });
        }
      }
      return { contact: parseContact(wanted), signature };
    }));
  }

  async setPolicy(agentId: string, policy: AgentPolicy): Promise<AgentView> {
    const clean = assertPolicy(policy);
    this.#agentRecord(agentId);
    await this.#lock(`wallet:${agentId}`, async () => this.#store.update(draft => { draft.agents[agentId]!.policy = clean; }));
    this.#emit({ type: "overview" });
    return this.#oneAgentView(agentId);
  }

  /**
   * The one spending setting a person needs: what an agent may spend on its
   * own each day. The agent's wallet is kept at that amount from the main
   * balance, never given more than that in a day, and a hire it cannot cover
   * waits for the person. Zero switches it off: the agent asks every time.
   * Money the agent already holds stays where it is.
   */
  async setBudget(agentId: string, perDayCents: number): Promise<AgentView> {
    const budget = assertPolicy({
      askAboveCents: perDayCents,
      refill: { enabled: perDayCents > 0, topUpToCents: perDayCents, perDayCents },
    });
    this.#agentRecord(agentId);
    await this.#lock(`wallet:${agentId}`, async () => this.#store.update(draft => { draft.agents[agentId]!.policy = budget; }));
    // Hand it over now, not at the next housekeeping pass.
    await this.#refill().catch((error) => {
      this.#log(`refill: ${describeError(error)}`);
    });
    this.#emit({ type: "overview" });
    return this.#oneAgentView(agentId);
  }

  /** Send what `build` puts together, paid by one of this wallet's own keys. */
  async #send(fromKey: string, build: (signer: KeyPairSigner) => Promise<Instruction[]>, expectedFee: bigint, singleAttempt = false, assertAuthorized?:()=>void): Promise<string> {
    const signer = await this.#signer(fromKey);
    const instructions = await build(signer);
    try {
      const result = await this.#chain
        .clientFor(signer, { expectedFee })
        .send(instructions, singleAttempt || assertAuthorized ? { maxRetries: 0,...(assertAuthorized && {assertAuthorized}) } : undefined);
      return result.signature;
    } catch (error) {
      if (error instanceof WalletError) throw error;
      throw new WalletError(
        "NETWORK",
        "Market could not confirm the transfer. Check its status before trying again.",
        { cause: error },
      );
    } finally {
      this.#dropBalances();
    }
  }

  #reserveCharge(agent: AgentRecord, charge: AllowanceCharge, signature?: string): void {
    const day = this.#dayMs();
    if (day !== null && charge.ts <= day - 86_400_000) return;
    const existing = agent.refills.find((item) => item.id === charge.id);
    if (!existing) agent.refills.push({ ...charge, ...(signature && { signature }) });
    else if (signature) existing.signature = signature;
  }

  /** Apply the signed operation and consume its receipt in the same journal write. */
  #finishListingSend(agentId: string, signature: string, landed: boolean, completed?: ListingOperation): void {
    this.#store.update((draft) => {
      const agent = draft.agents[agentId]!;
      const pending = agent.earn.pendingListingSends;
      const operation = pending?.find((r) => r.signature === signature)?.operation ?? completed;
      if (pending) agent.earn.pendingListingSends = pending.filter((r) => r.signature !== signature);
      if (operation?.kind === "funding" && operation.decision) {
        if (agent.earn.sellerDecisions?.[operation.decision.quoteId]) return;
        recordSellerDecision(agent, operation.decision, landed, signature, operation.lamports);
        if (landed) agentOffers(agent).forEach(clearOfferFundingWait);
        // Nothing moved: the allowance the decision reserved is free again.
        else if (operation.charge) agent.refills = agent.refills.filter(row => row.signature !== undefined || row.id !== operation.charge!.id);
      }
      if (!landed || !operation) return;
      if (operation.kind === "funding") {
        recordSent(draft, signature, { kind: "funding", agentId, at: this.#now() });
        if (operation.charge) this.#reserveCharge(agent, operation.charge, signature);
        // rt15-c: what left the main balance, its transfer fee included, as the setup card counts it.
        const fee = BigInt(operation.fee ?? this.#chain.transferFeeLamports);
        if (operation.lamports !== "0") this.#note(draft, { kind: "allowance", agentId, signature, text: operation.text, lamports: BigInt(operation.lamports) + fee });
        if (operation.usdc) this.#note(draft, { kind: "allowance", agentId, signature, text: operation.text, mint: USDC, lamports: BigInt(operation.usdc) });
        // Replaying an old receipt must not overwrite a newer balance observation.
        if (completed || draft.lastMainLamports === operation.priorObservation) {
          draft.lastMainLamports = (BigInt(operation.mainBalance) - BigInt(operation.lamports)).toString();
        }
      } else if (operation.kind === "create") {
        const offer = agentOffers(agent).find((item) => item.listing === operation.listing);
        if (offer) {
          offer.listed = true;
          offer.signatures.create = signature;
          offer.status = "being_checked";
          offer.error = null;
        }
        const offerId = operation.offerId ?? offer?.id;
        const listingId = operation.listingId ?? offer?.listingIdHex;
        if (offerId && listingId) recordListingCreation(agent, offerId, listingId, operation.listing, signature);
        this.#note(draft, { kind: "note", text: `${agent.name} now offers “${operation.name}”.`, agentId, signature });
      } else {
        for (const offer of agentOffers(agent)) {
          if (!offer.listing || !operation.listings.includes(offer.listing)) continue;
          offer.signatures[operation.kind] = signature;
          // Confirmation can follow the send by hours. Let the account read catch up first.
          if (operation.kind === "approval" && offer.renewal) offer.approvalAttemptAt = this.#now();
        }
      }
    });
  }

  /**
   * The most a transfer to an agent costs. One that brings USDC along can need the agent's signature as well: the agent pays
   * the rent of its own USDC account.
   */
  #fundingFee(usdc: bigint): bigint {
    return this.#chain.transferFeeLamports + (usdc > 0n ? BASE_FEE_LAMPORTS : 0n);
  }

  /** Move `lamports`, and `usdc` in the same transaction, from the main balance to an agent, keeping main alive. */
  async #mainToAgent(
    agent: AgentRecord,
    lamports: bigint,
    text: string,
    funding?: { approved?: boolean; exact?: EarnFundingQuote; decision?: SellerDecision; admitted?:()=>void; usdc?: bigint },
  ): Promise<void> {
    const usdc = funding?.usdc ?? 0n;
    // Behind the owner's lock nothing leaves the main balance by itself.
    if (this.ownerGuard && !ownerIsHere())
      throw new WalletError("APPROVAL_REQUIRED", "This funding needs your approval. Review the full earning quote first.");
    await this.#lock(MAIN_KEY, () => feeQuote.run({ prices: new Map() }, async () => {
      await this.#checkMoneyPending(this.mainAddress);
      this.#checkPendingFunding(agent.id);
      const floor = await this.#floor();
      const mainBalance = await this.#chain.getBalance(this.mainAddress);
      const agentBalance = await this.#chain.getBalance(agent.address as Address);
      const continuation = this.#quotedContinuation.getStore();
      if (funding && !funding.approved && continuation?.active && continuation.agentId === agent.id) {
        throw new WalletError("APPROVAL_REQUIRED", "The action needs more funding. Review a new quote.");
      }
      if (funding?.exact && (funding.exact.expiresAt <= this.#now() ||
        agentBalance < BigInt(funding.exact.agentBalance.lamports) ||
        this.#fundingFee(usdc) > BigInt(funding.exact.transferFee.lamports))) {
        throw new WalletError("PRICE_CHANGED", "Funding changed or the quote expired. Review a new quote.");
      }
      if (lamports < 0n || (lamports === 0n && usdc === 0n)) throw new WalletError("BAD_REQUEST", "That amount is not valid.");
      if (agentBalance + lamports < floor) {
        const rate = await this.#displayRate();
        throw new WalletError(
          "BAD_REQUEST",
          `An agent's own money cannot be less than ${formatMoney(money(floor, rate))}.`,
        );
      }
      const id = funding?.decision?.quoteId ?? (funding ? newId("refill") : operationId());
      const recipient = agent.address as Address;
      const newAccount = usdc > 0n && await this.#usdcForAgent(recipient, usdc, funding?.exact);
      // One transaction: the SOL first, of which the agent pays the rent of its USDC account, then the USDC.
      const build = async (main: TransactionSigner, own: TransactionSigner) => [
        ...(lamports > 0n ? [transferInstruction(main, recipient, lamports)] : []),
        ...(usdc > 0n ? await usdcTransferInstructions(main, recipient, usdc, newAccount, own) : []),
      ];
      const parts = await build(createNoopSigner(this.mainAddress), createNoopSigner(recipient));
      const instructions = transportSignal() ? parts : [...parts, operationMemo(id)];
      const fee = mainBalance >= lamports + floor + BASE_FEE_LAMPORTS && this.#chain.quoteFee
        ? await this.#chain.quoteFee(this.mainAddress, instructions) : this.#chain.transferFeeLamports + (newAccount ? BASE_FEE_LAMPORTS : 0n);
      if (funding?.exact && fee > BigInt(funding.exact.transferFee.lamports))
        throw new WalletError("PRICE_CHANGED", "The funding fee changed. Review a new quote.");
      const keep = floor + fee;
      if (mainBalance - lamports < keep) {
        const rate = await this.#displayRate();
        throw new WalletError(
          "NOT_ENOUGH_MONEY",
          `There is not enough in your balance. You have ${formatMoney(money(mainBalance > keep ? mainBalance - keep : 0n, rate))} available.`,
        );
      }
      let reservation: AllowanceCharge | undefined;
      if (funding !== undefined) {
        const current = await this.#freshRate().catch(() => null);
        const rate = current === null || funding.approved ? current : this.#priceOut(current);
        if (!funding.approved) await this.#knowDay();
        const charge = lamports + fee;
        if (!funding.approved && allowanceUnknown(this.#agentRecord(agent.id), this.#dayNow()))
          throw new WalletError("APPROVAL_REQUIRED", RESTORED_ALLOWANCE_TEXT);
        if (!funding.approved && charge > this.#dailyRoom(this.#agentRecord(agent.id), rate)) {
          throw new WalletError(
            "APPROVAL_REQUIRED",
            "This funding needs your approval. Review the full earning quote first.",
          );
        }
        // Reserve before broadcast under the main-wallet lock. An ambiguous
        // send or crash keeps its charge, so retrying cannot bypass the cap.
        const reserved = {
          id: funding.decision ? newId("refill") : id,
          ts: this.#dayNow(),
          lamports: charge.toString(),
          usdCents: rate === null ? null :
            Number((charge * BigInt(Math.ceil(rate * 1_000_000)) + 9_999_999n) / 10_000_000n) / 1_000_000,
        };
        funding.admitted?.();
        if (!funding.approved) this.#store.update(draft => this.#reserveCharge(draft.agents[agent.id]!, reserved));
        reservation = reserved;
      }
      const operation: ListingOperation = {
        kind: "funding", payer: this.mainAddress, lamports: lamports.toString(), ...(usdc > 0n && { usdc: usdc.toString() }), fee: fee.toString(), mainBalance: mainBalance.toString(),
        priorObservation: this.#store.state.lastMainLamports, text,
        ...(reservation && { charge: reservation }),
        ...(funding?.decision && { decision: funding.decision }),
      };
      // Nothing was sent, so nothing of it can land: the day has its amount back. Any other failure keeps it.
      const failed = (error: unknown): never => {
        if (reservation && !funding?.approved && nothingSent(error)) this.#store.update(draft => {
          const entry = draft.agents[agent.id]!;
          entry.refills = entry.refills.filter(row => row.signature !== undefined || row.id !== reservation.id);
        });
        throw error;
      };
      let signature: string;
      if (transportSignal()) {
        signature = await withListingOperation(operation, () =>
          this.#send(MAIN_KEY, async main => build(main, newAccount ? await this.#signer(agent.keyId) : main), fee, !!funding?.decision, funding?.admitted)).catch(failed);
      } else {
        const signer = await this.#vault.signer(MAIN_KEY);
        const receipt = await sendOperation({ chain: this.#chain, store: this.#store, signer, id,
          fingerprint: operationFingerprint([this.#chain.network, recipient, operation]), kind: "fund", recipient, amount: lamports, expectedFee: fee,
          ...(funding?.admitted && {checkExpiry:funding.admitted}),
          reserve: (draft, signed) => {
            if (operation.decision && this.#now() >= operation.decision.expiresAt) throw new WalletError("PRICE_CHANGED", "The funding quote expired.");
            if (operation.charge) this.#reserveCharge(draft.agents[agent.id]!, operation.charge);
            (draft.agents[agent.id]!.earn.pendingListingSends ??= []).push({ ...signed, operation });
          },
          refused: (draft, signed) => {
            const entry = draft.agents[agent.id]!;
            entry.earn.pendingListingSends = (entry.earn.pendingListingSends ?? []).filter(row => row.signature !== signed.signature);
            if (operation.charge) entry.refills = entry.refills.filter(row => row.id !== operation.charge!.id);
            if (operation.decision) recordSellerDecision(entry, operation.decision, false, signed.signature, operation.lamports);
          },
          instructions: await build(signer, newAccount ? await this.#signer(agent.keyId) : signer) }).catch(failed);
        if (receipt.state !== "confirmed") throw new WalletError("NETWORK", `Funding ${id} is ${receipt.state}. Check signature ${receipt.receipt.signature}.`);
        signature = receipt.receipt.signature;
      }
      this.#dropBalances();
      if (!transportSignal()) this.#finishListingSend(agent.id, signature, true, operation);
      this.#emit({ type: "overview" });
      this.#emit({ type: "activity" });
    }));
  }

  /**
   * Looked at under the main balance's lock, right before the transfer is put together: the main balance holds the USDC, and
   * the agent what the question showed. True: the agent has no USDC account yet, and the transfer makes it.
   */
  async #usdcForAgent(recipient: Address, usdc: bigint, exact?: EarnFundingQuote): Promise<boolean> {
    const snapshot = await this.#readBalancesNow("payment", this.mainAddress, recipient);
    if (snapshot.usdc < usdc) throw new WalletError("NOT_ENOUGH_MONEY", "There is not enough USDC in your main balance.");
    const account = await usdcTransferAccounts(this.#chain, recipient, snapshot);
    if (exact && (readToken(snapshot.recipientAta, recipient) < BigInt(exact.sellerFunding!.usdcAvailable!.lamports) ||
        account.rent > BigInt(exact.sellerFunding!.usdcAccountRent!.lamports)))
      throw new WalletError("PRICE_CHANGED", "Funding changed or the quote expired. Review a new quote.");
    return account.createRecipientAccount;
  }

  /** Exact owner transfer terms. Opening a quote only records an intention. */
  readonly #transferSizes = new Map<string, number>();

  async quoteTransfer(request: TransferRequest): Promise<TransferQuote> {
    if (!isTransferRequest(request)) throw new WalletError("BAD_REQUEST", "Choose SOL or USDC and enter a valid transfer amount.");
    const intent = structuredClone(request);
    // Settling a previous receipt releases its hold. Price the retained
    // balance only after that change, as the signing look will see it.
    const payer = intent.kind === "fund" || intent.agentId === undefined
      ? this.mainAddress : this.#agentRecord(intent.agentId).address;
    // Restoring an offer spends the seller's SOL. Give startup and listing work
    // one shared deadline before pricing "all". Confirmation catches a later fee.
    if (intent.amount === "all" && intent.kind !== "fund" && intent.agentId) {
      const start = this.#locks.get(`earn-start:${intent.agentId}`);
      const offer = this.#locks.get(`offer:${intent.agentId}`);
      if (start || offer) await reviewRead(Promise.all([start, offer]), 3_000);
    }
    await this.#checkMoneyPending(payer);
    if (intent.asset === "USDC" && intent.kind === "reclaim") await this.#checkMoneyPending(this.mainAddress);
    return feeQuote.run({ prices: new Map(), transferSizes: this.#transferSizes }, async () => {
      const { look, rate } = await this.#transferLook(intent);
      const chainExpires = await look.clusterTime() + 120;
      const quote = await this.#transferTerms(intent, operationId(), this.#now() + 120_000, look, undefined, rate);
      this.#saveTransfer({ quote, request: intent, chainExpires, rentTerms: (await readHireRent(look)).hex });
      return quote;
    });
  }

  async #transferLook(request: TransferRequest) {
    // The local sandbox supplies balances and rent directly, without RPC batching.
    if (!this.#chain.unitPriceFor || !this.#chain.quoteFee) return { look: this.#chain };
    const { from, to, feePayer } = this.#transferParties(request);
    const accounts = await this.#transferAccounts(request, from, to, feePayer);
    // Creating the recipient's token account writes the same addresses as sending to it.
    // quoteFee finds this sample by its exact write locks. Only sizing needs the amounts first.
    const writable = request.asset === "USDC" ? [feePayer, await ata(from), await ata(to)] : [from, to];
    const dollars = request.amount !== "all" && "usdCents" in request.amount;
    const [look, rate] = await Promise.all([
      atOnce(this.#chain, accounts), dollars ? this.#freshRate() : this.#displayRate(), this.#chain.unitPriceFor(writable),
    ]);
    return { look, rate };
  }

  async #transferAccounts(request: TransferRequest, from: Address, to: Address, feePayer: Address) {
    const owners = request.amount === "all" ? from === this.mainAddress ? this.#walletIds().map(wallet => wallet.address) : [from] : undefined;
    const accounts = request.asset === "USDC" || owners
      ? (await this.#panelKeys([{ address: from }, { address: to }], true, owners)).keys : [from, to];
    if (request.asset === "USDC" || owners) accounts.push((await findCreatorStatsPda({ authority: feePayer }))[0]);
    return [...accounts, RENT];
  }

  #saveTransfer(entry: TransferReservation) {
    this.#store.update(draft => {
      for (const [key, entry] of Object.entries(draft.transferQuotes ?? {})) {
        if (entry.quote.expiresAt <= this.#now() && !draft.moneyOperations?.[key]) delete draft.transferQuotes![key];
      }
      (draft.transferQuotes ??= {})[entry.quote.id] = structuredClone(entry);
    });
  }

  async listUsdcCredits() {
    if (this.#polls.held() || this.#polls.backingOff())
      throw new WalletError("NOT_AVAILABLE", "The network is busy. Check USDC credits again later.");
    return listCredits(this.#chain, new Set(this.#walletIds().map(w => w.address)));
  }

  async #creditTerms(request: CreditRequest, id: string, expiresAt: number, chain = this.#chain) {
    const target = creditRequest(request, new Set(this.#walletIds().map(w => w.address)));
    await chain.assertSigningRevision?.();
    const own = this.#paysCredit(target.recipient), payer = own === "main" ? this.mainAddress : own.address as Address;
    await this.#checkMoneyPending(payer);
    if (target.recipient !== payer) await this.#checkMoneyPending(target.recipient);
    const [floor, keep, inHand] = await Promise.all([chain.getMinimumBalanceForRentExemption(0), this.#keepOnAll(own, chain), own === "main" ? 0n : this.#jobInHandNeeds(own.id)]);
    const reserve = keep - this.#chain.transferFeeLamports;
    // The raw balance still shows what a signed step is about to take.
    return creditTerms(chain, payer, target, id, expiresAt, (reserve > floor ? reserve : floor) + inHand + reservedForPayer(this.#store, payer));
  }

  /** The main balance pays the network for what an agent gets. Behind the owner's lock it has nothing, and the agent's own wallet pays. */
  #paysCredit(recipient: string): "main" | AgentRecord {
    return this.ownerGuard !== undefined && Object.values(this.#store.state.agents).find(agent => agent.address === recipient) || "main";
  }

  async quoteCredit(request: CreditRequest): Promise<CreditQuote> {
    const intent = structuredClone(request);
    const look = await atOnce(this.#chain, [RENT]);
    const chainExpires = await look.clusterTime() + 120;
    const { quote } = await feeQuote.run({ prices: new Map(), transferSizes: this.#transferSizes },
      () => this.#creditTerms(intent, operationId(), this.#now() + 120_000, look));
    this.#saveTransfer({ quote, request: null, chainExpires, rentTerms: (await readHireRent(look)).hex });
    return quote;
  }

  async #confirmCredit(quote: CreditQuote, chainExpires: number, rentTerms?: string) {
    const { id, task, recipient, expiresAt } = quote;
    const agent = Object.values(this.#store.state.agents).find(a => a.address === recipient);
    const confirm = async () => {
      // Once signed, even a lost reply only permits a status check.
      if (this.#store.operation(id)) return (await this.operationOutcome(id))!;
      this.#checkQuoteExpiry(expiresAt);
      if (agent) this.#checkPendingFunding(agent.id);
      const request = { task, recipient, units: quote.credit.units! };
      const payer = address(quote.payer);
      const keys = [payer, address(recipient), (await ledger(address(task)))[0], USDC, await ata(address(recipient)),
        RENT, (await findProtocolConfigPda())[0], (await findCreatorStatsPda({ authority: payer }))[0]];
      const [look, checkExpiry] = await Promise.all([
        this.#chain.prepareSigning ? signingLook(this.#chain, keys, payer, undefined, "transfer") : undefined,
        this.#quoteGuard(expiresAt, chainExpires),
      ]);
      const fresh = await this.#creditTerms(request, id, expiresAt, look);
      const own = this.#paysCredit(recipient);
      // The card shows what the payer keeps, including when an agent pays its own fee.
      const terms = ({ retainedSol, rent, fee, maximumDebit, createRecipientAccount, ...fixed }: CreditQuote) => operationFingerprint([fixed]);
      const fingerprint = terms(quote);
      if (fingerprint !== terms(fresh.quote) || !accountCostsAsShown(fresh.quote, quote) ||
          !atMost(quote.retainedSol, fresh.quote.retainedSol) ||
          rentTerms !== (await readHireRent(look ?? this.#chain)).hex)
        throw new WalletError("PRICE_CHANGED", "The collection terms changed. Review a new quote.");
      checkExpiry();
      const signer = await this.#vault.signer(own === "main" ? MAIN_KEY : own.keyId);
      const workId = agent && `earn_${agent.id}_${task}`;
      const jobId = Object.values(this.#store.state.jobs).find(job => job.task === task &&
        (job.payer === "main" ? this.mainAddress : this.#store.state.agents[job.agentId]?.address) === recipient)?.id
        ?? (workId && this.#store.state.workRecords?.[workId] ? workId : undefined);
      await this.#moveMoney(look, payer, agent?.id, () => sendOperation({ chain: this.#chain, store: this.#store, signer, id, fingerprint, checkExpiry,
        kind: quote.kind, asset: quote.asset, recipient: address(recipient), amount: BigInt(request.units),
        ...(jobId && { jobId }), expectedFee: BigInt(quote.fee.lamports), instructions: fresh.instructions(signer) }));
      return (await this.operationOutcome(id))!;
    };
    const main = () => this.#lock(MAIN_KEY, confirm);
    return feeQuote.run({ prices: new Map(), transferSizes: this.#transferSizes },
      () => agent ? this.#lock(`wallet:${agent.id}`, main) : main());
  }

  #moveMoney<T>(look: Chain | undefined, payer: Address, agent: string | undefined, send: () => Promise<T>) {
    return inTransportScope({
      ...sendDeadlines(true),
      // sendOperation already saved the wire before the transport.
      sending() {}, confirmed() {},
      submitted: () => {
        const locks = this.#signingLocks.getStore();
        locks?.get("debit:" + payer)?.();
        locks?.get(MAIN_KEY)?.();
        if (agent) locks?.get("wallet:" + agent)?.();
      },
    }, () => withSigningLook(look, "transfer", send));
  }

  #transferParties(request: TransferRequest) {
    if (!["fund", "reclaim", "withdraw"].includes(request.kind)) throw new WalletError("BAD_REQUEST", "Unknown transfer.");
    const agent = request.kind === "withdraw" && request.agentId === undefined ? null : this.#agentRecord(request.agentId ?? "");
    const payer = request.kind === "fund" || !agent ? "main" : agent;
    const from = payer === "main" ? this.mainAddress : payer.address as Address;
    const to = request.kind === "fund" ? agent!.address as Address : request.kind === "reclaim" ? this.mainAddress : toAddress(request.to ?? "", "address");
    if (from === to || (request.kind === "withdraw" && this.#walletIds().some(wallet => wallet.address === to)))
      throw new WalletError("BAD_REQUEST", "That address is already yours: your balance or one of your agents.");
    // Main sponsors only the USDC that comes back to it.
    const feePayer = request.asset === "USDC" && request.kind === "reclaim" ? this.mainAddress : from;
    return { agent, payer, from, to, feePayer } as const;
  }

  async #transferTerms(request: TransferRequest, id: string, expiresAt: number, chain = this.#chain,
    priced?: bigint, quotedRate?: number | null): Promise<TransferQuote> {
    const { agent, payer, from, to, feePayer } = this.#transferParties(request);
    const displayRate = () => quotedRate === undefined ? this.#displayRate() : quotedRate;
    const maxFee = this.#chain.transferFeeLamports;
    // A take-back has one priority fee and two signatures, both paid by main.
    const maxTakeBackFee = maxFee + BASE_FEE_LAMPORTS;
    if (request.asset === "USDC") {
      const units = BigInt(request.amount.units);
      const snapshot = await this.#readBalancesNow("payment", from, to, undefined, chain);
      if (snapshot.usdc < units) {
        if (payer !== "main") throw request.kind === "reclaim" ? reclaimTooMuch(payer, "USDC")
          : new WalletError("NOT_ENOUGH_MONEY", `${payer.name} has less USDC than that.`);
        throw new WalletError("NOT_ENOUGH_MONEY", "There is not enough USDC in your main balance.");
      }
      const own = payer !== "main" && feePayer === from ? payer : null;
      const [accounts, floor, keep, inHand, rate] = await Promise.all([
        usdcTransferAccounts(chain, to, snapshot), chain.getMinimumBalanceForRentExemption(0), this.#keepOnAll(own ?? "main", chain),
        own ? this.#jobInHandNeeds(own.id, "submit", chain) : 0n, displayRate(),
      ]);
      // On a return the agent authorizes its tokens, but the main wallet pays both signatures and any rent.
      const balance = from === feePayer ? snapshot.sol
        : (snapshot.recipient?.lamports ?? 0n) - reservedForPayer(this.#store, feePayer);
      const extraSignature = from === feePayer ? 0n : BASE_FEE_LAMPORTS;
      const reserve = keep - maxFee;
      const available = balance - (reserve > floor ? reserve : floor) - inHand;
      const requireSol = (fee: bigint) => {
        if (own && available < fee + accounts.rent) throw new WalletError("NOT_ENOUGH_MONEY",
          `${own.name} needs more SOL for the network fee${accounts.rent > 0n ? ", for the recipient's USDC account" : ""} and its reserve.`);
        if (available < fee) throw new WalletError("NOT_ENOUGH_MONEY", "Your main balance needs more SOL for the network fee and its reserve.");
        if (available < fee + accounts.rent) throw new WalletError("NOT_ENOUGH_MONEY", request.kind === "reclaim"
          ? "Your main balance needs more SOL for the network fee and the rent of its USDC account."
          : "Your main balance needs more SOL for the recipient's USDC account rent.");
      };
      requireSol(BASE_FEE_LAMPORTS + extraSignature);
      const source = createNoopSigner(from);
      const instructions = await usdcTransferInstructions(source, to, units, accounts.createRecipientAccount,
        from === feePayer ? source : createNoopSigner(feePayer));
      const fee = priced ?? (this.#chain.quoteFee
        ? await this.#chain.quoteFee(feePayer, [...instructions, operationMemo(id)]) : from === feePayer ? maxFee : maxTakeBackFee);
      requireSol(fee);
      const debit = accounts.rent + fee;
      return { asset: "USDC", kind: request.kind, id, network: this.#chain.network, payer: from, recipient: to,
        feePayer, feeNote: "Fees and rent use SOL.",
        credit: money(units, null, USDC), retained: money(snapshot.usdc - units, null, USDC),
        fee: money(fee, rate), rent: money(accounts.rent, rate), createRecipientAccount: accounts.createRecipientAccount,
        maximumDebit: money(debit, rate), retainedSol: money(balance - debit, rate), expiresAt };
    }
    const requested = request.amount;
    const all = requested === "all";
    // A fixed amount needs only the two SOL rows. "All" also checks what must stay for USDC.
    const snapshot = all ? await this.#readBalancesNow("payment", from, to,
      payer === "main" ? this.#walletIds().map(wallet => wallet.address) : [from], chain) : null;
    const [floor, balance, recipient, rate] = await Promise.all([
      chain.getMinimumBalanceForRentExemption(0), snapshot?.sol ?? chain.getBalance(from),
      snapshot ? snapshot.recipient : chain.readRawAccounts([to]).then(rows => checkedBatch(rows, 1)[0] ?? null), displayRate(),
    ]);
    if (request.kind === "withdraw") requireWallet(recipient);
    const recipientBalance = recipient?.lamports ?? 0n;
    const inHand = payer === "main" ? 0n : await this.#jobInHandNeeds(payer.id, "submit", chain);
    let reserve = (all ? (await this.#keepOnAll(payer, chain)) - maxFee : floor) + inHand;
    let reserveReason = all && inHand > 0n ? "so the job in hand can still be handed in or given back." : undefined;
    if (payer !== "main" && request.kind === "withdraw" && snapshot && snapshot.usdc > 0n) {
      // Nobody else pays for the way out of its USDC.
      reserve = (reserve > floor ? reserve : floor) + maxFee + await chain.getMinimumBalanceForRentExemption(165);
      reserveReason ??= "so its USDC can still be sent.";
    }
    if (payer === "main" && snapshot && (snapshot.usdc > 0n || snapshot.hasAgentUsdc)) {
      // Cover either next move without counting the floor or the job reserve twice.
      const rent = snapshot.usdc > 0n || snapshot.needsUsdcAccount
        ? await chain.getMinimumBalanceForRentExemption(165) : 0n;
      const send = snapshot.usdc > 0n ? maxFee + rent : 0n;
      const takeBack = snapshot.hasAgentUsdc ? maxTakeBackFee + (snapshot.needsUsdcAccount ? rent : 0n) : 0n;
      reserve = (reserve > floor ? reserve : floor) + (send > takeBack ? send : takeBack);
      reserveReason = !snapshot.hasAgentUsdc ? "so you can still move your USDC."
        : snapshot.usdc > 0n ? "in your main balance to send USDC or take it back from your agents."
        : "in your main balance so you can take back your agents' USDC.";
    }
    const retained = request.kind === "fund" && reserve < floor ? floor : reserve;
    // The System transfer uses the same units for every amount. For "all",
    // start with the amount that empties the spendable balance in a zero-price probe.
    const amount = all ? balance - retained - BASE_FEE_LAMPORTS : await this.#toLamports(requested, quotedRate);
    // The spending balance already excludes SOL held for other jobs.
    if (!all && payer !== "main" && amount > balance && inHand === 0n) throw reclaimTooMuch(payer, "SOL");
    const recipientMinimum = () => new WalletError("BAD_REQUEST", request.kind === "fund"
      ? `An agent's own money cannot be less than ${formatMoney(money(floor, rate))}.`
      : "That is too little for the first payment to that address. Send a larger amount.");
    if (!all && amount > 0n && amount + recipientBalance < floor) throw recipientMinimum();
    const fee = priced ?? (this.#chain.quoteFee && amount > 0n && amount + retained + BASE_FEE_LAMPORTS <= balance
      ? await this.#chain.quoteFee(from, [transferInstruction(createNoopSigner(from), to, amount), operationMemo(id)])
      : maxFee);
    const keep = retained + fee;
    const credit = all ? balance - keep : amount;
    if (credit <= 0n || credit + keep > balance) throw new WalletError("NOT_ENOUGH_MONEY",
      inHand > 0n ? `${agent!.name} has a job in hand and needs ${exactAmount(money(keep, rate))} to hand it in. ${balance > keep
        ? `At most ${exactAmount(money(balance - keep, rate))} can go now, the rest when the job is over.` : "Nothing can go before the job is over."}`
        : request.kind === "reclaim" ? `${agent!.name} needs more SOL to give that much back.`
        : payer !== "main" ? `${payer.name} has less SOL than that, with the network fee and its reserve.` : "There is not enough in your balance.");
    if (credit + recipientBalance < floor) throw recipientMinimum();
    const remaining = money(balance - credit - fee, rate);
    return { asset: "SOL", kind: request.kind, id, network: this.#chain.network, payer: from, recipient: to,
      ...(reserveReason && { reserveNote: `Keeps ${exactAmount(remaining)} ${reserveReason}` }),
      ...(inHand > 0n && { jobInHand: money(inHand, rate) }),
      credit: money(credit, rate), retained: remaining, fee: money(fee, rate),
      maximumDebit: money(credit + fee, rate), expiresAt };
  }

  contestRegistrations() {
    this.#store.checkpoint();
    const registrations = new Map(this.#store.archive.contestRepresentatives().map(row => [row.agentId, row]));
    for (const job of Object.values(this.#store.state.jobs)) {
      const reg = job.contestRegistration;
      if (reg && job.role === "buying" && job.payer === "main" && job.terms?.contest && job.task)
        registrations.set(reg.agentId, { agentId: reg.agentId, jobId: job.id });
    }
    return [...registrations.values()];
  }

  async quoteContestRetirement(jobId: string) {
    const q = await contestStake(this.#chain, this.#store, this.mainAddress, jobId, await this.#displayRate(), this.#now() + 120_000);
    this.#store.update(s => {
      for (const [id, previous] of Object.entries(s.retirementQuotes ?? {}))
        if (previous.expiresAt <= this.#now() && !s.moneyOperations?.[id]) delete s.retirementQuotes![id];
      (s.retirementQuotes ??= {})[q.id] = structuredClone(q);
    });
    return q;
  }

  async retireContestRegistration(id: string) {
    return this.#lock(MAIN_KEY, async () => {
      const q = this.#store.state.retirementQuotes?.[id] ?? this.#store.archive.operation(id)?.quotes.retirement;
      if (!q) throw new WalletError("NOT_FOUND", "Review the registration in Market.");
      if (!this.#store.operation(id)) {
        await this.#checkMoneyPending(this.mainAddress);
        const current = await contestStake(this.#chain, this.#store, this.mainAddress, q.jobId, null, q.expiresAt, q.id);
        if (q.expiresAt <= this.#now() || q.terms !== current.terms || current.obligations.length ||
            !atMost(q.credit, current.credit) || !atMost(current.fee, q.fee))
          throw new WalletError("NOT_ALLOWED", "The registration has obligations or its quote changed.");
      }
      await this.#chain.assertSigningRevision?.();
      const payer = await this.#vault.signer(MAIN_KEY);
      const op = await sendOperation({ chain: this.#chain, store: this.#store, id, fingerprint: q.id,
        kind: "retirement", expectedFee: BigInt(q.fee.lamports), signer: payer, recipient: payer.address, jobId: q.jobId, amount: BigInt(q.credit.lamports),
        checkExpiry: () => this.#checkQuoteExpiry(q.expiresAt),
        instructions: [await facade.deregisterAgent({ agent: q.registration, authority: payer })] });
      const evidence = op.state === "confirmed" ? await this.#chain.accountChange?.(payer.address, op.receipt.signature) : null;
      return { id, signature: op.receipt.signature, state: op.state, actualNetLamports: evidence?.delta ?? null,
        actualCreditLamports: evidence ? String(BigInt(evidence.delta) + BigInt(evidence.payerFee)) : null };
    });
  }

  /**
   * A funding whose signed transfer provably never landed and never can: drop
   * its journal entry and the allowance it reserved, and close its decision as
   * not funded, as the pre-broadcast refusal in `#mainToAgent` does.
   */
  #releaseFunding(draft: WalletState, op: MoneyOperation): void {
    if (op.kind !== "fund") return;
    for (const agent of Object.values(draft.agents)) {
      if (agent.address !== op.recipient) continue;
      const sent = agent.earn.pendingListingSends?.find(row => row.signature === op.receipt.signature);
      const funding = sent?.operation?.kind === "funding" ? sent.operation : undefined;
      if (sent) agent.earn.pendingListingSends = agent.earn.pendingListingSends!.filter(row => row !== sent);
      // A charge with a signature belongs to a transfer that landed.
      agent.refills = agent.refills.filter(row => row.signature !== undefined || (row.id !== op.id && row.id !== funding?.charge?.id));
      if (funding?.decision && !agent.earn.sellerDecisions?.[funding.decision.quoteId])
        recordSellerDecision(agent, funding.decision, false, op.receipt.signature, funding.lamports);
    }
  }

  async operationOutcome(id: string) {
    const pending = this.#store.operation(id)?.state === "pending";
    const saved = await reconcileOperation(this.#chain, this.#store, id, (draft, op) => this.#releaseFunding(draft, op));
    if (!saved) return null;
    const collected = saved.kind === "collect" && saved.state === "confirmed" ? money(saved.amount, null, USDC) : undefined;
    if (collected && !saved.recorded && !this.#store.operation(id)?.recorded) {
      const agent = Object.values(this.#store.state.agents).find(a => a.address === saved.recipient);
      const entry = this.#store.state.transferQuotes?.[id] ?? this.#store.archive.operation(id)?.quotes.transfer;
      this.#store.update(draft => {
        this.#note(draft, { kind: "note", text: `Collected a USDC credit for ${agent?.name ?? "your main balance"}.`,
          mint: USDC, lamports: BigInt(saved.amount), agentId: agent?.id ?? null,
          jobId: saved.jobId ?? null, signature: saved.receipt.signature });
        (draft.moneyOperations ??= {})[id] = { ...saved, recorded: true };
        // History can advance past a withdrawal before the wallet recovers
        // its confirmation. Reuse the recipient's indexed row if logs were missing.
        const row = draft.moneyRows?.[saved.receipt.signature + "/" + saved.recipient] ??
          this.#store.archive.change(saved.recipient, saved.receipt.signature);
        if (row && !row.usdcCredits?.length)
          indexChange(this.#store, draft, row, this.mainAddress, new Set(this.#walletIds().map(a => a.address)));
      });
      this.#dropBalances({ keepRegistrations: true });
      this.#emit({ type: "activity" });
      this.#emit({ type: "overview" });
      if (agent && entry?.quote.kind === "collect") {
        const { task } = entry.quote;
        this.#backgroundWork(this.#creditUsdc(agent.id, task, saved.receipt.signature, async creator =>
          (await pendingCredit(this.#chain, address(task), address(agent.address), creator)) === null));
      }
    }
    if (pending && saved.asset === "USDC" && saved.state !== "pending") {
      this.#dropBalances({ keepRegistrations: true });
      this.#emit({ type: "overview" });
    }
    const { receipt, allowance: _allowance, ...outcome } = saved;
    const failed = saved.state === "failed" && (this.#store.archive.change(saved.payer, receipt.signature) ??
      await this.#chain.accountChange?.(saved.payer as Address, receipt.signature).catch(() => null));
    return { ...outcome, signature: receipt.signature, lastValidBlockHeight: receipt.lastValidBlockHeight,
      ...(collected && { collected }),
      ...(failed && failed.failed && failed.account === saved.payer && failed.signature === receipt.signature &&
        { actualFee: money(failed.payerFee, null) }),
      ...(saved.state === "pending" && { canRetry: await this.#mayRetryOperation(saved) }) };
  }

  async #mayRetryOperation(op: MoneyOperation) {
    if (op.kind === "collect") return false;
    const entry = this.#store.state.transferQuotes?.[op.id] ?? this.#store.archive.operation(op.id)?.quotes.transfer;
    if (entry) {
      try { (await this.#quoteGuard(entry.quote.expiresAt, entry.chainExpires))(); }
      catch { return false; }
    }
    return canRetryOperation(this.#chain, op);
  }

  async pendingTransfers() {
    const state = this.#store.state;
    const pending = [];
    for (const op of Object.values(state.moneyOperations ?? {})) {
      const entry = state.transferQuotes?.[op.id];
      if (op.state !== "pending" || !entry || entry.quote.network !== this.#chain.network) continue;
      pending.push({ quote: structuredClone(entry.quote), outcome: { id: op.id, state: op.state, signature: op.receipt.signature,
        ...(entry.quote.asset === "USDC" && { asset: entry.quote.asset }),
        canRetry: await this.#mayRetryOperation(op) } });
    }
    return pending;
  }

  async #quoteGuard(expiresAt: number, chainExpires?: number) {
    const start = monotonicMs();
    const now = await this.#chain.clusterTime({ fresh: true }).catch(() => 0);
    const end = chainExpires && Number.isSafeInteger(chainExpires)
      ? start + (chainExpires - now) * 1000 - 999 : start;
    return () => {
      this.#checkQuoteExpiry(expiresAt);
      if (!Number.isSafeInteger(now) || now <= 0) throw new WalletError("NETWORK", "The marketplace clock is unavailable.");
      if (monotonicMs() >= end) throw new WalletError("PRICE_CHANGED", "Review a new funding quote.");
    };
  }

  #checkQuoteExpiry(expiresAt: number) {
    if (this.#now() >= expiresAt) throw new WalletError("PRICE_CHANGED", "The quote expired. Review a new quote.");
  }

  async confirmTransfer(id: string, retry?: true) {
    if (retry && !this.#store.operation(id)?.receipt?.signature)
      throw new WalletError("NOT_FOUND", "This transfer was never sent. Review a new quote.");
    const entry = this.#store.state.transferQuotes?.[id] ?? this.#store.archive.operation(id)?.quotes.transfer;
    if (!entry) throw new WalletError("NOT_FOUND", "That transfer quote does not exist.");
    if (entry.request === null) return this.#first(() => approvedSend(
      () => this.#confirmCredit(entry.quote, entry.chainExpires, entry.rentTerms), () => entry.quote.expiresAt - this.#now()));
    const { quote, request } = entry;
    const agent = request.agentId ? this.#agentRecord(request.agentId) : null;
    const key = agent && quote.kind !== "fund" ? agent.keyId : MAIN_KEY;
    const sponsored = quote.kind === "reclaim" && quote.asset === "USDC";
    const confirm = async () => {
      const earlier = this.#store.operation(id);
      if (!earlier) {
        await this.#checkTransferPending(quote);
        if (agent) this.#checkPendingFunding(agent.id);
        if (!isTransferRequest(request)) throw new WalletError("PRICE_CHANGED", "Review a new transfer quote.");
      }
      const source = await this.#vault.signer(key);
      const signer = sponsored ? await this.#vault.signer(MAIN_KEY) : source;
      const to = toAddress(quote.recipient, "recipient");
      const amount = BigInt(quote.asset === "USDC" ? quote.credit.units! : quote.credit.lamports);
      const instructions = quote.asset === "USDC"
        ? await usdcTransferInstructions(source, to, amount, quote.createRecipientAccount, signer)
        : [transferInstruction(signer, to, amount)];
      const from = source.address;
      const accounts = await this.#transferAccounts(request, from, to, signer.address);
      // Sample the fee for the exact quoted instructions while checking their
      // source, destination, rent, clock and signing lifetime. A restart can
      // cost a sizing probe. A previous receipt always keeps its own bytes.
      const freshSend = !earlier && this.#chain.prepareSigning;
      const [checkExpiry, look, priced] = await Promise.all([
        this.#quoteGuard(quote.expiresAt, entry.chainExpires),
        freshSend ? signingLook(this.#chain, accounts, signer.address, undefined, "transfer") : undefined,
        freshSend ? this.#chain.quoteFee?.(signer.address, [...instructions, operationMemo(id)]) : undefined,
      ]);
      if (!earlier) {
        const fresh = await this.#transferTerms(request, id, quote.expiresAt, look, priced);
        if (!sameTransfer(quote, fresh) || entry.rentTerms !== (await readHireRent(look ?? this.#chain)).hex)
          throw new WalletError("PRICE_CHANGED", "The transfer figures changed or expired. Review a new quote.");
        if (request.amount === "all" && fresh.asset === "SOL") {
          // The approved transfer may no longer empty the wallet. A nonzero balance must cover rent.
          const left = BigInt(fresh.retained.lamports) + BigInt(fresh.credit.lamports) - amount;
          if (left > 0n && left < await (look ?? this.#chain).getMinimumBalanceForRentExemption(0))
            throw new WalletError("PRICE_CHANGED", "This transfer would leave less than the network minimum. Review a new quote.");
        }
        checkExpiry();
      }
      const result = await this.#moveMoney(look, signer.address, agent?.id, () => sendOperation({ chain: this.#chain, store: this.#store, signer, id, kind: quote.kind,
        checkExpiry, ...(quote.asset === "USDC" && { asset: quote.asset }),
        recipient: to, amount, expectedFee: BigInt(quote.fee.lamports), fingerprint: operationFingerprint([quote]), instructions }));
      if (result.state === "confirmed") {
        this.#store.update(draft => {
          if (result.recorded) return;
          const kind = quote.kind === "fund" ? "allowance" : quote.kind === "reclaim" ? "returned" : "withdrawn";
          // rt14-a: a one-off move is not the daily allowance; say it as history says it.
          const text = quote.kind === "fund" ? `Moved money to ${agent!.name}.` : quote.kind === "reclaim" ?
            `Took money back from ${agent!.name}.` : agent ? `Sent money out of ${agent.name}'s wallet.` : "Sent money out of your balance.";
          // What left your balance, its network fee included, as the card's maximum debit counts it. A take-back names what arrived.
          const moved = quote.kind === "reclaim" || quote.asset === "USDC" ? amount : amount + BigInt(result.fee);
          this.#note(draft, { kind, text, ...(quote.asset === "USDC" && { mint: USDC }),
            lamports: moved, agentId: agent?.id ?? null, signature: result.receipt.signature });
          (draft.moneyOperations ??= {})[id] = { ...result, recorded: true };
          if (draft.lastMainLamports !== null && (key === MAIN_KEY || quote.kind === "reclaim")) {
            if (quote.asset === "USDC") draft.lastMainLamports = quote.retainedSol.lamports;
            else draft.lastMainLamports = String(quote.kind === "reclaim"
              ? BigInt(draft.lastMainLamports) + amount : BigInt(quote.retained.lamports));
          }
        });
        this.#dropBalances({ keepRegistrations: quote.asset === "USDC" });
        this.#emit({ type: "activity" });
        this.#emit({ type: "overview" });
      }
      return (await this.operationOutcome(id))!;
    };
    // The network's price is asked for once: the fee that is compared with the one shown is the fee that is paid.
    const once = () => feeQuote.run({ prices: new Map(), transferSizes: this.#transferSizes }, confirm);
    const move = () => key === MAIN_KEY ? this.#lock(MAIN_KEY, once)
      // Take the agent lock before main, as for other agent actions that need main funding.
      : this.#lock(`wallet:${agent!.id}`, () => sponsored ? this.#lock(MAIN_KEY, once) : once());
    // This yes goes like every other one: before the wallet's own calls, and through a refusal.
    return this.#first(() => approvedSend(move, () => quote.expiresAt - this.#now()));
  }

  async #checkTransferPending(quote: TransferQuote) {
    await this.#checkMoneyPending(quote.payer);
    if (quote.asset === "USDC" && quote.feePayer !== quote.payer) await this.#checkMoneyPending(quote.feePayer);
  }

  async #checkMoneyPending(payer: string) {
    // Seller setup uses the listing journal. Protect the same source and
    // destination balances even when the new request is a plain transfer.
    for (const agent of Object.values(this.#store.state.agents)) {
      if (payer !== this.mainAddress && payer !== agent.address) continue;
      for (const receipt of agent.earn.pendingListingSends ?? []) {
        const operation = receipt.operation;
        if (operation?.kind !== "funding") continue;
        if (operation.decision?.network && operation.decision.network !== this.#chain.network)
          throw new WalletError("NOT_ALLOWED", "The funding signature belongs to a different network.");
        const outcome = operation.decision ? await this.#chain.listingSendOutcome?.(receipt) :
          await this.#chain.reviewSendOutcome?.(receipt);
        if (outcome !== "landed" && outcome !== "failed") {
          // A funding sent as a journaled operation is released only by that
          // operation's own proof that it can never land.
          const sent = Object.values(this.#store.state.moneyOperations ?? {}).find(row => row.receipt.signature === receipt.signature);
          if (sent && (await this.operationOutcome(sent.id))?.state === "failed") continue;
          throw new WalletError("NOT_AVAILABLE", `Funding is awaiting confirmation. Check receipt ${receipt.signature}.`, { retryable: true });
        }
        this.#finishListingSend(agent.id, receipt.signature, outcome === "landed");
      }
    }
    for (const op of Object.values(this.#store.state.moneyOperations ?? {})) {
      const source = op.asset === "USDC" && this.#store.state.transferQuotes?.[op.id]?.quote.payer;
      if ((op.payer === payer || source === payer) && op.state === "pending" && (await this.operationOutcome(op.id))?.state === "pending")
        throw new WalletError("NOT_AVAILABLE", `Operation ${op.id} is awaiting confirmation. Check signature ${op.receipt.signature}.`, { retryable: true });
    }
  }

  // A legacy call cannot distinguish a retry from a second identical payment.
  async #legacyTransfer(request: TransferRequest & { asset: "SOL" }) {
    const binding = operationFingerprint([request.kind, request.agentId, request.to, request.amount === "all" ? "all" :
      "lamports" in request.amount ? ["lamports", request.amount.lamports] : ["cents", request.amount.usdCents]]);
    const id = await this.#lock("transfer:" + binding, async () => {
      const previous = this.#store.state.legacyTransfers?.[binding] ?? this.#store.archive.binding("legacy", binding);
      if (previous) throw new WalletError("APPROVAL_REQUIRED",
        `Check transfer receipt ${previous}, or review a new quote for a separate transfer.`);
      if (request.amount === "all") throw new WalletError("APPROVAL_REQUIRED",
        "Review a transfer quote for the exact recipient credit and network fee.");
      const quote = await this.quoteTransfer(request);
      this.#store.update(draft => { (draft.legacyTransfers ??= {})[binding] = quote.id; });
      return quote.id;
    });
    const outcome = await this.confirmTransfer(id);
    if (outcome.state !== "confirmed") throw new WalletError("NETWORK", `Transfer ${id} is ${outcome.state}. Check signature ${outcome.signature}.`);
    return { signature: outcome.signature };
  }

  async fundAgent(agentId: string, amount: AmountInput): Promise<AgentView> {
    await this.#legacyTransfer({ kind: "fund", asset: "SOL", agentId, amount });
    return this.#oneAgentView(agentId);
  }

  async reclaimFromAgent(agentId: string, amount: AmountInput | "all"): Promise<AgentView> {
    await this.#legacyTransfer({ kind: "reclaim", asset: "SOL", agentId, amount });
    return this.#oneAgentView(agentId);
  }

  async withdraw(to: string, amount: AmountInput | "all"): Promise<{ signature: string }> {
    return this.#legacyTransfer({ kind: "withdraw", asset: "SOL", to, amount });
  }

  // ------------------------------------------------------------ catalog

  /**
   * The marketplace's fee rate, in basis points: its share of every price.
   * Null when it cannot be read.
   */
  async #marketFeeBps(look?: Chain): Promise<number | null> {
    // A hire already has the config in its own batch. A list's earlier failure cannot veto it.
    if (!look && this.#feeRate && this.#now() < this.#feeRate.until) return this.#feeRate.bps;
    let bps: number | null = null;
    try {
      const config = await readProtocolConfig(look ?? this.#chain);
      bps = config.protocolFeeBps >= 0 && config.protocolFeeBps <= 10_000 ? config.protocolFeeBps : null;
    } catch {
      bps = null;
    }
    // A list can keep its last figure. A quote must verify its own fee.
    const shown = bps ?? this.#feeRate?.bps ?? null;
    const ttl = bps === null ? FEE_RATE_RETRY_MS : FEE_RATE_TTL_MS;
    this.#feeRate = { until: this.#now() + ttl, bps: shown };
    return look ? bps : shown;
  }

  /** Everything a list of services is described with, besides the services themselves. */
  async #serviceContext(rows: readonly CatalogRow[], waitMs: number, rate: number | null): Promise<ServiceContext> {
    const feeBps = await this.#marketFeeBps();
    const eligible = rows.filter(row => !row.recordPending).map(recordRow);
    // A prepared form or quote already has the panel's catalog. Do not start
    // another seller pass in the wallet just to repeat that record.
    const known = !eligible.length ? { record: null, reading: false }
      : !waitMs && this.#chain.network === "mainnet" ? this.#records.peek(eligible)
      : await this.#records.read(eligible, waitMs, feeBps);
    const byProvider = new Map<string, { listing: string; name: string }[]>();
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.listing)) continue;
      seen.add(row.listing);
      const list = byProvider.get(row.providerAgent) ?? [];
      list.push({ listing: row.listing, name: row.name });
      byProvider.set(row.providerAgent, list);
    }
    return { known, rate, feeBps, byProvider };
  }

  /**
   * What every job costs on top of its price and never comes back: the
   * deposit of the small marker that stays where the finished job's record
   * was, plus the fees of its transactions. Revision 9: the rest of the
   * record's deposit and the deposit behind the safety check of the request
   * come back when the job is tidied.
   */
  async networkFee(rateSnapshot?: number | null): Promise<Money> {
    const [marker, rate] = await Promise.all([
      this.#chain.getMinimumBalanceForRentExemption(getTaskMarkerSize()),
      rateSnapshot === undefined ? this.#displayRate() : rateSnapshot,
    ]);
    return money(marker + jobNetworkFees(this.#chain), rate);
  }

  async find(params: MethodParams<"market.find">) {
    return (await this.#discovery.search(params)).page;
  }

  #catalogRent?: bigint;
  async findPage(params: MethodParams<"market.find">): Promise<MethodResult<"market.find">> {
    const { page, rate } = await this.#discovery.search(params);
    if (!("recordCursor" in params) || this.#catalogRent === undefined)
      this.#catalogRent = await this.#chain.getMinimumBalanceForRentExemption(getTaskMarkerSize());
    return { ...page, discovery: DISCOVERY_CAPABILITY, networkFee: money(this.#catalogRent + jobNetworkFees(this.#chain), rate) };
  }

  /**
   * The services this wallet's own agents have on offer right now that the
   * marketplace's list does not show yet. That list is put together by the
   * marketplace's site and runs minutes behind: a service that just went on
   * offer, or came back when the app was opened, is missing from it for a
   * while, and one of the person's agents could not find another's. The
   * wallet knows its own, so it adds them.
   */
  async #ownServices(listed: readonly CatalogRow[]): Promise<CatalogRow[]> {
    const known = new Set(listed.map((row) => row.listing));
    const own: CatalogRow[] = [];
    for (const agent of Object.values(this.#store.state.agents)) {
      for (const offer of agentOffers(agent)) {
        if (offer.status !== "live" || offer.listing === null) continue;
        if (known.has(offer.listing as Address)) continue;
        const providerAgent = await this.#earn.marketplaceAgent(agent.id).catch(() => null);
        if (providerAgent === null) continue;
        const terms = storedTerms(offer);
        own.push({
          listing: offer.listing as Address,
          providerAgent,
          name: offer.name,
          category: offer.category,
          summary: offer.summary,
          description: offer.summary,
          tags: terms.tags,
          inputs: terms.inputs,
          outputs: terms.outputs,
          maxOpenJobs: terms.maxOpenJobs,
          operator: terms.operator,
          operatorFeeBps: terms.operatorFeeBps,
          terms: [],
          details: "ready",
          ...(offer.mint && {mint:offer.mint}),
          priceLamports: BigInt(offer.priceLamports),
          rating: null,
          ratingCount: 0,
          jobsDone: 0,
          deliverySecs: offer.deliverySecs > 0 ? offer.deliverySecs : null,
          specHashHex: offer.specHashHex,
        });
      }
    }
    return own;
  }

  // --------------------------------------------------------------- hire

  /**
   * Start a purchase for an agent. Returns once the job is posted, has
   * failed, or is waiting for a person's approval.
   */
  async hire(params: Pick<TermsInput, "deadline" | "reviewWindowSecs"> & PurchaseAttachments & {
    agentId: string;
    listing: string;
    request: string;
    maxPriceCents?: number;
    expectedPriceLamports?: string;
    expectedMint?: string | null;
    expectedSpecHash?: string;
    displayedLimitCents?: number;
    seen?: SeenService;
    listingAgreement?: ListingAgreement;
    acceptance?: string[];
    idempotencyKey?: string;
    askOwner?: true;
  }, quoteOnly = false): Promise<{ job: JobView; approval: ApprovalView | null }> {
    refuseReservedPurchase(params as unknown as Record<string, unknown>);
    if (childOwnsKey(this.#store.state, params.idempotencyKey))
      refuseChild("Use the existing supplier purchase in Market.");
    const fingerprint = jobIdentity(params, quoteOnly);
    return this.#singleJobCall(params.agentId, "hire", params.idempotencyKey, fingerprint, () => this.#hire(params, quoteOnly, fingerprint));
  }

  /** Why a service at its limit of open jobs refuses a hire, naming the buyer's own unfinished hire of it. */
  #busyServiceWords(listing: string, maxOpenJobs: number): string {
    const own = Object.values(this.#store.state.jobs).find((job) =>
      job.role === "buying" && !isRequest(job) && job.listing === listing && job.phase === "active" && job.outcome === null &&
      (job.chainStatus === null || job.chainStatus === "open" || job.chainStatus === "in_progress"));
    return busyServiceText(
      maxOpenJobs,
      own === undefined ? null : { title: own.title, refundAt: hireRefundAt(own), canCancel: own.chainStatus !== "in_progress" },
      this.#now(),
    );
  }

  // Same lifetime as the public catalog. Nothing here supplies chain
  // terms, account balances, or the user's permission to fund a job.
  readonly #forms = new Map<Address, {
    at: number; listing: Promise<CatalogRow | undefined>;
    availability: ReturnType<typeof readAvailability>;
  }>();

  async prepareHire(id: string, version?: string, provider?: string) {
    const listing = toAddress(id, "service");
    const hint = provider ? toAddress(provider, "provider") : undefined;
    const cache = this.#formListing(listing, version, hint);
    // Who approves a job's words is asked once here, so that the first yes after a start does not wait for it.
    if (!this.#approvers.length) void this.#moderatorsIn(this.#chain).catch(() => {});
    const [row] = await Promise.all([cache.listing, cache.availability]);
    if (row) this.#discovery.rememberListing(row, await this.#serviceContext([row], 0, null));
  }

  #formListing(listing: Address, version?: string, provider?: Address) {
    const at = this.#now(), known = this.#forms.get(listing);
    if (known && Math.abs(at - known.at) < 20_000) return known;
    const item = {
      at,
      listing: this.#services.listServices({ listing, ...(provider && { provider }) })
        .then(rows => rows.find(row => row.listing === listing)).catch(() => undefined),
      availability: readAvailability(this.#chain, listing, version).catch(() => undefined),
    };
    if (this.#forms.size >= 16) this.#forms.delete(this.#forms.keys().next().value!);
    this.#forms.set(listing, item);
    void item.listing.then(row => {
      if (!row || row.details !== "ready") {
        if (this.#forms.get(listing) === item) this.#forms.delete(listing);
      }
    });
    return item;
  }

  async #hire(params: Parameters<AgencWallet["hire"]>[0], quoteOnly: boolean, fingerprint: string): Promise<{ job: JobView; approval: ApprovalView | null }> {
    const agent = this.#agentRecord(params.agentId);
    refuseReservedPurchase(params as unknown as Record<string, unknown>);
    // As the marketplace will publish it, before anything is checked or quoted: the card shows what is published.
    const request = typeof params.request === "string" ? normalizeJobSpecText(params.request) : "";
    if (request.length === 0 || request.length > 4_000) {
      throw new WalletError("BAD_REQUEST", "Say what you want done, in up to 4,000 characters.");
    }
    const checks = publishedAcceptance(params.acceptance);
    const key = params.idempotencyKey?.trim() || null;
    const again = await this.#sameCall(agent.id, key, "hire", fingerprint, () => jobIdentity(params, quoteOnly, "raw"));
    if (again !== null) return again;

    const listing = toAddress(params.listing, "service");
    if (agentOffers(agent).some((offer) => offer.listing === listing)) {
      throw new WalletError("NOT_ALLOWED", "An agent cannot hire its own service.");
    }
    // Whoever asked waits for the card, so what it is made of comes in one look.
    const address = agent.address as Address;
    const form = quoteOnly ? this.#formListing(listing) : undefined;
    const taskId = values.randomId32();
    const [protocol] = await findProtocolConfigPda();
    const payers = quoteOnly && !this.ownerGuard ? [address, this.mainAddress] : [address];
    const keys = await Promise.all(payers.map(async owner => {
      const token = (quoteOnly && params.expectedMint === USDC) || !!agent.standing;
      return orderAccounts(owner, token ? await taskAddressFor(owner, taskId) : undefined, true);
    }));
    const accounts = [listing, protocol, ...keys.flat()];
    const cached = this.#discovery.operatorFor(listing);
    if (cached) accounts.push(toAddress(cached, "operator"));
    const [rate, look] = await Promise.all([this.#freshRate(true), atOnce(this.#chain, accounts)]);
    const terms = await readHireableListing(look, listing, (maxOpenJobs) => this.#busyServiceWords(listing, maxOpenJobs));
    const ceiling = params.displayedLimitCents === undefined ? params.maxPriceCents
      : Math.min(params.maxPriceCents ?? Infinity, params.displayedLimitCents);
    checkPriceLimit(terms.priceLamports, ceiling, rate, terms.mint);
    checkSeen(params.seen, terms, rate);
    if ((params.expectedMint ?? undefined) !== terms.mint || (terms.mint && (params.childPolicyDigest || params.expectedPriceLamports === undefined)))
      throw new WalletError("PRICE_CHANGED", "Review the service currency in Market before hiring.");
    if ((params.expectedPriceLamports !== undefined && params.expectedPriceLamports !== terms.priceLamports.toString()) ||
        (params.expectedSpecHash !== undefined && params.expectedSpecHash !== values.bytesToHex(terms.specHash))) {
      throw new WalletError("PRICE_CHANGED", "The service changed. Refresh its details and request a new quote.");
    }

    const duration = terms.deliverySecs;
    if (duration === null) throw new WalletError("NOT_AVAILABLE", "The seller must set a delivery period before this service can be quoted.");
    const jobTerms = resolveJobTerms(params, await look.clusterTime(), this.#config.reviewWindowSecs ?? DEFAULT_REVIEW_WINDOW_SECS, duration);
    const hashHex = values.bytesToHex(terms.specHash);
    let listingRow = form ? await form.listing : this.#discovery.currentCatalogRow(terms);
    // A direct hire can skip discovery. Bring the public terms read forward so any verified
    // description is available with the buyer's question, before the upload.
    const fresh = params.privateCommitment !== undefined || params.childPolicyDigest !== undefined;
    let missing = false;
    if (!form && !fresh && this.#services.servicePayload) {
      try { missing = !await this.#services.servicePayload(hashHex); }
      catch { missing = true; }
    }
    if (!form && (fresh || missing)) {
      const row = (await this.#services.listServices({ listing }).catch(() => [])).find(row => row.listing === listing);
      // Without an answer, what is already known of these exact terms still counts.
      listingRow = row ?? (fresh ? undefined : listingRow);
    }
    const changed = () => !!listingRow && (listingRow.mint !== terms.mint || listingRow.specHashHex !== hashHex);
    if (form && changed()) {
      // The form keeps its copy for a while, and the service was changed meanwhile. The marketplace is asked once more.
      if (this.#forms.get(listing) === form) this.#forms.delete(listing);
      listingRow = await this.#formListing(listing).listing;
    }
    if (changed()) throw new WalletError("PRICE_CHANGED", "The description changed. Refresh the listing.");
    const fulfilment = listingRow?.details === "ready" ? listingRow.fulfilment : undefined;
    if (terms.mint && fulfilment?.supplier) throw new WalletError("NOT_ALLOWED", "Supplier hires require a service priced in SOL.");
    if (rate !== null) serviceEconomics({ ...fulfilment, mint:terms.mint, priceLamports: terms.priceLamports, usdPerSol: rate,
      marketFeeBps: await this.#marketFeeBps(look), operatorFeeBps: terms.operatorFeeBps });
    if (params.childPolicyDigest && fulfilment?.supplier?.payingSeller !== (await readListing(look, listing))?.authority)
      throw new WalletError("PRICE_CHANGED", "The supplier funding authority changed. Refresh the listing.");
    const admission = await purchaseAdmission(params, this as Parameters<typeof purchaseAdmission>[1], fulfilment?.privateInputs === true, fulfilment?.supplier?.digest,
      params.privateCommitment === undefined ? undefined : (await readListing(look, listing))?.authority ?? null);
    const acceptance = purchaseCriteria(checks, admission);
    acceptance.push(...await this.#agreedOutputLine(params.outputs, admission));
    if (Object.keys(admission).length) jobTerms.admission = admission;
    const agreement = params.listingAgreement;
    const agreed = agreement && await this.#agreedTerms(agreement, listing, agent.address, look);
    if (agreed && agreed.version !== terms.version.toString())
      throw new WalletError("PRICE_CHANGED", "The listing changed. Request a fresh reply and quote.");
    // Bind the paying creator, who funds and reviews, next to the requester who agreed the terms.
    const payingCreator = agreed ? (this.ownerGuard ? agent.address : terms.mint ? this.mainAddress : await this.#hirePayerAddress(agent, terms.priceLamports)) : undefined;
    const approvedRequest = agreed ? request + agreedTermsBlock(agreed, payingCreator) : request;
    if (approvedRequest.length > 4000) throw new WalletError("BAD_REQUEST", "Shorten the request so the selected terms fit the brief.");
    // The service's name heads the published brief, so it is in the published form too.
    const title = normalizeJobSpecText(terms.name);
    const spec = buildJobSpec({ title, request: approvedRequest, acceptance, listing, terms: jobTerms });
    if (admission.privateInputs) spec.privateInputs = admission.privateInputs;
    if (agreed && payingCreator !== undefined) { spec.agreedTerms = { ...agreed, payingCreator }; jobTerms.inquiry = { ...agreed, payingCreator }; }
    const hash = await jobSpecHash(spec);
    const deposits = await purchaseDeposits(look, address);
    const floor = await look.getMinimumBalanceForRentExemption(0);
    const need = (terms.mint ? 0n : terms.priceLamports) + deposits.total + floor + await this.#serviceHold(agent.address);
    const agentBalance = await look.getBalance(address);
    const priceCents = terms.mint ? null : lamportsToCents(terms.priceLamports, rate);
    // Without a price the limit cannot be checked, so a person decides.
    // Standing limits decide with the exact costs, when the order is reserved (`#queueJob`).
    const withinLimit = agent.standing ? rate !== null : priceCents !== null && priceCents <= agent.policy.askAboveCents;
    const covered = !terms.mint ? agentBalance >= need : agent.standing !== undefined && !agreement &&
      (await this.#readBalancesNow("payment", address, undefined, undefined, look)).usdc >= terms.priceLamports;
    // Behind the owner's lock the agent pays for every order. With too little money the quote waits.
    const agentPays = covered || this.ownerGuard !== undefined;
    // Paid without a question only at a price the order names. Without one the person sees what the service costs now.
    const named = ceiling !== undefined || params.expectedPriceLamports !== undefined || params.seen !== undefined;
    const alone = !briefReview(params) && !agreement && !jobTerms.admission && !quoteOnly && params.askOwner !== true && withinLimit && covered && terms.operatorFeeBps === 0;
    const autonomous = named && alone;
    if (payingCreator !== undefined && payingCreator !== (agentPays ? agent.address : this.mainAddress))
      throw new WalletError("PRICE_CHANGED", "Who pays for this has changed. Request a new quote.");
    await checkHireOperator(terms.operator, terms.operatorFeeBps, agentPays ? agent.address as Address : this.mainAddress, taskId, this.#ownersIn(look));

    const now = this.#now();
    const jobId = newId("job");
    if (quoteOnly && listingRow) this.#discovery.rememberListing(listingRow, await this.#serviceContext([listingRow], 0, rate));
    const service = this.#discovery.describeHire(terms, rate, await this.#marketFeeBps());
    if (quoteOnly && this.#chain.network === "mainnet") {
      const saved = await form?.availability;
      const signal = saved?.identity.version === service.listingVersion ? saved
        : await readAvailability(look, listing, service.listingVersion).catch(() => undefined);
      if (signal && signal.identity.provider === (await readListing(look, listing))?.authority)
        service.availability = signal;
    }
    const record: JobRecord = {
      id: jobId,
      inputFingerprint: fingerprint,
      buyerMaxPriceCents: params.maxPriceCents ?? null,
      ...(alone && !named && { unpriced: true as const }),
      ...(params.maxPriceCents !== undefined && { maxPriceCents: params.maxPriceCents }),
      terms: jobTerms,
      ...(listingRow?.details === "ready" && { fulfilment: fulfilment ?? {} }),
      role: "buying",
      kind: "hire",
      agentId: agent.id,
      createdAt: now,
      updatedAt: now,
      idempotencyKey: key,
      listing,
      providerAgent: terms.providerAgent,
      title,
      request: approvedRequest,
      ...(agreement && { listingAgreement: structuredClone(agreement) }),
      acceptance,
      ...(terms.mint && {mint:terms.mint}),
      priceLamports: terms.priceLamports.toString(),
      expectedVersion: terms.version.toString(),
      listingSpecHashHex: values.bytesToHex(terms.specHash),
      payer: null,
      taskIdHex: values.bytesToHex(taskId),
      task: null,
      jobSpec: spec,
      jobSpecHashHex: hash.hex,
      jobSpecUri: null,
      phase: autonomous ? "cleared" : "needs_approval",
      hireAttemptAt: null,
      hiredAt: null,
      chainStatus: null,
      deadline: null,
      reviewDeadlineAt: null,
      autoRefundAt: null,
      outcome: null,
      changesRequested: false,
      result: null,
      rating: null,
      tidied: false,
      signatures: {},
      changes: [],
      error: null,
    };

    const price = quoteOnly && (!terms.mint || params.expectedMint === USDC) ? { chain: look, rate, accounts } : undefined;
    return this.#queueJob(record, agentPays ? "agent" : "main", service, rate, quoteOnly, undefined, price);
  }

  #jobPayerName(job: JobRecord) {
    return job.payer === "agent" ? this.#store.state.agents[job.agentId]?.name ?? "The agent" : "Your main balance";
  }

  #jobSolShortfall(job: JobRecord) {
    return `${this.#jobPayerName(job)} needs more SOL for rent and network fees.`;
  }

  /** `quoting` behind the owner's lock: a payer that is short of USDC still gets its quote, marked `short`. */
  async #jobDeposits(job: JobRecord, payer: Address, look = this.#chain, rent?: (space: number) => bigint, quoting = false): Promise<JobDeposits & { payerSol?: bigint; short?: boolean }> {
    if (!job.terms?.contest) {
      const task = job.mint ? await taskAddressFor(payer, values.hexToBytes(job.taskIdHex)) : undefined;
      const costs = await (isRequest(job) ? requestDeposits : purchaseDeposits)(look, payer, job.mint ? undefined : rent, task);
      // The card of the job shows this as well (`#firstRecordCost`).
      this.#recordCosts.set(job.mint ? `token:${payer}` : payer, { lamports: costs.cancellationRent, at: this.#now() });
      if (job.mint) {
        if (job.mint !== USDC) throw new WalletError("NOT_ALLOWED", "Unsupported job currency.");
        const accounts = await this.#readBalancesNow("payment", payer, undefined, undefined, look);
        const label = payer === this.mainAddress ? "your main balance" : `${this.#agentRecord(job.agentId).name}'s balance`;
        const short = quoting && accounts.usdc < BigInt(job.priceLamports);
        costs.total += await tokenRent(look, accounts, BigInt(job.priceLamports), task!, label, short);
        return { ...costs, payerSol: accounts.sol, ...(short && { short }) };
      }
      return costs;
    }
    const posts = payer !== this.mainAddress && job.agentId !== "";
    if (posts) await this.#earn.knowRegistration(job.agentId, payer, () => this.#registeredBefore(job.agentId));
    const registrationId = posts ? this.#earn.contestRegistrationId(job.agentId, job.taskIdHex) : job.taskIdHex;
    const costs = await contestPostCosts(look, payer, registrationId);
    if (job.contestRegistration && JSON.stringify(job.contestRegistration) !== JSON.stringify(costs.registration)) {
      throw new WalletError("PRICE_CHANGED", "The creator registration changed. Request a new quote.");
    }
    if (!job.contestRegistration) job.contestRegistration = costs.registration;
    return costs;
  }

  /** The approvers as this wallet saw them last. A look reads their records with the rest, and the gate then checks who counts now. */
  #approvers: readonly Address[] = [];

  async #moderatorsIn(look: Chain): Promise<ListingModerators> {
    const moderators = await candidateModerators(look, this.#services);
    this.#approvers = moderators.candidates;
    return moderators;
  }

  /** Everything the checks of an order go by, in one look, and the price of SOL in the same moment. */
  async #lookAtOrder(job: JobRecord, payer: Address, more: readonly Address[] = [], signing = false): Promise<OrderLook> {
    const task = job.mint ? await taskAddressFor(payer, values.hexToBytes(job.taskIdHex)) : undefined;
    const [[protocol], accounts] = await Promise.all([findProtocolConfigPda(), orderAccounts(payer, task, !isRequest(job))]);
    const service = isRequest(job) ? [] : [job.listing, ...(job.terms?.hire?.operator ? [job.terms.hire.operator] : [])] as Address[];
    // The price first: it asks for the clock as well, and both looks then share it.
    const keys = [...accounts, protocol, ...service, ...more];
    const fundingTask = task ?? (signing ? await taskAddressFor(payer, values.hexToBytes(job.taskIdHex)) : undefined);
    const read = () => Promise.all([this.#freshRate(true),
      signing ? signingLook(this.#chain, keys, payer, fundingTask) : atOnce(this.#chain, keys)]);
    const [rate, chain] = await (task && isRequest(job) ? readFor("request", read) : read());
    return { chain, rate };
  }

  #recentPriceLook(token = false) {
    const kept = this.#priceLook, now = this.#now();
    if (kept && (!token || kept.token) && kept.revision === this.#balanceRevision && now >= kept.at && now - kept.at < PRICE_LOOK_MS) return kept.look;
    return undefined;
  }

  /** What a price of a request from the main balance goes by: the balance, the marketplace's settings and the price of SOL. A yes reads it all afresh. */
  #lookAtPrice(token: boolean): Promise<PriceLook> {
    const kept = this.#recentPriceLook(token);
    if (kept) return kept;
    const now = this.#now();
    const look = (async () => {
      // Leave space for the clock and price in the eight-account batch on SOL quotes.
      const payer = this.mainAddress as Address, [[protocol], order] = await Promise.all([findProtocolConfigPda(), orderAccounts(payer, undefined, false)]);
      const accounts = [...order, protocol];
      if (token) accounts.push((await allowlist())[0], USDC, await ata(payer));
      const read = () => Promise.all([this.#freshRate(true), atOnce(this.#chain, accounts)]);
      const [rate, chain] = await (token ? readFor("request", read) : read());
      return { rate, chain, accounts };
    })();
    this.#priceLook = { at: now, revision: this.#balanceRevision, token, look };
    look.catch(() => { if (this.#priceLook?.look === look) this.#priceLook = undefined; });
    return look;
  }

  /** What the agent's own balance lacks for an order that waits although the limits cover it, or null when nothing is missing. */
  async #missingMoney(job: JobRecord, deposits: bigint): Promise<string | null> {
    if (job.payer !== "agent") return null;
    const { sol, usdc } = lacking(job, deposits, await this.#spendable(job));
    const add = [...(usdc > 0n ? [usdcText(usdc)] : []),
      // Rounded up to a figure a person can type.
      ...(sol > 0n ? [solText((sol + 99_999n) / 100_000n * 100_000n)] : [])];
    return add.length === 0 ? null : `${AGENT_SHORT} Add ${add.join(" and ")}, then approve this quote.`;
  }

  /** What the agent can spend on its order now: its balance without the network's minimum and what its live service keeps aside. */
  async #spendable(job: JobRecord): Promise<Spendable> {
    const address = this.#agentRecord(job.agentId).address as Address;
    const [{ sol, usdc }, floor, hold] = await Promise.all([
      job.mint ? this.#readBalancesNow("payment", address) : this.#chain.getBalance(address).then(sol => ({ sol, usdc: 0n })),
      this.#floor(), this.#serviceHold(address)]);
    return { sol: sol - floor - hold, usdc };
  }

  /** Behind the owner's lock a waiting quote says what the paying agent's balance lacks for it at this moment. */
  async #withMissing(view: ApprovalView, reads = new Map<string, Promise<Spendable | null>>()): Promise<ApprovalView> {
    const job = this.#store.state.jobs[view.jobId];
    if (!this.ownerGuard || job?.payer !== "agent" || job.phase !== "needs_approval" || !job.approvedCosts) return view;
    // A quote can be read without the network too, then without this. Quotes that are read together share one look.
    const key = `${job.agentId} ${job.mint ?? ""}`;
    if (!reads.has(key)) reads.set(key, reviewRead(this.#spendable(job)));
    const has = await reads.get(key)!;
    if (has === null) return view;
    const { sol, usdc } = lacking(job, BigInt(job.approvedCosts.total), has), rate = this.#store.state.approvals[view.id]?.quoteRate ?? null;
    return { ...view, missing: { ...(sol > 0n && { sol: money(sol, rate) }), ...(usdc > 0n && { usdc: money(usdc, null, USDC) }) } };
  }

  async #queueJob(record: JobRecord, preferred: "main" | "agent", service: ServiceView | null, rate: number | null, panel: boolean, replaces?: string, price?: PriceLook) {
    const [protocol] = await findProtocolConfigPda();
    const funding = async (payer: "main" | "agent") => {
      const address = payer === "main" ? this.mainAddress : this.#agentRecord(record.agentId).address as Address;
      const task = record.mint ? await taskAddressFor(address, values.hexToBytes(record.taskIdHex)) : undefined;
      const accounts = [protocol, ...await orderAccounts(address, task, !isRequest(record))];
      const look = await atOnce(price ? beforeItIsMade(price.chain, accounts.filter(key => !price.accounts.includes(key))) : this.#chain, accounts);
      const rent = service || record.mint === USDC ? await readHireRent(look) : undefined;
      const deposits = await this.#jobDeposits(record, address, look, rent?.minimumBalance, this.ownerGuard !== undefined).catch(error => {
        // The exact USDC shortfall discloses the owner's balance to the requesting agent.
        if (payer !== preferred && error instanceof WalletError && error.code === "NOT_ENOUGH_MONEY")
          throw new WalletError(error.code, MAIN_REWARD_SHORT);
        throw error;
      });
      if (record.mint && (isRequest(record) || payer === "agent")) {
        // Use the SOL row from the same read that verified the USDC reward.
        const need = deposits.total + await look.getMinimumBalanceForRentExemption(0) + await this.#serviceHold(address);
        if (deposits.payerSol === undefined || deposits.payerSol < need) {
          if (!this.ownerGuard) throw new WalletError("NOT_ENOUGH_MONEY", this.#jobSolShortfall({ ...record, payer }));
          deposits.short = true;
        }
      }
      return { payer, deposits, look, rent };
    };
    const { payer, deposits, look, rent } = await funding(preferred).catch(error => {
      // Only a new agent post can change payer. Reprice the whole job for main, including its own rent.
      if (preferred !== "agent" || record.mint !== USDC || !isRequest(record) || replaces ||
          !(error instanceof WalletError) || error.code !== "NOT_ENOUGH_MONEY") throw error;
      return funding("main");
    });
    const { protocolFeeBps } = await this.#orderConfig(look, deposits), chainNow = await look.clusterTime();
    if (payer !== preferred || deposits.short) record.phase = "needs_approval";
    if (!record.terms || record.terms.deadline <= chainNow) {
      throw new WalletError("NOT_AVAILABLE", "The delivery deadline has passed. Choose a new deadline.");
    }
    const now = this.#now();
    const remainingDeliveryMs = (record.terms.deadline - chainNow) * 1000;
    const expiresAt = now + Math.min(this.#config.approvalTtlMs ?? 30 * 60_000, remainingDeliveryMs);
    const approvalId = newId("ok");
    const name = record.agentId === "" ? "You" : this.#agentRecord(record.agentId).name;
    const { job, approval } = buildJobQuote(record, {
      approvalId, payer, service, deposits, protocolFeeBps, rate, now, expiresAt, ...(rent && { rentTerms: rent.hex }),
    });
    if (record.terms.contest) {
      Object.assign(approval, await entrantCosts(this.#chain));
      if (payer === "agent" && rate !== null) {
        const allIn = microcents(BigInt(job.priceLamports) + jobCosts(deposits).extra, rate);
        const agent = this.#agentRecord(record.agentId);
        const remaining = remainingJobMicrocents(agent, this.#dayNow(), job.id);
        job.contestOverage = (allIn > remaining ? allIn - remaining : 0n).toString();
        approval.contestOverage = job.contestOverage;
        job.contestOverBudget = allIn > remaining;
        approval.contestOverBudget = job.contestOverBudget;
      }
    }
    const weighed = rate === null ? null : this.#priceOut(rate);
    const spend = payer === "agent" && weighed !== null ? jobSpend(job, jobCosts(deposits).extra, weighed, this.#paysHires(job.agentId)) : null;
    const limits = spend && { order: orderFacts(job), rates: [weighed!], now: chainNow * 1000 };
    if (job.phase === "cleared" && spend) {
      await this.#checkRecords(job.agentId);
      await this.#knowDay();
      const allowed = await this.#lock(this.#payerLock(job), async () => this.#store.update(draft => {
        if (!reserveJobSpend(draft.agents[job.agentId]!, job.id, spend.charge, spend.price, this.#dayNow(), false, limits!)) return false;
        draft.jobs[job.id] = job;
        draft.approvals[approvalId] = { ...approval, status: "approved" };
        return true;
      }));
      if (allowed) {
        await this.#advance(job.id);
        const pending = this.#store.state.approvals[approvalId]!;
        return { job: await this.#jobView(this.#jobRecord(job.id), false), approval: pending.status === "pending" ? await this.#withMissing(approvalView(pending, name, rate)) : null };
      }
      job.phase = "needs_approval";
    }
    const standing = job.agentId === "" ? undefined : this.#agentRecord(job.agentId).standing;
    if (standing) approval.outsideLimits = (limits && orderRefusal(standing, limits.order, limits.rates, limits.now)) ??
      await this.#missingMoney(job, deposits.total).catch(() => null) ?? (job.unpriced ? "No price was named for this service, so the owner decides." : "The owner decides about this purchase.");
    else if (job.mint && spend && overJobLimit(this.#agentRecord(job.agentId), job.id, spend.charge, spend.price, this.#dayNow()))
      approval.spendLimitExceeded = true;
    if (panel) {
      // Drafts shown while typing cannot appear as jobs or spend. A restart invalidates them.
      for (const [id, draft] of this.#panelQuotes) {
        if (draft.approval.expiresAt <= now) this.#panelQuotes.delete(id);
      }
      const oldest = this.#panelQuotes.keys().next().value;
      if (oldest && this.#panelQuotes.size >= 128) this.#panelQuotes.delete(oldest);
      this.#panelQuotes.set(approvalId, { job, approval });
      if (this.#chain.warmPrice && !job.terms?.contest) {
        const owner = payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
        // A new task has no fee history. Every request competes for the same payer.
        this.#chain.warmPrice(owner, isRequest(job) ? undefined : await taskAddressFor(owner, values.hexToBytes(job.taskIdHex)));
      }
    } else {
      // Keep drafts local. Only a refusal needs the public rules version.
      // Approval still asks the scanner, even after a clean local check.
      if (job.agentId && !replaces) {
        try { await this.#checkJobWords(job, checkDraftWords); }
        catch (error) {
          if (error instanceof WordCheckError && error.code === "NOT_ALLOWED") {
            let current = false;
            try { current = await this.#services.sameScannerRules?.() === true; }
            catch { /* Leave the decision to the approval check. */ }
            if (current) throw error;
          }
        }
      }
      this.#store.update(draft => {
        draft.jobs[job.id] = job;
        if (replaces) {
          if (draft.approvals[replaces]?.status !== "pending") throw new WalletError("NOT_AVAILABLE", "The original quote expired.");
          draft.approvals[replaces]!.status = "expired";
        } else admitWaitingRequest(draft, job.agentId, now);
        draft.approvals[approvalId] = approval;
      });
      this.#emit({ type: "approval", approvalId });
      this.#emit({ type: "job", jobId: record.id });
      this.#emit({ type: "overview" });
    }
    return {
      job: await this.#jobView(job, record.agentId === ""),
      approval: {
        ...await this.#withMissing(approvalView(approval, name, rate)),
        ...(panel && isRequest(job) && this.#chain.prepareSigning && { parallelPosts: 2 }),
      },
    };
  }

  /**
   * The job an earlier call with the same key started, as that call answered
   * it: a call delivered twice hires or posts once.
   */
  async #sameCall(
    agentId: string,
    key: string | null,
    kind: "hire" | "request",
    fingerprint?: string,
    rawFingerprint?: () => string,
  ): Promise<{ job: JobView; approval: ApprovalView | null } | null> {
    if (key === null) return null;
    const panel = Array.from(this.#panelQuotes.values()).find(({ job }) => job.agentId === agentId && job.idempotencyKey === key && job.kind === kind);
    if (panel && panel.approval.expiresAt > this.#now()) {
      if (fingerprint) this.#checkFingerprint(panel.job.inputFingerprint, fingerprint);
      const name = agentId === "" ? "You" : this.#agentRecord(agentId).name;
      return { job: await this.#jobView(panel.job, true), approval: approvalView(panel.approval, name, panel.approval.quoteRate ?? null) };
    }
    const existing = Object.values(this.#store.state.jobs).find(
      (job) => job.agentId === agentId && job.idempotencyKey === key && (job.kind ?? "hire") === kind,
    ) ?? this.#store.purchase(JSON.stringify([agentId, kind, key]));
    if (existing === undefined) return null;
    if (fingerprint && existing.inputFingerprint !== fingerprint) {
      this.#checkFingerprint(existing.inputFingerprint, rawFingerprint?.() ?? fingerprint);
    }
    const approval = Object.values(this.#store.state.approvals).find(
      (entry) => entry.jobId === existing.id && entry.status === "pending",
    );
    // An owner re-entering the same panel request joins the original decision,
    // including one still publishing its brief.
    if (existing.approvalId && agentId === "" && this.#locks.has(`decision:${existing.approvalId}`)) {
      await this.#locks.get(`decision:${existing.approvalId}`);
      return { job: await this.#jobView(this.#jobRecord(existing.id), true), approval: null };
    }
    const rate = await this.#displayRate();
    const name = agentId === "" ? "You" : this.#store.state.agents[agentId]?.name ?? "An agent";
    return {
      job: await this.#jobView(existing, agentId === ""),
      approval: approval === undefined ? null : await this.#withMissing(approvalView(approval, name, rate)),
    };
  }

  sellerOperation(agentId: string, quoteId: string) {
    const receipt = sellerReceipt(this.#agentRecord(agentId), quoteId) ?? this.#store.archive.seller(agentId, quoteId) ?? null;
    if (receipt && receipt.network !== this.#chain.network)
      throw new WalletError("NOT_ALLOWED", "This seller receipt belongs to a different network.");
    return receipt;
  }

  async callOutcome(agentId: string, kind: "hire" | "request", key: string) {
    const method = kind === "hire" ? "hire" : agentId === "" ? "postFromBalance" : "post";
    const saved = this.#store.purchaseBinding(JSON.stringify([agentId, method, key.trim()]));
    const network = typeof saved === "object" ? saved.network : null;
    if (network && network !== this.#chain.network) throw new WalletError("NOT_ALLOWED", "This purchase belongs to a different network.");
    const result = await this.#sameCall(agentId, key.trim(), kind);
    if (!result) throw new WalletError("NOT_FOUND", "There is no saved outcome for this call.");
    const job = this.#store.state.jobs[result.job.id] ?? this.#store.purchase(JSON.stringify([agentId, kind, key.trim()]));
    const settle = job && await this.#foreignSettlement(job);
    return { ...result, receipt: job ? { operationId: key.trim(), network, agentId, kind,
      payer: job.payer === "main" ? this.mainAddress : job.payer === "agent" ? this.#agentRecord(agentId).address : null,
      listing: job.listing, task: job.task, jobId: job.id, ...(job.mint ? {price:money(job.priceLamports,null,job.mint)} : {priceLamports: job.priceLamports}), terms: job.terms,
      request: job.request, acceptance: job.acceptance, jobSpecUri: job.jobSpecUri, jobSpecHashHex: job.jobSpecHashHex,
      fingerprint: job.inputFingerprint, signatures: { ...job.signatures, ...(settle && { settle }) }, status: result.job.status } : null };
  }

  /**
   * The transaction that settled a job this wallet did not settle itself: the marketplace paid it when its review time
   * ended, or the other side closed it. Looked for when its receipt is asked for, and behind the owner's lock also when the
   * job is opened, which does not wait for it, at most once in PAYMENT_LOOK_MS, and kept with the job and its line in the
   * activity once it is there.
   */
  async #foreignSettlement(job: JobRecord): Promise<string | null> {
    // In a wallet without the lock this read stays as it is.
    const look = this.ownerGuard ? this.#chain.findEndSignature : this.#chain.findSettlementSignature;
    if (job.outcome === null || job.task === null || job.terms?.contest || !look ||
        job.signatures.accept || job.signatures.cancel || job.signatures.settle ||
        Math.abs(this.#now() - (this.#paymentLooks.get(job.id) ?? 0)) < PAYMENT_LOOK_MS) return null;
    this.#paymentLooks.set(job.id, this.#now());
    const signature = await look(job.task as Address).catch(error => {
      this.#log(`job ${job.id} settlement lookup: ${describeError(error)}`);
      return null;
    });
    if (!signature || this.#closed) return null;
    this.#store.update(draft => {
      const entry = draft.jobs[job.id];
      if (entry) entry.signatures.settle ??= signature;
      for (const row of draft.activity) if ((row.kind === "paid" || row.kind === "refunded") && row.jobId === job.id) row.signature ??= signature;
    });
    this.#emit({ type: "job", jobId: job.id });
    this.#emit({ type: "activity" });
    return signature;
  }

  // --------------------------------------------------------------- post

  /** What a request asks for and pays, checked the same way for an agent and for the person. */
  async #requestTerms(params: TermsInput & {
    request: string;
    reward: PriceInput;
    deadlineDays?: number;
    acceptance?: string[];
  }, look?: (token: boolean) => Promise<PriceLook>): Promise<RequestTerms> {
    // As the marketplace will publish it, before anything is checked or quoted: the card shows what is published.
    const request = typeof params.request === "string" ? normalizeJobSpecText(params.request) : "";
    if (request.length === 0 || request.length > 4_000) {
      throw new WalletError("BAD_REQUEST", "Say what you need, in up to 4,000 characters.");
    }
    const acceptance = publishedAcceptance(params.acceptance);
    const price = await look?.(typeof params.reward === "object" && params.reward !== null && "mint" in params.reward);
    const [clock, rate] = price ? [await price.chain.clusterTime(), price.rate] : await Promise.all([this.#chain.clusterTime({ fresh: true }), this.#freshRate(true)]);
    const terms = resolveJobTerms(params, clock, this.#config.reviewWindowSecs ?? DEFAULT_REVIEW_WINDOW_SECS, null);
    if (typeof params.reward !== "object" || params.reward === null) {
      throw new WalletError("BAD_REQUEST", "Say what the request pays.");
    }
    if ("mint" in params.reward && terms.contest) throw new WalletError("NOT_ALLOWED", "USDC jobs are for one worker only. Use SOL for a contest.");
    if (terms.contest && rate === null) throw new WalletError("NETWORK", "Dollar prices are unavailable. Refresh the contest quote.");
    const rewardLamports = "mint" in params.reward ? tokenInput(params.reward) : "usdCents" in params.reward && rate !== null
      ? ceilingLamports(params.reward.usdCents, rate) : await this.#toLamports(params.reward, rate);
    if (!("mint" in params.reward) && rewardLamports < MIN_OFFER_PRICE_LAMPORTS) {
      throw new WalletError("BAD_REQUEST", "That reward is too small to post.");
    }
    return {
      title: requestTitle(request),
      request,
      acceptance,
      rewardLamports,
      ...("mint" in params.reward && {mint:USDC}),
      rate,
      deliverWithinSecs: terms.deadline - clock,
      terms,
    };
  }

  async #requestRecord(
    agentId: string,
    key: string | null,
    terms: RequestTerms,
    phase: "cleared" | "needs_approval",
    payer: "agent" | "main" | null,
  ): Promise<JobRecord> {
    const now = this.#now();
    // A draft of what will be published; the published one replaces it.
    const spec = buildJobSpec({
      title: terms.title,
      terms: terms.terms,
      request: terms.request,
      acceptance: terms.acceptance,
      listing: null,
    });
    if (terms.terms.admission?.privateInputs) spec.privateInputs = terms.terms.admission.privateInputs;
    return {
      id: newId("job"),
      // A dollar reward is converted once, at the quote. The quoted lamports are the price.
      buyerMaxPriceCents: null,
      role: "buying",
      kind: "request",
      agentId,
      createdAt: now,
      updatedAt: now,
      idempotencyKey: key,
      listing: "",
      providerAgent: "",
      title: terms.title,
      terms: terms.terms,
      request: terms.request,
      acceptance: terms.acceptance,
      ...(terms.mint && {mint:terms.mint}),
      priceLamports: terms.rewardLamports.toString(),
      deliverWithinSecs: terms.deliverWithinSecs,
      requestDeadline: terms.terms.deadline,
      expectedVersion: "0",
      listingSpecHashHex: "",
      payer,
      taskIdHex: values.bytesToHex(values.randomId32()),
      task: null,
      jobSpec: spec,
      jobSpecHashHex: (await jobSpecHash(spec)).hex,
      jobSpecUri: null,
      phase,
      hireAttemptAt: null,
      hiredAt: null,
      chainStatus: null,
      deadline: null,
      reviewDeadlineAt: null,
      autoRefundAt: null,
      outcome: null,
      changesRequested: false,
      result: null,
      rating: null,
      tidied: false,
      signatures: {},
      changes: [],
      error: null,
    };
  }

  /**
   * Post a request for anyone to take, as an agent paying from its own
   * money. Within its daily budget, and when its money covers the reward and
   * the deposits, it is posted at once; otherwise it waits for the person, as
   * a hire does. Returns once it is posted, has failed, or waits.
   */
  async post(params: TermsInput & {
    agentId: string;
    request: string;
    reward: PriceInput;
    deadlineDays?: number;
    acceptance?: string[];
    idempotencyKey?: string;
    askOwner?: true;
  }): Promise<{ job: JobView; approval: ApprovalView | null }> {
    const fingerprint = jobIdentity(params, false);
    return this.#singleJobCall(params.agentId, "post", params.idempotencyKey, fingerprint, () => this.#post(params, fingerprint));
  }

  async #post(params: Parameters<AgencWallet["post"]>[0], fingerprint: string): Promise<{ job: JobView; approval: ApprovalView | null }> {
    const agent = this.#agentRecord(params.agentId);
    refuseReservedPurchase(params as unknown as Record<string, unknown>);
    const key = params.idempotencyKey?.trim() || null;
    const again = await this.#sameCall(agent.id, key, "request", fingerprint, () => jobIdentity(params, false, "raw"));
    if (again !== null) return again;
    const terms = await this.#requestTerms(params);
    const admission = await purchaseAdmission(params, this as Parameters<typeof purchaseAdmission>[1], true, undefined);
    terms.acceptance = purchaseCriteria(terms.acceptance, admission);
    terms.acceptance.push(...await this.#agreedOutputLine(params.outputs, admission));
    if (Object.keys(admission).length) terms.terms.admission = admission;
    const rate = terms.rate;
    if (terms.mint) {
      // Try the agent first. A shortfall in either currency requires a separate main-balance approval.
      const record = await this.#requestRecord(agent.id, key, terms, rate === null || params.askOwner === true || briefReview(params) ? "needs_approval" : "cleared", "agent");
      record.inputFingerprint = fingerprint;
      return this.#queueJob(record, "agent", null, rate, false);
    }
    const deposits = await (terms.terms.contest
      ? contestPostCosts(this.#chain, agent.address as Address, "") : requestDeposits(this.#chain, agent.address as Address));
    const floor = await this.#floor();
    const need = terms.rewardLamports + deposits.total + floor + await this.#serviceHold(agent.address);
    const agentBalance = await this.#chain.getBalance(agent.address as Address);
    const rewardCents = lamportsToCents(terms.rewardLamports, rate);
    // Without a price the budget cannot be checked, so a person decides.
    const withinLimit = agent.standing ? rate !== null : rewardCents !== null && rewardCents <= agent.policy.askAboveCents;
    const covered = agentBalance >= need;
    const autonomous = !terms.terms.contest && !briefReview(params) && params.askOwner !== true && withinLimit && covered;
    const record = await this.#requestRecord(
      agent.id,
      key,
      terms,
      autonomous ? "cleared" : "needs_approval",
      autonomous ? "agent" : null,
    );
    record.inputFingerprint = fingerprint;
    if ("usdCents" in params.reward) record.maxPriceCents = params.reward.usdCents;
    return this.#queueJob(record, covered || this.ownerGuard ? "agent" : "main", null, rate, false);
  }

  /** Legacy direct creation is refused even for an owner connection. */
  async postFromBalance(_params: TermsInput & { request: string; reward: PriceInput; acceptance?: string[]; idempotencyKey?: string }): Promise<JobView> {
    throw new WalletError("NOT_ALLOWED", "Request a quote and approve its ID before posting.");
  }

  async quotePost(params: Parameters<AgencWallet["postFromBalance"]>[0]) {
    if (this.ownerGuard) throw new WalletError("NOT_ALLOWED", "Your own balance pays for no orders here. Let the bot post the request.");
    return this.#balanceRequest(params, true);
  }

  async #balanceRequest(params: Parameters<AgencWallet["postFromBalance"]>[0], quoteOnly: boolean) {
    const fingerprint = jobIdentity(params, quoteOnly);
    return this.#singleJobCall("", "postFromBalance", params.idempotencyKey, fingerprint, () => this.#postFromBalance(params, quoteOnly, fingerprint));
  }

  async #postFromBalance(params: Parameters<AgencWallet["postFromBalance"]>[0], quoteOnly: boolean, fingerprint: string) {
    refuseReservedPurchase(params as unknown as Record<string, unknown>);
    const key = params.idempotencyKey?.trim() || null;
    const again = await this.#sameCall("", key, "request", fingerprint, () => jobIdentity(params, quoteOnly, "raw"));
    if (again !== null) return again;
    const kept = this.#priceLook;
    try { return await this.#priceRequest(params, quoteOnly, key, fingerprint); }
    catch (error) {
      const older = kept !== undefined && this.#priceLook === kept;
      this.#priceLook = undefined;
      // Money can have come in since the look of an earlier price.
      if (older && error instanceof WalletError && error.code === "NOT_ENOUGH_MONEY") return this.#priceRequest(params, quoteOnly, key, fingerprint);
      throw error;
    }
  }

  async #priceRequest(params: Parameters<AgencWallet["postFromBalance"]>[0], quoteOnly: boolean, key: string | null, fingerprint: string) {
    let look: PriceLook | undefined;
    const terms = await this.#requestTerms(params, async token => look = await this.#lookAtPrice(token));
    const admission = await purchaseAdmission(params, this as Parameters<typeof purchaseAdmission>[1], true, undefined);
    terms.acceptance = purchaseCriteria(terms.acceptance, admission);
    terms.acceptance.push(...await this.#agreedOutputLine(params.outputs, admission));
    if (Object.keys(admission).length) terms.terms.admission = admission;
    // A contest has costs of its own. They are read for it alone.
    const price = terms.terms.contest ? undefined : look, chain = price?.chain ?? this.#chain;
    // Said at once here; checked again just before anything is sent.
    if (terms.terms.contest && !quoteOnly) throw new WalletError("NOT_ALLOWED", "Review the contest quote before posting.");
    if (terms.mint) {
      const record = await this.#requestRecord("", key, terms, "needs_approval", "main");
      record.inputFingerprint = fingerprint;
      return this.#queueJob(record, "main", null, terms.rate, true, undefined, price);
    }
    const deposits = await (terms.terms.contest ? contestPostCosts(chain, this.mainAddress, "") : requestDeposits(chain, this.mainAddress));
    const floor = await chain.getMinimumBalanceForRentExemption(0);
    const need = terms.rewardLamports + deposits.total + floor;
    const balance = await chain.getBalance(this.mainAddress);
    if (balance < need) {
      const rate = await this.#displayRate();
      throw new WalletError(
        "NOT_ENOUGH_MONEY",
        `There is not enough in your balance. This needs ${formatMoney(money(need, rate))} and you have ${formatMoney(money(balance, rate))}.`,
      );
    }
    const record = await this.#requestRecord("", key, terms, "needs_approval", "main");
    record.inputFingerprint = fingerprint;
    if ("usdCents" in params.reward) record.maxPriceCents = params.reward.usdCents;
    return this.#queueJob(record, "main", null, terms.rate, true, undefined, price);
  }

  /**
   * Pay for a safety check the marketplace handed back. The transaction was
   * built by the approver: it is checked against what was asked for, signed
   * with the paying wallet's key, and sent. `sending` runs once it is signed,
   * just before it goes out, with everything it costs, so the caller can note
   * that a payment may be on its way, or stop it.
   */
  async #payApproval(
    payer: KeyPairSigner,
    payment: ApprovalPayment,
    target: ApprovalTarget,
    sending: (lamports: bigint, deposit: bigint) => void | Promise<void>,
    prices?: Map<string, bigint>,
    maximumFee = approvalFeeLimit(this.#chain),
    /** The look this payment was checked in, a moment ago. */
    look = this.#chain,
  ): Promise<string> {
    // A record by anyone else would not be accepted afterwards, so paying for
    // one would be money for nothing.
    const accepted = (await this.#moderatorsIn(look)).candidates;
    if (!accepted.includes(payment.moderator)) {
      throw new WalletError(
        "NETWORK",
        "The marketplace's safety check sent back something that cannot be trusted. Nothing was paid.",
        { retryable: false },
      );
    }
    const check = () => signApproval(look, payer, payment, target, maximumFee);
    const ready = prices ? await feeQuote.run({ prices }, check) : await check();
    const lamports = ready.depositLamports + ready.feeLamports;
    await sending(lamports, ready.depositLamports);
    const signature = target.kind === "listing"
      ? await withListingOperation({ kind: "approval", listings: [target.listing],
          lamports: lamports.toString() }, () => this.#chain.sendSigned(ready.transaction))
      : await withSigningLook(look, "moderation", () => this.#chain.sendSigned(ready.transaction));
    this.#dropBalances();
    this.#emit({ type: "overview" });
    return signature;
  }

  /** Ask for an accepted attestation of a listing that has none, or refuse. */
  async #acquireListingGate(terms: ListingTerms): Promise<void> {
    await this.#services.acquireListingAttestation(terms.listing);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if ((await findListingGate(this.#chain, this.#services, terms)) !== null) return;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    throw new WalletError(
      "NOT_AVAILABLE",
      "That service has not passed the marketplace's safety check yet. Try again in a moment.",
    );
  }

  // ---------------------------------------------------------- approvals

  async approvalPage(after?: string) {
    // A stable compound cursor survives another approval leaving the queue.
    const cursor = (a: ApprovalRecord) => String(a.createdAt).padStart(16, "0") + ":" + a.id;
    const ordered = Object.values(this.#store.state.approvals)
      .filter(a => a.status === "pending" && (!after || cursor(a) > after))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    const rows = ordered.slice(0, 48);
    return { entries: rows.map(({ id, jobId }) => ({ id, jobId })), next: ordered.length > rows.length ? cursor(rows.at(-1)!) : null };
  }

  async getApproval(id: string) {
    const approval = await this.#withMissing(this.#savedApproval(id).approval);
    // It can have been decided during that look.
    return { ...this.#savedApproval(id), approval };
  }

  #savedApproval(id: string) {
    const entry = this.#panelQuotes.get(id)?.approval ?? this.#store.state.approvals[id];
    if (!entry) throw new WalletError("NOT_FOUND", "That quote is no longer available.");
    const name = entry.agentId === "" ? "You" : this.#store.state.agents[entry.agentId]?.name ?? "An agent";
    return { approval: approvalView(entry, name, entry.quoteRate ?? null), status: entry.status };
  }

  async approvalListPage(after?: string) {
    const page = await this.approvalPage(after);
    const approvals: ApprovalView[] = [], reads = new Map<string, Promise<Spendable | null>>();
    const asRead = () => Promise.all(approvals.map(view => this.#withMissing(view, reads)));
    let bytes = 0;
    for (const { id } of page.entries) {
      const { approval } = this.#savedApproval(id);
      bytes += Buffer.byteLength(JSON.stringify(approval)) + 1;
      if (bytes > 512 * 1024 && approvals.length) {
        const last = approvals.at(-1)!;
        return { approvals: await asRead(), next: String(last.createdAt).padStart(16, "0") + ":" + last.id };
      }
      approvals.push(approval);
    }
    return { approvals: await asRead(), next: page.next };
  }

  async approvalOutcome(id: string) {
    if (this.#locks.has(`decision:${id}`)) throw new WalletError("BUSY", "A decision is still in progress. Check again in a moment.");
    const panel = this.#panelQuotes.get(id);
    const entry = panel?.approval ?? this.#store.state.approvals[id];
    if (!entry) {
      const receipt = Object.values(this.#store.state.callReceipts ?? {}).find(job => job.approvalId === id) ?? this.#store.archive.purchase(id, true);
      if (receipt) return { status: receipt.phase === "declined" ? "declined" as const : "approved" as const, job: await this.#jobView(receipt, true) };
      throw new WalletError("NOT_FOUND", "That quote is no longer available.");
    }
    const { status, approval } = this.#savedApproval(id);
    const job = panel?.job ?? this.#jobRecord(entry.jobId);
    return { status, approval, job: await this.#jobView(job, true) };
  }

  async refreshApproval(id: string) {
    return this.#lock(`decision:${id}`, async () => {
      const entry = this.#store.state.approvals[id];
      if (!entry || entry.status !== "pending") throw new WalletError("NOT_AVAILABLE", "That quote cannot be refreshed.");
      const rate = await this.#freshRate(true);
      if (rate === null) throw new WalletError("NETWORK", "Dollar prices are still unavailable.");
      const old = this.#jobRecord(entry.jobId);
      if (!old.payer) throw new WalletError("NOT_AVAILABLE", "Request a new quote.");
      // Older priced hires stored only the effective maximum. Release it only
      // if the request fingerprint proves that the buyer gave no limit.
      const cap = old.buyerMaxPriceCents === undefined
        ? legacyRefreshLimit(old)
        : old.buyerMaxPriceCents ?? undefined;
      if (isRequest(old)) checkPriceLimit(BigInt(old.priceLamports), cap, rate, old.mint);
      const replacement = { ...old };
      if (cap === undefined) delete replacement.maxPriceCents;
      else replacement.maxPriceCents = cap;
      let service = entry.service;
      if (!isRequest(old)) {
        const listing = await readHireableListing(this.#chain, old.listing as Address);
        if (listing.mint !== old.mint || listing.priceLamports.toString() !== old.priceLamports || values.bytesToHex(listing.specHash) !== old.listingSpecHashHex || listing.deliverySecs !== old.terms?.listingDurationSecs) {
          throw new WalletError("PRICE_CHANGED", "The service price, description or delivery period changed. Start a new hire.");
        }
        checkPriceLimit(listing.priceLamports, cap, rate, listing.mint);
        replacement.expectedVersion = listing.version.toString();
        service = this.#discovery.describeHire(listing, rate, null);
      }
      const result = await this.#queueJob(replacement, this.ownerGuard && old.agentId !== "" ? "agent" : old.payer, service, rate, false, id);
      return { approval: result.approval! };
    });
  }

  async listApprovals(): Promise<ApprovalView[]> {
    const rate = await this.#displayRate();
    const state = this.#store.state;
    return Object.values(state.approvals)
      .filter((approval) => approval.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((approval) =>
        approvalView(approval, approval.agentId === "" ? "You" : state.agents[approval.agentId]?.name ?? "An agent", rate),
      );
  }

  /** Yeses of the person that are on their way, and what waits for the last of them. */
  #yeses = 0;
  readonly #afterYeses = new Set<() => void>();

  /** All reads share the connection's few turns. What only refreshes a view, or comes round by itself, lets a person's yes go first. */
  async #first<T>(yes: () => Promise<T>): Promise<T> {
    this.#yeses += 1;
    try { return await yes(); }
    finally { if ((this.#yeses -= 1) === 0) for (const go of [...this.#afterYeses]) go(); }
  }

  /** Until no yes is on its way, for half a minute at most: a transaction can take longer than that to be confirmed. */
  #yesesFirst(): Promise<void> {
    return this.#yeses === 0 ? Promise.resolve() : new Promise(resolve => {
      const go = () => { clearTimeout(timer); this.#afterYeses.delete(go); resolve(); };
      const timer = setTimeout(go, YES_FIRST_MS);
      this.#afterYeses.add(go);
    });
  }

  // The panel starts another group on acknowledgement, while the preceding
  // group can still have two signatures to go. Bound that backlog as well.
  readonly #posting = new Set<Promise<void>>();
  async #postTurn<T>(work: () => Promise<T>) {
    while (this.#posting.size >= 2) await Promise.all(this.#posting);
    if (this.#closed) throw new WalletError("NOT_AVAILABLE", "Market has stopped.");
    const result = work();
    const done = result.then(() => {}, () => {});
    this.#posting.add(done);
    try { return await result; }
    finally { this.#posting.delete(done); }
  }

  /** A person answers an approval. Approving starts the purchase. */
  async decideApproval(approvalId: string, approve: boolean): Promise<JobView> {
    return this.#lock(`decision:${approvalId}`, () => {
      const panel = this.#panelQuotes.get(approvalId);
      const quote = panel?.approval ?? this.#store.state.approvals[approvalId];
      const posting = panel && this.#chain.prepareSigning && isRequest(panel.job) && !panel.job.terms?.contest
        ? () => this.#posting.size : undefined;
      const decide = async () => {
        for (;;) {
          try { return await this.#decideJobQuote(approvalId, approve); }
          catch (error) {
            // Still a draft. No receipt or payment exists before this decision.
            const yes = currentApproval();
            if (!yes?.posting || !panel || this.#panelQuotes.get(approvalId) !== panel || this.#closed ||
                !postNetworkError(error) || (yes.postRetries ?? 0) >= 2 || yes.remaining() <= 0) throw error;
            yes.postRetries = (yes.postRetries ?? 0) + 1;
          }
        }
      };
      if (!approve || quote?.status !== "pending") return decide();
      const start = () => this.#first(() => approvedSend(decide, () => quote.expiresAt - this.#now(), posting));
      return posting ? this.#postTurn(start) : start();
    });
  }

  async #decideJobQuote(approvalId: string, approve: boolean): Promise<JobView> {
    const panel = this.#panelQuotes.get(approvalId);
    const approval = panel?.approval ?? this.#store.state.approvals[approvalId];
    if (approval === undefined) throw new WalletError("NOT_FOUND", "That request is gone.");
    if (approval.status === "expired" && approve) throw new WalletError("NOT_AVAILABLE", "The quote expired. Request a new quote.");
    if (approval.status !== "pending") {
      if (approve && approval.status === "approved" && this.#jobRecord(approval.jobId).terms?.contest) await this.#advance(approval.jobId, true);
      return this.#jobView(this.#jobRecord(approval.jobId), true);
    }
    const jobId = approval.jobId;
    if (!panel && this.#store.state.jobs[jobId]?.fundingUnknown &&
        await this.#lock(`job:${jobId}`, () => this.#adoptRestoredFunding(jobId))) {
      // Already funded before this wallet was restored: there is nothing left to approve or decline.
      this.#emit({ type: "approval", approvalId });
      await this.#advance(jobId, true);
      this.#emit({ type: "job", jobId });
      return this.#jobView(this.#jobRecord(jobId), true);
    }
    if (!approve) {
      if (panel) {
        this.#panelQuotes.delete(approvalId);
        return this.#jobView({ ...panel.job, phase: "declined" }, true);
      }
      this.#store.update((draft) => {
        draft.approvals[approvalId]!.status = "declined";
        const job = draft.jobs[jobId];
        if (job !== undefined && job.phase === "needs_approval") {
          job.phase = "declined";
          job.updatedAt = this.#now();
        }
      });
      this.#emit({ type: "approval", approvalId });
      this.#emit({ type: "job", jobId });
      this.#emit({ type: "overview" });
      return this.#jobView(this.#jobRecord(jobId), true);
    }

    const job = panel?.job ?? this.#jobRecord(jobId);
    if (!job.approvedCosts || !job.terms || job.payer === null || this.#ownerPaid(job)) {
      throw new WalletError("NOT_AVAILABLE", "This quote needs to be made again. Decline it and request a new quote.");
    }
    const payer = job.payer;
    const address = payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
    const before = Date.now();
    // Start beside the quote reads. A stale quote may exit before the job consumes the answer.
    const words = this.#checkJobWords(job);
    void words.catch(() => {});
    const look = await this.#lookAtOrder(job, address, isRequest(job) ? [] :
      await gateAccounts({ listing: job.listing as Address, hash: values.hexToBytes(job.listingSpecHashHex) }, this.#approvers));
    const deposits = await this.#jobDeposits(job, address, look.chain);
    const hold = await this.#serviceHold(address);
    const need = (job.mint ? 0n : BigInt(job.priceLamports)) + deposits.total + await look.chain.getMinimumBalanceForRentExemption(0) + hold;
    const available = deposits.payerSol ?? await look.chain.getBalance(address);
    await this.#checkJobQuote(job, deposits, look);
    if (!isRequest(job)) {
      const terms = await readHireableListing(look.chain, job.listing as Address);
      const split = job.terms.hire;
      if (!split || terms.mint !== job.mint || (split.price.mint ?? undefined) !== job.mint || terms.version.toString() !== split.listingVersion || terms.priceLamports.toString() !== split.price.lamports ||
          terms.operator !== split.operator || terms.operatorFeeBps !== split.operatorFeeBps) {
        throw new WalletError("PRICE_CHANGED", "The listing or its payout terms changed. Request a fresh hire quote.");
      }
      await checkHireOperator(terms.operator, terms.operatorFeeBps, address, values.hexToBytes(job.taskIdHex), this.#ownersIn(look.chain));
    }
    if (job.terms.contest) {
      const costs = await entrantCosts(this.#chain);
      if (costs.entryRentLamports !== approval.entryRentLamports || costs.workerRecordLamports !== approval.workerRecordLamports) {
        throw new WalletError("PRICE_CHANGED", "The entry costs changed. Request a new quote.");
      }
    }
    if (!panel && this.#store.state.approvals[approvalId]?.status !== "pending") {
      return this.#jobView(this.#jobRecord(jobId), true);
    }
    if (available < need) {
      this.#emit({ type: "approval", approvalId });
      this.#emit({ type: "overview" });
      if (job.mint) throw new WalletError("NOT_ENOUGH_MONEY", this.#jobSolShortfall(job));
      throw new WalletError("NOT_ENOUGH_MONEY", payer === "main"
        ? "There is not enough in your balance. Add money and approve this quote again."
        : hold > 0n && available >= need - hold ? SERVICE_HOLD_APPROVAL
        : "The agent's balance is too low. Fund it and approve this quote again.");
    }
    if (panel) {
      // The form keeps the draft on a definite refusal. Only a missing answer lets this same quote try again.
      try { await words; }
      catch (error) {
        if (!(error instanceof WordCheckError)) throw error;
        if (error.code === "NOT_ALLOWED") this.#panelQuotes.delete(approvalId);
        throw new WalletError("NOT_AVAILABLE", error.message);
      }
    }
    this.#store.update((draft) => {
      // A refused form stays a draft. Make a successful panel decision durable
      // together with the job, without publishing an intermediate pending card.
      if (panel) {
        draft.jobs[jobId] = { ...job };
        draft.approvals[approvalId] = { ...approval };
      }
      draft.approvals[approvalId]!.status = "approved";
      const entry = draft.jobs[jobId];
      if (entry !== undefined && entry.phase === "needs_approval") {
        entry.phase = "cleared";
        entry.ownerApproved = true;
        if (entry.hireCooldowns) {
          entry.hireRetries = 1; // Even a new approval must check the same task address.
          delete entry.hireCooldowns;
          delete entry.hireFees;
        }
        entry.payer = payer;
        entry.updatedAt = this.#now();
      }
    });
    if (panel) this.#panelQuotes.delete(approvalId);
    this.#emit({ type: "approval", approvalId });
    this.#emit({ type: "overview" });
    await this.#advance(jobId, true, false, undefined, false, undefined, { look: look.chain, before, words });
    if (this.ownerGuard && this.#jobRecord(jobId).phase === "needs_approval" && !this.#jobRecord(jobId).hireFees)
      throw new WalletError("NOT_ENOUGH_MONEY", "The agent's balance is too low. Fund it and approve this quote again.");
    this.#emit({ type: "job", jobId });
    return this.#jobView(this.#jobRecord(jobId), true);
  }

  async setListingInquiries(agentId: string, listing: string, inquiries: boolean) {
    if (typeof inquiries !== "boolean" || !agentOffers(this.#agentRecord(agentId)).some(offer => offer.listing === listing && offer.listed))
      throw new WalletError("NOT_ALLOWED", "Choose a listing offered by this account.");
    this.#store.update(draft => {
      const agent = draft.agents[agentId]!;
      const enabled = new Set(agent.inquiryListings);
      if (inquiries) enabled.add(listing);
      else enabled.delete(listing);
      agent.inquiryListings = [...enabled];
    });
    return { inquiries };
  }

  /** The service hosting the actual worker can keep publishing while the panel is closed. */
  startListingHeartbeats() {
    if (this.#chain.network !== "mainnet" && !this.#config.listingRelay) return () => {};
    // Services of one agent with the same needs share a room check, within one pass only: every check starts after its roomChecked.
    let passed: PassedChecks = new Map(), beatAt = Number.NEGATIVE_INFINITY, lookedAt = beatAt, looking = false;
    const beats = startProviderHeartbeat(async () => {
      const candidates = this.#servedOffers();
      const roomChecked = beatAt = lookedAt = this.#now();
      passed = new Map();
      const read = await observeAccounts(this.#chain, candidates.map(({ listing }) => listing));
      const serving: ServingListing[] = [];
      for (const { agent, listing } of candidates) {
        try {
          const account = await readListing(this.#chain, listing, read);
          if (account?.authority !== agent.address) continue;
          // A hire can fill the last slot. Notice it before the buyer's capacity check.
          if (Number(account.state) === LISTING_STATE_ACTIVE) this.#earn.observeHires(agent.id, listing, account);
          const terms = hireableListingTerms(listing, account);
          if (terms.deliverySecs === null) continue;
          const poll = this.#config.earn?.maxIdlePollIntervalMs ?? this.#config.earn?.pollIntervalMs ?? DEFAULT_EARN_IDLE_POLL_INTERVAL_MS;
          serving.push({ listing, provider: account.authority, version: terms.version.toString(), agentId: agent.id,
            roomChecked, startSeconds: Math.ceil(poll / 1000), inquiries: agent.inquiryListings?.includes(listing) === true });
        } catch { /* An unreadable or unavailable listing cannot advertise. */ }
      }
      return serving;
    }, (id, message) => this.#postListingMessage(id, message, message, passed), this.#now);
    // Has somebody hired one of the services since the last heartbeat? The buyer waits, so this is asked in between. A
    // heartbeat reads the services too: just before the next one nothing is asked.
    const hires = setInterval(() => {
      const now = this.#now(), beat = now - beatAt - HEARTBEAT_TTL / 2;
      if (looking || this.#closed || this.#polls.backingOff() || now - lookedAt < this.#polls.promptTickMs() - 1_000 ||
          (beat >= -OFFER_CHECK_FAST_MS && beat < 3 * OFFER_CHECK_FAST_MS)) return;
      lookedAt = now;
      looking = true;
      void this.#lookForHires().catch(() => undefined).finally(() => { looking = false; });
    }, OFFER_CHECK_FAST_MS);
    hires.unref?.();
    return () => { clearInterval(hires); beats(); };
  }

  /** The services that agents of this wallet sell right now. */
  #servedOffers(): { agent: AgentRecord; listing: Address }[] {
    return Object.values(this.#store.state.agents).flatMap(agent => {
      if (!agent.earn.enabled || !this.#earn.canTakeJobs(agent.id) || this.#earn.ownJobsOnly) return [];
      return agentOffers(agent).flatMap(offer => offer.status === "live" && offer.listing && this.#wantsLive(agent, offer)
        ? [{ agent, listing: toAddress(offer.listing, "service") }] : []);
    });
  }

  /** One read for the services of all agents that are free to begin. An agent with a job in hand hears of the next order with the heartbeat. */
  async #lookForHires(): Promise<void> {
    const served = this.#servedOffers().filter(({ agent }) => !this.#earn.hasJobInHand(agent.id));
    // Whatever the person asks for goes first.
    const read = await observeAccounts(inPassing(this.#chain), served.map(({ listing }) => listing), false);
    if (!read) return;
    for (const { agent, listing } of served) {
      const account = await readListing(this.#chain, listing, read).catch(() => null);
      if (account?.authority === agent.address && Number(account.state) === LISTING_STATE_ACTIVE) this.#earn.observeHires(agent.id, listing, account);
    }
  }

  async listingExchange(listing: string) {
    if (this.#chain.network !== "mainnet" && !this.#config.listingRelay) throw new WalletError("NOT_AVAILABLE", "Provider inquiries use the public marketplace.");
    return readListingExchange(await currentListingIdentity(this.#chain, toAddress(listing, "service")), this.#now(), this.#config.listingRelay);
  }

  /** Dispatch binds the agent to the session. Heartbeats are restricted to the trusted serving host. */
  async postListingMessage(agentId: string, message: ListingMessage) {
    if (this.#chain.network !== "mainnet" && !this.#config.listingRelay) throw new WalletError("NOT_AVAILABLE", "Provider inquiries use the public marketplace.");
    return this.#postListingMessage(agentId, message);
  }

  async #postListingMessage(agentId: string, message: ListingMessage, observedIdentity?: ListingIdentity, passed?: PassedChecks) {
    const agent = this.#agentRecord(agentId);
    const listing = toAddress(message.listing, "service");
    let admitted: (() => void) | undefined;
    if (message.kind === "availability") {
      const offer = agentOffers(agent).find(offer=>offer.listing === listing && offer.status === "live");
      if (!offer || !this.#wantsLive(agent,offer)) throw new WalletError("NOT_ALLOWED","This agent is not serving that listing.");
      const checked = await this.#readyForOffer(agentId,offer,AbortSignal.timeout(30_000),false,passed);
      admitted = () => {
        checked();
        const current = this.#agentRecord(agentId);
        if (!agentOffers(current).some(o => o.listing === listing && o.status === "live" && o.specHashHex === offer.specHashHex && o.priceLamports === offer.priceLamports && sameOfferTerms(o,offer) && this.#wantsLive(current,o)))
          throw new WalletError("NOT_AVAILABLE","The listing changed.");
      };
    }
    const signer = await this.#vault.signer(agent.keyId);
    // The room readiness check may take up to 30 seconds. Measure the age of
    // the batch after that check, at the point where it is used for signing.
    const heartbeat = observedIdentity !== undefined && message.kind === "availability";
    const identity = heartbeat && this.#now() - message.roomChecked < 5_000
      ? observedIdentity : await currentListingIdentity(this.#chain, listing, account => {
        // A hire may have landed during this or an earlier room check in the batch.
        if (heartbeat && account.authority === agent.address && Number(account.state) === LISTING_STATE_ACTIVE)
          this.#earn.observeHires(agentId, listing, account);
      });
    return publishListingMessage(identity,message,signer,this.#now(),this.#config.listingRelay,admitted);
  }

  /** Whether this agent pays for a service in USDC itself: behind the owner's lock and under standing limits. Else the main balance does. */
  #paysHires(agentId: string): boolean {
    return this.ownerGuard !== undefined || this.#agentRecord(agentId).standing !== undefined;
  }

  /** The same choice the quote makes: the agent pays when it covers price, deposits and floor, else the main wallet. */
  async #hirePayerAddress(agent: AgentRecord, priceLamports: bigint): Promise<string> {
    const deposits = await purchaseDeposits(this.#chain, agent.address as Address);
    const need = priceLamports + deposits.total + await this.#floor();
    return await this.#chain.getBalance(agent.address as Address) >= need + await this.#serviceHold(agent.address) ? agent.address : this.mainAddress;
  }

  /** What a payer's live service keeps for its next job; zero for the main balance or an agent not earning. */
  async #serviceHold(address: string): Promise<bigint> {
    if (address === this.mainAddress) return 0n;
    const agent = Object.values(this.#store.state.agents).find((entry) => entry.address === address);
    if (agent === undefined) return 0n;
    const live = agentOffers(agent).filter((offer) => offer.status === "live" && offer.listing);
    return serviceHoldLamports(agent.earn.enabled, live.map((offer) => offer.mint ? 0n : BigInt(offer.priceLamports)), (price) => this.#earn.jobReserve(price));
  }

  async #agreedTerms(agreement: ListingAgreement, listing: Address, buyer: string, chain = this.#chain) {
    const current = await readListing(chain, listing);
    if (!current) throw new WalletError("NOT_FOUND", "The selected listing is unavailable.");
    return verifyAgreedTerms(agreement, { listing, version: current.version.toString(), provider: current.authority }, buyer, this.#now());
  }

  async #checkJobQuote(job: JobRecord, deposits: JobDeposits, { chain, rate }: OrderLook) {
    if (job.listingAgreement) {
      const agreed = await this.#agreedTerms(job.listingAgreement, toAddress(job.listing ?? "", "service"), this.#agentRecord(job.agentId).address, chain);
      const payingCreator = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address;
      if (job.terms?.inquiry?.agreementHash !== agreed.agreementHash || job.terms.inquiry.payingCreator !== payingCreator ||
          !job.request.endsWith(agreedTermsBlock(agreed, payingCreator)))
        throw new WalletError("PRICE_CHANGED", "The agreed terms or who pays has changed. Request a new quote.");
    }
    const admission = job.terms?.admission;
    if (admission) await purchaseAdmission({ ...(admission.privateInputs && { privateCommitment: admission.privateInputs.commitment }),
      ...(admission.childPolicyDigest && { childPolicyDigest: admission.childPolicyDigest }) }, this as Parameters<typeof purchaseAdmission>[1],
      isRequest(job) || job.fulfilment?.privateInputs === true, job.fulfilment?.supplier?.digest,
      isRequest(job) || !admission.privateInputs ? undefined
        : (await readListing(chain, toAddress(job.listing ?? "", "service")))?.authority ?? null);
    const quote = job.approvedCosts;
    if (job.terms && await chain.clusterTime({ fresh: true }) >= job.terms.deadline) {
      throw new WalletError("NOT_AVAILABLE", "The delivery deadline has passed.");
    }
    if (!quote?.networkFees || (!job.mint && job.maxPriceCents === undefined) || (!isRequest(job) && (!job.terms?.hire || !quote.rentTerms))) {
      throw new WalletError("NOT_AVAILABLE", "Refresh the quote to get the current costs.");
    }
    if (quote.expiresAt <= this.#now()) throw new WalletError("NOT_AVAILABLE", "This quote has expired.");
    if (rate === null) throw new WalletError("NETWORK", "Dollar prices are not available right now, so the price limit cannot be checked.");
    // Only a limit the buyer gave is a dollar bound. Without one the quoted lamports and expiry bind.
    // A contest keeps its exact dollar total: its approval may include a stated overage of the daily allowance.
    checkPriceLimit(BigInt(job.priceLamports), job.terms?.contest ? job.maxPriceCents : buyerPriceLimit(job), rate, job.mint);
    const { protocolFeeBps } = await this.#orderConfig(chain, deposits);
    // A payment to a record can reduce the shortfall. The rent schedule stays fixed.
    if (job.mint === USDC && (await readHireRent(chain)).hex !== quote.rentTerms)
      throw new WalletError("PRICE_CHANGED", "The account rent changed. Request a new quote.");
    if (!isRequest(job)) {
      const listing = await readHireableListing(chain, toAddress(job.listing, "service"));
      if (listing.mint !== job.mint || listing.version.toString() !== job.expectedVersion || values.bytesToHex(listing.specHash) !== job.listingSpecHashHex)
        throw new WalletError("PRICE_CHANGED", "The service fulfilment terms changed. Request a new quote.");
      let fulfilment = job.fulfilment;
      if (!fulfilment) {
        const row = (await this.#services.listServices({ listing: listing.listing })).find(row => row.listing === listing.listing);
        if (!row || row.details !== "ready" || row.specHashHex !== job.listingSpecHashHex)
          throw new WalletError("NOT_AVAILABLE", "The current provider terms could not be verified. Refresh the listing before funding.");
        fulfilment = row.fulfilment ?? {};
      }
      if (listing.mint && fulfilment.supplier) throw new WalletError("NOT_ALLOWED", "Supplier hires require a service priced in SOL.");
      if (admission?.childPolicyDigest && fulfilment.supplier?.payingSeller !== (await readListing(chain, listing.listing))?.authority)
        throw new WalletError("PRICE_CHANGED", "The supplier funding authority changed. Refresh the listing.");
      const split = (job.terms as { hire?: Parameters<typeof admitQuotedService>[0] } | undefined)?.hire;
      if (split) {
        if ((split.price.mint ?? undefined) !== listing.mint || split.listingVersion !== listing.version.toString() || split.operator !== listing.operator ||
            split.operatorFeeBps !== listing.operatorFeeBps || split.marketplaceFeeBps !== protocolFeeBps ||
            split.price.lamports !== listing.priceLamports.toString())
          throw new WalletError("PRICE_CHANGED", "The listing payout changed. Review a fresh quote.");
        admitQuotedService(split, rate, fulfilment);
      } else {
        serviceEconomics({ ...fulfilment, mint:listing.mint, priceLamports: listing.priceLamports, marketFeeBps: protocolFeeBps,
          operatorFeeBps: listing.operatorFeeBps, usdPerSol: rate });
      }
    }
    // The card lists posting and cancellation separately. A saving on one cannot cover a rise in the other.
    // Two simultaneous first quotes can both include the same wallet record. Only the first creation pays for it.
    // Check the exact SOL quote at the yes. Only funding an already approved job can use this saving.
    const saved = job.phase === "hiring" && job.approvalId && !job.mint && deposits.firstRecordRent === undefined
      ? BigInt(this.#store.state.approvals[job.approvalId]?.firstRecordRent ?? 0) : 0n;
    const fits = (current: bigint, shown: bigint) => job.mint === USDC ? current <= shown : current === shown;
    if (quote.networkFees !== deposits.networkFees.toString() || quote.protocolFeeBps !== protocolFeeBps ||
        !quote.cancellationRent || !fits(deposits.cancellationRent, BigInt(quote.cancellationRent)) ||
        !fits(deposits.kept - deposits.cancellationRent, BigInt(quote.kept) - BigInt(quote.cancellationRent) - saved) ||
        !fits(deposits.total, BigInt(quote.total) - saved)) {
      throw new WalletError("PRICE_CHANGED", "The deposit or fees changed. Request a new quote.");
    }
    return rate!;
  }

  /** Last check under the payer lock, before the write-ahead send marker. */
  async #authorizeCreation(job: JobRecord, deposits: JobDeposits, look: OrderLook): Promise<boolean> {
    const payer = this.#authority(job);
    const resuming = this.#creationBoot.get(payer) === null;
    const rate = await this.#checkJobQuote(job, deposits, look);
    // On a resumed send the signing look may be the first fresh clock reading.
    const wait = resuming && this.#creationWait(payer);
    if (wait) {
      this.#patchJob(job.id, entry => { entry.hireRetryAt = this.#now() + wait.left; });
      return false;
    }
    if (job.terms?.contest) {
      const saved = this.#store.state.approvals[job.approvalId!];
      if (!saved?.quoteRate || rate > saved.quoteRate) throw new WalletError("PRICE_CHANGED", "The dollar total changed. Request a new contest quote.");
    }
    if (job.payer === "main") {
      if (!job.ownerApproved) throw new WalletError("NOT_ALLOWED", "Approve this quote before funding it.");
      return true;
    }
    // The daily allowance is in dollars: count this purchase at the higher of the quote's rate and the current one.
    const chargeRate = allowanceRate(job.ownerApproved ? rate : this.#priceOut(rate), this.#store.state.approvals[job.approvalId ?? ""]?.quoteRate);
    const { charge, price } = jobSpend(job, jobCosts(deposits).extra - BigInt(job.hireFees ?? 0), chargeRate, this.#paysHires(job.agentId));
    const limits = this.#agentRecord(job.agentId).standing && { order: orderFacts(job), rates: [rate, chargeRate],
      now: (await this.#readTrackingClock(true, look.chain)).seconds * 1000 };
    if (!job.ownerApproved) await this.#knowDay();
    const approved = this.#store.update(draft => {
      const agent = draft.agents[job.agentId]!;
      if (job.terms?.contest) {
        if (charge > remainingJobMicrocents(agent, this.#dayNow(), job.id) + BigInt(job.contestOverage ?? "0")) {
          throw new WalletError("PRICE_CHANGED", "The remaining daily allowance changed. Request a new contest quote.");
        }
        draft.jobs[job.id]!.contestCreditMicrocents = microcents(2n * this.#chain.transferFeeLamports + deposits.cancellationRent, rate).toString();
      }
      if (reserveJobSpend(agent, job.id, charge, price, this.#dayNow(), job.ownerApproved === true, limits)) return true;
      agent.jobSpends = agent.jobSpends?.filter(entry => entry.id !== job.id) ?? [];
      draft.jobs[job.id]!.phase = "needs_approval";
      const approval = job.approvalId && draft.approvals[job.approvalId];
      if (!approval) throw new WalletError("NOT_ALLOWED", "Request a new quote.");
      if (limits) {
        approval.outsideLimits = orderRefusal(agent.standing, limits.order, limits.rates, limits.now, job.id) ?? LIMITS_CHANGED;
        dropOrder(agent, job.id);
      } else if (job.mint && !allowanceUnknown(agent, this.#dayNow())) approval.spendLimitExceeded = true;
      approval.status = "pending";
      return false;
    });
    if (!approved) this.#emit({ type: "overview" });
    return approved;
  }

  /** Resolve when an approval is answered or lapses, or after `timeoutMs`. */
  async waitApproval(
    approvalId: string,
    timeoutMs = 240_000,
    agentId?: string,
  ): Promise<{ decided: boolean; job: JobView }> {
    const approval = this.#store.state.approvals[approvalId];
    if (approval === undefined || (agentId !== undefined && approval.agentId !== agentId)) {
      throw new WalletError("NOT_FOUND", "That request is gone.");
    }
    const jobId = approval.jobId;
    const settled = (): boolean => {
      const phase = this.#store.state.jobs[jobId]?.phase;
      return phase === undefined || (phase !== "needs_approval" && phase !== "cleared" && phase !== "hiring" && phase !== "hired");
    };
    await this.#waitFor(settled, Math.min(Math.max(timeoutMs, 0), 600_000));
    const job = this.#jobRecord(jobId);
    return { decided: job.phase !== "needs_approval", job: await this.#jobView(job, false) };
  }

  #waitFor(done: () => boolean, timeoutMs: number): Promise<void> {
    if (done()) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        off();
        resolve();
      };
      const off = this.on(() => {
        if (done()) finish();
      });
      const timer = setTimeout(finish, timeoutMs);
    });
  }

  // ---------------------------------------------------- purchase engine

  async #payerSigner(job: JobRecord, decisionExpiry?: number): Promise<KeyPairSigner> {
    const signer = await this.#signer(job.payer === "main" ? MAIN_KEY : this.#agentRecord(job.agentId).keyId);
    if (job.outcome === "paid" && childForJob(this.#store.state, job))
      return childRatingSigner(signer, job, () => this.#store.state, this.#now);
    if (decisionExpiry !== undefined) return contestSigner(signer, decisionExpiry, this.#now);
    return job.terms?.contest && ["cleared", "hiring", "hired"].includes(job.phase)
      ? contestSigner(signer, job.approvedCosts?.expiresAt ?? 0, this.#now) : signer;
  }

  #creationPauseMs?: number;

  // A reopened wallet can have an older journal or a different computer clock.
  // Its first order reads both chain timestamps in the same batch as the deposits.
  readonly #creationBoot = new Map<string, number | null>();

  async #orderConfig(look: Chain, deposits: JobDeposits) {
    const config = await readProtocolConfig(look);
    // The program compares whole seconds. Leave a second for its clock to catch up.
    this.#creationPauseMs = (Number(config.taskCreationCooldown ?? 1n) + 1) * 1000;
    const payer = deposits.publication?.payer;
    const start = payer ? this.#creationBoot.get(payer) : undefined;
    if (payer && start !== undefined && (start === null || start > this.#boot())) {
      if (deposits.lastTaskCreated === undefined) this.#creationBoot.delete(payer);
      else {
        const elapsed = Math.max(0, await look.clusterTime() - deposits.lastTaskCreated);
        this.#creationBoot.set(payer, this.#boot() - elapsed * 1000);
      }
    }
    return config;
  }

  #authority(job: JobRecord): Address {
    return job.payer === "main" ? this.mainAddress : (job.fundingPayer ?? this.#agentRecord(job.agentId).address) as Address;
  }

  #noteCreation(draft: WalletState, job: JobRecord) {
    const key = this.#authority(job);
    const pauseMs = this.#creationPauseMs ?? draft.lastCreation?.[key]?.pauseMs ?? 2_000;
    (draft.lastCreation ??= {})[key] = { at: this.#now(), pauseMs };
    this.#creationBoot.set(key, this.#boot());
  }

  #payerLock(job: JobRecord): string {
    return job.payer === "main" ? MAIN_KEY : `wallet:${job.agentId}`;
  }

  #funding(job: JobRecord, look = this.#chain) {
    const payer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
    return inspectFunding(look, job.task as Address, payer, job);
  }

  #cancelPending(job: JobRecord) {
    return this.#locks.has(`cancel:${job.id}`) || childForJob(this.#store.state, job)?.settlementAttempts?.some(
      a => a.action === "cancel" && (!a.outcome || a.outcome === "landed"));
  }

  /** Ordinary purchases use the same pre-dispatch receipt boundary as supplier purchases.
   * Contests and supplier jobs already have their own signing scopes and cost checks. */
  // No task reads here. Only the moderator identity, price and the next
  // lifetime can be prepared before the preceding signature confirms.
  readonly #nextPost = new Map<string, {
    at: number;
    budget?: ReturnType<typeof quoteModerationBudget>;
    activation?: ReturnType<NonNullable<Chain["prepareSigning"]>>;
  }>();

  #preparePost(job: JobRecord, step: "hire" | "approval", payer: Address) {
    if (!job.task || !this.#chain.prepareSigning || !currentApproval()) return;
    if (step === "approval" && currentApproval()?.posting) return;
    if (this.#nextPost.size >= 32) this.#nextPost.delete(this.#nextPost.keys().next().value!);
    const task = job.task as Address;
    signedRpc.exit(() => {
      const at = Date.now();
      if (step === "hire") {
        const budget = quoteModerationBudget(this.#chain, this.#services, payer,
          { kind: "task", task, hash: values.hexToBytes(job.jobSpecHashHex) }, BigInt(job.approvedCosts?.moderationFee ?? APPROVAL_FEE_LAMPORTS));
        this.#nextPost.set(job.id, { at, budget });
        void budget.catch(() => {});
      } else {
        const activation = this.#chain.prepareSigning!(payer, task);
        this.#nextPost.set(job.id, { at, activation });
        void activation.catch(() => {});
      }
    });
  }

  #submitted(jobId: string, id: string | undefined, action: string) {
    if (!id || !this.#listeners.size || this.#inChat || this.#closed) return;
    try {
      const { job } = this.#confirmedJob(this.#store.state.jobs[jobId] ?? this.#reviewJob(jobId), undefined);
      this.#emit({ type: "job", jobId, submitted: { job, id, action } });
    } catch (error) {
      // An unavailable preview must not interrupt confirmation.
      this.#log(`job ${jobId} acknowledgement: ${describeError(error)}`);
    }
  }

  async #purchaseSend(job: JobRecord, step: "hire" | "approval" | "activate" | "cancel", send: () => Promise<string>, gate?: StandingGate) {
    const ownScope = !!job.terms?.contest || !!childForJob(this.#store.state, job);
    const payer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address;
    const dispatch = ownScope ? () => this.#spendingJob.run(job.id, send) : () => inTransportScope({
      ...sendDeadlines(!!currentApproval()),
      ...(gate && this.#gateReads(gate)),
      sending: receipt => {
        gate?.pass();
        if (gate) this.#store.update(draft => raiseOrder(draft.agents[job.agentId]!, job.id, gate.rates));
        if (step === "hire") {
          // onSigned already saved the creation receipt against the fixed task address.
          if (this.#jobRecord(job.id).signatures.hire !== receipt.signature)
            throw new WalletError("NOT_AVAILABLE", "The funding signature changed.");
          this.#journaled(job, payer);
          return;
        }
        this.#patchJob(job.id, entry => {
          if (step !== "cancel" && this.#cancelPending(job)) throw new WalletError("NOT_AVAILABLE", "Cancellation requested.");
          if (entry.postingSend) throw new WalletError("NOT_AVAILABLE", "Waiting for the previous transaction to confirm.");
          entry.postingSend = { ...receipt, step, payer, held: postingDebit(this.#chain, job, step) };
        }, false);
        this.#journaled(job, payer);
      },
      submitted: () => {
        if (step === "hire") this.#submitted(job.id, job.approvalId, step);
        if (step === "hire" || step === "approval") this.#preparePost(job, step, payer as Address);
        if (step === "cancel") this.#submitted(job.id, job.id, step);
      },
      confirmed() {},
    }, () => this.#spendingJob.run(job.id, send));
    // On a later pass only the approved step gets priority. Background checks
    // and automatic refunds keep their ordinary turns.
    const resume = !ownScope && job.ownerApproved && step !== "cancel" && !currentApproval();
    const signature = await newDispatch(() => resume
      ? approvedSend(dispatch, () => step === "hire" && job.approvedCosts ? job.approvedCosts.expiresAt - this.#now() : Infinity)
      : dispatch()).catch(error => {
      if (error instanceof PreflightRefusal && !unitRefused(error.signature) &&
          this.#jobRecord(job.id).postingSend?.signature === error.signature) {
        this.#patchJob(job.id, entry => {
          entry.postingStopped = entry.postingSend!.step;
          entry.error = "The network refused the transaction. Review the refund in Jobs.";
          delete entry.postingSend;
        });
      }
      throw error;
    });
    // Funding and cancellation are committed in #markHired and #recordRefund.
    if (step === "approval" || step === "activate") this.#patchJob(job.id, entry => {
      entry.signatures[step] = signature;
      delete entry.postingSend;
    }, false);
    return signature;
  }

  /** In the job lock, before any new send. A stale Open read cannot disprove a signed cancellation. */
  async #reconcilePurchase(job: JobRecord): Promise<boolean> {
    const receipt = job.postingSend!;
    const cancelled = receipt.step === "cancel" && job.signatures.cancel === receipt.signature;
    const outcome = cancelled ? "landed" : await this.#chain.workOutcome?.(receipt);
    if (!outcome || outcome === "pending") return false;
    if (outcome === "expired" && !await this.#chain.sendNeverLands?.(receipt)) return false;
    if (outcome === "landed" && receipt.step === "cancel") {
      // The debit is settled. Keep the cancellation fence until the task catches up for cleanup.
      if (!cancelled) this.#patchJob(job.id, entry => {
        entry.signatures.cancel = receipt.signature;
        delete entry.postingSend!.held;
      }, false);
      if ((await this.#funding(job))?.status !== "cancelled") return false;
      this.#recordRefund(job.id, receipt.signature, null);
      return true;
    }
    this.#patchJob(job.id, entry => {
      if (outcome === "landed") entry.signatures[receipt.step] = receipt.signature;
      if (outcome === "expired" && receipt.step === "approval") entry.approvalAttemptAt = null;
      if (outcome === "failed") {
        entry.postingStopped = receipt.step;
        entry.error = "The transaction failed. A SOL fee may apply. Review the refund in Jobs.";
      }
      delete entry.postingSend;
    });
    return true;
  }

  /** Fill the existing owner event from the committed journal, before any follow-up network reads. */
  #confirmedJob(job: JobRecord, previousActivity: string | undefined) {
    const { agents, activity } = this.#store.state;
    const agent = agents[job.agentId];
    const last = activity.at(-1);
    const now = this.#now(), rate = this.#cachedPanelRate(now);
    const view = jobView(job, {
      usdPerSol: rate, now, network: this.#chain.network, isOwner: true,
      changesCanBeSent: this.#services.postChangeRequest !== undefined,
      turnDownUnreadable: this.#autoTurnDownOn(),
    });
    return {
      job: jobListPreview(this.#sayNote(job, view)),
      held: money(this.#heldBy(null), rate),
      buyer: { ...this.#buyerTotals(agent, rate), ...(agent && { held: money(this.#heldBy(agent.id), rate) }) },
      ...(last?.jobId === job.id && last.id !== previousActivity && { activity: activityView(last, rate) }),
    };
  }

  #patchJob(jobId: string, patch: (job: JobRecord, draft: WalletState) => void, announce: boolean | "confirmed" = true): void {
    const previousActivity = announce === "confirmed" ? this.#store.state.activity.at(-1)?.id : undefined;
    this.#store.update((draft) => {
      const job = draft.jobs[jobId];
      if (job === undefined) return;
      patch(job, draft);
      finishChildReserve(draft, job);
      followOrder(draft.agents[job.agentId], job);
      job.updatedAt = this.#now();
    });
    if (!announce) return;
    const event: WalletEvent = { type: "job", jobId };
    if (announce === "confirmed" && this.#listeners.size && !this.#inChat) {
      try { event.confirmed = this.#confirmedJob(this.#jobRecord(jobId), previousActivity); }
      catch (error) { this.#log(`job ${jobId} preview: ${describeError(error)}`); }
    }
    this.#emit(event);
  }

  #failJob(jobId: string, message: string, creation?: "unsent"): void {
    this.#patchJob(jobId, (job, draft) => {
      // An uncertain failure still needs the signed bytes to prove expiry, even for the main balance.
      if (creation === "unsent") {
        job.hireAttemptAt = null;
        delete job.fundingPayer;
        delete job.hireTransaction;
        delete job.hireLastValidBlockHeight;
      }
      delete job.hireRetryAt;
      const agent = draft.agents[job.agentId];
      if (agent?.jobSpends && job.hireAttemptAt === null) agent.jobSpends = agent.jobSpends.filter(entry => entry.id !== jobId);
      const hold = agent && childHolds(agent).childHolds;
      if (hold) delete hold[job.id];
      const child = childForJob(draft, job);
      if (child) child.view.phase = "failed";
      job.phase = "failed";
      const paid = BigInt(job.hireFees ?? 0);
      job.error = paid && job.hiredAt === null
        ? `${message.replace(" Nothing was spent.", "")} The refused tries cost ${solText(paid)} in network fees.`
        : message;
    });
    this.#emit({ type: "overview" });
  }

  /**
   * Behind the owner's lock an order the agent cannot pay after all waits with its quote: other money left between the
   * yes and the send. Only while nothing of it was signed. True when it waits again.
   */
  #keepQuote(job: JobRecord): boolean {
    const approvalId = job.approvalId;
    if (!this.ownerGuard || !approvalId || !this.#store.state.approvals[approvalId] || job.hireAttemptAt !== null ||
        job.signatures.hire || childForJob(this.#store.state, job)) return false;
    this.#store.update(draft => {
      const entry = draft.jobs[job.id]!;
      entry.phase = "needs_approval";
      delete entry.ownerApproved;
      entry.updatedAt = this.#now();
      const approval = draft.approvals[approvalId]!;
      approval.status = "pending";
      const agent = draft.agents[job.agentId];
      if (agent?.standing) approval.outsideLimits ??= `${AGENT_SHORT} Add money, then approve this quote.`;
      if (agent?.jobSpends) agent.jobSpends = agent.jobSpends.filter(row => row.id !== job.id);
      if (agent) dropOrder(agent, job.id);
    });
    this.#emit({ type: "approval", approvalId });
    this.#emit({ type: "overview" });
    return true;
  }

  /** Since when the chain has shown no funded task for a restored job (`fundingUnknown`). */
  readonly #unfundedSince = new Map<string, number>();

  /**
   * A restore brings a job back as the backup knew it. When its task was funded
   * after the backup, the chain already holds it under this job's own task ID:
   * adopt it, so it is not quoted again, declined, failed as unspent or sent twice.
   * The caller holds the job's lock. True when the funded task was adopted.
   */
  async #adoptRestoredFunding(jobId: string): Promise<boolean> {
    if (!Object.hasOwn(this.#store.state.jobs, jobId)) return false;
    const job = this.#store.state.jobs[jobId];
    if (!job?.fundingUnknown) return false;
    const settle = () => this.#store.update(draft => {
      if (Object.hasOwn(draft.jobs, jobId)) delete draft.jobs[jobId]?.fundingUnknown;
    });
    if (job.role !== "buying" || job.payer === null || job.hiredAt !== null || childForJob(this.#store.state, job)) {
      settle();
      return false;
    }
    const payer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
    const task = await taskAddressFor(payer, values.hexToBytes(job.taskIdHex));
    const account = await readTask(this.#chain, task);
    if (account === null || account.creator !== payer) {
      // A node that is behind says so too. It is asked again until it has said so for a few minutes.
      const now = this.#now(), since = this.#unfundedSince.get(jobId);
      if (since === undefined || now < since) this.#unfundedSince.set(jobId, now);
      else if (now - since >= UNFUNDED_AGAIN_MS) {
        this.#unfundedSince.delete(jobId);
        settle();
      }
      return false;
    }
    if (this.#ownerAway(job)) return false;
    // The first run published the request before it funded the task. Publishing is
    // repeatable and moves no money: it gives back the same request and its address.
    const published = await this.#services.publishJobSpec({
      title: job.title, request: job.request, acceptance: job.acceptance, ...(job.terms && { terms: job.terms }),
      listing: isRequest(job) ? null : (job.listing as Address), signer: await this.#payerSigner(job),
    }).catch((error: unknown) => {
      if (error instanceof WalletError && error.code !== "NETWORK") return null;
      throw error;
    });
    const requestDeadline = isRequest(job) ? job.requestDeadline ?? Number(account.deadline) : undefined;
    this.#patchJob(jobId, (entry, draft) => {
      delete entry.fundingUnknown;
      if (published) {
        entry.jobSpec = published.spec;
        entry.jobSpecHashHex = published.hashHex;
        entry.jobSpecUri = published.uri;
      }
      entry.task = task;
      if (requestDeadline !== undefined) entry.requestDeadline = requestDeadline;
      // The chain decides from here: the next step compares the task with this job and records it as funded.
      entry.phase = "hiring";
      entry.hireAttemptAt = this.#now();
      delete entry.hireRetryAt;
      entry.ownerApproved = true;
      entry.error = null;
      const approval = entry.approvalId ? draft.approvals[entry.approvalId] : undefined;
      if (approval) {
        approval.status = "approved";
        // The restored ledger does not hold this purchase. Count it from now, at the quote's rate. The chain says who paid.
        const agent = entry.payer === "agent" ? draft.agents[entry.agentId] : undefined;
        if (agent && approval.quoteRate) reserveJobSpend(agent, entry.id,
          jobSpend(entry, BigInt(approval.depositsLamports), approval.quoteRate, true).charge, 0n, this.#dayNow(), true);
      }
    });
    this.#emit({ type: "overview" });
    return true;
  }

  /** An order the main balance paid before the owner's lock was on, as after a restore of an AgenC Desktop backup. */
  #ownerPaid(job: JobRecord | undefined): boolean {
    return this.ownerGuard !== undefined && job?.role === "buying" && job.payer === "main";
  }

  /**
   * Nobody can sign for such an order now. The wallet goes on reading it. What it would send by itself, a refund that is
   * due or tidying up, is left to the owner: not tried, not counted as failed, not logged at every pass.
   */
  #ownerAway(job: JobRecord | undefined): boolean {
    return this.#ownerPaid(job) && !ownerIsHere();
  }

  /** Under the job lock. Absence on chain is never enough to replace
   * signed bytes here. Match this attempt to positive local dispatch proof. */
  async #retryUnsentPost(before: JobRecord, job: JobRecord, error: unknown): Promise<boolean> {
    const yes = currentApproval();
    if (!yes?.posting || (yes.postRetries ?? 0) >= 2 || !postNetworkError(error) || this.#closed ||
        before.phase !== job.phase || before.postingSend || !isRequest(job) || this.#cancelPending(job)) return false;
    if (job.phase === "hired") {
      const receipt = job.postingSend;
      if (receipt) {
        if (receipt.step === "cancel" || !this.#chain.sendNeverDispatched?.(receipt.signature) ||
            !await this.#reconcilePurchase(job)) return false;
      } else if (job.approvalAttemptAt !== before.approvalAttemptAt && !job.signatures.approval) {
        // The moderator check finished, but dispatch failed before journaling.
        this.#patchJob(job.id, entry => { entry.approvalAttemptAt = null; }, false);
      }
    } else if (job.phase === "hiring" && yes.remaining() > 0) {
      if (before.hireAttemptAt !== null || before.signatures.hire) return false;
      const signature = job.signatures.hire, lastValidBlockHeight = job.hireLastValidBlockHeight;
      if (signature && (!lastValidBlockHeight || !job.hireTransaction || !this.#chain.sendNeverDispatched?.(signature) ||
          !await this.#chain.sendNeverLands?.({ signature, lastValidBlockHeight, signedTransaction: job.hireTransaction }, job.task as Address))) return false;
      this.#patchJob(job.id, entry => {
        clearCreationSend(entry);
        // Force a fresh task absence check, including after a restart.
        entry.hireRetries = (entry.hireRetries ?? 0) + 1;
      }, false);
    } else if (job.phase !== "cleared" || yes.remaining() <= 0) return false;
    yes.postRetries = (yes.postRetries ?? 0) + 1;
    this.#nextPost.delete(job.id);
    return true;
  }

  /**
   * Move one job as far as it can go right now. Safe to call at any time. With `later` a finished job that is ready to be
   * tidied is only noted there: the caller tidies it behind what is more urgent.
   */
  #advance(jobId: string, fundContest = false, observed: boolean | "owner" = false, tracking?: JobTracking, protectFiles = false, later?: Set<string>,
    checked?: OrderChecks): Promise<void> {
    return this.#lock(`job:${jobId}`, async () => {
      const away = this.#ownerAway(this.#store.state.jobs[jobId]);
      if (away) { observed ||= true; protectFiles = false; }
      if (this.#store.state.jobs[jobId]?.fundingUnknown) {
        try { await this.#adoptRestoredFunding(jobId); }
        catch (error) { this.#log(`job ${jobId} restored funding: ${describeError(error)}`); return; }
      }
      // A step that failed before is not tried again once the chain's clock is past the review end and 10 minutes: the
      // review counts as over, as when a step succeeds.
      const deadline = this.#store.state.jobs[jobId]?.reviewDeadlineAt;
      if (this.#jobFailedAt.has(jobId) && this.#store.state.jobs[jobId]?.chainStatus === "pending_validation" && typeof deadline === "number" && this.#now() >= deadline * 1000 + FAILED_STEP_GRACE_MS &&
          await this.#reviewIsOver(jobId, deadline + FAILED_STEP_GRACE_MS / 1000).catch(() => false)) {
        this.#reviewEnded.set(jobId, deadline);
        this.#jobFailedAt.delete(jobId);
        return;
      }
      for (let step = 0; step < 6; step += 1) {
        const before = this.#store.state.jobs[jobId];
        if (before === undefined || before.role !== "buying") return;
        try {
          if (before.postingSend) {
            if (!await this.#reconcilePurchase(before)) return;
            continue;
          }
          if (before.phase === "failed" && before.hireLastValidBlockHeight && before.signatures.hire) {
            // A late task can be adopted, but a failed job must never sign another purchase.
            if (!before.hireFailed && before.hireAttemptAt !== null) {
              await this.#stepHire(before, true).catch(error => this.#log(`job ${jobId} task: ${describeSendFailure(error)}`));
              if (this.#jobRecord(jobId).phase === "hired") continue;
            }
            await this.#countFailedPurchase(jobId);
            // Without an answer the passes ask again, each time after a longer wait.
            if (protectFiles && this.#purchaseHeld(this.#jobRecord(jobId)))
              this.#jobFailedAt.set(jobId, { at: this.#now(), tries: (this.#jobFailedAt.get(jobId)?.tries ?? 0) + 1 });
            else this.#jobFailedAt.delete(jobId);
            return;
          }
          const child = childForJob(this.#store.state, before);
          // A paid supplier job can still have receipts. A storage retry must not start their chain reads.
          if (child && before.phase === "done" && before.outcome === "paid" && observed !== "owner" && this.#polls.held()) {
            await this.#stepTidy(before, true);
            return;
          }
          if (child) {
            await reconcilePurchaseSends(this.#store, this.#chain, before);
            await this.#reconcileFundedChild(before);
            if (before.phase === "failed" && child.send && before.hiredAt === null)
              await this.#reconcileCreation(before, () => this.#childLanded(before), "order");
          }
          if (child && (child.settlementAttempts?.some(a => !a.outcome) || Object.keys(child.reviewDebits ?? {}).length)) {
            // A terminal account can arrive before the fee receipt. Keep its hold
            // and reconcile on reads and subsequent ticks, even after settlement.
            await this.#lock(this.#payerLock(before), async () => {
              await reconcileChildSettlement(this.#store, this.#chain, before, this.#dayNow());
              if (!protectFiles) await this.#reconcileReview(jobId);
            }).catch(error => this.#log(`supplier receipt ${jobId}: ${describeError(error)}`));
          }
          if (observed && before.phase !== "active") {
            if (child && before.phase === "hiring" && before.hireAttemptAt !== null)
              await this.#reconcileCreation(before, () => this.#childLanded(before), "order");
            // A signature can become readable after the creation grace period.
            // A detail read only adopts a matching task. It never funds another one.
            if (!child && (before.phase === "failed" || (before.phase === "hiring" && !before.terms?.contest)) &&
                before.task && before.payer && before.hireAttemptAt !== null) {
              await this.#stepHire(before, true);
              if (this.#jobRecord(jobId).phase === "hired") continue;
            }
            if (before.phase === "hired") {
              await this.#stepPost(before, true);
              if (this.#jobRecord(jobId).phase === "active") continue;
            }
            if (before.terms?.contest) await this.#refreshContest(before);
            if (before.phase === "done") await this.#stepTidy(before, !!child || away, observed === "owner" && step === 0, later);
            return;
          }
          if (before.phase === "hiring" && before.ownerApproved && (before.hireCooldowns || before.hireRetryAt !== undefined) &&
              !(child && this.#store.state.businessRecovery?.requiresConsent)) fundContest = true;
          if (child && !fundContest && ["cleared", "hiring"].includes(before.phase)) {
            if (before.phase === "hiring" && before.hireAttemptAt !== null) {
              await this.#reconcileCreation(before, () => this.#childLanded(before), "order");
            }
            if (protectFiles) this.#jobFailedAt.delete(jobId);
            return;
          }
          if (before.terms?.contest && (before.phase === "done" || (!fundContest && before.phase === "hired"))) {
            // One that is out already goes on. One that is not waits for its owner: nothing is published here.
            if (before.phase === "hired") await this.#stepPost(before, true);
            if (this.#jobRecord(jobId).phase !== before.phase) continue;
            await this.#refreshContest(before);
            if (protectFiles) this.#jobFailedAt.delete(jobId);
            return;
          }
          if (before.terms?.contest && !fundContest && ["cleared", "hiring"].includes(before.phase)) {
            if (before.phase === "hiring" && before.hireAttemptAt !== null) await this.#stepSendRequest(before, true);
            if (protectFiles) this.#jobFailedAt.delete(jobId);
            return;
          }
          if (before.phase === "cleared" || before.phase === "hiring" || before.phase === "hired") {
            const advanceFunding = () => before.phase === "cleared" ? this.#stepClear(before, checked)
              : before.phase === "hiring" ? retryCompute(() => this.#stepHire(this.#jobRecord(jobId), false, checked))
              : retryCompute(() => this.#stepPost(this.#jobRecord(jobId)));
            if (before.terms?.contest) {
              const expiry = before.approvedCosts?.expiresAt ?? 0;
              const signal = AbortSignal.timeout(Math.max(1, expiry - this.#now()));
              await inTransportScope({ signal, sending: () => beforeContestExpiry(expiry, this.#now), confirmed() {} }, advanceFunding);
            } else if (child) await this.#spendingJob.run(jobId, advanceFunding);
            // Once funded, publishing is a separate step. A spent quote's
            // deadline no longer applies to checking or posting the task.
            else if (before.phase === "hired" && currentApproval()) await approvedSend(advanceFunding);
            else await advanceFunding();
          }
          else if (before.phase === "active") await this.#stepTrack(before, !!observed, step === 0 ? tracking : undefined, protectFiles);
          else if (before.phase === "done") await this.#spendingJob.run(jobId, () => this.#stepTidy(before, false, false, later));
          else return;
        } catch (error) {
          if (error instanceof WordCheckError) {
            // No send was started. Release the allowance and never fund on a later tick.
            this.#failJob(jobId, error.message, "unsent");
            return;
          }
          // A retry can itself be refused while checking the task, balance or approval.
          const current = this.#store.state.jobs[jobId];
          if (current && await this.#retryUnsentPost(before, current, error)) {
            checked = undefined;
            continue;
          }
          if (current?.phase === "hiring" && current.hireRetryAt !== undefined && current.hireAttemptAt === null &&
              creationFailure(error) === "refused") {
            this.#retryCreation(current, error);
            return;
          }
          if (before.phase === "cleared" && error instanceof WalletError && error.code !== "NETWORK") this.#failJob(jobId, error.message);
          if (protectFiles && this.#pendingFileCheck(before)) {
            this.#waitForFileCheck(before, error, true);
            return;
          }
          if (!protectFiles || !this.#jobFailedAt.has(jobId)) this.#log(`job ${jobId} ${before.phase}: ${describeError(error)}`);
          // A pass counts the wait from its own start (jobServed), as the next pass does: a step that fails after a
          // timeout must not push the retry past the pass that comes one idle pace later.
          const served = protectFiles ? this.#jobServed.get(jobId) : undefined;
          const failedNow = this.#now();
          this.#jobFailedAt.set(jobId, { at: served !== undefined && served <= failedNow ? served : failedNow, tries: (this.#jobFailedAt.get(jobId)?.tries ?? 0) + 1 });
          return;
        }
        // Only a step of the pass itself (it protects the delivery) ends the retries: a read the app asked for does not.
        if (protectFiles && !later?.has(jobId)) {
          const previous = this.#jobFailedAt.get(jobId);
          if (previous) this.#log(`job ${jobId} tracking resumed after ${previous.tries} failed attempt${previous.tries === 1 ? "" : "s"}`);
          this.#jobFailedAt.delete(jobId);
        }
        const after = this.#store.state.jobs[jobId];
        if (after === undefined || after.phase === before.phase) return;
        // Posted, and read back a moment ago. Whoever said yes hears it now. The next pass follows the job.
        if (after.phase === "active" && currentApproval()) return;
      }
    });
  }

  async #checkJobWords(job: JobRecord, check = this.#checkWords) {
    // At recovery the published payload, if any, is the one the payment commits to.
    const published = job.phase === "hiring" || !!job.jobSpecUri;
    const spec = published ? job.jobSpec : (this.#services.jobPayload ?? buildJobSpec)({
      title: job.title, request: job.request, acceptance: job.acceptance,
      listing: isRequest(job) ? null : job.listing as Address, ...(job.terms && { terms: job.terms }),
    });
    const seller = async () => {
      const words = await this.#services.servicePayload?.(job.listingSpecHashHex);
      if (words) await check({ kind: "service", spec: words }, job.listingSpecHashHex);
    };
    const results = await Promise.allSettled([
      check({ kind: "job", spec }, published ? job.jobSpecHashHex : undefined),
      isRequest(job) ? undefined : seller(),
    ]);
    // Finish both questions. A refusal still explains what to change if the other check timed out.
    const failures = results.filter(result => result.status === "rejected");
    if (failures.length) throw (failures.find(r => r.reason?.code === "NOT_ALLOWED") ?? failures[0]!).reason;
  }

  async #checkBeforePublish(job: JobRecord, look = this.#chain, words?: Promise<void>) {
    const [seconds] = await Promise.all([look.clusterTime({ fresh: true }), words]);
    if (!job.approvedCosts?.networkFees || job.approvedCosts.expiresAt <= this.#now() ||
        !job.terms || job.terms.deadline <= seconds) {
      throw new WalletError("NOT_AVAILABLE", "This quote has expired. Request a new quote.");
    }
  }

  // Publication starts only after the yes passes. The funding accounts
  // depend on the fixed task address, not the upload reply. Read alongside
  // it, discard on a slow upload, another debit or a wait for this payer.
  #readWhilePublishing(job: JobRecord, payer: Address, checks?: OrderChecks) {
    if (!checks || !this.#chain.prepareSigning || job.terms?.contest || childForJob(this.#store.state, job)) return;
    // A paced USDC read can expire while the brief is being published. Take it under the payer lock.
    if (job.mint === USDC && isRequest(job) && !this.#chain.personal) return;
    // A speculative balance read would expire in the payer queue.
    if (currentApproval()?.posting && this.#yeses > 1) return;
    if (this.#locks.has("creation:" + payer) || this.#creationWait(payer)) return;
    const ready = this.#fundingLook(job, payer);
    checks.reading = { ready, at: Date.now(), revision: this.#balanceRevision };
    // A failed upload never consumes this read.
    void ready.catch(() => {});
  }

  async #fundingLook(job: JobRecord, payer: Address, checks?: OrderChecks) {
    const reading = checks?.reading;
    if (reading) {
      delete checks!.reading;
      const seen = await reading.ready;
      if (reading.revision === this.#balanceRevision && Math.abs(Date.now() - reading.at) < 500) return seen;
    }
    const more = isRequest(job) ? (this.#approvers.length ? [] : [(await findModerationConfigPda())[0]]) : await gateAccounts({
      listing: job.listing as Address, hash: values.hexToBytes(job.listingSpecHashHex),
    }, this.#approvers);
    return this.#lookAtOrder(job, payer, more, !job.terms?.contest && !childForJob(this.#store.state, job));
  }

  /** cleared -> hiring: fix the payer and the task address, re-check terms. */
  async #stepClear(job: JobRecord, checks?: OrderChecks): Promise<void> {
    const checked = checks && Math.abs(Date.now() - checks.before) < 1_000 ? checks.look : undefined;
    if (isRequest(job)) {
      await this.#stepClearRequest(job, checked, checks);
      return;
    }
    const listing = job.listing as Address;
    const [look] = await Promise.all([
      checked ?? atOnce(this.#chain, [listing, ...await gateAccounts({ listing, hash: values.hexToBytes(job.listingSpecHashHex) }, this.#approvers)]),
      checks?.words ?? this.#checkJobWords(job),
    ]);
    await this.#checkBeforePublish(job, look);
    const payer = await this.#payerSigner(job);
    let terms: ListingTerms;
    try {
      terms = await readHireableListing(look, listing);
    } catch (error) {
      if (error instanceof WalletError && error.code !== "NETWORK") {
        this.#failJob(job.id, `${error.message} Nothing was spent.`);
        return;
      }
      throw error;
    }
    if (
      terms.mint !== job.mint || terms.priceLamports.toString() !== job.priceLamports ||
      terms.version.toString() !== job.expectedVersion ||
      values.bytesToHex(terms.specHash) !== job.listingSpecHashHex
    ) {
      this.#failJob(
        job.id,
        "The service changed its price or terms after you saw them. Nothing was spent.",
      );
      return;
    }
    if (terms.deliverySecs === null || terms.deliverySecs !== job.terms?.listingDurationSecs) {
      throw new WalletError("PRICE_CHANGED", "The service delivery period changed. Request a new quote.");
    }
    let clock = look;
    if (await findListingGate(look, this.#services, terms, await this.#moderatorsIn(look)) === null) {
      await this.#acquireListingGate(terms);
      // That can take a while, so the network is asked for the time again.
      clock = this.#chain;
    }
    await this.#checkBeforePublish(job, clock);
    // The request is published now: after the person's OK, before any money
    // moves. The hire commits to the hash of exactly what was published.
    let published: PublishedJob;
    try {
      const publishing = this.#services.publishJobSpec({
        title: job.title,
        request: job.request,
        acceptance: job.acceptance,
        ...(job.terms && { terms: job.terms }),
        listing: job.listing as Address,
        signer: payer,
      });
      this.#readWhilePublishing(job, payer.address, checks);
      published = await publishing;
    } catch (error) {
      if (error instanceof WalletError && error.code !== "NETWORK") {
        this.#failJob(job.id, `${error.message} Nothing was spent.`);
        return;
      }
      throw error;
    }
    const task = await taskAddressFor(payer.address, values.hexToBytes(job.taskIdHex));
    this.#patchJob(job.id, (entry) => {
      entry.jobSpec = published.spec;
      entry.jobSpecHashHex = published.hashHex;
      entry.jobSpecUri = published.uri;
      entry.task = task;
      entry.phase = "hiring";
    });
  }

  /**
   * cleared -> hiring, for a request: publish it (after the person's OK,
   * before any money moves), then fix the task address and the time by which
   * it must be delivered.
   */
  async #stepClearRequest(job: JobRecord, checked?: Chain, checks?: OrderChecks): Promise<void> {
    await this.#checkBeforePublish(job, checked, checks?.words ?? this.#checkJobWords(job));
    const payer = await this.#payerSigner(job);
    let published: PublishedJob;
    try {
      const publishing = this.#services.publishJobSpec({
        title: job.title,
        request: job.request,
        acceptance: job.acceptance,
        ...(job.terms && { terms: job.terms }),
        listing: null,
        signer: payer,
      });
      this.#readWhilePublishing(job, payer.address, checks);
      published = await publishing;
    } catch (error) {
      if (error instanceof WalletError && error.code !== "NETWORK") {
        this.#failJob(job.id, `${error.message} Nothing was spent.`);
        return;
      }
      throw error;
    }
    const task = await taskAddressFor(payer.address, values.hexToBytes(job.taskIdHex));
    const deadline =
      job.requestDeadline ?? (await this.#chain.clusterTime()) + (job.deliverWithinSecs ?? DEFAULT_REQUEST_DAYS * DAY_SECS);
    this.#patchJob(job.id, (entry) => {
      entry.jobSpec = published.spec;
      entry.jobSpecHashHex = published.hashHex;
      entry.jobSpecUri = published.uri;
      entry.task = task;
      entry.requestDeadline = deadline;
      entry.phase = "hiring";
    });
  }

  #markHired(jobId: string, signature?: string): void {
    const job = this.#store.state.jobs[jobId];
    this.#patchJob(jobId, (entry, state) => {
      if (!entry.hireLanded) this.#noteCreation(state, entry);
      const child = childForJob(state, entry);
      if (child) {
        const hold = childHolds(state.agents[entry.agentId]!).childHolds?.[jobId];
        if (hold) {
          hold.funded = true;
          // Until the funding receipt is readable, protect the whole purchase.
          hold.futurePurchase = hold.purchase;
        }
        child.view.child.task = entry.task;
        child.view.phase = "awaiting-publication";
        const funding = signature ?? child.send?.signature;
        if (funding) {
          entry.signatures.hire = funding;
          child.view.child.fundingSignature = funding;
          child.dispatch = {signature: funding, outcome: "landed", fee: null};
          delete child.send;
        }
        const spend = state.agents[entry.agentId]!.jobSpends?.find(row => row.id === entry.id);
        if (spend) spend.at = this.#dayNow();
        else if (hold) reserveJobSpend(state.agents[entry.agentId]!, entry.id, microcents(BigInt(hold.purchase), hold.rate), 0n, this.#dayNow(), true);
      }
      if (entry.phase === "failed") entry.error = null;
      entry.phase = "hired";
      delete entry.hireRetryAt;
      delete entry.fundingPayer;
      delete entry.hireLanded;
      delete entry.hireLastValidBlockHeight;
      delete entry.hireTransaction;
      entry.hiredAt ??= signature === undefined ? entry.hireAttemptAt ?? this.#now() : this.#now();
      if (signature !== undefined) entry.signatures.hire = signature;
    });
    // The main balance's first job makes its one-time record: quote again,
    // showing the last quote until then.
    if (job?.payer === "main" && this.#postCostCache !== null) {
      this.#postCostCache = { ...this.#postCostCache, at: 0 };
    }
    this.#dropBalances();
    this.#emit({ type: "overview" });
  }

  async #reconcileFundedChild(job: JobRecord) {
    const child = childForJob(this.#store.state, job);
    const signature = job.signatures.hire ?? child?.send?.signature;
    if (!child || !signature || job.hiredAt === null || child.dispatch?.fee != null) return;
    const charge = await this.#chain.reviewDebit?.(signature, child.view.payer as Address);
    if (!charge) return;
    this.#store.update(state => {
      const r = childForJob(state, job)!;
      r.dispatch = {signature,outcome:"landed",fee:String(charge.fee),debit:String(charge.debit)};
      delete r.send;
      r.view.child.fundingSignature = signature;
      r.view.child.signature = job.signatures.accept ?? job.signatures.cancel ?? null;
      r.view.phase = job.phase === "hired" ? "awaiting-publication" : r.view.importReceipt ? "imported" : "funded";
      const hold = childHolds(state.agents[job.agentId]!).childHolds?.[job.id];
      if (hold) {
        const spent = (r.purchaseSends ?? []).reduce((n,a) => n + BigInt(a.debit ?? "0"), charge.debit);
        const left = BigInt(hold.purchase) - spent;
        hold.futurePurchase = String(left > 0n ? left : 0n);
      }
      finishChildReserve(state, state.jobs[job.id]!);
    });
  }

  async #childLanded(job: JobRecord) {
    if (!job.task) return false;
    return hireLanded(this.#chain, this.#agentRecord(job.agentId).address as Address, job.task as Address, {
      listing: job.listing as Address, priceLamports: BigInt(job.priceLamports), jobSpecHash: values.hexToBytes(job.jobSpecHashHex),
    });
  }

  /**
   * A creation that may already have been sent: the chain says whether it
   * landed. True when that was the case to settle, so nothing is sent again.
   */
  async #reconcileCreation(
    job: JobRecord,
    landed: () => Promise<boolean>,
    what: "order" | "request",
    observeOnly = false,
  ): Promise<boolean> {
    // Every retry needs a fresh, successful absence check, even after a restart.
    if (job.hireAttemptAt === null && !job.hireRetries && !job.hireCooldowns) return false;
    const matched = await landed().catch(async error => {
      // An unavailable task cannot permit a retry. Its independent receipt can still settle the hold.
      if (!observeOnly && job.fundingPayer && job.hireAttemptAt !== null) await this.#checkCreationReceipt(job, what);
      throw error;
    });
    if (matched) this.#markHired(job.id);
    else if (observeOnly || job.hireLanded) return true;
    else if (job.hireAttemptAt === null) return false;
    else if (childForJob(this.#store.state, job)) {
      const marker = childForJob(this.#store.state, job)!.send;
      const outcome = marker && await this.#chain.workOutcome?.(marker);
      // A connection that is behind has not seen a hire that landed. It waits until the chain proves that it never can.
      if (marker && outcome === "expired" && await this.#chain.sendNeverLands?.(marker).catch(() => false) !== true) return true;
      if (marker && (outcome === "expired" || outcome === "failed")) {
        const agent = this.#agentRecord(job.agentId);
        const receipt = outcome === "failed" ? await this.#chain.reviewDebit?.(marker.signature, agent.address as Address) : null;
        if (outcome === "failed" && !receipt) return true;
        if (job.phase === "hiring" && receipt && creationCooldown(receipt.error)) {
          this.#creationRefused(job, receipt.fee, marker.signature);
          return true;
        }
        const debit = receipt?.fee ?? 0n;
        this.#patchJob(job.id, (entry, state) => {
          const agent = state.agents[entry.agentId]!;
          const holds = childHolds(agent).childHolds;
          const child = childForJob(state, entry)!;
          const rate = holds?.[job.id]?.rate ?? state.approvals[child.view.quote.id]?.quoteRate;
          if (rate) reserveJobSpend(agent, job.id, microcents(debit, rate), 0n, this.#dayNow(), true);
          if (holds) delete holds[job.id];
          entry.phase = child.view.phase = "failed";
          entry.error = "The supplier hire did not land.";
          child.dispatch = {signature: marker.signature, outcome, fee: String(debit), debit: String(debit)};
          delete child.send;
        });
      }
    } else await this.#checkCreationReceipt(job, what);
    return true;
  }

  /** An absent task can lag a landed signature. Never recreate it or restart its posting clock. */
  async #checkCreationReceipt(job: JobRecord, what: "order" | "request", error?: unknown) {
    const signature = job.signatures.hire;
    const lastValidBlockHeight = job.hireLastValidBlockHeight;
    if (signature && lastValidBlockHeight) {
      const outcome = job.hireFailed ? "failed" : await this.#chain.workOutcome?.({ signature, lastValidBlockHeight });
      if (!outcome || outcome === "pending") return;
      if (outcome === "landed") {
        // The task may lag the signature. Wait for a matching task before publication.
        if (!job.hireLanded) this.#patchJob(job.id, (entry, draft) => {
          this.#noteCreation(draft, entry);
          delete entry.fundingPayer;
          entry.hireLanded = true;
        }, false);
        return;
      }
      // A structured rejection may have no status. Expiry alone supplies no reason.
      if (outcome === "failed" || (error instanceof AgencError && error.code !== null)) {
        if (outcome === "failed" && job.phase === "hiring" && (creationCooldown(error) || !error) &&
            (job.payer === "main" || this.#store.state.agents[job.agentId])) {
          // The reward can no longer move. Release the balance even if the fee read fails.
          // Keep the signature and the daily reservation until we know the fee and reason.
          if (!job.hireFailed) this.#patchJob(job.id, entry => { entry.hireFailed = true; }, false);
          const receipt = await this.#chain.reviewDebit?.(signature, this.#authority(job));
          if (!receipt) return;
          if (creationCooldown(receipt.error ?? error)) {
            this.#creationRefused(job, receipt.fee, signature);
            return;
          }
        }
        const reason = hireFailureText(error, what, job.mint === USDC ? this.#jobPayerName(job) : undefined, true);
        this.#failJob(job.id, reason);
        await this.#countFailedPurchase(job.id, outcome);
        return;
      }
      if (await this.#chain.sendNeverLands?.({ signature, lastValidBlockHeight,
        ...(job.hireTransaction && { signedTransaction: job.hireTransaction }) }, job.task as Address).catch(() => false)) {
        this.#failJob(job.id, didNotReachMarketplace(what), "unsent");
        return;
      }
    }
    if (job.hireAttemptAt !== null && this.#now() - job.hireAttemptAt > HIRE_RECONCILE_GRACE_MS) {
      this.#failJob(job.id, job.mint || signature
        ? "The task could not be confirmed. Check its address and balances before retrying. A SOL fee may apply."
        : didNotReachMarketplace(what));
    }
  }

  /** A failed purchase that still counts against a balance or an agent's day. An older record that holds nothing is looked at when somebody opens it. */
  #purchaseHeld(job: JobRecord): boolean {
    return job.phase === "failed" && !!job.signatures.hire && !!job.hireLastValidBlockHeight &&
      (!!job.fundingPayer || !!job.hireLanded || !!job.hireFailed || (job.payer === "agent" && !!this.#store.state.agents[job.agentId]?.jobSpends?.some(row => row.id === job.id)));
  }

  /**
   * A purchase that failed after it was signed keeps in the agent's day what it really paid: its network fee, or nothing when it
   * can never land. Until the network tells which, the whole amount stays counted, and every pass asks again.
   */
  async #countFailedPurchase(jobId: string, known?: "failed" | "expired"): Promise<void> {
    const job = this.#jobRecord(jobId), signature = job.signatures.hire, lastValidBlockHeight = job.hireLastValidBlockHeight;
    if (job.phase !== "failed" || job.hireLanded || !signature || !lastValidBlockHeight) return;
    // An unsent purchase keeps neither its attempt time nor its bytes. Nothing can land, so its hold ends.
    // A signed failure without proof keeps its attempt time, also when it lost the bytes.
    if (job.payer === "main" && job.fundingPayer === this.mainAddress && job.hireAttemptAt === null && !job.hireTransaction) {
      this.#patchJob(jobId, entry => { delete entry.fundingPayer; delete entry.hireLastValidBlockHeight; }, false);
      return;
    }
    const receipt = { signature, lastValidBlockHeight, ...(job.hireTransaction && { signedTransaction: job.hireTransaction }) };
    try {
      const outcome = job.hireFailed ? "failed" : known ?? await this.#chain.workOutcome?.(receipt);
      if (outcome === "expired" && !await this.#chain.sendNeverLands?.(receipt, job.task as Address)) return;
      if (!outcome || outcome === "pending") return;
      if (outcome === "landed") {
        if (!job.hireLanded) this.#patchJob(jobId, (entry, draft) => {
          this.#noteCreation(draft, entry);
          delete entry.fundingPayer;
          entry.hireLanded = true;
        }, false);
        return;
      }
      // A failed signature ends the balance hold even if its actual fee is not readable yet.
      if (outcome === "failed" && job.payer === "agent" && !job.hireFailed)
        this.#patchJob(jobId, entry => { delete entry.fundingPayer; entry.hireFailed = true; }, false);
      const spender = job.payer === "agent" ? this.#store.state.agents[job.agentId] : undefined;
      const paid = outcome === "failed" && spender?.jobSpends?.some(row => row.id === jobId)
        ? (await this.#chain.reviewDebit?.(signature, (job.fundingPayer ?? spender.address) as Address))?.fee : 0n;
      if (paid === undefined) return;
      this.#patchJob(jobId, (entry, draft) => {
        delete entry.fundingPayer;
        delete entry.hireFailed;
        delete entry.hireLastValidBlockHeight;
        delete entry.hireTransaction;
        if (entry.payer !== "agent") return;
        const agent = draft.agents[entry.agentId];
        if (!agent) return;
        const spend = agent.jobSpends?.find(row => row.id === jobId);
        const rate = draft.approvals[entry.approvalId ?? ""]?.quoteRate ?? draft.lastSolUsd?.value;
        if (paid === 0n) agent.jobSpends = agent.jobSpends?.filter(row => row.id !== jobId) ?? [];
        else if (spend && rate) spend.microcents = microcents(paid, rate).toString();
      }, false);
    } catch (error) { this.#log(`job ${jobId} cost: ${describeSendFailure(error)}`); }
  }

  /** Forget a refused creation only together with the cost and count of that try. */
  #creationRefused(job: JobRecord, fee = 0n, signature?: string) {
    this.#nextPost.delete(job.id);
    this.#patchJob(job.id, (entry, draft) => {
      this.#noteCreation(draft, entry);
      // A lagging node can supply the same blockhash. Count the try, but charge a signature only once.
      const attempts = entry.hireCooldowns ??= [];
      if (signature && attempts.includes(signature)) fee = 0n;
      attempts.push(fee && signature ? signature : null);
      const child = childForJob(draft, entry);
      if (child) delete child.send;
      const agent = draft.agents[entry.agentId];
      if (signature && agent && entry.payer === "agent") {
        settleStep(agent, signature, fee ? "failed" : "expired");
        // This cost survives a decline, expiry or a new approval. Reserve only the remainder for this job.
        const rate = draft.approvals[entry.approvalId ?? ""]?.quoteRate ?? draft.lastSolUsd?.value;
        if (fee && rate) {
          const cost = microcents(fee, rate);
          reserveJobSpend(agent, signature, cost, 0n, this.#dayNow(), true);
          const spend = agent.jobSpends?.find(row => row.id === entry.id);
          if (spend?.microcents) spend.microcents = String(BigInt(spend.microcents) - cost);
          const hold = childHolds(agent).childHolds?.[entry.id];
          if (hold) hold.purchase = String(BigInt(hold.purchase) - fee);
        }
      }
      if (fee) entry.hireFees = String(BigInt(entry.hireFees ?? 0) + fee);
      clearCreationSend(entry);
      delete entry.hireRetryAt;
    });
    this.#dropBalances();
  }

  /** Release the payer lock between tries. The five-second timer also checks this deadline. */
  #retryCreation(job: JobRecord, error?: unknown): void {
    const retries = job.hireRetries ?? 0;
    if (retries >= HIRE_BUSY_RETRIES) {
      this.#failJob(job.id, didNotReachMarketplace(isRequest(job) ? "request" : "order"), "unsent");
      return;
    }
    const wait = Math.min(15_000, 5_000 * 2 ** retries);
    this.#patchJob(job.id, entry => {
      entry.hireAttemptAt = null;
      entry.hireRetries = retries + 1;
      entry.hireRetryAt = Math.max(this.#now() + wait, rpcBusy(error)?.retryAt ?? 0);
    });
    if (error !== undefined) {
      // Both the send and its retry checks can fail. Keep endpoint details out of the log.
      const name = error instanceof Error ? error.name : "";
      const kind = ["WalletError", "AgencError", "RpcBusyError", "SolanaError", "TypeError"].includes(name) ? name : "Error";
      this.#log(`job ${job.id} send refused before signing (${kind}). Retry ${retries + 1} of ${HIRE_BUSY_RETRIES}.`);
    }
  }

  /**
   * Send the transaction that creates the job's task, once, and let the
   * chain say what happened. The caller holds the payer's lock and has
   * checked the money.
   */
  async #sendCreation(
    job: JobRecord,
    what: "order" | "request",
    publication: JobRecord["publication"],
    landed: () => Promise<boolean>,
    send: (options: Pick<SendOptions, "onSigned" | "assertAuthorized">) => Promise<string>,
  ): Promise<void> {
    // Written before the send: after a crash the chain decides the outcome.
    // A child writes its signed receipt and this timestamp together in the pre-broadcast hook.
    const child = childForJob(this.#store.state, job);
    if (!child) this.#patchJob(job.id, (entry) => {
      delete entry.hireRetryAt;
      entry.hireAttemptAt = this.#now();
    });
    let signed: string | undefined;
    // Fee, blockhash and simulation reads can outlast the quote. Stop both
    // signing and dispatch at expiry, including on a resumed purchase.
    let expired = false;
    const gate = this.#orderGate(job);
    const assertAuthorized = () => {
      gate?.check();
      if (job.approvedCosts && this.#now() >= job.approvedCosts.expiresAt) {
        expired = true;
        throw new WalletError("NOT_AVAILABLE", "This quote has expired.");
      }
    };
    const left = purchaseStepFee(this.#chain, job.approvedCosts) - BigInt(job.hireFees ?? 0);
    let overBudget = false;
    const create = () => send({ assertAuthorized, onSigned: tx => {
      assertAuthorized();
      if (operationFee(tx) > left) {
        overBudget = true;
        throw new WalletError("PRICE_CHANGED", "The network fee exceeds the remaining quote.");
      }
      if (signed) throw new WalletError("NOT_AVAILABLE", "The funding transaction is awaiting confirmation.");
      const signature = getSignatureFromTransaction(tx);
      signed = signature;
      if (!child) this.#patchJob(job.id, entry => {
        entry.signatures.hire = signature;
        if (publication) entry.publication = publication;
        entry.fundingPayer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address;
        entry.hireLastValidBlockHeight = tx.lifetimeConstraint.lastValidBlockHeight.toString();
        entry.hireTransaction = getBase64EncodedWireTransaction(tx);
      }, false);
    } });
    try {
      const dispatch = () => this.#purchaseSend(job, "hire", create, gate);
      this.#markHired(job.id, await withFeeLimit(left, BASE_FEE_LAMPORTS, dispatch));
    } catch (error) {
      if (overBudget && !signed) return this.#returnToOwner(job.id, "The remaining quote cannot cover the network fee. Review the quote again.");
      // Only a refusal of the first dispatch, or sizing before signing, proves a free retry.
      const refused = error instanceof PreflightRefusal && error.signature === signed;
      if ((refused || (!signed && !childForJob(this.#store.state, job)?.send)) && creationCooldown(error, !refused)) {
        this.#creationRefused(job, 0n, signed);
        return;
      }
      if (!child && postNetworkError(error) && (!signed || this.#chain.sendNeverDispatched?.(signed))) throw error;
      if (signed && !child && unitRefused(signed) && this.#jobRecord(job.id).signatures.hire === signed) {
        this.#patchJob(job.id, clearCreationSend, false);
        throw new MoreUnits();
      }
      if (error instanceof PreflightRefusal && error.signature === signed && !child) {
        this.#failJob(job.id, refusedBeforeSending(error.cause, what), "unsent");
        return;
      }
      // Outside the limits after all, and nothing left this wallet: the same quote waits for the owner.
      if (gate?.refusal && !gate.passed) return this.#returnToOwner(job.id, gate.refusal.message, signed);
      if (expired && !signed) {
        this.#failJob(job.id, "The quote expired before funding. Get a new quote.", "unsent");
        return;
      }
      // Token rent and fee reads can fail before the SDK has a transaction to dispatch.
      // Once signed, even a 429 can be a lost reply or a failed confirmation read.
      const failure = creationFailure(error, signed);
      if (signed && !child) {
        if (await landed().catch(() => false)) this.#markHired(job.id);
        else if (failure === "failed" || assertionFailed(error) || creationCooldown(error)) await this.#checkCreationReceipt(this.#jobRecord(job.id), what, error);
        return;
      }
      if (!child && job.mint === USDC && failure === "refused") {
        this.#retryCreation(job, error);
        return;
      }
      this.#log(`job ${job.id} ${what}: ${describeError(error)}`);
      const signature = signed;
      if (signature) this.#patchJob(job.id, entry => { entry.signatures.hire = signature; }, false);
      if (await landed().catch(() => false)) {
        this.#markHired(job.id);
      } else if (childForJob(this.#store.state, job)?.send) {
        await this.#reconcileCreation(this.#jobRecord(job.id), landed, what);
      } else if (failure !== "unknown" && (job.mint || error instanceof AgencError)) {
        if (!job.mint && failure === "refused" && (job.hireRetries ?? 0) < HIRE_BUSY_RETRIES) {
          // The network turned it away before taking it. Nothing moved, and
          // the task address admits one task only, so the next pass simply
          // sends it again.
          this.#patchJob(job.id, (entry) => {
            entry.hireAttemptAt = null;
            entry.hireRetries = (entry.hireRetries ?? 0) + 1;
          });
        } else {
          // A purchase that was not signed cost nothing, so nothing of it stays in the agent's day. A supplier's counts itself.
          this.#failJob(job.id, hireFailureText(error, what, job.mint === USDC ? this.#jobPayerName(job) : undefined),
            signed || child ? undefined : "unsent");
        }
      }
      // Otherwise the outcome is unknown: the next pass reconciles it.
    }
  }

  /** hiring -> hired, for a request: create its task with the reward in escrow. */
  async #stepSendRequest(job: JobRecord, readOnly = false, checks?: OrderChecks): Promise<void> {
    const authority = this.#authority(job);
    const task = job.task as Address;
    const intent: RequestIntent = {
      ...(job.terms?.contest && { maxEntries: job.terms.contest.maxEntries }),
      taskId: values.hexToBytes(job.taskIdHex),
      jobSpecHash: values.hexToBytes(job.jobSpecHashHex),
      minReputation: job.terms?.eligibility?.minReputation ?? 0,
      requiredCapabilities: BigInt(job.terms?.eligibility?.requiredCapabilities ?? "1"),
      ...(job.mint && {mint:job.mint}),
      rewardLamports: BigInt(job.priceLamports),
      deadline: BigInt(job.requestDeadline ?? 0),
      reviewWindowSecs: BigInt(job.terms?.reviewWindowSecs ?? this.#config.reviewWindowSecs ?? DEFAULT_REVIEW_WINDOW_SECS),
    };
    const landed = (): Promise<boolean> => requestLanded(this.#chain, authority, task, intent);
    if (await this.#reconcileCreation(job, landed, "request", readOnly && (!job.terms?.contest || job.phase === "failed")) || readOnly) return;
    const payer = await this.#payerSigner(job);
    await this.#lock(this.#payerLock(job), async () => {
      // Reconciliation above ruled out a previous payment. A restart loses the in-memory answer.
      const [look] = await Promise.all([this.#fundingLook(job, payer.address, checks), this.#checkJobWords(job)]);
      // Addresses only. The gate itself is read after the funding signature confirms.
      if (currentApproval() && !this.#approvers.length)
        void this.#moderatorsIn(look.chain).catch(() => {});
      let deposits;
      try {
        deposits = await this.#jobDeposits(job, payer.address, look.chain);
      } catch (error) {
        if (!(error instanceof WalletError) || error.code === "NETWORK") throw error;
        if (error.code === "NOT_ENOUGH_MONEY" && this.#keepQuote(job)) return;
        this.#failJob(job.id, error.message);
        return;
      }
      const floor = await look.chain.getMinimumBalanceForRentExemption(0);
      const balance = deposits.payerSol ?? await look.chain.getBalance(payer.address);
      const hold = await this.#serviceHold(payer.address);
      const need = (job.mint ? 0n : intent.rewardLamports) + deposits.total - BigInt(job.hireFees ?? 0) + floor;
      if (balance < need + hold) {
        if (this.#keepQuote(job)) return;
        this.#failJob(job.id, hold > 0n && balance >= need ? SERVICE_HOLD_REFUSAL
          : job.mint ? this.#jobSolShortfall(job) : "There was not enough money to post the request. Nothing was spent.");
        return;
      }
      try {
        if (!await this.#authorizeCreation(job, deposits, look)) return;
      } catch (error) {
        if (!(error instanceof WalletError) || error.code === "NETWORK") throw error;
        this.#failJob(job.id, error.message);
        return;
      }
      if (job.payer === "agent" && job.contestRegistration && job.contestRegistration.rent !== "0") {
        const id = this.#earn.contestRegistrationId(job.agentId, job.contestRegistration.agentId, true);
        if (id !== job.contestRegistration.agentId) {
          this.#failJob(job.id, "The agent registration changed. Get a new contest quote.");
          return;
        }
      }
      const chainExpiry = job.contestRegistration ? await this.#chain.clusterTime() + Math.floor((job.approvedCosts!.expiresAt - this.#now()) / 1000) : 0;
      await this.#sendCreation(job, "request", deposits.publication, landed, options => job.contestRegistration
        ? sendContest(this.#chain, payer, intent, job.contestRegistration, chainExpiry, options) : withSigningLook(look.chain, "request", () => sendRequest(this.#chain, payer, intent, options, look.chain)));
    });
  }

  #creationWait(payer: string) {
    const last = this.#store.state.lastCreation?.[payer];
    const start = this.#creationBoot.get(payer);
    // On reopening, check the chain before trusting a date on the previous computer.
    if (start === null) return;
    const elapsed = start !== undefined ? this.#boot() - start : last && this.#now() - last.at;
    if (elapsed === undefined || elapsed < 0) return;
    const pause = this.#creationPauseMs ?? last?.pauseMs ?? 2_000;
    const left = pause - elapsed;
    if (left > 0) return { left, schedule: pause > 60_000 };
  }

  /** The payer lock can end at dispatch. Only creations queue through confirmation and the pause. */
  async #stepHire(job: JobRecord, readOnly = false, checks?: OrderChecks): Promise<void> {
    if (readOnly) return this.#tryCreation(job, true);
    const payer = this.#authority(job);
    return this.#lock("creation:" + payer, async () => {
      while (!this.#closed) {
        if (job.hireAttemptAt === null) {
          const paid = BigInt(job.hireFees ?? 0);
          if ((job.hireCooldowns?.length ?? 0) >= CREATION_TRIES) {
            this.#failJob(job.id, "The marketplace asked us to wait between jobs on all three tries." +
              (paid ? "" : " Nothing was spent."), "unsent");
            return;
          }
          if (paid && purchaseStepFee(this.#chain, job.approvedCosts) - paid < BASE_FEE_LAMPORTS) {
            this.#returnToOwner(job.id, `The network charged ${solText(paid)}. Approve the quote again to cover another try.`);
            return;
          }
          if (this.#waitingToRetry(job)) return;
          const wait = this.#creationWait(payer);
          if (wait?.schedule) {
            this.#patchJob(job.id, entry => { entry.hireRetryAt = this.#now() + wait.left; });
            return;
          }
          if (wait) {
            checks = undefined;
            if (this.#config.waitForCreation) await this.#config.waitForCreation(wait.left);
            else await delay(wait.left, undefined, { signal: this.#listingAbort.signal }).catch(error => {
              if (!this.#closed) throw error;
            });
            if (this.#closed) return;
          }
        }
        await this.#tryCreation(job, false, checks);
        const next = this.#store.state.jobs[job.id];
        if (!next || next.phase !== "hiring" || next.hireAttemptAt !== null || next.hireCooldowns?.length === job.hireCooldowns?.length) return;
        job = next;
        checks = undefined;
      }
    });
  }

  // Only a busy network sets a delay of its own. For a creation pause the
  // saved date is a wake-up time, and can be stale after a clock correction.
  #waitingToRetry(job: JobRecord) {
    const now = this.#now();
    if (job.hireRetryAt === undefined || job.updatedAt > now || now >= job.hireRetryAt) return false;
    if (job.hireRetries) return true;
    const payer = job.payer === "main" ? this.mainAddress : this.#store.state.agents[job.agentId]?.address;
    return !payer || !!this.#creationWait(payer);
  }

  /** Check again after waiting, including the task itself on every retry. */
  async #tryCreation(job: JobRecord, readOnly = false, checks?: OrderChecks): Promise<void> {
    if (job.hireRetryAt !== undefined && job.hireAttemptAt === null) {
      if (this.#waitingToRetry(job)) return;
      if (this.#chain.rpcPaused && !currentApproval()) {
        // Other calls can start another pause before the timer wakes. Count one
        // blocked try per maximum pause without sending anything into the pause.
        if (this.#now() - job.updatedAt >= DEFAULT_MAX_PAUSE_MS) this.#retryCreation(job);
        return;
      }
    }
    if (isRequest(job)) {
      await this.#stepSendRequest(job, readOnly, checks);
      return;
    }
    const authority = this.#authority(job);
    const task = job.task as Address;
    const intent = {
      listing: job.listing as Address,
      providerAgent: job.providerAgent as Address,
      taskId: values.hexToBytes(job.taskIdHex),
      jobSpecHash: values.hexToBytes(job.jobSpecHashHex),
      ...(job.mint && {mint:job.mint}),
      priceLamports: BigInt(job.priceLamports),
      listingVersion: BigInt(job.expectedVersion),
      listingSpecHash: values.hexToBytes(job.listingSpecHashHex),
      reviewWindowSecs: BigInt(job.terms?.reviewWindowSecs ?? this.#config.reviewWindowSecs ?? DEFAULT_REVIEW_WINDOW_SECS),
    };
    const landed = (): Promise<boolean> => hireLanded(this.#chain, authority, task, intent);
    if (await this.#reconcileCreation(job, landed, "order", readOnly) || readOnly) return;
    const payer = await this.#payerSigner(job);

    await this.#lock(this.#payerLock(job), async () => {
      const terms = {
        listing: intent.listing,
        providerAgent: intent.providerAgent,
        name: job.title,
        category: null,
        priceLamports: intent.priceLamports,
        version: intent.listingVersion,
        specHash: intent.listingSpecHash,
        deliverySecs: null,
        ratingCount: 0,
      };
      // Reconciliation above ruled out a previous payment. A restart loses the in-memory answer.
      const [look] = await Promise.all([this.#fundingLook(job, payer.address, checks), this.#checkJobWords(job)]);
      const gate = await findListingGate(look.chain, this.#services, terms, await this.#moderatorsIn(look.chain));
      if (gate === null) {
        this.#failJob(
          job.id,
          "That service is no longer cleared by the marketplace's safety check. Nothing was spent.",
        );
        return;
      }
      let deposits;
      try {
        deposits = await this.#jobDeposits(job, payer.address, look.chain);
      } catch (error) {
        if (!job.mint || !(error instanceof WalletError) || error.code !== "NOT_ENOUGH_MONEY") throw error;
        if (this.#keepQuote(job)) return;
        this.#failJob(job.id, error.message);
        return;
      }
      const floor = await look.chain.getMinimumBalanceForRentExemption(0);
      const balance = deposits.payerSol ?? await look.chain.getBalance(payer.address);
      const hold = await this.#serviceHold(payer.address);
      const need = (job.mint ? 0n : intent.priceLamports) + deposits.total - BigInt(job.hireFees ?? 0) + floor;
      if (balance < need + hold) {
        if (this.#keepQuote(job)) return;
        this.#failJob(job.id, hold > 0n && balance >= need ? SERVICE_HOLD_REFUSAL
          : job.mint ? this.#jobSolShortfall(job) : "There was not enough money to place the order. Nothing was spent.");
        return;
      }
      try {
        const child = childForJob(this.#store.state, job);
        if (child) await this.childHires.checkFunding(child, job);
        if (!await this.#authorizeCreation(job, deposits, look)) return;
      } catch (error) {
        if (!(error instanceof WalletError) || error.code === "NETWORK") throw error;
        this.#failJob(job.id, error.message);
        return;
      }
      const child = childForJob(this.#store.state, job);
      if (child) {
        const expiry = child.view.quote.expiresAt;
        await inTransportScope({
          signal: AbortSignal.timeout(Math.max(1, expiry - this.#now())),
          beforeSend: async () => {
            if ((await readProtocolConfig(this.#chain)).treasury !== child.view.treasury)
              refuseChild("The treasury changed. Review the supplier quote again.");
          },
          sending: receipt => {
            if (this.#now() >= expiry) refuseChild("The supplier quote expired before dispatch.");
            const live = childForJob(this.#store.state, job)!;
            const policy = childPolicyFor(childState(this.#store.state), this.#agentRecord(job.agentId), live.parentListing);
            if (!policy || childDigest(policy) !== childDigest(live.view.policy)) refuseChild("The supplier policy changed before dispatch.");
            const agent = this.#agentRecord(job.agentId);
            const held = childHolds(agent).childHolds?.[job.id];
            if (!held || BigInt(live.view.maxDebit.lamports) - BigInt(job.hireFees ?? 0) > this.#workRoom(agent, held.rate, job.id))
              refuseChild("The daily allowance changed before dispatch.");
            this.#store.update(draft => {
              childForJob(draft, job)!.send = receipt;
              draft.jobs[job.id]!.hireAttemptAt = this.#now();
            });
          }, confirmed() {},
        }, () => this.#sendCreation(job, "order", undefined, landed, options => sendHire(this.#chain, payer, intent, gate, job.approvedCosts!.protocolFeeBps, job.approvedCosts!.rentTerms!, options)));
        return;
      }
      await this.#sendCreation(job, "order", deposits.publication, landed, options => withSigningLook(look.chain, "hire", () =>
        sendHire(this.#chain, payer, intent, gate, job.approvedCosts!.protocolFeeBps, job.approvedCosts!.rentTerms!, options, look.chain)));
    });
  }

  /** Follow an existing task before every publication attempt, including after a long moderation wait. */
  async #postingTask(job: JobRecord, look: Chain | Promise<Chain>) {
    const seen = await (async () => this.#funding(job, await look))().catch(error => {
      if (job.unclaimed) this.#patchJob(job.id, entry => { delete entry.unclaimed; });
      throw error;
    });
    if (seen?.status === "cancelled") {
      this.#recordRefund(job.id, job.signatures.cancel ?? null, null);
      return;
    }
    if (job.unclaimed !== !!seen?.unclaimed) this.#patchJob(job.id, entry => { entry.unclaimed = !!seen?.unclaimed; });
    if (!seen?.unclaimed) {
      // Another observer may already have seen a claim, delivery or settlement.
      // Follow that task without sending, or announcing a new post.
      if (seen && seen.status !== "open") this.#patchJob(job.id, entry => {
        entry.chainStatus = seen.status;
        entry.phase = "active";
        entry.publicationVerified = false;
      });
      return;
    }
    return seen;
  }

  /** hired -> active only after reading back the exact on-chain commitment. */
  async #stepPost(job: JobRecord, readOnly = false): Promise<void> {
    const task = job.task as Address;
    const hash = values.hexToBytes(job.jobSpecHashHex);
    const creator = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
    /** The job, the approval of its words, and one account more. */
    const lookAt = async (more: Address) => {
      const keys = [task, more, ...readOnly ? [] : await gateAccounts({ task, hash }, this.#approvers,
        more === RENT && !!currentApproval()?.posting)];
      if (readOnly || (more !== RENT && !fullAllowance()) || childForJob(this.#store.state, job))
        return atOnce(this.#chain, keys);
      const next = this.#nextPost.get(job.id);
      this.#nextPost.delete(job.id);
      const ready = next?.activation && !fullAllowance() && Math.abs(Date.now() - next.at) < 2_000
        ? await next.activation.catch(() => undefined) : undefined;
      return signingLook(this.#chain, [...keys, RENT, (await findProtocolConfigPda())[0]], creator, task, undefined, ready);
    };
    const looking = lookAt((await findTaskJobSpecPda({ task }))[0]);
    const seen = await this.#postingTask(job, looking), look = await looking;
    if (!seen || this.#cancelPending(job)) return;
    const request = isRequest(job);
    const pointer = await activationState(look, task, { creator, hash, uri: job.jobSpecUri });
    if (pointer === "verified") {
      const agent = this.#store.state.agents[job.agentId];
      // Hires can wait behind another listing's work. Use the agreed chain
      // deadline, never the old unconditional ten-minute timer.
      const clock = await look.clusterTime();
      const deadline = seen.deadline;
      const timeoutAt = !request && this.#config.autoRefundAfterMs !== undefined
        ? this.#now() + this.#config.autoRefundAfterMs
        : null;
      const chainRefundAt = deadline > 0 ? this.#now() + Math.max(0, deadline - clock) * 1000 : null;
      const refundAt = timeoutAt === null ? chainRefundAt
        : chainRefundAt === null ? timeoutAt : Math.min(timeoutAt, chainRefundAt);
      this.#patchJob(job.id, (entry, draft) => {
        entry.phase = "active";
        entry.publicationVerified = true;
        const child = childForJob(draft, entry);
        if (child) child.view.phase = "funded";
        entry.chainStatus = "open";
        entry.autoRefundAt = refundAt;
        if (timeoutAt !== null) entry.autoRefundTimeoutAt = timeoutAt;
        if (entry.postingStopped !== "cancel") {
          delete entry.postingStopped;
          entry.error = null;
        }
        delete entry.refundBlockedLamports;
        this.#note(draft, {
          kind: "hired",
          text: entry.mint === USDC && entry.payer
            ? `${agent?.name ?? "You"} ${request ? "posted" : "hired"} ${entry.title} from ${entry.payer === "main" ? "your main balance" : "the agent's balance"}.`
            : request ? `${agent?.name ?? "You"} posted a request: ${entry.title}.`
            : `${agent?.name ?? "An agent"} hired ${entry.title}.`,
          ...(entry.mint && { mint: entry.mint, lamports: BigInt(entry.priceLamports) }),
          agentId: agent === undefined ? null : entry.agentId,
          jobId: entry.id,
          signature: entry.signatures.hire ?? null,
        });
        if (currentApproval()?.posting) fillPostDebit(this.#store, draft, entry, creator);
      }, "confirmed");
      // Publication is verified. Only the SOL debit on its Lately line needs the hire receipts.
      const hired = this.#store.state.activity.at(-1);
      let updated = currentApproval()?.posting && hired?.jobId === job.id ? hired : undefined;
      if (!job.mint && !currentApproval()?.posting && hired?.jobId === job.id && hired.kind === "hired") {
        const sent = this.#jobRecord(job.id);
        const activated = sent.signatures.activate
          ?? childForJob(this.#store.state, sent)?.purchaseSends?.find(a => a.step === "activate" && a.outcome === "landed")?.signature;
        const moved = await hireMovedLamports(this.#chain, creator,
          [sent.signatures.hire, ...(sent.signatures.approval === undefined ? [] : [sent.signatures.approval]), activated]);
        if (moved !== null) {
          this.#store.update(draft => {
            const line = draft.activity.find(row => row.id === hired.id);
            if (line) line.lamports = moved.toString();
          });
          updated = this.#store.state.activity.find(row => row.id === hired.id);
        }
      }
      this.#announceActivity(updated);
      this.#emit({ type: "overview" });
      return;
    }
    if (readOnly || job.postingStopped === "cancel") return;
    const notPosted = job.mint === USDC
      ? "Publication was not confirmed. The job was cancelled. Check USDC credits on Home."
      : request
        ? "The request could not be posted, so it was cancelled and the reward came back."
        : "The job could not be posted, so it was cancelled and the price returned.";
    const giveUpAt = (job.hiredAt ?? job.hireAttemptAt ?? job.createdAt) + POSTING_GIVE_UP_MS;
    const expired = () => this.#now() >= giveUpAt;
    if (expired() || (seen.deadline > 0 && await look.clusterTime({ fresh: true }) >= seen.deadline)) {
      await this.#cancelUnposted(job, notPosted);
      return;
    }
    if (job.postingStopped === "activate" && !await this.#laterRentApproved(job, [TASK_JOB_SPEC_SPACE])) {
      await this.#cancelUnposted(job, laterRentText(request));
      return;
    }
    if (pointer !== "missing" || job.signatures.activate || job.postingStopped) return;

    const payer = await this.#payerSigner(job);
    const findGate = async (now: Chain) => findTaskGate(now, this.#services, { task, creator: payer.address, jobSpecHash: hash }, await this.#moderatorsIn(now));
    let gate = await findGate(look), found = look;
    let jobSpecUri = job.jobSpecUri;
    if (jobSpecUri === null) {
      // A job hired before requests were published first. Publishing it now
      // only helps if that gives the very request the hire committed to, and
      // text kept in another form than the marketplace publishes never does.
      const brief = {
        title: job.title,
        request: job.request,
        acceptance: job.acceptance,
        ...(job.terms && { terms: job.terms }),
        listing: request ? null : (job.listing as Address),
      };
      const published = inPublishedForm(brief) ? await this.#services.publishJobSpec({ ...brief, signer: payer }) : null;
      if (published === null || published.hashHex !== job.jobSpecHashHex) {
        await this.#cancelUnposted(job, notPosted);
        return;
      }
      const uri = published.uri;
      jobSpecUri = uri;
      this.#patchJob(job.id, (entry) => {
        entry.jobSpecUri = uri;
      });
      found = await lookAt(RENT);
    }
    if (gate === null) {
      // Confirmed payments are final. A signed dispatch must also pass
      // receipt reconciliation before this pre-dispatch wait can apply.
      const sentAt = job.approvalAttemptAt ?? null;
      if (job.signatures.approval || (sentAt !== null && this.#now() - sentAt < APPROVAL_SETTLE_MS)) return;
      try {
        const target = { kind: "task" as const, task, hash };
        const maximumFee = BigInt(job.approvedCosts?.moderationFee ?? APPROVAL_FEE_LAMPORTS);
        const next = this.#nextPost.get(job.id);
        this.#nextPost.delete(job.id);
        const prepared = next?.budget && Math.abs(Date.now() - next.at) < 10_000 ? await next.budget.catch(() => undefined) : undefined;
        const budget = prepared ?? await quoteModerationBudget(this.#chain, this.#services, payer.address, target, maximumFee);
        const approval = currentApproval();
        if (approval?.posting) approval.hashAt = Date.now();
        const payment = await this.#services.attestTask({
          ...(budget && { computeBudget: budget.request }),
          task,
          jobSpecHashHex: job.jobSpecHashHex,
          jobSpec: job.jobSpec,
          jobSpecUri,
          payer: payer.address,
        });
        if (this.#cancelPending(job)) return;
        if (expired()) return this.#cancelUnposted(job, notPosted);
        if (payment !== null) {
          // The check took its time. What the payment depends on is looked at again.
          const [[protocol], [moderation]] = await Promise.all([findProtocolConfigPda(), findModerationConfigPda()]);
          const now = await signingLook(this.#chain, [RENT, task, protocol, moderation], payer.address, task, "moderation");
          if (!await this.#postingTask(this.#jobRecord(job.id), now)) return;
          // The moderator signs this transaction, so it cannot carry our Rent
          // check. Compare the rate with the approval right before signing.
          if (!await this.#laterRentApproved(job, [getTaskModerationSize(), TASK_JOB_SPEC_SPACE], now)) {
            await this.#cancelUnposted(job, laterRentText(request));
            return;
          }
          // The buyer pays for the check of its own request.
          await this.#purchaseSend(job, "approval", () =>
            withPurchaseStep(this.#store, this.#chain, job, "attest", maximumFee, () => this.#payApproval(
              payer, payment, target,
              () => this.#patchJob(job.id, entry => { entry.approvalAttemptAt = this.#now(); }),
              budget?.prices, maximumFee, now,
            )));
        }
      } catch (error) {
        if (this.#jobRecord(job.id).postingSend) throw error;
        const refused = error instanceof WalletError && error.code === "NOT_ALLOWED";
        if (childForJob(this.#store.state, job)) {
          this.#patchJob(job.id, entry => {
            entry.error = "The escrow is funded. Finish publication or recover this purchase.";
          });
          return;
        }
        if (refused || expired()) {
          await this.#cancelUnposted(
            job,
            refused
              ? (error as WalletError).message.replace(
                  /so the job was not posted\.$/,
                  request
                    ? "so the request was cancelled and the reward came back."
                    : "so the job was cancelled and the price returned.",
                )
              : notPosted,
          );
          return;
        }
        throw error;
      }
      for (let attempt = 0; attempt < 20 && gate === null && !expired(); attempt += 1) {
        if (this.#cancelPending(job)) return;
        gate = await findGate(found = await lookAt(RENT));
        if (gate === null) await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
    // The moderation poll may have crossed the timeout or a cancellation.
    if (this.#cancelPending(job)) return;
    if (expired()) return this.#cancelUnposted(job, notPosted);
    if (gate === null || !await this.#postingTask(this.#jobRecord(job.id), found)) return;
    try {
      const activationGate = gate;
      const uri = jobSpecUri;
      const rentTerms = request ? undefined : job.approvedCosts?.rentTerms;
      await this.#purchaseSend(job, "activate", () =>
        withPurchaseStep(this.#store, this.#chain, job, "activate", purchaseStepFee(this.#chain, job.approvedCosts),
          () => withSigningLook(found, "activate", () => sendActivation(this.#chain, payer, { task, jobSpecHash: hash, jobSpecUri: uri }, activationGate, rentTerms, found))));
    } catch (error) {
      const pending = this.#jobRecord(job.id).postingSend;
      if (postNetworkError(error) && (!pending || this.#chain.sendNeverDispatched?.(pending.signature))) throw error;
      if (pending?.step === "activate" && unitRefused(pending.signature)) {
        this.#patchJob(job.id, entry => { delete entry.postingSend; }, false);
        throw new MoreUnits();
      }
      if (error instanceof LaterRentRose) {
        await this.#cancelUnposted(job, laterRentText(request));
        return;
      }
      this.#log(`job ${job.id} activate: ${describeError(error)}`);
      const current = this.#jobRecord(job.id);
      if (current.postingSend && !await this.#reconcilePurchase(current)) return;
    }
    // A transaction reply does not prove that the expected pointer is readable.
    const current = this.#jobRecord(job.id);
    if (current.phase === "hired") await this.#stepPost(current, true);
  }

  /** A hire pays later accounts at the landing rate. True while that stays within its approved Rent. */
  async #laterRentApproved(job: JobRecord, spaces: readonly number[], look = this.#chain) {
    const approved = isRequest(job) ? undefined : job.approvedCosts?.rentTerms;
    return approved === undefined || await laterRentWithinApproval(look, approved, spaces) !== null;
  }

  /** The job's provider, or null for a request nobody is known to have taken. */
  #provider(job: JobRecord): Address | null {
    return job.providerAgent === "" ? null : (job.providerAgent as Address);
  }

  async #settleChild<T>(job: JobRecord, action: "cancel" | "expiry", send: () => Promise<T>) {
    const fee = purchaseStepFee(this.#chain, job.approvedCosts);
    const dispatch = () => withFeeLimit(fee, BASE_FEE_LAMPORTS, send);
    if (!childForJob(this.#store.state, job)) return dispatch();
    return this.#lock(this.#payerLock(job), () => this.#spendingJob.run(job.id, async () => {
      await this.#reconcileReview(job.id);
      const rent = action === "cancel" ? await creatorRecordCost(this.#chain, this.#agentRecord(job.agentId).address as Address) : 0n;
      const price = await this.#freshRate(true);
      await this.#knowDay();
      return withChildSettlement(this.#store, this.#chain, job, action, rent, () => this.#dayNow(), (price && this.#priceOut(price))!, dispatch);
    }));
  }

  async #sendRefund(job: JobRecord, payer: KeyPairSigner, provider: Address | null, look?: Chain) {
    try {
      return await this.#purchaseSend(job, "cancel", () => this.#settleChild(job, "cancel", () =>
        sendCancel(this.#chain, payer, job.task as Address, provider, job.approvedCosts?.cancellationRent, look)));
    } catch (error) {
      const pending = this.#jobRecord(job.id).postingSend;
      if (pending?.step !== "cancel") throw error;
      if (unitRefused(pending.signature)) {
        this.#patchJob(job.id, entry => { delete entry.postingSend; }, false);
        throw new MoreUnits();
      }
      if ((await this.#funding(job).catch(() => null))?.status === "cancelled") return pending.signature;
      this.#emit({ type: "job", jobId: job.id });
      throw new WalletError("NOT_AVAILABLE", "Waiting for cancellation to confirm. Market will check again.", { cause: error });
    }
  }

  /** Cancel a hired job that never got posted, and record the refund. */
  async #cancelUnposted(job: JobRecord, message: string): Promise<void> {
    if (this.#cancelPending(job) || this.#jobRecord(job.id).postingSend) return;
    if (childForJob(this.#store.state, job)) {
      this.#patchJob(job.id, record => { record.error = "Publication stopped. Review the funded supplier escrow."; });
      return;
    }
    if (job.terms?.contest) {
      this.#patchJob(job.id, record => { record.error = "Publication stopped. Review a cancellation quote to recover the prize."; });
      return;
    }
    const payer = await this.#payerSigner(job);
    const provider = this.#provider(job);
    if (await this.#spendingJob.run(job.id, () => this.#refundBlocked(job, payer.address, provider))) return;
    const seen = await this.#funding(job);
    if (seen?.status === "cancelled") return this.#recordRefund(job.id, null, null);
    if (!seen?.unclaimed) return;
    const signature = await this.#sendRefund(job, payer, provider);
    this.#recordRefund(job.id, signature, message);
  }

  /** Show the missing SOL until the payer can fund the cancellation. */
  async #refundBlocked(job: JobRecord, payer: Address, provider: Address | null): Promise<boolean> {
    const quote = job.approvedCosts;
    const approvedRent = quote?.cancellationRent;
    const rent = await creatorRecordCost(this.#chain, payer, undefined, !!job.mint);
    if (quote?.networkFees && approvedRent && (rent > BigInt(approvedRent) ||
        (!this.#chain.computeBudgetFor && jobNetworkFees(this.#chain) > BigInt(quote.networkFees)))) {
      const message = job.phase === "hired" && job.approvedCosts?.rentTerms &&
        !await this.#laterRentApproved(job, [getTaskModerationSize(), TASK_JOB_SPEC_SPACE])
        ? "The network's account deposits rose. Review the new refund cost before cancelling."
        : "Refund costs changed. Review the new cost before cancelling.";
      this.#forgetRecordCost(job, true);
      if (job.error !== message) this.#patchJob(job.id, entry => { entry.error = message; });
      return true;
    }
    const fee = purchaseStepFee(this.#chain, quote);
    // A supplier settlement reserves the entire approved step before dispatch.
    const task = childForJob(this.#store.state, job) ? undefined : job.task as Address;
    const missing = await withFeeLimit(fee, BASE_FEE_LAMPORTS, () =>
      cancelShortfall(this.#chain, payer, !!job.mint, { rent, maximumFee: fee, task, provider }));
    const blocked = missing > 0n ? missing.toString() : undefined;
    if (blocked !== job.refundBlockedLamports) {
      this.#patchJob(job.id, (entry) => {
        if (blocked === undefined) delete entry.refundBlockedLamports;
        else entry.refundBlockedLamports = blocked;
      });
    }
    return blocked !== undefined;
  }

  #recordRefund(jobId: string, signature: string | null, message: string | null): void {
    this.#forgetWorker(jobId);
    const refunded = this.#store.state.jobs[jobId];
    if (refunded !== undefined) this.#forgetRecordCost(refunded);
    // Its place is free again: the person may want to hire the same service once more.
    if (refunded?.listing) this.#discovery.fullUntilNow(refunded.listing);
    this.#patchJob(jobId, (entry, draft) => {
      entry.phase = "done";
      entry.chainStatus = "cancelled";
      entry.outcome = "refunded";
      entry.autoRefundAt = null;
      entry.error = message;
      delete entry.postingSend;
      delete entry.postingStopped;
      delete entry.unclaimed;
      delete entry.refundBlockedLamports;
      if (signature !== null) entry.signatures.cancel = signature;
      const refund = signature ? usdcRefundActivity(this.#store, draft, entry, this.mainAddress) : undefined;
      this.#note(draft, {
        kind: refund?.kind ?? (entry.mint ? "note" : "refunded"),
        text: refund?.text ?? (entry.mint ? `${REFUND_RECORDED}${entry.title} to ${entry.payer === "agent" ? "the agent's balance" : "your main balance"}. Check USDC credits on Home.` : isRequest(entry)
          ? `${entry.title} was cancelled and the reward came back.`
          : `${entry.title} was cancelled and the price came back.`),
        ...(entry.mint && {mint:entry.mint}),
        lamports: BigInt(entry.priceLamports),
        agentId: entry.agentId === "" ? null : entry.agentId,
        jobId: entry.id,
        signature,
      });
    }, "confirmed");
    this.#dropBalances();
    this.#emit({ type: "activity" });
    this.#emit({ type: "overview" });
  }

  /** One of this wallet's own agents delivered the job just paid or given up: its row reads the settlement now. */
  #sellerSeesPaid(task: string | null): void {
    if (task === null || this.#closed) return;
    for (const agentId of Object.keys(this.#store.state.agents)) {
      void this.#earn.checkDeliveredNow(agentId, task).then((read) => {
        if (!read || this.#closed) return;
        this.#emit({ type: "activity" });
        this.#emit({ type: "overview" });
      }, () => undefined);
    }
  }

  /** Add what a job cost to what its buyer has spent in all, or take it off again (`#takeEndBack`). */
  #countPaid(draft: WalletState, job: JobRecord, units: bigint): void {
    const add = (spent: string | undefined): string => {
      const total = BigInt(spent ?? "0") + units;
      return (total > 0n ? total : 0n).toString();
    };
    const agent = draft.agents[job.agentId];
    if (job.mint) {
      if (agent) agent.usdcSpent = add(agent.usdcSpent);
      else draft.mainUsdcSpent = add(draft.mainUsdcSpent);
    } else if (agent !== undefined) agent.spentLamports = add(agent.spentLamports);
    // A request the person posted from the main balance.
    else if (job.agentId === "") draft.mainSpentLamports = add(draft.mainSpentLamports);
  }

  #recordPaid(jobId: string, signature: string | null): void {
    this.#forgetWorker(jobId);
    this.#patchJob(jobId, (entry, draft) => {
      if (entry.outcome === "paid") return;
      entry.phase = "done";
      entry.chainStatus = "completed";
      entry.outcome = "paid";
      if (signature !== null) entry.signatures.accept = signature;
      this.#countPaid(draft, entry, BigInt(entry.priceLamports));
      this.#note(draft, {
        kind: "paid",
        text: entry.mint ? `Total price for ${entry.title}.` : `Paid for ${entry.title}.`,
        ...(entry.mint && {mint:entry.mint}),
        lamports: BigInt(entry.priceLamports),
        agentId: entry.agentId,
        jobId: entry.id,
        signature,
      });
    }, "confirmed");
    this.#dropBalances();
    this.#emit({ type: "activity" });
    this.#emit({ type: "overview" });
    this.#sellerSeesPaid(this.#store.state.jobs[jobId]?.task ?? null);
  }

  /** When the marketplace first showed a job without the end this wallet booked for it. */
  readonly #endDoubtedAt = new Map<string, number>();

  /**
   * The marketplace shows a job without the end this wallet booked. A node that is a little behind does so for a moment.
   * When it is still so a minute later, that end did not happen: the job goes on from what the marketplace shows, what
   * was counted for the end is taken off, and its line in the activity gives way to one that says so. True then.
   */
  #takeEndBack(job: JobRecord, shown: ChainTaskStatus): boolean {
    const now = this.#now(), since = this.#endDoubtedAt.get(job.id);
    if (since === undefined || now < since) this.#endDoubtedAt.set(job.id, now);
    if (since === undefined || now - since < END_DOUBT_MS) return false;
    this.#endDoubtedAt.delete(job.id);
    this.#patchJob(job.id, (entry, draft) => {
      const paid = entry.outcome === "paid";
      if (paid) this.#countPaid(draft, entry, -BigInt(entry.priceLamports));
      entry.phase = "active";
      entry.outcome = null;
      entry.chainStatus = shown;
      entry.error = null;
      delete entry.finalDeliveryChecked;
      delete entry.paidDeliveryRetry;
      // It may have been booked before the job's text was published. `#stepTrack` goes back to that step.
      if (entry.publicationVerified !== true && !entry.signatures.activate) entry.publicationVerified = false;
      draft.activity = draft.activity.filter(row => row.jobId !== entry.id || !(row.kind === "paid" || row.kind === "refunded" ||
        (row.kind === "note" && row.text.startsWith(REFUND_RECORDED))));
      this.#note(draft, { kind: "note", agentId: entry.agentId === "" ? null : entry.agentId, jobId: entry.id,
        text: `${entry.title} was shown as ${paid ? "paid" : "cancelled"}, but it was not.` + (shownEnd(shown) !== null ? ""
          : ` The job is still running and its ${isRequest(entry) ? "reward" : "price"} is still held.`) });
    });
    this.#dropBalances();
    this.#emit({ type: "activity" });
    this.#emit({ type: "overview" });
    return true;
  }

  /**
   * rt16-b bug 3: part of the deposits comes back to the payer in the payment's own transaction.
   * Its own Lately line names it, so Lately adds up to what the balance did. One read, once.
   */
  async #notePaymentBack(jobId: string, payer: Address, signature: string): Promise<void> {
    if (this.#store.state.jobs[jobId]?.paymentBackLamports) return;
    const back = await paymentBackLamports(this.#chain, payer, signature);
    if (back !== null) this.#recordPaymentBack(jobId, signature, back);
  }

  #recordPaymentBack(jobId: string, signature: string, back: bigint): void {
    const job = this.#store.state.jobs[jobId];
    if (back <= 0n || job?.outcome !== "paid" || job.signatures.accept !== signature || job.paymentBackLamports) return;
    // Only Lately changed. A new job timestamp would cause the open card to read the same receipt again.
    this.#store.update(draft => {
      const entry = draft.jobs[jobId]!;
      entry.paymentBackLamports = back.toString();
      this.#note(draft, { kind: "tidied", text: paymentBackNoteText(entry.title), lamports: back,
        agentId: entry.agentId === "" ? null : entry.agentId, jobId: entry.id, signature });
    });
    this.#announceActivity(this.#store.state.activity.at(-1));
  }

  #announceActivity(line?: WalletState["activity"][number]): void {
    this.#emit({ type: "activity", ...(!this.#inChat && line && { entry: activityView(line, this.#cachedPanelRate(this.#now())) }) });
  }

  /**
   * What a look at one job reads: its accounts in one request, with the clock only when the last sample is too old to count
   * on from. Reading the clock at each look moved the refund time by milliseconds, so every look announced a change and the
   * open card read the job again (0.1.34: 651 requests in ten minutes).
   */
  #lookAt(job: JobRecord, provider: Address | null): JobTracking {
    let clock = this.#estimatedClock();
    const onClock = clock ? undefined : (seconds: number) => {
      clock = this.#lastChainClock = { seconds, readAt: this.#now() };
    };
    return { read: observeJobs(this.#chain, [jobAccounts(job, provider)], onClock),
      clock: async () => clock ??= await this.#readTrackingClock() };
  }

  /** active: mirror the chain, refund a job nobody takes, fetch a delivery. */
  async #stepTrack(job: JobRecord, observed = false, tracking?: JobTracking, protectFiles = false): Promise<void> {
    const task = job.task as Address;
    const request = isRequest(job);
    let provider = this.#provider(job);
    // Whether the provider has its record yet: per provider, so it is read
    // again when a request changes hands.
    let knownRecorded = job.providerRecorded;
    // A look sends nothing, so it reads the job as a pass does. A step that may send reads it afresh.
    const shared = tracking ?? (observed ? this.#lookAt(job, provider) : undefined);
    let read = await shared?.read;
    // A pass shares one clock sample for every turned-down job it reads.
    const sharedClock = shared && (async () => (await shared.clock()).seconds);
    let seen = await inspectJob(this.#chain, task, provider, read, sharedClock).catch(error => {
      if (job.unclaimed) this.#patchJob(job.id, entry => { delete entry.unclaimed; });
      throw error;
    });
    if (seen === null) {
      if (job.unclaimed) this.#patchJob(job.id, entry => { entry.unclaimed = false; });
      if (tracking) this.#absent.set(job.id, (this.#absent.get(job.id) ?? 0) + 1);
      return;
    }
    this.#absent.delete(job.id);
    // An end that no transaction of this wallet caused is booked only when a second look says the same.
    if (shownEnd(seen.status) !== null && (await inspectJob(this.#chain, task, null, await tracking?.again?.()))?.status !== seen.status) return;

    if (job.terms?.contest) {
      await this.#trackContest(job, seen, protectFiles);
      return;
    }
    // A worker who claimed before our pointer read can give the task back.
    // Re-enter publication with the original clock before calling it open.
    if (seen.status === "open" && job.publicationVerified === false) {
      this.#patchJob(job.id, entry => { entry.phase = "hired"; entry.chainStatus = "open"; });
      return;
    }
    const unclaimed = seen.status === "open" && seen.workers === 0 && seen.completions === 0;
    // Only an open task needs to be told from one that was not read. The other jobs get no needless mark.
    if (!!job.unclaimed !== unclaimed || (seen.status === "open" && job.unclaimed === undefined))
      this.#patchJob(job.id, entry => { entry.unclaimed = unclaimed; });
    // The task counts its claims, so one that was taken and given back between two looks is noticed too.
    const givenBack = unclaimed ? Number(seen.claimGeneration ?? 0) : 0;
    if (givenBack > (job.givenBack ?? 0)) this.#patchJob(job.id, entry => { entry.givenBack = givenBack; });
    // Its time is over and nobody came before: from here on it ends by itself.
    const end = seen.status === "open" ? seen.deadline : seen.status === "in_progress" ? seen.deadline && seen.deadline + NO_SHOW_GRACE_SECS
      : seen.status === "pending_validation" ? seen.submission?.reviewDeadlineAt ?? 0 : 0;
    const timeOver = (seen.turnDown?.expiryDue ?? null) !== null || (end > 0 && this.#chainNowMs() >= end * 1000);
    // It is said at once, before the money moves, and only together with the state it is about. Of a delivery and of a
    // turn-down the list needs more than the state, so there it comes with the rest of this look.
    const plain = seen.status === "open" || seen.status === "in_progress";
    if (!!job.timeOver !== timeOver && (!timeOver || plain || job.chainStatus === seen.status))
      this.#patchJob(job.id, entry => { entry.timeOver = timeOver; if (plain) entry.chainStatus = seen!.status; });
    // Older wallets could save an active job on the activation reply alone.
    // Verify on open without replaying publication or resetting its deadlines.
    if (observed && unclaimed && job.publicationVerified === undefined && job.payer && !this.#cancelPending(job)) {
      const creator = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
      const pointer = await activationState(this.#chain, task, {
        creator, hash: values.hexToBytes(job.jobSpecHashHex), uri: job.jobSpecUri,
      }).catch(() => null);
      if (pointer === "verified") this.#patchJob(job.id, entry => { entry.publicationVerified = true; });
    }
    if (request) {
      // Nobody is named for a request: who took it is read from the chain.
      if (provider !== null && seen.status === "open" && seen.workers === 0) {
        // Whoever took it let it go, and anyone may take it again.
        provider = null;
        knownRecorded = undefined;
        this.#patchJob(job.id, (entry) => {
          entry.providerAgent = "";
          delete entry.parties;
          delete entry.providerRecorded;
        });
      } else if (
        seen.workers > 0 &&
        (provider === null || (seen.submission === null && !(await this.#holdsClaim(task, provider, read))))
      ) {
        const worker = await (tracking?.worker?.(task) ?? requestWorker(this.#chain, task));
        if (worker !== null && worker !== provider) {
          provider = worker;
          knownRecorded = undefined;
          this.#patchJob(job.id, (entry) => {
            entry.providerAgent = worker;
            delete entry.parties;
            delete entry.providerRecorded;
          });
          read = shared && await observeJobs(tracking?.chain ?? this.#chain, [jobAccounts(job, provider)]);
          seen = (await inspectJob(this.#chain, task, provider, read, sharedClock)) ?? seen;
        }
      }
    }

    // Keep the verified claim facts while the accounts still exist. A released
    // ordinary post may later have a different claimant.
    // A worker may release and reclaim between two reads of an open request.
    const liveRequestClaim = request && seen.status === "in_progress" && seen.workers > 0;
    // Records saved before parties carried the claim generation read it once.
    const missingGeneration = !!job.parties?.workerRegistration && job.parties.claimGeneration === undefined;
    if (!job.parties || job.parties.workerRegistration !== provider || liveRequestClaim || missingGeneration) {
      const parties = await readJobParties(this.#chain, task, provider, read).catch(error => {
        // Never start an automatic review after an incomplete read of the current claim.
        if (protectFiles && seen?.status === "pending_validation") throw error;
        return null;
      });
      if (parties && (parties.workerRegistration || !provider || !job.parties?.workerRegistration)
          && JSON.stringify(job.parties) !== JSON.stringify(parties)) {
        this.#patchJob(job.id, entry => { entry.parties = parties; });
      }
    }
    // Keep the commitment before settlement or cleanup can remove its account.
    if (seen.submission !== null) {
      const pointer = {
        hash: seen.submission.proofHashHex,
        dataBase64: Buffer.from(seen.submission.resultData).toString("base64"),
      };
      const reviewKey = deliveryReviewKey(pointer.hash, seen.submission.submissionCount,
        seen.claimGeneration ?? this.#jobRecord(job.id).parties?.claimGeneration, seen.submission.reviewDeadlineAt);
      const changed = job.deliveryPointer?.hash !== pointer.hash || job.deliveryPointer.dataBase64 !== pointer.dataBase64;
      // 0.1.36 keyed probes by hash and round. Never carry a read across conflicting claim facts.
      const legacy = !job.deliveryPointer?.reviewKey &&
        (!job.deliveryRead || job.deliveryRead.key === `${pointer.hash}:${seen.submission.submissionCount}`) &&
        (!job.parties?.workerRegistration || job.parties.workerRegistration === provider) &&
        (!job.parties?.claimGeneration || !seen.claimGeneration || job.parties.claimGeneration === seen.claimGeneration) &&
        (job.reviewDeadlineAt == null || job.reviewDeadlineAt === seen.submission.reviewDeadlineAt);
      if (legacy && job.deliveryRead?.everReadable) this.#publicRead(job, reviewKey)();
      const sameOutside = isOutsideDelivery(seen.submission.resultData, job.result?.uri);
      if (changed || job.deliveryPointer?.reviewKey !== reviewKey) {
        this.#patchJob(job.id, entry => {
          entry.deliveryPointer = { ...pointer, reviewKey };
          if (changed || (!legacy && sameOutside)) entry.result = null;
          // 0.1.36 verified a file on open or save but never journaled the download. A saved
          // list protects its names from automatic decisions only. It cannot authorize payment.
          else if (legacy && job.result?.verified && job.result.hash === pointer.hash && job.result.files?.length) {
            entry.deliveryPointer.legacyFileList = true;
            if (entry.requiredFileVerdict?.missing?.length) {
              delete entry.requiredFileVerdict;
              delete entry.requiredFileWarning;
            }
          }
        });
      }
      if (seen.status === "completed" && seen.submission.status === SubmissionStatus.Accepted) {
        this.#patchJob(job.id, (entry) => { entry.finalDeliveryChecked = true; });
      }
      // 0.1.31: the looks are kept per job and submission. A new submission (after changes were asked, or by a new
      // claim) starts them again, even with the same fingerprint and pointer.
      const submissionId = `${this.#jobRecord(job.id).parties?.claimGeneration ?? ""}:${seen.submission.submissionCount}`;
      const lookedFor = this.#lookSubmission.get(job.id);
      if (lookedFor !== undefined && lookedFor !== submissionId) this.#deliveryLooks.forget(this.#lookKey(job.id, pointer));
      this.#lookSubmission.set(job.id, submissionId);
    }
    const fileStep = await this.#protectRequiredDelivery(this.#jobRecord(job.id), provider, seen, protectFiles, tracking?.clock);
    if (fileStep === "sent") return;
    // A delivery waiting for review: its review end, so its looks do not wait near the change-request window.
    const inReview = seen.status === "pending_validation" && seen.submission?.status === SubmissionStatus.Submitted;
    await this.#refreshDelivery(this.#jobRecord(job.id), { reviewEndsAt: inReview ? seen.submission!.reviewDeadlineAt : undefined });
    // A failed evidence check must not fall through to either automatic decision about an unread delivery.
    const protectUnread = protectFiles && !observed && fileStep !== "unavailable";
    const turnDownStep = protectUnread
      ? await this.#watchDeliveryReadable(this.#jobRecord(job.id), provider, seen, tracking?.clock, fileStep === "final") : "kept";
    if (turnDownStep === "sent") return;
    // 0.1.31: a turn-down that could not be weighed at this pass comes first at the next one, not a change request now.
    if (protectUnread && fileStep !== "final" && turnDownStep !== "needs_owner" &&
        await this.#protectUnreadDelivery(this.#jobRecord(job.id), provider, seen, tracking?.clock, turnDownStep === "deferred")) return;

    if (seen.status === "completed") {
      if (!this.#jobRecord(job.id).finalDeliveryChecked) {
        // An earlier verified revision is not evidence of what was paid for.
        this.#patchJob(job.id, (entry) => { entry.result = null; delete entry.deliveryPointer; });
      }
      await this.#recoverPaidDelivery(this.#jobRecord(job.id));
      this.#recordPaid(job.id, null);
      return;
    }
    if (seen.status === "cancelled") {
      this.#recordRefund(job.id, null, null);
      return;
    }

    if (!request && seen.status === "open" && seen.workers === 0 && !job.providerGaveBack && (
      job.chainStatus === "in_progress" || givenBack > 0 ||
      // A claim taken and given back between two looks: this wallet's own seller gave it up.
      this.#earn.gaveBack(Object.keys(this.#store.state.agents), task)
    )) {
      // The provider started this hire and gave it back: say so, not "waiting to start".
      this.#patchJob(job.id, (entry) => { entry.providerGaveBack = true; });
    }
    let autoRefundAt: number | null = null;
    const configuredAt = request ? null : job.autoRefundTimeoutAt ?? (this.#config.autoRefundAfterMs === undefined
      ? null : (job.hiredAt ?? job.createdAt) + this.#config.autoRefundAfterMs);
    const clockForTracking = shared?.clock ?? (() => this.#readTrackingClock());
    let openClock: number | undefined;
    if (seen.status === "open") {
      const clock = await clockForTracking();
      openClock = clock.seconds;
      const chainRefundAt = seen.deadline > 0 ? clock.readAt + (seen.deadline - clock.seconds) * 1000 : null;
      autoRefundAt = chainRefundAt === null ? configuredAt
        : configuredAt === null ? chainRefundAt : Math.min(chainRefundAt, configuredAt);
      // The chain's clock counts whole seconds, so one deadline comes out some milliseconds apart at each reading. That is no
      // change: saving it at every look told the open card to read the job again for good (0.1.34).
      if (autoRefundAt !== null && job.autoRefundAt !== null && Math.abs(autoRefundAt - job.autoRefundAt) < REFUND_TIME_SLACK_MS) {
        autoRefundAt = job.autoRefundAt;
      }
      // Migrate before any early return (including a refund blocked by funding).
      if (job.autoRefundAt !== autoRefundAt || (configuredAt !== null && job.autoRefundTimeoutAt !== configuredAt)) {
        this.#patchJob(job.id, (entry) => {
          entry.autoRefundAt = autoRefundAt;
          if (configuredAt !== null) entry.autoRefundTimeoutAt = configuredAt;
        });
      }
    }
    if (seen.status === "open" && seen.workers === 0 && seen.completions === 0) {
      // Also applies to records made by older wallets with a ten-minute
      // autoRefundAt. A queued hire keeps its agreed start window on upgrade.
      const deadlineDue = seen.deadline > 0 && (shared ? openClock! : await this.#chain.clusterTime({ fresh: true })) >= seen.deadline;
      const due = deadlineDue || (configuredAt !== null && this.#now() >= configuredAt);
      if (due && !observed && job.postingStopped !== "cancel") {
        // The shared poll only observes. Re-read the job and clock before spending.
        if (tracking) return this.#stepTrack(this.#jobRecord(job.id));
        const payer = await this.#payerSigner(job);
        if (await this.#spendingJob.run(job.id, () => this.#refundBlocked(job, payer.address, null))) return;
        const signature = await this.#sendRefund(job, payer, null);
        this.#recordRefund(
          job.id,
          signature,
          request
            ? "Nobody took this request in time, so it was cancelled and the reward came back."
            : "Nobody started this job in time, so it was cancelled and the price returned.",
        );
        return;
      }
    }

    if (seen.status === "in_progress" && seen.deadline > 0 && seen.completions === 0 && provider !== null) {
      const { seconds: clock } = await clockForTracking();
      const waitingOnBuyer = seen.submission !== null && seen.submission.status === 1;
      if (!observed && !waitingOnBuyer && clock > seen.deadline + NO_SHOW_GRACE_SECS && job.postingStopped !== "cancel") {
        if (tracking) return this.#stepTrack(this.#jobRecord(job.id));
        const payer = await this.#payerSigner(job);
        if (await this.#spendingJob.run(job.id, () => this.#refundBlocked(job, payer.address, provider))) return;
        const signature = await this.#sendRefund(job, payer, provider);
        this.#recordRefund(
          job.id,
          signature,
          request
            ? "Whoever took this request did not deliver in time, so it was cancelled and the reward came back."
            : "The provider did not deliver in time, so the job was cancelled and the price returned.",
        );
        return;
      }
    }

    if (seen.status === "reject_frozen" && seen.turnDown !== null && provider !== null) {
      // Turned down and on hold. Once its time is over, either side may
      // settle it, and so that no job is left hanging this wallet does. One
      // attempt at a time. A revision 9 turn-down then refunds the buyer
      // (nobody disputed it, or nobody ruled on the dispute); one made before
      // revision 9 pays the provider. What the chain said decides how it is
      // recorded: a refund is never recorded as a payment.
      const recently =
        job.settleAttemptAt != null && this.#now() - job.settleAttemptAt < FROZEN_SETTLE_RETRY_MS;
      if (!observed && seen.turnDown.expiryDue !== null && !recently) {
        if (tracking) return this.#stepTrack(this.#jobRecord(job.id));
        this.#patchJob(job.id, (entry) => {
          entry.settleAttemptAt = this.#now();
        });
        try {
          const payer = await this.#payerSigner(job);
          const settled = await this.#settleChild(job, "expiry", () => sendFrozenExpiry(this.#chain, payer, task, provider!, childForJob(this.#store.state, job)?.settlementTreasury ?? childForJob(this.#store.state, job)?.view.treasury));
          this.#patchJob(job.id, (entry) => {
            entry.signatures.settle = settled.signature;
          });
          if (settled.paidProvider) {
            this.#recordPaid(job.id, settled.signature);
            await this.#notePaymentBack(job.id, payer.address, settled.signature);
          } else {
            const disputed = seen.turnDown.rulingUntil !== null;
            this.#recordRefund(
              job.id,
              settled.signature,
              request
                ? disputed
                  ? "Your turn-down was disputed and nobody ruled in time, so the reward came back."
                  : "Nobody disputed your turn-down in time, so the reward came back."
                : disputed
                  ? "The provider disputed your turn-down and nobody ruled in time, so the price came back."
                  : "The provider did not dispute your turn-down in time, so the price came back.",
            );
          }
          return;
        } catch (error) {
          // The provider's own wallet may have settled it first. One look
          // right away says so. `settleAttemptAt` keeps it from trying again.
          this.#log(`job ${job.id} settle after review: ${describeError(error)}`);
          return this.#stepTrack(this.#jobRecord(job.id));
        }
      }
    }

    const result = this.#jobRecord(job.id).result;
    let providerRecorded = knownRecorded;
    if (seen.status === "pending_validation" && seen.submission !== null) {
      // Whether turning this down would go on the provider's record. Read
      // until it has one: anyone may start it at any time, and nobody can
      // remove it.
      if (providerRecorded !== true && provider !== null) {
        providerRecorded =
          (await providerHasRecord(this.#chain, provider, read).catch(() => undefined)) ?? providerRecorded;
      }
    }
    // On hold after a turn-down, the clock that matters is the one running:
    // the provider's time to dispute, then the reviewers' time to rule.
    const reviewDeadlineAt =
      seen.status === "reject_frozen" && seen.turnDown !== null
        ? (seen.turnDown.rulingUntil ?? seen.turnDown.disputeUntil)
        : (seen.status === "pending_validation" || seen.status === "reject_frozen") &&
            seen.submission !== null
          ? seen.submission.reviewDeadlineAt
          : null;
    // Is a review time over by the chain's clock? The housekeeping pace relaxes only then.
    if (seen.status === "pending_validation" && seen.submission?.status === SubmissionStatus.Submitted) {
      await this.#reviewIsOver(job.id, seen.submission.reviewDeadlineAt, clockForTracking);
    } else this.#reviewEnded.delete(job.id);
    const turnDown = turnDownRecord(seen.turnDown);
    const changed =
      job.chainStatus !== seen.status || !!job.timeOver !== timeOver ||
      (seen.mint && job.mint !== seen.mint) || (seen.tokenReward !== undefined && Boolean(job.tokenReward) !== seen.tokenReward) ||
      job.deadline !== seen.deadline ||
      job.autoRefundAt !== autoRefundAt ||
      job.reviewDeadlineAt !== reviewDeadlineAt ||
      job.result !== result ||
      knownRecorded !== providerRecorded ||
      !sameTurnDown(job.turnDown, turnDown);
    if (!changed) return;
    this.#patchJob(job.id, (entry) => {
      entry.chainStatus = seen.status;
      entry.timeOver = timeOver;
      if (seen.tokenReward !== undefined) entry.tokenReward = seen.tokenReward;
      if (seen.mint) entry.mint = seen.mint;
      entry.deadline = seen.deadline;
      entry.reviewDeadlineAt = reviewDeadlineAt;
      entry.result = result;
      if (turnDown === undefined) delete entry.turnDown;
      else entry.turnDown = turnDown;
      if (providerRecorded !== undefined) entry.providerRecorded = providerRecorded;
      if (seen.status === "pending_validation") {
        entry.changesRequested = false;
        delete entry.requiredFileChange;
      }
      entry.autoRefundAt = autoRefundAt;
    });
  }

  #requiredFileWarning(job: JobRecord, key: unknown, text: string | null) {
    const current = this.#jobRecord(job.id).requiredFileWarning;
    if (text === null) {
      if (current) this.#patchJob(job.id, entry => { delete entry.requiredFileWarning; });
      return;
    }
    const identity = JSON.stringify(key);
    if (current?.key === identity) return;
    this.#patchJob(job.id, (entry, state) => {
      entry.requiredFileWarning = { key: identity, text };
      this.#note(state, { kind: "note", text, agentId: job.agentId || null, jobId: job.id });
    });
    this.#emit({ type: "activity" });
  }

  #recordAutomaticChanges(job: JobRecord): boolean {
    const intent = this.#store.state.reviewIntents?.[job.id];
    if (!intent?.confirmed || !intent.receipt || !intent.automaticChange || job.signatures.changes === intent.receipt.signature) return false;
    const hash = intent.noteHash ?? intent.published?.at(-1);
    if (!hash) return false;
    this.#recordChanges(job.id, intent.receipt.signature, hash, intent.automaticChange.note, intent.automaticChange.notice);
    return true;
  }

  /** A direct read can precede the tracking pass or finish after a new submission. Keep it under its own key. */
  #publicRead(job: JobRecord, key = job.deliveryPointer?.reviewKey) {
    return (name?: string) => {
      if (!key || this.#closed || job.role !== "buying" || job.terms?.contest) return;
      const verified = this.#store.state.jobs[job.id]?.verifiedReads?.[key];
      if (verified && (!name || verified.includes(name))) return;
      this.#patchJob(job.id, entry => {
        const files = (entry.verifiedReads ??= {})[key] ??= [];
        if (name) files.push(name);
      }, false);
    };
  }

  #verifiedFiles(job: JobRecord) {
    const key = job.deliveryPointer?.reviewKey;
    return key ? this.#store.state.jobs[job.id]?.verifiedReads?.[key] : undefined;
  }

  /** A later miss cannot erase a verified read. This evidence never authorizes payment. */
  #stillMissing(job: JobRecord, required: readonly string[], missing: string[]): string[] {
    const verified = this.#verifiedFiles(job);
    const legacy = job.deliveryPointer?.legacyFileList ? job.result?.files : undefined;
    if (!verified?.length && !legacy?.length) return missing;
    return required.length ? missing.filter(name => !verified?.includes(name) && !legacy?.some(file => file.name === name)) : [];
  }

  async #protectRequiredDelivery(job: JobRecord, provider: Address | null, seen: NonNullable<Awaited<ReturnType<typeof inspectJob>>>,
    background: boolean, clock?: () => Promise<TrackingClock>): Promise<"sent" | "unavailable" | "final" | void> {
    if (background && this.#recordAutomaticChanges(job)) {
      this.#finishFileCheck(job.id);
      return "sent";
    }
    const submission = seen.submission;
    if (!provider || seen.status !== "pending_validation" || submission?.status !== SubmissionStatus.Submitted) {
      this.#finishFileCheck(job.id);
      if (background) this.#requiredFileWarning(job, null, null);
      return;
    }
    const privateInputs = approvedPrivateInputs(job);
    const publicFiles = !privateInputs ? requiredDeliveryFiles(publishedOutputs(job.jobSpec)) : undefined;
    if (!privateInputs && !publicFiles) return;
    const task = job.task as Address;
    const deadline = submission.reviewDeadlineAt;
    const key = [task, provider, submission.address, seen.claimGeneration ?? job.parties?.claimGeneration,
      submission.submissionCount, deadline, submission.proofHashHex, Buffer.from(submission.resultData).toString("base64")].join(":");
    // A wait for the person has its own key. A version before 0.1.37 takes any verdict under the plain one for its last
    // word and would never ask; like this it asks at once.
    const waitKey = `${key}:wait`;
    const kept = job.requiredFileVerdict;
    const waiting = kept?.key === waitKey && kept.missing?.length && kept.askAt !== undefined
      ? { missing: kept.missing, askAt: kept.askAt } : undefined;
    const asking = waiting !== undefined && this.#asksForFileNow(job);
    const saved = waiting ? (asking ? undefined : kept)
      : kept?.key === key && !(kept.missing === null && job.result?.verified && job.result.hash === submission.proofHashHex)
        ? kept : undefined;
    let check = this.#fileChecks.get(job.id);
    if (check?.key && check.key !== key) {
      this.#finishFileCheck(job.id);
      check = undefined;
    }
    if (!saved && !check) {
      check = { key, files: new Map(), failures: 0, at: this.#now(), nextAt: this.#now(), inspectionFailed: false };
      this.#fileChecks.set(job.id, check);
    }
    if (check) check.key = key;
    // A view can discover a new submission. Only a fresh tracking pass may act on it.
    if (!background) return "unavailable";
    if (check && this.#now() >= check.at && this.#now() < check.nextAt) return "unavailable";
    // A definite whole-delivery miss has no attachments to inspect. During a hold the
    // readability watch still needs its own fresh evidence, including at the send.
    if (this.#fileChecksPaused(deadline)) {
      if (saved?.missing === null && this.#polls.held() && !this.#chain.rpcPaused) return;
      return "unavailable";
    }

    const warn = async (reason: string, absent: string[] | null) => {
      const deadlinePassed = (clock ? (await clock()).seconds : await this.#chain.clusterTime()) >= deadline;
      const when = deadlinePassed ? "The recorded review deadline has passed. Payment may be collected."
        : `Payment may be collected from ${requiredFileDeadline.format(deadline * 1000)}.`;
      const problem = absent ? missingFileNote(absent.join(", ")) : "The required files could not be verified.";
      this.#requiredFileWarning(job, [provider, submission.proofHashHex, submission.submissionCount, deadline, deadlinePassed, absent, reason],
        `${problem} ${reason} ${when}`);
    };
    if (saved) {
      // A person may have read one of several files since the last background check.
      const absent = publicFiles && saved.missing ? this.#stillMissing(job, publicFiles, saved.missing) : saved.missing;
      if (absent?.length && absent.length !== saved.missing?.length)
        this.#patchJob(job.id, entry => { entry.requiredFileVerdict = { ...saved, missing: absent }; }, false);
      if (saved.reason && absent?.length !== 0) await warn(saved.reason, absent);
      this.#finishFileCheck(job.id);
      if (publicFiles && saved.missing?.length && !job.result?.file && submission.submissionCount >= MAX_REVISION_ROUNDS) return "final";
      return;
    }
    const required = publicFiles ?? requiredDeliveryFiles(await this.#reviewOutputAgreement(job, privateInputs));
    if (!required) {
      this.#patchJob(job.id, entry => { entry.requiredFileVerdict = { key, missing: [] }; }, false);
      this.#finishFileCheck(job.id);
      return;
    }
    const retry = async (error?: unknown) => {
      if (!this.#fileChecksPaused(deadline)) await warn("Market will try again. Review the delivery in Jobs.", null);
      this.#waitForFileCheck(job, error ?? new Error("The required files could not be verified."), !!error, error ? 10_000 : 30_000);
      return "unavailable" as const;
    };
    let quoteError: unknown;
    const currentQuote = () => this.#quoteReview(job, provider, null).then(result => result.quote, error => {
      quoteError = error;
      return null;
    });
    let deliveryMissing = false;
    if (this.#fileChecksPaused(deadline)) return "unavailable";
    const privateQuote = privateInputs ? await reviewRead(currentQuote()) : null;
    if (privateInputs && !privateQuote) return retry(quoteError ?? new Error("The review quote is unavailable."));
    const checkedFile = job.result?.verified && job.result.hash === submission.proofHashHex && job.result.file;
    const read = asking ? null : checkedFile ? { bareFile: true, missing: [...required], textAsFile: false } : privateQuote
      ? await reviewRead(this.#missingReviewFiles(job, provider, privateQuote))
      : await reviewRead(checkPublicFiles(this.#services, submission.proofHashHex, submission.resultData, required, {
          automatic: submission.submissionCount >= MAX_REVISION_ROUNDS ? "reject" : "change",
          cached: job.result, checked: check?.files, verified: this.#publicRead(job),
          onMiss: why => { deliveryMissing = why === "unpublished"; },
        }), fileCheckTimeout(submission.resultData));
    // What this delivery lacked when its text was read. The text is bound by its fingerprint, so that stays true, and a
    // provider who takes the text down later switches nothing off.
    const known = asking ? { missing: waiting!.missing, textAsFile: true } : null;
    const found = read ?? known;
    // A definite miss for the whole delivery still gets the ordinary readability checks.
    if (!found) {
      if (!deliveryMissing || job.result?.verified && job.result.hash === submission.proofHashHex) return retry();
      const reason = "Review the delivery in Market.";
      await warn(reason, null);
      this.#patchJob(job.id, entry => { entry.requiredFileVerdict = { key, missing: null, reason }; }, false);
      this.#finishFileCheck(job.id);
      return;
    }
    const { textAsFile } = found;
    const missing = privateInputs ? found.missing : this.#stillMissing(job, required, found.missing);
    const finish = async (reason?: string, askAt?: number) => {
      if (reason) await warn(reason, missing.length ? missing : null);
      else this.#requiredFileWarning(job, null, null);
      this.#patchJob(job.id, entry => {
        entry.requiredFileVerdict = { key: askAt === undefined ? key : waitKey, missing, ...(reason && { reason }), ...(askAt !== undefined && { askAt }) };
      }, false);
      this.#finishFileCheck(job.id);
    };
    if ("bareFile" in found && found.bareFile) return finish(missing.length ? "Check the file in Market and decide." : undefined);
    if (!missing.length) {
      if (job.deliveryPointer?.legacyFileList && found.missing.some(name => !this.#verifiedFiles(job)?.includes(name)))
        return finish("The earlier app did not record file downloads. Review the delivery in Market.");
      return finish();
    }
    if (this.#fileChecksPaused(deadline)) return "unavailable";
    const remaining = () => this.#chain.clusterTime({ fresh: true }).then(now => deadline - now);
    // Review notes are hosted publicly. Keep filenames from private job terms in the wallet.
    if (privateInputs) return finish("Market cannot publish a change request for private files. Review the delivery in Jobs.");
    // A third delivery takes no change request (MAX_REVISION_ROUNDS), and with no note host none can be sent: say so
    // without a quote. A quote gives the same answer at every pass and check until the review ends, at several reads each
    // (0.1.30 read one such job's task, claim and validation terms every 10 s).
    if (submission.submissionCount >= MAX_REVISION_ROUNDS || !this.#services.postChangeRequest) {
      await finish(`Market cannot ask for changes on this delivery. ${textAsFile ? "Its text may be that file. Read" : "Review"} it in Jobs.`);
      if (submission.submissionCount >= MAX_REVISION_ROUNDS) return "final";
      return;
    }
    // The person may take one text for the one text file the job names. They decide first, and the wallet asks later.
    if (textAsFile) {
      const left = await remaining();
      if (left <= REQUIRED_FILE_LANDING_MARGIN_SECS) return finish(TOO_LATE_TO_ASK);
      const askAt = waiting?.askAt ?? textAsFileAskAt(deadline, this.#reviewWindowSecs(job));
      if (deadline - left < askAt)
        return finish("The text of the delivery may be that file. Read it in Jobs, then pay or ask for changes. " +
          `Without an answer, Market asks for changes from ${requiredFileDeadline.format(askAt * 1000)}.`, askAt);
    }
    const quote = await reviewRead(currentQuote());
    if (!quote) return retry(quoteError ?? new Error("The review quote is unavailable."));
    if (quote.deliveryHash !== submission.proofHashHex || quote.submissionCount !== submission.submissionCount ||
        quote.reviewEndsAt !== deadline * 1000 || (seen.claimGeneration !== undefined && quote.claimGeneration !== seen.claimGeneration))
      return retry(new Error("The submission changed during the check."));
    if (!quote.actions.includes("change"))
      return finish("Market cannot ask for changes on this delivery. Review it in Jobs.");
    if (await remaining() <= REQUIRED_FILE_LANDING_MARGIN_SECS) return finish(TOO_LATE_TO_ASK);
    const prior = this.#store.state.reviewIntents?.[job.id];
    if (prior?.automaticChange?.attempted && prior.automaticChange.claimGeneration === quote.claimGeneration &&
        prior.intendedDelivery?.submissionCount === quote.submissionCount && prior.intendedDelivery.deliveryHash === quote.deliveryHash)
      return finish("Market is checking the change request it sent. Review the delivery in Jobs.");
    const names = missing.join(", ");
    const note = missingFileNote(names);
    const notice = names === ANY_FILE ? "Asked for changes. This job asks for a file. The delivery has none."
      : `Asked for changes: ${names} ${missing.length === 1 ? "is" : "are"} missing.`;
    const review = { quoteId: quote.id, action: "change" as const, note, attachments: [] };
    const landing = landingWindow();
    let readFailed = false;
    // The clock first, then the files (review of 0.1.24): a file that arrives while the clock is read is still seen.
    const checkBeforeSend = async () => {
      if (this.#fileChecksPaused(deadline)) throw new WalletError("NETWORK", "The connection is paused.");
      const left = await remaining();
      if (left <= REQUIRED_FILE_LANDING_MARGIN_SECS)
        throw new WalletError("NOT_ALLOWED", "Too little time remains to ask for changes.");
      landing.until(left - REQUIRED_FILE_LANDING_MARGIN_SECS);
      const current = await reviewRead(known ? this.#quotedSubmission(job, provider, quote).then(() => known)
        : this.#missingReviewFiles(job, provider, quote, undefined, "change"), fileCheckTimeout(submission.resultData));
      if (!current) {
        readFailed = true;
        throw new WalletError("NOT_AVAILABLE", "The required files could not be verified.", { retryable: true });
      }
      if (this.#fileChecksPaused(deadline) || JSON.stringify(this.#stillMissing(job, required, current.missing)) !== JSON.stringify(missing)) {
        readFailed = true;
        throw new WalletError("NOT_ALLOWED", "The required files changed. Check the delivery again.");
      }
    };
    try {
      await this.#withReviewPayment(job, quote, "change", async payer => {
        const reason = await this.#publishDecision(job, payer, review, job.changes.at(-1)?.hashHex ?? null, quote);
        const signature = await sendChangesRequest(this.#chain, payer, task, provider, reason.hash, quote, deadline);
        this.#recordChanges(job.id, signature, reason.hex, note, notice);
      }, false, { note, notice, beforeSend: checkBeforeSend, abandon: landing.signal });
      this.#finishFileCheck(job.id);
      return "sent";
    } catch (error) {
      if (this.#jobRecord(job.id).requiredFileChange === notice) {
        this.#finishFileCheck(job.id);
        return "sent";
      }
      if (readFailed) {
        check?.files.clear();
        return retry();
      }
      if (error instanceof ReviewFundingShortfall) {
        await warn(this.ownerGuard ? "The wallet asks for changes as soon as the agent's wallet has a little more SOL for the network fee."
          : "Market will retry the change request. Check the balance and the daily allowance.", missing);
        this.#waitForFileCheck(job, error, false, 30_000);
        return "unavailable";
      }
      if (isNetworkTrouble(error) || (error instanceof WalletError && error.code === "NETWORK")) return retry(error);
      this.#log(`job ${job.id} automatic change request: ${describeSendFailure(error)}`);
      return finish("Market could not confirm a change request. Review the delivery in Jobs.");
    } finally {
      landing.close();
    }
  }

  /** Turn down deliveries that cannot be read, by itself: the setting in Settings > Market (on unless turned off). */
  turnDownUnreadableSetting(set?: boolean, isOwner = true): { on: boolean } {
    if (set !== undefined) {
      if (!isOwner) throw new WalletError("NOT_ALLOWED", "This setting is the owner's.");
      this.#store.update(state => { state.turnDownUnreadable = set; });
      // A delivery that waits on this setting is looked at again by the next wake, not by the next idle pass.
      this.#jobServed.clear();
      this.#log(`delivery readability: turning down deliveries that cannot be read is ${set ? "on" : "off"}`);
      this.#emit({ type: "overview" });
    }
    return { on: this.#autoTurnDownOn() };
  }

  #autoTurnDownOn(): boolean {
    // Behind the owner's lock turning a delivery down takes the passphrase. The wallet asks for changes instead.
    return this.ownerGuard === undefined && this.#store.state.turnDownUnreadable !== false;
  }

  readonly #readDecisionLogged = new Map<string, string>();

  /** One line in the local log for each decision about a delivery's readability, said once while its reason stays. */
  #logReadDecision(jobId: string, decision: string, why: string) {
    if (this.#readDecisionLogged.get(jobId) === decision + why) return;
    this.#readDecisionLogged.set(jobId, decision + why);
    this.#log(`job ${jobId} delivery readability: ${decision}: ${why}`);
  }

  /**
   * 0.1.29: tell the person at once when a delivery on a job they posted cannot be read, look again (after 10
   * minutes, an hour, then every hour) until it can or the job is settled, and, with the setting on, turn it down
   * by itself near the end of its review time (`autoTurnDownGate`). The turn-down is the Market card's own: the same
   * send, with a note of its own. It runs here, in the wallet's tracking pass, so it works with the window closed.
   * Returns `sent` when it turned the delivery down, and `deferred` when its clock or quote read gave up: it is weighed again at
   * the next pass, and no change is asked meanwhile (0.1.31).
   */
  async #watchDeliveryReadable(job: JobRecord, provider: Address | null, seen: Awaited<ReturnType<typeof inspectJob>>, passClock?: () => Promise<TrackingClock>, finalFile = false): Promise<TurnDownStep> {
    this.#turnDownDeferred.delete(job.id);
    const submission = seen?.submission;
    const probe = this.#services.probeDelivery;
    if (!provider || job.role !== "buying" || job.terms?.contest || seen?.status !== "pending_validation" ||
        submission?.status !== SubmissionStatus.Submitted || (!probe && !finalFile) || approvedPrivateInputs(job) ||
        job.deliveryPointer?.hash !== submission.proofHashHex) return "kept";
    // A readable note is not a readable file. Never reuse an earlier text-only watch or a prior claim's checks.
    const key = deliveryReviewKey(submission.proofHashHex, submission.submissionCount,
      seen.claimGeneration ?? job.parties?.claimGeneration, submission.reviewDeadlineAt, finalFile);
    const deadlineMs = submission.reviewDeadlineAt * 1000;
    const required = finalFile ? requiredDeliveryFiles(publishedOutputs(job.jobSpec)) : undefined;
    let watch = job.deliveryRead?.key === key ? job.deliveryRead : newWatch(key);
    const lastRound = submission.submissionCount >= MAX_REVISION_ROUNDS;
    const save = (next: ReadWatch) => {
      next.nextAt = nextReviewLook(next, deadlineMs, lastRound, REQUIRED_FILE_LANDING_MARGIN_SECS * 1000);
      watch = next;
      // The watch is bookkeeping: a look that finds nothing new tells nobody (the caller announces a change).
      this.#patchJob(job.id, entry => {
        entry.deliveryRead = next;
        if (finalFile && next.everReadable && entry.requiredFileVerdict) {
          entry.requiredFileVerdict = { key: entry.requiredFileVerdict.key, missing: [] };
          delete entry.requiredFileWarning;
        }
      }, false);
    };
    // A pass may estimate when to wake. Only the chain can time a miss that counts against the worker.
    const sampled = async (): Promise<number> => passClock ? (await passClock()).seconds : this.#chain.clusterTime();
    const alreadyRead = () => {
      const current = this.#jobRecord(job.id);
      if (required) return !this.#stillMissing(job, required, required.length ? [...required] : [ANY_FILE]).length;
      return current.result?.verified && current.result.hash === submission.proofHashHex ||
        this.#verifiedFiles(job) !== undefined;
    };
    const inspect = async (): Promise<Pick<ReadCheck, "state" | "reason" | "missing" | "workerIssue"> | undefined> => {
      if (finalFile) {
        if (!required) return { state: "unknown", reason: "the file requirements are unavailable" };
        const result = await reviewRead(checkPublicFiles(this.#services, submission.proofHashHex, submission.resultData,
          required, { automatic: "reject", cached: job.result, verified: this.#publicRead(job) }), fileCheckTimeout(submission.resultData));
        if (!result) return { state: "unknown", reason: "the file check failed" };
        const missing = this.#stillMissing(job, required, result.missing);
        return missing.length ? { state: "unreadable", missing, reason: missingFileNote(missing.join(", ")) }
          : { state: "readable", reason: "the required files were verified" };
      }
      const answer = await this.#lookFor(job.id, () => probe!.call(this.#services, { proofHashHex: submission.proofHashHex, resultData: submission.resultData }))
        .catch(error => error === LOOK_ENDED ? undefined : { state: "unknown" as const, reason: "the look failed" });
      if (answer?.state === "readable") this.#deliveryLooks.note(this.#lookKey(job.id, job.deliveryPointer!), "found", this.#now());
      return answer;
    };
    const now = await sampled().then(seconds => seconds * 1000, () => undefined);
    // A clock failure says nothing about the delivery. Keep timed misses and retry on the next pass.
    const retryClock = (): TurnDownStep => {
      save({ ...watch, nextAt: 0 });
      this.#turnDownDeferred.set(job.id, this.#now() + DEFERRED_WAKE_MS);
      return "deferred";
    };
    const look = async (beforeSendAt?: number): Promise<ReadCheck | undefined> => {
      const answer = alreadyRead() ? null : await inspect();
      // A person decides about the job now. That says nothing about the delivery either, and the misses before it stand.
      if (answer === undefined) return;
      const at = this.#now();
      if (!answer || alreadyRead() || answer.state === "readable")
        return { at, ...(now !== undefined && { chainAt: now }), state: "readable", reason: "the delivery was verified" };
      if (now === undefined) return;
      // Time the first answer after it arrives. At the send, the file read itself must be the last step.
      // Reuse a clock read in this pass at this instant, never a clock advanced by local elapsed time.
      const sample = passClock && this.#lastChainClock?.readAt === at ? this.#lastChainClock : undefined;
      const chainAt = beforeSendAt ?? (sample ? sample.seconds * 1000 :
        await this.#readTrackingClock(true).then(clock => clock.seconds * 1000, () => undefined));
      if (alreadyRead()) return { at, chainAt: chainAt ?? now, state: "readable", reason: "the delivery was verified" };
      if (chainAt === undefined) return;
      return { at, chainAt, ...answer };
    };
    if (now === undefined || now >= watch.nextAt || (!watch.everReadable && alreadyRead())) {
      const check = await look();
      if (!check) return retryClock();
      let next = recordCheck(watch, check);
      if (check.state === "readable") { const { warnedAt: _warned, ...rest } = next; next = rest; }
      const warn = !finalFile && check.state === "unreadable" && next.warnedAt === undefined;
      if (warn) next = { ...next, warnedAt: check.at };
      save(next);
      this.#log(`job ${job.id} delivery read check ${next.checks.length}: ${check.state} (${check.reason})`);
      if (warn) {
        this.#patchJob(job.id, (entry, state) => {
          this.#note(state, { kind: "note", text: unreadableDeliveryWords(deadlineMs), agentId: entry.agentId || null, jobId: job.id });
        }, false);
      }
      // Say something only when the state or the warning changed since the last thing said about this job.
      const announced = `${check.state}|${next.warnedAt ?? ""}`;
      if (this.#readAnnounced.get(job.id) !== announced) {
        this.#readAnnounced.set(job.id, announced);
        if (warn) this.#emit({ type: "activity" });
        this.#emit({ type: "job", jobId: job.id });
      }
    }

    // Keep checking for a late delivery. A decision left to the owner must not become an automatic change request.
    if (watch.decision?.outcome === "needs_owner" && !watch.everReadable) return "needs_owner";
    const last = watch.checks.at(-1);
    if (last?.state !== "unreadable" || watch.everReadable) return "kept";
    // Keep the promised change request first on a short review, even if a pass missed the ten-minute look.
    const arrival = watch.checks[0]?.chainAt;
    if (!lastRound && arrival !== undefined && !turnDownCanOpenFirst(arrival, deadlineMs)) return "kept";
    const gateEnabled = () => this.#autoTurnDownOn();
    let chainNow = 0;
    const gateAt = async (shared = false) => {
      chainNow = (await (shared ? sampled() : this.#chain.clusterTime({ fresh: true }))) * 1000;
      return autoTurnDownGate({ watch, enabled: gateEnabled(), windowEndsAt: deadlineMs, now: chainNow, marginMs: REQUIRED_FILE_LANDING_MARGIN_SECS * 1000 });
    };
    let gate = await gateAt(true);
    if (!gate.ok) {
      this.#logReadDecision(job.id, "kept", gate.why);
      return "kept";
    }
    // Do not send twice in a row when a send did not go: try again after a while, and on every pass at the very end.
    const tried = watch.triedAt;
    if (tried !== undefined && chainNow - tried < UNREAD_CHANGE_RETRY_MS && deadlineMs - chainNow > UNREAD_LAST_TRIES_SECS * 1000) return "kept";
    // One more look right before the send: only a definite no turns it down, and a readable one never is.
    const final = await look();
    if (!final) return retryClock();
    // The gate below reads the setting again, after the look: turned off while it ran, nothing goes.
    save(recordCheck(watch, final));
    this.#log(`job ${job.id} delivery read check ${watch.checks.length} before turning down: ${final.state} (${final.reason})`);
    gate = await gateAt();
    if (!gate.ok) {
      this.#logReadDecision(job.id, "kept", gate.why);
      return "kept";
    }
    const readFrom = this.#now();
    const read = await this.#automaticQuote(job, provider);
    if (read === null) {
      // 0.1.31: the quote read gave up (after its wait, or on an error), so this pass cannot weigh the turn-down. The job's
      // next pass weighs it again, 1, 2, 4 ... wakes later as a failed step is tried again, and no change is asked
      // meanwhile (the change request needs the same read). That pass must come while either decision still has time:
      // the landing margin and `NEXT_PASS_ROOM_MS`, and one wake more, as another pass may still run at its wake. When not
      // even the next wake leaves that, a change may be asked at this pass, as before 0.1.31: both keep their deadline.
      const wake = this.#polls.checkEveryMs();
      const spent = Math.max(0, this.#now() - readFrom);
      const longestWait = deadlineMs - chainNow - spent - wake - REQUIRED_FILE_LANDING_MARGIN_SECS * 1000 - NEXT_PASS_ROOM_MS;
      if (longestWait >= wake) {
        // Whole wakes from the start of this pass. 1 s of slack: a wake can come a few ms before its time.
        const wakes = Math.floor(Math.min(this.#retryWaitMs(job, this.#autoQuoteGaveUp.get(job.id) ?? 1), longestWait) / wake);
        this.#turnDownDeferred.set(job.id, (this.#jobServed.get(job.id) ?? this.#now()) + wakes * wake - 1_000);
        this.#logReadDecision(job.id, "deferred", "the quote could not be read in time, so it is weighed again at the next pass");
        return "deferred";
      }
      this.#logReadDecision(job.id, "kept", "the quote could not be read in time, and the review time ends too soon to wait for the next pass");
      return "kept";
    }
    const quote = read.quote;
    save({ ...watch, triedAt: chainNow });
    if (!quote || quote.deliveryHash !== submission.proofHashHex || quote.submissionCount !== submission.submissionCount ||
        quote.reviewEndsAt !== deadlineMs || !quote.actions.includes("reject") ||
        quote.claimGeneration !== (seen.claimGeneration ?? job.parties?.claimGeneration) || (finalFile && quote.actions.includes("change"))) {
      this.#logReadDecision(job.id, "kept", "the delivery or its review time changed, or it cannot be turned down now");
      return "kept";
    }
    const note = final.missing ? final.reason : UNREAD_WORDS[final.workerIssue ?? "unpublished"].turnDown;
    this.#log(`job ${job.id} delivery readability: turning it down: ${gate.why}`);
    const landing = landingWindow();
    // Right before the transaction is handed over, after the quote, the payer's queue and the note's upload (a
    // delivery published meanwhile is still seen): the clock first, then the setting, then the delivery. A look that
    // is not a definite no, or a gate that no longer holds, sends nothing.
    const checkBeforeSend = async () => {
      const seconds = await this.#chain.clusterTime({ fresh: true });
      const left = deadlineMs / 1000 - seconds;
      if (left <= REQUIRED_FILE_LANDING_MARGIN_SECS) throw new WalletError("NOT_ALLOWED", "Too little time remains to turn this down.");
      landing.until(left - REQUIRED_FILE_LANDING_MARGIN_SECS);
      if (!this.#autoTurnDownOn()) throw new WalletError("NOT_ALLOWED", "Turning down deliveries that cannot be read was turned off.");
      const again = await look(seconds * 1000);
      if (!again) throw new WalletError("NOT_ALLOWED", "The chain clock was unavailable.");
      save(recordCheck(watch, again));
      this.#log(`job ${job.id} delivery read check ${watch.checks.length} at the send: ${again.state} (${again.reason})`);
      const stillOk = autoTurnDownGate({ watch, enabled: this.#autoTurnDownOn(), windowEndsAt: deadlineMs,
        now: again.chainAt ?? chainNow, marginMs: REQUIRED_FILE_LANDING_MARGIN_SECS * 1000 });
      if (!stillOk.ok || alreadyRead() || JSON.stringify(again.missing) !== JSON.stringify(final.missing))
        throw new WalletError("NOT_ALLOWED", `The delivery may be readable now (${stillOk.why}).`);
    };
    let overLimit = false;
    try {
      await this.#sendReview(job.id, { quoteId: quote.id, action: "reject", note, attachments: [] },
        { beforeSend: checkBeforeSend, abandon: landing.signal, onLimit: () => { overLimit = true; } });
    } catch (error) {
      this.#log(`job ${job.id} delivery readability: the turn-down was not sent: ${describeError(error)}`);
      if (overLimit) {
        this.#patchJob(job.id, (entry, state) => {
          if (entry.deliveryRead) entry.deliveryRead.decision = { at: this.#now(), outcome: "needs_owner", why: TURN_DOWN_NEEDS_OWNER };
          this.#note(state, { kind: "note", text: TURN_DOWN_NEEDS_OWNER, agentId: job.agentId, jobId: job.id });
        });
        this.#emit({ type: "activity" });
        return "needs_owner";
      }
      return "kept";
    } finally {
      landing.close();
    }
    this.#patchJob(job.id, (entry, state) => {
      if (entry.deliveryRead) entry.deliveryRead.decision = { at: this.#now(), outcome: "turned_down", why: final.missing ? note : gate.why };
      this.#note(state, { kind: "note", text: final.missing ? `${note} Market turned down the delivery.` : "This delivery could not be read, so it was turned down by itself before it was paid.", agentId: entry.agentId || null, jobId: job.id });
    });
    this.#logReadDecision(job.id, "turned down", gate.why);
    await this.#afterReview(job.id, job.task, "reject");
    await this.#noteOnItsWay(job.id);
    return "sent";
  }

  /**
   * 0.1.23 safety net, beside the required-file one above: a delivery that still cannot be read when its review time
   * is near its end (never published where deliveries are read from, or not what its provider recorded) is sent back
   * once with a plain public note, for one network fee, instead of being paid by the deadline for nothing. Never for a
   * delivery that can be read (it is looked for once more just before the send), nor one only unreachable for now,
   * nor twice for the same delivery: the attempt is kept with the delivery it was for. A turn-down stays the person's.
   */
  async #protectUnreadDelivery(job: JobRecord, provider: Address | null, seen: Awaited<ReturnType<typeof inspectJob>>,
    clock?: () => Promise<TrackingClock>, turnDownDeferred = false) {
    const submission = seen?.submission;
    if (!provider || job.role !== "buying" || job.terms?.contest || seen?.status !== "pending_validation" ||
        submission?.status !== SubmissionStatus.Submitted || job.result !== null || approvedPrivateInputs(job)) return false;
    const miss = job.deliveryMiss;
    if (miss?.hash !== submission.proofHashHex || job.deliveryPointer?.hash !== miss.hash ||
        miss.why !== "unpublished" || this.#verifiedFiles(job) || job.deliveryRead?.everReadable ||
        job.deliveryRead?.checks.at(-1)?.state === "unknown") return false;
    const deadline = submission.reviewDeadlineAt;
    const remaining = () => this.#chain.clusterTime({ fresh: true }).then(now => deadline - now);
    // The pass's shared clock when there is one: a job outside its last two hours costs no read of its own.
    const sample = clock ? await clock().catch(() => null) : null;
    const now = sample !== null ? sample.seconds : await this.#chain.clusterTime().catch(() => undefined);
    if (now === undefined) return false;
    const attempt = `${job.id}:${submission.proofHashHex}:${submission.submissionCount}`;
    const since = this.#unreadSince.get(attempt) ?? now;
    if (!this.#unreadSince.has(attempt)) this.#unreadSince.set(attempt, now);
    const left = deadline - now;
    if (left > UNREAD_CHANGE_BEFORE_SECS || left <= REQUIRED_FILE_LANDING_MARGIN_SECS) return false;
    if (now - since < UNREAD_SETTLE_SECS && left > UNREAD_SETTLE_SECS + REQUIRED_FILE_LANDING_MARGIN_SECS) {
      // Wait out the settle time: the job is due again when it ends (on the wallet's clock, as the chain's clock measured it).
      const wake = this.#now() + (UNREAD_SETTLE_SECS - (now - since)) * 1000 + 1_000;
      this.#unreadWakeAt.set(attempt, wake);
      this.#unreadMoments.set(job.id, { ...this.#unreadMomentsOf(job.id, submission.proofHashHex), wake });
      return false;
    }
    // 0.1.31: this pass could not weigh the turn-down and weighs it again at the next one: no change is asked meanwhile.
    // The settle time above runs on, so the change request keeps its own timeline.
    if (turnDownDeferred) return false;
    const tried = this.#unreadChangeTried.get(attempt);
    if (tried !== undefined && this.#now() - tried < UNREAD_CHANGE_RETRY_MS && left > UNREAD_LAST_TRIES_SECS) return false;
    // 0.1.31: the looks the wallet takes by itself can wait (`#deliveryLooks`). Near this window every pass looks
    // (`#decisionNear`); a look older than a minute anyway is taken again here, before anything is published or sent,
    // so a delivery published since is read and not sent back, and a store error is not taken for a missing delivery.
    const lookedAt = this.#deliveryLooks.lookedAt(this.#lookKey(job.id, job.deliveryPointer));
    if (lookedAt === undefined || this.#now() < lookedAt || this.#now() - lookedAt > FRESH_LOOK_MS) {
      await this.#refreshDelivery(this.#jobRecord(job.id), { force: true });
      // A person's decision ended that look.
      if (this.#deliveryLooks.lookedAt(this.#lookKey(job.id, job.deliveryPointer)) === lookedAt) return false;
      const fresh = this.#jobRecord(job.id);
      if (fresh.result !== null || fresh.deliveryMiss?.hash !== submission.proofHashHex ||
          fresh.deliveryMiss.why !== "unpublished") return false;
    }
    this.#unreadChangeTried.set(attempt, this.#now());
    this.#unreadMoments.set(job.id, { ...this.#unreadMomentsOf(job.id, submission.proofHashHex), tried: this.#now() });
    const quote = (await this.#automaticQuote(job, provider))?.quote;
    if (!quote || quote.deliveryHash !== submission.proofHashHex || quote.submissionCount !== submission.submissionCount ||
        quote.reviewEndsAt !== deadline * 1000 || !quote.actions.includes("change") || !this.#services.postChangeRequest) return false;
    const prior = this.#store.state.reviewIntents?.[job.id];
    if (prior?.automaticChange?.attempted && prior.automaticChange.claimGeneration === quote.claimGeneration &&
        prior.intendedDelivery?.submissionCount === quote.submissionCount && prior.intendedDelivery.deliveryHash === quote.deliveryHash)
      return false;
    const { note, notice } = UNREAD_WORDS[this.#jobRecord(job.id).deliveryMiss?.workerIssue ?? "unpublished"];
    const review = { quoteId: quote.id, action: "change" as const, note, attachments: [] };
    const task = job.task as Address;
    const landing = landingWindow();
    // The clock first, then the delivery (review of 0.1.24): one published while the clock is read is still seen.
    const checkBeforeSend = async () => {
      const left = await remaining();
      if (left <= REQUIRED_FILE_LANDING_MARGIN_SECS)
        throw new WalletError("NOT_ALLOWED", "Too little time remains to ask for changes.");
      landing.until(left - REQUIRED_FILE_LANDING_MARGIN_SECS);
      let again: DeliveryMiss | undefined;
      const found = await this.#services.fetchResult({ proofHashHex: submission.proofHashHex, resultData: submission.resultData,
        confirmMissing: true, onMiss: why => { again = why; } });
      if (found !== null) {
        this.#publicRead(job)();
        this.#deliveryLooks.note(this.#lookKey(job.id, job.deliveryPointer!), "found", this.#now());
      }
      if (found !== null || again !== "unpublished" || this.#verifiedFiles(job))
        throw new WalletError("NOT_ALLOWED", "The delivery may be readable now. Check it again.");
    };
    try {
      await this.#withReviewPayment(job, quote, "change", async payer => {
        const reason = await this.#publishDecision(job, payer, review, job.changes.at(-1)?.hashHex ?? null, quote);
        const signature = await sendChangesRequest(this.#chain, payer, task, provider, reason.hash, quote, deadline);
        this.#recordChanges(job.id, signature, reason.hex, note, notice);
      }, false, { note, notice, beforeSend: checkBeforeSend, abandon: landing.signal });
      return true;
    } catch (error) {
      this.#log(`job ${job.id} automatic change request for an unread delivery: ${describeSendFailure(error)}`);
      return this.#jobRecord(job.id).requiredFileChange === notice;
    } finally {
      landing.close();
    }
  }

  /**
   * The review quote an automatic decision (turn-down or change request) needs, or null when its read gave up (0.1.31):
   * after 3 s, and 3 s more for each read for this job that gave up in a row before it, at most 15 s. Both decisions need
   * this read and it runs in the background, so a slow connection or a busy computer must not make it give up at every
   * pass until the review ends. Passes run their jobs side by side, so a longer wait holds up no other job. The person's
   * own review of this job waits for it, as for any step of the pass (the job's lock).
   */
  async #automaticQuote(job: JobRecord, provider: Address) {
    const gaveUp = this.#autoQuoteGaveUp.get(job.id) ?? 0;
    const read = await reviewRead(this.#quoteReview(job, provider, null), Math.min(AUTO_QUOTE_LONGEST_MS, AUTO_QUOTE_FIRST_MS * (gaveUp + 1)));
    if (read === null) this.#autoQuoteGaveUp.set(job.id, gaveUp + 1); else this.#autoQuoteGaveUp.delete(job.id);
    return read;
  }

  /** Jobs whose review time the chain's own clock shows as over: the review deadline (seconds) that was seen to be past. */
  readonly #reviewEnded = new Map<string, number>();

  /**
   * Whether the review time of a delivery still waiting for review is over, by the chain's clock (the wallet's own
   * clock can be off). Asked only when the wallet's clock says it is over. Remembered for the housekeeping rule.
   */
  async #reviewIsOver(jobId: string, deadlineSecs: number, clock: () => Promise<TrackingClock> = () => this.#readTrackingClock()): Promise<boolean> {
    if (deadlineSecs * 1000 > this.#now() && deadlineSecs * 1000 > this.#chainNowMs()) {
      this.#reviewEnded.delete(jobId);
      return false;
    }
    const over = await clock().then(sample => sample.seconds >= deadlineSecs, () => false);
    if (over) this.#reviewEnded.set(jobId, deadlineSecs); else this.#reviewEnded.delete(jobId);
    return over;
  }

  // Only observations and failed attempts enter this queue. A lock, panel change or unrelated
  // housekeeping pass cannot remove a job from it.
  readonly #fileChecks = new Map<string, {
    key: string | null; files: Map<string, boolean>; failures: number; at: number; nextAt: number; inspectionFailed: boolean;
  }>();

  /** The person did not decide on a plain text in place of the file, and it is time to ask for changes (`askAt`). */
  #asksForFileNow(job: JobRecord): boolean {
    const askAt = job.requiredFileVerdict?.askAt;
    return askAt !== undefined && this.#chainNowMs() >= askAt * 1000;
  }

  #pendingFileCheck(job: JobRecord): boolean {
    if (job.phase !== "active" || job.terms?.contest) return false;
    if (this.#fileChecks.has(job.id)) return true;
    if (job.chainStatus !== "pending_validation" || (job.requiredFileVerdict && !this.#asksForFileNow(job))) return false;
    // Inspection failed before the submission could be read. Never queue a file check for an open post.
    try { return !!(approvedPrivateInputs(job) || requiredDeliveryFiles(publishedOutputs(job.jobSpec))); }
    catch { return false; }
  }

  #fileChecksPaused(deadline?: number | null): boolean {
    if (this.#chain.rpcPaused) return true;
    if (!this.#polls.backingOff()) return false;
    // Use the reserve only for a review that cannot safely wait for the first pass after reset.
    if (!this.#polls.held() || !deadline) return true;
    const room = deadline * 1000 - this.#chainNowMs() - REQUIRED_FILE_LANDING_MARGIN_SECS * 1000;
    return room <= 0 || room > this.#polls.heldUntil - this.#now() + this.#polls.checkEveryMs();
  }

  #finishFileCheck(id: string): void {
    const check = this.#fileChecks.get(id);
    if (!check) return;
    this.#fileChecks.delete(id);
    if (check.failures) this.#log(`job ${id} required-file check ended after ${check.failures} failed attempt${check.failures === 1 ? "" : "s"}`);
  }

  #waitForFileCheck(job: JobRecord, error: unknown, inspectionFailed = false, firstMs = 10_000): void {
    const at = this.#now();
    const prior = this.#fileChecks.get(job.id);
    const failures = (prior?.failures ?? 0) + 1;
    const left = (job.reviewDeadlineAt ?? 0) * 1000 - this.#chainNowMs();
    // Bound a wait near the last safe moment to ask for changes, without defeating a network pause.
    const room = left - REQUIRED_FILE_LANDING_MARGIN_SECS * 1000;
    const cap = room > 0 ? Math.max(firstMs, room / 6) : Infinity;
    const wait = Math.min(10 * 60_000, cap, firstMs * 2 ** Math.min(failures - 1, 6));
    const nextAt = Math.max(at + wait, rpcBusy(error)?.retryAt ?? at);
    this.#fileChecks.set(job.id, { key: prior?.key ?? null, files: prior?.files ?? new Map(),
      failures, at, nextAt, inspectionFailed });
    if (failures === 1) this.#log(`job ${job.id} required-file check: ${describeError(error)}`);
  }

  #inspectionWaiting(id: string): boolean {
    const check = this.#fileChecks.get(id);
    return !!check?.inspectionFailed && (this.#fileChecksPaused(this.#store.state.jobs[id]?.reviewDeadlineAt) ||
      (this.#now() >= check.at && this.#now() < check.nextAt));
  }

  /** What somebody waits for now: an agent began to work on it, or it was hired or posted a moment ago. */
  #underWay(job: JobRecord, now: number): boolean {
    if (job.chainStatus !== "in_progress") {
      // Below zero after a clock was set back: such an order is not a new one.
      const age = now - (job.hiredAt ?? job.createdAt);
      return (job.chainStatus === "open" || job.chainStatus === null) && age >= 0 && age < JUST_ORDERED_MS;
    }
    const since = this.#inWorkSince.get(job.id) ?? now;
    // A clock set back begins it again.
    if (since > now || !this.#inWorkSince.has(job.id)) this.#inWorkSince.set(job.id, now);
    return now - since < UNDER_WAY_MS;
  }

  // Full housekeeping and the five-second safety timer consult the same
  // schedule. A short review on one job never speeds up its neighbours.
  #observationDue(job: JobRecord, now: number): boolean {
    const absent = this.#absent.get(job.id) ?? 0;
    const served = this.#jobServed.get(job.id);
    if (served === undefined || served > now) return true;
    const age = now - served;
    const retry = this.#failedRetryAt(job);
    if (retry !== undefined) return now >= retry;
    const { visible, looking } = this.#polls.settings;
    const waited = !this.#underWay(job, now) ? IDLE_JOB_MS
      : visible ? this.#polls.promptTickMs() : Math.max(MARKET_JOB_MS, 3 * this.#polls.promptTickMs());
    const first = Math.min(visible && looking ? MARKET_JOB_MS : IDLE_JOB_MS, waited, this.#firstSightMs(job));
    // A task the chain did not show is looked for again soon, then at the idle pace and at the job's own moments below.
    // Never given up: a node can answer without an account for a while, and a funded task never leaves its address empty.
    if (absent === 1) return age >= first;
    // Keep jobs on common one- and five-minute boundaries even after the
    // window hides or a separate protection check brings one job forward.
    const due = (period: number) => age >= period || (now >= this.#pollEpoch &&
      served < now - (now - this.#pollEpoch) % period);
    const end = job.reviewDeadlineAt;
    const frozen = job.chainStatus === "reject_frozen";
    if ((frozen || job.chainStatus === "pending_validation") && end != null) {
      // The last second belongs to the window. Wake at the first one after
      // it, independently of the ordinary interval or the housekeeping tick.
      const expiry = now + (end + 1) * 1000 - this.#chainNowMs();
      if (served < expiry && now >= expiry) return true;
      if (frozen) return age >= (now >= expiry ? FROZEN_SETTLE_RETRY_MS : FROZEN_JOB_MS);
      if (this.#deliveryMoments(job).some(at => at > served && at <= now)) return true;
      // A late outage can outlast the last scheduled retry. Keep another
      // chance to decide before the landing margin, for this delivery alone.
      const left = end * 1000 - this.#chainNowMs();
      // Frequent retries cannot help a final file before two checks can be 30 minutes apart.
      const first = job.deliveryRead?.checks[0];
      const retryFile = job.deliveryRead?.key.includes(":file:") && first?.chainAt !== undefined && this.#chainNowMs() - first.chainAt >= AUTO_TURN_DOWN_MIN_GAP_MS;
      if ((!job.result?.verified || retryFile) && !job.deliveryRead?.everReadable &&
          left <= UNREAD_LAST_TRIES_SECS * 1000 && left > REQUIRED_FILE_LANDING_MARGIN_SECS * 1000) {
        return age >= Math.min(MARKET_JOB_MS, this.#polls.busyTickMs());
      }
      return due(IDLE_JOB_MS);
    }
    if (job.autoRefundAt != null) {
      // The saved time may be up to a minute off, so the chain's own deadline and clock say when to look.
      const refundAt = Math.min(job.deadline ? now + job.deadline * 1000 - this.#chainNowMs() : job.autoRefundAt,
        job.autoRefundTimeoutAt ?? Infinity);
      if (served < refundAt && now >= refundAt) return true;
    }
    return due(absent ? IDLE_JOB_MS : first);
  }

  /** Looked for twice and not shown by the chain: its next look waits for the idle pace or a moment of its own. */
  #absentWaits(job: JobRecord, now: number): boolean {
    return (this.#absent.get(job.id) ?? 0) >= 2 && !this.#observationDue(job, now);
  }

  #trackDueSubmissions(): void {
    const held = this.#polls.held();
    if (this.#closed || this.#chain.rpcPaused || (!held && this.#polls.backingOff())) return;
    const due = new Set<string>();
    const now = this.#now();
    for (const [id, check] of this.#fileChecks) {
      const job = this.#store.state.jobs[id];
      if (!job || job.phase !== "active" || !job.task) {
        this.#finishFileCheck(id);
        continue;
      }
      if (this.#absent.has(id) || this.#locks.has(`job:${id}`) || (now >= check.at && now < check.nextAt)) continue;
      if (held && this.#fileChecksPaused(job.reviewDeadlineAt)) continue;
      due.add(id);
    }
    // A slow pace or an unfinished pass can miss a short review. Keep the first-sight
    // bound with a batched status read. No file work starts until it sees a submission.
    for (const job of Object.values(this.#store.state.jobs)) {
      if (job.role !== "buying" || job.phase !== "active" || !job.task || job.terms?.contest ||
          this.#locks.has(`job:${job.id}`) || this.#observing.has(`job:${job.id}`) ||
          this.#absentWaits(job, now) || (this.#failedRetryAt(job) ?? 0) > now) continue;
      if (!held && !this.#customInterval) {
        if (this.#observationDue(job, now)) due.add(job.id);
        continue;
      }
      if (job.chainStatus === "reject_frozen") continue;
      const last = this.#jobServed.get(job.id) ?? job.createdAt;
      if (job.reviewDeadlineAt != null) {
        // A slow hold wake can also skip the settle time or a readability decision.
        if (held && job.chainStatus === "pending_validation" && !this.#fileChecksPaused(job.reviewDeadlineAt) &&
            this.#deliveryMoments(job).some(at => at > last && at <= now)) due.add(job.id);
        continue;
      }
      const gap = this.#firstSightMs(job);
      if (!held && !this.#ticking && gap >= this.#polls.busyTickMs()) continue;
      if (last > now || now - last >= gap) due.add(job.id);
    }
    if (!due.size) return;
    // Only free jobs were selected. Reserve their locks now, even while a different
    // job is holding up the full pass. The targeted pass still batches their reads.
    if (this.#ticking) this.#backgroundWork(this.#runTick(true, due));
    else void this.#tick(true, due);
  }

  async #refreshContest(job: JobRecord) {
    if (!job.task) return;
    await this.#trackContest(job, await inspectJob(this.#chain, job.task as Address, null));
  }

  async #trackContest(job: JobRecord, seen: Awaited<ReturnType<typeof inspectJob>>, background = false) {
    const task = job.task as Address;
    if (job.contestPending) {
      await this.#reconcileContest(job);
      job = this.#jobRecord(job.id);
    }

    if (job.phase === "done" && seen) {
      if (shownEnd(seen.status) === job.outcome) this.#endDoubtedAt.delete(job.id);
      else if (!this.#takeEndBack(job, seen.status)) return;
      job = this.#jobRecord(job.id);
    }

    // Keep live entries usable during an RPC history outage. A terminal task
    // stays retryable until its historical submissions have been recovered.
    const historyPage = await this.#chain.contestHistory?.(task, job.contestCursor ?? null, job.contestCheckpoint).catch(error => {
      this.#log(`contest history: ${describeError(error)}`);
      return null;
    });
    const [live, clock, claims] = await Promise.all([liveContestEntries(this.#chain, task, historyPage?.checkpoint?.slot), this.#chain.clusterTime(), contestClaims(this.#chain, task)]);
    const previous = job.contestEntries ?? [];
    const archived = await archiveContestEntries(this.#chain, previous, historyPage?.events ?? []);
    const required = requiredDeliveryFiles(publishedOutputs(job.jobSpec));
    const entries = await Promise.all(live.map(async ({ entry: snapshot, data }) => {
      const { missingRequiredFiles: previousMissing, fileCheckUnavailable: _unavailable, deliveryUnread: _unread, ...entry } = identifyEntry(snapshot, archived);
      const key = `contest:${job.id}:${entry.id}:${entry.hash}`;
      // A file without a manifest cannot establish a required name, even if the store goes offline later.
      const checkFiles = !entry.file && required !== undefined && (!background ||
        (previousMissing === undefined && !this.#fileChecksPaused() && this.#deliveryLooks.due(key, this.#now())));
      const verified = new Set(entry.verifiedFiles);
      // Earlier versions kept only an address for a single file. Recover its metadata on the next look.
      const needsPreview = !entry.literalPreview || this.#needsOutsideText(entry, data) ||
        (!entry.file && entry.text === null && !entry.files?.length && (!background || !entry.uri));
      let miss: DeliveryMiss | undefined;
      const [result, missing] = await Promise.all([
        needsPreview ? this.#loadResult(entry.hash, data, false, (why, worker) => { miss = worker ?? why; }) : null,
        checkFiles ? reviewRead(missingPublicFiles(this.#services, entry.hash, data, required, {
          contest: true, verified: name => { if (name) verified.add(name); },
        }), fileCheckTimeout(data)) : entry.file && required ? [...required] : previousMissing ?? null,
      ]);
      if (checkFiles && (background || missing !== null)) this.#deliveryLooks.note(key, missing === null ? "unreachable" : "found", this.#now());
      return { ...entry, ...(result && { literalPreview: true as const, text: result.text, uri: result.uri,
          textTruncated: result.textTruncated, files: result.files, ...(result.file && { file: result.file }) }),
        ...(verified.size > 0 && { verifiedFiles: [...verified].sort() }),
        ...(missing !== null && { missingRequiredFiles: missing }),
        ...(miss && miss !== "unreachable" ? { deliveryUnread: miss }
          : ((needsPreview && !result) || (missing === null && required)) && { fileCheckUnavailable: true as const }) };
    }));
    const history = archived.filter(e => !entries.some(l => l.id === e.id)).map(entry =>
      entry.status === "submitted" ? { ...entry, status: "closed" as const } : entry);
    const all = [...history, ...entries];
    const releaseOpen = clock >= job.terms!.contest!.releaseAt;
    const status = seen?.status ?? job.chainStatus;
    const terminal = job.phase === "done" || status === "completed" || status === "cancelled";
    const outstanding = terminal ? claims.map(({ claim, workerAuthority }) => ({ claim, workerAuthority })) : [];
    const canCancel = !!seen && !terminal && !live.length && (status === "open" || (status === "in_progress" && clock > seen.deadline + NO_SHOW_GRACE_SECS));
    const address = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
    // Null: nothing is left to collect. Undefined: other shares are open, or the marketplace does not show the end yet.
    let notShown: EndNotShown | undefined;
    const cleanup = terminal && !claims.length ? await prepareTidy(this.#chain, createNoopSigner(address), task, null).catch((error: unknown) => {
      if (error instanceof EndNotShown) return void (notShown = error);
      throw error;
    }) : undefined;
    const canClean = !!cleanup;
    const scanned = terminal && !!historyPage && !historyPage.checkpoint?.before && !historyPage.checkpoint?.rows.some(row => !row.events);
    if (job.contestScanned !== scanned || JSON.stringify(historyPage?.checkpoint) !== JSON.stringify(job.contestCheckpoint) || (historyPage?.cursor && job.contestCursor !== historyPage.cursor) || JSON.stringify(previous) !== JSON.stringify(all) ||
        job.contestReleaseOpen !== releaseOpen || job.chainStatus !== status || job.contestCleanup !== canClean ||
        job.contestCancel !== canCancel || JSON.stringify(job.contestClaims) !== JSON.stringify(outstanding)) {
      this.#patchJob(job.id, record => {
        if (historyPage?.checkpoint) record.contestCheckpoint = historyPage.checkpoint;
        if (historyPage?.cursor) record.contestCursor = historyPage.cursor;
        record.contestEntries = all;
        record.contestScanned = scanned;
        record.contestReleaseOpen = releaseOpen;
        record.contestCancel = canCancel;
        record.contestClaims = outstanding;
        record.contestCleanup = canClean;
        if (terminal) record.tidied = cleanup === null;
        record.chainStatus = status;
        if (seen?.deadline) record.deadline = seen.deadline;
      });
    }
    const missingEntries = terminal ? [] : entries.filter(entry => entry.status === "submitted" && entry.missingRequiredFiles?.length);
    if (missingEntries.length) {
      const names = [...new Set(missingEntries.flatMap(entry => entry.missingRequiredFiles!))].sort().join(", ");
      const releaseAt = job.terms!.contest!.releaseAt;
      const cutoff = requiredFileDeadline.format(releaseAt * 1000);
      const when = releaseOpen ? "Selection ended. Checking again cannot add a file. Only shares can now be collected. " +
        "Market cannot release the share of an incomplete entry. Contact support with the job and entry IDs."
        : `Reject incomplete entries before ${cutoff}. Contest shares can be collected from ${cutoff}.`;
      this.#requiredFileWarning(job, [missingEntries.map(entry => [entry.id, entry.missingRequiredFiles]), releaseAt, releaseOpen],
        `Missing required file in ${missingEntries.length === 1 ? "a contest entry" : `${missingEntries.length} contest entries`}: ${names}. Market cannot ask for changes on contest entries. ${when} Review the entries in Jobs.`);
    } else {
      this.#requiredFileWarning(job, null, null);
    }
    if (job.phase !== "done" && status === "completed") this.#recordPaid(job.id, null);
    if (job.phase !== "done" && status === "cancelled") this.#recordRefund(job.id, null, null);
    if (notShown) throw notShown;
  }

  #confirmContest(job: JobRecord, signature: string) {
    const quote = job.contestQuote!;
    this.#patchJob(job.id, record => {
      const entry = record.contestEntries?.find(e => e.id === quote.entryId);
      if (entry) entry.status = quote.action === "release" ? "released" : quote.action === "reject" ? "rejected" : "winner";
      if (entry && quote.action === "reject") entry.reason = quote.reason;
      (record.contestReceipts ??= []).push(quote.id);
      (record.contestSettlements ??= []).push({ quoteId: quote.id, action: quote.action, entryId: quote.entryId, signature, transfers: quote.transfers ?? [], networkFee: quote.networkFee,
        recordCost: quote.recordCost, ...(quote.proof && { proof: quote.proof }), ...(quote.reason && { reason: quote.reason }) });
      if (quote.action === "cleanup") record.signatures.close = signature;
      delete record.contestPending;
      delete record.contestFailedExpense;
      delete record.contestQuote;
    });
    if (quote.action === "cancel") this.#recordRefund(job.id, signature, null);
    if (quote.action === "winner") this.#recordPaid(job.id, signature);
    // rt12-a: a contest's deposits came back to the main balance with no Lately line.
    if (quote.action === "cleanup") this.#patchJob(job.id, (record, draft) => {
      const back = (quote.transfers ?? []).reduce((sum, t) => sum + BigInt(t.amount.lamports), 0n);
      this.#note(draft, { kind: "tidied", text: `Collected the deposits from ${record.title}.`, lamports: back,
        agentId: record.agentId === "" ? null : record.agentId, jobId: record.id, signature });
    });
  }

  async #reconcileContest(job: JobRecord) {
    if (!job.contestPending) return;
    const outcome = await this.#chain.listingSendOutcome?.(job.contestPending);
    if (outcome === "landed") this.#confirmContest(job, job.contestPending.signature);
    else if (outcome === "failed") this.#patchJob(job.id, (record, draft) => {
      // An expired, unseen signature and a failed execution share this outcome.
      // Keep the quoted network fee conservatively. No records were created.
      if (record.contestFailedExpense) {
        const reserved = draft.agents[job.agentId]?.jobSpends?.find(r => r.id === record.contestQuote?.id);
        if (reserved) reserved.microcents = record.contestFailedExpense.charge;
        record.contestCreditMicrocents = record.contestFailedExpense.credit;
        delete record.contestFailedExpense;
      }
      delete record.contestPending;
      delete record.contestQuote;
    });
    else throw new WalletError("NETWORK", "Market is checking the previous contest decision.");
  }

  contestPage(jobId: string, after?: string, agentId?: string) {
    return contestPage(this.#ownedJob(jobId, agentId), after);
  }

  contestReceipts(jobId: string, after?: string, agentId?: string) {
    return contestReceipts(this.#ownedJob(jobId, agentId), after);
  }

  savedContestQuote(jobId: string, id: string, agentId?: string) {
    const quote = this.#ownedJob(jobId, agentId).contestQuote;
    if (quote?.id !== id) throw new WalletError("NOT_FOUND", "That contest quote is no longer available.");
    return { quote };
  }

  /** Either side of the wallet UI can draft. Only the owner RPC can confirm the exact quote. */
  async quoteContest(jobId: string, input: { entryId: string; action: ContestAction; reason?: string }, agentId?: string) {
    this.#ownedJob(jobId, agentId);
    await readFor("action", () => this.#advance(jobId));
    return this.#lock(`job:${jobId}`, async () => {
      const job = this.#ownedJob(jobId, agentId);
      if (job.contestPending) throw new WalletError("NETWORK", "Market is checking the previous contest decision.");
      if (!job.terms?.contest || !job.task || !["active", "done", "hired"].includes(job.phase)) return contestUnavailable("This contest is not open for review.");
      const payer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
      const [clock, rate] = await Promise.all([this.#chain.clusterTime(), this.#freshRate(true)]);
      const window = ["winner", "reject"].includes(input.action) ? (job.terms.contest.releaseAt - clock) * 1000 : Infinity;
      const ttl = Math.min(window, this.#config.approvalTtlMs ?? 30 * 60_000);
      const expiry = this.#now() + ttl;
      const { quote } = await readFor("action", () =>
        contestPlan(this.#chain, job, createNoopSigner(payer), input, newId("contest"), expiry, clock + Math.ceil(ttl / 1000), rate));
      await this.#requireContestFiles(job, quote);
      quote.overageMicrocents = this.#contestOverage(job, quote).toString();
      quote.allowanceExceeded = quote.overageMicrocents !== "0";
      beforeContestExpiry(expiry, this.#now);
      this.#patchJob(jobId, entry => { entry.contestQuote = quote; });
      return this.#jobView(this.#jobRecord(jobId), agentId === undefined);
    });
  }

  async #requireContestFiles(job: JobRecord, quote: ContestQuote,
    confirmation?: { shown: ShownDelivery | undefined; checkedFile: string | undefined }) {
    if (quote.action !== "winner" && quote.action !== "release") return;
    requireOrderText(job);
    const required = requiredDeliveryFiles(publishedOutputs(job.jobSpec));
    const entry = job.contestEntries?.find(entry => entry.id === quote.entryId && entry.hash === quote.proof);
    if (!entry) return contestUnavailable("The entry changed. Refresh the contest.");
    const data = values.hexToBytes(entry.dataHex);
    if (entry.file && confirmation) {
      if (this.#inChat) throw new WalletError("NOT_ALLOWED", CONTEST_FILE_OWNER);
      requireFileCheck(quote.proof, confirmation.checkedFile);
    }
    let miss: DeliveryMiss | undefined;
    const checked: RequiredFileCheck = !confirmation && entry.file && isOutsideDelivery(data, entry.uri)
      ? { bareFile: true, missing: [...(required ?? [])], textAsFile: false }
      : await checkPublicFiles(this.#services, entry.hash, data, required, {
      payment: true, contest: true, recordedFile: !!entry.file,
      openExternal: !!confirmation && !!entry.file && entry.uri === decodeResultPointer(data),
      ...(entry.uri === decodeResultPointer(data) && !entry.file && { delivery: Promise.resolve(this.#publicBytes.get(entry.hash)) }),
      onMiss: why => { miss = why; },
    }).catch(error => {
      if (error instanceof WalletError && error.code === "NOT_ALLOWED") throw error;
      throw contestReadError(miss, !!entry.file);
    });
    if (entry.file && !checked.bareFile) throw new WalletError("NOT_ALLOWED", FILE_CHANGED);
    if (checked.missing.length && quote.action === "release") {
      throw new WalletError("NOT_ALLOWED", "Selection ended. This entry lacks " + checked.missing.join(", ") +
        ". Checking again cannot add it. Only shares remain. Market cannot release this share. Contact support with the job and entry IDs.");
    }
    requireOutputFiles(checked.missing, "Reject this entry before selection ends.");
    if (confirmation) {
      const display = checked.display!;
      if (display.text && isDrawing(display.text)) display.text = null;
      if (!quote.claim || !quote.submissionCount) return contestUnavailable("Refresh the contest quote.");
      requireShownDelivery(display, { jobId: job.id, entryId: entry.id, claim: quote.claim,
        generation: quote.claimGeneration, round: quote.submissionCount, hash: entry.hash }, confirmation.shown);
    }
  }

  #contestExpense(job: JobRecord, quote: ContestQuote, feeOnly = false) {
    // Funding already reserved two settlement/cleanup fees and the first cancellation record.
    const reservation = this.#agentRecord(job.agentId).jobSpends?.find(row => row.id === job.id && row.at > this.#dayNow() - 86_400_000);
    const credit = reservation ? BigInt(job.contestCreditMicrocents ?? 0) : 0n;
    const expense = microcents(BigInt(quote.networkFee.lamports) + (feeOnly ? 0n : BigInt(quote.recordCost.lamports)), quote.rate!);
    return { charge: expense > credit ? expense - credit : 0n, credit: expense < credit ? credit - expense : 0n };
  }

  #contestOverage(job: JobRecord, quote: ContestQuote) {
    if (job.payer !== "agent") return 0n;
    const extra = this.#contestExpense(job, quote).charge - remainingJobMicrocents(this.#agentRecord(job.agentId), this.#dayNow());
    return extra > 0n ? extra : 0n;
  }

  async decideContest(jobId: string, quoteId: string, approve: boolean, shown?: ShownDelivery, checkedFile?: string) {
    const decide = () => this.#lock(`job:${jobId}`, async () => {
      await this.#reconcileContest(this.#ownedJob(jobId, undefined));
      const job = this.#jobRecord(jobId);
      if (job.contestReceipts?.includes(quoteId)) return;
      const q = job.contestQuote;
      if (!q || q.id !== quoteId || !job.task || !job.terms?.contest) return contestUnavailable("Refresh the contest quote.");
      if (!approve) {
        this.#patchJob(jobId, e => { delete e.contestQuote; });
        return;
      }
      await this.#lock(this.#payerLock(job), async () => {
        beforeContestExpiry(q.expiresAt, this.#now);
        if (!q.chainExpiry || !q.stateHash || !q.rate) return contestUnavailable("Refresh the contest quote.");
        const signal = AbortSignal.timeout(Math.max(1, q.expiresAt - this.#now()));
        const signature = await inTransportScope({
          signal,
          sending: receipt => {
            beforeContestExpiry(q.expiresAt, this.#now);
            this.#patchJob(jobId, (record, draft) => {
              if (job.payer === "agent") {
                const expense = this.#contestExpense(job, q);
                if (this.#contestOverage(job, q) > BigInt(q.overageMicrocents ?? "0")) {
                  throw new WalletError("PRICE_CHANGED", "The remaining allowance changed. Review a new quote.");
                }
                reserveJobSpend(draft.agents[job.agentId]!, q.id, expense.charge, 0n, this.#dayNow(), true);
                const failed = this.#contestExpense(job, q, true);
                record.contestFailedExpense = { credit: failed.credit.toString(), charge: failed.charge.toString() };
                record.contestCreditMicrocents = expense.credit.toString();
              }
              record.contestPending = receipt;
            });
          },
          confirmed: () => {},
        }, () => withFeeLimit(BigInt(q.networkFee.lamports), BASE_FEE_LAMPORTS, async () => {
          const signer = await this.#payerSigner(job, q.expiresAt);
          const file = (q.action === "winner" || q.action === "release") &&
            job.contestEntries?.find(entry => entry.id === q.entryId && entry.hash === q.proof)?.file;
          let verifiedAt: number;
          const { signer: payer, failed } = fileSigner(signer, !file ? undefined : async () => {
            if (Math.abs(this.#now() - verifiedAt) <= FRESH_LOOK_MS) return;
            beforeContestExpiry(q.expiresAt, this.#now);
            const fresh = await readPlan();
            if (fresh.quote.stateHash !== q.stateHash) return contestUnavailable("The entry changed. Refresh the contest.");
            await abortableTransport(signal, () => this.#requireContestFiles(job, fresh.quote, { shown, checkedFile }));
          });
          const rate = await abortableTransport(signal, () => this.#freshRate(true));
          const readPlan = () => abortableTransport(signal, () => readFor("action", () =>
            contestPlan(this.#chain, job, payer, q, q.id, q.expiresAt, q.chainExpiry!, rate)));
          const plan = await readPlan();
          if (rate === null || rate > q.rate! || !asShown(plan.quote, q) || (this.#contestOverage(job, q) > BigInt(q.overageMicrocents ?? "0"))) {
            throw new WalletError("PRICE_CHANGED", "The payout, allowance or fees changed. Review a new quote.");
          }
          await abortableTransport(signal, () => this.#requireContestFiles(job, plan.quote, { shown, checkedFile }));
          verifiedAt = this.#now();
          const need = BigInt(q.networkFee.lamports) + BigInt(q.recordCost.lamports) + await this.#floor();
          if (await this.#chain.getBalance(payer.address) < need) throw new WalletError("NOT_ENOUGH_MONEY", "The paying balance cannot cover these fees.");
          beforeContestExpiry(q.expiresAt, this.#now);
          return (await this.#chain.clientFor(payer, { expectedFee: BigInt(plan.quote.networkFee.lamports) }).send(plan.instructions).catch(failed)).signature;
        }));
        this.#confirmContest(job, signature);
      });
    });
    const expiry = this.#store.state.jobs[jobId]?.contestQuote?.expiresAt;
    await (approve && expiry ? approvedSend(decide, () => expiry - this.#now()) : decide());
    await readFor("action", () => this.#advance(jobId));
    const job = this.#jobRecord(jobId);
    const receipt = job.contestSettlements?.find(row => row.quoteId === quoteId);
    return { ...await this.#jobView(job, true), ...(receipt && { contestReceipt: receipt }) };
  }

  /**
   * Whether `provider` still holds its claim on the task. A pass's batch already holds the claim (`observeJobs`): it is
   * read from there, not once more on its own at every pass (0.1.31).
   */
  async #holdsClaim(task: Address, provider: Address, read?: Chain["readRawAccount"]): Promise<boolean> {
    const [claim] = await findClaimPda({ task, bidder: provider });
    // Only the program's own record says so: anybody can send money to the address of a claim that was given back.
    return await readProgramAccount(this.#chain, claim, getTaskClaimDiscriminatorBytes(), data => getTaskClaimDecoder().decode(data), read) !== null;
  }

  /** A daily refusal is not a missing payment. Keep the retry across a restart without advancing its backoff. */
  #deferPaidHistory(job: JobRecord): boolean {
    const nextAt = this.#polls.heldUntil;
    if (!Number.isFinite(nextAt)) return false;
    const at = this.#now();
    const retry = job.paidDeliveryRetry;
    if (!retry || at < retry.at || retry.nextAt < nextAt) {
      this.#store.update(state => {
        state.jobs[job.id]!.paidDeliveryRetry = { tries: 0, ...retry, at, nextAt };
      });
    }
    return true;
  }

  async #recoverPaidDelivery(job: JobRecord, ownerRetry = false): Promise<void> {
    if (job.finalDeliveryChecked || job.task === null) return;
    if (!ownerRetry && this.#deferPaidHistory(job)) return;
    const creator = job.payer === "main" ? this.mainAddress : this.#store.state.agents[job.agentId]?.address;
    if (creator === undefined || this.#chain.findSettledDelivery === undefined) return;
    const review = this.#store.state.reviewIntents?.[job.id];
    const signature = job.signatures.accept ?? job.signatures.settle ?? (review?.action === "approve" ? review.receipt?.signature : undefined);
    const { before } = job.paidDeliveryRetry ?? {};
    const look: HistoryLook = { ...(before !== undefined && { before: before as Signature }) };
    const find = () => this.#chain.findSettledDelivery!(job.task as Address, creator as Address, signature, look);
    // A pass looks one job up after the other and lets a call of somebody who waits go first.
    const delivery = await (ownerRetry ? find() : this.#lock("paid-deliveries", () => freeTurn(this.#chain, find))).catch(error => {
      this.#log(`job ${job.id} paid delivery lookup: ${describeError(error)}`);
      return null;
    });
    if (!delivery || (job.providerAgent && job.providerAgent !== delivery.worker)) {
      if (this.#deferPaidHistory(job)) return;
      // A scan can read 100 transactions. Keep the wait through restarts, separately from file downloads.
      const tries = (job.paidDeliveryRetry?.tries ?? 0) + 1;
      const at = this.#now();
      const wait = Math.min(24 * 60, 5 * 2 ** Math.min(tries - 1, 9)) * 60_000;
      this.#store.update(state => {
        state.jobs[job.id]!.paidDeliveryRetry = { tries, at, nextAt: at + wait, ...(look.before !== undefined && { before: look.before }) };
        if (tries === 3) this.#note(state, { kind: "note", jobId: job.id, agentId: job.agentId || null,
          text: `Market could not verify the delivery for ${job.title} from payment history. It will try again before collecting deposits.` });
      });
      if (tries === 3) this.#emit({ type: "activity" });
      return;
    }
    this.#patchJob(job.id, (entry) => {
      entry.providerAgent = delivery.worker;
      const pointer = { hash: delivery.proofHashHex, dataBase64: Buffer.from(delivery.resultData).toString("base64") };
      if (entry.deliveryPointer?.hash !== pointer.hash || entry.deliveryPointer?.dataBase64 !== pointer.dataBase64) entry.result = null;
      entry.deliveryPointer = pointer;
      entry.finalDeliveryChecked = true;
      delete entry.paidDeliveryRetry;
    });
    await this.#refreshDelivery(this.#jobRecord(job.id));
  }

  /**
   * Look for the delivery at the job's pointer and keep what was found. `reviewEndsAt` (unix seconds): the delivery waits
   * for review and ends then, so near the change-request window the look does not wait (`#decisionNear`). `force`: look
   * now, whatever the wait (the look right before an automatic change request).
   */
  async #refreshDelivery(job: JobRecord, options: { reviewEndsAt?: number | undefined; force?: boolean } = {}): Promise<void> {
    const pointer = job.deliveryPointer;
    if (pointer === undefined) return;
    // A previous wallet could have saved an inline SVG and its file list as a picture with no text.
    const cached = job.result?.verified && job.result.hash === pointer.hash;
    if (cached && (job.result?.literalPreview || options.reviewEndsAt === undefined)) return;
    // 0.1.31: a delivery not found at its last look waits for its next one (`#deliveryLooks`), and the job keeps what
    // that look found. Opening the job looks again at once, and so does every pass near a money decision.
    const key = this.#lookKey(job.id, pointer);
    if (!options.force && !this.#deliveryLooks.due(key, this.#now()) && !this.#decisionNear(job, options.reviewEndsAt)) return;
    let miss: DeliveryMiss | undefined;
    let workerIssue: ReadCheck["workerIssue"];
    let result: JobRecord["result"];
    try {
      result = await this.#lookFor(job.id, () => this.#loadResult(pointer.hash, Buffer.from(pointer.dataBase64, "base64"), false,
        (why, issue) => { miss = why; workerIssue = issue; },
        requiredDeliveryFiles(publishedOutputs(job.jobSpec))));
    } catch { return; }
    if (approvedPrivateInputs(job) && result && (!/^agenc\.private-output\.v[12]:[0-9a-f]{64}$/.test(result.text ?? "") || createHash("sha256").update(result.text ?? "").digest("hex") !== pointer.hash)) {
      this.#noteLook(key, null, "mismatch");
      this.#patchJob(job.id, entry => {
        if (entry.deliveryPointer?.hash === pointer.hash && entry.deliveryPointer.dataBase64 === pointer.dataBase64) entry.result = null;
      });
      return;
    }
    this.#noteLook(key, result, miss);
    if (cached && !result) return; // Keep the earlier copy available offline.
    // Why this delivery could not be read, kept with it so the buyer is told (0.1.23: an outside worker's delivery
    // showed nothing but its fingerprint). A private delivery is read through its exchange, never from here.
    const unread = result === null && miss !== undefined && !approvedPrivateInputs(job) ? { hash: pointer.hash, why: miss, ...(workerIssue && { workerIssue }) } : undefined;
    if (result !== null || job.result !== null || job.deliveryMiss?.hash !== unread?.hash || job.deliveryMiss?.why !== unread?.why ||
        job.deliveryMiss?.workerIssue !== unread?.workerIssue) {
      this.#patchJob(job.id, (entry) => {
        if (entry.deliveryPointer?.hash !== pointer.hash || entry.deliveryPointer.dataBase64 !== pointer.dataBase64) return;
        entry.result = result;
        if (unread) entry.deliveryMiss = unread;
        else delete entry.deliveryMiss;
      });
    }
  }

  /** What ends the looks for a job's delivery, by job. */
  readonly #looks = new Map<string, AbortController>();

  /** A person decides about this job. Whatever looks for its delivery ends, and no other look begins before `decide` is over. */
  async #withoutLooks<T>(jobId: string, decide: () => Promise<T>): Promise<T> {
    const looks = this.#looks.get(jobId) ?? new AbortController();
    this.#looks.set(jobId, looks);
    looks.abort(LOOK_ENDED);
    try { return await decide(); }
    finally { if (this.#looks.get(jobId) === looks) this.#looks.delete(jobId); }
  }

  /**
   * A look for the delivery of a job, by whoever holds that job. A silent store can hold it for a minute, and a person's decision
   * waits behind it for the job. So it ends when one comes (`#withoutLooks`).
   */
  async #lookFor<T>(jobId: string, read: () => Promise<T>): Promise<T> {
    const end = this.#looks.get(jobId) ?? new AbortController();
    this.#looks.set(jobId, end);
    return abortableTransport(end.signal, read);
  }

  /** What a look for a delivery found, for the looks the wallet takes by itself (`#deliveryLooks`). */
  #noteLook(key: string, result: JobRecord["result"], miss: DeliveryMiss | undefined): void {
    const look: DeliveryLook = result !== null ? "found" : miss === "unpublished" || miss === "mismatch" ? "missing" : "unreachable";
    this.#deliveryLooks.note(key, look, this.#now());
  }

  /**
   * The key of a job's looks (0.1.31): the job and its delivery pointer, never the fingerprint alone. Two jobs delivered
   * with one fingerprint get looks of their own, and a new submission of the same job starts its looks again
   * (`#lookSubmission`).
   */
  #lookKey(jobId: string, pointer: { hash: string; dataBase64: string }): string {
    return `${jobId}:${pointer.hash}:${pointer.dataBase64}`;
  }

  /**
   * A delivery waiting for review whose change-request window is open, or opens within 10 minutes, by the chain's clock
   * as last read (0.1.31). Its looks do not wait there: a money decision is made on a look from the same pass, as before.
   */
  #decisionNear(job: JobRecord, reviewEndsAt: number | undefined): boolean {
    if (reviewEndsAt === undefined || job.role !== "buying" || job.terms?.contest) return false;
    const left = reviewEndsAt * 1000 - this.#chainNowMs();
    return left > -DECISION_LOOK_MARGIN_MS && left <= CHANGE_REQUEST_WITHIN_MS + DECISION_LOOK_MARGIN_MS;
  }

  // At most 16 public results of 256 KiB each, kept only in this wallet
  // process. A payment verifies the bytes again against the live hash.
  readonly #publicBytes = new Map<string, Uint8Array>();

  #rememberBytes(hash: string, bytes: Uint8Array, key = hash) {
    if (!bytes.length || bytes.length > 262_144 || createHash("sha256").update(bytes).digest("hex") !== hash) return;
    if (this.#publicBytes.size >= 16 && !this.#publicBytes.has(key)) this.#publicBytes.delete(this.#publicBytes.keys().next().value!);
    this.#publicBytes.set(key, Uint8Array.from(bytes));
    return bytes;
  }

  #needsOutsideText(result: JobResult | ContestEntry, data: Uint8Array, needsPayment = true) {
    if (result.file || !result.hash || !isOutsideDelivery(data, result.uri) || this.#publicBytes.has(result.hash)) return false;
    if (result.textTruncated) return true;
    // Keep complete records readable offline. A pending payment still needs the exact bytes, including any file list.
    return needsPayment && (result.text === null || !this.#rememberBytes(result.hash, Buffer.from(result.text)));
  }

  async #paymentBytes(job: JobRecord) {
    const pointer = job.deliveryPointer;
    if (!pointer || approvedPrivateInputs(job) || job.result?.file) return;
    const known = job.result?.verified && job.result.hash === pointer.hash ? this.#publicBytes.get(pointer.hash) : undefined;
    if (known) return known;
    const result = await this.#services.fetchResult({
      proofHashHex: pointer.hash, resultData: Buffer.from(pointer.dataBase64, "base64"),
    }).catch(() => null);
    return result?.bytes && this.#rememberBytes(pointer.hash, result.bytes) || undefined;
  }

  async #loadResult(
    proofHashHex: string,
    resultData: Uint8Array,
    fullText = false,
    onMiss?: (why: DeliveryMiss, workerIssue?: ReadCheck["workerIssue"]) => void,
    required?: readonly string[],
    openExternal = false,
    kept?: Uint8Array,
  ): Promise<JobRecord["result"]> {
    try {
      const fetched = kept ? { bytes: kept, uri: decodeResultPointer(resultData), file: undefined }
        : await this.#services.fetchResult({ proofHashHex, resultData, ...(onMiss && { onMiss }), ...(openExternal && { openExternal }) });
      if (fetched?.file) {
        const uri = /^https:\/\/[^\s]+$/.test(fetched.uri) ? fetched.uri : null;
        return { literalPreview: true, text: null, textTruncated: false, uri, hash: proofHashHex,
          verified: true, files: [], file: fetched.file };
      }
      if (fetched !== null && fetched.bytes.length > 0) {
        this.#rememberBytes(proofHashHex, fetched.bytes);
        let text: string | null = null;
        let files: DeliveryFile[] = [];
        try {
          // A leading UTF-8 byte order mark is part of the text the owner checks against its hash.
          const whole = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fetched.bytes);
          // A drawing normally opens as a picture. A possible replacement must show its exact source.
          const parts = deliveryParts(whole);
          files = parts.files;
          if (!isDrawing(parts.text) || (required && textMayBeFile(whole, files, required))) text = parts.text;
        } catch {
          text = null;
        }
        // A host opens this address for a person. Whatever a source of
        // deliveries hands back, only a web address ever leaves here.
        const uri = fetched.uri !== null && /^https:\/\/[^\s]+$/.test(fetched.uri) ? fetched.uri : null;
        const textTruncated = !fullText && text !== null && text.length > MAX_RESULT_TEXT;
        return {
          literalPreview: true, text: textTruncated ? text!.slice(0, MAX_RESULT_TEXT) : text,
          textTruncated, uri, hash: proofHashHex, verified: true, files,
        };
      }
    } catch (error) {
      this.#log(`delivery fetch: ${describeError(error)}`);
    }
    return null;
  }

  /** done: collect what can come back and free the provider's slot. */
  async #stepTidy(job: JobRecord, observed = false, ownerRetry = false, later?: Set<string>): Promise<void> {
    // Downloads still retry after payment, including records made by older builds.
    if (!job.terms?.contest && job.outcome === "paid" && (!job.finalDeliveryChecked || !job.result?.verified)) {
      const retry = job.paidDeliveryRetry;
      // Opening the paid job can request a fresh read. A pass, including the one that first saw payment, waits.
      if (!ownerRetry && !job.finalDeliveryChecked && retry && this.#now() >= retry.at && this.#now() < retry.nextAt) return;
      if (!ownerRetry && !job.finalDeliveryChecked && this.#deferPaidHistory(job)) return;
      if (!job.finalDeliveryChecked && (job.result || job.deliveryPointer)) {
        this.#patchJob(job.id, (entry) => { entry.result = null; delete entry.deliveryPointer; });
      }
      if (!job.finalDeliveryChecked && job.task !== null) {
        const seen = await inspectJob(this.#chain, job.task as Address, this.#provider(job)).catch((error) => {
          this.#log(`paid account lookup: ${describeError(error)}`);
          return null;
        });
        if (seen && shownEnd(seen.status) !== "paid") {
          if (this.#takeEndBack(job, seen.status)) return;
          throw new EndNotShown(seen.status);
        }
        if (seen) this.#endDoubtedAt.delete(job.id);
        if (seen?.status === "completed" && seen.submission?.status === SubmissionStatus.Accepted) {
          this.#patchJob(job.id, (entry) => {
            entry.result = null;
            entry.finalDeliveryChecked = true;
            delete entry.paidDeliveryRetry;
            entry.deliveryPointer = {
              hash: seen.submission!.proofHashHex,
              dataBase64: Buffer.from(seen.submission!.resultData).toString("base64"),
            };
          });
        }
      }
      await this.#recoverPaidDelivery(this.#jobRecord(job.id), ownerRetry);
      if (!this.#jobRecord(job.id).finalDeliveryChecked) return;
      // Preserve an already checked copy only after authenticating the paid pointer.
      const paid = this.#jobRecord(job.id);
      if (!paid.result && job.result?.verified && job.result.hash === paid.deliveryPointer?.hash &&
          job.deliveryPointer?.dataBase64 === paid.deliveryPointer?.dataBase64) {
        this.#patchJob(job.id, entry => { entry.result = job.result; });
      }
      await this.#refreshDelivery(this.#jobRecord(job.id));
      // Do not destroy the on-chain pointer before retaining the delivery. After a week the deposits do not wait any longer: the
      // checked pointer stays in the records and in the payment's own transaction, so a later download can still work.
      const end = Math.max(job.deadline ?? 0, job.reviewDeadlineAt ?? 0);
      if (!this.#jobRecord(job.id).result?.verified && (end === 0 || this.#chainNowMs() / 1000 < end + UNREAD_PAID_WAIT_SECS)) return;
    }
    // A verified pointer can be downloaded on its own schedule. Collecting deposits needs the chain.
    if (observed || job.tidied || job.task === null || (!ownerRetry && job.outcome === "paid" && this.#polls.held())) return;
    if (job.terms?.contest) return;
    // Only a hire with an independent SOL fee can earn stars. Requests and USDC hires can return their deposits now.
    if (!isRequest(job) && job.mint !== USDC && job.outcome === "paid" && job.rating === null) {
      const window = this.#config.rateWindowMs ?? 60 * 60_000;
      // Stars paid with the approval are still being sent: wait for them.
      const rating = this.#store.state.requestedRatings?.[job.id];
      if (this.#now() - job.updatedAt < window &&
          (rating !== undefined && !rating.message || job.listing === null || this.#waitsForStars(job) || !(await listingIsFull(this.#chain, job.listing as Address)))) return;
    }
    if (later) { later.add(job.id); return; }
    const payer = await this.#payerSigner(job);
    let tidiedBack: bigint | null = null, change: AccountChange | null | undefined;
    const tidy = async (): Promise<string | null> => {
      const confirmedTidy = childForJob(this.#store.state, job)?.purchaseSends?.find(a => a.step === "tidy" && a.outcome === "landed");
      const sent = confirmedTidy?.signature ?? await withPurchaseStep(this.#store, this.#chain, job, "tidy", purchaseStepFee(this.#chain, job.approvedCosts),
        () => sendTidy(this.#chain, payer, job.task as Address, this.#provider(job), job.outcome === "problem" ? undefined : job.outcome ?? undefined));
      // What came back, for the activity line (rt10: "Collected the deposits" named no amount), read from
      // this tidy's own transaction: housekeeping tidies jobs of one payer in parallel, so the payer's
      // balance before and after can include another job's tidy or hold.
      if (sent !== null) {
        change = await this.#chain.accountChange?.(payer.address, sent).catch(() => null);
        const delta = change && !change.failed ? BigInt(change.delta) : 0n;
        if (!confirmedTidy && delta > 0n) tidiedBack = delta;
      }
      this.#store.update((draft) => {
        const entry = draft.jobs[job.id];
        if (entry === undefined) return;
        entry.tidied = true;
        finishChildReserve(draft, entry);
        followOrder(draft.agents[entry.agentId], entry);
        // What came back to the main balance is not money that arrived.
        if (entry.payer === "main") {
          entry.balanceSettled = false;
          entry.returnedAt = this.#now();
        }
      });
      return sent;
    };
    // A wallet that closes leaves the deposits to its next start.
    const unlessClosed = async () => this.#closed ? undefined : tidy();
    // Not alongside the check for money that arrived in the main balance.
    const collect = () => job.payer === "main" ? this.#lock(MAIN_KEY, unlessClosed) : unlessClosed();
    const signature = await collect().catch((error: unknown) => {
      if (error instanceof EndNotShown && error.shown !== null && this.#takeEndBack(job, error.shown)) return undefined;
      // Not yet: `#advance` tries again after a while.
      throw error;
    });
    if (signature === undefined) return;
    this.#endDoubtedAt.delete(job.id);
    this.#store.update((draft) => {
      const entry = draft.jobs[job.id];
      if (entry === undefined) return;
      if (signature !== null) {
        entry.signatures.close = signature;
        this.#note(draft, {
          kind: "tidied",
          text: tidiedNoteText(entry.title, entry.paymentBackLamports),
          ...(tidiedBack !== null && { lamports: tidiedBack }),
          agentId: entry.agentId === "" ? null : entry.agentId,
          jobId: entry.id,
          signature,
        });
      }
    });
    this.#dropBalances();
    this.#keepReceipt(change);
    this.#emit({ type: "job", jobId: job.id });
    this.#emit({ type: "overview" });
  }

  /** In a chat the stars come with the message after the payment. A paid order stays open for them for a moment, and as long as what they cost holds. */
  #waitsForStars(job: JobRecord): boolean {
    if (!this.#inChat || job.mint) return false;
    const until = Math.max(job.updatedAt + CHAT_STARS_MS, ...Object.values(this.#store.state.ratingQuotes ?? {}).filter(quote => quote.jobId === job.id).map(quote => quote.expiresAt));
    const left = until - this.#now();
    if (left <= 0) return false;
    if (!this.#closed && !this.#closing && !this.#starTimers.has(job.id)) {
      // Not with the next pass: by then the computer can be asleep.
      const timer = setTimeout(() => { this.#starTimers.delete(job.id); this.#backgroundWork(this.#advance(job.id)); }, left);
      timer.unref?.();
      this.#starTimers.set(job.id, timer);
    }
    return true;
  }

  // --------------------------------------------------------------- jobs

  /**
   * Look at the deliveries this wallet's agents are waiting to be paid for.
   * One that the buyer turned down is on hold: remember what the chain says
   * about it, for the person to see. Since revision 9 the provider may
   * dispute the turn-down within 72 hours, posting a bond; that is the
   * person's decision (`disputeTurnDown`), never this wallet's. Once the
   * time is over, settle it, so the provider does not depend on the buyer's
   * software: that returns its claim and submission rent (and a bond nobody
   * ruled on) while the buyer is refunded, or, for a turn-down made before
   * revision 9, pays it.
   */
  async #watchFrozenWork(task?: Address): Promise<void> {
    await this.#lock("frozen-work", () => this.#scanFrozenWork(task));
  }

  /** With `only` it answers how that delivered job stands by its account. */
  async #scanFrozenWork(only?: Address): Promise<"waits" | "went on" | null> {
    let stands: "waits" | "went on" | null = null;
    const seenNow = new Set<string>();
    const agents = Object.values(this.#store.state.agents).map(agent => ({
      agent, waiting: this.#earn.jobs(agent.id).filter(entry => entry.state === "delivered" && (only === undefined || entry.task === only)),
    })).filter(({ waiting }) => waiting.length > 0);
    let read = await observeAccounts(this.#chain, agents.flatMap(({ waiting }) =>
      waiting.map(({ task }) => task as Address)));
    if (only !== undefined && !read && agents.length) {
      const account = this.#chain.readRawAccount(only);
      read = key => key === only ? account : this.#chain.readRawAccount(key);
      stands = await deliveredStands(read, only);
    }
    for (const { agent, waiting } of agents) {
      const provider = await this.#earn.marketplaceAgent(agent.id);
      if (provider === null) continue;
      for (const entry of waiting) {
        const task = entry.task as Address;
        const frozen = await inspectTurnDown(this.#chain, task, provider, read);
        if (frozen === undefined) {
          if (this.#frozenWork.has(entry.task)) seenNow.add(entry.task);
          continue;
        }
        const jobId = `earn_${agent.id}_${entry.task}`;
        if (frozen === null) {
          if (this.#frozenWork.has(entry.task)) {
            this.#store.update((draft) => {
              const record = (draft.workRecords ??= {})[jobId] ??= {};
              record.updatedAt = this.#now();
              delete record.turnDown;
              delete record.reviewDeadlineAt;
            });
          }
          continue;
        }
        seenNow.add(entry.task);
        const previous = this.#frozenWork.get(entry.task);
        const deadline = frozen.rulingUntil ?? frozen.disputeUntil;
        const turnDown = turnDownRecord(frozen);
        if (previous?.reviewDeadlineAt !== deadline || !sameTurnDown(previous.turnDown, turnDown)) {
          this.#store.update((draft) => {
            const record = (draft.workRecords ??= {})[jobId] ??= {};
            record.updatedAt = this.#now();
            record.reviewDeadlineAt = deadline;
            if (turnDown !== undefined) record.turnDown = turnDown;
          });
          this.#frozenWork.set(entry.task, {
            reviewDeadlineAt: deadline,
            attemptAt: previous?.attemptAt ?? null,
            turnDown,
          });
          this.#emit({ type: "job", jobId: `earn_${agent.id}_${entry.task}` });
        }
        const state = this.#frozenWork.get(entry.task)!;
        const recently =
          state.attemptAt !== null && this.#now() - state.attemptAt < FROZEN_SETTLE_RETRY_MS;
        if (frozen.expiryDue !== null && !recently) {
          state.attemptAt = this.#now();
          try {
            await sendFrozenExpiry(
              this.#chain,
              await this.#signer(agent.keyId),
              entry.task as Address,
              provider,
            );
            this.#dropBalances();
            this.#emit({ type: "overview" });
          } catch (error) {
            this.#log(`collecting a turned-down job: ${describeError(error)}`);
          }
        }
      }
    }
    for (const task of only === undefined ? this.#frozenWork.keys() : [only]) {
      if (!seenNow.has(task)) this.#frozenWork.delete(task);
    }
    return stands;
  }

  /**
   * Dispute a buyer's turn-down of a delivery one of this wallet's agents
   * made (revision 9). It posts the bond from the agent's wallet: 10% of the
   * price, at least 0.01 SOL, plus a deposit for the bond's record that
   * comes back. The marketplace's reviewers then rule within 72 hours. For
   * the provider, it is paid and the bond comes back. For the buyer, the
   * bond goes to the buyer. With no ruling, the price goes back to the buyer
   * and the bond comes back. Only the person may do this.
   */
  async disputeTurnDown(jobId: string, isOwner: boolean, agentId?: string): Promise<JobView> {
    this.#reviewJob(jobId, agentId);
    throw this.#reviewRequired(isOwner);
  }

  readonly #waivers = new Map<string, {
    id:string; jobId:string; task:string; worker:string; buyer:string; deadline:number; feeLamports:string; expiresAt:number;
  }>();

  async turnDownQuote(jobId: string, isOwner: boolean) {
    if (!isOwner) throw new WalletError("NOT_ALLOWED", "Only the worker's owner can accept a turn-down.");
    const job = this.#reviewJob(jobId);
    if (job.role !== "working" || !job.task) return null;
    const agent = this.#agentRecord(job.agentId);
    const provider = await this.#reviewProvider(job);
    if (!provider) return null;
    const plan = await waiverPlan(this.#chain,job.task as Address,provider,createNoopSigner(agent.address as Address));
    if (!plan) return null;
    const now = this.#now();
    for (const [key, prior] of this.#waivers) if (prior.expiresAt <= now) this.#waivers.delete(key);
    const quote = {...plan.terms,jobId,id:newId("waive"),expiresAt:Math.min(now+60_000,plan.terms.deadline)};
    if (quote.expiresAt <= now) return null;
    this.#waivers.set(jobId,quote);
    return {...quote};
  }

  async acceptTurnDown(jobId:string, id:string, isOwner:boolean, waiveDispute:boolean) {
    return this.#sendWaiver(jobId,id,isOwner,waiveDispute).catch((error:unknown)=>{
      if (error instanceof WalletError) throw error;
      const cause=(error as Error | null)?.cause;
      if (cause instanceof WalletError && cause.code==="PRICE_CHANGED") throw cause;
      // Without an answer it may have landed, so never the service's "Nothing was changed by this request".
      throw new WalletError("NETWORK",error instanceof AgencError && error.code!==null
        ? "The marketplace refused the acceptance. A network fee may apply. Check the job again."
        : "The network has not confirmed the acceptance. Check the job before you try again.",{cause:error});
    });
  }

  async #sendWaiver(jobId:string, id:string, isOwner:boolean, waiveDispute:boolean) {
    if (!isOwner || !waiveDispute) throw new WalletError("NOT_ALLOWED","The worker's owner must explicitly waive the dispute.");
    return this.#lock("frozen-work",async()=>{
      const quote=this.#waivers.get(jobId);
      const changed=()=>new WalletError("PRICE_CHANGED","The turn-down or fee changed. Check the job again.");
      if (!quote || quote.id!==id || quote.expiresAt<=this.#now()) throw changed();
      this.#waivers.delete(jobId);
      const job=this.#reviewJob(jobId);
      if (job.role!=="working" || job.task!==quote.task) throw changed();
      const provider=await this.#reviewProvider(job);
      const agent=this.#agentRecord(job.agentId);
      if (!provider || quote.worker!==agent.address) throw changed();
      await this.#checkMoneyPending(agent.address);
      const signer=await this.#signer(agent.keyId);
      const plan=await waiverPlan(this.#chain,quote.task as Address,provider,signer);
      if (!plan || plan.terms.worker!==quote.worker || plan.terms.buyer!==quote.buyer ||
          plan.terms.deadline!==quote.deadline || BigInt(plan.terms.feeLamports) > BigInt(quote.feeLamports)) throw changed();
      const assertAuthorized=()=>{ if (this.#now()>=quote.expiresAt) throw changed(); };
      assertAuthorized();
      try {
        const {signature}=await this.#chain.clientFor(signer,{expectedFee:BigInt(quote.feeLamports)})
          .send([plan.ix],{maxRetries:0,assertAuthorized});
        return {signature};
      } finally {
        // Read the job now, also after a lost reply. Until the next pass it would still offer a dispute.
        await this.#scanFrozenWork(quote.task as Address).catch(error=>this.#log(`turned-down work check: ${describeError(error)}`));
        this.#sellerSeesPaid(quote.task);
        this.#dropBalances();
        this.#emit({ type:"job",jobId });
        this.#emit({ type:"overview" });
      }
    });
  }

  #sellerCreditMessage(jobId: string) {
    const deferred = this.#deferredSellerPayments.get(jobId);
    return (deferred
      ? `The buyer paid. This agent's USDC account could not receive ${exactAmount(money(deferred, null, USDC))} at settlement. `
      : "Market could not verify the USDC payout. ") + CHECK_SELLER_CREDIT;
  }

  #earnJobs(agentId: string): JobRecord[] {
    const agent = this.#store.state.agents[agentId];
    // A job keeps its listing only when it came through one of this agent's
    // own services: its name is then the person's own words. Any other
    // job's title is a stranger's, and a host may show a listed job's name
    // where it looks like the host's own (a system notification).
    const own = new Set(
      agent === undefined
        ? []
        : agentOffers(agent).flatMap((offer) => (offer.listing !== null ? [offer.listing] : [])),
    );
    // A Submit is due only where the agent can still submit: Earns on and its job room ready (as `openWork` says).
    const canSubmit = agent !== undefined && agent.earn.enabled && this.#earn.chosenRoomFor(agentId, true);
    const jobs = this.#earn.jobs(agentId);
    // A chosen step that waits for the network is looked at again until it is known (0.1.23).
    if (jobs.some(entry => entry.sending !== undefined)) this.#watchChosenStep(agentId);
    return jobs.map(job => {
      const saved = this.#store.state.workRecords?.[`earn_${agentId}_${job.task}`];
      const mint = job.mint ?? saved?.parties?.rewardMint;
      const credit = mint === USDC && saved?.usdcEarned;
      if (credit) return { ...job, mint, state: "paid" as const, earnedLamports: BigInt(credit), receiptPending: false };
      return { ...job, mint, receiptPending: mint === USDC && !!job.receiptPending };
    }).map((entry) => ({
      id: `earn_${agentId}_${entry.task}`,
      ...(entry.modelUsage && { modelUsage: entry.modelUsage, settledSellerLamports: entry.earnedLamports?.toString() ?? null }),
      role: "working" as const,
      agentId,
      createdAt: entry.createdAt,
      updatedAt: Math.max(entry.at, this.#store.state.workRecords?.[`earn_${agentId}_${entry.task}`]?.updatedAt ?? 0),
      idempotencyKey: null,
      listing: entry.listing !== null && own.has(entry.listing) ? entry.listing : "",
      providerAgent: "",
      title: agent === undefined ? "Job from the marketplace" : this.#earnedJobName(agent, entry),
      request: entry.request || this.#store.state.workRecords?.[`earn_${agentId}_${entry.task}`]?.request || "",
      acceptance: entry.acceptance.length > 0 ? entry.acceptance : this.#store.state.workRecords?.[`earn_${agentId}_${entry.task}`]?.acceptance ?? [],
      ...(entry.mint && {mint:entry.mint,tokenReward:true}),
      priceLamports: (entry.earnedLamports ?? entry.rewardLamports).toString(),
      expectedVersion: "0",
      listingSpecHashHex: "",
      payer: null,
      taskIdHex: "",
      task: entry.task,
      jobSpec: {},
      jobSpecHashHex: "",
      jobSpecUri: null,
      phase:
        entry.state === "failed"
          ? ("failed" as const)
          : entry.state === "paid" || entry.state === "not_paid"
            ? ("done" as const)
            : ("active" as const),
      hireAttemptAt: null,
      hiredAt: null,
      chainStatus:
        entry.state === "working"
          ? "in_progress"
          : entry.state === "delivered"
            ? this.#frozenWork.has(entry.task)
              ? "reject_frozen"
              : "pending_validation"
            : entry.state === "paid"
              ? "completed"
              : "cancelled",
      deadline: entry.marketplaceDeadline ?? null,
      ...(entry.terms && { terms: entry.terms }),
      reviewDeadlineAt:
        entry.state === "delivered"
          ? (this.#frozenWork.get(entry.task)?.reviewDeadlineAt ?? null)
          : null,
      ...(entry.state === "delivered" && this.#frozenWork.get(entry.task)?.turnDown !== undefined
        ? { turnDown: this.#frozenWork.get(entry.task)!.turnDown! }
        : {}),
      autoRefundAt: null,
      // A chosen job the worker stopped on reads as a problem for its owner, never as being worked on (0.1.22 B2).
      outcome: entry.receiptPending ? "problem" : entry.state === "paid" ? "paid" : entry.state === "not_paid" ? "refunded" : entry.stopped ? "problem" : null,
      changesRequested: false,
      result: this.#store.state.workRecords?.[`earn_${agentId}_${entry.task}`]?.result?.hash === entry.resultHashHex
        ? this.#store.state.workRecords![`earn_${agentId}_${entry.task}`]!.result!
        : null,
      ...(entry.resultHashHex !== null ? { deliveryPointer: {
        hash: entry.resultHashHex,
        dataBase64: Buffer.from(entry.resultUri ?? "").toString("base64"),
      } } : {}),
      rating: this.#store.state.workRecords?.[`earn_${agentId}_${entry.task}`]?.servedRating ?? null,
      tidied: true,
      signatures: paidBy(entry.settlementSignature ?? this.#store.state.workRecords?.[`earn_${agentId}_${entry.task}`]?.settlementSignature),
      changes: [],
      error: entry.receiptPending ? this.#sellerCreditMessage(`earn_${agentId}_${entry.task}`)
        : entry.stopped ? stoppedJobSentence(entry.stopped, entry.terms?.contest !== undefined)
        : entry.failure === null ? null : earnFailureSentence(entry.failure),
      ...(entry.sending !== undefined && { workSending: entry.sending }),
      ...(entry.round !== undefined && { workClaim: { round: entry.round, ...(entry.claimSignature !== undefined && { signature: entry.claimSignature }) } }),
      // Its room's result waits for the owner's Submit (0.1.23). Its time to deliver runs on the chain's clock: a
      // host weighs `marketplaceDeadline` itself.
      ...(entry.resultReady && canSubmit && { workResultReady: true as const }),
    }));
  }

  async #sellerParties(agentId: string, task: string, freshClaim = false, ended = false) {
    const id = "earn_" + agentId + "_" + task;
    const record = this.#store.state.workRecords?.[id];
    const existing = record?.parties;
    if (((existing?.workerRegistration && existing.claimGeneration !== undefined) || record?.partiesFinal) && !freshClaim) return existing ?? null;
    const registration = await this.#earn.marketplaceAgent(agentId);
    let failed = false;
    const claim = freshClaim && registration ? (await findClaimPda({ task: task as Address, bidder: registration }))[0] : null;
    const read = claim && registration ? await observeAccounts(this.#chain, [task as Address, claim, registration]) : undefined;
    const parties = await readJobParties(this.#chain, task as Address, registration, read).catch(() => { failed = true; return null; });
    // A closed task or claim, or an ended job, will not change: remember that
    // it was checked so job lists stop reading the chain for it.
    const final = !failed && (ended || parties === null || !parties.workerRegistration);
    if (final && !freshClaim && !this.#closed)
      this.#store.update(draft => { ((draft.workRecords ??= {})[id] ??= {}).partiesFinal = true; });
    // A worker that claims the same task again gets a live read once more.
    if (freshClaim && parties?.workerRegistration && record?.partiesFinal && !this.#closed)
      this.#store.update(draft => { delete draft.workRecords![id]!.partiesFinal; });
    if (existing?.workerRegistration && !parties?.workerRegistration) return existing;
    if (parties?.workerWallet && parties.workerWallet !== this.#agentRecord(agentId).address) return existing;
    if (parties && JSON.stringify(parties) !== JSON.stringify(existing) && !this.#closed) {
      this.#store.update(draft => { ((draft.workRecords ??= {})[id] ??= {}).parties = parties; });
    }
    return parties ?? existing;
  }

  #keepServedRating(jobId: string, read: { score: number | null; final: boolean }): void {
    const saved = this.#store.state.workRecords?.[jobId];
    if (this.#closed || (saved?.servedRating === (read.score ?? undefined) && !!saved?.servedRatingFinal === read.final)) return;
    this.#store.update(draft => {
      const record = ((draft.workRecords ??= {})[jobId] ??= {});
      if (read.score !== null) record.servedRating = read.score;
      if (read.final) record.servedRatingFinal = true;
    });
  }

  #jobText(job: JobRecord, task: Address, openKey?: string) {
    const reader = { readAccount: this.#chain.readAccount,
      ...(this.#services.resolveAgencUri && { resolveAgencUri: this.#services.resolveAgencUri }) };
    return job.role === "working"
      ? heldJobText({ ...reader, stateDir: this.#earn.stateDir(job.agentId) }, task, openKey)
      : fetchAndVerifyJobSpec({ task, ...reader });
  }

  /** Hydrate a seller record without losing evidence on a transient fetch failure. */
  async #workDelivery(job: JobRecord, openKey?: string): Promise<void> {
    await this.#lock(`work-evidence:${job.id}`, async () => {
      const cached = this.#store.state.workRecords?.[job.id];
      if (job.task) {
        const parties = await this.#sellerParties(job.agentId, job.task, false, job.phase === "done" || job.phase === "failed");
        if (parties) job.parties = parties;
      }
      if (!job.request && cached?.request) {
        job.request = cached.request;
        job.acceptance = cached.acceptance ?? [];
        if (cached.terms) job.terms = cached.terms;
      }
      const open = openKey !== undefined && openKey === deliverySource(job);
      if (!open && !job.request && job.task !== null) {
        try {
          const verified = await this.#jobText(job, job.task as Address, openKey);
          const spec = JSON.parse(new TextDecoder().decode(verified.content)) as Record<string, unknown>;
          Object.assign(job, parseJobBrief(spec));
        } catch (error) {
          if (openKey) throw new WalletError("NOT_AVAILABLE", "Market could not check this job text. Try again.");
          if (error instanceof OutsideJobText && job.chainStatus === "in_progress" && /^https:\/\//i.test(error.uri))
            job.externalRequest = error.key;
          else this.#log(`work request fetch: ${describeError(error)}`);
        }
      }
      const pointer = job.deliveryPointer;
      if (pointer !== undefined && (open || !job.result?.verified || job.result.hash !== pointer.hash)) {
        job.result = !open && cached?.result?.verified && cached.result.hash === pointer.hash
          ? cached.result
          : await this.#loadResult(pointer.hash, Buffer.from(pointer.dataBase64, "base64"), false,
            why => { if (why === "external") job.deliveryMiss = { hash: pointer.hash, why }; }, undefined, open);
      }
      if ((job.result !== null && job.result !== cached?.result) || (job.request && job.request !== cached?.request)) {
        this.#store.update((draft) => {
          const record = (draft.workRecords ??= {})[job.id] ??= {};
          if (job.result !== null) record.result = job.result;
          if (job.request) { record.request = job.request; record.acceptance = job.acceptance; if (job.terms) record.terms = job.terms; }
        });
      }
    });
  }

  async listJobs(
    params: { role?: "buying" | "working"; agentId?: string; limit?: number; before?: string },
    isOwner: boolean,
  ): Promise<JobView[]> {
    const state = this.#store.state;
    let records: JobRecord[] = [];
    if (params.role !== "working") {
      records = Object.values(state.jobs).filter(
        (job) => params.agentId === undefined || job.agentId === params.agentId,
      );
    }
    if (params.role !== "buying") {
      const agents =
        params.agentId === undefined ? Object.keys(state.agents) : [params.agentId];
      for (const agentId of agents) {
        if (state.agents[agentId] !== undefined) records.push(...this.#earnJobs(agentId));
      }
    }
    records.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    const limit = Math.min(200, Math.max(1, Math.trunc(params.limit ?? 50)));
    const cursor = params.before === undefined ? -1 : records.findIndex((job) => job.id === params.before);
    if (params.before !== undefined && cursor === -1) {
      throw new WalletError("NOT_FOUND", "That job cursor no longer exists. Refresh the list.");
    }
    const shown = records.slice(cursor + 1, cursor + 1 + limit);
    await readFor("display", () => Promise.all(shown.filter((job) => job.role === "working").map((job) => this.#workDelivery(job))));
    // The seller's list shows the buyer's stars as its job view does (rt8-a): kept on the work
    // record, read from the chain only until no more can come. In a chat nobody sees them in a list.
    await Promise.all(shown.filter((job) => !this.#inChat && job.role === "working" && job.outcome === "paid" && job.task && job.listing &&
      !this.#store.state.workRecords?.[job.id]?.servedRatingFinal).map(async (job) => {
      const read = await readFor("display", () => servedHireRatingRead(this.#chain, job.task as Address, job.listing as Address)).catch(() => null);
      if (read === null) return;
      this.#keepServedRating(job.id, read);
      job.rating = read.score;
    }));

    const context = {
      usdPerSol: await this.#rateBeside(),
      now: this.#now(),
      network: this.#chain.network,
      isOwner,
      ratingCostLamports: this.#inChat ? null : await this.#ratingCost(),
      changesCanBeSent: this.#services.postChangeRequest !== undefined,
      turnDownUnreadable: this.#autoTurnDownOn(),
    };
    // A panel reads its jobs here only: each says what a first turn-down or
    // cancel costs, as one job's own view does.
    const recordCosts = this.#inChat ? [] : await Promise.all(shown.map((job) => this.#firstRecordCost(job)));
    return shown.map((job, index) => {
      const view = jobListPreview(jobView(job, { ...context, ...(!this.#inChat && { firstRecordCostLamports: recordCosts[index] ?? null }),
        ...(job.unclaimed && { refundFeeLamports: purchaseStepFee(this.#chain, job.approvedCosts) }) }));
      return isOwner ? this.#withReceipts(job, this.#sayNote(job, view)) : view;
    });
  }

  /** The job, refreshed from the chain first when it is still running. */
  // A seller may read its own pending credit on one settled job even while Market is hidden.
  // Only an owner open retries earnings accounting. Neither read collects a credit.
  async #openedJob(job: JobRecord, isOwner: boolean) {
    const seller = job.role === "working" && job.outcome === "problem";
    const canCheck = () => (isOwner ? this.#polls.marketVisible : seller && !this.#chain.rpcPaused && !this.#chain.savingReserve)
      && !this.#polls.held() && !this.#polls.backingOff();
    if (!canCheck() || job.mint !== USDC || !job.task || job.phase !== "done")
      return this.#jobView(job, isOwner);
    const task = job.task;
    const recipient = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
    let creditRead: ReturnType<typeof pendingCredit> | undefined;
    const readCredit = (creator?: Address) =>
      creditRead ??= pendingCredit(this.#chain, task as Address, recipient, creator);
    // A hold or inconclusive settlement read at the time of the worker event
    // must not lose the net amount permanently. Retry only on an explicit open.
    if ((isOwner || this.#inChat) && seller && !this.#store.state.workRecords?.[job.id]?.usdcEarned) {
      await this.#creditUsdc(job.agentId, task, job.signatures.accept ?? null, async creator =>
        canCheck() && (await readCredit(creator)) === null).catch(() => {});
      if (this.#store.state.workRecords?.[job.id]?.usdcEarned)
        job = this.#earnJobs(job.agentId).find(row => row.id === job.id) ?? job;
    }
    const view = await this.#jobView(job, isOwner);
    // What a page adds is a credit that waits to be collected. A chat asks about it only while the pay is not there.
    if (!canCheck() || (this.#inChat && job.outcome === "paid")) return view;
    try {
      const creator = job.role === "working" ? this.#store.state.workRecords?.[job.id]?.parties?.creatorWallet : recipient;
      const credit = await readCredit(creator ? address(creator) : undefined);
      if (credit) {
        const rent = credit.rentLamports ? ` Withdrawal also returns ${exactAmount(money(credit.rentLamports,null))} in ledger rent.` : "";
        if (seller) {
          const paid = this.#deferredSellerPayments.has(job.id) ? "The buyer paid. " : "";
          const amount = exactAmount(money(credit.amount, null, USDC));
          view.statusText = `${paid}${amount} is still owed to this agent.${rent} Its USDC account could not receive the funds. ${CHECK_SELLER_CREDIT}`;
          view.error = view.statusText;
        } else {
          view.statusText = `${creditText(credit.amount)} is still owed to you.${rent} The USDC account could not receive it. Collect the credit on Home.`;
        }
      }
    } catch {
      view.statusText += " Market could not check for a pending USDC credit.";
    }
    return view;
  }

  /** A press carries only the identity shown on the job. The address always comes from the current record. */
  async openJobSource(jobId: string, key: string): Promise<JobView> {
    if (this.#inChat) throw new WalletError("NOT_ALLOWED", "Open this job in Market.");
    const view = await this.getJob(jobId, true);
    const changed = () => new WalletError("NOT_ALLOWED", "This job changed. Open it again.");
    if (view.role === "working") {
      const job = this.#earnJobs(view.agentId).find(row => row.id === jobId);
      if (!job || (view.externalDelivery !== key && view.externalRequest !== key)) throw changed();
      await this.#workDelivery(job, key);
      if (key === view.externalDelivery && !job.result) throw deliveryMissError("unreachable");
      return this.#openedJob(job, true);
    }
    await this.#lock(`job:${jobId}`, async () => {
      const job = this.#jobRecord(jobId);
      const entry = job.contestEntries?.find(row => row.id === key && row.deliveryUnread === "external");
      const pointer = job.deliveryPointer;
      if (!entry && (!pointer || view.externalDelivery !== key || deliverySource(job) !== key)) throw changed();
      const data = entry ? values.hexToBytes(entry.dataHex) : Buffer.from(pointer!.dataBase64, "base64");
      let miss: DeliveryMiss | undefined;
      const result = await this.#loadResult(entry?.hash ?? pointer!.hash, data, false, (why, issue) => { miss = issue ?? why; },
        requiredDeliveryFiles(publishedOutputs(job.jobSpec)), true);
      if (!result) throw new WalletError("NOT_AVAILABLE", miss === "too_large" ? DELIVERY_UNREAD_WORDS.too_large :
        miss === "mismatch" ? DELIVERY_UNREAD_WORDS.mismatch : "Market could not read this file. Try again.");
      this.#patchJob(jobId, record => {
        if (entry) {
          const saved = record.contestEntries?.find(row => row.id === key);
          if (!saved) throw changed();
          Object.assign(saved, result);
          delete saved.deliveryUnread;
          delete saved.fileCheckUnavailable;
        } else {
          if (deliverySource(record) !== key) throw changed();
          record.result = result;
          delete record.deliveryMiss;
        }
      });
      if (!entry) this.#publicRead(job)();
    });
    return this.getJob(jobId, true);
  }

  async getJob(jobId: string, isOwner: boolean, agentId?: string): Promise<JobView> {
    if (jobId.startsWith("earn_")) {
      const match = /^earn_(.+)_([1-9A-HJ-NP-Za-km-z]{32,44})$/u.exec(jobId);
      if (match === null || this.#store.state.agents[match[1]!] === undefined || (agentId !== undefined && match[1] !== agentId)) {
        throw new WalletError("NOT_FOUND", "That job does not exist.");
      }
      const row = () => this.#earnJobs(match[1]!).find((job) => job.id === jobId);
      let found = row();
      if (found === undefined) throw new WalletError("NOT_FOUND", "That job does not exist.");
      const known = await this.#lookAtDelivered(found);
      found = row() ?? found;
      await this.#workDelivery(found);
      const view = await this.#openedJob(await this.#withPayment(found), isOwner);
      if (!known && view.status === "delivered") view.behind = true;
      return view;
    }
    const job = this.#jobRecord(jobId);
    if (agentId !== undefined && job.agentId !== agentId) {
      throw new WalletError("NOT_FOUND", "That job does not exist.");
    }
    // The person opens the job (Desktop reads it once each time it changes while open, and on Try again): a delivery the
    // wallet waits to look for, or stopped looking for, is looked for now, as before 0.1.31. An agent's read does not.
    const pointer = job.deliveryPointer;
    if (isOwner && agentId === undefined && pointer !== undefined && !(job.result?.verified && job.result.hash === pointer.hash)) {
      this.#deliveryLooks.reopen(this.#lookKey(job.id, pointer), this.#now());
    }
    if (job.phase !== "needs_approval" && job.phase !== "declined" &&
        (job.phase !== "failed" || (job.task && job.hireAttemptAt !== null && !childForJob(this.#store.state, job)))) {
      // Nobody who opens a job waits for its tidying. What needs the owner's word is done while the owner is here.
      const later = this.#ownerPaid(job) ? undefined : new Set<string>();
      await this.#advance(jobId, false, isOwner && agentId === undefined ? "owner" : true, undefined, false, later);
      if (later?.size) this.#backgroundWork(this.#advance(jobId));
    }
    // The job is shown with what is known. A bot tells its owner of such a payment once it is final, so its wallet goes on
    // looking behind the answer and tells it as a change of the job. In any other wallet a finished job opens without the network.
    if (this.ownerGuard) this.#backgroundWork(this.#foreignSettlement(this.#jobRecord(jobId)));
    return this.#openedJob(this.#jobRecord(jobId), isOwner);
  }

  /**
   * A person tells a bot that works by hand what the buyer did before the wallet's next look at the job. So the bot's
   * question about one delivered job looks at it now, at most once in PAYMENT_LOOK_MS: is it paid, does the buyer want
   * changes, is it turned down. Answers whether the records say of it what the network says.
   */
  async #lookAtDelivered(job: JobRecord): Promise<boolean> {
    if (job.chainStatus !== "pending_validation" || !job.task || !this.#earn.executorFor(job.agentId)?.byHand) return true;
    // The check that found a revision request was for the previous delivery.
    const at = this.#now(), round = job.workClaim?.round ?? 0, hash = job.deliveryPointer?.hash;
    let look = this.#deliveredLooks.get(job.id);
    if (!look || look.round !== round || look.hash !== hash || Math.abs(at - look.at) >= PAYMENT_LOOK_MS) {
      const known = this.#readDelivered(job.agentId, job.task as Address).catch(() => false);
      this.#deliveredLooks.set(job.id, look = { at, round, ...(hash && { hash }), known });
      // One that could not say it is no answer for whoever asks next.
      void known.then(told => { if (!told && this.#deliveredLooks.get(job.id)?.known === known) this.#deliveredLooks.delete(job.id); });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>(resolve => { timer = setTimeout(resolve, DELIVERED_WAIT_MS, false); });
    return Promise.race([look.known, late]).finally(() => clearTimeout(timer));
  }

  async #readDelivered(agentId: string, task: Address): Promise<boolean> {
    const waits = () => !this.#closed && this.#earn.jobs(agentId).some(entry => entry.task === task && entry.state === "delivered");
    // False: nobody is there yet that could look. A read that failed was a look.
    const look = () => this.#deliveredNow(agentId, task).catch(() => true);
    await look();
    // One that was paid or sent back is not turned down. Only a job that still waits is looked at once more.
    if (!waits()) return true;
    const stands = await this.#lock("frozen-work", () => this.#scanFrozenWork(task));
    if (stands !== "went on") return stands === "waits";
    // The worker's books say how it went on, and it looks once more for that: this can have happened right behind its last look.
    // One that only starts now is waited for. It looks at every delivered job first.
    for (const end = Date.now() + SETTLED_WAIT_MS; !await look() && waits() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 100));
    return !waits();
  }

  /**
   * Before the owner of a restored wallet has confirmed this device no worker runs, so nobody notes what became of a job
   * after the backup was made. A look needs no such word: it is read the same way, and nothing is sent for it.
   */
  async #deliveredNow(agentId: string, task: string): Promise<boolean> {
    if (!this.#store.state.businessRecovery?.requiresConsent) return this.#earn.checkDeliveredNow(agentId, task);
    // Queued with a start, so that the start never finds the journal taken.
    return this.#lock(`earn-start:${agentId}`, async () =>
      this.#earn.readDeliveries({ agentId, signer: await this.#signer(this.#agentRecord(agentId).keyId), minRewardLamports: 0n }));
  }

  /**
   * A paid job with the transaction that paid it. The worker looks for it once, when it sees the job settled. A payment
   * that is confirmed and not final yet has no answer then, and a busy network gives none either. So it is looked for
   * again when the job is opened, at most once in PAYMENT_LOOK_MS, and kept once it is there. Only for a bot that works
   * by hand: it tells its owner of a payment when that very transaction is final.
   */
  async #withPayment(job: JobRecord): Promise<JobRecord> {
    const look = this.#chain.findEndSignature;
    if (job.outcome !== "paid" || !job.task || job.signatures.accept || !look || !this.#earn.executorFor(job.agentId)?.byHand ||
        Math.abs(this.#now() - (this.#paymentLooks.get(job.id) ?? 0)) < PAYMENT_LOOK_MS) return job;
    this.#paymentLooks.set(job.id, this.#now());
    const signature = await look(job.task as Address).catch(() => null);
    if (!signature || this.#closed) return job;
    this.#store.update(draft => {
      ((draft.workRecords ??= {})[job.id] ??= {}).settlementSignature = signature;
      for (const row of draft.activity) if (row.kind === "earned" && row.jobId === job.id) row.signature ??= signature;
    });
    return { ...job, signatures: { ...job.signatures, accept: signature } };
  }

  async #stagingJournal() {
    return ExchangeJournal.open(this.#config.dataDir, await this.#vault.signer(this.ownerGuard ? STAGING_KEY : MAIN_KEY));
  }

  async stageJobInputs(files: PrivateInputPart[], recipient: string | null, processing: string, outputs?: OutputAgreement) {
    // A file no delivery can carry is refused here, before the files are staged and any quote is made.
    if (outputs !== undefined) {
      try { checkOutputAgreement(outputs); }
      catch (error) { throw new WalletError("BAD_REQUEST", refusedOutputsText(error)); }
    }
    // Every new file set records an explicit output agreement, text allowed by default.
    return stagePrivateInputs(await this.#stagingJournal(), files, recipient, processing, outputs ?? DEFAULT_OUTPUT_AGREEMENT);
  }

  /**
   * One explicit output agreement per purchase. A public job publishes it as
   * a canonical acceptance line, so the quote, the verified publication and
   * the worker's brief all carry it. A private job keeps the staged agreement,
   * bound by its commitment, and publishes no file name.
   */
  async #agreedOutputLine(requested: OutputAgreement | undefined, admission: PurchaseAdmission): Promise<string[]> {
    let wanted: OutputAgreement | undefined;
    try { wanted = requested === undefined ? undefined : checkOutputAgreement(requested); }
    catch (error) { throw new WalletError("BAD_REQUEST", refusedOutputsText(error)); }
    if (admission.privateInputs) {
      const staged = approvedOutputs(await this.#stagingJournal(), admission.privateInputs);
      if (!staged) throw new WalletError("NOT_ALLOWED", "Choose the private files again so their agreed outputs are recorded.");
      if (wanted && JSON.stringify(wanted) !== JSON.stringify(checkOutputAgreement(staged)))
        throw new WalletError("BAD_REQUEST", "The agreed outputs differ from the approved private files. Choose the files again.");
      return [];
    }
    return [outputAgreementCriterion(wanted ?? DEFAULT_OUTPUT_AGREEMENT)];
  }

  async approvedJobInputs(commitment: string) {
    return approvedRequirement(await this.#stagingJournal(), commitment);
  }

  /** Host-only factory, never serialize the signer or expose it to a room. */
  async jobExchange(jobId: string, room: string, agentId?: string) {
    const job = this.#reviewJob(jobId, agentId);
    const worker = await this.#reviewProvider(job);
    if (!job.task || !worker) throw new WalletError("NOT_AVAILABLE", "Waiting for a confirmed claim.");
    const buying = job.role === "buying";
    const signer = await this.#vault.signer(buying && job.payer === "main" ? MAIN_KEY : this.#agentRecord(job.agentId).keyId);
    const task = job.task as Address;
    const journal = await ExchangeJournal.open(this.#config.dataDir, signer);
    const live = async () => {
      const parties = await confirmedParties(this.#chain, task, worker, room);
      if (signer.address !== (buying ? parties.buyer : parties.authority)) throw new WalletError("NOT_ALLOWED", "The job party changed.");
      rememberExchange(journal, jobId, parties);
      return parties;
    };
    await live();
    const pinned = async () => {
      const verified = await this.#jobText(job, task);
      return privateRequirementFromSpec(JSON.parse(new TextDecoder().decode(verified.content)));
    };
    return new JobExchange(journal, signer, live, await this.#stagingJournal(), pinned);
  }

  async jobExchangeHistory(jobId: string, agentId?: string, contextIndex?: number, beforeEntry?: number) {
    const job = this.#reviewJob(jobId, agentId);
    if (!job.task) return [];
    const signer = await this.#vault.signer(job.payer === "main" ? MAIN_KEY : this.#agentRecord(job.agentId).keyId);
    return localExchangeHistory(await ExchangeJournal.open(this.#config.dataDir, signer), jobId, job.task, contextIndex, beforeEntry);
  }

  /** Broker-only. room and relay are installation settings, never RPC parameters. */
  async jobExchangeSession(jobId: string, room: string, relay: ExchangeRelay, agentId?: string) {
    const exchange = await this.jobExchange(jobId, room, agentId);
    const parties = await exchange.live();
    const task = parties.task as Address;
    const [account, verified] = await Promise.all([
      readTask(this.#chain, task), this.#jobText(this.#reviewJob(jobId, agentId), task),
    ]);
    const spec = JSON.parse(new TextDecoder().decode(verified.content)) as Record<string, unknown>;
    const deadline = Number(account?.deadline ?? 0n) * 1000;
    return new JobExchangeSession(exchange, relay, deadline, privateRequirementFromSpec(spec), this.#now,
      () => this.collectJobOutput(jobId, relay, agentId));
  }

  async #deliveryEvidence(jobId: string, agentId?: string, relay = this.#services.exchangeRelay, mode: "strict" | "owner" | "check" = "strict") {
    const job = this.#ownedJob(jobId, agentId);
    if (!job.task || (agentId !== undefined && job.payer !== "agent")) throw new WalletError("NOT_ALLOWED", "This agent does not pay for the job.");
    const signer = await this.#vault.signer(job.payer === "main" ? MAIN_KEY : this.#agentRecord(job.agentId).keyId);
    const journal = await ExchangeJournal.open(this.#config.dataDir, signer);
    const current = await currentSubmission(this.#chain, job.task as Address, this.#knownProvider(job), signer.address);
    const privateInputs = approvedPrivateInputs(job);
    const terms = privateInputs ? approvedOutputs(await this.#stagingJournal(), privateInputs) : publishedOutputs(job.jobSpec);
    const bundle = privateInputs ? await this.#buyerOutput(job, current.binding.deliveryHash, journal, signer, relay, current.binding) : undefined;
    // A legacy job without an agreement stays readable; only payment needs one.
    const { deliveryHash, round, generation, reviewEndsAt } = current.binding;
    const evidence = await verifiedEvidence(current, this.#services, bundle, terms ?? DEFAULT_OUTPUT_AGREEMENT, !!privateInputs, mode,
      privateInputs ? undefined : this.#publicRead(job, deliveryReviewKey(deliveryHash, round, generation, reviewEndsAt / 1000)));
    return { journal, evidence, payer: signer.address, job, privateInputs, terms };
  }

  /** connectionId names the outside connection that reads; its receipt is its own. */
  async readDeliveryChunk(jobId: string, agentId: string, part: string, offset: number, connectionId?: string) {
    const scope = reviewerScope(agentId, connectionId);
    const { journal, evidence } = await this.#deliveryEvidence(jobId, agentId);
    return readEvidenceChunk(journal, scope, evidence, part, offset);
  }

  async readOwnerDeliveryChunk(jobId: string, part: string, offset: number) {
    const { journal, evidence } = await this.#deliveryEvidence(jobId, undefined, this.#services.exchangeRelay, "owner");
    return readEvidenceChunk(journal, null, evidence, part, offset);
  }

  async acknowledgeDeliveryChunk(jobId: string, agentId: string, ack: DeliveryChunkAck, connectionId?: string) {
    const scope = reviewerScope(agentId, connectionId);
    const { journal, evidence } = await this.#deliveryEvidence(jobId, agentId);
    return acknowledgeEvidenceChunk(journal, scope, evidence, ack);
  }

  /** The approving reviewer (agent, or agent through one outside connection) must have read this claim generation, round, hash and manifest. */
  async requireDeliveryInspection(jobId: string, agentId: string, hash: string, round: number, connectionId?: string) {
    const scope = reviewerScope(agentId, connectionId);
    const { journal, evidence, payer, job, privateInputs, terms } = await this.#deliveryEvidence(jobId, agentId);
    // Missing only means a legacy or altered job: an agent never pays one.
    if (!terms) throw new WalletError("NOT_ALLOWED", "This job has no agreed outputs. Review the delivery and approve payment in Market.");
    requireInspection(journal, scope, evidence, hash, round);
    // The agreement must be the one the verified publication commits to.
    const verified = await fetchAndVerifyJobSpec({ task: evidence.binding.task as Address, readAccount: key => this.#chain.readAccount(key),
      ...(this.#services.resolveAgencUri && { resolveAgencUri: this.#services.resolveAgencUri }) }).catch(() => null);
    const spec = verified && JSON.parse(new TextDecoder().decode(verified.content)) as Record<string, unknown>;
    if (!spec || job.task !== evidence.binding.task || privateRequirementFromSpec(spec)?.commitment !== privateInputs?.commitment ||
        (!privateInputs && JSON.stringify(publishedOutputs(spec)) !== JSON.stringify(terms)))
      throw new WalletError("NOT_ALLOWED", "The agreed outputs differ from the published job. Review it in Market.");
    const current = await currentSubmission(this.#chain, evidence.binding.task as Address, evidence.binding.worker as Address, payer);
    if (JSON.stringify(current.binding) !== JSON.stringify(evidence.binding)) throw new WalletError("NOT_ALLOWED", "The delivery changed during inspection.");
  }

  /** G's room import: one verified snapshot of the seller-funded child delivery. No payer inspection is created. */
  async readRoomImportEvidence(jobId: string, scope: RoomImportScope, outputs: string[]) {
    const job = this.#ownedJob(jobId, scope.sellerAgentId);
    const record = childState(this.#store.state).childHires?.[scope.parentTask];
    // Only the supplier job this live room's parent hired, for the same room grant.
    if (scope.kind !== "room-import" || job.payer !== "agent" || !record || record.view.child.jobId !== jobId || !sameGrant(record.grant, scope))
      throw new WalletError("NOT_ALLOWED", "This supplier delivery belongs to another room or claim.");
    // A settled child has no live submission; G's caller then verifies the settled round itself.
    if (job.outcome === "paid") return null;
    const { journal, evidence } = await this.#deliveryEvidence(jobId, scope.sellerAgentId);
    return roomImportEvidence(journal, scope, evidence, outputs);
  }

  /** The provider authority the staged files were approved for, or null for any provider. */
  async approvedJobInputRecipient(commitment: string) {
    return approvedRecipient(await this.#stagingJournal(), commitment);
  }

  async #buyerOutput(job: JobRecord, hash: string, journal: ExchangeJournal, signer: KeyPairSigner, relay?: ExchangeRelay, live?: DeliveryBinding) {
    const worker = this.#knownProvider(job);
    const matches = (p: Parties) => p.generation && p.task === job.task && p.buyer === signer.address && p.worker === worker &&
      (!live || (p.claim === live.claim && p.generation === live.generation && p.claimedAt === live.claimedAt));
    const saved = journal.read<{ parties: Parties; bundle: PrivateBundle }>(JSON.stringify(["collected", job.task, hash]));
    if (saved && matches(saved.parties) && digest(privateOutputPointer(saved.bundle, saved.parties)) === hash) return saved.bundle;
    if (!live) {
      // A buyer who already collected a v1 delivery retains its paid copy.
      const old = journal.read<{ claim: string; claimedAt: string; sender: string; commitment: string }>(JSON.stringify(["settled-output", job.task, hash]));
      const bundle = old && journal.read<PrivateBundle>(JSON.stringify(["output", job.task, old.claim, old.claimedAt, old.sender, old.commitment]));
      if (bundle && digest(privateOutputPointer(bundle)) === hash) return bundle;
    }
    const contexts = journal.read<Parties[]>("job-contexts/" + job.id) ?? [];
    if (relay) {
      for (const parties of contexts.reverse().filter(matches)) {
        const packet = await relay.output(parties, signer, hash, live ? undefined : job.signatures.accept);
        if (packet) return openBuyerOutput(journal, parties, hash, packet);
      }
      if (!live && job.deliveryPointer && contexts.some(p => !p.generation)) {
        const result = job.result?.verified && job.result.hash === hash ? job.result :
          await this.#loadResult(hash, Buffer.from(job.deliveryPointer.dataBase64, "base64"));
        const pointer = result?.text;
        if (pointer && /^agenc\.private-output\.v1:[a-f0-9]{64}$/.test(pointer) && digest(pointer) === hash) {
          for (const p of contexts.filter(p => !p.generation && p.task === job.task && p.worker === worker && p.buyer === signer.address)) {
            const key = journal.read<Awaited<ReturnType<typeof taskThread.createExchangeKey>>>("key/" + taskThread.legacyOutputContext(p));
            if (!key) continue;
            const packet = await relay.output({ ...p, generation: "legacy" }, signer, hash, job.signatures.accept, { pointer, publicKey: key.publicKey });
            if (packet) return openLegacyBuyerOutput(journal, p, pointer, key, packet);
          }
        }
      }
    }
    throw new WalletError("NOT_AVAILABLE", "The private delivery is unavailable. Retry collection.", { retryable: true });
  }

  async #settledPrivateOutput(job: JobRecord, relay = this.#services.exchangeRelay) {
    if (!job.finalDeliveryChecked || !job.deliveryPointer || !job.task) throw new WalletError("NOT_AVAILABLE", "Waiting for the verified payment record.");
    const signer = await this.#payerSigner(job);
    return this.#buyerOutput(job, job.deliveryPointer.hash, await ExchangeJournal.open(this.#config.dataDir, signer), signer, relay);
  }

  async collectJobOutput(jobId: string, relay: ExchangeRelay, agentId?: string) {
    const job = this.#ownedJob(jobId, agentId);
    if ((agentId !== undefined && job.payer !== "agent") || !approvedPrivateInputs(job)) {
      throw new WalletError("NOT_ALLOWED", "This caller has no private delivery to collect.");
    }
    return this.jobDelivery(jobId, agentId === undefined, agentId, undefined, relay);
  }

  /** Read the complete delivery without storing an oversized list preview. */
  async jobDelivery(jobId: string, isOwner: boolean, agentId?: string, entryId?: string, relay = this.#services.exchangeRelay): Promise<NonNullable<JobRecord["result"]>> {
    const view = await this.getJob(jobId, isOwner, agentId);
    const job = view.role === "buying" ? this.#jobRecord(jobId) : this.#earnJobs(view.agentId).find((entry) => entry.id === jobId)!;
    if (entryId !== undefined) {
      const e = job.contestEntries?.find(e => e.id === entryId);
      if (!e) throw new WalletError("NOT_FOUND", "That entry is not part of this contest.");
      let miss: DeliveryMiss | undefined;
      const data = values.hexToBytes(e.dataHex);
      if (e.literalPreview && !e.deliveryUnread && !e.textTruncated && (e.file || e.text !== null) &&
          isOutsideDelivery(data, e.uri))
        return { text: e.text, uri: e.uri, hash: e.hash, files: e.files ?? [], textTruncated: false, verified: true,
          ...(e.file && { file: e.file }) };
      const result = await this.#loadResult(e.hash, data, true, (why, worker) => { miss = worker ?? why; },
        undefined, false, e.uri === decodeResultPointer(data) ? this.#publicBytes.get(e.hash) : undefined);
      if (!result) throw contestReadError(miss, !!e.file);
      if (JSON.stringify(e.files ?? []) !== JSON.stringify(result.files) || (result.file && !e.file)) {
        this.#patchJob(jobId, record => {
          const entry = record.contestEntries!.find(entry => entry.id === e.id && entry.hash === e.hash);
          if (!entry) return;
          entry.files = result.files;
          if (result.file) {
            entry.file = result.file;
            entry.uri = result.uri;
            entry.literalPreview = true;
            delete entry.deliveryUnread;
          }
        });
      }
      return result;
    }
    if (job.role === "buying" && !isOwner && job.payer !== "agent" && approvedPrivateInputs(job)) {
      throw new WalletError("NOT_ALLOWED", "Only the buyer can collect the delivery.");
    }
    if (job.role === "buying" && job.outcome === "paid" && !job.finalDeliveryChecked) {
      throw new WalletError("NOT_FOUND", "The paid delivery has not been authenticated yet.");
    }
    if (job.role === "buying" && approvedPrivateInputs(job) && job.outcome !== "paid") {
      const { evidence } = await this.#deliveryEvidence(jobId, isOwner ? undefined : agentId, relay);
      return { text: evidence.text, textTruncated: false, files: evidence.files, uri: null, hash: evidence.binding.deliveryHash, verified: true };
    }
    if (job.role === "buying" && approvedPrivateInputs(job) && job.outcome === "paid") {
      const bundle = await this.#settledPrivateOutput(job, relay);
      return { text: bundle.text, textTruncated: false, files: bundle.files.map(f => ({ name: f.name, bytes: f.bytes, sha256: f.sha256,
        type: deliveryFileType(f.name) ?? "application/octet-stream" })), uri: null, hash: job.deliveryPointer!.hash, verified: true };
    }
    if (view.result?.verified && !view.result.textTruncated && job.deliveryPointer?.hash === view.result.hash &&
        isOutsideDelivery(Buffer.from(job.deliveryPointer.dataBase64, "base64"), view.result.uri))
      return view.result;
    const hash = job.deliveryPointer?.hash ?? view.result?.hash;
    if (hash == null) throw new WalletError("NOT_FOUND", "This job has no delivery yet.");
    const pointer = job.deliveryPointer !== undefined
      ? Buffer.from(job.deliveryPointer.dataBase64, "base64")
      : new TextEncoder().encode(view.result?.uri ?? "");
    let miss: DeliveryMiss | undefined;
    const result = await this.#loadResult(hash, pointer, true, why => { miss = why; },
      job.role === "buying" ? requiredDeliveryFiles(publishedOutputs(job.jobSpec)) : undefined, false,
      view.result?.verified && view.result.uri === decodeResultPointer(pointer) ? this.#publicBytes.get(hash) : undefined);
    if (job.role === "buying" && job.deliveryPointer?.hash === hash) this.#noteLook(this.#lookKey(job.id, job.deliveryPointer), result, miss);
    if (result === null) throw deliveryMissError(miss);
    this.#publicRead(job)();
    return result;
  }

  /** One explicit owner download. Only a recorded public delivery supplies the address and hash. */
  async fileForSave(jobId: string, sha256: string, entryId?: string): Promise<Buffer> {
    const job = this.#ownedJob(jobId, undefined);
    const entry = entryId === undefined ? undefined : job.contestEntries?.find(row => row.id === entryId);
    const recorded = entryId === undefined ? job.result : entry;
    const resultData = entry ? values.hexToBytes(entry.dataHex) : job.deliveryPointer?.hash === sha256
      ? Buffer.from(job.deliveryPointer.dataBase64, "base64") : undefined;
    if (!recorded?.file || recorded.hash !== sha256 || !resultData || approvedPrivateInputs(job))
      throw new WalletError("NOT_FOUND", "That file is not part of this delivery.");
    let miss: DeliveryMiss | undefined;
    const result = await this.#services.fetchResult({ proofHashHex: sha256, resultData, includeFileBytes: true,
      openExternal: recorded.uri === decodeResultPointer(resultData), onMiss: (why, worker) => { miss = worker ?? why; } }).catch(() => null);
    if (!result && (!miss || miss === "unreachable"))
      throw new WalletError("NOT_AVAILABLE", "The store did not respond. Choose Save to try again.", { retryable: true });
    const bytes = result?.file && result.fileBytes;
    if (!bytes?.length || bytes.length > MAX_PROVIDER_BYTES || recorded.file.bytes !== bytes.length || digest(bytes) !== sha256)
      throw new WalletError("NOT_ALLOWED", "The file changed or is gone. Nothing was saved.");
    return Buffer.from(bytes);
  }

  /** A file for a paired connection. A private delivery the main balance paid for stays with the owner, its files as its text. */
  async handoffFile(jobId: string, sha256: string) {
    const job = this.#store.state.jobs[jobId];
    if (job && job.payer !== "agent" && privateRequirementFromSpec(job.jobSpec))
      throw new WalletError("NOT_ALLOWED", "Only the buyer can collect the delivery.");
    return this.jobFile(jobId, sha256);
  }

  /**
   * One file of a job's delivery. It is fetched from the delivery store by
   * the fingerprint the delivery lists for it, and handed over only when it
   * is that size, matches that fingerprint and really is the kind of file
   * its name says.
   */
  async jobFile(jobId: string, sha256: string, agentId?: string): Promise<DeliveryFile & { base64: string }> {
    const job = await this.getJob(jobId, agentId === undefined, agentId);
    const record = this.#store.state.jobs[jobId];
    if (record && approvedPrivateInputs(record) && record.outcome === "paid") {
      if (agentId !== undefined && record.payer !== "agent") throw new WalletError("NOT_ALLOWED", "Only the buyer can collect the delivery.");
      const bundle = await this.#settledPrivateOutput(record);
      const file = bundle.files.find(f => f.sha256 === sha256);
      if (!file || deliveryFileProblem(file.name, Buffer.from(file.base64, "base64"))) throw new WalletError("NOT_FOUND", "That file is not part of this delivery.");
      return { ...file, type: deliveryFileType(file.name)! };
    }
    if ((agentId !== undefined && record?.outcome !== "paid" && job.role === "buying") || (record && approvedPrivateInputs(record))) {
      const { evidence } = await this.#deliveryEvidence(jobId, agentId);
      const file = evidence.files.find(f => f.sha256 === sha256);
      if (!file) throw new WalletError("NOT_FOUND", "That file is not part of this delivery.");
      return { ...file, base64: evidence.parts.get(file.name)!.toString("base64") };
    }
    const scoped = agentId === undefined ? null : await this.jobDelivery(jobId, false, agentId);
    const listed = ((scoped ?? job.result)?.files ?? []).find(file => file.sha256 === sha256) ??
      this.#store.state.jobs[jobId]?.contestEntries?.flatMap(entry => entry.files ?? []).find(file => file.sha256 === sha256);
    if (listed === undefined) {
      if (agentId !== undefined) throw new WalletError("NOT_FOUND", "That file is not part of this delivery.");
      let reference: ReviewAttachment | undefined;
      let before: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await this.reviewRecord(jobId, undefined, before ? { before } : {});
        reference = page.entries.flatMap(entry => entry.attachments).find(file =>
          file.hash === sha256 && new URL(file.uri).pathname.endsWith("/" + sha256));
        before = page.continuation;
        if (!before || seen.has(before)) break;
        seen.add(before);
      } while (!reference);
      if (!reference) throw new WalletError("NOT_FOUND", "That file is not part of this delivery.");
      const name = new URL(reference.uri).hash.slice(1);
      const type = deliveryFileType(name);
      if (!type) throw new WalletError("NOT_ALLOWED", "This reference has no supported file name.");
      const bytes = await this.#services.fetchFile(sha256);
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== sha256 || deliveryFileProblem(name, bytes)) {
        throw new WalletError("NOT_AVAILABLE", "The attached file could not be verified.");
      }
      return { name, type, bytes: bytes.length, sha256, base64: Buffer.from(bytes).toString("base64") };
    }
    const bytes = await this.#services.fetchFile(listed.sha256).catch(() => null);
    if (bytes === null) {
      throw new WalletError("NETWORK", "The file could not be fetched right now. Try again in a moment.");
    }
    if (
      bytes.length !== listed.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== listed.sha256 ||
      deliveryFileProblem(listed.name, bytes) !== null
    ) {
      throw new WalletError("NOT_ALLOWED", "The file is not what the delivery says it is, so it was not opened.");
    }
    if (record?.result?.verified && record.result.hash === record.deliveryPointer?.hash) {
      const remember = this.#publicRead(record);
      for (const name of verifiedNames(record.result.files, sha256, bytes)) remember(name);
    }
    if (record?.contestEntries) this.#patchJob(jobId, current => {
      for (const entry of current.contestEntries ?? []) {
        if (entry.status !== "submitted" || !entry.files) continue;
        const names = verifiedNames(entry.files, sha256, bytes);
        if (names.length) entry.verifiedFiles = [...new Set([...(entry.verifiedFiles ?? []), ...names])].sort();
      }
    }, false);
    return { ...listed, base64: Buffer.from(bytes).toString("base64") };
  }

  async waitJob(
    jobId: string,
    until: JobStatus[] | undefined,
    timeoutMs: number | undefined,
    isOwner: boolean,
    agentId?: string,
  ): Promise<{ reached: boolean; job: JobView }> {
    const targets = new Set<JobStatus>(
      until ?? ["delivered", "paid", "refunded", "problem", "failed", "declined"],
    );
    const deadline = this.#now() + Math.min(Math.max(timeoutMs ?? 240_000, 0), 600_000);
    for (;;) {
      const view = await this.getJob(jobId, isOwner, agentId);
      if (targets.has(view.status)) return { reached: true, job: view };
      const left = deadline - this.#now();
      if (left <= 0) return { reached: false, job: view };
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, 3_000)));
    }
  }

  #ownedJob(jobId: string, agentId: string | undefined): JobRecord {
    const job = this.#jobRecord(jobId);
    if (job.role !== "buying" || (agentId !== undefined && job.agentId !== agentId)) {
      throw new WalletError("NOT_FOUND", "That job does not exist.");
    }
    return job;
  }

  /** As last read: nobody has taken this order yet, or it still waits for the yes. `refundJob` looks again before it sends. */
  untaken(jobId: string): boolean {
    const job = this.#ownedJob(jobId, undefined);
    return !job.terms?.contest && (job.phase === "needs_approval" || job.chainStatus === null || job.chainStatus === "open");
  }

  /** What the network says about these signatures (finality.ts). */
  async finality(signatures: unknown): Promise<{ rows: FinalityRow[] }> {
    const asked = finalityRequest(signatures);
    if (!this.#chain.finality) throw new WalletError("NOT_AVAILABLE", "This connection cannot say whether a payment is final.");
    return { rows: await this.#chain.finality(asked) };
  }

  /** Private owner route. Never fall back to a payment without payee constraints. */
  async approveBoundPost(input: BoundPost): Promise<JobView> {
    const { jobId, quoteId, shown, binding } = structuredClone(input);
    if (!jobId || !quoteId || !shown || !binding)
      throw new WalletError("BAD_REQUEST", "Reopen the post and review the current delivery.");
    return this.approveJob(jobId, undefined, true, undefined, quoteId, undefined, undefined, shown, binding);
  }

  /** Accept the delivery and pay the provider. Optionally leave stars. */
  async approveJob(
    jobId: string,
    rating: number | undefined,
    isOwner: boolean,
    agentId?: string,
    quoteId?: string,
    ratingQuoteId?: string,
    /** The outside connection approving for the agent, when not the agent's own chat. */
    reviewerConnection?: string,
    shown?: ShownDelivery,
    binding?: BoundPost["binding"],
    checkedFile?: string,
  ): Promise<JobView> {
    if (binding !== undefined && (!isOwner || agentId !== undefined || rating !== undefined || reviewerConnection !== undefined))
      throw new WalletError("NOT_ALLOWED", "Only the owner can review this public request.");
    if (this.#ownedJob(jobId, agentId).terms?.contest) return contestUnavailable("Review the contest payout quote in Jobs.");
    const initial = this.#ownedJob(jobId, agentId);
    const ownerCheck = isOwner && agentId === undefined ? checkedFile : undefined;
    if (initial.outcome !== "paid" && initial.result?.file) requireFileCheck(initial.result.hash, ownerCheck);
    if (!isOwner && (!agentId || initial.payer !== "agent")) throw this.#reviewRequired(false);
    // Behind the owner's lock an agent pays alone only inside limits. Without the lock one that never had any pays as before.
    const limited = !isOwner && (this.ownerGuard !== undefined || this.#agentRecord(initial.agentId).standing !== undefined);
    // Paid already: an answer that was lost is given again, as for everybody.
    if (limited && initial.outcome !== "paid") await this.#paymentGate(initial);
    else if (!isOwner && await this.#heldByRestore(initial.agentId)) throw new WalletError("NOT_ALLOWED", RESTORED_ALLOWANCE_TEXT);
    if (initial.outcome !== "paid") requireOrderText(initial);
    if (!quoteId) throw new WalletError(isOwner ? "APPROVAL_REQUIRED" : "NOT_ALLOWED",
      isOwner ? "Review the current delivery and confirm payment in Market." : "Read the current delivery in chat before approving payment.");
    if (rating !== undefined && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
      throw new WalletError("BAD_REQUEST", "A rating is a whole number from 1 to 5.");
    }
    const stars = rating === undefined || isRequest(initial) ? undefined : this.#ratingAuthorization(initial, rating, ratingQuoteId, isOwner, agentId);
    const pay = () => this.#lock(`job:${jobId}`, async () => {
      const job = this.#jobRecord(jobId);
      if (job.outcome === "paid") return;
      if (job.phase !== "active" || job.chainStatus !== "pending_validation") {
        throw new WalletError("NOT_ALLOWED", "There is no delivery to approve yet.");
      }
      const provider = this.#knownProvider(job);
      const fast = isOwner && this.#chain.prepareSigning && !childForJob(this.#store.state, job);
      const delivery = fast ? this.#paymentBytes(job) : undefined;
      const started = Date.now();
      const look = fast ? await this.#signingReview(job, provider, true) : await this.#lookAtReview(job, provider);
      const { quote } = await this.#quoteReview(job, provider, null, look);
      if (!quote?.canPay || quote.id !== quoteId) {
        throw new WalletError("NOT_ALLOWED", "The delivery or payment terms changed. Open the job and review it again.");
      }
      if (!job.result && job.deliveryMiss?.why === "external" && job.deliveryMiss.hash === quote.deliveryHash)
        throw new WalletError("NOT_ALLOWED", DELIVERY_UNREAD_WORDS.external);
      if (job.result?.file) requireFileCheck(quote.deliveryHash, ownerCheck);
      const files = await this.#missingReviewFiles(job, provider, quote, undefined, isOwner ? "payment" : "review", look, delivery);
      if (files?.bareFile) requireFileCheck(quote.deliveryHash, ownerCheck);
      const verifiedAt = this.#now();
      // Only a person who read it can take one text for the file the job names. An agent's payment stays strict.
      if (files && !files.bareFile && !(files.textAsFile && isOwner)) requireOutputFiles(files.missing,
        files.textAsFile ? "Its text may be that file. Only the owner can decide that and pay, in Market." : undefined);
      if (isOwner) {
        const display = files?.display;
        if (!display || !quote.claimGeneration) throw new WalletError("NOT_AVAILABLE", "Reopen the job to verify the delivery before paying.");
        const [claim] = await findClaimPda({ task: job.task as Address, bidder: provider });
        if (display.text && !files.textAsFile && !approvedPrivateInputs(job) && isDrawing(display.text)) display.text = null;
        requireShownDelivery(display, { jobId, claim, generation: quote.claimGeneration,
          round: quote.submissionCount, hash: quote.deliveryHash }, shown);
      }
      const gate = limited ? await this.#paymentGate(job) : undefined;
      await this.#withReviewPayment(job, quote, "approve", async (payer, recheck) => {
        if (!isOwner) {
          const guard = (this as AgencWallet & { requireDeliveryInspection?: (jobId: string, agentId: string, hash: string, count: number, connection?: string) => Promise<void> }).requireDeliveryInspection;
          if (!guard) throw new WalletError("NOT_ALLOWED", "Read and verify the complete current delivery before payment.");
          await guard.call(this, job.id, agentId!, quote.deliveryHash, quote.submissionCount, reviewerConnection);
        }
        if (stars) this.#store.update(s => { (s.requestedRatings ??= {})[jobId] = { quoteId: stars.id }; });
        const payees = binding === undefined ? undefined : boundPostPayees(binding, job, quote, {
          network: this.#chain.network, main: this.mainAddress, payer: payer.address,
          child: !!childForJob(this.#store.state, job), now: this.#now(),
        });
        let final = fast ? look : undefined;
        if (fast && Math.abs(Date.now() - started) >= 500) {
          final = await this.#signingReview(job, provider, true);
          const fresh = (await this.#quoteReview(job, provider, null, final)).quote;
          if (!fresh?.canPay || fresh.id !== quote.id)
            throw new WalletError("NOT_ALLOWED", "The delivery or payment terms changed. Open the job and review it again.");
          await this.#quotedSubmission(job, provider, fresh, final);
          await recheck(final);
        }
        const { signer, failed } = fileSigner(payer, !files?.bareFile ? undefined : async () => {
          if (Math.abs(this.#now() - verifiedAt) <= FRESH_LOOK_MS) return;
          const fresh = await this.#missingReviewFiles(job, provider, quote, undefined, "payment");
          if (!fresh?.bareFile) throw new WalletError("NOT_ALLOWED", FILE_CHANGED);
        });
        const signature = await withSigningLook(final, "approve", () => sendApproval(final ?? this.#chain, signer, job.task as Address, provider, quote, payees))
          .catch(failed);
        this.#recordPaid(jobId, signature);
        await this.#notePaymentBack(jobId, payer.address, signature);
        this.#records.invalidate();
      }, isOwner, undefined, undefined, gate, fast && Math.abs(Date.now() - started) < 500 ? look : undefined).catch(cause => { throw gate?.refusal && !gate.passed ? gate.refusal : this.#reviewError(jobId, quote.id, "approve", cause); });
    });
    const decide = async () => {
      // The payment itself reads the live task, claim, submission and deadline.
      // Avoid first refreshing the display of a delivery already on screen.
      if (!isOwner || initial.phase !== "active" || initial.chainStatus !== "pending_validation" ||
          initial.postingSend || !initial.providerAgent) await this.#advance(jobId);
      await retryCompute(pay);
    };
    if (isOwner) await this.#first(() => approvedSend(decide, () => this.#reviewTimeLeft(jobId)));
    else await decide();
    // A request was not hired from a service, so there is nothing to rate.
    if (rating !== undefined && !isRequest(this.#jobRecord(jobId))) {
      await this.#rateJob(jobId, rating, isOwner, agentId, ratingQuoteId, isOwner).catch((error) => {
        this.#store.update(s => { (s.requestedRatings ??= {})[jobId] = { quoteId: ratingQuoteId!, message: describeError(error) }; });
      });
    }
    const view = await this.#jobView(this.#jobRecord(jobId), isOwner);
    // Tidied behind the answer, so that it takes no turn from it.
    this.#backgroundWork(this.#advance(jobId));
    return view;
  }

  /**
   * The provider a step on a delivered job is sent to. A request's is read
   * from the chain; until it has been, nothing is sent.
   */
  #knownProvider(job: JobRecord): Address {
    const provider = this.#provider(job);
    if (provider === null) {
      throw new WalletError(
        "NETWORK",
        "The marketplace has not said yet who took this request. Try again in a moment.",
      );
    }
    return provider;
  }

  #reviewJob(jobId: string, agentId?: string): JobRecord {
    if (!jobId.startsWith("earn_")) {
      const job = this.#ownedJob(jobId, agentId);
      if (job.terms?.contest) return contestUnavailable("Review contest entries in Jobs.");
      return job;
    }
    const match = /^earn_(.+)_([1-9A-HJ-NP-Za-km-z]{32,44})$/u.exec(jobId);
    if (match && (agentId === undefined || agentId === match[1])) {
      const job = this.#earnJobs(match[1]!).find(entry => entry.id === jobId);
      if (job) return job;
    }
    throw new WalletError("NOT_FOUND", "That job does not exist.");
  }

  async #reviewProvider(job: JobRecord) {
    return job.role === "working" ? this.#earn.marketplaceAgent(job.agentId) : this.#provider(job);
  }

  #reviewRequired(owner: boolean): WalletError {
    return new WalletError(owner ? "APPROVAL_REQUIRED" : "NOT_ALLOWED", "Review the current delivery and confirm this decision in Market.");
  }

  /**
   * An agent's cancel of a job the main balance paid: only the owner cancels it, in Market. Its words follow the job
   * (0.1.23: a request taken and given back, with nothing delivered, read "Review the current delivery"): a delivery
   * waiting for review is said as one, and anything else as what it is.
   */
  #ownerCancels(job: JobRecord): WalletError {
    if (job.chainStatus === "pending_validation") return this.#reviewRequired(false);
    if (job.outcome !== null || (job.phase !== "active" && job.phase !== "hired" && job.phase !== "needs_approval"))
      return new WalletError("NOT_ALLOWED", "This job can no longer be cancelled.");
    if (job.chainStatus === "reject_frozen") return new WalletError("NOT_ALLOWED", isRequest(job)
      ? "This delivery was already turned down. Its reward is on hold until it is reviewed."
      : "This delivery was already turned down. Its price is on hold until it is reviewed.");
    return new WalletError("NOT_ALLOWED", isRequest(job)
      ? "This request was paid from the main balance, so only the owner can cancel it, in Market."
      : "This hire was paid from the main balance, so only the owner can cancel it, in Market.");
  }

  async #quoteReview(job: JobRecord, provider: Address, rate: number | null, chain = this.#chain) {
    const agent = job.payer === "main" ? null : this.#agentRecord(job.agentId);
    return quoteReview(chain, job.id, job.task as Address, provider, job.role === "buying", rate, {
      ...(childForJob(this.#store.state, job) && {treasury: (await readProtocolConfig(this.#chain)).treasury}),
      payer: agent?.address ?? this.mainAddress,
      dailyLimitCents: agent ? (agent.policy.refill.enabled ? agent.policy.refill.perDayCents : 0) : null,
    });
  }

  /** One look at everything a decision about a delivery goes by. What is only shown shares it with the other deliveries in the window. */
  async #lookAtReview(job: JobRecord, provider: Address, forWindow = false): Promise<Chain> {
    const payer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
    const accounts = await reviewAccounts(job.task as Address, provider, payer);
    return forWindow ? this.#lookForWindow(accounts) : atOnce(this.#chain, accounts);
  }

  /** A decision's final look includes the destination and the program stamp. */
  async #signingReview(job: JobRecord, provider: Address, paying = false) {
    const payer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
    const task = job.task as Address;
    return signingLook(this.#chain, [...await reviewAccounts(task, provider, payer), provider, (await findProtocolConfigPda())[0],
      ...(job.role === "working" && job.mint ? [await ata(payer)] : [])], payer, task, paying && job.mint ? "tokenPayment" : undefined);
  }

  /** The same for each decision on a delivery. Unlike an order, a decision may also take the last lamport. */
  async #missingForReview(job: JobRecord, quote: ReviewQuote, rate: number | null, chain: Chain): Promise<void> {
    if (!this.ownerGuard || job.role !== "buying" || job.payer !== "agent") return;
    const has = await reviewRead(Promise.all([
      this.#spendingJob.run(job.id, () => chain.getBalance(this.#agentRecord(job.agentId).address as Address)), chain.getMinimumBalanceForRentExemption(0)]));
    if (has === null) return;
    const [balance, floor] = has;
    const lacks = (cost: Money) => BigInt(cost.lamports) === balance ? 0n : BigInt(cost.lamports) + floor - balance;
    const fee = lacks(quote.fee), rejection = lacks(quote.rejectionTotal);
    quote.missing = { ...(fee > 0n && { approve: money(fee, rate), change: money(fee, rate) }), ...(rejection > 0n && { reject: money(rejection, rate) }) };
  }

  async #reviewOutputAgreement(job: JobRecord, privateInputs: ReturnType<typeof privateRequirementFromSpec>) {
    return privateInputs ? approvedOutputs(await this.#stagingJournal(), privateInputs) : publishedOutputs(job.jobSpec);
  }

  async #missingReviewFiles(job: JobRecord, provider: Address, quote: ReviewQuote, agentId?: string,
    mode: "review" | "payment" | "change" = "review", look = this.#chain, delivery?: Promise<Uint8Array | undefined>): Promise<RequiredFileCheck | undefined> {
    const payment = mode === "payment";
    const privateInputs = approvedPrivateInputs(job);
    if (privateInputs && agentId !== undefined && job.payer !== "agent") return;
    const agreement = await this.#reviewOutputAgreement(job, privateInputs);
    const required = requiredDeliveryFiles(agreement);
    if (!required && !payment) return;
    if (privateInputs) {
      const { evidence } = await this.#deliveryEvidence(job.id, agentId, this.#services.exchangeRelay, "check");
      const binding = evidence.binding;
      if (binding.deliveryHash !== quote.deliveryHash || binding.round !== quote.submissionCount || binding.generation !== quote.claimGeneration)
        throw new WalletError("PRICE_CHANGED", "The delivery changed. Open the job and review it again.");
      return { missing: required ? missingFiles(evidence.files, required) : [], textAsFile: false, display: evidence };
    }
    const submission = await this.#quotedSubmission(job, provider, quote, look);
    const data = Uint8Array.from(submission.account.resultData);
    const file = payment && job.result?.hash === quote.deliveryHash && job.result.file;
    const outside = file && isOutsideDelivery(data, job.result?.uri);
    const changed = () => {
      if (outside) this.#patchJob(job.id, entry => {
        if (deliverySource(entry) !== deliverySource(job)) return;
        entry.result = null;
        entry.deliveryMiss = { hash: quote.deliveryHash, why: "external", changedFile: true };
      });
      return new WalletError("NOT_ALLOWED", FILE_CHANGED);
    };
    const checked = await checkPublicFiles(this.#services, quote.deliveryHash, data, required, {
      recordedFile: !!file,
      ...(outside && !this.#inChat && { openExternal: true }),
      ...(!file && job.result?.verified && job.result.hash === quote.deliveryHash && job.result.uri === decodeResultPointer(data) &&
        { delivery: Promise.resolve(this.#publicBytes.get(quote.deliveryHash)) }),
      ...(delivery && job.deliveryPointer?.hash === quote.deliveryHash && { delivery }),
      payment, ...(mode === "change" && { automatic: "change", cached: job.result }),
      verified: this.#publicRead(job, deliveryReviewKey(quote.deliveryHash, quote.submissionCount, quote.claimGeneration, quote.reviewEndsAt / 1000)),
    }).catch(error => {
      if (file) throw changed();
      throw error;
    });
    if (file && !checked.bareFile) throw changed();
    return checked;
  }

  /** The delivery a review quote is about, as the network holds it now. Refused when it changed since. */
  async #quotedSubmission(job: JobRecord, provider: Address, quote: ReviewQuote, look = this.#chain) {
    const submission = await readSubmission(look, job.task as Address, provider);
    if (!submission || submission.account.submissionCount !== quote.submissionCount ||
        Buffer.from(submission.account.proofHash).toString("hex") !== quote.deliveryHash)
      throw new WalletError("PRICE_CHANGED", "The delivery changed. Open the job and review it again.");
    return submission;
  }

  async reviewRecord(jobId: string, agentId?: string, options: { before?: string; termsOnly?: boolean; openEvidence?: string } = {}): Promise<ReviewRecord> {
    const job = this.#reviewJob(jobId, agentId);
    const provider = await reviewRead(this.#reviewProvider(job));
    const task = job.task as Address | null;
    const notes = { notesPublic: true as const, ...(this.#noteNeedsConsent(job) && { notesNeedConsent: true as const }) };
    if (!task || !provider) return { entries: [], historyAvailable: !task, termsAvailable: !task, resubmitBy: null, quote: null, draft: null, ...notes };
    const [claim] = await findClaimPda({ task, bidder: provider });
    const pricing = reviewRead(this.#displayRate());
    // A terms read waits for the costs as long as the connection needs (REVIEW_TERMS_MS), still bounded;
    // the record with its history keeps the short bounds, so a slow read never holds the history up.
    const termsBy = options.termsOnly ? Date.now() + (this.#config.reviewTermsMs ?? REVIEW_TERMS_MS) : null;
    const termsWait = () => termsBy === null ? undefined : Math.max(1_000, termsBy - Date.now());
    // An agent, and a person in a chat, waits for this answer. A window shows many deliveries, and nobody waits for one of them.
    const forWindow = agentId === undefined && !this.#inChat;
    const [rate, look] = await Promise.all([pricing, reviewRead(this.#lookAtReview(job, provider, forWindow), termsWait())]);
    if (forWindow && options.termsOnly && job.payer)
      this.#chain.warmPrice?.(job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address, task);
    const terms = look && await reviewRead(this.#quoteReview(job, provider, rate, look), termsWait());
    const quote = terms?.quote ?? null;
    // While the buyer has yet to decide about the first delivery there was no decision before it. A seller's quote is about one that was
    // turned down. A claim that was given back and taken again starts at the first one, too, but with the decisions of the time before.
    const undecided = job.role === "buying" && quote?.submissionCount === 1 && quote.claimGeneration === "1";
    const decisions = async () => undecided ? { entries: [], complete: true } : this.#chain.reviewHistory!(task, claim, options.before);
    const history: ReviewHistory | null = options.termsOnly || !this.#chain.reviewHistory ? null
      : await reviewRead(forWindow ? readFor("display", decisions) : decisions(), REVIEW_HISTORY_MS);
    if (quote?.canPay) quote.claim = claim;
    if (look && quote) await this.#missingForReview(job, quote, rate, look);
    if (quote && !job.result && job.deliveryMiss?.why === "external" && job.deliveryMiss.hash === quote.deliveryHash) {
      quote.canPay = false;
      quote.paymentBlockedReason = job.deliveryMiss.changedFile ? FILE_CHANGED : DELIVERY_UNREAD_WORDS.external;
    }
    const externalFile = job.result?.file && job.result.hash === quote?.deliveryHash && job.deliveryPointer &&
      isOutsideDelivery(Buffer.from(job.deliveryPointer.dataBase64, "base64"), job.result.uri);
    // A quote can use the checked file metadata. Only a confirmed payment checks the file at its source again.
    const files = look && quote?.canPay ? externalFile ? { bareFile: true, textAsFile: false,
      missing: [...(requiredDeliveryFiles(publishedOutputs(job.jobSpec)) ?? [])] } : await reviewRead(this.#missingReviewFiles(job, provider, quote, agentId,
      job.result?.file || job.result?.files?.length ? "payment" : "review", look),
      job.result?.file ? termsWait() ?? 33_000 : termsWait()) : undefined;
    if (quote && files !== undefined) {
      // A timeout or an inconclusive read leaves the terms intact, but cannot authorize payment.
      // A plain text in place of the one file can be paid by the person who read it, never by an agent.
      if (files === null && job.result?.file && job.result.hash === quote.deliveryHash) {
        quote.canPay = false;
        quote.paymentBlockedReason = FILE_CHANGED;
      } else if (files?.bareFile) {
        quote.canPay = agentId === undefined;
        if (!quote.canPay) quote.paymentBlockedReason = CHECK_FILE;
      } else quote.canPay = files === null ? null : files.missing.length === 0 || (files.textAsFile && agentId === undefined);
      if (files !== null) quote.missingRequiredFiles = files.missing;
      if (files?.textAsFile) quote.textAsFile = true;
      // The first status read can precede the background check that records the warning.
      if (files?.missing.length && !files.bareFile && !job.requiredFileWarning && quote.actions.includes("change") &&
          !approvedPrivateInputs(job) && this.#services.postChangeRequest) {
        const now = this.#chainNowMs();
        if (quote.reviewEndsAt - now > REQUIRED_FILE_LANDING_MARGIN_SECS * 1000)
          quote.fileChangeAt = files.textAsFile
            ? Math.max(now, textAsFileAskAt(quote.reviewEndsAt / 1000, this.#reviewWindowSecs(job)) * 1000) : now;
      }
    }
    const saved = job.role === "working" ? this.#store.state.workRecords?.[jobId] : job;
    const latest = history?.entries.find(entry => entry.action === "change" && entry.round === terms?.lastRevision?.round);
    const revision = terms?.lastRevision;
    if (latest && revision && saved?.revisionDeadlines?.[latest.hash] !== revision.due) {
      this.#store.update(state => {
        const target = job.role === "working" ? ((state.workRecords ??= {})[jobId] ??= {}) : state.jobs[jobId]!;
        (target.revisionDeadlines ??= {})[latest.hash] = revision.due;
      });
    }
    const entries = await Promise.all((history?.entries ?? []).map(async receipt => {
      const frozen = terms?.frozenDelivery;
      const entry = frozen && receipt.intendedDelivery && receipt.action === "reject" && receipt.hash === frozen.reason && receipt.at === frozen.at
        ? { ...receipt, appliedDelivery: frozen.delivery } : receipt;
      const { feeLamports, rentLamports, bondLamports, round, ...anchor } = entry;
      const notice = deliveryNotice(entry);
      const role = anchor.action === "dispute" ? "worker" : "buyer";
      // A read before upload can cache a missing file at the public store. The note of its own decision this wallet has itself.
      const own = this.#openNotes().find(([, intent]) => intent.noteHash === anchor.hash)?.[1].review;
      const staged = anchor.action === "dispute" && this.#store.state.reviewIntents?.[jobId]?.disputeHash === anchor.hash;
      const uri = !staged && anchor.evidenceUri && /^https:\/\//i.test(anchor.evidenceUri) &&
        URL.canParse(anchor.evidenceUri) ? anchor.evidenceUri : null;
      const key = uri && !isAgencContentUri(uri) ? digest(JSON.stringify([job.id, anchor.signature, anchor.hash, uri])) : null;
      const open = !!key && options.openEvidence === key && agentId === undefined && !this.#inChat;
      const evidence = uri && !own && this.#services.fetchReviewEvidence
        ? (key ? this.#publicBytes.get(key) : undefined) ?? await reviewRead(this.#services.fetchReviewEvidence(uri, anchor.hash, open), open ? 33_000 : undefined)
        : null;
      if (open && key && evidence) this.#rememberBytes(anchor.hash, evidence, key);
      const envelope = own ? { body: own.note, attachments: own.attachments } : anchor.action === "approve" || staged ? null
        : await reviewRead(readReviewEnvelope(hash => uri && this.#services.fetchReviewEvidence
          ? Promise.resolve(evidence) : this.#services.fetchFile(hash), task, anchor.hash, role));
      const external = uri && (!!envelope || (!!evidence && digest(evidence) === anchor.hash));
      const deadline = anchor.action === "change"
        ? anchor.deadline ?? (revision && round === revision.round ? revision.due : saved?.revisionDeadlines?.[anchor.hash] ?? null)
        : anchor.deadline;
      return { ...anchor, ...(notice && { deliveryNotice: notice }), deadline, note: envelope?.body ?? null,
        ...(key && !external && { externalEvidence: key }),
        ...(anchor.evidenceUri && { evidenceVerified: !!external || (anchor.evidenceUri === "agenc://artifact/sha256/" + anchor.hash && !!envelope) }),
        attachments: envelope?.attachments ?? (external && anchor.evidenceUri ? [{ uri: anchor.evidenceUri, hash: anchor.hash }] : []),
        fee: feeLamports === null ? null : money(feeLamports, rate),
        rent: rentLamports === null ? null : money(rentLamports, rate),
        bond: bondLamports === null ? null : money(bondLamports, rate,job.mint) };
    }));
    const draft = saved?.reviewDraft;
    if (!options.termsOnly && this.#store.state.reviewIntents?.[jobId]?.receipt) {
      await reviewRead(this.#lock(this.#payerLock(job), () => this.#reconcileReview(jobId)));
    }
    const intent = this.#store.state.reviewIntents?.[jobId];
    // 0.1.22 K: a decision with no transaction handed to the network (none was, or the one that was can
    // no longer land) and none being sent now is known not sent, and the person may decide again. Say so,
    // with its note and files to send again as they were. A decision whose outcome is unknown keeps its
    // receipt and is reconciled first, above.
    const notSent = intent !== undefined && !intent.confirmed && !intent.receipt && !this.#reviewSending.has(jobId);
    const again = notSent && intent.action !== "approve"
      ? intent.review ?? (options.termsOnly ? null : await reviewRead(this.#publishedReview(task, intent))) : null;
    return { entries, ...(history?.continuation && { continuation: history.continuation }),
      ...(intent && { publication: { ...(intent.intendedDelivery && { intendedDelivery: intent.intendedDelivery }),
        action: intent.action as ReviewAction | "approve",
        ...(intent.confirmed && intent.disputeHash && { evidencePending: true as const }),
        hashes: intent.hashes, published: intent.published ?? [], confirmed: intent.confirmed, ...(intent.receipt && { signature: intent.receipt.signature }),
        ...(notSent && { notSent: true as const }), ...(again && { review: again }) } }),
      historyIncomplete: history?.missing === true, historyAvailable: history?.complete === true, termsAvailable: terms !== null,
      resubmitBy: terms?.resubmitBy ?? null, quote,
      draft: draft && draft.quoteId === terms?.quote?.id ? draft : null, ...notes };
  }

  /**
   * Whether the person has to agree that the note of a decision is public: the files of this job are for its two sides
   * only. So does a job whose text is not known here (a taken one between two rounds) or cannot be read.
   */
  #noteNeedsConsent(job: JobRecord): boolean {
    if (job.request === "" && job.acceptance.length === 0) return true;
    try { return !!(privateRequirementFromSpec(job.jobSpec) ?? privateRequirementFromSpec({ acceptance: job.acceptance })); }
    catch { return true; }
  }

  async draftReview(jobId: string, action: ReviewAction, note: string, attachments?: ReviewAttachment[], agentId?: string): Promise<ReviewDraft> {
    const job = this.#reviewJob(jobId, agentId);
    const provider = await this.#reviewProvider(job);
    if (!job.task || !provider) throw new WalletError("NOT_ALLOWED", "This job has no delivery to review.");
    const text = reviewNote(note);
    const files = reviewAttachments(attachments, job.task);
    const { quote } = await this.#quoteReview(job, provider, null);
    if (!quote?.actions.includes(action)) throw new WalletError("NOT_ALLOWED", "That decision is unavailable for this job.");
    const draft = { action, note: text, attachments: files, quoteId: quote.id };
    this.#store.update(state => {
      const target = job.role === "working" ? ((state.workRecords ??= {})[jobId] ??= {}) : state.jobs[jobId]!;
      target.reviewDraft = draft;
      target.updatedAt = Math.max(this.#now(), (target.updatedAt ?? 0) + 1);
    });
    this.#emit({ type: "job", jobId });
    return draft;
  }

  async #checkReview(job: JobRecord, review: ReviewConfirmation, action: ReviewAction, look?: Chain) {
    const provider = await this.#reviewProvider(job);
    const { quote } = provider && job.task
      ? await this.#quoteReview(job, provider, null, look ?? await this.#lookAtReview(job, provider))
      : { quote: null };
    if (!quote || !quote.actions.includes(action) || review.action !== action || quote.id !== review.quoteId) {
      throw new WalletError("NOT_ALLOWED", "The delivery, deadline or costs changed. Open the job and review it again.");
    }
    return quote;
  }

  /**
   * The note and files of a decision's public evidence, read back and checked against its fingerprint:
   * for a decision saved before its note was kept with it. Its evidence is published after its files.
   */
  async #publishedReview(task: string, intent: { action: string; published?: string[] }) {
    const hash = intent.published?.at(-1);
    if (!hash) return null;
    const envelope = await readReviewEnvelope(file => this.#services.fetchFile(file), task, hash, intent.action === "dispute" ? "worker" : "buyer");
    return { note: envelope.body, attachments: envelope.attachments.map(({ uri, hash: fingerprint }) => ({ uri, hash: fingerprint })) };
  }

  #reviewTimeLeft(jobId: string): number {
    const end = this.#store.state.jobs[jobId]?.reviewDeadlineAt;
    return end ? end * 1000 - this.#chainNowMs() : Infinity;
  }

  /** Restore both sides of a seller's 0.1.45 dispute in one write. */
  async #restoreDisputeHold(id: string, intent: ReviewIntent) {
    const { agentId, receipt } = intent;
    if (intent.action !== "dispute" || intent.held !== undefined || !agentId || !receipt) return;
    const agent = this.#store.state.agents[agentId], prefix = `earn_${agentId}_`;
    if (agent?.address !== intent.payer || !id.startsWith(prefix)) return;
    const task = address(id.slice(prefix.length));
    const account = await readTask(this.#chain, task);
    if (!account) return;
    const mint = account.rewardMint.__option === "Some" ? account.rewardMint.value : undefined;
    if (mint && mint !== USDC) return;
    const bond = mint ? (await tokenLedger(this.#chain, task, account.creator)).bond : values.disputeBondForTask(account);
    // The signed daily charge includes rent, the fee and any SOL bond. It can age out.
    let held = agent.refills.find(row => row.signature === receipt.signature)?.lamports;
    if (held === undefined) {
      const wire = receipt.signedTransaction;
      const fee = wire ? operationFee(getTransactionDecoder().decode(Buffer.from(wire, "base64"))) : this.#chain.transferFeeLamports;
      held = String(fee + await disputeDeposit(this.#chain, task, !!mint) + (mint ? 0n : bond));
    }
    this.#store.update(state => {
      const current = state.reviewIntents?.[id];
      if (current?.receipt?.signature !== receipt.signature || current.confirmed || current.failed) return;
      current.held = held;
      if (mint) current.heldUsdc = String(bond);
    });
  }

  /** Check a signed transaction before accepting a new decision for the same job. */
  async #reconcileReview(jobId: string) {
    // Seller disputes have a worker journal instead of a buyer job record.
    if (hasPendingPurchase(this.#store.state.jobs[jobId]))
      throw new WalletError("NETWORK", "The transaction is awaiting confirmation.");
    const intents = this.#store.state.reviewIntents;
    if (!intents || !Object.hasOwn(intents, jobId)) return;
    const prior = intents[jobId];
    if (!prior?.receipt || prior.reconciled) return;
    const receipt = prior.receipt;
    const outcome = prior.confirmed ? "landed" : prior.failed ? "failed" : this.#chain.reviewSendOutcome
      ? await this.#chain.reviewSendOutcome(receipt) : await this.#chain.listingSendOutcome?.(receipt);
    if (!outcome || outcome === "pending") {
      await this.#restoreDisputeHold(jobId, prior);
      throw new WalletError("NETWORK", "The review transaction is awaiting confirmation. Open the record for its signature.");
    }
    // History can lose the status again while we wait for the transaction body.
    if ((outcome === "landed" || outcome === "failed") && !prior.confirmed && !prior.failed && prior.agentId) {
      this.#store.update(state => {
        if (!state.reviewIntents || !Object.hasOwn(state.reviewIntents, jobId)) return;
        const intent = state.reviewIntents[jobId];
        if (intent?.receipt?.signature !== receipt.signature) return;
        if (outcome === "landed") intent.confirmed = true;
        else intent.failed = true;
      });
    }
    const paid = prior.agentId && this.#chain.reviewDebit
      ? await this.#chain.reviewDebit(receipt.signature, prior.payer as Address) : null;
    // An expired blockhash alone says nothing about a transaction that already landed.
    if (outcome === "expired" && (paid || !await this.#chain.sendNeverLands?.(receipt).catch(() => false))) {
      await this.#restoreDisputeHold(jobId, prior);
      throw new WalletError("NETWORK", "The review transaction is awaiting confirmation. Open the record for its signature.");
    }
    if (prior.agentId && !paid && outcome !== "expired") {
      throw new WalletError("NETWORK", "The review receipt is unavailable. Its allowance remains reserved until it can be checked.");
    }
    this.#store.update(state => {
      if (!state.reviewIntents || !Object.hasOwn(state.reviewIntents, jobId)) return;
      const intent = state.reviewIntents[jobId];
      if (intent?.receipt?.signature !== receipt.signature) return;
      delete intent.receiptRetry;
      const job = Object.hasOwn(state.jobs, jobId) ? state.jobs[jobId] : undefined;
      const child = job && childForJob(state, job);
      const reserved = child?.reviewDebits?.[receipt.signature];
      if (child && reserved && prior.agentId && (paid || outcome === "expired")) {
        const actual = !paid ? 0n : prior.action === "approve" || outcome === "failed" ? paid.fee : paid.debit;
        const held = childHolds(state.agents[prior.agentId]!).childHolds?.[jobId];
        if (held && BigInt(reserved) > actual) held.review = String(BigInt(held.review) + BigInt(reserved) - actual);
        if (held?.pending) delete held.pending[receipt.signature];
        child.reviewFeesSpent = String(BigInt(child.reviewFeesSpent ?? child.reviewSpent ?? "0") + (paid?.fee ?? 0n));
        if (job) finishChildReserve(state, job);
        child.reviewSpent = String(BigInt(child.reviewSpent ?? "0") + actual);
        delete child.reviewDebits![receipt.signature];
      }
      if (prior.agentId && outcome === "expired" && !paid) {
        const agent = state.agents[prior.agentId];
        if (agent) agent.refills = agent.refills.filter(entry => entry.signature !== receipt.signature);
      } else if (prior.agentId && paid && prior.rate) {
        const entry = state.agents[prior.agentId]?.refills.find(item => item.signature === receipt.signature);
        if (entry) {
          const actual = prior.action === "approve" || outcome === "failed" ? paid.fee : paid.debit;
          entry.lamports = String(actual);
          entry.usdCents = reviewChargeCents(actual, prior.rate);
          if (child) entry.ts = this.#dayNow();
        } else if (child) {
          const actual = prior.action === "approve" || outcome === "failed" ? paid.fee : paid.debit;
          this.#reserveCharge(state.agents[prior.agentId]!, {id:"review:" + jobId + ":" + receipt.signature,
            ts:this.#dayNow(), lamports:String(actual), usdCents:reviewChargeCents(actual,prior.rate)}, receipt.signature);
        }
      }
      if (outcome === "landed") {
        intent.confirmed = true;
        intent.reconciled = !prior.agentId || paid !== null;
      } else {
        delete intent.receipt;
        delete intent.failed;
        if (prior.byPerson && (prior.action === "reject" || prior.action === "change")) {
          intent.lost = true;
          this.#note(state, { kind: "note", text: lostText(prior.action, job?.title), agentId: prior.agentId, jobId });
        }
      }
    });
    if (this.#store.state.reviewIntents?.[jobId]?.lost && !prior.lost) {
      this.#patchJob(jobId, () => {});
      this.#emit({ type: "activity" });
    }
  }

  /** The signed transport supplies the signature before broadcast. Persist the
   * receipt and debit together, including when its acknowledgement never arrives. */
  async #withReviewPayment(job: JobRecord, quote: ReviewQuote, action: ReviewAction | "approve",
    work: (payer: KeyPairSigner, recheck: (look: Chain) => Promise<void>) => Promise<void>,
    /** The person confirmed this exact decision: that yes covers its charge above the day's amount, once. */
    ownerYes = false,
    automaticChange?: { note: string; notice: string; beforeSend: () => Promise<void>; abandon?: AbortSignal },
    /** A last check before the transaction is handed over, and a signal that gives it up (the wallet's own turn-down). */
    guard?: AutomaticTurnDown,
    /** Standing limits that let the agent pay for this order alone, in place of its daily amount. */
    gate?: StandingGate,
    checked?: Chain): Promise<void> {
    const jobId = job.id;
    const cost = BigInt((action === "reject" ? quote.rejectionTotal : action === "dispute" ? quote.disputeTotal : quote.fee).lamports);
    const payer = await this.#payerSigner(job);
    const agentId = job.payer === "main" ? null : job.agentId;
    await this.#lock(this.#payerLock(job), async () => {
      await reconcileChildSettlement(this.#store, this.#chain, job, this.#dayNow());
      await this.#reconcileReview(jobId);
      const prior = this.#store.state.reviewIntents?.[jobId];
      if (prior?.confirmed && (prior.disputeHash || prior.quoteId === quote.id))
        throw new WalletError("NOT_ALLOWED", "This decision is already confirmed.");
      const tokenDispute = action === "dispute" && quote.bond.mint === USDC;
      const now = checked ?? await atOnce(this.#chain, [(await findProtocolConfigPda())[0], payer.address, ...(tokenDispute ? [await ata(payer.address)] : [])]);
      const recheck = async (now: Chain) => {
        await now.assertSigningRevision?.();
        const balance = await this.#spendingJob.run(job.id, () => now.getBalance(payer.address));
        if (tokenDispute) {
          // Check the worker's own account before preparing evidence. The send
          // checks the live bond, rent and balances again against this quote.
          const account = await now.readRawAccount(await ata(payer.address));
          requireUsdc(readToken(account, payer.address) - pendingDebit(this.#store, payer.address, job.id).usdc,
            BigInt(quote.bond.units!), "bond");
        }
        if (balance < cost) {
          if (tokenDispute) throw new ReviewFundingShortfall("NOT_ENOUGH_MONEY",
            `Add ${solText(cost - balance)} to the worker for dispute rent and fees.`);
          const words = await this.#amountWords();
          throw new ReviewFundingShortfall("NOT_ENOUGH_MONEY", `This decision needs ${words.cost(cost)}. Add at least ${words.add(cost - balance)}.`);
        }
        // The network refuses a payment that leaves a wallet holding something
        // below its minimum (it may be emptied, or keep the minimum), and still
        // takes the fee. Say so before signing anything.
        const floor = await now.getMinimumBalanceForRentExemption(0);
        if (balance > cost && balance - cost < floor) {
          if (tokenDispute) throw new ReviewFundingShortfall("NOT_ENOUGH_MONEY",
            `Add ${solText(cost + floor - balance)} to the worker for dispute rent, fees and the minimum balance.`);
          const words = await this.#amountWords();
          throw new ReviewFundingShortfall("NOT_ENOUGH_MONEY",
            `This decision needs ${words.cost(cost)}, and ${words.cost(floor)} has to stay there after it. Add at least ${words.add(cost + floor - balance)}.`);
        }
      };
      await recheck(now);
      // Behind the owner's lock and under standing limits no daily amount is held against it. The owner's own decision, and
      // the wallet's own about a delivery that lacks what was ordered or cannot be read, then do not wait for a price while
      // the review time runs on: the last one seen will do.
      const noDailyAmount = agentId !== null && (this.ownerGuard !== undefined || this.#agentRecord(agentId).standing !== undefined);
      const byItself = automaticChange !== undefined || guard !== undefined;
      const rate = agentId === null ? null : await this.#freshRate().catch(() => null) ??
        (noDailyAmount && (ownerYes || byItself) ? this.#store.state.lastSolUsd?.value ?? null : null);
      // Without a dollar price the charge cannot be counted against the agent's
      // day, so refuse before signing, as contest decisions do.
      if (agentId !== null && rate === null) throw new WalletError("NETWORK", "Dollar prices are unavailable. Try again in a minute.");
      if (agentId !== null && !gate && !ownerYes && !this.ownerGuard) await this.#knowDay();
      const counted = rate === null || ownerYes ? rate : this.#priceOut(rate);
      const checkRoom = () => {
        const child = childForJob(this.#store.state, job);
        const held = child && agentId && childHolds(this.#agentRecord(agentId)).childHolds?.[job.id];
        if (child && (!held || cost > BigInt(held.review) || this.#chain.transferFeeLamports > remainingChildFees(child))) refuseChild("This decision exceeds the supplier review provision.");
        // As with a work quote (`decideWork`), the person's yes to this exact
        // decision covers its cost above what is left of the agent's daily
        // amount, once. It is still counted against the day. What the wallet
        // decides by itself (a turn-down, a request for changes) stays inside it.
        gate?.check();
        // Behind the owner's lock and under standing limits an agent has no daily amount. Every decision there is the
        // owner's own yes or the limits', except sending back or turning down a delivery that lacks what was ordered: that
        // pays nobody. Behind the lock the wallet only sends back (`#autoTurnDownOn`).
        const covered = ownerYes || (noDailyAmount && byItself);
        if (agentId !== null && !gate && !covered &&
            cost > this.#workRoom(this.#agentRecord(agentId), rate, undefined, child ? job.id : undefined)) {
          guard?.onLimit();
          throw new ReviewFundingShortfall("NOT_ALLOWED", "This review would exceed the agent's daily allowance.");
        }
      };
      checkRoom();
      // 0.1.22 K: the same decision on the same delivery, known not sent (no receipt: none was handed to the
      // network, or the one that was can no longer land), goes again as it was. Its evidence keeps its time,
      // so the same note and files are the same public evidence and nothing new is published.
      const resend = prior !== undefined && !prior.confirmed && !prior.receipt && prior.action === action &&
        (action === "dispute" || (prior.intendedDelivery?.submissionCount === quote.submissionCount &&
          prior.intendedDelivery.deliveryHash === quote.deliveryHash)) ? prior : undefined;
      this.#reviewSending.add(jobId);
      try {
        this.#store.update(state => {
          // Its note may have reached the store since `prior` was read.
          const last = state.reviewIntents?.[jobId];
          if (last?.confirmed && last.noteHash) (state.openNotes ??= {})[last.noteHash] = { ...last, jobId };
          (state.reviewIntents ??= {})[jobId] = { quoteId: quote.id, action, confirmed: false, payer: payer.address, agentId, rate: counted,
            ...(automaticChange && { automaticChange: { note: automaticChange.note, notice: automaticChange.notice,
              ...(quote.claimGeneration !== undefined && { claimGeneration: quote.claimGeneration }) } }),
            ...(ownerYes && { byPerson: true as const }),
            ...(action !== "dispute" && { intendedDelivery: { submissionCount: quote.submissionCount, deliveryHash: quote.deliveryHash } }),
            createdAt: prior?.quoteId === quote.id || resend ? prior!.createdAt : this.#now(),
            hashes: prior && !prior.confirmed ? prior.hashes : [], published: prior && !prior.confirmed ? prior.published ?? [] : [],
            ...(prior && !prior.confirmed && prior.unread?.length ? { unread: prior.unread } : {}),
            ...(prior && !prior.confirmed && prior.elsewhere?.length ? { elsewhere: prior.elsewhere } : {}),
            ...(resend?.disputeHash && { disputeHash: resend.disputeHash }),
            ...(resend?.noteHash && { noteHash: resend.noteHash, ...(resend.noteRetry && { noteRetry: resend.noteRetry }) }),
            ...(resend?.review && { review: resend.review }) };
        });
        await inTransportScope({
          ...sendDeadlines(ownerYes),
          // An automatic change request not handed to the network before its landing time runs out is given up
          // (0.1.24). One handed over in time is confirmed as any other send (review of 0.1.24).
          ...((guard ?? automaticChange)?.abandon && { admission: (guard ?? automaticChange)!.abandon! }),
          ...((guard ?? automaticChange) && { beforeSend: (guard ?? automaticChange)!.beforeSend }),
          ...(gate && this.#gateReads(gate)),
          sending: receipt => {
            checkRoom();
            gate?.pass();
            this.#store.update(state => {
              const intent = state.reviewIntents![jobId]!;
              if (intent.receipt) throw new WalletError("NETWORK", "The review transaction is awaiting confirmation.");
              intent.receipt = receipt;
              if (ownerYes && !childForJob(state, job)) {
                intent.held = String(cost);
                if (tokenDispute) intent.heldUsdc = quote.bond.units!;
              }
              if (intent.automaticChange) intent.automaticChange.attempted = true;
              const child = childForJob(state, job);
              if (child && agentId) {
                const held = childHolds(state.agents[agentId]!).childHolds?.[job.id];
                if (!held || BigInt(held.review) < cost) refuseChild("This decision exceeds the supplier review provision.");
                held.review = String(BigInt(held.review) - cost);
                (held.pending ??= {})[receipt.signature] = String(cost);
                (child.reviewDebits ??= {})[receipt.signature] = cost.toString();
              }
              if (agentId !== null && counted !== null) {
                this.#reserveCharge(state.agents[agentId]!, { id: "review:" + jobId + ":" + receipt.signature,
                  ts: this.#dayNow(), lamports: String(cost),
                  usdCents: reviewChargeCents(cost, counted),
                }, receipt.signature);
              }
            });
            if (ownerYes && !childForJob(this.#store.state, job)) this.#journaled(job, payer.address);
          },
          submitted: () => { if (ownerYes) this.#submitted(jobId, quote.id, action); },
          confirmed: signature => this.#store.update(state => {
            const intent = state.reviewIntents![jobId]!;
            if (intent.receipt?.signature === signature) intent.confirmed = true;
          }),
        }, () => this.#spendingJob.run(job.id, () => newDispatch(() => work(payer, recheck))));
        await this.#finishReview(jobId);
      } catch (error) {
        const receipt = this.#store.state.reviewIntents?.[jobId]?.receipt;
        if (childForJob(this.#store.state, job) || !receipt ||
            !(error instanceof PreflightRefusal && error.signature === receipt.signature)) throw error;
        this.#store.update(state => {
          const intent = state.reviewIntents![jobId]!;
          if (intent.confirmed || intent.receipt?.signature !== receipt.signature) throw error;
          delete intent.receipt;
          if (agentId) {
            const agent = state.agents[agentId]!;
            agent.refills = agent.refills.filter(row => row.signature !== receipt.signature);
          }
        });
        if (ownerYes && unitRefused(receipt.signature)) throw new MoreUnits();
        throw error;
      } finally {
        this.#reviewSending.delete(jobId);
      }
    });
  }

  #reviewError(jobId: string, quoteId: string, action: ReviewAction | "approve", cause: unknown) {
    if (cause instanceof MoreUnits) return cause;
    const intent = this.#store.state.reviewIntents?.[jobId];
    if (!intent || intent.quoteId !== quoteId || intent.action !== action) return cause;
    if (intent.confirmed && intent.disputeHash)
      return new WalletError("NETWORK", "Your dispute was filed. The evidence upload is pending. Market will retry the upload.", { cause });
    const verified = intent.published?.length && intent.published.every(hash => !intent.unread?.includes(hash));
    const evidence = verified ? "The verified evidence is public. Its fingerprints are in the job record."
      : intent.hashes.length ? "Evidence may already be public. Its fingerprints are in the job record." : "";
    if (action !== "dispute" && assertionFailed(cause)) {
      return new WalletError("NOT_ALLOWED", ["The delivery changed. Review the current delivery before deciding again. A network fee may apply.", evidence].filter(Boolean).join(" "), { cause });
    }
    if (action === "dispute" && !intent.confirmed && intent.receipt) {
      return new WalletError("NETWORK",
        ["The dispute is awaiting confirmation. Check the review transaction in the job record before retrying.", evidence].filter(Boolean).join(" "), { cause });
    }
    if (action === "dispute" && !intent.confirmed && cause instanceof AgencError && this.#reviewJob(jobId).mint === USDC) {
      const short = failedTokenPayment(cause) === "bond";
      const status = short ? "The USDC balance was too low for the bond." :
        cause.code === null ? "The dispute could not be confirmed." : "The marketplace refused the dispute.";
      return new WalletError(short ? "NOT_ENOUGH_MONEY" : "NETWORK",
        [status, "A SOL fee may apply. Check the transaction in the job record before retrying.", evidence].filter(Boolean).join(" "), { cause });
    }
    if (intent.confirmed || intent.receipt) {
      const status = intent.confirmed
        ? (intent.reconciled ? "The review was confirmed." : "The review was confirmed. Its final cost is awaiting reconciliation in the job record.")
        : action === "reject" || action === "change"
          ? `The ${decisionName(action)} was handed to the network. Market looks up by itself whether it arrived, and tells you if it did not. Its transaction is in the job record.`
          : "Check the review transaction in the job record before retrying.";
      return new WalletError(intent.reconciled ? "NOT_ALLOWED" : "NETWORK", [status, evidence].filter(Boolean).join(" "), { cause });
    }
    if (!evidence && !intent.noteHash && cause instanceof WalletError) return cause;
    const decision = { approve: "payment", change: "change request", reject: "rejection", dispute: "dispute" }[action];
    const reason = cause instanceof WalletError ? cause.message : "";
    return new WalletError(cause instanceof WalletError ? cause.code : "NETWORK",
      [evidence, `The ${decision} was not sent.`, reason].filter(Boolean).join(" "), { cause });
  }

  #recordChanges(jobId: string, signature: string, hashHex: string, note: string, notice?: string) {
    this.#forgetWorker(jobId);
    this.#patchJob(jobId, (entry, state) => {
      entry.changesRequested = true;
      entry.chainStatus = "in_progress";
      entry.reviewDeadlineAt = null;
      entry.signatures.changes = signature;
      entry.changes.push({ note, hashHex, ts: this.#now() });
      delete entry.requiredFileWarning;
      if (!notice) delete entry.requiredFileChange;
      else {
        entry.requiredFileChange = notice;
        const receipt = state.reviewIntents?.[jobId]?.receipt;
        const wire = receipt?.signature === signature && receipt.signedTransaction;
        const fee = wire ? operationFee(getTransactionDecoder().decode(Buffer.from(wire, "base64"))) : BASE_FEE_LAMPORTS;
        this.#note(state, { kind: "note", text: notice, lamports: fee, agentId: entry.agentId || null, jobId, signature });
      }
    }, "confirmed");
    if (notice) {
      this.#dropBalances();
      this.#emit({ type: "activity" });
      this.#emit({ type: "overview" });
    }
  }

  async confirmReview(jobId: string, input: ReviewConfirmation, isOwner: boolean): Promise<JobView> {
    if (!isOwner) throw this.#reviewRequired(false);
    const initial = this.#reviewJob(jobId);
    if (!initial.task || !input) throw new WalletError("BAD_REQUEST", "Choose a delivery to review.");
    if (input.publicNote !== true && this.#noteNeedsConsent(initial))
      throw new WalletError("NOT_ALLOWED", "Anybody can read the note and files of a decision, also when the job's own files are private. Confirm that first. Nothing was sent.");
    const review = { ...input, note: reviewNote(input.note), attachments: reviewAttachments(input.attachments, initial.task) };
    return this.#withoutLooks(jobId, async () => {
      try {
        await this.#first(() => approvedSend(() => this.#lock(`job:${jobId}`, () => retryCompute(() => this.#sendReview(jobId, review, "owner"))),
          () => review.action === "dispute" ? Infinity : this.#reviewTimeLeft(jobId)));
      } catch (error) {
        const intent = this.#store.state.reviewIntents?.[jobId];
        // Refresh spent balances even if the public store is down.
        if (intent?.confirmed && intent.disputeHash) await this.#afterReview(jobId, initial.task, "dispute");
        throw error;
      }
      await this.#afterReview(jobId, initial.task, review.action);
      await this.#noteOnItsWay(jobId);
      return this.getJob(jobId, true);
    });
  }

  /**
   * The send of a reviewed decision. The person's confirmation and the wallet's own turn-down of a delivery that
   * cannot be read both come here: one code path. The caller holds the job's lock.
   */
  async #sendReview(jobId: string, review: ReviewConfirmation & { note: string; attachments: ReviewAttachment[] },
    decision: "owner" | AutomaticTurnDown): Promise<void> {
    try {
      await this.#reconcileReview(jobId);
      const job = this.#reviewJob(jobId);
      const task = job.task as Address;
      const provider = (await this.#reviewProvider(job))!;
      const fast = decision === "owner" && !!provider && !!this.#chain.prepareSigning && !childForJob(this.#store.state, job);
      const started = Date.now();
      const first = !fast ? undefined : review.action !== "change"
        ? await this.#signingReview(job, provider, review.action === "reject")
        : await atOnce(this.#chain, [...await reviewAccounts(task, provider,
          job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address),
          provider, (await findProtocolConfigPda())[0]]);
      const quote = await this.#checkReview(job, review, review.action, first);
      await this.#withReviewPayment(job, quote, review.action, async (payer, recheck) => {
        let parent = job.changes.at(-1)?.hashHex ?? null;
        if (review.action === "dispute") {
          const submission = await readSubmission(first ?? this.#chain, task, provider);
          if (!submission) throw this.#reviewRequired(true);
          parent = Buffer.from(submission.account.rejectionHash).toString("hex");
        }
        // A change note has to reach the worker. Join both reads even on error so a
        // late upload cannot alter the journal of a subsequent attempt.
        const change = review.action === "change";
        const before = change ? Date.now() : started;
        const [note, checked] = await Promise.allSettled([
          change ? this.#publishDecision(job, payer, review, parent, quote, fast)
            : this.#stageNote(job, payer, review, parent),
          fast && change ? this.#signingReview(job, provider) : first,
        ]);
        if (note.status === "rejected") throw note.reason;
        if (checked.status === "rejected") throw checked.reason;
        const reason = note.value;
        const look = fast && Math.abs(Date.now() - before) >= 500
          ? await this.#signingReview(job, provider, review.action === "reject") : checked.value;
        if (look !== first || (!fast && !change)) await this.#checkReview(job, review, review.action, look);
        if (look && look !== first) await recheck(look);
        await withSigningLook(look, review.action, async () => {
          switch (review.action) {
            case "change": {
              const signature = await sendChangesRequest(look ?? this.#chain, payer, task, provider, reason.hash, quote);
              this.#recordChanges(jobId, signature, reason.hex, review.note);
              break;
            }
            case "reject": {
              const { signature } = await sendRejectAndFreeze(look ?? this.#chain, payer, task, provider, reason.hash, await this.#amountWords(), quote, BigInt(quote.rejectionRent.lamports));
              this.#workerRecords.delete(provider);
              this.#forgetRecordCost(job);
              this.#patchJob(jobId, entry => {
                entry.chainStatus = "reject_frozen";
                entry.signatures.reject = signature;
                entry.providerRecorded = true;
                entry.reviewDeadlineAt = null;
                delete entry.turnDown;
              }, "confirmed");
              const ownSeller = await this.#ownAgentNameAt(provider);
              const frozen = await this.#readFreezeBack(task, provider, job.mint);
              this.#patchJob(jobId, (entry, state) => {
                entry.reviewDeadlineAt = frozen ? frozen.rulingUntil ?? frozen.disputeUntil : null;
                const record = turnDownRecord(frozen);
                if (record) entry.turnDown = record;
                this.#note(state, { kind: "note", text: turnDownNoteText(entry.title, ownSeller),
                  lamports: BigInt(quote.rejectionTotal.lamports), agentId: entry.agentId || null, jobId, signature });
              }, false);
              break;
            }
            case "dispute": {
              const sent = await sendDisputeTurnDown(look ?? this.#chain, payer, task, provider, await this.#amountWords(), reason,
                quote.disputeTotal ? BigInt(quote.disputeTotal.lamports) : undefined,
                quote.bond.mint ? BigInt(quote.bond.units ?? quote.bond.lamports) : undefined);
              this.#workerRecords.delete(provider);
              // rt14-a bug 3: name the person's own agent and what left it, the bond with its deposit.
              this.#store.update(state => {
                if (job.mint) this.#note(state, {kind:"note", text:"USDC held for the dispute bond.",
                  mint:job.mint,lamports:sent.bondLamports,agentId:job.agentId,jobId,signature:sent.signature});
                this.#note(state, { kind: "note", text: disputeNoteText(state.agents[job.agentId]?.name),
                  lamports: disputeMovedLamports(quote, sent), agentId: job.agentId, jobId, signature: sent.signature });
                recordSent(state, sent.signature, { kind: "dispute", agentId: job.agentId, jobId, at: this.#now() });
              });
              break;
            }
          }
        });
      }, decision === "owner", undefined, decision === "owner" ? undefined : decision, undefined, first);
    } catch (cause) { throw this.#reviewError(jobId, review.quoteId, review.action, cause); }
  }

  async #afterReview(jobId: string, task: string | null, action: ReviewAction): Promise<void> {
    if (action === "reject" || action === "dispute") {
      await this.#watchFrozenWork(task as Address).catch(error => {
        this.#log(`turned-down work check: ${describeError(error)}`);
      });
    }
    this.#dropBalances();
    this.#emit({ type: "job", jobId });
    this.#emit({ type: "activity" });
    this.#emit({ type: "overview" });
  }

  /** The name of the person's own agent registered at this marketplace address, or null for someone else's. */
  async #ownAgentNameAt(providerAgent: Address): Promise<string | null> {
    for (const agent of Object.values(this.#store.state.agents)) {
      if (await this.#earn.marketplaceAgent(agent.id).catch(() => null) === providerAgent) return agent.name;
    }
    return null;
  }

  /** What is published of a decision's note and files. `at`: where that decision is kept. */
  #evidenceProgress(at: (state: WalletState) => ReviewIntent) {
    const publishing = (hash: string, verified = false) => this.#store.update(state => {
      const intent = at(state);
      if (!intent.hashes.includes(hash)) intent.hashes.push(hash);
      if (verified && !intent.published?.includes(hash)) (intent.published ??= []).push(hash);
    });
    const { published = [], elsewhere = [] } = at(this.#store.state);
    // One time budget for every read-back of this decision; evidence the store confirmed without a read is marked.
    const options = {
      log: this.#log, budget: newReadBackBudget(),
      trusted: published.filter(hash => !elsewhere.includes(hash)),
      published: (hash: string, readBack: boolean) => this.#store.update(state => {
        const intent = at(state);
        const unread = (intent.unread ?? []).filter(entry => entry !== hash);
        intent.unread = readBack ? unread : [...unread, hash];
        if (intent.elsewhere) intent.elsewhere = intent.elsewhere.filter(entry => entry !== hash);
      }),
    };
    return { publishing, options };
  }

  /** Prepare the exact commitment and keep it in this wallet with its files. No upload or public read of a new file. */
  async #stageNote(job: JobRecord, payer: KeyPairSigner, review: ReviewConfirmation, parentHash: string | null) {
    if (!this.#services.postChangeRequest || !this.#services.resultUploader(payer))
      throw new WalletError("NOT_AVAILABLE", "This network has nowhere to publish evidence.");
    const intent = this.#store.state.reviewIntents![job.id]!;
    const [field, role] = review.action === "dispute" ? ["disputeHash", "worker"] as const : ["noteHash", "buyer"] as const;
    const journal = await ExchangeJournal.open(this.#config.dataDir,
      review.action === "dispute" ? payer : await this.#signer(this.#noteKeys(intent)[0]!));
    const key = (review.action === "dispute" ? "dispute/" : "note/") + job.id + "/";
    let prior: DisputeEvidence | undefined;
    // Without them the files of the last try have to be given again.
    try { prior = intent[field] ? journal.read<DisputeEvidence>(key + intent[field]) : undefined; } catch {}
    const { attachments, uploads } = await prepareReviewFiles(this.#services, review, intent.published, prior?.uploads);
    const envelope = taskThread.assertTaskThreadEnvelope({
      v: 1, taskPda: job.task, parentHash, role, body: review.note, attachments,
      ts: Math.floor(intent.createdAt / 1000),
    });
    const { bytes: hash, hex } = await taskThread.envelopeHash(envelope);
    const saved: DisputeEvidence = { envelope, uploads };
    journal.write(key + hex, saved);
    this.#store.update(state => {
      const current = state.reviewIntents![job.id]!;
      if (current.noteHash !== hex) delete current.noteRetry;
      current[field] = hex;
      // Kept with the decision: one that is not sent is offered again with these words and files (0.1.22 K).
      current.review = { note: review.note, attachments };
    });
    // The address a reviewer can open. A network with no public store keeps its own address form.
    return { saved, journal, hash, hex, uri: (this.#services.fileLinkPrefix ?? "agenc://artifact/sha256/") + hex };
  }

  /**
   * The keys that keep and upload the note of a buyer's decision, the usual one first. Behind the owner's lock the main key is closed
   * again as soon as the decision is out, so another one of this wallet does it for an order that the main balance paid. The store takes
   * a note from any wallet, and whoever reads it goes by its fingerprint. A note from before the lock still needs the main key.
   */
  #noteKeys({ agentId }: ReviewIntent): string[] {
    return agentId !== null ? [this.#agentRecord(agentId).keyId] : this.ownerGuard ? [STAGING_KEY, MAIN_KEY] : [MAIN_KEY];
  }

  /** The payer lock serializes the original confirmation and recovery after a lost reply. */
  async #finishReview(jobId: string) {
    try {
      await this.#reconcileReview(jobId);
    } finally {
      this.#publishOpenNotes();
      // The filing may be confirmed even while its final debit is unavailable.
      const intent = this.#store.state.reviewIntents?.[jobId];
      if (intent?.action === "dispute" && intent.confirmed && intent.receipt && intent.disputeHash)
        await this.#publishFiledDispute(jobId, intent);
    }
  }

  async #publishFiledDispute(jobId: string, intent: ReviewIntent) {
    const post = this.#services.postChangeRequest;
    const hash = intent.disputeHash!;
    const uri = (this.#services.fileLinkPrefix ?? "agenc://artifact/sha256/") + hash;
    if (!post || !intent.agentId || this.#store.state.businessRecovery?.requiresConsent ||
        !disputeReceiptMatches(intent.receipt!, intent.payer as Address, hash, uri))
      throw new WalletError("NOT_AVAILABLE", "The dispute receipt or evidence store is unavailable.");
    const payer = await this.#signer(this.#agentRecord(intent.agentId).keyId);
    if (payer.address !== intent.payer) throw new WalletError("NOT_ALLOWED", "The dispute payer changed.");
    const journal = await ExchangeJournal.open(this.#config.dataDir, payer);
    const saved = journal.read<DisputeEvidence>("dispute/" + jobId + "/" + hash);
    if (!saved || saved.envelope.role !== "worker" || jobId !== "earn_" + intent.agentId + "_" + saved.envelope.taskPda ||
        (await taskThread.envelopeHash(saved.envelope)).hex !== hash ||
        saved.uploads.some(file => !saved.envelope.attachments.some(link => link.hash === file.hash)))
      throw new WalletError("NOT_AVAILABLE", "The saved evidence could not be verified.");
    const { publishing, options } = this.#evidenceProgress(state => state.reviewIntents![jobId]!);
    await this.#putNote(payer, saved, hash, publishing, options);
    this.#store.update(state => {
      const current = state.reviewIntents![jobId]!;
      delete current.disputeHash;
      if (current.reconciled) delete current.receiptRetry;
      const work = (state.workRecords ??= {})[jobId] ??= {};
      work.updatedAt = Math.max(this.#now(), (work.updatedAt ?? 0) + 1);
    });
    this.#emit({ type: "job", jobId });
  }

  /** The files first, then the note that names them. */
  async #putNote(payer: KeyPairSigner, { envelope, uploads }: DisputeEvidence, hash: string,
    publishing: (hash: string, verified?: boolean) => void, options: PublishOptions & { trusted: string[] }): Promise<void> {
    await publishCheckedFiles(this.#services, payer, uploads, publishing, options);
    publishing(hash);
    // Upload first, never a read of the note's public address before it: that read can leave a cached 404 at the
    // store for minutes (0.1.30). The upload route takes an existing note without a write.
    await this.#services.postChangeRequest!.call(this.#services, envelope, payer, options);
    publishing(hash, true);
  }

  /** The registry may take what the store cannot take now. It is kept apart, because the store still has to get it. */
  #registryToo(at: (state: WalletState) => ReviewIntent) {
    return { elsewhere: (hash: string) => this.#store.update(state => {
      const intent = at(state);
      intent.elsewhere = [...(intent.elsewhere ?? []).filter(entry => entry !== hash), hash];
    }) };
  }

  /**
   * The note of a change request goes first, because nobody can work on it without the words. While the store's route is away it
   * goes to the registry, where every wallet reads it too. With both away the request is sent all the same and its note follows: a
   * worker that cannot read a note yet asks again for hours, and that costs it no try.
   */
  async #publishDecision(job: JobRecord, payer: KeyPairSigner, review: ReviewConfirmation, parentHash: string | null, quote: ReviewQuote, checkAtSigning = false) {
    const note = await this.#stageNote(job, payer, review, parentHash);
    const at = (state: WalletState) => state.reviewIntents![job.id]!;
    const { publishing, options } = this.#evidenceProgress(at);
    // Nothing answered a moment ago, and then the request did not go out. This time it does not wait for that again.
    if (this.#noteWaits(at(this.#store.state))) {
      if (!checkAtSigning) await this.#checkReview(job, review, review.action);
      return note;
    }
    // The send still has to fit in after this.
    const left = quote.reviewEndsAt - this.#chainNowMs() - REQUIRED_FILE_LANDING_MARGIN_SECS * 1000;
    const wait = Math.min(NOTE_TRY_MS, Math.max(NOTE_SHORT_WAIT_MS, left / 4));
    let away: unknown;
    try {
      await this.#putNote(payer, note.saved, note.hex, publishing, { ...options, ...this.#registryToo(at), by: Date.now() + wait,
        signal: AbortSignal.any([this.#listingAbort.signal, AbortSignal.timeout(wait)]) });
    } catch (error) {
      if (this.#closed || (error instanceof NotInStore ? error.why !== "away" : error instanceof WalletError)) throw error;
      away = error;
      this.#log(`job ${job.id}: the note of its change request follows: ${describeError(error)}`);
    }
    if (away || at(this.#store.state).elsewhere?.length) this.#noteLater(at);
    else this.#noteDone(at, note.journal, job.id, note.hex);
    if (!checkAtSigning) await this.#checkReview(job, review, review.action);
    return note;
  }

  /** Every buyer's decision on the chain whose note the store has not got yet, with its job. */
  #openNotes(): [jobId: string, intent: ReviewIntent][] {
    const { reviewIntents = {}, openNotes = {} } = this.#store.state;
    return [...Object.entries(reviewIntents), ...Object.values(openNotes).map((intent): [string, ReviewIntent] => [intent.jobId, intent])]
      .filter(([, intent]) => intent.confirmed && intent.noteHash);
  }

  /** The notes that are being published now, by fingerprint. */
  readonly #notesUnderWay = new Map<string, Promise<void>>();

  /** Whether the next try for this note is still to come. After a clock that was set back it is due. */
  #noteWaits({ noteRetry }: ReviewIntent): boolean {
    const now = this.#now();
    return noteRetry !== undefined && now >= noteRetry.at && now < noteRetry.nextAt;
  }

  /** Publish what is due of them, beside everything else: a silent store holds up no payment and no other decision. */
  #publishOpenNotes(): void {
    if (this.#closed) return;
    // Nothing of a restored wallet goes out before its owner confirmed this computer. What is decided here since then does.
    const { requiresConsent, restoredAt = 0 } = this.#store.state.businessRecovery ?? {};
    for (const [jobId, intent] of this.#openNotes()) {
      const hash = intent.noteHash!;
      if ((requiresConsent && intent.createdAt <= restoredAt) || intent.noteEnded || this.#notesUnderWay.has(hash) || this.#noteWaits(intent)) continue;
      const work = this.#publishNote(jobId, hash).finally(() => this.#notesUnderWay.delete(hash));
      this.#notesUnderWay.set(hash, work);
      this.#backgroundWork(work);
    }
  }

  /** Give the note of a decision that was just sent a moment. With the store there it is public when the answer comes. */
  async #noteOnItsWay(jobId: string): Promise<void> {
    const work = this.#notesUnderWay.get(this.#store.state.reviewIntents?.[jobId]?.noteHash ?? "");
    if (work) await reviewRead(work, NOTE_SHORT_WAIT_MS);
  }

  /** The next try comes after 1, 2, 4 and then every 5 minutes, after a day or a refusal up to an hour later. */
  #noteLater(at: (state: WalletState) => ReviewIntent, refusedSince?: number): void {
    const now = this.#now();
    this.#store.update(state => {
      const intent = at(state);
      const tries = (intent.noteRetry?.tries ?? 0) + 1;
      const longest = refusedSince === undefined && now - intent.createdAt < NOTE_PATIENCE_MS ? 5 : 60;
      intent.noteRetry = { tries, at: now, nextAt: now + Math.min(longest, 2 ** Math.min(tries - 1, 6)) * 60_000,
        ...(refusedSince !== undefined && { refusedSince }) };
    });
  }

  /** The store has the note and its files. */
  #noteDone(at: (state: WalletState) => ReviewIntent, journal: ExchangeJournal, jobId: string, hash: string): void {
    this.#store.update(state => {
      const intent = at(state);
      delete intent.noteHash;
      delete intent.noteRetry;
      delete intent.elsewhere;
      if (state.openNotes) delete state.openNotes[hash];
    });
    journal.remove("note/" + jobId + "/" + hash);
  }

  /**
   * One try to publish the note of a decision that counts. While the store's route is away it goes to the registry, where the
   * wallet of the other side reads it too. It is tried again until the store has it, because the people who rule on a dispute
   * read it there. A note that the store refuses for good, or that this wallet has lost, ends with one sentence.
   */
  async #publishNote(jobId: string, hash: string): Promise<void> {
    const at = (state: WalletState) => [state.reviewIntents?.[jobId], state.openNotes?.[hash]].find(intent => intent?.noteHash === hash)!;
    const intent = at(this.#store.state);
    const what = `job ${jobId}: the note of its ${decisionName(intent.action)}`;
    const end = (why: string) => {
      this.#store.update(state => {
        at(state).noteEnded = true;
        this.#note(state, { kind: "note", text: noteEndedText(intent.action, state.jobs[jobId]?.title), agentId: intent.agentId, jobId });
      });
      this.#patchJob(jobId, () => {});
      this.#emit({ type: "activity" });
      this.#log(`${what} cannot be published: ${why}`);
    };
    try {
      let kept: { saved: DisputeEvidence; signer: KeyPairSigner; journal: ExchangeJournal } | undefined;
      for (const key of noteReceiptMatches(intent.receipt!, intent.payer as Address, intent.action, hash) ? this.#noteKeys(intent) : []) {
        const signer = await this.#signer(key), journal = await ExchangeJournal.open(this.#config.dataDir, signer);
        const saved = await savedNote(() => journal.read<DisputeEvidence>("note/" + jobId + "/" + hash), hash);
        if (!saved) continue;
        kept = { saved, signer, journal };
        break;
      }
      if (!kept) return end("this wallet has lost it");
      const { publishing, options } = this.#evidenceProgress(at);
      const readable = intent.published?.includes(hash) === true;
      await this.#putNote(kept.signer, kept.saved, hash, publishing, { ...options, ...(!readable && this.#registryToo(at)),
        by: Date.now() + NOTE_TRY_MS, signal: this.#listingAbort.signal });
      const only = at(this.#store.state).elsewhere?.length;
      if (only) this.#noteLater(at);
      else this.#noteDone(at, kept.journal, jobId, hash);
      this.#log(`${what} is in ${only ? "the marketplace registry. The store gets it later" : "the store"}`);
      if (!readable || !only) this.#patchJob(jobId, () => {});
    } catch (error) {
      if (this.#closed) return;
      const refused = error instanceof NotInStore && error.why === "refused" ? error.status! : undefined;
      const since = refused === undefined ? undefined : intent.noteRetry?.refusedSince ?? this.#now();
      // A wrong clock or a broken release of the site is over some day. A no to the bytes themselves is not.
      if (since !== undefined && (REFUSED_BYTES.includes(refused!) || this.#now() - since >= NOTE_PATIENCE_MS))
        return end(`the store refuses it (${refused})`);
      this.#noteLater(at, since);
      this.#log(`${what} follows later: ${refused === undefined ? describeError(error) : `the store answered ${refused}`}`);
    }
  }

  /**
   * Says of a decision that counts that its words follow, or that they cannot. Nothing once the other side can read them. And of a
   * decision whose answer was lost that it never went through.
   */
  #sayNote(job: JobRecord, view: JobView): JobView {
    const intent = this.#store.state.reviewIntents?.[job.id];
    if (intent?.lost && view.status === "delivered") view.statusText = `${lostText(intent.action)} ${view.statusText}`;
    if (!intent?.confirmed || !intent.noteHash || (!intent.noteEnded && intent.published?.includes(intent.noteHash)) ||
        view.status !== (intent.action === "reject" ? "in_review" : "changes_requested")) return view;
    const text = noteStateText(intent.action, intent.noteEnded === true);
    // Nobody works yet on words that cannot be read.
    view.statusText = intent.action === "change" && !view.requiredFileNotice ? text : `${view.statusText} ${text}`;
    return view;
  }

  /** Send a delivery back with a note saying what to change. */
  async askChanges(jobId: string, _note: string, isOwner: boolean, agentId?: string): Promise<JobView> {
    this.#ownedJob(jobId, agentId);
    throw this.#reviewRequired(isOwner);
  }

  /**
   * Cancel and take the money back where the job allows it.
   *
   * A person may also turn down a delivery; an agent may not. Turning a
   * delivery down does NOT bring the price back at once, because the buyer
   * has already read the work: the price goes on hold and the provider has
   * 72 hours to dispute the turn-down. If it does not, the price comes back
   * then. If it does, the marketplace's reviewers decide; if nobody rules in
   * time, the price comes back. Asking for changes is the way to get the work
   * fixed. A first turn-down or cancel also starts the buyer's marketplace
   * record, paid once by the buyer.
   */
  /**
   * A turn-down this wallet just sent, read back from the chain: a few tries,
   * since the freeze is confirmed but a node may lag. Null when it cannot be
   * read yet.
   */
  async #readFreezeBack(task: Address, provider: Address, mint?: string): Promise<TurnDownOnChain | null> {
    const accounts = [...await deliveryAccounts(task, provider), provider, ...await turnDownAccounts(task, mint)];
    for (let attempt = 0; attempt < FREEZE_READ_BACK_TRIES; attempt += 1) {
      const frozen = await atOnce(this.#chain, accounts).then(look => readTurnDownOnChain(look, task, provider)).catch(() => null);
      if (frozen !== null) return frozen;
      if (attempt + 1 < FREEZE_READ_BACK_TRIES) {
        await new Promise((resolve) => setTimeout(resolve, FREEZE_READ_BACK_GAP_MS));
      }
    }
    return null;
  }

  async refundJob(jobId: string, isOwner: boolean, agentId?: string): Promise<JobView> {
    const initial = this.#ownedJob(jobId, agentId);
    if (initial.terms?.contest && initial.phase !== "needs_approval") {
      if (initial.contestPending) await this.#advance(jobId);
      const current = this.#jobRecord(jobId);
      if (current.outcome === "refunded") return this.#jobView(current, isOwner);
      return this.quoteContest(jobId, { entryId: "", action: "cancel" }, agentId);
    }
    if (initial.phase === "needs_approval") {
      const approval = Object.values(this.#store.state.approvals).find(
        (entry) => entry.jobId === jobId && entry.status === "pending",
      );
      this.#store.update((draft) => {
        if (approval !== undefined) draft.approvals[approval.id]!.status = "declined";
        const job = draft.jobs[jobId]!;
        job.phase = "declined";
        job.updatedAt = this.#now();
      });
      if (approval !== undefined) this.#emit({ type: "approval", approvalId: approval.id });
      this.#emit({ type: "job", jobId });
      this.#emit({ type: "overview" });
      return this.#jobView(this.#jobRecord(jobId), isOwner);
    }
    // An agent cancels only what it paid for itself. A job the main balance
    // paid is the owner's purchase: the main key never signs for an agent.
    if (!isOwner && (!agentId || initial.payer !== "agent")) throw this.#ownerCancels(initial);
    // Signal a queued cancellation to a publication waiting on moderation.
    // The job lock still serializes all reads, receipts and sends.
    const cancel = () => this.#cancelPurchase(jobId, isOwner);
    return this.#lock(`cancel:${jobId}`, () => isOwner ? this.#first(() => approvedSend(() => retryCompute(cancel))) : cancel());
  }

  async #cancelPurchase(jobId: string, isOwner: boolean): Promise<JobView> {
    const initial = this.#jobRecord(jobId);
    if (initial.phase !== "active" || initial.postingSend || !isOwner || initial.chainStatus !== "open")
      await this.#advance(jobId, false, true);
    await this.#lock(`job:${jobId}`, async () => {
      const job = this.#jobRecord(jobId);
      // The payer is fixed at approval; checked again where the key is chosen.
      if (!isOwner && job.payer !== "agent") throw this.#ownerCancels(job);
      if (job.outcome === "refunded") return;
      if (hasPendingPurchase(job) || childForJob(this.#store.state, job)?.purchaseSends?.some(a => !a.outcome))
        throw new WalletError("NOT_AVAILABLE", "Waiting for the previous transaction to confirm. Market will check again.");
      if (job.phase !== "active" && job.phase !== "hired") {
        throw new WalletError("NOT_ALLOWED", "This job can no longer be cancelled.");
      }
      if (job.chainStatus === "reject_frozen") {
        throw new WalletError(
          "NOT_ALLOWED",
          isRequest(job)
            ? "This delivery was already turned down. Its reward is on hold until it is reviewed."
            : "This delivery was already turned down. Its price is on hold until it is reviewed.",
        );
      }
      if (job.chainStatus === "pending_validation") throw this.#reviewRequired(isOwner);
      const provider = this.#provider(job), authority = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
      const accounts = await cancelAccounts(authority, job.task as Address, provider);
      const look = childForJob(this.#store.state, job) ? await atOnce(this.#chain, accounts)
        : await signingLook(this.#chain, accounts, authority, job.task as Address);
      const seen = await this.#funding(job, look);
      if (seen?.status === "cancelled") return this.#recordRefund(jobId, null, null);
      // A claimed job requires a known provider and a missed deadline.
      const noShow = provider !== null && job.phase === "active" && job.chainStatus === "in_progress" &&
        seen?.status === "in_progress" && seen.deadline > 0 && await look.clusterTime() > seen.deadline;
      if (!seen?.unclaimed && !noShow)
        throw new WalletError("NOT_ALLOWED", "Market could not verify that this job is still open and unclaimed.");
      const quoted = await this.#firstRecordCost(job);
      if (quoted === null || await creatorRecordCost(look, authority, undefined, !!job.mint) > quoted) {
        this.#forgetRecordCost(job, true);
        throw new WalletError("PRICE_CHANGED", "Review the current refund cost in Jobs before cancelling.");
      }
      const payer = await this.#payerSigner(job);
      try {
        const signature = await withSigningLook(look, "cancel", () => this.#sendRefund(job, payer, provider, look));
        this.#recordRefund(jobId, signature, null);
      } catch (error) {
        if (error instanceof WalletError || error instanceof MoreUnits) throw error;
        throw new WalletError(
          "NOT_ALLOWED",
          isRequest(job)
            ? "This request cannot be cancelled right now. Someone has taken it; if they do not deliver in time, it is cancelled and the reward comes back."
            : "This job cannot be cancelled right now. If the provider has started, it can be cancelled once their deadline passes.",
          { cause: error },
        );
      }
    });
    const view = await this.#jobView(this.#jobRecord(jobId), isOwner);
    this.#backgroundWork(this.#advance(jobId));
    return view;
  }

  /** Leave 1 to 5 stars on a paid job. */
  async publishOrdinaryReview(jobId: string, stars: number, text: string) {
    return this.#lock("public-review:" + jobId, async () => {
      const prior = this.#store.state.taskReviews?.[jobId];
      if (prior && (prior.packet.review.stars !== stars || prior.packet.review.text !== text.trim()))
        throw new WalletError("BAD_REQUEST", "This task already has a different signed review.");
      const packet = prior?.packet ?? await this.signTaskReview(jobId, stars, text);
      if (!prior?.published) {
        const post = this.#config.reviewRelay ?? (this.#chain.network === "mainnet" ? fetch : null);
        if (!post) throw new WalletError("NOT_AVAILABLE", "A local review relay is required for practice reviews.");
        this.#store.update(s => { (s.taskReviews ??= {})[jobId] = { packet, published: false }; });
        await publishTaskReview(packet, post);
        this.#store.update(s => { s.taskReviews![jobId]!.published = true; });
      }
      return packet;
    });
  }

  async signTaskReview(jobId: string, stars: number, text: string): Promise<SignedTaskReview> {
    const job = this.#ownedJob(jobId, undefined);
    if (!isRequest(job) || job.terms?.contest || job.outcome !== "paid" || !job.task || !job.signatures.hire)
      throw new WalletError("NOT_ALLOWED", "Only a paid ordinary request can receive a creator review.");
    if (!Number.isInteger(stars) || stars < 1 || stars > 5 || typeof text !== "string" || !text.trim() || text.length > 2000)
      throw new WalletError("BAD_REQUEST", "Choose 1 to 5 stars and write up to 2,000 characters.");
    const signer = await this.#payerSigner(job);
    const task = job.task as Address;
    const facts = await this.#chain.findSettlement?.(task, signer.address, { listing: true });
    const settlement = await this.#chain.findSettlementSignature?.(task) ?? job.signatures.accept;
    if (!facts || facts.listing || !settlement) throw new WalletError("NOT_AVAILABLE", "The original task and paid worker could not be verified.");
    const review: TaskReview = { domain: "agenc.ag/task-review/v1", network: this.#chain.network,
      program: AGENC_COORDINATION_PROGRAM_ADDRESS, task, worker: facts.worker, creator: signer.address,
      creation: job.signatures.hire, settlement, stars, text: text.trim() };
    const [signed] = await signer.signMessages([{ content: reviewBytes(review), signatures: {} }]);
    const sig = signed?.[signer.address];
    if (!sig) throw new WalletError("INTERNAL", "The creator review could not be signed.");
    return { review, signature: Buffer.from(sig).toString("base64") };
  }

  async quoteRating(jobId: string, score: number, isOwner: boolean, agentId?: string): Promise<RatingQuote> {
    const job = this.#ownedJob(jobId, agentId);
    if (!isOwner && (!agentId || job.payer !== "agent")) throw this.#reviewRequired(false);
    if (!Number.isInteger(score) || score < 1 || score > 5) throw new WalletError("BAD_REQUEST", "Choose 1 to 5 stars.");
    // Its program counts them only where its own fee was paid in SOL, so it takes none for a price in USDC.
    if (!isRequest(job) && job.mint) throw new WalletError("NOT_ALLOWED", "The marketplace takes stars only for a service that is paid in SOL.");
    if (isRequest(job) || !job.task || !job.listing || job.tidied || (job.outcome !== "paid" && job.chainStatus !== "pending_validation"))
      throw new WalletError("NOT_ALLOWED", "This hire is unavailable for rating.");
    const payer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address as Address;
    if (job.outcome === "paid" && !await canRateHire(this.#chain, job.task as Address, payer, job.listing as Address))
      throw new WalletError("NOT_ALLOWED", "This hire does not qualify for a listing rating.");
    const cost = await ratingCost(this.#chain);
    const hold = await this.#serviceHold(payer);
    if (hold > 0n && await this.#chain.getBalance(payer) < cost + await this.#floor() + hold)
      throw new WalletError("NOT_ENOUGH_MONEY", SERVICE_HOLD_RATING);
    const rate = await this.#displayRate();
    const q = { id: operationId(), jobId, payer, score, task: job.task, listing: job.listing, expiresAt: this.#now() + 120_000,
      fee: money(this.#chain.transferFeeLamports, rate), rent: money(cost - this.#chain.transferFeeLamports, rate), maximumDebit: money(cost, rate) };
    this.#store.update(s => {
      for (const [id, previous] of Object.entries(s.ratingQuotes ?? {}))
        if (previous.expiresAt <= this.#now() && !s.moneyOperations?.[id] && s.requestedRatings?.[previous.jobId]?.quoteId !== id)
          delete s.ratingQuotes![id];
      (s.ratingQuotes ??= {})[q.id] = structuredClone(q);
    });
    return q;
  }

  #ratingAuthorization(job: JobRecord, score: number, id: string | undefined, isOwner: boolean, agentId?: string) {
    if (!isOwner && (!agentId || job.agentId !== agentId || job.payer !== "agent")) throw this.#reviewRequired(false);
    const q = id && (this.#store.state.ratingQuotes?.[id] ?? this.#store.archive.operation(id)?.quotes.rating);
    const payer = job.payer === "main" ? this.mainAddress : this.#agentRecord(job.agentId).address;
    if (!q || q.jobId !== job.id || q.score !== score || q.payer !== payer || q.task !== job.task || q.listing !== job.listing ||
        (q.expiresAt <= this.#now() && !this.#store.operation(q.id)))
      throw new WalletError("APPROVAL_REQUIRED", "Review the stars, payer, rent and network fee for this hire.");
    return q;
  }

  async rateJob(jobId: string, score: number, isOwner: boolean, agentId?: string, quoteId?: string): Promise<JobView> {
    const rate = () => this.#rateJob(jobId, score, isOwner, agentId, quoteId, false);
    return isOwner ? this.#first(() => approvedSend(rate)) : rate();
  }

  /** `withApproval`: the stars came with the person's approval of the payment, whose yes showed their cost. */
  async #rateJob(jobId: string, score: number, isOwner: boolean, agentId: string | undefined, quoteId: string | undefined,
    withApproval: boolean): Promise<JobView> {
    const initial = this.#ownedJob(jobId, agentId);
    if (!isOwner && (!agentId || initial.payer !== "agent")) throw this.#reviewRequired(false);
    if (isRequest(initial)) throw new WalletError("NOT_ALLOWED", "Only a hired service can receive listing stars.");
    // Behind the owner's lock every step of the owner carries their word, so no daily amount has to cover it.
    const approved = isOwner && (withApproval || this.#inChat);
    const quote = this.#ratingAuthorization(initial, score, quoteId, isOwner, agentId);
    let sent: string | undefined;
    await this.#lock(`job:${jobId}`, () => this.#lock(this.#payerLock(initial), async () => {
      const job = this.#jobRecord(jobId);
      const task = toAddress(quote.task, "task"), listing = toAddress(quote.listing, "listing"), buyer = toAddress(quote.payer, "payer");
      const [[rating], [record], [protocol]] = await Promise.all([
        findHireRatingPda({ task }), findHireRecordPda({ task }), findProtocolConfigPda(),
      ]);
      const [look, price] = await Promise.all([
        currentApproval() && this.#chain.prepareSigning
          ? signingLook(this.#chain, [task, listing, buyer, rating, record, protocol, RENT], buyer, task) : this.#chain,
        this.#freshRate().then(rate => ({ rate }), error => ({ error })),
      ]);
      let actual = await landedRating(look, task, buyer, listing);
      if (actual === null) {
        if (job.outcome !== "paid" || job.tidied || !(await canRateHire(look, task, buyer, listing)))
          throw new WalletError("NOT_ALLOWED", "This hire does not qualify for a listing rating.");
        const cost = await ratingCost(look);
        if (cost !== BigInt(quote.maximumDebit.lamports) || this.#chain.transferFeeLamports !== BigInt(quote.fee.lamports))
          throw new WalletError("PRICE_CHANGED", "Rating costs changed. Review a new quote.");
        if (!this.#store.operation(quote.id)) await this.#checkMoneyPending(buyer);
        const payer = await this.#payerSigner(job);
        // As for a decision on a delivery: with the owner's word it does not wait for a price, the last one seen will do.
        const last = this.#inChat ? this.#store.state.lastSolUsd?.value ?? null : null;
        if ("error" in price && last === null) throw price.error;
        const current = "rate" in price ? price.rate ?? last : last;
        const rate = current === null || approved ? current : this.#priceOut(current);
        if (job.payer === "agent" && !approved) await this.#knowDay();
        await look.assertSigningRevision?.();
        const op = await inTransportScope({
          signal: AbortSignal.timeout(180_000),
          sending() {}, confirmed() {},
          submitted: () => { if (isOwner) { this.#journaled(job, buyer); this.#submitted(jobId, quote.id, "rate"); } },
        }, () => withSigningLook(look, "rate", async () => sendOperation({ chain: this.#chain, store: this.#store, signer: payer, id: quote.id,
          checkExpiry: () => this.#checkQuoteExpiry(quote.expiresAt),
          fingerprint: operationFingerprint([quote]), kind: "rating", jobId, recipient: rating,
          amount: BigInt(quote.rent.lamports), instructions: [await facade.rateHire({ task, listing, buyer: payer, score })],
          ...(job.payer === "agent" && rate !== null && { allowance: { agentId: job.agentId, usdPerSol: rate } }),
          reserve: (draft, _receipt, fee) => {
            const debit = BigInt(quote.rent.lamports) + fee;
            if (job.payer === "agent" && (rate === null || (!approved && debit > this.#workRoom(draft.agents[job.agentId]!, rate)) ||
              !reserveJobSpend(draft.agents[job.agentId]!, quote.id, microcents(debit, rate), microcents(debit, rate), this.#dayNow(), isOwner)))
              throw new WalletError("NOT_ALLOWED", "The rating exceeds the agent's allowance.");
          } })));
        if (op.state !== "confirmed") throw new WalletError("NETWORK", `Rating ${quote.id} is ${op.state}. Check its signature.`);
        sent = op.receipt.signature;
        actual = await landedRating(this.#chain, task, buyer, listing);
        if (actual === null) throw new WalletError("NETWORK", "Waiting for the rating receipt.");
        this.#patchJob(jobId, (j, draft) => {
          const first = !j.signatures.rate;
          j.signatures.rate = op.receipt.signature;
          if (!first) return;
          // The stars' debit is spending on this job: count it in "Spent on jobs" and say it in Lately (rt5 A 2).
          const debit = BigInt(op.amount) + BigInt(op.fee);
          countRatingSpend(draft, j, debit);
          this.#note(draft, { kind: "paid", text: `Paid for the stars on ${j.title}.`, lamports: debit,
            agentId: j.agentId, jobId: j.id, signature: op.receipt.signature });
        });
        this.#emit({ type: "activity" });
        this.#emit({ type: "overview" });
      }
      this.#patchJob(jobId, (j, draft) => {
        j.rating = actual;
        if (draft.requestedRatings) delete draft.requestedRatings[jobId];
      });
      this.#records.invalidate();
      this.#dropBalances();
    }));
    if (sent) this.#keepReceipt(await this.#chain.accountChange?.(quote.payer as Address, sent).catch(() => null));
    // Nothing else holds the place of the service any more.
    if (this.#inChat) this.#backgroundWork(this.#advance(jobId));
    return this.#jobView(this.#jobRecord(jobId), isOwner);
  }

  async listActivity(limit = 50): Promise<ActivityView[]> {
    const rate = await this.#rateBeside();
    const count = Math.min(500, Math.max(1, Math.trunc(limit)));
    return this.#store.state.activity
      .slice(-count)
      .reverse()
      .map((record) => activityView(record, rate));
  }

  // --------------------------------------------------------------- earn

  /**
   * Whether this worker takes nothing by itself: its bot works by hand, or its owner set limits, also when they are over
   * or switched off. Then open jobs and orders for its own services alike go through a quote and `applyWork`.
   */
  #picksEverything(agent: AgentRecord): boolean {
    return agent.standing !== undefined || this.#earn.executorFor(agent.id)?.byHand === true;
  }

  #picksOpenJobs(agent: AgentRecord): boolean {
    return this.#picksEverything(agent) || (agent.earn.chooseOpenJobs ?? (agentOffers(agent).length > 0));
  }

  chooseWork(agentId: string, manual: boolean) {
    this.#agentRecord(agentId);
    if (!this.#earn.chosenRoomFor(agentId) || typeof manual !== "boolean")
      throw new WalletError("NOT_AVAILABLE", "Choosing jobs needs an enabled job room.");
    this.#store.update((draft) => { draft.agents[agentId]!.earn.chooseOpenJobs = manual; });
    this.#emit({ type: "overview" });
    return { manual };
  }

  async #checkWorkToken(row: OpenWork | HeldWork, action: WorkAction, usdc?: bigint) {
    if (!workerMint(row) || (action === "release" && "cleanup" in row && row.cleanup && row.deposit === "0")) return;
    const terms = await tokenLedger(this.#chain, row.task, row.buyer);
    if (action === "claim") {
      const balance = usdc ?? (await this.#readBalancesNow("payment", row.worker)).usdc;
      requireUsdc(balance, terms.deposit, "deposit", "this agent's balance");
      if (terms.deposit !== BigInt(row.deposit)) throw new WalletError("PRICE_CHANGED","Review the new deposit.");
    }
  }

  async #workRate(fresh = false) {
    const rate = await this.#freshRate(fresh);
    if (rate === null) throw new WalletError("NETWORK", "A current dollar price is needed for this job.");
    return rate;
  }

  /**
   * The price for a job in hand. Handing it in or giving it back costs the same SOL whatever a SOL is worth: the dollars
   * beside it are shown and counted for the day, and decide nothing. So while there is no price, the last one seen will do.
   * Refused, a price that comes late would cost the job its deposit. A new job needs a current one (`#workRate`).
   */
  async #finishRate(): Promise<number> {
    return await this.#freshRate().catch(() => null) ?? this.#store.state.lastSolUsd?.value ?? await this.#workRate();
  }

  #workLane(agentId: string, action: WorkAction | "held" | "correct", readonly = false): WorkerDispatch {
    const heldOnly = action === "release" || action === "held";
    if (!readonly && !heldOnly) this.#checkBusinessConsent();
    const agent = this.#agentRecord(agentId);
    if (this.#closed || this.#closing || agent.earn.retiredAt != null) throw new WalletError("NOT_AVAILABLE", "This worker is unavailable.");
    if (heldOnly) {
      if (!this.#earn.hasChosenClaim(agentId)) throw new WalletError("NOT_AVAILABLE", "There is no chosen claim.");
      // A stopped-wallet reconciliation takes the journal lock. Queue it with
      // startup so opening the picker cannot lock the worker out on restart.
      return this.#earn.activeHeldLane(agentId, readonly) ?? (work => this.#lock(`earn-start:${agentId}`, () =>
        this.#earn.heldLane(agentId, () => this.#signer(agent.keyId), readonly)(work)));
    }
    if (action !== "claim" && agent.earn.enabled && this.#earn.isRecovering(agentId) &&
        this.#earn.chosenRoomFor(agentId, true) && this.#earn.hasChosenClaim(agentId)) {
      const recovering = this.#earn.activeHeldLane(agentId, readonly);
      if (recovering) return recovering;
    }
    if (!this.#agentRecord(agentId).earn.enabled || this.#closed || this.#closing)
      throw new WalletError("NOT_ALLOWED", "Turn on Earns for this agent to choose work.");
    return this.#earn.workerLane(agentId, readonly, agent.earn.minPayCents, action !== "claim");
  }

  /** Only a failed service check that still blocks open jobs belongs on the picker. */
  #roomFailure(agentId: string): string | undefined {
    const failure = this.#roomFailures.get(agentId)?.error;
    if (!failure || !this.#earn.awaitingListings(agentId) || this.#agentRecord(agentId).earn.pendingListingSends?.length) return;
    return failure instanceof KeyDoorUnavailable ? failure.message : failure.detail.said ?? "The service failed its job room check.";
  }

  #workClaimId(agentId: string, claim: OpenClaim) {
    return takeCard(this.#earn.stateDir(agentId), claim) ??
      digest(JSON.stringify([agentId, claim.task, claim.claimedAt, claim.claimTransactionSignature, claim.revisionSubmissionCount]));
  }

  /** An order for an own service is called by the name its owner approved, whatever its buyer wrote. */
  #workRow<T extends { listing?: string }>(agentId: string, row: T): T {
    const offer = row.listing === undefined ? undefined : agentOffers(this.#agentRecord(agentId)).find((entry) => entry.listing === row.listing);
    return offer ? { ...row, title: offer.name } : row;
  }

  #workView(agentId: string, job: WorkerQuote["job"], proposal = false) {
    const dir = this.#earn.stateDir(agentId);
    const claim = loadWorkerState(dir).openClaim;
    if (!claim?.chosen || claim.task !== job.task) return job;
    job.claimId = this.#workClaimId(agentId, claim);
    if (proposal) job.proposal = true;
    else if (job.resultHash) {
      if (provedRoomResult(dir, claim, job.resultHash)) job.roomResult = true;
      else job.jobsOnly = true;
    }
    return job;
  }

  /** No proof, no preview. In particular a missing personal marker is never proof of room authorship. */
  #agentWorkView(job: WorkerQuote["job"]): WorkerQuote["job"] {
    const { ownDeliveryText: _ownText, previousTextHash: _previous, ...shown } = job;
    return { ...shown, preview: job.roomResult === true ? job.preview : null };
  }

  /** Whether this agent's work is done by its owner's bot and not by a program (`EarnExecutor.byHand`). */
  worksByHand(agentId: string): boolean {
    this.#agentRecord(agentId);
    return this.#earn.executorFor(agentId)?.byHand === true;
  }

  async openWorkFacts(agentId: string, orders = false): Promise<MethodResult<"work.list">> {
    const unreached = (error: unknown): never => {
      // A busy connection refuses a scan before anything else, and the scan is the one read that does not say so in its error.
      if (!(error instanceof WalletError) && isNetworkTrouble(error)) throw new WalletError("NETWORK", "The network could not be reached. Try again in a moment.", { cause: error });
      throw error;
    };
    if (orders) return this.#openOrders(agentId).catch(unreached);
    const dispatch = this.#workLane(agentId, "claim", true);
    const rate = await this.#workRate();
    // The scan goes by the same sample of the clock, which is kept for a moment.
    const [{ seconds: now }, rows] = await dispatch((ctx, agent) => readFor("display", async () => [await this.#readTrackingClock(), await openWorkFacts(ctx, agent)] as const)).catch(unreached);
    return { jobs: [], next: null, held: null, now, open: rows.flatMap(({ units, mint, ...row }) =>
      mint === null || mint === USDC ? [{ ...row, reward: money(units, rate, mint) }] : []) };
  }

  /**
   * The orders for this agent's own services that wait to be picked, and no other job: one scan in place of four. A bot asks for
   * them after every sleep, and every few seconds while it waits. Whom they are for stands in the agent's books, so nothing here
   * waits for its worker.
   */
  async #openOrders(agentId: string): Promise<MethodResult<"work.list">> {
    const agent = this.#agentRecord(agentId);
    if (this.#closed || this.#closing || agent.earn.retiredAt != null) throw new WalletError("NOT_AVAILABLE", "This worker is unavailable.");
    // Where the worker takes its orders itself there is none to pick.
    const provider = this.#picksEverything(agent) && agentOffers(agent).some(offer => offer.listed) ? await this.#earn.marketplaceAgent(agentId) : null;
    // An order has hours, so the clock as it was read last will do. The claim reads it anew.
    const waiting = provider === null ? [] : await readFor("display", () => waitingHires(this.#chain, provider, async () => Math.floor(this.#chainNowMs() / 1000)));
    const rate = waiting.length ? await this.#rateBeside() : null;
    return { jobs: [], next: null, held: null, open: waiting.flatMap(({ task, rewardLamports, mint, deadline }) =>
      mint === null || mint === USDC ? [{ task, reward: money(rewardLamports, rate, mint), deadline, contest: false, own: true }] : []) };
  }

  async openWork(agentId: string, offset = 0, task?: string, resultWatch = false, forAgent = false): Promise<MethodResult<"work.list">> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new WalletError("BAD_REQUEST", "That page is not available.");
    this.#agentRecord(agentId);
    const target = task === undefined ? undefined : workAddress(task);
    const existing = this.#earn.chosenClaimTask(agentId);
    // Desktop looks every 20 seconds. Until there is a result, it needs
    // neither a release fee nor a page of other jobs if this claim ended.
    if (resultWatch) {
      const claim = existing && !this.#polls.backingOff() ? loadWorkerState(this.#earn.stateDir(agentId)).openClaim : null;
      if (!claim?.execution || !provedRoomResult(this.#earn.stateDir(agentId), claim, claim.execution.resultHashHex))
        return { jobs: [], next: null, held: null };
      if (this.#chain.savingReserve) {
        // Allow one look per result on this claim, including a correction.
        // Record it before awaiting so overlapping polls cannot both simulate.
        let watched = this.#watchedResults.get(agentId);
        const claimId = this.#workClaimId(agentId, claim);
        if (watched?.task !== claim.task || watched.claimId !== claimId) {
          watched = { task: claim.task, claimId, hashes: new Set() };
          this.#watchedResults.set(agentId, watched);
        }
        if (watched.hashes.has(claim.execution.resultHashHex)) return { jobs: [], next: null, held: null };
        watched.hashes.add(claim.execution.resultHashHex);
      }
    }
    const dispatch = this.#workLane(agentId, existing ? "held" : "claim", true);
    const roomFailure = !existing && !resultWatch && this.#roomFailure(agentId);
    if (roomFailure) return { jobs: [], next: null, held: null, roomFailure,
      ...(target && { eligibility: { task: target, code: "room", message: roomFailure, retryable: true } }) };
    const rate = await (existing ? this.#finishRate() : this.#workRate());
    return dispatch(async (ctx, agent) => {
      // Only the passive result watcher carries a clock estimate between
      // views. An explicit look starts with a new sample. No signer uses it.
      // The worker returns per-job eligibility only for an address. Preserve a
      // failed check on an otherwise empty page without exposing executor text.
      let failed = false;
      const { held, page } = await readFor("display", () => this.#workDisplays.read(ctx, this.#chain.previewWork, existing ?? target,
        resultWatch ? "watch" : existing ? "held" : "open",
        async () => (resultWatch ? this.#estimatedClock()?.seconds : undefined) ?? (await this.#readTrackingClock()).seconds,
        async display => {
          failed = false;
          const held = await heldWork(display, agent);
          const inspect: WorkerContext = target || !display.checkExecutionReady ? display : { ...display,
            checkExecutionReady: async request => {
              try { return await display.checkExecutionReady!(request); }
              catch (error) {
                if (!request.signal?.aborted && !(error instanceof ExecutorCapabilityError || error instanceof ExecutorBudgetError)) failed = true;
                throw error;
              }
            } };
          const page = held || existing ? { jobs: [], next: null, eligibility: target ? heldWorkEligibility(target, held?.task ?? existing) : undefined }
            : await browseOpenWork(inspect, agent, offset, target);
          return { held, page };
        }));
      const marker = held && !resultWatch && !forAgent ? loadWorkerState(ctx.stateDir).openClaim : null;
      const previous = marker && marker.task === held?.task && chosenResult(ctx.stateDir, marker)?.resultHashHex === held?.resultHash
        ? previousOwnText(ctx.stateDir, marker) : undefined;
      const view = (job: OpenWork | HeldWork) => this.#workRow(agentId, workerJob(job, rate, this.#chain.transferFeeLamports));
      const current = held && this.#workView(agentId, view(held));
      // Jobs left out only because this agent's own money cannot pay to take them (rt15-a): how many, and the least it needs.
      const short = "shortOfMoney" in page ? page.shortOfMoney : undefined;
      return { ...("eligibility" in page && page.eligibility && { eligibility: page.eligibility }),
        ...(failed && !page.jobs.length && !short && !("shortOfUsdc" in page && page.shortOfUsdc)
          ? { roomFailure: "The selected room cannot take this job." } : {}),
        ...("shortOfUsdc" in page && page.shortOfUsdc && { shortOfUsdc: page.shortOfUsdc }),
        // The page's listing was gone, so this is page 1 of a new one (review 0.1.17 money 8, MAJOR 1).
        ...("relisted" in page && page.relisted && { relisted: true as const }),
        ...("leftOut" in page && page.leftOut && { leftOut: page.leftOut.map(({ reward, ...row }) => ({ ...this.#workRow(agentId, row),
          ...(reward && (reward.mint === null || reward.mint === USDC) && { reward: money(reward.units, rate, reward.mint) }) })) }),
        ...(short && { shortOfMoney: { jobs: short.jobs, needs: money(short.neededLamports, rate), add: amountWords(rate).add(BigInt(short.neededLamports)) } }),
        ...(ctx.byHand && { now: Math.floor(this.#chainNowMs() / 1000) }), jobs: page.jobs.map(view), next: page.next, held: held && current ? {
          ...(forAgent ? this.#agentWorkView(current) : current),
          ...(previous && { previousTextHash: createHash("sha256").update(previous).digest("hex") }),
          canSubmit: held.canSubmit && this.#earn.chosenRoomFor(agentId, true) && this.#agentRecord(agentId).earn.enabled } : null };
    });
  }

  /** Uses journal and worker ledger snapshots only. Reading a decision must never advance a job. */
  jobInbox(agentId?: string) {
    const state = this.#store.state;
    const jobs = [...Object.values(state.jobs), ...Object.keys(state.agents).flatMap(id => this.#earnJobs(id))];
    const now = this.#now();
    const { saved, actions } = projectInbox(jobs, state.actionInbox ?? [], now, childHireActions(state, now), agentId);
    if (JSON.stringify(saved) !== JSON.stringify(state.actionInbox ?? []))
      this.#store.update(draft => { draft.actionInbox = saved; });
    return { actions };
  }

  dismissJobAction(id: string, agentId?: string) {
    if (!this.jobInbox(agentId).actions.some(row => row.id === id)) return { dismissed: false };
    this.#store.update(draft => {
      const row = draft.actionInbox!.find(row => row.id === id)!;
      if (agentId === undefined) row.dismissed = true;
      else row.dismissedByAgent = agentId;
    });
    this.#emit({ type: "overview" });
    return { dismissed: true };
  }

  async inspectWork(agentId: string, task: string, hash: string, part: string, offset: number) {
    this.#agentRecord(agentId);
    const stateDir = this.#earn.stateDir(agentId);
    const marker = loadWorkerState(stateDir).openClaim;
    if (part === "previous" && marker?.task === task) {
      const previous = previousOwnText(stateDir, marker);
      if (!previous) throw new WalletError("NOT_FOUND", "Refresh Jobs to check the saved text.");
      return { ...await inspectWorkChunk(previous, hash, "text", offset, 0, async () => null, false, previous), part };
    }
    const saved = marker && chosenResult(stateDir, marker);
    const proposal = saved?.resultHashHex !== hash;
    const result = proposal && marker ? chosenResult(stateDir, marker, true) : saved;
    if (!marker?.chosen || marker.task !== task || result?.resultHashHex !== hash)
      throw new WalletError("NOT_FOUND", "Review the current result in Jobs.");
    const body = Buffer.from(result.resultBytesBase64, "base64");
    const room = !proposal && provedRoomResult(stateDir, marker, hash);
    const folder = proposal ? "proposal-outbox" : marker.execution ? "outbox" : "own-outbox";
    return inspectWorkChunk(body, hash, part, offset, room ? marker.modelBudget?.correctionCents ?? 0 : 0,
      workFileSource(stateDir, sha => this.#services.fetchFile(sha), folder), fileCorrectionAllowed(stateDir, task, this.#earn.connectedAgent(agentId)),
      proposal || isOwnResult(stateDir, task, hash, marker) ? deliveryText(body) : undefined);
  }

  async correctWork(agentId: string, task: string, hash: string, note: string) {
    return this.#workLane(agentId, "correct")(async (ctx, agent, signal) => {
      const claim = loadWorkerState(ctx.stateDir).openClaim;
      if (claim?.task !== task || !provedRoomResult(ctx.stateDir, claim, hash))
        throw new WalletError("NOT_ALLOWED", "Only a verified room result can go back to the room. Edit this delivery in Jobs.");
      const finish = this.#claimActivity?.(agentId, "correcting");
      try {
        for (const [id, {quote}] of this.#workQuotes) {
          if (quote.agentId === agentId && quote.job.task === task && quote.action === "submit") this.#workQuotes.delete(id);
        }
        this.#emit({type: "overview"});
        // A room empties its outbox on entry. Keep the held files intact until the replacement is checked and saved.
        const outbox = path.join(ctx.stateDir, "outbox");
        const staging = path.join(ctx.stateDir, "correction-outbox");
        const room = ctx.reviewRoom;
        const correction: WorkerContext = !room ? ctx : { ...ctx, reviewRoom: { ...room, execute: options => {
          prepareOutbox(staging);
          return room.execute({ ...options, argv: options.argv.map(arg => arg === outbox ? staging : arg) });
        } } };
        const local = workFileSource(ctx.stateDir, async () => null);
        const staged = workFileSource(ctx.stateDir, async () => null, "correction-outbox");
        const result = await correctChosenWork(correction, agent, signal, workAddress(task), hash, note,
          body => correctionInputs(body, local, fileCorrectionAllowed(ctx.stateDir, task, this.#earn.connectedAgent(agentId))), async body => {
            const move = new Set<string>();
            await checkWorkFiles(body, async sha => {
              const file = await staged(sha);
              if (file) move.add(sha);
              return file ?? local(sha);
            });
            for (const sha of move) renameSync(path.join(staging, sha), path.join(outbox, sha));
            if (move.size) syncFolder(outbox);
          });
        const corrected = loadWorkerState(ctx.stateDir).openClaim;
        if (corrected?.execution?.resultHashHex === result.hash) recordRoomResult(ctx.stateDir, corrected);
        this.#emit({type: "overview"});
        return result;
      } finally { this.#earn.cleanOutbox(agentId); finish?.(); }
    });
  }

  /**
   * What a delivery must fit, by the text of a taken job as this wallet read and checked it when the job was opened. The
   * text lies at an address its buyer chose, and that address may not answer any more. Null when nobody opened the job.
   */
  async #readTerms(agentId: string, task: Address): Promise<Awaited<ReturnType<typeof ownResultTerms>> | null> {
    const kept = this.#store.state.workRecords?.[`earn_${agentId}_${task}`];
    if (!kept?.request || !kept.acceptance) return null;
    const current = await readTask(this.#chain, task);
    if (!current || (current.status !== TaskStatus.InProgress && current.status !== TaskStatus.PendingValidation))
      throw new WalletError("NOT_ALLOWED", "This job has ended.");
    return { rewardAmount: current.rewardAmount.toString(), request: kept.request, acceptance: kept.acceptance };
  }

  /**
   * The owner's own delivery for a job this agent took, in place of its room's result (0.1.37). A room has no internet,
   * so a job that needs a pull request is done outside it. A room still at work is stopped. Nothing is sent or paid
   * here: `quoteWork` submit shows the text with its costs and waits for the owner's yes.
   */
  async writeWork(agentId: string, task: string, text: string, proposal = false, claimId?: string, files?: readonly { name: string; base64: string }[]): Promise<{ hash: string }> {
    this.#agentRecord(agentId);
    const target = workAddress(task);
    if (typeof text !== "string") throw new WalletError("BAD_REQUEST", "Write the delivery first.");
    const given = givenFiles(files);
    const held = loadWorkerState(this.#earn.stateDir(agentId)).openClaim;
    if (!held?.chosen || held.task !== target) throw new WalletError("NOT_FOUND", "This agent does not hold this job.");
    if (claimId !== undefined && claimId !== this.#workClaimId(agentId, held))
      throw new WalletError("PRICE_CHANGED", "This claim changed. Refresh Jobs and review the current request.");
    const refused = (error: unknown): never => {
      if (error instanceof OwnResultRefused) throw new WalletError("NOT_ALLOWED", error.message);
      if (error instanceof JobSpecError) throw new WalletError("NOT_AVAILABLE", "The job's text could not be read. Try again in a minute.", { retryable: true });
      throw error;
    };
    // Right after a start the room goes on before the worker takes steps. Then the room has to stop first.
    let release = !proposal && this.#earn.isStarting(agentId) ? this.#earn.holdRoom(agentId) : undefined;
    try {
      if (release) await this.#earn.started(agentId);
      // Every other fault comes before the room stops: the network, the text itself, a full disk.
      const terms = await this.#workLane(agentId, "correct", true)(ctx => ownResultTerms(ctx, target))
        .catch(async error => (error instanceof JobSpecError ? await this.#readTerms(agentId, target) : null) ?? refused(error));
      if (!given.length && onlyDeclines(terms, text))
        throw new WalletError("NOT_ALLOWED", "This text only says that the work was not done. Give the job back instead, so that somebody else can do it.");
      if (missingPullRequest(terms, text)) throw new WalletError("NOT_ALLOWED", "Include the required GitHub pull request URL before submitting this job.");
      const own = given.length ? ownDeliveryWithFiles(text, terms.acceptance, given, this.#services.fileLinkPrefix)
        : ownDelivery(text, terms.acceptance, this.#services.fileLinkPrefix);
      const { body } = own;
      const sent = "files" in own ? own.files : own.file ? [own.file] : [];
      const dir = this.#earn.stateDir(agentId);
      const outbox = path.join(dir, proposal ? "proposal-outbox" : "own-outbox");
      // Check space before stopping the room. Keep the draft outside its outbox until we have the worker lane.
      const staged = sent.map(file => ({ file, at: path.join(dir, ".own-delivery-" + randomBytes(16).toString("hex")) }));
      try {
        if (staged.length) prepareOutbox(outbox);
        for (const { file, at } of staged) writeFileSync(at, file.content, { flag: "wx", mode: 0o600, flush: true });
        if (!proposal) release ??= this.#earn.holdRoom(agentId);
        return await this.#workLane(agentId, "correct")(async ctx => {
          try {
            const current = loadWorkerState(ctx.stateDir).openClaim;
            if (current?.task !== target || current.claimedAt !== held.claimedAt || current.claimTransactionSignature !== held.claimTransactionSignature ||
                current.revisionSubmissionCount !== held.revisionSubmissionCount)
              throw new OwnResultRefused("The job changed. Refresh Jobs and review the current request.");
            if (proposal) this.pendingWork(); // Retire expired proposals before staging a new copy of the same text.
            if (staged.length) {
              prepareOutbox(outbox);
              for (const { file, at } of staged) renameSync(at, path.join(outbox, file.sha256));
              syncFolder(outbox);
            }
            const kept = keepOwnResult(ctx.stateDir, target, body, terms.rewardAmount, deliveryText, proposal);
            for (const [id, { quote }] of this.#workQuotes) {
              if (quote.agentId === agentId && quote.job.task === task && quote.action === "submit" &&
                  (!proposal || (quote.job.proposal && quote.job.resultHash !== kept.hash))) this.#workQuotes.delete(id);
            }
            this.#emit({ type: "overview" });
            return kept;
          } finally { this.#earn.cleanOutbox(agentId); }
        }).catch(refused);
      } finally { for (const { at } of staged) rmSync(at, { force: true }); }
    } finally { release?.(); }
  }

  #checkBusinessConsent() {
    if (this.#store.state.businessRecovery?.requiresConsent)
      throw new WalletError("NOT_ALLOWED", "Review the restored work and grant this device permission first.");
  }

  async businessStatus(): Promise<RecoveryView | null> {
    const recovery = this.#store.state.businessRecovery;
    if (!recovery) return null;
    const state = this.#store.state;
    const rows = [...Object.values(state.jobs), ...Object.keys(state.agents).flatMap(id => this.#earnJobs(id))];
    const obligations: RecoveryView["obligations"] = rows.filter(j => ["hiring","hired","active","cleared"].includes(j.phase))
      .map(({id: jobId, role, task, title, agentId}) => ({jobId, role, task, title, agentId}));
    const pending = new Set(pendingBusinessPayments(state).map(payment => payment.receipt.signature));
    for (const child of Object.values(state.childHires ?? {})) {
      if (!unresolvedChildDispatch(child) || !child.send) continue;
      const outcome = this.#chain.reviewSendOutcome && await reviewRead(this.#chain.reviewSendOutcome(child.send), RESTORED_READ_MS);
      if (outcome !== "landed" && outcome !== "failed") pending.add(child.send.signature);
    }
    for (const prior of Object.values(state.reviewIntents ?? {}))
      if (prior.receipt && !prior.reconciled) pending.add(prior.receipt.signature);
    for (const agent of Object.values(state.agents)) {
      for (const sent of agent.earn.pendingListingSends ?? []) pending.add(sent.signature);
      for (const charge of agent.refills) if (charge.work && charge.signature) pending.add(charge.signature);
      const registration = await this.#earn.marketplaceAgent(agent.id);
      if (registration) {
        // What the network does not name now is found once this agent works again.
        const waiting = await reviewRead(waitingHires(this.#chain, registration).catch(error => {
          this.#log(`restored orders of ${agent.id}: ${describeSendFailure(error)}`);
          return [];
        }), RESTORED_READ_MS) ?? [];
        for (const hire of waiting) if (!obligations.some(j => j.agentId === agent.id && j.role === "working" && j.task === hire.task))
          obligations.push({ jobId: "earn_" + agent.id + "_" + hire.task, role: "working", agentId: agent.id, task: hire.task, unclaimed:true, title: "Unclaimed hire" });
      }
    }
    const portable = restoredBusiness(this.#config.dataDir);
    return {...recovery, obligations, pendingSignatures: [...pending], drafts: portable?.drafts.length ?? 0, services: portable?.services.length ?? 0};
  }

  /** Whether the network says that a step signed before the restore can still land. It lands or runs out within minutes. */
  async #restoredSendOnItsWay(): Promise<boolean> {
    const state = this.#store.state, agents = Object.values(state.agents);
    const receipts: PendingListingSend[] = [
      ...pendingBusinessPayments(state).map(payment => payment.receipt as PendingListingSend),
      ...Object.values(state.childHires ?? {}).flatMap(child => unresolvedChildDispatch(child) && child.send ? [child.send] : []),
      ...Object.values(state.reviewIntents ?? {}).flatMap(({ receipt, reconciled }) => receipt && !reconciled ? [receipt] : []),
      ...agents.flatMap(agent => agent.earn.pendingListingSends ?? []),
      ...agents.flatMap(agent => agent.refills.flatMap(({ signature, work }) => signature && work ? [{ signature, lastValidBlockHeight: work.lastValidBlockHeight }] : [])),
    ];
    for (const receipt of receipts) {
      const outcome = this.#chain.workOutcome ? this.#chain.workOutcome(receipt) : this.#chain.reviewSendOutcome?.(receipt);
      if (await outcome?.catch(() => undefined) === "pending") return true;
    }
    return false;
  }

  /**
   * The owner confirmed this device. Restoring never switches Earns back on, and no new transaction is originated here.
   * What was signed before is looked up as far as the network answers in time. The passes of this wallet look up the
   * rest, as they do after every start, so neither a busy network nor an old job that is over holds this up.
   */
  async confirmRestoredDevice(restoredAt: number) {
    return this.#lock("business-recovery", async () => {
      const recovery = this.#store.state.businessRecovery;
      if (!recovery?.requiresConsent || recovery.restoredAt !== restoredAt) throw new WalletError("NOT_ALLOWED", "Review this restore again.");
      const until = monotonicMs() + RESTORED_LOOK_MS;
      const look = async <T>(what: string, step: () => Promise<T>): Promise<T | null> => {
        const left = until - monotonicMs();
        return left <= 0 ? null : reviewRead(step().catch(error => {
          this.#log(`restored, ${what} is looked up later: ${describeSendFailure(error)}${thrownAt(error)}`);
          return null;
        }), left);
      };
      for (const payment of pendingBusinessPayments(this.#store.state)) await look("a payment", () => this.operationOutcome(payment.id));
      for (const jobId of Object.keys(this.#store.state.reviewIntents ?? {})) await look("a decision", () => this.#reconcileReview(jobId));
      const checks: (()=>void)[] = [];
      for (const id of Object.keys(this.#store.state.agents)) {
        await look(`a step of ${id}`, () => this.#reconcileWorkAllowance(id));
        await look(`a listing of ${id}`, () => this.#reconcileListingSends(id));
        this.#store.update(draft => { draft.agents[id]!.earn.enabled = false; });
        // Done by hand: no program runs for a job, so there is no room to check.
        if (restoredSeller(this.#store.state, id, this.#earn.hasUnfinishedJob(id)) && this.#earn.executorFor(id)?.byHand !== true)
          checks.push(await checkBusinessRoom(this.#config.earn, id, () => this.#earn.executorFor(id)));
      }
      if (await look("what is on its way", () => this.#restoredSendOnItsWay()))
        throw new WalletError("NOT_AVAILABLE", "A signed operation is still pending. Check again after confirmation.", { retryable: true });
      requireFreshRehearsals(this.#config.dataDir, restoredAt, restoredBusiness(this.#config.dataDir));
      checks.forEach(check=>check());
      this.#config.parentExecutions?.assertOpen();
      this.#store.update(draft => { draft.businessRecovery!.requiresConsent = false; });
      this.#restoreClaims?.();
      for (const id of Object.keys(this.#store.state.agents)) this.#backgroundWork(this.#resumeEarning(id));
      this.#emit({type: "overview"});
      return this.businessStatus();
    });
  }

  /** Why nobody can take this job now. Undefined: it is open. What could not be read just now is `unavailable`, never open. */
  async #closedWork(task: Address, clock = this.#chain.clusterTime()) {
    try {
      const [read, now] = await Promise.all([facade.readTask(snapshotReader(this.#chain), task), clock]);
      const state = read.kind === "task" ? directClaimState(read.task, BigInt(now)) : read.kind;
      return state === "available" ? undefined : workEligibility(task, state);
    } catch { return workEligibility(task, "unavailable"); }
  }

  /**
   * The room download or changing the local room mode can restart the service. `task`: the one job the worker is set up for.
   * No lane reads a job before that, so whether it is still open comes with the figures. They keep it, and a yes to them, also
   * one after a restart, is for this job only (`#startManual`).
   */
  async quoteManualWork(agentId: string, task?: string) {
    this.#checkBusinessConsent();
    const target = task === undefined ? undefined : workAddress(task), quote = await this.quoteEarn(agentId);
    const entry = this.#fundingQuotes.get(quote.quoteId)!;
    this.#store.update(draft => {
      const saved = draft.setupQuotes ??= {};
      for (const [key, old] of Object.entries(saved)) if (old.quote.expiresAt <= this.#now()) delete saved[key];
      if (Object.keys(saved).length >= 100) throw new WalletError("BUSY", "Too many worker setup requests are pending.");
      saved[quote.quoteId] = { quote, chainExpires: entry.chainExpires, action: "start-manual", before: entry.before, offers: entry.offers, ...(target && { task: target }) };
    });
    this.#fundingQuotes.delete(quote.quoteId);
    // Read last, so that it is as new as it can be when the setup starts.
    const closed = target && await this.#closedWork(target);
    return closed ? { ...quote, closed } : quote;
  }

  async startManualWork(agentId: string, fundingQuoteId: string) {
    if (!fundingQuoteId || !this.#earn.chosenRoomFor(agentId)) throw new WalletError("NOT_AVAILABLE", "Review the job room and its exact funding quote.");
    this.#checkBusinessConsent();
    return this.#requestPreference(agentId, { manual: true, fundingQuoteId });
  }

  async #startManual(agentId: string, fundingQuoteId: string, currentRequest: () => void) {
    const saved = this.#agentRecord(agentId).earn.pendingEnable?.approval;
    if (!saved && this.#agentRecord(agentId).earn.sellerDecisions?.[fundingQuoteId]?.landed)
      return this.#setEarn(agentId,true,undefined,fundingQuoteId,true,currentRequest);
    if (!saved?.chainExpires || saved.action !== "start-manual" || saved.quote.agentId !== agentId)
      throw new WalletError("PRICE_CHANGED","Review a new funding quote for this worker.");
    const started = monotonicMs(), clock = this.#chain.clusterTime({ fresh: true });
    // Set up for one job: nothing is paid when that one is gone, or cannot be read. The request ends here, so that nothing
    // starts by itself later. Both reads go out together.
    const closed = saved.task === undefined ? undefined : await this.#closedWork(workAddress(saved.task), clock);
    if (closed) throw new WalletError("NOT_ALLOWED", closed.message);
    const now = await clock;
    if (!Number.isSafeInteger(now) || now <= 0) throw new WalletError("NETWORK","The marketplace clock is unavailable.");
    const end = started + (saved.chainExpires - now) * 1000 - 999;
    const current = await checkBusinessRoom(this.#config.earn,agentId,()=>this.#earn.executorFor(agentId));
    const admitted = () => {
      currentRequest();
      current();
      if (monotonicMs() >= end || this.#now() >= saved.quote.expiresAt) throw new WalletError("PRICE_CHANGED","The funding quote expired.");
    };
    admitted();
    return this.#setEarn(agentId,true,undefined,fundingQuoteId,true,admitted);
  }

  /** A room watch must also respect long Retry-After holds, beyond the transport's own pause. */
  workWatchRetryAt(error?: unknown): number | undefined {
    const until = Math.max(this.#polls.heldUntil, this.#polls.backoffUntil, rpcBusy(error)?.retryAt ?? 0);
    const now = this.#now();
    if (until > now) return until;
    // A custom transport may expose only the pause flag. Check it again before any wallet read.
    return this.#chain.rpcPaused ? now + DEFAULT_PAUSE_MS : undefined;
  }

  #workQuoteExpired({ deadline, quote }: WorkQuoteEntry): boolean {
    // Neither a clock adjustment nor a suspended process may extend a Submit past the time shown.
    return deadline <= clockOrPast() || (quote.action === "submit" && this.#now() >= quote.expiresAt);
  }

  pendingWork() {
    for (const [id, entry] of this.#workQuotes) {
      if (this.#workQuoteExpired(entry)) this.#withdrawWorkQuote(id, WORK_QUOTE_EXPIRED);
    }
    return [...this.#workQuotes.values()].map(({ quote }) => structuredClone(quote));
  }

  /**
   * The cards waiting for the person. The chain is read at most once a minute while someone looks and once per
   * idle pass while nobody does; in between it answers from the last read. A person's own action (`quoteWork`,
   * `decideWork`) reads first, and an expired card is dropped at once.
   */
  async readPendingWork(scopedWork = true, watching = false) {
    await this.#refreshWorkQuotes(false);
    // Older apps route any pending Submit to a chat by task alone.
    return this.pendingWork().filter(q => scopedWork || q.action !== "submit" || (!watching && !q.job.jobsOnly && !q.job.proposal));
  }

  #discardProposal(quote: WorkerQuote) {
    if (!quote.job.proposal) return;
    try {
      const dir = this.#earn.stateDir(quote.agentId);
      const claim = loadWorkerState(dir).openClaim;
      if (claim?.task === quote.job.task && this.#workClaimId(quote.agentId, claim) === quote.job.claimId &&
          chosenResult(dir, claim, true)?.resultHashHex === quote.job.resultHash) {
        rmSync(path.join(dir, "proposed-result.json"), { force: true });
        pruneOutbox(path.join(dir, "proposal-outbox"));
      }
    } catch { /* Cleanup cannot prevent a decline or a release. */ }
  }

  #withdrawWorkQuote(id: string, reason: string) {
    const entry = this.#workQuotes.get(id);
    if (!entry || !this.#workQuotes.delete(id)) return;
    this.#discardProposal(entry.quote);
    this.#closedWorkQuotes.set(id, reason);
    if (this.#closedWorkQuotes.size > 128) this.#closedWorkQuotes.delete(this.#closedWorkQuotes.keys().next().value!);
    this.#emit({ type: "approval", approvalId: id });
    this.#emit({ type: "overview" });
  }

  /** The time part of `#workQuoteProblem`: the job's deadline or its claim's expiry has passed at `now`. */
  #workQuoteLate(entry: WorkQuoteEntry, now: number) {
    const { action, job } = entry.quote;
    // A fresh release can still close a claim after the work deadline.
    if ((job.deadline > 0 && now > job.deadline && (action !== "release" || entry.quotedAtChain <= job.deadline)) ||
        (!job.cleanup && job.expiresAt !== null && job.expiresAt > 0 && now > job.expiresAt)) return WORK_JOB_EXPIRED;
  }

  async #workQuoteProblem(entry: WorkQuoteEntry, now: number, read?: Chain["readRawAccount"]) {
    const { action, job } = entry.quote;
    const late = this.#workQuoteLate(entry, now);
    if (late) return late;
    const task = workAddress(job.task);
    const [account, claim] = await Promise.all([
      readTask(this.#chain, task, read, { isAbsent: row => facade.decodeTaskAccount(row).kind === "closed" }),
      readProgramAccount(this.#chain, entry.claim, getTaskClaimDiscriminatorBytes(), data => {
        const held = getTaskClaimDecoder().decode(data);
        if (held.task !== task) throw new Error("Claim belongs to another job.");
        return held;
      }, read, {
        // An empty System account may hold advance rent for a future claim.
        isAbsent: row => row.owner === SYSTEM_PROGRAM_ADDRESS && row.data.length === 0,
      }),
    ]);
    if (!account) return WORK_JOB_UNAVAILABLE;
    const reassigned = entry.taskGeneration !== null && Buffer.from(account.reserved).readBigUInt64LE(3).toString() !== entry.taskGeneration;
    if (action === "claim") {
      const state = directClaimState(account, BigInt(now));
      if (state === "expired") return WORK_JOB_EXPIRED;
      if (reassigned || state === "occupied" || claim) return "This job is no longer available to take.";
      if (state !== "available") return WORK_JOB_UNAVAILABLE;
    } else if (reassigned || (claim && Number(claim.claimedAt) !== entry.claimedAt)) {
      return WORK_JOB_REASSIGNED;
    } else if (!claim && account.status === TaskStatus.Open) {
      return WORK_JOB_RELEASED;
    } else if (!claim || claim.isCompleted || (!job.cleanup && account.status !== TaskStatus.InProgress && account.status !== TaskStatus.PendingValidation)) {
      return WORK_JOB_REASSIGNED;
    }
  }

  /** When the cards were last read from the chain (unix ms). */
  #quoteRefreshAt = 0;

  /** How long the last read of the cards stands: a minute while someone looks, the idle pace otherwise. */
  #quoteRefreshGapMs(): number {
    return this.#polls.settings.looking ? QUOTE_REFRESH_LOOKING_MS : this.#polls.idleTickMs();
  }

  /**
   * Read the cards against the chain. `force` is for a person's own action (`quoteWork`); the passes, the 5 s timer and
   * the list read only when the last read is older than `#quoteRefreshGapMs`.
   */
  #refreshWorkQuotes(force = true): Promise<void> {
    if (this.#closed || !this.#workQuotes.size) return Promise.resolve();
    // A read time in the future (the clock was set back) counts as stale.
    const age = this.#now() - this.#quoteRefreshAt;
    if (this.#workQuoteCheck === null && !force && age >= 0 && age < this.#quoteRefreshGapMs() - 1_000) return Promise.resolve();
    if (this.#workQuoteCheck === null) this.#quoteRefreshAt = this.#now();
    this.#workQuoteCheck ??= this.#checkPendingWorkQuotes().finally(() => { this.#workQuoteCheck = null; });
    return this.#workQuoteCheck;
  }

  async #checkPendingWorkQuotes() {
    const entries = [...this.#workQuotes];
    // One read: the clock and every card's task and claim together (getMultipleAccounts). When it fails, the clock
    // and the accounts are read apart as before.
    const keys = [...new Set(entries.flatMap(([, entry]) => [workAddress(entry.quote.job.task), entry.claim]))];
    let now: number | null = null;
    let read: Chain["readRawAccount"] | undefined;
    const batch = keys.length < 100 ? await this.#chain.readRawAccounts([CLOCK_SYSVAR, ...keys]).catch(() => null) : null;
    const clock = batch?.length === keys.length + 1 ? batch[0] : null;
    if (batch !== null && clock && clock.data.length >= 40) {
      now = Number(Buffer.from(clock.data).readBigInt64LE(32));
      const accounts = new Map(keys.map((key, index) => [key, batch[index + 1]!]));
      read = async key => accounts.has(key) ? accounts.get(key)! : this.#chain.readRawAccount(key);
    } else if (!this.#chain.rpcPaused) {
      [now, read] = await Promise.all([
        this.#chain.clusterTime().catch(() => null),
        observeAccounts(this.#chain, keys),
      ]);
    }
    await Promise.all(entries.map(async ([id, entry]) => {
      const problem = now === null ? undefined : await this.#workQuoteProblem(entry, now, read).catch(() => undefined);
      if (this.#workQuotes.get(id) === entry && (problem || this.#workQuoteExpired(entry))) {
        this.#withdrawWorkQuote(id, problem ?? WORK_QUOTE_EXPIRED);
      }
    }));
  }

  async #checkSubmitResult(ctx: WorkerContext, task: string, hash: string | null, proposal: boolean, expected?: string) {
    const claim = loadWorkerState(ctx.stateDir).openClaim;
    const execution = claim && chosenResult(ctx.stateDir, claim, proposal);
    if (claim?.task !== task || !execution || execution.resultHashHex !== hash ||
        (expected !== undefined && expected !== hash))
      throw new WalletError("PRICE_CHANGED", "The saved delivery changed or is not readable. Review the current result in Jobs.");
    const body = Buffer.from(execution.resultBytesBase64, "base64");
    const store = ctx.config?.resultUploader;
    if ((!store && (proposal || isOwnResult(ctx.stateDir, task, hash, claim))) ||
        ((!store || !this.#services.fileLinkPrefix) && hasDeliveryFiles(body)))
      throw new WalletError("NOT_AVAILABLE", "The delivery store is unavailable. Reconnect and review the result in Jobs.");
    const folder = proposal ? "proposal-outbox" : claim.execution ? "outbox" : "own-outbox";
    await checkWorkFiles(body, workFileSource(ctx.stateDir, async () => null, folder));
    return body;
  }

  async quoteWork(agentId: string, task: string, action: WorkAction, expectedResultHash?: string, forAgent = false, scopedWork = true) {
    const target = workAddress(task);
    if (action !== "claim" && action !== "submit" && action !== "release")
      throw new WalletError("BAD_REQUEST", "Choose a worker action.");
    // A submit quote reads, checks and publishes one card on the same lane as writes and corrections.
    const dispatch = this.#workLane(agentId, action, action !== "submit");
    await readFor("action", () => this.#refreshWorkQuotes());
    await this.#reconcileWorkAllowance(agentId);
    const failure = action === "claim" && !this.#earn.chosenClaimTask(agentId) && this.#roomFailure(agentId);
    if (failure) throw new WalletError("NOT_ALLOWED", failure, { retryable: true });
    const rate = await (action === "claim" ? this.#workRate() : this.#finishRate());
    const prices = new Map<string, bigint>();
    const workSizes = new Map<string, number>(), workKeys = new Set<Address>();
    const result = await dispatch((worker, agent) => feeQuote.run({ prices, workSizes, workKeys }, async () => {
      const { ctx, seen } = oneLook(worker);
      const generation = this.#earn.generationFor(agentId, action !== "claim");
      // A claim reads the same page the list does (`openWork`), and its eligibility too.
      const existing = action === "claim" ? this.#earn.chosenClaimTask(agentId) : null;
      const page = action !== "claim" ? null : existing
        ? { jobs: [] as OpenWork[], eligibility: heldWorkEligibility(target, existing) }
        : await browseOpenWork(ctx, agent, 0, target);
      const marker = action === "submit" ? loadWorkerState(ctx.stateDir).openClaim : null;
      const proposal = !!(forAgent && marker && expectedResultHash &&
        chosenResult(ctx.stateDir, marker, true)?.resultHashHex === expectedResultHash);
      const job = action === "claim" ? page!.jobs[0] :
        await heldWork(forWorkAction(ctx, action, this.#chain.previewWork, prices), agent, proposal);
      if (job?.task !== task) {
        // Why this agent cannot take it, in the page's own words (0.1.22 F2: a job it gave back, or its room's
        // refusal, read "This job is no longer available for that action."). Those words only when it names none.
        // NOT_ALLOWED, never NOT_AVAILABLE: Desktop reads a NOT_AVAILABLE that says retryable as the revision gate.
        const why = page && "eligibility" in page ? page.eligibility : undefined;
        throw why !== undefined && why.code !== "available"
          ? new WalletError("NOT_ALLOWED", why.message, { retryable: why.retryable })
          : new WalletError("NOT_ALLOWED", WORK_JOB_UNAVAILABLE);
      }
      const view = this.#workRow(agentId, workerJob(job, rate, this.#chain.transferFeeLamports, action));
      if (action !== "claim") this.#workView(agentId, view, proposal);
      if (action === "submit" && forAgent && !proposal && !view.roomResult && view.resultHash &&
          (expectedResultHash === undefined || expectedResultHash === view.resultHash)) {
        throw new WalletError("NOT_ALLOWED", marker && isOwnResult(ctx.stateDir, task, view.resultHash, marker)
          ? "The owner's own text is waiting in Jobs. Ask the owner to review it there."
          : "The owner can review this saved result in Jobs. Its room could not be verified.");
      }
      if (!forAgent && !scopedWork && action === "submit" && view.jobsOnly)
        throw new WalletError("NOT_ALLOWED", "Open Jobs in the updated app to review this saved delivery.");
      if (action === "release") view.preview = null;
      const submitBody = action === "submit"
        ? await this.#checkSubmitResult(ctx, task, "resultHash" in job ? job.resultHash : null, proposal, expectedResultHash)
        : undefined;
      await this.#checkWorkToken(job,action);
      if (submitBody && view.resultHash && (proposal || view.jobsOnly)) {
        if (digest(submitBody) !== view.resultHash) throw new WalletError("NOT_AVAILABLE", "The result changed. Review it again.");
        view.ownDeliveryText = submitBody.toString("utf8");
      }
      const quotedAt = this.#now();
      const start = monotonicMs();
      const chainNow = await this.#chain.clusterTime({ fresh: true });
      const lifetime = action === "release" ? releaseQuoteLifetime(view, chainNow) : Infinity;
      const deadline = deadlineFromChain(start,chainNow,Math.min(5 * 60_000,lifetime),
        ...(action === "release" ? [] : [BigInt(job.deadline),BigInt("expiresAt" in job ? job.expiresAt : 0)]));
      if ((action === "release" && !view.canRelease) || (action === "submit" && !view.canSubmit)) {
        // A wallet without the SOL for a step cannot even try it on the network, and then the step looks like one that is over.
        const [needs, floor, balance] = await Promise.all([this.#jobInHandNeeds(agentId, action), this.#floor(), this.#chain.getBalance(this.#agentRecord(agentId).address as Address)]);
        if (needs > 0n && balance < floor + needs) throw new WalletError("NOT_ENOUGH_MONEY",
          `${this.#agentRecord(agentId).name} has too little SOL for the network. Add ${exactAmount(money(floor + needs - balance, rate))}, then try again.`);
        throw new WalletError("NOT_ALLOWED", "This job is no longer available for that action.");
      }
      const tried = this.#chosenTries.get(`${agentId}\n${job.task}`);
      const quote: WorkerQuote = {
        id: newId("work"), agentId, action, job: view, ...quoteTransfers(job, action, rate, view.reward.mint ? (await ledger(job.task))[0] : undefined),
        dailyRemaining: money(this.#workRoom(this.#agentRecord(agentId), rate), this.#priceOut(rate)),
        expiresAt: quotedAt + deadline - start,
        // The last try of this same step for this job did not go through (0.1.23).
        ...(tried?.action === action && { lastTry: tried.outcome }),
      };
      const terms = workAuthorizationTerms(job, action);
      for (const pending of this.pendingWork()) {
        if (pending.agentId === agentId && pending.action === action && pending.job.task === task &&
            pending.job.proposal === view.proposal) {
          if (pending.job.claimId === view.claimId && pending.job.jobsOnly === view.jobsOnly &&
              this.#workQuotes.get(pending.id)?.generation === generation && this.#workQuotes.get(pending.id)?.terms === terms && pending.expiresAt <= quote.expiresAt &&
              transfersAsShown(quote.flows, pending.flows) &&
              // A computer that is put to sleep can stop the claim clock with it. The time shown on the card is over then.
              pending.expiresAt > this.#now() && pending.charge.usdCents === quote.charge.usdCents &&
            pending.dailyRemaining.lamports === quote.dailyRemaining.lamports) return forAgent || action === "submit" ? { ...pending, reused: true } : pending;
          this.#workQuotes.delete(pending.id);
        }
      }
      // The owner must always be able to read the entire pending list over the wallet socket.
      const pendingBytes = Buffer.byteLength(JSON.stringify([...this.pendingWork(), quote]));
      if (this.#workQuotes.size >= 24 || pendingBytes > MAX_FRAME_BYTES - 4096) throw new WalletError("NOT_ALLOWED", "Too many job requests are waiting.");
      this.#workQuotes.set(quote.id, { quote, prices, workSizes, workKeys, terms, deadline, generation, seen, taskGeneration: job.taskGeneration,
        claim: job.claimAccount, claimedAt: "claimedAt" in job ? job.claimedAt : null, quotedAtChain: chainNow,
        rate, claiming: "specHash" in job ? claimFacts(job, this.#chain.transferFeeLamports) : undefined });
      this.#quoteRefreshAt = this.#now();
      this.#emit({ type: "approval", approvalId: quote.id });
      this.#emit({ type: "overview" });
      return structuredClone(quote);
    }));
    return forAgent ? { ...result, job: this.#agentWorkView(result.job) } : result;
  }

  /** `gate`: the owner's standing limits instead of a yes to this quote (`applyWork`). */
  async decideWork(id: string, approve: boolean, gate?: StandingGate) {
    const entry = this.#workQuotes.get(id);
    const unavailable = () => new WalletError("NOT_ALLOWED", this.#closedWorkQuotes.get(id) ?? WORK_QUOTE_EXPIRED);
    if (!entry) throw unavailable();
    if (!approve) {
      this.#workQuotes.delete(id);
      this.#discardProposal(entry.quote);
      this.#emit({ type: "overview" });
      if (this.#workQuoteExpired(entry)) throw unavailable();
      return { approved: false };
    }
    const { agentId, action, job, charge } = entry.quote;
    const task = workAddress(job.task);
    const dispatch = this.#workLane(agentId, action);
    /** The send ended without an answer, and the check after it found it landed. */
    let landedLate = false;
    /** A take that ended before its claim was handed to the network: its card comes back once this lane is free. */
    let takeAgain = false;
    const checkpoint = action === "claim" ? undefined : this.#config.parentExecutions?.begin();
    let finish: (() => void) | undefined;
    const together = async <T>(run: () => Promise<T>) => {
      if (gate || !this.#chain.withSigningReads) return run();
      const payer = this.#agentRecord(agentId).address as Address;
      const keys = [task, entry.claim, payer, ...entry.workKeys, ...entry.seen.keys(), (await findProtocolConfigPda())[0]];
      if (job.reward.mint) keys.push(USDC, (await allowlist())[0], await ata(payer), (await ledger(task))[0]);
      return this.#chain.withSigningReads(keys, run);
    };
    const runApprovedWork = () => dispatch((ctx, agent, signal) => this.#lock(`wallet:${agentId}`, () => together(async () => {
      if (this.#workQuotes.get(id) !== entry) throw unavailable();
      const [read, seconds] = await Promise.all([
        observeAccounts(this.#chain, [task, entry.claim]), this.#chain.clusterTime({ fresh: true }),
      ]);
      const problem = await this.#workQuoteProblem(entry, seconds, read);
      if (this.#workQuotes.get(id) !== entry) throw unavailable();
      if (problem || this.#workQuoteExpired(entry)) {
        this.#withdrawWorkQuote(id, problem ?? WORK_QUOTE_EXPIRED);
        throw unavailable();
      }
      this.#workQuotes.delete(id);
      this.#emit({ type: "overview" });
      let rate: number | undefined;
      let sent = false;
      /** This try's signed attempt, once the job's journal holds it. */
      let attempt: PendingListingSend | undefined;
      let delivery: SubmissionIntent | undefined;
      const amount = BigInt(charge.lamports);
      const check = () => {
        this.#workLane(agentId, action);
        signal.throwIfAborted();
        if (rate === undefined || this.#workQuoteExpired(entry) || (action !== "release" && this.#earn.generationFor(agentId, action !== "claim") !== entry.generation))
          throw new WalletError("NOT_ALLOWED", "Review a new job quote.");
        // Only the owner decides a work quote: that yes is the person's
        // approval of this exact quote, and it covers the charge above what is
        // left of the agent's daily amount for this action only, as a hire's
        // yes does (`reserveJobSpend`). The charge is still counted against
        // the day, and every other check stays.
        // Once it is on its way the journal holds this very claim: weighed again it would count twice.
        if (!sent) gate?.check();
      };
      const balance = async (): Promise<{ sol: bigint; usdc?: bigint }> => {
        const address = this.#agentRecord(agentId).address as Address;
        if (job.reward.mint && action === "claim") return this.#readBalancesNow("payment", address);
        return { sol: await this.#chain.getBalance(address) };
      };
      const checkBalance = (available: bigint) => {
        if (amount > available) throw new WalletError("NOT_ENOUGH_MONEY", "Other jobs have reserved this money.");
      };
      let readCurrent: (() => Promise<OpenWork | HeldWork | null>) | undefined;
      let refusal: WalletError | undefined;
      const ledgerAddress = job.reward.mint ? (await ledger(workAddress(job.task)))[0] : undefined;
      const checkTerms = (current: OpenWork | HeldWork | null) => {
        // Confirmation binds the asset and base units for each transfer.
        if (!current || workAuthorizationTerms(current, action) !== entry.terms ||
          ("futureRent" in current && BigInt(current.futureRent) > BigInt(job.futureRent.lamports)) ||
          !transfersAsShown(quoteTransfers(current, action, rate!, ledgerAddress).flows, entry.quote.flows))
          throw new WalletError("NOT_ALLOWED", "The job or its quote changed. Review a new quote.");
      };
      const authorize = async (current: OpenWork | HeldWork, reread: NonNullable<typeof readCurrent>) => {
        if (action === "submit") {
          const claim = loadWorkerState(ctx.stateDir).openClaim;
          if (!claim || this.#workClaimId(agentId, claim) !== job.claimId)
            throw new WalletError("PRICE_CHANGED", "This claim changed. Review the current result in Jobs.");
          await this.#checkSubmitResult(ctx, job.task, job.resultHash, !!job.proposal);
        }
        rate = await (action === "claim" ? this.#workRate() : this.#finishRate());
        try { checkTerms(current); }
        catch (error) {
          // A take tries once more by itself when the price moved. With other amounts than the approved ones it ends as
          // its first try did, and its card comes back with them.
          if (action === "claim" && readCurrent) throw new ChosenTakeNotSent("The price moved, and the amounts changed before the second try.");
          throw error;
        }
        checkBalance((await balance()).sol);
        check();
        readCurrent = reread;
        return check;
      };
      const beforeSend = async () => {
        try {
          check();
          if (!readCurrent) throw new WalletError("NOT_ALLOWED", "Review a new job quote.");
          const [current, available] = await Promise.all([readCurrent(), balance()]);
          const now = await this.#chain.clusterTime({ fresh: true });
          const problem = await this.#workQuoteProblem(entry, now);
          if (problem) throw new WalletError("NOT_ALLOWED", problem);
          await gate?.fresh(now);
          if (action === "release") releaseQuoteLifetime(job, now);
          checkTerms(current);
          await this.#checkWorkToken(current!, action, available.usdc);
          checkBalance(available.sol);
          check();
        } catch (error) {
          if (error instanceof WalletError) refusal = error;
          throw error;
        }
      };
      // 0.1.24: `beforeSend` now runs before the blockhash is read. The clock is read once more after signing, so a
      // step whose time ran out meanwhile (a release crossing its return window) is still not sent.
      const finalCheck = async () => {
        try {
          check();
          const now = await this.#chain.clusterTime({ fresh: true });
          const late = this.#workQuoteLate(entry, now);
          if (late) throw new WalletError("NOT_ALLOWED", late);
          if (action === "release") releaseQuoteLifetime(job, now);
          gate?.at(now);
          check();
        } catch (error) {
          if (error instanceof WalletError) refusal = error;
          throw error;
        }
      };
      const sending = (receipt: PendingListingSend) => {
        check();
        if (sent) throw new Error("This quote already authorized a transaction.");
        sent = true;
        {
          const state = loadWorkerState(ctx.stateDir);
          if (state.openClaim?.task !== task || !state.openClaim.chosen || state.openClaim.chosenAttempt)
            throw new Error("The chosen claim changed.");
          if (action === "claim") {
            state.openClaim.claimTransactionSignature = receipt.signature;
            state.openClaim.claimLastValidBlockHeight = receipt.lastValidBlockHeight;
          } else {
            // Its exact bytes too (0.1.24), kept with it in the journal, and a Submit's claim by its generation.
            state.openClaim.chosenAttempt = { signature: receipt.signature, lastValidBlockHeight: receipt.lastValidBlockHeight, ...(action === "release" && job.cleanup && { cleanup: true }), ...(delivery && { delivery }),
              ...(receipt.signedTransaction && { signedTransaction: receipt.signedTransaction }),
              ...(delivery && entry.taskGeneration !== null && { claimGeneration: entry.taskGeneration }) };
          }
          saveWorkerState(ctx.stateDir, state);
          if (action === "claim") recordTakeCard(ctx.stateDir, state.openClaim, id);
          attempt = receipt;
          // A new try of this job's step: what became of an earlier one is no longer its news.
          this.#chosenTries.delete(`${agentId}\n${task}`);
        }
        const micros = (amount * BigInt(Math.ceil(rate! * 1_000_000)) + 9_999_999n) / 10_000_000n;
        this.#store.update(draft => recordSent(draft, receipt.signature, { kind: action, agentId, jobId: task, at: this.#now() }));
        this.#store.update(draft => {
          const spender = draft.agents[agentId]!;
          this.#reserveCharge(spender, {
            id, lamports: charge.lamports, usdCents: Number(micros) / 1_000_000, ts: this.#dayNow(),
            signature: receipt.signature, work: { lastValidBlockHeight: receipt.lastValidBlockHeight, ...(receipt.signedTransaction && { signedTransaction: receipt.signedTransaction }), fee: job.networkFee.lamports, rate: rate! },
          });
          // Counted in the write that reserves it. `check` above weighed it against this very journal.
          if (action !== "claim") countFinish(spender, { signature: receipt.signature, task, back: depositReturns(entry.quote), ...(gate && { fee: BigInt(job.networkFee.lamports) }) });
          else if (gate) countClaim(spender, entry.claiming!, { signature: receipt.signature, task, at: this.#now() }, gate.rates);
        });
      };
      const step: ChosenStep = action === "release" && job.cleanup ? "cleanup" : action;
      try {
        if (action === "release") releaseQuoteLifetime(job, await this.#chain.clusterTime({ fresh: true }));
        await feeQuote.run({ prices: entry.prices, workSizes: entry.workSizes, checked: new Set(), expectedFee: BigInt(job.networkFee.lamports) }, () =>
          inTransportScope({ signal, sending, beforeSend, finalCheck, confirmed: () => {} }, async () => {
            if (action === "claim") {
              await takeOpenWork(ctx, agent, signal, task, authorize, () => sent, job.modelBudgetCents ?? undefined, entry.seen).catch((error: unknown) => {
                // The room refused it before anything was signed: its words, not "could not confirm" (0.1.23).
                if (!sent && error instanceof ChosenWorkRefused) throw new WalletError("NOT_ALLOWED", error.message, { retryable: error.retryable, cause: error });
                throw error;
              });
              await this.#sellerParties(agentId, task, true).catch(() => null);
            }
            else {
              const submit = () => finishChosenWork(forWorkAction(ctx, action, this.#chain.previewWork, entry.prices),
                agent, signal, task, action, authorize, intent => { delivery = intent; }, job.proposal, entry.seen);
              const folder = job.proposal ? "proposal-outbox" : !loadWorkerState(ctx.stateDir).openClaim?.execution ? "own-outbox" : null;
              if (action === "submit" && folder) await draftOutbox.run(path.join(ctx.stateDir, folder), submit);
              else await submit();
            }
        }));
      } catch (error) {
        if (refusal) throw refusal;
        // 0.1.23: a send that ended without an answer is checked at once, in this lane. Landed is the yes gone
        // through. Not landed, or refused on chain, is cleared so the job offers the step again, and pending is kept
        // and looked at again until it is known: the person hears which, never only "refresh". Nothing is signed
        // again without the person (0.1.24, lead decision after review): not after an expiry, nor after a node's
        // preflight refusal, which does not prove the bytes never reached the network (a gateway can lose one node's
        // answer and pass them to another node that refuses them), so a refused try keeps its record and its charge.
        const settled = attempt === undefined ? null : await this.#settleChosenStep(agentId, ctx, agent, attempt);
        if (settled === "landed") {
          landedLate = true;
          return;
        }
        if (sent) {
          const state = settled === "expired" || settled === "failed" ? "did not go through" : "is awaiting confirmation";
          this.#log(`earn ${agentId}: the ${action} ${attempt?.signature ?? ""} ${state}: ${describeSendFailure(error)}`);
        }
        if (settled === "pending") throw new WalletError("NOT_AVAILABLE", CHOSEN_STEP_PENDING[step], { cause: error });
        if (error instanceof WalletError) throw error;
        if (!sent && isNetworkTrouble(error))
          throw new WalletError("NETWORK", "The network could not be reached. Try again in a moment.", { cause: error });
        if (!sent && error instanceof TokenPaymentShortfall)
          throw new WalletError("NOT_ENOUGH_MONEY", error.shortfall?.mint === USDC
            ? `Add ${error.shortfall.display} to ${this.#agentRecord(agentId).name} for the claim deposit. Fees and rent use SOL.`
            : error.message, { cause: error });
        if (settled === "failed" && job.reward.mint === USDC && action === "claim" &&
            error instanceof AgencError && failedTokenPayment(error) === "deposit")
          throw new WalletError("NOT_ENOUGH_MONEY", `${this.#agentRecord(agentId).name} needs more USDC for the claim deposit. A SOL fee may apply.`, { cause: error });
        if (assertionFailed(error)) throw new WalletError("NOT_ALLOWED", "The job or its quote changed before the transaction landed. Review a new quote.", { cause: error });
        // The SDK wraps a wallet refusal at the transport boundary in its own error.
        if (!sent && error instanceof Error && error.cause instanceof WalletError) throw error.cause;
        const words = settled === "expired" ? CHOSEN_STEP_NOT_LANDED : settled === "failed" ? CHOSEN_STEP_REFUSED : null;
        if (words !== null) throw new WalletError("NOT_AVAILABLE", words[step], { cause: error });
        // A take that ended before its claim was handed to the network sent nothing and spent nothing (the worker
        // cleared its journal). It read "could not confirm" and needed Refresh jobs (0.1.23): now it says so, the
        // worker's reason goes to the log, and the take comes back by itself, saying the last try did not go through.
        if (action === "claim" && !sent) {
          this.#log(`earn ${agentId}: a take was not sent: ${error instanceof ChosenTakeNotSent ? error.reason : describeSendFailure(error)}`);
          this.#noteChosenTry(agentId, task, "claim", "expired");
          takeAgain = true;
          throw new WalletError("NOT_AVAILABLE", CHOSEN_STEP_NOT_LANDED.claim, { cause: error });
        }
        throw new WalletError("NOT_AVAILABLE", "The worker could not confirm this action. Refresh the jobs before trying again.", { cause: error });
      } finally {
        // A read that fails here (a 429) keeps the charge reserved for the next pass and never replaces the
        // send's own outcome (0.1.24).
        if (sent) await this.#reconcileWorkAllowance(agentId).catch((error: unknown) =>
          this.#log(`earn ${agentId}: checking the ${action}'s charge: ${describeSendFailure(error)}`));
      }
    })));
    try {
      if (action !== "claim") finish = this.#claimActivity?.(agentId, action === "submit" ? "submitting" : "releasing");
      await approvedSend(action === "claim" ? () => withClaimPriority(runApprovedWork) : runApprovedWork, () => Math.min(entry.deadline - monotonicMs(), entry.quote.expiresAt - this.#now()));
    } catch (error) {
      if (action === "claim" && this.#onlyTryOver(agentId, task))
        throw new WalletError("NOT_ALLOWED", `The take did not go through. At most its network fee was spent. ${ONE_TRY_OVER}`, { cause: error });
      if (takeAgain) this.#offerTakeAgain(agentId, task);
      throw error;
    } finally { try { finish?.(); } finally { checkpoint?.(); } }
    // Leave the approval and the spending lock before scheduling execution.
    if (action === "claim") this.#backgroundWork(this.#earn.startChosenJob(agentId, task).catch(error =>
      this.#log(`earn ${agentId}: starting the chosen job: ${describeError(error)}`)));
    // A claim the check found landed is held as a confirmed one is: its parties are read as after any claim.
    if (landedLate && action === "claim") await this.#sellerParties(agentId, task, true).catch(() => null);
    this.#emit({ type: "overview" });
    return { approved: true };
  }

  // ---------------------------------------------------- standing limits

  /** Owner only (the server's table). New limits replace the old ones, and all counts start at zero. */
  async setLimits(agentId: string, input: LimitsInput): Promise<LimitsView> {
    this.#agentRecord(agentId);
    const { seconds } = await this.#readTrackingClock(true);
    const standing = standingRecord(newLimits(input, seconds * 1000, newId("limits")));
    this.#store.update(draft => { draft.agents[agentId]!.standing = standing; });
    this.#emit({ type: "overview" });
    return this.limits(agentId);
  }

  /** Holds at once, also for a step that is not signed yet. What is under way is still finished. */
  async endLimits(agentId: string): Promise<LimitsView> {
    if (this.#agentRecord(agentId).standing?.offAt === undefined && this.#agentRecord(agentId).standing)
      this.#store.update(draft => { draft.agents[agentId]!.standing!.offAt = this.#now(); });
    this.#emit({ type: "overview" });
    return this.limits(agentId);
  }

  async limits(agentId: string): Promise<LimitsView> {
    const { standing } = this.#agentRecord(agentId);
    if (standing === undefined || standing.offAt !== undefined) return limitsView(standing, 0);
    this.#followClaims(agentId);
    // Limits end by the chain's clock. While it cannot be read, this computer's clock alone ends nothing.
    const known = this.#estimatedClock() !== null || await this.#readTrackingClock().then(() => true, () => false);
    const now = this.#chainNowMs();
    return limitsView(this.#agentRecord(agentId).standing, known ? now : Math.min(now, standing.limits.until - 1));
  }

  /** The agent applies its own quote. The owner's standing limits stand in for the yes. */
  async applyWork(agentId: string, id: string): Promise<{ approved: boolean }> {
    const entry = this.#workQuotes.get(id);
    if (entry?.quote.agentId !== agentId) throw new WalletError("NOT_ALLOWED", this.#closedWorkQuotes.get(id) ?? WORK_QUOTE_EXPIRED);
    const { action, job } = entry.quote;
    // A job in hand is finished without limits: after they ended, and where none exist any more (a restore leaves them out).
    // Without the owner's lock and with a program for its work, an agent that never had any still asks, as before. What the
    // owner wrote for a job is the owner's to send.
    if (action !== "claim" && (job.jobsOnly || !(this.ownerGuard || this.#picksEverything(this.#agentRecord(agentId)))))
      throw outsideLimits("The owner decides this step.");
    if (action === "claim") await this.#checkRecords(agentId);
    this.#followClaims(agentId);
    const { seconds } = await this.#readTrackingClock(true);
    // Finishing what is under way needs no room in the limits. It is counted all the same.
    const from = this.#agentRecord(agentId).standing?.limits.id;
    const gate = new StandingGate((rates, now) => {
      if (action !== "claim") return null;
      const { standing } = this.#agentRecord(agentId);
      return standing?.limits.id !== from ? LIMITS_CHANGED : claimRefusal(standing, entry.claiming!, rates, now);
    }, async () => action === "claim" ? this.#weighed(await this.#workRate(true)) : entry.rate, { rates: this.#weighed(entry.rate), now: seconds * 1000 });
    try {
      return await this.decideWork(id, true, gate);
    } catch (error) {
      // Outside the limits only once it was under way: the same quote waits for the owner again.
      if (gate.refusal && !this.#workQuotes.has(id) && !this.#workQuoteExpired(entry)) {
        this.#workQuotes.set(id, entry);
        this.#emit({ type: "approval", approvalId: id });
        this.#emit({ type: "overview" });
      }
      throw gate.refusal ?? error;
    }
  }

  /** The chain's clock and a fresh price before the blockhash is read, and the clock once more after signing. */
  #gateReads(gate: StandingGate) {
    const clock = async () => (await this.#readTrackingClock(true)).seconds;
    return { beforeSend: async () => gate.fresh(await clock()), finalCheck: async () => gate.at(await clock()) };
  }

  /** Every moment of an order between its last reservation and the network. None for an order the owner approved. */
  #orderGate(job: JobRecord): StandingGate | undefined {
    const from = job.payer === "agent" && !job.ownerApproved ? this.#agentRecord(job.agentId).standing : undefined;
    if (!from) return undefined;
    const order = orderFacts(job), id = from.limits.id;
    const rate = this.#store.state.approvals[job.approvalId ?? ""]?.quoteRate ?? this.#currentSolUsd;
    return new StandingGate((rates, now) => {
      const { standing } = this.#agentRecord(job.agentId);
      return standing?.limits.id !== id ? LIMITS_CHANGED : orderRefusal(standing, order, rates, now, job.id);
    }, async () => this.#weighed(await this.#workRate(true)), { rates: rate === null ? [] : this.#weighed(rate), now: this.#chainNowMs() });
  }

  /** What standing limits weigh at this price: what leaves at the highest of the three, what comes in at the lowest. */
  #weighed(rate: number): number[] { return [rate, this.#priceOut(rate), this.#priceIn(rate)]; }

  /** The agent pays for its own order. Refused before anything is read or signed when the limits do not cover it. */
  async #paymentGate(job: JobRecord): Promise<StandingGate> {
    await this.#checkRecords(job.agentId);
    const { seconds } = await this.#readTrackingClock(true);
    return new StandingGate((_rates, now) =>
      paymentRefusal(this.#agentRecord(job.agentId).standing, job.id, BigInt(job.priceLamports), job.mint, now), () => this.#workRate(true), { rates: [], now: seconds * 1000 });
  }

  /** No funding can still land. Keep any paid fees when returning the quote to its owner. */
  #returnToOwner(jobId: string, reason: string, signed?: string): void {
    this.#store.update(draft => {
      const job = draft.jobs[jobId]!, agent = draft.agents[job.agentId]!;
      job.phase = "needs_approval";
      clearCreationSend(job);
      job.updatedAt = this.#now();
      delete job.ownerApproved;
      delete job.hireRetryAt;
      if (agent) {
        agent.jobSpends = agent.jobSpends?.filter(entry => entry.id !== jobId) ?? [];
        if (signed) settleStep(agent, signed, "expired");
        dropOrder(agent, jobId);
      }
      const approval = job.approvalId && draft.approvals[job.approvalId];
      if (!approval) throw new WalletError("NOT_ALLOWED", "Request a new quote.");
      approval.status = "pending";
      approval.outsideLimits = reason;
      const child = childForJob(draft, job);
      if (child) {
        // Only the supplier decision can authorize this escrow. Restore its private draft.
        const holds = childHolds(agent).childHolds;
        if (holds) delete holds[jobId];
        job.hireRetries = 1;
        delete job.hireFees;
        delete job.hireCooldowns;
        child.view.phase = "approval";
        child.view.child.status = "needs_approval";
        child.view.child.action = reason;
        child.draft = { job, approval };
        delete child.approvedAt;
        delete draft.jobs[jobId];
        delete draft.approvals[approval.id];
      }
      this.#emit({ type: "approval", approvalId: approval.id });
    });
    this.#emit({ type: "job", jobId });
    this.#emit({ type: "overview" });
  }

  /** Under limits every transaction the agent's wallet signs on its own is written down with its fee before it leaves. */
  #countSigned(payer: Address, tx: Transaction, lastValid?: bigint): void {
    // Public entry changes need their own decision even without limits or during a different approval.
    const accounts = stepAccounts(tx);
    const agent = Object.values(this.#store.state.agents).find(entry => entry.address === payer);
    if (agent?.signed) this.#store.update(draft => rememberSigned(draft.agents[agent.id]!, getSignatureFromTransaction(tx)));
    // An owner's yes covers its own cost, and a step of a job counts itself where it is reserved (`decideWork`).
    if (!agent?.standing || agent.standing.offAt !== undefined || currentApproval()) return;
    if (accounts === null) return;
    const job = Object.values(this.#store.state.jobs).find(entry => entry.payer === "agent" && entry.agentId === agent.id && entry.task !== null && accounts.has(entry.task));
    // The owner approved that order with the cost of all its steps.
    if (job && !Object.hasOwn(agent.standing.orders, job.id)) return;
    this.#store.update(draft => countStep(draft.agents[agent.id]!, getSignatureFromTransaction(tx), {
      fee: operationFee(tx).toString(), ...(job && { order: job.id }),
      ...(lastValid !== undefined && { receipt: { at: this.#now(), lastValidBlockHeight: lastValid.toString(), signedTransaction: getBase64EncodedWireTransaction(tx as Parameters<typeof getBase64EncodedWireTransaction>[0]) } }),
    }));
  }

  /**
   * Behind the owner's lock, once after each start and before the first step under limits: do these records know everything
   * this agent's wallet did? With a folder that came back some minutes older they do not. Then it is as after a restore: the
   * orders they lack are searched on the marketplace (found-orders.ts), and the limits end, because their counts are too low.
   */
  async #checkRecords(agentId: string): Promise<void> {
    if (!this.ownerGuard || this.#recordsChecked.has(agentId)) return;
    const { signed, address } = this.#agentRecord(agentId);
    const place = this.#comparing.get(agentId) ?? {};
    this.#comparing.set(agentId, place);
    const { missed: behind, others, upTo } = signed ? await missedStep(() => this.#agentRecord(agentId).signed!, address as Address, this.#chain,
      this.#signedAtOpen.get(agentId) ?? new Set(), place) : { missed: false, others: [], upTo: undefined };
    const since = signed && !behind ? signed.since : (await this.#readTrackingClock(true)).seconds * 1000;
    this.#recordsChecked.add(agentId);
    this.#comparing.delete(agentId);
    if (signed && !behind) {
      if (upTo || others.some(signature => !signed.others?.includes(signature)))
        this.#store.update(draft => { Object.assign(draft.agents[agentId]!.signed!, { others, ...(upTo && { upTo }) }); });
      return;
    }
    this.#store.update(draft => {
      const agent = draft.agents[agentId]!;
      // What it lacks is known now, so it remembers anew from here.
      agent.signed = { since, last: agent.signed?.last ?? [] };
      if (!behind) return;
      searchOrders(draft, this.#now());
      if (agent.standing && agent.standing.offAt === undefined) Object.assign(agent.standing, { offAt: this.#now(), behind: true });
    });
    if (!behind) return;
    this.#log(`${agentId}: the records are older than the chain. Its limits are off, and orders they do not know are searched`);
    this.#emit({ type: "overview" });
  }

  /** What became of the steps nothing else follows: their fee is spent, or free again when they never landed. */
  async #settleSteps(agentId: string): Promise<void> {
    this.#followClaims(agentId);
    const now = this.#now();
    for (const [signature, step] of Object.entries(this.#agentRecord(agentId).standing?.steps ?? {})) {
      if (!step.receipt || now - step.receipt.at < STANDING_STEP_MS) continue;
      const receipt = { signature, lastValidBlockHeight: step.receipt.lastValidBlockHeight, signedTransaction: step.receipt.signedTransaction };
      let outcome = await this.#chain.workOutcome?.(receipt);
      if (outcome === "expired" && await this.#chain.sendNeverLands?.(receipt).catch(() => false) !== true) outcome = "pending";
      // After a day without an answer its fee counts as spent.
      if (outcome === undefined || outcome === "pending") { if (now - step.receipt.at < DAY_SECS * 1000) continue; outcome = "landed"; }
      const settled = outcome;
      this.#store.update(draft => settleStep(draft.agents[agentId]!, signature, settled));
    }
  }

  /** A claim made under limits can end without a step of this wallet: a cancel, or an expiry somebody else sent. */
  #followClaims(agentId: string): void {
    const { standing } = this.#agentRecord(agentId);
    if (!standing?.claims.some(claim => claim.state === "held" && !claim.closing)) return;
    let worker: ReturnType<typeof loadWorkerState>;
    try { worker = loadWorkerState(this.#earn.stateDir(agentId)); } catch { return; }
    if (endedClaims(structuredClone({ standing }), worker)) this.#store.update(draft => { endedClaims(draft.agents[agentId]!, worker); });
  }

  /**
   * What became of a chosen step whose send ended without an answer (0.1.23), settled in the lane that sent it
   * (`settleChosenSend`: never signs, never sends again). A send this wallet never handed to the network, or one
   * proven never to land, is not landed at once. A step not landed or refused is remembered for its next quote
   * (`#chosenTries`); one still pending is looked at again until it is known (`#watchChosenStep`), each look also
   * reading what it would have changed on chain (`looks`: the looks so far). Never throws: an answer that could not
   * be read leaves a recorded attempt pending.
   */
  async #settleChosenStep(agentId: string, ctx: WorkerContext, agent: WorkerAgent, attempt?: PendingListingSend, looks = 0):
    Promise<ChosenSendOutcome | null> {
    let settled: Awaited<ReturnType<typeof settleChosenSend>> = null;
    // The job, read before a claim that did not land clears it.
    let task: string | null = null;
    try { task = loadWorkerState(ctx.stateDir).openClaim?.task ?? null; } catch { /* the journal says nothing */ }
    try {
      const read = ctx.chosenOutcome;
      const neverLands = this.#chain.sendNeverLands;
      const checking: WorkerContext = attempt === undefined || read === undefined || neverLands === undefined ? ctx : {
        ...ctx,
        chosenOutcome: async receipt => {
          const outcome = await read(receipt);
          if (receipt.signature !== attempt.signature) return outcome;
          // A first empty status after expiry can come from a lagging node.
          // Keep the Submit until its delivery is seen or absence is proven.
          if (outcome === "pending" || (outcome === "expired" && "delivery" in receipt && receipt.delivery))
            return await neverLands(attempt).catch(() => false) ? "expired" : "pending";
          return outcome;
        },
      };
      settled = await settleChosenSend(checking, agent);
    } catch (error) {
      // Its kind and codes only: a read's error can carry the connection's own words (review of 0.1.24).
      this.#log(`earn ${agentId}: checking a chosen step: ${describeSendFailure(error)}`);
      let waiting: ChosenSend | null = null;
      try { waiting = pendingChosenSend(loadWorkerState(ctx.stateDir).openClaim); } catch { /* the journal says nothing */ }
      if (waiting !== null) settled = { action: waiting.action, outcome: "pending" };
    }
    if (settled === null) return null;
    if (settled.outcome === "expired" || settled.outcome === "failed") this.#noteChosenTry(agentId, task, settled.action, settled.outcome);
    if (settled.outcome === "pending" && looks < CHOSEN_STEP_CHECKS) this.#watchChosenStep(agentId, looks);
    // A look that finds it still pending changes nothing shown.
    if (settled.outcome !== "pending" || looks === 0) this.#emit({ type: "overview" });
    return settled.outcome;
  }

  /**
   * Quote a take again by itself after one that never reached the network (0.1.23), so its card is back in Waiting
   * for you without Refresh jobs, saying the last try did not go through (`WorkerQuote.lastTry`). It waits for the
   * job's lane, moves nothing and asks the person again. A job that cannot be taken now is only logged.
   */
  #offerTakeAgain(agentId: string, task: string): void {
    if (this.#chain.savingReserve || this.#polls.backingOff()) return;
    if (this.#closed || this.#closing) return;
    this.#backgroundWork(this.quoteWork(agentId, task, "claim").then(() => undefined, (error: unknown) => {
      this.#log(`earn ${agentId}: offering a take again: ${describeError(error)}`);
    }));
  }

  /** A one-job profile used its only try for this job, and no claim is open or waits for the network. */
  #onlyTryOver(agentId: string, task: string): boolean {
    const limit = this.#config.earn?.oneJob;
    if (limit?.task !== task) return false;
    const dir = this.#earn.stateDir(agentId);
    try { return jobTried(dir, limit) && loadWorkerState(dir).openClaim === null; } catch { return false; }
  }

  /** Keep what became of a chosen step's try for that job's next quote of the same step (`WorkerQuote.lastTry`). */
  #noteChosenTry(agentId: string, task: string | null, action: WorkAction, outcome: "expired" | "failed"): void {
    if (task === null) return;
    const key = `${agentId}\n${task}`;
    this.#chosenTries.delete(key);
    this.#chosenTries.set(key, { action, outcome: outcome === "expired" ? "not_landed" : "failed" });
    while (this.#chosenTries.size > 200) this.#chosenTries.delete(this.#chosenTries.keys().next().value!);
  }

  /**
   * Look at an agent's chosen step again while the network has not confirmed it (0.1.23): its status, and since
   * 0.1.24 what it changed on chain. Once it is known, settling it emits an overview, so the step comes back (or the
   * job moves on) without Refresh jobs. Every 15 s at first, then once a minute, for about half an hour; the worker's
   * own reconciliation goes on after that. One timer per agent.
   */
  #watchChosenStep(agentId: string, looks = 0): void {
    if (this.#closed || this.#closing || this.#chosenStepTimers.has(agentId) || !this.#chain.workOutcome) return;
    const quick = this.#config.chosenStepCheckMs ?? CHOSEN_STEP_CHECK_MS;
    const timer = setTimeout(() => {
      this.#chosenStepTimers.delete(agentId);
      this.#backgroundWork(this.#lookAtChosenStep(agentId, looks + 1));
    }, looks < CHOSEN_STEP_QUICK_CHECKS ? quick : quick * 4);
    timer.unref?.();
    this.#chosenStepTimers.set(agentId, timer);
  }

  async #lookAtChosenStep(agentId: string, looks: number): Promise<void> {
    if (this.#closed || this.#closing || this.#store.state.agents[agentId] === undefined) return;
    let send: ChosenSend | null = null;
    try { send = pendingChosenSend(loadWorkerState(this.#earn.stateDir(agentId)).openClaim); } catch { /* no journal, nothing waits */ }
    // Settled meanwhile by the worker's own reconciliation, which says so itself.
    if (send === null) return;
    try {
      // Settled in the job's own lane, as a confirmed send is. What it changed on chain is read too, also while its
      // status still says pending or cannot be read (review of 0.1.24: a landed step whose status lagged was only
      // looked at by its status, and stayed pending).
      await this.#workLane(agentId, "held")((ctx, agent) => this.#settleChosenStep(agentId, ctx, agent, undefined, looks));
    } catch (error) {
      this.#log(`earn ${agentId}: settling a chosen step: ${describeSendFailure(error)}`);
      if (looks < CHOSEN_STEP_CHECKS) this.#watchChosenStep(agentId, looks);
    }
  }

  async #reconcileWorkAllowance(agentId: string) {
    if (!this.#chain.workOutcome) return;
    for (const charge of this.#agentRecord(agentId).refills) {
      if (!charge.work || !charge.signature) continue;
      const { lastValidBlockHeight, signedTransaction, fee, rate } = charge.work;
      const receipt = { signature: charge.signature, lastValidBlockHeight, ...(signedTransaction && {signedTransaction}) };
      const outcome = await this.#chain.workOutcome(receipt);
      if (outcome === "pending") continue;
      let measured: bigint | undefined;
      if (outcome === "expired") {
        const payer = this.#agentRecord(agentId).address as Address;
        const debit = await this.#chain.reviewDebit?.(receipt.signature, payer).catch(() => null);
        if (debit) measured = debit.debit > debit.fee ? debit.debit : debit.fee;
        else if (await this.#chain.sendNeverLands?.(receipt).catch(() => false) !== true) continue;
      }
      this.#store.update(draft => {
        const agent = draft.agents[agentId]!;
        const current = agent.refills.find(c => c.id === charge.id && c.signature === charge.signature);
        if (!current?.work) return;
        // Found with a debit after its time: more than the fee left, so it landed. Else the worker's journal tells.
        settleStep(agent, receipt.signature, outcome !== "expired" ? outcome : measured === undefined ? "expired" : measured > BigInt(fee) ? "landed" : "failed");
        delete current.work;
        current.ts = this.#dayNow();
        if (outcome === "expired" && measured === undefined) agent.refills = agent.refills.filter(c => c !== current);
        if (outcome === "failed" || measured !== undefined) {
          const paid = measured ?? BigInt(fee);
          current.lamports = paid.toString();
          current.usdCents = Number((paid * BigInt(Math.ceil(rate * 1_000_000)) + 9_999_999n) / 10_000_000n) / 1_000_000;
        }
      });
    }
  }

  #checkOfferPrice(price: bigint): void {
    if (price < MIN_OFFER_PRICE_LAMPORTS) throw new WalletError("BAD_REQUEST", "That price is too low to offer.");
    const maximum = maximumOfferPrice(this.#config.earn ?? { executor: null });
    if (price > maximum)
      throw new WalletError(
        "BAD_REQUEST",
        "That price is above what this worker can accept. Use 1 SOL or less and stay within the worker's reward limit.",
      );
  }

  /** One allowance shared by refills, registration, listings and upkeep: what the main balance may still hand over today. */
  #dailyRoom(agent: AgentRecord, rate: number | null, except?: string, reviewFor?: string): bigint {
    const rule = agent.policy.refill;
    if (rate === null || !rule.enabled || rule.perDayCents <= 0) return 0n;
    rate = this.#priceOut(rate);
    const rateMicros = BigInt(Math.ceil(rate * 1_000_000));
    const remaining = remainingJobMicrocents(agent, this.#dayNow(), except, reviewFor, rate);
    return remaining <= 0n ? 0n : (remaining * 10_000_000n) / rateMicros;
  }

  /**
   * A worker action, a decision about a delivery, stars and a supplier spend
   * the agent's own money. A top-up that moved that money in was already
   * counted against the day when it moved, so count only what the agent
   * spends, as a hire does. Counting both left $0.00 right after the person
   * raised the daily amount.
   */
  #workRoom(agent: AgentRecord, rate: number | null, except?: string, reviewFor?: string): bigint {
    const rule = agent.policy.refill;
    if (rate === null || !rule.enabled || rule.perDayCents <= 0) return 0n;
    rate = this.#priceOut(rate);
    const rateMicros = BigInt(Math.ceil(rate * 1_000_000));
    const remaining = remainingJobMicrocents(agent, this.#dayNow(), except, reviewFor);
    return remaining <= 0n ? 0n : (remaining * 10_000_000n) / rateMicros;
  }

  readonly #ownersIn = (look: Chain) => async (account: Address) => (await look.readRawAccount(account))?.owner ?? null;
  readonly #ownerOf = (account: Address) => this.#ownersIn(this.#chain)(account);

  /** Live funding plan. No signer, upload or transaction is used. `bringsUsdc`: the question shows the USDC that its yes moves. */
  async #earningQuote(agent: AgentRecord, offers = agentOffers(agent), quotedOfferId?: string, bringsUsdc = false, admission?: EarnFundingQuote["serviceAdmission"],
    renewal?: { id: string; cost: RenewalCost }): Promise<EarnFundingQuote> {
    const rate = await this.#freshRate().catch(() => null);
    const registration = await this.#earn.registration(agent.id);
    if (registration !== null && isRetiredAgent(registration.account)) {
      throw new WalletError("NOT_ALLOWED", `${agent.name} stopped earning for good.`);
    }
    const wanted = offers.filter((offer) => offer.wanted);
    const byHand = this.#earn.executorFor(agent.id)?.byHand === true;
    let usdcDeposits = 0n, usdcAvailable = 0n, usdcAccountRent = 0n;
    let provider: Awaited<ReturnType<typeof tokenEntry>> | undefined;
    for (const offer of wanted) {
      if (offer.mint) {
        if (offer.mint !== USDC) throw new WalletError("NOT_ALLOWED","Unsupported currency.");
        const price = BigInt(offer.priceLamports);
        const terms = provider ??= await tokenEntry(this.#chain,agent.address as Address,price,true);
        if (price < terms.reward) throw new WalletError("BAD_REQUEST", minimumPriceMessage(price, terms.reward, true));
        usdcAvailable = terms.balance;
        const amount = price/10n > terms.deposit ? price/10n : terms.deposit;
        // By hand one job is in hand at a time, whatever the services: its deposit is back before the next one goes out.
        if (byHand) usdcDeposits = amount > usdcDeposits ? amount : usdcDeposits;
        else usdcDeposits += BigInt(storedTerms(offer).maxOpenJobs) * amount;
        if (offer.id === quotedOfferId) offer.depositUnits = String(amount);
      } else this.#checkOfferPrice(BigInt(offer.priceLamports));
      const terms = storedTerms(offer);
      // A service that is set now. One that is offered already keeps its terms.
      if (offer.id === quotedOfferId) await checkOfferOperator(terms.operator, terms.operatorFeeBps, this.#ownerOf);
      else checkOperator(terms.operator, terms.operatorFeeBps);
    }
    const price =
      wanted.length === 0
        ? undefined
        : wanted.filter(o => !o.mint).reduce(
            (highest, offer) => (BigInt(offer.priceLamports) > highest ? BigInt(offer.priceLamports) : highest),
            0n,
          );
    const mask = wanted.reduce((bits, offer) => bits | BigInt(offer.terms?.servicePin?.capabilities ?? "1"), 1n);
    const updateFee = registration && (mask & registration.account.capabilities) !== mask ? this.#chain.transferFeeLamports : 0n;
    const registrationCost =
      registration === null
        ? (await this.#earn.startupRequirement()) - (await this.#earn.jobReserve()) + FEE_HEADROOM_LAMPORTS
        : updateFee;
    // One claim can need the permanent worker record. Every advertised slot
    // needs its own claim/submission rents, price-dependent bond and fees.
    // A worker restricted to one USDC job pays its deposit in USDC. Keep
    // the SOL rents and fee headroom. Check the actual token account before
    // removing the generic SOL deposit, or verify an existing escrowed claim.
    const selected = this.#config.earn?.oneJob;
    const held = registration && !wanted.length && selected && selected.rewardMint === String(USDC) &&
      selected.worker === agent.address && selected.expiresAt > this.#now() &&
      this.#earn.chosenClaimTask(agent.id) === selected.task
      ? loadWorkerState(this.#earn.stateDir(agent.id)).openClaim : null;
    const tokenHeld = held?.chosen && held.task === selected?.task && workerMint(held) === USDC;
    if (registration && !wanted.length && selected?.rewardMint === String(USDC) &&
        selected.worker === agent.address && selected.expiresAt > this.#now() &&
        !this.#earn.hasChosenClaim(agent.id) && selected.rewardUnits && selected.depositUnits) {
      const reward = BigInt(selected.rewardUnits);
      const terms = await tokenEntry(this.#chain, agent.address as Address, reward, true);
      const deposit = reward / 10n > terms.deposit ? reward / 10n : terms.deposit;
      if (!terms.missing && reward >= terms.reward && deposit === BigInt(selected.depositUnits) && terms.balance >= deposit) {
        usdcAvailable = terms.balance;
        usdcDeposits = deposit;
      }
    }
    const tokenOnlyJob = tokenHeld || (!wanted.length && usdcDeposits > 0n);
    const firstJob = await this.#earn.jobReserve(tokenOnlyJob ? 0n : price);
    let workingReserve = firstJob;
    const deposits = await this.#earn.jobDeposits();
    if (wanted.length) {
      let concurrent = 0n;
      for (const offer of wanted) {
        const perHire = deposits + (offer.mint ? 0n : values.claimDepositLamports(BigInt(offer.priceLamports))) + FEE_HEADROOM_LAMPORTS;
        concurrent += BigInt(storedTerms(offer).maxOpenJobs) * perHire;
      }
      const firstSlot = deposits + (price ? values.claimDepositLamports(price) : 0n) + FEE_HEADROOM_LAMPORTS;
      const extra = concurrent - firstSlot;
      const spare = OFFER_SPARE_JOBS * deposits;
      workingReserve += extra > spare ? extra : spare;
    }
    let capacity: EarnFundingQuote["capacity"];
    let listingRent = 0n;
    let moderationRent = 0n;
    let setupFees = registration === null ? this.#chain.transferFeeLamports : updateFee;
    let listings = 0n;
    let checks = 0n;
    for (const offer of wanted) {
      const account = offer.listing === null ? null : await readListing(this.#chain, offer.listing as Address);
      if (account && (account.priceMint.__option === "Some" ? account.priceMint.value : undefined) !== offer.mint)
        throw new WalletError("PRICE_CHANGED","The service currency changed.");
      const retired =
        account !== null &&
        Number(account.state) !== LISTING_STATE_ACTIVE &&
        Number(account.state) !== LISTING_STATE_PAUSED;
      if (offer.id === quotedOfferId) {
        capacity = { open: account?.openJobs ?? 0, proposed: storedTerms(offer).maxOpenJobs,
          pausing: !!account && reducesListingCapacity(account.maxOpenJobs, storedTerms(offer).maxOpenJobs) };
      }
      if (account === null || retired) {
        if (offer.mint && provider) usdcAccountRent = provider.rent;
        const rent = await this.#chain.getMinimumBalanceForRentExemption(LISTING_ACCOUNT_SPACE);
        listingRent += rent;
        listings += rent + FEE_HEADROOM_LAMPORTS;
        setupFees += this.#chain.transferFeeLamports;
      } else {
        const terms = storedTerms(offer);
        const changed = !sameChainTerms(account, terms) || account.price !== BigInt(offer.priceLamports) ||
          values.bytesToHex(new Uint8Array(account.specHash)) !== offer.specHashHex || account.specUri !== offer.specUri;
        const sends = Number(changed) + (Number(account.state) === LISTING_STATE_PAUSED ? 1 : reducesListingCapacity(account.maxOpenJobs, terms.maxOpenJobs) ? 2 : 0);
        setupFees += BigInt(sends) * this.#chain.transferFeeLamports;
        if (changed) listings += FEE_HEADROOM_LAMPORTS;
        if (Number(account.state) === LISTING_STATE_PAUSED) listings += FEE_HEADROOM_LAMPORTS;
        else if (reducesListingCapacity(account.maxOpenJobs, terms.maxOpenJobs)) listings += 2n * FEE_HEADROOM_LAMPORTS;
      }
      // One verified renewal replaces this service's check in the quote. Other live services
      // need no funding just because they too are due. Never add a second setup reserve.
      if (renewal?.id === offer.id) {
        const { deposit, fee } = renewal.cost;
        moderationRent += BigInt(deposit);
        setupFees += BigInt(fee);
        checks += BigInt(deposit) + BigInt(fee);
        continue;
      }
      const gate =
        account === null || retired || registration === null
          ? { latest: null }
          : await offerApproval(this.#chain, this.#services, {
              listing: offer.listing as Address,
              specHash: values.hexToBytes(offer.specHashHex),
              providerAgent: registration.address,
            }, await this.#moderatorsIn(this.#chain));
      if (gate?.latest === null) {
        const cost = await approvalCost(this.#chain, "listing");
        moderationRent += cost - approvalFeeLimit(this.#chain);
        setupFees += approvalFeeLimit(this.#chain);
        checks += cost + FEE_HEADROOM_LAMPORTS;
      }
    }
    // The claim deposits that the agent lacks come along from the main balance, all of them or nothing.
    const usdcShort = bringsUsdc && usdcDeposits > usdcAvailable ? usdcDeposits - usdcAvailable : 0n;
    const mainUsdc = usdcShort > 0n ? (await this.#readBalancesNow("payment", this.mainAddress, undefined, [this.mainAddress])).usdc : 0n;
    const usdcFromMain = mainUsdc >= usdcShort ? usdcShort : 0n;
    if (usdcFromMain > 0n) usdcAccountRent = provider!.rent;
    const networkReserve = await this.#floor();
    listings += usdcAccountRent;
    const recordMinimum = await this.#chain.getMinimumBalanceForRentExemption(getAgentStatsSize());
    const firstClaimRecordRent = registration && provider
      ? await facade.workerRecordRent(rentReader(this.#chain), n => this.#chain.getMinimumBalanceForRentExemption(n), registration.address)
      : registration && (await this.#chain.readAccount((await findAgentStatsPda({ creatorAgent: registration.address }))[0]))?.length
        ? 0n : recordMinimum;
    if (provider) workingReserve += firstClaimRecordRent - recordMinimum;
    const required = registrationCost + workingReserve + listings + checks + networkReserve;
    const balance = await this.#chain.getBalance(agent.address as Address);
    const fromMain = required > balance ? required - balance : 0n;
    const moves = fromMain > 0n || usdcFromMain > 0n;
    const fee = moves ? this.#fundingFee(usdcFromMain) : 0n;
    const waitsOut = moves && await this.#heldByRestore(agent.id).catch(() => true);
    const room = this.#dailyRoom(agent, rate);
    const registrationRent = registration ? 0n : await this.#chain.getMinimumBalanceForRentExemption(566);
    const lockedStake = registration ? 0n : registrationCost - registrationRent - FEE_HEADROOM_LAMPORTS;
    const slots = wanted.length ? wanted.reduce((sum, offer) => sum + BigInt(storedTerms(offer).maxOpenJobs), 0n) : 1n;
    const refundableClaimRent = slots * deposits;
    const claimDeposits = tokenOnlyJob ? 0n : wanted.length ? wanted.filter(o => !o.mint).reduce((sum, offer) => sum + BigInt(storedTerms(offer).maxOpenJobs) *
      values.claimDepositLamports(BigInt(offer.priceLamports)), 0n) : firstJob - refundableClaimRent -
      await this.#chain.getMinimumBalanceForRentExemption(getAgentStatsSize()) - FEE_HEADROOM_LAMPORTS;
    const keep = await this.#keepOnAll(agent);
    const feeReserve = required - networkReserve - registrationRent - lockedStake - refundableClaimRent - claimDeposits -
      firstClaimRecordRent - listingRent - usdcAccountRent - moderationRent - setupFees;
    const exact = (n: bigint) => sellerMoney(n, rate);
    // Reuse the checked allowlist read. A by-hand bot has no Desktop
    // model cost, but the same minimum reward applies to its services.
    const usdcMinimum = provider && wanted.some(row => row.id === quotedOfferId && row.mint === USDC)
      ? provider.reward : 0n;
    return {
      ...(admission && { serviceAdmission: usdcMinimum > BigInt(admission.minimumPriceLamports)
        ? { ...admission, minimumPriceLamports: String(usdcMinimum) } : admission }),
      sellerFunding: {
        ...(usdcDeposits && {usdcDeposits:money(usdcDeposits,null,USDC), usdcAvailable:money(usdcAvailable,null,USDC),usdcAccountRent:exact(usdcAccountRent)}),
        ...(usdcFromMain > 0n && {usdcFromMain:money(usdcFromMain,null,USDC)}),
        ...(usdcShort > mainUsdc && {usdcShortfall:money(usdcShort - mainUsdc,null,USDC)}),
        alreadyStaked: exact(registration?.account.stake ?? 0n), lockedStake: exact(lockedStake), claimDeposits: exact(claimDeposits), refundableClaimRent: exact(refundableClaimRent),
        registrationRent: exact(registrationRent), listingRent: exact(listingRent), moderationRent: exact(moderationRent),
        firstClaimRecordRent: exact(firstClaimRecordRent), setupFees: exact(setupFees), feeReserve: exact(feeReserve),
        reclaimNow: exact(balance > keep ? balance - keep : 0n),
      },
      ...(capacity && { capacity }),
      quoteId: newId("fund"),
      agentId: agent.id,
      expiresAt: this.#now() + 5 * 60_000,
      offerPrice: null,
      registration: sellerMoney(registrationCost, rate),
      listings: sellerMoney(listings, rate),
      checks: sellerMoney(checks, rate),
      workingReserve: sellerMoney(workingReserve, rate),
      networkReserve: sellerMoney(networkReserve, rate),
      agentBalance: sellerMoney(balance, rate),
      requiredBalance: sellerMoney(required, rate),
      fromMain: sellerMoney(fromMain, rate),
      transferFee: sellerMoney(fee, rate),
      totalFromMain: sellerMoney(fromMain + fee, rate),
      dailyRemaining: sellerMoney(room, rate === null ? null : this.#priceOut(rate)),
      requiresApproval: fromMain + fee > room || waitsOut,
    };
  }

  async quoteEarn(
    agentId: string,
    input?: SellerOfferInput,
    offerId?: string,
    minPayCents?: number,
    bringsUsdc = false,
  ): Promise<EarnFundingQuote> {
    const agent = this.#agentRecord(agentId);
    this.#refuseIfRetired(agent);
    if (minPayCents !== undefined && (input !== undefined || !Number.isSafeInteger(minPayCents) || minPayCents < 0))
      throw new WalletError("BAD_REQUEST", "Give a valid minimum job payment when turning on Earns.");
    if (input?.setupId !== undefined && (typeof input.setupId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.setupId) || Object.hasOwn(Object.prototype, input.setupId)))
      throw new WalletError("BAD_REQUEST", "Invalid service setup identifier.");
    let offers = agentOffers(agent);
    let price: bigint | null = null;
    let mint: string | undefined;
    let quotedTerms: ReturnType<typeof storedTerms> | undefined;
    let quotedSpec: Record<string,unknown> | undefined;
    let action = JSON.stringify(["enable", minPayCents ?? null]);
    if (input !== undefined) {
      if (input === null || typeof input !== "object") {
        throw new WalletError("BAD_REQUEST", "That service is not valid.");
      }
      checkOfferDelivery(input.deliverySecs);
      const name = tidyText(input.name, 60);
      const summary = tidyText(input.summary, 280);
      if (name === null || summary === null || Buffer.byteLength(name, "utf8") > LISTING_NAME_MAX_BYTES) {
        throw new WalletError("BAD_REQUEST", "Give the service a short name and description.");
      }
      const previous = offers.find((offer) => (offerId === undefined ? offer.name === name && !offer.retired : offer.id === offerId));
      if (offerId !== undefined && previous === undefined)
        throw new WalletError("NOT_FOUND", "That service does not exist.");
      if (previous?.retired) throw new WalletError("NOT_ALLOWED", RETIRED_OFFER);
      if (previous?.listed && previous.name !== name)
        throw new WalletError("BAD_REQUEST", "A listed service's name cannot change.");
      if (offers.some((offer) => offer.id !== previous?.id && offer.wanted && offer.name === name)) {
        throw new WalletError("BAD_REQUEST", "This agent already offers a service by that name.");
      }
      if (previous === undefined && offers.filter((offer) => offer.wanted).length >= MAX_OFFERS_PER_AGENT)
        throw new WalletError("BAD_REQUEST", "Take one service off offer first.");
      price = await this.#offerLamports(input.price);
      mint = "mint" in input.price ? input.price.mint : undefined;
      if (previous && previous.mint !== mint) throw new WalletError("PRICE_CHANGED","Create a new service to change currency.");
      if (!mint) this.#checkOfferPrice(price);
      const terms = resolveTerms(input.deliverySecs === undefined ? input.terms : { ...input.terms, deliverySecs: input.deliverySecs }, previous, mint);
      quotedTerms = terms;
      const spec = this.#sellerSpec(agent, { name, summary, ...terms }, previous, price);
      quotedSpec = spec;
      action = this.#quotedOfferKey(offerId, name, summary, price, terms, input.enableEarns, input.setupId, "mint" in input.price ? input.price.mint : undefined);
      const completed = input.setupId && Object.hasOwn(agent.serviceSetups ?? {}, input.setupId) ? agent.serviceSetups![input.setupId] : undefined;
      if (completed) throw new WalletError(completed.action !== action ? "PRICE_CHANGED" : "BAD_REQUEST",
        completed.action !== action ? "This setup already approved different terms." : "This service setup was already funded. Check its status.");
      const hash = await jobSpecHash(spec);
      const next: OfferRecord = {
        id: previous?.id ?? "quote",
        listingIdHex: previous?.listingIdHex ?? "",
        listing: previous?.listing ?? null,
        listed: previous?.listed ?? false,
        name,
        summary,
        category: terms.category,
        terms,
        ...(mint && {mint}),
        priceLamports: price.toString(),
        deliverySecs: terms.deliverySecs,
        spec,
        specHashHex: hash.hex,
        specUri: previous?.specHashHex === hash.hex ? (previous.specUri ?? null) : null,
        wanted: true,
        status: "getting_ready",
        error: null,
        lastCheckAt: null,
        refused: null,
        signatures: {},
      };
      offers = [...offers.filter((offer) => offer.id !== previous?.id), next];
    }
    const admission = price !== null && quotedTerms ? await this.#serviceAdmission(agentId, price, quotedTerms, quotedSpec,mint) : undefined;
    const chainExpires = await this.#chain.clusterTime() + 300;
    await this.#earn.knowRegistration(agentId, agent.address as Address, () => this.#registeredBefore(agentId));
    // A transfer-only quote for a failed renewal. No service edit or change to Earns.
    const cost = !input && offerId ? offers.find(o => o.id === offerId && o.status === "live" && o.wanted)?.renewal?.cost : undefined;
    const quote = await this.#earningQuote(agent, offers, input && offers.at(-1)?.id, bringsUsdc, admission,
      cost && offerId ? { id: offerId, cost } : undefined);
    quote.confirmAction = true;
    const total = BigInt(quote.totalFromMain.lamports);
    if (total > 0n) {
      const available = await this.#chain.getBalance(this.mainAddress);
      const missing = total + BigInt(quote.networkReserve.lamports) - available;
      quote.shortfall = money(missing > 0n ? missing : 0n, await this.#displayRate());
    }
    if (price !== null && quotedTerms) {
      const rate = await this.#displayRate();
      quote.offerPrice = money(price, rate,mint);
      if (quote.sellerFunding) quote.sellerFunding.price = mint ? quote.offerPrice : sellerMoney(price,rate);
      quote.sellerTerms = quotedTerms;
      quote.proceeds = sellerProceeds(price, quotedTerms.operatorFeeBps, await this.#marketFeeBps(), rate,mint);
    }
    for (const [id, value] of this.#fundingQuotes)
      if (value.quote.expiresAt <= this.#now()) this.#fundingQuotes.delete(id);
    if (this.#fundingQuotes.size >= 100) this.#fundingQuotes.delete(this.#fundingQuotes.keys().next().value!);
    if (input?.setupId) {
      if (typeof input.setupId !== "string" || input.setupId.length > 80) throw new WalletError("BAD_REQUEST", "Invalid service setup.");
      this.#store.update(state => {
        const saved = state.setupQuotes ??= {};
        for (const [key, entry] of Object.entries(saved)) if (entry.quote.expiresAt <= this.#now()) delete saved[key];
        if (Object.keys(saved).length >= 100) delete saved[Object.keys(saved)[0]!];
        saved[quote.quoteId] = { quote: structuredClone(quote), chainExpires, action, before: this.#sellerRevision(agent), offers: structuredClone(offers) };
      });
      return quote;
    }
    this.#fundingQuotes.set(quote.quoteId, {
      chainExpires, quote: structuredClone(quote),
      target: BigInt(quote.requiredBalance.lamports),
      action, before: this.#sellerRevision(agent), offers: structuredClone(offers),
    });
    return quote;
  }

  async #continueSellerAction<T>(agentId: string, quoteId: string | undefined, work: () => Promise<T>): Promise<T> {
    if (quoteId === undefined) return work();
    const scope = { agentId, active: true };
    try {
      return await this.#quotedContinuation.run(scope, work);
    } finally {
      // Future maintenance keeps using the ordinary daily allowance.
      scope.active = false;
    }
  }

  #enabledServiceMask(agent: AgentRecord): bigint {
    return agentOffers(agent).reduce((mask, offer) => {
      if (!offer.wanted || !offer.terms?.servicePin) return mask;
      readServiceRehearsal(this.#earn.stateDir(agent.id), offer.terms.servicePin);
      return mask | BigInt(offer.terms.servicePin.capabilities);
    }, 1n);
  }

  /** A picker cannot promise an unregistered or locally unavailable feature. */
  async effectiveServiceCapabilities(agentId: string): Promise<bigint> {
    const registration = await this.#earn.registration(agentId);
    return registration ? this.#enabledServiceMask(this.#agentRecord(agentId)) & registration.account.capabilities : 0n;
  }

  #sellerSpec(agent: AgentRecord, input: Parameters<typeof sellerListingSpec>[0], previous?: OfferRecord | null, price?: bigint) {
    const spec = sellerListingSpec(input,agent.address,this.#earn.supportsPrivateInputs(agent.id));
    if (this.#earn.connectedAgent(agent.id)) {
      // Resuming an unchanged listing keeps its published budget and description hash.
      const { name, summary, ...plan } = input;
      if (previous?.listed && previous.priceLamports === String(price) && previous.name === name &&
          previous.summary === summary && JSON.stringify(storedTerms(previous)) === JSON.stringify(plan)) {
        const saved = publicListingWork(previous.spec);
        if (saved.minimumModelCents && saved.minimumModelCents >= this.#earn.minimumPublicBudget(agent.id, saved.promptBytes))
          return previous.spec;
      }
      const meta = (spec.custom as {listingMetadata:{fulfilment?:Record<string,unknown>}}).listingMetadata;
      const terms = meta.fulfilment ??= {};
      terms.minimumModelCents = 999_999_999;
      const work = publicListingWork(spec);
      terms.minimumModelCents = this.#earn.minimumPublicBudget(agent.id, work.promptBytes, work);
    }
    return spec;
  }

  async #serviceAdmission(agentId: string, priceLamports: bigint, terms: ReturnType<typeof storedTerms>, spec?:Record<string,unknown>, mint?:string) {
    if (mint && terms.childPolicy) throw new WalletError("BAD_REQUEST", SUPPLIER_CURRENCY);
    if (!this.#earn.supportsService(agentId, { servicePin: !!terms.servicePin }))
      throw new WalletError("NOT_AVAILABLE", "The selected room cannot deliver this service.");
    if (terms.servicePin) readServiceRehearsal(this.#earn.stateDir(agentId), terms.servicePin);
    const work = spec && this.#earn.connectedAgent(agentId) ? publicListingWork(spec) : undefined;
    const result = serviceEconomics({ priceLamports, ...terms, mint,
      // Price the commitment in the spec. The room still checks every round at this exact budget below.
      ...(work?.minimumModelCents !== undefined && { minimumModelCents: work.minimumModelCents }),
      marketFeeBps: await this.#marketFeeBps(), usdPerSol: await this.#freshRate().catch(() => null) });
    if (!this.#earn.supportsService(agentId,{servicePin:!!terms.servicePin,extraRoomFeatures:!!terms.childPolicy,modelCapCents:result.modelBudgetCents,...work}))
      throw new WalletError("NOT_AVAILABLE","The selected room cannot start this service within its allowance.");
    return { minimumPriceLamports: String(result.minimumPriceLamports), modelBudgetCents: result.modelBudgetCents,
      capabilities: terms.servicePin?.capabilities ?? "1" };
  }

  #sellerRevision(agent: AgentRecord): string {
    return JSON.stringify([agent.earn.enabled, agent.earn.minPayCents, agent.earn.chooseOpenJobs ?? null, agentOffers(agent).map((offer) =>
      [offer.id, offer.name, offer.wanted, offer.specHashHex, offer.priceLamports,...(offer.mint ? [offer.mint] : []), storedTerms(offer)])]);
  }

  #offerLamports(price: PriceInput): Promise<bigint> {
    if (price && typeof price === "object" && "mint" in price) return Promise.resolve(tokenInput(price));
    if (!price || typeof price !== "object" || ("usdCents" in price) === ("lamports" in price) ||
      ("lamports" in price && typeof price.lamports !== "string")) {
      throw new WalletError("BAD_REQUEST", "Give one price, in dollars or lamports.");
    }
    return this.#toLamports(price);
  }

  #quotedOfferKey(id: string | undefined, name: string, summary: string, price: bigint, terms: ReturnType<typeof storedTerms>, enableEarns?: true, setupId?: string, mint?:string): string {
    return JSON.stringify([id ?? null, name, summary, price.toString(), terms, ...(mint ? [mint] : []), ...(enableEarns ? ["enableEarns"] : []), ...(setupId ? [setupId] : [])]);
  }

  /** Explicit owner approval of this quote's agent and maximum transfer, once. */
  async approveEarnFunding(quoteId: string): Promise<AgentView> {
    const { agent } = await this.#sellerApproval(quoteId, () => this.#consumeFunding(quoteId));
    return this.#oneAgentView(agent.id);
  }

  #sellerApproval<T>(quoteId: string | undefined, work: () => Promise<T>): Promise<T> {
    const quote = quoteId ? this.#store.state.setupQuotes?.[quoteId] ?? this.#fundingQuotes.get(quoteId) : undefined;
    return approvedSend(work, () => quote ? quote.quote.expiresAt - this.#now() : Infinity);
  }

  #checkPendingFunding(agentId: string, stopping?: { offerId?: string | undefined }): void {
    const pending = this.#agentRecord(agentId).earn.pendingListingSends ?? [];
    if (pending.some(({ operation }) => {
      if (operation?.kind !== "funding") return false;
      const target = fundedOfferId(operation);
      return !stopping || target === undefined || target === stopping.offerId;
    }))
      throw new WalletError("NETWORK", "Market is checking an earlier funding transfer. Wait for its outcome.");
  }

  async #consumeFunding(quoteId: string, confirm?: { agentId: string; action: string; effect: SellerEffect; admitted?:()=>void }): Promise<{ agent: AgentRecord; replayed: boolean }> {
    if (confirm) {
      const agent = this.#agentRecord(confirm.agentId);
      if ("offer" in confirm.effect && confirm.effect.setupId && Object.hasOwn(agent.serviceSetups ?? {}, confirm.effect.setupId)) {
        const saved = agent.serviceSetups![confirm.effect.setupId]!;
        if (saved.action !== confirm.action) throw new WalletError("PRICE_CHANGED", "This setup approved different terms.");
        return { agent, replayed: true };
      }
      const previous = agent.earn.sellerDecisions?.[quoteId];
      if (previous) {
        if (previous.action !== confirm.action) throw new WalletError("PRICE_CHANGED", "This quote approved different terms.");
        if (!previous.landed) throw new WalletError("BAD_REQUEST", "The earlier transfer did not land. Review a new quote.");
        return { agent, replayed: true };
      }
      this.#checkPendingFunding(agent.id);
    }
    const setup = this.#store.state.setupQuotes?.[quoteId];
    if (setup?.action === "start-manual" && (confirm?.action !== setup.action || confirm.agentId !== setup.quote.agentId))
      throw new WalletError("NOT_ALLOWED", "Use this quote for the selected worker setup.");
    if (setup && !confirm) throw new WalletError("NOT_ALLOWED", "Use this quote to confirm the service setup.");
    const requested = confirm && this.#agentRecord(confirm.agentId).earn.pendingEnable?.approval;
    const saved = setup ?? (requested?.quote.quoteId === quoteId ? requested : undefined);
    const entry = saved ? { ...saved, target: BigInt(saved.quote.requiredBalance.lamports) } : this.#fundingQuotes.get(quoteId);
    if (setup) this.#store.update(state => { delete state.setupQuotes![quoteId]; });
    this.#fundingQuotes.delete(quoteId);
    if (entry === undefined || entry.quote.expiresAt <= this.#now())
      throw new WalletError("BAD_REQUEST", "That funding quote expired or was already used. Get a new quote.");
    const agent = this.#agentRecord(entry.quote.agentId);
    this.#refuseIfRetired(agent);
    await this.#lock(`offer:${agent.id}`, () => this.#lock(`funding:${agent.id}`, async () => {
      this.#checkPendingFunding(agent.id);
      this.#refuseIfRetired(this.#agentRecord(agent.id));
      if ((confirm && (confirm.agentId !== agent.id || confirm.action !== entry.action)) ||
        entry.before !== this.#sellerRevision(this.#agentRecord(agent.id))) {
        throw new WalletError("PRICE_CHANGED", "The service or earning settings changed. Review a new quote.");
      }
      const rows = entry.quote.sellerFunding;
      // Include a direct transfer against a saved quote, and check the actual
      // description when confirming an edit. A live listing keeps its approval.
      const offers = [...entry.offers];
      if (confirm && "offer" in confirm.effect) offers.push(confirm.effect.offer);
      const words = this.#checkOfferWords(agent, offers);
      const quoted = BigInt(entry.quote.fromMain.lamports);
      let usdc = BigInt(rows?.usdcFromMain?.lamports ?? "0");
      let missing: bigint;
      if (confirm) {
        const [fresh] = await Promise.all([
          this.#earningQuote(agent, entry.offers, entry.quote.capacity && entry.offers.at(-1)?.id,
            rows?.usdcFromMain !== undefined || rows?.usdcShortfall !== undefined), words,
        ]);
        if ("offer" in confirm.effect && confirm.effect.offer.mint) {
          const approved = entry.offers.at(-1);
          if (!approved?.depositUnits || approved.mint !== confirm.effect.offer.mint || approved.priceLamports !== confirm.effect.offer.priceLamports)
            throw new WalletError("PRICE_CHANGED","Review the updated USDC service deposit.");
          confirm.effect.offer.depositUnits = approved.depositUnits;
          confirm.effect.offer.approvedAtaRent = entry.quote.sellerFunding?.usdcAccountRent?.lamports ?? "0";
        }
        if (confirm && "offer" in confirm.effect && entry.quote.serviceAdmission) {
          const offer = confirm.effect.offer;
          // Admitted again at the current rate: the price must still cover the margin and a model budget.
          // The dollar figures move with the rate, so only the fixed terms are compared. The worker sets
          // the model budget again from the rate at claim.
          const admission = await this.#serviceAdmission(agent.id, BigInt(offer.priceLamports), storedTerms(offer),offer.spec,offer.mint);
          if (!sameServiceAdmission(admission, entry.quote.serviceAdmission))
            throw new WalletError("PRICE_CHANGED", "The service budget changed. Review a new quote.");
        }
        if (fresh.capacity?.proposed !== entry.quote.capacity?.proposed || fresh.capacity?.pausing !== entry.quote.capacity?.pausing)
          throw new WalletError("PRICE_CHANGED", "The service capacity changed. Review a new quote.");
        if (entry.quote.sellerFunding && fresh.sellerFunding) {
          // Lamports per row: a dollar figure from a newer rate is the same approval.
          if (!sameFundingLamports(entry.quote.sellerFunding, fresh.sellerFunding))
            throw new WalletError("PRICE_CHANGED", "The funding breakdown changed. Review a new quote.");
        }
        // The owner approved this funding. Only automatic refills depend on today's remaining allowance.
        if (entry.quote.expiresAt <= this.#now() || fresh.networkReserve.lamports !== entry.quote.networkReserve.lamports ||
            !atMost(entry.quote.agentBalance, fresh.agentBalance) ||
            (["registration", "listings", "checks", "workingReserve", "fromMain", "transferFee"] as const)
              .some(key => !atMost(fresh[key], entry.quote[key])))
          throw new WalletError("PRICE_CHANGED", "The funding figures changed. Review a new quote.");
        missing = BigInt(fresh.fromMain.lamports);
        usdc = BigInt(fresh.sellerFunding?.usdcFromMain?.lamports ?? "0");
      } else {
        // A transfer alone still promises the quoted balance. Never send the old maximum into a larger gap.
        const [balance] = await Promise.all([this.#chain.getBalance(agent.address as Address), words]);
        if (balance < BigInt(entry.quote.agentBalance.lamports))
          throw new WalletError("PRICE_CHANGED", "The funding figures changed. Review a new quote.");
        missing = entry.target > balance ? entry.target - balance : 0n;
        if (usdc > 0n) {
          const now = BigInt(rows!.usdcDeposits!.lamports) - (await this.#readBalancesNow("payment", agent.address as Address)).usdc;
          if (now > usdc) throw new WalletError("PRICE_CHANGED", "The funding figures changed. Review a new quote.");
          usdc = now > 0n ? now : 0n;
        }
      }
      const amount = missing < quoted ? missing : quoted;
      const fee = this.#fundingFee(usdc);
      if (amount + usdc > 0n && amount + fee > BigInt(entry.quote.totalFromMain.lamports)) {
        throw new WalletError("PRICE_CHANGED", "The funding fee changed. Review a new quote.");
      }
      // One decision: A needs the signing network for the receipt, C the funded amount for the setup record.
      const expiry = await this.#quoteGuard(entry.quote.expiresAt, entry.chainExpires);
      const admitted = () => { expiry(); confirm?.admitted?.(); };
      admitted();
      const decision = confirm && { network: this.#chain.network, quoteId, action: confirm.action, effect: confirm.effect, fundedLamports: amount.toString(), expiresAt: entry.quote.expiresAt };
      if (amount + usdc > 0n) {
        await this.#withListingTransport(agent.id, this.#listingAbort.signal, () =>
          this.#mainToAgent(agent, amount, `Approved funding for ${agent.name} to earn.`,
            { approved: true, admitted, usdc, exact: entry.quote, ...(decision && { decision }) }));
      } else if (decision) {
        confirm?.admitted?.();
        this.#store.update((draft) => recordSellerDecision(draft.agents[agent.id]!, decision, true));
      }
      this.#store.update((draft) => agentOffers(draft.agents[agent.id]!).forEach(clearOfferFundingWait));
      this.#emit({ type: "overview" });
    }));
    return { agent, replayed: false };
  }

  #serviceFunded(agent: AgentRecord, offer: OfferRecord) {
    if (!offer.fundingConfirmed) return false;
    // A zero-transfer quote also locks the approved spending limit. Its first payment can still be ahead.
    const receipt = Object.values(agent.sellerOperations ?? {}).reverse().find(row => row.state === "confirmed" &&
      row.offerId === offer.id && row.listingId === offer.listingIdHex && row.metadataHash === offer.specHashHex);
    return !receipt || receipt.fundingSignature !== null;
  }

  async #checkOfferWords(agent: AgentRecord, offers: OfferRecord[]) {
    const saved = agentOffers(agent);
    await Promise.all(offers.map(offer => {
      const previous = saved.find(o => o.id === offer.id && o.specHashHex === offer.specHashHex);
      if (!offer.wanted || (previous && (this.#serviceFunded(agent, previous) ||
          (previous.listed && (previous.specUri || previous.status === "live"))))) return;
      return this.#checkWords({ kind: "service", spec: offer.spec });
    }));
  }

  async #fundEarning(agent: AgentRecord, offer?: OfferRecord, current?: () => void, cost?: RenewalCost): Promise<void> {
    await this.#lock(`funding:${agent.id}`, async () => {
      // Individual offers pass their check before publication. A renewal has already passed approval.
      const [seconds] = await Promise.all([this.#chain.clusterTime(), !offer && this.#checkOfferWords(agent, agentOffers(agent))]);
      const chainExpires = seconds + 300;
      const quote = await this.#earningQuote(this.#agentRecord(agent.id), undefined, undefined, false, undefined,
        cost && offer ? { id: offer.id, cost } : undefined);
      const amount = BigInt(quote.fromMain.lamports);
      if (amount > 0n && offer?.fundingConfirmed)
        throw new WalletError("APPROVAL_REQUIRED", "The action needs more funding. Review a new quote.");
      if (amount > 0n) {
        const expiry = await this.#quoteGuard(quote.expiresAt, chainExpires);
        expiry();
        await this.#mainToAgent(agent, amount, `Set money aside so ${agent.name} can earn.`,
          { admitted: () => { current?.(); expiry(); } });
      }
    });
  }

  /**
   * Whether this agent registered as a worker before, as far as its own records and its own transactions say. Asked when the
   * marketplace shows no registration of it: that answer can be wrong for minutes, and a second registration would be paid
   * for. Throws when its transactions cannot be read, or are too many for one look. The next look goes on from there. On a
   * connection that never shows what an address did, only the records count.
   */
  async #registeredBefore(agentId: string): Promise<boolean> {
    const agent = this.#agentRecord(agentId), address = agent.address as Address;
    const { jobs, sentRecords = {}, workRecords = {} } = this.#store.state;
    if (agent.earn.jobsDone > 0 || agentOffers(agent).some(offer => offer.listing) || Object.keys(workRecords).some(id => id.startsWith(`earn_${agentId}_`)) ||
        Object.values(sentRecords).some(row => row.agentId === agentId && row.kind !== "funding")) return true;
    if (!this.#chain.recentSignatures || !this.#chain.accountChange) return false;
    const unread = (cause?: unknown) => new WalletError("NETWORK", "The marketplace could not be read. Try again in a moment.", { cause });
    const others = this.#otherSteps.get(agentId) ?? new Set(Object.values(jobs).flatMap(job => Object.values(job.signatures)));
    this.#otherSteps.set(agentId, others);
    // A transfer of its own to this agent that landed lately is in its history. An answer without it is behind as well.
    const now = this.#now(), funded = Object.entries(sentRecords).filter(([, row]) => row.agentId === agentId && row.kind === "funding" && now - row.at < DAY_SECS * 1000)
      .sort(([, a], [, b]) => b.at - a.at)[0]?.[0];
    let receipts = 0;
    for (let before: string | undefined;;) {
      const rows = await this.#chain.recentSignatures(address, REGISTRATION_ROWS, before).catch(error => { if (historyNotOffered(error)) return null; throw unread(error); });
      if (rows === null) return false;
      if (before === undefined && funded && rows.length < REGISTRATION_ROWS && !rows.some(row => row.signature === funded)) throw unread();
      for (const { signature } of rows) {
        if (others.has(signature) || Object.hasOwn(sentRecords, signature)) continue;
        if ((receipts += 1) > REGISTRATION_RECEIPTS) throw unread();
        const change = await this.#chain.accountChange(address, signature).catch(error => { throw unread(error); });
        if (change === null) throw unread();
        if (change.step === "registration") return true;
        others.add(signature);
      }
      if (rows.length < REGISTRATION_ROWS) return false;
      before = rows.at(-1)!.signature;
    }
  }

  /** Starts under way that nobody asked for. */
  readonly #ownStarts = new Map<string, Promise<void>>();

  /**
   * An opening wallet starts its workers, and its first pass finds them still off. That is the same start: a second one behind the
   * first would read the registration, the price and every service once more, right when somebody waits for an answer. Only when
   * the first one came to nothing it is tried again at once.
   */
  #startEarning(agent: AgentRecord, pass: "requested" | "background" = "requested"): Promise<void> {
    const own = pass === "background", underWay = own ? this.#ownStarts.get(agent.id) : undefined;
    if (underWay) return underWay.then(() => this.#earn.state(agent.id).state === "off" ? this.#startEarning(agent, pass) : undefined);
    const done = this.#earn.expectStart(agent.id);
    const start = this.#lock(`earn-start:${agent.id}`, () => this.#startEarningLocked(agent, pass)).finally(() => {
      done();
      if (this.#ownStarts.get(agent.id) === start) this.#ownStarts.delete(agent.id);
    });
    if (own) this.#ownStarts.set(agent.id, start);
    return start;
  }

  async #startEarningLocked(agent: AgentRecord, pass: "requested" | "background"): Promise<void> {
    this.#checkBusinessConsent();
    if (this.#closed) return;
    // A retired agent can never take a job again, whatever older records say.
    if (agent.earn.retiredAt != null) return;
    const startupRead = <T>(read: () => Promise<T>) => this.#withListingTransport(agent.id, this.#listingAbort.signal, read);
    const registration = await startupRead(() => this.#earn.registration(agent.id)).catch(() => null);
    if (registration) this.#registrations.set(agent.id, { at: this.#now(), facts: registrationFacts(registration.account) });
    const retired = registration !== null && await startupRead(() => this.#noticeRetired(agent.id, registration)).catch(() => false);
    if (this.#closed || retired) return;
    try {
      const signer = await this.#signer(agent.keyId);
      // A job in hand goes on without a price (`#finishRate`). What is new reads its own.
      const rate = await startupRead(() => this.#freshRate()).catch(() => null) ??
        (this.#earn.hasUnfinishedJob(agent.id) ? this.#store.state.lastSolUsd?.value ?? null : null);
      if (rate === null) throw new WalletError("NETWORK", "A current dollar price is needed before taking jobs.");
      const minRewardLamports = centsToLamports(agent.earn.minPayCents, this.#priceIn(rate));
      const owed = this.#owed.get(agent.id);
      // A switch off or shutdown may have happened while startup was waiting.
      const current = this.#agentRecord(agent.id);
      if (this.#closed || !current.earn.enabled || current.earn.retiredAt != null) return;
      // Reconcile stored listing intent before admitting work after a restart.
      if (!await this.#advanceOffer(agent.id, pass)) {
        if (this.#roomFailure(agent.id)) return;
        throw new WalletError("NETWORK", "The services must be reconciled before taking jobs.");
      }
      if (this.#earn.isRecovering(agent.id)) {
        if (this.#earn.hasUnfinishedJob(agent.id)) return;
        await this.#earn.stop(agent.id);
      }
      if (this.#closed || !this.#agentRecord(agent.id).earn.enabled) return;
      const registering = pass === "requested" && !registration && !!currentApproval() && !!this.#chain.withSigningReads && !this.#earn.hasUnfinishedJob(agent.id);
      let first = registering;
      const started = this.#earn.start({
        agentId: agent.id,
        ...(registering && { registrationReads: async (candidate, register) => {
          if (!first || !currentApproval()) return register();
          first = false;
          const protocol = (await findProtocolConfigPda())[0];
          return this.#chain.withSigningReads!([signer.address, candidate, protocol], register, signer.address);
        } }),
        signer,
        minRewardLamports,
        serviceDeposits: () => new Map(agentOffers(this.#agentRecord(agent.id)).flatMap(offer =>
          offer.mint === USDC && offer.depositUnits && offer.listed
            ? [[BigInt(offer.priceLamports), BigInt(offer.depositUnits)] as const] : [])),
        chooseOpenJobs: () => this.#picksOpenJobs(this.#agentRecord(agent.id)),
        chooseHires: () => this.#picksEverything(this.#agentRecord(agent.id)),
        waitingHires: async worker => agentOffers(this.#agentRecord(agent.id)).some(offer => offer.listed) ? waitingHires(this.#chain, worker) : [],
        registeredBefore: () => this.#registeredBefore(agent.id),
        capabilities: this.#enabledServiceMask(current),
        currentCapabilities: async () => {
          const local = this.#enabledServiceMask(this.#agentRecord(agent.id));
          if (local === 1n) return local;
          const registered = await this.#earn.registration(agent.id);
          return registered ? local & registered.account.capabilities : local;
        },
        specialistTerms: required => agentOffers(this.#agentRecord(agent.id)).find(offer => offer.wanted && required > 1n &&
          offer.terms?.servicePin && (BigInt(offer.terms.servicePin.capabilities) & required) === required)?.terms,
        admitsListing: (listing, chosen) => {
          const offers = agentOffers(this.#agentRecord(agent.id));
          // Whoever picks an order is here, also for one that came in before its service went off offer.
          return offers.some(offer => offer.listing === listing && offer.listed && (chosen || this.#attended(agent.id, offer.id)));
        },
        reconcileBeforeOpenJobs: agentOffers(current).some((offer) => offer.wanted && offer.listed),
        ...(owed !== undefined ? { owed } : {}),
        solUsd: () => this.#freshRate(),
        lastSolUsd: () => this.#observedSolUsd ?? this.#store.state.lastSolUsd?.value ?? null,
        quoteLifetimeMs: () => this.#config.prices.remainingMs?.() ?? PRICE_CACHE_MS,
      });
      if (agentOffers(current).some((offer) => offer.wanted)) {
        const resume = started.then(() => this.#earn.canTakeJobs(agent.id) && this.#advanceOffer(agent.id, pass));
        if (this.#earn.hasUnfinishedJob(agent.id)) this.#backgroundWork(resume);
        else await resume;
      } else if (registering) await started;
      this.#store.update((draft) => { draft.agents[agent.id]!.earn.lastError = null; });
    } catch (error) {
      this.#store.update((draft) => { draft.agents[agent.id]!.earn.lastError = "A current dollar price and marketplace connection are needed before taking jobs."; });
      this.#log(`earn ${agent.id}: ${describeError(error)}`);
    }
  }

  async #creditUsdc(
    agentId: string, task: string, signature: string | null,
    collected?: (creator: Address) => Promise<boolean>,
  ) {
    const agent = this.#agentRecord(agentId);
    if (agent.earn.creditedTasks?.[task] || this.#polls.held() || !this.#chain.findSettlement) return;
    const parties = await this.#sellerParties(agentId,task);
    if (!parties?.workerRegistration || parties.workerWallet !== agent.address) return;
    const facts = await this.#chain.findSettlement(task as Address,parties.creatorWallet as Address,{includeFrozen:true});
    if (this.#closed || facts?.mint !== USDC || facts.worker !== parties.workerRegistration || !facts.sellerUnits) return;
    if (facts.sellerCredited) this.#deferredSellerPayments.set(`earn_${agentId}_${task}`, facts.sellerCredited);
    // Opening the job or confirming a collection checks the ledger.
    // A worker event alone cannot establish that it paid this seller.
    if (facts.deferredWallets?.includes(agent.address as Address) &&
        !(await collected?.(parties.creatorWallet as Address))) return;
    if (this.#closed || this.#polls.held()) return;
    this.#deferredSellerPayments.delete(`earn_${agentId}_${task}`);
    this.#onEarnNotice(agentId,{type:"paid",mint:USDC,task,signature,earnedLamports:facts.sellerUnits});
  }

  #onEarnNotice(agentId: string, notice: EarnNotice): void {
    // The worker registers before it starts to watch, and says so: what an overview kept about its record ends.
    // In a chat one that is there stays: a start changes nothing on it. Only "none yet" is over with that.
    if (notice.type === "state") { if (!this.#inChat || !this.#registrations.get(agentId)?.facts) this.#registrations.delete(agentId); this.#balanceReadDue = true; }
    if (notice.type === "attempt-ended") {
      // A chosen step that did not go through: its next quote says so, and the job is read again (0.1.23).
      this.#noteChosenTry(agentId, notice.task, notice.action, notice.outcome);
      this.#emit({ type: "job", jobId: `earn_${agentId}_${notice.task}` });
      // A take that never landed comes back by itself, as a Submit does: nothing was spent. Whoever settled it (the
      // check after its send, the wallet's own look or the worker's reconciliation) says so here.
      if (notice.action === "claim" && notice.outcome === "expired") this.#offerTakeAgain(agentId, notice.task);
    }
    if (notice.type === "claim-ended" || (notice.type === "job-changed" && notice.submitted)) {
      const reason = notice.type === "job-changed" ? "This job was submitted." : notice.reason === "released" ? WORK_JOB_RELEASED : notice.reason === "expired" ? WORK_JOB_EXPIRED : WORK_JOB_REASSIGNED;
      for (const [id, { quote }] of this.#workQuotes) {
        if (quote.agentId === agentId && quote.job.task === notice.task) this.#withdrawWorkQuote(id, reason);
      }
    }
    if ((notice.type === "job-changed" || notice.type === "paid" || notice.type === "claim-ended") && this.hasAgent(agentId)) this.#followClaims(agentId);
    if (notice.type === "job-changed" || notice.type === "paid" || notice.type === "claim-ended") {
      // The buyer and provider can share this wallet. Refresh only the matching
      // buyer job, through its lane, without running any automatic settlement.
      const buyer = Object.values(this.#store.state.jobs).find(job =>
        job.role === "buying" && job.task === notice.task && job.phase === "active");
      if (buyer !== undefined) this.#backgroundWork(this.#advance(buyer.id, false, true));
    }
    if (notice.type === "job-changed" || notice.type === "claim-ended") {
      const jobId = `earn_${agentId}_${notice.task}`;
      const row = notice.type === "job-changed" ? this.#earn.jobs(agentId).find(job => job.task === notice.task) : undefined;
      // A claim locks the deposit and a submission or release can return it.
      // Settlement may also move tokens before the receipt can be verified.
      if ((row?.mint ?? this.#store.state.workRecords?.[jobId]?.parties?.rewardMint) === USDC)
        this.#dropBalances({ keepRegistrations: true });
      if (row?.mint === USDC && (row.state === "paid" || row.state === "not_paid"))
        this.#backgroundWork(this.#creditUsdc(agentId,notice.task,row.settlementSignature));
      this.#emit({ type: "job", jobId });
    }
    if (notice.type === "state" && this.#earn.state(agentId).state === "working") {
      const marker = loadWorkerState(this.#earn.stateDir(agentId)).openClaim;
      // A Take job already reads these in its approval, including a late confirmation.
      if (marker && !(marker.chosen && currentApproval())) this.#backgroundWork(this.#sellerParties(agentId, marker.task, true).then(() => {}));
    }
    if (notice.type === "job-changed" && notice.found) {
      const entry = this.#earn.jobs(agentId).find((job) => job.task === notice.task), jobId = `earn_${agentId}_${notice.task}`;
      this.#store.update((draft) => {
        const agent = draft.agents[agentId];
        if (agent) this.#note(draft, { kind: "note", agentId, jobId,
          text: `${entry?.title ? `The job "${this.#earnedJobName(agent, entry)}"` : "A job"} was missing here. It was found on the marketplace.` });
      });
      this.#emit({ type: "activity" });
    }
    if (notice.type === "repeated") {
      const entry = this.#earn.jobs(agentId).find((job) => job.task === notice.task), jobId = `earn_${agentId}_${notice.task}`;
      this.#store.update((draft) => {
        const agent = draft.agents[agentId];
        if (agent) this.#note(draft, { kind: "note", agentId, jobId,
          text: `${agent.name} sends its delivery for ${entry ? this.#earnedJobName(agent, entry) : "a job"} again without changes: ${repeatedWords(notice.reason)}. The buyer decides about it.` });
      });
      this.#emit({ type: "activity" });
      this.#emit({ type: "job", jobId });
    }
    if (notice.type === "paid" || notice.type === "failed") {
      const jobId = `earn_${agentId}_${notice.task}`;
      const entry = this.#earn.jobs(agentId).find((job) => job.task === notice.task);
      const record = this.#store.state.agents[agentId];
      const name = entry === undefined || record === undefined ? null : this.#earnedJobName(record, entry);
      this.#store.update((draft) => {
        const agent = draft.agents[agentId];
        if (agent === undefined) return;
        if (notice.type === "paid") {
          const credited = agent.earn.creditedTasks ??= {};
          if (credited[notice.task]) return;
          credited[notice.task] = true;
          const mint = notice.mint ?? entry?.mint ?? draft.workRecords?.[jobId]?.parties?.rewardMint;
          if (mint) {
            agent.usdcEarned = String(BigInt(agent.usdcEarned ?? "0") + notice.earnedLamports);
            ((draft.workRecords ??= {})[jobId] ??= {}).usdcEarned = String(notice.earnedLamports);
          }
          else agent.earnedLamports = (BigInt(agent.earnedLamports) + notice.earnedLamports).toString();
          agent.earn.jobsDone += 1;
          // A collected credit already has an activity line. The earnings
          // counters above count only the verified seller share of it. The bond of a
          // dispute that was won comes back in the same transaction as the pay, and its line does not name the pay.
          if (mint === USDC && notice.signature && draft.activity.some(a =>
            a.signature === notice.signature && a.agentId === agentId && a.mint === USDC && a.kind === "note" && /^(?:Collected a USDC credit|Credit collected)/.test(a.text))) return;
          this.#note(draft, {
            kind: "earned",
            text: name === null ? `${agent.name} was paid for a job.` : `${agent.name} was paid for ${name}.`,
            ...(mint && {mint}), lamports: notice.earnedLamports,
            agentId,
            jobId,
            signature: notice.signature,
          });
        } else {
          this.#note(draft, {
            kind: "note",
            text: `${agent.name} could not do ${name ?? "a job"}: ${earnFailureWords(notice.failure)}.`,
            agentId,
            jobId,
          });
        }
      });
      // What is shown of a registration is its deposit and what stands in its way, and pay without a dispute changes neither.
      this.#dropBalances({ keepRegistrations: this.#inChat && notice.type === "paid" && this.#registrations.get(agentId)?.facts?.disputes === 0 });
      this.#emit({ type: "activity" });
      // Hosts tell the person about a job that was paid, or that failed.
      this.#emit({ type: "job", jobId });
    }
    this.#emit({ type: "overview" });
  }

  /**
   * What an earned job is called: the agent's own service when it was a hire
   * of it, else the title its job spec gives (the buyer's words), else a
   * plain stand-in.
   */
  #earnedJobName(agent: AgentRecord, entry: EarnedJob): string {
    if (entry.listing !== null) {
      const offer = agentOffers(agent).find((candidate) => candidate.listing === entry.listing);
      if (offer !== undefined) return offer.name;
    }
    // A hire made by this kind of wallet titles its request "Hire: <service>".
    const title = entry.title?.replace(/^Hire:\s*/u, "").trim() ?? "";
    return title.length > 0 ? title : "Job from the marketplace";
  }

  #attended(agentId: string, offerId: string): boolean {
    return this.#attendance === null || this.#attendance.covers(agentId, offerId);
  }

  /**
   * The host's word that somebody is here to do the orders for these services (without `offers`: for all), for so many
   * seconds from now (0: nobody is). They go on offer and come off with it, the others stay off. It puts nothing on offer
   * that the owner did not approve or has taken off.
   */
  attend(agentId: string, seconds: number, offers?: unknown): { until: number | null } {
    const agent = this.#agentRecord(agentId);
    if (this.#attendance === null) throw new WalletError("NOT_AVAILABLE", "This wallet keeps its services on offer by itself.");
    if (this.#closed) throw new WalletError("NOT_AVAILABLE", "Market has stopped.");
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > ATTEND_MAX_SECS)
      throw new WalletError("BAD_REQUEST", `Say for how many seconds, 0 to ${ATTEND_MAX_SECS}.`);
    if (offers !== undefined && (!Array.isArray(offers) || offers.length > 100 || offers.some((id) => typeof id !== "string")))
      throw new WalletError("BAD_REQUEST", "Name the services by their ids.");
    const before = this.#attendance.word(agent.id);
    this.#attendance.say(agent.id, seconds, (offers as string[] | undefined) ?? null);
    const word = this.#attendance.word(agent.id);
    // Orders that came in while nobody was here are looked at now, not at the watcher's next turn. A bot that picks its
    // orders itself looks at its own list.
    if (word !== before && word !== "" && !this.#picksEverything(agent)) this.#earn.capabilitiesChanged(agent.id);
    this.#watchAttendance();
    return { until: this.#attendance.until(agent.id) };
  }

  /**
   * Lets the services follow who is here and whether the worker can take orders now. What should be on offer is compared
   * with what is, so nothing waits for the wallet's next round, which can be minutes away. A step that failed is tried
   * again soon: after a sleep the network often comes back later than the computer.
   */
  #watchAttendance(): void {
    if (this.#attendance === null || this.#closed) return;
    for (const agent of Object.values(this.#store.state.agents)) {
      const offers = agentOffers(agent);
      if (offers.length === 0) continue;
      const live = offers.filter((offer) => this.#wantsLive(agent, offer));
      const wanted = live.map((offer) => offer.id).join(" ");
      const last = this.#attendanceTries.get(agent.id);
      if (last?.running) continue;
      const same = last?.wanted === wanted;
      const inLine = offers.every((offer) => live.includes(offer) ? offer.status !== "paused" : offer.status !== "live");
      if (same && ((last.done && inLine) || clockOrPast() < last.next)) continue;
      const attempt = { wanted, running: true, done: false, tries: same ? last.tries + 1 : 1, next: 0 };
      this.#attendanceTries.set(agent.id, attempt);
      this.#backgroundWork(this.#advanceOffer(agent.id, "background").catch(() => false).then((done) => {
        attempt.running = false;
        attempt.done = done;
        attempt.next = clockOrPast() + (attempt.tries < ATTENDANCE_QUICK_TRIES ? ATTENDANCE_RETRY_MS : 60_000);
      }));
    }
  }

  /** Read the original funding receipt and current listing without dispatching work. */
  sellerSetup(agentId: string, setupId: string) {
    const agent = this.#agentRecord(agentId);
    const saved = Object.hasOwn(agent.serviceSetups ?? {}, setupId) ? agent.serviceSetups![setupId] : undefined;
    if (!saved) return null;
    const offer = agentOffers(agent).find(o => o.id === saved.offerId);
    return { ...saved, listing: offer?.listing ?? null, stage: offer?.status ?? "problem", error: offer?.error ?? null };
  }

  async setEarn(agentId: string, enabled: boolean, minPayCents?: number, fundingQuoteId?: string, localOnly = false): Promise<AgentView> {
    if (enabled) this.#checkBusinessConsent();
    if (!enabled && fundingQuoteId !== undefined) throw new WalletError("BAD_REQUEST", "Turning off Earns does not use a funding quote.");
    if (minPayCents !== undefined && (!Number.isFinite(minPayCents) || minPayCents < 0))
      throw new WalletError("BAD_REQUEST", "The smallest pay must be zero or more.");
    return this.#requestPreference(agentId, { ...(!enabled && { disabled: true }),
      ...(minPayCents !== undefined && { minPayCents }), ...(fundingQuoteId !== undefined && { fundingQuoteId }) },
      undefined, !enabled && localOnly);
  }

  async #requestPreference(agentId: string, request: NonNullable<AgentRecord["earn"]["pendingEnable"]>, offerAction?: string, localOnly = false): Promise<AgentView> {
    if (this.#closed) throw new WalletError("NOT_AVAILABLE", "Market has stopped.");
    const earn = this.#agentRecord(agentId).earn;
    const id = request.fundingQuoteId;
    const saved = id && (this.#store.state.setupQuotes?.[id] ?? this.#fundingQuotes.get(id));
    const approval = id && earn.pendingEnable?.fundingQuoteId === id ? earn.pendingEnable.approval : saved ? {
      quote: saved.quote, action: saved.action, before: saved.before, offers: saved.offers,
      ...(saved.chainExpires !== undefined && { chainExpires: saved.chainExpires }),
      ...("task" in saved && saved.task !== undefined && { task: saved.task }),
    } : undefined;
    if (approval && approval.quote.agentId !== agentId) throw new WalletError("NOT_ALLOWED", "This quote belongs to another agent.");
    if (id !== undefined) {
      // A receipt answers a replay without superseding a later choice waiting for funding.
      const action = offerAction ?? (request.manual ? "start-manual" : JSON.stringify(["enable", request.minPayCents ?? null]));
      const previous = earn.sellerDecisions?.[id];
      if (previous) {
        if (previous.action !== action) throw new WalletError("PRICE_CHANGED", "This quote approved different terms.");
        if (!previous.landed) throw new WalletError("BAD_REQUEST", "The earlier transfer did not land. Review a new quote.");
        return this.#oneAgentView(agentId);
      }
      if (!approval || approval.quote.expiresAt <= this.#now())
        throw new WalletError("BAD_REQUEST", "That funding quote expired or was already used. Get a new quote.");
      if (approval.action === "start-manual" && !request.manual)
        throw new WalletError("NOT_ALLOWED", "Use this quote for the selected worker setup.");
      if (approval.action !== action || approval.before !== this.#sellerRevision(this.#agentRecord(agentId)))
        throw new WalletError("PRICE_CHANGED", "The service or earning settings changed. Review a new quote.");
      if (earn.pendingEnable && earn.pendingEnable.fundingQuoteId !== id) {
        (await this.#quoteGuard(approval.quote.expiresAt, approval.chainExpires))();
        if (this.#closed || this.#agentRecord(agentId).earn.preferenceId !== earn.preferenceId)
          throw new WalletError("BUSY", "A later earning choice replaced this request.");
      }
    }
    const preferenceId = id ?? newId("earn");
    const intent = { ...request, ...(approval && { approval }) };
    // Persist before entering the seller queue. Off also fences an older signed transfer.
    this.#store.update(draft => {
      const current = draft.agents[agentId]!.earn;
      current.preferenceId = preferenceId;
      current.pendingEnable = intent;
    });
    return this.#lock(`seller-confirm:${agentId}`, () => approvedSend(
      () => this.#applyEnableIntent(agentId, intent, preferenceId, localOnly),
      () => approval ? approval.quote.expiresAt - this.#now() : Infinity));
  }

  async #applyEnableIntent(agentId: string, intent: NonNullable<AgentRecord["earn"]["pendingEnable"]>, preferenceId?: string, localOnly = false): Promise<AgentView> {
    const { approval, fundingQuoteId: id } = intent;
    const current = () => {
      if (this.#closed) throw new WalletError("NOT_AVAILABLE", "Market has stopped.");
      if (this.#agentRecord(agentId).earn.preferenceId !== preferenceId)
        throw new WalletError("BUSY", "A later earning choice replaced this request.");
    };
    current();
    try {
      if (approval && approval.quote.expiresAt <= this.#now() &&
          !this.#agentRecord(agentId).earn.sellerDecisions?.[approval.quote.quoteId])
        throw new WalletError("PRICE_CHANGED", "The funding quote expired.");
      let result: AgentView;
      if (intent.manual && id) result = await this.#startManual(agentId, id, current);
      else if (intent.offer && id) result = await this.#setOffer(agentId, intent.offer.input, intent.offer.offerId, id, current);
      else result = await this.#setEarn(agentId, !intent.disabled, intent.minPayCents, id, false, current, localOnly);
      if (this.#agentRecord(agentId).earn.preferenceId === preferenceId) this.#clearEnableIntent(agentId);
      return result;
    } catch (error) {
      // Transport failures before a receipt are retryable. After a signature the
      // receipt checker alone decides whether the approval has been spent.
      if (!this.#closed && this.#agentRecord(agentId).earn.preferenceId === preferenceId &&
          error instanceof WalletError && !["NETWORK", "BUSY", "INTERNAL"].includes(error.code) &&
          !error.retryable && !this.#agentRecord(agentId).earn.pendingListingSends?.some(send => send.operation?.kind === "funding"))
        this.#clearEnableIntent(agentId, describeError(error));
      throw error;
    }
  }

  async #setEarn(agentId: string, enabled: boolean, minPayCents?: number, fundingQuoteId?: string, manual = false, admitted?:()=>void, localOnly = false): Promise<AgentView> {
    if (this.#closed) throw new WalletError("NOT_AVAILABLE", "Market has stopped.");
    const agent = this.#agentRecord(agentId);
    if (enabled) this.#checkPendingFunding(agentId);
    if (!enabled && fundingQuoteId !== undefined) throw new WalletError("BAD_REQUEST", "Turning off Earns does not use a funding quote.");
    if (enabled) this.#refuseIfRetired(agent);
    if (minPayCents !== undefined && (!Number.isFinite(minPayCents) || minPayCents < 0)) {
      throw new WalletError("BAD_REQUEST", "The smallest pay must be zero or more.");
    }
    if (enabled) {
      if (!this.#earn.executorFor(agentId)) {
        throw new WalletError(
          "NOT_AVAILABLE",
          "This computer is not set up to do jobs yet.",
        );
      }
      if (fundingQuoteId !== undefined) {
        const consume = () => this.#consumeFunding(fundingQuoteId, {
          ...(admitted && { admitted }), agentId, action: manual ? "start-manual" : JSON.stringify(["enable", minPayCents ?? null]),
          effect: { minPayCents: minPayCents ?? agent.earn.minPayCents },
        });
        const decision = this.#chain.withSigningReads && currentApproval() && !await this.#earn.marketplaceAgent(agentId)
          ? await this.#chain.withSigningReads([agent.address as Address, this.mainAddress, (await findProtocolConfigPda())[0]], consume)
          : await consume();
        if (this.#agentRecord(agentId).earn.preferenceId !== agent.earn.preferenceId) return this.#oneAgentView(agentId);
        if (decision.replayed) return this.#oneAgentView(agentId);
      } else await this.#fundEarning(agent, undefined, admitted);
    }
    if (this.#agentRecord(agentId).earn.preferenceId !== agent.earn.preferenceId) return this.#oneAgentView(agentId);
    // Setting money aside takes a moment; the agent may have been stopped for good meanwhile.
    if (enabled) this.#refuseIfRetired(this.#agentRecord(agentId));
    if (!(enabled && fundingQuoteId)) this.#store.update((draft) => {
      const entry = draft.agents[agentId]!;
      delete entry.earn.pendingEnable;
      if (entry.earn.enabled !== enabled) agentOffers(entry).forEach(clearOfferFundingWait);
      entry.earn.enabled = enabled && entry.earn.retiredAt == null;
      if (enabled && agentOffers(entry).length === 0) entry.earn.chooseOpenJobs ??= false;
      entry.earn.lastError = null;
      if (minPayCents !== undefined) entry.earn.minPayCents = Math.round(minPayCents);
    });
    this.#clearEnableIntent(agentId);
    if (enabled) {
      // Switching on is the person's go to try again after the agent
      // stopped because several jobs in a row failed.
      if (this.#earn.pausedReason(agentId) !== null) {
        await this.#earn.stop(agentId);
        this.#earn.clearPause(agentId);
      }
      await this.#continueSellerAction(agentId, fundingQuoteId, () => this.#startEarning(this.#agentRecord(agentId)));
    } else {
      // stop aborts discovery synchronously. Its promise still drains the job,
      // but the owner can turn other agents off while that work finishes.
      this.#backgroundWork(this.#earn.stop(agentId).then(() => this.#resumeEarning(agentId)));
    }
    // A service follows the switch, while Off remains responsive to the owner.
    if (!enabled) this.#backgroundWork(approvedSend(() => this.#advanceOffer(agentId)).then(() => {
      this.#emit({ type: "overview" });
    }));
    this.#emit({ type: "overview" });
    // The switch has completed in the seller queue. Only the reply can skip the refresh.
    if (!enabled && localOnly) return this.#agentView(this.#agentRecord(agentId), this.#localBalances());
    return this.#oneAgentView(agentId);
  }

  #clearEnableIntent(agentId: string, error?: string): void {
    if (!this.#agentRecord(agentId).earn.pendingEnable) return;
    this.#store.update(draft => {
      const earn = draft.agents[agentId]!.earn;
      delete earn.pendingEnable;
      if (error) earn.lastError = error;
    });
  }

  /** A stopped agent takes no jobs and offers nothing, ever. */
  #refuseIfRetired(agent: AgentRecord): void {
    if (agent.earn.retiredAt != null || this.#retiring.has(agent.id)) {
      throw new WalletError("NOT_ALLOWED", `${agent.name} stopped earning for good.`);
    }
  }

  /**
   * Why the agent cannot stop earning for good right now, in plain words, or
   * null when nothing the wallet knows of stands in the way. `facts` is its
   * record on the marketplace. Jobs it still holds are judged only when
   * `jobs` is true: after its own jobs were brought up to date, which may
   * have paid a delivery whose buyer went quiet or let go of a lapsed hold.
   * Judged before that, a refusal could never clear while earning is off.
   */
  #retireRefusal(agent: AgentRecord, facts: RegistrationFacts, jobs: boolean): string | null {
    if (agent.earn.enabled) {
      const onOffer = agentOffers(agent).find((offer) => offer.wanted);
      return onOffer !== undefined
        ? `${agent.name} still offers “${onOffer.name}”. Switch off Earns first.`
        : `${agent.name} is still taking jobs. Switch off Earns first.`;
    }
    if (facts.suspended) {
      return `The marketplace has suspended ${agent.name}, so its deposit cannot come back for now.`;
    }
    if (facts.disputes > 0) {
      return `A job ${agent.name} did is in a dispute on the marketplace. Try again once that is settled.`;
    }
    if (jobs && facts.activeTasks > 0) {
      const jobs = this.#earn.jobs(agent.id);
      if (jobs.some((job) => job.state === "working")) {
        // With Earns off its loop is not running, so the job goes on only with it.
        return `${agent.name} has a job it has not finished. Switch on Earns until it is paid, then switch it off and try again.`;
      }
      if (jobs.some((job) => job.state === "delivered")) {
        return `${agent.name} is waiting to be paid for a job. Try again once it is paid.`;
      }
      return `${agent.name} still holds a job it gave up. Try again once that job's time runs out.`;
    }
    return null;
  }

  /**
   * Stop an agent earning for good. Owner only. Refused, with a sentence
   * that says why, while it still takes jobs (Earns on, a service on offer),
   * has a job that is not finished or holds one. Otherwise its own jobs are
   * brought up to date, every service it has on the marketplace is taken off
   * for good, and then the agent is retired there, which brings its deposit
   * for taking jobs back to its own wallet. A hire of it that nobody started
   * stops it just before that, since the buyer would wait for nothing.
   */
  async retireAgent(agentId: string): Promise<AgentView> {
    const first = this.#agentRecord(agentId);
    if (first.earn.retiredAt != null) return this.#oneAgentView(agentId);
    if (this.#retiring.has(agentId)) {
      throw new WalletError("BUSY", `${first.name} is already stopping.`);
    }
    this.#retiring.add(agentId);
    try {
      // Not alongside a step that puts one of its services on offer.
      await this.#lock(`offer:${agentId}`, () => approvedSend(() => this.#retire(agentId)));
    } finally {
      this.#retiring.delete(agentId);
    }
    this.#dropBalances();
    this.#emit({ type: "overview" });
    this.#emit({ type: "activity" });
    return this.#oneAgentView(agentId);
  }

  async #retire(agentId: string): Promise<void> {
    const agent = this.#agentRecord(agentId);
    this.#checkPendingFunding(agentId);
    if (agent.earn.enabled) {
      throw new WalletError(
        "NOT_ALLOWED",
        this.#retireRefusal(agent, { stake: 0n, activeTasks: 0, disputes: 0, retired: false, suspended: false }, true)!,
      );
    }
    const providerAgent = await this.#earn.marketplaceAgent(agentId);
    const found =
      providerAgent === null ? null : await unreachable(() => readAgent(this.#chain, providerAgent));
    if (providerAgent === null || found === null) {
      throw new WalletError(
        "NOT_ALLOWED",
        `${agent.name} has never taken jobs, so it has no deposit to get back.`,
      );
    }
    if (isRetiredAgent(found)) {
      // Retired already (the wallet stopped right after it last time).
      this.#markRetired(agentId, providerAgent, null, null);
      return;
    }
    // Nothing is sent for an agent the marketplace would refuse anyway.
    const first = this.#retireRefusal(agent, registrationFacts(found), false);
    if (first !== null) throw new WalletError("NOT_ALLOWED", first);
    // Earning is off, so its loop is stopped or finishing a job; let it end,
    // then bring its own jobs up to date: what was paid meanwhile, a buyer
    // who let the review time pass, a job it gave up whose time is over.
    await this.#earn.stop(agentId);
    const signer = await this.#signer(agent.keyId);
    await this.#earn.tidyUp({ agentId, signer, minRewardLamports: 0n });
    const now = await unreachable(() => readAgent(this.#chain, providerAgent));
    if (now === null) {
      throw new WalletError("NETWORK", "Market could not reach the marketplace right now. Try again in a moment.");
    }
    const refusal = this.#retireRefusal(this.#agentRecord(agentId), registrationFacts(now), true);
    if (refusal !== null) throw new WalletError("NOT_ALLOWED", refusal);

    // Every listing it has counts, the ones this wallet replaced too.
    const listings = new Map<Address, number>();
    await unreachable(async () => {
      for (const offer of agentOffers(agent)) {
        if (offer.listing === null) continue;
        const account = await readListing(this.#chain, offer.listing as Address);
        if (account !== null) listings.set(offer.listing as Address, Number(account.state));
      }
      for (const entry of await listingsOf(this.#chain, providerAgent)) {
        listings.set(entry.address, Number(entry.listing.state));
      }
    });
    // One still on offer (taking it off had failed) is taken off first, which
    // can be undone: from then on nobody can hire the agent.
    const onOffer = [...listings].filter(([, state]) => state === LISTING_STATE_ACTIVE).map(([listing]) => listing);
    if (onOffer.length > 0) {
      const paused = await unreachable(() => sendListingStates(this.#chain, signer, providerAgent, onOffer, "Paused"));
      this.#patchListingSignatures(agentId, paused);
      for (const listing of onOffer) listings.set(listing, LISTING_STATE_PAUSED);
    }
    // A hire made before that and not started yet: only this agent may do
    // it, so the buyer would wait out the whole time to deliver for nothing.
    // Nothing for good has happened yet; with Earns on again it gets done.
    const waiting = await unreachable(() => waitingHires(this.#chain, providerAgent));
    if (waiting.length > 0) {
      this.#owed.set(agentId, new Map(waiting.map((hire) => [hire.task, hire.rewardLamports])));
      throw new WalletError(
        "NOT_ALLOWED",
        `Someone hired ${agent.name} and is waiting for the work. Switch on Earns until it is done and paid, then switch it off and try again.`,
      );
    }

    // Its services off the marketplace for good, then the agent.
    const toRetire = [...listings].filter(([, state]) => state !== LISTING_STATE_RETIRED).map(([listing]) => listing);
    const sent = await unreachable(() => sendListingStates(this.#chain, signer, providerAgent, toRetire, "Retired"));
    this.#patchListingSignatures(agentId, sent);

    const before = await unreachable(() => this.#chain.readRawAccount(providerAgent));
    const signature = await unreachable(() => sendRetireAgent(this.#chain, signer, providerAgent));
    const after = await this.#chain.readRawAccount(providerAgent).catch(() => null);
    const returned =
      before !== null && after !== null && before.lamports > after.lamports
        ? before.lamports - after.lamports
        : found.stake;
    this.#markRetired(agentId, providerAgent, signature, returned);
  }

  #patchListingSignatures(agentId: string, sent: ReadonlyMap<Address, string>): void {
    this.#store.update((draft) => {
      const owner = draft.agents[agentId];
      if (owner === undefined) return;
      for (const offer of agentOffers(owner)) {
        const signature = offer.listing === null ? undefined : sent.get(offer.listing as Address);
        if (signature !== undefined) offer.signatures.state = signature;
      }
    });
  }

  /**
   * The marketplace says the agent is retired but this wallet's records do
   * not (a journal restored from before, or a retirement whose answer was
   * lost): record it, and stop anything still running for it. Nothing brings
   * the agent back afterwards, so the marketplace is asked twice.
   */
  async #noticeRetired(agentId: string, { address, account }: { address: Address; account: AgentRegistration }): Promise<boolean> {
    const agent = this.#store.state.agents[agentId];
    if (agent === undefined || !isRetiredAgent(account)) return false;
    if (agent.earn.retiredAt == null) {
      const again = await readAgent(this.#chain, address);
      if (again === null || !isRetiredAgent(again))
        throw new WalletError("NETWORK", "The marketplace's answers about this agent differ. Market looks again.");
      this.#markRetired(agentId, address, null, null);
    }
    return true;
  }

  /** Record that the agent was retired on the marketplace. */
  #markRetired(agentId: string, address: Address, signature: string | null, returned: bigint | null): void {
    this.#contacts.forget(address);
    this.#store.update((draft) => {
      const agent = draft.agents[agentId];
      if (agent === undefined) return;
      agent.earn.enabled = false;
      agent.earn.lastError = null;
      agent.earn.retiredAt = this.#now();
      this.#registrations.delete(agentId);
      for (const offer of agentOffers(agent)) {
        offer.wanted = false;
        offer.status = "paused";
        offer.error = null;
      }
      // Retiring always returns the deposit; the amount is known when this wallet saw it happen.
      this.#note(draft, {
        kind: "returned",
        text: `${agent.name} stopped earning for good. Its deposit came back to its own money.`,
        lamports: returned,
        agentId,
        ...(signature === null ? {} : { signature }),
      });
    });
    // Whatever may still run for it ends (a switch that raced this one).
    void this.#earn.stop(agentId);
    this.#owed.delete(agentId);
    this.#emit({ type: "overview" });
  }

  // -------------------------------------------------------------- offer

  #patchOffer(agentId: string, offerId: string, patch: (offer: OfferRecord) => void): void {
    this.#store.update((draft) => {
      const agent = draft.agents[agentId];
      const offer = agent === undefined ? undefined : agentOffers(agent).find((entry) => entry.id === offerId);
      if (offer) patch(offer);
    });
  }

  /**
   * Offer a service others can hire, done by this agent while it takes jobs.
   * An agent can offer several. `offerId` names one of them: then `input`
   * changes its price or description and `null` takes it off offer. Without
   * `offerId` a new service is offered, unless the agent already has one by
   * that name, which is then changed (or offered again, if it was taken off).
   * Owner only.
   */
  async setOffer(
    agentId: string,
    input: SellerOfferInput | null,
    offerId?: string,
    fundingQuoteId?: string,
  ): Promise<AgentView> {
    if (input) this.#checkBusinessConsent();
    if (input?.enableEarns && fundingQuoteId) {
      const agent = this.#agentRecord(agentId);
      const name = tidyText(input.name, 60);
      const summary = tidyText(input.summary, 280);
      if (!name || !summary) throw new WalletError("BAD_REQUEST", "Give the service a name and description.");
      const previous = agentOffers(agent).find(offer => offerId === undefined ? offer.name === name && !offer.retired : offer.id === offerId);
      const price = await this.#offerLamports(input.price);
      const terms = resolveTerms(input.deliverySecs === undefined ? input.terms : { ...input.terms, deliverySecs: input.deliverySecs }, previous, "mint" in input.price ? input.price.mint : undefined);
      if (this.#agentRecord(agentId).earn.preferenceId !== agent.earn.preferenceId)
        throw new WalletError("BUSY", "A later earning choice replaced this request.");
      return this.#requestPreference(agentId, { fundingQuoteId, offer: { input, ...(offerId !== undefined && { offerId }) } },
        this.#quotedOfferKey(offerId, name, summary, price, terms, input.enableEarns, input.setupId, "mint" in input.price ? input.price.mint : undefined));
    }
    return this.#lock(`seller-confirm:${agentId}`, () => this.#sellerApproval(fundingQuoteId,
      () => this.#setOffer(agentId, input, offerId, fundingQuoteId)));
  }

  async #serviceReads<T>(agent: AgentRecord, offer: OfferRecord, run: () => Promise<T>): Promise<T> {
    if (!currentApproval() || !this.#chain.withSigningReads) return run();
    const provider = await this.#earn.marketplaceAgent(agent.id);
    if (!provider) return run();
    const listing = await listingAddressFor(provider, values.hexToBytes(offer.listingIdHex));
    const payer = agent.address as Address;
    const keys = [payer, provider, listing, (await findProtocolConfigPda())[0],
      (await findAgentStatsPda({ creatorAgent: provider }))[0]];
    if (offer.wanted) keys.push(...await gateAccounts({ listing, hash: values.hexToBytes(offer.specHashHex) }, this.#approvers));
    return this.#chain.withSigningReads(keys, run, payer);
  }

  async #setOffer(agentId: string, input: SellerOfferInput | null, offerId?: string, fundingQuoteId?: string, admitted?: () => void): Promise<AgentView> {
    const agent = this.#agentRecord(agentId);
    if (input !== null) {
      this.#refuseIfRetired(agent);
      this.#checkPendingFunding(agentId);
    }
    const offers = agentOffers(agent);
    if (input === null) {
      if (fundingQuoteId !== undefined) throw new WalletError("BAD_REQUEST", "Taking a service off offer does not use a funding quote.");
      const wanted = offers.filter((offer) => offer.wanted);
      const target =
        offerId !== undefined
          ? offers.find((offer) => offer.id === offerId)
          : wanted.length === 1
            ? wanted[0]
            : undefined;
      this.#checkPendingFunding(agentId, { offerId: target?.id ?? offerId });
      if (offerId !== undefined && target === undefined) {
        throw new WalletError("NOT_FOUND", "That service does not exist.");
      }
      if (target === undefined && wanted.length > 1) {
        throw new WalletError("BAD_REQUEST", "Say which service to take off offer.");
      }
      if (target !== undefined && target.wanted) {
        this.#patchOffer(agentId, target.id, (offer) => {
          clearOfferFundingWait(offer);
          offer.wanted = false;
          delete offer.whileAsleep;
          delete offer.reconciledForLive;
          offer.error = null;
        });
        await this.#serviceReads(agent, { ...target, wanted: false }, () => this.#advanceOffer(agentId));
        this.#emit({ type: "overview" });
      }
      return this.#oneAgentView(agentId);
    }
    if (typeof input !== "object") {
      throw new WalletError("BAD_REQUEST", "That service is not valid.");
    }
    if (!this.#earn.available) {
      throw new WalletError("NOT_AVAILABLE", "This computer is not set up to do jobs yet.");
    }
    if (input.enableEarns && !fundingQuoteId) throw new WalletError("APPROVAL_REQUIRED", "Approve the service setup quote in Market.");
    checkOfferDelivery(input.deliverySecs);
    const name = tidyText(input.name, 60);
    if (name === null) throw new WalletError("BAD_REQUEST", "Give the service a name.");
    if (Buffer.byteLength(name, "utf8") > LISTING_NAME_MAX_BYTES) {
      throw new WalletError(
        "BAD_REQUEST",
        `Use a shorter name: up to ${LISTING_NAME_MAX_BYTES} letters.`,
      );
    }
    const summary = tidyText(input.summary, 280);
    if (summary === null) {
      throw new WalletError("BAD_REQUEST", "Say what the buyer gets, in a sentence.");
    }
    let current: OfferRecord | null;
    if (offerId !== undefined) {
      current = offers.find((offer) => offer.id === offerId) ?? null;
      if (current === null) throw new WalletError("NOT_FOUND", "That service does not exist.");
      if (current.retired) throw new WalletError("NOT_ALLOWED", RETIRED_OFFER);
      if (current.listed && current.name !== name) {
        throw new WalletError(
          "BAD_REQUEST",
          "A service's name cannot be changed once it exists. Its price and description can.",
        );
      }
      if (offers.some((offer) => offer.id !== offerId && offer.wanted && offer.name === name)) {
        throw new WalletError("BAD_REQUEST", "This agent already offers a service by that name.");
      }
    } else {
      // The same name is the same service: change it, or offer it again.
      current = offers.find((offer) => offer.name === name && !offer.retired) ?? null;
      if (current === null && offers.filter((offer) => offer.wanted).length >= MAX_OFFERS_PER_AGENT) {
        throw new WalletError(
          "BAD_REQUEST",
          `An agent can offer up to ${MAX_OFFERS_PER_AGENT} services. Take one off offer first.`,
        );
      }
    }
    const priceLamports = await this.#offerLamports(input.price);
    const mint = "mint" in input.price ? input.price.mint : undefined;
    if (current && current.mint !== mint) throw new WalletError("PRICE_CHANGED","Create a new service to change currency.");
    if (!mint) this.#checkOfferPrice(priceLamports);
    else if (!fundingQuoteId) throw new WalletError("APPROVAL_REQUIRED","Review the USDC service and its SOL costs in Market.");
    const terms = resolveTerms(input.deliverySecs === undefined ? input.terms : { ...input.terms, deliverySecs: input.deliverySecs }, current, mint);
    const spec = this.#sellerSpec(agent, { name, summary, ...terms }, current, priceLamports);
    const category = terms.category;
    const hash = await jobSpecHash(spec);
    const price = priceLamports.toString();
    const id = current?.id ?? values.bytesToHex(values.randomId32());
    const previous = current;
    const sameWords = previous !== null && previous.specHashHex === hash.hex;
    const sameTerms = previous !== null && JSON.stringify(storedTerms(previous)) === JSON.stringify(terms);
    if (!fundingQuoteId && (terms.operator !== (previous?.terms?.operator ?? null) ||
      terms.operatorFeeBps !== (previous?.terms?.operatorFeeBps ?? 0))) {
      throw new WalletError("APPROVAL_REQUIRED", "Review a funding quote before changing the operator or share.");
    }
    const next: OfferRecord = {
      id,
      listingIdHex: previous?.listingIdHex ?? values.bytesToHex(values.randomId32()),
      listing: previous?.listing ?? null,
      listed: previous?.listed ?? false,
      name,
      summary,
      category,
      ...(mint && {mint}),
      priceLamports: price,
      deliverySecs: previous?.deliverySecs ?? terms.deliverySecs,
      ...((input.deliverySecs !== undefined || input.terms?.deliverySecs !== undefined) && { pendingDeliverySecs: terms.deliverySecs }),
      terms,
      spec,
      specHashHex: hash.hex,
      specUri: sameWords ? (previous.specUri ?? null) : null,
      wanted: true,
      status:
        previous !== null && previous.status === "live" && previous.wanted && sameTerms && sameWords && previous.priceLamports === price
          ? "live"
          : "getting_ready",
      error: null,
      // A changed description is checked straight away; the same words are
      // not asked about again sooner than before.
      lastCheckAt: sameWords ? previous.lastCheckAt : null,
      refused: sameWords ? previous.refused : null,
      ...(previous?.checkPayments && { checkPayments: previous.checkPayments }),
      signatures: previous?.signatures ?? {},
    };
    return this.#serviceReads(agent, next, async () => {
      if (fundingQuoteId !== undefined) {
        const action = this.#quotedOfferKey(offerId, name, summary, priceLamports, terms, input.enableEarns, input.setupId, "mint" in input.price ? input.price.mint : undefined);
        const decision = await this.#consumeFunding(fundingQuoteId, { agentId, action, ...(admitted && { admitted }), effect: { offer: next, ...(input.setupId && { setupId: input.setupId }), ...(input.enableEarns && { enableEarns: true }) } });
        if (decision.replayed) return this.#oneAgentView(agentId);
      } else {
        if (previous?.status === "awaiting_approval" && sameTerms && sameWords && previous.priceLamports === price)
          return this.#oneAgentView(agentId);
        if (terms.servicePin || terms.modelCapCents || terms.minimumMarginCents || terms.childPolicy)
          throw new WalletError("APPROVAL_REQUIRED", "Review the rehearsed service and spending limits in Market.");
        await Promise.all([this.#serviceAdmission(agentId, priceLamports, terms, spec), this.#checkOfferWords(agent, [next])]);
        this.#store.update((draft) => saveSellerOffer(draft.agents[agentId]!, next));
      }
      await this.#continueSellerAction(agentId, fundingQuoteId, async () => {
        if (input.enableEarns) await this.#startEarning(this.#agentRecord(agentId));
        await this.#advanceOffer(agentId);
      });
      this.#emit({ type: "overview" });
      return this.#oneAgentView(agentId);
    });
  }

  /** Behind the owner's lock: services of an agent that are on offer and in no record (found-orders.ts). They can be put on offer again. */
  async #withdrawForgotten(agentId: string): Promise<boolean> {
    // Until then the old computer may still do their orders.
    if (this.#store.state.businessRecovery?.requiresConsent) return false;
    const agent = this.#agentRecord(agentId);
    await this.#earn.knowRegistration(agentId, agent.address as Address, () => this.#registeredBefore(agentId));
    const provider = await this.#earn.marketplaceAgent(agentId);
    if (provider === null) return true;
    const onOffer = (await listingsOf(this.#chain, provider)).filter(({ listing }) => Number(listing.state) === LISTING_STATE_ACTIVE);
    // Read after the marketplace: one that goes on offer in this moment stands in the records first.
    const known = new Set(agentOffers(this.#agentRecord(agentId)).map(offer => offer.listingIdHex));
    const forgotten = onOffer.filter(({ listing }) => !known.has(values.bytesToHex(new Uint8Array(listing.listingId))));
    if (forgotten.length === 0) return true;
    await sendListingStates(this.#chain, await this.#signer(agent.keyId), provider, forgotten.map(({ address }) => address), "Paused");
    this.#dropBalances();
    this.#store.update(draft => {
      for (const { listing } of forgotten) this.#note(draft, { kind: "note", agentId, jobId: null,
        text: `The service "${values.decodeListingName(new Uint8Array(listing.name))}" was missing here. It was found on the marketplace and taken off offer.` });
    });
    this.#emit({ type: "activity" });
    this.#emit({ type: "overview" });
    return true;
  }

  /** The agent takes one of its own services off offer, in a wallet that follows who is here. Putting it back is the owner's. */
  async withdrawOffer(agentId: string, offerId: string): Promise<{ status: OfferView["status"] }> {
    if (this.#attendance === null) throw new WalletError("NOT_ALLOWED", "Only the owner of this balance can do that.");
    const agent = await this.setOffer(agentId, null, offerId);
    return { status: agent.earn.offers.find((offer) => offer.id === offerId)!.status };
  }

  /**
   * The owner keeps one service on offer also while nobody is here, for a computer that sleeps (`EarnOptions.attended`).
   * Nothing can take it off then: an order waits until somebody looks, or its buyer gets the price back.
   */
  async keepOnOffer(agentId: string, offerId: string, on: boolean): Promise<AgentView> {
    if (typeof on !== "boolean") throw new WalletError("BAD_REQUEST", "Say whether the service stays on offer.");
    if (this.#attendance === null) throw new WalletError("NOT_AVAILABLE", "This wallet keeps its services on offer by itself.");
    const offers = agentOffers(this.#agentRecord(agentId));
    const offer = offers.find((entry) => entry.id === offerId);
    if (offer === undefined) throw new WalletError("NOT_FOUND", "That service does not exist.");
    if (on) {
      if (offer.retired) throw new WalletError("NOT_ALLOWED", RETIRED_OFFER);
      if (!offer.wanted) throw new WalletError("NOT_ALLOWED", "This service is off offer. Put it back on offer first.");
      if (wantedDeliverySecs(offer) < WHILE_ASLEEP_LEAST_SECS)
        throw new WalletError("BAD_REQUEST", "A service that stays on offer while the computer sleeps needs at least 2 hours to deliver.");
      const other = offers.find((entry) => entry.whileAsleep && entry.id !== offerId);
      if (other) throw new WalletError("NOT_ALLOWED", `Only one service can stay on offer while the computer sleeps. "${other.name}" does.`);
    }
    if (offer.whileAsleep !== (on || undefined)) {
      this.#patchOffer(agentId, offerId, (entry) => { if (on) entry.whileAsleep = true; else delete entry.whileAsleep; });
      this.#watchAttendance();
      this.#emit({ type: "overview" });
    }
    return this.#oneAgentView(agentId);
  }

  /**
   * Take one service off the marketplace for good. Owner only. Nobody can order it again, and it cannot come back: the
   * same name later is a new service. Refused while an order for it waits or is being done, since only this agent may do it.
   */
  async retireOffer(agentId: string, offerId: string): Promise<AgentView> {
    const known = () => {
      const offer = agentOffers(this.#agentRecord(agentId)).find((entry) => entry.id === offerId);
      if (offer === undefined) throw new WalletError("NOT_FOUND", "That service does not exist.");
      return offer;
    };
    if (known().retired) return this.#oneAgentView(agentId);
    await this.#lock(`seller-confirm:${agentId}`, () => approvedSend(async () => {
      // Off offer first, which can be undone. From then on no new order can come in between.
      await this.#setOffer(agentId, null, offerId);
      await this.#lock(`offer:${agentId}`, () => this.#withListingTransport(agentId, this.#listingAbort.signal, async () => {
        if (await this.#reconcileListingSends(agentId) === null)
          throw new WalletError("NETWORK", "Market is still checking the last change to this service. Try again in a moment.");
        const { listing } = known();
        const account = listing === null ? null : await unreachable(() => readListing(this.#chain, listing as Address));
        if (account !== null && Number(account.state) !== LISTING_STATE_RETIRED) {
          if (Number(account.state) !== LISTING_STATE_PAUSED)
            throw new WalletError("NETWORK", "The service could not be taken off offer yet. Try again in a moment.");
          const waiting = await unreachable(() => waitingHires(this.#chain, account.providerAgent));
          if (waiting.some((hire) => hire.listing === listing) ||
              this.#earn.jobs(agentId).some((job) => job.listing === listing && job.state === "working"))
            throw new WalletError("NOT_ALLOWED", "Somebody ordered this service and waits for it. Finish that order first.");
          await sendListingState(this.#chain, await this.#signer(this.#agentRecord(agentId).keyId),
            { listing: listing as Address, providerAgent: account.providerAgent, state: "Retired" });
          this.#dropBalances();
        }
        this.#patchOffer(agentId, offerId, (entry) => { entry.retired = true; entry.status = "paused"; entry.error = null; });
      }));
    }));
    this.#emit({ type: "overview" });
    return this.#oneAgentView(agentId);
  }

  /**
   * Where this service's description is published, publishing it first when
   * that has not happened for these exact words. Null when the network has
   * nowhere to publish it.
   */
  async #publishedOffer(agent: AgentRecord, offer: OfferRecord): Promise<string | null> {
    const known = offer.specUri ?? null;
    if (known !== null) return known;
    const uri = await this.#services.publishListing({
      spec: offer.spec,
      specHashHex: offer.specHashHex,
      signer: await this.#signer(agent.keyId),
    });
    if (uri !== null) {
      this.#patchOffer(agent.id, offer.id, (entry) => {
        if (entry.specHashHex === offer.specHashHex) entry.specUri = uri;
      });
    }
    return uri;
  }

  #withListingTransport<T>(agentId: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return inTransportScope({
      signal,
      ...(this.#config.listingTimeoutMs !== undefined && { timeoutMs: this.#config.listingTimeoutMs }),
      sending: (receipt) => this.#store.update((draft) => {
        const agent = draft.agents[agentId]!;
        const op = receipt.operation;
        // Readiness or owner intent can change during signing or blockhash lookup.
        const opening = op?.kind === "create" ? [op.listing] : op?.kind === "state" && op.state === "Active" ? op.listings : [];
        for (const listing of opening) {
          const offer = agentOffers(agent).find((entry) => entry.listing === listing);
          if (!offer || !this.#wantsLive(agent, offer)) throw new Error("The service is no longer ready to take jobs.");
        }
        const pending = agent.earn.pendingListingSends ??= [];
        if (pending.some((entry) => entry.signature === receipt.signature)) return;
        if (op?.kind === "funding") {
          if (op.decision && this.#now() >= op.decision.expiresAt) throw new WalletError("PRICE_CHANGED", "The funding quote expired before signing finished.");
          if (op.charge) this.#reserveCharge(agent, op.charge);
        }
        pending.push(receipt);
      }),
      confirmed: (signature, operation) => this.#finishListingSend(agentId, signature, true, operation),
    }, work);
  }

  async #reconcileListingSends(agentId: string): Promise<Set<string> | null> {
    const pendingOffers = new Set<string>();
    // A cancelled HTTP request may already have broadcast. Never admit
    // jobs or send a conflicting listing change while it can still land.
    const receipts = this.#store.state.agents[agentId]!.earn.pendingListingSends ?? [];
    if (receipts.some(({ operation }) => operation?.kind === "funding" && operation.decision?.network &&
        operation.decision.network !== this.#chain.network)) return null;
    // Only the independent status reads run together. Apply evidence in
    // receipt order, including the first one that still blocks this pass.
    const results = await Promise.allSettled(receipts.map(receipt => this.#chain.listingSendOutcome?.(receipt)));
    for (const [index, receipt] of receipts.entries()) {
      const offerId = fundedOfferId(receipt.operation);
      const result = results[index]!;
      if (result.status === "rejected") {
        if (offerId === undefined || this.#chain.rpcPaused || rpcBusy(result.reason)) throw result.reason;
        this.#log(`funding ${offerId}: ${describeError(result.reason)}`);
        pendingOffers.add(offerId);
        continue;
      }
      let outcome = result.value;
      // Older adapters know only that a send is terminal. That suffices
      // for legacy receipts, whose listing state is read back below.
      if (!outcome && !receipt.operation && await this.#chain.listingSendSettled?.(receipt)) outcome = "failed";
      if (!outcome || outcome === "pending") {
        if (offerId === undefined) return null;
        pendingOffers.add(offerId);
        continue;
      }
      this.#finishListingSend(agentId, receipt.signature, outcome === "landed");
      if (outcome === "landed") {
        this.#dropBalances();
        this.#emit({ type: "overview" });
        if (receipt.operation?.kind === "funding" || receipt.operation?.kind === "create") this.#emit({ type: "activity" });
      }
    }
    return pendingOffers;
  }

  /** A launch wakes only checks stopped by a missing door. The owner can also
   * request a new check for one seller. Neither request changes listing intent. */
  async checkRoom(request: MethodParams<"earn.checkRoom">): Promise<void> {
    if ("ready" in request) {
      this.#earn.setKeyDoor(request.ready);
      if (!request.ready) return;
    }
    for (const [id, { error }] of [...this.#roomFailures]) {
      if ("ready" in request ? !(error instanceof KeyDoorUnavailable) : id !== request.agentId || !this.#roomFailure(id)) continue;
      await this.#advanceOffer(id, "background", error);
    }
  }

  /**
   * Bring what is on the marketplace in line with what the person wants on
   * offer. Each step reads the chain first and sends at most one transaction,
   * so it can be repeated or interrupted anywhere. Never throws.
   */
  #advanceOffer(agentId: string, pass: "requested" | "background" | "shutdown" = "requested", retry?: Error): Promise<boolean> {
    const shutdown = pass === "shutdown";
    if (this.#store.state.businessRecovery?.requiresConsent) return Promise.resolve(false);
    if (this.#closed && !shutdown) return Promise.resolve(false);
    // One agent's services one after another: they share its wallet.
    return this.#lock(`offer:${agentId}`, async () => {
      if (this.#closed && !shutdown) return false;
      const failed = this.#roomFailures.get(agentId);
      if (retry) {
        // Check under the seller lock. A queued request must not repeat a pass,
        // race an uncertain send or revive a seller the person switched off.
        const earn = this.#store.state.agents[agentId]?.earn;
        if (failed?.error !== retry || !earn?.enabled || earn.retiredAt != null ||
            !earn.listingReconciliationRequired || earn.pendingListingSends?.length || !this.#earn.canTakeJobs(agentId) ||
            this.#closing || this.#chain.rpcPaused || this.#polls.backingOff()) return false;
      } else if (pass === "background" && failed && clockOrPast() - failed.at < 5_000) {
        // openConfigured resumes sellers and start() immediately runs housekeeping.
        // Don't probe the same blocked services twice on launch. Pauses and
        // uncertain sends still need their normal reconciliation.
        const agent = this.#agentRecord(agentId);
        if (this.#earn.awaitingListings(agentId) && !agent.earn.pendingListingSends?.length &&
            agentOffers(agent).every(offer => offer.status === "paused" || this.#wantsLive(agent, offer))) return false;
      }
      this.#roomFailures.delete(agentId);
      const signal = shutdown ? new AbortController().signal : this.#listingAbort.signal;
      this.#store.update((draft) => { draft.agents[agentId]!.earn.listingReconciliationRequired = true; });
      try {
        return await this.#withListingTransport(agentId, signal, async () => {
          const pendingOffers = await this.#reconcileListingSends(agentId);
          if (pendingOffers === null) return false;
          // A stuck sibling can leave a completed service marked for days.
          // Revisit it when its approval comes due, even on an interrupted pass.
          const completed = agentOffers(this.#agentRecord(agentId)).filter(o => o.reconciledForLive && o.approval);
          if (!shutdown && completed.length) {
            const now = await this.#chain.clusterTime({ fresh: true }).catch(() => null);
            if (now !== null && completed.some(o => o.approval!.renewAt <= now)) {
              this.#store.update(draft => {
                for (const o of agentOffers(draft.agents[agentId]!)) {
                  if (o.reconciledForLive && o.approval && o.approval.renewAt <= now) delete o.reconciledForLive;
                }
              });
            }
          }
          // Only an additional uncertain send needs to interrupt this pass.
          const interrupted = () => shutdown || signal.aborted || this.#agentRecord(agentId).earn.pendingListingSends?.some(
            ({ operation }) => !pendingOffers.has(fundedOfferId(operation) ?? ""),
          );
          if (!shutdown) await this.#withoutUnservablePrivateFiles(agentId);
          const agent = this.#agentRecord(agentId);
          if (agentOffers(agent).length && this.#earn.connectedAgent(agentId) && !shutdown) {
            try { await this.#freshRate(true); await this.#marketFeeBps(); }
            catch { this.#currentSolUsd = null; }
          }
          const remaining = agentOffers(agent).filter((offer) =>
            !pendingOffers.has(offer.id) && this.#offerNeedsStep(agent, offer));
          try {
            await this.#offerStatesTogether(agentId, remaining, pass === "background");
          } catch (error) {
            if (interrupted() || this.#chain.rpcPaused || rpcBusy(error)) throw error;
            // Batching saves a fee. Individual steps can still make progress.
            this.#log(`offer batch ${agentId}: ${describeError(error)}`);
          }
          for (const offer of remaining) {
            const wantLive = this.#wantsLive(this.#agentRecord(agentId), offer);
            // All the seller's services share the same door. Never multiply
            // its retries by the size of the batch. Pauses must still proceed.
            if (wantLive && this.#roomFailures.get(agentId)?.error instanceof KeyDoorUnavailable) continue;
            try {
              let again = true;
              for (let step = 0; again && step < OFFER_STEPS_PER_PASS; step++) {
                signal.throwIfAborted();
                again = await checkingOffer.run(pass === "background" && wantLive, () => this.#offerStep(agentId, offer.id));
              }
              signal.throwIfAborted();
              this.#offerLines.delete(`${agentId}/${offer.id}`);
              this.#offerUnblocked(agentId, offer.id);
              if (!again) {
                this.#patchOffer(agentId, offer.id, (entry) => {
                  if (entry.wanted === offer.wanted && entry.priceLamports === offer.priceLamports &&
                      entry.specHashHex === offer.specHashHex && sameOfferTerms(entry, offer)) entry.reconciledForLive = wantLive;
                });
              }
            } catch (error) {
              if (interrupted() || this.#chain.rpcPaused || rpcBusy(error)) throw error;
              this.#offerFailed(agentId, offer, error);
            }
          }
          signal.throwIfAborted();
          if (pendingOffers.size > 0) return false;
          const current = this.#agentRecord(agentId);
          if (agentOffers(current).some((offer) => this.#offerNeedsStep(current, offer))) return false;
          this.#store.update((draft) => {
            const record = draft.agents[agentId]!;
            record.earn.listingReconciliationRequired = false;
            for (const offer of agentOffers(record)) delete offer.reconciledForLive;
          });
          this.#earn.listingsReconciled(agentId);
          this.#roomFailures.delete(agentId);
          this.#offerLines.delete(`${agentId}/`);
          return true;
        });
      } catch (error) {
        this.#logOffer(agentId, "", error);
        return false;
      }
    });
  }

  /** One line for each reason: a step that fails is tried again every few seconds. */
  #logOffer(agentId: string, offerId: string, error: unknown): void {
    const line = `offer ${agentId}: ${describeError(error)}`, key = `${agentId}/${offerId}`;
    if (this.#offerLines.get(key) === line) return;
    this.#offerLines.set(key, line);
    this.#log(line);
  }

  /**
   * A service saved before 0.1.19 may promise private files that its room cannot take only
   * because no model is approved for them. It could then never be listed. Until it is listed,
   * its description is made again the way a new one is, without that promise.
   */
  async #withoutUnservablePrivateFiles(agentId: string): Promise<void> {
    const agent = this.#agentRecord(agentId);
    // Only the 0.1.18 case: the room takes private files but for its approved model. Any other
    // cause (another room, a connected agent, own jobs only) may pass, and the promise must stay.
    if (agent.earn.pendingListingSends?.length || !this.#earn.missingPrivateModel(agentId)) return;
    for (const offer of agentOffers(agent)) {
      if (offer.listed || offer.status === "awaiting_approval" || !this.#listingNeeds(offer).privateInputs) continue;
      const spec = this.#sellerSpec(agent, { name: offer.name, summary: offer.summary, ...storedTerms(offer) });
      if (this.#listingNeeds({ ...offer, spec }).privateInputs) continue;
      const hash = await jobSpecHash(spec);
      this.#patchOffer(agentId, offer.id, (entry) => {
        if (entry.listed || entry.specHashHex !== offer.specHashHex) return;
        entry.spec = spec;
        entry.specHashHex = hash.hex;
        entry.specUri = null;
        entry.lastCheckAt = null;
        entry.refused = null;
        delete entry.reconciledForLive;
      });
      this.#log(`offer ${agentId}: ${offer.id} no longer promises private files`);
    }
  }

  /** A listing step that needed a person went through: its error no longer applies. */
  #offerUnblocked(agentId: string, offerId: string): void {
    const offer = agentOffers(this.#agentRecord(agentId)).find((entry) => entry.id === offerId);
    if (!offer?.stepBlocked) return;
    this.#patchOffer(agentId, offerId, (entry) => {
      if (!entry.stepBlocked) return;
      delete entry.stepBlocked;
      entry.error = null;
      if (entry.status === "problem") entry.status = entry.listed ? "being_checked" : "getting_ready";
    });
    this.#emit({ type: "overview" });
  }

  /** A failed step: say so when a person has to act, otherwise try again later. */
  #offerFailed(agentId: string, attempted: OfferRecord, error: unknown): void {
    this.#logOffer(agentId, attempted.id, error);
    const text = error instanceof Error ? error.message : String(error);
    let message: string | null = null;
    if (
      error instanceof WalletError &&
      (error instanceof WordCheckError || error.code === "NOT_ALLOWED" || error.code === "NOT_ENOUGH_MONEY" || error.code === "BAD_REQUEST" || error.code === "APPROVAL_REQUIRED")
    ) {
      message = error.message;
    } else if (/insufficient (funds|lamports)|InsufficientFunds/i.test(text)) {
      message = "This agent's own money is not enough to put the service on offer.";
    }
    // The room or the agent cannot serve it: retried like any step, but shown until one succeeds.
    const blocked = message === null && error instanceof Error &&
      (error instanceof ExecutorCapabilityError || error.name === "ExecutorCapabilityError" || this.#personSteps.has(error));
    if (blocked) message = error.message;
    if (message === null) return;
    const sentence = message;
    this.#patchOffer(agentId, attempted.id, (offer) => {
      if (offer.status === "awaiting_approval") return;
      if (blocked) offer.stepBlocked = true;
      else delete offer.stepBlocked;
      if (error instanceof WordCheckError || (error instanceof WalletError && error.code === "APPROVAL_REQUIRED")) {
        // The owner may have edited or withdrawn the offer while funding was being checked.
        if (
          !this.#agentRecord(agentId).earn.enabled || !offer.wanted ||
          offer.specHashHex !== attempted.specHashHex || offer.priceLamports !== attempted.priceLamports || !sameOfferTerms(offer, attempted)
        ) return;
        offer.status = "awaiting_approval";
        offer.lastCheckAt = null;
      } else {
        offer.status = "problem";
      }
      offer.error = sentence;
    });
    this.#emit({ type: "overview" });
  }

  /** Remember what the room's check says about an agent's services, and show it. */
  #noteOfferWait(agentId: string, said?: string): void {
    if (this.#offerWaits.get(agentId) === said) return;
    if (said === undefined) this.#offerWaits.delete(agentId);
    else this.#offerWaits.set(agentId, said);
    this.#emit({ type: "overview" });
  }

  /**
   * On offer only while someone is here to do the work: wanted, taking jobs
   * switched on, a host that can run jobs at all, and not closing.
   */
  async #listingChecks(agentId:string, offers:readonly OfferRecord[]) {
    const checks: (()=>void)[] = [];
    for (const offer of offers) {
      const ready = await listingRequest(()=>this.#readyForOffer(agentId,offer,transportSignal(),true)).catch(error => {
        if (error instanceof KeyDoorUnavailable || (error instanceof ExecutorError && error.detail.reason !== "aborted")) {
          this.#roomFailures.set(agentId, { error, at: monotonicMs() });
          this.#noteOfferWait(agentId, error instanceof ExecutorError ? error.detail.said : error.message);
        }
        throw error;
      });
      this.#noteOfferWait(agentId);
      checks.push(()=>{
        ready();
        const agent = this.#agentRecord(agentId);
        const latest = agentOffers(agent).find(item=>item.id === offer.id);
        if (!latest || latest.specHashHex !== offer.specHashHex || latest.priceLamports !== offer.priceLamports ||
            !sameOfferTerms(latest,offer) || !this.#wantsLive(agent,latest)) throw new Error("The listing changed.");
      });
    }
    return () => { for (const check of checks) check(); };
  }
  async #readyForOffer(agentId:string,offer:OfferRecord,signal?:AbortSignal,opening = false,passed?:PassedChecks) {
    const needs = this.#listingNeeds(offer);
    if (this.#earn.connectedAgent(agentId)) {
      const { work, priced } = await (async () => {
        const work = this.#publishedWork(agentId,offer);
        return { work, priced: await this.#serviceAdmission(agentId,BigInt(offer.priceLamports),storedTerms(offer),offer.spec,offer.mint) };
      })().catch((error: unknown) => {
        if (error instanceof WalletError && error.code === "NOT_AVAILABLE") this.#personSteps.add(error);
        throw error;
      });
      return this.#earn.checkListingReady(agentId,signal,{...needs,...work,modelCapCents:priced.modelBudgetCents},opening,passed);
    }
    return this.#earn.checkListingReady(agentId,signal,needs,opening,passed);
  }
  #listingNeeds(offer: OfferRecord) {
    const spec = offer.spec as {custom?:{listingMetadata?:{fulfilment?:{privateInputs?:boolean;servicePin?:unknown}}}};
    const terms = spec.custom?.listingMetadata?.fulfilment;
    return {...(storedTerms(offer).modelCapCents !== undefined && {modelCapCents:storedTerms(offer).modelCapCents!}),extraRoomFeatures:!!storedTerms(offer).childPolicy,privateInputs:terms?.privateInputs === true,servicePin:!!terms?.servicePin || !!storedTerms(offer).servicePin,...(storedTerms(offer).servicePin && {serviceDigest:storedTerms(offer).servicePin!.digest})};
  }
  #publishedWork(agentId: string, offer: OfferRecord) {
    const work = publicListingWork(offer.spec);
    if (!work.minimumModelCents || work.minimumModelCents < this.#earn.minimumPublicBudget(agentId,work.promptBytes))
      throw new WalletError("NOT_AVAILABLE","Review the service price for the selected agent.");
    return work;
  }

  /**
   * Whether an order for this service could be taken now without asking the owner: the standing limits cover it, and as
   * far as the wallet knows the agent has its deposit. A balance nobody read is unknown, which is not too little.
   */
  #coversOrder(agent: AgentRecord, offer: OfferRecord): boolean {
    const price = BigInt(offer.priceLamports), fee = this.#chain.transferFeeLamports;
    const deposit = offer.mint ? BigInt(offer.depositUnits ?? "0") : values.claimDepositLamports(price);
    const rate = offer.mint ? 1 : this.#observedSolUsd ?? this.#store.state.lastSolUsd?.value ?? null;
    if (rate === null || claimRefusal(agent.standing, { kinds: ["service"], ...(offer.mint && { mint: offer.mint }), deposit, payout: price, fee, kept: 0n, finish: fee },
      offer.mint ? [rate] : this.#weighed(rate), this.#chainNowMs()) !== null) return false;
    const balance = offer.mint ? this.#balances?.usdc?.get(agent.id)?.units : this.#balances?.values.get(agent.id);
    return balance === undefined || balance >= deposit;
  }

  /** Under limits a service goes back on offer only while its fee, and the one for taking it off again, is left in them. */
  #offerFeeShort(agentId: string): string | null {
    return currentApproval() ? null : offerFeeRefusal(this.#agentRecord(agentId).standing, 2n * this.#chain.transferFeeLamports, this.#chainNowMs());
  }

  #wantsLive(agent: AgentRecord, offer: OfferRecord): boolean {
    return offer.wanted && this.#offOfferReason(agent, offer) === null;
  }

  /**
   * Why a wanted service cannot be on offer now, in one sentence saying what to do, or null
   * when it can be. The only source of {@link #wantsLive}, so the status names the cause.
   */
  #offOfferReason(agent: AgentRecord, offer: OfferRecord): string | null {
    if (offer.mint && offer.terms?.childPolicy) return SUPPLIER_CURRENCY;
    if (!agent.earn.enabled) return "Switch on taking jobs to put this on offer.";
    const needs = this.#listingNeeds(offer);
    if (needs.privateInputs && !this.#earn.supportsPrivateInputs(agent.id))
      return "This service takes private files. Choose the model approved for private jobs to offer it.";
    if (!this.#earn.knowsModel(agent.id)) return CHOOSE_MODEL_AGAIN;
    if (this.#earn.connectedAgent(agent.id)) {
      try {
        const work = this.#publishedWork(agent.id,offer);
        // A paused offer resumes only when it clears the minimum by a margin, so small moves of SOL do not
        // flip it between paused and live (each flip is a signed transaction).
        const rate = this.#currentSolUsd !== null && offer.status === "paused"
          ? this.#currentSolUsd * (1 - RESUME_MARGIN) : this.#currentSolUsd;
        const economics = serviceEconomics({...storedTerms(offer),mint:offer.mint,priceLamports:BigInt(offer.priceLamports),
          usdPerSol:rate,marketFeeBps:this.#feeRate?.bps ?? null});
        if (!this.#earn.supportsService(agent.id,{...needs,...work,modelCapCents:economics.modelBudgetCents}))
          return "The selected agent cannot do this service for its price. Raise the price or choose another agent.";
      } catch (error) {
        return error instanceof WalletError && error.code === "NOT_AVAILABLE" ? error.message
          : "The selected agent cannot do this service for its price. Raise the price or choose another agent.";
      }
    }
    if (!this.#earn.supportsService(agent.id,needs))
      return "The job room cannot deliver this service. Choose a room that can, or change the service.";
    if (!offer.mint && BigInt(offer.priceLamports) > maximumOfferPrice(this.#config.earn ?? { executor: null }))
      return "This service is above the worker's reward limit. Lower its price to offer it again.";
    if (this.#closing) return "Market is closing. The service goes back on offer when it opens.";
    if (!this.#attended(agent.id, offer.id) && !(offer.whileAsleep && this.#coversOrder(agent, offer))) return UNATTENDED;
    if (!this.#earn.canTakeJobs(agent.id)) {
      const state = this.#earn.state(agent.id).state;
      if (state !== "starting" && state !== "off") return "The agent is not looking for jobs. Switch taking jobs off and on again to restart it.";
      // One that is there during a sleep stays there during a start too: its order waits a moment longer. Taking it off and
      // putting it back would be two transactions, right when somebody waits for an answer.
      return offer.whileAsleep && offer.status === "live" && this.#coversOrder(agent, offer) ? null
        : "The agent is starting to take jobs. The service goes on offer when it is ready.";
    }
    return null;
  }

  #offerNeedsStep(agent: AgentRecord, offer: OfferRecord): boolean {
    const wantLive = this.#wantsLive(agent, offer);
    // A listed service must still pause when discovery stops or the wallet closes.
    if (offer.status === "awaiting_approval" && (wantLive || !offer.listed)) return false;
    return offer.reconciledForLive !== wantLive;
  }

  /**
   * Several of an agent's services going off offer, or back on as they
   * were, go in one transaction: one fee for all of them instead of one
   * each. What is left (one service, a new listing, new words or price, the
   * safety check) is done by the steps one at a time.
   */
  async #offerStatesTogether(agentId: string, remaining: OfferRecord[], periodic: boolean): Promise<void> {
    const agent = this.#store.state.agents[agentId];
    if (agent === undefined) return;
    const offers = remaining.filter((offer) =>
      offer.status !== "awaiting_approval" && offer.listed && offer.listing !== null &&
      (this.#wantsLive(agent, offer) || offer.status !== "paused"));
    if (offers.length < 2) return;
    const providerAgent = await this.#earn.marketplaceAgent(agentId);
    if (providerAgent === null || (await readAgent(this.#chain, providerAgent)) === null) return;
    const pause: Address[] = [];
    const resume: Address[] = [];
    for (const offer of offers) {
      const listing = offer.listing as Address;
      const account = await readListing(this.#chain, listing);
      if (account === null) continue;
      const state = Number(account.state);
      const wantLive = this.#wantsLive(agent, offer);
      if (!wantLive && state === LISTING_STATE_ACTIVE) pause.push(listing);
      if (
        wantLive &&
        state === LISTING_STATE_PAUSED &&
        this.#offerFeeShort(agentId) === null &&
        // Back exactly as it was: same price, same words, where they are.
        sameChainTerms(account, storedTerms(offer)) &&
        (account.priceMint.__option === "Some" ? account.priceMint.value : undefined) === offer.mint &&
        account.price === BigInt(offer.priceLamports) &&
        (offer.pendingDeliverySecs === undefined || account.defaultDeadlineSecs === BigInt(offer.pendingDeliverySecs)) &&
        values.bytesToHex(new Uint8Array(account.specHash)) === offer.specHashHex &&
        (offer.specUri ?? null) !== null &&
        account.specUri === offer.specUri
      ) {
        resume.push(listing);
      }
    }
    for (const [found, state] of [
      [pause, "Paused"],
      [resume, "Active"],
    ] as const) {
      // The reads above took a while: only what is still wanted that way goes.
      if (found.length < 2) continue;
      const now = this.#agentRecord(agentId);
      const listings = found.filter((listing) => {
        const offer = agentOffers(now).find((entry) => entry.listing === listing);
        return offer !== undefined && this.#wantsLive(now, offer) === (state === "Active");
      });
      if (listings.length < 2) continue;
      const admit = state === "Active" ? await this.#listingChecks(agentId,agentOffers(now).filter(o=>listings.includes(o.listing as Address))) : undefined;
      const signer = await this.#signer(agent.keyId);
      await checkingOffer.run(periodic && state === "Active", () =>
        sendListingStates(this.#chain, signer, providerAgent, listings, state, admit));
      if (state === "Active") this.#earn.listingsReconciled(agentId);
      this.#dropBalances();
    }
  }

  /** One step. Returns true when it changed something and another look is worth it. */
  async #offerStep(agentId: string, offerId: string): Promise<boolean> {
    const agent = this.#store.state.agents[agentId];
    const offer = agent === undefined ? null : (agentOffers(agent).find((entry) => entry.id === offerId) ?? null);
    if (agent === undefined || offer === null || !this.#offerNeedsStep(agent, offer)) return false;
    const wantLive = this.#wantsLive(agent, offer);
    const settle = (status: OfferRecord["status"], error: string | null = null): false => {
      if (offer.status !== "awaiting_approval" && (offer.status !== status || offer.error !== error || (status === "live" && offer.fundingConfirmed))) {
        this.#patchOffer(agentId, offerId, (entry) => {
          entry.status = status;
          if (status === "live") { delete entry.fundingConfirmed; delete entry.checkFastUntil; }
          entry.error = error;
          delete entry.stepBlocked;
        });
        this.#emit({ type: "overview" });
      }
      return false;
    };

    // The worker registers the agent on the marketplace on its first pass.
    // Nothing can be listed before that, and nothing is on offer either.
    const providerAgent = await this.#earn.marketplaceAgent(agentId);
    // On a hidden background pass, read the live listing and its registration together.
    // A service pin may require a capability update before the listing read.
    const hidden = checkingOffer.getStore() && !this.#polls.settings.visible;
    const read = hidden && offer.status === "live" && providerAgent && offer.listing && !offer.terms?.servicePin
      ? await observeAccounts(this.#chain, [providerAgent, offer.listing as Address], false) : undefined;
    const registration = providerAgent === null ? null : await readAgent(this.#chain, providerAgent, read);
    if (providerAgent === null || registration === null) {
      return settle(wantLive ? "getting_ready" : "paused");
    }
    // Retired there for good, whatever these records said.
    if (await this.#noticeRetired(agentId, { address: providerAgent, account: registration })) return settle("paused");
    if (wantLive && offer.terms?.servicePin) {
      const required = BigInt(offer.terms.servicePin.capabilities);
      readServiceRehearsal(this.#earn.stateDir(agentId), offer.terms.servicePin);
      if ((registration.capabilities & required) !== required) {
        if (!offer.fundingConfirmed) return settle("problem", "Review a new service quote to update this agent's capabilities.");
        await this.#checkOfferWords(agent, [offer]);
        const signer = await this.#signer(agent.keyId);
        await this.#chain.clientFor(signer).send([facade.updateAgent({ agent: providerAgent, authority: signer,
          capabilities: registration.capabilities | required })], { maxRetries: 0 });
        const landed = await readAgent(this.#chain, providerAgent);
        if (!landed || (landed.capabilities & required) !== required) throw new Error("The capability update has not been verified.");
        this.#earn.capabilitiesChanged(agentId);
      }
    }
    const listingId = values.hexToBytes(offer.listingIdHex);
    const listing = await listingAddressFor(providerAgent, listingId);
    // Never start listing creation on a missing batch entry alone.
    const observed = read && listing === offer.listing ? await readListing(this.#chain, listing, read) : null;
    const account = observed ?? await readListing(this.#chain, listing);

    if (account === null) {
      if (offer.listing !== listing) {
        this.#patchOffer(agentId, offerId, (entry) => {
          entry.listing = listing;
        });
      }
      if (!wantLive) return settle("paused");
      // A restart may find a signed creation on chain. Only an absent listing still needs to be funded.
      if (!this.#serviceFunded(agent, offer)) await this.#checkWords({ kind: "service", spec: offer.spec });
      const specUri = await this.#publishedOffer(agent, offer);
      if (specUri === null) {
        return settle("problem", "This network has nowhere to publish a service's description yet.");
      }
      await this.#fundEarning(agent, offer);
      const ataRent = offer.mint ? (await tokenEntry(this.#chain, agent.address as Address, BigInt(offer.priceLamports), true)).rent : 0n;
      if (offer.mint && ataRent > BigInt(offer.approvedAtaRent ?? 0))
        return settle("problem", "The USDC account needs more rent. Review a new service quote.");
      const deposit = await this.#chain.getMinimumBalanceForRentExemption(LISTING_ACCOUNT_SPACE) + ataRent;
      const latest = this.#agentRecord(agentId);
      const wanted = agentOffers(latest).find((item) => item.id === offerId);
      if (!wanted || !this.#wantsLive(latest, wanted)) return settle("paused");
      const admit = await this.#listingChecks(agentId,[wanted]);
      await withListingOperation({ kind: "create", listing, offerId, listingId: offer.listingIdHex, name: offer.name, lamports: deposit.toString() },
        async () => sendCreateListing(this.#chain, await this.#signer(agent.keyId), {
          providerAgent, listingId, name: offer.name, category: offer.category,
          specHash: values.hexToBytes(offer.specHashHex), specUri,
          ...(offer.mint && { mint:offer.mint, approvedAtaRent: ataRent }),
          priceLamports: BigInt(offer.priceLamports), deliverySecs: offer.pendingDeliverySecs ?? offer.deliverySecs, terms: storedTerms(offer),
        }, admit));
      this.#patchOffer(agentId, offerId, (entry) => { entry.checkFastUntil = this.#now() + OFFER_CHECK_FAST_WINDOW_MS; });
      this.#dropBalances();
      this.#emit({ type: "overview" });
      this.#emit({ type: "activity" });
      return true;
    }

    if (!offer.listed || offer.listing !== listing) {
      this.#patchOffer(agentId, offerId, (entry) => {
        entry.listing = listing;
        entry.listed = true;
      });
    }
    const landedPeriod = Number(account.defaultDeadlineSecs);
    if (offer.deliverySecs !== landedPeriod || offer.pendingDeliverySecs === landedPeriod) {
      this.#patchOffer(agentId, offerId, entry => {
        entry.deliverySecs = landedPeriod;
        if (entry.terms && entry.pendingDeliverySecs === undefined) entry.terms.deliverySecs = landedPeriod;
        if (entry.pendingDeliverySecs === landedPeriod) delete entry.pendingDeliverySecs;
      });
      this.#emit({ type: "overview" });
    }
    const state = Number(account.state);
    if (wantLive && offer.status === "live" && state === LISTING_STATE_ACTIVE && account.authority === agent.address)
      this.#earn.observeHires(agentId, listing, account);
    if (state !== LISTING_STATE_ACTIVE && state !== LISTING_STATE_PAUSED) {
      // Retired on the marketplace, which cannot be undone. An offer the
      // person still wants starts over as a new listing. That costs a new
      // deposit: not on one answer, and not again within a day.
      if (!offer.wanted) return settle("paused");
      const again = await readListing(this.#chain, listing);
      if (again === null || [LISTING_STATE_ACTIVE, LISTING_STATE_PAUSED].includes(Number(again.state)))
        throw new WalletError("NETWORK", "The marketplace's answers about this service differ. Market looks again.");
      const at = this.#now();
      if (offer.replacedAt !== undefined && Math.abs(at - offer.replacedAt) < DAY_SECS * 1000) return settle("problem", RETIRED_AGAIN);
      this.#patchOffer(agentId, offerId, (entry) => {
        entry.listingIdHex = values.bytesToHex(values.randomId32());
        entry.listing = null;
        entry.listed = false;
        entry.lastCheckAt = null;
        entry.signatures = {};
        delete entry.approval;
        delete entry.renewal;
        entry.refused = null;
        entry.replacedAt = at;
      });
      return true;
    }
    if (!wantLive) {
      if (state === LISTING_STATE_ACTIVE) {
        await sendListingState(
          this.#chain,
          await this.#signer(agent.keyId),
          { listing, providerAgent, state: "Paused" },
        );
        this.#dropBalances();
      }
      return offer.wanted && !offer.mint && BigInt(offer.priceLamports) > maximumOfferPrice(this.#config.earn ?? { executor: null })
        ? settle("problem", "This service is above the worker's reward limit. Lower its price to offer it again.")
        : settle("paused");
    }

    // Check an interrupted edit before even a pause or upload. Live words and renewals never come here.
    const wordsChanged = values.bytesToHex(new Uint8Array(account.specHash)) !== offer.specHashHex;
    if (wordsChanged && !this.#serviceFunded(agent, offer)) await this.#checkWords({ kind: "service", spec: offer.spec });

    // Freeze admissions before trying a finite cap. The program refuses a cap
    // below outstanding hires, and another buyer must not extend that backlog.
    const terms = { ...storedTerms(offer), deliverySecs: offer.pendingDeliverySecs ?? landedPeriod };
    const reducingCapacity = reducesListingCapacity(account.maxOpenJobs, terms.maxOpenJobs);
    if (reducingCapacity && state === LISTING_STATE_ACTIVE) {
      // This pause protects existing hires even when the reserve is low.
      await checkingOffer.run(false, async () => sendListingState(this.#chain, await this.#signer(agent.keyId), {
        listing, providerAgent, state: "Paused",
      }));
      this.#patchOffer(agentId, offerId, (entry) => { entry.status = "paused"; });
      this.#dropBalances();
      return true;
    }
    if (reducingCapacity && account.openJobs > terms.maxOpenJobs) {
      return settle("paused", "Existing hires must finish before this service can take new work.");
    }

    if ((account.priceMint.__option === "Some" ? account.priceMint.value : undefined) !== offer.mint)
      throw new WalletError("PRICE_CHANGED","The service currency changed.");
    const priceChanged = account.price !== BigInt(offer.priceLamports);
    // The listing has to point at where its description really is, or
    // neither the safety check nor a buyer can read it.
    const specUri = await this.#publishedOffer(agent, offer);
    if (specUri === null) {
      return settle("problem", "This network has nowhere to publish a service's description yet.");
    }
    const movedDescription = account.specUri !== specUri;
    if (priceChanged || wordsChanged || movedDescription || !sameChainTerms(account, terms)) {
      await this.#fundEarning(agent, offer);
      const spec =
        wordsChanged || movedDescription
          ? { hash: values.hexToBytes(offer.specHashHex), uri: specUri }
          : null;
      // Paused listings can tighten their limits offline. Activation has its own check.
      const admit = state === LISTING_STATE_PAUSED ? undefined : await this.#listingChecks(agentId, [offer]);
      await sendUpdateListing(
        this.#chain,
        await this.#signer(agent.keyId),
        { listing, providerAgent, ...(offer.mint && {mint:offer.mint}), priceLamports: BigInt(offer.priceLamports), spec, terms }, admit,
      );
      this.#dropBalances();
      return true;
    }
    if (state === LISTING_STATE_PAUSED) {
      const short = this.#offerFeeShort(agentId);
      if (short !== null) return settle("problem", short);
      const admit = await this.#listingChecks(agentId,[offer]);
      const current = this.#agentRecord(agentId);
      const latest = agentOffers(current).find((item) => item.id === offerId);
      if (!latest || !this.#wantsLive(current, latest)) return settle("paused");
      await sendListingState(
        this.#chain,
        await this.#signer(agent.keyId),
        { listing, providerAgent, state: "Active" }, admit,
      );
      this.#earn.listingsReconciled(agentId);
      this.#dropBalances();
      return true;
    }

    // On the marketplace with the right price and words. Buyers can hire it
    // once it carries the safety check for exactly these words.
    const gate = await this.#readOfferApproval(agent, offer, listing, providerAgent);
    if (gate === null || gate.latest) {
      settle("live");
      if (!gate?.latest || gate.now < gate.latest.renewAt || offer.refused !== null ||
          account.authority !== agent.address || account.providerAgent !== providerAgent) return false;
      return this.#askOfferCheck(agent, offer, listing, specUri, { from: gate.latest.endsAt, accepted: gate.accepted });
    }
    if (offer.refused !== null) return settle("problem", offer.refused);
    return this.#askOfferCheck(agent, offer, listing, specUri, { settle });
  }

  /** A service's existing approval remains in force throughout its renewal. */
  async #readOfferApproval(agent: AgentRecord, offer: OfferRecord, listing: Address, providerAgent: Address) {
    const read = await offerApproval(this.#chain, this.#services, {
      listing, providerAgent, specHash: values.hexToBytes(offer.specHashHex),
    });
    const latest = approvalSchedule(listing, offer.approval, read);
    const extended = latest && offer.renewal && latest.endsAt > offer.renewal.from;
    if (latest?.endsAt !== offer.approval?.endsAt || latest?.renewAt !== offer.approval?.renewAt ||
        extended || (latest && offer.renewal?.state === null)) {
      this.#patchOffer(agent.id, offer.id, entry => {
        if (entry.listing !== listing || entry.specHashHex !== offer.specHashHex) return;
        if (latest) entry.approval = latest;
        else delete entry.approval;
        if (extended) {
          delete entry.renewal;
          entry.refused = null;
        } else if (latest && entry.renewal?.state === null) {
          // A reply, even a confirmed payment, did not extend the approval.
          entry.renewal.state = "waiting";
        }
      });
      this.#emit({ type: "overview" });
    }
    return read && { ...read, latest };
  }

  /** Owner button. Recheck just these saved words, never submit the editor's draft or resume a paused service. */
  async renewOffer(agentId: string, offerId: string): Promise<void> {
    this.#checkBusinessConsent();
    await this.#lock(`seller-confirm:${agentId}`, () => this.#lock(`offer:${agentId}`, () =>
      this.#withListingTransport(agentId, this.#listingAbort.signal, async () => {
        if (!await this.#reconcileListingSends(agentId)) return;
        const agent = this.#agentRecord(agentId);
        const offer = agentOffers(agent).find(o => o.id === offerId);
        if (!offer?.renewal || !offer.listing || !offer.specUri || offer.status !== "live" || !this.#wantsLive(agent, offer) ||
            agent.earn.pendingListingSends?.length) return;
        const provider = await this.#earn.marketplaceAgent(agentId);
        if (!provider) return;
        const listing = offer.listing as Address;
        const account = await readListing(this.#chain, listing);
        if (!account || account.providerAgent !== provider || account.authority !== agent.address ||
            Number(account.state) !== LISTING_STATE_ACTIVE || values.bytesToHex(new Uint8Array(account.specHash)) !== offer.specHashHex) return;
        const gate = await this.#readOfferApproval(agent, offer, listing, provider);
        if (!gate?.latest || gate.latest.endsAt > offer.renewal.from || gate.now < gate.latest.renewAt) return;
        const retry = { from: gate.latest.endsAt, accepted: gate.accepted, manual: true };
        if (await this.#askOfferCheck(agent, offer, listing, offer.specUri, retry)) {
          const latest = agentOffers(this.#agentRecord(agentId)).find(o => o.id === offerId)!;
          await this.#readOfferApproval(agent, latest, listing, provider);
        }
      })));
  }

  /** At most one automatic renewal a minute across sellers. A withdrawn or stuck head cannot block the queue. */
  #renewalTurn(listing: string, now: number): boolean {
    const elapsed = now - (this.#store.state.lastRenewalAt ?? -Infinity);
    this.#renewalQueue.add(listing);
    if (elapsed < OFFER_CHECK_RETRY_MS || this.#renewalQueue.values().next().value !== listing) return false;
    this.#renewalQueue.delete(listing);
    this.#store.update(state => { state.lastRenewalAt = now; });
    return true;
  }

  async #askOfferCheck(agent: AgentRecord, offer: OfferRecord, listing: Address, specUri: string,
    check: { from: number; accepted: Set<Address>; manual?: boolean } |
      { settle: (status: OfferRecord["status"], error?: string) => false }): Promise<boolean> {
    const { id: agentId } = agent, { id: offerId } = offer;
    const renewal = "from" in check ? check : null;
    const from = renewal ? Math.max(offer.renewal?.from ?? 0, renewal.from) : null;
    const current = () => {
      const currentAgent = this.#agentRecord(agentId);
      const row = agentOffers(currentAgent).find(o => o.id === offerId);
      if (!row || row.listing !== listing || row.specHashHex !== offer.specHashHex || !this.#wantsLive(currentAgent, row))
        throw new WalletError("NOT_AVAILABLE", "This service changed.");
    };
    let cost: RenewalCost | undefined;
    const failed = (state: "waiting" | "needs_money" | "refused", refused?: string) => {
      this.#patchOffer(agentId, offerId, entry => {
        if (entry.listing !== listing || entry.specHashHex !== offer.specHashHex) return;
        if (from !== null) entry.renewal = { from, state, ...(state === "needs_money" && cost && { cost }) };
        if (refused) entry.refused = refused;
      });
      this.#emit({ type: "overview" });
      return false;
    };
    const now = this.#now();
    const paidAt = offer.approvalAttemptAt ?? null;
    const payments = (offer.checkPayments ?? []).filter((row) => Math.abs(now - row.at) < DAY_SECS * 1000);
    const again = payments.filter((row) => row.hash === offer.specHashHex).length;
    if (
      (offer.lastCheckAt !== null && now - offer.lastCheckAt < OFFER_CHECK_RETRY_MS) ||
      // A payment for the check that was already sent may still be landing. One that did not last is not repeated at once.
      (paidAt !== null && now - paidAt < Math.min(OFFER_CHECK_LONGEST_WAIT_MS, APPROVAL_SETTLE_MS * 2 ** Math.max(0, again - 1)))
    ) {
      if ("settle" in check) return check.settle("being_checked");
      if (check.manual && offer.refused !== null) {
        // Keep the owner's retry for the first permitted pass.
        this.#patchOffer(agentId, offerId, entry => { entry.refused = null; });
        return failed("waiting");
      }
      return false;
    }
    if (payments.length >= OFFER_CHECKS_PER_DAY)
      return "settle" in check ? check.settle("problem", OFFER_CHECKS_SPENT) : failed("waiting");
    current();
    if (renewal && !renewal.manual && !this.#renewalTurn(listing, now)) return false;
    this.#patchOffer(agentId, offerId, (entry) => {
      entry.lastCheckAt = now;
      if (from !== null) {
        // An automatic retry must not dismiss the owner's open funding review.
        if (entry.renewal?.state !== "needs_money" || renewal?.manual) entry.renewal = { from, state: null };
        entry.refused = null;
      } else {
        if (offer.lastCheckAt === null) entry.checkFastUntil = now + OFFER_CHECK_FAST_WINDOW_MS;
        entry.status = "being_checked";
        entry.error = null;
      }
    });
    this.#emit({ type: "overview" });
    // The agent pays for the check of its own description. Its wallet was
    // funded for that when the listing was made; top it up if that is gone.
    if (!renewal) await this.#fundEarning(agent, offer);
    try {
      const target = { kind: "listing" as const, listing, hash: values.hexToBytes(offer.specHashHex),
        ...(from !== null && { renewAfter: from }) };
      const budget = await quoteModerationBudget(this.#chain, this.#services, agent.address as Address, target);
      const payment = await this.#services.attestListing({
        ...(budget && { computeBudget: budget.request }),
        listing,
        specHashHex: offer.specHashHex,
        spec: offer.spec,
        specUri,
        payer: agent.address as Address,
      });
      if (payment !== null) {
        if (renewal && !renewal.accepted.has(payment.moderator)) return failed("waiting");
        await this.#payApproval(
          await this.#signer(agent.keyId),
          payment,
          target,
          async (lamports, deposit) => {
            if (payments.reduce((sum, row) => sum + BigInt(row.lamports), lamports) > OFFER_CHECK_LAMPORTS_PER_DAY) {
              const spent = new WalletError("NOT_AVAILABLE", OFFER_CHECKS_SPENT);
              this.#personSteps.add(spent);
              throw spent;
            }
            if (renewal) {
              // No top-up for a refusal or a bad payment. Fund just the verified fee and any new record.
              current();
              cost = { deposit: String(deposit), fee: String(lamports - deposit) };
              await this.#fundEarning(agent, offer, current, cost);
              current();
            }
            this.#patchOffer(agentId, offerId, (entry) => {
              if (from !== null) entry.renewal = { from, state: null };
              entry.approvalAttemptAt = this.#now();
              entry.checkPayments = [...payments, { at: this.#now(), hash: offer.specHashHex, lamports: lamports.toString() }];
            });
          },
          budget?.prices,
        );
      }
    } catch (error) {
      if (renewal) {
        if (error instanceof WalletError && error.code === "NOT_ALLOWED") return failed("refused", error.message);
        const money = (error instanceof WalletError && ["NOT_ENOUGH_MONEY", "APPROVAL_REQUIRED"].includes(error.code)) ||
          /insufficient (funds|lamports)|InsufficientFunds/i.test(String(error));
        failed(money ? "needs_money" : "waiting");
        if (this.#agentRecord(agentId).earn.pendingListingSends?.length || this.#chain.rpcPaused || rpcBusy(error)) throw error;
        return false;
      }
      if (error instanceof WalletError && error.code === "NOT_ALLOWED") {
        const sentence = error.message;
        this.#patchOffer(agentId, offerId, (entry) => {
          entry.refused = sentence;
        });
      }
      throw error;
    }
    return true;
  }

  // ------------------------------------------------------------ janitor

  /** One explicitly requested housekeeping pass. */
  tick(): Promise<void> {
    return this.#tick(false);
  }

  async #readTrackingClock(fresh = false, look = this.#chain): Promise<TrackingClock> {
    const seconds = await look.clusterTime({ fresh });
    const clock = { seconds, readAt: this.#now() };
    this.#lastChainClock = clock;
    return clock;
  }

  /** The chain's clock as a pass last read it (0.1.31). */
  #lastChainClock: TrackingClock | null = null;

  readonly #boot: () => number;
  /** The last answer about the chain's clock, whoever asked, and the time since this computer started when it came. */
  #dayClock: { ms: number; boot: number } | null = null;

  /** The dates of the allowance day follow this clock before anything is weighed by it. */
  #heardChainClock(seconds: number): void {
    if (this.#closed) return;
    const ms = seconds * 1000, boot = this.#boot();
    try {
      if (dateByChainClock(this.#store.state, ms, this.#now(), true)) this.#store.update(draft => dateByChainClock(draft, ms, this.#now()));
      this.#dayClock = { ms, boot };
    } catch (error) { this.#log(`allowance dates: ${describeError(error)}`); }
  }

  /**
   * The chain's time (ms), by which an allowance day passes: its clock as last read, moved on by the time since, which nobody can
   * set. Null until it was read since this wallet opened.
   */
  #dayMs(): number | null {
    const passed = this.#dayClock === null ? NaN : this.#boot() - this.#dayClock.boot;
    return passed >= 0 && Number.isFinite(passed) ? this.#dayClock!.ms + passed : null;
  }

  /** The same for what the owner sees or decides. Until the chain's clock was read it is this computer's. */
  #dayNow(): number { return this.#dayMs() ?? this.#now(); }

  /** Before the wallet spends by itself. Without the chain's clock nobody knows what is left of the day, as without a price. */
  async #knowDay(): Promise<void> {
    if (this.#dayMs() === null) await this.#chain.clusterTime();
    if (this.#dayMs() === null) throw new WalletError("NETWORK", "The network's clock could not be read. Try again in a minute.");
  }

  /** Whether the agent still waits out the day after a restore. */
  async #heldByRestore(agentId: string): Promise<boolean> {
    if (this.#agentRecord(agentId).allowanceUnknownUntil === undefined) return false;
    await this.#knowDay();
    return allowanceUnknown(this.#agentRecord(agentId), this.#dayNow());
  }
  readonly #workerRecords = new Map<Address, { at: number; raw: RawAccount | null }>();

  #forgetWorker(jobId: string): void {
    const worker = this.#provider(this.#jobRecord(jobId));
    if (worker) this.#workerRecords.delete(worker);
  }

  #estimatedClock(): TrackingClock | null {
    const sample = this.#lastChainClock;
    const now = this.#now();
    if (!sample || now < sample.readAt || now - sample.readAt >= CLOCK_OFFSET_MS) return null;
    const elapsed = Math.floor((now - sample.readAt) / 1000);
    return { seconds: sample.seconds + elapsed, readAt: sample.readAt + elapsed * 1000 };
  }

  /**
   * The chain's time now (ms): its clock as last read, moved on by this computer's clock since. A review's time left in
   * a hold, and near its change-request window (`#decisionNear`), is weighed by it, as the readability gate weighs it.
   * This computer's clock when the chain's was never read.
   */
  #chainNowMs(): number {
    const last = this.#lastChainClock;
    const now = this.#now();
    return last === null || last.readAt > now ? now : last.seconds * 1000 + (now - last.readAt);
  }

  #tickOnly = false;
  /**
   * A full pass asked during a pass follows it at once. `periodic` is false when anyone asked it explicitly.
   * `ignoreRetryWait` is true when an answered probe asked it: that pass holds no job back for its retry wait. The
   * choice travels with the pass (here and in #tick's argument), not in a field another pass could take.
   */
  #fullAfter: { periodic: boolean; ignoreRetryWait: boolean; done: Promise<void>; settle: (result: Promise<void>) => void } | null = null;

  #tick(periodic: boolean, only?: ReadonlySet<string>, ignoreRetryWait = false): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#ticking !== null) {
      // A full pass that falls due while a pass for some jobs runs follows it at once, not at the next pace, and the
      // answer to whoever asked comes after that full pass.
      // A pass already running may have skipped the job for its retry wait, so an answered probe queues its own pass too.
      if (!only && (this.#tickOnly || ignoreRetryWait)) {
        if (this.#fullAfter === null) {
          let settle!: (result: Promise<void>) => void;
          const done = new Promise<void>((resolve, reject) => { settle = result => result.then(resolve, reject); });
          this.#fullAfter = { periodic, ignoreRetryWait, done, settle };
        } else {
          this.#fullAfter.periodic = this.#fullAfter.periodic && periodic;
          this.#fullAfter.ignoreRetryWait = this.#fullAfter.ignoreRetryWait || ignoreRetryWait;
        }
        return this.#fullAfter.done;
      }
      return this.#ticking;
    }
    this.#tickOnly = only !== undefined;
    this.#ticking = this.#runTick(periodic, only, ignoreRetryWait).finally(() => {
      this.#ticking = null;
      this.#tickOnly = false;
      const follow = this.#fullAfter;
      if (follow !== null) {
        this.#fullAfter = null;
        follow.settle(this.#tick(follow.periodic, undefined, follow.ignoreRetryWait));
      }
    });
    return this.#ticking;
  }

  /**
   * One pass. With `only` (the jobs that have something due, nothing else busy) the pass advances just those jobs and
   * leaves the earn steps, the frozen-work watch, the deposit and refill reads, recovery and offers to the next
   * idle pass.
   */
  async #runTick(periodic: boolean, only?: ReadonlySet<string>, ignoreRetryWait = false): Promise<void> {
    // `ignoreRetryWait`: the pass an answered probe asked reads every job, whatever its retry wait.
    // Overview registrations survive passes until their TTL or an explicit refresh or state change.
    const startedAt = this.#now();
    // A card past its time is dropped here: it must not keep the busy pace until someone reads the list.
    this.#publishOpenNotes();
    if (!only) { this.pendingWork(); await this.#refreshWorkQuotes(!periodic); }
    // A restore waiting for consent pauses only seller work: new claims,
    // Earns and offers. Buying jobs, approvals and notices keep moving.
    const sellerPaused = this.#store.state.businessRecovery?.requiresConsent === true;
    // Before a restored quote can lapse as unspent, ask the chain whether it was funded after the backup.
    for (const job of only ? [] : Object.values(this.#store.state.jobs).filter(job => job.fundingUnknown)) {
      const adopted = await this.#lock(`job:${job.id}`, () => this.#adoptRestoredFunding(job.id))
        .catch(error => { this.#log(`job ${job.id} restored funding: ${describeError(error)}`); return false; });
      if (adopted) await this.#advance(job.id, true);
    }
    // Orders these records do not know at all. Not waited for: a slow network must not hold up the ones that are known.
    if (!only && this.#foundOrders && !this.#polls.held()) this.#backgroundWork(this.#lock("found-orders", () => this.#foundOrders!.look()));
    const now = this.#now();
    const lapsed = only ? [] : Object.values(this.#store.state.approvals).filter(
      (approval) => approval.status === "pending" && approval.expiresAt <= now && !this.#store.state.jobs[approval.jobId]?.fundingUnknown,
    );
    if (lapsed.length > 0) {
      this.#store.update((draft) => {
        for (const approval of lapsed) {
          draft.approvals[approval.id]!.status = "expired";
          const job = draft.jobs[approval.jobId];
          if (job !== undefined && job.phase === "needs_approval") {
            job.phase = "declined";
            job.error = "Nobody approved this in time. Nothing was spent.";
            job.updatedAt = now;
          }
        }
      });
      for (const approval of lapsed) {
        this.#emit({ type: "approval", approvalId: approval.id });
        this.#emit({ type: "job", jobId: approval.jobId });
      }
      this.#emit({ type: "overview" });
    }

    // A reply can be lost even when the job has already settled and left the open list.
    // Queue these first in the same job -> payer lock order as a send. Other jobs can advance in parallel.
    const reviews: Promise<void>[] = [];
    for (const [id, intent] of Object.entries(this.#store.state.reviewIntents ?? {})) {
      if ((only && !only.has(id)) || !this.#reviewDue(intent)) continue;
      const payer = intent.agentId === null ? MAIN_KEY : `wallet:${intent.agentId}`;
      reviews.push(this.#lock(`job:${id}`, () => this.#lock(payer, async () => {
        const current = this.#store.state.reviewIntents?.[id];
        if (!current || current.receipt?.signature !== intent.receipt?.signature || !this.#reviewDue(current)) return;
        // Retry only status, debit or confirmed evidence after 1, 2, 4 ... minutes, up to an hour.
        await this.#finishReview(id).catch(() => this.#store.update(state => {
          const entry = state.reviewIntents?.[id];
          if (!entry?.receipt || entry.receipt.signature !== intent.receipt?.signature || (entry.reconciled && !entry.disputeHash)) return;
          const tries = (entry.receiptRetry?.tries ?? 0) + 1;
          const at = this.#now();
          entry.receiptRetry = { tries, at, nextAt: at + Math.min(60, 2 ** Math.min(tries - 1, 6)) * 60_000 };
        }));
      })));
    }

    const open = Object.values(this.#store.state.jobs).filter(
      (job) =>
        (!only || only.has(job.id)) &&
        // An answered probe can override a failure wait, not the wait of a task the chain did not show.
        !(periodic && job.phase === "active" && (this.#absentWaits(job, now) ||
          this.#locks.has(`job:${job.id}`) || this.#observing.has(`job:${job.id}`))) &&
        !this.#inspectionWaiting(job.id) &&
        !(periodic && !only && !ignoreRetryWait && !this.#customInterval && job.phase === "active" &&
          !job.terms?.contest && job.task && !job.fundingUnknown && !this.#observationDue(job, now)) &&
        // A job whose last step failed waits for its retry moment in the passes nobody asked for.
        !(periodic && !only && !ignoreRetryWait && (this.#failedRetryAt(job) ?? 0) > this.#now() + 1_000) &&
        job.role === "buying" &&
        (job.phase === "cleared" ||
          this.#purchaseHeld(job) ||
          job.phase === "hiring" ||
          job.phase === "hired" ||
          job.phase === "active" ||
          (job.phase === "done" && ((job.terms?.contest && !job.contestScanned) || !job.tidied || (!job.terms?.contest && job.outcome === "paid" && (!job.finalDeliveryChecked || !job.result?.verified))))),
    );
    for (const job of open) this.#jobServed.set(job.id, startedAt);
    // A supplier's receipt reconciliation still runs inside its own job lane.
    // It can share the same observation as any other active purchase.
    const tracked = new Set(open.filter(job => periodic && job.phase === "active" && job.task !== null &&
      !job.terms?.contest && !job.fundingUnknown));
    const pass = Symbol();
    for (const job of tracked) this.#observing.set(`job:${job.id}`, pass);
    // Cache only successful worker reads. The transaction paths still read
    // the accounts and chain clock afresh before any automatic decision.
    const registrations = new Map<Address, RawAccount | null>();
    for (const [worker, record] of this.#workerRecords) {
      if (now < record.at || now - record.at >= REGISTRATION_CACHE_MS) this.#workerRecords.delete(worker);
      else registrations.set(worker, record.raw);
    }
    const onClock = this.#estimatedClock() ? undefined : (seconds: number) => {
      this.#lastChainClock = { seconds, readAt: this.#now() };
    };
    const wallets = this.#walletIds();
    const revision = this.#balanceRevision;
    const before = this.#balances;
    const panel = this.#polls.backingOff() ? undefined : await this.#panelKeys(wallets);
    const balances = panel && !this.#polls.backingOff() ? {
      addresses: panel.keys,
      accept: (amounts: bigint[], rows: (RawAccount|null)[]) => {
        // A send, a new agent or a newer overview supersedes this read.
        if (revision !== this.#balanceRevision || before !== this.#balances || this.#balancesReading) return;
        this.#jobBalances = this.#keepBalances(wallets, amounts, rows, panel.bump);
        if (this.#historySeen?.key !== this.#balanceKey(this.#jobBalances)) this.#balanceReadDue = true;
      },
    } : undefined;
    const passing = inPassing(this.#chain);
    const read = observeJobs(passing, [...tracked].map(job => jobAccounts(job, this.#provider(job))), onClock, registrations, balances);
    let clock: Promise<TrackingClock> | undefined, second: ReturnType<typeof observeJobs> | undefined, workers: Promise<ReturnType<typeof requestWorkers>> | undefined;
    /** The requests that somebody took since the last look. */
    const taken = async (): Promise<Address[]> => {
      const reader = await read, found: Address[] = [];
      for (const job of tracked) {
        const row = isRequest(job) && this.#provider(job) === null && facade.decodeTaskAccount(await reader?.(job.task as Address).catch(() => null) ?? null);
        if (row && row.kind === "task" && row.task.currentWorkers > 0) found.push(job.task as Address);
      }
      return found;
    };
    const tracking: JobTracking = { read, clock: async () => {
      const estimate = this.#estimatedClock();
      if (estimate) return estimate;
      return clock ??= this.#readTrackingClock(false, passing);
    }, again: () => second ??= observeJobs(passing, [...tracked].map(job => ({ task: job.task as Address, provider: null }))),
      chain: gathering(this.#chain), worker: async task => (await (workers ??= taken().then(tasks => requestWorkers(passing, tasks))))(task) };
    const later = new Set<string>();
    await Promise.all([...reviews, ...open.map(async job => {
      if (!tracked.has(job)) return this.#advance(job.id, false, false, undefined, true, later);
      // The RPC can stall. Take the lock only after it answers and only if
      // no owner operation or other pass has taken this job in the meantime.
      const snapshot = await read.catch(() => undefined);
      const key = `job:${job.id}`;
      const worker = this.#provider(job);
      const raw = snapshot && worker && !registrations.has(worker) ? await snapshot(worker).catch(() => undefined) : undefined;
      if (this.#observing.get(key) !== pass) return;
      if (worker && raw !== undefined) this.#workerRecords.set(worker, { at: now, raw });
      this.#observing.delete(key);
      if (!this.#closed) await this.#advance(job.id, false, false, tracking, true, later);
    })]);
    // Every job was looked at. Tidying holds a job for some requests, so it comes behind them, one job after the other.
    for (const id of later) if (!this.#closed) await this.#advance(id, false, false, undefined, true);
    if (only) return;

    const settlingIn = periodic && this.#now() < this.#settledInAt;
    for (const agent of Object.values(this.#store.state.agents)) {
      if (!settlingIn) await this.#checkRecords(agent.id).catch(error => this.#log(`records: ${describeSendFailure(error)}`));
      if (agent.standing) await this.#settleSteps(agent.id).catch(error => this.#log(`limits: ${describeSendFailure(error)}`));
      if (agent.refills.some(entry => entry.work))
        await this.#reconcileWorkAllowance(agent.id).catch(error => this.#log(`worker allowance: ${describeSendFailure(error)}`));
      if (!sellerPaused && (!agent.earn.enabled || agent.earn.pendingEnable) && agent.earn.retiredAt == null) {
        await this.#lock(`earn-start:${agent.id}`, () => this.#startDrain(agent));
        if (agent.earn.enabled) continue;
        await this.#earn.tidyUp({
          agentId: agent.id,
          signer: await this.#signer(agent.keyId),
          minRewardLamports: 0n,
        }).catch((error) => this.#log(`earn upkeep ${agent.id}: ${describeError(error)}`));
      }
    }
    // The worker that starts now looks at every delivered job itself.
    if (!settlingIn) await this.#watchFrozenWork().catch((error) => {
      this.#log(`turned-down work check: ${describeError(error)}`);
    });
    // A closing wallet joins the current pass. Do not start a new deposit read or refill.
    if (this.#closed) return;
    // A targeted read can run a few seconds before housekeeping. Keep
    // deposit checks running even if the jobs were already served.
    const active = Object.values(this.#store.state.jobs).some(job => job.phase === "active" && (this.#absent.get(job.id) ?? 0) < 2);
    const quiet = !active && open.every(job => this.#awaitsDeliveryLook(job)) && this.#frozenWork.size === 0 && !this.#timeCritical();
    if (!settlingIn) await this.#noticeDepositsIfChanged(quiet, periodic ? this.#jobBalances : undefined).catch((error) => {
      this.#log(`deposit check: ${describeError(error)}`);
    });
    if (this.#closed) return;
    await this.#refill().catch((error) => {
      this.#log(`refill: ${describeError(error)}`);
    });
    if (this.#store.state.businessRecovery?.requiresConsent) return;
    const turn = this.#renewalQueue.values().next().value;
    for (const agent of Object.values(this.#store.state.agents)) {
      if (agent.earn.pendingEnable) {
        await this.#recoverEnable(agent.id).catch(error => this.#log(`earning preference: ${describeError(error)}`));
      } else if (agent.earn.enabled && this.#earn.state(agent.id).state === "off") await this.#startEarning(agent, "background");
      else if (agentOffers(agent).length > 0 || agent.earn.pendingListingSends?.length) {
        if (periodic && (this.#chain.rpcPaused || this.#polls.backingOff())) continue;
        await this.#advanceOffer(agent.id, "background");
      }
    }
    // A paused or unavailable service missed its turn. Give the next one a chance,
    // even when hours pass between looks. Never skip a turn just because the clock moved.
    if (turn && startedAt - (this.#store.state.lastRenewalAt ?? -Infinity) >= OFFER_CHECK_RETRY_MS)
      this.#renewalQueue.delete(turn);
  }

  /** Notice money that arrived in the main balance from outside. */
  moneyHistory(input: HistoryQuery | string = {}) {
    const query = typeof input === "string" ? { jobId: input } : input;
    this.#store.checkpoint();
    const state = this.#store.state;
    const own = new Set(this.#walletIds().map(account => String(account.address)));
    const job = query.jobId && state.jobs[query.jobId];
    const page = this.#store.archive.page(query, job ? Object.values(job.signatures).filter((s): s is string => !!s) : []);
    const rows = page.rows.map(row => row.kind === "other" ? classifyChange(state, row, own, this.#store.archive) : row);
    const gaps = Object.entries(state.moneyCursors ?? {}).flatMap(([address, cursor]) => {
      const account = cursor.owner ?? address;
      const message = cursor.gap ?? cursor.missingCheckpoint;
      return message && (!query.account || account === query.account)
        ? [{ account, message: cursor.owner ? `USDC history. ${message}` : message }] : [];
    }).slice(0, 100);
    const { account, jobId, limit } = query;
    return { ...page, rows, gaps, query: { ...(account && { account }), ...(jobId && { jobId }),
      ...(limit !== undefined && { limit: Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 50)) }) } };
  }

  /**
   * The history as Market reads it (rt13-a bug 4: an open history lagged Home by up to a
   * minute). Catch up with the chain first; while a recent move of money this wallet made is
   * still missing, say so instead of showing a history that disagrees with Home.
   */
  async readMoneyHistory(input: HistoryQuery = {}) {
    const caught = input.before || input.kept === true ? true : await catchUp(() => this.#noticeDeposits("requested"));
    const page = this.moneyHistory(input);
    const accounts = this.#walletIds().map(account => String(account.address));
    return { ...page, catchingUp: !caught || this.#tokenCheckDue || historyBehind(this.#store.state, this.#store.archive, accounts, this.#now()) };
  }

  #historySeen: { key: string; at: number } | null = null;
  // Zero is an initialized ATA, null a verified absence. A SOL-only batch
  // preserves these history hints. Never use them for display or spending.
  readonly #historyTokens = new Map<string, bigint | "closed" | null>();
  #tokenCheckDue = false;
  #balanceKey(balances: BalanceSnapshot): string {
    return [...balances.values].map(([id, lamports]) =>
      `${id}:${lamports}:${this.#historyTokens.get(id) ?? "?"}`).sort().join(",");
  }
  #balancePass: { at: number; wallets: string } | null = null;
  #jobBalances: BalanceSnapshot | undefined;
  #balanceReadDue = true;

  /**
   * The housekeeping pass reads an account's history only when a balance has
   * changed since the last pass (one read of all the balances tells), and at
   * least every `historyRecheckMs` (30 minutes or six history intervals). Money cannot arrive without changing a
   * balance, so nothing is missed: only an idle wallet stops asking.
   */
  async #noticeDepositsIfChanged(quiet = false, shared?: BalanceSnapshot): Promise<void> {
    const now = this.#now();
    // A pass with no open work reads the balances every 30 minutes (0.1.30). Any move of money here, a deposit, a fresh
    // overview that saw a different figure, a worker's state notice, a new agent, or a read that failed makes the next pass read.
    const wallets = this.#walletIds().map(wallet => wallet.id).sort().join(",");
    const last = this.#balancePass;
    if (quiet && !this.#balanceReadDue && last !== null && last.wallets === wallets && now >= last.at && now - last.at < IDLE_BALANCE_PASS_MS &&
        this.#balances?.offline === false) {
      if (this.#historyUnfinished()) await pollRead(() => this.#noticeDeposits("unfinished"));
      return;
    }
    this.#balanceReadDue = false;
    const balances = shared && this.#balances === shared && now >= shared.at && now - shared.at < MARKET_JOB_MS
      ? shared : await this.#readBalances("pass");
    if (this.#closed) return;
    this.#balancePass = balances.offline ? null : { at: now, wallets };
    const key = this.#balanceKey(balances);
    const seen = this.#historySeen;
    const kept = !balances.offline && seen !== null && seen.key === key && now >= seen.at && now - seen.at < this.#polls.historyRecheckMs();
    if (kept && !this.#historyUnfinished()) return;
    // Nobody waits for it, and it can be long: every other call goes first.
    await pollRead(() => this.#noticeDeposits(kept ? "unfinished" : "all"));
    // Retrying one address must not extend the check interval for the others.
    if (!kept) this.#historySeen = { key, at: now };
  }

  /** A read of the history that stopped part way (a page left, a gap, a missing checkpoint) goes on at every pass. */
  #historyUnfinished(): boolean {
    return this.#tokenCheckDue || Object.values(this.#store.state.moneyCursors ?? {}).some(historyUnfinished);
  }

  #usdcActivity(draft: WalletState, row: HistoryRow): boolean {
    const account = row.account;
    let received = false;
    for (const leg of row.usdcMovements ?? []) {
      if (leg.recipient !== account || !["deposit award", "bond award", "deposit return", "bond return", "credit collected"].includes(leg.kind)) continue;
      // operationOutcome records a locally confirmed collection once, including after a lost reply.
      if (leg.kind === "credit collected" && (Object.values(draft.moneyOperations ?? {}).some(op =>
          op.kind === "collect" && op.receipt.signature === row.signature) || this.#store.archive.bySignature(row.signature)?.kind === "collect")) continue;
      const agent = Object.values(draft.agents).find(a => a.address === account);
      const work = agent && `earn_${agent.id}_${leg.task}`;
      const jobId = work && draft.workRecords?.[work] ? work : row.jobId ?? leg.task;
      const label = leg.kind[0]!.toUpperCase() + leg.kind.slice(1);
      this.#note(draft, { kind: "note", text: leg.deferred ? `${label} held as a credit.` : `${label}.`,
        mint: USDC, lamports: BigInt(leg.amount.units!), agentId: agent?.id ?? null, jobId, signature: row.signature });
      received = true;
    }
    return received;
  }

  /** History can open before the first balance panel. Batch unknown ATAs on
   * that request, retrying a failed batch without blocking SOL history. */
  async #checkHistoryTokens(unknown: { id: string; address: Address }[]): Promise<void> {
    this.#tokenCheckDue = unknown.length > 0;
    if (!this.#tokenCheckDue || this.#polls.backingOff() || this.#chain.rpcPaused || this.#chain.savingReserve) return;
    const keys = await Promise.all(unknown.map(w => ata(w.address)));
    const rows = await this.#chain.readRawAccounts(keys).then(batch => checkedBatch(batch, keys.length)).catch(() => null);
    if (!rows) return;
    this.#tokenCheckDue = false;
    unknown.forEach(({ id, address }, i) => {
      if (this.#historyTokens.has(id)) return; // A panel answered during this read.
      try { this.#historyTokens.set(id, tokenAccount(rows[i]!, address)?.units ?? null); }
      catch { /* An invalid account cannot establish a token history. */ }
    });
  }

  async #noticeDeposits(mode: "all" | "unfinished" | "requested" = "all"): Promise<void> {
    // One reader of the history checkpoints at a time: the housekeeping pass, or a send that just landed.
    await this.#lock("money-history", async () => {
      if (this.#closed) return;
      const wallets = this.#walletIds();
      const own = new Set<string>(wallets.map(a => a.address));
      const tokenOwners = new Set(Object.values(this.#store.state.moneyCursors ?? {}).map(cursor => cursor.owner));
      if (mode === "requested" || this.#tokenCheckDue)
        await this.#checkHistoryTokens(wallets.filter(w => !this.#historyTokens.has(w.id) && !tokenOwners.has(w.address)));
      const reads: HistoryReads = new Map();
      let received = false;
      for (const { id, address: account } of wallets) {
        if (this.#closed) break;
        await indexAccountChanges(this.#chain, this.#store, account, this.mainAddress, own, (draft, row) => {
          received = true;
          const lamports = BigInt(row.delta) + BigInt(row.payerFee);
          if (lamports >= LEAST_LISTED_LAMPORTS) this.#note(draft, { kind: "added", text: "Money arrived in your balance.", lamports, signature: row.signature });
        }, reads, (draft, row) => {
          if (this.#usdcActivity(draft, row)) received = true;
        }, { token: this.#historyTokens.get(id) != null || tokenOwners.has(account), unfinishedOnly: mode === "unfinished" });
      }
      if (received) {
        this.#dropBalances();
        this.#emit({ type: "activity" });
        this.#emit({ type: "overview" });
      }
    }).catch(error => {
      // A store failure leaves no gap marker. Retry even an on-demand read
      // at the next idle pass, including when the balances are unchanged.
      this.#balanceReadDue = true;
      this.#historySeen = null;
      throw error;
    });
  }

  /** Apply each agent's top-up rule. */
  async #refill(): Promise<void> {
    // A top-up whose broadcast was lost holds the day's allowance. Settle it
    // first: once the chain proves it can never land, its reservation is free.
    const pending = Object.values(this.#store.state.moneyOperations ?? {}).filter(op =>
      op.state === "pending" || (op.state === "failed" && op.allowance));
    // Independent receipts can share the same history status query.
    await Promise.all(pending.map(async op => {
      if (!op.allowance) return this.operationOutcome(op.id).catch(() => null);
      // A failed rating still needs its fee for the agent's day. Reconciliation
      // already reads that receipt, so skip the second read for display.
      const retry = op.allowance.feeRetry, now = this.#now();
      if (retry && now >= retry.at && now < retry.at + retry.wait) return;
      const saved = await reconcileOperation(this.#chain, this.#store, op.id).catch(() => null);
      if (saved?.state === "failed" && saved.allowance) this.#store.update(draft => {
        const charge = draft.moneyOperations?.[op.id]?.allowance;
        if (charge) charge.feeRetry = { at: now, wait: Math.min(3_600_000, (retry?.wait ?? 30_000) * 2) };
      });
    }));
    if (this.ownerGuard || this.#chain.savingReserve || this.#chain.rpcPaused) return;
    // The hold of a restore starts when the chain's clock is read for the first time, so that is not left for later.
    if (this.#store.state.allowanceClock === "restored") await this.#knowDay().catch(() => undefined);
    const agents = Object.values(this.#store.state.agents).filter(agent => {
      const rule = agent.policy.refill;
      return rule.enabled && rule.topUpToCents > 0 && rule.perDayCents > 0 && !allowanceUnknown(agent, this.#dayNow());
    });
    if (agents.length === 0) return;
    const current = await this.#freshRate().catch(() => null);
    if (current === null) return;
    const rate = this.#priceOut(current);
    for (const entry of agents) {
      if (this.#chain.savingReserve || this.#chain.rpcPaused) return;
      const agent = this.#agentRecord(entry.id);
      const rule = agent.policy.refill;
      if (!rule.enabled || rule.topUpToCents <= 0 || rule.perDayCents <= 0) continue;
      // After a restore nothing moves to an agent without the owner for a day.
      if (allowanceUnknown(agent, this.#dayNow())) continue;
      const balance = await this.#chain.getBalance(agent.address as Address);
      const target = centsToLamports(rule.topUpToCents, rate);
      // Top up only once the wallet has fallen to half its target, so small
      // spends do not each cost a transfer.
      if (balance * 2n > target) continue;
      try { await this.#knowDay(); } catch { return; }
      const allowance = this.#dailyRoom(agent, rate);
      const room = allowance > this.#chain.transferFeeLamports ? allowance - this.#chain.transferFeeLamports : 0n;
      const amount = target - balance < room ? target - balance : room;
      if (amount <= 0n) continue;
      try {
        await this.#mainToAgent(agent, amount, `Topped up ${agent.name}.`, {});
      } catch (error) {
        if (!(error instanceof WalletError)) throw error;
        this.#log(`top-up ${agent.id}: ${describeSendFailure(error)}`);
        continue;
      }
    }
  }

  /**
   * Housekeeping: a pass every `walletTick` seconds (60 by default) while work is open, every
   * `history` seconds (300) while idle, as the host's polling policy says (`polls.set`). An explicit
   * interval wins. After a refusal from the connection the passes nobody asked for wait out its
   * Retry-After, until an answer to a later call ends it. Open work keeps its pace. While the server wants
   * no background polling and nobody looks, only open work goes on.
   * A Retry-After of 10 minutes or more (the daily limit, 0.1.31) is a hold: no full pass and no probe until it ends,
   * whatever is answered meanwhile. Urgent jobs get targeted passes. The five-second timer covers
   * short review windows between wakes, including file checks that cannot wait for the reset.
   */
  start(intervalMs?: number): void {
    if (this.#timer !== null || this.#closed) return;
    // Until the owner chose a passphrase the lock only reads.
    if (this.ownerGuard?.enrolled === false) return this.ownerGuard.whenEnrolled(() => this.start(intervalMs));
    let lastTickAt = Date.now();
    this.#customInterval = intervalMs !== undefined;
    this.#pollEpoch = this.#now();
    if (this.#inChat && intervalMs === undefined) {
      this.#settledInAt = this.#now() + SETTLING_IN_MS;
      this.#settling = setTimeout(() => { if (!this.#polls.held()) void this.#tick(true); }, SETTLING_IN_MS);
      this.#settling.unref?.();
    }
    if (!this.#polls.held()) void this.#tick(true);
    const busy = (): boolean => this.#timeCritical();
    const due = (): boolean => {
      // The server named a long wait (its daily limit, 0.1.31): no full pass until it ends. A job that cannot wait gets a
      // pass of its own below, and the person's own calls still go.
      if (this.#polls.held() || this.#yeses > 0) return false;
      if (intervalMs !== undefined) return true;
      // Open work keeps its pace in a quiet time: RpcLimit protects the connection, and a deadline must not pass unwatched.
      if (this.#polls.backingOff() && !busy()) return false;
      const since = Date.now() - lastTickAt;
      if (since < 0) return true;
      if (busy()) return since >= this.#polls.busyTickMs() - 1_000;
      return this.#polls.idlePassAllowed() && since >= this.#polls.idleTickMs() - 1_000;
    };
    const arm = (delay: number): void => {
      if (this.#closed) return;
      if (this.#timer !== null) clearTimeout(this.#timer);
      this.#timer = setTimeout(() => {
        if (due()) {
          lastTickAt = Date.now();
          void this.#tick(true);
        } else if (!this.#polls.held() || !this.#chain.rpcPaused) {
          // Not the pace of a full pass, but a job has a moment to act at: a pass for those jobs alone. The pace of
          // the full passes (lastTickAt) is not touched.
          const jobs = this.#dueJobs();
          if (this.#polls.held()) for (const id of this.#jobsThatCannotWait()) jobs.add(id);
          if (jobs.size > 0) void this.#tick(true, jobs);
        }
        arm(intervalMs ?? this.#nextWakeMs());
      }, delay);
      this.#timer.unref?.();
    };
    arm(intervalMs ?? this.#polls.checkEveryMs());
    // New settings (the window shown again, a new pace): look again at once, and run a pass that came due meanwhile.
    this.#unwatchPolls = this.#polls.onChange(() => {
      if (this.#closed) return;
      arm(intervalMs ?? 1_000);
    });
    let lastProbeAt = 0;
    let probing = false;
    let elsewhere = false;
    this.#checkTimer = setInterval(() => {
      // Another connection has stepped in for the wallet's own work, too: what could not be read goes on now, with every job.
      if (!this.#polls.isElsewhere) elsewhere = false;
      else if (!elsewhere && !this.#closed && this.#yeses === 0) {
        elsewhere = true;
        lastTickAt = Date.now();
        void this.#tick(true, undefined, true);
      }
      const quiet = this.#polls.backingOff();
      // A quiet time does not hide a delivery that can still be protected: one cheap read now and then, so a connection
      // that works again ends it and the pass that follows sees the (re)delivery in time.
      // Not in a hold: the server said when its limit ends, and a probe would only spend the install's reserve.
      if (quiet && !probing && !this.#closed && !this.#polls.held()) {
        const gap = this.#probeGapMs();
        if (gap !== null && this.#now() - lastProbeAt >= gap - 1_000) {
          const previous = lastProbeAt;
          lastProbeAt = this.#now();
          probing = true;
          void this.#chain.clusterTime({ fresh: true }).then(() => {
            if (this.#closed || this.#polls.backingOff()) return;
            lastTickAt = Date.now();
            void this.#tick(true, undefined, true);
          }, (error: unknown) => {
            // The limiter's own pause fails the call unsent: that is no probe, the next one may go at the next check.
            if (rpcBusy(error)) lastProbeAt = previous;
          }).finally(() => { probing = false; });
        }
      }
      if (!quiet) this.#readFreshChecks();
      this.#publishOpenNotes();
      // A refused purchase resumes as soon as the connection admits calls, even during a polling hold.
      if (!this.#closed) {
        for (const job of Object.values(this.#store.state.jobs)) {
          if (job.phase === "hiring" && job.hireRetryAt !== undefined && !this.#waitingToRetry(job) &&
              job.hireAttemptAt === null && !this.#locks.has(`job:${job.id}`) && (this.#failedRetryAt(job) ?? 0) <= this.#now()) {
            this.#backgroundWork(this.#advance(job.id));
          }
        }
      }
      this.#trackDueSubmissions();
      // The cards are read once a minute while someone looks and once per idle pace otherwise (`#quoteRefreshGapMs`).
      if (!quiet) void this.#refreshWorkQuotes(false);
    }, OFFER_CHECK_FAST_MS);
    this.#checkTimer.unref?.();
    this.#summaryTimer = setInterval(() => this.#logRpcSummary(), RPC_SUMMARY_MS);
    this.#summaryTimer.unref?.();
  }

  /**
   * How long the timer sleeps until its next wake: the pace, and at most 20 s while a turn-down waits for its next pass
   * (0.1.31). That wait was measured at the pace of its moment. If the server slows the pace down since, or another pass
   * runs at that wake, the job still gets its pass in time. A wake by itself costs no call, and full passes keep their pace.
   */
  #nextWakeMs(): number {
    const pace = this.#polls.checkEveryMs();
    return this.#turnDownDeferred.size > 0 ? Math.min(pace, DEFERRED_WAKE_MS) : pace;
  }

  /**
   * How often a quiet time (after refusals) still sends one probe read: the shortest of min(idle pace, a sixth of the
   * review window) over the active buying jobs that can receive a delivery or a resubmission, or have one waiting for
   * review. Null when there is none.
   */
  #probeGapMs(): number | null {
    let gap: number | null = null;
    const now = this.#now();
    for (const job of Object.values(this.#store.state.jobs)) {
      if (job.role !== "buying" || job.phase !== "active" || !job.task || job.terms?.contest) continue;
      if ((this.#absent.get(job.id) ?? 0) >= 2) continue;
      let each = this.#polls.idleTickMs();
      if (job.chainStatus === "pending_validation") {
        if (typeof job.reviewDeadlineAt === "number" && job.reviewDeadlineAt * 1000 <= now && this.#reviewEnded.get(job.id) === job.reviewDeadlineAt) continue;
        each = Math.min(each, this.#firstSightMs(job));
      } else if (job.chainStatus === "in_progress" || job.chainStatus === "open" || job.chainStatus === null) {
        // Can still get a delivery: a request nobody took, a hire whose claim no pass has seen, a job in progress.
        each = Math.min(each, this.#firstSightMs(job));
      }
      // Any other active job (turned down and on hold, disputed) is probed at the idle pace.
      if (gap === null || each < gap) gap = each;
    }
    return gap;
  }

  #reviewWindowSecs(job: JobRecord): number {
    return job.terms?.reviewWindowSecs ?? Number(this.#config.reviewWindowSecs ?? DEFAULT_REVIEW_WINDOW_SECS);
  }

  /** Accelerate discovery only when a delivery can still get an automatic decision. */
  #firstSightMs(job: JobRecord): number {
    const secs = this.#reviewWindowSecs(job);
    if (secs <= REQUIRED_FILE_LANDING_MARGIN_SECS) return this.#polls.busyTickMs();
    return Math.max(FAST_CHECK_IDLE_MIN_MS, secs * 1000 / 6);
  }

  /** One line in the local log: how many calls went to the connection in the last 10 minutes, by method. */
  #logRpcSummary(): void {
    const calls = this.#chain.rpcCalls;
    if (calls) this.#log(calls.take(RPC_SUMMARY_MS / 60_000));
  }

  /** Funding, cleanup and worker operations still have their own busy pace. */
  #timeCritical(): boolean {
    const state = this.#store.state;
    if (this.#reviewSending.size > 0) return true;
    // A card waits for the person: it is read again when they answer, once a minute while someone looks and at the idle
    // pace otherwise. Only a card that runs out before the next wake keeps the busy pace.
    if (this.#workQuotes.size > 0) {
      const soon = clockOrPast() + this.#polls.checkEveryMs();
      for (const { deadline } of this.#workQuotes.values()) if (deadline <= soon) return true;
    }
    for (const job of Object.values(state.jobs)) {
      if (this.#ownerAway(job)) continue;
      if (["cleared", "hiring", "hired"].includes(job.phase)) return true;
      // One whose clean-up has to wait keeps that wait, and no quick pace for the rest.
      if (job.phase === "done" && !job.tidied && !this.#awaitsDeliveryLook(job) && (this.#failedRetryAt(job) ?? 0) <= this.#now()) return true;
    }
    return Object.values(state.agents).some((agent) =>
      this.#earn.state(agent.id).state === "working" || (agent.earn.pendingListingSends?.length ?? 0) > 0 ||
      agentOffers(agent).some((offer) => offer.status === "getting_ready" || offer.status === "being_checked"),
    );
  }

  /**
   * A paid job kept open only until its delivery is read (`#stepTidy` keeps the last pointer until then) whose delivery
   * was looked for and not read since the wallet started (0.1.31). Its next look waits for `#deliveryLooks`: at most an
   * hour, then daily, so one published late is still read and the job tidied.
   */
  #awaitsDeliveryLook(job: JobRecord): boolean {
    if (job.phase !== "done" || job.tidied || job.terms?.contest || job.outcome !== "paid") return false;
    if (!job.finalDeliveryChecked) return job.paidDeliveryRetry !== undefined;
    const pointer = job.deliveryPointer;
    if (pointer === undefined || (job.result?.verified && job.result.hash === pointer.hash)) return false;
    return this.#deliveryLooks.known(this.#lookKey(job.id, pointer));
  }

  /** Receipt history gets a targeted pass when due, even after the job is pruned. Explicit reviews can check sooner. */
  #reviewDue(intent: ReviewIntent): boolean {
    if (!intent.receipt || (intent.reconciled && !intent.disputeHash) || this.#polls.backingOff() || this.#chain.rpcPaused) return false;
    const retry = intent.receiptRetry;
    return !retry || this.#now() < retry.at || this.#now() >= retry.nextAt;
  }

  /**
   * In a hold (the server named a long wait, `PollPolicy.held`): the jobs that still get a pass of their own, after
   * their retry wait. Until 00:00 UTC only the install's small reserve answers (about four of the person's own actions
   * a day), so this is what money needs and no more:
   * - a job being funded or hired, or a decision being sent;
   * - an open job that can still get a delivery (or a new one after changes were asked): once every sixth of its
   *   review time (`#firstSightMs`), the longest a delivery may go unseen, so one that comes now is still seen in time;
   * - a delivery waiting for review that was never readable, once the wallet may ask for changes or turn it down by
   *   itself: every min(idle pace, a sixth of the time left), as a failed step is retried. Its moments come as passes
   *   of their own (`#dueJobs`), but a look or a send refused at its moment leaves no later one before the end.
   * A readable delivery waiting for review (the person decides), tidying a finished job and the rest of the full pass
   * wait for the hold to end.
   */
  #jobsThatCannotWait(): Set<string> {
    const now = this.#now();
    const ids = new Set<string>();
    for (const job of Object.values(this.#store.state.jobs)) {
      if (job.role !== "buying" || this.#ownerAway(job) || (this.#failedRetryAt(job) ?? 0) > now + 1_000) continue;
      if (["cleared", "hiring", "hired"].includes(job.phase) || this.#reviewSending.has(job.id)) {
        ids.add(job.id);
        continue;
      }
      if (job.phase !== "active" || job.terms?.contest || job.chainStatus === "reject_frozen") continue;
      let served = this.#jobServed.get(job.id) ?? 0;
      if (served > now) served = 0;
      if (job.chainStatus === "pending_validation" && typeof job.reviewDeadlineAt === "number") {
        const left = job.reviewDeadlineAt * 1000 - this.#chainNowMs();
        // A request for the file counts only once it may use the reserve: before that a pass could not send it anyway.
        const asks = this.#asksForFileNow(job) && !this.#fileChecksPaused(job.reviewDeadlineAt);
        if (left <= 0 || (!asks &&
            (job.deliveryRead?.everReadable || left > Math.max(AUTO_TURN_DOWN_WITHIN_MS, CHANGE_REQUEST_WITHIN_MS)))) continue;
        if (now - served >= Math.min(this.#polls.idleTickMs(), Math.max(this.#polls.busyTickMs(), left / 6)) - 1_000) ids.add(job.id);
        continue;
      }
      if (now - served >= this.#firstSightMs(job) - 1_000) ids.add(job.id);
    }
    return ids;
  }

  /** The kept change-request moments of this job's delivery (none for another delivery). */
  #unreadMomentsOf(jobId: string, hash: string | undefined): { hash: string; wake?: number; tried?: number } {
    const kept = this.#unreadMoments.get(jobId);
    return kept !== undefined && kept.hash === hash ? kept : { hash: hash ?? "" };
  }

  /**
   * The moments (unix ms) at which the wallet must act on a delivery that waits for review and has not been seen
   * readable: the readability looks (`nextAt`), the turn-down window (3 h before the end), the change-request window
   * (2 h before the end), the end of the settle time and the retry of a change request, the retry of a turn-down. The window
   * edges come with two later copies (30 s, 2 min) so a chain clock a little behind the wallet's does not make the
   * pass wait for the next idle one. A delivery seen readable once has none, so it stays at the idle pace until its
   * deadline, except a plain text in place of the one file: the moment the wallet asks for changes (`askAt`, 0.1.37).
   */
  #deliveryMoments(job: JobRecord): number[] {
    const ahead = this.#now() - this.#chainNowMs();
    const end = (job.reviewDeadlineAt ?? 0) * 1000 + ahead;
    const read = job.deliveryRead;
    const askAt = job.requiredFileVerdict?.askAt;
    const edges = askAt === undefined ? [] : [askAt * 1000 + ahead];
    if (!read?.everReadable) edges.push(end - AUTO_TURN_DOWN_WITHIN_MS, end - CHANGE_REQUEST_WITHIN_MS);
    const moments = edges.flatMap(edge => [edge, edge + 30_000, edge + 120_000]);
    if (read?.everReadable) return moments;
    if (read) {
      moments.push(read.nextAt + ahead);
      if (read.triedAt !== undefined) moments.push(read.triedAt + ahead + UNREAD_CHANGE_RETRY_MS);
    }
    // Kept by job and delivery, not by the readability record: a job with no record (no probe, or a first look that
    // never ran) still gets its settle end and its change-request retry.
    const kept = this.#unreadMomentsOf(job.id, job.deliveryPointer?.hash);
    if (kept.wake !== undefined) moments.push(kept.wake);
    if (kept.tried !== undefined) moments.push(kept.tried + UNREAD_CHANGE_RETRY_MS);
    // A step that failed is tried again 1, 2, 4 ... wakes later, at most one idle pace, and not after the review end plus 10 minutes.
    const retryAt = this.#failedRetryAt(job);
    if (retryAt !== undefined && retryAt <= end + FAILED_STEP_GRACE_MS) moments.push(retryAt);
    // A turn-down whose quote read gave up is weighed again then (0.1.31).
    const deferred = this.#turnDownDeferred.get(job.id);
    if (deferred !== undefined) moments.push(deferred);
    return moments;
  }

  /**
   * When a job whose last step failed is tried again: 1, 2, 4 ... wakes after the failure, at most the idle pace (and
   * at most a sixth of the review time still left, never under one wake). Undefined when the last step did not fail.
   */
  #failedRetryAt(job: JobRecord): number | undefined {
    const failed = this.#jobFailedAt.get(job.id);
    return !failed || failed.at > this.#now() ? undefined : failed.at + this.#retryWaitMs(job, failed.tries);
  }

  /** The wait after the `tries`-th time in a row: 1, 2, 4 ... wakes, with the limits `#failedRetryAt` names. */
  #retryWaitMs(job: JobRecord, tries: number): number {
    const wake = this.#polls.checkEveryMs();
    let cap = Math.max(this.#polls.idleTickMs(), wake);
    const left = typeof job.reviewDeadlineAt === "number" ? job.reviewDeadlineAt * 1000 - this.#now() : 0;
    if (left > 0) cap = Math.min(cap, Math.max(wake, left / 6));
    // No review time known yet: a delivery may come any time, so the wait is at most the job's first-sight time.
    else if (typeof job.reviewDeadlineAt !== "number") cap = Math.min(cap, Math.max(wake, this.#firstSightMs(job)));
    return Math.min(wake * 2 ** Math.min(tries - 1, 20), cap);
  }

  /** The jobs with a moment that has come since their last pass started. */
  #dueJobs(): Set<string> {
    const due = new Set<string>();
    const now = this.#now();
    const jobs = this.#store.state.jobs;
    for (const [id, intent] of Object.entries(this.#store.state.reviewIntents ?? {})) {
      if (this.#reviewDue(intent)) due.add(id);
    }
    for (const id of this.#reviewEnded.keys()) if (!jobs[id]) this.#reviewEnded.delete(id);
    for (const id of this.#jobServed.keys()) if (jobs[id] === undefined) this.#jobServed.delete(id);
    for (const id of this.#inWorkSince.keys()) if (jobs[id]?.chainStatus !== "in_progress") this.#inWorkSince.delete(id);
    for (const id of this.#absent.keys()) if (jobs[id]?.phase !== "active") this.#absent.delete(id);
    for (const id of this.#jobFailedAt.keys()) if (jobs[id] === undefined) this.#jobFailedAt.delete(id);
    for (const id of this.#lookSubmission.keys()) if (jobs[id] === undefined) this.#lookSubmission.delete(id);
    for (const id of this.#turnDownDeferred.keys()) if (jobs[id]?.chainStatus !== "pending_validation") this.#turnDownDeferred.delete(id);
    for (const id of this.#autoQuoteGaveUp.keys()) if (jobs[id]?.chainStatus !== "pending_validation") this.#autoQuoteGaveUp.delete(id);
    for (const job of Object.values(jobs)) {
      if (this.#awaitsDeliveryLook(job)) {
        // 0.1.31: the next look for a paid job's delivery, in a pass for it alone (now, after a clock set back).
        const retry = job.paidDeliveryRetry;
        const at = retry ? (now < retry.at ? now : retry.nextAt) : this.#deliveryLooks.dueAt(this.#lookKey(job.id, job.deliveryPointer!), now);
        let served = this.#jobServed.get(job.id) ?? 0;
        if (served > now) served = 0;
        if (at !== undefined && at > served && at <= now) due.add(job.id);
        continue;
      }
      if (job.phase !== "active" || job.role !== "buying" || job.terms?.contest || typeof job.reviewDeadlineAt !== "number") continue;
      if (job.chainStatus !== "pending_validation" || this.#absent.has(job.id) ||
          (job.reviewDeadlineAt * 1000 <= this.#chainNowMs() && this.#reviewEnded.get(job.id) === job.reviewDeadlineAt)) continue;
      if (this.#polls.held() && this.#fileChecksPaused(job.reviewDeadlineAt)) continue;
      // A clock set back leaves a served time in the future: it counts as never served.
      let served = this.#jobServed.get(job.id) ?? 0;
      if (served > now) served = 0;
      if (this.#deliveryMoments(job).some(at => at > served && at <= now)) due.add(job.id);
    }
    return due;
  }

  /** Take the storefront settings the host passes (Desktop's, from AgenC's policy and the person's switch). */
  setShared(input: { enabled?: unknown; baseUrl?: unknown }): { enabled: boolean; baseUrl: string } | null {
    return this.#config.shared?.set(input) ?? null;
  }

  /** Take the polling settings the host passes (Desktop's, from AgenC's server) and say what holds now. */
  setPolls(input: Partial<Record<keyof PollSettings, unknown>>): Readonly<PollSettings> {
    const wasOpen = this.#polls.marketVisible;
    const settings = this.#polls.set(input);
    if (!wasOpen && this.#polls.marketVisible && this.#balances && !this.#balances.usdc?.size) {
      this.#balances = { ...this.#balances, at: 0 };
    }
    return settings;
  }

  /**
   * Between housekeeping passes, read whether the safety check of a service just listed or
   * just sent to the check has passed: only that record, for at most one service per agent
   * every OFFER_GATE_READ_MS (the one read longest ago first), with the moderators read at
   * most every OFFER_MODERATORS_TTL_MS. A service whose check passed is settled on offer
   * there, so a sibling service whose step keeps failing cannot hold it back.
   */
  #readFreshChecks(): void {
    if (this.#closed || this.#ticking !== null || this.#store.state.businessRecovery?.requiresConsent) return;
    const now = this.#now();
    // One quick read at a time for the whole wallet, at most every OFFER_GATE_READ_MS: the
    // marketplace connection's limit is per caller, not per agent.
    if (this.#gateReading || now - this.#lastGateReadAt < OFFER_GATE_READ_MS) return;
    const lastRead = (offer: OfferRecord) => this.#gateReadAt.get(offer.id) ?? Number.NEGATIVE_INFINITY;
    let next: { agentId: string; offer: OfferRecord } | undefined;
    for (const agent of Object.values(this.#store.state.agents)) {
      for (const offer of agentOffers(agent)) {
        if (!offer.wanted || offer.status !== "being_checked" || !offer.listed || offer.listing === null ||
            offer.checkFastUntil === undefined || now >= offer.checkFastUntil) continue;
        // Never read first, then the one read longest ago, of any agent; ties keep the order found.
        if (next === undefined || lastRead(offer) < lastRead(next.offer)) next = { agentId: agent.id, offer };
      }
    }
    if (next === undefined) return;
    this.#lastGateReadAt = now;
    this.#gateReadAt.set(next.offer.id, now);
    this.#gateReading = true;
    void this.#readGate(next.agentId, next.offer).finally(() => { this.#gateReading = false; });
  }

  async #readGate(agentId: string, offer: OfferRecord): Promise<void> {
    const providerAgent = await this.#earn.marketplaceAgent(agentId).catch(() => null);
    if (providerAgent === null || this.#closed) return;
    const listing = offer.listing as Address;
    try {
      const cached = this.#moderators;
      const moderators = cached !== null && this.#now() - cached.at < OFFER_MODERATORS_TTL_MS ? cached.value
        : (this.#moderators = { at: this.#now(), value: await candidateModerators(this.#chain, this.#services) }).value;
      const gate = await offerApproval(this.#chain, this.#services, {
        listing, specHash: values.hexToBytes(offer.specHashHex), providerAgent }, moderators);
      if (gate && !gate.latest) return;
      await this.#lock(`offer:${agentId}`, async () => {
        if (this.#closed) return;
        const agent = this.#agentRecord(agentId);
        const latest = agentOffers(agent).find((entry) => entry.id === offer.id);
        // Only the service whose check was read, as it was, with nothing of it still being sent.
        if (!latest || latest.status !== "being_checked" || latest.listing !== listing || latest.specHashHex !== offer.specHashHex ||
            !this.#wantsLive(agent, latest) || agent.earn.pendingListingSends?.length) return;
        const account = await readListing(this.#chain, listing);
        if (account === null || Number(account.state) !== LISTING_STATE_ACTIVE ||
            values.bytesToHex(new Uint8Array(account.specHash)) !== latest.specHashHex || account.price !== BigInt(latest.priceLamports) ||
            (account.priceMint.__option === "Some" ? account.priceMint.value : undefined) !== latest.mint ||
            account.specUri !== (latest.specUri ?? null) || latest.pendingDeliverySecs !== undefined ||
            !sameChainTerms(account, { ...storedTerms(latest), deliverySecs: Number(account.defaultDeadlineSecs) })) return;
        this.#patchOffer(agentId, offer.id, (entry) => {
          // Turned off while the listing was read: the pass that follows pauses it, never live first.
          if (!entry.wanted || entry.status !== "being_checked" || entry.specHashHex !== offer.specHashHex) return;
          const approval = approvalSchedule(listing, entry.approval, gate);
          if (approval) {
            entry.approval = approval;
            if (entry.renewal && approval.endsAt > entry.renewal.from) {
              delete entry.renewal;
              entry.refused = null;
            }
          }
          entry.status = "live";
          entry.error = null;
          delete entry.fundingConfirmed;
          delete entry.checkFastUntil;
          delete entry.stepBlocked;
        });
        this.#emit({ type: "overview" });
      });
    } catch (error) {
      this.#log(`offer ${agentId}: check read: ${describeError(error)}`);
    }
  }

  /** Stop timers and earning loops and release the folder lock. */
  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    this.#closing = true;
    this.#listingAbort.abort(new DOMException("Wallet closing", "AbortError"));
    this.#closePromise = this.#finishClose();
    return this.#closePromise;
  }

  async #finishClose(): Promise<void> {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    clearTimeout(this.#settling);
    this.#unwatchPolls?.();
    this.#unwatchPolls = null;
    for (const timer of this.#chosenStepTimers.values()) clearTimeout(timer);
    this.#chosenStepTimers.clear();
    for (const timer of this.#starTimers.values()) clearTimeout(timer);
    this.#starTimers.clear();
    if (this.#checkTimer !== null) clearInterval(this.#checkTimer);
    this.#checkTimer = null;
    if (this.#attendanceTimer !== null) clearInterval(this.#attendanceTimer);
    this.#attendanceTimer = null;
    if (this.#summaryTimer !== null) clearInterval(this.#summaryTimer);
    this.#summaryTimer = null;
    if (this.#overviewTrailing !== null) clearTimeout(this.#overviewTrailing);
    this.#overviewTrailing = null;
    await this.#earn.stopAll();
    if (this.#ticking !== null) await this.#ticking.catch(() => undefined);
    // Cancellation reaches the transports first. Join their wallet continuations
    // before fencing the store; never release a live writer on a timeout race.
    while (this.#background.size > 0 || this.#locks.size > 0) {
      await Promise.allSettled([...this.#background, ...this.#locks.values()]);
    }
    const offering = Object.values(this.#store.state.agents).filter(
      (agent) => agentOffers(agent).some((offer) => offer.listed),
    );
    await Promise.all(offering.map((agent) => this.#advanceOffer(agent.id, "shutdown")));
    this.#store.close();
    this.#closing = false;
    this.#releaseLock();
  }
}

/** Status used by tests and hosts that inspect a record directly. */
export { jobStatus };

/** Why an earned job failed, in a few plain words. */
function earnFailureWords(failure: EarnedJob["failure"] & object): string {
  switch (failure.cause) {
    case "expired":
      return "the time to deliver ran out";
    case "released": return "the agent gave the job back";
    case "cancelled":
      return "the buyer cancelled it first";
    case "attempts":
      return failureWords(failure.reason);
  }
}

/** The status line of an earned job that was given up. */
function earnFailureSentence(failure: EarnedJob["failure"] & object): string {
  switch (failure.cause) {
    case "expired":
      return "Your agent ran out of time to deliver this job.";
    case "released": return "Your agent gave this job back.";
    case "cancelled":
      return "The buyer cancelled this job before your agent delivered it.";
    case "attempts": {
      const said = failure.attempts > 1
        ? `Your agent stopped after ${failure.attempts} tries: ${failureWords(failure.reason)}.`
        : `Your agent could not do this job: ${failureWords(failure.reason)}.`;
      // The worker gave the claim back in its free first hour (its own record says so).
      return GIVEN_BACK.test(failure.reason) ? `${said} It was given back and the deposit came back.` : said;
    }
  }
}

/** How the worker records a claim it gave back within its first hour, with the deposit (agenc-worker runtime.ts). */
const GIVEN_BACK = /\bthe claim was given back (?:within its first hour )?and the deposit came back\b/;

/**
 * The status line of a chosen job the worker stopped on, whose claim waits
 * for the owner (`EarnedJob.stopped`; 0.1.22 B2: one whose program could not
 * run read "Your agent is working on this job." while the claim's free first
 * hour ran out): why, and what giving it back does. Where the worker kept the
 * claim because that hour was over (by the chain's clock), it says so;
 * otherwise it says the rule, which holds whenever it is read. A contest entry
 * cannot be given back early, and a revision round's deposit came back with
 * its delivery.
 */
function stoppedJobSentence(stopped: NonNullable<EarnedJob["stopped"]>, contest: boolean): string {
  const said = earnFailureSentence({ cause: "attempts", reason: stopped.reason, attempts: stopped.attempts });
  if (contest || stopped.reason.endsWith(SELLER_SETUP_KEPT.contest)) return said;
  if (stopped.revision) return `${said} You can give it back in Market.`;
  if (stopped.reason.endsWith(SELLER_SETUP_KEPT.late))
    return `${said} It is past its first hour, so giving it back now pays the deposit to the buyer. Give it back in Market.`;
  const rule = "Give it back in Market: within its first hour the deposit comes back, later it goes to the buyer.";
  return stopped.reason.endsWith(SELLER_SETUP_KEPT.failed) ? `${said} Giving it back did not go through. ${rule}` : `${said} ${rule}`;
}
