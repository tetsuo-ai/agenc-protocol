import { createHash } from "node:crypto";
import { linkSync, mkdirSync, lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { join } from "node:path";
import { MAX_STATE_BYTES, type WalletState } from "./store.js";
import { readPrivateFile } from "./vault.js";
import { ClaimAdmissionPaused, loadState, pendingChosenSend, pendingOwnerClaim, observeWorkerSaves, type WorkerState } from "@tetsuo-ai/agenc-worker";

// Only a status word crosses the process boundary. Names, results and receipts stay in the journal.
export type ClaimActivity = (agent: string, phase: "submitting" | "releasing" | "correcting") => () => void;
type Status = "submitting" | "releasing" | "correcting" | "working" | "decision" | "sending" | "refund" | "unknown";

function status(state: WorkerState): Status | null {
  const claim = state.openClaim;
  if (pendingChosenSend(claim) || claim?.releaseRequestedAt) return "sending";
  if (claim?.chosen && (claim.phase === "executed" || claim.ownerDecision)) return "decision";
  if (claim?.phase === "submitting") return "sending";
  if (claim) return "working";
  if (pendingOwnerClaim(state)) return "decision";
  return state.failedJobs.some(job => !job.claimReleased) ? "refund" : null;
}

/** A parent may disappear between reserving a paid round and saving its output. */
export class PaidExecutions {
  #closing = false;
  #active = new Set<Promise<void>>();

  readonly #journals = new Map<string, { task: string | undefined; done: () => void }>();

  saved(agent: string, state: WorkerState): void {
    const claim = state.openClaim;
    const automatic = claim && !claim.chosen ? claim.task : undefined;
    const owesRefund = state.failedJobs.some(job => !job.chosen && !job.claimReleased);
    const previous = this.#journals.get(agent);
    if (automatic || owesRefund) {
      this.#journals.set(agent, { task: automatic, done: previous?.done ?? this.#checkpoint() });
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

/** A disconnected legacy request can finish after its Desktop exits. A recorded
 * funding decision proves the exact quote reached a terminal outcome. */
function legacyPreference(data: string): "preference" | "lostPreference" | null {
  const stat = lstatSync(join(data, "service.lock"), { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  const dir = join(data, "update-handover");
  const prefix = `preference-${stat.dev}-${stat.ino}-`;
  let names: string[];
  try { names = readdirSync(dir).filter(name => name.startsWith(prefix)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  let outcomes: Set<string> | undefined;
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  for (const name of names) {
    const [pid, evidence] = name.slice(prefix.length).split("-");
    let lost = false;
    try { process.kill(Number(pid), 0); }
    catch (error) { lost = (error as NodeJS.ErrnoException).code === "ESRCH"; }
    // A spent quote or saved change can outlive the connection and its sender.
    if (evidence && /^s?[0-9a-f]{64}$/.test(evidence)) {
      if (!outcomes) {
        const state = JSON.parse(readPrivateFile(join(data, "state.json"), MAX_STATE_BYTES)) as WalletState;
        outcomes = new Set<string>();
        for (const [id, { earn }] of Object.entries(state.agents)) {
          for (const quote of Object.keys(earn.sellerDecisions ?? {})) outcomes.add(digest(quote));
          if (earn.pendingListingSends?.some(send => send.operation?.kind === "funding")) continue;
          for (const minPay of [null, earn.minPayCents])
            outcomes.add("s" + digest(JSON.stringify([id, earn.enabled, minPay])));
        }
      }
      if (outcomes.has(evidence)) continue;
    }
    return lost || name.includes("-disconnected-") ? "lostPreference" : "preference";
  }
  return null;
}

/** Offline migration check. Never opens the vault, connects to a service or changes a journal. */
export function savedClaimStatus(data: string, legacy = false): Status | "idle" | "preference" | "lostPreference" | "check" {
  const root = join(data, "earn");
  try {
    let found: Status | "check" | null = null;
    for (const agent of savedAgents(root)) {
      const state = loadState(join(root, agent));
      const current = status(state);
      if (legacy && state.openClaim?.chosen && !pendingChosenSend(state.openClaim) &&
          (current === "working" || current === "sending")) found = "check";
      if (current === "decision") return current;
      found ??= current;
    }
    return found ?? (legacy ? legacyPreference(data) : null) ?? "idle";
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
export function watchPaidClaims(data: string, agents: readonly string[], executions?: PaidExecutions) {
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
    if (state.openClaim) tasks.add(state.openClaim.task);
    return tasks;
  };
  for (const agent of new Set([...agents, ...savedAgents(root)])) {
    try {
      const state = loadState(join(root, agent));
      executions?.saved(agent, state);
      held.set(agent, tracked(state));
      publish(agent, status(state));
    } catch { publish(agent, "unknown"); }
  }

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
    if (next !== null) publish(agent, next);
    const tasks = tracked(state);
    if (Array.from(tasks).some(task => !held.get(agent)?.has(task))) {
      try { executions?.assertOpen(); assertNewClaimsOpen(data); }
      catch (error) { publish(agent, previous); throw error; }
    }
    return () => {
      executions?.saved(agent, state);
      held.set(agent, tasks);
      // A failed journal write leaves a conservative blocker until the next save or restart.
      publish(agent, next);
    };
  });
  try { linkSync(join(data, "service.lock"), join(dir, "owner")); }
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
  return Object.assign(unwatch, { activity });
}
