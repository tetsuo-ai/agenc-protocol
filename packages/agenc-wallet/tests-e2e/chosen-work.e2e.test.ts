import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { address, getCompiledTransactionMessageDecoder, type Address } from "@solana/kit";
import { ExecutorCapabilityError, ExecutorError, loadState, saveState, WORK_DECLINED } from "@tetsuo-ai/agenc-worker";
import { facade, lighthouse, findAgentPda, findClaimPda, findTaskJobSpecPda, findTaskSubmissionPda, findWorkerStatsPda, getTaskJobSpecDecoder, getAgentRegistrationDecoder, getAgentRegistrationEncoder, getTaskDecoder, getTaskEncoder, getTaskMarkerEncoder, getTaskSubmissionDecoder, SubmissionStatus, TaskStatus, values } from "@tetsuo-ai/marketplace-sdk";
import type { WorkerQuote } from "../src/client/types.js";
import { AGENT_METHODS } from "../src/client/protocol.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

const sleep = vi.hoisted(()=>({ms:0}));
vi.mock("@tetsuo-ai/agenc-worker",async load=>{
  const worker=await load<typeof import("@tetsuo-ai/agenc-worker")>();
  return {...worker,monotonicMs:()=>worker.monotonicMs()+sleep.ms};
});
let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });
const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"],
  mode: "sandboxed" as const, jobRoom:true, isolatedJobRoom:true, timeoutMs: 3000, envAllowlist: [] };

async function setup(ready = async () => {}, tamper = () => false, enabled = () => true, options: NonNullable<Parameters<typeof startWorld>[0]> = {}) {
  world = await startWorld({
    services: services => ({ ...services, resolveAgencUri: (...args) => tamper()
      ? Promise.resolve(new TextEncoder().encode('{"instructions":"changed"}'))
      : services.resolveAgencUri!(...args) }),
    ...options,
    earn: { executor, chosenRoomEnabled: enabled, checkExecutionReady: ready, pollIntervalMs: 100, ...options.earn },
  });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const post = (title: string) => sandbox.postOpenJob({ title, instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  const first = await post("First job");
  const other = await post("Second job");
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 2);
  return { wallet, sandbox, id, task: other.task, first: first.task };
}

async function assertBalances(quote: WorkerQuote, outcome: Pick<WorkerQuote, "balances" | "flows"> = quote) {
  const before = await Promise.all(outcome.balances.map(row => world!.balance(row.account)));
  for (const flow of outcome.flows) {
    expect(flow.amount.usdCents).not.toBeNull();
    expect(flow.to).toBeTruthy();
    expect(flow.from).toBeTruthy();
  }
  expect(await world!.wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  for (const [i, row] of outcome.balances.entries()) {
    expect(row.net.usdCents).not.toBeNull();
    expect(await world!.balance(row.account) - before[i]!).toBe(BigInt(row.net.lamports));
  }
}
const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));
async function completedRoom(id: string, task: string) {
  const wallet = world!.wallet;
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  return eventually(async () => (await wallet.openWork(id)).held?.resultHash);
}

describe("chosen open work", () => {
  it.each(["missing", "closed"])("keeps a claim card on failed or truncated reads until the task is confirmed %s", async end => {
    let target: string | undefined;
    let failure = "";
    let checks = 0;
    const { wallet, id, task } = await setup(undefined, undefined, undefined, {
      chain: base => ({
        ...base,
        async readRawAccounts(keys, slot) {
          const index = keys.findIndex(key => key === target);
          if (index < 0) return base.readRawAccounts(keys, slot);
          checks++;
          if (failure === "429" || failure === "timeout") throw new Error(failure);
          const rows = await base.readRawAccounts(keys, slot);
          if (failure === "missing") rows[index] = null;
          if (failure === "closed") {
            const row = rows[index]!;
            const { creator } = getTaskDecoder().decode(row.data);
            rows[index] = { ...row, data: Uint8Array.from(getTaskMarkerEncoder().encode({
              creator, status: TaskStatus.Cancelled, flags: 0, closedAt: 1n, reserved: new Uint8Array(6),
            })) };
          }
          if (failure === "truncated") rows[index] = { ...rows[index]!, data: rows[index]!.data.slice(0, 12) };
          return rows;
        },
        async readAccountInfo(key) {
          if (key === target && failure) throw new Error(failure);
          return base.readAccountInfo(key);
        },
      }),
    });
    wallet.setPolls({ visible: true, looking: true });
    const quote = await wallet.quoteWork(id, task, "claim");
    target = task;
    const next = async (problem: string) => {
      failure = problem;
      const before = checks;
      world!.clock.now += 61_000;
      const cards = await wallet.readPendingWork();
      expect(checks).toBeGreaterThan(before);
      return cards;
    };
    for (const problem of ["429", "timeout", "truncated"]) expect(await next(problem)).toEqual([quote]);
    await expect(wallet.decideWork(quote.id, true)).rejects.toMatchObject({ code: "NETWORK", retryable: true });
    expect(await next("")).toEqual([quote]);
    expect(await next(end)).toEqual([]);
    await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/no longer available/);
  }, 30_000);

  it.each(["submit", "release"] as const)("keeps the same %s quote when the held claim is truncated", async action => {
    let damaged: string | undefined;
    const { wallet, id, task } = await setup(undefined, undefined, undefined, {
      chain: base => ({
        ...base,
        async readRawAccounts(keys, slot) {
          const rows = await base.readRawAccounts(keys, slot);
          const index = keys.findIndex(key => key === damaged);
          const row = rows[index];
          if (row) rows[index] = { ...row, data: row.data.slice(0, 12) };
          return rows;
        },
      }),
    });
    await completedRoom(id, task);
    const quote = await wallet.quoteWork(id, task, action);
    const [bidder] = await findAgentPda({ agentId: values.hexToBytes(journal(id).agentIdHex!) });
    [damaged] = await findClaimPda({ task: address(task), bidder });
    await expect(wallet.decideWork(quote.id, true)).rejects.toMatchObject({ code: "NETWORK", retryable: true });
    expect(wallet.pendingWork()).toEqual([quote]);
    damaged = undefined;
    await assertBalances(quote);
  }, 30_000);

  it.each(["submit", "release"] as const)("claims only the chosen job, holds its room result and waits for %s", async (action) => {
    const { wallet, id, task, first, sandbox } = await setup();
    expect((await wallet.openWork(id, 0, first)).jobs.map((job) => job.task)).toEqual([first]);
    const q = await wallet.quoteWork(id, task, "claim");
    expect(q.job).toMatchObject({ title: "Second job", deposit: { lamports: "5000000" }, reviewSeconds: 3600 });
    expect(await wallet.quoteWork(id, task, "claim")).toEqual(q);
    expect(wallet.pendingWork()).toEqual([q]);
    await assertBalances(q);
    await expect(wallet.decideWork(q.id, true)).rejects.toThrow();
    const held = await eventually(async () => {
      const job = (await wallet.openWork(id)).held;
      return job?.canSubmit && job;
    });
    expect(held).toMatchObject({ task, preview: "Room output", resultBytes: 11, resultHash: expect.stringMatching(/^[a-f0-9]{64}$/), canRelease: true });
    expect(sandbox.deliveries.size).toBe(0);
    const next = await wallet.quoteWork(id, task, action);
    expect(next.balances.find(row => row.account === next.job.worker)?.net.lamports).toBe(action === "submit" ? "2204040" : "7298760");
    expect(next.flows).toEqual(expect.arrayContaining([expect.objectContaining({ label: action === "submit" ? "Submission rent" : "Claim rent and remaining balance returned" })]));
    await assertBalances(next);
    expect(sandbox.deliveries.size).toBe(action === "submit" ? 1 : 0);
    expect((await wallet.openWork(id)).held).toBeNull();
    expect((await wallet.openWork(id)).jobs.map((job) => job.task)).toContain(first);
  }, 30000);

  // The person's yes covers a claim above the daily amount (owner, 0.1.16 real test 2), so
  // an exhausted allowance is no refusal here; work-allowance-topup.e2e covers that yes.
  it("refuses a failed room self-test, expired approval and disabled earning", async () => {
    const ready = vi.fn(async () => {});
    const { wallet, id, task } = await setup(ready);
    const quote = () => wallet.quoteWork(id, task, "claim");
    const stale = await quote();
    sleep.ms += 300001;
    await expect(wallet.decideWork(stale.id, true)).rejects.toThrow(/expired/);
    sleep.ms = 0;
    const checked = await quote();
    ready.mockRejectedValueOnce(new Error("self-test failed"));
    await expect(wallet.decideWork(checked.id, true)).rejects.toThrow();
    expect((await wallet.openWork(id)).jobs).toHaveLength(2);
    await wallet.setBudget(id, 0);
    const pending = await quote();
    await wallet.setEarn(id, false);
    await expect(wallet.decideWork(pending.id, true)).rejects.toThrow(/Earns/);
    expect(world!.sandbox.deliveries.size).toBe(0);
  }, 30000);

  it("checks the live Take jobs switch again after the claim self-test", async () => {
    let enabled = true;
    let switchAtCheck = false;
    const ready = async () => { if (switchAtCheck) enabled = false; };
    const { wallet, id, task } = await setup(ready, undefined, () => enabled);
    const quote = await wallet.quoteWork(id, task, "claim");
    switchAtCheck = true;
    await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
    switchAtCheck = false;
    enabled = true;
    expect((await wallet.openWork(id)).jobs).toHaveLength(2);
    expect(world!.sandbox.deliveries.size).toBe(0);
  });

  it("rechecks the exact spec and fails closed when its published contents change", async () => {
    let changed = false;
    const { wallet, id, task } = await setup(undefined, () => changed);
    const q = await wallet.quoteWork(id, task, "claim");
    changed = true;
    expect((await wallet.openWork(id)).jobs).toEqual([]);
    await expect(wallet.decideWork(q.id, true)).rejects.toThrow();
    expect(world!.sandbox.deliveries.size).toBe(0);
  });

  it("holds the same room output over restart and refuses a release at the grace boundary", async () => {
    const { wallet, id, task, sandbox } = await setup();
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    await wallet.close();
    world!.wallet = await world!.reopen();
    const restarted = world!.wallet;
    await eventually(async () => (await restarted.openWork(id).catch(() => null))?.held?.canSubmit);
    expect(restarted.pendingWork()).toEqual([]);
    expect(sandbox.deliveries.size).toBe(0);
    sandbox.advanceClock(3600);
    const early = await restarted.quoteWork(id, task, "release");
    expect(early.expiresAt).toBe(world!.clock.now + 1000);
    expect(early.job.depositReturns).toBe(true);
    sandbox.advanceClock(1);
    await expect(restarted.decideWork(early.id, true)).rejects.toThrow(/window|quote/);
    const late = await restarted.quoteWork(id, task, "release");
    expect(late.job).toMatchObject({ canRelease: true, depositReturns: false });
    expect(late.job.releaseWindow?.notice).toContain(`buyer (${late.job.buyer}) gets the deposit`);
    expect(late.afterWindow).toBeUndefined();
    expect(late.balances.find(row => row.account === late.job.worker)?.net.lamports).toBe("2298760");
    expect(late.balances.find(row => row.account === late.job.buyer)?.net.lamports).toBe("5000000");
    await assertBalances(late);
    expect((await restarted.openWork(id)).held).toBeNull();
  });

  it("does not use a fallback executor when restarted without the isolated room", async () => {
    const { wallet, id, task, sandbox } = await setup();
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await wallet.close();
    const called = vi.fn(async () => {});
    world!.wallet = await world!.reopen({ earn: {
      executor, chosenRoomEnabled: () => false, ownJobsOnly: true, checkExecutionReady: called, pollIntervalMs: 30,
    } });
    expect(await world!.wallet.openWork(id)).toMatchObject({ jobs: [], held: { canRelease: true, canSubmit: false } });
    await expect(world!.wallet.quoteWork(id, task, "submit")).rejects.toThrow();
    await new Promise(resolve => setTimeout(resolve, 200));
    await world!.wallet.setEarn(id, false);
    await assertBalances(await world!.wallet.quoteWork(id, task, "release"));
    expect(called).not.toHaveBeenCalled();
    expect(sandbox.deliveries.size).toBe(0);
  });

  it("requires a room for chosen work and keeps owner decisions off agent connections", async () => {
    world = await startWorld({ earn: { executor, ownJobsOnly: true, chosenRoomEnabled: () => true } });
    const { id } = await world.wallet.createAgent("Worker");
    expect(() => world!.wallet.chooseWork(id, true)).toThrow(/room/);
    expect(AGENT_METHODS.filter((m) => m.startsWith("work."))).toEqual(["work.list", "work.quote", "work.write"]);
  });
});

