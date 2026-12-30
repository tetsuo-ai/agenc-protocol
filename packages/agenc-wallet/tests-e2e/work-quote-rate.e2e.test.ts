import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import path from "node:path";
import { loadState, recordRoomResult, saveState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda, findTaskJobSpecPda, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";
import { SANDBOX_USD_PER_SOL } from "../src/sandbox.js";

// 0.1.21 (mainnet 12-01): every "Give job back" yes, and one "Take job" yes,
// was refused with "The job or its quote changed. Review a new quote." The yes
// compares the job and its transfers with the card's, and things that change
// nothing the chain moves made them differ:
// - the dollar price, read from the chain on mainnet and kept for a minute:
//   the transfers carried their dollar figures, and a take's terms its model
//   allowance in cents (practice money has a fixed price, so the films never
//   saw this);
// - the room's work on a held job: its result landing, or the worker handing
//   the decision to the owner after its last try (practice 12-01, the first
//   give-back press).
// The lamports, the accounts and the job's own terms still bind the yes.

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const room = (delayMs = 0) => ({ argv: [process.execPath, "-e", `setTimeout(() => require('node:fs').writeSync(1, 'Room output'), ${delayMs})`, "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 10_000, envAllowlist: [] });

async function setup(roomDelayMs = 0) {
  // The dollar price, as a test moves it: mainnet reads it from the chain.
  const price = { usdPerSol: SANDBOX_USD_PER_SOL };
  world = await startWorld({
    config: { prices: { solUsd: async () => price.usdPerSol } },
    earn: { executor: room(roomDelayMs), chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 },
  });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const { task } = await sandbox.postOpenJob({ title: "Friendly line", instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  return { wallet, id, task, price };
}

/** The worker's own record of the held job. */
const journal = (id: string) => path.join(world!.dataDir, "earn", id);

describe("a work quote's yes after something that moves no lamports", () => {
  it("looks once for room output at the reserve floor and still submits the job", async () => {
    const { wallet, id, task } = await setup(1500);
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
    Object.assign(world!.sandbox.chain, { savingReserve: true });
    const simulate = vi.spyOn(world!.sandbox.chain, "simulateWork");
    const watch = () => wallet.openWork(id, 0, undefined, true);
    expect((await watch()).held).toBeNull();
    expect((await watch()).held).toBeNull();
    expect(simulate).not.toHaveBeenCalled();
    expect((await wallet.openWork(id)).held?.canRelease).toBe(true);
    expect(simulate).toHaveBeenCalledTimes(1);
    const held = await eventually(async () => (await watch()).held);
    expect(held).toMatchObject({ task, canSubmit: true, canRelease: true });
    expect(simulate.mock.calls.length).toBeGreaterThan(1);
    simulate.mockClear();
    expect(await watch()).toEqual({ jobs: [], next: null, held: null });
    expect(simulate).not.toHaveBeenCalled();
    const submit = await wallet.quoteWork(id, task, "submit");
    expect(submit.job.resultHash).toBe(held.resultHash);
    expect(await wallet.decideWork(submit.id, true)).toEqual({ approved: true });
    expect(world!.sandbox.deliveries.size).toBe(1);
  }, 30000);

  it("shows a revised result once at the floor and still releases the job", async () => {
    const { wallet, id, task } = await setup();
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    Object.assign(world!.sandbox.chain, { savingReserve: true });
    const watch = () => wallet.openWork(id, 0, undefined, true);
    await eventually(async () => (await watch()).held?.canSubmit);

    // Replace the saved output as a correction would.
    const state = loadState(journal(id));
    const revised = Buffer.from("Revised output");
    const execution = state.openClaim!.execution!;
    execution.resultBytesBase64 = revised.toString("base64");
    execution.resultHashHex = createHash("sha256").update(revised).digest("hex");
    saveState(journal(id), state);
    recordRoomResult(journal(id), state.openClaim!);
    const [first, repeat] = await Promise.all([watch(), watch()]);
    expect(first.held).toMatchObject({ task, preview: "Revised output", canSubmit: true, canRelease: true });
    expect(repeat.held).toBeNull();
    const release = await wallet.quoteWork(id, task, "release");
    expect(await wallet.decideWork(release.id, true)).toEqual({ approved: true });
    expect((await wallet.openWork(id)).held).toBeNull();
  }, 30000);

  it("takes the job when only the price changed", async () => {
    const { wallet, id, task, price } = await setup();
    const take = await wallet.quoteWork(id, task, "claim");
    // The price moves a little between the card and the yes, as Pyth does every few seconds.
    price.usdPerSol = SANDBOX_USD_PER_SOL * 1.0037;
    expect(await wallet.decideWork(take.id, true)).toEqual({ approved: true });
    expect((await wallet.openWork(id)).held?.task).toBe(task);
  }, 30000);

  it("gives the job back when only the price changed", async () => {
    const { wallet, id, task, price } = await setup();
    expect(await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true)).toEqual({ approved: true });
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    price.usdPerSol = SANDBOX_USD_PER_SOL * 0.9981;
    const giveBack = await wallet.quoteWork(id, task, "release");
    price.usdPerSol = SANDBOX_USD_PER_SOL * 1.0042;
    // The same lamports at the new price are other dollar figures: the old check compared those.
    const repriced = await wallet.quoteWork(id, task, "release");
    expect(repriced.flows.map(flow => flow.amount.lamports)).toEqual(giveBack.flows.map(flow => flow.amount.lamports));
    expect(repriced.flows.map(flow => flow.amount.usdCents)).not.toEqual(giveBack.flows.map(flow => flow.amount.usdCents));
    const card = wallet.pendingWork().find(quote => quote.action === "release")!;
    price.usdPerSol = SANDBOX_USD_PER_SOL * 0.9967;
    expect(await wallet.decideWork(card.id, true)).toEqual({ approved: true });
    expect((await wallet.openWork(id)).held).toBeNull();
  }, 30000);

  it("gives the job back when the room's result landed between the card and the yes", async () => {
    const { wallet, id, task } = await setup(1500);
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(id)).held?.canRelease);
    const giveBack = await wallet.quoteWork(id, task, "release");
    expect(giveBack.job.resultHash).toBeNull();
    await eventually(async () => (await wallet.openWork(id)).held?.preview === "Room output");
    expect(await wallet.decideWork(giveBack.id, true)).toEqual({ approved: true });
    expect((await wallet.openWork(id)).held).toBeNull();
  }, 30000);

  it("withdraws the Submit card and explains an old press after giving the job back", async () => {
    const { wallet, id, task } = await setup();
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    const submit = await wallet.quoteWork(id, task, "submit");
    const giveBack = await wallet.quoteWork(id, task, "release");
    const approvals: string[] = [];
    const unsubscribe = wallet.on(event => {
      if (event.type === "approval") approvals.push(event.approvalId);
    });
    try {
      await wallet.decideWork(giveBack.id, true);
      expect.soft(wallet.pendingWork().filter(quote => quote.job.task === task)).toEqual([]);
      expect.soft(approvals).toContain(submit.id);
      await expect(wallet.decideWork(submit.id, true)).rejects.toThrow("This job was given back.");
    } finally { unsubscribe(); }
  }, 30000);

  it("withdraws Submit and Give job back quotes when their job expires", async () => {
    const { wallet, id, task } = await setup();
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    const submit = await wallet.quoteWork(id, task, "submit");
    const release = await wallet.quoteWork(id, task, "release");
    const { sandbox } = world!;
    sandbox.advanceClock(submit.job.deadline - await sandbox.chain.clusterTime() + 1);
    const approvals: string[] = [];
    const unsubscribe = wallet.on(event => {
      if (event.type === "approval") approvals.push(event.approvalId);
    });
    try {
      await wallet.tick();
      expect(wallet.pendingWork()).toEqual([]);
      expect(approvals).toEqual(expect.arrayContaining([submit.id, release.id]));
      await expect(wallet.decideWork(submit.id, true)).rejects.toThrow("This job expired.");
      await expect(wallet.decideWork(release.id, true)).rejects.toThrow("This job expired.");
    } finally { unsubscribe(); }
  }, 30000);

  it("withdraws a Take job quote when another worker claims the job", async () => {
    const { wallet, id, task } = await setup();
    const take = await wallet.quoteWork(id, task, "claim");
    const { sandbox } = world!;
    const authority = await sandbox.market.fundedSigner();
    const client = sandbox.chain.clientFor(authority);
    const agentId = values.randomId32();
    await client.registerAgent({ authority, agentId, capabilities: 1n, endpoint: "https://worker.invalid", metadataUri: null, stakeAmount: 10_000_000n });
    const [worker] = await findAgentPda({ agentId });
    const [pointer] = await findTaskJobSpecPda({ task });
    const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
    await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: Uint8Array.from(jobSpecHash) });
    const approvals: string[] = [];
    const unsubscribe = wallet.on(event => {
      if (event.type === "approval") approvals.push(event.approvalId);
    });
    try {
      await wallet.tick();
      expect(wallet.pendingWork()).toEqual([]);
      expect(approvals).toContain(take.id);
      expect((await wallet.openWork(id, 0, task)).eligibility).toMatchObject({
        code: "occupied", message: expect.stringContaining("This job was taken by someone else."),
      });
      await expect(wallet.decideWork(take.id, true)).rejects.toThrow("This job is no longer available to take.");
    } finally { unsubscribe(); }
  }, 30000);

  it("explains an expired claim card on the agent's next exact job read", async () => {
    const { wallet, id, task } = await setup();
    const take = await wallet.quoteWork(id, task, "claim");
    const { sandbox } = world!;
    sandbox.advanceClock(take.job.deadline - await sandbox.chain.clusterTime() + 1);
    await wallet.tick();
    expect(wallet.pendingWork()).toEqual([]);
    expect((await wallet.openWork(id, 0, task)).eligibility).toMatchObject({ code: "expired", message: "This job expired." });
  }, 30_000);

  it("gives the job back when the worker handed the job to its owner between the card and the yes", async () => {
    const { wallet, id, task } = await setup();
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    const giveBack = await wallet.quoteWork(id, task, "release");
    // What the worker writes after its last failed try (agenc-worker runtime: ownerDecision), here by hand.
    const state = loadState(journal(id));
    saveState(journal(id), { ...state, openClaim: { ...state.openClaim!, ownerDecision: true } });
    expect(await wallet.decideWork(giveBack.id, true)).toEqual({ approved: true });
    expect((await wallet.openWork(id)).held).toBeNull();
  }, 30000);

  it("still refuses a yes when less comes back than the card showed", async () => {
    const { wallet, id, task, price } = await setup();
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    const giveBack = await wallet.quoteWork(id, task, "release");
    const claimAccount = giveBack.flows.find(flow => flow.label === "Claim deposit returned or paid")!.from as Parameters<World["sandbox"]["fund"]>[0];
    const { svm } = world!.sandbox.market, raw = svm.getAccount(claimAccount);
    if (!raw.exists) throw new Error("Missing claim");
    svm.setAccount({ ...raw, lamports: raw.lamports - 1_000n } as never);
    price.usdPerSol = SANDBOX_USD_PER_SOL;
    await expect(wallet.decideWork(giveBack.id, true)).rejects.toThrow(/changed/);
    expect((await wallet.openWork(id)).held).not.toBeNull();
  }, 30000);
});
