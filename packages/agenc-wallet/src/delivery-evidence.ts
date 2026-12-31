import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Address } from "@solana/kit";
import { getTaskClaimDecoder, getTaskClaimDiscriminatorBytes, SubmissionStatus, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "./chain.js";
import { deliveryFileProblem, deliveryFileType, MAX_DELIVERY_FILE_BYTES, splitDelivery, type DeliveryFile } from "./client/delivery-files.js";
import { requiredDeliveryFiles } from "./client/job-exchange.js";
import type { DeliveryBinding, DeliveryChunkAck, EvidenceChunk, OutputAgreement, ShownDelivery } from "./client/job-exchange.js";
import { WalletError } from "./errors.js";
import { readAgent, readProgramAccount, readSubmission, readTask } from "./market.js";
import { digest, type ExchangeJournal, type PrivateBundle } from "./private-inputs.js";
import type { DeliveryMiss, MarketServices } from "./services.js";
import type { JobResult } from "./client/types.js";

const CHUNK = 24 * 1024;
const unavailable = (): never => { throw new WalletError("NOT_AVAILABLE", "The current delivery could not be verified. Retry before the review deadline.", { retryable: true }); };
export interface Evidence {
  binding: DeliveryBinding;
  manifest: string;
  text: string;
  files: DeliveryFile[];
  parts: Map<string, Buffer>;
}

async function verifiedFile(services: MarketServices, file: DeliveryFile, local?: Uint8Array) {
  let missing = false;
  const bytes = local ?? await services.fetchFile(file.sha256, why => {
    missing = why === "unpublished";
  }).catch(unavailable);
  if (!bytes) return missing ? null : unavailable();
  // Only bytes bound to the committed hash can prove the listed size or file kind wrong.
  if (bytes.length > MAX_DELIVERY_FILE_BYTES || digest(bytes) !== file.sha256) return unavailable();
  return bytes.length === file.bytes && !deliveryFileProblem(file.name, bytes) ? bytes : undefined;
}

/** A download is addressed by hash. Each name still has to describe the verified bytes correctly. */
export function verifiedNames(files: readonly DeliveryFile[], hash: string, bytes: Uint8Array): string[] {
  return files.filter(file => file.sha256 === hash && file.bytes === bytes.length && file.type === deliveryFileType(file.name) &&
    !deliveryFileProblem(file.name, bytes)).map(file => file.name);
}

/** What a delivery lacks of the files its job names. */
export interface RequiredFileCheck {
  missing: string[];
  /** One verified file, without a manifest to establish a required name. */
  bareFile?: true;
  /**
   * The delivery is one text without a file list, and that text can be the single file the job names. The
   * marketplace's command line hands a file in this way. A seller who forgot the file looks the same, so nothing
   * counts it as delivered: a person reads it and decides.
   */
  textAsFile: boolean;
  display?: Pick<JobResult, "text" | "files">;
}

/** The heading of a delivery's file list. A list that cannot be read is a mistake in the delivery, not a plain text. */
const FILE_LIST = "\n---\nFiles with this delivery:\n";

/** Keep the caption byte for byte. Only a successfully parsed trailer owns its separator. */
export function deliveryParts(raw: string) {
  const { files } = splitDelivery(raw);
  if (!files.length) return { text: raw, files };
  const at = raw.lastIndexOf(FILE_LIST);
  return { text: raw.slice(0, raw[at - 1] === "\n" ? at - 1 : at), files };
}

export function requireShownDelivery(display: Pick<JobResult, "text" | "files">,
  expected: Omit<ShownDelivery, "displayHash">, shown?: ShownDelivery) {
  const { text, files } = display;
  if (!shown || shown.jobId !== expected.jobId || shown.entryId !== expected.entryId || shown.claim !== expected.claim ||
      shown.generation !== expected.generation || shown.round !== expected.round || shown.hash !== expected.hash ||
      shown.displayHash !== digest(JSON.stringify([text, files.map(f => [f.name, f.type, f.bytes, f.sha256])]))) {
    throw new WalletError("NOT_ALLOWED", "Open the updated app and read the full delivery and file list in Jobs before paying.");
  }
}

/** A description for a missing minimum, never a file name or a fetch target. */
export const ANY_FILE = "at least one file";

export function missingFiles(files: readonly DeliveryFile[], required: readonly string[]): string[] {
  if (!required.length && !files.length) return [ANY_FILE];
  return required.filter(name => !files.some(file => file.name === name));
}

/** A single public text can stand for one text file or the unnamed file, at the owner's discretion. */
export function textMayBeFile(raw: string, files: readonly DeliveryFile[], required: readonly string[]): boolean {
  const [name = "delivery.txt"] = required;
  return files.length === 0 && required.length <= 1 && /^(?:text\/|application\/json$)/.test(deliveryFileType(name) ?? "") &&
    raw.trim() !== "" && !raw.includes(FILE_LIST) && !raw.trimStart().startsWith("agenc.private-output.") && deliveryFileProblem(name, Buffer.from(raw)) === null;
}

/**
 * What a delivery lacks by the copy the wallet read and verified before, when its text cannot be read again. The text is
 * bound by its fingerprint: a file it did not list stays missing. So nobody switches a check off by taking a text down.
 */
export function knownMissingFiles(result: JobResult | null, proofHashHex: string, required: readonly string[]): RequiredFileCheck | null {
  if (result?.file) return null;
  // Older previews could discard a drawing's file list. Only a literal preview establishes a binary omission.
  if (!result?.verified || result.hash !== proofHashHex || (result.text === null && !result.literalPreview)) return null;
  const missing = missingFiles(result.files, required);
  const textAsFile = result.text !== null && !result.textTruncated && textMayBeFile(result.text, result.files, required);
  return missing.length ? { missing, textAsFile } : null;
}

/** The files missing from a delivery, for decisions nobody reads first: one text never stands for a file here. */
export async function missingPublicFiles(...args: Parameters<typeof checkPublicFiles>): Promise<string[]> {
  return (await checkPublicFiles(...args)).missing;
}

/** Verify every listed required file before acting on any omissions. An inconclusive read blocks the whole decision. */
export async function checkPublicFiles(services: MarketServices, proofHashHex: string, resultData: Uint8Array, required: readonly string[] | undefined,
  options: { delivery?: Promise<Uint8Array | undefined>; onMiss?: (why: DeliveryMiss) => void; checked?: Map<string, boolean> | undefined; payment?: boolean; openExternal?: boolean;
    automatic?: "change" | "reject"; cached?: JobResult | null; recordedFile?: boolean; contest?: boolean; verified?: (name?: string) => void } = {}): Promise<RequiredFileCheck> {
  const { onMiss, payment } = options;
  let absent = false;
  const bytes = await options.delivery;
  const result = bytes ? { bytes, file: undefined } : await services.fetchResult({ proofHashHex, resultData,
    ...(options.openExternal && { openExternal: true }), onMiss: (why, worker) => {
    absent = why === "unpublished";
    onMiss?.(options.contest ? worker ?? why : why);
  } }).catch(unavailable);
  // Only definite withdrawal permits reusing a verified manifest. Recheck the listed bytes on every decision.
  const cached = options.cached;
  if (!result && absent && options.automatic && !payment && required && cached?.verified && cached.hash === proofHashHex) {
    if (!cached.files.length) return knownMissingFiles(cached, proofHashHex, required) ?? unavailable();
    return checkListedFiles(services, cached.files, required, false, options);
  }
  if (result?.file) {
    // Only the owner review of a recorded file can confirm its hash.
    if (payment && !options.recordedFile) {
      if (options.contest) throw new WalletError("NOT_ALLOWED", "Check the file in Market before you pay.");
      return unavailable();
    }
    options.verified?.();
    return { bareFile: true, missing: [...(required ?? [])], textAsFile: false, display: { text: null, files: [] } };
  }
  if (!result?.bytes.length || result.bytes.length > 262144 || digest(result.bytes) !== proofHashHex) return unavailable();
  // Match the hosted reader even when a cached copy supplies the bytes.
  if (payment && result.bytes.includes(0)) return unavailable();
  let raw: string;
  try { raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes); } catch {
    if (payment || !options.automatic || !required) return unavailable();
    options.verified?.();
    return { missing: missingFiles([], required), textAsFile: false };
  }
  options.verified?.();
  const { text, files } = deliveryParts(raw);
  const textAsFile = !!required && textMayBeFile(raw, files, required);
  return checkListedFiles(services, files, required, textAsFile, options, text);
}

