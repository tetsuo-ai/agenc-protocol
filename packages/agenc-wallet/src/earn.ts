import { workerMint } from "./worker-jobs.js";
import { taskMint, tokenLedger, USDC } from "./token.js";
import { endClaimPriority, withClaimPriority } from "./rpc-limit.js";
import { SharedScan, scanReaderFor, type HirePickup } from "./earn-scan.js";
import { allowsWirePriorityFee } from "./priority-fee.js";
import { hasDeliveryFiles } from "./work-inspection.js";
import { createHash } from "node:crypto";
import type { BriefTerms } from "@tetsuo-ai/agenc-worker";
// "Take jobs while idle": run the stock marketplace worker loop for an agent,
// signing with that agent's own wallet.
//
// The loop itself is `@tetsuo-ai/agenc-worker` unchanged: watch for jobs, check
// the job spec against the chain, take one at a time, run the host's executor
// on it, deliver. This file only supplies its dependencies (the agent's
// signer, the chain, where to publish deliveries) and keeps it running.
//
// What can go wrong is bounded twice: the agent's wallet holds only what the
// person gave it, and the executor is whatever the host configured (for the
// desktop app, AgenC Core in its OS sandbox in a throwaway folder).
import { fundingShortLogLine } from "./earn-log-lines.js";
import { agreedOutputProblem, deliveryFileProblem } from "./client/delivery-files.js";
import { indexClaimUsage, reserveServiceRun, serviceUsage, type ServiceUsage } from "./service-usage.js";
import { recordServiceBudget } from "./service-budget.js";
import { readServiceRehearsal } from "./service-rehearsal.js";
import { validServicePin, type SellerTerms } from "./client/seller-terms.js";
import { serviceEconomics } from "./service-economics.js";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Address, KeyPairSigner } from "@solana/kit";
import { findAgentPda, values, type AgentRegistration, type ProgramAccountsSource, type ServiceListing, type Task } from "@tetsuo-ai/marketplace-sdk";
import {
  requireClaimExecutor,
  acquireStateLock,
  AGENT_STATS_ACCOUNT_SIZE,
  checkSettlements,
  claimFundingRequirement,
  clearWorkerPause,
  DEFAULT_ENDPOINT,
  createPublicUriFetcher, LISTING_TEXT_BYTES,
  bytesToHex, findOwnRegistration,
  hexToBytes,
  reconcileOwnResult, chosenResult,
  loadState,
  saveState,
  pendingChosenSend,
  pendingOwnerClaim,
  readJobEvidence,
  readClaimAccountRentMinimums,
  readMinAgentStake,
  registrationFundingRequirement,
  resumeOpenClaim,
  takeOverForgottenClaims,
  rewardAfterShares,
  runUp,
  runExecutor,
  ExecutorError,
  runUpkeep,
  uploadDueIn,
  BUYER_FILES_MISSING,
  ROOM_NOT_READY,
  MISSING_PULL_REQUEST,
  WORK_DECLINED,
  OFFLINE_ROOM,
  SELLER_SETUP_FAILURE,
  ORDER_INPUT_MISSING,
  WORK_CUT_OFF,
  type ExecutorMode,
  type UpkeepMemory,
  type WorkerAgent,
  type WorkerDispatch,
  type WorkerContext,
  type WorkerLogEvent,
} from "@tetsuo-ai/agenc-worker";
import { admissionRounds, claimBudget, chainDeadline, CLAIM_LIMITS, monotonicMs, ExecutorBudgetError, ExecutorCapabilityError } from "@tetsuo-ai/agenc-worker";
import { admissionArgs, claimPaidModel, firstCallFits, privateProcessing, ranUnnamed, checkNamedProgram, commandGeneration, type PaidModel, type RoomSelection } from "./room-selection.js";
import { ATTENDED_LEAST_WORK_SECS } from "./attendance.js";
import { isNetworkTrouble, type Chain } from "./chain.js";
import type { EarnState } from "./client/types.js";
import { outputAgreementFromSpec } from "./client/job-exchange.js";
import { WalletError, describeError } from "./errors.js";
import { readAgent } from "./market.js";
import { pairedResult, prepareOutbox, pruneOutbox, publishingOutbox } from "./outbox.js";
import { AGENC_CONTENT_HOSTS, type MarketServices } from "./services.js";

/** The program the worker hands each job to. */
export interface EarnExecutor {
  /** Keep part of a new job’s original model allowance for its two revisions. */
  reserveRevisionBudget?: boolean;
  /** A named in-room model adapter. Paired scripted executors do not use this field. */
  connectedAgent?:string;
  /** The trusted host selected the isolated guest adapter for this argv. */
  isolatedJobRoom?: boolean;
  /** The host installed the Core job program and its delivery and exchange protocols. */
  jobRoom?: boolean;
  /**
   * The owner's bot does the work. It picks every job itself, also an order
   * for one of its services. A job it took is held, no program is started for
   * it and no model money is set aside: the bot hands in the result with
   * `work.write`. `argv` is never run.
   */
  byHand?: boolean;
  /**
   * Command and arguments; one element must be exactly "{prompt}". Wherever
   * these appear they are replaced:
   *
   * - "{agent}": the id of the agent doing the job, so a host can give each
   *   agent its own working folder.
   * - "{outbox}": the folder where the command leaves files to go with its
   *   delivery, each named by its sha-256 and listed at the end of the
   *   delivery text (see `client/delivery-files.ts`). Empty when this
   *   network cannot keep files: the delivery is then text only.
   * - "{files}": what a file's sha-256 is added to, to make its address in
   *   the delivery store. Empty with "{outbox}".
   * - "{pay}": this job's reward in whole US cents, rounded down. A missing
   *   or invalid rate stops the job before claiming or running the command.
   * - "{jobSeconds}": how long the command may work, by the chosen model's
   *   time (`LiveRoom.models`) or `timeoutMs`, without the delivery's part.
   */
  argv: string[];
  /**
   * "sandboxed": the command confines itself (the worker still gives it a
   * throwaway folder and a minimal environment). "safe": the built-in
   * tool-less Claude command. "unsafe": inherits the host environment.
   */
  mode: ExecutorMode;
  /** Environment variables the command is allowed to inherit. */
  envAllowlist: string[];
  /** Wall-clock limit for one job, where the host names no time for its model (`LiveRoom.models`). */
  timeoutMs: number;
  /** Host self-test, run without buyer data before every claim. Exit 0 means ready. */
  readiness?: { argv: string[]; timeoutMs?: number };
}

/** What a job has beyond its model's own time: starting the room, and the delivery. */
const DELIVERY_MS = 2 * 60_000;
/** The seconds the job's program may work: what is left of the job's time, without the delivery's. */
function workSeconds(timeoutMs: number, deadline?: number): number {
  const left = Math.min(timeoutMs, deadline === undefined ? Infinity : deadline - monotonicMs());
  return Math.max(1, Math.floor(Math.max(left - DELIVERY_MS, left / 2) / 1000));
}
/** The words the host uses too: the model's price or time cannot be read, and no other model takes its place. */
export const CHOOSE_MODEL_AGAIN = "Choose the model for paid jobs again.";
/** Agents whose claims are bound to one saved login, and that promise every later round before the first. */
const pricedAgent = (agent?: string): boolean => agent === "acp" || agent === "pi";
type ListingNeeds = {promptBytes?:number; requiredFiles?:readonly string[]; allowTextOnly?:boolean; privateInputs?:boolean; servicePin?:boolean; serviceDigest?:string; modelCapCents?:number; extraRoomFeatures?:boolean};
/** The room checks that passed in one availability pass, each with the least model money its room named. */
export type PassedChecks = Map<string, number>;
export interface JobAdmission {
  /** The spend ledger of the claim in hand. Its rounds keep the model the job was taken for. */
  ledger?: string;
  claimCounts?: () => {tokens:number; calls:number};
  source: "own" | "external";
  privateInputs: boolean;
  servicePin: boolean;
  serviceDigest?: string;
  verifiedPin?:NonNullable<SellerTerms["servicePin"]>;
  revision?: boolean;
  verifiedAgreement?: boolean;
  extraRoomFeatures?: boolean;
  reviewFiles: number;
  requiredFiles: readonly string[];
  allowTextOnly: boolean;
  fileTransport: boolean;
  promptBytes: number;
  firstRoundCents?: number;
  laterRoundCents?: readonly number[];
  loginThroughMs?: number;
  deadlineMs?: number;
  /** For a service on offer, before any order: its login has to be there. How long it has to last is asked for each order. */
  offering?: true;
}

/** Offline copy for one explicitly selected job. No network fallback or URL supplied by the caller.
 * The worker still verifies the canonical payload against the on-chain job record for every use. */
export function selectedJobReader(selection: WorkerContext["oneJob"], input: Uint8Array): NonNullable<WorkerContext["fetchUri"]> {
  if (!selection || !/^[a-f0-9]{64}$/.test(selection.specHash) ||
      !(input instanceof Uint8Array) || !input.length || input.length > 256 * 1024) {
    throw new Error("Invalid local job instructions.");
  }
  const exact = "https://hppmdbethfb8gze5.public.blob.vercel-storage.com/job-specs/" + selection.specHash + ".json";
  const bytes = Uint8Array.from(input);
  return async (uri, options) => {
    options?.signal?.throwIfAborted();
    if (uri !== exact) throw new Error("These instructions are for a different job.");
    return bytes.slice();
  };
}

/** The limit of a dedicated profile started without a selection: no job fits it. */
const NO_JOB: NonNullable<WorkerContext["oneJob"]> = Object.freeze({
  worker: "", task: "", buyer: "", specHash: "", generation: "", rewardLamports: "", expiresAt: 0,
});

export interface EarnOptions {
  /** Local launchers only. Never accepted through account or agent settings. */
  selectedJobEnvelope?: Uint8Array;
  /** Optional restriction for a dedicated one-job wallet, set only by its local launcher. */
  oneJob?: NonNullable<WorkerContext["oneJob"]>;
  /** Desktop sends the owner notification after its listener and wallet identity are ready. */
  waitForKeyDoor?: boolean;
  /**
   * For a computer that falls asleep: services are on offer, and their orders are taken, only while the host says that
   * somebody is here to do the work (`earn.attend`). See attendance.ts.
   */
  attended?: boolean;
  assertNewClaimsOpen?: (agentId: string) => void;
  beginPaidExecution?: (agent: string, recovering?: string) => () => void;
  /** Trusted capability and pricing checks for additional in-room model adapters. */
  connectedPublicJobs?:Readonly<Record<string,{sampleFile?:string; canDeliver:(name:string)=>boolean; firstTurnFits:(cents:number,promptBytes:number,calls?:number,later?:boolean)=>boolean}>>;
  liveRoomState?: () => RoomSelection;
  /** Host-owned exchange and supplier grant resolved independently for each seller. */
  roomWork?: (agentId: string) => WorkerContext["roomWork"];
  /** The host selected its isolated open-job room under the operator switch. */
  chosenRoomEnabled?: () => boolean;
  watchChosenRoom?: (revoke: () => void) => () => void;
  /** Null when this host cannot run jobs (earning is then unavailable). */
  executor: EarnExecutor | null;
  /** The host can make its preconfigured room available while this wallet is open. `held`: whether it still is for a job in hand. */
  defaultExecutorEnabled?: (held?: boolean) => boolean;
  defaultExecutorGeneration?: () => string;
  /**
   * A different way of running jobs for named agents, such as the one seller
   * the owner paired with a remote room. Every other agent keeps `executor`.
   */
  agentExecutors?: Readonly<Record<string, EarnExecutor>>;
  /**
   * Never take a job that pays more than this. A reward far above the going
   * rate is how a hostile job baits a worker; null disables the check.
   */
  maxRewardLamports?: bigint | null;
  pollIntervalMs?: number;
  maxIdlePollIntervalMs?: number;
  /**
   * Whether the person has Market or Earns on screen (the host's polling policy). The scan for open
   * jobs costs less while nobody looks, see earn-scan.ts. Absent: somebody does.
   */
  looking?: () => boolean;
  /** Only the watcher for new work waits for the daily allowance to reset. */
  discoveryHeld?: () => boolean;
  /** The storefront's index, used only to decide whether a sweep must read the chain. */
  sharedProbe?: () => import("./shared-reads.js").ScanProbe | undefined;
  scan?: Pick<import("./earn-scan.js").SharedScanOptions, "fullEveryMs" | "idleFullEveryMs" | "idleProbeGapMs" | "shareMs" | "onCall" | "now">;
  /** In-process equivalent of executor.readiness. Throw when the job room is unavailable. */
  runReviewRoom?: typeof runExecutor;
  checkExecutionReady?: (input: { agentId: string; signal?: AbortSignal; admission?: JobAdmission }) => Promise<void | (() => void)>;
  /** Endpoint recorded with the agent's registration. */
  endpoint?: string;
  /**
   * Take jobs only from this wallet's own addresses: its main balance and its
   * agents. For a host whose executor cannot yet keep a stranger's job away
   * from the person's files. Nothing a stranger wrote is then ever run: a job
   * counts as this wallet's own only when its own records know it, with the
   * very text the worker was given.
   */
  ownJobsOnly?: boolean;
  /** Job texts may come from AgenC's own hosts at an inner address, as `HostedServicesOptions.innerContentHosts` says. */
  innerContentHosts?: boolean;
  /**
   * How often the watch for jobs starts afresh while the agent offers a
   * service. The stock watcher reports a job once. A hire of the agent's own
   * service that could not be taken at that moment (its wallet was short
   * while another job's deposits were out, the network hiccuped) would never
   * be looked at again, and nobody else can take it. Default fifteen minutes.
   */
  serviceRefreshMs?: number;
  /** Attempts a failing job gets before it is given up (worker default 3). */
  maxJobAttempts?: number;
  /** Wait before the second attempt; later waits grow (worker default one minute). */
  retryDelayMs?: number;
  /** Jobs given up in a row before the agent takes no new one (worker default 3). */
  maxFailedJobsInARow?: number;
}

/** Why a job that names this wallet as its buyer is left alone in {@link EarnOptions.ownJobsOnly}. */
const NOT_OUR_JOB = "Market has no record of this job.";
/** Desktop knows this sentence, and names the model in it (`paysTooLittleLine`). */
const PAYS_TOO_LITTLE = "This job pays too little for the model chosen for paid jobs.";

export interface EarnAgent {
  /** A recovery-only lane may finish chosen work while the owner still has Earns on. */
  resumeChosen?: () => boolean;
  /** Orders for its own services wait to be picked too, and these are the ones waiting. */
  chooseHires?: () => boolean;
  waitingHires?: (worker: Address) => Promise<readonly { task: Address; listing: Address }[]>;
  /** Whether it registered before, as far as its own records and transactions say (`WorkerContext.registeredBefore`). */
  registeredBefore?: () => Promise<boolean>;
  registrationReads?: (candidate: Address, register: () => Promise<WorkerAgent>) => Promise<WorkerAgent>;
  chooseOpenJobs?: () => boolean;
  admitsListing?: (listing: Address, chosen: boolean) => boolean;
  capabilities?: bigint;
  currentCapabilities?: () => Promise<bigint>;
  specialistTerms?: (required: bigint) => Partial<SellerTerms> | undefined;
  agentId: string;
  signer: KeyPairSigner;
  /** Skip jobs that pay less than this. */
  minRewardLamports: bigint;
  /** Only individually approved service terms authorize an unattended token claim. */
  serviceDeposits?: () => ReadonlyMap<bigint,bigint>;
  /** Fresh dollars per SOL. Required before a job can be claimed or executed. */
  solUsd?: () => Promise<number | null>;
  lastSolUsd?: () => number | null;
  quoteLifetimeMs?: () => number;
  /** Leave the worker free for existing service hires while reopening listings. */
  reconcileBeforeOpenJobs?: boolean;
  /** Hires it owes, by task, with what each pays: taken whatever the floor. */
  owed?: ReadonlyMap<string, bigint>;
}

