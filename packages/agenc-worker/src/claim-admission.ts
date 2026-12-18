import {
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  writeFileSync,
  unlinkSync,
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { enrollClaimBudget } from "./revision-budget.js";

import { monotonicMs } from "./boot-clock.js";
export { monotonicMs };

export async function chainDeadline(clock:(options?:{fresh?:boolean})=>Promise<number>,timeoutMs:number,...expiries:bigint[]):Promise<number> {
  const start = monotonicMs();
  // The end is counted from this moment, so an older clock would put it past the chain's.
  return deadlineFromChain(start,await clock({fresh:true}),timeoutMs,...expiries);
}

export function deadlineFromChain(start:number,chainNow:number,timeoutMs:number,...expiries:bigint[]):number {
  if (!Number.isSafeInteger(chainNow) || chainNow <= 0)
    throw new Error("The chain clock is unavailable.");
  let left = timeoutMs;
  for (const expiry of expiries)
    if (expiry > 0n)
      left = Math.min(left, 1000 * (Number(expiry) - chainNow) - 999);
  const end = start + left;
  if (!Number.isSafeInteger(end) || end <= monotonicMs())
    throw new Error("The job deadline passed.");
  return end;
}

/** Admission was refused at the journal boundary. Settlement and upkeep can continue. */
export class ClaimAdmissionPaused extends Error {
  override name = "ClaimAdmissionPaused";
}

export class ExecutorBudgetError extends Error {
  override name = "ExecutorBudgetError";
  constructor(message: string, readonly minimumCents?: number) { super(message); }
}

export class ExecutorCapabilityError extends Error {
  override name = "ExecutorCapabilityError";
}

export function syncDir(dir: string) {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// This journal lives outside wallet restores. Reserve before signing. An
// interruption with unknown signer state must also prevent a second signature.
export function claimSignatureJournal(
  root: string,
  signer: string,
  task: string,
  claim: string,
) {
  const dir = join(root, signer + "-" + claim);
  const path = join(dir, "signature-attempt");
  const confirmed = join(dir, "confirmed");
  const exists = () => existsSync(path) || existsSync(confirmed) || existsSync(join(dir,"0")) ||
    (existsSync(dir) && (!existsSync(join(dir,"format")) || readFileSync(join(dir,"format"),"utf8") !== "1"));
  return {
    exists,
    reserve() {
      enrollClaimBudget(root,signer as Address,claim as Address);
      if (exists()) throw new Error("This claim already has a signature attempt.");
      const fd = openSync(path, "wx", 0o600);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDir(dir);
    },
    signed(signature: string) {
      writeFileSync(path, signature, { flag: "r+", flush: true });
    },
    confirmed(signature?: string) {
      mkdirSync(dir,{recursive:true,mode:0o700});
      syncDir(root);
      const known = signature ?? (existsSync(path) ? readFileSync(path,"utf8") : "");
      writeFileSync(confirmed, known, {mode:0o600, flush:true});
      syncDir(dir);
    },
    clearUnsigned(createdPin = false) {
      if (createdPin) { unlinkSync(join(dir,"admission")); syncDir(dir); }
      unlinkSync(path);
      syncDir(dir);
    },
    /**
     * The claim signed as `signature` can never land: the chain says its blockhash expired with no claim, or that
     * it failed (0.1.23: a chosen Take job whose send never reached the network). Only then may the claim be signed
     * again, so the job can be taken again. Only an attempt that ran nothing is cleared: no confirmed claim, no
     * measured or active round, and the attempt is this one (or was never signed). Its admission pin goes with
     * it, since only a landed claim runs under it. False, with nothing changed, otherwise.
     */
    clearNeverLanded(signature: string): boolean {
      if (!existsSync(path) || existsSync(confirmed) || !existsSync(join(dir, "format"))) return false;
      const attempt = readFileSync(path, "utf8");
      if (attempt !== "" && attempt !== signature) return false;
      if (readdirSync(dir).some(name => /^(?:-1|\d)/.test(name) || name === ".agent-active" || name === ".reserving")) return false;
      if (existsSync(join(dir, "admission"))) unlinkSync(join(dir, "admission"));
      unlinkSync(path);
      syncDir(dir);
      return true;
    },
  };
}