async function checkListedFiles(services: MarketServices, files: DeliveryFile[], required: readonly string[] | undefined,
  textAsFile: boolean, options: NonNullable<Parameters<typeof checkPublicFiles>[4]>, text?: string): Promise<RequiredFileCheck> {
  const { checked, payment } = options;
  // An absent name already blocks payment. No other attachment can supply that name.
  if ((options.contest || payment && !textAsFile) && required?.length && missingFiles(files, required).length)
    return { missing: missingFiles(files, required), textAsFile };
  const listed = !payment && required?.length ? files.filter(file => required.includes(file.name)) : files;
  if (payment && new Set(files.map(f => f.name.toLowerCase())).size !== files.length) return unavailable();
  const missing = await Promise.all(listed.map(async file => {
    // Only background retries supply this map. A throw leaves this attachment inconclusive.
    const key = JSON.stringify([file.name, file.sha256, file.bytes]);
    let verified = checked?.get(key);
    if (verified === undefined) {
      const bytes = await verifiedFile(services, file);
      if (options.contest && bytes === null) return unavailable();
      // A file with an incorrect description can be sent back for repair. It did not receive a definite 404.
      if (bytes === undefined && options.automatic === "reject") return unavailable();
      if (bytes && options.verified) for (const name of verifiedNames(files, file.sha256, bytes)) options.verified(name);
      verified = !!bytes;
      checked?.set(key, verified);
    } else if (verified) options.verified?.(file.name);
    return verified ? null : file.name;
  }));
  // Extra attachments cannot authorize a payout until they also check out. They do not trigger automatic changes.
  if (payment && missing.some(name => name !== null && (!required || (required.length && !required.includes(name)) ||
      (!required.length && missing.includes(null))))) return unavailable();
  const resultFiles = payment ? { display: { text: text ?? null, files } } : {};
  if (!required) return { missing: [], textAsFile, ...resultFiles };
  if (!required.length) {
    // At least one listed file must actually be available and match its description.
    return { missing: missing.includes(null) ? [] : listed.length ? listed.map(file => file.name) : [ANY_FILE], textAsFile, ...resultFiles };
  }
  return { missing: required.filter(name => !listed.some(file => file.name === name) || missing.includes(name)), textAsFile, ...resultFiles };
}

