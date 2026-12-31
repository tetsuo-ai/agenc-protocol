import { tokenInput, workerTerms, tokenClaimCosts, tokenDeferred } from "./token-reward.js";
import { money, TokenPaymentShortfall, USDC_MINT } from "@tetsuo-ai/marketplace-sdk";
// The picker and the executor use the same verified spec, policy filters and claim instruction.
import { unwrapOption, type Address } from "@solana/kit";
import { join } from "node:path";
import { assertTaskClaimGeneration, taskClaimGeneration } from "./claim-generation.js";
import { requireClaimExecutor } from "./revision-budget.js";
import {
  lighthouse, facade, findClaimPda, findHireRecordPda, findTaskJobSpecPda, findWorkerStatsPda, findEscrowPda, findProtocolConfigPda, findTaskSubmissionPda,
  findTaskValidationConfigPda, getAgentRegistrationDecoder, getProtocolConfigDecoder,
  getTaskClaimDecoder, getTaskEncoder, getTaskSubmissionDecoder, getTaskValidationConfigDecoder,
  directClaimState, listDirectClaimableTasks, SubmissionStatus, TaskStatus, TaskType, ValidationMode, values, type Task,
} from "@tetsuo-ai/marketplace-sdk";
import {
  claimFeeReserve, claimFundingRequirement, claimDepositFor, expectedWorkerPayout, jobTitle, processCandidate, cachedJobRefusal,
  deliverableUntil, readClaim, readClaimAccountRentMinimums, workerRecordShortfall, resumeOpenClaim, RELEASE_LANDING_MARGIN_SECS, LOCAL_ROOM_NOT_READY, SHARED_JOB, TOO_LITTLE_TIME,
  type VerifiedCandidate, type WorkerAgent, type WorkerContext, type WorkSimulation,
} from "./runtime.js";
import { cleanupClaimInstruction, readTaskAccount } from "./upkeep.js";
import { bytesToHex, hexToBytes, loadState, pendingOwnerClaim, saveState, WORK_DECLINED, type OpenClaim, type WorkerState, type SubmissionIntent } from "./state.js";
import { OUTSIDE_JOB } from "./job-spec.js";
import { decodeHostedBrief } from "./hosted-brief.js";
import { roomForJob } from "./room-work.js";
import { claimLook, oneLook, type Seen } from "./one-look.js";
export { chosenResult, provedRoomResult, recordRoomResult, recordTakeCard, takeCard } from "./chosen-own.js";
import { chosenResult, isOwnResult } from "./chosen-own.js";
import { chosenReleaseWindow, correctionCutoff } from "./chosen-release.js";
import { ONE_TRY_OVER } from "./one-job.js";
import { SHARE_TO_RECORD } from "./pay-shares.js";
import { resultDataFromHashHex, resultPlaceholderUri, uploadResult } from "./result.js";
import { redactSensitiveText } from "./redact.js";

export type WorkerAction = "claim" | "submit" | "release";

function checkResultExecutor(ctx: WorkerContext, claim: Address): void {
  if (ctx.modelSpendDir && ctx.executorIdentity)
    requireClaimExecutor(join(ctx.modelSpendDir, ctx.signer.address + "-" + claim), ctx.executorIdentity(),false,ctx.executorProgram?.());
}

async function taskTerms(ctx: WorkerContext, agent: WorkerAgent, task: Address, data: Task, claimed = false) {
  const [validation] = await findTaskValidationConfigPda({ task });
  const [protocol] = await findProtocolConfigPda();
  const [configBytes, workerBytes, protocolBytes, now] = await Promise.all([
    ctx.readAccount(validation), ctx.readAccount(agent.agentPda), ctx.readAccount(protocol), ctx.clusterTime!(),
  ]);
  if (!workerBytes || !protocolBytes) return null;
  const config = configBytes?.length ? getTaskValidationConfigDecoder().decode(configBytes) : null;
  if (config && config.task !== task) return null;
  const direct = data.constraintHash.every(b => b === 0);
  if (direct ? config && config.mode !== ValidationMode.Auto : !config || config.mode === ValidationMode.Auto) return null;
  const worker = getAgentRegistrationDecoder().decode(workerBytes);
  const periods = Math.max(0, Math.floor((now - Number(worker.lastActive)) / 2592000));
  const reputation = !claimed && worker.reputation > 1000 ? Math.max(1000, worker.reputation - periods * 50) : worker.reputation;
  const discount = reputation >= 9500 ? 15 : reputation >= 9000 ? 10 : reputation >= 8000 ? 5 : 0;
  const protocolFeeBps = data.protocolFeeBps === 0 ? 0 : Math.max(1, data.protocolFeeBps - discount);
  const contest = !direct && data.taskType === TaskType.Competitive && (data.reserved[0] ?? 0) >= 1;
  const terms = await workerTerms(ctx, task, data);
  const slot = terms?.deposits.indexOf(agent.agentPda) ?? -1;
  const deposit = terms ? (claimed && slot < 0 ? 0n : terms.deposit) : claimDepositFor(data);
  const payout = expectedWorkerPayout({ ...data, protocolFeeBps });
  const [claimAccount] = await findClaimPda({ task, bidder: agent.agentPda });
  const [escrowAccount] = await findEscrowPda({ task });
  return {
    claimAccount, recordAccount: (await findWorkerStatsPda({ worker: agent.agentPda }))[0],
    taskGeneration: taskClaimGeneration(data),
    ...(terms && { ledgerVersion: terms.ledgerVersion, ledgerAddress: terms.ledger,
      vaultAddress: await facade.rewardAta(escrowAccount, terms.mint),
      ledgerReservation: String(terms.depositRent[slot] ?? 0n),
      creditRent: String(terms.credits.find(row => row.wallet === ctx.signer.address)?.rentLamports ?? 0n),
    }),
    escrowAccount,
    submissionAccount: (await findTaskSubmissionPda({ claim: claimAccount }))[0],
    task, reward: data.rewardAmount.toString(), payout: payout.toString(),
    rewardValue: terms?.reward ?? money(data.rewardAmount),
    payoutValue: money(payout, terms?.mint, terms?.decimals),
    depositValue: money(deposit, terms?.mint, terms?.decimals),
    worker: ctx.signer.address, buyer: data.creator, treasury: getProtocolConfigDecoder().decode(protocolBytes).treasury,
    direct, contest, ...(data.taskType === TaskType.Competitive && !contest && { race: true }), selectionDeadline: contest ? Number(data.deadline + facade.CONTEST_SELECTION_WINDOW_SECS) : null,
    deposit: deposit.toString(), deadline: Number(data.deadline), reviewSeconds: Number(config?.reviewWindowSecs ?? 0),
  };
}

