// A job whose work keeps failing is tried a few times, each time after a
// longer wait, and then given up with the reason kept, instead of being run
// again every poll in silence. Several given-up jobs in a row stop the worker
// from taking new ones until whoever runs it clears that.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { address, getAddressDecoder, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import {
  DependencyType,
  findClaimPda,
  findTaskJobSpecPda,
  findTaskSubmissionPda,
  getTaskClaimEncoder,
  getTaskEncoder,
  getTaskMarkerEncoder,
  getTaskJobSpecEncoder,
  getTaskSubmissionEncoder,
  RELEASE_CLAIM_DISCRIMINATOR,
  SubmissionStatus,
  taskThread,
  TaskStatus,
  TaskType,
  values,
  type MarketplaceClient,
  type ProgramAccountsTransport,
  type TaskArgs,
} from "@tetsuo-ai/marketplace-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  defaultPinnedRequester,
  JobSpecError,
  JobSpecUnreachableError,
} from "../src/job-spec.js";
import {
  clearWorkerPause,
  DEFAULT_MAX_FETCH_WAIT_MS,
  DEFAULT_RETRY_DELAY_MS,
  deliverableUntil,
  processCandidate,
  resumeOpenClaim,
  type WorkerAgent,
  type WorkerContext,
  type WorkerLogEvent,
} from "../src/runtime.js";
import { MODEL_ADMISSION_RETRY_EXIT, MODEL_ALLOWANCE_EXHAUSTED_EXIT, ORDER_INPUT_EXIT, runExecutor, SELLER_SETUP_EXIT } from "../src/executor.js";
import { ORDER_INPUT_MISSING, RELEASE_LANDING_MARGIN_SECS, SELLER_SETUP_FAILURE, WORK_CUT_OFF } from "../src/runtime.js";
import { emptyState, loadState, saveState } from "../src/state.js";
import { browseOpenWork } from "../src/chosen.js";
import { enrollClaimBudget, pinClaim, spendClaimRound } from "../src/revision-budget.js";
import { releaseOwnClaims } from "../src/upkeep.js";

const clock = vi.hoisted(() => ({ broken: false }));
vi.mock("../src/boot-clock.js", async (load) => {
  const { monotonicMs } = await load<typeof import("../src/boot-clock.js")>();
  return { monotonicMs: () => {
    if (clock.broken) throw new Error("The claim clock is unavailable.");
    return monotonicMs();
  } };
});

const TASK = address("F1qYyDAYYS1sLxq5nDprfNknnwGPo7ssyKvhScv6f8Uc");
const CREATOR = address("7Y9dRMi8ZtyDjLdSpzUCsxDgHooZTfp3RyYs2eZWmL39");
const WORKER = address("HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK");
const WALLET = address("E5NfNsr4SxWf8wJtVH5m7WpujYzxT6f17CFqN6c51dWm");
const NONE = address("11111111111111111111111111111111");
const REWARD = 4_200_000n;
const SPEC_URI = "https://agenc.ag/task.json";

const agent: WorkerAgent = {
  agentId: new Uint8Array(32).fill(9),
  agentPda: WORKER,
  registered: true,
  justRegistered: false,
};

function taskData(status: TaskStatus, overrides: Partial<TaskArgs> = {}): Uint8Array {
  return new Uint8Array(
    getTaskEncoder().encode({
      taskId: new Uint8Array(32).fill(1),
      creator: CREATOR,
      requiredCapabilities: 1n,
      description: new Uint8Array(64).fill(2),
      constraintHash: new Uint8Array(32),
      rewardAmount: REWARD,
      maxWorkers: 1,
      currentWorkers: status === TaskStatus.InProgress ? 1 : 0,
      status,
      taskType: TaskType.Exclusive,
      createdAt: 1n,
      deadline: 0n,
      completedAt: 0n,
      escrow: NONE,
      result: new Uint8Array(64),
      completions: 0,
      requiredCompletions: 1,
      bump: 250,
      protocolFeeBps: 100,
      dependsOn: NONE,
      dependencyType: DependencyType.Data,
      minReputation: 0,
      rewardMint: null,
      operator: NONE,
      operatorFeeBps: 0,
      reserved: new Uint8Array(16),
      referrer: NONE,
      referrerFeeBps: 0,
      ...overrides,
    }),
  );
}

function claimData(claimedAt = 1_700_000_000n, task: Address = TASK, expiresAt = 4_000_000_000n): Uint8Array {
  return new Uint8Array(
    getTaskClaimEncoder().encode({
      task,
      worker: WORKER,
      claimedAt,
      expiresAt,
      completedAt: 0n,
      proofHash: new Uint8Array(32),
      resultData: new Uint8Array(64),
      isCompleted: false,
      isValidated: false,
      rewardPaid: 0n,
      bump: 251,
    }),
  );
}

/** The job spec of the last `heldJob`, as its host serves it. */
let heldJobSpec: () => Promise<Uint8Array> = async () => new Uint8Array();

/** A worker holding a claim on TASK, whose work exits with an error every time. */
async function heldJob(options: { uri?: string; instructions?:string; task?: Uint8Array; inARow?: number; acceptance?: string[] } = {}, task: Address = TASK) {
  const stateDir = mkdtempSync(path.join(tmpdir(), "agenc-worker-retries-"));
  const state = emptyState();
  state.openClaim = {
    task,
    claimedAt: "2026-11-19T00:00:00.000Z",
    phase: "claimed",
    title: "Write a line",
  };
  state.consecutiveFailures = options.inARow ?? 0;
  saveState(stateDir, state);

  const payload = { title: "Write a line", instructions: options.instructions ?? "Write one line.", ...(options.acceptance && { acceptance: options.acceptance }) };
  const digest = await values.canonicalJobSpecHash(payload);
  const body = new TextEncoder().encode(
    JSON.stringify({
      integrity: { algorithm: "sha256", canonicalization: "json-stable-v1", payloadHash: digest.hex },
      payload,
    }),
  );
  const [jobSpecPda] = await findTaskJobSpecPda({ task });
  const [claimPda] = await findClaimPda({ task, bidder: WORKER });
  const accounts = new Map<Address, Uint8Array>([
    [task, options.task ?? taskData(TaskStatus.InProgress)],
    [claimPda, claimData(undefined, task)],
    [
      jobSpecPda,
      new Uint8Array(
        getTaskJobSpecEncoder().encode({
          task,
          creator: CREATOR,
          jobSpecHash: digest.bytes,
          jobSpecUri: options.uri ?? SPEC_URI,
          createdAt: 1n,
          updatedAt: 1n,
          bump: 248,
          reserved: new Uint8Array(7),
        }),
      ),
    ],
  ]);
  const events: WorkerLogEvent[] = [];
  const ctx: WorkerContext = {
    config: {
      capabilities: 1n,
      minRewardLamports: 0n,
      maxRewardLamports: 10_000_000n,
      allowUnboundedReward: false,
      // The work fails the same way every time it runs.
      executor: [process.execPath, "-e", "process.stderr.write('model quota used up'); process.exit(3)", "{prompt}"],
      executorMode: "sandboxed",
      executorEnvAllowlist: [],
      resultUploader: null,
      creatorAllowlist: null,
      allowAnyCreator: true,
      endpoint: "https://worker.example",
      executorTimeoutMs: 30_000,
      pollIntervalMs: 15_000,
    },
    clusterTime: async () => 1_800_000_000,
    client: {} as MarketplaceClient,
    signer: { address: WALLET } as TransactionSigner,
    gpa: { getProgramAccounts: async () => [] } as ProgramAccountsTransport,
    readAccount: async (account) => accounts.get(account) ?? null,
    stateDir,
    log: (event) => events.push(event),
    fetchUri: async () => body,
  };
  heldJobSpec = async () => body;
  const runs = () => events.filter((event) => event.event === "task.execution-failed").length;
  /** Pretend the wait before the next attempt is over. */
  const waitOut = () => {
    const current = loadState(stateDir);
    current.openClaim!.retryAt = new Date(Date.now() - 1_000).toISOString();
    saveState(stateDir, current);
  };
  return { stateDir, accounts, ctx, events, runs, waitOut };
}

it("distinguishes this worker's claim from another worker's on a full job", async () => {
  const { ctx, accounts, stateDir } = await heldJob();
  const inspect = () => browseOpenWork(ctx, agent, 0, TASK);
  expect(await inspect()).toMatchObject({ eligibility: { code: "occupied", message: "You already took this job." } });
  saveState(stateDir, emptyState());
  expect(await inspect()).toMatchObject({ eligibility: { message: "You already took this job." } });
  accounts.delete((await findClaimPda({ task: TASK, bidder: WORKER }))[0]);
  expect(await inspect()).toMatchObject({ eligibility: { code: "occupied", message: expect.stringContaining("This job was taken by someone else.") } });
});

it("says why a job shared by several workers is not offered, and names a full one as taken", async () => {
  const { ctx, accounts, stateDir } = await heldJob();
  saveState(stateDir, emptyState());
  accounts.delete((await findClaimPda({ task: TASK, bidder: WORKER }))[0]);
  const look = async (currentWorkers: number) => {
    accounts.set(TASK, taskData(TaskStatus.InProgress, { taskType: TaskType.Collaborative, maxWorkers: 2, requiredCompletions: 2, currentWorkers }));
    return browseOpenWork(ctx, agent, 0, TASK);
  };
  expect(await look(1)).toMatchObject({ jobs: [], eligibility: { code: "policy", retryable: false,
    message: "Several workers share this job. An agent takes only jobs it does alone." } });
  expect(await look(2)).toMatchObject({ jobs: [], eligibility: { code: "occupied" } });
});

