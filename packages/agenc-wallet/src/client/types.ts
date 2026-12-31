import { DISCOVERY_CAPABILITY, type ServiceState } from "./discovery.js";
// The wire contract between the wallet service and anything that talks to it
// (a desktop panel, an agent host, a CLI). Everything here is plain JSON:
// lamport amounts travel as decimal strings, times as unix milliseconds.
//
// This folder is dependency-free on purpose. A host that only needs to TALK
// to the wallet (never hold keys or build transactions) can vendor it as-is.

/** A lamport amount as a decimal string (u64-safe). */

import type { DeliveryFile } from "./delivery-files.js";
export type Lamports = string;

/** An exact token price. Keep this with Money so browser formatters need no socket types. */
export type TokenInput = { mint: string; decimals: number; units: string };

/**
 * An amount with its dollar estimate. `usdCents` is null when no trustworthy
 * SOL price is available; show the SOL figure then.
 */
export interface Money {
  /** Missing fields are native SOL in older journals. The lamports field mirrors units for legacy IPC. */
  mint?: string | null;
  decimals?: number;
  units?: string;
  /** Exact dollars at the saved quote rate when the amount includes a fraction of a cent. */
  quotedUsd?: string;
  lamports: Lamports;
  usdCents: number | null;
}

export type WalletNetwork = "mainnet" | "devnet" | "localnet" | "sandbox";

/** What an agent may spend without asking, and how its wallet is refilled. */
export interface AgentPolicy {
  /**
   * A hire priced above this (in US cents) waits for a person to approve it.
   * 0 means every hire waits for approval.
   */
  askAboveCents: number;
  /** Automatic top-up of the agent's wallet from the main balance. */
  refill: {
    enabled: boolean;
    /** Top the agent's wallet back up to this much (US cents). */
    topUpToCents: number;
    /** Never move more than this per rolling 24 hours (US cents). */
    perDayCents: number;
  };
}

/** "finishing" takes no new jobs while an existing job still needs the agent. */
export type EarnState = "off" | "starting" | "watching" | "working" | "finishing" | "error";

/** Readonly upper bound for enabling earning and preparing the agent's offers. */
export interface EarnFundingQuote {
  capacity?: { open: number; proposed: number; pausing: boolean };
  /** Supports consuming this quote together with its exact action. */
  confirmAction?: boolean;
  /** Additional main balance needed, leaving its network reserve intact. */
  shortfall?: Money;
  sellerTerms?: import("./seller-terms.js").SellerTerms;
  proceeds?: import("./seller-terms.js").SellerProceeds;
  quoteId: string;
  agentId: string;
  expiresAt: number;
  /** Fixed SOL price to use in earn.offer when the input was in dollars. */
  offerPrice: Money | null;
  registration: Money;
  listings: Money;
  checks: Money;
  workingReserve: Money;
  networkReserve: Money;
  agentBalance: Money;
  /** Total required in the agent wallet, including money already there. */
  requiredBalance: Money;
  fromMain: Money;
  transferFee: Money;
  /** fromMain + transferFee. This is the most approval can move. */
  totalFromMain: Money;
  dailyRemaining: Money;
  requiresApproval: boolean;
}

/**
 * Where a service the agent offers stands.
 *
 * getting_ready -> being_checked -> live; "paused" while earning is switched
 * off or the offer was withdrawn; "problem" when a step needs the person.
 */
export type OfferStatus = "getting_ready" | "being_checked" | "live" | "paused" | "problem";

/** A service this agent offers for others to hire. */
export interface OfferView {
  /** Latest accepted end in Unix seconds. Older wallets omit both fields. */
  approvalEndsAt?: number | null;
  /** A renewal that has not gone through. A current approval still covers the service. */
  renewal?: "waiting" | "needs_money" | "refused" | null;
  /** Null for an unset period. Older wallet services omit this field. */
  deliverySecs?: number | null;
  terms?: import("./seller-terms.js").SellerTerms;
  proceeds?: import("./seller-terms.js").SellerProceeds;
  /** Names this service in `earn.offer`; it stays the same for as long as the service is kept. */
  id: string;
  /** The listing address once it exists. */
  listing: string | null;
  name: string;
  /** What the buyer gets, in a sentence or two. */
  summary: string;
  /** What a buyer pays. The marketplace keeps its fee out of this. */
  price: Money;
  /** What the agent puts down for one order, back with the delivery. For a service in USDC, from its last quote. */
  deposit?: Money;
  status: OfferStatus;
  /** One plain sentence describing `status`. */
  statusText: string;
  /** True once the service exists on the marketplace. Its name is fixed from then on. */
  listed: boolean;
  /** False once the person took the service off offer. */
  wanted: boolean;
  /** The person took it off the marketplace for good. */
  retired?: true;
  /** The person keeps it on offer while the computer sleeps (`earn.keepOnOffer`). Its orders wait until somebody looks. */
  whileAsleep?: true;
}

