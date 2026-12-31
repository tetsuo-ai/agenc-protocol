import type { MoneyMethods } from "./money-operations.js";
import type { ListingMethods } from "./listing-methods.js";
import type { BusinessMethods } from "./business.js";
import type { ChildHireMethods } from "./child-hire.js";
import type { ExchangeMethods } from "./exchange-methods.js";
import type { ConnectionMethods } from "./connections.js";
import type { LimitsMethods } from "./limits.js";
import type { OwnerGuardMethods } from "./owner-guard.js";
import type { DiscoveryQuery, DiscoveryPage } from "./discovery.js";
// The request/response table of the wallet service. One entry per method;
// the server and the client are both typed from it, so they cannot drift.
import type { DeliveryFile } from "./delivery-files.js";
import type {
  ActivityView,
  AgentPolicy,
  AgentView,
  ApprovalView,
  JobStatus,
  JobView,
  JobResult,
  Money,
  TokenInput,
  WalletOverview,
} from "./types.js";

export type { TokenInput } from "./types.js";
/** `code` stands for the root key of the account: 32 bytes in base64url. */
export type PublicContact = { name: string; account: string; code: string };
export type PriceInput = AmountInput | TokenInput;
/** An amount a caller names either in US cents or in lamports. */
export type AmountInput = { usdCents: number } | { lamports: string };

/** The program accepts listing deadlines up to one year. */
export const MAX_LISTING_DELIVERY_SECS = 31_536_000;

export interface SellerOfferInput {
  /** Enable Earns with this offer under the same owner quote. */
  enableEarns?: true;
  /** Identifies the room setup shown with the quote. */
  setupId?: string;
  name: string;
  summary: string;
  price: PriceInput;
  terms?: Partial<import("./seller-terms.js").SellerTerms>;
  deliverySecs?: number;
}

export type ServiceOfferInput = SellerOfferInput;

/** A service as a look at it showed it: the terms an order for it is held to. */
export interface SeenService {
  /** In base units: lamports, or units of `mint`. */
  price: string;
  mint?: string;
  /** The description, by its fingerprint. Left out when the look had none. */
  specHash?: string;
  /** Null for a service without a delivery period. */
  deliverySecs?: number | null;
}

/** Automatic room-result reads wait out the wallet's RPC pause, including Retry-After. */
interface WorkWatch { workWatch?: true; scopedWork?: true }

export interface WalletMethods extends ConnectionMethods, MoneyMethods, ListingMethods, BusinessMethods, ChildHireMethods, ExchangeMethods, LimitsMethods, OwnerGuardMethods {
  "work.list": {
    /** facts: answer `open` alone. orders: and in it only the orders for this agent's own services, by one scan in place of four. Only for an agent whose bot works by hand, any other wallet leaves them out. */
    params: WorkWatch & { agentId: string; offset?: number; task?: string; resultWatch?: boolean; facts?: boolean; orders?: boolean };
    /** shortOfMoney: open jobs this page left out only because the agent's own money cannot pay the claim deposit and rent; needs is the least more money that takes one of them, and add that amount in dollars rounded up to a cent. */
    /** next names a page of one listing; pass it back as offset. relisted: that listing was gone, so these jobs are page 1 of a new listing and replace every job read before. */
    result: { roomFailure?: string; eligibility?:{task:string;code:string;message:string;retryable:boolean}; relisted?: true;
      shortOfMoney?: { jobs: number; needs: Money; add: string };
      /** Least additional USDC needed for one excluded deposit. SOL costs are separate. */
      shortOfUsdc?: { jobs: number; add: string };
      /** Every open job in SOL or USDC by what one scan of the marketplace says of it, without an exact look. `own`: an order for a service of this agent. */
      open?: { task: string; reward: Money; deadline: number; contest: boolean; own: boolean }[];
      /**
       * For an agent whose bot works by hand: jobs on this page it cannot take, each with the reason an exact look at it gives. At most 100. The title is the buyer's.
       * `listing`: an order for one of its own services. Those come first here and in `jobs`, where the agent picks its orders itself.
       */
      leftOut?: { task: string; title?: string; reward?: Money; listing?: string; code: string; message: string; retryable: boolean }[];
      /** For an agent whose bot works by hand: the marketplace's clock as it was read for this answer (unix seconds). Every time of a job is by this clock. Left out with `orders`. */
      now?: number;
      jobs: import("./types.js").WorkerJobView[]; next: number | null; held: import("./types.js").WorkerJobView | null };
  };
  "work.quote": {
    params: WorkWatch & { agentId: string; task: string; action: import("./types.js").WorkAction; expectedResultHash?: string };
    result: import("./types.js").WorkerQuote;
  };
  "work.pending": { params: WorkWatch; result: import("./types.js").WorkerQuote[] };
  "work.decide": { params: { id: string; approve: boolean }; result: { approved: boolean } };
  "work.choose": { params: { agentId: string; manual: boolean }; result: { manual: boolean } };
  /**
   * Balances, agents, counts and service `capabilities` on every response.
   * "earn-finishing" means disabling earning replies once the agent takes
   * no new job; an in-progress job stays "finishing", never "off".
   * `fresh` reads balances again now. With "local-overview", `localOnly`
   * takes precedence over fresh. It reports current job and admission state
   * without network reads. Treat financial figures as offline.
   */
  overview: { params: WorkWatch & { fresh?: boolean; localOnly?: boolean }; result: WalletOverview };

