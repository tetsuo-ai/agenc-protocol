import { mkdirSync, openSync, closeSync, fsyncSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { acquireStateLock, type ModelBudget } from "./state.js";

// Hold one fifth for each of the two possible revisions, with one cent for
// each round on small jobs. The initial run keeps the rest.
function perRevision(total: number): number {
  return total >= 3 ? Math.max(1, Math.floor(total / 5)) : 0;
}

export function correctionAllowance(cents: number): number {
  return cents < 2 ? 0 : Math.max(1, Math.floor(cents / 4));
}

export function claimBudget(totalCents: number, reserve: boolean, correct = false): ModelBudget {
  const slice = reserve ? perRevision(totalCents) : 0;
  const initial = totalCents - 2 * slice;
  const correctionCents = correct ? correctionAllowance(initial) : 0;
  return { totalCents, remainingCents: initial - correctionCents, ...(slice > 0 && { revisionRound: 0 }),
    ...(correctionCents > 0 && { correctionCents }) };
}

/** Only a newer confirmed submission count releases the next slice. Retries,
 * restarts and budgets created before this feature cannot acquire more money. */
export function budgetForRevision(budget: ModelBudget | undefined, round: number): ModelBudget | undefined {
  if (budget?.revisionRound === undefined || round <= budget.revisionRound || (round !== 1 && round !== 2)) return budget;
  return { totalCents: budget.totalCents, remainingCents: perRevision(budget.totalCents), revisionRound: round };
}

export function admissionRounds(total: number, reserveRevisions: boolean, reserveCorrection = false) {
  const budget = claimBudget(total, reserveRevisions, reserveCorrection);
  const laterRoundCents: number[] = [];
  if (budget.revisionRound === 0) {
    for (const round of [1, 2]) laterRoundCents.push(budgetForRevision(budget, round)!.remainingCents);
  }
  const correction = budget.correctionCents ?? 0;
  if (correction) laterRoundCents.push(correction);
  return {firstRoundCents:budget.remainingCents, laterRoundCents};
}

/** A claim's money or its time ends its rounds long before these. They only stop a loop. */
export const CLAIM_LIMITS = { calls: 10_000, tokens: 100_000_000_000 } as const;

// The wallet keeps this directory outside its restorable worker ledger. A fresh
// claim enrolls once. Recovery can consume a round only for an enrolled claim.
function syncDirectory(dir: string): void {
  // Windows does not support opening directories for fsync. Each marker
  // itself is flushed before any model work begins.
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function enrollClaimBudget(root: string, wallet: Address, claim: Address): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = join(root, wallet + "-" + claim);
  try { mkdirSync(dir,{mode:0o700}); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return; throw error; }
  writeFileSync(join(dir,"format"),"1",{flag:"wx",mode:0o600,flush:true});
  syncDirectory(dir);
  syncDirectory(root);
}

export function pinClaim(dir: string, executor: string, budget?: number, program?:string): boolean {
  const pin = JSON.stringify({executor, budget: budget ?? null,...(program && {program})});
  try { writeFileSync(join(dir, "admission"), pin, {flag:"wx", mode:0o600, flush:true}); syncDirectory(dir); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || readFileSync(join(dir, "admission"), "utf8") !== pin)
      throw new Error("This claim already has different terms.", {cause:error});
    return false;
  }
}

/**
 * What every round of this claim runs on, in the host's own words (`WorkerContext.claimModel`). Written with the pin,
 * before the claim is signed, so nothing ran on it yet and an earlier attempt that never got a claim is replaced.
 */
export function pinClaimModel(dir: string, model: string | undefined): void {
  if (model === undefined) return;
  writeFileSync(join(dir, "model"), model, { mode: 0o600, flush: true });
  syncDirectory(dir);
}

export function unpinClaim(dir: string): void {
  for (const name of ["admission", "model"]) rmSync(join(dir, name), { force: true });
  syncDirectory(dir);
}

export function isReleasedClaimRound(dir:string):boolean {
  return !existsSync(join(dir,"format")) && existsSync(join(dir,"0")) && readFileSync(join(dir,"0"),"utf8")==="";
}