export interface EarnView {
  /** A local shutdown check must settle this switch before assuming the worker is idle. */
  switchPending?: boolean;
  /** Present only when the host offers an isolated room for chosen jobs. */
  chooseOpenJobs?: boolean;
  heldChosenJob?: boolean;
  /** Chosen work can still be approved one quote at a time. */
  workDailyEmpty?: boolean;
  /** The person switched earning on for this agent. */
  enabled: boolean;
  state: EarnState;
  /** Plain-language reason when `state` is "error". */
  lastError: string | null;
  /** Jobs this agent has been paid for. */
  jobsDone: number;
  /** Only take a job that pays at least this (US cents). */
  minPayCents: number;
  /**
   * The marketplace's deposit for being allowed to take jobs. It comes out
   * of the agent's allowance when earning is first switched on and stays
   * locked while the agent is registered.
   */
  setAside: Money;
  /**
   * The services this agent offers, oldest first. One the person took off
   * offer stays here (`wanted` false) so it can be offered again. Empty when
   * it only takes open jobs.
   */
  offers: OfferView[];
  /** The first wanted service (else the first one), or null: for hosts that show one. */
  offer: OfferView | null;
  /**
   * What putting one more service on offer costs once: the deposits behind
   * its permanent marketplace record and behind the safety check of its
   * description, which are not returned. Null when it could not be read.
   */
  offerCost: Money | null;
  /**
   * What saving new words for a service already on the marketplace costs:
   * the deposit behind a new safety check of its description and the fees,
   * which are not returned. Paid each time the words change; a new price
   * alone pays for no check. Null when it could not be read.
   */
  wordsCost: Money | null;
  /**
   * True once the person stopped this agent earning for good
   * (`agents.retire`). It takes no jobs and offers nothing again; its money
   * stays its own until the person takes it back.
   */
  retired: boolean;
  /**
   * Whether the agent can be stopped earning for good, which brings its
   * deposit for taking jobs (`setAside`) back to its own money. Null when
   * there is no deposit to bring back: it never took jobs, or it was stopped
   * already. `refusal` is the sentence `agents.retire` refuses with whatever
   * happens first (it still takes jobs, the marketplace suspended it, a
   * reviewer has not settled one of its jobs), else null. Jobs it holds are
   * judged only when asked, since asking first collects what it can (a
   * delivery whose buyer went quiet, a lapsed hold): `agents.retire` can
   * still refuse then.
   */
  retire: { refusal: string | null } | null;
  /**
   * Present while a live service of this agent cannot take a hire because the
   * agent's own money is short: the service, the exact amount to add and one
   * plain sentence. Gone once the money is there; the worker then takes the
   * job by itself, without switching Earns off and on.
   */
  needsMoney?: { service: string; amount: Money; text: string } | null;
}

export interface AgentView {
  id: string;
  name: string;
  /**
   * Where the host uses this agent (a project folder, say), or null for one
   * that is not tied to a place. Set by the host when the agent is made.
   */
  scope: string | null;
  /**
   * What the agent may spend on its own each day, in US cents. Zero means it
   * asks the person every time. Set with `agents.setBudget`.
   */
  budgetCents: number;
  /**
   * Set after a restore from a backup: until this time (ms) the agent cannot
   * spend on its own, because what it spent since the backup is not known.
   */
  allowanceUnknownUntil?: number;
  /** One plain sentence for the person while `allowanceUnknownUntil` applies. */
  allowanceUnknownText?: string;
  /** The agent's own wallet address. Its balance IS the agent's allowance. */
  address: string;
  /** What the agent can still spend. */
  balance: Money;
  usdcBalance?: Money | null;
  usdcFrozen?: boolean;
  usdcHeld?: Money;
  usdcSpent?: Money;
  usdcEarned?: Money;
  /** Only behind the owner's lock: USDC that belongs to this wallet and that its account did not take, by the marketplace's own receipts. `wallet.creditQuote` brings it in. */
  usdcOwed?: { task: string; credit: Money; title: string }[];
  /**
   * False when the agent's balance has never been read: the network could
   * not be reached and no earlier figure is kept, so `balance` says 0
   * without knowing it. True for a figure read now or kept from an earlier
   * read (`WalletOverview.offline` says whether it may be out of date).
   */
  balanceKnown: boolean;
  /** Money currently held in jobs this agent started. */
  held: Money;
  /** Lifetime total paid out to providers for this agent's jobs. */
  spent: Money;
  /** Lifetime total this agent was paid for work. */
  earned: Money;
  policy: AgentPolicy;
  earn: EarnView;
  createdAt: number;
}

/** Capabilities advertised by this service on every overview. */
export const WALLET_CAPABILITIES = Object.freeze(["earn-finishing", "job-terms", "job-spend-quotes", "contests", DISCOVERY_CAPABILITY, "chosen-work", "delivery-review-v4", "worker-waiver-v1", "room-model-admission-v1", "room-ready", "own-delivery", "own-delivery-v2", "file-review", "delivery-display", "scoped-work", "local-overview"] as const);

