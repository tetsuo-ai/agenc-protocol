// Standing limits behind the owner's lock: only the passphrase sets them, and the bot's own connection then takes jobs,
// orders and pays inside them without one.
import { afterEach, describe, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { parseUsdc, USDC_MINT } from "../src/client/format.js";
import { readTask } from "../src/market.js";
import { CENT, eventually, SOL } from "./harness.js";
import { GuardedWorld, NEEDS_OWNER } from "./guarded-world.js";
import { CURRENCIES, limitsFor, readDelivery } from "./standing-world.js";

let guarded: GuardedWorld | undefined;
afterEach(async () => { await guarded?.stop(); guarded = undefined; });

async function start(options: Parameters<typeof GuardedWorld.start>[0] = {}, money = SOL) {
  const world = guarded = await GuardedWorld.start(options);
  await world.openUsdc();
  const { agent, bot } = await world.setUp();
  if (money > 0n) world.world.sandbox.fund(agent.address as Address, money);
  await world.fundUsdc(agent.address, 10_000_000n);
  const set = async (patch: Parameters<typeof limitsFor>[1] = {}) =>
    world.run("limits.set", { agentId: agent.id, limits: await limitsFor(world.world, patch) });
  return { world, agent, bot, set, agentId: agent.id };
}

it("sets limits with the passphrase only, and reads them and switches them off without it", async () => {
  const { world, agentId, bot, set } = await start();
  const limits = await limitsFor(world.world);
  await expect(world.owner.call("limits.set", { agentId, limits })).rejects.toMatchObject(NEEDS_OWNER);
  await expect(bot.call("limits.set", { agentId, limits })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  expect(await bot.call("limits.mine", {})).toMatchObject({ state: "off", limits: null });
  // Whoever starts this wallet waits for these names before the owner can set any limits.
  expect((await world.owner.call("overview", {})).capabilities).toEqual(expect.arrayContaining(["standing-limits-v1", "by-hand-v1"]));
  expect(await set()).toMatchObject({ state: "on" });
  expect(await world.owner.call("limits.get", { agentId })).toMatchObject({ state: "on", limits: { until: limits.until } });
  expect((await world.owner.call("overview", {})).capabilities).toEqual(expect.arrayContaining(["owner-guard-v1", "standing-limits-v1", "by-hand-v1"]));
  expect(await world.owner.call("limits.off", { agentId })).toMatchObject({ state: "off" });
  expect(await bot.call("limits.mine", {})).toMatchObject({ state: "off" });
  await expect(world.owner.call("limits.set", { agentId, limits })).rejects.toMatchObject(NEEDS_OWNER);
}, 60_000);

describe.each(CURRENCIES)("in %s", currency => {
  const order = (kind: "hire" | "post", bot: GuardedWorld["owner"], agentId: string) => kind === "post"
    ? bot.call("market.post", { agentId, request: `Write a line about rain, number ${Math.random()}.`, reward: currency === "SOL" ? { usdCents: 30 } : parseUsdc("2")! })
    : bot.call("market.hire", { agentId, listing: guarded!.world.listing, request: `A haiku, number ${Math.random()}.`,
      ...(currency === "USDC" && { expectedMint: USDC_MINT, expectedPriceLamports: "2000000" }) });

  it.each(["hire", "post"] as const)("a %s inside the limits is paid by the bot's wallet without the passphrase, one outside waits for it", async kind => {
    const { world, agent, agentId, bot, set } = await start();
    if (currency === "USDC") await world.priceServiceInUsdc(2_000_000n);
    // Without limits every order waits.
    expect(await order(kind, bot, agentId)).toMatchObject({ job: { status: "needs_approval" } });
    await set({ buy: { orders: 1 } });
    const { job, approval } = await order(kind, bot, agentId);
    expect(approval).toBeNull();
    expect((await readTask(world.world.sandbox.chain, job.task as Address))!.creator).toBe(agent.address);
    const outside = await order(kind, bot, agentId);
    expect(outside).toMatchObject({ job: { status: "needs_approval" }, approval: { outsideLimits: expect.stringMatching(/allow 1 order/) } });
    const yes = { approvalId: outside.approval!.id, approve: true };
    await expect(world.owner.call("approvals.decide", yes)).rejects.toMatchObject(NEEDS_OWNER);
    expect((await world.run("approvals.decide", yes)).job).toMatchObject({ id: outside.job.id, status: "waiting" });
    expect((await bot.call("limits.mine", {})).left).toMatchObject({ orders: 0 });
  }, 60_000);
});

it("keeps the quote of an order the money no longer covers, and counts nothing of it", async () => {
  const { world, agent, agentId, bot, set } = await start({}, SOL / 10n);
  await set({ buy: { perOrderCents: 3100, totalCents: 10_000 } });
  // The wallet's first order makes its record on the marketplace. After it two equal orders cost the same.
  await bot.call("market.post", { agentId, request: "Write a line about rain.", reward: { usdCents: 30 } });
  world.world.sandbox.fund(agent.address as Address, 3000n * CENT + SOL / 20n);
  const made = await Promise.all(["hills", "coast"].map(about => bot.call("market.post", { agentId, request: `Write a line about the ${about}.`, reward: { usdCents: 3000 } })));
  const jobs = await Promise.all(made.map(({ job }) => bot.call("jobs.get", { jobId: job.id })));
  expect(jobs.map(({ job }) => job.status).sort()).toEqual(["needs_approval", "waiting"]);
  expect((await bot.call("limits.mine", {})).left).toMatchObject({ orders: 1, spendCents: 10_000 - 3030 });
  const [waiting] = (await world.owner.call("approvals.list", {})).approvals;
  expect(waiting!.outsideLimits).toBe("The agent's balance is too low for this. Add money, then approve this quote.");
  await expect(world.run("approvals.decide", { approvalId: waiting!.id, approve: true })).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  world.world.sandbox.fund(agent.address as Address, 3000n * CENT);
  expect((await world.run("approvals.decide", { approvalId: waiting!.id, approve: true })).job.status).toBe("waiting");
  // The owner's own yes is not one of the bot's orders.
  expect((await bot.call("limits.mine", {})).left).toMatchObject({ orders: 1, spendCents: 10_000 - 3030 });
}, 60_000);

it("says how much money is missing for an order the limits cover", async () => {
  const { world, agent, agentId, bot, set } = await start({}, 0n);
  await set({ buy: { perOrderCents: 2000, totalCents: 9000 } });
  const quote = async (reward: Parameters<typeof bot.call<"market.post">>[1]["reward"]) =>
    (await bot.call("market.post", { agentId, request: `Write a line, number ${Math.random()}.`, reward })).approval!;
  // Everything is missing at first, and exactly that much is enough.
  const said = (await quote({ usdCents: 30 })).outsideLimits!;
  const missing = /^The agent's balance is too low for this\. Add (0\.\d{1,4}) SOL, then approve this quote\.$/.exec(said);
  expect(missing, said).not.toBeNull();
  world.world.sandbox.fund(agent.address as Address, BigInt(Math.round(Number(missing![1]) * 1e9)));
  expect((await bot.call("market.post", { agentId, request: "Write a line about rain.", reward: { usdCents: 30 } })).approval).toBeNull();
  world.world.sandbox.fund(agent.address as Address, SOL);
  expect((await quote(parseUsdc("12.50")!)).outsideLimits).toBe("The agent's balance is too low for this. Add 2.50 USDC, then approve this quote.");
}, 60_000);

it("lets the bot pay for a delivery only inside limits that say so", async () => {
  const { world, agentId, bot, set } = await start();
  const deliver = async (limits: Parameters<typeof set>[0]) => {
    await set(limits);
    const { job } = await bot.call("market.hire", { agentId, listing: world.world.listing, request: `A haiku, number ${Math.random()}.` });
    await eventually(async () => {
      await world.world.sandbox.workOnce();
      await world.wallet.tick();
      return (await bot.call("jobs.get", { jobId: job.id })).job.status === "delivered";
    });
    await readDelivery(world.wallet, job.id, agentId);
    const { quote } = await bot.call("jobs.reviewRecord", { jobId: job.id, termsOnly: true });
    return { jobId: job.id, quoteId: quote!.id };
  };
  const first = await deliver({ buy: { payAlone: false } });
  await expect(bot.call("jobs.approve", first)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: "The limits leave every payment to the owner." });
  await world.owner.call("limits.off", { agentId });
  await expect(bot.call("jobs.approve", first)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
  const second = await deliver({ buy: { payAlone: true } });
  await expect(bot.call("jobs.approve", first)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
  expect((await bot.call("jobs.approve", second)).job.status).toBe("paid");
}, 60_000);

it("never lets the bot pay when no limits were set", async () => {
  const { world, agentId, bot } = await start();
  const { approval, job } = await bot.call("market.hire", { agentId, listing: world.world.listing, request: "A haiku about salt." });
  await world.run("approvals.decide", { approvalId: approval!.id, approve: true });
  await expect(bot.call("jobs.approve", { jobId: job.id, quoteId: "any" })).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: "No limits are set, so the owner decides." });
}, 60_000);