it.each([3600, 3601])("discloses both recipients and reconciles a release landing %i seconds after claim", async delay => {
  let approved = false;
  let verifiedClock = false;
  const { wallet, id, task } = await setup(undefined, undefined, undefined, {
    transport: base => ({ ...base, async sendAndConfirm(tx) {
      if (approved) {
        const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
        if (message.version !== 0) throw new Error("Expected a version 0 release transaction.");
        const guards = message.instructions.filter(ix => message.staticAccounts[ix.programAddressIndex] === lighthouse.LIGHTHOUSE);
        // Generation and claim identity, then clock, claim balance, Rent and dispute flag.
        expect(guards).toHaveLength(6);
        for (const guard of guards) {
          expect(guard.accountIndices).toHaveLength(1);
          expect(guard.accountIndices![0]!).toBeGreaterThanOrEqual(message.header.numSignerAccounts);
        }
        expect(message.staticAccounts[guards[2]!.accountIndices![0]!]).toBe("SysvarC1ock11111111111111111111111111111111");
        verifiedClock = true;
        world!.sandbox.advanceClock(delay);
      }
      return base.sendAndConfirm(tx);
    } }),
  });
  await completedRoom(id, task);
  const quote = await wallet.quoteWork(id, task, "release");
  const { worker, buyer, deposit, releaseWindow, releaseBy } = quote.job;
  expect(quote.job.depositReturns).toBe(true);
  expect(releaseWindow!.notice).toContain(`at or before ${new Date(releaseBy! * 1000).toISOString()}, the worker (${worker}) gets the deposit`);
  expect(releaseWindow!.notice).toContain(`A fresh late release pays the buyer (${buyer})`);
  expect(quote.flows).toContainEqual(expect.objectContaining({ to: worker, amount: deposit }));
  expect(quote.afterWindow).toBeUndefined();
  const before = await world!.balance(buyer);
  approved = true;
  if (delay === 3600) {
    await assertBalances(quote);
    expect(journal(id).failedJobs.find(row => row.task === task)?.claimReleased).toBe(true);
  } else {
    const claim = quote.flows.find(row => row.label === "Claim deposit returned or paid")!.from;
    const held = await world!.balance(claim);
    await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
    expect(await world!.balance(claim)).toBe(held);
    expect(journal(id).openClaim?.task).toBe(task);
  }
  expect(verifiedClock).toBe(true);
  expect(await world!.balance(buyer)).toBe(before);
  if (delay > 3600) {
    approved = false;
    await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
    const fresh = await wallet.quoteWork(id, task, "release");
    expect(fresh.job.depositReturns).toBe(false);
    await assertBalances(fresh);
    expect(await world!.balance(buyer) - before).toBe(BigInt(deposit.lamports));
  }
});

it("refuses an approved release that crosses the boundary while signing, before reserving or sending", async () => {
  let delay = false, broadcasts = 0;
  const { wallet, id, task } = await setup(undefined, undefined, undefined, {
    transport: base => ({ ...base, async getLatestBlockhash() {
      if (delay) world!.sandbox.advanceClock(3601);
      return base.getLatestBlockhash();
    }, async sendAndConfirm(tx) {
      if (delay) broadcasts++;
      return base.sendAndConfirm(tx);
    } }),
  });
  const hash = await completedRoom(id, task);
  const quote = await wallet.quoteWork(id, task, "release");
  delay = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/return window changed/);
  delay = false;
  expect(broadcasts).toBe(0);
  const submit = await wallet.quoteWork(id, task, "submit");
  expect(submit.job.resultHash).toBe(hash);
  expect(submit.dailyRemaining).toEqual(quote.dailyRemaining);
});

function replaceClaimGeneration(task: string) {
  const svm = world!.sandbox.market.svm;
  const raw = svm.getAccount(address(task));
  if (!raw.exists) throw new Error("Missing practice task");
  const data = getTaskDecoder().decode(Uint8Array.from(raw.data));
  const reserved = Buffer.from(data.reserved);
  reserved.writeBigUInt64LE(reserved.readBigUInt64LE(3) + 1n, 3);
  svm.setAccount({ ...raw, data: Uint8Array.from(getTaskEncoder().encode({ ...data, reserved })) } as never);
}

it.each(["generation", "transfers"] as const)("rechecks a submit's %s after uploading and refuses before broadcasting", async change => {
  let afterUpload: (() => void) | undefined;
  let broadcasts = 0;
  let uploading = false;
  const { wallet, sandbox, id, task } = await setup(undefined, undefined, undefined, {
    services: base => ({ ...base, resultUploader: signer => {
      const uploader = base.resultUploader(signer)!;
      return { ...uploader, fetch: async (...args) => {
        const response = await uploader.fetch!(...args);
        uploading = true;
        afterUpload?.();
        return response;
      } };
    } }),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (uploading) broadcasts++;
      return base.sendAndConfirm(tx, guard);
    } }),
  });
  await completedRoom(id, task);
  const quote = await wallet.quoteWork(id, task, "submit");
  const [bidder] = await findAgentPda({ agentId: values.hexToBytes(journal(id).agentIdHex!) });
  const [claim] = await findClaimPda({ task: address(task), bidder });
  const [submission] = await findTaskSubmissionPda({ claim });
  const workerBefore = await world!.balance(quote.job.worker);
  afterUpload = () => {
    if (change === "generation") replaceClaimGeneration(task);
    else {
      const rent = sandbox.market.svm.getRent();
      rent.lamportsPerByteYear -= 1n;
      sandbox.market.svm.setRent(rent);
    }
  };
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(change === "generation" ? /no longer assigned/ : /quote changed/);
  expect(uploading).toBe(true);
  expect(broadcasts).toBe(0);
  expect(await sandbox.chain.readAccount(submission)).toBeNull();
  expect(await world!.balance(quote.job.worker)).toBe(workerBefore);
});

