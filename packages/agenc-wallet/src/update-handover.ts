import { createHash } from "node:crypto";
import { linkSync, mkdirSync, lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadState, pendingOwnerClaim, observeWorkerSaves, type WorkerState } from "@tetsuo-ai/agenc-worker";

// Only a status word crosses the process boundary. Names, results and receipts stay in the journal.
type Status = "working" | "decision" | "sending" | "refund" | "unknown";

function status(state: WorkerState): Status | null {
  const claim = state.openClaim;
  if (claim?.chosenAttempt || claim?.releaseRequestedAt || claim?.phase === "submitting") return "sending";
  if (claim?.chosen && (claim.phase === "executed" || claim.ownerDecision)) return "decision";
  if (claim) return "working";
  if (pendingOwnerClaim(state)) return "decision";
  return state.failedJobs.some(job => !job.claimReleased) ? "refund" : null;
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
      const current = status(loadState(join(root, agent)));
      if (current === "decision") return current;
      found ??= current;
    }
    return found ?? "idle";
  } catch { return "unknown"; }
}

export function assertNewClaimsOpen(data: string): void {
  const dir = join(data, "update-handover");
  const owner = lstatSync(join(dir, "owner"), { bigint: true });
  for (const name of readdirSync(dir)) {
    if (name === `retiring-${owner.dev}-${owner.ino}`) throw new Error("Market is stopping for the update.");
    const pid = /^hold-([1-9]\d*)-[a-zA-Z0-9-]+$/.exec(name);
    if (!pid) continue;
    try { process.kill(Number(pid[1]), 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        rmSync(join(dir, name), { force: true });
        continue;
      }
    }
    throw new Error("Market is waiting to install an update.");
  }
}

/** Called under service.lock, before starting any worker. Desktop pins this exact lock inode. */
export function watchPaidClaims(data: string, agents: readonly string[]): () => void {
  const root = join(data, "earn");
  const dir = join(data, "update-handover");
  const jobs = join(dir, "jobs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(join(dir, "owner"), { force: true });
  rmSync(jobs, { recursive: true, force: true });
  mkdirSync(jobs, { mode: 0o700 });
  const held = new Map<string, Set<string>>();
  const words = new Map<string, Status>();
  const publish = (agent: string, word: Status | null) => {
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
      held.set(agent, tracked(state));
      publish(agent, status(state));
    } catch { publish(agent, "unknown"); }
  }

  // Once the new generation owns the lock, no stop issued to its predecessor can reopen that predecessor.
  for (const name of readdirSync(dir)) {
    if (/^retiring-\d+-\d+$/.test(name)) rmSync(join(dir, name), { force: true });
  }

  const unwatch = observeWorkerSaves(root, (agent, state) => {
    const previous = words.get(agent) ?? null;
    const next = status(state);
    // Publish before checking for a hold. Desktop publishes its hold before reading these
    // files. Even if both processes race, at least one sees the other. The signed claim,
    // a reopened revision and the executor all follow the durable worker write.
    if (next !== null) publish(agent, next);
    const tasks = tracked(state);
    if (Array.from(tasks).some(task => !held.get(agent)?.has(task))) {
      try { assertNewClaimsOpen(data); }
      catch (error) { publish(agent, previous); throw error; }
    }
    return () => {
      held.set(agent, tasks);
      // A failed journal write leaves a conservative blocker until the next save or restart.
      publish(agent, next);
    };
  });
  try { linkSync(join(data, "service.lock"), join(dir, "owner")); }
  catch (error) { unwatch(); throw error; }
  return unwatch;
}
