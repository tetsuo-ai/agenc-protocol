import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { parseJobBrief } from "./job-brief.js";
import { fetchAndVerifyJobSpec } from "./job-spec.js";
import { needsPrivateRoom } from "./room-work.js";
import type { WorkerContext } from "./runtime.js";
import { loadState, readJobEvidence, saveState } from "./state.js";
import { readTaskAccount } from "./upkeep.js";

/** Why an own delivery cannot be kept, in words the owner can read. */
export class OwnResultRefused extends Error {}

/** What a delivery the owner writes must fit: the reward, and the job's checks as its buyer fixed them on the network. */
export interface OwnResultTerms { rewardAmount: string; acceptance: string[] }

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
    return { rewardAmount, acceptance: kept.acceptance };
  }
  if (needsPrivateRoom(spec)) throw new OwnResultRefused("This job has private files. Only its job room can deliver it.");
  return { rewardAmount, acceptance: parseJobBrief(spec).acceptance };
}

/** Beside the journal, not in it: a version before 0.1.37 refuses a journal with a field it does not know. */
const OWN_RESULT = "own-result.json";

/** Whether the owner wrote this kept result. It needs no room, so a room that changed since the take does not matter. */
export function isOwnResult(stateDir: string, task: string, resultHashHex: string | undefined): boolean {
  if (resultHashHex === undefined) return false;
  try {
    const own = JSON.parse(readFileSync(join(stateDir, OWN_RESULT), "utf8"));
    return own.task === task && own.resultHashHex === resultHashHex;
  } catch { return false; }
}

/**
 * Keep the owner's own delivery for a job they took, where the room's result is kept (0.1.37). A job room has no
 * internet, so a job that needs a pull request is done outside it. Nothing is sent here: Submit reads the kept result,
 * with its own quote, its checks and the owner's yes. Runs on the worker's serialized lane, like every step of the job.
 */
export function keepOwnResult(stateDir: string, task: Address, body: Buffer, rewardAmount: string): { hash: string } {
  const state = loadState(stateDir);
  const marker = state.openClaim;
  if (!marker?.chosen || marker.task !== task) throw new OwnResultRefused("This agent does not hold this job.");
  if (marker.chosenAttempt || marker.releaseRequestedAt || (marker.phase !== "claimed" && marker.phase !== "executed"))
    throw new OwnResultRefused("A step of this job is still on its way. Try again in a minute.");
  const hash = createHash("sha256").update(body).digest("hex");
  // What the room failed at no longer matters: the job has a result now.
  const { ownerDecision: _decision, failures: _failures, retryAt: _retry, lastFailure: _failure, ...kept } = marker;
  state.openClaim = { ...kept, phase: "executed", execution: {
    resultBytesBase64: body.toString("base64"), resultHashHex: hash, rewardAmount, executedAt: new Date().toISOString(),
  } };
  writeFileSync(join(stateDir, OWN_RESULT), JSON.stringify({ task, resultHashHex: hash }), { mode: 0o600, flush: true });
  saveState(stateDir, state);
  return { hash };
}