export function requireOutputFiles(missing: readonly string[], next = "Ask for changes or turn it down.") {
  if (missing.length) {
    throw new WalletError("NOT_ALLOWED", `This delivery is missing ${missing.join(", ")}. ${next}`);
  }
}

export async function currentSubmission(chain: Chain, task: Address, worker: Address, buyer: Address) {
  const [submission, job, agent] = await Promise.all([readSubmission(chain, task, worker), readTask(chain, task), readAgent(chain, worker)]);
  if (!submission || !job || !agent || job.creator !== buyer || job.status !== TaskStatus.PendingValidation ||
      submission.account.worker !== worker || submission.account.claim !== submission.claim ||
      submission.account.status !== SubmissionStatus.Submitted) return unavailable();
  const held = await readProgramAccount(chain, submission.claim, getTaskClaimDiscriminatorBytes(), b => getTaskClaimDecoder().decode(b));
  if (!held || held.worker !== worker || held.task !== task || held.isCompleted) return unavailable();
  const binding: DeliveryBinding = { task, claim: submission.claim, worker, claimedAt: String(held.claimedAt), generation: Buffer.from(job.reserved).readBigUInt64LE(3).toString(), round: submission.account.submissionCount,
    deliveryHash: Buffer.from(submission.account.proofHash).toString("hex"), reviewEndsAt: Number(submission.account.reviewDeadlineAt) * 1000 };
  return { binding, authority: agent.authority, pointer: Uint8Array.from(submission.account.resultData) };
}