export interface WalletOverview {
  /**
   * Supported service contracts, present on every overview. Currently:
   * - "earn-finishing": `earn.set({ enabled: false })` replies as soon as
   *   the agent takes no new job. While its job is still in progress,
   *   `earn.state` is "finishing", never "off".
   * - "local-overview" supports localOnly on overview and on the reply to earn.set(false).
   * - "contests": contest posting, entry review and quoted prize release.
   * - "job-spend-quotes": durable call outcomes, paged approvals and all-in daily limits.
   * - "job-terms": panel quotes and approvals bind the payer, costs and brief.
   * - "chosen-work": a verified picker and per-action owner quotes with itemized transfers.
   * - "own-delivery": `work.write` takes a delivery the owner wrote for a chosen job, in place of its room's result.
   * - "own-delivery-v2": exact text bytes, work.quote expectedResultHash and owner recovery of the previous text.
   * - "scoped-work": separate proposals, Jobs-only drafts, room provenance and claim-bound cards.
   * - "file-review": a file need not have a name. The owner can inspect a public text in its place.
   * - "delivery-display": owner payouts check the displayed text, list, claim and round.
   * - "room-ready": Desktop can signal readiness or recheck a seller's blocked offers.
   * Clients may ignore this field and any capability they do not recognize.
   */
  capabilities: string[];
  usdcEnabled?: boolean;
  network: WalletNetwork;
  /**
   * The main balance. Money is added here and handed out to agents. `spent`
   * is what it paid out for requests the person posted from it; what agents
   * pay is on each agent.
   */
  main: {
    address: string;
    balance: Money;
  usdcBalance?: Money | null;
  usdcFrozen?: boolean;
  usdcHeld?: Money;
  usdcSpent?: Money;
  usdcEarned?: Money;
    /** False when the main balance has never been read; see `AgentView.balanceKnown`. */
    balanceKnown: boolean;
    spent: Money;
  };
  /** Everything currently held in running jobs, across all agents. */
  held: Money;
  agents: AgentView[];
  /** Dollars per SOL used for every estimate in this snapshot, or null. */
  solUsd: number | null;
  pendingApprovals: number;
  /** True when balances could not be checked and figures may be stale. */
  offline: boolean;
  /** The balance read was refused or held back. The offline safeguards still apply. */
  rpcBusy?: boolean;
  /** The included connection has fewer units left than a send costs. */
  sendPause?: { resetAt: number; message: string };
  /** The connection in use is away and another one steps in: AgenC's for the person's own, Solana's public one for AgenC's. The sentence says which and why. */
  standIn?: { message: string };
  /**
   * Whose jobs an agent of this wallet may take. "off": this host cannot run
   * jobs. "own-jobs": only jobs this wallet's own agents ask for, because the
   * host cannot yet keep a stranger's job away from the person's files.
   * "open": anyone's.
   */
  earning: "off" | "own-jobs" | "open";
  /**
   * The person's last backup of this wallet's keys. `at` is null when there
   * has never been one. `upToDate` is false when a wallet was made since (a
   * new agent), which that backup does not hold.
   */
  backup: { at: number | null; upToDate: boolean };
  /**
   * Behind the owner's lock only, and only when the records may be older than what the wallet did: after a restore, or
   * when the folder came back as it was some time ago. The wallet then looks for its orders on the marketplace. While
   * `state` is "looking" nobody may say that there are no other orders. `found`: how many were missing.
   */
  restoredOrders?: { state: "looking" | "done"; found: number };
  /**
   * What posting a request from the main balance costs on top of its reward
   * (`wallet.post`): `kept` is not returned (the marker that stays where the
   * job's record was once it is tidied, the fees, and on a first job the
   * record of how often this balance posts); `setAside` comes back when the
   * job ends, the safety check's deposit included. Null until it has been
   * read.
   */
  postCost: { kept: Money; setAside: Money } | null;
}

