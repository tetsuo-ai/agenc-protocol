import { pendingBusinessPayments, unresolvedChildDispatch } from "./business-backup.js";
import { servicePidFile } from "./client/service-lock.js";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { join } from "node:path";
import { MAX_STATE_BYTES, type WalletState } from "./store.js";
import { readPrivateFile } from "./vault.js";
import { ClaimAdmissionPaused, isSignatureOnlyAutomaticClaim, loadState, pendingChosenSend, pendingOwnerClaim, observeWorkerSaves, type WorkerState } from "@tetsuo-ai/agenc-worker";

// Only a status word crosses the process boundary. Names, results and receipts stay in the journal.
export type ClaimActivity = (agent: string, phase: "submitting" | "releasing" | "correcting") => () => void;
type Status = "restoreConsent" | "submitting" | "releasing" | "correcting" | "working" | "decision" | "sending" | "refund" | "unknown";

function activeClaim(state: WorkerState) {
  return isSignatureOnlyAutomaticClaim(state.openClaim) ? null : state.openClaim;
}

function status(state: WorkerState): Status | null {
  const claim = activeClaim(state);
  if (claim?.phase === "claiming" && claim.claimTransactionSignature) return "sending";
  if (pendingChosenSend(claim) || claim?.releaseRequestedAt) return "sending";
  if (claim?.chosen && (claim.phase === "executed" || claim.ownerDecision)) return "decision";
  if (claim?.phase === "submitting") return "sending";
  if (claim) return "working";
  if (pendingOwnerClaim(state)) return "decision";
  return state.failedJobs.some(job => !job.claimReleased) ? "refund" : null;
}

/** A parent may disappear between reserving a paid round and saving its output. */
export class PaidExecutions {
  /** By hand no room is ever at work on a claim, so one in hand holds nothing open: the bot finishes it after the next start. */
  constructor(private readonly byHand = false) {}

  #closing = false;
  #active = new Set<Promise<void>>();

  readonly #journals = new Map<string, { task: string | undefined; done: () => void }>();

  saved(agent: string, state: WorkerState): void {
    const claim = activeClaim(state);
    const needsRoom = claim && !claim.ownerDecision && !claim.releaseRequestedAt && !claim.chosenAttempt &&
      (claim.phase === "claiming" || (claim.phase === "claimed" && !(claim.chosen && this.byHand)));
    const continuing = claim && (!claim.chosen || needsRoom) ? claim.task : undefined;
    const owesRefund = state.failedJobs.some(job => !job.chosen && !job.claimReleased);
    const previous = this.#journals.get(agent);
    if (continuing || owesRefund) {
      this.#journals.set(agent, { task: continuing, done: previous?.done ?? this.#checkpoint() });
    } else if (previous) {
      this.#journals.delete(agent);
      previous.done();
    }
  }

