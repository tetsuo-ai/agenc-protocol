import { createHash } from "node:crypto";
import type { Address } from "@solana/kit";
import { TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import type { WorkerContext } from "./runtime.js";
import { loadState, saveState } from "./state.js";
import { readTaskAccount } from "./upkeep.js";

/** Why an own delivery cannot be kept, in words the owner can read. */
export class OwnResultRefused extends Error {}

/** The reward of a job that can still take a delivery. Read before its room is stopped, so a network fault stops nothing. */
export async function openJobReward(ctx: WorkerContext, task: Address): Promise<string> {
  const read = await readTaskAccount(ctx, task);
  if (read.kind !== "task" || (read.task.status !== TaskStatus.InProgress && read.task.status !== TaskStatus.PendingValidation))
    throw new OwnResultRefused("This job has ended.");
  return read.task.rewardAmount.toString();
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
  saveState(stateDir, state);
  return { hash };
}