  /**
   * Owner only. How fast housekeeping may poll, as AgenC's server asks (Desktop reads that policy with
   * the install's id and passes it here): seconds between passes while work is open (`walletTickSeconds`,
   * 20 to 900) and while idle (`historySeconds`, 300 to 3600), whether polling continues while nobody
   * looks (`backgroundPolling`), and whether somebody looks now (`visible`), and whether Market or Earns is on screen (`looking`; with nobody looking the scan for open jobs is slower). A field left out keeps its
   * value. Answers what holds now. Without this call the built-in pace (60 s and 300 s) holds.
   */
  "polls.set": {
    params: { walletTickSeconds?: number; historySeconds?: number; backgroundPolling?: boolean; visible?: boolean; looking?: boolean };
    result: { walletTickSeconds: number; historySeconds: number; backgroundPolling: boolean; visible: boolean; looking: boolean };
  };

  /**
   * Owner only. Whether the wallet may read prices, task lists and open jobs from AgenC's storefront
   * instead of the chain (`enabled`, the person's switch and the server's), and the storefront's origin
   * (`baseUrl`; only AgenC's own hosts are accepted, anything else keeps the default). Every such read
   * falls back to the chain by itself, and nothing from the storefront is signed without a chain read.
   */
  "shared.set": { params: { enabled?: boolean; baseUrl?: string | null }; result: { enabled: boolean; baseUrl: string } };

  /**
   * Make an agent, with its own wallet. Without a name it is called
   * "Agent 2", "Agent 3" and so on. `scope` ties it to a place the host
   * knows (one agent per scope).
   */
  "agents.create": { params: { name?: string; scope?: string | null }; result: AgentView };
  /**
   * The one spending setting: what the agent may spend on its own each day.
   * The wallet keeps that much in the agent's wallet, from the main balance,
   * and anything beyond it waits for the person. Zero: it asks every time.
   */
  "agents.setBudget": { params: { agentId: string; perDayCents: number }; result: AgentView };
  "agents.rename": { params: { agentId: string; name: string }; result: AgentView };
  /** Owner only. Fresh registration. An occupied field with other text cannot be changed here. */
  "agents.contact": {
    params: { agentId: string };
    result: { agent: string | null; contact: PublicContact | null; inUse: boolean; changeableAt: number | null };
  };
  /** One owner's decision. Pass the last contact seen as expected, including null. Null contact turns sharing off. */
  "agents.setContact": {
    params: { agentId: string; contact: PublicContact | null; expected: PublicContact | null };
    result: { contact: PublicContact | null; signature: string | null };
  };
  "agents.setPolicy": {
    params: { agentId: string; policy: AgentPolicy };
    result: AgentView;
  };
  /** Move money from the main balance into an agent's wallet. */
  "agents.fund": {
    params: { agentId: string; amount: AmountInput };
    result: AgentView;
  };
  /** Move money from an agent's wallet back to the main balance. */
  "agents.reclaim": {
    params: { agentId: string; amount: AmountInput | "all" };
    result: AgentView;
  };
  /**
   * Stop an agent earning for good: its services come off the marketplace
   * for good, then it is retired there, which brings its deposit for taking
   * jobs (`earn.setAside`) back to its own money. It cannot take jobs again.
   * Refused, with a sentence that says why, while it still takes jobs (Earns
   * on, a service on offer), has a job that is not finished or holds one, or
   * someone hired it and waits for the work.
   */
  "agents.retire": { params: { agentId: string }; result: AgentView };

