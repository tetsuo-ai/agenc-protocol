// Nobody reviewed the delivery, so the marketplace paid it when the review time ended. That payment has a receipt too.
import type { Address } from "@solana/kit";
import { afterEach, describe, expect, it } from "vitest";
import { CENT, eventually, SOL, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => {
  await world?.wallet.close();
  world = null;
});

describe.each([["behind the owner's lock", true], ["in a wallet without the lock", false]] as const)("a delivery the marketplace paid by itself, %s", (_where, locked) => {
  it("names the transaction in the outcome of its purchase, and keeps it", async () => {
    let looks = 0, there = false;
    const look = locked ? "findEndSignature" : "findSettlementSignature";
    world = await startWorld({ config: { ownerGuard: locked }, chain: chain => ({ ...chain, [look]: async (task: Address) => { looks++; return there ? chain[look]!(task) : null; } }) });
    const { wallet, sandbox, clock } = world;
    const agent = await wallet.createAgent("Buyer");
    await wallet.setPolicy(agent.id, { askAboveCents: 1_000, refill: { enabled: false, topUpToCents: 0, perDayCents: 1_000 } });
    sandbox.fund(agent.address as Address, SOL);
    const { job } = await wallet.post({ request: "Write a haiku about a lighthouse, three lines.", deadlineDays: 1, agentId: agent.id, reward: { lamports: (100n * CENT).toString() }, reviewWindowSecs: 3_600, idempotencyKey: "quiet" });
    const settlement = async () => ((await wallet.callOutcome(agent.id, "request", "quiet")).receipt!.signatures as Record<string, string>).settle;
    const paid = async () => (await wallet.listActivity(20)).find(row => row.kind === "paid" && row.jobId === job.id);
    await sandbox.workOnce();
    expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
    expect(await settlement()).toBeUndefined();
    expect(looks).toBe(0);

    sandbox.advanceClock(3_700);
    clock.now += 3_700_000;
    await sandbox.workOnce();
    expect((await wallet.getJob(job.id, true)).status).toBe("paid");
    // A bot tells its owner of the payment, so opening the job looks for it. Without a bot the job opens as before.
    expect(looks).toBe(locked ? 1 : 0);
    expect((await paid())!.signature).toBeNull();
    // Confirmed and not final yet: there is no answer, and it is not asked for at every question.
    for (let i = 0; i < 5; i++) { expect(await settlement()).toBeUndefined(); await wallet.getJob(job.id, true); }
    expect(looks).toBe(1);

    there = true;
    clock.now += 10_000;
    const settle = await settlement();
    expect(settle).toBe(await sandbox.chain.findSettlementSignature!((await wallet.getJob(job.id, true)).task as Address));
    expect(settle).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
    // Kept with the job and its line in the activity, also over a restart: the next question reads nothing.
    expect((await paid())!.signature).toBe(settle);
    const found = looks;
    await wallet.close();
    clock.now += 60_000;
    const again = world.wallet = await world.reopen();
    expect(((await again.callOutcome(agent.id, "request", "quiet")).receipt!.signatures as Record<string, string>).settle).toBe(settle);
    await again.getJob(job.id, true);
    expect(looks).toBe(found);
  }, 60_000);
});

it("opens a bot's finished job at once on a slow network, and tells the transaction as a change of the job", async () => {
  let looks = 0, answer = () => {};
  const slow = new Promise<void>(resolve => { answer = resolve; });
  world = await startWorld({ config: { ownerGuard: true }, chain: chain => ({ ...chain, findEndSignature: async (task: Address) => { looks++; await slow; return chain.findEndSignature!(task); } }) });
  const { wallet, sandbox, clock } = world;
  const agent = await wallet.createAgent("Buyer");
  await wallet.setPolicy(agent.id, { askAboveCents: 1_000, refill: { enabled: false, topUpToCents: 0, perDayCents: 1_000 } });
  sandbox.fund(agent.address as Address, SOL);
  const { job } = await wallet.post({ request: "Write a haiku about a lighthouse, three lines.", deadlineDays: 1, agentId: agent.id, reward: { lamports: (100n * CENT).toString() }, reviewWindowSecs: 3_600, idempotencyKey: "slow" });
  await sandbox.workOnce();
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  sandbox.advanceClock(3_700);
  clock.now += 3_700_000;
  await sandbox.workOnce();
  // Nobody answers the look yet. The job opens all the same, for the person and for the agent.
  expect((await wallet.getJob(job.id, true)).status).toBe("paid");
  expect((await wallet.getJob(job.id, false, agent.id)).status).toBe("paid");
  expect(looks).toBe(1);
  const told: string[] = [];
  const stop = wallet.on(event => { if (event.type === "activity" || (event.type === "job" && event.jobId === job.id)) told.push(event.type); });
  answer();
  await eventually(async () => (await wallet.listActivity(20)).find(row => row.kind === "paid" && row.jobId === job.id)?.signature);
  stop();
  expect(told).toEqual(expect.arrayContaining(["job", "activity"]));
  expect(((await wallet.callOutcome(agent.id, "request", "slow")).receipt!.signatures as Record<string, string>).settle).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  expect(looks).toBe(1);
}, 60_000);
