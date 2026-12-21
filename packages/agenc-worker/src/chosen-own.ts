import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { syncDir } from "./claim-admission.js";
import { parseJobBrief } from "./job-brief.js";
import { fetchAndVerifyJobSpec } from "./job-spec.js";
import { needsPrivateRoom } from "./room-work.js";
import type { WorkerContext } from "./runtime.js";
import { loadState, readJobEvidence, saveState, type OpenClaim } from "./state.js";
import { readTaskAccount } from "./upkeep.js";

/** Why an own delivery cannot be kept, in words the owner can read. */
export class OwnResultRefused extends Error {}

/** What a delivery the owner writes must fit: the reward, and the job's checks as its buyer fixed them on the network. */
export interface OwnResultTerms { request: string; rewardAmount: string; acceptance: string[] }

/**
 * Read before the job's room is stopped, so a network fault stops nothing. The job text comes from the network, as the
 * room reads it: a room that never started kept none. What a room did keep stands in when the text's host is down.
 */
export async function ownResultTerms(ctx: WorkerContext, task: Address): Promise<OwnResultTerms> {
  const read = await readTaskAccount(ctx, task);
  if (read.kind !== "task" || (read.task.status !== TaskStatus.InProgress && read.task.status !== TaskStatus.PendingValidation))
    throw new OwnResultRefused("This job has ended.");
  const rewardAmount = read.task.rewardAmount.toString();
  let spec: Record<string, unknown>;
  try {
    const verified = await fetchAndVerifyJobSpec({ task, readAccount: ctx.readAccount,
      ...(ctx.fetchUri && { fetchUri: ctx.fetchUri }), ...(ctx.resolveAgencUri && { resolveAgencUri: ctx.resolveAgencUri }) });
    spec = JSON.parse(new TextDecoder().decode(verified.content)) as Record<string, unknown>;
  } catch (error) {
    const held = loadState(ctx.stateDir).openClaim;
    const kept = held?.task === task ? readJobEvidence(ctx.stateDir, held) : undefined;
    if (!kept) throw error;
    return { rewardAmount, request: kept.request, acceptance: kept.acceptance };
  }
  if (needsPrivateRoom(spec)) throw new OwnResultRefused("This job has private files. Only its job room can deliver it.");
  const {request, acceptance} = parseJobBrief(spec);
  return { rewardAmount, request, acceptance };
}

/** Only the room may put bytes in the journal. Earlier readers see a stopped, claimed job for a personal save. */
const OWN_RESULT = "own-result.json"; // Previous text, including saves made before drafts were separated.
const SAVED = "saved-result.json";
const PROPOSAL = "proposed-result.json";
const ROOM = "room-result.json";
const TAKE = "take-card.json";
const hashOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function binding(claim: OpenClaim) {
  return { task: claim.task, claimedAt: claim.claimedAt, revision: claim.revisionSubmissionCount,
    signature: claim.claimTransactionSignature };
}

function matches(record: Record<string, unknown>, claim: OpenClaim) {
  return claim.chosen === true && Object.entries(binding(claim)).every(([key, value]) => record[key] === value);
}

function stage(file: string, value: unknown) {
  const temp = file + ".tmp";
  rmSync(temp, { force: true });
  writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
  return temp;
}

/** Older journals have strict keys. Keep the link to the signed Take beside the journal. */
export function recordTakeCard(dir: string, claim: OpenClaim, id: string): void {
  const file = join(dir, TAKE);
  try { renameSync(stage(file, { ...binding(claim), id }), file); syncDir(dir); }
  catch { /* Without a link the room cannot inherit a chat. */ }
}

export function takeCard(dir: string, claim: OpenClaim): string | undefined {
  if (!claim.claimTransactionSignature) return;
  try {
    const record = JSON.parse(readFileSync(join(dir, TAKE), "utf8"));
    if (matches(record, claim) && typeof record.id === "string" && record.id.startsWith("work_")) return record.id;
  } catch { /* Older claim, or no readable Take card. */ }
}

/** Never infer authorship from the absence of a personal marker, including on upgrade. */
export function recordRoomResult(dir: string, claim: OpenClaim): void {
  if (!claim.chosen || !claim.execution) return;
  const file = join(dir, ROOM);
  try {
    renameSync(stage(file, { ...binding(claim), worker: loadState(dir).agentIdHex,
      hash: claim.execution.resultHashHex, executedAt: claim.execution.executedAt }), file);
    syncDir(dir);
  } catch { /* The owner can still inspect the result. Nobody else may read it. */ }
}

export function provedRoomResult(dir: string, claim: OpenClaim, hash: string): boolean {
  if (!claim.execution || claim.execution.resultHashHex !== hash) return false;
  try {
    const record = JSON.parse(readFileSync(join(dir, ROOM), "utf8"));
    return !!record.worker && record.worker === loadState(dir).agentIdHex && matches(record, claim) &&
      record.hash === hash && record.executedAt === claim.execution.executedAt;
  } catch { return false; }
}

function readSaved(file: string, claim: OpenClaim, proposal: boolean): OpenClaim["execution"] {
  try {
    const record = JSON.parse(readFileSync(file, "utf8"));
    const e = record.execution;
    if (!matches(record, claim) || record.proposal !== proposal || typeof e.resultBytesBase64 !== "string" ||
        typeof e.rewardAmount !== "string" || !/^\d+$/.test(e.rewardAmount) || typeof e.executedAt !== "string") return;
    const bytes = Buffer.from(e.resultBytesBase64, "base64");
    if (bytes.toString("base64") === e.resultBytesBase64 && hashOf(bytes) === e.resultHashHex) return e;
  } catch { /* Missing or incomplete. Do not select or upload it. */ }
}

