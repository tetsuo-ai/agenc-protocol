import { createHash } from "node:crypto";
import type { JobAction } from "./client/business.js";
import type { JobRecord } from "./store.js";
import { finalFileMissing, jobStatus } from "./views.js";

export interface SavedAction extends JobAction {
  dismissed?: true;
  dismissedByAgent?: string;
}
const REMIND_BEFORE = 60 * 60 * 1000;

function action(
  job: JobRecord,
  event: JobAction["event"],
  dueAt: number | null,
  now: number,
  deadlineKey: unknown = dueAt,
): JobAction {
  const id = createHash("sha256")
    .update(
      JSON.stringify([
        job.id,
        job.role,
        event,
        deadlineKey,
        job.deliveryPointer?.hash ?? job.result?.hash ?? null,
      ]),
    )
    .digest("hex");
  const stage =
    dueAt === null || now < dueAt - REMIND_BEFORE
      ? "new"
      : now < dueAt
        ? "soon"
        : "due";
  return {
    id,
    agentId: job.agentId,
    jobId: job.id,
    role: job.role,
    event,
    stage,
    dueAt,
    title: job.title,
  };
}

export function pendingJobAction(
  job: JobRecord,
  now: number,
): JobAction | null {
  const status = jobStatus(job);
  if (status === "delivered" && job.role === "buying") {
    const due = job.terms?.contest?.releaseAt ?? job.reviewDeadlineAt;
    const final = finalFileMissing(job);
    const row = action(job, "review", due == null ? null : due * 1000, now, final ? job.deliveryPointer?.reviewKey : undefined);
    if (final) {
      row.finalMissingFile = true;
      if (job.requiredFileVerdict?.missing) row.missingFiles = [...job.requiredFileVerdict.missing];
    }
    return row;
  }
  if (status === "in_review" && job.turnDown?.disputable) {
    if (
      job.role === "working" &&
      job.turnDown.rulingUntil == null &&
      !job.turnDown.providerSuspended
    )
      return action(job, "dispute", job.turnDown.disputeUntil * 1000, now);
    if (job.role === "buying")
      return action(
        job,
        "refund",
        (job.turnDown.rulingUntil ?? job.turnDown.disputeUntil) * 1000,
        now,
      );
  }
  if (job.role === "buying" && status === "waiting" && job.autoRefundAt != null)
    return action(job, "refund", job.autoRefundAt, now, [
      job.deadline,
      job.autoRefundTimeoutAt ?? null,
    ]);
  return null;
}

/**
 * A delivery that cannot be read is its own event beside "review": the person is told at once, and again an hour
 * before it is paid by itself (0.1.29).
 */
export function unreadableAction(job: JobRecord, now: number): JobAction | null {
  const last = job.deliveryRead?.checks.at(-1);
  if (job.role !== "buying" || jobStatus(job) !== "delivered" || job.terms?.contest || last?.state !== "unreadable" || finalFileMissing(job) ||
      !job.deliveryPointer || !job.deliveryRead?.key.startsWith(`${job.deliveryPointer.hash}:`)) return null;
  return action(job, "unreadable", job.reviewDeadlineAt == null ? null : job.reviewDeadlineAt * 1000, now);
}

/** Recompute only the live event for each job. A new submission gets a new id.
 * Missing several reminder thresholds produces just the latest reminder. */
export function projectInbox(
  jobs: JobRecord[],
  saved: SavedAction[],
  now: number,
  additional: JobAction[] = [],
  agentId?: string,
): { saved: SavedAction[]; actions: JobAction[] } {
  const prior = new Map(saved.map(row => [row.id, row]));
  const knownJobs = new Set(jobs.map((job) => job.id));
  const live = jobs
    .flatMap((job) => [pendingJobAction(job, now), unreadableAction(job, now)].flatMap((row) => row ?? []))
    .concat(additional)
    .sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.id.localeCompare(b.id));
  const actions: SavedAction[] = live.map((row) => ({
    ...row,
    ...(prior.get(row.id)?.dismissed && { dismissed: true as const }),
    ...(prior.get(row.id)?.dismissedByAgent === row.agentId && { dismissedByAgent: row.agentId }),
  }));
  // A worker ledger can be temporarily unavailable during room restart.
  // Preserve its dismissal until we actually observe the next job state.
  const visible = new Set(live.map((row) => row.id));
  actions.push(
    ...saved.filter(
      (row) =>
        (row.dismissed || row.dismissedByAgent !== undefined) && !visible.has(row.id) && !knownJobs.has(row.jobId),
    ),
  );
  return {
    saved: actions,
    actions: live.filter(row => {
      const previous = prior.get(row.id);
      return !previous?.dismissed && (agentId === undefined ||
        (row.agentId === agentId && previous?.dismissedByAgent !== agentId));
    }),
  };
}