it.each(["claim", "submit", "release", "contest submit", "expired cleanup"] as const)(
  "guards an approved %s against a generation change at landing", async kind => {
  let change: (() => void) | undefined;
  const { wallet, sandbox, id, task: ordinary } = await setup(undefined, undefined, undefined, {
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const mutate = change;
      change = undefined;
      mutate?.();
      return base.sendAndConfirm(tx, guard);
    } }),
  });
  const task = kind === "contest submit" ? (await sandbox.postOpenJob({ title: "Contest", instructions: "Write one line.",
    rewardLamports: 50n * CENT, deadlineSeconds: 7200, settlement: "contest" })).task : ordinary;
  const action = kind === "contest submit" ? "submit" : kind === "expired cleanup" ? "release" : kind;
  if (action !== "claim") await completedRoom(id, task);
  if (kind === "expired cleanup") {
    const held = (await wallet.openWork(id)).held!;
    sandbox.advanceClock(held.expiresAt! - await sandbox.chain.clusterTime() + 1);
  }
  const quote = await wallet.quoteWork(id, task, action);
  if (kind === "expired cleanup") expect(quote.job.cleanup).toBe(true);
  const [bidder] = await findAgentPda({ agentId: values.hexToBytes(journal(id).agentIdHex!) });
  const [claim] = await findClaimPda({ task: address(task), bidder });
  const [submission] = await findTaskSubmissionPda({ claim });
  const claimBefore = await world!.balance(claim);
  change = () => replaceClaimGeneration(task);
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
  expect(change).toBeUndefined();
  expect(await sandbox.chain.readAccount(submission)).toBeNull();
  expect(await world!.balance(claim)).toBe(claimBefore);
});

it("quotes the worker on both sides of the window for a claim protected by a prior dispute", async () => {
  const { wallet, sandbox, id, task } = await setup();
  await completedRoom(id, task);
  const svm = sandbox.market.svm;
  const raw = svm.getAccount(task)!;
  if (!raw.exists) throw new Error("Missing task");
  const data = getTaskDecoder().decode(Uint8Array.from(raw.data));
  const reserved = Uint8Array.from(data.reserved);
  reserved[13] = 1;
  svm.setAccount({ ...raw, data: Uint8Array.from(getTaskEncoder().encode({ ...data, reserved })) } as never);
  const early = await wallet.quoteWork(id, task, "release");
  expect(early.job.releaseWindow?.notice).toContain(`A fresh late release pays the worker (${early.job.worker})`);
  expect(early.afterWindow).toBeUndefined();
  sandbox.advanceClock(3601);
  const late = await wallet.quoteWork(id, task, "release");
  expect(late.job.releaseWindow?.notice).toContain(`The worker (${late.job.worker}) gets the deposit`);
  await assertBalances(late);
});

it("returns residual claim rent to the worker when the balance cannot fund a late deposit", async () => {
  const { wallet, sandbox, id, task } = await setup();
  await completedRoom(id, task);
  const original = await wallet.quoteWork(id, task, "release");
  const claim = original.flows.find(row => row.label === "Claim deposit returned or paid")!.from;
  const svm = sandbox.market.svm;
  const raw = svm.getAccount(address(claim))!;
  if (!raw.exists) throw new Error("Missing claim");
  // One lamport below a full forfeitable deposit, as can happen with a rent change.
  svm.setAccount({ ...raw, lamports: raw.lamports - 1n } as never);
  await expect(wallet.decideWork(original.id, true)).rejects.toThrow();
  const early = await wallet.quoteWork(id, task, "release");
  expect(early.job.deposit.lamports).toBe("0");
  expect(early.afterWindow).toBeUndefined();
  sandbox.advanceClock(3601);
  const buyer = await world!.balance(early.job.buyer);
  const late = await wallet.quoteWork(id, task, "release");
  expect(late.job.depositReturns).toBeNull();
  await assertBalances(late);
  expect(await world!.balance(early.job.buyer)).toBe(buyer);
});

it("charges only the fee and restores the completed result after a landed release fails", async () => {
  let freeze = false;
  let sends = 0;
  const { wallet, sandbox, id, task } = await setup(undefined, undefined, undefined, {
    transport: base => ({ ...base, async sendAndConfirm(tx) {
      if (!freeze) return base.sendAndConfirm(tx);
      sends++;
      const svm = world!.sandbox.market.svm;
      const raw = svm.getAccount(task)!;
      if (!raw.exists) throw new Error("Missing task");
      const data = getTaskDecoder().decode(Uint8Array.from(raw.data));
      svm.setAccount({ ...raw, data: Uint8Array.from(getTaskEncoder().encode({ ...data, status: TaskStatus.Disputed })) } as never);
      try { return await base.sendAndConfirm(tx); }
      finally { svm.setAccount(raw as never); }
    } }),
  });
  const hash = await completedRoom(id, task);
  const refund = await wallet.quoteWork(id, task, "release");
  const buyer = await world!.balance(refund.job.buyer);
  const worker = await world!.balance(refund.job.worker);
  freeze = true;
  await expect(wallet.decideWork(refund.id, true)).rejects.toThrow();
  freeze = false;
  expect(sends).toBe(1);
  expect(await world!.balance(refund.job.buyer)).toBe(buyer);
  expect(await world!.balance(refund.job.worker)).toBe(worker - 5000n);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  const submit = await wallet.quoteWork(id, task, "submit");
  expect(BigInt(refund.dailyRemaining.lamports) - BigInt(submit.dailyRemaining.lamports)).toBe(5000n);
  expect(submit.job.resultHash).toBe(hash);
  expect(sandbox.deliveries.size).toBe(0);
  await assertBalances(submit);
});

it("refunds a provably unused submission reservation and requires a new approval for a second send", async () => {
  let refuse = false;
  let attempts = 0;
  const { wallet, id, task } = await setup(undefined, undefined, undefined, {
    transport: base => ({ ...base, async sendAndConfirm(tx) {
      if (refuse) { attempts++; throw new Error("dropped before broadcast"); }
      return base.sendAndConfirm(tx);
    } }),
  });
  await completedRoom(id, task);
  const original = await wallet.quoteWork(id, task, "submit");
  refuse = true;
  await expect(wallet.decideWork(original.id, true)).rejects.toThrow();
  // Its blockhash still valid, the dropped send is not known not to land (0.1.24): no second signature, and the
  // Submit comes back once its blockhash runs out and the chain proves it.
  world!.sandbox.market.expireBlockhash();
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  await expect(wallet.decideWork(original.id, true)).rejects.toThrow();
  const retry = await wallet.quoteWork(id, task, "submit");
  expect(retry.dailyRemaining).toEqual(original.dailyRemaining);
  expect(retry.id).not.toBe(original.id);
  expect(attempts).toBe(1);
  refuse = false;
  await assertBalances(retry);
});

it("recognizes a signed release after losing its response and restarting", async () => {
  let lose = false;
  const { wallet, id, task } = await setup(undefined, undefined, undefined, {
    chain: base => ({ ...base, workOutcome: receipt => lose ? Promise.resolve("pending") : base.workOutcome!(receipt) }),
    transport: base => ({ ...base, async sendAndConfirm(tx) {
      const result = await base.sendAndConfirm(tx);
      if (lose) throw new Error("connection closed after confirming");
      return result;
    } }),
  });
  await completedRoom(id, task);
  const release = await wallet.quoteWork(id, task, "release");
  lose = true;
  await expect(wallet.decideWork(release.id, true)).rejects.toThrow();
  expect(journal(id).openClaim?.chosenAttempt?.signature).toBeTruthy();
  await wallet.close();
  lose = false;
  world!.wallet = await world!.reopen();
  await eventually(async () => !journal(id).openClaim);
  expect(journal(id).failedJobs.find(row => row.task === task)).toMatchObject({ chosen: true, cause: "released", claimReleased: true });
});

it("says plainly that the agent gave a job back, and gives the room's own refusal instead of a retry", async () => {
  let refuse = false;
  const { wallet, id, task, first } = await setup(async () => {
    if (refuse) throw new ExecutorCapabilityError("This job needs tools the selected room cannot use.");
  });
  await completedRoom(id, task);
  await assertBalances(await wallet.quoteWork(id, task, "release"));
  expect((await wallet.openWork(id, 0, task)).eligibility).toEqual({ task, code: "released", retryable: false,
    message: "This agent gave this job back, so it cannot take the same job again." });
  refuse = true;
  for (let ask = 0; ask < 2; ask++)
    expect((await wallet.openWork(id, 0, first)).eligibility).toEqual({ task: first, code: "room", retryable: true,
      message: "This job needs tools the selected room cannot use." });
});

