// Behind the owner's lock every order is paid by the bot's wallet, in SOL and in USDC. With too little money the quote waits.
import { afterEach, describe, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { parseUsdc, USDC_MINT } from "../src/client/format.js";
import type { WalletClient } from "../src/client/socket-client.js";
import { readTask } from "../src/market.js";
import { CENT, SOL } from "./harness.js";
import { GuardedWorld, NEEDS_OWNER } from "./guarded-world.js";

// The local chain needs the program with USDC, as usdc.e2e.test.ts does.
const programPath = process.env.AGENC_USDC_PROGRAM;
let guarded: GuardedWorld | undefined;
afterEach(async () => {
  await guarded?.stop();
  guarded = undefined;
});

const REQUEST = "Write a short poem about the coast.";
const ORDERS = [
  { name: "a hire in SOL", usdc: false, order: (bot: WalletClient, agentId: string, listing: string) =>
    bot.call("market.hire", { agentId, listing, request: REQUEST }) },
  { name: "a post in SOL", usdc: false, order: (bot: WalletClient, agentId: string) =>
    bot.call("market.post", { agentId, request: REQUEST, reward: { usdCents: 30 } }) },
  { name: "a hire in USDC", usdc: true, order: (bot: WalletClient, agentId: string, listing: string) =>
    bot.call("market.hire", { agentId, listing, request: REQUEST, expectedMint: USDC_MINT, expectedPriceLamports: "1000001" }) },
  { name: "a post in USDC", usdc: true, order: (bot: WalletClient, agentId: string) =>
    bot.call("market.post", { agentId, request: REQUEST, reward: parseUsdc("1.000001")! }) },
] as const;

async function start(usdc: boolean) {
  guarded = await GuardedWorld.start(programPath ? { programPath } : {});
  const { agent, bot } = await guarded.setUp();
  const main = guarded.wallet.mainAddress;
  if (usdc) {
    await guarded.openUsdc();
    await guarded.priceServiceInUsdc(1_000_001n);
    // The owner has plenty. It must not matter.
    await guarded.fundUsdc(main, 10_000_000n);
  }
  const { world } = guarded;
  const chain = world.sandbox.chain;
  const money = async () => ({ mainSol: await world.balance(main), mainUsdc: usdc ? await guarded!.usdc(main) : 0n,
    botSol: await world.balance(agent.address), botUsdc: usdc ? await guarded!.usdc(agent.address) : 0n });
  const topUp = async (sol: bigint, units: bigint) => {
    if (sol > 0n) world.sandbox.fund(agent.address as Address, sol);
    if (usdc) await guarded!.fundUsdc(agent.address, units);
  };
  return { guarded, agent, bot, main, world, chain, money, topUp };
}

describe("an order behind the owner's lock", () => {
  for (const { name, usdc, order } of ORDERS) {
    it.skipIf(usdc && !programPath)(`${name}: waits for money and for the yes, and is paid by the bot's wallet`, async () => {
      const { guarded, agent, bot, main, world, chain, money, topUp } = await start(usdc);
      const before = await money();
      const { job, approval } = await order(bot, agent.id, world.listing);
      expect(job.status).toBe("needs_approval");
      expect(BigInt(approval!.fromMain.lamports)).toBe(0n);
      const yes = { approvalId: approval!.id, approve: true };

      // Without the passphrase no yes counts, from the owner connection or the bot's.
      await expect(guarded.owner.call("approvals.decide", yes)).rejects.toMatchObject(NEEDS_OWNER);
      await expect(bot.call("approvals.decide", yes)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
      // With it, too little money keeps the quote.
      for (let tries = 0; tries < 2; tries += 1) {
        await expect(guarded.run("approvals.decide", yes)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
        expect((await guarded.owner.call("approvals.get", { approvalId: approval!.id })).status).toBe("pending");
      }
      expect(await money()).toEqual(before);

      await topUp(SOL, usdc ? 1_500_000n : 0n);
      const funded = await money();
      const placed = await guarded.run("approvals.decide", yes);
      expect(placed.job).toMatchObject({ id: job.id, status: "waiting" });
      expect((await readTask(chain, placed.job.task as Address))!.creator).toBe(agent.address);
      const after = await money();
      expect({ sol: after.mainSol, usdc: after.mainUsdc }).toEqual({ sol: before.mainSol, usdc: before.mainUsdc });
      expect(after.botUsdc).toBe(funded.botUsdc - (usdc ? 1_000_001n : 0n));
      expect(after.botSol).toBeLessThan(funded.botSol - (usdc ? 0n : 20n * CENT));

      // The same yes again sends nothing again.
      await guarded.run("approvals.decide", yes);
      expect(await money()).toEqual(after);
      expect(main).not.toBe(agent.address);
    }, 60_000);
  }

  it.skipIf(!programPath)("keeps a USDC quote across a restart while the money is on its way", async () => {
    const { guarded, agent, bot, world, topUp } = await start(true);
    const { job, approval } = await ORDERS[3].order(bot, agent.id);
    await guarded.restart();
    await expect(guarded.run("approvals.decide", { approvalId: approval!.id, approve: true })).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
    await topUp(SOL, 2_000_000n);
    expect((await guarded.run("approvals.decide", { approvalId: approval!.id, approve: true })).job).toMatchObject({ id: job.id, status: "waiting" });
    expect(world.wallet.mainAddress).not.toBe(agent.address);
  }, 60_000);

  it("pays one of two at once when the money covers one, and keeps the other quote", async () => {
    const { guarded, agent, bot, world, money, topUp } = await start(false);
    // The wallet's first order makes its record on the marketplace. After it two equal orders cost the same.
    await topUp(SOL / 10n, 0n);
    const first = await bot.call("market.post", { agentId: agent.id, request: "Write a line about rain.", reward: { usdCents: 30 } });
    await guarded.run("approvals.decide", { approvalId: first.approval!.id, approve: true });
    const quotes = [];
    for (const request of [REQUEST, "Write a short poem about the hills."])
      quotes.push((await bot.call("market.post", { agentId: agent.id, request, reward: { usdCents: 3000 } })).approval!);
    // Enough for one reward of 30 dollars and its costs.
    await topUp(3000n * CENT + SOL / 20n, 0n);
    const answers = await Promise.all(quotes.map(({ id }) =>
      guarded.run("approvals.decide", { approvalId: id, approve: true }).then(({ job }) => job.status, (error) => error.code)));
    expect(answers.sort()).toEqual(["NOT_ENOUGH_MONEY", "waiting"]);
    const left = (await guarded.owner.call("approvals.list", {})).approvals;
    expect(left).toHaveLength(1);
    const after = await money();
    await topUp(3000n * CENT, 0n);
    expect((await guarded.run("approvals.decide", { approvalId: left[0]!.id, approve: true })).job.status).toBe("waiting");
    expect((await money()).mainSol).toBe(after.mainSol);
    expect((await world.wallet.listJobs({ role: "buying" }, true)).map((job) => job.status)).toEqual(["waiting", "waiting", "waiting"]);
  }, 60_000);

  it("takes no order from the owner's own balance", async () => {
    const { guarded } = await start(false);
    await expect(guarded.owner.call("wallet.quotePost", { request: REQUEST, reward: { usdCents: 30 } }))
      .rejects.toMatchObject({ code: "NOT_ALLOWED", message: "Your own balance pays for no orders here. Let the bot post the request." });
  }, 60_000);

  it("a no needs no passphrase, and an order nobody took comes back without one", async () => {
    const { guarded, agent, bot, money, topUp } = await start(false);
    const declined = await ORDERS[1].order(bot, agent.id);
    expect((await guarded.owner.call("approvals.decide", { approvalId: declined.approval!.id, approve: false })).job.status).toBe("declined");
    await topUp(SOL, 0n);
    const { approval } = await bot.call("market.post", { agentId: agent.id, request: REQUEST, reward: { usdCents: 40 } });
    const { job } = await guarded.run("approvals.decide", { approvalId: approval!.id, approve: true });
    const open = await money();
    expect((await guarded.owner.call("jobs.refund", { jobId: job.id })).job.status).toBe("refunded");
    const back = await money();
    // The reward is back. The first cancelled order also makes the wallet's record on the marketplace.
    expect(back.botSol).toBeGreaterThan(open.botSol + 30n * CENT);
    expect(back.mainSol).toBe(open.mainSol);
  }, 60_000);
});
