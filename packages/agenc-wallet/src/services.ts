import { reviewBeforeFunding, WordCheckError, type WordQuestion, type WordAnswer } from "./contentReview.js";
import { SCANNER_RULES } from "./marketScan.js";
import { hostedJobSpec, jobTitle, JOB_SUMMARY_MAX } from "./hosted-job-spec.js";
import { ExchangeRelay } from "./exchange-relay.js";
import { briefDeliverable as jobDeliverable, parseJobBrief } from "@tetsuo-ai/agenc-worker";
import { DELIVERY_UNREAD_WORDS, type DeliveryUnread, type JobTerms } from "./client/types.js";
// Everything the wallet needs from OUTSIDE the chain, behind one interface:
// the catalog of services, moderation attestations, job-spec hosting and
// delivery storage. The hosted implementation talks to the public AgenC
// services; the sandbox supplies an in-process one.
//
// None of these services is trusted with money. They can refuse or be down
// (the wallet then waits or refunds); they cannot move funds, and every hash
// they return is re-checked here against what the chain recorded.
import { createHash } from "node:crypto";
import type { Address, KeyPairSigner } from "@solana/kit";
import { MISSING_STATUSES, probeCandidates, type FetchedResult, type ReadCheck } from "./delivery-readability.js";
import { AGENC_CONTENT_HOSTS, isAgencContentUri, createPublicUriFetcher, isDefiniteHttpRefusal, JobSpecUnreachableError, RELEASE_LANDING_MARGIN_SECS, type UploadFetch, type UriFetcher } from "@tetsuo-ai/agenc-worker";
import { taskThread, values } from "@tetsuo-ai/marketplace-sdk";
import { abortableTransport, usesScopedRequests } from "./transport-scope.js";
import { WalletError } from "./errors.js";
import type { DetailsCache } from "./listing-details.js";
import { hostedDiscovery } from "./hosted-discovery.js";
import { requestJson, record, safeAddress, tidyText } from "./hosted-http.js";
import { retryDelay } from "./rpc-limit.js";
import { isJobSpecText } from "./job-spec-text.js";
import { approvedPrivateInputs } from "./private-inputs.js";
import type { ServiceState } from "./client/discovery.js";
import { version } from "../package.json";
export { tidyText } from "./hosted-http.js";

/**
 * How much of what a provider published about a service is known. "ready":
 * it was read and is the text the listing committed to (it may still say
 * nothing). "loading": it is being read. "unavailable": it could not be read,
 * or what was read is not what the listing committed to.
 */
export type DetailsState = "ready" | "loading" | "unavailable";

/** One service as a catalog source reports it (chain-shaped, not display). */
export interface CatalogRow {
  fulfilment?: import("./listing-details.js").FulfilmentTerms;
  listingVersion?: string;
  maxOpenJobs?: number;
  operatorFeeBps?: number;
  operator?: string | null;
  listing: Address;
  state?: ServiceState;
  /** When the seller's computer last said that it can work (Unix milliseconds). Null: not within seven days. Left out: the list does not say. */
  lastReport?: number | null;
  /** The provider profile is waiting for sibling listings on a cold ID lookup. */
  recordPending?: boolean;
  providerAgent: Address;
  name: string;
  category: string | null;
  /** One or two sentences for a list. */
  summary: string | null;
  /** The provider's whole description, as plain text. */
  description: string | null;
  tags: string[];
  /** What the provider asks a buyer to send. */
  inputs: string[];
  /** What the provider says a buyer gets. */
  outputs: string[];
  /** The provider's own terms, one plain line each. */
  terms: string[];
  details: DetailsState;
  mint?: string | undefined;
  priceLamports: bigint;
  /** Average rating 1..5, or null when unrated. */
  rating: number | null;
  ratingCount: number;
  jobsDone: number;
  deliverySecs: number | null;
  /**
   * The hash of the description the service committed to, as lowercase hex,
   * or null when it is not known. A finished job's own record names it.
   */
  specHashHex: string | null;
}

/** Apply the requested margin to the simulation, then cap the supplied unit
 * price against that limit before the moderator signs the payment. */
export interface ModerationBudgetRequest {
  computeUnitPriceMicroLamports: string;
  marginPercent: number;
  maxPriorityFeeLamports: string;
}

export interface AttestTaskInput {
  computeBudget?: ModerationBudgetRequest;
  task: Address;
  jobSpecHashHex: string;
  jobSpec: Record<string, unknown>;
  /** Where the request was published (see {@link MarketServices.publishJobSpec}). */
  jobSpecUri: string;
  /** The wallet that pays for the approval: the one that posted the job. */
  payer: Address;
}

export interface AttestListingInput {
  computeBudget?: ModerationBudgetRequest;
  listing: Address;
  /** The canonical hash of `spec`, as committed in the listing on-chain. */
  specHashHex: string;
  /** The listing's advertised description (see {@link buildListingSpec}). */
  spec: Record<string, unknown>;
  /** Where the description was published (see {@link MarketServices.publishListing}). */
  specUri: string;
  /** The wallet that pays for the approval: the one that offers the service. */
  payer: Address;
}

export interface PublishListingInput {
  /** The listing's advertised description (see {@link buildListingSpec}). */
  spec: Record<string, unknown>;
  /** The canonical hash of `spec`: what the listing commits to on-chain. */
  specHashHex: string;
  /** The wallet that offers the service. It signs the upload. */
  signer: KeyPairSigner;
}

export interface PublishJobInput {
  terms?: JobTerms;
  /**
   * The name of the service being hired, or a posted request's own short title. This, the request and every check
   * are in the form the marketplace publishes them (`normalizeJobSpecText`), as the wallet quoted them.
   */
  title: string;
  /** What the buyer wants done, in their words. */
  request: string;
  /** Checks the delivery has to pass. */
  acceptance: readonly string[];
  /** The service hired, or null for a request posted for anyone to take. */
  listing: Address | null;
  /** The wallet that pays for the job. It signs the upload. */
  signer: KeyPairSigner;
}

/** A job's request as it was published: what a provider will read. */
export interface PublishedJob {
  /** The request in the marketplace's own shape. The hash commits to exactly this. */
  spec: Record<string, unknown>;
  /** Canonical hash of `spec`: the value the hire commits to on-chain. */
  hashHex: string;
  /** Where it can be read. */
  uri: string;
}

/**
 * An approval that passed and is waiting to be paid for: the approver's
 * transaction, which the wallet checks, signs and sends (see approval.ts).
 * It comes from outside and is not trusted until checked.
 */
export interface ApprovalPayment {
  /** The transaction as the approver sent it: signed by it, not yet by the payer. */
  transaction: Uint8Array;
  /** The approver the service says signed it. */
  moderator: Address;
}

/** How the earn side publishes a delivery so the buyer can fetch it. */
export interface ResultUploader {
  /** Passed to the worker runtime as `resultUploader`. */
  url: string;
  /** Passed to the worker runtime as `uploadFetch`. */
  fetch: UploadFetch;
}

