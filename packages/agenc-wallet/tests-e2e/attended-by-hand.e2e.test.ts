// The services of a bot that does its work by hand, behind the owner's lock, on a computer that falls asleep: who may do
// what with them, and which of them are on offer. Priced in USDC, with a buyer's wallet of its own.
import { randomUUID } from "node:crypto";
import type { Address } from "@solana/kit";
import { ListingState } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import type { SellerOfferInput } from "../src/client/protocol.js";
import { readListing } from "../src/market.js";
import { USDC } from "../src/token.js";
import { GuardedWorld, NEEDS_OWNER } from "./guarded-world.js";
import { eventually, SOL } from "./harness.js";

const service = (name: string, units = "2000000"): SellerOfferInput => ({ name, summary: `${name} for you.`, price: { mint: USDC, decimals: 6, units },
  terms: { inputs: ["A word"], outputs: ["Two lines of text"], maxOpenJobs: 1, deliverySecs: 3_600 }, enableEarns: true, setupId: randomUUID() });

let guarded: GuardedWorld | undefined;
afterEach(async () => { await guarded?.stop(); guarded = undefined; });

async function start() {
  const published: Record<string, unknown>[] = [];
  const world = guarded = await GuardedWorld.start({
    services: base => ({ ...base, publishListing: input => { published.push(input.spec); return base.publishListing(input); } }),
    earn: { attended: true, checkExecutionReady: async () => {}, chosenRoomEnabled: () => true, pollIntervalMs: 100, executor: {
      argv: [process.execPath, "-e", "process.exit(3)", "{prompt}"], mode: "sandboxed", isolatedJobRoom: true, jobRoom: true, byHand: true, envAllowlist: [], timeoutMs: 20_000 } },
  });
  await world.openUsdc();
  const { agent, bot } = await world.setUp();
  const { sandbox } = world.world;
  sandbox.fund(agent.address as Address, SOL);
  await world.fundUsdc(agent.address, 5_000_000n);
  const offer = async (input: SellerOfferInput, offerId?: string) => {
    const quote = await world.owner.call("earn.quote", { agentId: agent.id, offer: input, ...(offerId && { offerId }) });
    const change = { agentId: agent.id, offer: input, fundingQuoteId: quote.quoteId, ...(offerId && { offerId }) };
    await expect(world.owner.call("earn.offer", change)).rejects.toMatchObject(NEEDS_OWNER);
    return world.run("earn.offer", change);
  };
  const view = async (name: string) => (await world.owner.call("overview", { fresh: true })).agents[0]!.earn.offers.find(row => row.name === name)!;
  const state = async (name: string) => {
    const { listing } = await view(name);
    return listing && ListingState[(await readListing(sandbox.chain, listing as Address))!.state];
  };
  return { world, agent, bot, offer, view, state, published };
}

it("puts only the services on offer that the bot names, and gives the owner's connection no way to say that it is here", async () => {
  const { world, agent, bot, offer, view, state, published } = await start();
  await offer(service("Tea Lines"));
  await offer(service("Ink Lines", "4000000"));
  const [tea, ink] = [(await view("Tea Lines")).id, (await view("Ink Lines")).id];
  expect(await view("Tea Lines")).toMatchObject({ status: "paused", wanted: true, listed: false, deposit: { units: "300000", mint: USDC } });
  expect(await view("Ink Lines")).toMatchObject({ deposit: { units: "400000" } });

  await expect(world.owner.call("earn.attend", { agentId: agent.id, seconds: 30 })).rejects.toMatchObject(NEEDS_OWNER);
  await bot.call("earn.attend", { seconds: 90, offers: [tea] });
  await eventually(async () => { await world.wallet.tick(); return (await view("Tea Lines")).status === "live"; });
  expect(await view("Ink Lines")).toMatchObject({ status: "paused", listed: false,
    statusText: "Your bot takes no orders for this service right now. It goes back on offer when it does." });
  await bot.call("earn.attend", { seconds: 90, offers: [ink] });
  await eventually(async () => { await world.wallet.tick(); return await state("Tea Lines") === "Paused" && await state("Ink Lines") === "Active"; });
  // Nobody can hand files that only a job room may open to a bot that works by hand.
  expect(published).toHaveLength(2);
  for (const spec of published) expect(JSON.stringify(spec)).not.toContain("privateInputs");

  // Anybody on the owner's side may say that nobody is here. That only takes services off.
  await world.owner.call("earn.attend", { agentId: agent.id, seconds: 0 });
  await eventually(async () => await state("Ink Lines") === "Paused");
  await expect(bot.call("earn.attend", { seconds: 121 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(bot.call("earn.attend", { seconds: 30, offers: "Tea Lines" as never })).rejects.toMatchObject({ code: "BAD_REQUEST" });
}, 60_000);

it("lets the bot take a service off, and only the owner's passphrase put it back or end it", async () => {
  const { world, agent, bot, offer, view, state } = await start();
  await offer(service("Tea Lines"));
  await bot.call("earn.attend", { seconds: 90 });
  await eventually(async () => { await world.wallet.tick(); return (await view("Tea Lines")).status === "live"; });
  const { id } = await view("Tea Lines");
  expect(await bot.call("earn.withdraw", { offerId: id })).toEqual({ status: "paused" });
  expect(await state("Tea Lines")).toBe("Paused");
  expect(await view("Tea Lines")).toMatchObject({ wanted: false });

  await offer(service("Tea Lines"), id);
  await eventually(async () => await state("Tea Lines") === "Active");
  // The background part has the owner's connection. Without the passphrase it can take a service off, never end it.
  await world.owner.call("earn.withdraw", { agentId: agent.id, offerId: id });
  expect(await state("Tea Lines")).toBe("Paused");
  await expect(bot.call("earn.retireOffer", { agentId: agent.id, offerId: id })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  await expect(world.owner.call("earn.retireOffer", { agentId: agent.id, offerId: id })).rejects.toMatchObject(NEEDS_OWNER);
  const after = await world.run("earn.retireOffer", { agentId: agent.id, offerId: id });
  expect(after.earn.offers[0]).toMatchObject({ retired: true, wanted: false });
  expect(await state("Tea Lines")).toBe("Retired");
}, 60_000);