export function requireClaimExecutor(dir: string, executor: string, legacyPrivate = false, program?:string): void {
  if (existsSync(join(dir, "admission"))) {
    const saved = JSON.parse(readFileSync(join(dir, "admission"), "utf8"));
    if (saved.executor === executor && saved.program === program) return;
  } else {
    // Only these older runs identify their executor without guessing.
    if (!program && legacyPrivate && executor === "core" && isReleasedClaimRound(dir)) return;
  }
  throw Object.assign(new Error("The executor that took this claim is unavailable."),{name:"ExecutorCapabilityError"});
}

/**
 * What the ledger says of a claim whose journal knows no budget. `{}`: it was only enrolled, so it was taken over from the
 * marketplace and nothing ran for it. With `budget`: it was admitted with that much, and no round of it began. Null for every
 * other claim: nobody knows what it spent.
 */
export function unspentClaim(dir: string): { budget?: number } | null {
  if (!existsSync(join(dir, "format")) || readdirSync(dir).some(name => /^(?:-1|\d|\.agent-active)/.test(name))) return null;
  if (!existsSync(join(dir, "admission"))) return existsSync(join(dir, "signature-attempt")) ? null : {};
  const { budget } = JSON.parse(readFileSync(join(dir, "admission"), "utf8")) as { budget?: unknown };
  return typeof budget === "number" && Number.isSafeInteger(budget) && budget > 0 ? { budget } : null;
}