export interface MarketServices {
  /** No signer, quote, address or upload. Null means the check did not answer. */
  checkWords(input: WordQuestion): Promise<WordAnswer | null>;
  /** Whether a local draft refusal still uses the scanner's current rules. */
  sameScannerRules?(): Promise<boolean>;
  /** The hosted publisher expands the plain brief before hashing it. */
  jobPayload?(input: Omit<PublishJobInput, "signer">): Record<string, unknown>;
  /** Original public metadata only, never a reconstruction from a display row. Waits a moment for a read under way. */
  servicePayload?(hash: string): Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  readonly exchangeRelay?: ExchangeRelay;
  /**
   * Hireable offers. For discovery, keep all listing IDs until the caller has filtered
   * them, but only read descriptions that can match the supplied constraints.
   */
  listServices(filters?: { listing?: string; provider?: string; state?: ServiceState; maxLamports?: bigint }): Promise<CatalogRow[]>;
  /** Payment candidates from the public history, including compacted jobs. */
  settlements?: import("./settlement-index.js").ReadPayments;
  /**
   * The jobs a provider agent finished, by their task addresses, as the
   * marketplace's own record lists them. Only the attribution is taken from
   * here: whether each job was finished and paid, and by whom, is read from
   * its own record on the chain (records.ts). Throws when the list cannot be
   * read right now. Absent where the network keeps no such list.
   */
  finishedJobs?(provider: Address, completed?: number, round?: symbol): Promise<string[]>;
  /**
   * Attestation signers this wallet accepts besides the cluster's own
   * moderation authority, most preferred first.
   */
  trustedModerators(): Promise<Address[]>;
  /** Ask for a listing to be attested when no accepted attestation exists. */
  acquireListingAttestation(listing: Address): Promise<void>;
  /**
   * Publish the description of a service this wallet offers where anyone can
   * read it, and return that address: it is what the listing points at. Null
   * when this network has nowhere to publish it, and a service cannot be
   * offered then. Publishing the same description again gives the same
   * address.
   */
  publishListing(input: PublishListingInput): Promise<string | null>;
  /**
   * Publish a job's request where providers can read it, in the shape the
   * marketplace's workers expect. Nothing is paid and nothing is on-chain
   * yet: the hire then commits to the hash returned here. Publishing the same
   * request again gives the same result.
   */
  publishJobSpec(input: PublishJobInput): Promise<PublishedJob>;
  /**
   * Have a listing approved for exactly its published description, so buyers
   * can hire it. The listing must already exist on-chain with this hash.
   * Returns the approval to pay for, or null when it is already recorded.
   */
  attestListing(input: AttestListingInput): Promise<ApprovalPayment | null>;
  /**
   * Have a job's published request approved for exactly
   * `(task, jobSpecHashHex)`. Returns the approval to pay for, or null when
   * it is already recorded.
   */
  attestTask(input: AttestTaskInput): Promise<ApprovalPayment | null>;
  /**
   * Fetch a delivery. `resultData` is the 64-byte pointer the provider
   * recorded with the job. Returns bytes or a file description only when the bytes hash to
   * `proofHashHex`; otherwise null, after telling `onMiss` why when asked.
   */
  fetchResult(input: {
    proofHashHex: string;
    resultData: Uint8Array;
    onMiss?: (why: DeliveryMiss, workerIssue?: ReadCheck["workerIssue"]) => void;
    confirmMissing?: boolean;
    /** Only the person's explicit read or confirmation of this delivery may contact its host. */
    openExternal?: boolean;
    /** Only for an explicit Save. Previews and payment checks get metadata alone. */
    includeFileBytes?: boolean;
  }): Promise<FetchedResult | null>;
  /**
   * Delivery publishing for an agent that earns, or null when unavailable. `agentPda` gives the agent's registration, for
   * a delivery and its files only: every wallet reads those from the marketplace registry too, so they go there while the
   * store's route is away. The evidence of a dispute is read from the store alone. So is a buyer's note by the people who
   * rule: it may go to the registry as well (`PublishOptions.elsewhere`), and still has to reach the store.
   */
  resultUploader(signer: KeyPairSigner, agentPda?: () => Promise<Address | undefined>): ResultUploader | null;
  /**
   * What a file's sha-256 is added to, to make its address in the delivery
   * store. Null when this network has nowhere to keep a delivery's files:
   * a delivery is then text only.
   */
  fileLinkPrefix: string | null;
  /**
   * A file that came with a delivery, by its sha-256. The bytes are checked
   * against it; anything else, and a file that cannot be had, is null. The
   * file is fetched by hash from the configured store and registry, never
   * from an address a delivery names. A null result without an explicit
   * reason is inconclusive.
   */
  fetchFile(sha256Hex: string, onMiss?: (why: DeliveryMiss) => void): Promise<Uint8Array | null>;
  /**
   * One read of a file by its sha-256 that tells apart what answered (0.1.30): the bytes (checked against the hash),
   * the store saying it has no such file (404, 410), other bytes, and a store that could not be asked (5xx, 429, a
   * lost connection, a timeout, a file over the size cap). Used only by the read-back of published evidence.
   */
  probeFile?(sha256Hex: string, timeoutMs: number): Promise<FileProbe>;
  fetchReviewEvidence?(uri: string, hash: string, openExternal?: boolean): Promise<Uint8Array | null>;
  /**
   * A verified copy anywhere wins. Otherwise the configured stores decide.
   */
  probeDelivery?(input: { proofHashHex: string; resultData: Uint8Array }): Promise<Pick<ReadCheck, "state" | "reason" | "workerIssue">>;
  /** Resolver for `agenc://` job-spec addresses the earn side may meet. */
  resolveAgencUri?: UriFetcher;
  /**
   * Publish a buyer's change request where the provider can read it. The
   * request's hash is what goes on-chain; this delivers the words. Absent
   * when the network has no message host, and asking for changes is then
   * unavailable.
   */
  postChangeRequest?(envelope: taskThread.TaskThreadEnvelope, signer: KeyPairSigner, options?: PublishOptions): Promise<void>;
  /** The message host the earn side reads change requests from. */
  taskThreadTransport?: ReturnType<typeof taskThread.createContentTransport>;
}

/** What one read of a published file found (see `MarketServices.probeFile`). */
export type FileProbe =
  | { state: "found"; bytes: Uint8Array }
  | { state: "missing" }
  | { state: "other" }
  | { state: "unreachable" };

/** Set on an upload answer the store confirmed: its sha256, byte count and public address are ours (0.1.30). */
export const STORE_CONFIRMED_HEADER = "x-agenc-store-confirmed";
/** Set on an upload answer when only the registry has the bytes. */
const REGISTRY_ONLY_HEADER = "x-agenc-registry-only";

/**
 * One time budget for every read-back of one decision. It counts only re-reading: the waits between reads and the
 * reads after the first one of each item. Upload time and each item's first read do not count.
 */
export interface ReadBackBudget {
  ms: number;
  usedMs: number;
}

export function newReadBackBudget(ms = READ_BACK_TOTAL_MS): ReadBackBudget {
  return { ms, usedMs: 0 };
}

/** What one read of a file may take: 3 s, and 1 s more for every 64 KiB of the file (3 s for a note, 7 s for 256 KiB). */
export function readTimeoutMs(size: number): number {
  return READ_BACK_READ_MS + 1000 * Math.floor(size / 65_536);
}

export interface PublishOptions {
  log?: (line: string) => void;
  /** Shared by every item of one decision; one is made for a call that has none. */
  budget?: ReadBackBudget;
  /** Told when an item is published: whether its public copy was read back (false: the store confirmed it only). */
  published?: (hash: string, readBack: boolean) => void;
  /** While the store's route is away the bytes may go to the registry, where every wallet reads them too. Told of each item that is only there. */
  elsewhere?: (hash: string) => void;
  /** Until when (unix ms) somebody waits for this: a silent route gets a quarter of that before the registry is asked beside it. */
  by?: number;
  /** Ends an upload that nobody waits for any more. */
  signal?: AbortSignal;
}

/**
 * The store has not got a note or a file. `away`: it did not say anything about these bytes, so the same ones can go there
 * later. `refused`: it said no to them. `unread`: it took them, and they could not be read back.
 */
export class NotInStore extends WalletError {
  constructor(readonly why: "away" | "refused" | "unread", readonly status?: number) {
    super("NETWORK", "The published evidence could not be read back. Try again.");
  }
}