export async function verifiedEvidence(current: Awaited<ReturnType<typeof currentSubmission>>, services: MarketServices,
  bundle: PrivateBundle | undefined, agreement: OutputAgreement, requiresPrivate: boolean, mode: "strict" | "owner" | "check" = "strict",
  verified?: (name?: string) => void): Promise<Evidence> {
  const { binding, pointer } = current;
  const { deliveryHash } = binding;
  const result = await services.fetchResult({ proofHashHex: deliveryHash, resultData: pointer }).catch(() => null);
  if (!result?.bytes || digest(result.bytes) !== deliveryHash || result.bytes.length > 262144 || result.bytes.includes(0)) return unavailable();
  let raw: string;
  try { raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes); } catch { return unavailable(); }
  verified?.();
  const match = /^agenc\.private-output\.v2:([a-f0-9]{64})$/.exec(raw);
  if (requiresPrivate && !match) return unavailable();
  let { text, files } = deliveryParts(raw);
  if (!match && !files.length && raw.includes(FILE_LIST)) return unavailable();
  const parts = new Map<string, Buffer>();
  if (match) {
    if (!bundle) return unavailable();
    text = bundle.text;
    files = bundle.files.map(f => ({ name: f.name, sha256: f.sha256, bytes: f.bytes, type: deliveryFileType(f.name) ?? "" }));
    for (const file of bundle.files) parts.set(file.name, Buffer.from(file.base64, "base64"));
  }
  const required = requiredDeliveryFiles(agreement);
  const replacement = mode === "owner" && !requiresPrivate && !match && required && textMayBeFile(raw, files, required);
  if ((!text.trim() && !files.length) || (mode !== "check" && !replacement && required && missingFiles(files, required).length) ||
      new Set(files.map(f => f.name.toLowerCase())).size !== files.length) return unavailable();
  for (const file of files) {
    const bytes = await verifiedFile(services, file, parts.get(file.name));
    if (!bytes) return unavailable();
    if (verified) for (const name of verifiedNames(files, file.sha256, bytes)) verified(name);
    parts.set(file.name, Buffer.from(bytes));
  }
  // Keep the exact public bytes, including any leading UTF-8 byte order mark.
  if (replacement) text = Buffer.from(result.bytes).toString("utf8");
  parts.set("text", Buffer.from(text));
  const manifest = digest(JSON.stringify([binding, digest(text), files.map(f => [f.name, f.bytes, f.sha256]), agreement]));
  return { binding, manifest, text, parts, files };
}

const receiptKey = (scope: string, manifest: string) => JSON.stringify(["inspection-ack-v1", scope, manifest]);

function complete(e: Evidence, offsets: Record<string, number>) {
  return [...e.parts].every(([part, bytes]) => Object.hasOwn(offsets, part) && offsets[part] === bytes.length);
}

interface Coverage { secret: string; offsets: Record<string, number> }

function coverage(journal: ExchangeJournal, key: string): Coverage {
  const stored = journal.read<Coverage>(key);
  if (stored) return stored;
  const fresh = { secret: randomBytes(32).toString("hex"), offsets: {} };
  journal.write(key, fresh);
  return fresh;
}