/** Why the worker gave a job up, as its ledger records it. */
export interface EarnFailure {
  /** "attempts": it kept failing. "expired": time ran out. "cancelled": the job ended first. */
  cause: "attempts" | "expired" | "cancelled" | "released";
  /** The worker's own words (a technical line, not for a person). */
  reason: string;
  attempts: number;
}

/** One job the agent took, as the worker's own ledger records it. */
export interface EarnedJob {
  mint?: string | undefined;
  task: string;
  rewardLamports: bigint;
  state: "working" | "delivered" | "paid" | "not_paid" | "failed";
  receiptPending?: boolean;
  earnedLamports: bigint | null;
  modelUsage?: ServiceUsage | null;
  at: number;
  resultHashHex: string | null;
  resultUri: string | null;
  request: string;
  acceptance: string[];
  terms?: BriefTerms;
  marketplaceDeadline?: number;
  createdAt: number;
  settlementSignature: string | null;
  /** What the job is called in its job spec: the buyer's words. */
  title: string | null;
  /** The listing a hire came from, or null for an open job. */
  listing: string | null;
  /** Set when the job was given up. */
  failure: EarnFailure | null;
  /**
   * A chosen job the worker stopped on (its program could not run it, or it
   * kept failing) and will not try again: its claim is still held and waits
   * for the owner to give it back (`ownerDecision`). Absent for any other job.
   */
  stopped?: { reason: string; attempts: number; revision: boolean };
  /**
   * A chosen job's step the owner said yes to, signed once and not yet
   * confirmed by the network (0.1.23): taking the job, submitting its room
   * result, giving it back or closing its expired claim. A take counts from
   * its claim written ahead, before it is signed. Nothing else is offered for
   * the job meanwhile. Absent for any other job.
   */
  sending?: "claim" | "submit" | "release" | "cleanup";
  /** A chosen job whose room result waits for the owner's Submit, with no step under way (0.1.23). */
  resultReady?: true;
  /** A job in hand: how often the buyer asked for changes, and in its first round the signature of its claim, once it was sent. */
  round?: number;
  claimSignature?: string;
}

export type EarnNotice =
  | { type: "state" }
  /** `found`: the journal did not know this job. It was found on the marketplace. */
  | { type: "job-changed"; task: string; submitted?: boolean; found?: boolean }
  | { type: "claim-ended"; task: string; reason: "released" | "expired" | "closed" }
  | { type: "paid"; task: string; mint?: string | undefined; earnedLamports: bigint; signature: string | null }
  | { type: "failed"; task: string; failure: EarnFailure }
  /** The changes a buyer asked for could not be made, so the delivery it holds is handed in again as it was. */
  | { type: "repeated"; task: string; reason: string }
  /** A chosen step's signed attempt did not land ("expired") or was refused on chain ("failed"), and was cleared (0.1.23). */
  | { type: "attempt-ended"; task: string; action: "claim" | "submit" | "release"; outcome: "expired" | "failed" };

const DEFAULT_MAX_REWARD_LAMPORTS = 1_000_000_000n;
/** Never advertise more than this worker can accept. */
export function maximumOfferPrice(options: EarnOptions): bigint {
  const configured = options.maxRewardLamports;
  return configured != null && configured < DEFAULT_MAX_REWARD_LAMPORTS
    ? configured : DEFAULT_MAX_REWARD_LAMPORTS;
}

/** A zero/empty budget is unsafe for hosts that interpret it as unlimited. */
export function jobPayCents(reward: bigint, rate: number | null, mint?:string): number {
  if (mint) {
    const cents = reward / 10_000n;
    if (mint !== USDC || cents < 1n || cents > BigInt(Number.MAX_SAFE_INTEGER))
      throw Object.assign(new Error("This currency or payment cannot fund the job."),{name:"ExecutorBudgetError"});
    return Number(cents);
  }
  const cents = rate === null ? NaN : Math.floor(Number(reward) * rate / 10_000_000);
  if (rate !== null && Number.isFinite(rate) && rate > 0 && cents === 0)
    throw Object.assign(new Error("The spending limit is below one cent."),{name:"ExecutorBudgetError"});
  if (rate === null || !Number.isFinite(rate) || rate <= 0 || !Number.isSafeInteger(cents) || cents <= 0) {
    throw new Error("A current dollar price is needed to set this job's spending limit.");
  }
  return cents;
}
/** Zero does not authorize any automatic token debit. Existing claims can
 * still be delivered or released after the listing has been paused. */
export function serviceMintLimits(agent: Pick<EarnAgent,"serviceDeposits">) {
  let maximum = 0n, debit = 0n;
  for (const [price,deposit] of agent.serviceDeposits?.() ?? []) {
    if (price > maximum) maximum = price;
    if (deposit > debit) debit = deposit;
  }
  return { mintCaps:{ [USDC]:{ minRewardAmount:"0", maxRewardAmount:String(maximum), maxSinglePaymentAmount:String(debit) } } };
}

// An absent mintCaps keeps the worker's SOL minimum in the server query.
// Retain a zero debit limit during recovery so an old claim can still exit.
export function scanMintLimits(
  limits: ReturnType<typeof serviceMintLimits>,
  unfinished: boolean,
  submissions: readonly { settled: boolean; rewardValue?: unknown }[] = [],
) {
  if (unfinished || limits.mintCaps[USDC]!.maxRewardAmount !== "0") return limits;
  // A submitted job may need auto-acceptance after the service is paused.
  return submissions.some(row => !row.settled && workerMint(row)) ? limits : {};
}

function chosenMintLimits(minimum = 1n) {
  const max = "18446744073709551615";
  return {mintCaps:{ [USDC]:{minRewardAmount:String(minimum),maxRewardAmount:max,maxSinglePaymentAmount:max} }};
}

const RESTART_DELAY_MS = 20_000;
/**
 * A refused or lost read passes within seconds. An agent that was looking for jobs until then counts as looking for this
 * long, and tries again soon: its services stay on offer, instead of going off and back on with a transaction each, and
 * no buyer is refused in between.
 */
const PASSING_TROUBLE_MS = 60_000;
const PASSING_RETRY_MS = 5_000;
// Moderation and SetTaskJobSpec follow the hire in separate transactions, usually within ten seconds or so.
const HIRE_PIN_RECHECKS_MS = [10_000, 20_000];
export const DEFAULT_SERVICE_REFRESH_MS = 15 * 60_000;
export const DEFAULT_EARN_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_EARN_IDLE_POLL_INTERVAL_MS = 5 * 60_000;

interface Running {
  fileTransport?: boolean;
  capabilityRevision?: number;
  hires?: Map<Address, bigint>;
  pickup?: { listingHashes: Set<string>; recheckAt?: number; rechecks?: number };
  wakeForHire?: () => void;
  dispatch?: WorkerDispatch | null;
  read?: WorkerDispatch | undefined;
  /** Steps and reads under way in this worker. A fresh look waits for them. */
  steps: number;
  recoveryOnly: boolean;
  discovering: boolean;
  /** When the network trouble began that keeps its worker from starting again. Not set while the worker runs. */
  troubleSince?: number | undefined;
  firstDiscovery: Promise<void>;
  finishStartup: () => void;
  awaitingListings: boolean;
  checkReady?: (signal?: AbortSignal, requirements?: JobAdmission, preview?: boolean, policyOnly?: boolean, passed?: PassedChecks) => Promise<() => void>;
  controller: AbortController;
  done: Promise<void>;
  state: EarnState;
  lastError: string | null;
  /** Set while the worker takes no new job after several failed in a row. */
  paused: string | null;
  /** What the room's check for the last job said to people when it did not pass, and until when it says so. */
  roomWait?: { said: string; until: number } | undefined;
  /** The last job it could not fund: what its wallet must hold to take it. Cleared once a job starts. */
  fundingShort?: { task: string; requiredLamports: bigint; at: number } | null;
}

export class KeyDoorUnavailable extends Error {
  constructor() { super("The job room could not reach Desktop."); }
}

export class EarnHost {
  readonly #doorAnnounced = new AbortController();
  #doorClosed = false;
  readonly #chain: Chain;
  readonly #services: MarketServices;
  readonly #options: EarnOptions;
  readonly #selectedReader?: WorkerContext["fetchUri"];
  readonly #dataDir: string;
  readonly #log: (line: string) => void;
  readonly #notify: (agentId: string, notice: EarnNotice) => void;
  readonly #serves: (agentId: string) => boolean;
  readonly #ownAddresses: () => Address[];
  readonly #keptRequest: (agentId: string, task: Address) => ReturnType<typeof readJobEvidence>;
  readonly #ownJobText: (task: Address) => string | null;
  readonly #privateProcessing: (agentId: string, task: Address) => Promise<string | null>;
  readonly #running = new Map<string, Running>();
  /** Agents whose owner hands in a delivery of their own: their room stops, and none starts until it is kept (0.1.37). */
  readonly #heldRooms = new Map<string, number>();
  /** Starts under way that have no worker yet, by agent. */
  readonly #starts = new Map<string, number>();
  readonly #manualBudget = new WeakMap<object, WorkerContext["modelBudgetForTask"]>();
  /** Every worker of this wallet writes its deliveries down here, see `WorkerContext.deliveredCounts`. */
  readonly #deliveredCounts = new Map<string, number>();
  /**
   * Aborted when the wallet closes. A job program in progress is then killed
   * at once (it would otherwise outlive the wallet, spending with nobody to
   * deliver its work) and runs again on the next start. Switching an agent's
   * earning off only stops it looking for work: a job in progress finishes.
   */
  readonly #shutdown = new AbortController();

  constructor(deps: {
    chain: Chain;
    services: MarketServices;
    options: EarnOptions;
    /** Folder that holds one worker ledger per agent. */
    dataDir: string;
    log: (line: string) => void;
    notify: (agentId: string, notice: EarnNotice) => void;
    /** Whether the agent has a service on offer right now. Default: never. */
    serves?: (agentId: string) => boolean;
    /** Every address of this wallet, for {@link EarnOptions.ownJobsOnly}. */
    ownAddresses?: () => Address[];
    keptRequest?: (agentId: string, task: Address) => ReturnType<typeof readJobEvidence>;
    /** The fingerprint of the text of a job this wallet posted, from its own records. Null for any other job. */
    ownJobText?: (task: Address) => string | null;
    /** The processing the buyer approved in this job's verified private inputs, or null. */
    privateProcessing?: (agentId: string, task: Address) => Promise<string | null>;
  }) {
    this.#chain = deps.chain;
    this.#services = deps.services;
    // A dedicated profile must never fall back to unrestricted pickup on
    // restart. Missing policy still permits recovery of existing work.
    const marker = path.join(deps.dataDir, ".selected-work-only");
    if (deps.options.selectedJobEnvelope !== undefined) {
      this.#selectedReader = selectedJobReader(deps.options.oneJob, deps.options.selectedJobEnvelope);
    }
    if (deps.options.oneJob) {
      mkdirSync(marker, { recursive: true, mode: 0o700 });
      if (!lstatSync(marker).isDirectory()) throw new Error("Invalid job restriction.");
      // A backup carries files, not empty folders. Without one the restored profile would take any job.
      writeFileSync(path.join(marker, "keep"), "", { mode: 0o600 });
      const parent = openSync(deps.dataDir, "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
      this.#options = { ...deps.options, oneJob: Object.freeze({ ...deps.options.oneJob }) };
    } else {
      let limited = true;
      try { lstatSync(marker); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        limited = false;
      }
      this.#options = limited ? { ...deps.options, oneJob: NO_JOB } : deps.options;
    }
    this.#dataDir = deps.dataDir;
    // A job that waits for its room is tried again every minute. Its line stands there once, until something else happens to the agent.
    const waiting = new Map<string, string>();
    this.#log = line => {
      const [, agent, notReady] = /^earn (\S+): (job room not ready: )?/.exec(line) ?? [];
      if (agent !== undefined && notReady !== undefined && waiting.get(agent) === line) return;
      if (agent !== undefined) waiting.set(agent, line);
      deps.log(line);
    };
    this.#notify = deps.notify;
    this.#serves = deps.serves ?? (() => false);
    this.#ownAddresses = deps.ownAddresses ?? (() => []);
    this.#keptRequest = deps.keptRequest ?? (() => undefined);
    this.#ownJobText = deps.ownJobText ?? (() => null);
    this.#privateProcessing = deps.privateProcessing ?? (async () => null);
  }

