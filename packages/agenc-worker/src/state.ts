import { money, type Money } from "@tetsuo-ai/marketplace-sdk";
import { isBriefTerms, type BriefTerms } from "./job-brief.js";
// Persistent worker state under `stateDir` (default is an RPC+wallet-namespaced
// child of `~/.local/state/agenc-worker`): agent identity, the in-flight WAL,
// and the submission ledger. State is private (0700 directory / 0600 file),
// validated fail-closed, written through a unique+fsynced temp file, and
// protected by an exclusive active-runtime lock.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import { address } from "@solana/kit";

export const WORKER_STATE_VERSION = 1 as const;

/**
 * What a job is called, from its verified job spec: the creator's own words,
 * kept as plain display text of at most this many characters.
 */
export const MAX_JOB_TITLE_CHARS = 120;

/** Why a job failed, kept as one line of at most this many characters. */
export const MAX_FAILURE_REASON_CHARS = 300;

/** Given-up jobs whose claim is released are kept for at most this many. */
export const FAILED_JOB_RETENTION = 200;

/** Hard resource ceilings for the hot worker WAL/state file. */
export const MAX_WORKER_STATE_BYTES = 16 * 1024 * 1024;
export const MAX_UNSETTLED_SUBMISSIONS = 10_000;
export const SETTLED_SUBMISSION_RETENTION = 1_000;
const MAX_PARSED_SUBMISSIONS = 50_000;

/** Executor stdout persisted immediately after a successful execution. */
export type ExecutionIntent = {
  /** Exact executor stdout, canonical base64. The state file is private. */
  resultBytesBase64: string;
  /** sha256 hex of `resultBytesBase64`. */
  resultHashHex: string;
  /** Task reward observed at execution, in base units. */
  rewardAmount: string;
  /** ISO timestamp at which stdout was durably recorded. */
  executedAt: string;
};

/** Durable result metadata written before the submission transaction is sent. */
export type SubmissionIntent = {
  /** Result URI returned by the uploader (or the agenc:// placeholder). */
  resultUri: string;
  /** sha256 hex of the executor stdout. */
  resultHashHex: string;
  /** Task reward observed when the work was prepared, in base units. */
  rewardAmount: string;
  /** ISO timestamp at which this intent was durably recorded. */
  preparedAt: string;
  /** ISO timestamp immediately before the most recent broadcast attempt. */
  lastBroadcastAt?: string;
  /** Ambiguous submitted transaction signature, when the SDK surfaced one. */
  transactionSignature?: string;
};

/** Display evidence from the verified job spec. Never interpreted as instructions. */
export type JobEvidence = { request: string; acceptance: string[]; terms?: BriefTerms; marketplaceDeadline?: number };

/** A durable authorization ledger. Unknown spend consumes the reservation. */
export type ModelBudget = { totalCents: number; remainingCents: number; correctionCents?: number; revisionRound?: number };

/** A claim/execution/submission transaction that still needs reconciliation. */
export type OpenClaim = {
  /** Persisted for SPL rewards. Legacy markers are SOL. */
  rewardValue?: Money;
  /** An owner release was sent or may have been sent. Hold work until reconciled. */
  releaseRequestedAt?: string;
  ownerDecision?: true;
  /**
   * A chosen Submit or Give back's signed attempt. `signedTransaction` (0.1.24): its exact bytes, saved before
   * dispatch. `claimGeneration` (0.1.24): a Submit's claim, by the job's claim generation when it was quoted.
   */
  chosenAttempt?: { signature: string; lastValidBlockHeight: string; cleanup?: true; delivery?: SubmissionIntent; signedTransaction?: string;
    claimGeneration?: string };
  /** A selected claim holds the room output for owner approval. */
  chosen?: true;
  jobEvidence?: JobEvidence;
  jobEvidenceRef?: string;
  modelBudget?: ModelBudget;
  /** Task PDA (base58). */
  task: string;
  /** ISO timestamp at which claiming this task began. */
  claimedAt: string;
  /** Durable lifecycle phase. */
  phase: "claiming" | "claimed" | "executed" | "uploading" | "submitting";
  /** Ambiguous claim transaction signature, when the SDK surfaced one. */
  claimTransactionSignature?: string;
  claimLastValidBlockHeight?: string;
  claimSignedTransaction?: string;
  /** Rejected submission_count already acknowledged as request_changes. */
  revisionSubmissionCount?: number;
  /** Required exactly for `executed` and `uploading`. */
  execution?: ExecutionIntent;
  /** Required exactly for `submitting`. */
  submission?: SubmissionIntent;
  /** What the job is called, from its verified job spec (display text only). */
  title?: string;
  /** The service listing a hired job came from. */
  listing?: string;
  /** Attempts at this job that failed so far (the work, its upload, its job spec). */
  failures?: number;
  /**
   * Set once one of the job's tries ran its work and the work failed. Only a
   * given-up job whose work ran (this, or a result already made) counts
   * toward stopping after several in a row.
   */
  ranWork?: true;
  /**
   * Times in a row the job's job spec or the buyer's note could not be
   * fetched. These waits are not failed attempts: a host or the network was
   * down, which says nothing about the job.
   */
  fetchWaits?: number;
  /**
   * ISO timestamp of the first of those fetch failures since the last good
   * fetch. Waiting ends some hours after it: the job is then given up.
   */
  fetchFailingSince?: string;
  /**
   * ISO timestamp of the latest of those fetch failures. A gap after it
   * longer than any wait means the worker was stopped or the computer slept,
   * and that time does not count toward the waiting.
   */
  lastFetchFailureAt?: string;
  /** ISO timestamp before which the job is not tried again. */
  retryAt?: string;
  /** Why the last attempt failed (redacted, one line). */
  lastFailure?: string;
};

/**
 * A job this worker took and then gave up, kept so whoever runs the worker
 * can see which job it was and why. The claim stays on the chain until it
 * expires or the task ends; `claimReleased` says when its deposit is back.
 */
export type FailedJob = {
  chosen?: boolean;
  /** Task PDA (base58). */
  task: string;
  /** ISO timestamp at which claiming the task began. */
  claimedAt: string;
  /** ISO timestamp at which the job was given up. */
  failedAt: string;
  /**
   * "attempts": every allowed attempt failed. "expired": the time to deliver
   * ran out first. "cancelled": the task ended before anything was delivered.
   */
  cause: "attempts" | "expired" | "cancelled" | "released";
  /** Why, in the worker's words (redacted, one line). */
  reason: string;
  /** Attempts that failed. */
  attempts: number;
  /** Task reward when known (base units, as a decimal string). */
  rewardAmount?: string;
  title?: string;
  listing?: string;
  /** True once this worker's claim on the task is closed and its rent is back. */
  claimReleased: boolean;
};

/** Set when several jobs in a row were given up: no new job is taken until it is cleared. */
export type WorkerPause = {
  /** ISO timestamp of the pause. */
  since: string;
  /** Why the last of those jobs failed. */
  reason: string;
};

/** One submitted result awaiting (or past) settlement. */
export type SubmissionRecord = {
  /** Persisted for SPL rewards. Legacy markers are SOL. */
  rewardValue?: Money;
  chosen?: true;
  jobEvidence?: JobEvidence;
  jobEvidenceRef?: string;
  modelBudget?: ModelBudget;
  /** Durable outbox flag. Cleared only after the settlement consumer returns. */
  settlementEventPending?: boolean;
  /** Task PDA (base58). */
  task: string;
  /** Submission transaction signature, or null when recovered from chain. */
  submissionSignature: string | null;
  /** Result URI retained privately for delivery bookkeeping. */
  resultUri: string;
  /** sha256 hex of the executor stdout (matches the on-chain proofHash). */
  resultHashHex: string;
  /** Task reward at claim time (base units, as a decimal string). */
  rewardAmount: string;
  /** ISO timestamp of the submission. */
  submittedAt: string;
  /** True once a settlement (or terminal outcome) was observed. */
  settled: boolean;
  /** Terminal outcome once settled. */
  outcome?: "accepted" | "rejected" | "cancelled" | "closed" | "straggler";
  /** Durable evidence observed before terminal child-account reclamation. */
  terminalEvidence?: "collaborative-straggler";
  /** Lamports actually earned (decimal string), when attributable. */
  earnedLamports?: string | null;
  /** Settlement tx signature when observable, else null. */
  settlementSignature?: string | null;
  /** ISO timestamp settlement was observed. */
  settledAt?: string;
  /** What the job is called, from its verified job spec (display text only). */
  title?: string;
  /** The service listing a hired job came from. */
  listing?: string;
};

