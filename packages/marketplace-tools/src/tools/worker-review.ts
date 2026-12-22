import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, facade, findClaimPda, findTaskSubmissionPda,
  getTaskClaimDecoder, getTaskClaimDiscriminatorBytes,
  getTaskSubmissionDecoder, getTaskSubmissionDiscriminatorBytes,
  SubmissionStatus, TaskStatus,
} from "@tetsuo-ai/marketplace-sdk";
import { fetchEncodedAccounts, type Address, type MaybeEncodedAccount, type ReadonlyUint8Array } from "@solana/kit";
import { MarketplaceToolError, type KitRpcLike } from "../types.js";
import { toHex } from "../project.js";

const clock = "SysvarC1ock11111111111111111111111111111111" as Address;
const sysvarProgram = "Sysvar1111111111111111111111111111111111111";

export interface WorkerReview {
  worker: string;
  claim: string;
  submission: string;
  submissionCount: number;
  proofHash: string;
  noteHash: string | null;
  status: "submitted" | "accepted" | "changes_requested" | "revision_expired" | "rejected";
  /** Last inclusive second, as a Unix timestamp. Null except for revisions. */
  resubmitBy: string | null;
}

function invalid(): never {
  throw new MarketplaceToolError("BAD_REVIEW_DATA", "Cannot verify this worker's review. Check the task and worker before retrying.", "get_task");
}

function checked(row: MaybeEncodedAccount, discriminator: ReadonlyUint8Array) {
  if (!row.exists || row.executable || row.programAddress !== AGENC_COORDINATION_PROGRAM_ADDRESS ||
      !discriminator.every((byte, i) => row.data[i] === byte)) invalid();
  return row.data;
}

/** Read one bank snapshot. Mixing two slots can make an old request look current after resubmission. */
export async function readWorkerReview(rpc: KitRpcLike, task: Address, worker: Address) {
  type Batch = Parameters<typeof fetchEncodedAccounts>[0];
  if (typeof (rpc as Partial<Batch>).getMultipleAccounts !== "function") {
    throw new MarketplaceToolError("RPC_REQUIRED", "Worker reviews require getMultipleAccounts.", "get_task");
  }
  const [claim] = await findClaimPda({ task, bidder: worker });
  const [submission] = await findTaskSubmissionPda({ claim });
  const [account, claimRow, row, time] = await fetchEncodedAccounts(
    rpc as KitRpcLike & Batch, [task, claim, submission, clock] as const,
  );
  if (!account || !claimRow || !row || !time) invalid();
  const read = facade.decodeTaskAccount(account.exists ? { owner: account.programAddress, data: account.data } : null);
  if (read.kind !== "task" || !claimRow.exists || !row.exists) return { read, review: null };
  const c = getTaskClaimDecoder().decode(checked(claimRow, getTaskClaimDiscriminatorBytes()));
  const s = getTaskSubmissionDecoder().decode(checked(row, getTaskSubmissionDiscriminatorBytes()));
  if (c.task !== task || c.worker !== worker || s.task !== task || s.worker !== worker || s.claim !== claim) invalid();
  if (s.status === SubmissionStatus.Idle || s.submittedAt < c.claimedAt) return { read, review: null };
  const common = { worker, claim, submission, submissionCount: s.submissionCount, proofHash: toHex(s.proofHash) };
  function result(status: WorkerReview["status"], noteHash: string | null = null, resubmitBy: string | null = null) {
    return { read, review: { ...common, status, noteHash, resubmitBy } };
  }
  if (s.status === SubmissionStatus.Submitted) return result("submitted");
  if (s.status === SubmissionStatus.Accepted) return result("accepted");
  if (s.status !== SubmissionStatus.Rejected) invalid();

  // request_changes and a final turn-down both use Rejected. Only a revision
  // keeps an unfinished claim in an active task. A different worker can still be in review.
  const note = s.rejectionHash.some(byte => byte !== 0) ? toHex(s.rejectionHash) : null;
  const t = read.task;
  if ((t.status !== TaskStatus.InProgress && t.status !== TaskStatus.PendingValidation) ||
      t.currentWorkers === 0 || c.claimedAt <= 0n || c.completedAt !== 0n || c.isCompleted || c.isValidated) {
    return result("rejected", note);
  }
  if (!note || !time.exists || time.executable || time.programAddress !== sysvarProgram || time.data.length !== 40) invalid();
  const now = new DataView(time.data.buffer, time.data.byteOffset, time.data.byteLength).getBigInt64(32, true);
  const end = t.deadline > 0n && t.deadline < c.expiresAt ? t.deadline : c.expiresAt;
  return result(now > end ? "revision_expired" : "changes_requested", note, end.toString());
}