describe("a job whose work keeps failing", () => {
  it("is tried again only after a wait that grows, and given up after three attempts with why", async () => {
    const { stateDir, ctx, events, runs, waitOut } = await heldJob();

    const before = Date.now();
    expect((await resumeOpenClaim(ctx, agent))?.status).toBe("execution-failed");
    expect(runs()).toBe(1);
    const first = loadState(stateDir).openClaim!;
    expect(first.failures).toBe(1);
    expect(first.lastFailure).toMatch(/exited with code 3/);
    const firstWait = Date.parse(first.retryAt!) - before;
    expect(firstWait).toBeGreaterThanOrEqual(DEFAULT_RETRY_DELAY_MS - 1_000);

    // Polling again before the wait is over runs nothing.
    for (let poll = 0; poll < 5; poll += 1) {
      expect(await resumeOpenClaim(ctx, agent)).toMatchObject({
        status: "execution-failed",
        reason: expect.stringMatching(/waiting to try again/),
      });
    }
    expect(runs()).toBe(1);

    waitOut();
    const secondAt = Date.now();
    await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(2);
    const second = loadState(stateDir).openClaim!;
    expect(second.failures).toBe(2);
    // Each wait is longer than the one before.
    expect(Date.parse(second.retryAt!) - secondAt).toBeGreaterThan(firstWait * 2);

    waitOut();
    await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(3);

    // Three failed attempts: the job is given up and kept with why.
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([
      expect.objectContaining({
        task: TASK,
        cause: "attempts",
        attempts: 3,
        title: "Write a line",
        // What the job would have paid, so its owner sees what was lost.
        rewardAmount: REWARD.toString(),
        claimReleased: false,
        reason: expect.stringMatching(/exited with code 3/),
      }),
    ]);
    expect(events.filter((event) => event.event === "task.retry-scheduled")).toHaveLength(2);
    expect(events.find((event) => event.event === "task.given-up")).toMatchObject({
      task: TASK,
      cause: "attempts",
      attempts: 3,
      title: "Write a line",
    });

    // And it is not run again.
    for (let poll = 0; poll < 3; poll += 1) await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(3);
    // The worker is free for other work, but never this job again.
    const again = await processCandidate(ctx, agent, {
      task: TASK,
      creator: CREATOR,
      rewardAmount: REWARD,
      rewardMint: null,
      requiredCapabilities: 1n,
    });
    expect(again).toMatchObject({ status: "skipped", reason: "already-given-up" });
  });

  it.each([400, 413, 415, 422])("is given up after three tries when its result is refused for good (%i), with the work run once", async status => {
    const { stateDir, ctx, waitOut } = await heldJob();
    const runs = path.join(stateDir, "runs");
    ctx.config.executor = [process.execPath, "-e", `require("node:fs").appendFileSync(${JSON.stringify(runs)}, "x"); process.stdout.write("An answer nobody takes.")`, "{prompt}"];
    ctx.config.resultUploader = "https://store.example/upload";
    const upload = vi.fn(async () => new Response(null, { status }));
    ctx.uploadFetch = upload as unknown as typeof fetch;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect((await resumeOpenClaim(ctx, agent))?.status).toBe("execution-failed");
      expect(upload).toHaveBeenCalledTimes(attempt);
      if (attempt < 3) { expect(loadState(stateDir).openClaim).toMatchObject({ phase: "uploading", failures: attempt }); waitOut(); }
    }
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    // Upkeep gives the claim back next, free of charge within its first hour.
    expect(state.failedJobs).toEqual([expect.objectContaining({ task: TASK, cause: "attempts", attempts: 3, claimReleased: false,
      reason: expect.stringContaining("the delivery cannot be sent as it is") })]);
    expect(readFileSync(runs, "utf8")).toBe("x");
  });

  it.each([401, 408, 429, 500, 503])("keeps finished work for as long as the uploader only cannot take it now (%i)", async status => {
    const { stateDir, ctx, waitOut } = await heldJob();
    ctx.config.executor = [process.execPath, "-e", "process.stdout.write('Finished work.')", "{prompt}"];
    ctx.config.resultUploader = "https://store.example/upload";
    ctx.uploadFetch = (async () => new Response(null, { status })) as unknown as typeof fetch;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await resumeOpenClaim(ctx, agent);
      expect(loadState(stateDir).openClaim).toMatchObject({ phase: "uploading", failures: attempt });
      waitOut();
    }
    expect(loadState(stateDir).failedJobs).toEqual([]);
  });

  it.each([[7200, [60, 240, 960, 1800, 1800]], [600, [60, 240, 300, 300]], [40, [20, 20]], [20, [15, 15]]])(
    "comes back with finished work before half of the time that is left is over (%i seconds left)", async (left, waits) => {
    const now = () => Math.floor(Date.now() / 1000), deadline = now() + left;
    const { stateDir, ctx, waitOut } = await heldJob({ task: taskData(TaskStatus.InProgress, { deadline: BigInt(deadline) }) });
    ctx.clusterTime = async () => now();
    ctx.config.executor = [process.execPath, "-e", "process.stdout.write('Finished work.')", "{prompt}"];
    ctx.config.resultUploader = "https://store.example/upload";
    const told: unknown[] = [], waited: number[] = [];
    ctx.uploadFetch = async (_input, _init, deliverBy) => { told.push(deliverBy); return new Response(null, { status: 503 }); };
    for (const _try of waits) {
      const before = Date.now();
      await resumeOpenClaim(ctx, agent);
      waited.push((Date.parse(loadState(stateDir).openClaim!.retryAt!) - before) / 1000);
      waitOut();
    }
    for (const [index, wait] of waits.entries()) expect(Math.abs(waited[index]! - wait)).toBeLessThan(3);
    // The uploader knows until when the job can be delivered.
    expect(told).toEqual(waits.map(() => deadline * 1000));
  });

  it("a job can be delivered until its deadline or the end of its claim, whichever comes first", () => {
    expect([deliverableUntil(500n, 400n), deliverableUntil(300, 400), deliverableUntil(0n, 400n), deliverableUntil(0n, 0n)]).toEqual([400_000, 300_000, 400_000, Infinity]);
  });

  it("returns an expired chosen claim to its owner in the journal", async () => {
    const { stateDir, ctx, runs } = await heldJob({ task: taskData(TaskStatus.InProgress, { deadline: 1000n }) });
    const state = loadState(stateDir);
    state.openClaim!.chosen = true;
    saveState(stateDir, state);
    expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "held" });
    expect(loadState(stateDir).openClaim?.ownerDecision).toBe(true);
    expect(runs()).toBe(0);
  });

  it("is given up at once when the time to deliver has run out", async () => {
    const { stateDir, ctx, runs } = await heldJob({
      task: taskData(TaskStatus.InProgress, { deadline: 1_000n }),
    });
    expect(await resumeOpenClaim(ctx, agent)).toBeNull();
    expect(runs()).toBe(0);
    expect(loadState(stateDir).failedJobs).toEqual([
      expect.objectContaining({ cause: "expired", reason: "the time to deliver ran out", rewardAmount: REWARD.toString() }),
    ]);
  });

  it.each([false, true])("is let go soon after the task was completed without it, chosen=%s", async (chosen) => {
    // The chain clock of these tests stands at 1_800_000_000.
    const completed = (completedAt: bigint) =>
      taskData(TaskStatus.Completed, { deadline: 1_900_000_000n, completions: 1, completedAt });
    const { stateDir, accounts, ctx, runs } = await heldJob({ task: completed(1_799_999_900n) });
    const start = loadState(stateDir);
    if (chosen) start.openClaim!.chosen = true;
    saveState(stateDir, start);
    // For a short while two reads of different moments can look like this.
    expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "execution-failed" });
    expect(loadState(stateDir).openClaim).toMatchObject({ phase: "claimed" });

    accounts.set(TASK, completed(1_799_999_000n));
    const result = await resumeOpenClaim(ctx, agent);
    const state = loadState(stateDir);
    if (chosen) {
      expect(result).toMatchObject({ status: "held" });
      expect(state.openClaim).toMatchObject({ ownerDecision: true, lastFailure: "The job ended before this work was delivered." });
    } else {
      expect(result).toBeNull();
      expect(state.openClaim).toBeNull();
      expect(state.failedJobs).toEqual([expect.objectContaining({ cause: "cancelled", claimReleased: false,
        reason: "the task ended before the work was delivered" })]);
    }
    expect(state.consecutiveFailures).toBe(0);
    expect(runs()).toBe(0);
  });

  it("is kept with why when the task ends before anything was delivered", async () => {
    const { stateDir, accounts, ctx } = await heldJob();
    const [claimPda] = await findClaimPda({ task: TASK, bidder: WORKER });
    accounts.set(TASK, taskData(TaskStatus.Cancelled));
    accounts.delete(claimPda);

    expect(await resumeOpenClaim(ctx, agent)).toBeNull();
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([
      expect.objectContaining({ cause: "cancelled", claimReleased: true }),
    ]);
    // Somebody else ending a job is not the worker failing.
    expect(state.consecutiveFailures).toBe(0);
  });
});

describe("this computer's clock, corrected or wrong", () => {
  const DAY = 86_400_000;
  afterEach(() => { vi.restoreAllMocks(); });

  it("tries again at once when the next try was set before the clock was set back", async () => {
    const { stateDir, ctx, runs } = await heldJob();
    const state = loadState(stateDir);
    Object.assign(state.openClaim!, { failures: 1, retryAt: new Date(Date.now() + DAY).toISOString(), lastFailure: "executor exited with code 3" });
    saveState(stateDir, state);
    await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(1);
    // An ordinary wait, up to the longest one, is still waited out.
    for (const wait of [60_000, 50 * 60_000]) {
      const waiting = loadState(stateDir);
      waiting.openClaim!.retryAt = new Date(Date.now() + wait).toISOString();
      saveState(stateDir, waiting);
      expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ reason: expect.stringMatching(/waiting to try again/) });
    }
    expect(runs()).toBe(1);
  });

  it("never gives a job up by this computer's clock while the chain's cannot be read", async () => {
    const { stateDir, ctx } = await heldJob({ task: taskData(TaskStatus.InProgress, { deadline: BigInt(Math.floor(Date.now() / 1_000) + 3_600) }) });
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + DAY);
    ctx.clusterTime = async () => { throw new Error("429"); };
    await resumeOpenClaim(ctx, agent);
    expect(loadState(stateDir)).toMatchObject({ openClaim: { task: TASK }, failedJobs: [] });
    ctx.clusterTime = async () => Math.floor(now() / 1_000) + 3_601;
    await resumeOpenClaim(ctx, agent);
    expect(loadState(stateDir)).toMatchObject({ openClaim: null, failedJobs: [{ cause: "expired" }] });
  });
});

describe("a job the seller's AI model cannot run (its key was refused)", () => {
  it("is given up after its first try, never tried again, and says why", async () => {
    const { stateDir, ctx, events, runs, waitOut } = await heldJob();
    ctx.config.executor = [process.execPath, "-e", `process.stderr.write("grok key refused"); process.exit(${SELLER_SETUP_EXIT})`, "{prompt}"];
    expect((await resumeOpenClaim(ctx, agent))?.status).toBe("execution-failed");
    expect(runs()).toBe(1);
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([expect.objectContaining({
      task: TASK, cause: "attempts", attempts: 1, rewardAmount: REWARD.toString(),
      reason: expect.stringMatching(/seller's AI model could not run this job/),
    })]);
    expect(events.filter((event) => event.event === "task.retry-scheduled")).toHaveLength(0);

    for (let poll = 0; poll < 3; poll += 1) await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(1);
  });
});

/**
 * 0.1.22 B2: a job the person chose (a chat's Take card) whose program exited 78 kept its claim and read
 * "working" while its free first hour ran out. It is given back by the same rule as a job the worker took itself.
 */
describe("a chosen job the seller's AI model cannot run", () => {
  async function chosenJob(options: { claimedAgo: number; task?: Partial<TaskArgs>; send?: () => Promise<{ signature: string }> }) {
    const held = await heldJob(options.task === undefined ? {} : { task: taskData(TaskStatus.InProgress, options.task) });
    const state = loadState(held.stateDir);
    state.openClaim = { ...state.openClaim!, chosen: true };
    saveState(held.stateDir, state);
    const [claimPda] = await findClaimPda({ task: TASK, bidder: WORKER });
    held.accounts.set(claimPda, claimData(BigInt(1_800_000_000 - options.claimedAgo)));
    const send = vi.fn(async (_instructions: readonly Instruction[]) => options.send ? options.send() : { signature: "release-sig" });
    held.ctx.client = { send } as unknown as MarketplaceClient;
    held.ctx.withChosenRoom = (work) => work(new AbortController().signal);
    held.ctx.checkChosenRoom = async () => {};
    held.ctx.config.executor = [process.execPath, "-e", `process.stderr.write("kimi error: provider credits or billing quota exhausted"); process.exit(${SELLER_SETUP_EXIT})`, "{prompt}"];
    return { ...held, send };
  }

  const several: Partial<TaskArgs> = { taskType: TaskType.Competitive, maxWorkers: 3, reserved: new Uint8Array(16).fill(1, 0, 1) };
  it.each([
    ["one agent", {}], ["the first of several agents to deliver", several],
  ] as const)("is given back at once within the claim's first hour, the deposit back, and says why: a job for %s", async (_who, task) => {
    const { stateDir, events, runs, send, ctx } = await chosenJob({ claimedAgo: 600, task });
    expect((await resumeOpenClaim(ctx, agent))?.status).toBe("execution-failed");
    expect(runs()).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0]![0];
    expect(sent.some((ix) => [...(ix.data ?? []).slice(0, 8)].join() === [...RELEASE_CLAIM_DISCRIMINATOR].join())).toBe(true);
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([expect.objectContaining({
      task: TASK, chosen: true, cause: "attempts", attempts: 1, claimReleased: true,
      reason: `${SELLER_SETUP_FAILURE}; the claim was given back and the deposit came back`,
    })]);
    expect(events.find((event) => event.event === "claim.released")).toMatchObject({ task: TASK, depositBack: true, signature: "release-sig" });
    expect(events.find((event) => event.event === "task.given-up")).toMatchObject({ task: TASK, cause: "attempts" });
    expect(events.some((event) => event.event === "task.owner-decision")).toBe(false);
    for (let poll = 0; poll < 3; poll += 1) await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(1);
  });

  it("keeps the claim for its owner past the first hour, sends nothing and never runs it again", async () => {
    // Claimed an hour and 1 minute ago: the release margin is gone, a release would pay the deposit to the buyer.
    const { stateDir, events, runs, send, ctx } = await chosenJob({ claimedAgo: Number(values.CLAIM_RELEASE_GRACE_SECS) - RELEASE_LANDING_MARGIN_SECS + 1 });
    expect((await resumeOpenClaim(ctx, agent))?.status).toBe("execution-failed");
    expect(send).not.toHaveBeenCalled();
    const state = loadState(stateDir);
    expect(state.failedJobs).toEqual([]);
    expect(state.openClaim).toMatchObject({ task: TASK, chosen: true, ownerDecision: true, failures: 1,
      lastFailure: `${SELLER_SETUP_FAILURE}; it is past the claim's first hour, so it was not given back` });
    expect(events.find((event) => event.event === "task.owner-decision")).toMatchObject({
      task: TASK, cause: "attempts", attempts: 1, reason: state.openClaim!.lastFailure });
    for (let poll = 0; poll < 3; poll += 1) expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "held" });
    expect(runs()).toBe(1);
  });

  it("keeps the claim for its owner with why when giving it back fails", async () => {
    const { stateDir, events, send, ctx } = await chosenJob({ claimedAgo: 600, send: async () => { throw new Error("connect ECONNREFUSED rpc.example"); } });
    await resumeOpenClaim(ctx, agent);
    expect(send).toHaveBeenCalledTimes(1);
    expect(loadState(stateDir).openClaim).toMatchObject({ ownerDecision: true, lastFailure: `${SELLER_SETUP_FAILURE}; giving the claim back failed` });
    expect(events.some((event) => event.event === "claim.release-failed")).toBe(true);
  });

  it("never gives a contest entry back early", async () => {
    const { stateDir, send, ctx } = await chosenJob({ claimedAgo: 600,
      task: { ...several, constraintHash: new TextEncoder().encode("agenc-manual-validation-v2-seed!") } });
    await resumeOpenClaim(ctx, agent);
    expect(send).not.toHaveBeenCalled();
    expect(loadState(stateDir).openClaim).toMatchObject({ ownerDecision: true,
      lastFailure: `${SELLER_SETUP_FAILURE}; a contest or bid claim cannot be given back early` });
  });
});