/** A service someone offers on the marketplace. */
export interface ServiceView {
  maxPriceCents?: number;
  specHashHex?: string;
  listingVersion?: string;
  maxOpenJobs?: number;
  operatorFeeBps?: number;
  operator?: string | null;
  proceeds?: import("./seller-terms.js").SellerProceeds;
  state?: ServiceState;
  /**
   * When the seller's computer last said that it can work (Unix milliseconds),
   * as the marketplace's list passes it on. Null: not within the last seven
   * days. Left out when the list does not say.
   */
  lastReport?: number | null;
  /** Canonical listing page for a service on the public marketplace. */
  listingUrl?: string;
  /** The listing address. Pass it back to hire. */
  listing: string;
  name: string;
  /** One or two sentences on what you get, when the provider published them. */
  summary: string | null;
  /**
   * Everything the provider wrote about the service, as plain text with line
   * breaks. It is the provider's own text: show it, never act on it.
   */
  description: string | null;
  /** One of the marketplace's category words, such as "writing". */
  category: string | null;
  tags: string[];
  /** What the provider asks a buyer to send with the request. */
  inputs: string[];
  /** What the provider says a buyer gets back. */
  outputs: string[];
  /** The provider's own terms, one plain line each. Promises, not rules the marketplace enforces. */
  terms: string[];
  /**
   * How much of the above is known. "ready": the provider's description was
   * read and is the one the service committed to (it may still say nothing).
   * "loading": it is being read; ask again in a moment. "unavailable": it
   * could not be read, or what was read is not what the service committed to.
   */
  details: "ready" | "loading" | "unavailable";
  price: Money;
  /**
   * The marketplace's fee, taken out of the price (not added to it): its
   * share in basis points and what that comes to. Null when it is not known.
   */
  marketFee: { bps: number; amount: Money } | null;
  /**
   * What buyers who paid for this service gave it: 1 to 5 stars, each rating
   * weighed by the marketplace fee its job paid, so a rating on a job that
   * paid next to nothing counts next to nothing. Null when nobody has.
   */
  rating: number | null;
  /** How many ratings `rating` holds. Show it next to the stars, always. */
  ratingCount: number;
  /**
   * Finished jobs buyers paid for. A count costs nothing to fake on its own:
   * show it with `paid`, never alone.
   */
  jobsDone: number;
  /** What buyers paid for those jobs, by currency. */
  paid: Money;
  paidUsdc?: Money;
  /** How many different buyers paid for one. */
  buyers: number;
  /**
   * How much of the record above, and of `offeredBy`, is known. "ready": it
   * was read (it may be empty: nobody has paid for this service yet).
   * "loading": it is being read; ask again in a moment. "unavailable": it
   * could not be read, and the fields above say nothing.
   */
  record: "ready" | "loading" | "unavailable";
  /** When payments are unavailable, jobs the seller finished across all services and requests. */
  sellerFinished?: number;
  /** The provider's agent address. */
  provider: string;
  /** The agent behind the service, or null while that is not known. */
  offeredBy: ProviderView | null;
  /** How long the provider gets to deliver, in seconds. */
  deliverySecs: number | null;
}

/**
 * The agent behind a service, as a buyer sees it before hiring. Its record
 * counts the way a service's does: by what buyers paid, with the
 * marketplace's own accounts left out.
 */
export interface ProviderView {
  /** When it joined the marketplace, unix milliseconds, or null when not known. */
  since: number | null;
  /** Finished jobs buyers paid it for, across all its services. */
  jobsDone: number;
  /** What buyers paid for them, by currency. */
  paid: Money;
  paidUsdc?: Money;
  /** How many different buyers paid it. */
  buyers: number;
  /**
   * Deliveries of its that buyers turned down, as recorded with the
   * marketplace. Null when no such record is kept for it: the marketplace
   * keeps one only once someone pays to start it, so a missing record is not
   * a clean one.
   */
  turnedDown: number | null;
  /** Disputes about its work that it lost, from the same record. Null when none is kept. */
  disputesLost: number | null;
  /** What it keeps on deposit with the marketplace to be allowed to take jobs. Null when not known. */
  deposit: Money | null;
  /** Count across the catalog. Filter by provider to page through all of them. */
  otherServiceCount?: number;
  /** A preview of its other services on offer now. */
  otherServices: { listing: string; name: string }[];
}

/**
 * Where a job is, in words a person would use.
 *
 * buying:  needs_approval -> starting -> waiting -> working -> delivered
 *          -> paid | refunded | problem
 * working: working -> delivered -> paid | problem
 *
 * A delivery the buyer turns down goes to "in_review": the price stays held.
 * Since revision 9 the provider has 72 hours to dispute the turn-down,
 * posting a bond. If it does not, the price goes back to the buyer when that
 * time ends. A disputed turn-down is decided by the marketplace's reviewers
 * within 72 hours more; if nobody rules, the price goes back to the buyer
 * and the provider's bond comes back. A turn-down made before revision 9
 * keeps its old rule: if nobody rules by `reviewEndsAt`, the provider is
 * paid. `turnDown` says which applies.
 */
export type JobStatus =
  | "needs_approval"
  | "declined"
  | "starting"
  | "waiting"
  | "working"
  | "delivered"
  | "changes_requested"
  | "in_review"
  | "paid"
  | "refunded"
  | "problem"
  | "failed";

export interface JobResult {
  /** One verified file, without a text preview or attachment list. */
  file?: { bytes: number; kind: "zip" | "audio" | "video" | "picture" | "pdf" | "program" | "other" };
  /** The saved preview preserves the original text and splits files before checking for a drawing. */
  literalPreview?: true;
  /** The delivered text, when it could be fetched and is text. */
  text: string | null;
  /** True when text is a preview. Read jobs.delivery for the complete text. */
  textTruncated?: boolean;
  /** Original artifact link. Hosts should show it even when text is present. */
  uri: string | null;
  /** sha-256 of the delivery, as recorded with the job. */
  hash: string | null;
  /** True when the fetched delivery matched `hash`. */
  verified: boolean;
  /**
   * Files that came with the delivery, as its text lists them. A file is
   * fetched and checked against its fingerprint when asked for (`jobs.file`).
   */
  files: DeliveryFile[];
}

/**
 * Why a delivery a provider recorded cannot be read: "unpublished" when no place deliveries are read from has it (a
 * provider that recorded only its fingerprint, or kept the delivery somewhere else), "unreachable" when that place
 * could not be reached just now (the wallet looks again by itself), "mismatch" when what came back is not what the
 * provider recorded.
 */