  beginWorker(agent: string, recovering?: string): () => void {
    // The existing journal keeps this continuation alive after admissions close.
    if (recovering && this.#journals.get(agent)?.task === recovering) return this.#checkpoint();
    return this.begin();
  }

  assertOpen(): void {
    if (this.#closing) throw new ClaimAdmissionPaused("Market is closing.");
  }

  begin(): () => void {
    this.assertOpen();
    return this.#checkpoint();
  }

  #checkpoint(): () => void {
    let done!: () => void;
    const checkpoint = new Promise<void>(resolve => { done = resolve; });
    this.#active.add(checkpoint);
    return () => { this.#active.delete(checkpoint); done(); };
  }

  async drain(): Promise<void> {
    this.#closing = true;
    while (this.#active.size) await Promise.all(this.#active);
  }
}

/** Install before opening the wallet. A pipe can close during asynchronous startup. */
export function waitForParentLoss(input: Readable, executions?: PaidExecutions): Promise<void> {
  return new Promise<void>(resolve => {
    const lost = () => {
      input.off("end", lost);
      input.off("close", lost);
      resolve(executions?.drain());
    };
    input.once("end", lost);
    input.once("close", lost);
    if (input.readableEnded || input.destroyed) lost();
    else input.resume();
  });
}

function savedAgents(root: string): string[] {
  try { return readdirSync(root).filter(name => name.startsWith("agent_")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Offline migration check. Never opens the vault, connects to a service or changes a journal. */
export function savedClaimStatus(data: string): Status | "idle" {
  const root = join(data, "earn");
  try {
    let found: Status | null = null;
    for (const agent of savedAgents(root)) {
      const state = loadState(join(root, agent));
      const current = status(state);
      if (current === "decision") found = current;
      found ??= current;
    }
    if (!found) return "idle";
    if (lstatSync(join(data, "state.json"), { throwIfNoEntry: false })) {
      const state = JSON.parse(readPrivateFile(join(data, "state.json"), MAX_STATE_BYTES)) as WalletState;
      if (state.businessRecovery?.requiresConsent) return "restoreConsent";
    }
    return found;
  } catch { return "unknown"; }
}

/**
 * Offline like the check above: whether something was signed whose end this wallet does not know yet. A price that is held
 * until a delivery is approved is not one.
 */
export function savedPaymentStatus(data: string): "idle" | "paying" | "unknown" {
  const file = join(data, "state.json");
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return "idle";
    const state = JSON.parse(readPrivateFile(file, MAX_STATE_BYTES)) as WalletState;
    const open = pendingBusinessPayments(state).length > 0 ||
      Object.values(state.reviewIntents ?? {}).some(intent => intent.receipt && !intent.reconciled) ||
      Object.values(state.jobs).some(job => job.postingSend || job.contestPending || job.phase === "hiring") ||
      Object.values(state.childHires ?? {}).some(unresolvedChildDispatch) ||
      Object.values(state.agents).some(agent => agent.earn.pendingListingSends?.length ||
        agent.refills.some(charge => charge.work && charge.signature));
    return open ? "paying" : "idle";
  } catch { return "unknown"; }
}

/**
 * Offline as well: what still needs this wallet when nothing is under way. A price held for an order is decided or comes
 * back only through it, and pay that is due after the review time is collected only by it. An update does not touch that,
 * taking the program away does.
 */
export function savedHeldStatus(data: string): "idle" | "ordered" | "unpaid" | "unknown" {
  const root = join(data, "earn"), file = join(data, "state.json");
  try {
    if (savedAgents(root).some(agent => loadState(join(root, agent)).submissions.some(row => !row.settled))) return "unpaid";
    if (!lstatSync(file, { throwIfNoEntry: false })) return "idle";
    const { jobs } = JSON.parse(readPrivateFile(file, MAX_STATE_BYTES)) as WalletState;
    return Object.values(jobs).some(job => job.role === "buying" && (job.phase === "hired" || job.phase === "active") && job.outcome === null)
      ? "ordered" : "idle";
  } catch { return "unknown"; }
}

export function assertNewClaimsOpen(data: string): void {
  const dir = join(data, "update-handover");
  const owner = lstatSync(join(dir, "owner"), { bigint: true });
  for (const name of readdirSync(dir)) {
    if (name === `retiring-${owner.dev}-${owner.ino}`) throw new ClaimAdmissionPaused("Market is stopping for the update.");
    const pid = /^hold-([1-9]\d*)-[a-zA-Z0-9-]+$/.exec(name);
    if (!pid) continue;
    try { process.kill(Number(pid[1]), 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        rmSync(join(dir, name), { force: true });
        continue;
      }
    }
    throw new ClaimAdmissionPaused("Market is waiting to install an update.");
  }
}

/** Called under service.lock, before starting any worker. Desktop pins this exact lock inode. */
export function watchPaidClaims(data: string, agents: readonly string[], executions?: PaidExecutions, consentNeeded = false) {
  const root = join(data, "earn");
  const dir = join(data, "update-handover");
  const jobs = join(dir, "jobs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(join(dir, "owner"), { force: true });
  rmSync(jobs, { recursive: true, force: true });
  mkdirSync(jobs, { mode: 0o700 });
  const held = new Map<string, Set<string>>();
  const words = new Map<string, Status>();
  const journal = new Map<string, Status | null>();
  const active = new Map<string, Set<{ phase: Parameters<ClaimActivity>[1] }>>();
  const publish = (agent: string, word: Status | null) => {
    journal.set(agent, word);
    if (word === "decision" || word === "working") word = active.get(agent)?.values().next().value?.phase ?? word;
    if ((words.get(agent) ?? null) === word) return;
    const file = join(jobs, createHash("sha256").update(agent).digest("hex"));
    if (word === null) {
      rmSync(file, { force: true });
      words.delete(agent);
    } else {
      const tmp = join(dir, "next");
      writeFileSync(tmp, word, { mode: 0o600 });
      renameSync(tmp, file);
      words.set(agent, word);
    }
  };
  const tracked = (state: WorkerState) => {
    const tasks = new Set(state.failedJobs.filter(job => !job.claimReleased).map(job => job.task));
    const claim = activeClaim(state);
    if (claim) tasks.add(claim.task);
    return tasks;
  };
  const record = (agent: string, state: WorkerState) => {
    if (!consentNeeded) executions?.saved(agent, state);
    const word = status(state);
    publish(agent, consentNeeded && word ? "restoreConsent" : word);
  };
  const seed = () => {
    for (const agent of new Set([...agents, ...savedAgents(root)])) {
      try {
        const state = loadState(join(root, agent));
        held.set(agent, tracked(state));
        record(agent, state);
      } catch { publish(agent, "unknown"); }
    }
  };
  seed();

  // Once the new generation owns the lock, no stop issued to its predecessor can reopen that predecessor.
  for (const name of readdirSync(dir)) {
    if (/^retiring-\d+-\d+$/.test(name)) rmSync(join(dir, name), { force: true });
  }

  const unwatch = observeWorkerSaves(root, (agent, state) => {
    const previous = journal.get(agent) ?? null;
    const next = status(state);
    // Publish before checking for a hold. Desktop publishes its hold before reading these
    // files. Even if both processes race, at least one sees the other. The signed claim,
    // a reopened revision and the executor all follow the durable worker write.
    if (next !== null) publish(agent, consentNeeded ? "restoreConsent" : next);
    const tasks = tracked(state);
    if (Array.from(tasks).some(task => !held.get(agent)?.has(task))) {
      try { executions?.assertOpen(); assertNewClaimsOpen(data); }
      catch (error) { publish(agent, previous); throw error; }
    }
    return () => {
      held.set(agent, tasks);
      // A failed journal write leaves a conservative blocker until the next save or restart.
      record(agent, state);
    };
  });
  try { linkSync(servicePidFile(data), join(dir, "owner")); }
  catch (error) { unwatch(); throw error; }
  const activity: ClaimActivity = (agent, phase) => {
    const operations = active.get(agent) ?? new Set();
    const operation = { phase };
    operations.add(operation);
    active.set(agent, operations);
    publish(agent, journal.get(agent) ?? null);
    return () => {
      operations.delete(operation);
      if (!operations.size) active.delete(agent);
      publish(agent, journal.get(agent) ?? null);
    };
  };
  return Object.assign(unwatch, { activity, consentGranted() { consentNeeded = false; seed(); } });
}
