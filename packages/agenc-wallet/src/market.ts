import { BASE_FEE_LAMPORTS } from "./network-fee.js";
import { approvalFeeLimit, listingApprovalEnd } from "./approval.js";
import { trimTrailingZeros } from "./client/format.js";
import { jobNetworkFees, type JobDeposits } from "./job-money.js";
// Chain-facing marketplace steps for the buyer side: read a listing, resolve
// the moderation gate, hire, activate, review, cancel, tidy up.
//
// Every function here is a single idempotent step. It reads the chain first,
// does nothing if the step already happened, and otherwise sends exactly one
// transaction through the public SDK client. The caller (the wallet) journals
// intent before and outcome after, which is what makes the whole purchase
// resumable after a crash without ever paying twice: a task address is fixed
// by (buyer, random task id), and the program creates it at most once.
import { claimGeneration, decisionAssertions, hireCostAssertions, laterRentWithinApproval, readHireRent, recordCostGuards, type BoundDelivery } from "./money-assertions.js";
import { reviewMemo } from "./review-memo.js";
import { withListingOperation } from "./transport-scope.js";
import { address, createNoopSigner, getAddressDecoder, getAddressEncoder, type Address, type Base64EncodedBytes, type GetProgramAccountsApi, type KeyPairSigner, type Instruction, type Rpc, type TransactionSigner } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  AgentStatus,
  facade,
  findAgentPda,
  findAgentStatsPda,
  findClaimPda,
  findCreatorStatsPda,
  findCreateTaskHumanlessAuthorityRateLimitPda,
  findCreatorCompletionBondPda,
  findEscrowPda,
  findHireRatingPda,
  findHireRecordPda,
  findListingModerationPda,
  findModerationAttestorPda,
  findModerationConfigPda,
  findProtocolConfigPda,
  findTaskAttestorConfigPda, getTaskAttestorConfigDiscriminatorBytes,
  findTaskJobSpecPda,
  findTaskModerationPda,
  findTaskPda,
  findTaskSubmissionPda,
  findTaskValidationConfigPda,
  findWorkerCompletionBondPda,
  findWorkerStatsPda,
  getAgentRegistrationDecoder,
  getAgentRegistrationDiscriminatorBytes,
  getAgentStatsDiscriminatorBytes,
  getAuthorityRateLimitSize, getAuthorityRateLimitDecoder, getAuthorityRateLimitDiscriminatorBytes,
  getCreatorStatsDiscriminatorBytes,
  getCreatorStatsSize,
  getDisputeBondSize,
  getHireRatingDecoder, getHireRatingDiscriminatorBytes,
  getHireRecordDecoder,
  getHireRecordDiscriminatorBytes,
  getHireRecordSize,
  getListingModerationDecoder,
  getListingModerationDiscriminatorBytes,
  getModerationAttestorDecoder,
  getModerationAttestorDiscriminatorBytes,
  getModerationConfigDecoder,
  getModerationConfigDiscriminatorBytes,
  getProtocolConfigDecoder,
  getProtocolConfigDiscriminatorBytes,
  getServiceListingDecoder,
  getServiceListingDiscriminatorBytes,
  getTaskDecoder,
  getTaskDiscriminatorBytes,
  getTaskEscrowSize,
  getTaskJobSpecDecoder,
  getTaskJobSpecDiscriminatorBytes,
  getTaskModerationDecoder,
  getTaskModerationDiscriminatorBytes,
  getTaskMarkerSize,
  getTaskModerationSize,
  getTaskClaimDecoder,
  getTaskClaimDiscriminatorBytes,
  getTaskSubmissionDecoder,
  getTaskSubmissionDiscriminatorBytes,
  getTaskValidationConfigDiscriminatorBytes,
  getTaskValidationConfigSize,
  resolveProgramAccountsTransport,
  SubmissionStatus,
  TASK_CLAIM_TASK_OFFSET,
  TaskStatus,
  values,
  type AgentRegistration,
  type HireRecord,
  type ProtocolConfig,
  type SendOptions,
  type ServiceListing,
  type Task,
  type TaskSubmission,
  lighthouse,
} from "@tetsuo-ai/marketplace-sdk";
import { USDC, allowlist, tokenEntry, tokenFunds, requireUsdc, rentReader, ledger, ata, readToken, taskMint, tokenLedger, ingress, prefix, payeeTokens, tokenCancel, tokenPriceUpdate, workerMetas } from "./token.js";
import { atOnce, freeTurn, inPassing, RENT } from "./at-once.js";
import { signingRound } from "./chain.js";
import { feeQuote } from "./priority-fee.js";
import type { Chain, RawAccount } from "./chain.js";
import { SYSTEM_PROGRAM_ADDRESS, isNetworkTrouble } from "./chain.js";
import { WalletError } from "./errors.js";
import type { MarketServices } from "./services.js";
import type { ChainTaskStatus } from "./store.js";

/** Program account sizes the hire path allocates (bytes). */
export const TASK_ACCOUNT_SPACE = 466;
export const TASK_JOB_SPEC_SPACE = 388;
/** Size of the permanent record a rating creates (measured: 439 bytes). */
export const HIRE_RATING_SPACE = 439;

/** Lamports kept aside for the network fees of one purchase, start to tidy. */
export const FEE_HEADROOM_LAMPORTS = 200_000n;

/** How long the buyer has to look at a delivery before it pays by itself. */
export const DEFAULT_REVIEW_WINDOW_SECS = 24n * 60n * 60n;

const LISTING_STATE_ACTIVE = 0;
const MODERATION_STATUS_CLEAN = 0;
const MODERATION_STATUS_HUMAN_APPROVED = 4;

function startsWith(data: Uint8Array, prefix: ArrayLike<number>): boolean {
  if (data.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (data[index] !== prefix[index]) return false;
  }
  return true;
}

type AccountSnapshotReader = Chain["readRawAccount"];
type StrictAccountRead = { isAbsent: (row: Pick<RawAccount, "owner" | "data">) => boolean };

/**
 * Read and decode one program account. Returns null when the account is
 * absent, owned by another program, closed (tombstoned) or of another type.
 * A strict read accepts only null or a recognized substitute for absence.
 * An unverifiable account must leave a pending decision open for a retry.
 */
export async function readProgramAccount<T>(
  chain: Chain,
  account: Address,
  discriminator: ArrayLike<number>,
  decode: (data: Uint8Array) => T,
  read?: AccountSnapshotReader,
  strict?: StrictAccountRead,
): Promise<T | null> {
  const info = read ? await read(account) : await chain.readAccountInfo(account);
  if (info === null) return null;
  try {
    if (strict && info.executable) throw new Error("Unexpected executable account.");
    if (info.owner !== AGENC_COORDINATION_PROGRAM_ADDRESS || !startsWith(info.data, discriminator)) {
      if (!strict || strict.isAbsent(info)) return null;
      throw new Error("Unexpected program account.");
    }
    return decode(info.data);
  } catch (cause) {
    if (strict) throw new WalletError("NETWORK", "Market could not verify this job. Try again.", { cause, retryable: true });
    return null;
  }
}

export async function readListing(chain: Chain, listing: Address, read?: AccountSnapshotReader): Promise<ServiceListing | null> {
  return readProgramAccount(chain, listing, getServiceListingDiscriminatorBytes(),
    data => getServiceListingDecoder().decode(data), read,
  );
}

export async function readTask(chain: Chain, task: Address, read?: AccountSnapshotReader, strict?: StrictAccountRead): Promise<Task | null> {
  return readProgramAccount(chain, task, getTaskDiscriminatorBytes(), data => getTaskDecoder().decode(data), read, strict,
  );
}

export async function readAgent(
  chain: Chain,
  agent: Address,
  read?: AccountSnapshotReader,
): Promise<AgentRegistration | null> {
  return readProgramAccount(chain, agent, getAgentRegistrationDiscriminatorBytes(),
    data => getAgentRegistrationDecoder().decode(data), read,
  );
}

export async function readHireRecord(chain: Chain, task: Address): Promise<HireRecord | null> {
  const [pda] = await findHireRecordPda({ task });
  return readProgramAccount(chain, pda, getHireRecordDiscriminatorBytes(), (data) =>
    getHireRecordDecoder().decode(data),
  );
}

export async function readProtocolConfig(chain: Chain): Promise<ProtocolConfig> {
  const [pda] = await findProtocolConfigPda();
  const config = await readProgramAccount(chain, pda, getProtocolConfigDiscriminatorBytes(), (data) =>
    getProtocolConfigDecoder().decode(data),
  );
  if (config === null) {
    throw new WalletError("NETWORK", "The marketplace is not available on this network.");
  }
  return config;
}

function isDefaultAddress(value: Address): boolean {
  return value === SYSTEM_PROGRAM_ADDRESS;
}