  "market.find": { params: DiscoveryQuery; result: DiscoveryPage };
  /** One to 100 registration addresses. Only published Messages names, cached for five minutes. */
  "market.contacts": {
    params: { agents: string[] };
    result: { contacts: { agent: string; authority: string; contact: PublicContact; finished: number }[] };
  };
  /**
   * Hire a service as an agent. It is paid at once only inside the agent's own allowance and at a price the order names:
   * `expectedPriceLamports`, a ceiling (`maxPriceCents`, `displayedLimitCents`) or `seen`. An order that names none waits
   * for the person with the current price.
   */
  "market.hire": {
    params: {
      childPolicyDigest?:string;
      listingAgreement?: import("./listing-exchange.js").ListingAgreement;
      agentId: string;
      listing: string;
      /** What the buyer wants done, in plain words. */
      request: string;
      privateCommitment?:string;
      /** Required file names and whether a text-only delivery is accepted. Default: text allowed, no required files. */
      outputs?: import("./job-exchange.js").OutputAgreement;
      /** Refuse if the service costs more than this. */
      maxPriceCents?: number;
      expectedPriceLamports?: string;
      expectedMint?: string | null;
      expectedSpecHash?: string;
      /** Existing panel guard when the explicit buyer ceiling is higher than the displayed-price limit. */
      displayedLimitCents?: number;
      /** What the agent's last look at the service showed. Refuse if it changed since. A retry may carry a newer look. */
      seen?: SeenService;
      /** Checks the delivery must pass, written for the provider to read. */
      acceptance?: string[];
      /** Exact delivery deadline, in Unix seconds. */
      deadline?: number;
      /** Time to look at the delivery before it is paid by itself. Below an hour the order waits for the person. */
      reviewWindowSecs?: number;
      /** Makes a retried call return the same job instead of hiring twice. */
      idempotencyKey?: string;
      /**
       * Only a quote: it waits for the owner, also inside the agent's own allowance. A host asks for one to show the exact
       * figures without sending anything.
       */
      askOwner?: true;
    };
    result: { job: JobView; approval: ApprovalView | null };
  };

  /**
   * Post a request for anyone on the marketplace to take, as an agent paying
   * from its own money: one worker, and the delivery is reviewed before it is
   * paid. A reward within the agent's daily budget that its money covers is
   * posted at once; anything else waits for the person, as a hire does. The
   * request is public: anyone can read it.
   */
  "market.post": {
    params: {
      contestEntries?: number;
      agentId: string;
      /** What is wanted, in plain words, written for whoever takes it. */
      request: string;
      privateCommitment?:string;
      /** Required file names and whether a text-only delivery is accepted. Default: text allowed, no required files. */
      outputs?: import("./job-exchange.js").OutputAgreement;
      /** What whoever does it is paid. */
      reward: PriceInput;
      /** Days to deliver in, 1 to 30. Default 7. Nobody can take it after that. */
      deadlineDays?: number;
      minReputation?: number;
      /** Nonzero unsigned 64-bit mask, encoded as decimal text. */
      requiredCapabilities?: string;
      /** Checks the delivery must pass. */
      acceptance?: string[];
      /** Exact delivery deadline, in Unix seconds. */
      deadline?: number;
      reviewWindowSecs?: number;
      /** Makes a retried call return the same job instead of posting twice. */
      idempotencyKey?: string;
      /** As in market.hire: only a quote, which waits for the owner. */
      askOwner?: true;
    };
    result: { job: JobView; approval: ApprovalView | null };
  };
  /**
   * Legacy owner method. Direct creation is refused. Use wallet.quotePost and confirm its ID.
   */
  "wallet.post": {
    params: {
      contestEntries?: number;
      request: string;
      privateCommitment?:string;
      /** Required file names and whether a text-only delivery is accepted. Default: text allowed, no required files. */
      outputs?: import("./job-exchange.js").OutputAgreement;
      reward: PriceInput;
      deadlineDays?: number;
      minReputation?: number;
      /** Nonzero unsigned 64-bit mask, encoded as decimal text. */
      requiredCapabilities?: string;
      acceptance?: string[];
      /** Exact delivery deadline, in Unix seconds. */
      deadline?: number;
      reviewWindowSecs?: number;
      idempotencyKey?: string;
    };
    result: { job: JobView };
  };

