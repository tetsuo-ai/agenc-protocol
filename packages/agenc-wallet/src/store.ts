import { recordListingCreation } from "./seller-operation.js";
import { ARCHIVE_FILE, MoneyArchive } from "./money-archive.js";
import { childHolds, type ChildHireState } from "./child-hire-store.js";
import type { JobTerms } from "./client/types.js";
// The wallet's journal: agents, jobs, approvals and the activity list, in one
// private JSON file that is rewritten atomically on every change.
//
// The journal is what makes the service crash-safe. A job's intent (which
// service, which task address, what price) is written BEFORE any transaction
// is sent, so after a restart the service can look at the chain and finish or
// fail the job instead of guessing.
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type {
  ActivityKind,
  AgentPolicy,
  JobResult,
  ServiceView,
} from "./client/types.js";
import type { AllowanceCharge, PendingListingSend } from "./transport-scope.js";
import { WalletError } from "./errors.js";
import type { HourPrices } from "./pricing.js";
import { readPrivateFile, writePrivateFileAtomic } from "./vault.js";

export const STATE_VERSION = 1;
export const MAX_STATE_BYTES = 32 * 1024 * 1024;
const MAX_ACTIVITY = 1_000;
const MAX_FINISHED_JOBS = 500;
/** Only very long texts bring the records to this size. The oldest that hold no money then fall off, so open money can always be saved. */
export const ROOMY_BYTES = 24 * 1024 * 1024;
/** Requests that may wait for the owner at once: so many of one agent, and so much room for all of them. */
export const MAX_WAITING_REQUESTS = 24;
export const MAX_WAITING_BYTES = 4 * 1024 * 1024;
/** Records of an older version can hold more. Their oldest requests lapse until this fits. */
const MAX_KEPT_WAITING_BYTES = 5 * 1024 * 1024;
export const MAX_WORK_RECORD_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_WORK_RECORDS = 1_000;

export type RenewalCost = { deposit: string; fee: string };

/**
 * A service an earning agent offers for others to hire.
 *
 * The record says what the person WANTS on offer. What is actually on the
 * marketplace is read from the chain on every housekeeping pass and brought
 * in line one step at a time, so a crash between steps loses nothing.
 */
export interface OfferRecord {
  /** Absent on native and legacy records. Price and reward fields are in base units. */
  mint?: string;
  /** Maximum USDC claim deposit per hire shown in the approved funding quote. */
  depositUnits?: string;
  approvedAtaRent?: string;
  /** Until live, reconciliation cannot debit the owner again for this approved offer. */
  fundingConfirmed?: true;
  terms?: import("./client/seller-terms.js").SellerTerms;
  /**
   * Stable for as long as the person keeps this service, while its listing
   * may be replaced (a retired listing starts over under a new id).
   */
  id: string;
  /** Random per offer; with the agent's marketplace address it fixes the listing address. */
  listingIdHex: string;
  /** The listing address, known once the agent is registered on the marketplace. */
  listing: string | null;
  /** True once the listing was seen on-chain. Its deposit is paid from then on. */
  listed: boolean;
  /** Fixed once the listing exists (the marketplace does not rename listings). */
  name: string;
  summary: string;
  category: string;
  priceLamports: string;
  /** Seconds the agent gets to deliver a hired job. */
  deliverySecs: number;
  /** An explicit seller edit, retained until the same listing confirms it. */
  pendingDeliverySecs?: number | undefined;
  /** The advertised description, and the hash of it the listing commits to. */
  spec: Record<string, unknown>;
  specHashHex: string;
  /** Where that description was published, once it has been. The listing points here. */
  specUri?: string | null;
  /** False once the person withdrew the offer; the listing is then kept paused. */
  wanted: boolean;
  /** The person took this service off the marketplace for good. Offering the same name again starts a new listing. */
  retired?: true;
  /** The person keeps it on offer also while nobody is here to do its orders (`EarnOptions.attended`). Ends when it is taken off. */
  whileAsleep?: true;
  /** What the last housekeeping pass found. */
  status: "getting_ready" | "being_checked" | "live" | "paused" | "problem" | "awaiting_approval";
  /** The reason for a problem or a funding approval request. */
  error: string | null;
  /** Chain seconds. Keep the first migration slot through restarts, for these words on this listing only. */
  approval?: { endsAt: number; renewAt: number };
  /** Only a matching record past this end completes the renewal. A payment alone never does. */
  renewal?: {
    from: number;
    state: "waiting" | "needs_money" | "refused" | null;
    cost?: RenewalCost;
  };
  /** When the marketplace's safety check was last asked, to space out retries. */
  lastCheckAt: number | null;
  /**
   * The sentence the safety check refused this exact description with. It is
   * not asked again until the description changes or the owner retries a renewal.
   */
  refused: string | null;
  /**
   * When this wallet last signed and sent a payment for the safety check. A
   * payment that may still be on its way is not made a second time.
   */
  approvalAttemptAt?: number | null;
  /** The safety check's payments of the last day, noted as each is sent: when, for which words and how much. */
  checkPayments?: { at: number; hash: string; lamports: string }[];
  /**
   * Until when the safety check's result is read every few seconds: the first
   * minutes after the listing was created or the check was first asked.
   */
  checkFastUntil?: number;
  /** When a new listing took the place of one the marketplace showed as retired. That costs a new deposit, so it happens once a day. */
  replacedAt?: number;
  /** Completed intent during an interrupted pass. Cleared after the full pass. */
  reconciledForLive?: boolean;
  /**
   * `error` is a listing step that needs a person (the room or the agent cannot serve it).
   * The step is still retried, and the error is cleared once a later step succeeds.
   */
  stepBlocked?: true;
  signatures: { create?: string; update?: string; state?: string; approval?: string };
}