/** A proposal is selected only for its own quote and that quote's confirmation. Never save this view to the journal. */
export function chosenResult(dir: string, claim: OpenClaim, proposal = false): OpenClaim["execution"] {
  if (!claim.chosen) return claim.execution;
  if (proposal) return readSaved(join(dir, PROPOSAL), claim, true);
  if (!claim.execution && claim.phase === "claimed" && claim.ownerDecision) return readSaved(join(dir, SAVED), claim, false);
  return claim.execution;
}

export function isOwnResult(dir: string, task: string, hash: string | undefined, claim = loadState(dir).openClaim): boolean {
  if (!hash || claim?.task !== task || !claim.chosen) return false;
  if (!claim.execution) return chosenResult(dir, claim)?.resultHashHex === hash;
  try {
    const own = JSON.parse(readFileSync(join(dir, OWN_RESULT), "utf8"));
    return own.task === task && own.resultHashHex === hash &&
      (!own.claimedAt || (own.claimedAt === claim.claimedAt && own.revision === claim.revisionSubmissionCount));
  } catch { return false; }
}

/** Called under the worker lock. Finish an interrupted first save only if the journal stopped the room. */
export function reconcileOwnResult(dir: string, claim: OpenClaim | null): void {
  const file = join(dir, OWN_RESULT);
  const saved = join(dir, SAVED);
  const proposal = join(dir, PROPOSAL);
  if (claim?.chosen && claim.phase === "claimed" && claim.ownerDecision) {
    if (readSaved(saved + ".tmp", claim, false)) renameSync(saved + ".tmp", saved);
  } else rmSync(saved, { force: true });
  rmSync(saved + ".tmp", { force: true });
  if (!claim?.chosen || !chosenResult(dir, claim, true)) rmSync(proposal, { force: true });
  rmSync(proposal + ".tmp", { force: true });
  const result = claim && chosenResult(dir, claim);
  if (!claim?.chosen || !result) {
    if (!claim?.chosen) for (const name of [OWN_RESULT, ROOM, TAKE]) {
      rmSync(join(dir, name), { force: true });
      rmSync(join(dir, name + ".tmp"), { force: true });
    }
    return;
  }
  try {
    const temp = JSON.parse(readFileSync(file + ".tmp", "utf8"));
    if (temp.task === claim.task && temp.claimedAt === claim.claimedAt && temp.revision === claim.revisionSubmissionCount &&
        temp.resultHashHex === result.resultHashHex) renameSync(file + ".tmp", file);
  } catch { /* No recovery copy. */ }
}

/** One previous text for the owner to edit. It is never a pending result or part of the room outbox. */
export function previousOwnText(dir: string, claim: OpenClaim): Buffer | undefined {
  const result = chosenResult(dir, claim);
  if (!claim.chosen || !result) return;
  try {
    const own = JSON.parse(readFileSync(join(dir, OWN_RESULT), "utf8"));
    if (own.task !== claim.task || own.claimedAt !== claim.claimedAt || own.revision !== claim.revisionSubmissionCount ||
        own.resultHashHex !== result.resultHashHex || typeof own.previous !== "string") return;
    const bytes = Buffer.from(own.previous, "base64");
    if (hashOf(bytes) === own.previousHash) return bytes;
  } catch { return; }
}

export function keepOwnResult(dir: string, task: Address, body: Buffer, rewardAmount: string,
  textOf?: (result: Buffer) => Buffer, proposal = false): { hash: string } {
  const state = loadState(dir);
  const marker = state.openClaim;
  if (!marker?.chosen || marker.task !== task) throw new OwnResultRefused("This agent does not hold this job.");
  if (marker.chosenAttempt || marker.releaseRequestedAt || (marker.phase !== "claimed" && marker.phase !== "executed"))
    throw new OwnResultRefused("A step of this job is still on its way. Try again in a minute.");
  const hash = hashOf(body);
  const execution = { resultBytesBase64: body.toString("base64"), resultHashHex: hash, rewardAmount, executedAt: new Date().toISOString() };
  const path = join(dir, proposal ? PROPOSAL : SAVED);
  const record = { ...binding(marker), execution, proposal };
  if (proposal) {
    renameSync(stage(path, record), path);
    syncDir(dir);
    return { hash };
  }
  const current = chosenResult(dir, marker);
  const previous = current?.resultHashHex === hash ? previousOwnText(dir, marker) :
    current && textOf?.(Buffer.from(current.resultBytesBase64, "base64"));
  const recovery = join(dir, OWN_RESULT);
  const temp = stage(recovery, { ...binding(marker), resultHashHex: hash,
    ...(previous && { previous: previous.toString("base64"), previousHash: hashOf(previous) }) });
  const draft = stage(path, record);
  const { execution: _room, failures: _failures, retryAt: _retry, lastFailure: _failure, ...kept } = marker;
  state.openClaim = { ...kept, phase: "claimed", ownerDecision: true };
  saveState(dir, state);
  renameSync(draft, path);
  renameSync(temp, recovery);
  rmSync(join(dir, PROPOSAL), { force: true });
  syncDir(dir);
  return { hash };
}