function candidate(task: Address, data: Task) {
  return { task, creator: data.creator, rewardAmount: data.rewardAmount, rewardMint: unwrapOption(data.rewardMint),
    requiredCapabilities: data.requiredCapabilities, parentTask: unwrapOption(data.dependsOn) };
}

/** Never a job of the worker's own, and an order for one of its services only where orders are picked. */
function notPickable(ctx: WorkerContext, facts: Pick<VerifiedCandidate, "task" | "isHire">): boolean {
  return (facts.isHire && ctx.chooseHires?.() !== true) || facts.task.creator === ctx.signer.address;
}

/** What `openTerms` reads. The last check of a claim reads it again right before the signature, so its first one may take it from the quote. */
async function termAccounts(agent: WorkerAgent, task: Address, byHand = true): Promise<Address[]> {
  const [[validation], [protocol], [record]] = await Promise.all([
    findTaskValidationConfigPda({ task }), findProtocolConfigPda(), findWorkerStatsPda({ worker: agent.agentPda }),
  ]);
  const terms = [task, agent.agentPda, validation, protocol, record];
  // An agent reads the token ledger again after simulation to check its version.
  if (!byHand) return terms;
  const [claim] = await findClaimPda({ task, bidder: agent.agentPda });
  const [[ledger], [submission]] = await Promise.all([facade.findTokenLedgerPda(task), findTaskSubmissionPda({ claim })]);
  return [...terms, claim, USDC_MINT as Address, ledger, submission];
}

/** What a look at one job reads besides: its text, whether it is an order, and the money for its deposit. */
async function jobAccounts(ctx: WorkerContext, task: Address): Promise<[Address, Address, Address]> {
  const [[spec], [hire], money] = await Promise.all([findTaskJobSpecPda({ task }), findHireRecordPda({ task }), facade.rewardAta(ctx.signer.address, USDC_MINT as Address)]);
  return [spec, hire, money];
}

async function openTerms(ctx: WorkerContext, agent: WorkerAgent, task: Address, facts: VerifiedCandidate, reservedCents?: number) {
  const terms = await openTermsOrShort(ctx, agent, task, facts, reservedCents);
  return terms && "shortLamports" in terms ? null : terms;
}

/** A job this agent could take but for its own money: what taking it needs beyond the agent's balance. */
type ShortOfMoney = { shortLamports: bigint };

async function openTermsOrShort(ctx: WorkerContext, agent: WorkerAgent, task: Address, facts: VerifiedCandidate, reservedCents?: number) {
  if (notPickable(ctx, facts) || !ctx.simulateWork) return null;
  const details = await taskTerms(ctx, agent, task, facts.task);
  if (!details) return null;
  const parentTask = unwrapOption(facts.task.dependsOn);
  const ix = await facade.claimTaskWithJobSpec({ ...tokenInput(ctx, unwrapOption(facts.task.rewardMint)), task, worker: agent.agentPda, authority: ctx.signer,
    jobSpecHash: facts.spec.jobSpecHash, ...(parentTask && { parentTask }), ...(facts.hire?.legacyListing && { legacyListing: facts.hire.legacyListing }) });
  const [simulation, modelBudgetCents] = await Promise.all([
    ctx.simulateWork(ix, [assertTaskClaimGeneration(task, facts.task)]),
    reservedCents ?? ctx.modelBudgetForTask?.(facts.task, task, facts.hire?.metadata),
  ]);
  // No model works on a job done by hand, so it needs no money for one.
  if (!ctx.byHand && (!modelBudgetCents || !Number.isSafeInteger(modelBudgetCents) || modelBudgetCents <= 0)) return null;
  const token = details.ledgerVersion
    ? await tokenClaimCosts(ctx, task, facts.task, agent.agentPda, details.ledgerVersion, simulation) : null;
  const depositLamports = token ? 0n : BigInt(details.deposit);
  const [rents, recordRent] = await Promise.all([
    token ? { claim: token.claimRent, submission: token.submissionRent } : readClaimAccountRentMinimums(ctx.getMinimumBalanceForRentExemption!),
    token?.recordRent ?? workerRecordShortfall(ctx, agent),
  ]);
  const submissionRent = details.direct ? 0n : rents.submission;
  const balance = await ctx.getBalance!(ctx.signer.address);
  if (typeof balance !== "bigint" || balance < 0n) throw new Error("Invalid worker balance");
  // A poor wallet may not simulate. Quote its exact shortfall, without
  // treating a failed preview as authorization to send.
  const claimRent = token || !simulation ? rents.claim :
    BigInt(simulation.changes.find(c => c.address === details.claimAccount)?.delta ?? 0) - depositLamports;
  const fee = token && simulation ? BigInt(simulation.fee) : 0n;
  const required = claimFundingRequirement({ claim: claimRent, submission: submissionRent }, {
    depositLamports, recordRentLamports: recordRent, ledgerGrowthLamports: token?.ledgerGrowth ?? 0n, networkFeeLamports: fee,
  });
  if (balance < required) return { shortLamports: required - balance } satisfies ShortOfMoney;
  if (!simulation) return null;
  const brief = decodeHostedBrief(facts.spec.content);
  const room = await roomForJob(ctx.roomAccess, task, JSON.parse(brief.raw), facts.task.requiredCapabilities);
  return {
    ...details, title: jobTitle(facts.spec.content) ?? "Open job", request: brief.request, criteria: brief.acceptance, brief: brief.raw,
    ...(room?.laysInCode && { room }),
    ...(facts.hire && { listing: facts.hire.listing }),
    modelBudgetCents: modelBudgetCents ?? null, specHash: bytesToHex(facts.spec.jobSpecHash), rent: claimRent.toString(), simulation,
    ...(token && { ledgerGrowth: token.ledgerGrowth.toString(), rents: token.rents }),
    futureRent: submissionRent.toString(), recordRent: recordRent.toString(), feeReserve: claimFeeReserve(fee).toString(),
  };
}
export type OpenWork = NonNullable<Awaited<ReturnType<typeof openTerms>>>;