/** An order can name something that nobody can read, such as code that is not public. The worker is not to blame for it. */
describe("a job that was given back because of its order, and one because of the seller's setup", () => {
  it.each([
    ["does not count among the worker's failed jobs", ORDER_INPUT_EXIT, ORDER_INPUT_MISSING, { consecutiveFailures: 2, pause: null }],
    ["counts, and the third in a row stops the worker", SELLER_SETUP_EXIT, SELLER_SETUP_FAILURE, { consecutiveFailures: 3, pause: { reason: expect.stringContaining(SELLER_SETUP_FAILURE) } }],
  ])("%s", async (_what, exit, failure, counted) => {
    const { stateDir, accounts, ctx, runs } = await heldJob({ inARow: 2 });
    const [claimPda] = await findClaimPda({ task: TASK, bidder: WORKER });
    accounts.set(claimPda, claimData(BigInt(1_800_000_000 - 600)));
    const send = vi.fn(async (_instructions: readonly Instruction[]) => ({ signature: "release-sig" }));
    ctx.client = { send } as unknown as MarketplaceClient;
    ctx.config.executor = [process.execPath, "-e", `process.exit(${exit})`, "{prompt}"];
    for (let poll = 0; poll < 3; poll += 1) await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(loadState(stateDir)).toMatchObject({ openClaim: null, ...counted,
      failedJobs: [{ task: TASK, cause: "attempts", attempts: 1, claimReleased: true, reason: `${failure}; the claim was given back and the deposit came back` }] });
  });
});

/** The buyer holds a delivery of this job and asked for changes. For them the order's input is read again, and the seller's login and model are needed again. */
it.each([["the order's input cannot be read", ORDER_INPUT_EXIT, ORDER_INPUT_MISSING], ["the seller's model cannot run", SELLER_SETUP_EXIT, SELLER_SETUP_FAILURE]])(
  "keeps a chosen job with a delivery for its owner when %s for the changes", async (_why, exit, failure) => {
  const { stateDir, accounts, ctx, runs } = await heldJob();
  const state = loadState(stateDir);
  state.openClaim = { ...state.openClaim!, chosen: true, revisionSubmissionCount: 1 };
  saveState(stateDir, state);
  const note: taskThread.TaskThreadEnvelope = { v: 1, taskPda: TASK, parentHash: null, role: "buyer", body: "Shorter, please.", attachments: [], ts: 1_799_999_500 };
  const [claimPda] = await findClaimPda({ task: TASK, bidder: WORKER });
  const [submissionPda] = await findTaskSubmissionPda({ claim: claimPda });
  accounts.set(claimPda, claimData(BigInt(1_800_000_000 - 600)));
  accounts.set(submissionPda, new Uint8Array(getTaskSubmissionEncoder().encode({ task: TASK, claim: claimPda, worker: WORKER, status: SubmissionStatus.Rejected,
    proofHash: new Uint8Array(32).fill(3), resultData: new Uint8Array(64), submissionCount: 1, submittedAt: 1_799_999_450n, reviewDeadlineAt: 1_800_003_000n,
    acceptedAt: 0n, rejectedAt: 1_799_999_500n, rejectionHash: (await taskThread.envelopeHash(note)).bytes, bump: 249, reserved: new Uint8Array(5) })));
  const send = vi.fn(async (_instructions: readonly Instruction[]) => ({ signature: "release-sig" }));
  Object.assign(ctx, { client: { send }, withChosenRoom: (work: (signal: AbortSignal) => unknown) => work(new AbortController().signal), checkChosenRoom: async () => {},
    reviewRoom: { fileProblem: () => null, execute: runExecutor },
    taskThreadTransport: { baseUrl: "https://threads.example", get: async () => ({ messages: [note] }), post: async () => { throw new Error("not used"); } } });
  ctx.config.executor = [process.execPath, "-e", `process.exit(${exit})`, "{prompt}"];
  for (let poll = 0; poll < 3; poll += 1) await resumeOpenClaim(ctx, agent);
  expect(runs()).toBe(1);
  // The delivery stays on its claim.
  expect(send).not.toHaveBeenCalled();
  expect(loadState(stateDir)).toMatchObject({ failedJobs: [], openClaim: { task: TASK, chosen: true, ownerDecision: true, revisionSubmissionCount: 1,
    lastFailure: expect.stringContaining(failure) } });
});

/** A round whose program could not get the order's input asked no model anything. The money of the next round is set aside for it. */
it("leaves the next round of changes open after one whose order's input could not be read", async () => {
  const { stateDir, accounts, ctx, runs } = await heldJob(), spend = mkdtempSync(path.join(tmpdir(), "agenc-worker-model-spend-"));
  const state = loadState(stateDir);
  state.openClaim = { ...state.openClaim!, revisionSubmissionCount: 1, modelBudget: { totalCents: 100, remainingCents: 20, revisionRound: 1 } };
  saveState(stateDir, state);
  const [claimPda] = await findClaimPda({ task: TASK, bidder: WORKER });
  const [submissionPda] = await findTaskSubmissionPda({ claim: claimPda });
  const ledger = path.join(spend, WALLET + "-" + claimPda), room = { calls: 1, tokens: 1 };
  enrollClaimBudget(spend, WALLET, claimPda);
  pinClaim(ledger, "acp:grok:standin", 100);
  // The first round, as the host writes it down.
  spendClaimRound(spend, WALLET, claimPda, 0, 60, room);
  writeFileSync(path.join(ledger, "0.counts"), JSON.stringify({ tokens: 9, calls: 1 }));
  const note: taskThread.TaskThreadEnvelope = { v: 1, taskPda: TASK, parentHash: null, role: "buyer", body: "Shorter, please.", attachments: [], ts: 1_799_999_500 };
  accounts.set(submissionPda, new Uint8Array(getTaskSubmissionEncoder().encode({ task: TASK, claim: claimPda, worker: WORKER, status: SubmissionStatus.Rejected,
    proofHash: new Uint8Array(32).fill(3), resultData: new Uint8Array(64), submissionCount: 1, submittedAt: 1_799_999_450n, reviewDeadlineAt: 1_800_003_000n,
    acceptedAt: 0n, rejectedAt: 1_799_999_500n, rejectionHash: (await taskThread.envelopeHash(note)).bytes, bump: 249, reserved: new Uint8Array(5) })));
  Object.assign(ctx, { modelSpendDir: spend, executorIdentity: () => "acp:grok:standin", roundCapacity: () => room, modelBudgetForTask: async () => 100, reserveAtLaunch: true,
    executorForTask: async (...args: Parameters<NonNullable<WorkerContext["executorForTask"]>>) => { args[10]?.(); return [process.execPath, "-e", `process.exit(${ORDER_INPUT_EXIT})`, "{prompt}"]; },
    reviewRoom: { fileProblem: () => null, execute: runExecutor },
    taskThreadTransport: { baseUrl: "https://threads.example", get: async () => ({ messages: [note] }), post: async () => { throw new Error("not used"); } } });
  await resumeOpenClaim(ctx, agent);
  expect(runs()).toBe(1);
  // The buyer gets the delivery again, and may ask once more.
  expect(loadState(stateDir).openClaim).toMatchObject({ phase: "submitting", revisionSubmissionCount: 1 });
  expect(readFileSync(path.join(ledger, "1"), "utf8")).toBe("20");
  expect(spendClaimRound(spend, WALLET, claimPda, 2, 20, room)).toBe(path.join(ledger, "2"));
});

/** The review sentinel every job with a review carries. */
const REVIEWED = new TextEncoder().encode("agenc-manual-validation-v2-seed!");

describe("a job with several places that another worker delivered on first", () => {
  const places = (taskType: TaskType, maxWorkers = 2) => taskData(TaskStatus.PendingValidation, { taskType, maxWorkers, currentWorkers: maxWorkers,
    constraintHash: REVIEWED, reserved: new Uint8Array([1, ...new Uint8Array(15)]) });

  it.each([["shared by several workers", TaskType.Collaborative], ["a contest", TaskType.Competitive]])("is tried again and given up after its tries (%s)", async (_name, taskType) => {
    const { stateDir, ctx, runs, waitOut } = await heldJob({ task: places(taskType) });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect((await resumeOpenClaim(ctx, agent))?.status).toBe("execution-failed");
      expect(runs()).toBe(attempt);
      if (attempt < 3) waitOut();
    }
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([expect.objectContaining({ task: TASK, cause: "attempts", attempts: 3, claimReleased: false })]);
  });

  it.each([["shared by several workers", TaskType.Collaborative], ["a contest", TaskType.Competitive]])("still gets this worker's finished work (%s)", async (_name, taskType) => {
    const { stateDir, ctx } = await heldJob({ task: places(taskType) });
    ctx.config.executor = [process.execPath, "-e", "process.stdout.write('Finished work.')", "{prompt}"];
    const submitTaskResult = vi.fn(async (_input: unknown, _options: unknown) => ({ signature: "delivery-sig" }));
    ctx.client = { submitTaskResult } as unknown as MarketplaceClient;
    expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "submitted", task: TASK });
    expect(submitTaskResult).toHaveBeenCalledTimes(1);
    expect(loadState(stateDir)).toMatchObject({ openClaim: null, submissions: [expect.objectContaining({ task: TASK, submissionSignature: "delivery-sig" })] });
  });

  it("gives the claim on a shared job back within its first hour when the job spec cannot be fetched", async () => {
    const { stateDir, ctx, accounts, runs } = await heldJob({ task: places(TaskType.Collaborative) });
    const [claimPda] = await findClaimPda({ task: TASK, bidder: WORKER });
    accounts.set(claimPda, claimData(BigInt(1_800_000_000 - 55 * 60)));
    const send = vi.fn(async (_instructions: readonly Instruction[]) => ({ signature: "release-sig" }));
    ctx.client = { send } as unknown as MarketplaceClient;
    ctx.fetchUri = async () => { throw new Error("connect ECONNREFUSED specs.example"); };
    await resumeOpenClaim(ctx, agent);
    expect(send).toHaveBeenCalledTimes(1);
    expect(runs()).toBe(0);
    expect(loadState(stateDir)).toMatchObject({ openClaim: null, failedJobs: [expect.objectContaining({ task: TASK, claimReleased: true })] });
  });

  it("leaves a job for one worker alone: its review can only be of this worker's own delivery", async () => {
    for (const task of [places(TaskType.Exclusive, 1), places(TaskType.Collaborative, 1)]) {
      const { stateDir, ctx, runs } = await heldJob({ task });
      expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "execution-failed", reason: expect.stringContaining("is not executable") });
      expect(runs()).toBe(0);
      expect(loadState(stateDir).openClaim).toMatchObject({ task: TASK, phase: "claimed" });
    }
  });
});