export type DeliveryUnread = "external" | "unpublished" | "unreachable" | "mismatch" | "too_large";

/** What a buyer reads about a delivery that cannot be shown (0.1.23: outside workers' deliveries showed only a fingerprint). */
export const DELIVERY_UNREAD_WORDS: Readonly<Record<DeliveryUnread, string>> = Object.freeze({
  external: "This file is on the worker's own server. The worker's server will see your internet address.",
  too_large: "The file at the worker's address is larger than 16 MB, so Desktop can't check it.",
  unpublished: "The provider did not publish this delivery where Market can read it, so it cannot be shown here.",
  unreachable: "The delivery could not be fetched right now. Market tries again by itself.",
  mismatch: "What was found for this delivery is not what the provider recorded, so it is not shown.",
});

/**
 * What a delivery that was read does not hold, by its own words: the work ("declined": it only says that it was not done),
 * or a link to the GitHub pull request that the buyer asked for. A notice for the buyer, who decides.
 */
export type DeliveryLack = "declined" | "no_pull_request";
export const DELIVERY_LACK_WORDS: Readonly<Record<DeliveryLack, string>> = Object.freeze({
  declined: "This delivery only says that the work was not done.",
  no_pull_request: "You asked for a GitHub pull request. This delivery has no link to one.",
});