// 0.1.22 F2: the same agent asked to take a job again answered "This job is no longer available for that action."
// The claim says why it cannot, as the list does, and whether trying again can help.
it("answers a claim it cannot make with the list's own reason and whether to try again", async () => {
  let refuse = false;
  const { wallet, id, task, first } = await setup(async () => {
    if (refuse) throw new ExecutorCapabilityError("This job needs tools the selected room cannot use.");
  });
  await completedRoom(id, task);
  expect((await wallet.openWork(id, 0, task)).eligibility).toMatchObject({ code: "held", message: "You already took this job." });
  await expect(wallet.quoteWork(id, task, "claim")).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "You already took this job." });
  await expect(wallet.quoteWork(id, first, "claim")).rejects.toMatchObject({ code: "NOT_ALLOWED", retryable: true,
    message: "Finish or release the worker's current job before choosing another." });
  await assertBalances(await wallet.quoteWork(id, task, "release"));
  await expect(wallet.quoteWork(id, task, "claim")).rejects.toMatchObject({ code: "NOT_ALLOWED", retryable: false,
    message: "This agent gave this job back, so it cannot take the same job again." });
  refuse = true;
  await expect(wallet.quoteWork(id, first, "claim")).rejects.toMatchObject({ code: "NOT_ALLOWED", retryable: true,
    message: "This job needs tools the selected room cannot use." });
  expect(wallet.pendingWork()).toEqual([]);
});

// 0.1.23: on the PC the ChatGPT plan room's check refused a take of T10 before any money moved, and the chat read
// "Market could not verify this task or simulate the claim. Try again." The room refused it: its list and its claim
// say so (the host says what the room's check found), and so does a yes the room refuses after the quote.
it("says the room refused a take its check stopped, at the list, the claim and the yes, never that the task could not be verified", async () => {
  let refuse: Error | null = null;
  const { wallet, id, task, first } = await setup(async () => { if (refuse) throw refuse; });
  const said = { code: "NOT_ALLOWED", retryable: true, message: "The selected room cannot take this job." };
  refuse = new Error("self-test failed");
  expect(await wallet.openWork(id)).toMatchObject({ jobs: [], roomFailure: said.message });
  expect((await wallet.openWork(id, 0, task)).eligibility).toEqual({ task, code: "room", retryable: true, message: said.message });
  await expect(wallet.quoteWork(id, task, "claim")).rejects.toMatchObject(said);
  // A check program that exited with the seller's-setup code is kept for the job; its exit line is never the words.
  refuse = new ExecutorError("executor exited with code 78 — task execution failed, nothing submitted", { exitCode: 78, signal: null, reason: "exit" });
  for (let ask = 0; ask < 2; ask++)
    expect((await wallet.openWork(id, 0, first)).eligibility).toEqual({ task: first, code: "room", retryable: true, message: said.message });
  await expect(wallet.quoteWork(id, first, "claim")).rejects.toMatchObject(said);
  // The room passed when the card was made and refused at the yes: nothing was signed, and the yes says why.
  refuse = null;
  const quote = await wallet.quoteWork(id, task, "claim");
  refuse = new Error("self-test failed");
  await expect(wallet.decideWork(quote.id, true)).rejects.toMatchObject(said);
  expect(journal(id).openClaim ?? null).toBeNull();
  expect(world!.sandbox.deliveries.size).toBe(0);
  refuse = null;
  expect((await wallet.openWork(id, 0, task)).jobs.map(job => job.task)).toEqual([task]);
});

// 0.1.22 B2: a chosen job whose program exited 78 (the seller's AI key had no credits) kept its claim and read
// "Your agent is working on this job." until its free first hour was gone.
const cannotRun = { executor: { ...executor, argv: [process.execPath, "-e", "process.exit(78)", "{prompt}"] } };

it("gives a chosen job its seller's setup cannot run back in its first hour, with the deposit, and says why", async () => {
  const { wallet, id, task } = await setup(undefined, undefined, undefined, { earn: cannotRun });
  const claim = await wallet.quoteWork(id, task, "claim");
  const before = await world!.balance(claim.job.worker);
  await wallet.decideWork(claim.id, true);
  const given = await eventually(async () => journal(id).failedJobs.find(row => row.task === task) ?? null);
  expect(given).toMatchObject({ chosen: true, cause: "attempts", attempts: 1, claimReleased: true });
  expect(journal(id).openClaim).toBeNull();
  // Network fees and the worker's first record are all it cost: the deposit and the claim's rent came back.
  expect(before - await world!.balance(claim.job.worker)).toBeLessThan(BigInt(claim.job.deposit.lamports));
  const said = "Your agent could not do this job: the AI model for paid jobs could not run it. It was given back and the deposit came back.";
  const row = (await wallet.listJobs({ role: "working" }, true)).find(job => job.task === task)!;
  expect(row).toMatchObject({ status: "failed", statusText: said });
  expect((await wallet.getJob(row.id, true)).statusText).toBe(said);
  // Its list says why the agent cannot take it again, and so does a claim of it (F2).
  expect((await wallet.openWork(id, 0, task)).eligibility).toEqual({ task, code: "released", retryable: false,
    message: "This agent gave this job back, so it cannot take the same job again." });
  await expect(wallet.quoteWork(id, task, "claim")).rejects.toMatchObject({ code: "NOT_ALLOWED", retryable: false,
    message: "This agent gave this job back, so it cannot take the same job again." });
}, 30000);

it("keeps such a job for its owner past the first hour, says what giving it back does now, and never runs it again", async () => {
  let agent = "";
  let late = false;
  // The room starts the job only after the claim's first hour: the clock moves on as its run is checked.
  const ready = async () => {
    if (!late && agent && journal(agent).openClaim?.phase === "claimed") { late = true; world!.sandbox.advanceClock(3601); }
  };
  const { wallet, id, task } = await setup(ready, undefined, undefined, { earn: cannotRun });
  agent = id;
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  await eventually(async () => journal(id).openClaim?.ownerDecision === true);
  expect(late).toBe(true);
  expect(journal(id).openClaim).toMatchObject({ chosen: true, failures: 1, lastFailure: expect.stringMatching(/past the claim's first hour/) });
  expect(journal(id).failedJobs).toEqual([]);
  const said = "Your agent could not do this job: the AI model for paid jobs could not run it. " +
    "It is past its first hour, so giving it back now pays the deposit to the buyer. Give it back in Market.";
  const row = (await wallet.listJobs({ role: "working" }, true)).find(job => job.task === task)!;
  expect(row).toMatchObject({ status: "problem", statusText: said });
  expect((await wallet.getJob(row.id, true)).statusText).toBe(said);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(journal(id).openClaim).toMatchObject({ failures: 1, ownerDecision: true });
  // Giving it back is still the owner's, and the quote says the deposit goes to the buyer.
  const release = await wallet.quoteWork(id, task, "release");
  expect(release.job).toMatchObject({ ownerDecision: true, depositReturns: false, canRelease: true });
}, 30000);

it("says when giving such a job back did not go through, and the person can still give it back with the deposit", async () => {
  let agent = "";
  let refuse = false;
  // The network refuses the worker's own release, sent as soon as the room's run fails.
  const ready = async () => { if (agent && journal(agent).openClaim?.phase === "claimed") refuse = true; };
  const { wallet, id, task } = await setup(ready, undefined, undefined, { earn: cannotRun,
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (refuse) throw new Error("connect ECONNREFUSED rpc.example");
      return base.sendAndConfirm(tx, guard);
    } }) });
  agent = id;
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  await eventually(async () => journal(id).openClaim?.ownerDecision === true);
  expect(journal(id).openClaim?.lastFailure).toMatch(/giving the claim back failed$/);
  const row = (await wallet.listJobs({ role: "working" }, true)).find(job => job.task === task)!;
  expect(row).toMatchObject({ status: "problem", statusText: "Your agent could not do this job: the AI model for paid jobs could not run it. " +
    "Giving it back did not go through. Give it back in Market: within its first hour the deposit comes back, later it goes to the buyer." });
  refuse = false;
  const release = await wallet.quoteWork(id, task, "release");
  expect(release.job).toMatchObject({ ownerDecision: true, depositReturns: true });
  await assertBalances(release);
  expect(journal(id).openClaim).toBeNull();
}, 30000);

