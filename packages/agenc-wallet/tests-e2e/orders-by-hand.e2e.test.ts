// Orders for the services of a bot that does its work by hand: they wait until the bot picks one, inside its owner's
// limits. The buyer has a wallet of its own on the same local chain.
import { TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { parseUsdc } from "../src/client/format.js";
import type { WorkLimits } from "../src/client/limits.js";
import { USDC } from "../src/token.js";
import { approvedPost, confirmPayout, eventually } from "./harness.js";
import { sellingWorld, service, stopSelling } from "./selling-world.js";

afterEach(stopSelling);

it("waits until the bot picks it, comes before every open job, and is done by hand inside the limits", async () => {
  const { world, agent, bot, buyer, listing, order, status, claim } = await sellingWorld();
  // A job for everybody that pays more. The order still comes first: its buyer waits for this bot alone.
  await approvedPost(buyer, { request: "Write one line about salt.", reward: parseUsdc("5.00")! });
  const { id, task } = await order("Green tea, please.");
  const before = await world.usdc(agent.address);
  for (let i = 0; i < 15; i++) { await world.wallet.tick(); await new Promise(resolve => setTimeout(resolve, 100)); }
  expect(await status(task)).toBe(TaskStatus.Open);

  const { jobs } = await bot.call("work.list", { agentId: agent.id });
  expect(jobs[0]).toMatchObject({ task, listing, title: "Tea Lines", deposit: { units: "300000", mint: USDC }, payout: { units: "1900000" }, request: expect.stringContaining("Green tea, please.") });
  expect(jobs[1]).toMatchObject({ reward: { units: "5000000" } });
  expect(jobs[1]!.listing).toBeUndefined();

  const quote = await claim(task);
  expect(quote.job).toMatchObject({ task, listing, title: "Tea Lines" });
  expect(await bot.call("work.apply", { id: quote.id })).toEqual({ approved: true });
  expect(await status(task)).toBe(TaskStatus.InProgress);
  expect(await world.usdc(agent.address)).toBe(before - 300_000n);
  expect((await bot.call("limits.mine", {})).left).toMatchObject({ jobs: 2, riskCents: 170 });
  expect(await bot.call("jobs.get", { jobId: `earn_${agent.id}_${task}` })).toMatchObject({ job: { status: "working", listing, title: "Tea Lines" } });
  expect((await bot.call("work.list", { agentId: agent.id })).held).toMatchObject({ task, listing, title: "Tea Lines" });

  const { hash } = await bot.call("work.write", { agentId: agent.id, task, text: "Green tea wakes the morning.\nIt asks for nothing but water." });
  const submit = await bot.call("work.quote", { agentId: agent.id, task, action: "submit", expectedResultHash: hash });
  expect(await bot.call("work.apply", { id: submit.id })).toEqual({ approved: true });
  expect(await status(task)).toBe(TaskStatus.PendingValidation);
  await eventually(async () => { await buyer.tick(); return (await buyer.getJob(id, true)).status === "delivered"; });
  expect((await buyer.jobDelivery(id, true)).text).toContain("Green tea wakes the morning.");
  await confirmPayout(buyer, id);
  expect(await world.usdc(agent.address)).toBe(before + 1_900_000n);
  expect((await bot.call("limits.mine", {})).left).toMatchObject({ jobs: 2, riskCents: 200 });
}, 90_000);

it("is taken although the wallet notices in the middle of it that an order came", async () => {
  let asked = async () => {};
  const { world, bot, order, status, claim } = await sellingWorld({ asked: () => asked() });
  const { task } = await order("Green tea, please.");
  const quote = await claim(task);
  // The host's program takes its time. The next look at the service sees the order meanwhile.
  asked = async () => { asked = async () => {}; for (let i = 0; i < 10; i++) { await world.wallet.tick(); await new Promise(resolve => setTimeout(resolve, 50)); } };
  expect(await bot.call("work.apply", { id: quote.id })).toEqual({ approved: true });
  expect(await status(task)).toBe(TaskStatus.InProgress);
}, 90_000);

it.each([
  ["no limits were ever set", "none", "No limits are set, so the owner decides."],
  ["the limits are switched off", "off", "The limits are switched off, so the owner decides."],
  ["the limits allow text jobs only", { kinds: ["text"] }, "The limits do not cover orders for your own service."],
  ["the limits allow a deposit of 10 cents", { kinds: ["service"], perJobCents: 10, totalCents: 10 }, "The deposit is 0.30 USDC. The limits allow 0.10 USDC per job."],
] satisfies [string, Partial<WorkLimits> | "none" | "off", string][])("is not taken alone when %s, and the owner's yes to the same quote takes it", async (_, work, message) => {
  const { world, agent, bot, order, status, claim } = await sellingWorld({ work });
  const before = await world.usdc(agent.address);
  const { task } = await order("Black tea.");
  // Neither the worker nor its sweeps take it by themselves.
  for (let i = 0; i < 10; i++) { await world.wallet.tick(); await new Promise(resolve => setTimeout(resolve, 100)); }
  expect(await status(task)).toBe(TaskStatus.Open);
  const quote = await claim(task);
  await expect(bot.call("work.apply", { id: quote.id })).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message });
  expect(await status(task)).toBe(TaskStatus.Open);
  expect(await world.usdc(agent.address)).toBe(before);
  await world.run("work.decide", { id: quote.id, approve: true });
  expect(await status(task)).toBe(TaskStatus.InProgress);
  expect(await world.usdc(agent.address)).toBe(before - 300_000n);
}, 90_000);