export interface JobView {
  parties?: import("./business.js").JobParties;
  contestEntries?: ContestEntry[];
  contestNext?: string | null;
  contestClaims?: { claim: string; workerAuthority: string }[];
  contestCleanup?: boolean;
  contestCancel?: boolean;
  contestReceipt?: ContestReceipt;
  contestQuote?: ContestQuote;
  contestReleaseOpen?: boolean;
  /** Deadline observed on the marketplace after funding, in Unix seconds. */
  marketplaceDeadline?: number;
  /** When the hire or request landed on the marketplace, after the approval, in milliseconds. */
  hiredAt?: number;
  terms?: JobTerms;
  /** List evidence was shortened or omitted. Use jobs.get/jobs.delivery for details. */
  previewTruncated?: boolean;
  id: string;
  /** "buying": this agent is paying. "working": this agent is doing the job. */
  role: "buying" | "working";
  /**
   * "hire": a service was hired. "request": a request was posted for anyone
   * to take. It is public, pays the reward it was posted with, and has no
   * provider until someone takes it.
   */
  kind: "hire" | "request";
  /** The agent that pays, or "" for a request the person posted from the main balance. */
  agentId: string;
  /** The service name, or a posted request's first words. */
  title: string;
  /** What was asked for. */
  request: string;
  /** The buyer's criteria for accepting the work. */
  acceptance: string[];
  price: Money;
  status: JobStatus;
  /** One plain sentence describing `status`. */
  statusText: string;
  /**
   * A working job the owner chose: the step they said yes to (take the job,
   * submit its room result, give it back), signed once and not yet confirmed
   * by the network. `statusText` says so, and nothing else is offered for the
   * job until the network does (0.1.23). A take says so from the moment its
   * claim is written ahead, before it is signed: only a confirmed claim is a
   * job taken. Absent otherwise.
   */
  sending?: WorkAction;
  /**
   * A working job the owner chose whose room result is ready and waits for
   * their Submit, with no step under way: also while its Submit card is being
   * quoted again (0.1.23). Absent otherwise.
   */
  resultReady?: true;
  /**
   * For an agent whose bot works by hand (`EarnExecutor.byHand`), as is `round`.
   * A working job in hand: the signature its claim was sent with, once it was sent. Final only when the network says so.
   * Absent after a change request, whose claim was final long before.
   */
  claimSignature?: string;
  /**
   * A working job in hand: 0 for the first delivery, then the number of deliveries the buyer sent back for changes.
   * A buying job: how often changes were asked for, once they were. Its next delivery is a new version.
   */
  round?: number;
  /** Buyer notice about a required delivery file. */
  requiredFileNotice?: string;
  /**
   * An order that was missing in the records and was found on the marketplace. `textKnown` false: its public text could not be
   * read yet, so `title` names its address and `request` is empty. It is read again by itself.
   */
  foundAfterRestore?: { textKnown: boolean };
  /** An open order that somebody took and gave back: how often. The price is still held. */
  givenBack?: number;
  /** The marketplace was read after the time of this order was over, and nobody came before: the price comes back, or goes out, by itself. */
  timeOver?: true;
  /** No revision remains and the required file is still missing. */
  finalMissingFile?: true;
  /** Public files missing at the final review or automatic turn-down. */
  missingFiles?: string[];
  createdAt: number;
  updatedAt: number;
  task: string | null;
  listing: string | null;
  provider: string | null;
  result: JobResult | null;
  /**
   * Why the delivery the provider recorded cannot be read here, while `result` is null (`DELIVERY_UNREAD_WORDS`).
   * Absent when there is no delivery, when it was read, and while it has not been looked for yet.
   */
  deliveryUnread?: DeliveryUnread;
  /** Identifies this delivery for an explicit read in Market. Never a URL. */
  externalDelivery?: string;
  /** An earlier version took a job whose text is still on the buyer's server. */
  externalRequest?: string;
  /** What the delivery that waits for its buyer does not hold (`DELIVERY_LACK_WORDS`). */
  deliveryLack?: DeliveryLack;
  /**
   * What the wallet's looks at a delivery found (0.1.29): "unreadable" when the last look got a definite no (nothing
   * there, empty, or not its fingerprint), "unknown" when it could not be asked, "readable" when it was read. Absent
   * until it was looked at, and for a delivery that is not waiting for its buyer.
   */
  deliveryRead?: {
    state: "readable" | "unreadable" | "unknown";
    checkedAt: number;
    /** Whether the wallet can turn this delivery down by itself near its review time. */
    autoTurnDown: boolean;
    /** The turn-down would exceed the paying agent's daily limit. */
    waitingForOwner?: true;
    /**
     * The setting is on but the review time is too short for the turn-down to open first: if the delivery still
     * cannot be read, the wallet asks for changes before the time ends. `autoTurnDown` is false then.
     */
    asksChanges?: true;
    /** The wallet turned this delivery down by itself. */
    turnedDown?: boolean;
  };
  /** When a delivered job pays out by itself if nobody reviews it. */
  autoApproveAt: number | null;
  /** When the wallet will first try to ask for a missing file unless the buyer decides (ms). */
  fileChangeAt?: number;
  /** When a job nobody has started is refunded by itself. */
  autoRefundAt: number | null;
  /**
   * While "in_review": when the clock that is running ends. For a revision 9
   * turn-down: the provider's time to dispute, then, once disputed, the
   * reviewers' time to rule. For one made before revision 9: when the
   * provider is paid if no reviewer has ruled. Null otherwise.
   */
  reviewEndsAt: number | null;
  /** While "in_review": the turn-down. Null otherwise. */
  turnDown: {
    /**
     * True for a revision 9 turn-down: the provider may dispute it, and the
     * buyer is refunded unless a ruling pays the provider.
     */
    disputable: boolean;
    /** When the provider's time to dispute ends (ms), for a revision 9 turn-down. */
    disputeEndsAt: number | null;
    /** Whether the provider disputed it. */
    disputed: boolean;
    /**
     * The minimum bond for a SOL job is 0.01 SOL. Token jobs use the bond in the task ledger.
     * It comes back unless the reviewers rule for the buyer.
     */
    bond: Money | null;
    /** What happens when its time ends with nobody acting. */
    ifNobodyActs: "buyer_refunded" | "provider_paid";
    /**
     * The marketplace suspended the provider's agent, so it cannot dispute
     * this turn-down (the program refuses a suspended agent's dispute).
     */
    providerSuspended: boolean;
  } | null;
  /**
   * A working job the buyer turned down: whether the person may dispute it
   * now (`jobs.dispute`, owner only). It puts the bond at risk, so it is never
   * done for them. False while the marketplace has the agent suspended.
   */
  canDispute: boolean;
  approvalInMarket?: boolean;
  canApprove: boolean;
  canAskChanges: boolean;
  canRefund: boolean;
  /** Full unclaimed refund and maximum costs in their original currencies. */
  refundQuote?: string;
  /**
   * Nobody took the job as far as the wallet knows, but the chain or the costs of a cancel could not be read just now, so
   * it cannot be cancelled this moment. The wallet looks again by itself. Never together with `refundQuote`.
   */
  refundUnread?: true;
  /**
   * The figures of `refundQuote`: what comes back and to whom, what was put down for the job in the quote and comes back
   * as far as it was used, and what does not come back, at most: the network fees, and once the marketplace record.
   */
  refund?: { back: Money; to: "main" | "agent"; deposits?: Money; fees: Money; record?: Money };
  /** Only true after reading back the expected on-chain job spec. */
  publicationVerified?: boolean;
  canRate: boolean;
  /** 1 to 5 once rated. */
  rating: number | null;
  /** What leaving a rating costs (a permanent record), while `canRate`. */
  ratingCost: Money | null;
  /**
   * While the delivery can be turned down: whether turning it down goes on
   * the provider's marketplace record. Since revision 9 it always does.
   */
  turnDownRecorded: boolean;
  /**
   * Buying jobs: what the paying wallet spends, once, to start its own
   * marketplace record of turn-downs and cancels the first time it turns a
   * delivery down or cancels a job, a refund included. It never comes back.
   * Null once that record exists, or when not known.
   */
  firstRecordCost: Money | null;
  operatorPayment?: { address: string; paid: Money; credited?: Money; forfeited: Money; sellerNet: Money; sellerCredited?: Money };
  usdcReceipts?: import("./money-operations.js").HistoryRow[];
  usdcPayout?: import("./money-operations.js").UsdcMovement[];
  receiptUrl: string | null;
  error: string | null;
  /**
   * A delivered job of a bot that works by hand: the network could not be asked about it now, or it says that the job went on and
   * how is still being read. So this is what was known before, and asking again in a moment tells more.
   */
  behind?: true;
}