async function probeOnce(services: MarketServices, hash: string, timeoutMs: number): Promise<FileProbe> {
  if (services.probeFile) return services.probeFile(hash, timeoutMs).catch((): FileProbe => ({ state: "unreachable" }));
  // A store without a probe: a miss is a miss, bytes that do not match are other bytes.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const bytes = await Promise.race([
      services.fetchFile(hash),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    if (!bytes) return { state: "missing" };
    return sha256Hex(bytes) === hash ? { state: "found", bytes } : { state: "other" };
  } catch {
    return { state: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Publish bytes and check the public read path before committing a fingerprint or referencing a file.
 * The upload goes first: a GET of a file's public address before its upload can leave a cached 404 at the store's
 * edge for minutes. An upload that fails is then checked against the store (exactly these bytes there means
 * published). After an upload the store confirmed, the read-back forgives only "the store says not found" (its
 * public copy may not be served yet); other bytes and a store that cannot be asked fail. The upload is never
 * repeated, and every read-back of one decision shares one time budget.
 */
export async function publishReviewBytes(
  services: MarketServices,
  signer: KeyPairSigner,
  bytes: Uint8Array,
  options: PublishOptions = {},
): Promise<string> {
  const uploader = services.resultUploader(signer, options.elsewhere && (async () => undefined));
  if (!uploader) throw new WalletError("NOT_AVAILABLE", "This network has nowhere to publish evidence.");
  const hash = sha256Hex(bytes);
  const failed = new NotInStore("unread");
  const budget = options.budget ?? newReadBackBudget();
  const readTimeout = readTimeoutMs(bytes.length);
  let response: Response | null = null;
  let thrown: unknown = null;
  try {
    response = await abortableTransport(options.signal, () => uploader.fetch(uploader.url, { method: "POST", body: Uint8Array.from(bytes) }, options.by));
  } catch (error) {
    options.signal?.throwIfAborted();
    thrown = error;
  }
  if (response?.headers.get(REGISTRY_ONLY_HEADER) === "1") {
    options.elsewhere?.(hash);
    return hash;
  }
  if (!response?.ok) {
    // The upload route may be down or busy while the store has the file: a resend still works.
    const there = await probeOnce(services, hash, readTimeout);
    if (there.state === "found") {
      options.published?.(hash, true);
      return hash;
    }
    if (thrown !== null) throw thrown;
    throw new NotInStore(routeAway(response!, Infinity) || !isDefiniteHttpRefusal(response!.status) ? "away" : "refused", response!.status);
  }
  const confirmed = response.headers.get(STORE_CONFIRMED_HEADER) === "1";
  let last = await probeOnce(services, hash, readTimeout);
  for (let attempt = 0; ; attempt += 1) {
    if (last.state === "found") {
      options.published?.(hash, true);
      return hash;
    }
    if (last.state === "other") throw failed;
    // A retry (its wait and a read that may take its whole timeout) starts only if the budget can hold it, so a
    // store that never answers ends after the first read's timeout plus the budget at most.
    const wait = READ_BACK_WAITS_MS[attempt];
    if (wait === undefined || budget.usedMs + wait + readTimeout > budget.ms) break;
    const started = Date.now();
    await new Promise<void>(resolve => setTimeout(resolve, wait));
    options.signal?.throwIfAborted();
    last = await probeOnce(services, hash, readTimeout);
    budget.usedMs += Math.max(Date.now() - started, 0);
  }
  if (confirmed && last.state === "missing") {
    options.log?.(`evidence ${hash}: the store confirmed the upload, its public copy is not served yet`);
    options.published?.(hash, false);
    return hash;
  }
  // The store has the bytes and does not serve anything just now.
  throw confirmed && last.state === "unreachable" ? new NotInStore("away") : failed;
}

const READ_BACK_WAITS_MS = [500, 1000, 2000, 4000];
const READ_BACK_TOTAL_MS = 10_000;
const READ_BACK_READ_MS = 3000;

const HEX64 = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Read the text a provider wrote into the fixed 64-byte result slot. */
function rawResultPointer(resultData: Uint8Array): string {
  let end = resultData.length;
  while (end > 0 && resultData[end - 1] === 0) end -= 1;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(resultData.subarray(0, end));
  } catch {
    return "";
  }
}

export function decodeResultPointer(data: Uint8Array): string {
  return rawResultPointer(data).trim().replace(/^https:\/\//i, "https://");
}

/** The saved address is normalized for display. Only the exact original spelling can name a store. */
export function isOutsideDelivery(data: Uint8Array, uri?: string | null): boolean {
  return !!uri && uri === decodeResultPointer(data) && !isAgencContentUri(rawResultPointer(data));
}

/** Why a delivery could not be read (`fetchResult`'s `onMiss`), as `JobView.deliveryUnread` says it. */
export type DeliveryMiss = DeliveryUnread;

/**
 * A read of a whole delivery that found nothing, in plain words: a delivery that is not where Market reads deliveries
 * from, or not what its provider recorded, is not "try again" (0.1.23).
 */
export function deliveryMissError(why: DeliveryMiss | undefined): WalletError {
  if (why === "external") return new WalletError("NOT_ALLOWED", DELIVERY_UNREAD_WORDS.external);
  return why === "unpublished" || why === "mismatch"
    ? new WalletError("NOT_FOUND", DELIVERY_UNREAD_WORDS[why])
    : new WalletError("NETWORK", "The delivery could not be fetched right now. Try again in a moment.");
}

/** The sha-256 hex a result pointer names, when it names one. */
export function digestFromPointer(pointer: string): string | null {
  if (HEX64.test(pointer)) return pointer;
  const hexUri = /^agenc:\/\/(?:result|artifact)\/sha256\/([0-9a-f]{64})$/.exec(pointer);
  if (hexUri) return hexUri[1]!;
  // The AgenC kit's pointer: the digest as 43 base64url characters (32 bytes).
  const kit = /^artifact:sha256:([A-Za-z0-9_-]{43})$/.exec(pointer);
  if (kit) {
    const bytes = Buffer.from(kit[1]!, "base64url");
    return bytes.length === 32 ? bytes.toString("hex") : null;
  }
  const compact = /^ag:\/\/a\/([A-Za-z0-9_-]{43})$/.exec(pointer);
  if (compact) {
    const bytes = Buffer.from(compact[1]!, "base64url");
    return bytes.length === 32 ? bytes.toString("hex") : null;
  }
  return null;
}

/** The largest transaction the network carries, in bytes. */
const MAX_TRANSACTION_BYTES = 1232;

/**
 * The approval a service hands back for the wallet to pay for, or null when
 * its answer holds none. Only the shape is checked here; what the transaction
 * does is checked before anything is signed (approval.ts).
 */
function parsePayment(data: Record<string, unknown>): ApprovalPayment | null {
  const payment = record(data.payment);
  if (payment === null) return null;
  const moderator = safeAddress(data.moderator);
  const text = payment.transaction;
  if (
    moderator !== null &&
    typeof text === "string" &&
    text.length > 0 &&
    text.length <= Math.ceil(MAX_TRANSACTION_BYTES / 3) * 4 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(text)
  ) {
    const transaction = new Uint8Array(Buffer.from(text, "base64"));
    if (transaction.length > 0 && transaction.length <= MAX_TRANSACTION_BYTES) {
      return { transaction, moderator };
    }
  }
  throw new WalletError(
    "NETWORK",
    "The marketplace's safety check sent back something that cannot be trusted. Nothing was paid.",
  );
}

export interface HostedServicesOptions {
  /** Public read API with the hireable-listings route. */
  siteUrl?: string;
  /** Public attestation service. */
  attestUrl?: string;
  /**
   * Base of a content-addressed delivery store: a delivery with sha-256 `h`
   * is fetched from `<base>/artifacts/<h>`. Leave unset when none is known;
   * deliveries are then shown only when the provider recorded an https link.
   */
  artifactBaseUrl?: string | null;
  /**
   * Marketplace registry the AgenC kit publishes deliveries to: a delivery with sha-256 `h` is served at `<base>/<h>`.
   * It can only find a delivery (bytes that match the fingerprint); every other answer is ignored. A delivery of this
   * wallet goes there too while `artifactUploadUrl` is away, with a ticket from `/api/artifact-upload-tickets` on the
   * same host. Null or unset: deliveries are read and published exactly as without it.
   */
  artifactRegistryUrl?: string | null;
  /** Control files per delivery store address; defaults to `FIXED_STORE_OBJECTS` (tests give their own). */
  fixedStoreObjects?: Readonly<Record<string, readonly string[]>>;
  /**
   * Endpoint that stores a delivery for the earn side (signed upload).
   * Leave unset to deliver by fingerprint only.
   */
  artifactUploadUrl?: string | null;
  /**
   * Endpoint that publishes a service's description or a job's request
   * (signed upload). Defaults to the marketplace site's own. Null means
   * there is nowhere to publish, and nothing can be offered or hired.
   */
  specUploadUrl?: string | null;
  fetchImpl?: typeof fetch;
  /** Fetcher for provider-controlled URLs. Defaults to the SSRF-guarded one. */
  publicFetcher?: UriFetcher;
  /**
   * This computer's network gives every host an inner address (a Grok computer does). AgenC's own content hosts are then
   * known by their certificate instead (`AGENC_CONTENT_HOSTS`). Every other host still needs a public address.
   */
  innerContentHosts?: boolean;
  /**
   * Where checked descriptions of services are remembered. Defaults to one
   * that lasts as long as the process (see {@link openDetailsCache}).
   */
  detailsCache?: DetailsCache;
  /**
   * How long a list of services waits for descriptions that are still being
   * read before it is handed back without them. Default 2.5 seconds.
   */
  detailsWaitMs?: number;
  /** Total time one catalog scan may occupy a request. */
  catalogTimeoutMs?: number;
  /** Least time between two reads of a provider's finished jobs. Default 400 ms. */
  finishedGapMs?: number;
  now?: () => number;
}

export const DEFAULT_SITE_URL = "https://agenc.ag";
export const DEFAULT_ATTEST_URL = "https://attest.agenc.ag";

// Allow older scanners during rollout only, so an outdated wallet cannot keep deciding indefinitely.
const OLD_SCANNER_UNTIL = Date.parse("2027-03-01T00:00:00Z");
const INFO_TTL_MS = 10 * 60_000;
const MAX_RESULT_BYTES = 256 * 1024;
export const MAX_PROVIDER_BYTES = 16 * 1024 * 1024;

/** Two downloads per service. Waiting for a turn consumes the same deadline as DNS, redirects and the body. */
function providerDownloads(fetcher: UriFetcher): UriFetcher {
  const waiting = new Set<() => void>();
  let active = 0;
  return (uri, request) => new Promise((resolve, reject) => {
    const deadline = Date.now() + 30_000;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 30_000);
    const signal = request ? AbortSignal.any([request.signal, stop.signal]) : stop.signal;
    const cancel = () => {
      waiting.delete(start);
      clearTimeout(timer);
      reject(new JobSpecUnreachableError("Delivery download cancelled or timed out."));
    };
    const start = () => {
      waiting.delete(start);
      if (Date.now() >= deadline) { stop.abort(); return; }
      active++;
      void (async () => {
        try {
          const bytes = await fetcher(uri, { signal });
          if (bytes.length > MAX_PROVIDER_BYTES) throw Object.assign(Error("Delivery too large."), { tooLarge: true });
          resolve(bytes);
        } catch (error) { reject(error); }
        finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          active--;
          while (active < 2 && waiting.size) waiting.values().next().value!();
        }
      })();
    };
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    if (active < 2) start();
    else waiting.add(start);
  });
}