describe("a job that waits for its buyer's private files", () => {
  /** An automatic job with private files, claimed `minutes` ago, whose buyer handed nothing over. */
  async function privateJob(minutes: number) {
    const held = await heldJob({ acceptance: [`Private input handoff v1: ${"ab".repeat(32)}`] });
    const [claimPda] = await findClaimPda({ task: TASK, bidder: WORKER });
    const claimedAgo = (value: number) => held.accounts.set(claimPda, claimData(BigInt(1_800_000_000 - value * 60)));
    claimedAgo(minutes);
    const send = vi.fn(async (_instructions: readonly Instruction[]) => ({ signature: "release-sig" }));
    held.ctx.client = { send } as unknown as MarketplaceClient;
    const open = vi.fn(async () => ({ state: "waiting" as const }));
    held.ctx.roomWork = { admit: async () => {}, open };
    return { ...held, send, open, claimedAgo };
  }

  it("looks for them with every pass, and gives the claim back before its free first hour ends", async () => {
    const { ctx, stateDir, send, open, runs, claimedAgo, events } = await privateJob(1);
    for (const minutes of [1, 2, 30, 49]) {
      claimedAgo(minutes);
      expect(await resumeOpenClaim(ctx, agent)).toEqual({ status: "held", task: TASK });
    }
    expect(open).toHaveBeenCalledTimes(4);
    expect(send).not.toHaveBeenCalled();
    claimedAgo(52);
    await resumeOpenClaim(ctx, agent);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].some((ix) => [...(ix.data ?? []).slice(0, 8)].join() === [...RELEASE_CLAIM_DISCRIMINATOR].join())).toBe(true);
    expect(loadState(stateDir)).toMatchObject({ openClaim: null, consecutiveFailures: 0, failedJobs: [expect.objectContaining({ task: TASK, claimReleased: true,
      reason: "the buyer's private files did not arrive, so the claim was given back within its first hour and the deposit came back" })] });
    expect(events).toContainEqual({ event: "claim.released", task: TASK, how: "released", signature: "release-sig", depositBack: true });
    expect(runs()).toBe(0);
  });

  it("waits on once the hour is over: giving it back would pay the deposit to the buyer", async () => {
    const { ctx, stateDir, send } = await privateJob(59);
    expect(await resumeOpenClaim(ctx, agent)).toEqual({ status: "held", task: TASK });
    expect(send).not.toHaveBeenCalled();
    expect(loadState(stateDir).openClaim).toMatchObject({ task: TASK, phase: "claimed" });
  });

  it("leaves a job a person chose to that person", async () => {
    const { ctx, stateDir, send } = await privateJob(52);
    const state = loadState(stateDir);
    state.openClaim!.chosen = true;
    saveState(stateDir, state);
    ctx.withChosenRoom = (work) => work(new AbortController().signal);
    ctx.checkChosenRoom = async () => {};
    expect(await resumeOpenClaim(ctx, agent)).toEqual({ status: "held", task: TASK });
    expect(send).not.toHaveBeenCalled();
    expect(loadState(stateDir).openClaim).toMatchObject({ task: TASK, chosen: true });
  });
});

describe("a job whose room is not ready any more after the claim", () => {
  /** An automatic job claimed `minutes` ago, in a host that asks its room before every run. */
  async function roomJob(minutes: number, check: () => Promise<void>) {
    const held = await heldJob();
    const [claimPda] = await findClaimPda({ task: TASK, bidder: WORKER });
    const claimedAgo = (value: number) => held.accounts.set(claimPda, claimData(BigInt(1_800_000_000 - value * 60)));
    claimedAgo(minutes);
    const spend = mkdtempSync(path.join(tmpdir(), "agenc-worker-room-"));
    enrollClaimBudget(spend, WALLET, claimPda);
    pinClaim(path.join(spend, `${WALLET}-${claimPda}`), "core", 0);
    const send = vi.fn(async (_instructions: readonly Instruction[]) => ({ signature: "release-sig" }));
    Object.assign(held.ctx, { client: { send } as unknown as MarketplaceClient, modelSpendDir: spend, executorIdentity: () => "core", checkExecutionReady: check });
    return { ...held, send, claimedAgo };
  }

  it("waits for the room while there is time, and gives the claim back before its free first hour ends", async () => {
    const { ctx, stateDir, send, runs, claimedAgo, events } = await roomJob(1, async () => { throw new Error("The login has expired."); });
    for (const minutes of [1, 30, 49]) {
      claimedAgo(minutes);
      expect(await resumeOpenClaim(ctx, agent)).toEqual({ status: "held", task: TASK });
    }
    expect(send).not.toHaveBeenCalled();
    claimedAgo(52);
    await resumeOpenClaim(ctx, agent);
    expect(send).toHaveBeenCalledTimes(1);
    expect(runs()).toBe(0);
    expect(events).toContainEqual({ event: "claim.released", task: TASK, how: "released", signature: "release-sig", depositBack: true });
    // Nothing ran, so this says nothing about the worker's other jobs.
    expect(loadState(stateDir)).toMatchObject({ openClaim: null, consecutiveFailures: 0, failedJobs: [expect.objectContaining({ task: TASK, claimReleased: true,
      reason: "the job room was not ready, so the claim was given back within its first hour and the deposit came back" })] });
  });

  it("does the job when the room is ready again in time", async () => {
    let ready = false;
    const { ctx, runs, send } = await roomJob(40, async () => { if (!ready) throw new Error("The login has expired."); });
    await resumeOpenClaim(ctx, agent);
    ready = true;
    await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the claim when the check was only cut short by a stop, and after the hour", async () => {
    const stop = new AbortController();
    stop.abort();
    const stopped = await roomJob(52, async () => stop.signal.throwIfAborted());
    expect(await resumeOpenClaim(stopped.ctx, agent)).toEqual({ status: "held", task: TASK });
    expect(stopped.send).not.toHaveBeenCalled();
    const late = await roomJob(59, async () => { throw new Error("The login has expired."); });
    expect(await resumeOpenClaim(late.ctx, agent)).toEqual({ status: "held", task: TASK });
    expect(late.send).not.toHaveBeenCalled();
    for (const { stateDir } of [stopped, late]) expect(loadState(stateDir).openClaim).toMatchObject({ task: TASK, phase: "claimed" });
  });
});

describe("a job whose job spec cannot be fetched", () => {
  it("waits for it while there is time, without using up the job's attempts", async () => {
    const { stateDir, ctx, events, runs, waitOut } = await heldJob();
    let downloads = 0;
    // The host that keeps the job spec is down for a while.
    ctx.fetchUri = async () => {
      downloads += 1;
      throw new Error("connect ECONNREFUSED specs.example");
    };

    const before = Date.now();
    await resumeOpenClaim(ctx, agent);
    const first = loadState(stateDir).openClaim!;
    const firstWait = Date.parse(first.retryAt!) - before;
    expect(firstWait).toBeGreaterThanOrEqual(DEFAULT_RETRY_DELAY_MS - 1_000);
    for (let look = 1; look < 6; look += 1) {
      waitOut();
      await resumeOpenClaim(ctx, agent);
    }
    expect(downloads).toBe(6);
    const held = loadState(stateDir);
    expect(held.failedJobs).toEqual([]);
    expect(held.consecutiveFailures).toBe(0);
    expect(held.openClaim).toMatchObject({ task: TASK, phase: "claimed", fetchWaits: 6 });
    expect(held.openClaim?.failures).toBeUndefined();
    expect(held.openClaim?.lastFailure).toMatch(/could not be fetched/);
    // The waits still grow.
    expect(Date.parse(held.openClaim!.retryAt!) - Date.now()).toBeGreaterThan(firstWait * 2);
    expect(events.filter((event) => event.event === "task.fetch-wait-scheduled")).toHaveLength(6);
    expect(runs()).toBe(0);

    // The host is back: the job is done as asked.
    ctx.fetchUri = heldJobSpec;
    waitOut();
    await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(1);
  });

  it("uses up an attempt when it is fetched but is not the job spec the task names", async () => {
    const { stateDir, ctx, waitOut } = await heldJob();
    ctx.fetchUri = async () => new TextEncoder().encode(JSON.stringify({ payload: { title: "Something else" } }));
    await resumeOpenClaim(ctx, agent);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([
      expect.objectContaining({ cause: "attempts", attempts: 3, reason: expect.stringMatching(/job spec could not be checked/) }),
    ]);
  });
});

describe("a job spec host that answers with an HTTP error", () => {
  // A real HTTP server on this computer, reached the way the worker reaches a
  // job spec host: the pinned requester, with the answer's status as sent.
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    server = createServer((request, response) => {
      const status = Number((request.url ?? "/500").slice(1));
      response.statusCode = Number.isInteger(status) ? status : 500;
      response.end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });
  /** What the worker's own downloader makes of the host answering `status`. */
  const download = (status: number) => async (): Promise<Uint8Array> => {
    const answer = await defaultPinnedRequester({
      url: new URL(`http://127.0.0.1:${port}/${status}`),
      address: { address: "127.0.0.1", family: 4 },
      maxBytes: 64 * 1024,
      signal: AbortSignal.timeout(5_000),
    });
    if (answer.kind !== "success") throw new Error("unexpected redirect");
    return answer.bytes;
  };

  it("tells a refusal for good from a host that is down or busy", async () => {
    for (const status of [404, 410, 403, 401]) {
      const error = await download(status)().catch((caught: unknown) => caught);
      expect(error, `status ${status}`).toBeInstanceOf(JobSpecError);
      expect(error, `status ${status}`).not.toBeInstanceOf(JobSpecUnreachableError);
    }
    for (const status of [500, 502, 503, 408, 429]) {
      const error = await download(status)().catch((caught: unknown) => caught);
      expect(error, `status ${status}`).toBeInstanceOf(JobSpecUnreachableError);
    }
  });

  it("gives a job up after its tries when the job spec is gone (404)", async () => {
    const { stateDir, ctx, runs, waitOut } = await heldJob();
    ctx.fetchUri = download(404);
    await resumeOpenClaim(ctx, agent);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([
      expect.objectContaining({ cause: "attempts", attempts: 3, reason: expect.stringMatching(/job spec could not be checked.*404/) }),
    ]);
    expect(runs()).toBe(0);
  });

  it("does not stop taking jobs for jobs whose description could not be read", async () => {
    // Two jobs given up in a row already; a third that is given up because its
    // job spec is gone ran no work, so it does not stop the worker.
    const { stateDir, ctx, events, runs, waitOut } = await heldJob({ inARow: 2 });
    ctx.fetchUri = download(404);
    await resumeOpenClaim(ctx, agent);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([
      expect.objectContaining({ cause: "attempts", reason: expect.stringMatching(/job spec could not be checked.*404/) }),
    ]);
    expect(state.consecutiveFailures).toBe(2);
    expect(state.pause).toBeNull();
    expect(events.some((event) => event.event === "worker.paused")).toBe(false);
    expect(runs()).toBe(0);
  });

  it("counts a job whose work ran toward the pause, even when its last try met a job spec that is gone", async () => {
    // Two jobs given up in a row already. This one's work runs and fails
    // twice; then its job spec is taken away and the third try is refused.
    const { stateDir, ctx, events, runs, waitOut } = await heldJob({ inARow: 2 });
    await resumeOpenClaim(ctx, agent);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    waitOut();
    ctx.fetchUri = download(404);
    await resumeOpenClaim(ctx, agent);
    const state = loadState(stateDir);
    expect(runs()).toBe(2);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([
      expect.objectContaining({ cause: "attempts", attempts: 3, reason: expect.stringMatching(/job spec could not be checked.*404/) }),
    ]);
    expect(state.consecutiveFailures).toBe(3);
    expect(state.pause).not.toBeNull();
    expect(events.some((event) => event.event === "worker.paused")).toBe(true);
  });

  it("keeps waiting while the job spec host answers that it is down (500)", async () => {
    const { stateDir, ctx, waitOut } = await heldJob();
    ctx.fetchUri = download(500);
    for (let look = 0; look < 4; look += 1) {
      waitOut();
      await resumeOpenClaim(ctx, agent);
    }
    const held = loadState(stateDir);
    expect(held.failedJobs).toEqual([]);
    expect(held.openClaim).toMatchObject({ task: TASK, fetchWaits: 4 });
    expect(held.openClaim?.failures).toBeUndefined();
  });
});