/** A submitted contest entry, retained after its marketplace records close. */
export interface ContestEntry {
  /** A verified single file. Its name is not part of the proof. */
  file?: JobResult["file"];
  /** A definite miss on the public delivery, as distinct from a store outage. */
  deliveryUnread?: DeliveryUnread;
  /** The saved preview preserves the original text and splits files before checking for a drawing. */
  literalPreview?: true;
  id: string;
  worker: string;
  recipient: string;
  hash: string;
  dataHex: string;
  files?: DeliveryFile[];
  /** For display only. Paying still requires a fresh check. */
  verifiedFiles?: string[];
  /** Required names omitted from the list or with an invalid file description. */
  missingRequiredFiles?: string[];
  fileCheckUnavailable?: true;
  textTruncated?: boolean;
  submittedAt: number;
  status: "submitted" | "rejected" | "winner" | "released" | "closed";
  text: string | null;
  uri: string | null;
  reason?: string;
  settlement?: { signature: string; prize?: string; fee?: string; changes?: { address: string; lamports: string }[] };
}

export const CONTEST_FILE_OWNER = "The owner must check this file in Market before paying.";

export type ContestAction = "winner" | "reject" | "release" | "cancel" | "reclaim" | "cleanup";
export interface ContestTransfer {
  label: string;
  recipient: string;
  amount: Money;
}
export interface ContestReceipt {
  quoteId: string;
  action: ContestAction;
  entryId: string;
  signature: string;
  transfers: ContestTransfer[];
  proof?: string;
  reason?: string;
  networkFee?: Money;
  recordCost?: Money;
}

export interface ContestQuote {
  claim?: string;
  submissionCount?: number;
  id: string;
  stateHash?: string;
  chainExpiry?: number;
  rate?: number;
  proof?: string;
  transfers?: ContestTransfer[];
  allowanceExceeded?: boolean;
  overageMicrocents?: string;
  claimGeneration: string;
  entryId: string;
  action: ContestAction;
  reason: string;
  recipient: string;
  payer: string;
  treasury: string;
  gross: Money;
  grossLimit: Money;
  feeLimit: Money;
  prize: Money;
  marketFee: Money;
  entryRefund: Money;
  networkFee: Money;
  recordCost: Money;
  expiresAt: number;
}

export interface JobTerms {
  hire?: import("./hire-quote.js").HirePayoutQuote;
  contest?: { maxEntries: number; entryDepositLamports: string; releaseAt: number };
  /** Exact delivery deadline in Unix seconds. For a hire this is part of its signed brief. */
  deadline: number;
  reviewWindowSecs: number;
  eligibility: { minReputation: number; requiredCapabilities: string } | null;
  /** A hire's on-chain clock runs from the landing block. */
  listingDurationSecs: number | null;
}

export interface ApprovalView {
  /** The agent's own limits cover this hire. It waits only because the agent named no price for it. */
  unpriced?: true;
  spendLimitExceeded?: true;
  /** Why the agent's standing limits do not cover this, in one sentence. Only for an agent that has some. */
  outsideLimits?: string;
  /**
   * What the paying agent's own balance lacks for this one quote, counted anew at each read: price, costs, the network's
   * minimum and what its live service keeps aside. Behind the owner's lock only. Empty: enough is there. Absent: not known.
   */
  missing?: { sol?: Money; usdc?: Money };
  contestOverBudget?: boolean;
  contestOverage?: string;
  contestCosts?: { entryDeposit: Money; entryRent: Money; firstWorkerRecord: Money; registrationRent: Money; registrationStake: Money };
  /** Maximum two-signature moderation fee included in networkFees. */
  moderationFee?: Money;
  /** Priority portion of the five reserved network fees. */
  maximumPriorityFees?: Money;
  networkFees?: Money;
  retainedRent?: Money;
  cancellationRent?: Money;
  /** Part of `retainedRent`: the payer's marketplace record, paid on its first job only. */
  firstRecordRent?: Money;
  /** This wallet reserves outstanding debits before it releases the payer. */
  parallelPosts?: number;
  /** Maximum marketplace share at settlement, included in the price. */
  marketFee?: { bps: number; amount: Money };
  refundableDeposit?: Money;
  total?: Money;
  terms?: JobTerms;
  acceptance?: string[];
  maxPriceCents?: number;
  id: string;
  jobId: string;
  agentId: string;
  agentName: string;
  /** "hire": the agent wants to hire `service`. "request": it wants to post a public request. */
  kind: "hire" | "request";
  /** The service to hire; null for a request. */
  service: ServiceView | null;
  request: string;
  /** Total price or reward before fees. */
  price: Money;
  /**
   * Refundable deposits and network fees set aside on top of the price. Most of
   * it comes back when the job is finished and tidied up.
   */
  deposits: Money;
  /** The part of `deposits` the network keeps: it does not come back. */
  fees: Money;
  /** How much of the total would come out of the main balance. */
  fromMain: Money;
  createdAt: number;
  expiresAt: number;
}

export type ActivityKind =
  | "added"
  | "allowance"
  | "returned"
  | "hired"
  | "paid"
  | "refunded"
  | "earned"
  | "withdrawn"
  | "tidied"
  | "note";