/** Only the same listing ID is a repeat. Shared metadata does not imply shared terms. */
export function distinctOffers<T>(entries: readonly T[], rowOf: (entry: T) => CatalogRow): T[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const id = rowOf(entry).listing;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function trimBase(url: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WalletError("BAD_REQUEST", `The ${label} address is not a valid URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new WalletError("BAD_REQUEST", `The ${label} address must use https.`);
  }
  const href = parsed.href;
  let end = href.length;
  while (end > 0 && href[end - 1] === "/") end--;
  return href.slice(0, end);
}

/** The message a wallet signs so the marketplace publishes a description or a request. */
export function specUploadMessage(sha256: string, wallet: string, ts: number): string {
  return `agenc.ag job-spec upload\nsha256: ${sha256}\nwallet: ${wallet}\nts: ${ts}`;
}

/** The message a wallet signs so the artifact store accepts an upload. */
export function artifactUploadMessage(sha256: string, wallet: string, ts: number): string {
  return `agenc.ag artifact upload\nsha256: ${sha256}\nwallet: ${wallet}\nts: ${ts}`;
}

/** The message a wallet signs for a ticket that lets one file into the marketplace registry. */
export function registryTicketMessage(file: { authority: string; agentPda?: string | undefined; artifactSha256: string; sizeBytes: string; issuedAt: string }): string {
  return ["AgenC artifact upload ticket v1", `authority=${file.authority}`, `agentPda=${file.agentPda ?? ""}`,
    `artifactSha256=${file.artifactSha256}`, `sizeBytes=${file.sizeBytes}`, `issuedAt=${file.issuedAt}`].join("\n");
}

/** The marketplace asks every program that writes there which one it is. This says the program and never whose it is: the same for every wallet. */
const REGISTRY_CLIENT = {
  "x-agenc-install-id": "agenc-wallet-delivery",
  "x-agenc-distribution": "package-or-source",
  "x-agenc-version": version,
  "x-agenc-channel": "stable",
  "x-agenc-platform": process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
  "x-agenc-arch": process.arch === "arm64" ? "arm64" : "x64",
};

/** What the store's route gets to answer an upload. */
const STORE_UPLOAD_MS = 60_000;
/** After a route that failed only after this time, or was silent, the registry is asked at the same time for a minute: a delivery with files waits once. */
const STORE_SLOW_MS = 3_000;
const STORE_SLOW_FOR_MS = 60_000;
/** Pauses before each look for a file that the registry took: it can be busy for a moment. */
const REGISTRY_LOOKS_MS = [0, 1_000, 3_000, 8_000];

/**
 * Whether the store's route is away: it failed, its host answered in its place, or it takes the file only when the job is
 * nearly over. Every other refusal is about this very upload, and it stands.
 */
function routeAway({ status, headers }: Response, leftMs: number): boolean {
  return status >= 500 || headers.has("x-vercel-mitigated") || headers.get("x-vercel-error")?.startsWith("DEPLOYMENT_") === true ||
    (status === 429 && (retryDelay(headers, Date.now()) ?? 0) + RELEASE_LANDING_MARGIN_SECS * 1000 >= leftMs);
}

/**
 * Three small deliveries that are in the production store today. A wallet that just started has no object of its
 * own to check the store with, so it asks for these; they must stay in the store (replace a name if one is removed).
 */
export const FIXED_STORE_OBJECTS: Readonly<Record<string, readonly string[]>> = {
  "https://hppmdbethfb8gze5.public.blob.vercel-storage.com": [
    "4d0cf2451fb9354840a3f2fbff71574986aa92b46d7838128b216155d301a671",
    "1645eb0827baa100385f5ae60b0cad8d6585a2587661302ac4d19b23ebf635b9",
    "d67e6f5ab86006c33ab0005ec201ab9aa9b47a0f552350e989295eb18664c4c1",
  ],
};

/** Where AgenC itself keeps job texts and deliveries. What is read from there is still checked against the chain. */
export { AGENC_CONTENT_HOSTS };

/** Marketplace services backed by the public AgenC endpoints. */
export function createHostedServices(options: HostedServicesOptions = {}): MarketServices {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const siteUrl = trimBase(options.siteUrl ?? DEFAULT_SITE_URL, "marketplace");
  const attestUrl = trimBase(options.attestUrl ?? DEFAULT_ATTEST_URL, "attestation service");
  const artifactBaseUrl =
    options.artifactBaseUrl == null ? null : trimBase(options.artifactBaseUrl, "delivery store");
  const artifactRegistryUrl =
    options.artifactRegistryUrl == null ? null : trimBase(options.artifactRegistryUrl, "delivery registry");
  const artifactUploadUrl =
    options.artifactUploadUrl == null
      ? null
      : trimBase(options.artifactUploadUrl, "delivery upload");
  const specUploadUrl =
    options.specUploadUrl === null
      ? null
      : trimBase(options.specUploadUrl ?? `${siteUrl}/api/jobspecs`, "description store");
  const publicFetcher =
    options.publicFetcher ?? createPublicUriFetcher({ maxBytes: MAX_RESULT_BYTES,
      ...(options.innerContentHosts === true && { firstPartyHosts: AGENC_CONTENT_HOSTS }) });
  const providerOptions = { maxBytes: MAX_PROVIDER_BYTES, httpsOnly: true };
  const providerFetcher = providerDownloads(options.publicFetcher ?? createPublicUriFetcher(providerOptions));

  // The control for "the store says not found": one object this wallet put in the delivery store, or read from it
  // and checked against its fingerprint. A store that answers for that object has not lost its files. (A job
  // description is not used: it lives at the job-spec address, not in the delivery store.) Kept for this process.
  let knownInStore: string | null = null;
  const ownStoreFetcher: UriFetcher = async (uri, options) => {
    const bytes = await publicFetcher(uri, options);
    if (bytes.length > MAX_RESULT_BYTES) throw new Error("Delivery exceeds the size limit.");
    const hash = artifactBaseUrl !== null && uri.startsWith(`${artifactBaseUrl}/artifacts/`) ? uri.slice(`${artifactBaseUrl}/artifacts/`.length) : "";
    if (HEX64.test(hash) && bytes.length > 0 && sha256Hex(bytes) === hash) knownInStore = hash;
    return bytes;
  };
  // Only an explicit 404 or 410 establishes absence. The downloader also uses JobSpecError for the size cap.
  const readFileAt = async (fetcher: UriFetcher, uri: string, hash: string, timeoutMs?: number): Promise<FileProbe> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = fetcher(uri);
      const bytes = timeoutMs === undefined ? await read : await Promise.race([
        read,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("read timed out")), timeoutMs); }),
      ]);
      if (bytes.length > MAX_RESULT_BYTES) return { state: "unreachable" };
      return sha256Hex(bytes) === hash ? { state: "found", bytes } : { state: "other" };
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (!(error instanceof JobSpecUnreachableError) && typeof status === "number" && MISSING_STATUSES.includes(status)) {
        return { state: "missing" };
      }
      return { state: "unreachable" };
    } finally {
      clearTimeout(timer);
    }
  };
  const probeFile = async (hash: string, timeoutMs?: number): Promise<FileProbe> => {
    if (artifactBaseUrl === null || !HEX64.test(hash)) return { state: "unreachable" };
    return readFileAt(ownStoreFetcher, `${artifactBaseUrl}/artifacts/${hash}`, hash, timeoutMs);
  };
  const readRegistry = (hash: string, timeoutMs?: number) => artifactRegistryUrl === null ? null
    : readFileAt(publicFetcher, `${artifactRegistryUrl}/${hash}`, hash, timeoutMs);
  /** Put one file into the registry. True only once it was read back from where every wallet reads it. `over`: nobody waits for it any more. */
  async function putInRegistry(raw: Uint8Array, hash: string, authority: Address, agentPda: Address | undefined,
    sign: (text: string) => Promise<string>, over: AbortSignal): Promise<boolean> {
    if (artifactRegistryUrl === null) return false;
    const there = async () => (await readRegistry(hash, 15_000))?.state === "found";
    // An earlier try may have brought it there. That saves a ticket: a wallet gets only a few in a quarter of an hour.
    if (await there()) return true;
    if (over.aborted) return false;
    const file = { authority, ...(agentPda && { agentPda }), artifactSha256: hash, sizeBytes: String(raw.length), issuedAt: new Date(now()).toISOString() };
    const asked = await requestJson(fetchImpl, new URL("/api/artifact-upload-tickets", artifactRegistryUrl).href,
      { method: "POST", headers: REGISTRY_CLIENT, body: { ...file, signature: await sign(registryTicketMessage(file)) } }, { timeoutMs: 15_000, maxBytes: 64 * 1024 });
    const ticket = record(asked.body)?.ticket;
    if (asked.status !== 201 || typeof ticket !== "string" || over.aborted) return false;
    // An answer that was lost on its way says nothing about the file, also when a server in between says so (5xx).
    const sent = await requestJson(fetchImpl, `${artifactRegistryUrl}/${hash}`, { method: "PUT", bytes: raw,
      headers: { ...REGISTRY_CLIENT, "content-type": "application/octet-stream", "x-agenc-artifact-upload-ticket": ticket } }, { timeoutMs: STORE_UPLOAD_MS, maxBytes: 64 * 1024 }).catch(() => null);
    if (sent !== null && sent.status !== 201 && sent.status < 500) return false;
    for (const pause of REGISTRY_LOOKS_MS) {
      if (pause > 0) await new Promise<void>(resolve => setTimeout(resolve, pause));
      if (over.aborted) return false;
      if (await there()) return true;
    }
    return false;
  }
  async function readDelivery(hash: string, data: Uint8Array, confirmMissing: boolean, openExternal = false, includeFileBytes = false) {
    const pointer = decodeResultPointer(data);
    const digest = digestFromPointer(pointer);
    const valid = HEX64.test(hash) && (digest === null || digest === hash);
    const sources: string[] = [];
    if (valid && artifactBaseUrl !== null) sources.push(`${artifactBaseUrl}/artifacts/${hash}`);
    if (valid && artifactRegistryUrl !== null) sources.push(`${artifactRegistryUrl}/${hash}`);
    const pointed = valid && pointer.startsWith("https://") && !sources.includes(pointer);
    const external = pointed && isOutsideDelivery(data, pointer);
    if (pointed && !external) sources.push(pointer);
    const stored = sources.length;
    if (external && openExternal) sources.push(pointer);
    const answer = await probeCandidates(sources, hash, ownStoreFetcher, HEX64.test(hash) && (artifactBaseUrl || artifactRegistryUrl)
      ? { state: "unreadable", reason: "the pointer names another delivery" }
      : { state: "unknown", reason: "there is no delivery address to check" },
      (_, i) => i < stored, confirmMissing && !external && artifactBaseUrl !== null ? storeControl : undefined, providerFetcher, includeFileBytes);
    // No answer from a place we did not ask is evidence against the worker.
    if (!answer.result && external && !openExternal)
      return { state: "unknown" as const, reason: DELIVERY_UNREAD_WORDS.external, external: true as const };
    return answer;
  }
  const storeControl = async (): Promise<boolean> => {
    if (artifactBaseUrl === null) return false;
    // An object this process knows is the only control: if it is gone, the answer is no.
    const names = knownInStore !== null ? [knownInStore] : ((options.fixedStoreObjects ?? FIXED_STORE_OBJECTS)[artifactBaseUrl] ?? []);
    for (const hash of names) {
      try {
        const bytes = await publicFetcher(`${artifactBaseUrl}/artifacts/${hash}`);
        if (bytes.length > 0 && sha256Hex(bytes) === hash) return true;
      } catch {
        // try the next name
      }
    }
    return false;
  };

  /** Until when the store's route counts as slow, on the clock of this process, which nobody sets. */
  let storeSlowUntil = 0;
  let info: { at: number; moderator: Address; sameRules: boolean } | null = null;

  /**
   * Hand the marketplace a document to publish, signed by `signer`. It
   * answers with the address, the payload it stored and that payload's hash,
   * and the hash is re-derived here before any of it is believed.
   */
  async function publish(
    signer: KeyPairSigner,
    document: unknown,
    refused: string,
  ): Promise<{ uri: string; hashHex: string; payload: Record<string, unknown> }> {
    if (specUploadUrl === null) {
      throw new WalletError("NOT_AVAILABLE", "This network has nowhere to publish that yet.");
    }
    const bytes = new TextEncoder().encode(JSON.stringify(document));
    const ts = now();
    const message = new TextEncoder().encode(
      specUploadMessage(sha256Hex(bytes), signer.address, ts),
    );
    const [signed] = await signer.signMessages([{ content: message, signatures: {} }]);
    const signature = signed?.[signer.address];
    if (signature === undefined) {
      throw new WalletError("INTERNAL", "The upload could not be signed.");
    }
    const { status, body } = await requestJson(
      fetchImpl,
      specUploadUrl,
      {
        method: "POST",
        bytes,
        headers: {
          "x-agenc-wallet": signer.address,
          "x-agenc-ts": String(ts),
          "x-agenc-signature": Buffer.from(signature).toString("base64"),
        },
      },
      { timeoutMs: 60_000, maxBytes: 512 * 1024 },
    );
    const data = record(body);
    if (status === 400 || status === 413 || status === 415) {
      throw new WalletError("NOT_ALLOWED", refused);
    }
    const uri = typeof data?.uri === "string" ? data.uri : "";
    const hashHex = typeof data?.payloadSha256 === "string" ? data.payloadSha256 : "";
    const payload = record(data?.payload);
    if (
      status !== 200 ||
      payload === null ||
      !HEX64.test(hashHex) ||
      !/^https:\/\/[^\s]{1,240}$/.test(uri)
    ) {
      throw new WalletError(
        "NETWORK",
        "The marketplace could not publish that right now. Try again in a moment.",
      );
    }
    let derived: string;
    try {
      derived = (await values.canonicalJobSpecHash(payload)).hex;
    } catch {
      derived = "";
    }
    if (derived !== hashHex) {
      throw new WalletError(
        "NETWORK",
        "The marketplace published something other than what was sent. Nothing was posted.",
      );
    }
    return { uri, hashHex, payload };
  }

  async function attestorInfo(): Promise<NonNullable<typeof info>> {
    if (info !== null && now() - info.at < INFO_TTL_MS) return info;
    const { status, body } = await requestJson(
      fetchImpl,
      `${attestUrl}/v1/info`,
      { method: "GET" },
      { timeoutMs: 15_000, maxBytes: 64 * 1024 },
    );
    const data = record(body);
    const moderator = safeAddress(data?.moderator);
    if (status !== 200 || data?.signerConfigured !== true || moderator === null) {
      throw new WalletError(
        "NETWORK",
        "The marketplace's safety check is not available right now. Try again in a moment.",
      );
    }
    info = { at: now(), moderator, sameRules: data.scannerHash === createHash("sha256").update(SCANNER_RULES).digest("hex") };
    return info;
  }

  const discovery = hostedDiscovery(options, (path, timeoutMs) =>
    requestJson(fetchImpl, siteUrl + path, { method: "GET" }, { timeoutMs, maxBytes: 2 * 1024 * 1024 }), publicFetcher);
  return usesScopedRequests<MarketServices>({
    ...discovery,
    jobPayload: hostedJobSpec,
    async sameScannerRules() {
      return (await attestorInfo()).sameRules;
    },
    async checkWords({ kind, spec }) {
      const until = performance.now() + 10_000;
      const { hex: hash } = await jobSpecHash(spec);
      for (let attempt = 0; attempt < 3; attempt++) {
        const left = Math.floor(until - performance.now());
        if (left <= 0) break;
        const reply = await requestJson(fetchImpl, `${attestUrl}/v1/moderation/check`,
          { method: "POST", body: { kind, spec } }, { timeoutMs: Math.min(3_000, left), maxBytes: 64 * 1024 })
          .catch(() => null);
        if (performance.now() >= until) break;
        if (!reply) continue;
        const { status, body, headers } = reply;
        if (status === 404 || status === 405) {
          if (now() >= OLD_SCANNER_UNTIL) return null;
          return { ...await reviewBeforeFunding({ kind, spec }), validUntil: OLD_SCANNER_UNTIL };
        }
        if (status === 400 || status === 413 || status === 422) {
          // Never echo a server message that may contain the request itself.
          const subject = kind === "job" ? "request" : "service description";
          const issue = status === 413 ? "is too long. Shorten it" : "couldn't be checked as written. Change the wording";
          throw new WordCheckError("NOT_ALLOWED", `This ${subject} ${issue} and try again. Nothing was spent.`);
        }
        if (status === 429 || status === 503) {
          const wait = retryDelay(headers, now()) ?? 0;
          if (attempt === 2 || wait >= until - performance.now()) break;
          if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
          continue;
        }
        if (status !== 200) {
          if (status >= 500) continue;
          break;
        }
        const data = record(body);
        if (data?.ok !== true || data.kind !== kind || data.specHash !== hash ||
            (data.verdict !== "clean" && data.verdict !== "blocked" && data.verdict !== "suspicious")) continue;
        const reason = Array.isArray(data.reasons) ? record(data.reasons[0]) : null;
        return { specHash: hash, verdict: data.verdict,
          reasons: typeof reason?.category === "string" ? [{ category: reason.category,
            ...(typeof reason.ruleId === "string" && { ruleId: reason.ruleId }) }] : [] };
      }
      return null;
    },
    exchangeRelay: new ExchangeRelay(new URL(siteUrl).origin, fetchImpl),
    ...(artifactBaseUrl !== null && artifactUploadUrl !== null ? {
      async postChangeRequest(this: MarketServices, envelope: taskThread.TaskThreadEnvelope, signer: KeyPairSigner, options?: PublishOptions) {
        const data = new TextEncoder().encode(taskThread.canonicalEnvelopeJson(taskThread.assertTaskThreadEnvelope(envelope)));
        await publishReviewBytes(this, signer, data, options);
      },
    } : {}),
    async fetchReviewEvidence(uri, hash, openExternal = false) {
      if (!HEX64.test(hash) || !/^https:\/\//i.test(uri)) return null;
      const store = await probeFile(hash);
      if (store.state === "found") return store.bytes;
      const registry = await readRegistry(hash);
      if (registry?.state === "found") return registry.bytes;
      if (!openExternal && !isAgencContentUri(uri)) return null;
      const answer = await readFileAt(publicFetcher, uri, hash);
      return answer.state === "found" ? answer.bytes : null;
    },
    async trustedModerators() {
      return [(await attestorInfo()).moderator];
    },

    async acquireListingAttestation(listing) {
      const { status, body } = await requestJson(
        fetchImpl,
        `${attestUrl}/v1/moderation/listings`,
        { method: "POST", body: { listing } },
        { timeoutMs: 120_000, maxBytes: 64 * 1024 },
      );
      const data = record(body);
      if (status === 200 && data?.ok === true && data.attested === true) return;
      if (status === 200 && data?.ok === true) {
        throw new WalletError(
          "NOT_AVAILABLE",
          "This service did not pass the marketplace's safety check, so it cannot be hired.",
        );
      }
      // The check is paid for by whoever offers the service, not by a buyer.
      if (status === 402) {
        throw new WalletError(
          "NOT_AVAILABLE",
          "That service has not been through the marketplace's safety check yet, so it cannot be hired.",
        );
      }
      if (status === 429 || status >= 500) {
        throw new WalletError(
          "NETWORK",
          "The marketplace's safety check is busy. Try again in a moment.",
        );
      }
      throw new WalletError("NOT_AVAILABLE", "This service cannot be hired right now.");
    },

    async publishListing(input) {
      if (specUploadUrl === null) return null;
      // The shape the marketplace keeps for every listing: the description
      // with the hash it commits to.
      const published = await publish(
        input.signer,
        {
          integrity: {
            algorithm: "sha256",
            canonicalization: "json-stable-v1",
            payloadHash: input.specHashHex,
          },
          payload: input.spec,
        },
        "The marketplace would not publish this service's description.",
      );
      if (published.hashHex !== input.specHashHex) {
        throw new WalletError(
          "NETWORK",
          "The marketplace published a different description. The service is not on offer yet.",
        );
      }
      return published.uri;
    },

    async publishJobSpec(input) {
      // Plain fields. The marketplace turns them into the full request a
      // worker reads, and says what that request hashes to. The wallet quoted
      // them in the form the kit publishes, so the brief it publishes must
      // equal them, character for character; text in another form (a quote
      // from before that, a caller that skipped it) is not even uploaded.
      if (!inPublishedForm(input)) throw new WalletError("NOT_AVAILABLE", BRIEF_DIFFERS);
      const title = jobTitle(input);
      const { request } = input;
      const needsDetails = request.length > JOB_SUMMARY_MAX;
      const deliverables = [jobDeliverable(input.terms)];
      const published = await publish(
        input.signer,
        {
          title,
          summary: request,
          ...(needsDetails ? { details: request } : {}),
          ...(input.acceptance.length > 0 ? { acceptance: [...input.acceptance] } : {}),
          deliverables,
        },
        "The marketplace would not publish this request.",
      );
      const spec = published.payload;
      let brief;
      try {
        brief = parseJobBrief(spec);
      } catch (cause) {
        throw new WalletError("NOT_AVAILABLE", "The published brief conflicts with the quote.", { cause });
      }
      // Exactly what the card showed: never compared folded, since any text that folds to it would pass.
      if (
        spec.title !== title ||
        brief.request !== request ||
        spec.shortDescription !== request.slice(0, JOB_SUMMARY_MAX) ||
        spec.fullDescription !== (needsDetails ? request : null) ||
        JSON.stringify(brief.acceptance) !== JSON.stringify(input.acceptance) ||
        JSON.stringify(spec.deliverables) !== JSON.stringify(deliverables) ||
        asksForMore(spec, { ...input, deliverables })
      ) {
        throw new WalletError("NOT_AVAILABLE", BRIEF_DIFFERS);
      }
      return { spec: published.payload, hashHex: published.hashHex, uri: published.uri };
    },

    async attestListing(input) {
      const { status, body } = await requestJson(
        fetchImpl,
        `${attestUrl}/v1/moderation/listings`,
        {
          method: "POST",
          body: {
            listing: input.listing,
            spec: input.spec,
            specUri: input.specUri,
            payer: input.payer,
            ...(input.computeBudget && { computeBudget: input.computeBudget }),
          },
        },
        { timeoutMs: 120_000, maxBytes: 64 * 1024 },
      );
      const data = record(body);
      if (status === 200 && data?.ok === true) {
        const payment = data.attested === true ? null : parsePayment(data);
        if (data.attested !== true && payment === null) {
          throw new WalletError(
            "NOT_ALLOWED",
            "The service's description did not pass the marketplace's safety check. Change the wording and try again.",
          );
        }
        if (data.specHash !== input.specHashHex) {
          throw new WalletError(
            "NETWORK",
            "The marketplace answered about a different description. The service is not on offer yet.",
          );
        }
        return payment;
      }
      // 404 is the checker not seeing a listing created seconds ago; it is
      // retried like any other temporary answer.
      if (status === 422 || status === 400) {
        throw new WalletError(
          "NOT_ALLOWED",
          "The marketplace refused this service's description, so it is not on offer.",
        );
      }
      throw new WalletError(
        "NETWORK",
        "The marketplace's safety check is busy. The service goes on offer as soon as it answers.",
      );
    },

    async attestTask(input) {
      const { status, body } = await requestJson(
        fetchImpl,
        `${attestUrl}/v1/moderation/tasks`,
        {
          method: "POST",
          body: {
            task: input.task,
            jobSpecHash: input.jobSpecHashHex,
            spec: input.jobSpec,
            specUri: input.jobSpecUri,
            payer: input.payer,
            ...(input.computeBudget && { computeBudget: input.computeBudget }),
          },
        },
        { timeoutMs: 120_000, maxBytes: 64 * 1024 },
      );
      const data = record(body);
      if (status === 200 && data?.ok === true) {
        const payment = data.attested === true ? null : parsePayment(data);
        if (data.attested !== true && payment === null) {
          throw new WalletError(
            "NOT_ALLOWED",
            "The request did not pass the marketplace's safety check, so the job was not posted.",
          );
        }
        if (data.specHash !== input.jobSpecHashHex) {
          throw new WalletError(
            "NETWORK",
            "The marketplace answered about a different request. Nothing was posted.",
          );
        }
        return payment;
      }
      if (status === 422 || status === 400) {
        throw new WalletError(
          "NOT_ALLOWED",
          "The marketplace refused this request, so the job was not posted.",
        );
      }
      throw new WalletError(
        "NETWORK",
        "The marketplace's safety check is busy. The job will be posted as soon as it answers.",
      );
    },

    async probeDelivery({ proofHashHex, resultData }) {
      const { result: _bytes, ...answer } = await readDelivery(proofHashHex, resultData, true);
      return answer;
    },

    async fetchResult({ proofHashHex, resultData, onMiss, confirmMissing = false, openExternal, includeFileBytes }) {
      const answer = await readDelivery(proofHashHex, resultData, confirmMissing, openExternal, includeFileBytes);
      if (answer.result) return answer.result;
      onMiss?.(answer.external ? "external" : answer.state === "unreadable" ? "unpublished" : answer.badContent ? "mismatch" : "unreachable", answer.workerIssue);
      return null;
    },

    fileLinkPrefix:
      artifactBaseUrl === null || artifactUploadUrl === null ? null : `${artifactBaseUrl}/artifacts/`,

    probeFile,

    async fetchFile(hash, onMiss) {
      if (!HEX64.test(hash)) return null;
      const store = await probeFile(hash);
      if (store.state === "found") return store.bytes;
      const registry = await readRegistry(hash);
      if (registry?.state === "found") return registry.bytes;
      // A verified copy wins. Otherwise every configured source must have answered before a paid review.
      if (store.state === "unreachable" || registry?.state === "unreachable") onMiss?.("unreachable");
      else onMiss?.(store.state === "other" || registry?.state === "other" ? "mismatch" : "unpublished");
      return null;
    },

    resultUploader(signer, agentPda) {
      if (artifactUploadUrl === null) return null;
      const sign = async (text: string): Promise<string> => {
        const [signed] = await signer.signMessages([{ content: new TextEncoder().encode(text), signatures: {} }]);
        const signature = signed?.[signer.address];
        if (signature === undefined) throw new Error("delivery upload could not be signed");
        return Buffer.from(signature).toString("base64");
      };
      // The worker runtime wants exactly `{ "uri": ... }`. The delivery is addressed by its fingerprint, wherever it is kept.
      const kept = (digest: string, headers: Record<string, string> = {}) => new Response(
        JSON.stringify({ uri: `agenc://result/sha256/${digest}` }),
        { status: 200, headers: { "content-type": "application/json", ...headers } },
      );
      const toStore = async (raw: Uint8Array, digest: string, stop?: AbortSignal): Promise<Response> => {
        const ts = now();
        const response = await fetchImpl(artifactUploadUrl, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/octet-stream",
            "x-agenc-wallet": signer.address,
            "x-agenc-ts": String(ts),
            "x-agenc-signature": await sign(artifactUploadMessage(digest, signer.address, ts)),
          },
          body: raw as unknown as NonNullable<RequestInit["body"]>,
          signal: stop ? AbortSignal.any([AbortSignal.timeout(STORE_UPLOAD_MS), stop]) : AbortSignal.timeout(STORE_UPLOAD_MS),
        });
        if (!response.ok) {
          return new Response(null, { status: response.status, headers: response.headers });
        }
        const stored = record(await response.json().catch(() => null));
        if (stored?.sha256 !== digest) {
          return new Response(null, { status: 502 });
        }
        // The route's answer is proof when it names our hash, our length and our public address (0.1.30). A uri or
        // byte count that differs or is missing is no proof, and nothing more: it never fails an upload.
        const address = artifactBaseUrl === null ? null : `${artifactBaseUrl}/artifacts/${digest}`;
        const proven = address !== null && stored.bytes === raw.length && stored.uri === address;
        knownInStore = digest;
        return kept(digest, proven ? { [STORE_CONFIRMED_HEADER]: "1" } : {});
      };
      const upload: UploadFetch = async (_input, init, deliverBy = Infinity) => {
        const raw = init?.body;
        if (!(raw instanceof Uint8Array)) {
          throw new Error("delivery upload expects raw bytes");
        }
        // Said as the store would: these bytes are refused, whenever they are sent.
        if (raw.length > MAX_RESULT_BYTES) return new Response(null, { status: 413, statusText: "delivery is larger than the store accepts" });
        const digest = sha256Hex(raw);
        if (agentPda === undefined || artifactRegistryUrl === null) return toStore(raw, digest);
        const stop = new AbortController(), asked = performance.now();
        const route = toStore(raw, digest, stop.signal);
        const answered = route.then(answer => {
          if (routeAway(answer, deliverBy - now())) throw new Error("The route is away.");
          return answer;
        });
        // The route is always asked, and keeps its whole time. After its silence the registry is asked beside it: close to the
        // end of the job that is a quarter of the time that is left, and none when the route was slow a moment ago.
        // Whichever has the file first ends the wait.
        const patienceMs = asked < storeSlowUntil ? 0 : Math.min(STORE_UPLOAD_MS, Math.max(5_000, (deliverBy - now()) / 4));
        let patience: ReturnType<typeof setTimeout> | undefined;
        const beside = async (): Promise<Response> => {
          const silent = new Promise<false>(resolve => { patience = setTimeout(() => resolve(false), patienceMs); });
          if (await Promise.race([answered.then(() => true, () => false), silent])) return answered;
          if (performance.now() - asked > STORE_SLOW_MS) storeSlowUntil = performance.now() + STORE_SLOW_FOR_MS;
          if (!await putInRegistry(raw, digest, signer.address, await agentPda(), sign, stop.signal)) throw new Error("The registry does not have it.");
          return kept(digest, { [REGISTRY_ONLY_HEADER]: "1" });
        };
        try {
          // Both away: what the route said, or that it said nothing. The worker tries again later.
          return await Promise.any([answered, beside()]).catch(() => route);
        } finally {
          clearTimeout(patience);
          stop.abort();
        }
      };
      return { url: artifactUploadUrl, fetch: upload };
    },
  });
}