it("keeps the private approval intact when both public quote responses are modified", async () => {
  const { wallet, id, task } = await setup();
  const quote = await wallet.quoteWork(id, task, "claim");
  const privateCopy = structuredClone(quote);
  for (const item of [quote, wallet.pendingWork()[0]!]) {
    Object.assign(item, { action: "release" });
    Object.assign(item.charge, { lamports: "0" });
    Object.assign(item.job, { task: "another task" });
    Object.assign(item.flows[0]!, { to: "someone else" });
  }
  expect(wallet.pendingWork()).toEqual([privateCopy]);
  // The yes carries out the private copy: this claim, on this task, nothing modified.
  await wallet.setBudget(id, 0);
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(journal(id).openClaim?.task).toBe(task);
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/expired/);
});

it.each(["startup", "turn", "resumed turn"])("revokes the chosen executor during %s and keeps the claim", async stage => {
  const dir = mkdtempSync(path.join(tmpdir(), "chosen-room-"));
  const started = path.join(dir, "started"), turn = path.join(dir, "turn"), stopped = path.join(dir, "stopped");
  const child = `const fs=require("node:fs"); process.on("SIGTERM",()=>{ fs.writeFileSync(${JSON.stringify(stopped)},"off"); process.exit(0) });
    fs.writeFileSync(${JSON.stringify(started)},"self-test"); setTimeout(()=>fs.writeFileSync(${JSON.stringify(turn)},"turn"),${stage === "startup" ? 2000 : 5}); setInterval(()=>{},1000);`;
  let enabled = true;
  const earn = { executor: { ...executor, argv: [process.execPath, "-e", child, "{prompt}"], timeoutMs: 10000 },
    chosenRoomEnabled: () => enabled, checkExecutionReady: async () => {}, pollIntervalMs: 100 };
  const { wallet, id, task } = await setup(undefined, undefined, undefined, { earn });
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  if (stage === "resumed turn") {
    await wallet.close();
    world!.wallet = await world!.reopen({ earn });
  }
  await eventually(async () => existsSync(stage === "startup" ? started : turn));
  enabled = false;
  await eventually(async () => existsSync(stopped));
  if (stage === "startup") expect(existsSync(turn)).toBe(false);
  expect(journal(id).openClaim).toMatchObject({ task, chosen: true });
  expect(journal(id).openClaim?.execution).toBeUndefined();
  expect(world!.sandbox.deliveries.size).toBe(0);
});

it.each(["offline", "invalid"])("holds a chosen claim through %s spec recovery and past the refund window", async kind => {
  let fail = false;
  const { wallet, sandbox, id, task } = await setup(undefined, undefined, undefined, {
    earn: { executor, maxJobAttempts: 1 },
    services: base => ({ ...base, async resolveAgencUri(...args) {
      if (fail) { if (kind === "offline") throw new Error("host offline"); return new TextEncoder().encode("wrong"); }
      return base.resolveAgencUri!(...args);
    } }),
  });
  const claim = await wallet.quoteWork(id, task, "claim");
  await wallet.decideWork(claim.id, true);
  fail = true;
  const buyer = await world!.balance(claim.job.buyer);
  await eventually(async () => !!(journal(id).openClaim?.ownerDecision || journal(id).openClaim?.fetchWaits));
  expect((await wallet.openWork(id)).held).toMatchObject({ canRelease: true, releaseWindow: { phase: "early" } });
  sandbox.advanceClock(3700);
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(journal(id).openClaim).toMatchObject({ chosen: true, task });
  expect(await world!.balance(claim.job.buyer)).toBe(buyer);
  await assertBalances(await wallet.quoteWork(id, task, "release"));
});

it("prices only the shortfall on a pre-funded worker record, in the quote and the funding gate", async () => {
  const { wallet, id, task, sandbox } = await setup();
  const [agent] = await findAgentPda({ agentId: values.hexToBytes(journal(id).agentIdHex!) });
  const [record] = await findWorkerStatsPda({ worker: agent });
  const original = await wallet.quoteWork(id, task, "claim");
  sandbox.fund(record, 1000000n);
  const q = await wallet.quoteWork(id, task, "claim");
  expect(BigInt(q.job.recordRent.lamports)).toBe(BigInt(original.job.recordRent.lamports) - 1000000n);
  expect(q.flows.find(row => row.to === record)?.amount).toEqual(q.job.recordRent);
  const svm = sandbox.market.svm;
  const raw = svm.getAccount(q.job.worker as never)!;
  const reserve = [q.job.deposit, q.job.feeReserve, q.job.rent, q.job.recordRent, q.job.futureRent].reduce((sum, v) => sum + BigInt(v.lamports), 0n);
  svm.setAccount({ ...raw, lamports: reserve - 1n } as never);
  expect((await wallet.openWork(id, 0, task)).jobs).toEqual([]);
  await expect(wallet.decideWork(q.id, true)).rejects.toThrow();
  svm.setAccount({ ...raw, lamports: reserve } as never);
  await assertBalances(await wallet.quoteWork(id, task, "claim"));
});

it("offers direct payment at the worker reputation rate and refuses self-posts and insufficient reputation", async () => {
  const { wallet, sandbox, id } = await setup();
  const self = await wallet.post({ agentId: id, request: "Draw a flower", reward: { usdCents: 20 } });
  expect(self.job.task).toBeTruthy();
  expect((await wallet.openWork(id, 0, self.job.task!)).jobs).toEqual([]);
  await expect(wallet.quoteWork(id, self.job.task!, "claim")).rejects.toThrow();
  const direct = await sandbox.postOpenJob({ title: "Direct", instructions: "Answer", rewardLamports: 50n * CENT, minReputation: 9000, settlement: "auto" });
  expect((await wallet.openWork(id, 0, direct.task)).jobs).toEqual([]);
  const [agent] = await findAgentPda({ agentId: values.hexToBytes(journal(id).agentIdHex!) });
  const raw = sandbox.market.svm.getAccount(agent)!;
  if (!raw.exists) throw new Error("Worker registration missing");
  const before = getAgentRegistrationDecoder().decode(Uint8Array.from(raw.data));
  sandbox.market.svm.setAccount({ ...raw, data: Uint8Array.from(getAgentRegistrationEncoder().encode({ ...before, reputation: 9500 })) } as never);
  const claim = await wallet.quoteWork(id, direct.task, "claim");
  expect(claim.job.direct).toBe(true);
  const task = getTaskDecoder().decode((await sandbox.chain.readAccount(direct.task))!);
  const reward = task.rewardAmount;
  expect(BigInt(claim.job.payout.lamports)).toBe(reward - reward * BigInt(Math.max(1, task.protocolFeeBps - 15)) / 10000n);
  await assertBalances(claim);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  const complete = await wallet.quoteWork(id, direct.task, "submit");
  expect(complete.job.direct).toBe(true);
  expect(complete.flows.find(x => x.label === "Worker payout")?.amount).toEqual(claim.job.payout);
  await assertBalances(complete);
});

it("admits a second contest entrant after submission and names the treasury and selection deadline", async () => {
  const { wallet, sandbox, id } = await setup();
  const { task } = await sandbox.postOpenJob({ title: "Contest", instructions: "Enter", rewardLamports: 50n * CENT, settlement: "contest" });
  await completedRoom(id, task);
  const submission = await wallet.quoteWork(id, task, "submit");
  expect(submission.job.canRelease).toBe(false);
  expect(submission.job.releaseBy).toBeNull();
  await assertBalances(submission);
  const other = await wallet.createAgent("Another worker");
  wallet.chooseWork(other.id, true);
  await wallet.fundAgent(other.id, { usdCents: 2000 });
  await wallet.setPolicy(other.id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, other.id, true);
  await eventually(async () => (await wallet.openWork(other.id).catch(() => null))?.jobs.some(job => job.task === task));
  const entry = await wallet.quoteWork(other.id, task, "claim");
  expect(entry.job).toMatchObject({ contest: true, selectionDeadline: entry.job.deadline + 172800, treasury: submission.job.treasury });
  await assertBalances(entry);
  await expect(wallet.quoteWork(other.id, task, "release")).rejects.toThrow();
  expect(getTaskDecoder().decode((await sandbox.chain.readAccount(task))!).status).toBe(TaskStatus.PendingValidation);
  await eventually(async () => (await wallet.openWork(other.id)).held?.canSubmit);
  const second = await wallet.quoteWork(other.id, task, "submit");
  expect(second.job.preview).toBe("Room output");
  await assertBalances(second);
  for (const workerId of [id, other.id]) {
    const [bidder] = await findAgentPda({ agentId: values.hexToBytes(journal(workerId).agentIdHex!) });
    const [claim] = await findClaimPda({ task, bidder });
    const [submissionPda] = await findTaskSubmissionPda({ claim });
    expect(getTaskSubmissionDecoder().decode((await sandbox.chain.readAccount(submissionPda))!))
      .toMatchObject({ worker: bidder, claim, status: SubmissionStatus.Submitted });
  }
});