/** The whole persisted state. */
export type WorkerState = {
  version: typeof WORKER_STATE_VERSION;
  /** 32-byte agent id, hex-encoded (64 chars). */
  agentIdHex: string | null;
  /** The at-most-one in-flight task. */
  openClaim: OpenClaim | null;
  /** `AgentRegistration.totalEarned` baseline, in base units. */
  totalEarnedBaseline: string;
  /** Submission ledger, oldest first. */
  submissions: SubmissionRecord[];
  /** Jobs given up, oldest first. Absent on disk while empty. */
  failedJobs: FailedJob[];
  /** Last two declines per buyer, in milliseconds, oldest buyer first. */
  declinedBuyers?: { buyer: string; at: number; previous?: number }[];
  /** Jobs given up in a row; a delivered job resets it. Absent on disk while 0. */
  consecutiveFailures: number;
  /** No new job is taken while set. Absent on disk while null. */
  pause: WorkerPause | null;
};

export class WorkerStateError extends Error {
  override name = "WorkerStateError";
}

const STATE_FILE = "state.json";
const LOCK_FILE = ".active.lock";
const HASH_HEX = /^[0-9a-f]{64}$/u;
const DECIMAL = /^\d+$/u;

function fail(message: string): never {
  throw new WorkerStateError(`invalid worker state: ${message}`);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  label: string,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label}.${key} is not supported`);
  }
  for (const key of required) {
    if (!(key in value)) fail(`${label}.${key} is required`);
  }
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string") fail(`${label} must be a string`);
  return value;
}

function nonempty(value: unknown, label: string): string {
  const parsed = string(value, label);
  if (parsed.length === 0) fail(`${label} must not be empty`);
  return parsed;
}

function iso(value: unknown, label: string): string {
  const parsed = string(value, label);
  const timestamp = Date.parse(parsed);
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString() !== parsed
  ) {
    fail(`${label} must be a canonical ISO timestamp`);
  }
  return parsed;
}

function decimal(value: unknown, label: string): string {
  const parsed = string(value, label);
  if (!DECIMAL.test(parsed)) fail(`${label} must be unsigned decimal lamports`);
  return parsed;
}

/** A signed wire transaction, canonical base64 of at most a transaction's 1,232 bytes. */
function signedWire(value: unknown, label: string): string {
  const parsed = nonempty(value, label);
  const bytes = Buffer.from(parsed, "base64");
  if (bytes.length > 1_232 || bytes.toString("base64") !== parsed) fail(`${label} must be a signed transaction in canonical base64`);
  return parsed;
}

function hash(value: unknown, label: string): string {
  const parsed = string(value, label);
  if (!HASH_HEX.test(parsed))
    fail(`${label} must be a 32-byte lowercase hex hash`);
  return parsed;
}

function taskAddress(value: unknown, label: string): string {
  const parsed = nonempty(value, label);
  try {
    address(parsed);
  } catch {
    fail(`${label} must be a valid Solana address`);
  }
  return parsed;
}

function optionalTitle(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  const parsed = nonempty(value, label);
  if ([...parsed].length > MAX_JOB_TITLE_CHARS || /\p{Cc}/u.test(parsed)) {
    fail(`${label} must be a short line of text`);
  }
  return parsed;
}

function optionalListing(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return taskAddress(value, label);
}

/** The display fields a job carries from claim to ledger. */
function jobLabels(
  parsed: Record<string, unknown>,
  label: string,
): { title?: string; listing?: string } {
  const title = optionalTitle(parsed.title, `${label}.title`);
  const listing = optionalListing(parsed.listing, `${label}.listing`);
  return {
    ...(title !== undefined ? { title } : {}),
    ...(listing !== undefined ? { listing } : {}),
  };
}

function optionalSignature(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return nonempty(value, label);
}

function executionIntent(value: unknown, label: string): ExecutionIntent {
  const parsed = record(value, label);
  exactKeys(parsed, label, [
    "resultBytesBase64",
    "resultHashHex",
    "rewardAmount",
    "executedAt",
  ]);
  const resultBytesBase64 = string(
    parsed.resultBytesBase64,
    `${label}.resultBytesBase64`,
  );
  const bytes = Buffer.from(resultBytesBase64, "base64");
  if (bytes.toString("base64") !== resultBytesBase64) {
    fail(`${label}.resultBytesBase64 must be canonical base64`);
  }
  const resultHashHex = hash(parsed.resultHashHex, `${label}.resultHashHex`);
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  if (actualHash !== resultHashHex)
    fail(`${label}.resultHashHex does not match stdout`);
  return {
    resultBytesBase64,
    resultHashHex,
    rewardAmount: decimal(parsed.rewardAmount, `${label}.rewardAmount`),
    executedAt: iso(parsed.executedAt, `${label}.executedAt`),
  };
}

function submissionIntent(value: unknown, label: string): SubmissionIntent {
  const parsed = record(value, label);
  exactKeys(
    parsed,
    label,
    ["resultUri", "resultHashHex", "rewardAmount", "preparedAt"],
    ["lastBroadcastAt", "transactionSignature"],
  );
  const transactionSignature = optionalSignature(
    parsed.transactionSignature,
    `${label}.transactionSignature`,
  );
  return {
    resultUri: nonempty(parsed.resultUri, `${label}.resultUri`),
    resultHashHex: hash(parsed.resultHashHex, `${label}.resultHashHex`),
    rewardAmount: decimal(parsed.rewardAmount, `${label}.rewardAmount`),
    preparedAt: iso(parsed.preparedAt, `${label}.preparedAt`),
    ...(parsed.lastBroadcastAt !== undefined
      ? {
          lastBroadcastAt: iso(
            parsed.lastBroadcastAt,
            `${label}.lastBroadcastAt`,
          ),
        }
      : {}),
    ...(transactionSignature !== undefined ? { transactionSignature } : {}),
  };
}

function jobEvidence(value: unknown, label: string): JobEvidence {
  const parsed = record(value, label);
  exactKeys(parsed, label, ["request", "acceptance"], ["terms", "marketplaceDeadline"]);
  if (!Array.isArray(parsed.acceptance) || !parsed.acceptance.every((item) => typeof item === "string")) {
    fail(`${label}.acceptance must be an array of strings`);
  }
  const evidence: JobEvidence = { request: string(parsed.request, `${label}.request`), acceptance: parsed.acceptance as string[] };
  if (parsed.terms !== undefined) {
    if (!isBriefTerms(parsed.terms)) fail(`${label}.terms is invalid`);
    evidence.terms = parsed.terms;
  }
  if (parsed.marketplaceDeadline !== undefined) {
    if (typeof parsed.marketplaceDeadline !== "number" || !Number.isSafeInteger(parsed.marketplaceDeadline)) fail(`${label}.marketplaceDeadline is invalid`);
    evidence.marketplaceDeadline = parsed.marketplaceDeadline;
  }
  if (Buffer.byteLength(JSON.stringify(evidence), "utf8") > 128 * 1024) fail(`${label} is too large`);
  return evidence;
}

function evidenceAndBudget(parsed: Record<string, unknown>, label: string) {
  let modelBudget: ModelBudget | undefined;
  if (parsed.modelBudget !== undefined) {
    const budget = record(parsed.modelBudget, `${label}.modelBudget`);
    exactKeys(budget, `${label}.modelBudget`, ["totalCents", "remainingCents"], ["revisionRound", "correctionCents"]);
    const totalCents = count(budget.totalCents, `${label}.modelBudget.totalCents`, 0);
    const remainingCents = count(budget.remainingCents, `${label}.modelBudget.remainingCents`, 0);
    if (remainingCents > totalCents) fail(`${label}.modelBudget exceeds its total`);
    const round = budget.revisionRound === undefined ? undefined : count(budget.revisionRound, `${label}.modelBudget.revisionRound`, 0);
    if (round !== undefined && round > 2) fail(`${label}.modelBudget has an invalid revision round`);
    const correctionCents = budget.correctionCents === undefined ? 0 : count(budget.correctionCents, label + ".correctionCents", 0);
    if (correctionCents + remainingCents > totalCents) fail(label + ".modelBudget exceeds its total");
    modelBudget = { totalCents, remainingCents, ...(correctionCents && { correctionCents }), ...(round !== undefined && { revisionRound: round }) };
  }
  return {
    ...(parsed.jobEvidence !== undefined ? { jobEvidence: jobEvidence(parsed.jobEvidence, `${label}.jobEvidence`) } : {}),
    ...(parsed.jobEvidenceRef !== undefined ? { jobEvidenceRef: hash(parsed.jobEvidenceRef, `${label}.jobEvidenceRef`) } : {}),
    ...(modelBudget !== undefined ? { modelBudget } : {}),
  };
}

function tokenValue(value: unknown, label: string) {
  if (value === undefined) return {};
  const data = record(value, label);
  exactKeys(data, label, ["amount", "mint", "decimals", "display"]);
  const mint = taskAddress(data.mint, label);
  const rewardValue = money(decimal(data.amount, label), mint, data.decimals as number);
  if (data.display !== rewardValue.display) fail("Invalid token display");
  return { rewardValue };
}

function openClaim(value: unknown, label: string): OpenClaim {
  const parsed = record(value, label);
  exactKeys(
    parsed,
    label,
    ["task", "claimedAt", "phase"],
    [
      "releaseRequestedAt",
      "ownerDecision", "chosenAttempt", "rewardValue",
      "chosen",
      "jobEvidence",
      "jobEvidenceRef",
      "modelBudget",
      "claimTransactionSignature", "claimLastValidBlockHeight", "claimSignedTransaction",
      "revisionSubmissionCount",
      "execution",
      "submission",
      "title",
      "listing",
      "failures",
      "ranWork",
      "fetchWaits",
      "fetchFailingSince",
      "lastFetchFailureAt",
      "retryAt",
      "lastFailure",
    ],
  );
  let chosenAttempt: OpenClaim["chosenAttempt"];
  if (parsed.chosenAttempt !== undefined) {
    const attempt = record(parsed.chosenAttempt, label);
    exactKeys(attempt, label, ["signature", "lastValidBlockHeight"], ["delivery", "cleanup", "signedTransaction", "claimGeneration"]);
    chosenAttempt = { signature: nonempty(attempt.signature, label), lastValidBlockHeight: decimal(attempt.lastValidBlockHeight, label),
      ...(attempt.cleanup !== undefined && { cleanup: onlyTrue(attempt.cleanup, label) }),
      ...(attempt.delivery !== undefined && { delivery: submissionIntent(attempt.delivery, label) }),
      ...(attempt.signedTransaction !== undefined && { signedTransaction: signedWire(attempt.signedTransaction, `${label}.signedTransaction`) }),
      ...(attempt.claimGeneration !== undefined && { claimGeneration: decimal(attempt.claimGeneration, `${label}.claimGeneration`) }) };
  }
  const phase = parsed.phase;
  if (
    phase !== "claiming" &&
    phase !== "claimed" &&
    phase !== "executed" &&
    phase !== "uploading" &&
    phase !== "submitting"
  ) {
    fail(`${label}.phase is unsupported`);
  }
  const execution =
    parsed.execution === undefined
      ? undefined
      : executionIntent(parsed.execution, `${label}.execution`);
  const submission =
    parsed.submission === undefined
      ? undefined
      : submissionIntent(parsed.submission, `${label}.submission`);
  if (
    (phase === "executed" || phase === "uploading") !==
    (execution !== undefined)
  ) {
    fail(`${label}.execution does not match phase ${phase}`);
  }
  if ((phase === "submitting") !== (submission !== undefined)) {
    fail(`${label}.submission does not match phase ${phase}`);
  }
  const claimTransactionSignature = optionalSignature(
    parsed.claimTransactionSignature,
    `${label}.claimTransactionSignature`,
  );
  if (
    parsed.revisionSubmissionCount !== undefined &&
    (!Number.isInteger(parsed.revisionSubmissionCount) ||
      (parsed.revisionSubmissionCount as number) < 1 ||
      (parsed.revisionSubmissionCount as number) > 65_535)
  ) {
    fail(`${label}.revisionSubmissionCount must be a positive u16`);
  }
  return {
    task: taskAddress(parsed.task, `${label}.task`),
    ...tokenValue(parsed.rewardValue, label),
    claimedAt: iso(parsed.claimedAt, `${label}.claimedAt`),
    ...(chosenAttempt && { chosenAttempt }),
    ...(parsed.ownerDecision !== undefined ? { ownerDecision: onlyTrue(parsed.ownerDecision, label) } : {}),
    ...(parsed.releaseRequestedAt !== undefined ? { releaseRequestedAt: iso(parsed.releaseRequestedAt, `${label}.releaseRequestedAt`) } : {}),
    ...(parsed.chosen !== undefined ? { chosen: onlyTrue(parsed.chosen, `${label}.chosen`) } : {}),
    phase,
    ...(parsed.claimSignedTransaction !== undefined && { claimSignedTransaction: signedWire(parsed.claimSignedTransaction, label) }),
    ...(parsed.claimLastValidBlockHeight !== undefined && { claimLastValidBlockHeight: decimal(parsed.claimLastValidBlockHeight, label) }),
    ...(claimTransactionSignature !== undefined
      ? { claimTransactionSignature }
      : {}),
    ...(parsed.revisionSubmissionCount !== undefined
      ? { revisionSubmissionCount: parsed.revisionSubmissionCount as number }
      : {}),
    ...(execution !== undefined ? { execution } : {}),
    ...(submission !== undefined ? { submission } : {}),
    ...jobLabels(parsed, label),
    ...evidenceAndBudget(parsed, label),
    ...(parsed.failures !== undefined
      ? { failures: count(parsed.failures, `${label}.failures`, 1) }
      : {}),
    ...(parsed.ranWork !== undefined
      ? { ranWork: onlyTrue(parsed.ranWork, `${label}.ranWork`) }
      : {}),
    ...(parsed.fetchWaits !== undefined
      ? { fetchWaits: count(parsed.fetchWaits, `${label}.fetchWaits`, 1) }
      : {}),
    ...(parsed.fetchFailingSince !== undefined
      ? { fetchFailingSince: iso(parsed.fetchFailingSince, `${label}.fetchFailingSince`) }
      : {}),
    ...(parsed.lastFetchFailureAt !== undefined
      ? { lastFetchFailureAt: iso(parsed.lastFetchFailureAt, `${label}.lastFetchFailureAt`) }
      : {}),
    ...(parsed.retryAt !== undefined
      ? { retryAt: iso(parsed.retryAt, `${label}.retryAt`) }
      : {}),
    ...(parsed.lastFailure !== undefined
      ? { lastFailure: reasonLine(parsed.lastFailure, `${label}.lastFailure`) }
      : {}),
  };
}

function onlyTrue(value: unknown, label: string): true {
  if (value !== true) fail(`${label} must be true when present`);
  return true;
}

function count(value: unknown, label: string, minimum = 0): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < minimum ||
    (value as number) > 1_000_000
  ) {
    fail(`${label} must be a whole number from ${minimum}`);
  }
  return value as number;
}

function reasonLine(value: unknown, label: string): string {
  const parsed = nonempty(value, label);
  if ([...parsed].length > MAX_FAILURE_REASON_CHARS || /\p{Cc}/u.test(parsed)) {
    fail(`${label} must be one line of at most ${MAX_FAILURE_REASON_CHARS} characters`);
  }
  return parsed;
}

export const WORK_DECLINED = "The AI model declined the work. No delivery was submitted";

const DAY_MS = 24 * 60 * 60_000;
const MAX_DECLINED_BUYERS = 50;

export function rememberDecline(state: WorkerState, buyer: string): void {
  const at = Date.now();
  const recent = state.declinedBuyers ?? [];
  const previous = recent.find(row => row.buyer === buyer)?.at;
  state.declinedBuyers = [...recent.filter(row => row.buyer !== buyer),
    { buyer, at, ...(previous !== undefined && previous <= at && at - previous < DAY_MS && { previous }) },
  ].slice(-MAX_DECLINED_BUYERS);
}

function declinedBuyers(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_DECLINED_BUYERS) fail("invalid root.declinedBuyers");
  const now = Date.now();
  return value.map((item, index) => {
    const label = `root.declinedBuyers[${index}]`;
    const row = record(item, label);
    exactKeys(row, label, ["buyer", "at"], ["previous"]);
    const { at, previous } = row;
    if (typeof at !== "number" || !Number.isSafeInteger(at) ||
        (previous !== undefined && (typeof previous !== "number" || !Number.isSafeInteger(previous))))
      fail(`${label} has an invalid time`);
    return { buyer: taskAddress(row.buyer, label + ".buyer"), at,
      ...(previous !== undefined && previous <= at && at - previous < DAY_MS && { previous }) };
  }).filter(row => row.at <= now && now - row.at < DAY_MS);
}

/** An older worker did not record who could release an exhausted claim. */
export function pendingOwnerClaim(state: WorkerState, forWork = false): FailedJob | undefined {
  if (state.openClaim) return undefined;
  // The owner can still close an expired decline after any other decisions.
  const pending = state.failedJobs.filter(job => job.chosen && !job.claimReleased &&
    !state.submissions.some(submission => submission.task === job.task));
  return pending.find(job => !(job.cause === "expired" && job.reason.startsWith(WORK_DECLINED))) ??
    (forWork ? undefined : pending[0]);
}

function failedJob(value: unknown, label: string): FailedJob {
  const parsed = record(value, label);
  exactKeys(
    parsed,
    label,
    ["task", "claimedAt", "failedAt", "cause", "reason", "attempts", "claimReleased"],
    ["rewardAmount", "title", "listing", "chosen"],
  );
  const cause = parsed.cause;
  if (cause !== "attempts" && cause !== "expired" && cause !== "cancelled" && cause !== "released") {
    fail(`${label}.cause is unsupported`);
  }
  if (typeof parsed.claimReleased !== "boolean") {
    fail(`${label}.claimReleased must be boolean`);
  }
  if (parsed.chosen !== undefined && typeof parsed.chosen !== "boolean") fail(`${label}.chosen must be boolean`);
  return {
    task: taskAddress(parsed.task, `${label}.task`),
    claimedAt: iso(parsed.claimedAt, `${label}.claimedAt`),
    failedAt: iso(parsed.failedAt, `${label}.failedAt`),
    cause,
    reason: reasonLine(parsed.reason, `${label}.reason`),
    attempts: count(parsed.attempts, `${label}.attempts`),
    ...(parsed.rewardAmount !== undefined
      ? { rewardAmount: decimal(parsed.rewardAmount, `${label}.rewardAmount`) }
      : {}),
    ...jobLabels(parsed, label),
    claimReleased: parsed.claimReleased,
    chosen: parsed.chosen ?? !parsed.claimReleased,
  };
}

function workerPause(value: unknown, label: string): WorkerPause | null {
  if (value === undefined || value === null) return null;
  const parsed = record(value, label);
  exactKeys(parsed, label, ["since", "reason"]);
  return {
    since: iso(parsed.since, `${label}.since`),
    reason: reasonLine(parsed.reason, `${label}.reason`),
  };
}

function submissionRecord(value: unknown, label: string): SubmissionRecord {
  const parsed = record(value, label);
  exactKeys(
    parsed,
    label,
    [
      "task",
      "submissionSignature",
      "resultUri",
      "resultHashHex",
      "rewardAmount",
      "submittedAt",
      "settled",
    ],
    [
      "chosen",
      "jobEvidence",
      "jobEvidenceRef",
      "modelBudget",
      "settlementEventPending",
      "rewardValue",
      "outcome",
      "terminalEvidence",
      "earnedLamports",
      "settlementSignature",
      "settledAt",
      "title",
      "listing",
    ],
  );
  if (
    parsed.submissionSignature !== null &&
    typeof parsed.submissionSignature !== "string"
  ) {
    fail(`${label}.submissionSignature must be a string or null`);
  }
  if (typeof parsed.settled !== "boolean")
    fail(`${label}.settled must be boolean`);
  if (parsed.settlementEventPending !== undefined && typeof parsed.settlementEventPending !== "boolean") {
    fail(`${label}.settlementEventPending must be boolean`);
  }
  if (parsed.settlementEventPending && !parsed.settled) fail(`${label} pending events require settlement`);
  const outcome = parsed.outcome;
  if (
    outcome !== undefined &&
    outcome !== "accepted" &&
    outcome !== "rejected" &&
    outcome !== "cancelled" &&
    outcome !== "closed" &&
    outcome !== "straggler"
  ) {
    fail(`${label}.outcome is unsupported`);
  }
  if (
    parsed.terminalEvidence !== undefined &&
    parsed.terminalEvidence !== "collaborative-straggler"
  ) {
    fail(`${label}.terminalEvidence is unsupported`);
  }
  if (
    parsed.settled &&
    (outcome === undefined || parsed.settledAt === undefined)
  ) {
    fail(`${label} settled records require outcome and settledAt`);
  }
  if (
    !parsed.settled &&
    (outcome !== undefined ||
      parsed.earnedLamports !== undefined ||
      parsed.settlementSignature !== undefined ||
      parsed.settledAt !== undefined)
  ) {
    fail(`${label} unsettled records cannot carry terminal fields`);
  }
  if (
    parsed.settled &&
    (parsed.earnedLamports === undefined ||
      parsed.settlementSignature === undefined)
  ) {
    fail(`${label} settled records require complete settlement fields`);
  }
  if (
    parsed.earnedLamports !== undefined &&
    parsed.earnedLamports !== null &&
    (typeof parsed.earnedLamports !== "string" ||
      !DECIMAL.test(parsed.earnedLamports))
  ) {
    fail(`${label}.earnedLamports must be decimal or null`);
  }
  if (
    parsed.settlementSignature !== undefined &&
    parsed.settlementSignature !== null &&
    (typeof parsed.settlementSignature !== "string" ||
      parsed.settlementSignature.length === 0)
  ) {
    fail(`${label}.settlementSignature must be a nonempty string or null`);
  }
  return {
    task: taskAddress(parsed.task, `${label}.task`),
    ...(parsed.chosen !== undefined ? { chosen: onlyTrue(parsed.chosen, `${label}.chosen`) } : {}),
    submissionSignature:
      parsed.submissionSignature === null
        ? null
        : nonempty(parsed.submissionSignature, `${label}.submissionSignature`),
    resultUri: nonempty(parsed.resultUri, `${label}.resultUri`),
    resultHashHex: hash(parsed.resultHashHex, `${label}.resultHashHex`),
    rewardAmount: decimal(parsed.rewardAmount, `${label}.rewardAmount`),
    ...tokenValue(parsed.rewardValue, label),
    submittedAt: iso(parsed.submittedAt, `${label}.submittedAt`),
    settled: parsed.settled,
    ...(parsed.settlementEventPending !== undefined ? { settlementEventPending: parsed.settlementEventPending as boolean } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(parsed.terminalEvidence !== undefined
      ? {
          terminalEvidence:
            parsed.terminalEvidence as "collaborative-straggler",
        }
      : {}),
    ...(parsed.earnedLamports !== undefined
      ? { earnedLamports: parsed.earnedLamports as string | null }
      : {}),
    ...(parsed.settlementSignature !== undefined
      ? { settlementSignature: parsed.settlementSignature as string | null }
      : {}),
    ...(parsed.settledAt !== undefined
      ? { settledAt: iso(parsed.settledAt, `${label}.settledAt`) }
      : {}),
    ...jobLabels(parsed, label),
    ...evidenceAndBudget(parsed, label),
  };
}

function currentState(value: unknown): WorkerState {
  const parsed = record(value, "root");
  exactKeys(
    parsed,
    "root",
    ["version", "agentIdHex", "openClaim", "totalEarnedBaseline", "submissions"],
    ["failedJobs", "consecutiveFailures", "pause", "declinedBuyers"],
  );
  if (parsed.version !== WORKER_STATE_VERSION) {
    fail(`unsupported version ${String(parsed.version)}`);
  }
  if (parsed.agentIdHex !== null && typeof parsed.agentIdHex !== "string") {
    fail("root.agentIdHex must be a string or null");
  }
  const agentIdHex = parsed.agentIdHex;
  if (typeof agentIdHex === "string" && !HASH_HEX.test(agentIdHex)) {
    fail("root.agentIdHex must encode exactly 32 bytes");
  }
  if (!Array.isArray(parsed.submissions))
    fail("root.submissions must be an array");
  if (parsed.submissions.length > MAX_PARSED_SUBMISSIONS) {
    fail(
      `root.submissions exceeds the ${MAX_PARSED_SUBMISSIONS} record parse limit`,
    );
  }
  const submissions = parsed.submissions.map((item, index) =>
    submissionRecord(item, `root.submissions[${index}]`),
  );
  const unsettledCount = submissions.reduce(
    (count, submission) => count + (submission.settled ? 0 : 1),
    0,
  );
  if (unsettledCount > MAX_UNSETTLED_SUBMISSIONS) {
    fail(
      `root.submissions exceeds the ${MAX_UNSETTLED_SUBMISSIONS} unsettled-record limit`,
    );
  }
  if (
    new Set(submissions.map(({ task }) => task)).size !== submissions.length
  ) {
    fail("root.submissions contains duplicate tasks");
  }
  const parsedOpenClaim =
    parsed.openClaim === null
      ? null
      : openClaim(parsed.openClaim, "root.openClaim");
  if (
    parsedOpenClaim !== null &&
    submissions.some(({ task }) => task === parsedOpenClaim.task)
  ) {
    fail("root.openClaim task also exists in the submission ledger");
  }
  if (parsed.failedJobs !== undefined && !Array.isArray(parsed.failedJobs)) {
    fail("root.failedJobs must be an array");
  }
  const failedJobs = ((parsed.failedJobs as unknown[] | undefined) ?? []).map(
    (item, index) => failedJob(item, `root.failedJobs[${index}]`),
  );
  if (failedJobs.length > MAX_PARSED_SUBMISSIONS) {
    fail(`root.failedJobs exceeds the ${MAX_PARSED_SUBMISSIONS} record parse limit`);
  }
  const recent = declinedBuyers(parsed.declinedBuyers);
  return {
    ...(recent.length && { declinedBuyers: recent }),
    version: WORKER_STATE_VERSION,
    agentIdHex: agentIdHex as string | null,
    openClaim: parsedOpenClaim,
    totalEarnedBaseline: decimal(
      parsed.totalEarnedBaseline,
      "root.totalEarnedBaseline",
    ),
    submissions,
    failedJobs,
    consecutiveFailures:
      parsed.consecutiveFailures === undefined
        ? 0
        : count(parsed.consecutiveFailures, "root.consecutiveFailures"),
    pause: workerPause(parsed.pause, "root.pause"),
  };
}

/** Exact v0.1.1 migration: the only old form had no version/phase fields. */
function migrateLegacyState(value: unknown): WorkerState {
  const parsed = record(value, "legacy root");
  exactKeys(parsed, "legacy root", [
    "agentIdHex",
    "openClaim",
    "totalEarnedBaseline",
    "submissions",
  ]);
  let migratedClaim: OpenClaim | null = null;
  if (parsed.openClaim !== null) {
    const legacyClaim = record(parsed.openClaim, "legacy root.openClaim");
    exactKeys(legacyClaim, "legacy root.openClaim", ["task", "claimedAt"]);
    migratedClaim = {
      task: taskAddress(legacyClaim.task, "legacy root.openClaim.task"),
      claimedAt: iso(legacyClaim.claimedAt, "legacy root.openClaim.claimedAt"),
      phase: "claimed",
    };
  }
  return currentState({
    version: WORKER_STATE_VERSION,
    agentIdHex: parsed.agentIdHex,
    openClaim: migratedClaim,
    totalEarnedBaseline: parsed.totalEarnedBaseline,
    submissions: parsed.submissions,
  });
}

/** The 0.1.24b timeout journal. It fences the task across restarts without a live send to drain. */
export function isSignatureOnlyAutomaticClaim(claim: OpenClaim | null): boolean {
  return claim?.phase === "claiming" && !claim.chosen && !!claim.claimTransactionSignature &&
    claim.claimLastValidBlockHeight === undefined && claim.claimSignedTransaction === undefined;
}

/** Fresh empty state. */
export function emptyState(): WorkerState {
  return {
    version: WORKER_STATE_VERSION,
    agentIdHex: null,
    openClaim: null,
    totalEarnedBaseline: "0",
    submissions: [],
    failedJobs: [],
    consecutiveFailures: 0,
    pause: null,
  };
}

/**
 * Bound the given-up jobs: every job whose claim is not yet released is
 * kept (its deposit is still out), and the newest released ones up to
 * `retention`.
 */
export function pruneFailedJobs(
  state: WorkerState,
  retention = FAILED_JOB_RETENTION,
): void {
  let released = state.failedJobs.filter((job) => job.claimReleased).length;
  if (released <= retention) return;
  state.failedJobs = state.failedJobs.filter((job) => {
    if (!job.claimReleased || released <= retention) return true;
    released -= 1;
    return false;
  });
}

/**
 * Bound the hot ledger without ever discarding unsettled work. On-chain
 * settlement is the canonical long-term receipt; the local state retains the
 * newest settled records for operator diagnostics.
 */
export function pruneSettledSubmissions(
  state: WorkerState,
  retention = SETTLED_SUBMISSION_RETENTION,
): number {
  if (!Number.isSafeInteger(retention) || retention < 0) {
    throw new WorkerStateError(
      "settled submission retention must be a non-negative safe integer",
    );
  }
  let settledToRemove = Math.max(
    0,
    state.submissions.reduce(
      (count, submission) => count + (submission.settled && !submission.settlementEventPending ? 1 : 0),
      0,
    ) - retention,
  );
  if (settledToRemove === 0) return 0;
  const originalLength = state.submissions.length;
  state.submissions = state.submissions.filter((submission) => {
    if (!submission.settled || submission.settlementEventPending || settledToRemove === 0) return true;
    settledToRemove -= 1;
    return false;
  });
  return originalLength - state.submissions.length;
}

/** Generate a fresh random 32-byte agent id. */
export function newAgentId(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

/** hex helpers (agent ids are stored hex-encoded). */
export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]+$/u.test(hex) || hex.length % 2 !== 0) {
    throw new Error(`invalid hex string of length ${hex.length}`);
  }
  return new Uint8Array(Buffer.from(hex, "hex"));
}

function assertPrivateOwner(
  metadata: Stats,
  sourcePath: string,
  kind: "directory" | "file",
): void {
  if (
    typeof process.getuid === "function" &&
    metadata.uid !== process.getuid()
  ) {
    throw new WorkerStateError(
      `worker state ${kind} ${sourcePath} must be owned by the current user`,
    );
  }
  if (process.platform !== "win32" && (metadata.mode & 0o077) !== 0) {
    throw new WorkerStateError(
      `worker state ${kind} ${sourcePath} must have private permissions (chmod ${kind === "directory" ? "700" : "600"})`,
    );
  }
}

/** Open the real private state directory without following a final symlink. */
function openPrivateStateDirectory(
  stateDir: string,
  { create, missingOk }: { create: boolean; missingOk: boolean },
): number | null {
  if (create) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let before: Stats;
  try {
    before = lstatSync(stateDir);
  } catch (error) {
    if (missingOk && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw new WorkerStateError(
      `worker state directory ${stateDir} is unavailable: ${(error as Error).message}`,
    );
  }
  if (before.isSymbolicLink() || !before.isDirectory()) {
    throw new WorkerStateError(
      `worker state directory ${stateDir} must be a real directory, not a symbolic link`,
    );
  }
  assertPrivateOwner(before, stateDir, "directory");

  let fd: number | null = null;
  try {
    fd = openSync(
      stateDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const opened = fstatSync(fd);
    if (
      !opened.isDirectory() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      throw new Error("directory changed while it was being opened");
    }
    assertPrivateOwner(opened, stateDir, "directory");
    return fd;
  } catch (error) {
    if (fd !== null) closeSync(fd);
    throw new WorkerStateError(
      `worker state directory ${stateDir} is unsafe: ${(error as Error).message}`,
    );
  }
}

/** Linux `/proc/self/fd` gives state leaf operations openat-like anchoring. */
function stateLeafPath(stateDir: string, directoryFd: number, leaf: string) {
  return process.platform === "linux"
    ? path.join("/proc/self/fd", String(directoryFd), leaf)
    : path.join(stateDir, leaf);
}

function assertPrivateStateFile(metadata: Stats, sourcePath: string): void {
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new WorkerStateError(
      `worker state file ${sourcePath} must be a regular file and not a symbolic link`,
    );
  }
  assertPrivateOwner(metadata, sourcePath, "file");
  if (metadata.size > MAX_WORKER_STATE_BYTES) {
    throw new WorkerStateError(
      `worker state exceeds ${MAX_WORKER_STATE_BYTES} bytes`,
    );
  }
}

/** Load and validate state, or return an empty state when none exists. */
export function loadState(stateDir: string): WorkerState {
  let raw: string;
  const directoryFd = openPrivateStateDirectory(stateDir, {
    create: false,
    missingOk: true,
  });
  if (directoryFd === null) return emptyState();
  const statePath = stateLeafPath(stateDir, directoryFd, STATE_FILE);
  let stateFd: number | null = null;
  try {
    const before = lstatSync(statePath);
    assertPrivateStateFile(before, path.join(stateDir, STATE_FILE));
    stateFd = openSync(statePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(stateFd);
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      throw new WorkerStateError(
        `worker state file ${path.join(stateDir, STATE_FILE)} changed while it was being opened`,
      );
    }
    assertPrivateStateFile(opened, path.join(stateDir, STATE_FILE));
    raw = readFileSync(stateFd, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw error;
  } finally {
    if (stateFd !== null) closeSync(stateFd);
    closeSync(directoryFd);
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_WORKER_STATE_BYTES) {
    throw new WorkerStateError(
      `worker state exceeds ${MAX_WORKER_STATE_BYTES} bytes`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new WorkerStateError(
      `invalid worker state JSON: ${(error as Error).message}`,
    );
  }
  const root = record(parsed, "root");
  const state =
    "version" in root ? currentState(root) : migrateLegacyState(root);
  pruneSettledSubmissions(state);
  return state;
}

function ensurePrivateStateDir(stateDir: string): void {
  const fd = openPrivateStateDirectory(stateDir, {
    create: true,
    missingOk: false,
  });
  if (fd === null)
    throw new WorkerStateError("worker state directory vanished");
  closeSync(fd);
}

function fsyncDirectory(stateDir: string): void {
  const fd = openPrivateStateDirectory(stateDir, {
    create: false,
    missingOk: false,
  });
  if (fd === null)
    throw new WorkerStateError("worker state directory vanished");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read full evidence on demand, without inflating the hot journal on load. */
export function readJobEvidence(
  stateDir: string,
  entry: { jobEvidence?: JobEvidence; jobEvidenceRef?: string },
): JobEvidence | undefined {
  if (entry.jobEvidence !== undefined) return entry.jobEvidence;
  if (entry.jobEvidenceRef === undefined) return undefined;
  const ref = hash(entry.jobEvidenceRef, "jobEvidenceRef");
  const directoryFd = openPrivateStateDirectory(stateDir, { create: false, missingOk: false });
  if (directoryFd === null) throw new WorkerStateError("worker evidence directory vanished");
  let fd: number | undefined;
  try {
    const file = stateLeafPath(stateDir, directoryFd, `evidence-${ref}.json`);
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = fstatSync(fd);
    assertPrivateStateFile(metadata, file);
    if (metadata.size > 128 * 1024) fail("job evidence is too large");
    const raw = readFileSync(fd);
    if (createHash("sha256").update(raw).digest("hex") !== ref) fail("job evidence hash mismatch");
    return jobEvidence(JSON.parse(raw.toString("utf8")), "jobEvidence");
  } finally {
    if (fd !== undefined) closeSync(fd);
    closeSync(directoryFd);
  }
}

/** Archive before referencing it. A crash can leave an orphan, never a dangling reference. */
function archiveJobEvidence(stateDir: string, state: WorkerState): void {
  const entries = [...state.submissions, ...(state.openClaim === null ? [] : [state.openClaim])];
  if (!entries.some((entry) => entry.jobEvidence !== undefined)) return;
  const directoryFd = openPrivateStateDirectory(stateDir, { create: true, missingOk: false });
  if (directoryFd === null) throw new WorkerStateError("worker evidence directory vanished");
  try {
    for (const entry of entries) {
      if (entry.jobEvidence === undefined) continue;
      const raw = JSON.stringify(entry.jobEvidence);
      const ref = createHash("sha256").update(raw).digest("hex");
      const target = stateLeafPath(stateDir, directoryFd, `evidence-${ref}.json`);
      const tmp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
      let fd: number | undefined;
      try {
        fd = openSync(tmp, "wx", 0o600);
        writeFileSync(fd, raw);
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(tmp, target);
      } finally {
        if (fd !== undefined) closeSync(fd);
        try { unlinkSync(tmp); } catch { /* Already renamed. */ }
      }
      entry.jobEvidenceRef = ref;
      delete entry.jobEvidence;
    }
    fsyncSync(directoryFd);
  } finally {
    closeSync(directoryFd);
  }
}

/** A wallet can fence the first claim write and publish completion only after fsync. */
type BeforeWorkerSave = (agent: string, next: WorkerState) => () => void;
const observers = new Map<string, BeforeWorkerSave>();

export function observeWorkerSaves(root: string, before: BeforeWorkerSave): () => void {
  if (observers.has(root)) throw new Error("Worker journals are already observed.");
  observers.set(root, before);
  return () => { observers.delete(root); };
}

/** Persist validated state atomically and durably. */
export function saveState(stateDir: string, state: WorkerState): void {
  const validated = currentState(state);
  archiveJobEvidence(stateDir, validated);
  pruneSettledSubmissions(validated);
  pruneFailedJobs(validated);
  // The root fields for given-up jobs stay off the file at their defaults.
  // That does not make the file readable by an older worker: its reader
  // refuses any field it does not know, and most records now carry a job's
  // name or listing, or a failed attempt's details.
  const { failedJobs, consecutiveFailures, pause, ...always } = validated;
  const onDisk = {
    ...always,
    ...(failedJobs.length > 0 ? { failedJobs } : {}),
    ...(consecutiveFailures > 0 ? { consecutiveFailures } : {}),
    ...(pause !== null ? { pause } : {}),
  };
  const serialized = `${JSON.stringify(onDisk, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_WORKER_STATE_BYTES) {
    throw new WorkerStateError(
      `worker state exceeds ${MAX_WORKER_STATE_BYTES} bytes`,
    );
  }
  const directoryFd = openPrivateStateDirectory(stateDir, {
    create: true,
    missingOk: false,
  });
  if (directoryFd === null)
    throw new WorkerStateError("worker state directory vanished");
  const target = stateLeafPath(stateDir, directoryFd, STATE_FILE);
  const nonce = randomBytes(8).toString("hex");
  const tmp = `${target}.${process.pid}.${nonce}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, serialized, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    const committed = observers.get(path.dirname(stateDir))?.(path.basename(stateDir), validated);
    renameSync(tmp, target);
    fsyncSync(directoryFd);
    committed?.();
  } catch (error) {
    if (fd !== null) closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      // The temp may already have been renamed or removed.
    }
    throw error;
  } finally {
    closeSync(directoryFd);
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type LockOwner = {
  pid: number;
  nonce: string;
  acquiredAt: string;
  bootId?: string;
  processStartTime?: string;
};

type ReaperOwner = LockOwner & {
  targetNonce: string;
};

type ProcessIdentity = {
  bootId: string;
  processStartTime: string;
};

/** In place of a boot ID where only the start of the process is known. Both fields are written or none, as older versions read them. */
const NO_BOOT_ID = "00000000-0000-0000-0000-000000000000";
/** `ps` gives whole seconds. */
const SAME_START_SECS = 2;

/**
 * When a process on a Mac started. The system keeps that moment as it was, also when somebody sets the clock, so another
 * process that got the same number after a restart of the computer has another one.
 */
function macProcessStart(pid: number): ProcessIdentity | null {
  try {
    const said = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { cwd: "/", encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" },
      timeout: 2_000, maxBuffer: 4_096, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const started = Date.parse(`${said} UTC`) / 1_000;
    return Number.isSafeInteger(started) && started > 0 ? { bootId: NO_BOOT_ID, processStartTime: String(started) } : null;
  } catch {
    return null;
  }
}

let ownStart: ProcessIdentity | null = null, startTries = 0;
/** This process. On a Mac another program has to be asked, so it is asked once, and three times at most when it does not answer. */
function ownIdentity(): ProcessIdentity | null {
  if (process.platform !== "darwin") return readProcessIdentity(process.pid);
  if (ownStart === null && startTries < 3) {
    startTries += 1;
    ownStart = macProcessStart(process.pid);
  }
  return ownStart;
}

/** A process, told apart from a later one with the same number; null is a safe fallback. */
export function readProcessIdentity(pid: number): ProcessIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "darwin") return macProcessStart(pid);
  if (process.platform !== "linux") return null;
  try {
    const bootId = readFileSync(
      "/proc/sys/kernel/random/boot_id",
      "utf8",
    ).trim();
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8").trim();
    const commEnd = stat.lastIndexOf(")");
    if (commEnd < 0) return null;
    // The suffix starts at field 3 (state); process start time is field 22.
    const fields = stat
      .slice(commEnd + 1)
      .trim()
      .split(/\s+/u);
    const processStartTime = fields[19];
    if (
      !/^[0-9a-f-]{16,64}$/iu.test(bootId) ||
      processStartTime === undefined ||
      !/^\d+$/u.test(processStartTime)
    ) {
      return null;
    }
    return { bootId, processStartTime };
  } catch {
    return null;
  }
}

function lockIdentity(owner: LockOwner): ProcessIdentity | null {
  if (owner.bootId === undefined || owner.processStartTime === undefined) {
    return null;
  }
  return { bootId: owner.bootId, processStartTime: owner.processStartTime };
}

function processStillOwnsLock(owner: LockOwner): boolean {
  if (!processIsAlive(owner.pid)) return false;
  const expected = lockIdentity(owner);
  if (expected === null) return true; // Legacy/platform fallback: conservative.
  // Not written on a Mac, so nothing here can be compared with it.
  if (process.platform === "darwin" && expected.bootId !== NO_BOOT_ID) return true;
  const observed = readProcessIdentity(owner.pid);
  if (observed === null) return true; // Never guess stale when identity is unavailable.
  if (process.platform === "darwin")
    return Math.abs(Number(observed.processStartTime) - Number(expected.processStartTime)) <= SAME_START_SECS;
  return (
    observed.bootId === expected.bootId &&
    observed.processStartTime === expected.processStartTime
  );
}

function parseOptionalProcessIdentity(
  parsed: Record<string, unknown>,
  label: string,
  sourcePath: string,
): Pick<LockOwner, "bootId" | "processStartTime"> {
  const hasBoot = "bootId" in parsed;
  const hasStart = "processStartTime" in parsed;
  if (hasBoot !== hasStart) {
    throw new WorkerStateError(
      `${label} ${sourcePath} has incomplete process identity; refusing to remove it`,
    );
  }
  if (!hasBoot) return {};
  if (
    typeof parsed.bootId !== "string" ||
    !/^[0-9a-f-]{16,64}$/iu.test(parsed.bootId) ||
    typeof parsed.processStartTime !== "string" ||
    !/^\d+$/u.test(parsed.processStartTime)
  ) {
    throw new WorkerStateError(
      `${label} ${sourcePath} has invalid process identity; refusing to remove it`,
    );
  }
  return {
    bootId: parsed.bootId,
    processStartTime: parsed.processStartTime,
  };
}

function readLockOwner(lockPath: string): LockOwner {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(lockPath, "utf8"));
  } catch (error) {
    throw new WorkerStateError(
      `worker state lock ${lockPath} is unreadable; refusing to remove it (${(error as Error).message})`,
    );
  }
  const parsed = record(value, "worker state lock");
  exactKeys(
    parsed,
    "worker state lock",
    ["pid", "nonce", "acquiredAt"],
    ["bootId", "processStartTime"],
  );
  if (
    !Number.isInteger(parsed.pid) ||
    (parsed.pid as number) <= 0 ||
    (parsed.pid as number) > 2_147_483_647
  ) {
    throw new WorkerStateError(
      `worker state lock ${lockPath} has an invalid pid; refusing to remove it`,
    );
  }
  if (
    typeof parsed.nonce !== "string" ||
    !/^[0-9a-f]{32}$/u.test(parsed.nonce)
  ) {
    throw new WorkerStateError(
      `worker state lock ${lockPath} has an invalid nonce; refusing to remove it`,
    );
  }
  let acquiredAt: string;
  try {
    acquiredAt = iso(parsed.acquiredAt, "worker state lock.acquiredAt");
  } catch (error) {
    throw new WorkerStateError(
      `worker state lock ${lockPath} has an invalid timestamp; refusing to remove it (${(error as Error).message})`,
    );
  }
  return {
    pid: parsed.pid as number,
    nonce: parsed.nonce,
    acquiredAt,
    ...parseOptionalProcessIdentity(parsed, "worker state lock", lockPath),
  };
}

function readReaperOwner(reaperPath: string): ReaperOwner {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(reaperPath, "utf8"));
  } catch (error) {
    throw new WorkerStateError(
      `worker state reaper ${reaperPath} is unreadable; refusing to remove it (${(error as Error).message})`,
    );
  }
  const parsed = record(value, "worker state reaper");
  const legacyHardLink = !("targetNonce" in parsed);
  exactKeys(
    parsed,
    "worker state reaper",
    legacyHardLink
      ? ["pid", "nonce", "acquiredAt"]
      : ["pid", "nonce", "targetNonce", "acquiredAt"],
    ["bootId", "processStartTime"],
  );
  if (
    !Number.isInteger(parsed.pid) ||
    (parsed.pid as number) <= 0 ||
    (parsed.pid as number) > 2_147_483_647
  ) {
    throw new WorkerStateError(
      `worker state reaper ${reaperPath} has an invalid pid; refusing to remove it`,
    );
  }
  for (const key of legacyHardLink
    ? (["nonce"] as const)
    : (["nonce", "targetNonce"] as const)) {
    if (
      typeof parsed[key] !== "string" ||
      !/^[0-9a-f]{32}$/u.test(parsed[key] as string)
    ) {
      throw new WorkerStateError(
        `worker state reaper ${reaperPath} has an invalid ${key}; refusing to remove it`,
      );
    }
  }
  let acquiredAt: string;
  try {
    acquiredAt = iso(parsed.acquiredAt, "worker state reaper.acquiredAt");
  } catch (error) {
    throw new WorkerStateError(
      `worker state reaper ${reaperPath} has an invalid timestamp; refusing to remove it (${(error as Error).message})`,
    );
  }
  return {
    pid: parsed.pid as number,
    nonce: parsed.nonce as string,
    // The first implementation used a hard link to the stale lock as its
    // marker. Accept that exact complete shape as an orphan-compatible legacy
    // marker so an upgrade can recover rather than require manual deletion.
    targetNonce: legacyHardLink
      ? (parsed.nonce as string)
      : (parsed.targetNonce as string),
    acquiredAt,
    ...parseOptionalProcessIdentity(parsed, "worker state reaper", reaperPath),
  };
}

function sameFile(left: string, right: string): boolean {
  const leftStat = statSync(left);
  const rightStat = statSync(right);
  return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
}

/**
 * Publish ownership of one exact stale-lock generation. A complete JSON inode
 * is linked into place atomically, just like the primary lock. If an earlier
 * reaper crashed, its dead PID makes the marker reclaimable on the next run.
 */
function acquireReaperMarker(
  stateDir: string,
  reaperPath: string,
  targetNonce: string,
  contenderNonce: string,
  attempt: number,
): { acquired: boolean; nonce: string } {
  const reaperNonce = randomBytes(16).toString("hex");
  const identity = ownIdentity();
  const publicationPath = `${reaperPath}.${process.pid}.${contenderNonce}.${attempt}.tmp`;
  const body = `${JSON.stringify({
    pid: process.pid,
    nonce: reaperNonce,
    targetNonce,
    acquiredAt: new Date().toISOString(),
    ...(identity ?? {}),
  })}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(publicationPath, "wx", 0o600);
    writeFileSync(fd, body, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try {
      linkSync(publicationPath, reaperPath);
      try {
        fsyncDirectory(stateDir);
      } catch (error) {
        releaseReaperMarker(reaperPath, reaperNonce);
        throw error;
      }
      return { acquired: true, nonce: reaperNonce };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    // Snapshot the marker before inspecting it. A live reaper wins; a dead
    // marker is an interrupted recovery operation and may be removed safely.
    const observationPath = `${reaperPath}.observe.${process.pid}.${contenderNonce}.${attempt}`;
    try {
      linkSync(reaperPath, observationPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { acquired: false, nonce: reaperNonce };
      }
      throw error;
    }
    try {
      const incumbent = readReaperOwner(observationPath);
      if (incumbent.targetNonce !== targetNonce) {
        throw new WorkerStateError(
          `worker state reaper ${reaperPath} targets a different lock generation`,
        );
      }
      if (processStillOwnsLock(incumbent)) {
        throw new WorkerStateError(
          `worker state lock ${path.join(stateDir, LOCK_FILE)} is being reclaimed by another process`,
        );
      }
      if (sameFile(reaperPath, observationPath)) {
        unlinkSync(reaperPath);
        fsyncDirectory(stateDir);
      }
      return { acquired: false, nonce: reaperNonce };
    } finally {
      try {
        unlinkSync(observationPath);
      } catch {
        // Another cleanup path may already have removed the observation.
      }
    }
  } finally {
    if (fd !== null) closeSync(fd);
    try {
      unlinkSync(publicationPath);
    } catch {
      // The publication temp may already have been removed.
    }
  }
}

function releaseReaperMarker(reaperPath: string, nonce: string): void {
  try {
    const current = readReaperOwner(reaperPath);
    if (current.nonce === nonce) unlinkSync(reaperPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Acquire the exclusive active runtime lock for a state directory. Stale locks
 * left by dead processes are reclaimed; a live owner fails closed.
 */
export function acquireStateLock(stateDir: string): () => void {
  ensurePrivateStateDir(stateDir);
  const lockPath = path.join(stateDir, LOCK_FILE);
  const nonce = randomBytes(16).toString("hex");
  const identity = ownIdentity();
  const body = `${JSON.stringify({
    pid: process.pid,
    nonce,
    acquiredAt: new Date().toISOString(),
    ...(identity ?? {}),
  })}\n`;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const publicationPath = `${lockPath}.${process.pid}.${nonce}.${attempt}.tmp`;
    let fd: number | null = null;
    let published = false;
    try {
      // Fully write+fsync a private inode before atomically publishing it at
      // LOCK_FILE. A contender can therefore never observe the zero-byte or
      // partially-written lock that open("wx") + write exposed.
      fd = openSync(publicationPath, "wx", 0o600);
      writeFileSync(fd, body, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      linkSync(publicationPath, lockPath);
      published = true;
      unlinkSync(publicationPath);
      fsyncDirectory(stateDir);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const current = readLockOwner(lockPath);
          if (current.nonce !== nonce) return;
          unlinkSync(lockPath);
          fsyncDirectory(stateDir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      };
    } catch (error) {
      if (fd !== null) closeSync(fd);
      if (published) {
        try {
          const current = readLockOwner(lockPath);
          if (current.nonce === nonce) unlinkSync(lockPath);
        } catch {
          // Preserve the original publication/fsync error. A surviving lock
          // fails closed on the next startup rather than being guessed stale.
        }
      }
      try {
        unlinkSync(publicationPath);
      } catch {
        // It may already have been linked and removed on the success path.
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;

      // Snapshot the published inode with another hard link. Parsing this
      // immutable observation cannot race a release/replacement at lockPath.
      const observationPath = `${lockPath}.observe.${process.pid}.${nonce}.${attempt}`;
      try {
        linkSync(lockPath, observationPath);
      } catch (observeError) {
        if ((observeError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw observeError;
      }
      let existing: LockOwner;
      try {
        existing = readLockOwner(observationPath);
      } catch (readError) {
        unlinkSync(observationPath);
        throw readError;
      }
      if (processStillOwnsLock(existing)) {
        unlinkSync(observationPath);
        throw new WorkerStateError(
          `worker state directory ${stateDir} is already active in another process`,
        );
      }

      // Serialize reclamation of this exact stale generation. The complete
      // owner marker carries the reaper PID, so a crash at any point below is
      // recoverable instead of leaving an immortal `.reap.*` hard link.
      const reaperPath = `${lockPath}.reap.${existing.nonce}`;
      let reaper: { acquired: boolean; nonce: string };
      try {
        reaper = acquireReaperMarker(
          stateDir,
          reaperPath,
          existing.nonce,
          nonce,
          attempt,
        );
      } catch (reaperError) {
        unlinkSync(observationPath);
        throw reaperError;
      }
      if (!reaper.acquired) {
        unlinkSync(observationPath);
        continue;
      }
      try {
        if (sameFile(lockPath, observationPath)) unlinkSync(lockPath);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") {
          releaseReaperMarker(reaperPath, reaper.nonce);
          unlinkSync(observationPath);
          throw unlinkError;
        }
      }
      releaseReaperMarker(reaperPath, reaper.nonce);
      unlinkSync(observationPath);
      fsyncDirectory(stateDir);
      // Retry with a newly written publication inode. Another contender may
      // win the empty-name race; the next iteration will then fail closed on
      // its live owner rather than assuming ownership.
      continue;
    } finally {
      try {
        unlinkSync(publicationPath);
      } catch {
        // Publication temp is absent on success and most error paths.
      }
    }
  }
  throw new WorkerStateError(`could not acquire worker state lock ${lockPath}`);
}