export interface AgentRecord {
  usdcEarned?: string;
  usdcSpent?: string;
  id: string;
  name: string;
  /**
   * Where the host uses this agent, in the host's own words: a project
   * folder, say. The wallet stores it and gives it back, nothing more. At
   * most one agent has a given scope.
   */
  scope?: string | null;
  /** Vault key id holding this agent's wallet. */
  keyId: string;
  address: string;
  createdAt: number;
  policy: AgentPolicy;
  /** Lifetime lamports paid to providers. */
  spentLamports: string;
  /** Lifetime lamports earned as a provider. */
  earnedLamports: string;
  /** Automatic top-ups in the last day, for the per-day rule. */
  refills: AllowanceCharge[];
  /** Dated, like the top-ups, by the chain's clock (`allowanceClock`). */
  jobSpends?: { id: string; at: number; microcents: string | null }[];
  /** Set by a restore: until then the ledger may miss spends made after the backup. */
  allowanceUnknownUntil?: number;
  earn: {
    /** Latest owner choice, also fences an older funding receipt. */
    preferenceId?: string;
    pendingEnable?: {
      disabled?: true;
      minPayCents?: number;
      fundingQuoteId?: string;
      approval?: NonNullable<WalletState["setupQuotes"]>[string];
      manual?: true;
      offer?: { input: import("./client/protocol.js").SellerOfferInput; offerId?: string };
    };
    chooseOpenJobs?: boolean;
    enabled: boolean;
    minPayCents: number;
    /** Interrupted listing work must read the chain before admitting jobs. */
    listingReconciliationRequired?: boolean;
    /** Signed sends whose outcome is unknown, persisted before dispatch. */
    pendingListingSends?: PendingListingSend[];
    sellerDecisions?: Record<string, { action: string; landed: boolean; signature?: string }>;
    jobsDone: number;
    /** Idempotency receipts for replayed worker settlements. */
    creditedTasks?: Record<string, true>;
    lastError: string | null;
    /**
     * The services this agent offers, oldest first. A journal from before an
     * agent could offer several holds `offer` instead; it is moved here when
     * the journal is read.
     */
    offers?: OfferRecord[];
    /** Journals written before several services: read once, then gone. */
    offer?: OfferRecord | null;
    /**
     * When the person stopped this agent earning for good: its services left
     * the marketplace for good and it was retired there, which brought its
     * deposit back. It takes no jobs again. Absent until then.
     */
    retiredAt?: number | null;
  };
}

/** The time to deliver the person wants for a service, also before the marketplace has confirmed a new one. */
export const wantedDeliverySecs = (offer: Pick<OfferRecord, "deliverySecs" | "pendingDeliverySecs">): number => offer.pendingDeliverySecs ?? offer.deliverySecs;

/** The services an agent offers, whatever journal it came from. */
export function agentOffers(agent: Pick<AgentRecord, "earn">): OfferRecord[] {
  const earn = agent.earn as AgentRecord["earn"];
  if (earn.offers !== undefined) return earn.offers;
  const legacy = earn.offer ?? null;
  return legacy === null ? [] : [{ ...legacy, id: legacy.id ?? legacy.listingIdHex }];
}

/**
 * How far a purchase has got.
 *
 * needs_approval -> (declined) | cleared -> hiring -> hired -> active -> done
 *
 * "hiring" means a hire transaction may have been sent; only the chain says
 * whether it landed. A failed confirmation alone does not prove zero spend.
 */
export type JobPhase =
  | "needs_approval"
  | "declined"
  | "cleared"
  | "hiring"
  | "hired"
  | "active"
  | "done"
  | "failed";

export type ChainTaskStatus =
  | "open"
  | "in_progress"
  | "pending_validation"
  | "completed"
  | "cancelled"
  | "disputed"
  | "reject_frozen";

export interface ContestRegistration {
  agentId: string;
  stake: string;
  rent: string;
}

