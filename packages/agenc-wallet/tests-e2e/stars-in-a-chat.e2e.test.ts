// In a chat the stars for a paid order come with the message after the payment. A service that takes one order at a time
// waits for them for a moment, then its place is free again, also before the buyer's computer falls asleep.
import { afterEach, expect, it, vi } from "vitest";
import type { Address } from "@solana/kit";
import { getServiceListingDecoder, getServiceListingEncoder } from "@tetsuo-ai/marketplace-sdk";
import { USDC_MINT } from "../src/client/format.js";
import { readListing } from "../src/market.js";
import { eventually, ownerShown, SOL } from "./harness.js";
import { GuardedWorld } from "./guarded-world.js";

// The local chain needs the program with USDC, as usdc.e2e.test.ts does.
const programPath = process.env.AGENC_USDC_PROGRAM;
let guarded: GuardedWorld | undefined;
afterEach(async () => { vi.useRealTimers(); await guarded?.stop(); guarded = undefined; });

/** A bot with a hire that is delivered, from a service with this many places. */
async function delivered(places: number) {
  let price: number | null = 100;
  const world = guarded = await GuardedWorld.start({ config: { prices: { solUsd: async () => price } } });
  const { agent, bot } = await world.setUp(), { sandbox, listing } = world.world, address = listing as Address;
  const row = sandbox.market.svm.getAccount(address);
  if (!row.exists) throw new Error("There is no service.");
  sandbox.market.svm.setAccount({ ...row, data: Uint8Array.from(getServiceListingEncoder().encode({ ...getServiceListingDecoder().decode(row.data), maxOpenJobs: places })) });
  sandbox.fund(agent.address as Address, SOL);
  const { job: { id: jobId }, approval } = await bot.call("market.hire", { agentId: agent.id, listing, request: "A haiku." });
  await world.run("approvals.decide", { approvalId: approval!.id, approve: true });
  expect(await sandbox.workOnce()).toBe(1);
  await eventually(async () => (await bot.call("jobs.get", { jobId })).job.status === "delivered" || null);
  return { world, agent, bot, jobId, clock: world.world.clock, noPrice: () => { price = null; },
    async pay() {
      const { quote } = await world.owner.call("jobs.reviewRecord", { jobId, termsOnly: true });
      const { job } = await world.run("jobs.approve", { jobId, quoteId: quote!.id, shown: await ownerShown(world.wallet, jobId, quote!) });
      expect(job.status).toBe("paid");
    },
    quote: (score: number) => bot.call("jobs.ratingQuote", { jobId, score }),
    rate: (score: number, ratingQuoteId: string) => world.run("jobs.rate", { jobId, score, ratingQuoteId }),
    taken: async () => (await readListing(sandbox.chain, address))!.openJobs,
    stars: async () => { const { totalRating, ratingCount } = (await readListing(sandbox.chain, address))!; return [Number(totalRating), Number(ratingCount)]; } };
}

it("takes the stars that are named right after the payment, once, and gives the place free with them", async () => {
  const { pay, quote, rate, taken, stars, world, clock } = await delivered(1);
  await pay();
  clock.now += 30_000;
  await world.wallet.tick();
  expect(await taken()).toBe(1);
  const { id, maximumDebit } = await quote(5);
  expect(BigInt(maximumDebit.lamports)).toBeGreaterThan(0n);
  expect((await rate(5, id)).job.rating).toBe(5);
  expect(await stars()).toEqual([5, 1]);
  // Right then, not when the time for stars would be over.
  await eventually(async () => await taken() === 0 || null, 5_000);
  // The same step again changes nothing and costs nothing.
  expect((await rate(5, id)).job.rating).toBe(5);
  expect(await stars()).toEqual([5, 1]);
}, 60_000);

it("gives the place free by itself when no word about stars comes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const { pay, quote, taken, clock, world } = await delivered(1);
  await pay();
  await world.wallet.tick();
  expect(await taken()).toBe(1);
  clock.now += 45_000;
  // No pass of the wallet is needed for it: this computer sleeps soon.
  await vi.advanceTimersByTimeAsync(45_000);
  await eventually(async () => await taken() === 0 || null);
  await expect(quote(5)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "This hire is unavailable for rating." });
}, 60_000);

it("keeps it as long as the costs of the stars hold, so that it does not close between the question and the yes", async () => {
  const { pay, quote, rate, taken, clock, world, stars } = await delivered(1);
  await pay();
  clock.now += 40_000;
  const { id } = await quote(2);
  clock.now += 60_000;
  await world.wallet.tick();
  expect(await taken()).toBe(1);
  await rate(2, id);
  expect(await stars()).toEqual([2, 1]);
}, 60_000);

it("needs no daily amount and no dollar price: the owner's word is with every step here", async () => {
  const { pay, quote, rate, agent, world, noPrice, clock } = await delivered(3);
  await world.run("agents.setPolicy", { agentId: agent.id, policy: { askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } } });
  await pay();
  noPrice();
  clock.now += 10 * 60_000;
  expect((await rate(4, (await quote(4)).id)).job.rating).toBe(4);
}, 60_000);

it.skipIf(!programPath)("gives no costs of stars for a price in USDC, because the marketplace takes none there", async () => {
  const world = guarded = await GuardedWorld.start({ programPath: programPath! }), { agent, bot } = await world.setUp(), { sandbox, listing } = world.world;
  await world.openUsdc();
  await world.priceServiceInUsdc(1_000_000n);
  sandbox.fund(agent.address as Address, SOL);
  await world.fundUsdc(agent.address, 5_000_000n);
  const { job: { id: jobId }, approval } = await bot.call("market.hire", { agentId: agent.id, listing, request: "A haiku.", expectedMint: USDC_MINT, expectedPriceLamports: "1000000" });
  await world.run("approvals.decide", { approvalId: approval!.id, approve: true });
  await expect(bot.call("jobs.ratingQuote", { jobId, score: 5 })).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "The marketplace takes stars only for a service that is paid in SOL." });
}, 60_000);