it("closes an entry of a contest that was decided early, so that the agent can take other work", async () => {
  const { wallet, sandbox, id, task: other } = await setup();
  const signers = vi.spyOn(sandbox.market, "fundedSigner");
  const { task } = await sandbox.postOpenJob({ title: "Contest", instructions: "Enter", rewardLamports: 50n * CENT, deadlineSeconds: 30 * 86_400, settlement: "contest" });
  const buyer = await signers.mock.results[0]!.value;
  await eventually(async () => (await wallet.openWork(id)).jobs.some(job => job.task === task));
  const entry = await wallet.quoteWork(id, task, "claim");
  await assertBalances(entry);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  // Its result waits for the owner. Somebody else delivers, and the buyer takes that entry long before the deadline.
  const rival = await sandbox.market.fundedSigner(), client = sandbox.chain.clientFor(rival), agentId = values.randomId32();
  signers.mockRestore();
  await client.registerAgent({ authority: rival, agentId, capabilities: 1n, endpoint: "https://rival.invalid", metadataUri: null, stakeAmount: 10_000_000n });
  const [worker] = await findAgentPda({ agentId }), jobSpecHash = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount((await findTaskJobSpecPda({ task }))[0]))!).jobSpecHash;
  await client.claimTaskWithJobSpec({ task, worker, authority: rival, jobSpecHash: Uint8Array.from(jobSpecHash) });
  await client.submitTaskResult({ task, worker, claim: (await findClaimPda({ task, bidder: worker }))[0], authority: rival, proofHash: new Uint8Array(32).fill(3), resultData: new Uint8Array(64).fill(1) });
  await sandbox.chain.clientFor(buyer).send([await facade.acceptTaskResult({ task, worker, creator: buyer, treasury: entry.job.treasury as Address, workerAuthority: rival.address })]);

  const { held } = await eventually(async () => { const page = await wallet.openWork(id).catch(() => null); return page?.held?.cleanup && page; });
  expect(held).toMatchObject({ task, contest: true, canSubmit: false, canRelease: true });
  await expect(wallet.quoteWork(id, task, "submit")).rejects.toThrow();
  const quote = await wallet.quoteWork(id, task, "release");
  expect(quote.job.cleanupRecipient).toBe(entry.job.treasury);
  expect(quote.flows).toEqual(expect.arrayContaining([expect.objectContaining({ to: entry.job.worker, amount: entry.job.rent })]));
  await assertBalances(quote);
  const free = await eventually(async () => { const page = await wallet.openWork(id).catch(() => null); return page && !page.held && page.jobs.length > 0 && page; });
  expect(free.jobs.map(job => job.task)).toContain(other);
}, 60_000);

it("pages a stable set of eligible addresses and reads an exact brief without holding the signing lane", async () => {
  const directRead = new AsyncLocalStorage<boolean>();
  let withheld: string | undefined;
  let unblock!: () => void;
  let enter!: () => void;
  const waiting = new Promise<void>(resolve => { unblock = resolve; });
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const { wallet, sandbox, id, task } = await setup(undefined, undefined, undefined, { chain: base => ({ ...base, gpa: new Proxy(base.gpa, {
    get(target, key) {
      if (directRead.getStore() && key === "getProgramAccounts") throw new Error("Unexpected full scan during an exact lookup");
      return Reflect.get(target, key);
    },
  }) }), services: base => ({
    ...base, async resolveAgencUri(...args) {
      if (withheld && String(args[0]).includes(withheld)) { enter(); await waiting; }
      return base.resolveAgencUri!(...args);
    },
  }) });
  const request = "A".repeat(4500) + " final requirement";
  const acceptance = Array.from({ length: 11 }, (_, i) => String(i) + "B".repeat(320));
  const posted: Awaited<ReturnType<typeof sandbox.postOpenJob>>[] = [];
  for (let i = 0; i < 10; i++) posted.push(await sandbox.postOpenJob({ title: "Row " + i, instructions: "", rewardLamports: 50n * CENT,
    brief: { fullDescription: request, shortDescription: "Short", acceptanceCriteria: acceptance, index: i } }));
  await sandbox.postOpenJob({ title: "Ineligible", instructions: "No", rewardLamports: 80n * CENT, minReputation: 10000 });
  const first = await wallet.openWork(id);
  expect(first.jobs).toHaveLength(10);
  const added = await sandbox.postOpenJob({ title: "New highest", instructions: "Changed order", rewardLamports: 90n * CENT });
  const second = await wallet.openWork(id, first.next!);
  expect(second.next).toBeNull();
  const addresses = [...first.jobs, ...second.jobs].map(x => x.task);
  expect(new Set(addresses).size).toBe(12);
  expect(addresses).not.toContain(added.task);
  expect(addresses).toEqual([...addresses].sort((a, b) => a.localeCompare(b, "en")));
  const exact = await directRead.run(true, () => wallet.openWork(id, 0, posted[0]!.task));
  expect(exact.jobs[0]).toMatchObject({ request, criteria: acceptance });
  const raw = JSON.parse(exact.jobs[0]!.brief);
  expect(raw).toMatchObject({ shortDescription: "Short", index: 0 });
  const hash = await values.canonicalJobSpecHash(raw);
  withheld = hash.hex;
  const slow = wallet.openWork(id, 0, posted[0]!.task);
  try {
    await entered;
    await completedRoom(id, task);
    await assertBalances(await wallet.quoteWork(id, task, "release"));
  } finally { unblock(); }
  expect((await slow).jobs[0]?.task).toBe(posted[0]!.task);
}, 30000);

it("refuses a release when the stock instruction cannot be simulated", async () => {
  const { getReleaseClaimDiscriminatorBytes } = await import("@tetsuo-ai/marketplace-sdk");
  const { wallet, id, task } = await setup(undefined, undefined, undefined, { chain: base => ({
    ...base, simulateWork: (payer, ix) => getReleaseClaimDiscriminatorBytes().every((v, i) => ix.data?.[i] === v)
      ? Promise.resolve(null) : base.simulateWork!(payer, ix),
  }) });
  await completedRoom(id, task);
  expect((await wallet.openWork(id)).held).toMatchObject({ canRelease: false, canSubmit: true });
  await expect(wallet.quoteWork(id, task, "release")).rejects.toThrow();
});

it("retains the signed claim reservation over restart until it proves unused", async () => {
  let drop = false, pending = true;
  const { wallet, id, task } = await setup(undefined, undefined, undefined, {
    transport: base => ({ ...base, async sendAndConfirm(tx) {
      if (drop) throw new Error("no broadcast receipt");
      return base.sendAndConfirm(tx);
    } }),
    chain: base => ({ ...base, workOutcome: receipt => drop && pending ? Promise.resolve("pending") : base.workOutcome!(receipt) }),
  });
  const quote = await wallet.quoteWork(id, task, "claim");
  drop = true;
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
  expect(journal(id).openClaim).toMatchObject({ chosen: true, phase: "claiming", claimTransactionSignature: expect.any(String), claimLastValidBlockHeight: expect.any(String) });
  await wallet.close();
  world!.wallet = await world!.reopen();
  expect((await world!.wallet.openWork(id)).jobs).toEqual([]);
  pending = false;
  world!.sandbox.market.expireBlockhash();
  await eventually(async () => !journal(id).openClaim);
  const retry = await world!.wallet.quoteWork(id, task, "claim");
  expect(retry.dailyRemaining).toEqual(quote.dailyRemaining);
  expect(retry.id).not.toBe(quote.id);
});

it("leaves an exhausted 0.1.15 claim with no ownership flag for an owner decision after restart", async () => {
  const { wallet, id, task } = await setup();
  const quote = await wallet.quoteWork(id, task, "claim");
  await wallet.decideWork(quote.id, true);
  const claim = quote.flows.find(row => row.label === "Claim deposit")!.to;
  await wallet.close();
  const state = journal(id);
  const { claimedAt } = state.openClaim!;
  state.openClaim = null;
  state.failedJobs.push({ task, claimedAt, failedAt: claimedAt, cause: "attempts", reason: "spec unavailable",
    attempts: 3, claimReleased: false });
  // Serialize the old worker's exact disk format, bypassing the new encoder.
  writeFileSync(path.join(world!.dataDir, "earn", id, "state.json"), JSON.stringify(state));
  const balance = await world!.balance(claim);
  world!.wallet = await world!.reopen();
  // Startup runs upkeep before the watcher's first discovery.
  await eventually(async () => (await world!.wallet.openWork(id).catch(() => null))?.held?.canRelease || (await world!.balance(claim)) === 0n);
  expect(await world!.balance(claim)).toBe(balance);
  expect((await world!.wallet.openWork(id)).held).toMatchObject({ task, canSubmit: false, canRelease: true });
  await assertBalances(await world!.wallet.quoteWork(id, task, "release"));
  expect(await world!.balance(claim)).toBe(0n);
});