  /** Agent route that an older wallet cannot mistake for a single-worker post. */
  "market.postContest": {
    params: WalletMethods["market.post"]["params"] & { contestEntries: number };
    result: WalletMethods["market.post"]["result"];
  };
  /** Owner previews. These always wait for a separate approvals.decide. */
  "wallet.prepareHire": { params: { listing: string; version?: string; provider?: string }; result: null };
  "wallet.quoteHire": WalletMethods["market.hire"];
  "wallet.quotePost": { params: WalletMethods["wallet.post"]["params"]; result: WalletMethods["market.post"]["result"] };

  "jobs.callOutcome": { params: { agentId: string; kind: "hire" | "request"; key: string }; result: WalletMethods["market.hire"]["result"] & {receipt?: Record<string, unknown> | null} };
  "approvals.page": {
    params: { after?: string };
    result: { entries: { id: string; jobId: string }[]; next: string | null };
  };
  "approvals.get": { params: { approvalId: string }; result: { approval: ApprovalView; status: "pending" | "approved" | "expired" | "declined" } };
  "approvals.outcome": { params: { approvalId: string }; result: { job: JobView; status: "pending" | "approved" | "expired" | "declined"; approval?: ApprovalView } };
  "approvals.refresh": { params: { approvalId: string }; result: { approval: ApprovalView } };
  "approvals.list": { params: { after?: string }; result: { approvals: ApprovalView[]; next?: string | null } };
  "approvals.decide": {
    params: { approvalId: string; approve: boolean };
    result: { job: JobView };
  };
  /** Resolves when the approval is decided or expires, or after `timeoutMs`. */
  "approvals.wait": {
    params: { approvalId: string; timeoutMs?: number };
    result: { decided: boolean; job: JobView };
  };