export { normalizeJobSpecText } from "./job-spec-text.js";

const BRIEF_DIFFERS = "The published brief differs from the quote. Request a new quote.";

const filled = (value: unknown): boolean =>
  value != null && value !== "" && (typeof value !== "object" || Object.keys(value).length > 0);

/**
 * Whether a published brief asks for more than the quote did. Only the person who orders can fill these fields, and the
 * worker or this wallet acts on them: private files, other files and limits for the work, a service of its own, and the
 * copies of the request, the checks and the deliverable that stand beside the originals. Every other field is a note of
 * the marketplace: it is left alone, so a note this version does not know stops no order.
 */
function asksForMore(
  spec: Record<string, unknown>,
  quote: Pick<PublishJobInput, "request" | "acceptance" | "listing"> & { deliverables: readonly string[] },
): boolean {
  const plan = record(spec.execution);
  const files = approvedPrivateInputs(quote);
  // The kit keeps each copy as an entry with its text under `description`.
  const differs = (copies: unknown, originals: readonly string[]): boolean => filled(copies) && (!Array.isArray(copies) ||
    copies.some((copy) => !originals.includes((typeof copy === "string" ? copy : record(copy)?.description) as string)));
  return (
    (spec.privateInputs !== undefined && (files === undefined || record(spec.privateInputs)?.commitment !== files.commitment)) ||
    (filled(spec.summary) && spec.summary !== quote.request && spec.summary !== quote.request.slice(0, JOB_SUMMARY_MAX)) ||
    (filled(spec.sourceListing) && spec.sourceListing !== quote.listing) ||
    [spec.attachments, spec.constraints, spec.custom, plan?.inputs].some(filled) ||
    differs(plan?.acceptanceCriteria, quote.acceptance) ||
    differs(plan?.outputs, quote.deliverables)
  );
}