it.each(["still held", "already closed"] as const)("reconciles a timestamp-only legacy release that is %s", async outcome => {
  const { wallet, id, task } = await setup();
  const hash = await completedRoom(id, task);
  const saved = journal(id);
  if (outcome === "already closed") await assertBalances(await wallet.quoteWork(id, task, "release"));
  await wallet.close();
  saved.openClaim!.releaseRequestedAt = new Date(Date.now() - 121_000).toISOString();
  saveState(path.join(world!.dataDir, "earn", id), saved);
  world!.wallet = await world!.reopen();
  if (outcome === "already closed") {
    await eventually(async () => journal(id).openClaim === null);
    expect(journal(id).failedJobs).toContainEqual(expect.objectContaining({ task, cause: "released", claimReleased: true }));
    return;
  }
  const held = await eventually(async () => {
    const page = await world!.wallet.openWork(id).catch(() => null);
    return page?.held?.canSubmit && page.held;
  });
  expect(held).toMatchObject({ resultHash: hash, canSubmit: true, canRelease: true });
  await assertBalances(await world!.wallet.quoteWork(id, task, "submit"));
});

it.each(["review", "contest", "auto"] as const)("quotes and closes an expired %s claim only after owner approval", async settlement => {
  const { wallet, sandbox, id } = await setup();
  const { task } = await sandbox.postOpenJob({ title: "Expired job", instructions: "Write one line.", rewardLamports: 50n * CENT,
    deadlineSeconds: settlement === "review" ? 900 : 7200, ...(settlement !== "review" && { settlement }) });
  const claimed = await wallet.quoteWork(id, task, "claim");
  await assertBalances(claimed);
  const held = await eventually(async () => (await wallet.openWork(id)).held);
  const claim = claimed.flows.find(row => row.label === "Claim deposit")!.to;
  const balance = await world!.balance(claim);
  sandbox.advanceClock(held.expiresAt! - await sandbox.chain.clusterTime());
  expect((await wallet.openWork(id)).held).toMatchObject({ canRelease: false });
  sandbox.advanceClock(1);
  await wallet.close();
  world!.wallet = await world!.reopen();
  const page = await eventually(async () => world!.wallet.openWork(id).catch(() => null));
  expect(page.held).toMatchObject({ task, cleanup: true, canSubmit: false, canRelease: true });
  await expect(world!.wallet.quoteWork(id, task, "submit")).rejects.toThrow();
  const quote = await world!.wallet.quoteWork(id, task, "release");
  const recipient = settlement === "contest" ? held.treasury : held.buyer;
  expect(quote.flows).toEqual(expect.arrayContaining([
    expect.objectContaining({ from: claim, to: recipient, amount: claimed.job.deposit }),
    expect.objectContaining({ from: claim, to: held.worker, amount: claimed.job.rent }),
    expect.objectContaining({ to: held.worker, amount: expect.objectContaining({ lamports: "1000" }) }),
  ]));
  expect(quote.job.cleanupRecipient).toBe(recipient);
  expect(quote.charge).toEqual(quote.job.networkFee);
  await world!.wallet.decideWork(quote.id, false);
  expect(await world!.balance(claim)).toBe(balance);
  await assertBalances(await world!.wallet.quoteWork(id, task, "release"));
  expect(await world!.balance(claim)).toBe(0n);
  expect((await world!.wallet.openWork(id)).held).toBeNull();
});

it("holds both actions while an old release can still land, then restores the saved result", async () => {
  const { wallet, id, task } = await setup();
  const hash = await completedRoom(id, task);
  await wallet.close();
  const state = journal(id);
  state.openClaim!.releaseRequestedAt = new Date().toISOString();
  saveState(path.join(world!.dataDir, "earn", id), state);
  world!.wallet = await world!.reopen();
  const pending = await eventually(async () => (await world!.wallet.openWork(id).catch(() => null))?.held);
  expect(pending).toMatchObject({ resultHash: hash, canSubmit: false, canRelease: false });
  const originalNow = Date.now;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => originalNow() + 121_000);
  try {
    await eventually(async () => (await world!.wallet.openWork(id).catch(() => null))?.held?.canSubmit);
    expect((await world!.wallet.openWork(id)).held).toMatchObject({ resultHash: hash, canRelease: true });
    expect(world!.sandbox.deliveries.size).toBe(0);
  } finally { clock.mockRestore(); }
});

it("requotes an expired claim when terminal cleanup changes its simulated transfers", async () => {
  const { wallet, sandbox, id, task } = await setup();
  await completedRoom(id, task);
  const held = (await wallet.openWork(id)).held!;
  sandbox.advanceClock(held.expiresAt! - await sandbox.chain.clusterTime() + 1);
  const live = await wallet.quoteWork(id, task, "release");
  const raw = sandbox.market.svm.getAccount(task)!;
  if (!raw.exists) throw new Error("Missing task");
  const data = getTaskDecoder().decode(Uint8Array.from(raw.data));
  const reserved = Uint8Array.from(data.reserved);
  reserved[13] = 1; // A prior dispute protects the worker's deposit.
  sandbox.market.svm.setAccount({ ...raw, data: Uint8Array.from(getTaskEncoder().encode({
    ...data, status: TaskStatus.Completed, reserved,
  })) } as never);
  await expect(wallet.decideWork(live.id, true)).rejects.toThrow(/changed/);
  const terminal = await wallet.quoteWork(id, task, "release");
  expect(terminal.job.cleanupRecipient).toBe(held.worker);
  expect(terminal.flows.some(row => row.label === "Cleanup reward")).toBe(false);
  await assertBalances(terminal);
});

it.each(["the time to deliver ran out", WORK_DECLINED])("recovers an archived expired claim with Earns off and the owner's yes after %s", async reason => {
  const { wallet, id, sandbox, task } = await setup();
  await completedRoom(id, task);
  const held = (await wallet.openWork(id)).held!;
  await wallet.setEarn(id, false);
  await wallet.close();
  sandbox.advanceClock(held.expiresAt! - await sandbox.chain.clusterTime() + 1);
  const state = journal(id);
  const marker = state.openClaim!;
  state.openClaim = null;
  state.failedJobs.push({ chosen: true, task, claimedAt: marker.claimedAt, failedAt: new Date().toISOString(),
    cause: "expired", reason, attempts: 0, claimReleased: false });
  saveState(path.join(world!.dataDir, "earn", id), state);
  world!.wallet = await world!.reopen({ earn: { executor: null } });
  if (reason === WORK_DECLINED) {
    expect((await world!.wallet.openWork(id)).held).toMatchObject({ task, cleanup: true, canSubmit: false, canRelease: true });
    expect(journal(id).openClaim).toBeNull();
  } else await eventually(async () => (await world!.wallet.openWork(id).catch(() => null))?.held?.canRelease);
  await world!.wallet.setBudget(id, 0);
  const quote = await world!.wallet.quoteWork(id, task, "release");
  const claim = quote.flows.find(row => row.label === "Claim deposit returned or paid")!.from;
  await assertBalances(quote);
  expect(await world!.balance(claim)).toBe(0n);
});

it.each(["rent falls", "claim topped up", "dispute filed"] as const)("refuses a signed late release when the %s before it lands", async change => {
  let mutate: (() => void) | null = null;
  const { wallet, sandbox, id, task } = await setup(undefined, undefined, undefined, {
    transport: base => ({ ...base, async sendAndConfirm(tx) {
      if (mutate) { mutate(); mutate = null; }
      return base.sendAndConfirm(tx);
    } }),
  });
  await completedRoom(id, task);
  const svm = sandbox.market.svm;
  const claim = address((await wallet.quoteWork(id, task, "release")).flows.find(row => row.label === "Claim deposit returned or paid")!.from);
  if (change !== "dispute filed") {
    // One lamport below a full forfeitable deposit: the late quote pays nothing to the buyer.
    const raw = svm.getAccount(claim);
    if (!raw.exists) throw new Error("Missing claim");
    svm.setAccount({ ...raw, lamports: raw.lamports - 1n } as never);
  }
  sandbox.advanceClock(3601);
  const quote = await wallet.quoteWork(id, task, "release");
  expect(quote.job.releaseWindow?.phase).toBe("late");
  expect(quote.job.deposit.lamports).toBe(change === "dispute filed" ? quote.job.deposit.lamports : "0");
  if (change === "dispute filed") expect(quote.job.depositReturns).toBe(false);
  const buyer = await world!.balance(quote.job.buyer);
  const held = await world!.balance(claim);
  mutate = () => {
    if (change === "rent falls") {
      const rent = svm.getRent();
      rent.lamportsPerByteYear -= 1n;
      svm.setRent(rent);
    } else if (change === "claim topped up") {
      const raw = svm.getAccount(claim);
      if (raw.exists) svm.setAccount({ ...raw, lamports: raw.lamports + 1n } as never);
    } else {
      const raw = svm.getAccount(address(task))!;
      if (!raw.exists) throw new Error("Missing task");
      const data = getTaskDecoder().decode(Uint8Array.from(raw.data));
      const reserved = Uint8Array.from(data.reserved);
      reserved[13] = 1;
      svm.setAccount({ ...raw, data: Uint8Array.from(getTaskEncoder().encode({ ...data, reserved })) } as never);
    }
  };
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
  expect(mutate).toBeNull();
  // The quoted recipient and amount never changed: nothing moved.
  expect(await world!.balance(quote.job.buyer)).toBe(buyer);
  expect(await world!.balance(claim)).toBe(held + (change === "claim topped up" ? 1n : 0n));
  expect(journal(id).openClaim?.task).toBe(task);
});