export interface JobRecord {
  /** Absent on native and legacy records. Price and reward fields are in base units. */
  mint?: string;
  parties?: import("./client/business.js").JobParties;
  /**
   * A worker's chosen job only, read from its journal and never saved here
   * (0.1.23): the step the owner said yes to that waits for the network, and
   * whether its room result waits for the owner's Submit.
   */
  workSending?: "claim" | "submit" | "release" | "cleanup";
  workResultReady?: true;
  /** A job in hand only, read from the worker's journal and never saved here: its round, and its claim's signature in the first one. */
  workClaim?: { round: number; signature?: string };
  contestRegistration?: ContestRegistration;
  contestEntries?: Array<import("./client/types.js").ContestEntry & { commitment?: string; observedEvent?: boolean; eventId?: string }>;
  contestQuote?: import("./client/types.js").ContestQuote;
  contestReceipts?: string[];
  contestSettlements?: import("./client/types.js").ContestReceipt[];
  contestClaims?: { claim: string; workerAuthority: string }[];
  contestCleanup?: boolean;
  contestCancel?: boolean;
  contestPending?: import("./transport-scope.js").PendingListingSend;
  contestReleaseOpen?: boolean;
  contestCreditMicrocents?: string;
  contestFailedExpense?: { credit: string; charge: string };
  contestOverBudget?: boolean;
  contestOverage?: string;
  contestCursor?: string;
  contestScanned?: boolean;
  contestCheckpoint?: import("./contest-history.js").ContestCheckpoint;
  terms?: JobTerms;
  inputFingerprint?: string;
  /**
   * Set by a restore on a job the backup knew as not yet funded. Its task may
   * have been funded after the backup, so the chain is asked before anything else.
   */
  fundingUnknown?: true;
  /** Null when the buyer left the maximum to the quote. Older journals omit this field. */
  buyerMaxPriceCents?: number | null;
  /** The agent's own limits cover this hire, but it named no price. */
  unpriced?: true;
  maxPriceCents?: number;
  /** Costs and expiry of the exact quote authorized for this job. */
  ownerApproved?: boolean;
  approvalId?: string;
  approvedCosts?: { moderationFee?: string; rentTerms?: string; networkFees?: string; cancellationRent?: string; total: string; kept: string; protocolFeeBps: number; expiresAt: number };
  revisionDeadlines?: Record<string, number>;
  reviewDraft?: import("./client/reviews.js").ReviewDraft;
  id: string;
  role: "buying" | "working";
  /**
   * "hire": a service was hired. "request": a request was posted for anyone
   * to take; it has no listing, and no provider until someone takes it.
   * Absent in journals written before requests existed: a hire.
   */
  kind?: "hire" | "request";
  /** The agent that pays, or "" for a request the person posted from the main balance. */
  agentId: string;
  createdAt: number;
  updatedAt: number;
  idempotencyKey: string | null;

  /** The service hired; "" for a request. */
  listing: string;
  /** The provider agent; for a request, "" until someone takes it. */
  providerAgent: string;
  title: string;
  request: string;
  acceptance: string[];
  /** What the provider is paid: the service's price, or a request's reward. */
  priceLamports: string;
  /** A request only: how long whoever takes it has to deliver, in seconds. */
  deliverWithinSecs?: number;
  /**
   * A request only: unix seconds by which the work must be delivered, fixed
   * when the brief is prepared. Nobody can take it after that.
   */
  requestDeadline?: number | null;

  /** Listing terms the hire is pinned to (compare-and-swap on-chain). */
  expectedVersion: string;
  listingSpecHashHex: string;

  /**
   * Which wallet pays. "agent": the agent's own allowance. "main": the main
   * balance, after a person approved a hire the allowance could not cover.
   * Null until the job is cleared to proceed.
   */
  payer: "agent" | "main" | null;
  /** Random per job; with the payer's address it fixes the task address. */
  taskIdHex: string;
  /** The task address, known once the payer is. */
  task: string | null;
  /**
   * The job's request as providers read it, its hash and where it is
   * published. A draft until the job is cleared: the request is published
   * then, before any money moves, and the hire commits to that hash.
   */
  jobSpec: Record<string, unknown>;
  jobSpecHashHex: string;
  jobSpecUri: string | null;

  phase: JobPhase;
  /** When the hire transaction was first handed to the network. */
  hireAttemptAt: number | null;
  /** While the funding signature can still land, keep checking its task. */
  hireLastValidBlockHeight?: string;
  /** Reserves the signed debit while its receipt can still land, including after a restart. */
  fundingPayer?: string;
  /** Confirmed before its task could be read. Keep following the task without reserving the price. */
  hireLanded?: true;
  /** Remaining payer costs from the funding check, split at the two publication receipts. */
  publication?: { payer: string; approval: string; activate: string };
  /** Its signed bytes, which the proof that it can never land needs. Gone once its outcome is known. */
  hireTransaction?: string;
  /** The signature failed on chain. Only the fee for the agent's day is outstanding. */
  hireFailed?: true;
  /** Times the network was too busy to take the hire at all. It is sent again a few times. */
  hireRetries?: number;
  /** Cooldown refusals under this approval. A paid try keeps its signature, a free one is null. */
  hireCooldowns?: (string | null)[];
  /** Network fees already paid out of the creation step, in lamports. */
  hireFees?: string;
  /** Earliest retry of a refused creation, only while no transaction is in flight. */
  hireRetryAt?: number;
  /** When the task was confirmed to exist (start of the posting clock). */
  hiredAt: number | null;
  /** One signed purchase step at a time, persisted before dispatch. */
  postingSend?: import("./transport-scope.js").PendingListingSend & { step: "approval" | "activate" | "cancel"; payer?: string; held?: string };
  /** A failed on-chain step may already have used its quoted fee. */
  postingStopped?: "approval" | "activate" | "cancel";
  /** Only a successful task read can expose unclaimed cancellation. Missing: not read yet, or the last look failed. */
  unclaimed?: boolean;
  /** A claim may arrive before this wallet has read back the publication. */
  publicationVerified?: boolean;
  /**
   * When this wallet last signed and sent a payment for the safety check of
   * the job's request. A payment that may still be on its way is not made a
   * second time.
   */
  approvalAttemptAt?: number | null;