it("can be picked after its service went off offer, but not when too little of its time is left", async () => {
  const { agent, bot, buyer, view, order, status, later, claim } = await sellingWorld();
  const first = await order("White tea.");
  const second = await order("Red tea.");
  await bot.call("earn.attend", { seconds: 0 });
  await eventually(async () => (await view()).status === "paused");
  expect(await bot.call("work.apply", { id: (await claim(first.task)).id })).toEqual({ approved: true });
  expect(await status(first.task)).toBe(TaskStatus.InProgress);
  const release = await bot.call("work.quote", { agentId: agent.id, task: first.task, action: "release" });
  await bot.call("work.apply", { id: release.id });

  later(51 * 60);
  const late = "This order has too little of its time left. The buyer gets the price back when that time ends.";
  expect(await bot.call("work.list", { agentId: agent.id, task: second.task })).toMatchObject({ jobs: [], eligibility: { code: "late", message: late, retryable: false } });
  await expect(claim(second.task)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: late });
  expect((await bot.call("work.list", { agentId: agent.id })).leftOut).toContainEqual(expect.objectContaining({ task: second.task, code: "late", title: "Tea Lines" }));
  later(9 * 60 + 1);
  await buyer.tick();
  expect(await buyer.getJob(second.id, true)).toMatchObject({ status: "refunded" });
}, 90_000);

it("needs one deposit for all its services, and room for several orders costs nothing more", async () => {
  const { world, agent } = await sellingWorld({ offer: service("Tea Lines", { maxOpenJobs: 1 }) });
  const quote = async (maxOpenJobs: number, units = "2000000") => {
    const offer = service("Ink Lines", { maxOpenJobs });
    const { requiredBalance, sellerFunding } = await world.owner.call("earn.quote", { agentId: agent.id, offer: { ...offer, price: { ...offer.price, units } as typeof offer.price } });
    return { deposits: sellerFunding!.usdcDeposits!.units, sol: requiredBalance.lamports };
  };
  const one = await quote(1);
  expect(one.deposits).toBe("300000");
  expect(await quote(3)).toMatchObject({ deposits: "300000" });
  expect(BigInt((await quote(3)).sol) - BigInt(one.sol)).toBeLessThanOrEqual(1_000_000n);
  // The largest one counts: a tenth of 40.00 USDC.
  expect(await quote(3, "40000000")).toMatchObject({ deposits: "4000000" });
}, 60_000);

it("takes the next order while the buyer of the last one still looks at it, with the deposit that came back", async () => {
  const { world, agent, bot, order, status, claim } = await sellingWorld({ offer: service("Tea Lines", { maxOpenJobs: 3 }) });
  // Enough for one deposit, not for two.
  await world.fundUsdc(agent.address, 300_000n);
  for (const words of ["Green tea.", "Black tea.", "White tea."]) {
    const { task } = await order(words);
    expect(await bot.call("work.apply", { id: (await claim(task)).id })).toEqual({ approved: true });
    expect(await world.usdc(agent.address)).toBe(0n);
    const { hash } = await bot.call("work.write", { agentId: agent.id, task, text: `Two lines about it: ${words}` });
    await bot.call("work.apply", { id: (await bot.call("work.quote", { agentId: agent.id, task, action: "submit", expectedResultHash: hash })).id });
    expect(await status(task)).toBe(TaskStatus.PendingValidation);
    expect(await world.usdc(agent.address)).toBe(300_000n);
  }
  // Nobody has paid, and the three places are taken.
  await expect(order("Red tea.")).rejects.toThrow(/3 jobs at a time/);
}, 90_000);
