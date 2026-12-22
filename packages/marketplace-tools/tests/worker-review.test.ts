import { describe, expect, it } from "vitest";
import {
  findClaimPda, findTaskSubmissionPda, getTaskClaimEncoder,
  getTaskDecoder, getTaskEncoder, getTaskSubmissionEncoder,
  SubmissionStatus, TaskStatus,
} from "@tetsuo-ai/marketplace-sdk";
import type { Address } from "@solana/kit";
import { getTool, type MarketplaceToolContext } from "../src/index.js";
import { A_CREATOR, A_PROVIDER, A_TASK_PDA, encodeTask, fakeRpc, fakeTransport } from "./fixtures.js";

const task = A_TASK_PDA, worker = A_PROVIDER;
const [claim] = await findClaimPda({ task, bidder: worker });
const [submission] = await findTaskSubmissionPda({ claim });
const clock = "SysvarC1ock11111111111111111111111111111111" as Address;
const sysvar = "Sysvar1111111111111111111111111111111111111" as Address;
const bytes = (length: number, fill = 0) => new Uint8Array(length).fill(fill);

async function lookup(options: {
  state?: TaskStatus; status?: SubmissionStatus; now?: number; deadline?: number; expires?: number;
  absent?: "claim" | "submission" | "clock"; invalid?: "owner" | "claim" | "worker" | "type" | "note";
  completed?: boolean; workers?: number; reclaimed?: boolean;
} = {}) {
  const time = bytes(40);
  new DataView(time.buffer).setBigInt64(32, BigInt(options.now ?? 170), true);
  const accounts = [
    { address: task, data: new Uint8Array(getTaskEncoder().encode({
      ...getTaskDecoder().decode(encodeTask().data), status: options.state ?? TaskStatus.InProgress,
      currentWorkers: options.workers ?? 1, deadline: options.deadline ?? 200,
    })) },
    { address: claim, data: new Uint8Array(getTaskClaimEncoder().encode({
      task, worker, claimedAt: options.reclaimed ? 166 : 100, completedAt: 0, expiresAt: options.expires ?? 210,
      proofHash: bytes(32), resultData: bytes(64), isCompleted: options.completed ?? false,
      isValidated: false, rewardPaid: 0, bump: 1,
    })) },
    { address: submission, data: new Uint8Array(getTaskSubmissionEncoder().encode({
      task, claim: options.invalid === "claim" ? task : claim,
      worker: options.invalid === "worker" ? A_CREATOR : worker,
      status: options.status ?? SubmissionStatus.Rejected, proofHash: bytes(32, 7),
      resultData: bytes(64), submissionCount: 2, submittedAt: 140, reviewDeadlineAt: 150,
      acceptedAt: 0, rejectedAt: 145, rejectionHash: bytes(32, options.invalid === "note" ? 0 : 9),
      bump: 1, reserved: bytes(5),
    })), ...(options.invalid === "owner" && { owner: sysvar }) },
    { address: clock, owner: sysvar, data: time },
  ];
  if (options.invalid === "type") accounts[2]!.data[0] = accounts[2]!.data[0]! ^ 1;
  const absent = options.absent && { claim, submission, clock }[options.absent];
  const single = fakeRpc(accounts.filter(row => row.address !== absent));
  let batches = 0;
  const rpc = {
    getMultipleAccounts(keys: Address[]) {
      expect(keys).toEqual([task, claim, submission, clock]);
      batches++;
      return { send: async () => ({
        value: await Promise.all(keys.map(async key => (await single.getAccountInfo(key).send() as { value: unknown }).value)),
      }) };
    },
  };
  const result = await getTool("get_task")!.handler({ pda: task, worker }, {
    rpc: rpc as unknown as NonNullable<MarketplaceToolContext["rpc"]>, read: fakeTransport([]),
  });
  expect(batches).toBe(1);
  return JSON.parse(JSON.stringify(result)).review;
}

describe("get_task for one worker", () => {
  it("returns the note commitment separately from the claim and the last delivery", async () => {
    expect(await lookup()).toMatchObject({
      worker, claim, submission, status: "changes_requested", submissionCount: 2,
      noteHash: "09".repeat(32), proofHash: "07".repeat(32), resubmitBy: "200",
    });
  });
  it("uses the earlier deadline, including its final second and a task without a deadline", async () => {
    expect(await lookup({ now: 180, expires: 180 })).toMatchObject({ status: "changes_requested", resubmitBy: "180" });
    expect(await lookup({ deadline: 0 })).toMatchObject({ status: "changes_requested", resubmitBy: "210" });
    expect(await lookup({ now: 201 })).toMatchObject({ status: "revision_expired", resubmitBy: "200" });
    expect(await lookup({ now: 181, expires: 180 })).toMatchObject({ status: "revision_expired", resubmitBy: "180" });
  });
  it("can see an individual revision while another worker is under review", async () => {
    expect(await lookup({ state: TaskStatus.PendingValidation, workers: 2 })).toHaveProperty("status", "changes_requested");
  });
  it("distinguishes a pending delivery from a request even with a residual hash", async () => {
    expect(await lookup({ status: SubmissionStatus.Submitted })).toMatchObject({ status: "submitted", noteHash: null, resubmitBy: null });
  });
  it("never suggests a revision for a turn-down, an inactive or a replaced claim", async () => {
    for (const args of [{ state: TaskStatus.RejectFrozen }, { state: TaskStatus.Completed }, { workers: 0 }, { completed: true }]) {
      expect(await lookup(args)).toMatchObject({ status: "rejected", resubmitBy: null });
    }
    expect(await lookup({ reclaimed: true })).toBeNull();
  });
  it("handles absent accounts without claiming that changes are pending", async () => {
    expect(await lookup({ absent: "submission" })).toBeNull();
    expect(await lookup({ absent: "claim" })).toBeNull();
  });
  it("does not carry a change request forward after acceptance", async () => {
    expect(await lookup({ status: SubmissionStatus.Accepted })).toMatchObject({ status: "accepted", noteHash: null, resubmitBy: null });
  });
  it("requires a consistent snapshot when the caller asks for the worker", async () => {
    const rpc = fakeRpc([encodeTask()]);
    await expect(getTool("get_task")!.handler({ pda: task, worker }, {
      rpc: rpc as NonNullable<MarketplaceToolContext["rpc"]>, read: fakeTransport([]),
    })).rejects.toMatchObject({ code: "RPC_REQUIRED" });
  });
  it("declines to guess a deadline without the chain clock", async () => {
    await expect(lookup({ absent: "clock" })).rejects.toMatchObject({ code: "BAD_REVIEW_DATA" });
  });
  it.each(["owner", "claim", "worker", "type", "note"] as const)("rejects inconsistent %s", async invalid => {
    await expect(lookup({ invalid })).rejects.toMatchObject({ code: "BAD_REVIEW_DATA" });
  });
});