  #defaultExecutor(held = false): EarnExecutor | null {
    return this.#options.defaultExecutorEnabled?.(held) === false ? null : this.#options.executor;
  }

  /** Whether this host can run jobs at all. */
  get available(): boolean {
    return this.#defaultExecutor() !== null || Object.keys(this.#options.agentExecutors ?? {}).length > 0;
  }

  /** How this agent's jobs run: its own executor when the host named one, else the shared one. `held`: for a job in hand. */
  executorFor(agentId: string, held = false): EarnExecutor | null {
    const own = this.#options.agentExecutors;
    return own !== undefined && Object.hasOwn(own, agentId) ? own[agentId]! : this.#defaultExecutor(held);
  }

  /** `held`: for a job in hand, which the model chosen for the next one does not change. */
  generationFor(agentId: string, held = false): string {
    const executor = this.executorFor(agentId, held);
    const supplied = Object.hasOwn(this.#options.agentExecutors ?? {},agentId)
      ? "" : (held ? this.#options.liveRoomState?.().heldGeneration : undefined) ?? this.#options.defaultExecutorGeneration?.() ?? "";
    return JSON.stringify([supplied,executor && privateProcessing(executor.argv,agentId),executor && commandGeneration(executor.argv,executor.readiness?.argv)]);
  }

  connectedAgent(agentId: string): string | undefined {
    const named = this.#options.agentExecutors;
    if (named && Object.hasOwn(named,agentId)) return named[agentId]?.connectedAgent;
    if (this.#defaultExecutor()?.connectedAgent) return this.#defaultExecutor()!.connectedAgent;
    const selected = this.#options.liveRoomState?.().agent;
    return selected && selected !== "core" ? selected : undefined;
  }

  /** What a new job runs on now, or the claim in `ledger`. Undefined: nobody can say. */
  #paidModel(ledger?: string): PaidModel | undefined {
    const kept = ledger === undefined ? undefined : claimPaidModel(ledger);
    return kept === null ? undefined : kept ?? this.#options.liveRoomState?.().model;
  }

  /** How long this agent's jobs may take, their delivery included. */
  #jobTimeoutMs(agentId: string, executor: EarnExecutor, ledger?: string): number {
    const model = Object.hasOwn(this.#options.agentExecutors ?? {},agentId) ? undefined : this.#paidModel(ledger);
    return model === undefined ? executor.timeoutMs : model.jobMs + DELIVERY_MS;
  }

  #publicJobs(adapter:string, ledger?:string) {
    const adapters = this.#options.connectedPublicJobs;
    if (adapters && Object.hasOwn(adapters,adapter)) return adapters[adapter];
    const room = this.#options.liveRoomState?.(), { firstCall: price, leastCall } = this.#paidModel(ledger) ?? {}, unnamed = ledger !== undefined && ranUnnamed(ledger);
    if (room?.agent !== adapter || (!price && !unnamed) || (pricedAgent(adapter) && !room.identity)) return undefined;
    return {sampleFile:"answer.txt", canDeliver:(name:string)=>!pricedAgent(adapter) || !agreedOutputProblem(name),
      // A later round is done at the most effort that its money holds, so it only has to hold the least one.
      firstTurnFits:(cents:number, bytes:number, calls=1, later=false)=>unnamed ? cents > 0 : firstCallFits(later ? leastCall ?? price! : price!,cents,bytes,calls)};
  }

  /** False while the chosen model of a connected agent cannot be read: no price, no job. */
  knowsModel(agentId: string): boolean {
    const connected = this.connectedAgent(agentId);
    return connected === undefined || this.#publicJobs(connected) !== undefined;
  }

  listingFirstRound(agentId: string, cents?: number): number | undefined {
    return cents === undefined ? undefined : claimBudget(cents,this.executorFor(agentId)?.reserveRevisionBudget === true).remainingCents;
  }

  /** A published price must cover the selected effort first, and a priced
   * room's least effort on each reserved revision. Legacy metadata describes
   * only the first call, so its reader omits the output agreement. */
  minimumPublicBudget(agentId: string, bytes: number, work?: ListingNeeds): number {
    const adapter = this.connectedAgent(agentId);
    const policy = this.#publicJobs(adapter ?? "");
    const reserve = this.executorFor(agentId)?.reserveRevisionBudget === true;
    const calls = work?.requiredFiles?.length || work?.allowTextOnly === false ? 2 : 1;
    const fits = (total: number) => {
      const rounds = admissionRounds(total, reserve);
      return policy?.firstTurnFits(rounds.firstRoundCents, bytes, calls, false) === true &&
        (!work || !pricedAgent(adapter) || rounds.laterRoundCents.every(n => policy.firstTurnFits(n, bytes, calls, true)));
    };
    // At each multiple of five the initial round can shrink by a cent.
    // Search the monotone block starts, then include the preceding cents
    // only as far back as every amount still works.
    // The two-argument metadata check must reproduce older published terms.
    const step = reserve && work ? 5 : 1;
    let low = 1, high = Math.floor(999_999_999 / step);
    if (!fits(high * step)) throw new Error("This executor cannot price the first turn.");
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (fits(mid * step)) high = mid;
      else low = mid + 1;
    }
    let minimum = low * step;
    while (minimum > 1 && fits(minimum - 1)) minimum--;
    return minimum;
  }

  supportsService(agentId: string, needs: ListingNeeds, ledger?: string): boolean {
    const executor = this.executorFor(agentId, ledger !== undefined);
    if (needs.servicePin && ["job","peer-job"].includes(executor?.argv[2] ?? "") && (!this.#services.fileLinkPrefix || this.#running.get(agentId)?.fileTransport === false)) return false;
    const connected = this.connectedAgent(agentId);
    if (needs.servicePin && needs.privateInputs) return false;
    const builtIn = executor?.jobRoom === true && executor.isolatedJobRoom === true && executor.mode === "sandboxed";
    if (!connected && !builtIn &&
        (needs.privateInputs || needs.servicePin || needs.extraRoomFeatures || needs.requiredFiles?.length || needs.allowTextOnly === false)) return false;
    if (connected) {
      const policy = this.#publicJobs(connected, ledger);
      const calls = needs.requiredFiles?.length || needs.allowTextOnly === false ? 2 : 1;
      const rounds = needs.modelCapCents === undefined ? undefined :
        admissionRounds(needs.modelCapCents, executor?.reserveRevisionBudget === true);
      const fits = (cents:number, later:boolean) => policy?.firstTurnFits(cents,needs.promptBytes ?? 0,calls,later) === true;
      if (!policy || !executor?.isolatedJobRoom || executor.mode !== "sandboxed" || needs.privateInputs || needs.servicePin || needs.extraRoomFeatures || executor?.argv[2] === "peer-job" ||
          (needs.requiredFiles?.some(name=>!policy.canDeliver(name))) ||
          (needs.allowTextOnly === false && !needs.requiredFiles?.length &&
            (!policy.sampleFile || agreedOutputProblem(policy.sampleFile) || !policy.canDeliver(policy.sampleFile))) ||
          ((needs.requiredFiles?.length || needs.allowTextOnly === false) && (!this.#services.fileLinkPrefix || this.#running.get(agentId)?.fileTransport === false)) ||
          (rounds && (!fits(rounds.firstRoundCents,false) || (pricedAgent(connected) && rounds.laterRoundCents.some(cents=>!fits(cents,true)))))) return false;
    }
    return !!executor && (executor.argv[2] !== "peer-job" || (needs.servicePin && !needs.privateInputs) === true) && (!needs.privateInputs || this.supportsPrivateInputs(agentId));
  }

  /**
   * Whether this agent's verified isolated room can receive B's private file handoff.
   * A room that names its processing model must have one approved for private files:
   * without it every private job is refused, so the service must not promise them.
   */
  supportsPrivateInputs(agentId: string): boolean {
    const executor = this.#privateRoom(agentId);
    return executor !== null && privateProcessing(executor.argv,agentId) !== "unavailable";
  }

  /**
   * Whether the only thing keeping this agent's room from taking private files is the
   * missing approved model: every other part of {@link supportsPrivateInputs} holds.
   */
  missingPrivateModel(agentId: string): boolean {
    const executor = this.#privateRoom(agentId);
    return executor !== null && privateProcessing(executor.argv,agentId) === "unavailable";
  }

  /** The verified isolated room that could receive B's private file handoff, model aside. Work done by hand has none. */
  #privateRoom(agentId: string): EarnExecutor | null {
    const executor = this.executorFor(agentId);
    return executor?.jobRoom === true && executor.byHand !== true && executor.argv[2] !== "peer-job" && !this.connectedAgent(agentId) && executor?.isolatedJobRoom === true && executor.mode === "sandboxed" && !this.ownJobsOnly &&
      this.#options.roomWork?.(agentId) !== undefined ? executor : null;
  }

  /** Whether only jobs from this wallet's own addresses are taken. */
  get ownJobsOnly(): boolean {
    return this.#options.ownJobsOnly === true;
  }

  stateDir(agentId: string): string {
    return path.join(this.#dataDir, agentId);
  }

  /** A first contest uses the same registration as the worker and its retirement flow. */
  contestRegistrationId(agentId: string, proposedId: string, reserve = false): string {
    const dir = this.stateDir(agentId);
    const state = loadState(dir);
    if (state.agentIdHex !== null) return state.agentIdHex;
    if (reserve) saveState(dir, { ...state, agentIdHex: proposedId });
    return proposedId;
  }

  /** Before the first step of a bot that works by hand is quoted: a registration that its wallet has already, and the records do not know, costs nothing again. */
  async knowRegistration(agentId: string, authority: Address, registeredBefore: () => Promise<boolean>): Promise<void> {
    const dir = this.stateDir(agentId);
    // A loop that runs looks for it itself, and its journal is its own.
    const unknown = () => !this.#running.has(agentId) && loadState(dir).agentIdHex === null;
    if (!this.executorFor(agentId)?.byHand || !unknown()) return;
    // Without an answer nothing is quoted: a second registration would be paid for.
    const found = await findOwnRegistration(this.#chain.gpa, authority, registeredBefore).catch((error: unknown) => {
      throw new WalletError("NETWORK", "The marketplace could not be read. Try again in a moment.", { cause: error });
    });
    if (found !== null && unknown()) saveState(dir, { ...loadState(dir), agentIdHex: bytesToHex(found) });
  }

  capabilitiesChanged(agentId: string): void {
    const running = this.#running.get(agentId);
    if (running) running.capabilityRevision = (running.capabilityRevision ?? 0) + 1;
  }

  /** One pickup per new hire, even if a close and a hire left openJobs unchanged. */
  observeHires(agentId: string, listing: Address, account: Pick<ServiceListing, "openJobs" | "totalHires" | "specHash">): void {
    const entry = this.#running.get(agentId);
    if (!entry || !this.canTakeJobs(agentId)) return;
    const hires = entry.hires ??= new Map();
    if (account.totalHires <= (hires.get(listing) ?? 0n)) return;
    hires.set(listing, account.totalHires);
    if (account.openJobs === 0) return;
    const pickup = entry.pickup ??= { listingHashes: new Set<string>() };
    pickup.listingHashes.add(Buffer.from(account.specHash).toString("hex"));
    // A new hire takes precedence over a delayed look at an earlier hire.
    delete pickup.recheckAt;
    delete pickup.rechecks;
    entry.wakeForHire?.();
  }

  state(agentId: string): { state: EarnState; lastError: string | null } {
    const running = this.#running.get(agentId);
    return running === undefined
      ? { state: "off", lastError: null }
      : { state: running.state, lastError: running.lastError };
  }

  /** The job this agent could not fund, with what its wallet must hold to take it, or null. */
  fundingShort(agentId: string): { task: string; requiredLamports: bigint; at: number } | null {
    return this.#running.get(agentId)?.fundingShort ?? null;
  }

  /** Why this agent's next job waits, in the words of its room's check, while that check is the last one and its time is not over. */
  roomWait(agentId: string): string | null {
    const wait = this.#running.get(agentId)?.roomWait;
    return wait !== undefined && Date.now() < wait.until ? wait.said : null;
  }

  /** Whether one of these agents could not fund this task the last time it tried it. */
  cannotFund(agentIds: readonly string[], task: string): boolean {
    return agentIds.some((agentId) => this.#running.get(agentId)?.fundingShort?.task === task);
  }

  /** Whether one of these agents took the task, gave it up and gave its claim back. */
  gaveBack(agentIds: readonly string[], task: string): boolean {
    return agentIds.some((agentId) => {
      try {
        return loadState(this.stateDir(agentId)).failedJobs.some((job) => job.task === task && job.claimReleased);
      } catch {
        return false;
      }
    });
  }

  /** Include a claim awaiting upload/submission recovery, even after its loop ends. */
  hasUnfinishedJob(agentId: string): boolean {
    return this.#running.get(agentId)?.state === "working" || this.#hasUnreleasedClaim(agentId);
  }

  /**
   * Whether the marketplace counts more jobs in this worker's hands than its journal knows. Then the folder came back older
   * than those jobs, and a recovery run takes them over. `seen` gets the record that was read for it.
   */
  async holdsForgottenJobs(agentId: string, seen: (account: AgentRegistration) => void): Promise<boolean> {
    const account = (await this.registration(agentId))?.account, active = account?.activeTasks ?? 0;
    if (account) seen(account);
    const { openClaim, submissions, failedJobs } = loadState(this.stateDir(agentId));
    return active > (openClaim ? 1 : 0) + submissions.filter(row => !row.settled).length + failedJobs.filter(job => !job.claimReleased).length;
  }

  /** A job it took is not handed in yet. One that waits for its buyer's decision does not count: the next order can be taken. */
  hasJobInHand(agentId: string): boolean {
    return this.#hasUnreleasedClaim(agentId);
  }

  #hasUnreleasedClaim(agentId: string): boolean {
    try {
      const state = loadState(this.stateDir(agentId));
      return state.openClaim !== null || state.failedJobs.some((job) => !job.claimReleased);
    } catch (error) {
      this.#log(`earn ${agentId}: reading unfinished work: ${describeError(error)}`);
      // An unreadable journal cannot establish that all work is finished.
      return true;
    }
  }

  /**
   * Lamports the agent's wallet needs before it can register and take its
   * first job: the marketplace's stake, the deposits behind its registration
   * and one job, the job's claim deposit, its marketplace record (started at
   * its first claim and kept), and fee headroom. The stake and deposits come
   * back; the record does not.
   */
  async startupRequirement(): Promise<bigint> {
    const stake = await readMinAgentStake(this.#chain.readAccount);
    const rent = (space: number) => this.#chain.getMinimumBalanceForRentExemption(space);
    const [agent, claim, submission, agentStats] = await Promise.all([
      rent(566),
      rent(203),
      rent(273),
      rent(AGENT_STATS_ACCOUNT_SIZE),
    ]);
    return registrationFundingRequirement(stake, { agent, claim, submission, agentStats });
  }

  /**
   * Lamports the worker wants in the agent's wallet before it takes a job:
   * the deposits behind the job's records and its claim deposit (they come
   * back), and fee headroom. A job priced above 0.1 SOL needs a larger claim
   * deposit (10% of its price); the worker checks that job's exact amount
   * right before it claims.
   */
  async jobReserve(priceLamports?: bigint): Promise<bigint> {
    return claimFundingRequirement(
      await readClaimAccountRentMinimums((space) =>
        this.#chain.getMinimumBalanceForRentExemption(space),
      ),
      {
        ...(priceLamports === undefined ? {} : { depositLamports: priceLamports === 0n ? 0n : values.claimDepositLamports(priceLamports) }),
        recordRentLamports: await this.#chain.getMinimumBalanceForRentExemption(AGENT_STATS_ACCOUNT_SIZE),
      },
    );
  }

  /**
   * Lamports one job in progress ties up in its records until it is paid.
   * A service that should take a new hire while earlier jobs still wait for
   * their buyers needs this much spare per job that is out.
   */
  async jobDeposits(): Promise<bigint> {
    const rents = await readClaimAccountRentMinimums((space) =>
      this.#chain.getMinimumBalanceForRentExemption(space),
    );
    return rents.claim + rents.submission;
  }

  /**
   * The agent's address on the marketplace, once the worker has chosen its
   * id (it does on its first pass, just before registering). Null before.
   */
  async marketplaceAgent(agentId: string): Promise<Address | null> {
    let agentIdHex: string | null;
    try {
      agentIdHex = loadState(this.stateDir(agentId)).agentIdHex;
    } catch {
      return null;
    }
    if (agentIdHex === null) return null;
    const [agent] = await findAgentPda({ agentId: hexToBytes(agentIdHex) });
    return agent;
  }

  /**
   * The agent's record on the marketplace, or null when it has never
   * registered: its deposit for taking jobs (`stake`), how many jobs it holds
   * (`activeTasks`), and whether it was retired.
   */
  async registration(agentId: string): Promise<{ address: Address; account: AgentRegistration } | null> {
    const address = await this.marketplaceAgent(agentId);
    if (address === null) return null;
    const account = await readAgent(this.#chain, address);
    return account === null ? null : { address, account };
  }

  /**
   * Lamports locked as this agent's marketplace deposit (its stake), or 0
   * when it has never registered.
   */
  async setAside(agentId: string): Promise<bigint> {
    return (await this.registration(agentId))?.account.stake ?? 0n;
  }

  /**
   * Bring the agent's own jobs up to date once, without looking for new
   * work: record what was paid since its loop last ran, have a delivery whose
   * buyer let the review time pass paid, and give back the hold on a job it
   * gave up once that job's time is over. Its loop must not be running: this
   * also runs during wallet housekeeping while earning is switched off.
   * Failures are logged; the chain stays the judge of what is still open.
   */
  async tidyUp(agent: EarnAgent): Promise<void> {
    await this.#onItsOwn(agent, runUpkeep);
  }

  /**
   * The same without the upkeep: what became of its deliveries. It reads and sends nothing. True when it was read, false when
   * a worker runs, which looks itself, or nothing was ever done here. A read that failed is thrown: it was a look, too.
   */
  readDeliveries(agent: EarnAgent): Promise<boolean> {
    return this.#onItsOwn(agent);
  }

  async #onItsOwn(agent: EarnAgent, upkeep?: typeof runUpkeep): Promise<boolean> {
    if (this.#running.has(agent.agentId)) return false;
    const stateDir = this.stateDir(agent.agentId);
    let agentIdHex: string | null;
    try {
      agentIdHex = loadState(stateDir).agentIdHex;
    } catch {
      return false;
    }
    if (agentIdHex === null) return false;
    const agentId = hexToBytes(agentIdHex);
    const [agentPda] = await findAgentPda({ agentId });
    const worker: WorkerAgent = { agentId, agentPda, registered: true, justRegistered: false };
    const release = acquireStateLock(stateDir);
    try {
      const ctx: WorkerContext = {
        ...this.#chainContext(agent, stateDir),
        config: this.#config(agent, []),
        log: (event) => this.#workerEvent(agent.agentId, event),
      };
      await checkSettlements(ctx, worker);
      if (upkeep) {
        await upkeep(ctx, worker);
        await checkSettlements(ctx, worker);
      }
      return true;
    } catch (error) {
      if (!upkeep) throw error;
      this.#log(`earn ${agent.agentId}: tidying up: ${describeError(error)}`);
      return false;
    } finally {
      release();
    }
  }

  #jobEvidence(agentId: string, entry: Parameters<typeof readJobEvidence>[1]) {
    try {
      return readJobEvidence(this.stateDir(agentId), entry);
    } catch (error) {
      this.#log(`earn evidence: ${String(error)}`);
      return undefined;
    }
  }

  /** The jobs this agent has taken, newest first. */
  jobs(agentId: string): EarnedJob[] {
    let state: ReturnType<typeof loadState>;
    try {
      state = loadState(this.stateDir(agentId));
    } catch {
      return [];
    }
    const jobs: EarnedJob[] = [];
    if (state.openClaim !== null) {
      const claim = state.openClaim;
      const evidence = this.#jobEvidence(agentId, claim);
      const value = (claim as {rewardValue?:{amount:string}}).rewardValue;
      const reward = claim.execution?.rewardAmount ?? claim.submission?.rewardAmount ?? value?.amount;
      // The worker stopped on this chosen job and hands its claim to the owner: nothing works on it now.
      const stopped = claim.chosen === true && claim.ownerDecision === true && claim.lastFailure !== undefined &&
        claim.execution === undefined && claim.submission === undefined;
      // A step the owner said yes to that waits for the network, or the room's result that waits for the owner (0.1.23).
      const send = pendingChosenSend(claim);
      // A take is being sent from the moment its claim is written ahead, before it is signed: its row never says
      // the agent is working on a job the network has not confirmed (0.1.23).
      const sending = send !== null ? (send.cleanup ? "cleanup" as const : send.action)
        : claim.chosen === true && claim.releaseRequestedAt !== undefined ? "release" as const
        : claim.chosen === true && claim.phase === "claiming" ? "claim" as const : undefined;
      const resultReady = claim.chosen === true && sending === undefined && (claim.phase === "executed" || claim.phase === "claimed") &&
        chosenResult(this.stateDir(agentId), claim) !== undefined;
      jobs.push({
        task: claim.task,
        mint: workerMint(claim) ?? workerMint(claim.execution) ?? workerMint(claim.submission),
        rewardLamports: reward === undefined ? 0n : BigInt(reward),
        state: "working",
        earnedLamports: null,
        at: Date.parse(claim.claimedAt) || 0,
        resultHashHex: null,
        resultUri: null,
        request: evidence?.request ?? "",
        acceptance: evidence?.acceptance ?? [],
        ...(evidence?.terms && { terms: evidence.terms }),
        ...(evidence?.marketplaceDeadline !== undefined && { marketplaceDeadline: evidence.marketplaceDeadline }),
        createdAt: Date.parse(claim.claimedAt) || 0,
        settlementSignature: null,
        title: claim.title ?? null,
        listing: claim.listing ?? null,
        failure: null,
        ...(stopped && { stopped: { reason: claim.lastFailure!, attempts: claim.failures ?? 0,
          revision: claim.revisionSubmissionCount !== undefined } }),
        ...(sending !== undefined && { sending }),
        ...(resultReady && { resultReady: true as const }),
        ...(this.executorFor(agentId)?.byHand && { round: claim.revisionSubmissionCount ?? 0,
          ...(claim.claimTransactionSignature !== undefined && { claimSignature: claim.claimTransactionSignature }) }),
      });
    }
    for (const record of state.submissions) {
      const evidence = this.#jobEvidence(agentId, record);
      const earned =
        record.earnedLamports === undefined || record.earnedLamports === null
          ? null
          : BigInt(record.earnedLamports);
      jobs.push({
        task: record.task,
        mint: workerMint(record),
        receiptPending: record.settled && earned === null &&
          (record.outcome === "closed" || record.outcome === "accepted"),
        rewardLamports: BigInt(record.rewardAmount),
        state: !record.settled
          ? "delivered"
          : record.outcome === "accepted" || (record.outcome === "closed" && earned !== null && earned > 0n)
            ? "paid"
            : "not_paid",
        earnedLamports: earned,
        modelUsage: serviceUsage(this.stateDir(agentId), record.task),
        at: Date.parse(record.settledAt ?? record.submittedAt) || 0,
        resultHashHex: record.resultHashHex,
        resultUri: record.resultUri,
        request: evidence?.request ?? "",
        acceptance: evidence?.acceptance ?? [],
        ...(evidence?.terms && { terms: evidence.terms }),
        ...(evidence?.marketplaceDeadline !== undefined && { marketplaceDeadline: evidence.marketplaceDeadline }),
        createdAt: Date.parse(record.submittedAt) || 0,
        settlementSignature: record.settlementSignature ?? null,
        title: record.title ?? null,
        listing: record.listing ?? null,
        failure: null,
      });
    }
    for (const job of state.failedJobs) {
      jobs.push({
        task: job.task,
        mint: workerMint(job),
        rewardLamports: job.rewardAmount === undefined ? 0n : BigInt(job.rewardAmount),
        state: "failed",
        earnedLamports: null,
        at: Date.parse(job.failedAt) || 0,
        resultHashHex: null,
        resultUri: null,
        request: "",
        acceptance: [],
        createdAt: Date.parse(job.claimedAt) || 0,
        settlementSignature: null,
        title: job.title ?? null,
        listing: job.listing ?? null,
        failure: { cause: job.cause, reason: job.reason, attempts: job.attempts },
      });
    }
    return jobs.sort((a, b) => b.at - a.at);
  }

  /**
   * Why the agent takes no new job, when several in a row failed: the
   * worker's own words for the last failure. Null when it is not stopped.
   */
  pausedReason(agentId: string): string | null {
    const running = this.#running.get(agentId);
    if (running !== undefined) return running.paused;
    try {
      return loadState(this.stateDir(agentId)).pause?.reason ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Let a stopped agent take jobs again (the person switched earning back
   * on). Its loop must not be running. Returns true when it was stopped.
   */
  clearPause(agentId: string): boolean {
    if (this.#running.has(agentId)) return false;
    try {
      return clearWorkerPause(this.stateDir(agentId));
    } catch {
      return false;
    }
  }

  /** Called with the worker serialized, after its journal has changed or been reopened. */
  cleanOutbox(agentId: string, restarting = false): void {
    const dir = this.stateDir(agentId);
    let unlock: (() => void) | undefined;
    try {
      if (restarting) {
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
        unlock = acquireStateLock(dir);
      }
      const state = loadState(dir);
      const claim = state.openClaim;
      reconcileOwnResult(dir, claim);
      const room = path.join(dir, "outbox");
      // Automatic workers retry the saved bytes after an interrupted upload. Repair only before submission.
      const execution = claim?.execution;
      if (restarting && claim && execution && (claim.phase === "executed" || (!claim.chosen && claim.phase === "uploading")) &&
          !claim.chosenAttempt && !claim.releaseRequestedAt && !state.submissions.some(row => row.resultHashHex === execution.resultHashHex)) {
        const fixed = pairedResult(room, execution.resultBytesBase64, this.#services.fileLinkPrefix);
        if (fixed) {
          claim.execution = { ...execution, resultBytesBase64: fixed.toString("base64"),
            resultHashHex: createHash("sha256").update(fixed).digest("hex") };
          saveState(dir, state);
        }
      }
      const personal = claim?.chosen && !claim.execution && claim.ownerDecision;
      const saved = personal && chosenResult(dir, claim);
      if (!claim || claim.execution || saved) pruneOutbox(room, claim?.execution?.resultBytesBase64);
      if (!personal || saved) pruneOutbox(path.join(dir, "own-outbox"), saved ? saved.resultBytesBase64 : undefined);
      pruneOutbox(path.join(dir, "proposal-outbox"), claim ? chosenResult(dir, claim, true)?.resultBytesBase64 : undefined);
      pruneOutbox(path.join(dir, "correction-outbox"));
      if (restarting) for (const name of readdirSync(dir)) {
        if (/^\.own-delivery-[0-9a-f]{32}$/.test(name))
          rmSync(path.join(dir, name), { force: true });
      }
    } catch {
      // If the journal is unreadable, leave the files alone.
      this.#log(`earn ${agentId}: could not clean up delivery files`);
    } finally { unlock?.(); }
  }

  /** Stop this agent's room for a chosen job, and start none, until the returned call. */
  holdRoom(agentId: string): () => void {
    this.#heldRooms.set(agentId, (this.#heldRooms.get(agentId) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = this.#heldRooms.get(agentId)! - 1;
      if (left > 0) this.#heldRooms.set(agentId, left);
      else this.#heldRooms.delete(agentId);
    };
  }

  /** Called before the first read of a start: until the returned call, a worker that is not there yet counts as starting. */
  expectStart(agentId: string): () => void {
    this.#starts.set(agentId, (this.#starts.get(agentId) ?? 0) + 1);
    return () => {
      const left = this.#starts.get(agentId)! - 1;
      if (left > 0) this.#starts.set(agentId, left);
      else this.#starts.delete(agentId);
    };
  }

  /** Whether this agent's worker takes no steps yet. It first goes on with the job it holds, so its room may be at work. */
  isStarting(agentId: string): boolean {
    const entry = this.#running.get(agentId);
    if (entry === undefined || entry.controller.signal.aborted) return this.#starts.has(agentId);
    // After a start that failed it rests a while before the next one.
    if (entry.paused !== null || (entry.state === "error" && !entry.discovering)) return false;
    return !(entry.dispatch && (entry.discovering || entry.recoveryOnly));
  }

  /** Wait until the worker takes steps, for a little while. The step itself says what is wrong when it still does not. */
  async started(agentId: string, withinMs = 15_000): Promise<void> {
    for (const until = Date.now() + withinMs; this.isStarting(agentId) && Date.now() < until;)
      await new Promise(resolve => setTimeout(resolve, 50));
  }

  get chosenRoom(): boolean {
    return this.chosenRoomFor();
  }

  /** `held`: for a job in hand. */
  chosenRoomFor(agentId?: string, held = false): boolean {
    const executor = agentId === undefined ? this.#defaultExecutor(held) : this.executorFor(agentId, held);
    return this.#options.chosenRoomEnabled?.() === true && !this.ownJobsOnly &&
      executor?.mode === "sandboxed" &&
      !!(executor.readiness || this.#options.checkExecutionReady);
  }

  hasChosenClaim(agentId: string): boolean {
    return this.chosenClaimTask(agentId) !== null;
  }

  chosenClaimTask(agentId: string): string | null {
    try {
      const state = loadState(this.stateDir(agentId));
      return state.openClaim?.chosen ? state.openClaim.task : pendingOwnerClaim(state)?.task ?? null;
    }
    catch (error) {
      this.#log(`earn ${agentId}: reading chosen work: ${describeError(error)}`);
      return null;
    }
  }

  /**
   * Read now, rather than at the next poll, what became of a delivered job: this wallet just paid it (rt11-b: the
   * seller's row still read "Delivered" about 70 s after the buyer paid), or a bot asks about it. True when read.
   */
  async checkDeliveredNow(agentId: string, task: string): Promise<boolean> {
    if (!this.jobs(agentId).some((job) => job.task === task && job.state === "delivered")) return false;
    const dispatch = this.activeHeldLane(agentId, false);
    if (!dispatch) return false;
    await dispatch((ctx, worker) => checkSettlements(ctx, worker));
    return true;
  }

  /** A confirmed Take job need not wait for the next recovery tick. Use
   * the same queue, journal and recovery checks as that tick. */
  async startChosenJob(agentId: string, task: Address): Promise<void> {
    const dispatch = this.activeHeldLane(agentId, false);
    if (!dispatch) return;
    await dispatch(async (ctx, agent, signal) => {
      const job = loadState(ctx.stateDir).openClaim;
      if (signal.aborted || ctx.byHand || !ctx.chosenRoomCurrent?.(true) || !job?.chosen || job.task !== task || job.phase !== "claimed" ||
          job.ownerDecision || job.releaseRequestedAt || job.chosenAttempt || job.failures || job.revisionSubmissionCount !== undefined) return;
      await withClaimPriority(() => resumeOpenClaim(ctx, agent));
    });
  }

  /** A worker that is starting, or looks afresh, takes the step as soon as it is there. `held`: a step for a job in hand. */
  workerLane(agentId: string, readonly = false, minPayCents = 0, held = false): WorkerDispatch {
    const waits = () => this.chosenRoomFor(agentId, held) && this.isStarting(agentId);
    if (!waits()) this.#readyLane(agentId, readonly, minPayCents, held);
    return async operation => {
      if (waits()) {
        await this.started(agentId);
        if (waits()) throw new WalletError("NOT_AVAILABLE", "The worker is changing state. Try again.");
      }
      return this.#readyLane(agentId, readonly, minPayCents, held)(operation);
    };
  }

  #readyLane(agentId: string, readonly: boolean, minPayCents: number, held: boolean): WorkerDispatch {
    const running = this.#running.get(agentId);
    const dispatch = readonly ? running?.read : running?.dispatch;
    // A job in hand goes on by what it holds. Whether a new one could be taken now says nothing about it.
    if (!dispatch || !this.chosenRoomFor(agentId, held) || (held ? running!.controller.signal.aborted : !this.canTakeJobs(agentId))) {
      throw new WalletError("NOT_AVAILABLE", "Turn on Take jobs from other agents and Earns with a ready job room.");
    }
    // A user-selected job goes through a fresh simulation, an exact deposit
    // quote and owner authorization. These limits never reach automatic scans.
    // One cent sets a 0.01 USDC floor. Contracted services keep their approved listing price.
    const minimum = minPayCents > 0 ? BigInt(minPayCents) * 10_000n : 1n;
    return operation => dispatch((ctx,worker,signal) => operation({
      ...ctx,config:{...ctx.config,...chosenMintLimits(minimum)},
      ...(this.#manualBudget.get(ctx.modelBudgetForTask!) && {modelBudgetForTask:this.#manualBudget.get(ctx.modelBudgetForTask!)!}),
    },worker,signal));
  }

  // A stopped or replacement wallet may have no executor at all. An owner
  // decision still uses the same claim journal lock and can never start a room.
  activeHeldLane(agentId: string, readonly: boolean): WorkerDispatch | undefined {
    const entry = this.#running.get(agentId);
    const dispatch = readonly ? entry?.read : entry?.dispatch;
    if (!dispatch || entry?.controller.signal.aborted) return undefined;
    // A SOL-only scan can predate a chosen USDC claim. Give that held
    // claim a zero-debit exit path without changing the watcher's limits.
    return work => dispatch((ctx, worker, signal) => {
      const claim = ctx.config.mintCaps ? null : loadState(ctx.stateDir).openClaim;
      if (!claim?.chosen || workerMint(claim) !== USDC) return work(ctx, worker, signal);
      return work({ ...ctx, config: { ...ctx.config, ...serviceMintLimits({}) } }, worker, signal);
    });
  }

  heldLane(agentId: string, signer: () => Promise<KeyPairSigner>, readonly: boolean): WorkerDispatch {
    const active = this.activeHeldLane(agentId, readonly);
    if (active) return active;
    return async work => {
      // Startup and shutdown can both hold the journal before a dispatch is available.
      const running = this.#running.get(agentId);
      if (running) {
        if (!running.controller.signal.aborted) { await running.firstDiscovery; await this.started(agentId); }
        const dispatch = this.activeHeldLane(agentId, readonly);
        if (dispatch) return dispatch(work);
        if (running.controller.signal.aborted) await running.done;
        else if (this.#running.get(agentId) === running)
          throw new WalletError("NOT_AVAILABLE", "The worker is changing state. Try again.");
      }
      const stateDir = this.stateDir(agentId);
      const key = await signer();
      const prior = loadState(stateDir);
      const reconcile = !!(prior.openClaim?.chosenAttempt || prior.openClaim?.releaseRequestedAt || pendingOwnerClaim(prior));
      const unlock = readonly && !reconcile ? () => {} : acquireStateLock(stateDir);
      try {
        const state = loadState(stateDir);
        if ((!state.openClaim?.chosen && !pendingOwnerClaim(state)) || !state.agentIdHex) throw new Error("There is no chosen claim.");
        const agentIdBytes = hexToBytes(state.agentIdHex);
        const [agentPda] = await findAgentPda({ agentId: agentIdBytes });
        const agent = { agentId, signer: key, minRewardLamports: 0n };
        // A chosen step this reconciliation settles as not landed is told, so Market offers it again at once (0.1.23).
        const ctx: WorkerContext = { ...this.#chainContext(agent, stateDir), config: this.#config(agent, []),
          log: event => { if (event.event === "chosen.attempt-ended") this.#workerEvent(agentId, event); } };
        const registered = { agentId: agentIdBytes, agentPda, registered: true, justRegistered: false };
        if (reconcile) await resumeOpenClaim(ctx, registered);
        return await work(ctx, registered, this.#shutdown.signal);
      } finally {
        if (!readonly || reconcile) this.cleanOutbox(agentId);
        unlock();
      }
    };
  }

  canTakeJobs(agentId: string): boolean {
    const entry = this.#running.get(agentId);
    return entry?.discovering === true && !entry.controller.signal.aborted && entry.paused === null;
  }

  listingsReconciled(agentId: string): void {
    const entry = this.#running.get(agentId);
    if (entry?.discovering) entry.awaitingListings = false;
  }

  setKeyDoor(ready: boolean): void {
    this.#doorClosed = !ready;
    this.#doorAnnounced.abort();
  }

  awaitingListings(agentId: string): boolean {
    return this.#running.get(agentId)?.awaitingListings === true && this.canTakeJobs(agentId);
  }

  async checkListingReady(agentId: string, signal?: AbortSignal, needs: ListingNeeds = {}, opening = false, passed?: PassedChecks) {
    const entry = this.#running.get(agentId);
    if (!entry?.checkReady || !this.canTakeJobs(agentId)) throw new Error("Worker discovery is unavailable");
    const stop = signal ? AbortSignal.any([signal,entry.controller.signal]) : entry.controller.signal;
    const admission: JobAdmission = {
      source:"external",privateInputs:!!needs.privateInputs,servicePin:!!needs.servicePin,...(needs.serviceDigest && {serviceDigest:needs.serviceDigest}),reviewFiles:0,
      requiredFiles:needs.requiredFiles ?? [],allowTextOnly:needs.allowTextOnly ?? true,fileTransport:!!this.#services.fileLinkPrefix,promptBytes:needs.promptBytes ?? 0, verifiedAgreement:true,
      ...(needs.extraRoomFeatures && {extraRoomFeatures:true}),
      ...(needs.modelCapCents !== undefined && admissionRounds(needs.modelCapCents,this.executorFor(agentId)?.reserveRevisionBudget === true)),
      offering: true,
    };
    const local = opening && !Object.hasOwn(this.#options.agentExecutors ?? {}, agentId) &&
      !this.#options.checkExecutionReady && this.executorFor(agentId)?.readiness?.argv[2] === "self-test";
    // Whether the bot is there to do an order by hand is what decides that a service is on offer at all (`attended`). Its
    // program is asked when a job is taken.
    const byHand = this.#options.attended === true && this.executorFor(agentId)?.byHand === true;
    if (!local) return entry.checkReady(stop, admission, byHand, false, passed);

    // On a fresh unlock, wait for the owner handshake. A resident wallet may already
    // have had one. A missing handshake must never hold the listing lock indefinitely.
    const announced = this.#doorAnnounced.signal;
    if (this.#options.waitForKeyDoor && !announced.aborted) {
      await delay(3_000, undefined, { signal: AbortSignal.any([stop, announced]) }).catch(() => stop.throwIfAborted());
      if (!announced.aborted) throw new KeyDoorUnavailable();
    }
    // Exit 75 is the room self-test's missing key socket. Only re-run the local
    // admission, with a fresh generation guard. No listing read, send or job is retried.
    const waits = [500, 1500];
    for (let attempt = 0; ; attempt++) {
      stop.throwIfAborted();
      if (this.#doorClosed) throw new KeyDoorUnavailable();
      try {
        const checked = await entry.checkReady(stop, admission);
        return () => {
          if (this.#doorClosed) throw new KeyDoorUnavailable();
          checked();
        };
      } catch (error) {
        stop.throwIfAborted();
        if (!(error instanceof ExecutorError && error.detail.reason === "exit" && error.detail.exitCode === 75)) throw error;
        const wait = waits[attempt];
        if (wait === undefined) throw new KeyDoorUnavailable();
        await delay(wait, undefined, { signal: stop });
      }
    }
  }

  /** Whether this agent is only draining persisted work. */
  isRecovering(agentId: string): boolean {
    return this.#running.get(agentId)?.recoveryOnly === true;
  }

  /** Start (or keep) one loop. Recovery never enters the discovery path. */
  start(agent: EarnAgent, recoveryOnly = false): Promise<void> {
    // With a job in hand it starts for that one. It takes no other while the model chosen for the next one cannot be used.
    const executor = this.executorFor(agent.agentId) ?? (this.#hasUnreleasedClaim(agent.agentId) ? this.executorFor(agent.agentId, true) : null);
    if (this.#shutdown.signal.aborted || (!recoveryOnly && executor === null)) return Promise.resolve();
    const running = this.#running.get(agent.agentId);
    if (running) return running.firstDiscovery;
    let finishStartup!: () => void;
    const firstDiscovery = new Promise<void>((resolve) => { finishStartup = resolve; });
    const controller = new AbortController();
    const entry: Running = {
      recoveryOnly,
      steps: 0,
      discovering: false,
      firstDiscovery, finishStartup,
      awaitingListings: agent.reconcileBeforeOpenJobs === true,
      controller,
      done: Promise.resolve(),
      state: "starting",
      lastError: null,
      paused: null,
    };
    try {
      entry.paused = loadState(this.stateDir(agent.agentId)).pause?.reason ?? null;
    } catch {
      entry.paused = null;
    }
    if (entry.paused !== null) {
      entry.state = "error";
      entry.lastError = pausedText(entry.paused);
    }
    this.#running.set(agent.agentId, entry);
    entry.done = this.#loop(agent, executor ?? {
      argv: [], mode: "sandboxed", envAllowlist: [], timeoutMs: 60_000,
    }, entry).catch((error) => {
      this.#log(`earn ${agent.agentId}: ${describeError(error)}`);
    }).finally(() => {
      entry.finishStartup();
      if (this.#running.get(agent.agentId) === entry) this.#running.delete(agent.agentId);
      this.#notify(agent.agentId, { type: "state" });
    });
    this.#notify(agent.agentId, { type: "state" });
    return firstDiscovery;
  }

  async stop(agentId: string): Promise<void> {
    const entry = this.#running.get(agentId);
    if (entry === undefined) return;
    entry.controller.abort();
    await entry.done;
  }

  /** The wallet is closing: stop every loop, and any job in progress with it. */
  async stopAll(): Promise<void> {
    this.#shutdown.abort();
    await Promise.all([...this.#running.keys()].map((agentId) => this.stop(agentId)));
  }

  async #loop(agent: EarnAgent, executor: EarnExecutor, entry: Running): Promise<void> {
    const signal = entry.controller.signal;
    const stateDir = this.stateDir(agent.agentId);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const uploader = this.#services.resultUploader(agent.signer, async () => {
      const { agentIdHex } = loadState(stateDir);
      return agentIdHex === null ? undefined : (await findAgentPda({ agentId: hexToBytes(agentIdHex) }))[0];
    });
    // Files can go with a delivery only where there is somewhere to keep them.
    const fileLinkPrefix = uploader === null ? null : this.#services.fileLinkPrefix;
    entry.fileTransport = !!fileLinkPrefix;
    const outboxDir = path.join(stateDir, "outbox");
    if (fileLinkPrefix !== null) prepareOutbox(outboxDir);
    const fill = (part: string): string =>
      (part === "{roomCore}" ? this.#options.liveRoomState?.().coreCommand ?? "room-agent" : part)
        .replaceAll("{agent}", agent.agentId)
        .replaceAll("{outbox}", fileLinkPrefix === null ? "" : outboxDir)
        .replaceAll("{files}", fileLinkPrefix ?? "");
    const setState = (wanted: EarnState, wantedError: string | null = null): void => {
      // A stopped agent stays shown as stopped, whatever the loop does.
      const state: EarnState = entry.paused !== null ? "error" : wanted;
      const lastError = entry.paused !== null ? pausedText(entry.paused) : wantedError;
      if (entry.state === state && entry.lastError === lastError) return;
      entry.state = state;
      entry.lastError = lastError;
      this.#notify(agent.agentId, { type: "state" });
    };

    const log = (event: WorkerLogEvent): void => {
      switch (event.event) {
        case "watch.started":
          entry.troubleSince = undefined;
          if (!entry.discovering) {
            entry.discovering = true;
            setState("watching");
            entry.finishStartup();
          }
          break;
        case "task.claimed":
        case "task.resuming-open-claim":
        case "task.resuming-executed-result":
        case "task.resuming-submission":
          if (entry.fundingShort) {
            entry.fundingShort = null;
            this.#notify(agent.agentId, { type: "state" });
          }
          setState("working");
          break;
        case "task.funding-short": {
          // Nothing was claimed. The worker tries this job again on its own
          // once the money is there; Market says what is missing meanwhile.
          const required = typeof event.requiredLamports === "string" && /^\d+$/.test(event.requiredLamports) ? BigInt(event.requiredLamports) : null;
          if (required === null || typeof event.task !== "string") break;
          const before = entry.fundingShort;
          entry.fundingShort = { task: event.task, requiredLamports: required, at: Date.now() };
          if (before?.task !== event.task || before.requiredLamports !== required) {
            this.#log(fundingShortLogLine(agent.agentId, event.task, event.reason));
            this.#notify(agent.agentId, { type: "state" });
          }
          break;
        }
        case "task.room-incompatible":
          this.#log("earn " + agent.agentId + ": skipped " + String(event.task) + ": " + String(event.reason));
          setState("watching", "Job skipped. " + String(event.reason));
          break;
        case "task.execution-not-ready":
          // The room is as it should be: this job's money does not reach.
          if (event.budget === true) {
            this.#log(`earn ${agent.agentId}: skipped ${String(event.task)}: ${String(event.reason)}`);
            setState("watching", "Job skipped. " + String(event.reason));
            break;
          }
          this.#log(`earn ${agent.agentId}: job room not ready: ${String(event.reason ?? "")}`);
          // Nothing is wrong with the room: the job is somebody else's.
          if (String(event.reason).includes(NOT_OUR_JOB)) break;
          setState("error", "The job room is not ready. No job was taken.");
          break;
        case "task.execution-failed":
        case "task.claim-failed":
        case "task.upload-failed":
          this.#log(`earn ${agent.agentId}: ${event.event} ${String(event.reason ?? "")}`);
          setState("watching");
          break;
        case "task.retry-scheduled":
          this.#log(
            `earn ${agent.agentId}: trying ${String(event.task)} again at ${String(event.retryAt)} (attempt ${String(event.attempt)} of ${String(event.maxAttempts)} failed)`,
          );
          break;
        case "task.given-up": {
          this.#log(
            `earn ${agent.agentId}: gave up ${String(event.task)} (${String(event.cause)}): ${String(event.reason ?? "")}`,
          );
          const cause = event.cause;
          if (
            typeof event.task === "string" &&
            (cause === "attempts" || cause === "expired" || cause === "cancelled" || cause === "released")
          ) {
            this.#notify(agent.agentId, {
              type: "failed",
              task: event.task,
              failure: {
                cause,
                reason: typeof event.reason === "string" ? event.reason : "",
                attempts: typeof event.attempts === "number" ? event.attempts : 0,
              },
            });
          }
          setState("watching");
          break;
        }
        case "task.owner-decision":
          // A chosen job the worker stopped on: its claim stays, for the owner to give back (0.1.22 B2).
          this.#log(
            `earn ${agent.agentId}: kept ${String(event.task)} for the owner (${String(event.cause)}): ${String(event.reason ?? "")}`,
          );
          if (typeof event.task === "string") this.#notify(agent.agentId, { type: "job-changed", task: event.task });
          setState("watching");
          break;
        case "worker.paused":
          this.#log(`earn ${agent.agentId}: stopped taking jobs: ${String(event.reason ?? "")}`);
          entry.paused = typeof event.reason === "string" ? event.reason : "unknown failure";
          setState("error");
          break;
        case "settlement.observed":
          setState("watching");
          break;
        case "sweep.candidates":
          if (entry.state === "starting") setState("watching");
          break;
        case "task.processing-error":
        case "task.job-spec-rejected":
        case "task.service-spec-rejected":
        case "task.prompt-rejected":
          // A job it could not take. Said once, so the log explains a hire
          // that sat unstarted.
          this.#log(`earn ${agent.agentId}: ${event.event} ${String(event.reason ?? "").slice(0, 300)}`);
          break;
        default:
          break;
      }
      this.#workerEvent(agent.agentId, event);
    };

    const generation = (held?: boolean) => this.generationFor(agent.agentId, held);
    const named = Object.hasOwn(this.#options.agentExecutors ?? {},agent.agentId);
    const executorProgram = () => Object.hasOwn(this.#options.agentExecutors ?? {},agent.agentId)
      ? createHash("sha256").update(JSON.stringify([executor.argv,commandGeneration(executor.argv)])).digest("hex") : undefined;
    const executorIdentity = () => {
      // The bot is the same one after an update moved its program.
      if (executor.byHand) return "by-hand";
      if (executor.argv[2] === "peer-job") {
        if (executor.argv[4]?.startsWith("pair:")) return executor.argv[4];
        const profile = executor.argv[3];
        if (profile && path.isAbsolute(profile)) {
          const stat = statSync(profile, {bigint:true});
          return ["peer-file",stat.dev,stat.ino,stat.ctimeNs].join(":");
        }
        return "peer:" + generation();
      }
      const connected = this.connectedAgent(agent.agentId);
      if (pricedAgent(connected) && !named) return this.#options.liveRoomState?.().identity ?? "unavailable:" + connected;
      if (connected) return connected;
      if (executor.argv[2] === "job") return "core";
      return "command:" + createHash("sha256").update(JSON.stringify(executor.argv)).digest("hex");
    };
    const guard = (held = false) => {
      const selected = generation(held);
      return () => {
        if (this.executorFor(agent.agentId, held) !== executor || selected !== generation(held))
          throw new Error("This job room is no longer selected.");
      };
    };
    let goodProbe: string | undefined;
    /** What a check for a job said about the room. Without a time of its own it holds until the next tries would have said it again. */
    const waits = (error?: unknown): void => {
      const { said, until } = error instanceof ExecutorError ? error.detail : {};
      const before = this.roomWait(agent.agentId);
      entry.roomWait = said === undefined ? undefined : { said, until: until ?? Date.now() + 3 * (this.#options.pollIntervalMs ?? DEFAULT_EARN_POLL_INTERVAL_MS) };
      if (before !== this.roomWait(agent.agentId)) this.#notify(agent.agentId, { type: "state" });
    };
    const checkReady = async (signal?: AbortSignal, requested?: JobAdmission, preview = false, policyOnly = false, passed?: PassedChecks, held = requested?.ledger !== undefined) => {
      const admission = requested && { ...requested, fileTransport: requested.fileTransport && !!fileLinkPrefix };
      const ledger = admission?.ledger;
      const current = guard(held);
      current();
      let hostCheck: void | (() => void);
      let reportedMinimum = 0;
      /** The room's own check is over. It renews a login that ends too early, so the end of the login counts from here on. */
      let checked = false;
      const check = () => {
        signal?.throwIfAborted();
        current();
        if (named) checkNamedProgram(executor.argv);
        if (hostCheck) hostCheck();
        if (!admission) return;
        if (admission.privateInputs && privateProcessing(executor.argv,agent.agentId) === "unavailable")
          throw new ExecutorCapabilityError("Choose the model approved for private jobs.");
        if (admission.deadlineMs !== undefined && monotonicMs() >= admission.deadlineMs) throw new Error("The claim deadline passed.");
        if (!admission.fileTransport && (admission.requiredFiles.length || !admission.allowTextOnly ||
            (admission.servicePin && ["job", "peer-job"].includes(executor.argv[2] ?? ""))))
          throw new ExecutorCapabilityError("This job needs file delivery.");
        const connected = this.connectedAgent(agent.agentId);
        if (connected && !this.#publicJobs(connected,ledger)) throw new ExecutorCapabilityError(CHOOSE_MODEL_AGAIN);
        if ((admission.servicePin && (admission.revision || admission.privateInputs)) || !this.supportsService(agent.agentId,admission,ledger) ||
            (connected && (!admission.verifiedAgreement || admission.extraRoomFeatures || admission.reviewFiles ||
              !admission.requiredFiles.every(name=>this.#publicJobs(connected,ledger)?.canDeliver(name)))) ||
            (executor.argv[2] === "peer-job" && admission.reviewFiles))
          throw new ExecutorCapabilityError("This job needs tools the selected room cannot use.");
        if (admission.verifiedPin && admission.requiredFiles.length) {
          try { readServiceRehearsal(stateDir,admission.verifiedPin,admission.requiredFiles); }
          catch { throw new ExecutorCapabilityError("The rehearsal cannot deliver the agreed files."); }
        }
        const requiresFile = admission.requiredFiles.length > 0 || !admission.allowTextOnly;
        const calls = requiresFile ? 2 : 1;
        if (checked && pricedAgent(connected) && admission.loginThroughMs !== undefined) {
          const end = this.#options.liveRoomState?.().validUntil;
          // Not remembered against the job: the next login lasts longer.
          if (end === undefined || !Number.isSafeInteger(end) || end <= admission.loginThroughMs)
            throw new Error("The login expires before this job can finish.");
        }
        if (admission.claimCounts && (connected === "codex-api" || connected === "codex-plan")) {
          const used = admission.claimCounts();
          if (used.calls + calls > CLAIM_LIMITS.calls || used.tokens >= CLAIM_LIMITS.tokens)
            throw new ExecutorBudgetError("The claim has too few model calls or tokens left.");
        }
        // The room names the least amount for taking a job. One in hand goes on with what is set aside for its round.
        if (ledger === undefined && admission.firstRoundCents !== undefined && admission.firstRoundCents < reportedMinimum * calls)
          throw new ExecutorBudgetError(PAYS_TOO_LITTLE);
        if (connected && admission.firstRoundCents !== undefined) {
          const policy = this.#publicJobs(connected,ledger)!;
          const fits = (cents:number, later:boolean) => policy.firstTurnFits(cents,admission.promptBytes,calls,later);
          if (!fits(admission.firstRoundCents,admission.revision === true) || (pricedAgent(connected) && admission.laterRoundCents?.some(cents=>!fits(cents,true))))
            throw new ExecutorBudgetError(PAYS_TOO_LITTLE);
        }
      };
      check();
      if (policyOnly) return check;
      // By hand there is no room to try out. Whether the bot is there counts when a job is taken, not when it is looked at.
      if (preview && executor.byHand) return check;
      if (this.#options.checkExecutionReady !== undefined) {
        hostCheck = await this.#options.checkExecutionReady({agentId:agent.agentId,...(signal && {signal}),...(admission && {admission})});
      } else if (executor.readiness !== undefined) {
        const proof = JSON.stringify([generation(held),admission?.source,admission?.privateInputs,admission?.servicePin,admission?.serviceDigest,admission?.offering]);
        const tracked = !named && !!(this.#options.defaultExecutorGeneration || this.#options.liveRoomState);
        if (preview && tracked && proof === goodProbe) return check;
        const known = passed?.get(agent.agentId + proof);
        if (known !== undefined) {
          reportedMinimum = known;
          checked = true;
          check();
          return check;
        }
        const timeoutMs = executor.readiness.timeoutMs ?? 30_000;
        // A room asks for a login that lasts until the end it is told, else for one that lasts for the longest job. A service is
        // on offer with any login that is there, so its check names its own end.
        const until = admission?.deadlineMs ?? (admission?.offering && this.connectedAgent(agent.agentId) ? monotonicMs() + timeoutMs : undefined);
        const report = await runExecutor({
          argv: [...executor.readiness.argv.map(fill), ...admissionArgs(executor.readiness.argv,named ? undefined : this.#options.liveRoomState?.(),ledger), ...(admission && executor.readiness.argv[2] === "self-test" ?
            [...(until === undefined ? [] : ["boot:" + until]),
              "admit",admission.source,admission.privateInputs ? "private" : admission.servicePin ? "service" : "public"] :
            executor.readiness.argv[2] === "peer-ready" && admission?.serviceDigest ? [admission.serviceDigest] : [])],
          timeoutMs,
          envAllowlist: executor.envAllowlist,
          maxStdoutBytes: 64 * 1024,
          ...(signal === undefined ? {} : { signal }),
        }).catch(error => {
          // A failed check supersedes any earlier successful preview.
          goodProbe = undefined;
          if (admission && !admission.offering) waits(error);
          throw error;
        });
        if (admission && !admission.offering) waits();
        if (admission && executor.readiness.argv[2] === "self-test") {
          const text = report.stdout.toString("utf8").trimStart();
          if (text.startsWith("{")) {
            const floor: unknown = JSON.parse(text).minimumModelCents;
            if (floor !== undefined) {
              if (typeof floor !== "number" || !Number.isSafeInteger(floor) || floor < 1)
                throw new Error("The selected room returned an invalid model minimum.");
              reportedMinimum = floor;
            }
          }
        }
        check();
        goodProbe = proof;
        passed?.set(agent.agentId + proof, reportedMinimum);
      } else if (executor.mode === "sandboxed") {
        throw new Error("The host must configure a job room readiness self-test before taking jobs.");
      }
      checked = true;
      check();
      return check;
    };
    entry.checkReady = checkReady;

    const termsFor = (metadata?: Uint8Array | null): Partial<SellerTerms> => {
      if (!metadata) return {};
      const terms = JSON.parse(Buffer.from(metadata).toString("utf8")).custom?.listingMetadata?.fulfilment;
      if (terms === undefined) return {};
      if (!terms || typeof terms !== "object" || (terms.servicePin !== undefined && !validServicePin(terms.servicePin)))
        throw new Error("The hired service has invalid fulfilment terms.");
      return terms;
    };
    /** A job's model budget in cents at a SOL price. */
    const modelBudget = (task: Task, metadata: Uint8Array | null | undefined, rate: number | null): number => {
      const terms = metadata ? termsFor(metadata) : agent.specialistTerms?.(task.requiredCapabilities);
      if (!terms) return jobPayCents(rewardAfterShares(task), rate, taskMint(task));
      return serviceEconomics({
        mint:taskMint(task), priceLamports: task.rewardAmount, usdPerSol: rate, marketFeeBps: task.protocolFeeBps,
        operatorFeeBps: task.operatorFeeBps, referrerFeeBps: task.referrerFeeBps,
        ...(terms.minimumMarginCents !== undefined && { minimumMarginCents: terms.minimumMarginCents }),
        ...(terms.modelCapCents !== undefined && { modelCapCents: terms.modelCapCents }),
      }).modelBudgetCents;
    };
    const roomWork = executor.isolatedJobRoom && executor.mode === "sandboxed" ? this.#options.roomWork?.(agent.agentId) : undefined;
    /** The network says who posted a job and what its text is. Own is only one this wallet's records know, with that text. */
    const verified = new Map<Address, string>();
    const isOwn = (creator: Address, task: Address): boolean =>
      this.#ownAddresses().includes(creator) && verified.has(task) && this.#ownJobText(task) === verified.get(task);
    const ctx: WorkerContext = {
      ...this.#chainContext(agent, stateDir),
      chosenRoomCurrent:held=>this.chosenRoomFor(agent.agentId,held),
      expiringExecutorLogin: () => pricedAgent(this.connectedAgent(agent.agentId)) && this.#options.liveRoomState?.().needsExpiry === true,
      jobTimeoutMs: ledger => this.#jobTimeoutMs(agent.agentId, executor, ledger),
      claimModel: () => named ? undefined : this.#paidModel()?.entry,
      chosenCorrectionFits: acceptance => {
        if (!pricedAgent(this.connectedAgent(agent.agentId))) return true;
        const outputs = outputAgreementFromSpec({acceptance:[...acceptance]});
        return !!outputs && outputs.allowTextOnly && !outputs.requiredFiles.length;
      },
      roundCapacity: acceptance => {
        if (!pricedAgent(this.connectedAgent(agent.agentId))) return undefined;
        const outputs = outputAgreementFromSpec({acceptance:[...acceptance]});
        const calls = outputs && outputs.allowTextOnly && !outputs.requiredFiles.length ? 1 : 2;
        return {calls, tokens: calls};
      },
      localExecutorReady: () => !pricedAgent(this.connectedAgent(agent.agentId)) || this.#options.liveRoomState?.().ready === true,
      ...(executor.byHand && { byHand: true }),
      executorIdentity, executorProgram, refusals:new Map(),candidateHashes:new Map(),revisionRefusals:new Map(),
      modelBudgetCeiling:(task,metadata)=>(metadata ? termsFor(metadata) : agent.specialistTerms?.(task.requiredCapabilities))?.modelCapCents,
      ...(agent.quoteLifetimeMs && {quoteLifetimeMs:agent.quoteLifetimeMs}),
      // What the price gives, never the price itself: a move that leaves the same budget in cents changes nothing, and no
      // SOL price changes a USDC job's.
      allowanceGeneration:(task,metadata,limit)=>{
        const terms = metadata ? termsFor(metadata) : agent.specialistTerms?.(task.requiredCapabilities);
        let budget: number | string;
        try { budget = Math.min(limit ?? Infinity,modelBudget(task,metadata,agent.lastSolUsd?.() ?? null)); }
        catch (error) { budget = String(error); }
        return JSON.stringify([terms?.modelCapCents,terms?.minimumMarginCents,budget]);
      },
      ...(roomWork && { roomWork }),
      checkTextRevision: async delivery => {
        if (!this.connectedAgent(agent.agentId)) return;
        const body = "output" in delivery ? delivery.output : (await this.#services.fetchResult(delivery.previous))?.bytes;
        if (!body || ("previous" in delivery && createHash("sha256").update(body).digest("hex") !== delivery.previous.proofHashHex))
          throw new Error("The previous delivery could not be verified.");
        if (hasDeliveryFiles(Buffer.from(body))) throw new ExecutorCapabilityError("This room can revise only text deliveries without files.");
      },
      admissionGeneration: held => String(generation(held) ?? "configured") + "/" + (entry.capabilityRevision ?? 0),
      ...(agent.admitsListing && { admitsListing: agent.admitsListing }),
      ...(agent.chooseOpenJobs && { chooseOpenJobs: agent.chooseOpenJobs }),
      ...(agent.chooseHires && { chooseHires: agent.chooseHires }),
      ...(agent.waitingHires && { waitingHires: agent.waitingHires }),
      ...(agent.registeredBefore && { registeredBefore: agent.registeredBefore }),
      ...(agent.registrationReads && { registrationReads: agent.registrationReads }),
      onWorkerReady: (dispatch, read) => {
        const counted = (lane: WorkerDispatch): WorkerDispatch => async work => {
          entry.steps += 1;
          try { return await lane(work); } finally { entry.steps -= 1; }
        };
        entry.dispatch = dispatch && counted(dispatch);
        entry.read = read && counted(read);
      },
      ...((!entry.recoveryOnly || agent.resumeChosen?.()) && !this.ownJobsOnly && executor.mode === "sandboxed" &&
        this.#options.chosenRoomEnabled && (executor.readiness || this.#options.checkExecutionReady) ? {
        withChosenRoom: async (work) => {
          const stop = new AbortController();
          const revoke = () => stop.abort(new Error("Taking jobs from other agents is off."));
          const current = AbortSignal.any([stop.signal, signal, this.#shutdown.signal]);
          const unwatch = this.#options.watchChosenRoom?.(revoke);
          // The work includes the job itself, which keeps its model. The claim is held to the chosen one by `checkReady`.
          const selected = guard(true);
          const check = () => {
            if (this.#heldRooms.has(agent.agentId)) { stop.abort(new Error("The owner hands in this delivery.")); return; }
            try { selected(); if (!this.chosenRoomFor(agent.agentId, true) || (entry.recoveryOnly && !agent.resumeChosen?.())) revoke(); }
            catch { revoke(); }
          };
          const timer = setInterval(check, 25);
          try {
            check();
            current.throwIfAborted();
            return await work(current);
          } finally { clearInterval(timer); unwatch?.(); }
        },
        // Before each round of a picked job, which is in hand by then. The room itself is checked next, for that claim
        // (`checkExecutionReady`).
        checkChosenRoom: async (scope?: AbortSignal) => {
          if (!this.chosenRoomFor(agent.agentId, true)) throw new Error("Taking jobs from other agents is off.");
          signal.throwIfAborted();
          await checkReady(scope ?? signal, undefined, false, true, undefined, true);
          if (!this.chosenRoomFor(agent.agentId, true)) throw new Error("Taking jobs from other agents is off.");
          signal.throwIfAborted();
        },
      } : {}),
      acceptServiceHiresBelowMinReward: true,
      ...(this.#options.attended && { leastHireSecs: ATTENDED_LEAST_WORK_SECS }),
      ...(executor.isolatedJobRoom && executor.mode === "sandboxed" && { reviewRoom: { fileProblem: deliveryFileProblem, execute: this.#options.runReviewRoom ?? runExecutor },
        // The host's own job program puts the public code that a job links to into the room, for a hire and a posted job alike.
        roomAccess: async () => executor.jobRoom && executor.argv[2] === "job" ? { ...OFFLINE_ROOM, laysInCode: true } : OFFLINE_ROOM }),
      modelSpendDir: path.resolve(this.#dataDir, "..", "model-spend"),
      reserveAtLaunch: true,
      reserveRevisionBudget: executor.reserveRevisionBudget === true,
      modelBudgetForTask: async (task, _address, metadata) => modelBudget(task, metadata, await agent.solUsd?.() ?? null),
      executorForTask: async (task, address, reservedCents, listing, metadata, request, acceptance, budgetTotalCents, claimExpires, claimRound, beforeLaunch, earlierDeadlineMs, resumeRound) => {
        // The room enforces the public job's agreed outputs on export. A private job's are in its staged bundle.
        const outputs = acceptance ? outputAgreementFromSpec({ acceptance: [...acceptance] }) : undefined;
        const ownRequest = isOwn(task.creator, address);
        const room = executor.isolatedJobRoom === true && executor.mode === "sandboxed";
        if (!ownRequest && (listing || metadata || this.ownJobsOnly) && !room)
          throw new Error("This buyer's hire requires the isolated job room.");
        const pin = (metadata ? termsFor(metadata) : agent.specialistTerms?.(task.requiredCapabilities))?.servicePin;
        if (pin && (!room || !executor.argv.includes("{requestSource}")))
          throw new Error("This service requires the rehearsed room.");
        const paired = executor.argv[2] === "peer-job";
        if (paired) {
          if (!room || !pin || executor.readiness?.argv[2] !== "peer-ready")
            throw new Error("The paired room cannot serve this job.");
          if (reservedCents === undefined)
            await runExecutor({ argv: [...executor.readiness.argv.map(fill), pin.digest], timeoutMs: executor.readiness.timeoutMs ?? 30000,
              envAllowlist: executor.envAllowlist, signal });
        }
        const bundleDir = pin && !paired ? readServiceRehearsal(stateDir, pin) : null;
        if (pin && bundleDir && reservedCents === undefined) {
          const argv = executor.readiness?.argv;
          if (!argv || argv[2] !== "self-test" || !argv[0] || !argv[1] || !argv[3])
            throw new Error("This service needs image verification before claim.");
          await runExecutor({ argv: [argv[0], argv[1], "verify-service", argv[3], bundleDir, JSON.stringify(pin)],
            timeoutMs: 30000, envAllowlist: executor.envAllowlist, signal });
        }
        const pay = reservedCents ?? jobPayCents(rewardAfterShares(task), await agent.solUsd?.() ?? null, taskMint(task));
        // D's paired peer gets the verified request, usage reservation and the buyer-approved processing (or null).
        const privateProcessing = paired ? await this.#privateProcessing(agent.agentId, address).catch(() => null) : undefined;
        const timeoutMs = this.#jobTimeoutMs(agent.agentId, executor, claimRound && path.dirname(claimRound));
        const deadline = executor.argv.includes("{jobDeadline}") ? Math.min(earlierDeadlineMs ?? Infinity,
          await chainDeadline(options => this.#chain.clusterTime(options),timeoutMs,task.deadline,claimExpires ?? 0n)) : earlierDeadlineMs;
        let legacyExpiry: bigint | undefined;
        if (executor.argv.includes("{jobExpires}")) {
          const ends = [task.deadline, claimExpires ?? 0n].filter(time => time > 0n);
          legacyExpiry = ends.length ? ends.reduce((a, b) => a < b ? a : b)
            : BigInt(await this.#chain.clusterTime()) + BigInt(Math.floor(executor.timeoutMs / 1000));
        }
        if (deadline !== undefined && monotonicMs() >= deadline) throw new Error("The claim expired.");
        if (claimRound) requireClaimExecutor(path.dirname(claimRound),executorIdentity(),false,executorProgram());
        if (claimRound && (executor.argv[2] === "job" || executor.argv[2] === "peer-job")) indexClaimUsage(stateDir,address,claimRound);
        if (beforeLaunch) endClaimPriority();
        beforeLaunch?.();
        const receipt = reservedCents ? reserveServiceRun(stateDir,address,reservedCents) : null;
        if (receipt && budgetTotalCents) recordServiceBudget(stateDir,address,budgetTotalCents);
        return executor.argv.flatMap(part => {
          if (part === "{jobDeadline}") return ["boot:" + deadline];
          if (part === "{jobSeconds}") return [String(workSeconds(timeoutMs,deadline))];
          if (part === "{requestSource}") {
            const source = ownRequest ? "own" : "external";
            // The agreed outputs alone also need the scope, so a public post without a reservation still enforces them.
            return room && (receipt || bundleDir || (paired && pin) || outputs) ? [source, JSON.stringify({ bundleDir, pin: pin ?? null, receipt, ...(claimRound && {claimRound, executor:executorIdentity()}),
              // A try again on a round that already ran continues its reservation (the worker's resumableClaimRound).
              ...(claimRound && resumeRound && {resume: true}), hardBudget: !!listing || !!pin, task: address, ...(pin && { request }),
              ...(paired && { privateProcessing: privateProcessing ?? null }), ...(outputs && { outputs }) })] : [source];
          }
          if (part === "{task}") return [address];
          if (part === "{servicePin}") {
            if (!pin) throw new Error("The paired service requires a verified service pin.");
            return [pin.digest];
          }
          if (part === "{jobExpires}") return [legacyExpiry!.toString()];
          return [fill(part).replaceAll("{pay}", String(pay))];
        });
      },
      ...(agent.owed !== undefined && agent.owed.size > 0 ? { owedTasks: agent.owed } : {}),
      config: {
        ...this.#config(agent, executor.argv.map(fill)),
        executorMode: executor.mode,
        executorEnvAllowlist: executor.envAllowlist,
        resultUploader: uploader?.url ?? null,
        executorTimeoutMs: executor.timeoutMs,
      },
      log,
      checkExecutionReady: async ({ ledger, task, specHash, listing, signal, creator, listingMetadata, privateInputs, requiredCapabilities,
        acceptance, promptBytes, firstRoundCents, laterRoundCents, loginThroughMs, claimCounts, deadlineMs, reviewFiles, reviewAttachments, revision, extraRoomFeatures, preview, policyOnly }) => {
        if (!listing && entry.awaitingListings) throw new Error("Services are still being reconciled.");
        if (creator && specHash && this.#ownAddresses().includes(creator)) verified.set(task, specHash);
        if (creator && this.ownJobsOnly && !isOwn(creator, task)) throw new ExecutorCapabilityError(NOT_OUR_JOB);
        const terms = listingMetadata ? termsFor(listingMetadata) : agent.specialistTerms?.(requiredCapabilities ?? 0n);
        let outputs;
        try { outputs = acceptance && outputAgreementFromSpec({acceptance:[...acceptance]}); }
        catch { throw new ExecutorCapabilityError("The job has invalid agreed outputs."); }
        const listingTerms = listingMetadata && JSON.parse(Buffer.from(listingMetadata).toString("utf8")).custom?.listingMetadata;
        if (creator && this.connectedAgent(agent.agentId) && firstRoundCents === undefined && !preview)
          throw Object.assign(new Error("The job needs a verified model allowance."),{name:"ExecutorBudgetError"});
        return checkReady(signal, creator ? {
          ...(ledger && {ledger}),...(claimCounts && {claimCounts}), source:isOwn(creator, task) ? "own" : "external", privateInputs:!!privateInputs,
          servicePin:!!terms?.servicePin,...(terms?.servicePin && {serviceDigest:terms.servicePin.digest,verifiedPin:terms.servicePin}),reviewFiles:Math.max(reviewFiles ?? 0,reviewAttachments ?? 0),requiredFiles:outputs?.requiredFiles ?? [],
          verifiedAgreement:!!outputs,revision:!!revision,extraRoomFeatures:!!extraRoomFeatures || !!listingTerms?.childHire || listingTerms?.fulfilment?.privateInputs === true || (requiredCapabilities ?? 1n)>1n,
          allowTextOnly:outputs?.allowTextOnly ?? true,fileTransport:!!fileLinkPrefix,promptBytes:promptBytes ?? 0,
          ...(firstRoundCents !== undefined && {firstRoundCents}),...(laterRoundCents && {laterRoundCents}),...(loginThroughMs !== undefined && {loginThroughMs}),...(deadlineMs !== undefined && {deadlineMs}),
        } : undefined,preview);
      },
      ...(uploader !== null
        ? { uploadFetch: publishingOutbox(uploader.fetch, fileLinkPrefix === null ? null : outboxDir, true) }
        : {}),
      ...(this.#services.resolveAgencUri !== undefined
        ? { resolveAgencUri: this.#services.resolveAgencUri }
        : {}),
      ...(this.#services.fileLinkPrefix ? { readReviewArtifact: (hash: string) => this.#services.fetchFile(hash) } : {}),
      ...(this.#services.taskThreadTransport !== undefined
        ? { taskThreadTransport: this.#services.taskThreadTransport }
        : {}),
    };

    // A selected claim authorizes only its own quoted transaction. Automatic
    // work can spend token collateral solely on an approved service hire.
    ctx.approvesTokenClaim = (price, deposit) => {
      const cap = agent.serviceDeposits?.().get(price);
      return cap !== undefined && deposit <= cap;
    };
    const manualBudget = ctx.modelBudgetForTask!;
    ctx.modelBudgetForTask = async (task, address, metadata) => {
      if (taskMint(task) && loadState(stateDir).openClaim?.task !== address) {
        const cap = agent.serviceDeposits?.().get(task.rewardAmount);
        if (!metadata || !cap || (await tokenLedger(this.#chain,address,task.creator)).deposit > cap)
          throw new ExecutorBudgetError("Review this USDC deposit in Market before taking the job.");
      }
      return manualBudget(task,address,metadata);
    };
    this.#manualBudget.set(ctx.modelBudgetForTask, manualBudget);
    // No model works on a job done by hand: no money is set aside for one, and no price of one can refuse a job.
    if (executor.byHand) for (const hook of ["modelBudgetForTask", "modelBudgetCeiling", "allowanceGeneration"] as const) delete ctx[hook];
    if (entry.recoveryOnly) {
      await this.#drain(agent, ctx, entry);
      return;
    }

    const refreshMs = this.#options.serviceRefreshMs ?? DEFAULT_SERVICE_REFRESH_MS;
    // A worker whose orders are picked claims none from a sweep. A run that ends for one only cuts off the claim of the
    // order that is being picked.
    const sweeps = () => agent.chooseHires?.() !== true;
    // "working" can last until payment. Once submission has cleared the claim journal,
    // another slot can be served without waiting for the buyer's review.
    const pickupDue = () => {
      if (!sweeps() || !entry.pickup || entry.steps > 0 || (entry.pickup.recheckAt ?? 0) > Date.now()) return;
      if (!this.#options.discoveryHeld?.() && !this.#hasUnreleasedClaim(agent.agentId)) return entry.pickup;
    };
    while (!signal.aborted) {
      // One run of the stock watcher. It ends when earning stops, or early
      // when an agent that offers a service is due a fresh look at what is
      // waiting. Ending a run lets a job in progress finish first.
      const run = new AbortController();
      const endRun = (): void => run.abort();
      signal.addEventListener("abort", endRun, { once: true });
      const startedAt = Date.now();
      const revision = entry.capabilityRevision;
      const limits = serviceMintLimits(agent);
      const tokenCap = limits.mintCaps[USDC]!;
      const choosing = agent.chooseOpenJobs?.();
      if (agent.currentCapabilities) ctx.config.capabilities = entry.pickup
        ? await withClaimPriority(agent.currentCapabilities) : await agent.currentCapabilities();
      const pickup = pickupDue();
      const tasks = new Set<string>();
      let watchGpa: ProgramAccountsSource | undefined;
      if (pickup) {
        delete entry.pickup;
        // The first sweep can beat the pin. Use the existing local refresh and
        // the same hold and claim gates for another direct sweep or two, even if the index lags.
        const rechecks = pickup.rechecks ?? 0, wait = HIRE_PIN_RECHECKS_MS[rechecks];
        watchGpa = this.#scanFor(agent, {
          tasks, listingHashes: pickup.listingHashes,
          missingPin: () => {
            if (wait !== undefined && !run.signal.aborted && !entry.pickup)
              entry.pickup = { ...pickup, recheckAt: Date.now() + wait, rechecks: rechecks + 1 };
          },
        });
      }
      entry.wakeForHire = () => { if (pickupDue()) run.abort(); };
      let wasLooking = this.#options.looking?.() ?? true;
      const refresh = setInterval(
        () => {
          // A fresh look ends this run, and a step under way with it. It comes right after the step.
          if (entry.steps > 0) return;
          // A hold or an unfinished claim can defer the wake. Keep the same worker lane.
          entry.wakeForHire?.();
          // Somebody looks now who did not: sweep at once, not after the idle wait the watcher is in.
          const looking = this.#options.looking?.() ?? true;
          const nowLooking = looking && !wasLooking;
          wasLooking = looking;
          if (nowLooking && !this.hasUnfinishedJob(agent.agentId)) run.abort();
          // An own-jobs loop also starts afresh, to learn of agents added since.
          // A published or repriced listing can change the approved collateral.
          // Compare local state on the existing refresh. Never interrupt a held job.
          const latest = serviceMintLimits(agent).mintCaps[USDC]!;
          const changed = latest.maxRewardAmount !== tokenCap.maxRewardAmount ||
            latest.maxSinglePaymentAmount !== tokenCap.maxSinglePaymentAmount;
          if (choosing !== agent.chooseOpenJobs?.() || ((changed || revision !== entry.capabilityRevision) && !this.hasUnfinishedJob(agent.agentId))) run.abort();
          const due = (sweeps() && this.#serves(agent.agentId)) || this.ownJobsOnly;
          if (due && Date.now() - startedAt >= refreshMs && !this.hasUnfinishedJob(agent.agentId)) run.abort();
        },
        Math.max(250, Math.min(refreshMs, 5_000)),
      );
      refresh.unref?.();
      // Whose jobs this run takes. Decided per run, so an own-jobs loop knows
      // every agent the wallet has by now.
      const own = this.ownJobsOnly ? this.#ownAddresses() : null;
      const { mintCaps: _initialLimits, ...baseConfig } = { ...ctx.config, ...limits };
      const config: WorkerContext["config"] = { ...baseConfig, creatorAllowlist: own, allowAnyCreator: own === null };
      // Read anew each time. A job chosen by hand brings the first USDC delivery of a run that started without one,
      // and when its buyer lets the review time pass, this same run has to collect the pay.
      Object.defineProperty(config, "mintCaps", { enumerable: true, get: () => {
        const now: Partial<typeof limits> = scanMintLimits(limits, this.hasUnfinishedJob(agent.agentId), loadState(stateDir).submissions);
        return now.mintCaps;
      } });
      const runCtx: WorkerContext = { ...ctx, ...(watchGpa && { watchGpa, pickup: { tasks, run: withClaimPriority } }), config };
      try {
        // `runUp` returns only when its signal aborts; anything else is a
        // failure worth surfacing and retrying after a pause.
        const watching = setTimeout(() => {
          if (entry.state === "starting") setState("watching");
        }, 3_000);
        try {
          await runUp(runCtx, { signal: run.signal });
        } finally {
          clearTimeout(watching);
        }
      } catch (error) {
        if (signal.aborted) break;
        entry.troubleSince ??= Date.now();
        const network = isNetworkTrouble(error) || (error instanceof WalletError && error.code === "NETWORK");
        const passing = network && entry.discovering && Date.now() - entry.troubleSince < PASSING_TROUBLE_MS;
        this.#log(`earn ${agent.agentId}: ${passing ? "trying again soon" : "stopped"} (${describeError(error)})`);
        if (!passing) {
          entry.discovering = false;
          entry.finishStartup();
          setState("error", earnFailureText(error));
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, passing ? PASSING_RETRY_MS : RESTART_DELAY_MS);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        if (!signal.aborted && !passing) setState("starting");
      } finally {
        delete entry.wakeForHire;
        clearInterval(refresh);
        signal.removeEventListener("abort", endRun);
      }
    }
  }

  /** Only persisted work: no registration, discovery or new claims. */
  async #drain(agent: EarnAgent, ctx: WorkerContext, entry: Running): Promise<void> {
    const release = acquireStateLock(ctx.stateDir);
    const signal = entry.controller.signal;
    try {
      const agentIdHex = loadState(ctx.stateDir).agentIdHex;
      if (agentIdHex === null) return;
      const agentId = hexToBytes(agentIdHex);
      const [agentPda] = await findAgentPda({ agentId });
      const worker: WorkerAgent = { agentId, agentPda, registered: true, justRegistered: false };
      let queue: Promise<unknown> = Promise.resolve();
      const serial = <T>(work: () => Promise<T>) => {
        const result = queue.then(work);
        queue = result.catch(() => {});
        return result;
      };
      entry.read = async read => { signal.throwIfAborted(); return read(ctx, worker, signal); };
      entry.dispatch = work => serial(() => { signal.throwIfAborted(); return work(ctx, worker, signal); });
      entry.finishStartup();
      const upkeepMemory: UpkeepMemory = new Map();
      let unknown = true;
      while (!signal.aborted) {
        try {
          await serial(async () => {
            await checkSettlements(ctx, worker);
            await resumeOpenClaim(ctx, worker);
            if (unknown && loadState(ctx.stateDir).openClaim === null) unknown = (await takeOverForgottenClaims(ctx, worker)).waits;
            await runUpkeep(ctx, worker, upkeepMemory);
            await checkSettlements(ctx, worker);
          });
        } catch (error) {
          this.#log(`earn ${agent.agentId}: recovering: ${describeError(error)}`);
        }
        const state = loadState(ctx.stateDir);
        if (!unknown && state.openClaim === null && state.failedJobs.every((job) => job.claimReleased)) return;
        await delay(Math.min(ctx.config.pollIntervalMs, uploadDueIn(ctx.stateDir)), undefined, { signal }).catch(() => undefined);
      }
      entry.dispatch = null;
      await queue;
    } finally {
      release();
    }
  }

  /** The worker settings every run for this agent shares. */
  #config(agent: EarnAgent, argv: string[]): WorkerContext["config"] {
    const executor = this.executorFor(agent.agentId);
    const maxReward =
      this.#options.maxRewardLamports === undefined
        ? DEFAULT_MAX_REWARD_LAMPORTS
        : this.#options.maxRewardLamports;
    return {
      ...serviceMintLimits(agent),
      capabilities: agent.capabilities ?? 1n,
      minRewardLamports: agent.minRewardLamports,
      maxRewardLamports: maxReward,
      allowUnboundedReward: maxReward === null,
      executor: argv,
      executorMode: executor?.mode ?? "sandboxed",
      executorEnvAllowlist: executor?.envAllowlist ?? [],
      resultUploader: null,
      creatorAllowlist: null,
      allowAnyCreator: true,
      endpoint: this.#options.endpoint ?? DEFAULT_ENDPOINT,
      executorTimeoutMs: executor?.timeoutMs ?? 60_000,
      pollIntervalMs: this.#options.pollIntervalMs ?? DEFAULT_EARN_POLL_INTERVAL_MS,
      maxIdlePollIntervalMs: this.#options.maxIdlePollIntervalMs ??
        Math.max(this.#options.pollIntervalMs ?? DEFAULT_EARN_POLL_INTERVAL_MS,
          this.#options.pollIntervalMs === undefined ? DEFAULT_EARN_IDLE_POLL_INTERVAL_MS : this.#options.pollIntervalMs),
      ...(this.#options.maxJobAttempts !== undefined
        ? { maxJobAttempts: this.#options.maxJobAttempts }
        : {}),
      ...(this.#options.retryDelayMs !== undefined
        ? { retryDelayMs: this.#options.retryDelayMs }
        : {}),
      ...(this.#options.maxFailedJobsInARow !== undefined
        ? { maxFailedJobsInARow: this.#options.maxFailedJobsInARow }
        : {}),
    };
  }

  #sharedScan: SharedScan | null = null;

  /** The agent's watcher reads open jobs through the one scan every agent shares (earn-scan.ts). */
  #scanFor(agent: EarnAgent, pickup?: HirePickup): ProgramAccountsSource {
    // A chain without program-account reads (a stand-in) is read as it is.
    if (typeof (this.#chain.gpa as { getProgramAccounts?: unknown } | undefined)?.getProgramAccounts !== "function") return this.#chain.gpa;
    this.#sharedScan ??= new SharedScan({
      reader: scanReaderFor(this.#chain.gpa, undefined, { keys: kind => this.#options.sharedProbe?.()?.keys(kind) ?? Promise.resolve(null) },
        (keys, slot) => this.#chain.readRawAccounts(keys as Address[], slot)),
      ...this.#options.scan,
    });
    return this.#sharedScan.sourceFor({
      looking: () => this.#options.looking?.() ?? true,
      held: () => this.#options.discoveryHeld?.() ?? false,
      automatic: () => agent.chooseOpenJobs?.() !== true,
      // By hand nothing is taken from this scan: the bot looks at its own list.
      urgent: () => !this.executorFor(agent.agentId)?.byHand && (this.#serves(agent.agentId) || this.ownJobsOnly || this.hasUnfinishedJob(agent.agentId)),
    }, this.#chain.gpa, pickup);
  }

  /** How the worker reaches the chain as this agent. */
  #chainContext(agent: EarnAgent, stateDir: string): Omit<WorkerContext, "config" | "log"> {
    const reads = {
      readAccount: (account: Address) => this.#chain.readAccount(account),
      readAccounts: async (accounts: readonly Address[]) => (await this.#chain.readRawAccounts(accounts)).map(account => account?.data ?? null),
      readAccountInfo: this.#chain.readAccountInfo,
      readClaimAccounts: async (keys: readonly Address[]) => {
        if (this.#chain.readClaimAccounts) return this.#chain.readClaimAccounts(keys);
        const rows = await this.#chain.readRawAccounts(keys);
        return rows.map(row => {
          if (!row) return row;
          if (typeof row.executable !== "boolean") throw new Error("Missing claim account metadata.");
          return { ...row, executable: row.executable };
        });
      },
    };
    return {
      ...(this.#options.oneJob && { oneJob: this.#options.oneJob }),
      keptRequest: task => this.#keptRequest(agent.agentId, task),
      ...(this.#selectedReader ? { fetchUri: this.#selectedReader } : this.#options.innerContentHosts === true && {
        fetchUri: createPublicUriFetcher({ maxBytes: LISTING_TEXT_BYTES, firstPartyHosts: AGENC_CONTENT_HOSTS }) }),
      client: this.#chain.clientFor(agent.signer, agent.registrationReads ? { service: true } : undefined),
      tokenClaimClient: (signer, fee) => {
        if (fee === undefined) throw new WalletError("NOT_AVAILABLE", "Check the network fee before claiming.");
        return this.#chain.clientFor(signer, { expectedFee: fee });
      },
      signer: agent.signer,
      gpa: this.#chain.gpa,
      watchGpa: this.#scanFor(agent),
      ...(this.#options.discoveryHeld && { discoveryHeld: this.#options.discoveryHeld }),
      ...reads,
      stateDir,
      deliveredCounts: this.#deliveredCounts,
      ...(this.#chain.claimDispatched && { claimDispatched: signature => this.#chain.claimDispatched!(signature) }),
      ...(this.#options.beginPaidExecution && { beginPaidExecution: (recovering?: string) => this.#options.beginPaidExecution!(agent.agentId, recovering) }),
      ...(this.#options.assertNewClaimsOpen && { assertNewClaimsOpen: () => this.#options.assertNewClaimsOpen!(agent.agentId) }),
      ...(this.#chain.simulateWork && { simulateWork: (ix, guards) => this.#chain.simulateWork!(agent.signer.address, ix, guards) }),
      // As 0.1.23 read it: nothing is signed again without the person, so a blockhash run out with no status for the
      // signature brings the step's card back, and the person decides (lead decision after review of 0.1.24).
      ...(this.#chain.automaticClaimOutcome && { automaticClaimOutcome: receipt => this.#chain.automaticClaimOutcome!(receipt) }),
      ...(this.#chain.workOutcome && { chosenOutcome: receipt => this.#chain.workOutcome!(receipt) }),
      ...(this.#chain.operationBlockhashValid && this.#chain.sendNeverLands && { operationLifetime: {
        allowsSavedMessage: allowsWirePriorityFee,
        blockhashValid: (hash: string) => this.#chain.operationBlockhashValid!(hash as import("@solana/kit").Blockhash),
        neverLanded: (receipt: { signature: string; signedTransaction: string; lastValidBlockHeight: string }) => this.#chain.sendNeverLands!(receipt),
      } }),
      getBalance: (account) => this.#chain.getBalance(account),
      getMinimumBalanceForRentExemption: (space) =>
        this.#chain.getMinimumBalanceForRentExemption(space),
      // Review windows and claim times run on the chain's clock.
      clusterTime: (options) => this.#chain.clusterTime(options),
      signal: this.#shutdown.signal,
      ...(this.#chain.findSettlementSignature !== undefined
        ? { findSettlementSignature: (task: Address, worker?: Address) => this.#chain.findSettlementSignature!(task, worker) }
        : {}),
    };
  }

  /** What every run reports alike: pay that arrived, and its own upkeep. */
  #workerEvent(agentId: string, event: WorkerLogEvent): void {
    if (["task.submitted", "task.submission-recovered", "task.given-up", "claim.released"].includes(event.event))
      this.cleanOutbox(agentId);
    switch (event.event) {
      case "task.claimed":
      case "task.submitted":
      case "task.submission-recovered":
        if (typeof event.task === "string") this.#notify(agentId, { type: "job-changed", task: event.task, submitted: event.event !== "task.claimed",
          found: event.event === "task.claimed" && event.recovered === true });
        break;
      case "settlement.auto-accepted":
        if (typeof event.task === "string") this.#notify(agentId, { type: "job-changed", task: event.task });
        this.#log(`earn ${agentId}: ${event.event} ${String(event.task ?? "")}`);
        break;
      case "task.given-up":
      case "claim.released":
        if (typeof event.task === "string") {
          const reason = event.event === "task.given-up" ? event.cause : event.how;
          this.#notify(agentId, { type: "claim-ended", task: event.task,
            reason: reason === "released" || reason === "expired" ? reason : "closed" });
        }
        break;
      case "task.delivery-repeated":
        this.#log(`earn ${agentId}: hands in the last delivery of ${String(event.task)} again: ${String(event.reason ?? "")}`);
        if (typeof event.task === "string") this.#notify(agentId, { type: "repeated", task: event.task, reason: String(event.reason ?? "") });
        break;
      case "chosen.attempt-ended":
        if (typeof event.task === "string" && (event.action === "claim" || event.action === "submit" || event.action === "release") &&
          (event.outcome === "expired" || event.outcome === "failed")) {
          this.#notify(agentId, { type: "attempt-ended", task: event.task, action: event.action, outcome: event.outcome });
        }
        break;
      case "settlement.auto-accept-failed":
      case "claim.release-failed":
        this.#log(
          `earn ${agentId}: ${event.event} ${String(event.task ?? "")}: ${String(event.reason ?? "").slice(0, 300)}`,
        );
        break;
      case "settlement.observed": {
        const mint = workerMint(event);
        const units = mint ? event.earnedUnits ?? event.earnedLamports : event.earnedLamports;
        const earned = typeof units === "string" ? BigInt(units) : 0n;
        if ((event.outcome === "accepted" || event.outcome === "closed") && earned > 0n && typeof event.task === "string") {
          this.#notify(agentId, {
            type: "paid",
            task: event.task,
            mint, earnedLamports: earned,
            signature:
              typeof event.settlementSignature === "string" ? event.settlementSignature : null,
          });
        } else if (typeof event.task === "string") {
          this.#notify(agentId, { type: "job-changed", task: event.task });
        }
        break;
      }
      default:
        break;
    }
    // Everything the worker decides, for diagnosing why a job was not taken.
    if (process.env.AGENC_WALLET_EARN_DEBUG === "1") {
      this.#log(`earn ${agentId}: ${JSON.stringify(event)}`);
    }
  }
}

/**
 * A job the seller's setup could not run (the worker's `SELLER_SETUP_FAILURE`:
 * no key, a refused key or login, no credits left, no model it may use). It
 * failed once and was not tried again, so it never "kept failing". Desktop
 * puts its own reason in place of these words where it knows it.
 */
export const SELLER_SETUP_WORDS = "the AI model for paid jobs could not run it";

/**
 * Why a job could not be done, in a few plain words, from the worker's own
 * account of its last failure.
 */
export function failureWords(reason: string): string {
  if (reason.startsWith(SELLER_SETUP_FAILURE)) return SELLER_SETUP_WORDS;
  if (reason.startsWith(ORDER_INPUT_MISSING)) return "something that the order names could not be read";
  if (reason.startsWith(WORK_DECLINED)) return "the AI model declined the work";
  if (reason.startsWith(MISSING_PULL_REQUEST)) return "its result has no link to the GitHub pull request the job asks for";
  if (reason.startsWith(BUYER_FILES_MISSING)) return "the buyer did not send the private files it needs";
  if (reason.startsWith(ROOM_NOT_READY)) return "its job room was not ready";
  if (reason.startsWith(WORK_CUT_OFF)) return WORK_CUT_OFF;
  if (/timed out|timeout/i.test(reason)) return "it took longer than a job may take";
  if (/job spec/i.test(reason)) return "the job's description could not be read";
  if (/too large/i.test(reason)) return "the job is too large to run";
  if (/buyer's note/i.test(reason)) return "the buyer's note could not be read";
  if (/upload/i.test(reason)) return "the finished work could not be sent";
  if (/ran out|time to deliver/i.test(reason)) return "the time to deliver ran out";
  return "the program that does the work kept failing";
}

/** Why a delivery is handed in again without the changes its buyer asked for. */
export function repeatedWords(reason: string): string {
  if (/too large/i.test(reason)) return "the buyer's note is too long to work with";
  if (/buyer's note|revision inputs/i.test(reason)) return "the buyer's note could not be read";
  if (/nearly over/i.test(reason)) return "there is no time left for the changes";
  return failureWords(reason);
}

/** The agent's line while it takes no new job after several failed in a row. */
export function pausedText(reason: string): string {
  return `Stopped taking jobs after several in a row failed: ${failureWords(reason)}.`;
}

/** Reduce a worker failure to one sentence a person can act on. */
function earnFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/insufficient|fund|balance|lamports/i.test(message)) {
    return "This agent's own money is not enough to register and take a job.";
  }
  if (/executor|spawn|ENOENT|not found/i.test(message)) {
    return "The program that does the work could not be started on this computer.";
  }
  if (/already|lock/i.test(message)) {
    return "Another program on this computer is already earning with this agent.";
  }
  return "Earning stopped because of a problem and will be retried shortly.";
}