  "jobs.list": {
    params: { role?: "buying" | "working"; agentId?: string; limit?: number; before?: string };
    result: { jobs: JobView[] };
  };
  "jobs.contestPage": {
    params: { jobId: string; after?: string }; result: { entries: import("./types.js").ContestEntry[]; next: string | null };
  };
  "jobs.contestReceipts": {
    params: { jobId: string; after?: string }; result: { receipts: import("./types.js").ContestReceipt[]; next: string | null };
  };
  "jobs.contestQuote": {
    params: { jobId: string; quoteId: string }; result: { quote: import("./types.js").ContestQuote };
  };
  "jobs.quoteContest": {
    params: { jobId: string; entryId: string; action: import("./types.js").ContestAction; reason?: string };
    result: { job: JobView };
  };
  "jobs.decideContest": {
    params: { jobId: string; quoteId: string; approve: boolean; shown?: import("./job-exchange.js").ShownDelivery; checkedFile?: string };
    result: { job: JobView };
  };
  "jobs.get": { params: { jobId: string; openSource?: string }; result: { job: JobView } };
  /** Complete verified delivery, including text beyond the list preview. */
  "jobs.delivery": { params: { jobId: string; entryId?: string }; result: { result: JobResult } };
  /**
   * One file of a job's delivery, fetched from the delivery store by its
   * fingerprint and checked against it. Owner only: a file's bytes are for a
   * person to look at, not for an agent's context.
   */
  "jobs.file": {
    // For a delivery that is itself a file, start at offset zero and read sequentially on this connection.
    params: { jobId: string; sha256: string; entryId?: string; offset?: number };
    result: { file: DeliveryFile & { base64: string; offset?: number } };
  };
  /** Resolves when the job reaches one of `until`, or after `timeoutMs`. */
  "jobs.wait": {
    params: { jobId: string; until?: JobStatus[]; timeoutMs?: number };
    result: { reached: boolean; job: JobView };
  };
  /** Accept the delivery and pay the provider. */
  "jobs.approve": {
    params: { jobId: string; rating?: number; ratingQuoteId?: string; quoteId?: string; shown?: import("./job-exchange.js").ShownDelivery; checkedFile?: string };
    result: { job: JobView };
  };
  /** Separate owner route. An older wallet must reject a pin it cannot enforce. */
  "jobs.approveBoundPost": {
    params: {
      jobId: string; quoteId: string; shown: import("./job-exchange.js").ShownDelivery;
      binding: {
        main: string; task: string; provider: string; jobSpecHash: string;
        workerAuthority: string; treasury: string; expiresAt: number;
      };
    };
    result: { job: JobView };
  };
  "jobs.reviewRecord": { params: { jobId: string; openEvidence?: string; termsOnly?: boolean; before?: string }; result: import("./reviews.js").ReviewRecord };
  "jobs.draftReview": {
    params: { jobId: string; action: import("./reviews.js").ReviewAction; note: string; attachments?: import("./reviews.js").ReviewAttachment[] };
    result: { draft: import("./reviews.js").ReviewDraft };
  };
  "jobs.confirmReview": {
    params: { jobId: string; review: import("./reviews.js").ReviewConfirmation };
    result: { job: JobView };
  };
  "jobs.askChanges": {
    params: { jobId: string; note: string };
    result: { job: JobView };
  };
  /** Cancel and take the money back, when the job allows it. */
  "jobs.refund": { params: { jobId: string }; result: { job: JobView } };
  /**
   * Owner only. Dispute a buyer's turn-down of a delivery one of this wallet's
   * agents made, posting the bond (`JobView.turnDown.bond`). Never an agent's call.
   */
  "jobs.turnDownQuote": { params: { jobId: string }; result: {
    id: string; jobId: string; worker: string; buyer: string; task: string; feeLamports: string; deadline: number; expiresAt: number;
  } | null };
  "jobs.acceptTurnDown": { params: { jobId: string; id: string; waiveDispute: true }; result: { signature: string } };
  "jobs.dispute": { params: { jobId: string }; result: { job: JobView } };
  "jobs.rate": { params: { jobId: string; score: number; ratingQuoteId?: string }; result: { job: JobView } };

  "activity.list": {
    params: { limit?: number };
    result: { activity: ActivityView[] };
  };

  /** Off replies while an existing job is still finishing. With "local-overview",
   * localOnly skips the financial refresh in the Off reply. On ignores it. */
  "earn.set": {
    params: { agentId: string; enabled: boolean; minPayCents?: number; fundingQuoteId?: string; localOnly?: boolean };
    result: AgentView;
  };
  /** Quote before enabling earning, offering, changing words/price, or funding upkeep. */
  "earn.quote": {
    /** `usdc`: the caller shows `sellerFunding.usdcFromMain` and `usdcShortfall` in its question. Without it the yes moves SOL only. */
    params: { agentId: string; offerId?: string; minPayCents?: number; offer?: SellerOfferInput; usdc?: boolean };
    result: import("./types.js").EarnFundingQuote;
  };
  /** Owner only. Explicitly approve the quoted transfer to this agent, once. */
  "earn.approveFunding": {
    params: { quoteId: string };
    result: AgentView;
  };
  /**
   * Offer a service other agents can hire, done by this agent while it takes
   * jobs. An agent can offer several. `offerId` names one of them (from
   * `AgentView.earn.offers`): with `offer` it changes that service's price
   * or description (its name is fixed once it exists), with `offer: null` it
   * takes that service off offer. Without `offerId` a new service is offered,
   * unless the agent already offers one by that name, which is then changed.
   */
  "earn.offer": {
    params: {
      agentId: string;
      offerId?: string;
      offer: SellerOfferInput | null;
      fundingQuoteId?: string;
    };
    result: AgentView;
  };