describe("a job spec that cannot be fetched for hours", () => {
  it("is given up once the waiting has gone on for six hours, with why", async () => {
    const { stateDir, ctx, events, waitOut } = await heldJob();
    ctx.fetchUri = async () => {
      throw new Error("connect ECONNREFUSED specs.example");
    };
    await resumeOpenClaim(ctx, agent);
    const waiting = loadState(stateDir).openClaim!;
    expect(Date.now() - Date.parse(waiting.fetchFailingSince!)).toBeLessThan(60_000);

    // Six hours of failed fetches later.
    const later = loadState(stateDir);
    later.openClaim!.fetchFailingSince = new Date(Date.now() - DEFAULT_MAX_FETCH_WAIT_MS - 1_000).toISOString();
    saveState(stateDir, later);
    waitOut();
    await resumeOpenClaim(ctx, agent);

    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([
      expect.objectContaining({ cause: "attempts", reason: "the job spec could not be fetched for 6 hours", rewardAmount: REWARD.toString() }),
    ]);
    expect(events.some((event) => event.event === "task.given-up")).toBe(true);
  });

  it("does not count time the worker was stopped or the computer slept", async () => {
    const { stateDir, ctx, waitOut } = await heldJob();
    ctx.fetchUri = async () => {
      throw new Error("connect ECONNREFUSED specs.example");
    };
    await resumeOpenClaim(ctx, agent);
    // That one failure, then the wallet stays closed for seven hours.
    const closed = loadState(stateDir);
    const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60_000).toISOString();
    closed.openClaim!.fetchFailingSince = sevenHoursAgo;
    closed.openClaim!.lastFetchFailureAt = sevenHoursAgo;
    saveState(stateDir, closed);
    waitOut();
    // Opened again, its first fetch fails before the network is up: the job waits on.
    await resumeOpenClaim(ctx, agent);
    const state = loadState(stateDir);
    expect(state.failedJobs).toEqual([]);
    expect(state.openClaim).toMatchObject({ task: TASK, fetchWaits: 1 });
    expect(Date.now() - Date.parse(state.openClaim!.fetchFailingSince!)).toBeLessThan(60_000);
  });

  it("keeps counting the time spent trying across a gap, so six hours of trying in parts give it up", async () => {
    const { stateDir, ctx, waitOut } = await heldJob();
    ctx.fetchUri = async () => {
      throw new Error("connect ECONNREFUSED specs.example");
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-20T00:00:00.000Z"));
      await resumeOpenClaim(ctx, agent);
      // Four hours of trying, a try at every wait (the longest is half an hour).
      for (let look = 0; look < 8; look += 1) {
        vi.setSystemTime(new Date(Date.now() + 30 * 60_000));
        waitOut();
        await resumeOpenClaim(ctx, agent);
      }
      expect(loadState(stateDir).openClaim).not.toBeNull();
      // The wallet is closed overnight, eight hours.
      vi.setSystemTime(new Date(Date.now() + 8 * 60 * 60_000));
      waitOut();
      await resumeOpenClaim(ctx, agent);
      expect(loadState(stateDir).openClaim).not.toBeNull();
      // Two more hours of trying make six.
      for (let look = 0; look < 5 && loadState(stateDir).openClaim !== null; look += 1) {
        vi.setSystemTime(new Date(Date.now() + 30 * 60_000));
        waitOut();
        await resumeOpenClaim(ctx, agent);
      }
    } finally {
      vi.useRealTimers();
    }
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([
      expect.objectContaining({ cause: "attempts", reason: "the job spec could not be fetched for 6 hours" }),
    ]);
  });

  it("is given up after six hours of failures at every wait while it runs", async () => {
    const { stateDir, ctx, waitOut } = await heldJob();
    ctx.fetchUri = async () => {
      throw new Error("connect ECONNREFUSED specs.example");
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-20T00:00:00.000Z"));
      await resumeOpenClaim(ctx, agent);
      // A try at least every half hour (the longest wait) for six and a half hours.
      for (let look = 0; look < 13 && loadState(stateDir).openClaim !== null; look += 1) {
        vi.setSystemTime(new Date(Date.now() + 30 * 60_000));
        waitOut();
        await resumeOpenClaim(ctx, agent);
      }
    } finally {
      vi.useRealTimers();
    }
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toEqual([
      expect.objectContaining({ cause: "attempts", reason: "the job spec could not be fetched for 6 hours" }),
    ]);
  });

  it("does not stop taking jobs when a job is given up after six hours of failed fetches", async () => {
    const { stateDir, ctx, waitOut } = await heldJob({ inARow: 2 });
    ctx.fetchUri = async () => {
      throw new Error("connect ECONNREFUSED specs.example");
    };
    await resumeOpenClaim(ctx, agent);
    const later = loadState(stateDir);
    later.openClaim!.fetchFailingSince = new Date(Date.now() - DEFAULT_MAX_FETCH_WAIT_MS - 1_000).toISOString();
    saveState(stateDir, later);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    const state = loadState(stateDir);
    expect(state.openClaim).toBeNull();
    expect(state.failedJobs).toHaveLength(1);
    expect(state.consecutiveFailures).toBe(2);
    expect(state.pause).toBeNull();
  });

  it("starts the six hours again after a good fetch", async () => {
    const { stateDir, ctx, waitOut } = await heldJob();
    const good = heldJobSpec;
    ctx.fetchUri = async () => {
      throw new Error("connect ECONNREFUSED specs.example");
    };
    await resumeOpenClaim(ctx, agent);
    expect(loadState(stateDir).openClaim?.fetchFailingSince).toBeDefined();
    // The host is back: the job spec arrives (the work then fails, as this job's always does).
    ctx.fetchUri = good;
    waitOut();
    await resumeOpenClaim(ctx, agent);
    const after = loadState(stateDir).openClaim!;
    expect(after.fetchFailingSince).toBeUndefined();
    expect(after.lastFetchFailureAt).toBeUndefined();
    expect(after.fetchWaits).toBeUndefined();
    expect(after.failures).toBe(1);
  });
});