  chainStatus: ChainTaskStatus | null;
  /** Learned from the task account, including when refreshing an older record. */
  tokenReward?: boolean;
  /** Unix seconds: the provider's deadline. */
  deadline: number | null;
  /** Unix seconds: when an unreviewed delivery pays out by itself. */
  reviewDeadlineAt: number | null;
  /** Unix ms: when a job nobody started is refunded by itself. */
  autoRefundAt: number | null;
  /** Explicit local timeout, separate from the chain-derived display timestamp. */
  autoRefundTimeoutAt?: number;
  /** A hire whose provider took it and gave it back (seen started, then open with nobody on it). */
  providerGaveBack?: boolean;
  /** An open job with nobody on it: how often somebody took it and gave it back, by the claims its task counts. */
  givenBack?: number;
  /** The marketplace was read after this job's time was over, and it still stood there as before. */
  timeOver?: boolean;
  outcome: "paid" | "refunded" | "problem" | null;
  changesRequested: boolean;
  /** Background evidence only. A payment must still verify the current submission afresh. */
  requiredFileVerdict?: {
    key: string; missing: string[] | null; reason?: string;
    /**
     * Unix seconds. The delivery is one text that may be the file: from then on the wallet asks for changes by itself.
     * Such a verdict has its own key (0.1.37), so a version that does not know it checks the delivery again.
     */
    askAt?: number;
  };
  requiredFileWarning?: { key: string; text: string };
  requiredFileChange?: string;
  result: JobResult | null;
  /** Durable download pointer, retained even when a fetch fails or the job is paid. */
  externalRequest?: string;
  deliveryPointer?: { hash: string; dataBase64: string; reviewKey?: string; legacyFileList?: true };
  /** Verified public reads per submission. An empty list means the body alone has been verified. */
  verifiedReads?: Record<string, string[]>;
  /** Why the delivery at `deliveryPointer` (this hash) could not be read the last time it was looked for. */
  deliveryMiss?: { hash: string; changedFile?: true; why: import("./client/types.js").DeliveryUnread; workerIssue?: import("./delivery-readability.js").ReadCheck["workerIssue"] };
  /** The reads of the delivery at `deliveryPointer` made to tell the person when it cannot be read (0.1.29). */
  deliveryRead?: import("./delivery-readability.js").ReadWatch;
  /** The pointer was authenticated against the final paid commitment. */
  finalDeliveryChecked?: boolean;
  /**
   * A closed submission whose payment event has not been recovered yet. Times in ms. `before`: the transaction after
   * which the next look at the payment history goes on.
   */
  paidDeliveryRetry?: { tries: number; at: number; nextAt: number; before?: string };

  /**
   * Whether the provider has a marketplace record of turn-downs, read while
   * the job is delivered until it has one (a record is never removed). Since
   * revision 9 every turn-down is counted; a provider whose claim predates
   * revision 9 may have none, and the turn-down then starts it, paid by the
   * buyer. Absent until read.
   */
  providerRecorded?: boolean;
  /**
   * While the job is turned down (reject_frozen): the turn-down as the chain
   * shows it, read on every look. Absent otherwise.
   */
  turnDown?: {
    /**
     * True: a revision 9 turn-down. The provider may dispute it until
     * `disputeUntil`, and the buyer is refunded unless a ruling pays the
     * provider. False: one made before revision 9, which pays the provider
     * if nobody rules by its review time (`disputeUntil` holds it).
     */
    disputable: boolean;
    /** Unix seconds. */
    disputeUntil: number;
    /** Lamports a dispute posts as its bond. */
    bondLamports: string;
    /** Unix seconds: the last second a ruling may land, once disputed. Null before. */
    rulingUntil: number | null;
    /** Whether the provider may dispute it now, by the cluster's clock at the last look. */
    disputeOpen: boolean;
    /**
     * The marketplace suspended the provider's agent at the last look, so it
     * cannot dispute. Absent in records written before this was read.
     */
    providerSuspended?: boolean;
  };
  /**
   * Lamports the paying wallet lacked, at the last try, to cancel the job for
   * its refund: a first cancel starts the wallet's marketplace record. Absent
   * when nothing was missing.
   */
  refundBlockedLamports?: string;
  rating: number | null;
  /** The finished job's deposits were collected and its slot released. */
  tidied: boolean;
  /**
   * False while what this job gave back to the main balance (its price on a
   * refund, its deposits when it was tidied) has not yet been counted into
   * the balance the wallet compares against, so it is not taken for money
   * that arrived. Absent on jobs from before this existed: counted.
   */
  balanceSettled?: boolean;
  /**
   * When it gave that money back (ms). Only a balance read a minute or more
   * later counts it in: a connection can answer with an older balance.
   */
  returnedAt?: number;
  signatures: {
    hire?: string;
    /** The buyer's payment for the safety check of the request. */
    approval?: string;
    activate?: string;
    accept?: string;
    cancel?: string;
    changes?: string;
    /** The buyer turned the delivery down and the price went on hold. */
    reject?: string;
    /**
     * This wallet settled a turned-down job once its review time ran out, or somebody else settled the job: the
     * marketplace paid it when nobody reviewed it. The second is looked up when a caller asks for the receipt.
     */
    settle?: string;
    rate?: string;
    close?: string;
  };
  /**
   * When this wallet last sent the settlement of a turned-down job. A
   * settlement that may still be on its way is not sent a second time.
   */
  settleAttemptAt?: number | null;
  changes: { note: string; hashHex: string; ts: number }[];
  error: string | null;
}