// Each numbered round has its own measured counters in the durable claim directory.
export function claimModelCounts(dir: string, justReserved?: number): { tokens: number; calls: number } {
  let tokens = 0, calls = 0;
  if (existsSync(join(dir, ".agent-active"))) throw new Error("A round is still active.");
  try {
    for (const name of readdirSync(dir).filter(name => /^(?:-1|[0-2])$/.test(name))) {
      const file = join(dir, name + ".counts");
      // Only the caller that just created this reservation knows its room has not started.
      if (name === String(justReserved) && !existsSync(file)) continue;
      const used = JSON.parse(readFileSync(file, "utf8"));
      if (![used.tokens, used.calls].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error();
      tokens += used.tokens;
      calls += used.calls;
    }
    if (Number.isSafeInteger(tokens) && Number.isSafeInteger(calls)) return { tokens, calls };
  } catch { /* Missing or unreadable counters close admission. */ }
  throw Object.assign(new Error("The claim's model usage is unknown."), { name: "ExecutorBudgetError" });
}

/**
 * A Core room round that already ran and may run again on what it has left:
 * its reservation in cents, or null. Only a round whose room accounted for
 * every model dispatch (including proof of no dispatch) and recorded its calls and
 * tokens, with money, calls and tokens left and no room running on it. The
 * retry continues the same reservation (the room's `resume`), so it never
 * asks for more than the round was given; an unknown or exhausted round stays
 * closed (0.1.21: one try whose first model call Core refused, at no cost,
 * locked out every retry with "no model budget remaining").
 */
export function resumableClaimRound(dir: string, round: number): number | null {
  try {
    if (existsSync(join(dir, ".agent-active"))) return null;
    const {executor, budget} = JSON.parse(readFileSync(join(dir, "admission"), "utf8"));
    const cents = Number(readFileSync(join(dir, String(round)), "utf8"));
    const usage = JSON.parse(readFileSync(join(dir, round + ".usage"), "utf8"));
    const counts = JSON.parse(readFileSync(join(dir, round + ".counts"), "utf8"));
    const known = executor === "core" && Number.isSafeInteger(budget) && Number.isSafeInteger(cents) && cents > 0 && cents <= budget &&
      usage.modelDispatchesAccounted === true && usage.reservedCents === cents &&
      typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0 &&
      Math.round(usage.costUsd * 1_000_000_000) < cents * 10_000_000 &&
      Number.isSafeInteger(counts.tokens) && counts.tokens >= 0 && counts.tokens < CLAIM_LIMITS.tokens &&
      Number.isSafeInteger(counts.calls) && counts.calls >= 0 && counts.calls < CLAIM_LIMITS.calls;
    return known ? cents : null;
  } catch { return null; }
}

/**
 * Whether this round was given out and nothing goes on with what is left of it, so that no later try can run the job. A Core
 * room goes on (`resumableClaimRound`). A bare command learns at its next try that its round has no money left.
 */
export function claimRoundOver(dir: string, round: number): boolean {
  try {
    const { executor } = JSON.parse(readFileSync(join(dir, "admission"), "utf8")) as { executor?: unknown };
    return typeof executor === "string" && !/^(?:core$|command:)/.test(executor) && existsSync(join(dir, String(round)));
  } catch { return false; }
}

/** The program of this round ended before its room began (`ORDER_INPUT_EXIT`), so it asked no model. The claim's other rounds need these counts. */
export function noteRoundNotStarted(dir: string, round: number): void {
  try { writeFileSync(join(dir, round + ".counts"), JSON.stringify({ tokens: 0, calls: 0 }), { flag: "wx", mode: 0o600, flush: true }); syncDirectory(dir); }
  catch { /* The room's own counts stand, or its use stays unknown. */ }
}

export interface RoundCapacity { calls: number; tokens: number; }

export function requireRoundCapacity(dir: string, needed: RoundCapacity) {
  let {calls, tokens} = needed;
  if (![calls, tokens].every(n => Number.isSafeInteger(n) && n > 0) || existsSync(join(dir, ".agent-active")))
    throw new Error("The previous room turn is active or its limits are unavailable.");
  for (const name of readdirSync(dir).filter(name => /^(?:-1|[0-2])$/.test(name))) {
    const used = JSON.parse(readFileSync(join(dir, name + ".counts"), "utf8"));
    if (![used.calls, used.tokens].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("Unknown model usage.");
    calls += used.calls;
    tokens += used.tokens;
    // A call whose outcome nobody knows leaves the round's cost open (null): no other round starts on this claim.
    if (existsSync(join(dir, name + ".usage")) && JSON.parse(readFileSync(join(dir, name + ".usage"), "utf8")).costUsd === null) tokens = Infinity;
  }
  if (calls > CLAIM_LIMITS.calls || tokens > CLAIM_LIMITS.tokens) throw Object.assign(new Error("The claim has insufficient calls or tokens for this round."), {name:"ExecutorBudgetError"});
}

export function spendClaimRound(root: string, wallet: Address, claim: Address, round: number, cents?: number, needed?: RoundCapacity): string {
  const dir = join(root, wallet + "-" + claim);
  let release: (() => void) | undefined;
  try {
    if (!existsSync(dir)) throw new Error("Missing claim ledger.");
    release = acquireStateLock(dir);
    if (needed) requireRoundCapacity(dir, needed);
    if (existsSync(join(dir, "admission"))) {
      const {budget} = JSON.parse(readFileSync(join(dir, "admission"), "utf8"));
      const prior = readdirSync(dir).filter(n => /^(?:-1|[0-2])$/.test(n)).map(n => Number(readFileSync(join(dir,n), "utf8")));
      if (!Number.isSafeInteger(budget) || !Number.isSafeInteger(cents) || cents! <= 0 ||
          prior.some(n => !Number.isSafeInteger(n) || n <= 0) || prior.reduce((a,b) => a+b, cents!) > budget)
        throw new Error("The claim has no further allowance.");
    }
    const reservation = join(dir,String(round));
    if (existsSync(reservation)) throw new Error("This round already has a reservation.");
    if (cents !== undefined) {
      const zero = JSON.stringify({reservedCents:cents,costUsd:0});
      const usage = reservation+".usage";
      try { writeFileSync(usage,zero,{flag:"wx",mode:0o600,flush:true}); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || readFileSync(usage,"utf8") !== zero) throw error; }
      syncDirectory(dir);
    }
    writeFileSync(reservation,cents === undefined ? "" : String(cents),{flag:"wx",mode:0o600,flush:true});
    syncDirectory(dir);
    return join(dir, String(round));
  } catch (cause) {
    throw new Error("Previous model spend for this round is exhausted or unknown.", { cause });
  } finally {
    release?.();
  }
}