const eligibilityReasons = {
  available: ["This worker can request a claim.", false],
  missing: ["No task exists at this address. Check the task ID.", false],
  closed: ["This task no longer accepts direct claims.", false],
  expired: ["This job expired.", false],
  occupied: ["This job was taken by someone else. Check again if a worker releases it.", true],
  bid_only: ["This task requires an accepted bid.", false],
  capability: ["This worker lacks a required capability. Choose a worker that supports the task.", false],
  reputation: ["This worker's current reputation is below the task minimum.", false],
  registration: ["Register this worker before requesting a claim.", false],
  held: ["Finish or release the worker's current job before choosing another.", true],
  funds: ["This worker's own money cannot cover the claim deposit and rent for this task. Give the agent money in Market, then list again.", false],
  outside: [OUTSIDE_JOB, false],
  policy: ["This task does not meet the worker's verified job or spending requirements.", false],
  unavailable: ["Market could not verify this task or simulate the claim. Try again.", true],
  released: ["This agent gave this job back, so it cannot take the same job again.", false],
  late: ["This order has too little of its time left. The buyer gets the price back when that time ends.", false],
  room: ["The selected room cannot take this job.", true],
} as const;

/** Why a job is left out whose text could not be fetched, or is not what the job committed to. */
const TEXT_UNREAD = "The text of this job could not be read from here.";

export function workEligibility(task: string, code: keyof typeof eligibilityReasons, reason?: string) {
  const [message, retryable] = eligibilityReasons[code];
  return { task, code, message: reason ?? message, retryable };
}

const alreadyTaken = "You already took this job.";

export function heldWorkEligibility(task: string, heldTask: string | null) {
  return workEligibility(task, "held", task === heldTask ? alreadyTaken : undefined);
}

/** Only an exact lookup or a refused take needs to identify who holds a full job. */
async function claimEligibility(ctx: WorkerContext, agent: WorkerAgent, task: Address, data: Task, now: number, exact: boolean) {
  const code = directClaimState(data, BigInt(now));
  if (exact && code === "occupied") {
    const claim = await readClaim(ctx, agent, task);
    if (claim && !claim.isCompleted) return workEligibility(task, code, alreadyTaken);
  }
  if (code === "available" && data.taskType === TaskType.Collaborative) return workEligibility(task, "policy", SHARED_JOB);
  return workEligibility(task, code);
}

/** What a person reads of the room's refusal: its own sentence (its terms, its budget), never a program's exit line. */
function roomWords(reason: string): string | undefined {
  return /^executor\b/i.test(reason.trim()) ? undefined : reason;
}

/**
 * A chosen take the room refused before anything was signed: its check, its terms or its budget (0.1.23: a take the
 * room's check stopped read "could not confirm"). The wallet answers it as a refusal, in these words.
 */