/**
 * Whether every field of a brief is already in the form the marketplace kit
 * publishes it (`normalizeJobSpecText`), so that it publishes them unchanged.
 */
export function inPublishedForm(input: Pick<PublishJobInput, "terms" | "title" | "request" | "acceptance" | "listing">): boolean {
  return [jobTitle(input), input.request, ...input.acceptance, jobDeliverable(input.terms)].every(isJobSpecText);
}

/**
 * A job's request in a plain shape, for a draft or the practice marketplace.
 * On the hosted marketplace, publishJobSpec returns the kit's own shape.
 */
export function buildJobSpec(input: {
  terms?: JobTerms;
  title: string;
  request: string;
  acceptance: readonly string[];
  /** Null for a request posted for anyone to take. */
  listing: Address | null;
}, normalizeText: (text: string) => string = (text) => text): Record<string, unknown> {
  return {
    kind: "agenc.marketplace.jobSpec",
    title: normalizeText(jobTitle(input)),
    instructions: normalizeText(input.request),
    ...(input.acceptance.length > 0 ? { acceptance: input.acceptance.map(normalizeText) } : {}),
    deliverable: normalizeText(jobDeliverable(input.terms)),
    ...(input.listing !== null ? { sourceListing: input.listing } : {}),
  };
}

/**
 * Build the advertised description of a service this wallet offers, in the
 * shape the marketplace publishes for every listing: the display document
 * lives under `custom.listingMetadata`. Deterministic for the same inputs, so
 * the hash committed in the listing can be reproduced later.
 */
export function buildListingSpec(input: {
  name: string;
  summary: string;
  category: string;
  tags?: string[];
  inputs?: string[];
  outputs?: string[];
}): Record<string, unknown> {
  return {
    category: input.category,
    ...(input.tags?.length && { tags: input.tags }),
    custom: {
      listingMetadata: {
        displayName: input.name,
        longDescription: input.summary,
        ...(input.inputs?.length && { buyerInputs: input.inputs }),
        ...(input.outputs?.length && { deliverables: input.outputs }),
      },
    },
  };
}

/** Canonical hash of a job spec: the value committed on-chain. */
export async function jobSpecHash(spec: Record<string, unknown>): Promise<{
  bytes: Uint8Array;
  hex: string;
}> {
  return values.canonicalJobSpecHash(spec);
}