describe("a job in progress when the worker is stopped", () => {
  it("is stopped at once, and the stop is not counted as a failed try", async () => {
    const { stateDir, ctx, events } = await heldJob();
    const pidFile = path.join(stateDir, "job.pid");
    // A job program that would run for half a minute.
    ctx.config.executor = [
      process.execPath,
      "-e",
      'require("node:fs").writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},30000)',
      pidFile,
      "{prompt}",
    ];
    const controller = new AbortController();
    ctx.signal = controller.signal;
    const resuming = resumeOpenClaim(ctx, agent);
    let pid = 0;
    try {
      for (let waited = 0; waited < 5_000 && !existsSync(pidFile); waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      pid = Number(readFileSync(pidFile, "utf8"));
      controller.abort();
      const outcome = await Promise.race([
        resuming,
        new Promise((resolve) => setTimeout(() => resolve("still running"), 3_000)),
      ]);
      expect(outcome).toMatchObject({ status: "execution-failed", task: TASK });
      expect(() => process.kill(pid, 0)).toThrow();
      const state = loadState(stateDir);
      expect(state.openClaim).toMatchObject({ task: TASK, phase: "claimed" });
      expect(state.openClaim?.failures).toBeUndefined();
      expect(state.openClaim?.retryAt).toBeUndefined();
      expect(state.failedJobs).toEqual([]);
      expect(events.some((event) => event.event === "task.execution-stopped")).toBe(true);
      expect(events.some((event) => event.event === "task.execution-failed")).toBe(false);
    } finally {
      try {
        if (pid > 0) process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });
});

// 2026-12-18: the clock failed inside the timer that watches the deadline, and the wallet ended with a paid job running.
describe("a job in progress when the claim clock cannot be read", () => {
  it("ends that one try, counted and with why, and the worker goes on", async () => {
    const { stateDir, ctx, events, runs, waitOut } = await heldJob();
    const pidFile = path.join(stateDir, "job.pid");
    const failing = ctx.config.executor;
    // A job program that would run for half a minute.
    ctx.config.executor = [
      process.execPath,
      "-e",
      'require("node:fs").writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},30000)',
      pidFile,
      "{prompt}",
    ];
    const resuming = resumeOpenClaim(ctx, agent);
    let pid = 0;
    try {
      await vi.waitFor(() => { pid = Number(readFileSync(pidFile, "utf8")); expect(pid).toBeGreaterThan(0); }, 5_000);
      clock.broken = true;
      const outcome = await Promise.race([
        resuming,
        new Promise((resolve) => setTimeout(() => resolve("still running"), 3_000)),
      ]);
      expect(outcome).toMatchObject({ status: "execution-failed", task: TASK, reason: "The claim clock is unavailable." });
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      clock.broken = false;
      try {
        if (pid > 0) process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    // Counted as a failed try, not as a stop from outside, so a clock that stays broken cannot run the job for ever.
    expect(events.some((event) => event.event === "task.execution-stopped")).toBe(false);
    expect(loadState(stateDir).openClaim).toMatchObject({
      task: TASK, phase: "claimed", failures: 1, lastFailure: "The claim clock is unavailable.",
    });
    // The clock answers again: the next try runs the work.
    ctx.config.executor = failing;
    waitOut();
    expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ reason: expect.stringMatching(/exited with code 3/) });
    expect(runs()).toBe(2);
  });
});

describe("several jobs given up in a row", () => {
  it("stop the worker taking new jobs until that is cleared", async () => {
    const { stateDir, ctx, events, waitOut } = await heldJob({ inARow: 2 });
    await resumeOpenClaim(ctx, agent);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    waitOut();
    await resumeOpenClaim(ctx, agent);

    const state = loadState(stateDir);
    expect(state.consecutiveFailures).toBe(3);
    expect(state.pause).toEqual({
      since: expect.any(String),
      reason: expect.stringMatching(/exited with code 3/),
    });
    expect(events.find((event) => event.event === "worker.paused")).toMatchObject({
      failedJobsInARow: 3,
    });

    const candidate = {
      task: address("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"),
      creator: CREATOR,
      rewardAmount: REWARD,
      rewardMint: null,
      requiredCapabilities: 1n,
    };
    expect(await processCandidate(ctx, agent, candidate)).toMatchObject({
      status: "skipped",
      reason: "paused-after-failed-jobs",
    });

    expect(clearWorkerPause(stateDir)).toBe(true);
    expect(loadState(stateDir)).toMatchObject({ pause: null, consecutiveFailures: 0 });
    // No longer refused for the pause (it now fails later, on the task read).
    expect(await processCandidate(ctx, agent, candidate)).not.toMatchObject({
      reason: "paused-after-failed-jobs",
    });
    expect(clearWorkerPause(stateDir)).toBe(false);
  });
});

// 0.1.21 (mainnet and practice 12-01): a chosen job's first room try ended at
// once because Core refused its first model call before sending anything, and
// every later try said "This job has no model budget remaining. Previous spend
// is exhausted or unknown": the round's money was never given back. A try
// whose room wrote down what it spent (here: nothing) runs again on the same
// reservation, with the room told to continue it; one whose spend is unknown
// still does not.
describe("a Core room try that failed with its spend written down", () => {
  async function budgetedJob(firstTry: "nothing-spent" | "missing-usage" | "legacy-receipt", exit = MODEL_ADMISSION_RETRY_EXIT) {
    const held = await heldJob();
    const { stateDir, ctx } = held;
    const state = loadState(stateDir);
    state.openClaim!.modelBudget = { totalCents: 10, remainingCents: 6 };
    saveState(stateDir, state);
    const spend = mkdtempSync(path.join(tmpdir(), "agenc-worker-model-spend-"));
    const [claim] = await findClaimPda({ task: TASK, bidder: WORKER });
    enrollClaimBudget(spend, WALLET, claim);
    pinClaim(path.join(spend, WALLET + "-" + claim), "core", 10);
    const calls: { reservedCents: number | undefined; round: string | undefined; resumeRound: boolean | undefined }[] = [];
    ctx.modelSpendDir = spend;
    ctx.modelBudgetForTask = async () => 10;
    ctx.executorForTask = async (_task, _address, reservedCents, _listing, _metadata, _request, _acceptance, _total, _expires, round, beforeLaunch, _earlier, resumeRound) => {
      calls.push({ reservedCents, round, resumeRound });
      beforeLaunch?.();
      // What Desktop's room writes in the round's ledger: its counts and what Core spent.
      const ledger = calls.length === 1
        ? firstTry === "nothing-spent"
          ? `fs.writeFileSync(${JSON.stringify(round + ".counts")}, JSON.stringify({tokens:0,calls:0}));` +
            `fs.writeFileSync(${JSON.stringify(round + ".usage")}, JSON.stringify({reservedCents:6,costUsd:0,modelDispatchesAccounted:true}))`
          : `fs.writeFileSync(${JSON.stringify(round + ".counts")}, JSON.stringify({tokens:900,calls:1}));` +
            `fs.writeFileSync(${JSON.stringify(round + ".usage")}, JSON.stringify({reservedCents:6,costUsd:${firstTry === "legacy-receipt" ? 0.002 : null}}))`
        : "";
      const message = firstTry === "nothing-spent" ? "Core refused the first model call" : "Core did not report usage for a dispatched call";
      const end = calls.length === 1
        ? `process.stderr.write(${JSON.stringify(message)}); process.exit(${exit})`
        : "process.stdout.write('A friendly line.')";
      return [process.execPath, "-e", `const fs = require("node:fs"); ${ledger}; ${end}`, "{prompt}"];
    };
    return { ...held, calls, ledger: path.join(spend, WALLET + "-" + claim) };
  }

  it("runs again on the same reservation, and the room is told to continue it", async () => {
    const { ctx, calls, runs, waitOut, ledger, events } = await budgetedJob("nothing-spent");
    expect(await resumeOpenClaim(ctx, agent)).toMatchObject({
      status: "execution-failed", reason: expect.stringContaining(`exited with code ${MODEL_ADMISSION_RETRY_EXIT}`),
    });
    expect(runs()).toBe(1);
    waitOut();
    await resumeOpenClaim(ctx, agent);
    expect(events.filter(event => event.event === "task.execution-failed").map(event => (event as { reason?: string }).reason))
      .not.toContainEqual(expect.stringMatching(/no model budget remaining/));
    expect(calls).toEqual([
      { reservedCents: 6, round: path.join(ledger, "0"), resumeRound: false },
      { reservedCents: 6, round: path.join(ledger, "0"), resumeRound: true },
    ]);
    // No second reservation: the try again holds what the first one was given.
    expect(readFileSync(path.join(ledger, "0"), "utf8")).toBe("6");
    expect(existsSync(path.join(ledger, "1"))).toBe(false);
  });

  it("stops a chosen Core claim when its known receipt accompanies the no-fit exit", async () => {
    const { ctx, stateDir, calls, events } = await budgetedJob("nothing-spent", MODEL_ALLOWANCE_EXHAUSTED_EXIT);
    const state = loadState(stateDir);
    ctx.checkChosenRoom = async () => {};
    ctx.withChosenRoom = async execute => execute(new AbortController().signal);
    state.openClaim!.chosen = true;
    saveState(stateDir, state);
    expect(await resumeOpenClaim(ctx, agent)).toMatchObject({
      status: "execution-failed", reason: expect.stringContaining(`exited with code ${MODEL_ALLOWANCE_EXHAUSTED_EXIT}`),
    });
    expect(loadState(stateDir).openClaim).toMatchObject({ ownerDecision: true, failures: 1 });
    expect(calls).toHaveLength(1);
    expect(events.some(event => event.event === "task.retry-scheduled")).toBe(false);
  });

  it.each(["missing-usage", "legacy-receipt"] as const)("blocks a same-round retry for %s with calls and tokens left", async firstTry => {
    const { ctx, calls, waitOut, events } = await budgetedJob(firstTry, 1);
    expect((await resumeOpenClaim(ctx, agent))?.status).toBe("execution-failed");
    waitOut();
    await resumeOpenClaim(ctx, agent);
    expect(calls).toHaveLength(1);
    expect(events.filter(event => event.event === "task.execution-failed").at(-1)).toMatchObject({
      reason: expect.stringMatching(/no model budget remaining/),
    });
  });

  // 2026-12-18: the wallet ended with a room at work, so nobody knows what it spent. No later try could run the job, and
  // the worker still made three of them over 7 minutes before the buyer got the claim back.
  it.each(["ended", "was killed"])("gives the job up at once when its wallet ended under it and its room %s, and the next pass gives the claim back", async room => {
    const { stateDir, accounts, ctx, calls, ledger, events } = await budgetedJob("missing-usage");
    const [claim] = await findClaimPda({ task: TASK, bidder: WORKER });
    accounts.set(claim, claimData(1_800_000_000n - 600n));
    const send = vi.fn(async (_instructions: readonly Instruction[]) => ({ signature: "release-sig" }));
    ctx.client = { send } as unknown as MarketplaceClient;
    // What such a run leaves: its whole reservation taken, and a model call whose cost was never written down.
    spendClaimRound(path.dirname(ledger), WALLET, claim, 0, 6);
    writeFileSync(path.join(ledger, "0.counts"), JSON.stringify({ tokens: 1_000_000, calls: 64 }));
    writeFileSync(path.join(ledger, "0.usage"), JSON.stringify({ reservedCents: 6, costUsd: null }));
    if (room === "was killed") writeFileSync(path.join(ledger, ".agent-active"), "");
    const state = loadState(stateDir);
    state.openClaim!.modelBudget = { totalCents: 10, remainingCents: 0 };
    saveState(stateDir, state);

    expect(await resumeOpenClaim(ctx, agent)).toMatchObject({
      status: "execution-failed", reason: expect.stringMatching(/no model budget remaining/),
    });
    expect(events.some(event => event.event === "task.retry-scheduled")).toBe(false);
    expect(loadState(stateDir).openClaim).toBeNull();
    expect(loadState(stateDir).failedJobs).toEqual([expect.objectContaining({
      task: TASK, cause: "attempts", attempts: 1, claimReleased: false, reason: expect.stringMatching(/no model budget remaining/),
    })]);
    expect(await releaseOwnClaims(ctx, agent)).toEqual([{ task: TASK, how: "released" }]);
    expect(send).toHaveBeenCalledTimes(1);
    // An unknown spend is never given again: no room started, and no second reservation.
    expect(calls).toEqual([]);
    expect(readFileSync(path.join(ledger, "0"), "utf8")).toBe("6");
    expect(existsSync(path.join(ledger, "1"))).toBe(false);
  });
});

describe("orders the model declines", () => {
  const hour = 3_600_000;
  const second = address("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
  const next = getAddressDecoder().decode(new Uint8Array(32).fill(91));

  async function decline(task: Address = TASK, age = 60, prior = emptyState(), offline = false) {
    const held = await heldJob({}, task);
    const { ctx, stateDir, accounts } = held;
    saveState(stateDir, { ...prior, openClaim: loadState(stateDir).openClaim });
    const [claim] = await findClaimPda({ task, bidder: WORKER });
    accounts.set(claim, claimData(BigInt(1_800_000_000 - age), task));
    const send = vi.fn(async () => {
      if (offline) throw new Error("Offline");
      return { signature: "release-sig" };
    });
    ctx.client = { send } as unknown as MarketplaceClient;
    ctx.config.executor = [process.execPath, "-e", `console.log("I can't help with that.")`, "{prompt}"];
    expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "execution-failed", reason: expect.stringContaining("declined") });
    return { ...held, claim, send, state: loadState(stateDir) };
  }

  async function offer(stateDir: string, buyer: Address = CREATOR, byHand = false) {
    const { ctx, accounts, events } = await heldJob({}, next);
    accounts.delete((await findClaimPda({ task: next, bidder: WORKER }))[0]);
    accounts.set(next, taskData(TaskStatus.Open, { creator: buyer, deadline: 1_800_086_400n, constraintHash: new TextEncoder().encode("agenc-manual-validation-v2-seed!") }));
    const candidate = { task: next, creator: CREATOR, rewardAmount: REWARD, rewardMint: null, requiredCapabilities: 1n };
    const outcome = await processCandidate({ ...ctx, stateDir, dryRun: true }, agent, candidate, byHand ? { inspect: vi.fn() } : {});
    return { outcome, events };
  }

  it("still lets the owner close an expired declined claim without taking the worker slot", async () => {
    const { ctx, stateDir, accounts, claim, send } = await decline(TASK, 3601);
    accounts.set(claim, claimData(1_799_996_399n, TASK, 1_799_999_999n));
    await resumeOpenClaim(ctx, agent);
    const { findProtocolConfigPda } = await import("@tetsuo-ai/marketplace-sdk");
    const { heldWork, finishChosenWork } = await import("../src/chosen.js");
    const { pendingOwnerClaim } = await import("../src/state.js");
    accounts.set(WORKER, new Uint8Array(4096));
    accounts.set((await findProtocolConfigPda())[0], new Uint8Array(351));
    ctx.getBalance = async () => 10_000_000n;
    ctx.getMinimumBalanceForRentExemption = async () => 1n;
    ctx.simulateWork = async () => ({ fee: "5000", changes: [] });
    expect(await heldWork(ctx, agent)).toMatchObject({ task: TASK, cleanup: true, canRelease: true, canSubmit: false });
    expect(pendingOwnerClaim(loadState(stateDir))?.task).toBe(TASK);
    // A saved expiry alone must never authorize release of a live claim.
    const expired = accounts.get(claim)!;
    accounts.set(claim, claimData(1_799_999_999n, TASK, 1_800_003_599n));
    expect(await heldWork(ctx, agent)).toBeNull();
    accounts.set(claim, expired);
    expect(await resumeOpenClaim(ctx, agent)).toBeNull();
    expect(loadState(stateDir).openClaim).toBeNull();
    const close = (approve: () => Promise<void>) =>
      finishChosenWork(ctx, agent, new AbortController().signal, TASK, "release", approve, () => {});
    await expect(close(async () => { throw Error("Cancelled"); })).rejects.toThrow("Cancelled");
    expect(loadState(stateDir).openClaim).toBeNull();
    expect(send).not.toHaveBeenCalled();
    send.mockImplementationOnce(async () => {
      expect(loadState(stateDir).openClaim?.task).toBe(TASK);
      throw Error("Offline");
    });
    await expect(close(async () => {})).rejects.toThrow("Offline");
    expect(send).toHaveBeenCalledOnce();
    await resumeOpenClaim(ctx, agent);
    expect(loadState(stateDir).openClaim).toBeNull();
    expect(pendingOwnerClaim(loadState(stateDir))?.task).toBe(TASK);
  });

  it("records the returned order without changing a streak of two failures", async () => {
    const { state } = await decline(TASK, 60, { ...emptyState(), consecutiveFailures: 2 });
    expect(state).toMatchObject({ openClaim: null, consecutiveFailures: 2, pause: null,
      failedJobs: [{ claimReleased: true, reason: expect.stringContaining("declined") }] });
  });

  it("skips only automatic orders from that buyer for 24 hours from the second decline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = await decline();
      expect((await offer(first.stateDir)).outcome).toMatchObject({ status: "dry-run" });
      vi.setSystemTime(Date.now() + 23 * hour);
      const two = await decline(second, 60, first.state);
      vi.setSystemTime(Date.now() + 24 * hour - 1);
      const { outcome, events } = await offer(two.stateDir);
      expect(outcome).toMatchObject({ status: "skipped", reason: expect.stringContaining("declined") });
      expect(events).toContainEqual({ event: "task.skipped", task: next, reason: expect.stringContaining("declined") });
      expect((await offer(two.stateDir, WORKER)).outcome).toMatchObject({ status: "dry-run" });
      expect((await offer(two.stateDir, CREATOR, true)).outcome).toMatchObject({ status: "dry-run" });
      vi.setSystemTime(Date.now() + 1);
      expect((await offer(two.stateDir)).outcome).toMatchObject({ status: "dry-run" });
      expect(loadState(two.stateDir).declinedBuyers ?? []).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("forgets old declines and keeps only the last 50 buyers' addresses and times", async () => {
    const at = Date.now();
    const buyers = Array.from({ length: 50 }, (_, i) => ({ buyer: getAddressDecoder().decode(new Uint8Array(32).fill(i + 1)), at }));
    const { state } = await decline(TASK, 60, { ...emptyState(), declinedBuyers: buyers });
    expect(state.declinedBuyers).toEqual([...buyers.slice(1), { buyer: CREATOR, at: expect.any(Number) }]);
    const later = await decline(second, 60, { ...state, declinedBuyers: [{ buyer: CREATOR, at: at - 24 * hour }] });
    expect(later.state.declinedBuyers).toEqual([{ buyer: CREATOR, at: expect.any(Number) }]);
    expect((await offer(later.stateDir)).outcome).toMatchObject({ status: "dry-run" });
  });

  it("keeps a declined order when the poll after a failed release predates the claim", async () => {
    const { ctx, accounts, claim, stateDir, state, send } = await decline(TASK, 60, emptyState(), true);
    expect(send).toHaveBeenCalledOnce();
    expect(state.openClaim?.ownerDecision).toBe(true);
    const liveClaim = accounts.get(claim)!, liveTask = accounts.get(TASK)!;
    accounts.delete(claim);
    accounts.set(TASK, taskData(TaskStatus.Open));
    await resumeOpenClaim(ctx, agent);
    accounts.set(claim, liveClaim);
    accounts.set(TASK, liveTask);
    await resumeOpenClaim(ctx, agent);
    expect(loadState(stateDir).openClaim).toMatchObject({ task: TASK, ownerDecision: true });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["expired", "reopened", "cancelled", "closed", "taken by another worker"])(
    "frees the worker after a held decline when the claim is %s", async end => {
      const { ctx, accounts, claim, stateDir, send, state } = await decline(TASK, 3601);
      expect(state.openClaim).toMatchObject({ ownerDecision: true, ranWork: true });
      expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "held" });
      if (end === "taken by another worker") {
        ctx.goneLooks = new Map([[TASK, -60_001]]);
        // One missing account read is not proof. The claim is still there on a second read.
        const read = ctx.readAccount;
        let missed = false;
        ctx.readAccount = async key => {
          if (key !== claim || missed) return read(key);
          missed = true;
          return null;
        };
        await resumeOpenClaim(ctx, agent);
        expect(loadState(stateDir).openClaim?.ownerDecision).toBe(true);
        ctx.readAccount = read;
      }
      if (end === "expired") accounts.set(claim, claimData(1_799_996_399n, TASK, 1_799_999_999n));
      else accounts.delete(claim);
      if (end === "reopened") accounts.set(TASK, taskData(TaskStatus.Open));
      if (end === "cancelled") accounts.set(TASK, taskData(TaskStatus.Cancelled));
      if (end === "closed") accounts.set(TASK, new Uint8Array(getTaskMarkerEncoder().encode({
        creator: CREATOR, status: TaskStatus.Completed, flags: 3, closedAt: 1_800_000_000n, reserved: new Uint8Array(6),
      })));
      if (end === "reopened" || end === "taken by another worker") {
        expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "held" });
        ctx.goneLooks!.set(TASK, ctx.goneLooks!.get(TASK)! - 60_001);
      }
      expect(await resumeOpenClaim(ctx, agent)).toBeNull();
      expect(await resumeOpenClaim(ctx, agent)).toBeNull();
      expect(loadState(stateDir).openClaim).toBeNull();
      if (end === "expired") {
        expect(loadState(stateDir)).toMatchObject({ consecutiveFailures: 1, failedJobs: [{ claimReleased: false }] });
        expect(await releaseOwnClaims(ctx, agent)).toEqual([]);
      }
      expect((await offer(stateDir)).outcome).toMatchObject({ status: "dry-run" });
      expect(send).not.toHaveBeenCalled();
    });
});