export class ChosenWorkRefused extends Error {
  override name = "ChosenWorkRefused";
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

/**
 * A chosen take that ended before its claim was handed to the network: nothing was sent and nothing was spent.
 * 0.1.23 (owner's mainnet test, 2026-12-03): such a take read "The worker could not confirm the claim. Refresh the
 * jobs list." and the reason it stopped was dropped. Its message keeps that reason for the log only; the wallet says
 * it in plain words and offers the take again.
 */
export class ChosenTakeNotSent extends Error {
  override name = "ChosenTakeNotSent";
  constructor(readonly reason: string) {
    super(`The claim was not sent: ${reason}`);
  }
}

/** The jobs list's words for a job that cannot be taken now (`inspect`), as a refusal of the take. */
function notTakeable(code: keyof typeof eligibilityReasons): ChosenWorkRefused {
  const [message, retryable] = eligibilityReasons[code];
  return new ChosenWorkRefused(message, retryable);
}

/** What the list can say of a job it leaves out: only what this look read of it. The title is the buyer's words. */
type SeenWork = { title?: string; reward?: { units: string; mint: Address | null }; listing?: Address };
/** Kept, so that a job whose refusal is known, and is not read again, still has its name. */
const seenWork = new Map<Address, SeenWork>();
const SEEN_MAX = 500;
function seenOf(task: Address): SeenWork {
  const seen = seenWork.get(task) ?? {};
  if (!seenWork.has(task) && seenWork.size >= SEEN_MAX) seenWork.delete(seenWork.keys().next().value!);
  seenWork.set(task, seen);
  return seen;
}
/** A job the list leaves out, with the words an exact look at it gives. */
export type LeftOutWork = ReturnType<typeof workEligibility> & SeenWork;

async function inspect(context: WorkerContext, agent: WorkerAgent, task: Address, exact = false) {
  const { ctx, ahead } = oneLook(context), seen = seenOf(task);
  const refused = (code: keyof typeof eligibilityReasons, reason?: string) => ({ job: null, eligibility: workEligibility(task, code, reason), seen });
  // The room's own words when it refused this job (its tools, model budget or image).
  const roomRefusal = () => {
    const cached = cachedJobRefusal(ctx,task,true);
    return cached && (cached.retryable ? refused("room", roomWords(cached.reason)) : refused("expired"));
  };
  try {
    // Given back by hand, or by the worker when the job could not run here (its AI model's key, credits or login).
    if (loadState(ctx.stateDir).failedJobs.some(job => job.task === task &&
      (job.cause === "released" || (job.cause === "attempts" && job.claimReleased)))) return refused("released");
    if (ctx.localExecutorReady?.() === false) return refused("room", LOCAL_ROOM_NOT_READY);
    if (ctx.claimsKnown?.() === false) return refused("unavailable");
    const refusal = roomRefusal();
    if (refusal) return refusal;
    if (exact) ahead([...await termAccounts(agent, task), ...await jobAccounts(ctx, task)]);
    const read = await readTaskAccount(ctx, task);
    if (read.kind !== "task") return refused(read.kind);
    seen.reward = { units: read.task.rewardAmount.toString(), mint: unwrapOption(read.task.rewardMint) };
    const now = await ctx.clusterTime!();
    const eligibility = await claimEligibility(ctx, agent, task, read.task, now, exact);
    if (eligibility.code !== "available") return { job: null, eligibility, seen };
    const registration = await ctx.readAccount(agent.agentPda);
    if (!registration?.length) return refused("registration");
    const worker = getAgentRegistrationDecoder().decode(registration);
    const effective = worker.capabilities & ctx.config.capabilities;
    if ((read.task.requiredCapabilities & effective) !== read.task.requiredCapabilities) return refused("capability");
    const periods = Math.max(0, Math.floor((now - Number(worker.lastActive)) / 2592000));
    const reputation = worker.reputation > 1000 ? Math.max(1000, worker.reputation - periods * 50) : worker.reputation;
    if (reputation < read.task.minReputation) return refused("reputation");
    let verified: VerifiedCandidate | undefined;
    const outcome = await processCandidate({ ...ctx, dryRun: true }, agent, candidate(task, read.task), { inspect: facts => {
      verified = facts;
      const title = jobTitle(facts.spec.content);
      if (title !== undefined) seen.title = title;
    } });
    if (!verified || outcome.status !== "dry-run") {
      const refusal = roomRefusal();
      if (refusal) return refusal;
      if (outcome.status === "skipped" && (outcome.reason === ONE_TRY_OVER || outcome.reason === SHARE_TO_RECORD)) return refused("policy", outcome.reason);
      // The room's check refused it (a failed self-test, a room that cannot start): the room's words, never a failed
      // read's (0.1.23: T10 read "could not verify this task" while the room's check said why). Its own sentence for
      // people is the host's to say: what it found is kept outside the wallet.
      if (outcome.status === "skipped" && outcome.room) return refused("room");
      if (outcome.status === "skipped" && outcome.reason === OUTSIDE_JOB) return refused("outside");
      // A bot that works by hand tells its owner why: the text lies where this computer cannot open it.
      if (outcome.status === "skipped" && outcome.unread && ctx.byHand) return refused("unavailable", TEXT_UNREAD);
      if (outcome.status === "skipped" && outcome.reason === TOO_LITTLE_TIME) return refused("late");
      return refused(outcome.status === "skipped" && (outcome.retryable || /error|unreachable/i.test(outcome.reason)) ? "unavailable" : "policy");
    }
    if (notPickable(ctx, verified)) return refused("policy");
    const job = await openTermsOrShort(ctx, agent, task, verified);
    if (job && "shortLamports" in job) return { ...refused("funds"), shortLamports: job.shortLamports };
    return job ? { job, eligibility, seen } : refused("unavailable");
  } catch (error) {
    if (error instanceof TokenPaymentShortfall) {
      if (error.shortfall?.mint !== USDC_MINT) return refused("funds", error.message);
      const reason = `Not enough USDC for the claim deposit. Add ${error.shortfall.display} to this agent. Fees and rent use SOL.`;
      return { ...refused("funds", reason), shortUsdc: BigInt(error.shortfall.amount) };
    }
    return refused("unavailable");
  }
}

// Each listing is kept by a generation, and `next` names it: generation * 2^20 + index.
// An offset 0 call opens a new generation and leaves the older ones alone, so a chat's
// page 2 never reads a list Market or another chat made since (review 0.1.17 money 8,
// MAJOR 1). A listing lives 5 minutes after its last read. A position whose listing is
// gone (expired, a wallet restart, another worker's, or one a chat made up) lists again
// from the start and says `relisted`, so the chat drops what it had. A new listing is
// never read at an old index.
type Listing = { key: string; addresses: Address[]; orders: ReadonlyMap<Address, Address>; used: number };
const listings = new Map<number, Listing>();
const PAGE_SPAN = 2 ** 20;
const LISTING_TTL_MS = 300000;
const LISTINGS_PER_WORKER = 4;
const LISTINGS_MAX = 128;
let generation = 0;

/** The most jobs one page names as left out. Their words are short, so they fit beside a full page of jobs. */
const LEFT_OUT_MAX = 100;

/** Jobs left out of a page only because the agent's own money cannot pay to take them. */
export type ShortOfMoneyJobs = { jobs: number; neededLamports: string };

/** What the marketplace's list alone says of an open job. `own`: an order for one of this worker's services. */
export interface OpenWorkFacts { task: Address; units: string; mint: Address | null; deadline: number; contest: boolean; own: boolean }

/**
 * Every open job by one scan of the marketplace, without an exact look at any. An exact look costs ten to twenty weighted
 * requests, and AgenC's own connection gives two a second: a bot that waits for work looks closer only at the jobs that can
 * be for it.
 */
export async function openWorkFacts(ctx: WorkerContext, agent: WorkerAgent): Promise<OpenWorkFacts[]> {
  const rows = await listDirectClaimableTasks(ctx.gpa, { capabilities: ctx.config.capabilities,
    nowUnixTimestamp: BigInt(await ctx.clusterTime!()), deadlineSafetySeconds: 0n });
  const orders = new Set((await ordersToPick(ctx, agent)).keys());
  const facts = (task: Address, data: Task, own: boolean): OpenWorkFacts => ({ task, units: data.rewardAmount.toString(), mint: unwrapOption(data.rewardMint),
    deadline: Number(data.deadline), contest: data.taskType === TaskType.Competitive, own });
  const listed = rows.filter(({ account }) => account.taskType !== TaskType.Collaborative)
    .map(({ address, account }) => facts(address, account, orders.delete(address)));
  // An order the scan did not name is read by itself.
  const rest = await Promise.all([...orders].map(async task => { const read = await readTaskAccount(ctx, task); return read.kind === "task" ? [facts(task, read.task, true)] : []; }));
  return [...rest.flat(), ...listed];
}

/** The orders for this worker's own services that wait to be picked, each with its listing. None where the worker takes them itself. */
async function ordersToPick(ctx: WorkerContext, agent: WorkerAgent): Promise<ReadonlyMap<Address, Address>> {
  const waiting = ctx.chooseHires?.() ? await ctx.waitingHires?.(agent.agentPda) : undefined;
  return new Map(waiting?.map(row => [row.task, row.listing]));
}

export async function browseOpenWork(ctx: WorkerContext, agent: WorkerAgent, offset: number, task?: Address) {
  if (task) {
    const exact = await inspect(ctx, agent, task, true);
    return { jobs: exact.job ? [exact.job] : [], next: null, eligibility: exact.eligibility,
      ...(ctx.byHand && !exact.job && { leftOut: [{ ...exact.eligibility, ...exact.seen }] }),
      ...("shortLamports" in exact && { shortOfMoney: { jobs: 1, neededLamports: exact.shortLamports!.toString() } }),
      ...("shortUsdc" in exact && { shortOfUsdc: { jobs: 1, add: money(exact.shortUsdc!, USDC_MINT).display } }) };
  }
  const now = Date.now();
  for (const [gen, entry] of listings) if (entry.used < now - LISTING_TTL_MS) listings.delete(gen);
  const key = `${ctx.stateDir}\n${agent.agentPda}`;
  const gen = Math.floor(offset / PAGE_SPAN);
  const kept = offset ? listings.get(gen) : undefined;
  let page = kept?.key === key ? kept : undefined;
  const start = page ? offset % PAGE_SPAN : 0;
  const relisted = offset !== 0 && !page;
  let current = gen;
  if (!page) {
    const rows = await listDirectClaimableTasks(ctx.gpa, { capabilities: ctx.config.capabilities,
      nowUnixTimestamp: BigInt(await ctx.clusterTime!()), deadlineSafetySeconds: 0n });
    rows.sort((a, b) => (unwrapOption(a.account.rewardMint) ?? "").localeCompare(unwrapOption(b.account.rewardMint) ?? "") || (a.account.rewardAmount === b.account.rewardAmount ? a.address.localeCompare(b.address, "en")
      : a.account.rewardAmount > b.account.rewardAmount ? -1 : 1));
    // Somebody paid for these and waits: they come before every open job, whatever that pays.
    const orders = await ordersToPick(ctx, agent);
    const addresses = [...orders.keys(), ...rows.map(r => r.address).filter(address => !orders.has(address))];
    page = { key, addresses: addresses.slice(0, PAGE_SPAN - 1), orders, used: now };
    current = ++generation;
    const own = [...listings].filter(([, entry]) => entry.key === key);
    for (const [old] of own.slice(0, Math.max(0, own.length - LISTINGS_PER_WORKER + 1))) listings.delete(old);
    if (listings.size >= LISTINGS_MAX) listings.delete(listings.keys().next().value!);
    listings.set(current, page);
  }
  page.used = now;
  const jobs: OpenWork[] = [];
  const leftOut: LeftOutWork[] = [];
  let index = Math.min(start, page.addresses.length);
  let shortJobs = 0;
  let needed: bigint | null = null;
  let usdcJobs = 0;
  let neededUsdc: bigint | null = null;
  // Leave room in the wallet's 1 MiB frame for prices and the response envelope.
  let bytes = 0;
  pageRows: while (jobs.length < 10 && index < page.addresses.length) {
    const batch = page.addresses.slice(index, index + Math.min(4, 10 - jobs.length));
    const results = await Promise.all(batch.map(address => inspect(ctx, agent, address)));
    for (const [at, result] of results.entries()) {
      const { job } = result;
      if (job !== null) {
        const size = Buffer.byteLength(JSON.stringify(job));
        if (jobs.length && bytes + size > 800 * 1024) break pageRows;
        jobs.push(job);
        bytes += size;
      } else {
        const listing = page.orders.get(batch[at]!);
        if ((ctx.byHand || result.eligibility.code === "outside") && leftOut.length < LEFT_OUT_MAX) leftOut.push({ ...result.eligibility, ...result.seen, ...(listing && { listing }) });
        if ("shortLamports" in result) {
          shortJobs++;
          if (needed === null || result.shortLamports! < needed) needed = result.shortLamports!;
        } else if ("shortUsdc" in result) {
          usdcJobs++;
          if (neededUsdc === null || result.shortUsdc! < neededUsdc) neededUsdc = result.shortUsdc!;
        }
      }
      index++;
    }
  }
  const shortOfMoney: ShortOfMoneyJobs | undefined = needed === null ? undefined : { jobs: shortJobs, neededLamports: needed.toString() };
  return { jobs, next: index >= page.addresses.length ? null : current * PAGE_SPAN + index,
    ...(leftOut.length > 0 && { leftOut }),
    ...(neededUsdc !== null && { shortOfUsdc: { jobs: usdcJobs, add: money(neededUsdc, USDC_MINT).display } }),
    ...(relisted && { relisted: true as const }), ...(shortOfMoney && { shortOfMoney }) };
}

/** `budgetLimit`: the model budget the person saw, in cents. A take never gets more. `quoted`: what its quote read. */
export async function takeOpenWork(ctx: WorkerContext, agent: WorkerAgent, signal: AbortSignal, task: Address,
  authorize: (job: OpenWork, readCurrent: () => Promise<OpenWork | null>) => Promise<void | (() => void)>,
  reachedTransport?: () => boolean, budgetLimit?: number, quoted?: Seen) {
  const [terms, more] = await Promise.all([termAccounts(agent, task, !!ctx.byHand), jobAccounts(ctx, task)]);
  const first = oneLook(ctx, quoted, terms);
  first.ahead([...terms, ...more]);
  const [spec, hire] = more;
  const opening = await claimLook(first.ctx, [task, spec, hire]);
  const read = await readTaskAccount(opening, task);
  if (read.kind !== "task") throw notTakeable(read.kind);
  if (!ctx.withChosenRoom) throw new Error("This job is unavailable.");
  if (ctx.claimsKnown?.() === false) throw notTakeable("unavailable");
  const take = (look = oneLook(ctx)) => ctx.withChosenRoom!(room => processCandidate({ ...look.ctx, signal: room }, agent, candidate(task, read.task), {
    ...(look === first && opening !== first.ctx && { opening }),
    signal, ...(reachedTransport && { reachedChosenTransport: reachedTransport }), ...(budgetLimit !== undefined && { budgetLimit }),
    authorizeChosen: async (facts, budget) => {
      const job = await openTerms(await claimLook(look.ctx, terms), agent, task, facts, budget);
      if (!job) throw new Error("The chosen job changed.");
      // From here on nothing is taken from this look: the last check before the signature reads all of it again.
      look.end();
      return authorize(job, async () => {
        const { ctx: next, ahead } = oneLook(ctx);
        ahead([...terms, ...more]);
        const now = await claimLook(next, terms);
        const current = await readTaskAccount(now, task);
        if (current.kind !== "task") return null;
        return openTerms(now, agent, task, { ...facts, task: current.task }, budget);
      });
    },
  }));
  let result = await take(first);
  // The price moved meanwhile and gives this job another model budget. Nothing was signed, so it is tried once more at the
  // new price: every check runs again, and `authorize` compares the amounts the person approved again.
  if ("repriced" in result) {
    const again = await take();
    // Refused by the agent's own rules at that price: the take ends as its first try did.
    if (again.status !== "skipped" || !again.room) result = again;
  }
  // The room refused it before anything was signed: in the words the jobs list gives (`inspect`).
  if (result.status === "skipped" && result.room) {
    const cached = cachedJobRefusal(ctx, task, true);
    const [roomRefused, retryable] = eligibilityReasons.room;
    throw new ChosenWorkRefused((cached?.retryable && roomWords(cached.reason)) || (result.reason === LOCAL_ROOM_NOT_READY ? result.reason : roomRefused), retryable);
  }
  if (result.status === "held") return;
  if (result.status === "skipped" && result.reason === TOO_LITTLE_TIME) throw notTakeable("late");
  if (result.status === "skipped" && (result.reason === SHARED_JOB || result.reason === SHARE_TO_RECORD || result.reason === OUTSIDE_JOB)) throw new ChosenWorkRefused(result.reason, false);
  // Taken, closed or past its time since its card was quoted: the words the jobs list gives for it.
  if (result.status === "skipped" && result.reason === "no-longer-open") {
    const eligibility = await takeableNow(ctx, agent, task).catch(() => null);
    if (eligibility && eligibility.code !== "available")
      throw new ChosenWorkRefused(eligibility.message, eligibility.retryable);
  }
  const reason = redactSensitiveText("reason" in result ? result.reason : result.status);
  // Nothing was handed to the network (the wallet's record of the send says so): the take can be offered again.
  if (reachedTransport?.() === false) throw new ChosenTakeNotSent(reason);
  // It was handed over and its outcome is not known here: the wallet settles it from its one signed attempt.
  throw new Error(`The worker could not confirm the claim: ${reason}`);
}

/** Whether a job can be taken directly now, as the jobs list reads it (`inspect`). */
async function takeableNow(ctx: WorkerContext, agent: WorkerAgent, task: Address) {
  const read = await readTaskAccount(ctx, task);
  if (read.kind !== "task") return workEligibility(task, read.kind);
  return claimEligibility(ctx, agent, task, read.task, await ctx.clusterTime!(), true);
}

type Terms = NonNullable<Awaited<ReturnType<typeof taskTerms>>>;
async function deliveryInstruction(ctx: WorkerContext, agent: WorkerAgent, terms: Terms, data: Task, hash: string) {
  const input = { ...tokenInput(ctx, unwrapOption(data.rewardMint)), task: terms.task, worker: agent.agentPda, authority: ctx.signer, proofHash: hexToBytes(hash), resultData: resultDataFromHashHex(hash) };
  if (!terms.direct) return facade.submitTaskResult(input);
  const parent = unwrapOption(data.dependsOn);
  return facade.completeTask({ ...input, creator: data.creator, treasury: terms.treasury,
    ...(data.operatorFeeBps && { operator: data.operator }), ...(data.referrerFeeBps && { referrer: data.referrer }),
    ...(parent && { dependencyParent: parent }) });
}

function releaseInstruction(ctx: WorkerContext, agent: WorkerAgent, terms: Terms) {
  return facade.releaseClaim({ ...tokenInput(ctx, terms.rewardValue.mint === "SOL" ? null : terms.rewardValue.mint as Address), task: terms.task, worker: agent.agentPda, creator: terms.buyer, authority: ctx.signer,
    ...(terms.direct && { taskValidationConfig: null }) });
}

/**
 * What revision 9's release_claim reads to move the deposit: the landing
 * clock against the grace, this claim (its claimed_at changes when it is
 * released and taken again), the claim's balance and Rent (the surplus above
 * rent is the deposit, and a smaller surplus forfeits nothing), and the task's
 * dispute flag (set, a late release refunds the worker). The quote was
 * computed from these values. Money that reaches the claim later goes back to
 * the worker with the rest, unless it fills a missing deposit on a late release.
 */
export interface ReleaseState { claimLamports: string; forfeitAt?: string; rentTerms: string; disputeOffset: number; disputeFlag: number }

function le64(value: bigint) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function heldClaimGuards(task: Address, data: Task, claim: Address, claimedAt: bigint) {
  return [
    assertTaskClaimGeneration(task, data),
    lighthouse.assertBytes(claim, 8 + 32 + 32, le64(claimedAt)),
  ];
}

function rentMinimum(terms: Buffer, space: number) {
  // Rent::minimum_balance, with its 128 bytes of storage overhead.
  const amount = Math.trunc(Number(BigInt(space + 128) * terms.readBigUInt64LE(0)) * terms.readDoubleLE(8));
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("The rent settings are out of range.");
  return BigInt(amount);
}

function assertLamportsBelow(claim: Address, threshold: bigint) {
  // Lighthouse AssertAccountInfo ends with IntegerOperator. Use LessThan (3),
  // the same strict boundary as assertClockBefore, on the lamports field.
  const ix = lighthouse.assertLamports(claim, threshold);
  const data = Uint8Array.from(ix.data!);
  data[data.length - 1] = 3;
  return { ...ix, data };
}

function releaseGuards(window: ReturnType<typeof chosenReleaseWindow> | null, state: ReleaseState | null,
  held: { task: Address; claimAccount: Address }) {
  if (!window || !state) return [];
  return [
    window.phase === "early" ? lighthouse.assertClockBefore(window.resumeAt) : lighthouse.assertClockAtLeast(window.resumeAt),
    lighthouse.assertLamportsAtLeast(held.claimAccount, BigInt(state.claimLamports)),
    ...(window.phase === "late" && state.forfeitAt
      ? [assertLamportsBelow(held.claimAccount, BigInt(state.forfeitAt))] : []),
    lighthouse.assertBytes(lighthouse.RENT, 0, Buffer.from(state.rentTerms, "hex")),
    lighthouse.assertBytes(held.task, state.disputeOffset, Buffer.from([state.disputeFlag])),
  ];
}

// Allow only cleanup from a failed row. A preview never takes the worker slot.
function cleanupMarker(state: WorkerState): OpenClaim | undefined {
  const job = pendingOwnerClaim(state);
  if (!job || job.cause !== "expired" || !job.reason.startsWith(WORK_DECLINED)) return;
  return { task: job.task, claimedAt: job.claimedAt, chosen: true, phase: "claimed",
    ownerDecision: true, lastFailure: job.reason, ...(job.attempts && { failures: job.attempts }),
    ...(job.listing && { listing: job.listing }), ...(job.title && { title: job.title }) };
}

export async function heldWork(context: WorkerContext, agent: WorkerAgent, proposal = false, quoted?: Seen) {
  const { ctx } = oneLook(context, quoted);
  const state = loadState(ctx.stateDir);
  const marker = state.openClaim ?? cleanupMarker(state);
  if (!marker?.chosen || !ctx.simulateWork) return null;
  const task = marker.task as Address;
  const [claimPda] = await findClaimPda({ task, bidder: agent.agentPda });
  const [submissionPda] = await findTaskSubmissionPda({ claim: claimPda });
  const [read, data, submitted, now] = await Promise.all([
    readTaskAccount(ctx, task), ctx.readAccount(claimPda), ctx.readAccount(submissionPda), ctx.clusterTime?.(),
  ]);
  if (now === undefined || !Number.isSafeInteger(now)) throw new Error("The marketplace clock is unavailable.");
  if (read.kind !== "task" || !data?.length) return null;
  const claim = getTaskClaimDecoder().decode(data);
  if (claim.worker !== agent.agentPda || claim.task !== task || claim.isCompleted) return null;
  const expiresAt = Number(claim.expiresAt);
  const expired = expiresAt > 0 && now > expiresAt;
  const live = read.task.status === TaskStatus.InProgress || read.task.status === TaskStatus.PendingValidation;
  const terminal = read.task.status === TaskStatus.Completed || read.task.status === TaskStatus.Cancelled;
  // Nothing can be delivered on a job that has ended. Its claim can be closed at once, whatever time it had left.
  const cleanup = expired || terminal;
  if (!state.openClaim && !cleanup) return null;
  if (!live && !cleanup) return null;
  if (submitted?.length) {
    const prior = getTaskSubmissionDecoder().decode(submitted);
    if (prior.task !== task || prior.claim !== claimPda || prior.worker !== agent.agentPda ||
      prior.status !== SubmissionStatus.Rejected || (!cleanup && marker.revisionSubmissionCount !== prior.submissionCount)) return null;
  }
  const terms = await taskTerms(ctx, agent, task, read.task, true);
  if (!terms) return null;
  // Revision 9 can forfeit the posted deposit only if the claim still holds
  // that much above rent. A prior delivery normally returned it already.
  let releaseState: ReleaseState | null = null;
  if (!terms.contest || cleanup) {
    const [balance, rent, rentBytes] = await Promise.all([
      ctx.getBalance!(claimPda), ctx.getMinimumBalanceForRentExemption!(data.length), ctx.readAccount(lighthouse.RENT),
    ]);
    let forfeitAt: string | undefined;
    if (terms.depositValue.mint === "SOL" && balance - rent < BigInt(terms.deposit)) {
      forfeitAt = String(rent + BigInt(terms.deposit));
      terms.deposit = "0";
      terms.depositValue = money(0n, terms.depositValue.mint, terms.depositValue.decimals);
    }
    if (!terms.contest && !cleanup) {
      if (rentBytes?.length !== 17) throw new Error("The current rent settings could not be verified.");
      const rentTerms = Buffer.from(rentBytes.subarray(0, 16));
      // Transactions assert these Rent bytes, so the quote must use them too.
      if (rentMinimum(rentTerms, data.length) !== rent) throw new Error("The current rent settings could not be verified.");
      const encoded = getTaskEncoder().encode(read.task);
      releaseState = { claimLamports: balance.toString(), ...(forfeitAt && { forfeitAt }), rentTerms: rentTerms.toString("hex"),
        disputeOffset: encoded.length - 32 - 2 - 16 + 13, disputeFlag: read.task.reserved[13] ?? 0 };
    }
  }
  const releaseBy = Number(claim.claimedAt + values.CLAIM_RELEASE_GRACE_SECS);
  const window = chosenReleaseWindow(releaseBy, now);
  // A prior dispute permanently protects the deposit, even on a late release.
  const lateRecipient = read.task.reserved[13] ? terms.worker : terms.buyer;
  const depositReturns = now <= releaseBy || lateRecipient === terms.worker;
  const noPendingSend = !marker.chosenAttempt && !marker.releaseRequestedAt;
  const idle = noPendingSend && (marker.phase === "claimed" || marker.phase === "executed");
  const execution = chosenResult(ctx.stateDir, marker, proposal);
  const canDeliver = !cleanup && idle && execution && (terms.deadline === 0 || now <= terms.deadline);
  // The room that took the job must be the one that hands in its result. The owner's own result needs no room.
  const own = proposal || isOwnResult(ctx.stateDir, task, execution?.resultHashHex, marker);
  let room = own || ctx.checkChosenRoom !== undefined;
  if (!own) try { checkResultExecutor(ctx, claimPda); } catch { room = false; }
  const enoughTime = now + RELEASE_LANDING_MARGIN_SECS < expiresAt;
  const claimGuards = heldClaimGuards(task, read.task, claimPda, claim.claimedAt);
  const guards = [...claimGuards, ...releaseGuards(terms.contest || cleanup ? null : window, releaseState, terms)];
  // Both are built before either is simulated. A simulation that is refused at once (429) while the other instruction is
  // still being built would have no listener, and an unhandled rejection ends the process.
  const releasing = noPendingSend && cleanup && (live || terminal) ? await cleanupClaimInstruction(ctx, agent, task, read.task, terms.treasury, terminal) :
    idle && !terms.contest && enoughTime ? await releaseInstruction(ctx, agent, terms) : null;
  const delivering = canDeliver && room ? await deliveryInstruction(ctx, agent, terms, read.task, execution!.resultHashHex) : null;
  const [release, submit] = await Promise.all([
    releasing && ctx.simulateWork(releasing, guards), delivering && ctx.simulateWork(delivering, claimGuards),
  ]);
  // Expiry can return the deposit to the worker (for example after a dispute),
  // or pay the buyer or contest treasury. Use the simulated movement.
  const forfeiture = terms.contest ? terms.treasury : terms.buyer;
  let cleanupRecipient = cleanup && release && terms.deposit !== "0" && terms.depositValue.mint === "SOL"
    ? (release.changes.some(c => c.address === forfeiture && BigInt(c.delta) > 0n) ? forfeiture : terms.worker) : null;
  const mint = unwrapOption(read.task.rewardMint);
  if (mint && cleanup && release && terms.deposit !== "0") {
    let forfeited = expired && !read.task.reserved[13] && (terminal || !submitted?.length);
    const parent = unwrapOption(read.task.dependsOn);
    if (forfeited && !terminal && parent) {
      const prior = await readTaskAccount(ctx, parent);
      forfeited = prior.kind === "closed" ? prior.status === "completed" :
        prior.kind === "task" && prior.task.status === TaskStatus.Completed;
    }
    cleanupRecipient = forfeited ? terms.buyer : terms.worker;
  }
  const recipient = cleanupRecipient ?? (depositReturns ? terms.worker : terms.buyer);
  const releaseDeferred = !!(mint && release && terms.deposit !== "0" && await tokenDeferred(ctx, mint, recipient));
  const submitDeferred = !!(mint && submit && await tokenDeferred(ctx, mint, terms.worker));
  return { ...terms, ...(mint && { releaseDeferred, submitDeferred }), cleanup, terminal, cleanupRecipient, ownerDecision: !execution && marker.ownerDecision === true,
    title: marker.title ?? "Chosen job", ...(marker.listing !== undefined && { listing: marker.listing }),
    claimedAt: Number(claim.claimedAt), expiresAt, releaseBy: terms.contest || cleanup ? null : releaseBy, depositReturns,
    releaseWindow: terms.contest || cleanup ? null : { ...window, lateRecipient }, releaseState,
    correctionEndsAt: marker.modelBudget?.correctionCents && !cleanup
      ? correctionCutoff({ expiresAt, deadline: terms.deadline, releaseWindow: terms.contest ? null : window }) : null,
    release, submit, canRelease: !!release, canSubmit: !!submit, resultHash: execution?.resultHashHex ?? null,
    resultBytes: execution ? Buffer.byteLength(execution.resultBytesBase64, "base64") : null,
    preview: execution ? Buffer.from(execution.resultBytesBase64, "base64").toString("utf8").slice(0, 4000) : null };
}

export type HeldWork = NonNullable<Awaited<ReturnType<typeof heldWork>>>;
export type { WorkSimulation };

export async function finishChosenWork(ctx: WorkerContext, agent: WorkerAgent, signal: AbortSignal,
  task: Address, action: "submit" | "release", authorize: (job: HeldWork, readCurrent: () => Promise<HeldWork | null>) => Promise<void | (() => void)>,
  prepare: (intent?: SubmissionIntent) => void, proposal = false, quoted?: Seen) {
  const held = await heldWork(ctx, agent, proposal, quoted);
  if (held?.task !== task || !(action === "submit" ? held.canSubmit : held.canRelease))
    throw new Error("This action is no longer available for this claim.");
  const read = await readTaskAccount(ctx, task);
  if (read.kind !== "task" || taskClaimGeneration(read.task) !== held.taskGeneration)
    throw new Error("The selected claim changed. Review a new quote.");
  const quote = await authorize(held, () => heldWork(ctx, agent, proposal));
  const generation = ctx.admissionGeneration?.(true);
  const state = loadState(ctx.stateDir);
  if (!state.openClaim && action === "release" && held.cleanup) {
    const cleanup = cleanupMarker(state);
    if (cleanup?.task === task) {
      state.openClaim = cleanup;
      state.failedJobs = state.failedJobs.filter(row => row.task !== task);
      saveState(ctx.stateDir, state);
    }
  }
  const marker = state.openClaim;
  if (marker?.task !== task || !marker.chosen) throw new Error("The selected claim changed.");
  const assertAuthorized = () => {
    signal.throwIfAborted();
    if (quote) quote();
    if (action === "submit" && !proposal && !isOwnResult(ctx.stateDir, task, held.resultHash ?? undefined, marker)) checkResultExecutor(ctx, held.claimAccount);
    if (action === "submit" && (ctx.admissionGeneration?.(true) !== generation || ctx.chosenRoomCurrent?.(true) === false))
      throw new Error("This claim's room changed.");
  };
  let ix;
  if (action === "submit") {
    const execution = chosenResult(ctx.stateDir, marker, proposal);
    if (!execution || execution.resultHashHex !== held.resultHash) throw new Error("The room result changed. Review it again.");
    // Check the authorization before the first byte leaves, as well as before signing.
    assertAuthorized();
    const { resultHashHex, rewardAmount, resultBytesBase64 } = execution;
    const resultUri = ctx.config.resultUploader ? await uploadResult({ uploaderUrl: ctx.config.resultUploader,
      body: new Uint8Array(Buffer.from(resultBytesBase64, "base64")), deliverBy: deliverableUntil(held.deadline, held.expiresAt),
      ...(ctx.uploadFetch && { fetchImpl: ctx.uploadFetch }) }) : resultPlaceholderUri(resultHashHex);
    prepare({ resultHashHex, rewardAmount, resultUri, preparedAt: new Date().toISOString() });
    ix = await deliveryInstruction(ctx, agent, held, read.task, resultHashHex);
  } else {
    prepare();
    // Keep the simulated instruction even if a peer just made the task terminal.
    ix = held.cleanup ? await cleanupClaimInstruction(ctx, agent, task, read.task, held.treasury, held.terminal)
      : await releaseInstruction(ctx, agent, held);
  }
  signal.throwIfAborted();
  const guards = [
    ...heldClaimGuards(task, read.task, held.claimAccount, BigInt(held.claimedAt)),
    ...(action === "release" ? releaseGuards(held.releaseWindow, held.releaseState, held) : []),
  ];
  const { signature } = await ctx.client.send([...guards, ix], { maxRetries: 0, assertAuthorized });
  // Confirmed: landed, with no second status read a busy connection could refuse (review of 0.1.24).
  await resumeOpenClaim(ctx, agent, signature);
}