export interface ApprovalRecord {
  unpriced?: true;
  spendLimitExceeded?: true;
  outsideLimits?: string;
  /** Absent on native and legacy records. Price and reward fields are in base units. */
  mint?: string;
  contestOverBudget?: boolean;
  contestOverage?: string;
  entryRentLamports?: string;
  workerRecordLamports?: string;
  contestRegistration?: ContestRegistration;
  moderationFee?: string;
  networkFees?: string;
  retainedRent?: string;
  cancellationRent?: string;
  /** Part of `retainedRent`: the payer's marketplace record, paid on its first job only. */
  firstRecordRent?: string;
  protocolFeeBps?: number;
  terms?: JobTerms;
  acceptance?: string[];
  maxPriceCents?: number;
  /** Rate used when displaying this quote, fixed until it expires. */
  quoteRate?: number | null;
  id: string;
  jobId: string;
  agentId: string;
  /** What the agent asks to do. Absent in journals written before requests existed: a hire. */
  kind?: "hire" | "request";
  /** The service to hire; null for a request posted for anyone to take. */
  service: ServiceView | null;
  request: string;
  priceLamports: string;
  depositsLamports: string;
  /** The part of the deposits that is never returned. */
  keptLamports: string;
  fromMainLamports: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "approved" | "declined" | "expired";
}

export interface ActivityRecord {
  /** Absent on native and legacy records. Price and reward fields are in base units. */
  mint?: string;
  id: string;
  ts: number;
  kind: ActivityKind;
  text: string;
  lamports: string | null;
  agentId: string | null;
  jobId: string | null;
  signature: string | null;
}

export interface WalletState extends ChildHireState {
  /** Wallet clock in milliseconds, shared by automatic service renewals across restarts. */
  lastRenewalAt?: number;
  /** Turn down a delivery that cannot be read, by itself, near its review time. On unless false (0.1.29). */
  turnDownUnreadable?: boolean;
  moneyArchiveId?: string;
  contestRegistrations?: Record<string, ContestRegistration>;
  actionInbox?: import("./action-inbox.js").SavedAction[];
  businessRecovery?: { restoredAt: number; requiresConsent: boolean; sellers?: string[] };
  /** `task`: the one job a worker is set up for. It is looked at once more before the setup starts. */
  setupQuotes?: Record<string, { quote: import("./client/types.js").EarnFundingQuote; chainExpires?: number; action: string; before: string; offers: OfferRecord[]; task?: string }>;
  version: number;
  createdAt: number;
  /**
   * What the dates of an allowance day go by (`dateByChainClock`). "restored": the chain's clock was not read yet since a backup was
   * put back, so its hold has not started. Absent: an older version dated them by this computer's clock.
   */
  allowanceClock?: "chain" | "restored";
  agents: Record<string, AgentRecord>;
  jobs: Record<string, JobRecord>;
  /** Last confirmed creation or cooldown refusal by authority address, including across restart. */
  lastCreation?: Record<string, { at: number; pauseMs: number }>;
  /** Seller delivery cache and durable review-change timestamps. */
  reviewIntents?: Record<string, {
    payer: string; agentId: string | null; rate: number | null; reconciled?: boolean;
    held?: string;
    heldUsdc?: string;
    /** A chain failure settles the balance before the fee receipt settles the day. */
    failed?: true;
    intendedDelivery?: import("./client/reviews.js").ReviewedDelivery;
    quoteId: string; action: string; createdAt: number; hashes: string[]; published?: string[]; /** Published, but only confirmed by the store, not read back (0.1.30). */ unread?: string[]; confirmed: boolean;
    receipt?: PendingListingSend;
    /** The commitment to local evidence that still needs a confirmed filing or an upload. */
    disputeHash?: string;
    /** Background receipt and publication checks back off across restarts. */
    receiptRetry?: { tries: number; at: number; nextAt: number };
    /** The fingerprint of a buyer's note that the store has not got yet. Its words and files lie in the exchange journal. */
    noteHash?: string;
    /** Of what is published, what only the registry has. */
    elsewhere?: string[];
    /** When the note is tried again, and since when the store refuses it. */
    noteRetry?: { tries: number; at: number; nextAt: number; refusedSince?: number };
    /** The note can never be published. Nobody tries it again. */
    noteEnded?: true;
    /** The person confirmed this decision, not the wallet by itself. */
    byPerson?: true;
    /** Its answer was lost, and the lookup found that it never went through. */
    lost?: true;
    /** The note and files of the decision, saved when its evidence is ready to publish, so one that was not sent can go again as it was. */
    review?: { note: string; attachments: import("./client/reviews.js").ReviewAttachment[] };
    automaticChange?: { note: string; notice: string; claimGeneration?: string; attempted?: boolean };
  }>;
  /** Decisions that another one followed while the store had not got their note yet, by the note's fingerprint. */
  openNotes?: Record<string, NonNullable<WalletState["reviewIntents"]>[string] & { jobId: string }>;
  workRecords?: Record<string, {
    usdcEarned?: string;
    /** The transaction that paid this job, when it was found only after the job was settled. */
    settlementSignature?: string;
    parties?: import("./client/business.js").JobParties;
    /** The parties were read after the task or claim closed, or the job ended. Lists stop re-reading them. */
    partiesFinal?: boolean;
    revisionDeadlines?: Record<string, number>;
    reviewDraft?: import("./client/reviews.js").ReviewDraft;
    result?: JobResult;
    request?: string;
    acceptance?: string[];
    terms?: JobTerms;
    updatedAt?: number;
    reviewDeadlineAt?: number;
    turnDown?: JobRecord["turnDown"];
    /** The stars the buyer gave this job, as last read from the chain, so lists show them too (rt8-a). */
    servedRating?: number;
    /** No more stars can come: they were read, or the task closed without any. Lists stop reading. */
    servedRatingFinal?: boolean;
  }>;