function bytesEqual(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** Listing terms as a buyer needs them, read fresh from the chain. */
export interface ListingTerms {
  mint?: string;
  maxOpenJobs: number;
  operator: Address | null;
  operatorFeeBps: number;
  listing: Address;
  providerAgent: Address;
  name: string;
  category: string | null;
  priceLamports: bigint;
  version: bigint;
  specHash: Uint8Array;
  deliverySecs: number | null;
  ratingCount: number;
}

/**
 * Read a listing and refuse anything a buyer cannot hire: paused or closed,
 * priced in a token, or at capacity.
 */
export async function readHireableListing(
  chain: Chain,
  listing: Address,
  busyWords?: (maxOpenJobs: number) => string,
): Promise<ListingTerms> {
  return hireableListingTerms(listing, await readListing(chain, listing), busyWords);
}

export function hireableListingTerms(listing: Address, account: ServiceListing | null, busyWords?: (maxOpenJobs: number) => string): ListingTerms {
  if (account === null) {
    throw new WalletError("NOT_FOUND", "That service does not exist.");
  }
  if (Number(account.state) !== LISTING_STATE_ACTIVE) {
    throw new WalletError("NOT_AVAILABLE", "That service is not taking jobs right now.");
  }
  if (account.priceMint.__option === "Some" && account.priceMint.value !== USDC) {
    throw new WalletError("NOT_AVAILABLE", "That service is priced in a currency that Market does not pay with yet.");
  }
  if (account.maxOpenJobs > 0 && account.openJobs >= account.maxOpenJobs) {
    throw new WalletError("NOT_AVAILABLE", busyWords?.(account.maxOpenJobs) ?? "That service is busy right now. Try again later.");
  }
  let name = "Service";
  let category: string | null = null;
  try {
    name = values.decodeListingName(new Uint8Array(account.name)) || name;
  } catch {
    // Keep the placeholder name for a listing with non-text name bytes.
  }
  try {
    category = values.decodeListingCategory(new Uint8Array(account.category)) || null;
  } catch {
    category = null;
  }
  return {
    listing,
    providerAgent: account.providerAgent,
    name,
    category,
    maxOpenJobs: account.maxOpenJobs,
    operator: isDefaultAddress(account.operator) ? null : account.operator,
    operatorFeeBps: account.operatorFeeBps,
    ...(account.priceMint.__option === "Some" && {mint:account.priceMint.value}),
    priceLamports: account.price,
    version: account.version,
    specHash: new Uint8Array(account.specHash),
    deliverySecs: account.defaultDeadlineSecs > 0n ? Number(account.defaultDeadlineSecs) : null,
    ratingCount: account.ratingCount,
  };
}

/** Which attestation a gated instruction consumes, and how to point at it. */
export interface GateAccounts {
  moderator: Address;
  /** Set only for a pre-upgrade record at the frozen legacy address. */
  record?: Address;
  /** True when `moderator` is a roster attestor rather than the authority. */
  moderatorIsAttestor: boolean;
}

interface ModerationRoot {
  authority: Address;
  enabled: boolean;
}

async function readModerationRoot(chain: Chain): Promise<ModerationRoot> {
  const [pda] = await findModerationConfigPda();
  const config = await readProgramAccount(chain, pda, getModerationConfigDiscriminatorBytes(), (data) =>
    getModerationConfigDecoder().decode(data),
  );
  if (config === null) {
    throw new WalletError("NETWORK", "The marketplace is not available on this network.");
  }
  return { authority: config.moderationAuthority, enabled: config.enabled };
}

/** A roster attestor counts only while registered and not exiting. */
async function isLiveAttestor(chain: Chain, moderator: Address): Promise<boolean> {
  const [pda] = await findModerationAttestorPda({ attestor: moderator });
  const entry = await readProgramAccount(chain, pda, getModerationAttestorDiscriminatorBytes(), (data) =>
    getModerationAttestorDecoder().decode(data),
  );
  return entry !== null && entry.attestor === moderator && entry.exitAt === 0n;
}

function recordIsUsable(
  record: { status: number; riskScore: number; expiresAt: bigint },
  nowSecs: number,
): boolean {
  return (
    (record.status === MODERATION_STATUS_CLEAN ||
      record.status === MODERATION_STATUS_HUMAN_APPROVED) &&
    record.riskScore <= 100 &&
    (record.expiresAt === 0n || record.expiresAt >= BigInt(nowSecs))
  );
}

/** The marketplace's moderation root and the approvers whose records count, as read once. */
export type ListingModerators = { root: ModerationRoot; candidates: Address[] };

export async function candidateModerators(
  chain: Chain,
  services: MarketServices,
): Promise<ListingModerators> {
  const root = await readModerationRoot(chain);
  const trusted = await services.trustedModerators();
  const candidates = [root.authority, ...trusted.filter((entry) => entry !== root.authority)];
  return { root, candidates };
}

/** The seller needs the longest coverage, including a record at the old address.
 * The buyer still takes the first gate the hire instruction can use. */
export async function offerApproval(
  chain: Chain, services: MarketServices,
  terms: Pick<ListingTerms, "listing" | "specHash" | "providerAgent">,
  moderators?: ListingModerators,
) {
  const { root, candidates } = moderators ?? await candidateModerators(chain, services);
  if (!root.enabled) return null;
  const now = await chain.clusterTime({ fresh: true });
  const { listing, specHash: jobSpecHash } = terms;
  const read = (key: Address) => readProgramAccount(chain, key, getListingModerationDiscriminatorBytes(),
    data => getListingModerationDecoder().decode(data));
  const [legacy] = await facade.findLegacyListingModerationPda({ listing, jobSpecHash });
  const old = await read(legacy);
  const accepted = new Set<Address>();
  let latest: { endsAt: number; undated: boolean } | null = null;
  for (const moderator of candidates) {
    if (moderator !== root.authority && !await isLiveAttestor(chain, moderator)) continue;
    accepted.add(moderator);
    const [current] = await findListingModerationPda({ listing, jobSpecHash, moderator });
    for (const record of [await read(current), old]) {
      if (!record || !recordIsUsable(record, now) || record.listing !== listing || record.moderator !== moderator ||
          record.providerAgent !== terms.providerAgent || !bytesEqual(record.jobSpecHash, jobSpecHash)) continue;
      const endsAt = listingApprovalEnd(record.expiresAt);
      if (endsAt > now && (!latest || endsAt > latest.endsAt || (endsAt === latest.endsAt && record.expiresAt !== 0n)))
        latest = { endsAt, undated: record.expiresAt === 0n };
    }
  }
  return { latest, now, accepted };
}

/**
 * Find an attestation for `(listing, specHash)` signed by someone this wallet
 * accepts, mirroring the checks the hire instruction makes. Returns null when
 * there is none.
 */
export async function findListingGate(
  chain: Chain,
  services: MarketServices,
  terms: Pick<ListingTerms, "listing" | "specHash" | "providerAgent">,
  /** Moderators read a moment ago, so repeated reads skip the root's account. */
  moderators?: ListingModerators,
): Promise<GateAccounts | null> {
  const { root, candidates } = moderators ?? await candidateModerators(chain, services);
  if (!root.enabled) return { moderator: root.authority, moderatorIsAttestor: false };
  const nowSecs = await chain.clusterTime({ fresh: true });
  for (const moderator of candidates) {
    const isAuthority = moderator === root.authority;
    if (!isAuthority && !(await isLiveAttestor(chain, moderator))) continue;
    const usable = (record: ReturnType<ReturnType<typeof getListingModerationDecoder>["decode"]>) =>
      recordIsUsable(record, nowSecs) &&
      record.listing === terms.listing &&
      record.providerAgent === terms.providerAgent &&
      record.moderator === moderator &&
      bytesEqual(record.jobSpecHash, terms.specHash);
    const [current] = await findListingModerationPda({
      listing: terms.listing,
      jobSpecHash: terms.specHash,
      moderator,
    });
    const decode = (data: Uint8Array) => getListingModerationDecoder().decode(data);
    const record = await readProgramAccount(
      chain,
      current,
      getListingModerationDiscriminatorBytes(),
      decode,
    );
    if (record !== null && usable(record)) {
      return { moderator, moderatorIsAttestor: !isAuthority };
    }
    const [legacy] = await facade.findLegacyListingModerationPda({
      listing: terms.listing,
      jobSpecHash: terms.specHash,
    });
    const old = await readProgramAccount(
      chain,
      legacy,
      getListingModerationDiscriminatorBytes(),
      decode,
    );
    if (old !== null && usable(old)) {
      return { moderator, record: legacy, moderatorIsAttestor: !isAuthority };
    }
  }
  return null;
}

/** Same as {@link findListingGate}, for a hired task's job spec. */
export async function findTaskGate(
  chain: Chain,
  services: MarketServices,
  input: { task: Address; creator: Address; jobSpecHash: Uint8Array },
  moderators?: ListingModerators,
): Promise<GateAccounts | null> {
  const { root, candidates } = moderators ?? await candidateModerators(chain, services);
  const nowSecs = await chain.clusterTime({ fresh: true });
  for (const moderator of candidates) {
    const isAuthority = moderator === root.authority;
    if (!isAuthority && !(await isLiveAttestor(chain, moderator))) continue;
    const usable = (record: ReturnType<ReturnType<typeof getTaskModerationDecoder>["decode"]>) =>
      recordIsUsable(record, nowSecs) &&
      record.task === input.task &&
      record.creator === input.creator &&
      record.moderator === moderator &&
      bytesEqual(record.jobSpecHash, input.jobSpecHash);
    const decode = (data: Uint8Array) => getTaskModerationDecoder().decode(data);
    const [current] = await findTaskModerationPda({
      task: input.task,
      jobSpecHash: input.jobSpecHash,
      moderator,
    });
    const record = await readProgramAccount(
      chain,
      current,
      getTaskModerationDiscriminatorBytes(),
      decode,
    );
    if (record !== null && usable(record)) {
      return { moderator, moderatorIsAttestor: !isAuthority };
    }
    const [legacy] = await facade.findLegacyTaskModerationPda({
      task: input.task,
      jobSpecHash: input.jobSpecHash,
    });
    const old = await readProgramAccount(
      chain,
      legacy,
      getTaskModerationDiscriminatorBytes(),
      decode,
    );
    if (old !== null && usable(old)) {
      return { moderator, record: legacy, moderatorIsAttestor: !isAuthority };
    }
  }
  return null;
}

/**
 * Where these approvers keep their approval of a service or a job, and the settings that name the first of them: what the
 * two gates above read, for a look that takes it with the rest (at-once.ts). An approver missing here is read by the gate.
 */
export async function gateAccounts(words: { listing: Address; hash: Uint8Array } | { task: Address; hash: Uint8Array }, approvers: readonly Address[], currentOnly = false): Promise<Address[]> {
  const jobSpecHash = words.hash;
  const pdas = await Promise.all([findModerationConfigPda(),
    ...approvers.flatMap((moderator, i) => [
      "task" in words ? findTaskModerationPda({ task: words.task, jobSpecHash, moderator }) : findListingModerationPda({ listing: words.listing, jobSpecHash, moderator }),
      // The first one is the marketplace's own approver. The others stand on its list.
      ...(i > 0 ? [findModerationAttestorPda({ attestor: moderator })] : []),
    ]),
    // The gate asks here, too, before it goes on to the second one. The words of a new job are not approved yet.
    // A newly paid gate normally has the current record. The legacy fallback
    // remains a fresh read on a miss. Two activation looks now fit in eight.
    ...("task" in words ? currentOnly ? [] : [facade.findLegacyTaskModerationPda({ task: words.task, jobSpecHash })]
      : approvers.length > 1 ? [facade.findLegacyListingModerationPda({ listing: words.listing, jobSpecHash })] : []),
  ]);
  return pdas.map(([key]) => key);
}

/**
 * What an order costs its payer is read from these: the payer's balances and records and, in USDC, the entry of the token and
 * the accounts the order will make. For a look that takes them together (at-once.ts).
 */
export async function orderAccounts(payer: Address, tokenTask: Address | undefined, hired: boolean): Promise<Address[]> {
  const pdas = await Promise.all([findCreateTaskHumanlessAuthorityRateLimitPda({ creator: payer }), findCreatorStatsPda({ authority: payer }),
    ...(tokenTask ? [allowlist(), findTaskValidationConfigPda({ task: tokenTask }), findTaskJobSpecPda({ task: tokenTask })] : []),
    ...(tokenTask && hired ? [findHireRecordPda({ task: tokenTask })] : [])]);
  const keys = [RENT, payer, ...pdas.map(([key]) => key)];
  if (!tokenTask) return keys;
  const { book, escrow, vault } = await tokenFunds(tokenTask);
  return [...keys, tokenTask, USDC, await ata(payer), book, escrow, vault];
}

/**
 * Lamports a purchase sets aside on top of the price: the deposits behind the
 * accounts it creates, plus fee headroom. Revision 9: almost all of it comes
 * back when the finished job is tidied, the deposit behind the safety check
 * of the job's request included. Only the small marker that stays where the
 * job's record was keeps a deposit.
 */
export function purchaseDeposits(
  chain: Chain,
  buyer: Address,
  rent?: (space: number) => bigint,
  tokenTask?: Address,
): Promise<JobDeposits> {
  return jobDeposits(chain, buyer, true, rent, tokenTask);
}

/**
 * The same for a request posted for anyone to take: the accounts are those
 * of a hire without the record that ties a hire to its service.
 */
export function requestDeposits(
  chain: Chain,
  creator: Address,
  rent?: (space: number) => bigint,
  tokenTask?: Address,
): Promise<JobDeposits> {
  return jobDeposits(chain, creator, false, rent, tokenTask);
}

async function jobDeposits(
  chain: Chain,
  payer: Address,
  hired: boolean,
  rent: (space: number) => bigint | Promise<bigint> = space => chain.getMinimumBalanceForRentExemption(space),
  tokenTask?: Address,
): Promise<JobDeposits> {
  const read = rentReader(chain);
  const minimum = async (size: number) => rent(size);
  // An address that has to be derived is awaited in here. Between two reads of one Promise.all nobody would listen yet
  // when the first of them fails, and a refused read (429) would end the whole process as an unhandled rejection.
  const allocation = async (key: Address | Promise<readonly [Address, ...unknown[]]>, size: number) =>
    facade.initializationRent(await read(typeof key === "string" ? key : (await key)[0]), size, minimum);
  const [taskRent, escrowRent, hireRent, validationRent, jobSpecRent, approvalRent, markerRent] =
    await Promise.all([
      tokenTask ? allocation(tokenTask, TASK_ACCOUNT_SPACE) : rent(TASK_ACCOUNT_SPACE),
      tokenTask ? allocation(findEscrowPda({task: tokenTask}), getTaskEscrowSize()) : rent(getTaskEscrowSize()),
      !hired ? 0n : tokenTask ? allocation(findHireRecordPda({task: tokenTask}), getHireRecordSize()) : rent(getHireRecordSize()),
      tokenTask ? allocation(findTaskValidationConfigPda({task: tokenTask}), getTaskValidationConfigSize()) : rent(getTaskValidationConfigSize()),
      tokenTask ? allocation(findTaskJobSpecPda({task: tokenTask}), TASK_JOB_SPEC_SPACE) : rent(TASK_JOB_SPEC_SPACE),
      rent(getTaskModerationSize()),
      rent(getTaskMarkerSize()),
    ]);
  let total =
    taskRent +
    escrowRent +
    hireRent +
    validationRent +
    jobSpecRent +
    approvalRent +
    FEE_HEADROOM_LAMPORTS;
  // Revision 9: tidying compacts the job's record into a marker, which keeps
  // only its own deposit; the rest of the record's and the safety check's
  // deposits come back.
  let kept = markerRent;
  // The marketplace keeps one record per paying wallet of how often it posts:
  // made, and kept, on that wallet's first job of either kind.
  const [rateLimit] = await findCreateTaskHumanlessAuthorityRateLimitPda({ creator: payer });
  const rate = tokenTask ? await read(rateLimit) : await chain.readAccountInfo(rateLimit);
  const space = getAuthorityRateLimitSize();
  let firstRecordRent = 0n, lastTaskCreated: number | undefined;
  if (rate?.owner === AGENC_COORDINATION_PROGRAM_ADDRESS) {
    if (rate.data.length !== space || !startsWith(Uint8Array.from(rate.data), getAuthorityRateLimitDiscriminatorBytes()))
      throw new WalletError("NETWORK", "The posting record could not be verified.");
    const record = getAuthorityRateLimitDecoder().decode(rate.data);
    if (record.authority !== payer || (tokenTask && (rate.lamports ?? 0n) < await rent(space)))
      throw new WalletError("NETWORK", "The posting record could not be verified.");
    lastTaskCreated = Number(record.lastTaskCreated);
  } else {
    firstRecordRent = tokenTask ? await facade.initializationRent(rate, space, minimum) : await rent(space);
    total += firstRecordRent;
    kept += firstRecordRent;
  }
  const cancellationRent = await creatorRecordCost(chain, payer, rent, !!tokenTask);
  const networkFees = jobNetworkFees(chain);
  return { ...(lastTaskCreated !== undefined && { lastTaskCreated }), ...(tokenTask && { creationRent: [taskRent, escrowRent, hireRent, validationRent, firstRecordRent] }),
    publication: { payer, approval: String(approvalRent + approvalFeeLimit(chain)), activate: String(jobSpecRent + chain.transferFeeLamports) },
    total: total + cancellationRent + networkFees, kept: kept + cancellationRent, networkFees, cancellationRent, moderationFee: approvalFeeLimit(chain), ...(firstRecordRent > 0n && { firstRecordRent }) };
}

/** A cancel pays one transaction fee before it can return any escrow. */
export async function cancelShortfall(
  chain: Chain, payer: Address, token = false,
  costs?: { rent: bigint; maximumFee: bigint; task: Address | undefined; provider: Address | null },
): Promise<bigint> {
  const rent = costs?.rent ?? await creatorRecordCost(chain, payer, undefined, token);
  const maximumFee = costs?.maximumFee ?? chain.transferFeeLamports;
  const balance = await chain.getBalance(payer);
  if (balance >= rent + maximumFee) return 0n;
  // A low balance can prevent simulation itself. In that case keep the approved
  // ceiling. Otherwise price the same instruction, including the worker accounts.
  let fee = maximumFee;
  if (costs?.task && chain.quoteFee && maximumFee > BASE_FEE_LAMPORTS) {
    const { instruction } = await cancelInstruction(chain, createNoopSigner(payer), costs.task, costs.provider);
    try {
      fee = await chain.quoteFee(payer, [instruction]);
    } catch (error) {
      if (!(error instanceof WalletError && (error.code === "NOT_AVAILABLE" || error.code === "PRICE_CHANGED"))) throw error;
    }
    if (fee < BASE_FEE_LAMPORTS || fee > maximumFee)
      throw new WalletError("PRICE_CHANGED", "The refund fee changed. Review the cost again.");
  }
  return balance < rent + fee ? rent + fee - balance : 0n;
}

/**
 * Lamports the wallet `creator` pays, once, to start its marketplace record of
 * turn-downs and cancels: the record's rent, read live, or 0 once it exists.
 * Its first turn-down or cancel pays it, before any refund, and it never
 * comes back.
 */
export async function creatorRecordCost(chain: Chain, creator: Address,
  rent: (space: number) => bigint | Promise<bigint> = space => chain.getMinimumBalanceForRentExemption(space),
  token = false,
): Promise<bigint> {
  if (token) return (await facade.missingRecordCost(rentReader(chain), async size => rent(size), {creator, verifyRecords:true})).lamports;
  const [record] = await findCreatorStatsPda({ authority: creator });
  const info = await chain.readAccountInfo(record);
  if (
    info !== null &&
    info.owner === AGENC_COORDINATION_PROGRAM_ADDRESS &&
    startsWith(info.data, getCreatorStatsDiscriminatorBytes())
  ) {
    return 0n;
  }
  return rent(getCreatorStatsSize());
}

/** An owner-aware reader over the wallet's chain, for the SDK's turn-down readers. */
export function snapshotReader(chain: Chain): facade.ReadAccountSnapshot {
  return async (account) => {
    return chain.readRawAccount(account);
  };
}

/**
 * How a refusal for lack of money says its amounts: `cost` for what something
 * costs, `add` for what to add (never less than enough). The wallet passes the
 * person's own money (dollars when it knows a rate); the default is exact SOL.
 */
export interface AmountWords {
  cost(lamports: bigint): string;
  add(lamports: bigint): string;
}

export const SOL_AMOUNT_WORDS: AmountWords = { cost: solText, add: solText };

/**
 * Fail before signing when `payer` cannot pay `cost` on top of fee headroom,
 * saying what the cost is for and how much to add.
 */
async function requireBalanceFor(
  chain: Chain,
  payer: Address,
  cost: bigint,
  what: string,
  words: AmountWords,
  fee = FEE_HEADROOM_LAMPORTS,
): Promise<void> {
  if (cost === 0n && fee === FEE_HEADROOM_LAMPORTS) return;
  const balance = await chain.getBalance(payer);
  const needed = cost + fee;
  if (balance < needed) {
    throw new WalletError(
      "NOT_ENOUGH_MONEY",
      `${what} starts your marketplace record, which costs ${words.cost(cost)} once and does not come back. Add at least ${words.add(needed - balance)} and try again.`,
    );
  }
}

/** Lamports as SOL, every digit kept, trailing zeros dropped. */
export function solText(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const frac = trimTrailingZeros((lamports % 1_000_000_000n).toString().padStart(9, "0"));
  return `${whole}${frac.length > 0 ? `.${frac}` : ""} SOL`;
}

/** The task address a purchase will create. */
export async function taskAddressFor(buyer: Address, taskId: Uint8Array): Promise<Address> {
  const [task] = await findTaskPda({ creator: buyer, taskId });
  return task;
}

function gateArgs(gate: GateAccounts): { moderator: Address; moderatorIsAttestor?: true } {
  return gate.moderatorIsAttestor
    ? { moderator: gate.moderator, moderatorIsAttestor: true }
    : { moderator: gate.moderator };
}

/**
 * Only the allocations in this instruction leave the payer now. Later work keeps its separate reserve. What they cost is read
 * before the fee is asked for and again right before the signature, each time in one look at `accounts`. A step that has just
 * read them for its own checks gives that look as `seen`.
 */
async function tokenSend(
  chain: Chain, signer: KeyPairSigner, instructions: Instruction[],
  costs: { accounts: readonly Address[]; rent(look: Chain): Promise<bigint[]>; seen?: Chain | undefined },
  options?: Pick<SendOptions, "assertAuthorized" | "maxRetries" | "onSigned">,
) {
  const look = () => atOnce(chain, [RENT, signer.address, ...costs.accounts]);
  const first = costs.seen ?? await look(), quoted = await costs.rent(first);
  const checkBalance = async (now: Chain, fee: bigint, rents = quoted) => {
    const total = rents.reduce((sum, amount) => sum + amount, 0n);
    if (await now.getBalance(signer.address) < total + fee)
      throw new WalletError("NOT_ENOUGH_MONEY", "Add SOL for account rent and network fees.");
  };
  // An owner action with its final snapshot already in hand reserved the
  // maximum network fee. Check that full amount, including the rent above.
  if (signingRound.getStore()?.look === first) {
    await checkBalance(first, chain.transferFeeLamports);
    return chain.clientFor(signer).send(instructions, options);
  }
  await checkBalance(first, chain.quoteFee ? BASE_FEE_LAMPORTS : chain.transferFeeLamports);
  // The quoted fee is the fee that is paid: its price and size are asked for once and hold for this transaction.
  return feeQuote.run({ prices: new Map(), workSizes: new Map(), checked: new Set(), ...feeQuote.getStore() }, async () => {
    const fee = await chain.quoteFee?.(signer.address, instructions) ?? chain.transferFeeLamports;
    const now = await look(), current = await costs.rent(now);
    if (fee <= 0n || current.length !== quoted.length || current.some((value, i) => value > quoted[i]!) ||
        (await readHireRent(now)).hex !== (await readHireRent(first)).hex)
      throw new WalletError("PRICE_CHANGED", "The account rent or fee changed. Review a new quote.");
    await checkBalance(now, fee, current);
    return chain.clientFor(signer, { expectedFee: fee }).send(instructions, options);
  });
}

async function tokenCreationRent(chain: Chain, owner: Address, task: Address, amount: bigint, hired: boolean) {
  await tokenEntry(chain, owner, amount);
  const [accounts, custody] = await Promise.all([
    jobDeposits(chain, owner, hired, undefined, task),
    facade.tokenCustodyRent(rentReader(chain), n => chain.getMinimumBalanceForRentExemption(n), task, USDC),
  ]);
  return [...accounts.creationRent!, custody.ledger, custody.vault];
}

async function tokenRecordRents(chain: Chain, creator: Address, workerAgent: Address) {
  const records = await facade.missingRecordCost(rentReader(chain), n => chain.getMinimumBalanceForRentExemption(n),
    { creator, workerAgent, verifyRecords: true });
  return [records.creatorRecord!.lamports, records.workerRecord!.lamports];
}

/** The records of both sides of a job, as a settlement pays for them. */
async function recordRents(creator: Address, workerAgent: Address) {
  const pdas = await Promise.all([findCreatorStatsPda({ authority: creator }), findWorkerStatsPda({ worker: workerAgent })]);
  return { accounts: pdas.map(([key]) => key), rent: (look: Chain) => tokenRecordRents(look, creator, workerAgent) };
}

export interface HireIntent {
  mint?: string;
  listing: Address;
  providerAgent: Address;
  taskId: Uint8Array;
  jobSpecHash: Uint8Array;
  priceLamports: bigint;
  listingVersion: bigint;
  listingSpecHash: Uint8Array;
  reviewWindowSecs: bigint;
}

/** Send the hire: creates the task and puts the price in escrow. */
export async function sendHire(
  chain: Chain,
  buyer: KeyPairSigner,
  intent: HireIntent,
  gate: GateAccounts,
  protocolFeeBps: number,
  rentTerms: string,
  options?: Pick<SendOptions, "onSigned" | "assertAuthorized">,
  /** The look the checks of this hire were made in, a moment ago. */
  seen?: Chain,
): Promise<string> {
  const guards = await hireCostAssertions(protocolFeeBps, rentTerms);
  const ix = await facade.hireFromListingHumanless({
    creator: buyer,
    listing: intent.listing,
    providerAgent: intent.providerAgent,
    taskId: intent.taskId,
    taskJobSpecHash: intent.jobSpecHash,
    expectedPrice: intent.priceLamports,
    expectedVersion: intent.listingVersion,
    reviewWindowSecs: intent.reviewWindowSecs,
    listingSpecHash: intent.listingSpecHash,
    ...gateArgs(gate),
    ...(gate.record !== undefined ? { listingModeration: gate.record } : {}),
  });
  const hire = intent.mint ? await ingress(ix,buyer.address,await taskAddressFor(buyer.address,intent.taskId)) : ix;
  if (intent.mint) {
    const task = await taskAddressFor(buyer.address, intent.taskId);
    return (await tokenSend(chain, buyer, [...guards, hire], { accounts: await orderAccounts(buyer.address, task, true), seen,
      rent: look => tokenCreationRent(look, buyer.address, task, intent.priceLamports, true) }, options)).signature;
  }
  return (await chain.clientFor(buyer).send([...guards, hire], options)).signature;
}

/**
 * True when the task at the journaled address is exactly the purchase that
 * was intended: created by this buyer, for this listing, price and job spec.
 */
export async function hireLanded(
  chain: Chain,
  buyer: Address,
  task: Address,
  intent: Pick<HireIntent, "mint" | "listing" | "priceLamports" | "jobSpecHash">,
): Promise<boolean> {
  const account = await readTask(chain, task);
  if (account === null) return false;
  if (taskMint(account) !== intent.mint || account.creator !== buyer || account.rewardAmount !== intent.priceLamports) {
    throw new WalletError("INTERNAL", "A job on the marketplace does not match Market's records.");
  }
  const hire = await readHireRecord(chain, task);
  if (hire !== null && hire.listing !== intent.listing) {
    throw new WalletError("INTERNAL", "A job on the marketplace does not match Market's records.");
  }
  // A hired task carries its job-spec commitment in the second half of the
  // 64-byte description field.
  const description = new Uint8Array(account.description);
  if (description.length === 64 && !bytesEqual(description.subarray(32), intent.jobSpecHash)) {
    throw new WalletError("INTERNAL", "A job on the marketplace does not match Market's records.");
  }
  return true;
}

// ------------------------------------------------- posting a request
//
// A request is a job nobody was hired for: anyone may take it. It is the
// marketplace's single-worker task with the buyer's review forced on, the
// door a wallet with no registered agent uses.

export interface RequestIntent {
  mint?: string;
  maxEntries?: number;
  minReputation: number;
  requiredCapabilities: bigint;
  taskId: Uint8Array;
  /** Canonical hash of the published request. The task commits to it. */
  jobSpecHash: Uint8Array;
  rewardLamports: bigint;
  /** Unix seconds: when the work must be delivered by. */
  deadline: bigint;
  reviewWindowSecs: bigint;
}

/** The 64-byte description a request's task carries: the request's hash, then zeros. */
export function requestDescription(jobSpecHash: Uint8Array): Uint8Array {
  const description = new Uint8Array(64);
  description.set(jobSpecHash.subarray(0, 32), 0);
  return description;
}

/**
 * Post the request: creates the task for one worker with the buyer's review
 * on, and puts the reward in escrow.
 */
export async function sendRequest(
  chain: Chain,
  creator: KeyPairSigner,
  intent: RequestIntent,
  options?: Pick<SendOptions, "onSigned" | "assertAuthorized">,
  /** The look the checks of this request were made in, a moment ago. */
  seen?: Chain,
): Promise<string> {
  const client = chain.clientFor(creator);
  const ix = await facade.createTaskHumanless({
      creator,
      taskId: intent.taskId,
      requiredCapabilities: intent.requiredCapabilities,
      description: requestDescription(intent.jobSpecHash),
      rewardAmount: intent.rewardLamports,
      deadline: intent.deadline,
      minReputation: intent.minReputation,
      reviewWindowSecs: intent.reviewWindowSecs,
    });
  const create = intent.mint ? await ingress(ix, creator.address, await taskAddressFor(creator.address, intent.taskId), 7) : ix;
  if (intent.mint) {
    const task = await taskAddressFor(creator.address, intent.taskId);
    return (await tokenSend(chain, creator, [create], { accounts: await orderAccounts(creator.address, task, false), seen,
      rent: look => tokenCreationRent(look, creator.address, task, intent.rewardLamports, false) }, options)).signature;
  }
  const result = await client.send([create], options);
  return result.signature;
}

/**
 * True when the task at the journaled address is exactly the request that
 * was meant: created by this wallet, for this reward and this request, and
 * not tied to any service.
 */
export async function requestLanded(
  chain: Chain,
  creator: Address,
  task: Address,
  intent: Pick<RequestIntent, "mint" | "rewardLamports" | "jobSpecHash" | "minReputation" | "requiredCapabilities" | "deadline" | "maxEntries">,
): Promise<boolean> {
  const account = await readTask(chain, task);
  if (account === null) return false;
  const mismatch = (): never => {
    throw new WalletError("INTERNAL", "A job on the marketplace does not match Market's records.");
  };
  if (taskMint(account) !== intent.mint || account.creator !== creator || account.rewardAmount !== intent.rewardLamports ||
      account.minReputation !== intent.minReputation || account.requiredCapabilities !== intent.requiredCapabilities ||
      account.deadline !== intent.deadline || account.maxWorkers !== (intent.maxEntries ?? 1) ||
      Number(account.taskType) !== (intent.maxEntries === undefined ? 0 : 2)) mismatch();
  if (!bytesEqual(new Uint8Array(account.description), requestDescription(intent.jobSpecHash))) mismatch();
  if ((await readHireRecord(chain, task)) !== null) mismatch();
  return true;
}

/**
 * The agent that took a request, found by its claim on the task. Null while
 * nobody holds one. Needs a program-account scan, so it is asked only once
 * the task says someone took it.
 */
export async function requestWorker(chain: Chain, task: Address): Promise<Address | null> {
  const found = await resolveProgramAccountsTransport(chain.gpa).getProgramAccounts({
    filters: [
      { memcmp: { offset: 0, bytes: Uint8Array.from(getTaskClaimDiscriminatorBytes()) } },
      { memcmp: { offset: TASK_CLAIM_TASK_OFFSET, bytes: Uint8Array.from(getAddressEncoder().encode(task)) } },
    ],
  });
  for (const entry of found) {
    try {
      const claim = getTaskClaimDecoder().decode(entry.data);
      if (claim.task !== task) continue;
      // The claim's address proves which worker it belongs to.
      const [expected] = await findClaimPda({ task, bidder: claim.worker });
      if (expected === entry.address) return claim.worker;
    } catch {
      // Not a claim this wallet can read; keep looking.
    }
  }
  return null;
}

/** A pass that finds more requests taken than this reads all claims at once. */
const SCANS_ONE_BY_ONE = 2;

/**
 * Who took each of these requests. A scan is the dearest call there is, so one scan of all claims answers for many of them, and
 * only whose a claim is and for which job travels. Where a connection has no such scan they are asked for one after the other.
 */
export function requestWorkers(chain: Chain, tasks: readonly Address[]): (task: Address) => Promise<Address | null> {
  const source = chain.gpa as unknown as Partial<Rpc<GetProgramAccountsApi>> & { getAccountInfo?: unknown };
  const claims = async () => {
    const rows = await freeTurn(chain, () => source.getProgramAccounts!(AGENC_COORDINATION_PROGRAM_ADDRESS, {
      commitment: "confirmed", encoding: "base64", dataSlice: { offset: TASK_CLAIM_TASK_OFFSET, length: 64 },
      filters: [{ memcmp: { offset: 0n, encoding: "base64", bytes: Buffer.from(getTaskClaimDiscriminatorBytes()).toString("base64") as Base64EncodedBytes } }],
    }).send());
    const wanted = new Set<string>(tasks), found = new Map<Address, Address>();
    for (const { pubkey, account } of rows) {
      const bytes = Buffer.from(account.data[0], "base64"), [task, worker] = [bytes.subarray(0, 32), bytes.subarray(32, 64)].map(key => getAddressDecoder().decode(key)) as [Address, Address];
      // The claim's address proves which worker it belongs to.
      if (wanted.has(task) && (await findClaimPda({ task, bidder: worker }))[0] === pubkey) found.set(task, worker);
    }
    return found;
  };
  const all = tasks.length > SCANS_ONE_BY_ONE && typeof source.getAccountInfo === "function" ? claims() : null;
  all?.catch(() => undefined);
  let before: Promise<unknown> = Promise.resolve();
  return async task => {
    const found = await all?.catch(error => { if (chain.rpcPaused) throw error; return null; });
    if (found && tasks.includes(task)) return found.get(task) ?? null;
    const own = before.then(() => freeTurn(chain, () => requestWorker(chain, task)));
    before = own.catch(() => undefined);
    return own;
  };
}

/** Only the funded task we created can authorize publication or an unclaimed refund. */
export async function inspectFunding(chain: Chain, task: Address, creator: Address,
  job: Pick<import("./store.js").JobRecord, "kind" | "mint" | "priceLamports" | "jobSpecHashHex">) {
  const found = await facade.readTask(snapshotReader(chain), task);
  if (found.kind === "missing") return null;
  const mismatch = () => new WalletError("NOT_ALLOWED", "The funded job does not match Market's records.");
  if (found.kind === "closed") {
    if (found.marker.creator !== creator) throw mismatch();
    return { status: found.status, unclaimed: false, deadline: 0 };
  }
  const row = found.task;
  const status = STATUS_NAMES[Number(row.status)];
  const hash = values.hexToBytes(job.jobSpecHashHex);
  const description = new Uint8Array(row.description);
  if (!status || row.creator !== creator || row.rewardAmount !== BigInt(job.priceLamports) || taskMint(row) !== job.mint ||
      !(job.kind === "request" ? bytesEqual(description, requestDescription(hash)) : bytesEqual(description.subarray(32), hash)))
    throw mismatch();
  return { status, unclaimed: status === "open" && row.currentWorkers === 0 && row.completions === 0, deadline: Number(row.deadline) };
}

/** A different commitment is neither proof of publication nor permission to overwrite it. */
export async function activationState(chain: Chain, task: Address,
  expected?: { creator: Address; hash: Uint8Array; uri: string | null }) {
  const [pda] = await findTaskJobSpecPda({ task });
  const spec = await readProgramAccount(chain, pda, getTaskJobSpecDiscriminatorBytes(), (data) =>
    getTaskJobSpecDecoder().decode(data),
  undefined, expected && { isAbsent: row => row.owner === SYSTEM_PROGRAM_ADDRESS && !row.data.length });
  if (!spec) return "missing";
  if (spec.task !== task || !spec.jobSpecUri.trim() || (expected && (spec.creator !== expected.creator ||
      !bytesEqual(spec.jobSpecHash, expected.hash) || (expected.uri !== null && spec.jobSpecUri !== expected.uri)))) return "different";
  return "verified";
}

/** Cleanup only needs to know whether a pointer exists. */
export async function isActivated(chain: Chain, task: Address): Promise<boolean> {
  return await activationState(chain, task) === "verified";
}

/** Pin the attested job spec so providers can read it and start. */
export async function sendActivation(
  chain: Chain,
  buyer: KeyPairSigner,
  input: { task: Address; jobSpecHash: Uint8Array; jobSpecUri: string },
  gate: GateAccounts,
  /** Approved Rent bytes (hex) of a hire. The job spec's deposit is checked against them, also at landing. */
  approvedRentTerms?: string,
  /** The look that found the approval, a moment ago. */
  seen = chain,
): Promise<string> {
  const client = chain.clientFor(buyer);
  const spec = {
    task: input.task,
    creator: buyer,
    jobSpecHash: input.jobSpecHash,
    jobSpecUri: input.jobSpecUri,
    ...gateArgs(gate),
    ...(gate.record !== undefined ? { taskModeration: gate.record } : {}),
  };
  if (approvedRentTerms === undefined) return (await client.setTaskJobSpec(spec)).signature;
  const current = await laterRentWithinApproval(seen, approvedRentTerms, [TASK_JOB_SPEC_SPACE]);
  if (current === null) throw new LaterRentRose();
  const guard = lighthouse.assertBytes(lighthouse.RENT, 0, Buffer.from(current, "hex"));
  return (await client.send([guard, await facade.setTaskJobSpec(spec)])).signature;
}

/** A hire's later account would cost more than the buyer approved. */
export class LaterRentRose extends WalletError {
  constructor() {
    super("PRICE_CHANGED", "The network's account deposits rose after you approved this job.");
  }
}

const STATUS_NAMES: Record<number, ChainTaskStatus> = {
  [TaskStatus.Open]: "open",
  [TaskStatus.InProgress]: "in_progress",
  [TaskStatus.PendingValidation]: "pending_validation",
  [TaskStatus.Completed]: "completed",
  [TaskStatus.Cancelled]: "cancelled",
  [TaskStatus.Disputed]: "disputed",
  [TaskStatus.RejectFrozen]: "reject_frozen",
};

export const taskStatusName = (task: Pick<Task, "status">): ChainTaskStatus | null => STATUS_NAMES[Number(task.status)] ?? null;

/** A turned-down job, as the chain shows it (see the SDK's `readTurnDown`). */
export interface TurnDownOnChain {
  /**
   * True: a revision 9 turn-down. The provider may dispute it until
   * `disputeUntil`; the buyer is refunded unless a ruling pays the provider.
   * False: a turn-down made before revision 9. If nobody rules by its review
   * time (`disputeUntil` here), the provider is paid.
   */
  disputable: boolean;
  /** Unix seconds: the last second the provider may dispute (or, before revision 9, the review time). */
  disputeUntil: number;
  /** Lamports a dispute posts as its bond. */
  bondLamports: bigint;
  /** Unix seconds: the last second a ruling may land, once disputed. Null before a dispute. */
  rulingUntil: number | null;
  /** Whether the provider may dispute it now, by the cluster's clock. */
  disputeOpen: boolean;
  /**
   * The marketplace suspended the provider's agent. The program refuses a
   * suspended agent's dispute (`AgentSuspended`), so none is offered.
   */
  providerSuspended: boolean;
  /** What an expiry sent now would do, or null while it cannot be sent yet. */
  expiryDue: "refunds_buyer" | "pays_provider" | null;
}

export interface JobOnChain {
  /** A worker can give up a claim and take the same task again between observations. */
  claimGeneration?: string;
  status: ChainTaskStatus;
  /** Closed markers no longer carry the reward mint. */
  tokenReward?: boolean;
  mint?: string;
  /** Unix seconds; 0 when the task has no deadline. */
  deadline: number;
  rewardLamports: bigint;
  workers: number;
  completions: number;
  submission: {
    address: Address;
    status: SubmissionStatus;
    proofHashHex: string;
    resultData: Uint8Array;
    reviewDeadlineAt: number;
    submissionCount: number;
  } | null;
  /** While the job is turned down (reject_frozen): the turn-down. Null otherwise. */
  turnDown: TurnDownOnChain | null;
  /**
   * Revision 9: the job was tidied and its record compacted into a marker
   * that keeps only how it ended. Its deadline, price and counts are then
   * gone (read as 0).
   */
  closed: boolean;
}

/** A delivered job by its account: it still waits for its buyer or for the end of its turn-down, or it went on. Null when the account does not say. */
export async function deliveredStands(read: AccountSnapshotReader, task: Address): Promise<"waits" | "went on" | null> {
  const seen = await facade.readTask(read, task);
  if (seen.kind === "missing") return null;
  return seen.kind === "task" && (seen.task.status === TaskStatus.PendingValidation || seen.task.status === TaskStatus.RejectFrozen) ? "waits" : "went on";
}

/** Undefined means the task could not be read, so keep any known turn-down. */
export async function inspectTurnDown(
  chain: Chain, task: Address, provider: Address, read?: AccountSnapshotReader, clock?: () => Promise<number>,
) {
  const seen = await facade.readTask(read ?? snapshotReader(chain), task);
  if (seen.kind === "missing") return undefined;
  return seen.kind === "task" && seen.task.status === TaskStatus.RejectFrozen
    ? readTurnDownOnChain(chain, task, provider, read, clock, seen.task) : null;
}

/**
 * Read a turned-down job's turn-down, or null when the job is not frozen.
 * `read` and `clock` let a pass that already read the accounts and the clock
 * for many jobs share them. A decision to send never passes them.
 */
export async function readTurnDownOnChain(
  chain: Chain,
  task: Address,
  providerAgent: Address,
  read?: AccountSnapshotReader,
  clock?: () => Promise<number>,
  account?: Task,
): Promise<TurnDownOnChain | null> {
  const turnDown = await facade.readTurnDown(read ?? snapshotReader(chain), {
    task,
    worker: providerAgent,
  });
  if (turnDown === null) return null;
  const source = account ?? await readTask(chain,task,read);
  if (!source) throw new WalletError("NETWORK","The job terms could not be verified.");
  const bond = taskMint(source)
    ? (await tokenLedger(read ? {readRawAccount: read} : chain,task,source.creator)).bond : turnDown.bondToDispute;
  const stage = facade.turnDownStage(turnDown, await (clock ? clock() : chain.clusterTime({ fresh: true })));
  const agent = await readAgent(chain, providerAgent, read);
  return {
    disputable: turnDown.disputable,
    disputeUntil: Number(turnDown.reviewDeadlineAt),
    bondLamports: bond,
    rulingUntil: turnDown.dispute === null ? null : Number(turnDown.dispute.rulingDeadline),
    disputeOpen: stage === "dispute_window",
    providerSuspended: agent !== null && Number(agent.status) === AgentStatus.Suspended,
    expiryDue:
      stage === "legacy_payout_due"
        ? "pays_provider"
        : stage === "refund_due" || stage === "unruled_refund_due"
          ? "refunds_buyer"
          : null,
  };
}

export async function readSubmission(
  chain: Chain,
  task: Address,
  providerAgent: Address,
  read?: AccountSnapshotReader,
): Promise<{ address: Address; claim: Address; account: TaskSubmission } | null> {
  const [claim] = await findClaimPda({ task, bidder: providerAgent });
  const [submission] = await findTaskSubmissionPda({ claim });
  const account = await readProgramAccount(
    chain,
    submission,
    getTaskSubmissionDiscriminatorBytes(),
    (data) => getTaskSubmissionDecoder().decode(data),
    read,
  );
  if (account === null || account.task !== task) return null;
  return { address: submission, claim, account };
}

/** A fresh account batch for one observation pass. Background callers can opt out of single reads on failure. */
export async function observeAccounts(chain: Chain, addresses: readonly Address[], fallback = true): Promise<AccountSnapshotReader | undefined> {
  const unique = [...new Set(addresses)];
  // The RPC splits larger requests into separate slots. Keep each job's
  // accounts together, or let its lane read them when it observes the job.
  if (!unique.length || (fallback && unique.length === 1) || unique.length > 100) return undefined;
  let accounts: Awaited<ReturnType<Chain["readRawAccounts"]>>;
  try {
    // One account costs less by itself than in a batch.
    accounts = unique.length === 1 ? [await chain.readRawAccount(unique[0]!)] : await chain.readRawAccounts(unique);
    if (accounts.length !== unique.length || unique.some((_, i) => accounts[i] === undefined)) {
      throw new WalletError("NETWORK", "The network returned an incomplete batch.");
    }
  } catch (error) {
    // The RPC chain wraps transport failures in NETWORK. Adapters may pass through a status or a timeout.
    // Keep individual reads for a local account error so one bad account cannot stall unrelated jobs.
    const status = (error as { status?: number } | null)?.status;
    const network = chain.rpcPaused || (error instanceof WalletError && error.code === "NETWORK") ||
      isNetworkTrouble(error) || status === 429 || (status !== undefined && status >= 500) ||
      (error instanceof Error && /\b(429|5\d\d|timeout|timed out|unreachable|offline)\b/i.test(error.message));
    if (fallback || !network) return undefined;
    return async () => { throw error; };
  }
  const batch = new Map(unique.map((key, index) => [key, accounts[index]!]));
  return async key => batch.has(key) ? batch.get(key)! : chain.readRawAccount(key);
}

const CLOCK_SYSVAR_KEY = address("SysvarC1ock11111111111111111111111111111111");

/** A job somebody works on: the job, what was handed in, and who holds it. */
export async function deliveryAccounts(task: Address, provider: Address): Promise<[Address, Address, Address]> {
  const [claim] = await findClaimPda({ task, bidder: provider });
  return [task, (await findTaskSubmissionPda({ claim }))[0], claim];
}

/** What a turn-down of a job adds: its bond and, in USDC, the job's own book. */
export async function turnDownAccounts(task: Address, mint?: string): Promise<Address[]> {
  return [...(mint ? [(await ledger(task))[0], USDC as Address] : []), await facade.findRejectionDisputeBondPda(task)];
}

/**
 * The accounts of the jobs one pass tracks, in as few reads as the endpoint allows. With `onClock` the clock sysvar rides in
 * the first of those reads: the clock and the accounts come from one slot, and the pass needs no read of its own for the
 * clock (0.1.30). `onClock` gets the chain's seconds once, when the batch that held the clock has answered.
 */
export async function observeJobs(chain: Chain, jobs: ReadonlyArray<{
  task: Address; provider: Address | null; mint?: string; frozen?: boolean; checkRecord?: boolean;
}>, onClock?: (seconds: number) => void, registrations?: ReadonlyMap<Address, RawAccount | null>,
  balances?: { addresses: Address[]; accept: (values: bigint[], rows: (RawAccount | null)[]) => void }) {
  const groups = await Promise.all(jobs.map(async ({ task, provider, mint, frozen = true, checkRecord }) => {
    if (provider === null) return [task];
    const keys = [...await deliveryAccounts(task, provider), ...(registrations?.has(provider) ? [] : [provider])];
    if (frozen) keys.push(...await turnDownAccounts(task, mint));
    if (checkRecord) keys.push(await providerRecordAddress(provider));
    return keys;
  })).catch(() => null);
  if (groups === null) return undefined;
  // Whole jobs fill each call (at most 100 keys), so one job's accounts come from one slot. The clock has its place in the first
  // one: every job of the pass needs it, and a call of its own could be left out or refused.
  const calls: Address[][] = [];
  const withClock = onClock !== undefined && groups.length > 0;
  let used = new Set<Address>();
  for (const group of groups) {
    const fresh = group.filter(key => !used.has(key)), room = withClock && calls.length === 0 ? 99 : 100;
    if (used.size + fresh.length > room && used.size > 0) { calls.push([...used]); used = new Set(); }
    for (const key of group) used.add(key);
  }
  if (used.size > 0) calls.push([...used]);
  if (withClock) calls[0]!.push(CLOCK_SYSVAR_KEY);
  // Only piggyback balances if the entire set fits. Never split a job or
  // make an additional call for a panel read.
  const balanceIndex = balances ? calls.findIndex(keys => keys.length + balances.addresses.length <= 100) : -1;
  if (balances && balanceIndex >= 0) calls[balanceIndex]!.push(...balances.addresses);
  // The clock is handed on when the call that carried it answers, not when the last call does: a later call that waits
  // in the limiter's queue would otherwise stamp an old clock as new.
  const readers = await Promise.all(calls.map(async (keys, index) => {
    const reader = await observeAccounts(chain, keys, false);
    if (index === 0 && withClock && reader !== undefined) {
      // A failed batch has no clock sample.
      const clock = await reader(CLOCK_SYSVAR_KEY).catch(() => null);
      if (clock !== null && clock.data.length >= 40) onClock!(Number(Buffer.from(clock.data).readBigInt64LE(32)));
    }
    if (balances && index === balanceIndex && reader) {
      const rows = await Promise.all(balances.addresses.map(reader)).catch(() => null);
      if (rows && rows.every(row => row === null || typeof row.lamports === "bigint")) {
        balances.accept(rows.map(row => row?.lamports ?? 0n), rows);
      }
    }
    return reader;
  }));
  if (calls.length === 1 && !registrations?.size) return readers[0];
  const covered = new Map<Address, number>();
  calls.forEach((keys, index) => { for (const key of keys) if (readers[index] !== undefined) covered.set(key, index); });
  return async (key: Address) => {
    const index = covered.get(key);
    if (index !== undefined) return readers[index]!(key);
    return registrations?.has(key) ? registrations.get(key)! : chain.readRawAccount(key);
  };
}

export async function settledOperatorPayment(chain: Chain, task: Address) {
  const read = await facade.readTask(snapshotReader(chain), task);
  if (read.kind === "missing") return null;
  const creator = read.kind === "closed" ? read.marker.creator : read.task.creator;
  const facts = await chain.findSettlement?.(task, creator, { includeFrozen: true });
  if (facts?.operatorPayment) return facts.operatorPayment;
  if (!facts?.unpaidOperator) return null;
  const { address, sellerNet } = facts.unpaidOperator;
  // The task pins the operator at hire. After cleanup the marker has no terms,
  // so require the original hire and the operator slot of its paid settlement.
  if (read.kind === "closed") {
    const hire = await chain.findSettlement?.(task, creator, { includeFrozen: true, listing: true });
    if (!hire?.listing || hire.unpaidOperator?.address !== address || hire.unpaidOperator.sellerNet !== sellerNet) return null;
  } else if (
    read.task.operator !== address || read.task.operatorFeeBps === 0 || read.task.rewardAmount !== facts.priceLamports ||
    read.task.rewardAmount * BigInt(read.task.operatorFeeBps) >= 10_000n
  ) return null;
  return { address, paid: 0n, forfeited: 0n, sellerNet };
}

/**
 * Where a job stands on the chain, or null when its task does not exist.
 * `providerAgent` is null for a request nobody is known to have taken: there
 * is then no delivery to read.
 */
export async function inspectJob(
  chain: Chain,
  task: Address,
  providerAgent: Address | null,
  read?: AccountSnapshotReader,
  clock?: () => Promise<number>,
): Promise<JobOnChain | null> {
  const raw = await (read ?? snapshotReader(chain))(task);
  const taskRead = facade.decodeTaskAccount(raw);
  if (taskRead.kind === "missing") {
    // Only an explicit null slows a background watch down. A wrong owner
    // or an empty account says nothing about a marketplace task.
    if (raw !== null && read) throw new WalletError("NETWORK", "The job account could not be verified.");
    return null;
  }
  if (taskRead.kind === "closed") {
    const submission = providerAgent === null ? null : await readSubmission(chain, task, providerAgent, read);
    return {
      status: taskRead.status,
      deadline: 0,
      rewardLamports: 0n,
      workers: 0,
      completions: 0,
      submission:
        submission === null
          ? null
          : {
              address: submission.address,
              status: submission.account.status,
              proofHashHex: values.bytesToHex(new Uint8Array(submission.account.proofHash)),
              resultData: new Uint8Array(submission.account.resultData),
              reviewDeadlineAt: Number(submission.account.reviewDeadlineAt),
              submissionCount: submission.account.submissionCount,
            },
      turnDown: null,
      closed: true,
    };
  }
  const account = taskRead.task;
  const status = STATUS_NAMES[Number(account.status)];
  if (status === undefined) {
    throw new WalletError("INTERNAL", "The marketplace reported a job state that Market does not know.");
  }
  const submission = providerAgent === null ? null : await readSubmission(chain, task, providerAgent, read);
  const turnDown =
    status === "reject_frozen" && providerAgent !== null
      ? await readTurnDownOnChain(chain, task, providerAgent, read, clock, account)
      : null;
  return {
    status,
    deadline: Number(account.deadline),
    rewardLamports: account.rewardAmount,
    ...(account.rewardMint.__option === "Some" && {mint:account.rewardMint.value}),
    tokenReward: account.rewardMint.__option === "Some",
    claimGeneration: claimGeneration(account),
    workers: account.currentWorkers,
    completions: account.completions,
    submission:
      submission === null
        ? null
        : {
            address: submission.address,
            status: submission.account.status,
            proofHashHex: values.bytesToHex(new Uint8Array(submission.account.proofHash)),
            resultData: new Uint8Array(submission.account.resultData),
            reviewDeadlineAt: Number(submission.account.reviewDeadlineAt),
            submissionCount: submission.account.submissionCount,
          },
    turnDown,
    closed: false,
  };
}

interface Payees {
  workerAuthority: Address;
  treasury: Address;
  operator: Address | null;
  referrer: Address | null;
}

async function settlementPayees(
  chain: Chain,
  task: Task,
  providerAgent: Address,
): Promise<Payees> {
  const agent = await readAgent(chain, providerAgent);
  if (agent === null) {
    throw new WalletError(
      "NOT_AVAILABLE",
      "The provider's account could not be found, so this job cannot be paid from here.",
    );
  }
  const config = await readProtocolConfig(chain);
  return {
    workerAuthority: agent.authority,
    treasury: config.treasury,
    operator: isDefaultAddress(task.operator) || task.operatorFeeBps === 0 ? null : task.operator,
    referrer: isDefaultAddress(task.referrer) || task.referrerFeeBps === 0 ? null : task.referrer,
  };
}

async function sendBuyerDecision(
  chain: Chain, payer: KeyPairSigner, task: Address, provider: Address,
  action: "approve" | "change" | "reject", ix: Instruction, expected: BoundDelivery, seen: Chain, costGuards: readonly Instruction[] = [],
) {
  const [claim] = await findClaimPda({ task, bidder: provider });
  const [submission] = await findTaskSubmissionPda({ claim });
  // The delivery was read again for this (`seen`), after uploads and quotes, and before the decision's blockhash is read: no
  // longer in the signer (0.1.24), where these reads aged the blockhash (a turn-down on mainnet, 2026-12-03, never
  // landed). A scope's own last checks (an automatic change request's) run after these reads, then the blockhash.
  // The signed guards still refuse, on chain, a delivery that changes after this read.
  const [current, account] = await Promise.all([readSubmission(seen, task, provider).then(found => found?.account), readTask(seen, task)]);
  if (!account) throw new WalletError("NOT_FOUND", "That job no longer exists.");
  if (!current || claimGeneration(account) !== expected.claimGeneration || current.claim !== claim || current.worker !== provider || current.status !== SubmissionStatus.Submitted ||
      current.submissionCount !== expected.submissionCount || values.bytesToHex(Uint8Array.from(current.proofHash)) !== expected.deliveryHash) {
    throw new WalletError("NOT_ALLOWED", "The delivery changed before signing. Open the new delivery and review it again.");
  }
  // Cost checks come first. The receipt reader expects the three decision
  // guards immediately before the memo.
  const guards = [...costGuards, ...decisionAssertions(task, account, submission, expected)];
  return chain.clientFor(payer, { review: true }).send([...guards, reviewMemo(action, claim, expected), ix], { maxRetries: 0 });
}

/** Accept the delivery: releases the held price to the provider. */
export async function sendApproval(
  chain: Chain,
  buyer: KeyPairSigner,
  task: Address,
  providerAgent: Address,
  expected: BoundDelivery & {treasury?: string},
  approvedPayees?: Pick<Payees, "workerAuthority" | "treasury">,
): Promise<string> {
  const seen = await atOnce(chain, [...await deliveryAccounts(task, providerAgent), providerAgent, (await findProtocolConfigPda())[0]]);
  const account = await readTask(seen, task);
  if (account === null) throw new WalletError("NOT_FOUND", "That job no longer exists.");
  const payees = await settlementPayees(seen, account, providerAgent);
  if (expected.treasury && payees.treasury !== expected.treasury)
    throw new WalletError("PRICE_CHANGED", "The treasury changed. Review the current settlement quote.");
  if (approvedPayees && (payees.workerAuthority !== approvedPayees.workerAuthority || payees.treasury !== approvedPayees.treasury ||
      payees.operator !== null || payees.referrer !== null)) {
    throw new WalletError("PRICE_CHANGED", "The payout recipients changed. Review a new quote.");
  }
  const [hireRecord] = await findHireRecordPda({ task });
  const [creatorCompletionBond] = await findCreatorCompletionBondPda({
    task,
    creator: buyer.address,
  });
  const [workerCompletionBond] = await findWorkerCompletionBondPda({
    task,
    workerAuthority: payees.workerAuthority,
  });
  const tokens = taskMint(account) && await payeeTokens(task,account,payees.workerAuthority,payees.treasury);
  const ix = await facade.acceptTaskResult({
    ...tokens?.named,
    task,
    worker: providerAgent,
    creator: buyer,
    treasury: payees.treasury,
    workerAuthority: payees.workerAuthority,
    hireRecord,
    creatorCompletionBond,
    workerCompletionBond,
    ...(payees.operator !== null ? { operator: payees.operator } : {}),
    ...(payees.referrer !== null ? { referrer: payees.referrer } : {}),
  });
  const result = await sendBuyerDecision(chain, buyer, task, providerAgent, "approve", tokens ? prefix(ix,tokens.completion) : ix, expected, seen);
  return result.signature;
}

/** Send the delivery back for another round, committing to the note's hash. */
export async function sendChangesRequest(
  chain: Chain,
  buyer: KeyPairSigner,
  task: Address,
  providerAgent: Address,
  changesHash: Uint8Array,
  expected: BoundDelivery,
  before?: number,
): Promise<string> {
  const [claim] = await findClaimPda({ task, bidder: providerAgent });
  const ix = await facade.requestChanges({ task, claim, creator: buyer, changesHash });
  const result = await sendBuyerDecision(chain, buyer, task, providerAgent, "change", ix, expected,
    await atOnce(chain, await deliveryAccounts(task, providerAgent)), before === undefined ? [] : [lighthouse.assertClockBefore(before)]);
  return result.signature;
}

/** The one reason a person gives by turning a delivery down. */
export const TURN_DOWN_REASON = "The delivery does not do what was asked.";

/**
 * What a turn-down commits to: which job, which delivery, the request it
 * answered, and why it was turned down. Each part is public (the task, the
 * delivery's fingerprint and the request's are all recorded with the job), so
 * anyone, the reviewer first, can work the hash out again and see exactly
 * what was turned down and for what.
 */
export async function turnDownReason(input: {
  task: Address;
  /** The fingerprint the provider recorded for the delivery. */
  deliveryHashHex: string;
  /** The fingerprint of the request the job was posted with. */
  requestHashHex: string;
}): Promise<{ document: Record<string, unknown>; hash: Uint8Array; hex: string }> {
  const document = {
    kind: "agenc.marketplace.turnDown",
    v: 1,
    task: input.task,
    delivery: input.deliveryHashHex,
    request: input.requestHashHex,
    reason: TURN_DOWN_REASON,
  };
  const { bytes, hex } = await values.canonicalJobSpecHash(document);
  return { document, hash: bytes, hex };
}

/** Where a provider agent's record of turn-downs, expired claims and disputes lives. */
export async function providerRecordAddress(providerAgent: Address): Promise<Address> {
  const [stats] = await findAgentStatsPda({ creatorAgent: providerAgent });
  return stats;
}

/**
 * Whether the marketplace keeps that record for the provider agent. Since
 * revision 9 the provider's first claim starts it, so only a provider whose
 * claim is older has none; a turn-down then starts it, paid by the buyer. A
 * record is never removed.
 */
export async function providerHasRecord(chain: Chain, providerAgent: Address, read?: AccountSnapshotReader): Promise<boolean> {
  const key = await providerRecordAddress(providerAgent);
  const info = read ? await read(key) : await chain.readAccountInfo(key);
  return (
    info !== null &&
    info.owner === AGENC_COORDINATION_PROGRAM_ADDRESS &&
    startsWith(info.data, getAgentStatsDiscriminatorBytes())
  );
}

/**
 * Turn a delivery down: a freeze that holds the price. It does not hand the
 * money back at once, and a plain rejection that reopened the job for a free
 * refund is refused on these jobs. Since revision 9 the provider has 72
 * hours to dispute the turn-down, posting a bond. If it does not, the buyer
 * is refunded when that time ends. If it does, the marketplace's reviewers
 * rule within 72 hours more: for the provider, the provider is paid; for the
 * buyer, the buyer is refunded and receives the bond; with no ruling, the
 * buyer is refunded and the bond goes back.
 *
 * The turn-down always goes on the provider's record and on the buyer's own,
 * with a reason that says what was turned down (see {@link turnDownReason}).
 * A record that does not exist yet is started by this transaction and paid
 * by the buyer, for good: the buyer's own at its first turn-down or cancel,
 * and the provider's only for a claim made before revision 9. The cost is
 * read before signing, and a wallet that cannot pay it fails here with
 * nothing changed. `recordLamports` says what it paid.
 */
export async function sendRejectAndFreeze(
  chain: Chain,
  buyer: KeyPairSigner,
  task: Address,
  providerAgent: Address,
  rejectionHash: Uint8Array,
  words: AmountWords = SOL_AMOUNT_WORDS,
  expected: BoundDelivery,
  /** The record lamports the buyer approved. A higher current charge is refused. */
  approvedRecordLamports?: bigint,
): Promise<{ signature: string; recordLamports: bigint }> {
  const pdas = await Promise.all([findProtocolConfigPda(), findCreatorStatsPda({ authority: buyer.address }), findWorkerStatsPda({ worker: providerAgent })]);
  const [, submission] = await deliveryAccounts(task, providerAgent);
  const seen = await atOnce(chain, [RENT, buyer.address, task, submission, ...pdas.map(([key]) => key)]);
  // The revision first, so a person on the wrong one is not asked for money.
  await seen.assertSigningRevision?.();
  const cost = await recordCostGuards(seen, { creator: buyer.address, workerAgent: providerAgent }, approvedRecordLamports);
  await requireBalanceFor(seen, buyer.address, cost.lamports, "Turning this down", words, chain.transferFeeLamports);
  const ix = await facade.rejectAndFreeze({ task, worker: providerAgent, creator: buyer, rejectionHash });
  const result = await sendBuyerDecision(chain, buyer, task, providerAgent, "reject", ix, expected, seen, cost.guards);
  return { signature: result.signature, recordLamports: cost.lamports };
}

/**
 * Settle a turned-down job once its time is over. Anyone may send it, so
 * either side's wallet does. What it does depends on the turn-down:
 * revision 9 (with no dispute, or a dispute nobody ruled on) refunds the
 * buyer and returns the provider's claim and submission rent, and its bond
 * when it disputed; a turn-down made before revision 9 pays the provider.
 * `paidProvider` says which it was, read from the chain before sending, so a
 * refund is never recorded as a payment.
 */
export async function sendFrozenExpiry(
  chain: Chain,
  sender: KeyPairSigner,
  task: Address,
  providerAgent: Address,
  expectedTreasury?: string,
): Promise<{ signature: string; paidProvider: boolean }> {
  const account = await readTask(chain, task);
  if (account === null) throw new WalletError("NOT_FOUND", "That job no longer exists.");
  const turnDown = await readTurnDownOnChain(chain, task, providerAgent, undefined, undefined, account);
  if (turnDown === null || turnDown.expiryDue === null) {
    throw new WalletError("NOT_ALLOWED", "This turned-down job cannot be settled yet.");
  }
  const payees = await settlementPayees(chain, account, providerAgent);
  if (expectedTreasury && payees.treasury !== expectedTreasury)
    throw new WalletError("PRICE_CHANGED", "The treasury changed. Review the settlement recipient.");
  const [claim] = await findClaimPda({ task, bidder: providerAgent });
  const [hireRecord] = await findHireRecordPda({ task });
  const client = chain.clientFor(sender);
  const tokens = taskMint(account) && await payeeTokens(task,account,payees.workerAuthority,payees.treasury);
  const ix = await facade.expireRejectFrozen({
      task,
      claim,
      worker: providerAgent,
      treasury: payees.treasury,
      creator: account.creator,
      workerAuthority: payees.workerAuthority,
      authority: sender,
      hireRecord,
      ...(payees.operator !== null ? { operator: payees.operator } : {}),
      ...(payees.referrer !== null ? { referrer: payees.referrer } : {}),
    });
  const result = tokens
    ? await tokenSend(chain, sender, [prefix(ix,tokens.frozen,19)], await recordRents(account.creator, providerAgent))
    : await client.send([ix]);
  return { signature: result.signature, paidProvider: turnDown.expiryDue === "pays_provider" };
}

export async function waiverPlan(chain: Chain, task: Address, providerAgent: Address, authority: TransactionSigner) {
  // Capability is proven by simulation of the actual new instruction against the
  // current deployment. A revision number alone never enables a waiver.
  if (!chain.simulateWork || (chain.network !== "sandbox" && !chain.assertSigningRevision)) return null;
  await chain.assertSigningRevision?.();
  const account = await readTask(chain, task);
  if (!account || account.status !== TaskStatus.RejectFrozen) return null;
  const frozen = await readTurnDownOnChain(chain, task, providerAgent, undefined, undefined, account);
  if (!frozen?.disputable || !frozen.disputeOpen || frozen.rulingUntil !== null ||
      await chain.clusterTime({fresh:true}) > frozen.disputeUntil) return null;
  const payees = await settlementPayees(chain, account, providerAgent);
  if (payees.workerAuthority !== authority.address) return null;
  const [[claim], [hireRecord], rents] = await Promise.all([
    findClaimPda({task,bidder:providerAgent}), findHireRecordPda({task}),
    tokenRecordRents(chain,account.creator,providerAgent),
  ]);
  // Never sign an unquoted record allocation.
  if (rents.some(r => r !== 0n)) return null;
  const base = await facade.acceptTurnDown({
    task, claim, worker:providerAgent, treasury:payees.treasury, creator:account.creator, workerAuthority:authority.address,
    authority, hireRecord, expectedDeadline: BigInt(frozen.disputeUntil),
    ...(payees.operator !== null && {operator:payees.operator}),
    ...(payees.referrer !== null && {referrer:payees.referrer}),
  });
  const tokens = taskMint(account) && await payeeTokens(task,account,authority.address,payees.treasury);
  const ix = tokens ? prefix(base,tokens.frozen,19) : base;
  const sim = await chain.simulateWork(authority.address,ix);
  if (!sim || BigInt(sim.fee) <= 0n || BigInt(sim.fee) > chain.transferFeeLamports) return null;
  const change = sim.changes.find(c => c.address === authority.address);
  if (!change || BigInt(change.delta) < -BigInt(sim.fee)) return null;
  return {ix, terms:{task, worker:authority.address, buyer:account.creator, deadline:frozen.disputeUntil*1000, feeLamports:sim.fee}};
}

/**
 * What the dispute's bond account costs at send time, priced from the Rent bytes the transaction then asserts
 * (0.1.24, as a turn-down's records are): a Rent change before it lands fails the transaction instead of costing
 * more than was read. Lamports already sitting at the bond's address are asserted too, as they lower the cost.
 */
export async function disputeCost(chain: Chain, task: Address): Promise<{ lamports: bigint; guards: Instruction[] }> {
  const [rent, bond] = await Promise.all([readHireRent(chain), facade.findRejectionDisputeBondPda(task)]);
  const account = await chain.readRawAccount(bond);
  const minimum = rent.minimumBalance(getDisputeBondSize());
  const guards: Instruction[] = [lighthouse.assertBytes(lighthouse.RENT, 0, Buffer.from(rent.hex, "hex"))];
  if (account && (account.data.length || account.owner !== "11111111111111111111111111111111")) return { lamports: minimum, guards };
  const held = account?.lamports ?? 0n;
  if (held > 0n) guards.push(lighthouse.assertLamportsAtLeast(bond, held));
  return { lamports: minimum > held ? minimum - held : 0n, guards };
}

export async function disputeDeposit(chain: Chain, task: Address, token = false): Promise<bigint> {
  if (token) return facade.initializationRent(await rentReader(chain)(await facade.findRejectionDisputeBondPda(task)),
    getDisputeBondSize(), n => chain.getMinimumBalanceForRentExemption(n));
  const [rent, account] = await Promise.all([
    chain.getMinimumBalanceForRentExemption(getDisputeBondSize()),
    facade.findRejectionDisputeBondPda(task).then(address => chain.readRawAccount(address)),
  ]);
  if (account && (account.data.length || account.owner !== "11111111111111111111111111111111")) return rent;
  return rent > (account?.lamports ?? 0n) ? rent - (account?.lamports ?? 0n) : 0n;
}

/**
 * The provider disputes a buyer's turn-down of its delivery (revision 9),
 * posting the bond: 10% of the price, at least 0.01 SOL, plus the bond
 * account's rent, which always comes back. The marketplace's reviewers then
 * rule. For the provider: it is paid and the bond comes back. For the buyer:
 * the bond goes to the buyer. With no ruling in time: the buyer is refunded
 * and the bond comes back. This is a person's decision; a wallet never sends
 * it by itself. The delivery's recorded fingerprint is the evidence.
 */
export async function sendDisputeTurnDown(
  chain: Chain,
  provider: KeyPairSigner,
  task: Address,
  providerAgent: Address,
  words: AmountWords = SOL_AMOUNT_WORDS,
  evidence?: { hash: Uint8Array; uri: string },
  /** The total the person approved (the quote's bond, deposit and fee). A higher current cost is refused. */
  approvedLamports?: bigint,
  approvedBond?: bigint,
): Promise<{ signature: string; bondLamports: bigint; depositLamports: bigint }> {
  await chain.assertSigningRevision?.();
  const account = await readTask(chain, task);
  if (account === null) throw new WalletError("NOT_FOUND", "That job no longer exists.");
  const turnDown = await readTurnDownOnChain(chain, task, providerAgent, undefined, undefined, account);
  if (turnDown === null || !turnDown.disputable) {
    throw new WalletError("NOT_ALLOWED", "This job has no turn-down that can be disputed.");
  }
  if (turnDown.rulingUntil !== null) {
    throw new WalletError("NOT_ALLOWED", "This turn-down is already disputed.");
  }
  if (turnDown.providerSuspended) {
    throw new WalletError(
      "NOT_ALLOWED",
      "The marketplace has suspended this agent, and a suspended agent cannot dispute a turn-down. If nobody disputes it in time, the price goes back to the buyer.",
    );
  }
  if ((await chain.clusterTime({ fresh: true })) > turnDown.disputeUntil) {
    throw new WalletError("NOT_ALLOWED", "The time to dispute this turn-down is over.");
  }
  const submission = await readSubmission(chain, task, providerAgent);
  if (submission === null) {
    throw new WalletError("NOT_FOUND", "The turned-down delivery could not be found.");
  }
  const cost = await disputeCost(chain, task);
  const bondRent = cost.lamports;
  const mint = taskMint(account);
  if (mint && approvedBond !== undefined && approvedBond !== turnDown.bondLamports)
    throw new WalletError("PRICE_CHANGED", "The USDC bond changed. Review a new quote.");
  if (mint) requireUsdc(readToken(await chain.readRawAccount(await ata(provider.address)),provider.address),
    turnDown.bondLamports, "bond");
  const needed = (mint ? 0n : turnDown.bondLamports) + bondRent + chain.transferFeeLamports;
  // Never more than the approved quote (0.1.24): the deposit is read again here, and the Rent it was priced at is
  // asserted in the transaction.
  if (approvedLamports !== undefined && needed > approvedLamports) {
    throw new WalletError("PRICE_CHANGED", "This now costs more than you approved. Open the job and review it again.");
  }
  const balance = await chain.getBalance(provider.address);
  if (balance < needed) {
    throw new WalletError(
      "NOT_ENOUGH_MONEY",
      mint ? `Add ${solText(needed - balance)} to the worker for dispute rent and fees.` : `Disputing this turn-down needs ${words.cost(needed)}. That covers the ${words.cost(turnDown.bondLamports)} bond, the ${words.cost(bondRent)} refundable deposit and fees. Add at least ${words.add(needed - balance)} and try again.`,
    );
  }
  const client = chain.clientFor(provider);
  const ix = await facade.disputeRejection({
      task,
      worker: providerAgent,
      creator: account.creator,
      authority: provider,
      evidenceHash: evidence?.hash ?? new Uint8Array(submission.account.proofHash),
      evidenceUri: evidence?.uri ?? "",
    });
  const result = mint ? await tokenSend(chain, provider,
    [...cost.guards, prefix(ix,await workerMetas("dispute",task,provider.address))], {
      ...(signingRound.getStore()?.look === chain && { seen: chain }),
      accounts: [(await ledger(task))[0], await facade.findRejectionDisputeBondPda(task), await ata(provider.address)],
      async rent(look) {
        const current = await tokenLedger(look,task,account.creator);
        const rent = await disputeDeposit(look,task,true);
        if (current.bond !== turnDown.bondLamports || rent > bondRent)
          throw new WalletError("PRICE_CHANGED", "Review the updated USDC bond and SOL rent.");
        requireUsdc(readToken(await look.readRawAccount(await ata(provider.address)),provider.address), current.bond, "bond");
        return [rent];
      } }, {maxRetries:0}) : await client.send([...cost.guards, ix], { maxRetries: 0 });
  return { signature: result.signature, bondLamports: turnDown.bondLamports, depositLamports: bondRent };
}

/**
 * Rule on a turned-down job as the marketplace's reviewer. `payProvider`
 * true overturns the buyer's turn-down and pays the provider; false upholds
 * it and the price goes back to the buyer. Only the marketplace's own
 * approvers can send this, and the program wants at least two of them to
 * agree. Since revision 9 a ruling needs the provider's dispute first, lands
 * within the ruling time, and carries a reason. A wallet never sends it: it
 * is here for the practice marketplace, which has reviewers of its own, and
 * for tests.
 */
export async function sendFrozenRuling(
  chain: Chain,
  reviewers: readonly KeyPairSigner[],
  task: Address,
  providerAgent: Address,
  payProvider: boolean,
): Promise<string> {
  const account = await readTask(chain, task);
  if (account === null) throw new WalletError("NOT_FOUND", "That job no longer exists.");
  const payees = await settlementPayees(chain, account, providerAgent);
  const [claim] = await findClaimPda({ task, bidder: providerAgent });
  const [hireRecord] = await findHireRecordPda({ task });
  const reviewer = reviewers[0];
  if (reviewer === undefined) throw new WalletError("BAD_REQUEST", "A ruling needs a reviewer.");
  const rationale = await values.canonicalJobSpecHash({
    kind: "agenc.marketplace.ruling",
    v: 1,
    task,
    ruling: payProvider ? "pay_provider" : "refund_buyer",
  });
  const client = chain.clientFor(reviewer);
  const tokens = taskMint(account) && await payeeTokens(task,account,payees.workerAuthority,payees.treasury);
  const ix = await facade.resolveRejectFrozen({
      task,
      claim,
      worker: providerAgent,
      treasury: payees.treasury,
      creator: account.creator,
      workerAuthority: payees.workerAuthority,
      authority: reviewer,
      hireRecord,
      approveCompletion: payProvider,
      rationaleHash: rationale.bytes,
      rationaleUri: "",
      multisigSigners: [...reviewers],
      ...(payees.operator !== null ? { operator: payees.operator } : {}),
      ...(payees.referrer !== null ? { referrer: payees.referrer } : {}),
    });
  const result = tokens
    ? await tokenSend(chain, reviewer, [prefix(ix,tokens.frozen,19)], await recordRents(account.creator, providerAgent))
    : await client.send([ix]);
  return result.signature;
}

/**
 * Cancel and refund. Allowed while nobody has started, or after the deadline
 * passed with a provider who started and never delivered (its claim deposit
 * then comes to the buyer too, unless it is still inside its first hour or a
 * dispute was filed on the job). Since revision 9 a cancel also counts on the
 * buyer's marketplace record; the first one starts that record, paid by the
 * buyer before the refund. A wallet that cannot pay it fails here with
 * nothing changed.
 */
export async function sendCancel(
  chain: Chain,
  buyer: KeyPairSigner,
  task: Address,
  providerAgent: Address | null,
  approvedRent?: string,
  /** The look the checks of this cancel were made in, a moment ago. */
  before?: Chain,
): Promise<string> {
  const seen = before ?? await atOnce(chain, await cancelAccounts(buyer.address, task, providerAgent)), [record] = await findCreatorStatsPda({ authority: buyer.address });
  await seen.assertSigningRevision?.();
  const { instruction, token } = await cancelInstruction(seen, buyer, task, providerAgent);
  // Both currencies pay record rent in SOL. Recheck rent and balance after
  // quoting the fee, and bind that fee to the signed transaction.
  const result = await tokenSend(chain, buyer, [instruction], { seen, accounts: [record], async rent(look) {
    const rent = await creatorRecordCost(look, buyer.address, undefined, token);
    if (approvedRent !== undefined && rent > BigInt(approvedRent))
      throw new WalletError("PRICE_CHANGED", "Refund costs changed. Review the new cost before cancelling.");
    return [rent];
  } });
  return result.signature;
}

/** What a cancel goes by: the job, who works on it, the payer with its record, and the marketplace's settings. */
export async function cancelAccounts(buyer: Address, task: Address, providerAgent: Address | null): Promise<Address[]> {
  const [[record], [protocol]] = await Promise.all([findCreatorStatsPda({ authority: buyer }), findProtocolConfigPda()]);
  return [RENT, buyer, record, protocol, task, ...(providerAgent === null ? [] : [providerAgent])];
}

async function cancelInstruction(chain: Chain, buyer: TransactionSigner, task: Address, providerAgent: Address | null) {
  const account = await readTask(chain, task);
  if (account === null) throw new WalletError("NOT_FOUND", "That job no longer exists.");
  if (Number(account.status) === TaskStatus.Open && account.currentWorkers === 0) {
    const token = taskMint(account) && await tokenCancel(task,buyer.address);
    const input = {
      ...token?.named,
      task,
      authority: buyer,
      workerBondAuthority: buyer.address,
    };
    const ix = await facade.cancelTask(input);
    return { instruction: token ? prefix(ix, token.remaining, 16) : ix, token: !!token };
  }
  if (Number(account.status) === TaskStatus.InProgress && account.completions === 0) {
    const agent = providerAgent === null ? null : await readAgent(chain, providerAgent);
    if (agent === null) {
      throw new WalletError("NOT_AVAILABLE", "This job cannot be cancelled from here yet.");
    }
    const worker = providerAgent as Address;
    const [claim] = await findClaimPda({ task, bidder: worker });
    const config = await readProtocolConfig(chain);
    const token = taskMint(account) && await tokenCancel(task,buyer.address,agent.authority);
    const input = {
      ...token?.named,
      task,
      authority: buyer,
      workerBondAuthority: agent.authority,
      workerAccounts: [{ claim, workerAgent: worker, workerAuthority: agent.authority }],
      treasury: config.treasury,
    };
    const ix = await facade.cancelTask(input);
    return { instruction: token ? prefix(ix, token.remaining, 16) : ix, token: !!token };
  }
  throw new WalletError("NOT_ALLOWED", "This job can no longer be cancelled.");
}

/** At most this many of a job's safety-check records are collected in one tidy. */
const TIDY_MODERATION_RECORDS = 4;
/** Where a safety-check record keeps its job: right after its kind (8 bytes). */
const TASK_MODERATION_TASK_OFFSET = 8;

/**
 * The safety-check records of `task` whose deposit comes back to `buyer`:
 * revision 9 records the buyer paid as rent payer. A record the approver paid
 * goes back to the approver and is left alone.
 */
async function buyerPaidModerationRecords(
  chain: Chain,
  task: Address,
  buyer: Address,
): Promise<Address[]> {
  const found = await resolveProgramAccountsTransport(chain.gpa).getProgramAccounts({
    filters: [
      { memcmp: { offset: 0, bytes: Uint8Array.from(getTaskModerationDiscriminatorBytes()) } },
      { memcmp: { offset: TASK_MODERATION_TASK_OFFSET, bytes: Uint8Array.from(getAddressEncoder().encode(task)) } },
    ],
  });
  const records: Address[] = [];
  for (const { address, data } of found) {
    let record: ReturnType<ReturnType<typeof getTaskModerationDecoder>["decode"]>;
    try {
      record = getTaskModerationDecoder().decode(data);
    } catch {
      continue;
    }
    if (record.task !== task) continue;
    if (facade.taskModerationRentRecipient(record) !== buyer) continue;
    records.push(address);
    if (records.length === TIDY_MODERATION_RECORDS) break;
  }
  return records;
}

/** How a job ended: paid to the provider, or its price given back to the buyer. */
export type JobEnd = "paid" | "refunded";

/** The end the marketplace shows for a job, or null while it shows none. */
export function shownEnd(status: ChainTaskStatus | null | undefined): JobEnd | null {
  return status === "completed" ? "paid" : status === "cancelled" ? "refunded" : null;
}

/**
 * The marketplace does not show a finished job where one was expected: it shows none at all (`shown` is null), one that
 * waits for another settlement, or one that did not end as recorded (`shown` is what it says). A node that is a little
 * behind answers like this for a moment, so nothing is final here: the caller looks again.
 */
export class EndNotShown extends WalletError {
  constructor(readonly shown: ChainTaskStatus | null) {
    super("NOT_AVAILABLE", "The marketplace does not show the end of this job yet. Try again in a moment.", { retryable: true });
  }
}

/**
 * Tidy a finished job: release the provider's capacity slot and collect the
 * deposits that can come back. Revision 9: the job's record is compacted
 * into a small marker and the rest of its deposit comes back, with the
 * safety-check record the buyer paid for and any escrow left behind. Safe to
 * call again: on a marker it collects what is still left, and it returns null
 * when there is nothing left to collect. Only the marker says so: anything
 * else than a finished job throws {@link EndNotShown}. `end` is how the job
 * ended by this wallet's records.
 */
export async function sendTidy(
  chain: Chain,
  buyer: KeyPairSigner,
  task: Address,
  providerAgent: Address | null,
  end?: JobEnd,
): Promise<string | null> {
  // One look, right before the transaction is built. It lets the calls of somebody who waits go first.
  const instruction = await prepareTidy(await atOnce(inPassing(chain), await tidyAccounts(task, providerAgent)), buyer, task, providerAgent, end);
  return instruction ? (await chain.clientFor(buyer).send([instruction])).signature : null;
}

/** What tidying a finished job goes by: the job, its records, and what was handed in by whom. */
async function tidyAccounts(task: Address, providerAgent: Address | null): Promise<Address[]> {
  const pdas = await Promise.all([findHireRecordPda({ task }), findTaskJobSpecPda({ task }), findTaskValidationConfigPda({ task }), findTaskAttestorConfigPda({ task })]);
  const [, submission] = providerAgent === null ? [] : await deliveryAccounts(task, providerAgent);
  return [task, ...pdas.map(([key]) => key), ...(providerAgent !== null && submission ? [submission, providerAgent] : [])];
}

export async function prepareTidy(chain: Chain, buyer: TransactionSigner, task: Address, providerAgent: Address | null, end?: JobEnd) {
  const read = await facade.readTask(snapshotReader(chain), task);
  if (read.kind === "missing" || (read.kind === "closed" && read.marker.creator !== buyer.address)) throw new EndNotShown(null);
  const status = read.kind === "closed" ? read.status : taskStatusName(read.task);
  if (shownEnd(status) === null || (end && shownEnd(status) !== end)) throw new EndNotShown(status);
  // Another worker's part of it is still to be settled.
  if (read.kind === "task" && read.task.currentWorkers !== 0) throw new EndNotShown(null);
  const closed = read.kind === "closed";

  // A marker has no hire link or job-spec pointer left to close.
  const hire = closed ? null : await readHireRecord(chain, task);
  const activated = closed ? false : await isActivated(chain, task);
  const children: Parameters<typeof facade.closeTask>[0]["children"] & unknown[] = [];

  const [validationConfig] = await findTaskValidationConfigPda({ task });
  const validation = await chain.readAccountInfo(validationConfig);
  if (
    validation !== null &&
    validation.owner === AGENC_COORDINATION_PROGRAM_ADDRESS &&
    startsWith(validation.data, getTaskValidationConfigDiscriminatorBytes())
  ) {
    children.push({ kind: "creatorFunded", account: validationConfig });
  }

  const submission = providerAgent === null ? null : await readSubmission(chain, task, providerAgent);
  if (
    providerAgent !== null &&
    submission !== null &&
    (submission.account.status === SubmissionStatus.Accepted ||
      submission.account.status === SubmissionStatus.Rejected)
  ) {
    const agent = await readAgent(chain, providerAgent);
    if (agent !== null) {
      children.push({
        kind: "workerSubmission",
        submission: submission.address,
        workerAgent: providerAgent,
        rentRecipient: agent.authority,
      });
    }
  }

  const [attestor] = await findTaskAttestorConfigPda({ task });
  const attestorInfo = await chain.readAccountInfo(attestor);
  if (attestorInfo?.owner === AGENC_COORDINATION_PROGRAM_ADDRESS && startsWith(attestorInfo.data, getTaskAttestorConfigDiscriminatorBytes())) {
    children.push({ kind: "creatorFunded", account: attestor });
  }
  for (const record of await buyerPaidModerationRecords(chain, task, buyer.address)) {
    children.push({ kind: "namedRecipient", account: record, recipient: buyer.address });
  }

  // On a marker, a settled escrow that was left behind comes back too (the
  // close passes the canonical escrow address by default).
  const [escrow] = await findEscrowPda({ task });
  const escrowLeft = closed && (await chain.readAccountInfo(escrow))?.owner === AGENC_COORDINATION_PROGRAM_ADDRESS;
  // A Task always has its own deposit to give back; a marker only what is left.
  if (closed && children.length === 0 && !escrowLeft) return null;

  const [creatorCompletionBond] = await findCreatorCompletionBondPda({
    task,
    creator: buyer.address,
  });
  return facade.closeTask({
    task,
    authority: buyer,
    creatorCompletionBond,
    listing: hire === null ? null : hire.listing,
    ...(activated ? {} : { taskJobSpec: null }),
    children,
  });
}

/** What leaving a rating costs: the record's deposit (never returned) plus a fee. */
export async function ratingCost(chain: Chain): Promise<bigint> {
  return (await chain.getMinimumBalanceForRentExemption(HIRE_RATING_SPACE)) + chain.transferFeeLamports;
}

export async function landedRating(chain: Chain, task: Address, buyer: Address, listing: Address) {
  const [pda] = await findHireRatingPda({ task });
  const row = await readProgramAccount(chain, pda, getHireRatingDiscriminatorBytes(), bytes => getHireRatingDecoder().decode(bytes));
  if (row && (row.task !== task || row.listing !== listing || row.buyer !== buyer || row.score < 1 || row.score > 5))
    throw new WalletError("NOT_ALLOWED", "The rating receipt does not match this hire.");
  return row?.score ?? null;
}

export async function canRateHire(chain: Chain, task: Address, buyer: Address, listing: Address) {
  const [row, hire] = await Promise.all([readTask(chain, task), readHireRecord(chain, task)]);
  return row?.creator === buyer && Number(row.status) === TaskStatus.Completed && hire?.listing === listing &&
    facade.isHireRatingFeeQualified(row);
}

/** Whether this buyer already rated this job. */
export async function alreadyRated(chain: Chain, task: Address): Promise<boolean> {
  const [rating] = await findHireRatingPda({ task });
  const info = await chain.readAccountInfo(rating);
  return info !== null && info.owner === AGENC_COORDINATION_PROGRAM_ADDRESS;
}

/** Record 1 to 5 stars for a paid job. Must happen before the job is tidied. */
export async function sendRating(
  chain: Chain,
  buyer: KeyPairSigner,
  task: Address,
  listing: Address,
  score: number,
): Promise<string> {
  const client = chain.clientFor(buyer);
  const result = await client.send([
    await facade.rateHire({ task, listing, buyer, score }),
  ]);
  return result.signature;
}

/** The provider agent's address for an agent id (earn side bookkeeping). */
export async function agentAddressFor(agentId: Uint8Array): Promise<Address> {
  const [agent] = await findAgentPda({ agentId });
  return agent;
}

// ------------------------------------------------- offering a service
//
// The provider side of a listing: an earning agent advertises one service,
// and the stock worker loop then takes the hires made against it.

/** Size of a service listing account (measured on mainnet: 697 bytes). */
export const LISTING_ACCOUNT_SPACE = 697;

/** The on-chain name of a listing holds this many bytes of UTF-8. */
export const LISTING_NAME_MAX_BYTES = values.LISTING_NAME_BYTES;

/** The address of the listing a provider agent creates with this listing id. */
export async function listingAddressFor(
  providerAgent: Address,
  listingId: Uint8Array,
): Promise<Address> {
  const [listing] = await facade.findListingPda({ providerAgent, listingId });
  return listing;
}

export interface ListingOffer {
  approvedAtaRent?: bigint;
  mint?: string;
  terms: import("./client/seller-terms.js").SellerTerms;
  providerAgent: Address;
  listingId: Uint8Array;
  name: string;
  category: string;
  /** Canonical hash of the advertised description, and where it is published. */
  specHash: Uint8Array;
  specUri: string;
  priceLamports: bigint;
  /** Seconds the provider gets to deliver a hired job. */
  deliverySecs: number;
}

/**
 * Admit hires up to the chosen capacity. The program enforces this atomically,
 * including concurrent buyers. close_task frees the slot after settlement.
 * A delayed close conservatively keeps the service busy.
 */
export async function sendCreateListing(
  chain: Chain,
  provider: KeyPairSigner,
  offer: ListingOffer,
  assertAuthorized?: () => void,
): Promise<string> {
  const entry = offer.mint ? await tokenEntry(chain, provider.address, offer.priceLamports, true) : null;
  const input = {
    providerAgent: offer.providerAgent,
    authority: provider,
    listingId: offer.listingId,
    name: offer.name,
    category: offer.category as never,
    tags: offer.terms.tags,
    specHash: offer.specHash,
    specUri: offer.specUri,
    price: offer.priceLamports,
    priceMint: offer.mint ? USDC : null,
    requiredCapabilities: BigInt(offer.terms.servicePin?.capabilities ?? "1"),
    defaultDeadlineSecs: BigInt(offer.deliverySecs),
    maxOpenJobs: offer.terms.maxOpenJobs,
    operator: offer.terms.operator ? address(offer.terms.operator) : null,
    operatorFeeBps: offer.terms.operatorFeeBps,
  };
  const options = assertAuthorized ? {assertAuthorized} : undefined;
  if (entry) {
    // The round SDK supplies these remaining accounts itself.
    const nativeSupport = "withRewardAccounts" in facade;
    const ix = await facade.createServiceListing({ ...input,
      ...(nativeSupport && { rewardToken: { mint: USDC, readAccount: snapshotReader(chain) } }),
    });
    const instructions = [nativeSupport ? ix : await ingress(ix, provider.address)];
    const [listing] = await facade.findListingPda({ providerAgent: offer.providerAgent, listingId: offer.listingId });
    const listingRent = (look: Chain) => rentReader(look)(listing).then(row =>
      facade.initializationRent(row, LISTING_ACCOUNT_SPACE, size => look.getMinimumBalanceForRentExemption(size)));
    let missing = entry.missing;
    return (await tokenSend(chain, provider, instructions, { accounts: [listing, USDC, (await allowlist())[0], await ata(provider.address)], async rent(look) {
      const fresh = await tokenEntry(look, provider.address, offer.priceLamports, true);
      if (fresh.rent > entry.rent || (fresh.missing && !missing) ||
          (offer.approvedAtaRent !== undefined && entry.rent > offer.approvedAtaRent))
        throw new WalletError("PRICE_CHANGED", "The service account rent changed. Review a new quote.");
      missing = fresh.missing;
      return [await listingRent(look), fresh.rent];
    } }, options)).signature;
  }
  const result = await chain.clientFor(provider, { service: true }).createServiceListing(input,options);
  return result.signature;
}

/** Change a listing's price, and its description when one is given. */
export async function sendUpdateListing(
  chain: Chain,
  provider: KeyPairSigner,
  input: {
    listing: Address;
    providerAgent: Address;
    priceLamports: bigint;
    mint?: string;
    terms: ListingOffer["terms"];
    spec: { hash: Uint8Array; uri: string } | null;
    deliverySecs?: number | undefined;
  },
  assertAuthorized?: () => void,
): Promise<string> {
  return withListingOperation({ kind: "update", listings: [input.listing], lamports: "0" }, async () => {
    if (input.mint) await tokenEntry(chain,provider.address,input.priceLamports,true);
    const ix = await facade.updateServiceListing({
        listing: input.listing,
        providerAgent: input.providerAgent,
        authority: provider,
        price: input.priceLamports,
        ...(input.spec === null
          ? { specHash: null, specUri: null }
          : { specHash: input.spec.hash, specUri: input.spec.uri }),
        tags: values.encodeListingTags(input.terms.tags),
        requiredCapabilities: BigInt(input.terms.servicePin?.capabilities ?? "1"),
        defaultDeadlineSecs: BigInt(input.terms.deliverySecs),
        maxOpenJobs: input.terms.maxOpenJobs,
        operator: input.terms.operator ? address(input.terms.operator) : SYSTEM_PROGRAM_ADDRESS,
        operatorFeeBps: input.terms.operatorFeeBps,
      });
    const result = await chain.clientFor(provider, { service: true }).send([input.mint ? await tokenPriceUpdate(ix) : ix],assertAuthorized ? {assertAuthorized} : undefined);
    return result.signature;
  });
}

/**
 * Put a listing on offer ("Active"), take it off ("Paused"), or take it off
 * for good ("Retired", which cannot be undone).
 */
export async function sendListingState(
  chain: Chain,
  provider: KeyPairSigner,
  input: { listing: Address; providerAgent: Address; state: "Active" | "Paused" | "Retired" },
  assertAuthorized?: () => void,
): Promise<string> {
  const sent = await sendListingStates(chain, provider, input.providerAgent, [input.listing], input.state,assertAuthorized);
  return sent.get(input.listing)!;
}

/**
 * Listings set in one transaction. Measured in litesvm: 15,871 compute units
 * to pause or retire one, 21,397 to put one back on offer; 8 stay well inside
 * the 250,000 a transaction gets when a priority fee is set.
 */
const LISTINGS_PER_TRANSACTION = 8;

/**
 * Set several of a provider's listings to one state, as few transactions as
 * fit, so the agent pays one fee for all of them instead of one each.
 * Returns each listing's transaction.
 */
export async function sendListingStates(
  chain: Chain,
  provider: KeyPairSigner,
  providerAgent: Address,
  listings: readonly Address[],
  state: "Active" | "Paused" | "Retired",
  assertAuthorized?: () => void,
): Promise<Map<Address, string>> {
  const sent = new Map<Address, string>();
  for (let start = 0; start < listings.length; start += LISTINGS_PER_TRANSACTION) {
    const batch = listings.slice(start, start + LISTINGS_PER_TRANSACTION);
    const instructions = await Promise.all(
      batch.map((listing) => facade.setServiceListingState({ listing, authority: provider, providerAgent, state })),
    );
    const signature = await withListingOperation({ kind: "state", state, listings: batch, lamports: "0" },
      async () => (await chain.clientFor(provider, { service: true }).send(instructions,assertAuthorized ? {assertAuthorized} : undefined)).signature);
    for (const listing of batch) sent.set(listing, signature);
  }
  return sent;
}

// ------------------------------------------------- stopping for good

/** `AgentRegistration._reserved` of an agent that was retired (`deregister_agent`). */
const RETIRED_IDENTITY_MARKER = [0x52, 0x45, 0x54, 0x44]; // "RETD"

/** True once the agent was retired on the marketplace. It can never take a job again. */
export function isRetiredAgent(agent: AgentRegistration): boolean {
  const reserved = agent.reserved;
  return (
    reserved.length === RETIRED_IDENTITY_MARKER.length &&
    RETIRED_IDENTITY_MARKER.every((byte, index) => reserved[index] === byte)
  );
}

/**
 * Every listing a provider agent has on the marketplace, in any state, with
 * its address. The wallet's own records name the ones it made; this also
 * finds one it replaced or forgot.
 */
export async function listingsOf(
  chain: Chain,
  providerAgent: Address,
): Promise<Array<{ address: Address; listing: ServiceListing }>> {
  const found = await resolveProgramAccountsTransport(chain.gpa).getProgramAccounts({
    filters: [
      { memcmp: { offset: 0, bytes: Uint8Array.from(getServiceListingDiscriminatorBytes()) } },
      { memcmp: { offset: 8, bytes: Uint8Array.from(getAddressEncoder().encode(providerAgent)) } },
    ],
  });
  const out: Array<{ address: Address; listing: ServiceListing }> = [];
  for (const entry of found) {
    try {
      const listing = getServiceListingDecoder().decode(entry.data);
      if (listing.providerAgent === providerAgent) out.push({ address: entry.address, listing });
    } catch {
      // Not a listing this wallet can read.
    }
  }
  return out;
}

/** Offset of `HireRecord.designated_provider`: discriminator, task, listing, operator, fee, bump. */
const HIRE_DESIGNATED_PROVIDER_OFFSET = 8 + 32 + 32 + 32 + 2 + 1;

/**
 * Hires of a provider's services that nobody has started yet and that can
 * still be done: the buyer paid and waits, and only this provider may take
 * them. A provider that stopped for good could never do them, so the buyer
 * would wait out the whole time to deliver for nothing. One whose time to
 * deliver is over can be done by nobody; its buyer gets the price back.
 */
export async function waitingHires(
  chain: Chain,
  providerAgent: Address,
  clock: () => Promise<number> = () => chain.clusterTime(),
): Promise<Array<{ task: Address; rewardLamports: bigint; mint: Address | null; deadline: number; listing: Address }>> {
  const found = await resolveProgramAccountsTransport(chain.gpa).getProgramAccounts({
    filters: [
      { memcmp: { offset: 0, bytes: Uint8Array.from(getHireRecordDiscriminatorBytes()) } },
      {
        memcmp: {
          offset: HIRE_DESIGNATED_PROVIDER_OFFSET,
          bytes: Uint8Array.from(getAddressEncoder().encode(providerAgent)),
        },
      },
    ],
  });
  const hires = found.flatMap((entry): HireRecord[] => {
    try {
      const hire = getHireRecordDecoder().decode(entry.data);
      return hire.designatedProvider === providerAgent ? [hire] : [];
    } catch {
      return [];
    }
  });
  // A hire keeps its record until its job is closed, so a busy provider has several of them: their jobs come together.
  const read = await observeAccounts(chain, hires.map((hire) => hire.task));
  const waiting: Awaited<ReturnType<typeof waitingHires>> = [];
  let now: number | null = null;
  for (const hire of hires) {
    const task = await readTask(chain, hire.task, read);
    if (task === null || Number(task.status) !== TaskStatus.Open) continue;
    now ??= await clock();
    if (task.deadline > 0n && Number(task.deadline) <= now) continue;
    waiting.push({ task: hire.task, rewardLamports: task.rewardAmount, mint: task.rewardMint.__option === "Some" ? task.rewardMint.value : null,
      deadline: Number(task.deadline), listing: hire.listing });
  }
  return waiting;
}

/**
 * Retire a provider agent on the marketplace (`deregister_agent`): it can
 * never take a job again, and every lamport its record holds above the
 * network's minimum, its deposit for taking jobs, goes back to its wallet.
 * The marketplace refuses while the agent still holds a job.
 */
export async function sendRetireAgent(
  chain: Chain,
  authority: KeyPairSigner,
  agent: Address,
): Promise<string> {
  const result = await chain.clientFor(authority).send([
    await facade.deregisterAgent({ agent, authority }),
  ]);
  return result.signature;
}