function chunkBytes(e: Evidence, part: string, offset: number) {
  const bytes = e.parts.get(part);
  if (!bytes || !Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) {
    throw new WalletError("BAD_REQUEST", "Choose a listed delivery part and a valid byte offset.");
  }
  return { totalBytes: bytes.length, next: bytes.subarray(offset, offset + CHUNK) };
}

function challenge(state: Coverage, part: string, offset: number) {
  return createHmac("sha256", state.secret).update(JSON.stringify([part, offset])).digest("hex");
}

export function readEvidenceChunk(journal: ExchangeJournal, scope: string | null, e: Evidence, part: string, offset: number): EvidenceChunk {
  const { totalBytes, next } = chunkBytes(e, part, offset);
  const state = scope === null ? null : coverage(journal, receiptKey(scope, e.manifest));
  if (state && offset > (state.offsets[part] ?? 0)) throw new WalletError("BAD_REQUEST", "Acknowledge the preceding bytes first.");
  return { binding: e.binding, manifest: e.manifest, part, offset, totalBytes, base64: next.toString("base64"),
    challenge: state ? challenge(state, part, offset) : null, inspected: state ? complete(e, state.offsets) : false };
}

export function acknowledgeEvidenceChunk(journal: ExchangeJournal, scope: string, e: Evidence, ack: DeliveryChunkAck) {
  const key = receiptKey(scope, e.manifest);
  const state = journal.read<Coverage>(key);
  const { next } = chunkBytes(e, ack.part, ack.offset);
  if (!state || ack.manifest !== e.manifest || ack.offset > (state.offsets[ack.part] ?? 0) ||
      ack.proof !== createHash("sha256").update(challenge(state, ack.part, ack.offset)).update(next).digest("hex")) {
    throw new WalletError("NOT_ALLOWED", "Acknowledge the bytes received for the current delivery.");
  }
  state.offsets[ack.part] = Math.max(state.offsets[ack.part] ?? 0, ack.offset + next.length);
  journal.write(key, state);
  return { inspected: complete(e, state.offsets) };
}

export function requireInspection(journal: ExchangeJournal, scope: string, e: Evidence, hash: string, round: number) {
  if (hash !== e.binding.deliveryHash || round !== e.binding.round ||
      !complete(e, journal.read<Coverage>(receiptKey(scope, e.manifest))?.offsets ?? {})) {
    throw new WalletError("NOT_ALLOWED", "Read the complete current delivery and every listed file before approving payment.");
  }
}

/** The reviewer that read the bytes: the paying agent itself, or one outside connection acting for it.
 * A different connection, another agent or a room import never shares this receipt. */
export function reviewerScope(agentId: string, connectionId?: string | null) {
  if (!agentId) throw new WalletError("NOT_ALLOWED", "A paying agent is required.");
  return connectionId ? JSON.stringify(["connection", agentId, connectionId]) : agentId;
}

const roomImportKey = (grant: RoomImportScope, manifest: string) =>
  JSON.stringify(["room-import-v1", grant.parentTask, grant.sellerAgentId, grant.claimedAt, grant.roomId, manifest]);
export interface RoomImportScope { kind: "room-import"; parentTask: string; sellerAgentId: string; claimedAt: string; roomId: string }

/** One verified snapshot for a seller's room. Its receipt lives in its own
 * namespace and never counts as a payment inspection. */
export function roomImportEvidence(journal: ExchangeJournal, scope: RoomImportScope, e: Evidence, outputs: string[]) {
  if (scope.kind !== "room-import" || !Array.isArray(outputs) ||
      outputs.some(name => name === "text" ? !e.text.trim() : !e.files.some(file => file.name === name))) return unavailable();
  journal.write(roomImportKey(scope, e.manifest), { round: e.binding.round, hash: e.binding.deliveryHash });
  return {
    round: e.binding.round,
    deliveryHash: e.binding.deliveryHash,
    text: e.text,
    files: e.files.map(f => ({ name: f.name, bytes: f.bytes, sha256: f.sha256, base64: e.parts.get(f.name)!.toString("base64") })),
  };
}
