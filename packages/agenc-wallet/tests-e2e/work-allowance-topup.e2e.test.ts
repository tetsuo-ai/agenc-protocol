import { afterEach, expect, it } from "vitest";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";
import { readDelivery } from "./standing-world.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });
const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"],
  mode: "sandboxed" as const, timeoutMs: 3000, envAllowlist: [] };

// Found on the owner's Mac (0.1.16 candidate): raising an agent's daily amount
// tops its own money up by that amount, and the claim card then read
// "$0.00 remaining" because the top-up itself was counted as spent.
it("lets an agent take a hand-picked job with money its daily top-up moved in", async () => {
  world = await startWorld({ earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 } });
  const { wallet, sandbox } = world;
  const { id, address } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const { task } = await sandbox.postOpenJob({ title: "House job", instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  // Most of the agent's own money goes back to the main balance first.
  const spare = await world.balance(address) - 3_000_000n;
  await wallet.reclaimFromAgent(id, { lamports: spare.toString() });
  const before = await world.balance(address);
  // The person raises the daily amount: the wallet tops the agent up at once.
  await wallet.setBudget(id, 2000);
  const after = await world.balance(address);
  expect(after).toBeGreaterThan(before);
  const quote = await wallet.quoteWork(id, task, "claim");
  expect(BigInt(quote.charge.lamports)).toBeGreaterThan(0n);
  expect(BigInt(quote.dailyRemaining.lamports)).toBeGreaterThanOrEqual(BigInt(quote.charge.lamports));
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  const held = await eventually(async () => { const job = (await wallet.openWork(id)).held; return job?.canSubmit && job; });
  expect(held).toMatchObject({ task, preview: "Room output" });
  const submit = await wallet.quoteWork(id, task, "submit");
  expect(BigInt(submit.dailyRemaining.lamports)).toBeGreaterThanOrEqual(BigInt(submit.charge.lamports));
  expect(await wallet.decideWork(submit.id, true)).toEqual({ approved: true });
  expect(sandbox.deliveries.size).toBe(1);
}, 60000);

// Found on the owner's Mac (0.1.16 real test 2): an agent that asks every
// time could never take a hand-picked job, since the person's yes was refused
// for the daily amount. The yes to the exact quote covers it, once.
it("lets the person's yes cover a hand-picked job above the daily amount, and still counts it", async () => {
  world = await startWorld({ earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 } });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const { task } = await sandbox.postOpenJob({ title: "House job", instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  // A day this small cannot cover the claim, top-up or not.
  await wallet.setPolicy(id, { askAboveCents: 1, refill: { enabled: true, topUpToCents: 1, perDayCents: 1 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  const quote = await wallet.quoteWork(id, task, "claim");
  expect(BigInt(quote.dailyRemaining.lamports)).toBeLessThan(BigInt(quote.charge.lamports));
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  // The same yes cannot be used twice.
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/expired/);
  const held = await eventually(async () => { const job = (await wallet.openWork(id)).held; return job?.canSubmit && job; });
  expect(held).toMatchObject({ task });
  // The claim was counted against the day: nothing is left of it now.
  const submit = await wallet.quoteWork(id, task, "submit");
  expect(submit.dailyRemaining.lamports).toBe("0");
}, 60000);

// The same money also decides about a delivery and gives stars: those come out of the agent's own wallet too.
it("lets an agent pay for a delivery it read and rate it on the day of its top-up", async () => {
  world = await startWorld();
  const { wallet, sandbox, listing } = world;
  const { id } = await wallet.createAgent("Buyer");
  await wallet.setBudget(id, 1000);
  // Nothing more moves over from the main balance today.
  expect((await wallet.quoteEarn(id)).dailyRemaining.lamports).toBe("0");
  const { job, approval } = await wallet.hire({ agentId: id, listing, request: "A haiku about salt." });
  expect(approval).toBeNull();
  expect(await sandbox.workOnce()).toBe(1);
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  await readDelivery(wallet, job.id, id);
  const { quote } = await wallet.reviewRecord(job.id, id, { termsOnly: true });
  expect((await wallet.approveJob(job.id, undefined, false, id, quote!.id)).status).toBe("paid");
  const stars = await wallet.quoteRating(job.id, 5, false, id);
  expect((await wallet.rateJob(job.id, 5, false, id, stars.id)).rating).toBe(5);
}, 60000);

it("still keeps what an agent spends on decisions and hires within its daily amount, top-up or not", async () => {
  world = await startWorld();
  const { wallet, sandbox, listing } = world;
  const { id } = await wallet.createAgent("Buyer");
  await wallet.fundAgent(id, { usdCents: 5000 });
  const { approval: priced } = await wallet.hire({ agentId: id, listing, request: "A haiku about salt." }, true);
  const cents = Math.ceil(priced!.total!.usdCents!);
  await wallet.setPolicy(id, { askAboveCents: cents, refill: { enabled: true, topUpToCents: 1, perDayCents: cents } });
  const { job, approval } = await wallet.hire({ agentId: id, listing, request: "A haiku about salt." });
  expect(approval).toBeNull();
  expect(await sandbox.workOnce()).toBe(1);
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  await wallet.setPolicy(id, { askAboveCents: cents, refill: { enabled: true, topUpToCents: 1, perDayCents: 1 } });
  await readDelivery(wallet, job.id, id);
  const { quote } = await wallet.reviewRecord(job.id, id, { termsOnly: true });
  await expect(wallet.approveJob(job.id, undefined, false, id, quote!.id)).rejects.toMatchObject({ message: "This review would exceed the agent's daily allowance." });
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
}, 60000);