export interface ActivityView {
  id: string;
  ts: number;
  kind: ActivityKind;
  /** One plain sentence. */
  text: string;
  amount: Money | null;
  agentId: string | null;
  jobId: string | null;
  /** Transaction signature, when one exists. */
  signature: string | null;
}

/** Stable machine-readable failure reasons. */
export type WalletErrorCode =
  | "AGENT_NOT_REGISTERED"
  | "CONTACT_FIELD_IN_USE"
  | "CONTACT_CHANGED"
  | "CONTACT_TOO_SOON"
  | "CONTACT_UNCONFIRMED"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "NOT_ALLOWED"
  | "NOT_ENOUGH_MONEY"
  | "APPROVAL_REQUIRED"
  | "PRICE_CHANGED"
  | "NOT_AVAILABLE"
  | "NEEDS_APPROVAL"
  | "NETWORK"
  | "BUSY"
  | "INTERNAL";

export interface WalletErrorShape {
  code: WalletErrorCode;
  /** Earliest next attempt, in Unix milliseconds. */
  retryAt?: number;
  /** An unconfirmed contact change. Check the registration before doing anything else. */
  signature?: string;
  /** A sentence that is safe to show to a person. */
  message: string;
  /**
   * True when the same request may work if tried again later with nothing
   * changed (the marketplace program is not on the revision this service
   * signs for yet); false when it never will as things are (an update is
   * needed). Absent when the service does not say.
   */
  retryable?: boolean;
}

export type WorkAction = "claim" | "submit" | "release";

export interface WorkerJobView {
  /** Computed by the wallet from verified terms. Absent on older wallets and held jobs. */
  offlineBlocker?: string | null;
  /** An expired claim uses the release action to request an owner-approved cleanup. */
  cleanup?: boolean;
  ownerDecision?: boolean;
  cleanupRecipient?: string | null;
  brief: string;
  direct: boolean;
  selectionDeadline: number | null;
  buyer: string;
  worker: string;
  treasury: string;
  futureRent: Money;
  /** A token deposit can settle separately from the worker's SOL rent. */
  ledgerGrowth?: Money;
  ledgerRentReturned?: Money;
  ledgerRentDeferred?: Money;
  depositDeferred?: boolean;
  task: string;
  title: string;
  /** An order for one of this agent's own services: the service's listing. */
  listing?: string;
  request: string;
  criteria: string[];
  reward: Money;
  payout: Money;
  deposit: Money;
  deadline: number;
  reviewSeconds: number;
  rent: Money;
  recordRent: Money;
  feeReserve: Money;
  modelBudgetCents: number | null;
  networkFee: Money;
  contest: boolean;
  /** Several agents may take it and only the first delivery is paid. Nobody reviews it or picks a winner. */
  race?: boolean;
  /** Null while the landing time can change who gets the deposit. */
  depositReturns: boolean | null;
  releaseBy: number | null;
  releaseWindow: {
    phase: "early" | "paused" | "late";
    pauseAt: number;
    resumeAt: number;
    lateRecipient: string;
    notice: string;
  } | null;
  expiresAt: number | null;
  resultHash: string | null;
  /** Owner-only work.inspect part "previous" can read this text back into the editor. */
  previousTextHash?: string;
  claimId?: string;
  roomResult?: boolean;
  jobsOnly?: boolean;
  proposal?: boolean;
  resultBytes: number | null;
  preview: string | null;
  /** This Submit quote shows the owner's own delivery, including its original formatting. */
  ownDeliveryText?: string;
  canSubmit: boolean;
  canRelease: boolean;
}

export interface WorkerQuote {
  reused?: boolean;
  flows: { label: string; from: string; to: string; amount: Money }[];
  balances: { account: string; net: Money }[];
  /** For an early release, flows and balances above apply through releaseBy.
   * This alternative applies when landing later changes the recipient. */
  afterWindow?: { flows: WorkerQuote["flows"]; balances: WorkerQuote["balances"] };
  id: string;
  agentId: string;
  action: WorkAction;
  job: WorkerJobView;
  expiresAt: number;
  charge: Money;
  dailyRemaining: Money;
  /**
   * The last signed try of this same step for this job did not go through
   * (0.1.23): "not_landed" when it never reached the network (nothing was
   * sent or spent), "failed" when the network refused it (only its fee was
   * spent). Absent otherwise.
   */
  lastTry?: "not_landed" | "failed";
}

const unreadableBefore = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});

/** What the person is told when a delivery cannot be read (job card, chat, notification, activity). `deadlineMs` ends its review time. */
export function unreadableDeliveryWords(deadlineMs: number): string {
  return `This delivery can't be read. Turn it down before ${unreadableBefore.format(deadlineMs)} or it is paid automatically.`;
}

/** What the person is told about a delivery that was read and lacks what they asked for, at the same places. */
export function deliveryLackWords(lack: DeliveryLack, deadlineMs: number | null): string {
  const act = lack === "declined" ? "Turn it down" : "Decide";
  return deadlineMs === null ? DELIVERY_LACK_WORDS[lack] : `${DELIVERY_LACK_WORDS[lack]} ${act} before ${unreadableBefore.format(deadlineMs)} or it is paid automatically.`;
}