it("pays exactly the late quote when nothing changed, with the landing clock asserted at or after the boundary", async () => {
  let guards: string[] = [];
  const { wallet, sandbox, id, task } = await setup(undefined, undefined, undefined, {
    transport: base => ({ ...base, async sendAndConfirm(tx) {
      const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if ("instructions" in message) guards = message.instructions.filter(ix => message.staticAccounts[ix.programAddressIndex] === lighthouse.LIGHTHOUSE)
        .map(ix => message.staticAccounts[ix.accountIndices![0]!]!);
      return base.sendAndConfirm(tx);
    } }),
  });
  await completedRoom(id, task);
  sandbox.advanceClock(3601);
  const quote = await wallet.quoteWork(id, task, "release");
  expect(quote.job.depositReturns).toBe(false);
  const buyer = await world!.balance(quote.job.buyer);
  await assertBalances(quote);
  expect(await world!.balance(quote.job.buyer) - buyer).toBe(BigInt(quote.job.deposit.lamports));
  const claim = quote.flows.find(row => row.label === "Claim deposit returned or paid")!.from;
  expect(guards).toEqual([task, claim, "SysvarC1ock11111111111111111111111111111111", claim, lighthouse.RENT, task]);
});

// Owner real test 15 (rt15-a bug 1): with $0.09 the agent's list came back empty and said nothing;
// with $1.50 both jobs showed. The log had "work.list: Error: Refresh the jobs list for a new page." twice.
it("says how many jobs the agent's own money cannot take and the least it needs, then lists them once it has it", async () => {
  const { wallet, id, task } = await setup();
  const back = await wallet.quoteTransfer({ kind: "reclaim", asset: "SOL", agentId: id, amount: "all" });
  await wallet.confirmTransfer(back.id);
  const short = await wallet.openWork(id);
  expect(short.jobs).toEqual([]);
  expect(short.shortOfMoney).toMatchObject({ jobs: 2 });
  const needs = BigInt(short.shortOfMoney!.needs.lamports);
  expect(needs).toBeGreaterThan(0n);
  expect(short.shortOfMoney!.add).toMatch(/^\$\d+\.\d\d$/);
  const exact = await wallet.openWork(id, 0, task);
  expect(exact.eligibility).toMatchObject({ code: "funds" });
  expect(exact.shortOfMoney).toMatchObject({ jobs: 1 });
  // Exactly the least it needs is enough for one job.
  const give = await wallet.quoteTransfer({ kind: "fund", asset: "SOL", agentId: id, amount: { lamports: String(needs) } });
  await wallet.confirmTransfer(give.id);
  const after = await wallet.openWork(id);
  expect(after.jobs.length).toBeGreaterThanOrEqual(1);
}, 60000);

it("reads a position the wallet never handed out or no longer remembers as page 1 of a new listing", async () => {
  const { wallet, id, first, task } = await setup();
  const all = (await wallet.openWork(id)).jobs.map(job => job.task);
  expect([...all].sort()).toEqual([first, task].sort());
  // A chat that reads `offset` as a position, or a page after a wallet restart, lists again from the
  // start and is told so; a new listing is never read at an old index (review 0.1.17 money 8, MAJOR 1).
  for (const offset of [1, 10]) {
    const page = await wallet.openWork(id, offset);
    expect(page).toMatchObject({ relisted: true, next: null });
    expect(page.jobs.map(job => job.task)).toEqual(all);
  }
}, 60000);

it("replaces a Submit at its displayed expiry and accepts only the new id once", async () => {
  const { wallet, id, task, sandbox } = await setup();
  await completedRoom(id, task);
  const old = await wallet.quoteWork(id, task, "submit");
  world!.clock.now = old.expiresAt;
  expect(wallet.pendingWork()).toEqual([]);
  const next = await wallet.quoteWork(id, task, "submit");
  expect(next.id).not.toBe(old.id);
  await expect(wallet.decideWork(old.id, true)).rejects.toThrow(/expired/);
  expect(sandbox.deliveries.size).toBe(0);
  expect(await wallet.decideWork(next.id, true)).toEqual({ approved: true });
  await expect(wallet.decideWork(next.id, true)).rejects.toThrow(/expired/);
  expect(sandbox.deliveries.size).toBe(1);
}, 30_000);

it.each(["monotonic", "displayed"])("withholds a signed chosen submission if the %s quote expires in the transport queue",async clock=>{
  let hold=false, dispatched=false, queued=false;
  const {wallet,id,task,sandbox}=await setup(undefined,undefined,undefined,{
    transport:base=>({...base,async sendAndConfirm(tx,guard){
      if(hold){
        queued=true;
        if (clock === "monotonic") sleep.ms += 301000;
        else world!.clock.now += 301000;
        guard?.();
        dispatched=true;
      }
      return base.sendAndConfirm(tx,guard);
    }})
  });
  try {
    await completedRoom(id,task);
    const quote=await wallet.quoteWork(id,task,"submit");
    const before=await world!.balance(quote.job.worker);
    const accountBefore=sandbox.market.svm.getAccount(address(task));
    hold=true;
    await expect(wallet.decideWork(quote.id,true)).rejects.toThrow();
    expect(queued).toBe(true);expect(dispatched).toBe(false);
    expect(await world!.balance(quote.job.worker)).toBe(before);
    expect(sandbox.market.svm.getAccount(address(task))).toEqual(accountBefore);
  } finally {sleep.ms=0;}
});

it("withholds a manual funding transfer that outlasts its approved quote in the queue",async()=>{
  let held=false,queued=false,dispatched=false;
  world=await startWorld({earn:{executor,chosenRoomEnabled:()=>true,checkExecutionReady:async()=>{}},
    transport:base=>({...base,async sendAndConfirm(tx,guard){
      if(held){queued=true;sleep.ms+=301000;guard?.();dispatched=true;}
      return base.sendAndConfirm(tx,guard);
    }})});
  try {
    const w=world.wallet, seller=await w.createAgent("Practice worker");
    const quote=await w.quoteManualWork(seller.id);
    expect(BigInt(quote.fromMain.lamports)).toBeGreaterThan(0n);
    const balance=await world.balance(seller.address);
    held=true;
    await expect(w.startManualWork(seller.id,quote.quoteId)).rejects.toThrow();
    expect(queued).toBe(true);expect(dispatched).toBe(false);
    expect(await world.balance(seller.address)).toBe(balance);
  } finally {sleep.ms=0;}
});

it("keeps a verified file job out of the picker while file transport is off",async()=>{
  const {wallet,id,sandbox}=await setup(undefined,undefined,undefined,{services:s=>({...s,fileLinkPrefix:null,resultUploader:()=>null})});
  const job=await sandbox.postOpenJob({title:"Return a file",instructions:"Make a table",rewardLamports:50n*CENT,
    brief:{instructions:"Make a table",acceptance:["Agreed outputs v1: at least one file; required files: chart.csv"]}});
  const page=await wallet.openWork(id,0,job.task);
  expect(page.jobs).toHaveLength(0);
  expect(page.eligibility?.code).not.toBe("available");
});

it("withholds ordinary Earn funding when its quote expires in the send queue",async()=>{
  let hold=false, dispatched=false, queued=false;
  world=await startWorld({earn:{executor,checkExecutionReady:async()=>{}},
    transport:base=>({...base,async sendAndConfirm(tx,guard){
      if(hold){queued=true;world!.clock.now+=301000;guard?.();dispatched=true;}
      return base.sendAndConfirm(tx,guard);
    }})});
  const seller=await world.wallet.createAgent("Practice seller");
  const quote=await world.wallet.quoteEarn(seller.id);
  expect(BigInt(quote.fromMain.lamports)).toBeGreaterThan(0n);
  const balance=await world.balance(seller.address);
  hold=true;
  await expect(world.wallet.approveEarnFunding(quote.quoteId)).rejects.toThrow();
  expect(queued).toBe(true);
  expect(dispatched).toBe(false);
  expect(await world.balance(seller.address)).toBe(balance);
});

it("keeps a landed claim's daily charge when RPC history omits its status",async()=>{
  let limited=false;
  const {wallet,id,task}=await setup(undefined,undefined,undefined,{
    chain:base=>({...base,workOutcome:r=>limited?Promise.resolve("expired"):base.workOutcome!(r),
      sendNeverLands:async()=>false, reviewDebit:async()=>null}),
  });
  const quoted=await wallet.quoteWork(id,task,"claim");
  limited=true;
  await wallet.decideWork(quoted.id,true);
  await eventually(async()=>(await wallet.openWork(id)).held?.canSubmit);
  const next=await wallet.quoteWork(id,task,"submit");
  expect(BigInt(next.dailyRemaining.lamports)).toBeLessThan(BigInt(quoted.dailyRemaining.lamports));
});