  /** Final keyed outcomes outlive the activity feed and finished-job list. */
  callReceipts?: Record<string, JobRecord>;
  approvals: Record<string, ApprovalRecord>;
  activity: ActivityRecord[];
  /** Last known dollars-per-SOL, kept so an offline start can still estimate. */
  lastSolUsd: { value: number; ts: number } | null;
  /** The prices the wallet read in the last day, by hour (pricing.ts). What it does by itself is weighed by them. */
  solPrices?: HourPrices[];
  /** Main-balance lamports last seen, to notice money arriving. */
  lastMainLamports: string | null;
  /**
   * Lifetime lamports the main balance paid out for requests the person
   * posted from it. What agents pay is counted on each agent.
   */
  mainSpentLamports?: string;
  mainUsdcSpent?: string;
  /**
   * The last balance read for each wallet (the main one and every agent's),
   * by id. Only for showing something true when the network cannot be reached.
   */
  lastSeenLamports?: Record<string, string>;
  /**
   * The last backup the person made: when, and which keys it holds. A key
   * made since (a new agent) is not in it, and the person is told.
   */
  backup?: { at: number; keyIds: string[] } | null;
}

function emptyState(now: number): WalletState {
  return {
    version: STATE_VERSION,
    createdAt: now,
    allowanceClock: "chain",
    agents: {},
    jobs: {},
    approvals: {},
    activity: [],
    lastSolUsd: null,
    lastMainLamports: null,
  };
}

function isFinished(job: JobRecord): boolean {
  return (
    job.phase === "declined" ||
    job.phase === "failed" ||
    (job.phase === "done" && job.tidied && (!job.terms?.contest || job.contestScanned === true))
  );
}

const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** Refuse one more request when this agent has too many waiting already, or all of them together take too much room. */
export function admitWaitingRequest(state: Readonly<WalletState>, agentId: string, now: number): void {
  const waiting = Object.values(state.approvals).filter((approval) => approval.status === "pending" && approval.expiresAt > now);
  if (waiting.filter((approval) => approval.agentId === agentId).length >= MAX_WAITING_REQUESTS ||
      waiting.reduce((sum, approval) => sum + sizeOf([approval, state.jobs[approval.jobId]]), 0) >= MAX_WAITING_BYTES)
    throw new WalletError("NOT_ALLOWED", "Too many requests wait for the owner's answer. Try again after some of them are answered.");
}

/** Oldest first. */
function finishedJobs(state: WalletState): JobRecord[] {
  const open = new Set<string>();
  for (const agent of Object.values(state.agents)) {
    for (const id of Object.keys(childHolds(agent).childHolds ?? {})) open.add(id);
    for (const spend of agent.jobSpends ?? []) if (spend.microcents === null) open.add(spend.id);
  }
  for (const child of Object.values(state.childHires ?? {}))
    if (child.send || child.purchaseSends?.some(row => !row.outcome) || child.settlementAttempts?.some(row => !row.outcome))
      open.add(child.view.child.jobId);
  for (const op of Object.values(state.moneyOperations ?? {}))
    if (op.jobId && (op.state === "pending" || op.allowance)) open.add(op.jobId);
  return Object.values(state.jobs).filter(job => {
    if (!isFinished(job) || open.has(job.id) || job.fundingUnknown || job.fundingPayer || job.hireLanded ||
        job.hireFailed || (job.hireLastValidBlockHeight && job.signatures.hire) || job.postingSend ||
        job.contestPending || job.contestFailedExpense) return false;
    const intent = state.reviewIntents?.[job.id];
    return !intent?.receipt || intent.reconciled;
  }).sort((a, b) => a.updatedAt - b.updatedAt);
}