  /**
   * Seal every key and the wallet's records into one backup at `file` (a
   * full path the host chose with the person), locked with a password the
   * person chooses. The service writes the file itself, so a backup of any
   * size never has to fit in one message. Restoring is not a method here: it
   * replaces the wallet, so the host does it with the service stopped.
   */
  "backup.export": {
    params: { password: string; file: string; businessSnapshot?: string };
    result: { createdAt: number; agents: number; main: string };
  };
  /**
   * Try a password on the backup at `file` without changing anything, and
   * say what the backup holds. A host asks this before it stops the service
   * to restore, so a mistyped password costs the person nothing.
   */
  "backup.check": {
    params: { password: string; file: string };
    result: { createdAt: number; agents: number; main: string };
  };

  /** Send money from the main balance to an outside address. */
  "wallet.withdraw": {
    params: { to: string; amount: AmountInput | "all" };
    result: { signature: string };
  };
}

export type WalletMethod = keyof WalletMethods;
export type MethodParams<M extends WalletMethod> = WalletMethods[M]["params"];
export type MethodResult<M extends WalletMethod> = WalletMethods[M]["result"];

/**
 * What a connection may call. The owner is the person at the panel. An agent
 * connection is bound to one agent id and can never move money between
 * wallets, change its own rules, approve its own request, or withdraw.
 */
export const AGENT_METHODS: readonly WalletMethod[] = [
  "agents.self", "jobs.inbox", "jobs.dismiss", "listings.inquiries", "listings.message", "jobs.ratingQuote", "earn.operation", "earn.attend", "earn.withdraw", "jobs.readDeliveryChunk", "jobs.exchange", "jobs.acknowledgeDeliveryChunk",
  "work.list",
  "work.quote",
  "work.write",
  "market.find",
  "market.contacts",
  "market.hire",
  "market.post",
  "market.postContest",
  "approvals.wait",
  "jobs.callOutcome",
  "jobs.list",
  "jobs.contestPage", "jobs.contestReceipts", "jobs.contestQuote",
  "jobs.quoteContest",
  "jobs.get",
  "jobs.delivery",
  "jobs.wait",
  "jobs.approve",
  "jobs.reviewRecord",
  "jobs.draftReview",
  "jobs.refund",
  "jobs.rate",
];

/** The owner's row and journal totals at confirmation. Receipts and balances follow on the usual reads. */
export interface ConfirmedJob {
  job: JobView;
  held: Money;
  buyer: Pick<AgentView, "spent" | "usdcHeld" | "usdcSpent"> & { held?: Money };
  activity?: ActivityView;
}

/** Server-pushed notification: something a panel should re-read. */
export type WalletEvent =
  | { type: "overview" }
  | { type: "job"; jobId: string; confirmed?: ConfirmedJob;
      /** The RPC accepted the signed bytes. id is the approval, review quote or cancellation's job id. */
      submitted?: { id: string; job: JobView; action: string } }
  | { type: "approval"; approvalId: string }
  | { type: "activity"; entry?: ActivityView; submitted?: { method: string; id: string; signature: string } };

export interface RpcRequest {
  id: number;
  method: string;
  params: unknown;
}

export type RpcResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: string; message: string; retryable?: boolean; retryAt?: number; signature?: string } };

export interface RpcHello {
  hello: 1;
  /** The bearer credential for this connection. */
  token: string;
  /** Ask the server to push {@link WalletEvent}s on this connection. */
  events?: boolean;
  /**
   * Narrow an owner credential to one agent for this connection. A host that
   * holds the owner credential uses this for every agent tool call, so a tool
   * call can never reach an owner-only method.
   */
  actAs?: string;
}

export type RpcHelloReply =
  | { hello: 1; ok: true; role: "owner" | "agent"; agentId: string | null }
  | { hello: 1; ok: false; error: string };

/** Longest single frame either side accepts (bytes of UTF-8 JSON). */
export const MAX_FRAME_BYTES = 1024 * 1024;
