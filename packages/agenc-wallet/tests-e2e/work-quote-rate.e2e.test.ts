import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import { loadState, saveState } from "@tetsuo-ai/agenc-worker";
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

const room = (delayMs = 0) => ({ argv: [process.execPath, "-e", `setTimeout(() => process.stdout.write('Room output'), ${delayMs})`, "{prompt}"],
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

  it("still refuses a yes when the lamports the card showed changed", async () => {
    const { wallet, id, task, price } = await setup();
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    const giveBack = await wallet.quoteWork(id, task, "release");
    // Lamports sent to the claim account change what the release moves: a different quote.
    const claimAccount = giveBack.flows.find(flow => flow.label === "Claim deposit returned or paid")!.from;
    world!.sandbox.fund(claimAccount as Parameters<World["sandbox"]["fund"]>[0], 1_000n);
    price.usdPerSol = SANDBOX_USD_PER_SOL;
    await expect(wallet.decideWork(giveBack.id, true)).rejects.toThrow(/changed/);
    expect((await wallet.openWork(id)).held).not.toBeNull();
  }, 30000);
});