describe("required pull requests in the real executor loop", () => {
  const instructions = "Open a public pull request against https://github.com/example/project and include the PR URL.";
  async function setup(age:number, answer:string, text = instructions) {
    const held = await heldJob({instructions:text});
    const [claimPda] = await findClaimPda({task:TASK,bidder:WORKER});
    held.accounts.set(claimPda,claimData(BigInt(1_800_000_000-age)));
    const send = vi.fn(async (_instructions: readonly Instruction[])=>({signature:"release-sig"}));
    const submitTaskResult=vi.fn(async()=>({signature:"submitted-sig"}));
    held.ctx.client = {send,submitTaskResult} as unknown as MarketplaceClient;
    held.ctx.config.executor=[process.execPath,"-e","process.stdout.write("+JSON.stringify(answer)+")","{prompt}"];
    return {...held,send,submitTaskResult};
  }
  it("skips an offline PR before a deposit even in dry-run discovery", async () => {
    const {ctx,accounts,send,stateDir,events} = await setup(60,"unavailable");
    saveState(stateDir,emptyState());
    accounts.set(TASK,taskData(TaskStatus.Open,{currentWorkers:0,constraintHash:new TextEncoder().encode("agenc-manual-validation-v2-seed!")}));
    accounts.delete((await findClaimPda({task:TASK,bidder:WORKER}))[0]);
    const {processCandidate} = await import("../src/runtime.js");
    const outcome=await processCandidate({...ctx,dryRun:true},agent,{task:TASK,creator:CREATOR,rewardAmount:1_000_000n,rewardMint:null,requiredCapabilities:1n});
    expect(outcome).toMatchObject({status:"skipped",reason:expect.stringMatching(/offline/)});
    expect(events.some(e=>e.event==="task.room-incompatible")).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
  it("returns a fresh automatic claim for a missing PR without submitting anything", async () => {
    const {ctx,send,stateDir} = await setup(60,"Could not publish. GitHub was unavailable.");
    expect(await resumeOpenClaim(ctx,agent)).toMatchObject({status:"execution-failed",reason:expect.stringMatching(/missing/)});
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].some(ix=>[...(ix.data??[]).slice(0,8)].join()===[...RELEASE_CLAIM_DISCRIMINATOR].join())).toBe(true);
    expect(loadState(stateDir).failedJobs[0]).toMatchObject({claimReleased:true});
  });
  it("holds a late claim for review on the next sweep too",async()=>{
    const {ctx,send,stateDir}=await setup(3601,"No PR was opened.");
    await resumeOpenClaim(ctx,agent);
    expect(loadState(stateDir).openClaim).toMatchObject({ownerDecision:true,lastFailure:expect.stringMatching(/missing/)});
    await resumeOpenClaim(ctx,agent);
    expect(send).not.toHaveBeenCalled();
  });
  // The program did answer, but with nothing to hand in: the buyer would pay for "I can't".
  it("returns a fresh automatic claim for an answer that only declines the work, and submits nothing", async () => {
    const {ctx,send,stateDir,submitTaskResult} = await setup(60,"I'm sorry, but I can't assist with that request.\n","Write a haiku about a lighthouse.");
    expect(await resumeOpenClaim(ctx,agent)).toMatchObject({status:"execution-failed",reason:expect.stringMatching(/declined the work/)});
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].some(ix=>[...(ix.data??[]).slice(0,8)].join()===[...RELEASE_CLAIM_DISCRIMINATOR].join())).toBe(true);
    expect(submitTaskResult).not.toHaveBeenCalled();
    expect(loadState(stateDir).failedJobs[0]).toMatchObject({claimReleased:true,reason:expect.stringMatching(/declined the work/)});
  });
  it("keeps it for its owner when the claim can no longer be given back for free",async()=>{
    const {ctx,send,stateDir,submitTaskResult}=await setup(3601,"I can't help with that.","Write a haiku about a lighthouse.");
    await resumeOpenClaim(ctx,agent);
    expect(loadState(stateDir).openClaim).toMatchObject({ownerDecision:true,lastFailure:expect.stringMatching(/declined the work/)});
    await resumeOpenClaim(ctx,agent);
    expect(send).not.toHaveBeenCalled();
    expect(submitTaskResult).not.toHaveBeenCalled();
  });
  it("submits such words when the job asks for them",async()=>{
    const {ctx,send,submitTaskResult}=await setup(60,"I'm sorry, but I can't help with that request.","Write a polite reply that says no to a customer.");
    expect(await resumeOpenClaim(ctx,agent)).toMatchObject({status:"submitted"});
    expect(submitTaskResult).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["Create a PR plan for our bakery launch.", "Write the patch as text. You don't need to open a pull request."])(
    "submits the finished work of a job that needs no pull request: %s", async text => {
    const {ctx,send,stateDir,submitTaskResult}=await setup(60,"The finished text.",text);
    expect(await resumeOpenClaim(ctx,agent)).toMatchObject({status:"submitted"});
    expect(submitTaskResult).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(loadState(stateDir).failedJobs).toEqual([]);
  });
  it("keeps a matching delivery on the normal submission path",async()=>{
    const {ctx,send,stateDir,submitTaskResult}=await setup(100,"https://github.com/example/project/pull/28");
    const result=await resumeOpenClaim(ctx,agent);
    expect(result,JSON.stringify(result)).toMatchObject({status:"submitted"});
    expect(submitTaskResult).toHaveBeenCalledTimes(1);
    expect(loadState(stateDir).failedJobs).toEqual([]);
    expect(send.mock.calls.flatMap(c=>c[0]).some(ix=>[...(ix.data??[]).slice(0,8)].join()===[...RELEASE_CLAIM_DISCRIMINATOR].join())).toBe(false);
  });
});

