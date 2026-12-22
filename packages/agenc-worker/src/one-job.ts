import { closeSync, fsyncSync, openSync } from "node:fs";
import { USDC_MINT } from "@tetsuo-ai/marketplace-sdk";
import { join } from "node:path";

/** An additional restriction supplied by the wallet at launch. Never a spending grant. */
type Selection = {
  worker: string;
  task: string;
  buyer: string;
  specHash: string;
  generation: string;
  expiresAt: number;
};
export type OneJob = Selection & (
  | { rewardLamports: string; rewardMint?: never; rewardUnits?: never; depositUnits?: never }
  | { rewardMint: string; rewardUnits: string; depositUnits: string; rewardLamports?: never }
);

export function matchesJob(limit: OneJob, facts: Omit<Selection, "expiresAt"> & { mint: string | null; amount: string }) {
  return Number.isSafeInteger(limit.expiresAt) && Date.now() < limit.expiresAt &&
    limit.worker === facts.worker && limit.task === facts.task && limit.buyer === facts.buyer &&
    limit.specHash === facts.specHash && limit.generation === facts.generation &&
    (facts.mint === null
      ? limit.rewardMint === undefined && limit.rewardLamports === facts.amount
      : facts.mint === USDC_MINT && limit.rewardMint === USDC_MINT && limit.rewardUnits === facts.amount);
}

// The marker survives a crash, a rejected signature and an uncertain network reply.
// Once claimed, the normal wallet journal owns recovery. No automatic retry for
// the same task, including a later generation or a new grant with a later expiry.
export function reserveJob(dir: string, limit: OneJob): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(limit.task) || !Number.isSafeInteger(limit.expiresAt) ||
      Date.now() >= limit.expiresAt) return false;
  try {
    const file = openSync(join(dir, "one-job-" + limit.task), "wx", 0o600);
    try { fsyncSync(file); } finally { closeSync(file); }
    const parent = openSync(dir, "r");
    try { fsyncSync(parent); } finally { closeSync(parent); }
    return true;
  } catch { return false; }
}

/** What a person reads when that one try was used, whatever became of it. */
export const ONE_TRY_OVER = "This profile tries a job only once, and its try for this job is over. Select another job.";

export function jobTried(dir: string, limit: Readonly<OneJob>): boolean {
  try { closeSync(openSync(join(dir, "one-job-" + limit.task), "r")); return true; } catch { return false; }
}