function dropFinished(state: WalletState, jobs: readonly JobRecord[]): void {
  for (const job of jobs) {
    if (job.contestRegistration && job.terms?.contest && job.role === "buying" && job.payer === "main")
      (state.contestRegistrations ??= {})[job.id] = job.contestRegistration;
    if (job.idempotencyKey) {
      const key = JSON.stringify([job.agentId, job.kind ?? "hire", job.idempotencyKey]);
      (state.callReceipts ??= {})[key] = {
        ...job, jobSpec: {}, result: null, changes: [],
      };
    }
    delete state.jobs[job.id];
  }
  const liveJobs = new Set(Object.keys(state.jobs));
  for (const approval of Object.values(state.approvals)) {
    if (approval.status !== "pending" && !liveJobs.has(approval.jobId)) {
      delete state.approvals[approval.id];
    }
  }
}

/** Bring records of `bytes` back to ROOMY_BYTES: waiting requests an older version let grow, then the oldest finished jobs. */
function trim(state: WalletState, bytes: number): void {
  const approvalBytes = new Map<string, number>();
  for (const approval of Object.values(state.approvals))
    approvalBytes.set(approval.jobId, (approvalBytes.get(approval.jobId) ?? 0) + sizeOf(approval));
  const jobBytes = (job: JobRecord): number => sizeOf(job) + (approvalBytes.get(job.id) ?? 0);
  const waiting = Object.values(state.approvals)
    .filter((approval) => approval.status === "pending" && state.jobs[approval.jobId]?.phase === "needs_approval")
    .sort((a, b) => a.createdAt - b.createdAt);
  let waitingBytes = waiting.reduce((sum, approval) => sum + jobBytes(state.jobs[approval.jobId]!), 0);
  for (const approval of waiting) {
    if (waitingBytes <= MAX_KEPT_WAITING_BYTES) break;
    const job = state.jobs[approval.jobId]!;
    // A restored job may have been funded after the backup: the chain is asked before it can lapse.
    if (job.fundingUnknown) continue;
    waitingBytes -= jobBytes(job);
    approval.status = "expired";
    job.phase = "declined";
    job.error = "Nobody approved this in time. Nothing was spent.";
  }
  const old: JobRecord[] = [];
  for (const job of finishedJobs(state)) {
    if (bytes <= ROOMY_BYTES) break;
    bytes -= jobBytes(job);
    old.push(job);
  }
  dropFinished(state, old);
}

/** Keep the file bounded: old finished jobs and old activity fall off. */
function prune(state: WalletState): void {
  // Complete worker request evidence lives in its archive. These are disposable
  // display caches; retain compact review metadata while a dispute is unresolved.
  const records = state.workRecords ?? {};
  const ordered = Object.entries(records).sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0));
  let size = Buffer.byteLength(JSON.stringify(records));
  let count = ordered.length;
  for (const [id, record] of ordered) {
    if (size <= MAX_WORK_RECORD_CACHE_BYTES && count <= MAX_WORK_RECORDS) break;
    const before = Buffer.byteLength(JSON.stringify({ [id]: record }));
    if (record.turnDown !== undefined || record.reviewDeadlineAt !== undefined) {
      delete record.result;
      delete record.request;
      delete record.acceptance;
      size -= before - Buffer.byteLength(JSON.stringify({ [id]: record }));
    } else {
      delete records[id];
      count -= 1;
      size -= before - 1;
    }
  }
  if (state.activity.length > MAX_ACTIVITY) {
    state.activity = state.activity.slice(state.activity.length - MAX_ACTIVITY);
  }
  const finished = finishedJobs(state);
  dropFinished(state, finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS)));
}

function busy(): WalletError {
  return new WalletError("BUSY", "The wallet is already open in another program on this computer.");
}

/** Every lock that is held. Node closes a database that nothing refers to any more, and its lock would be gone with it. */
const heldLocks = new Set<DatabaseSync>();

/** Keep SQLite's OS file lock until close. Never unlink the database inode. */
export function acquireDirectoryLock(directory: string, name: string): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(directory, name));
  try {
    // Two simultaneous first starts may both hold a transient shared lock
    // while one upgrades to EXCLUSIVE. Let the loser close before returning
    // BUSY to the winner. Never proceed without the exclusive OS lock.
    db.exec(name === "service-lock.sqlite" ? "PRAGMA busy_timeout=75" : "PRAGMA busy_timeout=0");
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) throw busy();
    throw error;
  }
  heldLocks.add(db);
  return () => {
    heldLocks.delete(db);
    db.close();
  };
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Called under the SQLite lock. Old wallets use wx and publish their PID in a separate write. */
function prepareServiceLockDirectory(lock: string): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const observed = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (!observed) continue;
    if (observed.isDirectory()) return;
    if (!observed.isFile() || attempt !== 0) throw busy();

    // Match the shipped 0.1.25 PID check, including empty and unreadable files.
    let owner = Number.NaN;
    try { owner = Number(readFileSync(lock, "utf8").trim()); } catch { /* stale */ }
    if (Number.isSafeInteger(owner) && owner > 0 && owner !== process.pid && processIsAlive(owner)) throw busy();
    const current = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (!current) continue;
    if (current.dev !== observed.dev || current.ino !== observed.ino || current.ctimeNs !== observed.ctimeNs) throw busy();
    try { unlinkSync(lock); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw busy(); }
  }
  throw busy();
}