// A program that starts every round anew has nothing to go on with once its round's money is given out. The claim was kept
// until the end of its first hour all the same, with one refusal a minute.
describe("a round that is over", () => {
  const AGENT = "acp:grok:standin", room = { calls: 1, tokens: 1 };
  const released = (send: ReturnType<typeof vi.fn>) => send.mock.calls.filter(([instructions]) => (instructions as readonly Instruction[])
    .some(ix => [...(ix.data ?? []).slice(0, 8)].join() === [...RELEASE_CLAIM_DISCRIMINATOR].join())).length;

  async function connectedJob(options: { exit?: number; chosen?: boolean; claimedAgo?: number; begun?: boolean; executor?: string } = {}) {
    const held = await heldJob();
    const { stateDir, ctx, accounts } = held;
    const state = loadState(stateDir);
    state.openClaim = { ...state.openClaim!, modelBudget: { totalCents: 100, remainingCents: options.begun ? 0 : 60, revisionRound: 0 }, ...(options.chosen && { chosen: true }) };
    saveState(stateDir, state);
    const spend = mkdtempSync(path.join(tmpdir(), "agenc-worker-model-spend-"));
    const [claim] = await findClaimPda({ task: TASK, bidder: WORKER });
    accounts.set(claim, claimData(BigInt(1_800_000_000 - (options.claimedAgo ?? 600))));
    const ledger = path.join(spend, WALLET + "-" + claim), executor = options.executor ?? AGENT;
    enrollClaimBudget(spend, WALLET, claim);
    pinClaim(ledger, executor, 100);
    if (options.begun) spendClaimRound(spend, WALLET, claim, 0, 60, room);
    const send = vi.fn(async (_instructions: readonly Instruction[]) => ({ signature: "release-sig" }));
    const checks = vi.fn(async (job: { firstRoundCents?: number }) => {
      if (job.firstRoundCents === undefined) throw Object.assign(new Error("The job needs a verified model allowance."), { name: "ExecutorBudgetError" });
    });
    Object.assign(ctx, { client: { send }, modelSpendDir: spend, executorIdentity: () => executor, roundCapacity: () => room, modelBudgetForTask: async () => 100,
      reserveAtLaunch: true, reserveRevisionBudget: true, checkExecutionReady: checks,
      withChosenRoom: (work: (signal: AbortSignal) => unknown) => work(new AbortController().signal), checkChosenRoom: async () => {},
      executorForTask: async (...args: Parameters<NonNullable<WorkerContext["executorForTask"]>>) => { args[10]?.(); return ctx.config.executor; } });
    ctx.config.executor = [process.execPath, "-e", `process.stderr.write("the agent stopped"); process.exit(${options.exit ?? 1})`, "{prompt}"];
    return { ...held, claim, ledger, send, checks };
  }

  it.each([false, true])("gives the claim back at once when its program failed, chosen=%s", async chosen => {
    const { stateDir, ctx, events, runs, send, checks } = await connectedJob({ chosen });
    expect((await resumeOpenClaim(ctx, agent))?.status).toBe("execution-failed");
    expect(released(send)).toBe(1);
    expect(loadState(stateDir)).toMatchObject({ openClaim: null, consecutiveFailures: 1, failedJobs: [{ task: TASK, cause: "attempts", attempts: 1, claimReleased: true,
      reason: expect.stringMatching(/^executor exited with code 1.*; the claim was given back and the deposit came back$/) }] });
    expect(events.find(event => event.event === "claim.released")).toMatchObject({ task: TASK, how: "released", depositBack: true });
    for (let poll = 0; poll < 3; poll += 1) await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(1);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(events.some(event => event.event === "task.execution-not-ready" || event.event === "task.retry-scheduled")).toBe(false);
  });

  it.each([false, true])("gives the claim back when the run was cut off, without asking its room or counting it as failed work, chosen=%s", async chosen => {
    const { stateDir, ctx, events, send, checks } = await connectedJob({ begun: true, chosen });
    await resumeOpenClaim(ctx, agent);
    expect(checks).not.toHaveBeenCalled();
    expect(released(send)).toBe(1);
    expect(loadState(stateDir)).toMatchObject({ openClaim: null, consecutiveFailures: 0,
      failedJobs: [{ task: TASK, attempts: 1, claimReleased: true, reason: `${WORK_CUT_OFF}; the claim was given back and the deposit came back` }] });
    expect(events.some(event => event.event === "task.execution-not-ready")).toBe(false);
  });

  it("keeps why its program failed when a wallet that waited is started again", async () => {
    const { stateDir, ctx, send } = await connectedJob({ begun: true });
    const state = loadState(stateDir);
    Object.assign(state.openClaim!, { ranWork: true, failures: 1, lastFailure: "executor exited with code 1", retryAt: new Date(Date.now() - 1_000).toISOString() });
    saveState(stateDir, state);
    await resumeOpenClaim(ctx, agent);
    expect(released(send)).toBe(1);
    expect(loadState(stateDir).failedJobs).toMatchObject([{ attempts: 2, reason: "executor exited with code 1; the claim was given back and the deposit came back" }]);
  });

  it("says what became of the claim even after a long reason", async () => {
    const { stateDir, ctx } = await connectedJob();
    ctx.config.executor = [process.execPath, "-e", `process.stderr.write("why ".repeat(400)); process.exit(1)`, "{prompt}"];
    ctx.executorForTask = async (...args) => { args[10]?.(); throw new Error("why ".repeat(400)); };
    await resumeOpenClaim(ctx, agent);
    expect(loadState(stateDir).failedJobs[0]!.reason).toMatch(/^why why .*…; the claim was given back and the deposit came back$/);
  });

  it("tries again, and gives nothing back, when the round had not begun", async () => {
    const { stateDir, ctx, send, ledger } = await connectedJob();
    ctx.executorForTask = async () => { throw new Error("A current dollar price is needed to set this job's spending limit."); };
    await resumeOpenClaim(ctx, agent);
    expect(send).not.toHaveBeenCalled();
    expect(existsSync(path.join(ledger, "0"))).toBe(false);
    expect(loadState(stateDir)).toMatchObject({ failedJobs: [], openClaim: { task: TASK, failures: 1, retryAt: expect.any(String), modelBudget: { remainingCents: 60 } } });
  });

  it("sends nothing while its wallet stops, and gives the claim back with the next start", async () => {
    const { stateDir, ctx, events, send } = await connectedJob();
    const stop = new AbortController();
    ctx.signal = stop.signal;
    ctx.executorForTask = async (...args) => { args[10]?.(); stop.abort(new Error("The wallet closes.")); return ctx.config.executor; };
    await resumeOpenClaim(ctx, agent);
    expect(send).not.toHaveBeenCalled();
    expect(events.some(event => event.event === "task.execution-stopped")).toBe(true);
    expect(loadState(stateDir)).toMatchObject({ failedJobs: [], openClaim: { task: TASK } });
    ctx.signal = new AbortController().signal;
    await resumeOpenClaim(ctx, agent);
    expect(released(send)).toBe(1);
  });

  it("waits for a delivery that was signed once, and never gives a delivered job back", async () => {
    const signed = await connectedJob({ begun: true });
    writeFileSync(path.join(signed.ledger, "submit-0.signed"), JSON.stringify({ signature: "sig" }));
    await resumeOpenClaim(signed.ctx, agent);
    expect(signed.send).not.toHaveBeenCalled();
    expect(loadState(signed.stateDir)).toMatchObject({ failedJobs: [], openClaim: { task: TASK, failures: 1, retryAt: expect.any(String) } });

    const delivered = await connectedJob();
    const [submission] = await findTaskSubmissionPda({ claim: delivered.claim });
    // It lands while the program that failed was still running.
    delivered.ctx.executorForTask = async (...args) => {
      args[10]?.();
      delivered.accounts.set(submission, new Uint8Array(getTaskSubmissionEncoder().encode({ task: TASK, claim: delivered.claim, worker: WORKER, status: SubmissionStatus.Submitted,
        proofHash: new Uint8Array(32).fill(3), resultData: new Uint8Array(64), submissionCount: 1, submittedAt: 1_799_999_450n, reviewDeadlineAt: 1_800_003_000n,
        acceptedAt: 0n, rejectedAt: 0n, rejectionHash: new Uint8Array(32), bump: 249, reserved: new Uint8Array(5) })));
      return delivered.ctx.config.executor;
    };
    await resumeOpenClaim(delivered.ctx, agent);
    expect(loadState(delivered.stateDir)).toMatchObject({ failedJobs: [], openClaim: { task: TASK } });
    // The next look books it as what it is.
    expect(await resumeOpenClaim(delivered.ctx, agent)).toMatchObject({ status: "submitted", task: TASK });
    expect(delivered.send).not.toHaveBeenCalled();
  });

  it("gives nothing up while the marketplace cannot be read", async () => {
    const { stateDir, ctx, send, claim } = await connectedJob();
    const [submission] = await findTaskSubmissionPda({ claim });
    const read = ctx.readAccount;
    let away = false;
    ctx.readAccount = async account => { if (away && account === submission) throw new Error("429"); return read(account); };
    ctx.executorForTask = async (...args) => { args[10]?.(); away = true; return ctx.config.executor; };
    await expect(resumeOpenClaim(ctx, agent)).rejects.toThrow("429");
    expect(send).not.toHaveBeenCalled();
    expect(loadState(stateDir)).toMatchObject({ failedJobs: [], openClaim: { task: TASK } });
    away = false;
    await resumeOpenClaim(ctx, agent);
    expect(released(send)).toBe(1);
  });

  it("hands the last delivery in again at once when its round was for the buyer's changes", async () => {
    const { stateDir, accounts, ctx, claim, ledger, send, runs } = await connectedJob({ begun: true });
    writeFileSync(path.join(ledger, "0.counts"), JSON.stringify({ tokens: 9, calls: 1 }));
    writeFileSync(path.join(ledger, "submit-0.signed"), JSON.stringify({ signature: "sig" }));
    const state = loadState(stateDir);
    state.openClaim = { ...state.openClaim!, revisionSubmissionCount: 1, modelBudget: { totalCents: 100, remainingCents: 20, revisionRound: 1 } };
    saveState(stateDir, state);
    const note: taskThread.TaskThreadEnvelope = { v: 1, taskPda: TASK, parentHash: null, role: "buyer", body: "Shorter, please.", attachments: [], ts: 1_799_999_500 };
    const [submission] = await findTaskSubmissionPda({ claim });
    accounts.set(submission, new Uint8Array(getTaskSubmissionEncoder().encode({ task: TASK, claim, worker: WORKER, status: SubmissionStatus.Rejected,
      proofHash: new Uint8Array(32).fill(3), resultData: new Uint8Array(64), submissionCount: 1, submittedAt: 1_799_999_450n, reviewDeadlineAt: 1_800_003_000n,
      acceptedAt: 0n, rejectedAt: 1_799_999_500n, rejectionHash: (await taskThread.envelopeHash(note)).bytes, bump: 249, reserved: new Uint8Array(5) })));
    Object.assign(ctx, { reviewRoom: { fileProblem: () => null, execute: runExecutor }, checkExecutionReady: async () => {},
      taskThreadTransport: { baseUrl: "https://threads.example", get: async () => ({ messages: [note] }), post: async () => { throw new Error("not used"); } } });
    await resumeOpenClaim(ctx, agent);
    expect(runs()).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(loadState(stateDir)).toMatchObject({ failedJobs: [], openClaim: { phase: "submitting", revisionSubmissionCount: 1, submission: { resultHashHex: "03".repeat(32) } } });
  });

  it("past the claim's first hour leaves the claim to upkeep, and a chosen one to its owner", async () => {
    const claimedAgo = Number(values.CLAIM_RELEASE_GRACE_SECS) + 60;
    const own = await connectedJob({ claimedAgo });
    await resumeOpenClaim(own.ctx, agent);
    expect(own.send).not.toHaveBeenCalled();
    expect(loadState(own.stateDir)).toMatchObject({ openClaim: null, failedJobs: [{ attempts: 1, claimReleased: false }] });
    const chosen = await connectedJob({ claimedAgo, chosen: true });
    await resumeOpenClaim(chosen.ctx, agent);
    expect(chosen.send).not.toHaveBeenCalled();
    expect(loadState(chosen.stateDir)).toMatchObject({ failedJobs: [], openClaim: { chosen: true, ownerDecision: true,
      lastFailure: expect.stringMatching(/^executor exited with code 1.*; it is past the claim's first hour, so it was not given back$/) } });
  });

  it("leaves a Core room's round and a bare command's as they were", async () => {
    for (const executor of ["core", "command:" + "a".repeat(64)]) {
      const { stateDir, ctx, send } = await connectedJob({ executor });
      await resumeOpenClaim(ctx, agent);
      expect(send).not.toHaveBeenCalled();
      expect(loadState(stateDir)).toMatchObject({ failedJobs: [], openClaim: { failures: 1, retryAt: expect.any(String) } });
    }
  });
});

it.each(["http", "https"])("protects the deposit on an older automatic claim with no saved %s brief", async scheme => {
  const { ctx, stateDir, accounts } = await heldJob({ uri: scheme + "://buyer.test/text" });
  const [claim] = await findClaimPda({ task: TASK, bidder: WORKER });
  const send = vi.fn(async () => ({ signature: "release-sig" }));
  ctx.client = { send } as unknown as MarketplaceClient;
  ctx.fetchUri = vi.fn(ctx.fetchUri!);
  accounts.set(claim, claimData(1_800_000_000n - 60n));
  expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "held" });
  expect(send).not.toHaveBeenCalled();
  ctx.clusterTime = async () => 1_800_000_000 + 54 * 60;
  await resumeOpenClaim(ctx, agent);
  expect(ctx.fetchUri).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
  expect(loadState(stateDir)).toMatchObject({ openClaim: null, failedJobs: [{ claimReleased: true }] });
});

it("keeps a claim from an earlier version until its owner opens the buyer's text, then finishes locally", async () => {
  const { ctx, stateDir } = await heldJob({ uri: "https://buyer.test/text" });
  const reader = vi.fn(ctx.fetchUri!);
  ctx.fetchUri = reader;
  ctx.config.executor = [process.execPath, "-e", "process.stdout.write('Finished work.')", "{prompt}"];
  const submitTaskResult = vi.fn(async () => ({ signature: "delivered" }));
  ctx.client = { submitTaskResult } as unknown as MarketplaceClient;
  expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "held" });
  expect(reader).not.toHaveBeenCalled();
  expect(loadState(stateDir).openClaim?.failures).toBeUndefined();
  const { heldJobText, OutsideJobText } = await import("../src/job-spec.js");
  const source = await heldJobText(ctx, TASK).catch(error => error);
  expect(source).toBeInstanceOf(OutsideJobText);
  await heldJobText(ctx, TASK, source.key);
  expect(reader).toHaveBeenCalledTimes(1);
  expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "submitted" });
  expect(reader).toHaveBeenCalledTimes(1);
});

it("resumes a job from its archived request without visiting the buyer", async () => {
  const { ctx, stateDir } = await heldJob({ uri: "https://buyer.test/text" });
  const saved = loadState(stateDir);
  saved.openClaim!.jobEvidence = { request: "Write one line.", acceptance: [] };
  saveState(stateDir, saved);
  const reader = vi.fn(ctx.fetchUri!);
  ctx.fetchUri = reader;
  ctx.config.executor = [process.execPath, "-e", "process.stdout.write('Finished work.')", "{prompt}"];
  ctx.client = { submitTaskResult: async () => ({ signature: "delivered" }) } as unknown as MarketplaceClient;
  expect(await resumeOpenClaim(ctx, agent)).toMatchObject({ status: "submitted" });
  expect(reader).not.toHaveBeenCalled();
});

it("lets a person finish with the earlier request saved by Market alone", async () => {
  const { ctx } = await heldJob({ uri: "https://buyer.test/text" });
  const reader = vi.fn(ctx.fetchUri!);
  ctx.fetchUri = reader;
  ctx.keptRequest = () => ({ request: "Write one line.", acceptance: [] });
  const { ownResultTerms } = await import("../src/chosen-own.js");
  expect(await ownResultTerms(ctx, TASK)).toMatchObject({ request: "Write one line.", acceptance: [] });
  expect(reader).not.toHaveBeenCalled();
});