/** Legacy processes only unlink regular PID files. A directory fences even a delayed legacy unlink. */
export function acquireServiceLock(directory: string): () => void {
  const lock = path.join(directory, "service.lock");
  const file = path.join(lock, "pid");
  const release = acquireDirectoryLock(directory, "service-lock.sqlite");
  let fd: number;
  try {
    prepareServiceLockDirectory(lock);
    // Only the SQLite owner can write inside this directory, including after a crash.
    writePrivateFileAtomic(file, String(process.pid));
    fd = openSync(file, "r");
  } catch (error) {
    release();
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const owned = fstatSync(fd, { bigint: true });
      const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (current?.dev === owned.dev && current.ino === owned.ino && readFileSync(fd, "utf8") === String(process.pid)) {
        unlinkSync(file);
        // A crash mid-publication can leave a temporary file. The directory remains safe to reuse.
        try { rmdirSync(lock); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error; }
      }
    } finally {
      closeSync(fd);
      release();
    }
  };
}

export class StateStore {
  readonly #file: string;
  #state: WalletState;
  #closed = false;
  readonly archive: MoneyArchive;

  private constructor(file: string, state: WalletState) {
    this.#file = file;
    this.#state = state;
    this.archive = new MoneyArchive(path.join(path.dirname(file), ARCHIVE_FILE), state.moneyArchiveId);
    this.checkpoint();
  }

  static open(file: string, now: number = Date.now()): StateStore {
    if (!existsSync(file)) {
      const store = new StateStore(file, emptyState(now));
      store.#save();
      return store;
    }
    let parsed: WalletState;
    try {
      parsed = JSON.parse(readPrivateFile(file, MAX_STATE_BYTES)) as WalletState;
    } catch (error) {
      if (error instanceof WalletError) throw error;
      throw new WalletError("INTERNAL", "The wallet's records are damaged.", { cause: error });
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      parsed.version !== STATE_VERSION ||
      typeof parsed.agents !== "object" ||
      typeof parsed.jobs !== "object" ||
      typeof parsed.approvals !== "object" ||
      !Array.isArray(parsed.activity)
    ) {
      throw new WalletError(
        "INTERNAL",
        "The wallet's records are from a version this build cannot read.",
      );
    }
    // An agent from a journal written before several services keeps its one
    // service as the first of its list.
    for (const agent of Object.values(parsed.agents)) {
      if (agent.jobSpends === undefined) {
        // Older journals did not record the dollar rate at signing. Keep
        // those jobs in the window and leave new spending to the owner.
        agent.jobSpends = Object.values(parsed.jobs).flatMap(job => {
          const at = job.hireAttemptAt ?? job.hiredAt;
          return job.agentId === agent.id && job.role === "buying" && job.payer === "agent" &&
            at != null && at > now - 86_400_000 ? [{ id: job.id, at, microcents: null }] : [];
        });
      }
      if (agent.earn.offers === undefined) {
        agent.earn.offers = agentOffers(agent);
        delete agent.earn.offer;
      }
      // Older seller receipts referenced the current listing. Preserve the
      // creation proof before a later edit or replacement changes that record.
      for (const offer of agentOffers(agent)) {
        if (offer.listing && offer.signatures?.create)
          recordListingCreation(agent, offer.id, offer.listingIdHex, offer.listing, offer.signatures.create);
      }
    }
    return new StateStore(file, parsed);
  }

  /** A read-only view. Never mutate it; go through {@link update}. */
  get state(): Readonly<WalletState> {
    return this.#state;
  }

  operation(id: string) {
    return this.#state.moneyOperations?.[id] ?? this.archive.operation(id)?.operation;
  }

  purchaseBinding(key: string) {
    return this.#state.purchaseBindings?.[key] ?? this.archive.binding("purchase", key);
  }

  purchase(key: string) {
    return this.#state.callReceipts?.[key] ?? this.archive.purchase(key);
  }

  checkpoint() {
    if (this.archive.checkpoint(this.#state)) this.#save();
  }

  /** Permanently fence this owner before its directory lock is released. */
  close(): void {
    if (this.#closed) return;
    this.checkpoint();
    this.#closed = true;
    this.archive.close();
  }

  /**
   * Apply a change and persist it before returning. The mutator works on a
   * copy; if it throws or the write fails, memory keeps the previous state.
   */
  update<T>(mutator: (draft: WalletState) => T): T {
    if (this.#closed) throw new WalletError("NOT_AVAILABLE", "Market has stopped.");
    this.checkpoint();
    const draft = structuredClone(this.#state);
    const result = mutator(draft);
    prune(draft);
    const previous = this.#state;
    this.#state = draft;
    try {
      this.#save();
    } catch (error) {
      this.#state = previous;
      throw new WalletError("INTERNAL", "Market could not save its records.", { cause: error });
    }
    return result;
  }

  #save(): void {
    let serialized = JSON.stringify(this.#state);
    const bytes = Buffer.byteLength(serialized);
    if (bytes > ROOMY_BYTES) {
      trim(this.#state, bytes);
      serialized = JSON.stringify(this.#state);
    }
    if (Buffer.byteLength(serialized) > MAX_STATE_BYTES) {
      throw new WalletError("INTERNAL", "Market's records are over the storage limit.");
    }
    writePrivateFileAtomic(this.#file, serialized);
  }
}
