// A bot behind its owner's lock that sells a service in USDC and does its orders by hand, and a buyer with a wallet of
// its own on the same local chain. Invented money only.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Address } from "@solana/kit";
import { getSetServiceListingStateDiscriminatorBytes, ListingState } from "@tetsuo-ai/marketplace-sdk";
import { getCompiledTransactionMessageDecoder } from "@solana/kit";
import type { WorkLimits } from "../src/client/limits.js";
import type { SellerOfferInput } from "../src/client/protocol.js";
import type { Chain } from "../src/chain.js";
import { readListing, readTask } from "../src/market.js";
import { USDC } from "../src/token.js";
import { AgencWallet } from "../src/wallet.js";
import { GuardedWorld } from "./guarded-world.js";
import { eventually, SOL } from "./harness.js";
import { limitsFor } from "./standing-world.js";

const HOUR = 3_600;
export const service = (name: string, terms: Partial<SellerOfferInput["terms"] & object> = {}): SellerOfferInput => ({ name, summary: `${name} for you.`, price: { mint: USDC, decimals: 6, units: "2000000" },
  terms: { inputs: ["The tea"], outputs: ["Two lines of text"], maxOpenJobs: 2, deliverySecs: HOUR, ...terms }, enableEarns: true, setupId: randomUUID() });

let running: { stop(): Promise<void> }[] = [];
/** For `afterEach`. */
export async function stopSelling(): Promise<void> { for (const one of running.splice(0)) await one.stop(); }

const STATE = Array.from(getSetServiceListingStateDiscriminatorBytes());

export async function sellingWorld({ work = { kinds: ["service"] }, offer: input = service("Tea Lines"), asked = async () => {}, before = async () => {}, chain, pollIntervalMs = 100 }:
  { work?: Partial<WorkLimits> | "none" | "off"; offer?: SellerOfferInput; /** Goes on while the host's program is asked. */ asked?: () => Promise<void>;
    /** Before the service is offered, and with it the bot registered. */ before?: (world: GuardedWorld) => Promise<void>; /** The connection of this wallet. */ chain?: (base: Chain) => Chain; /** How often its worker looks for work by itself. */ pollIntervalMs?: number } = {}) {
  /** How often a service was put on or taken off offer. */
  let changes = 0;
  /** What the host's program says before a job is taken: whether a bot waits (Desktop, bot/work/hand.ts). */
  let waits = true;
  /** The computer is gone: nothing it still sends arrives. */
  let gone = false;
  const world = await GuardedWorld.start({ ...(chain && { chain }),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (gone) throw new Error("This computer is gone.");
      const receipt = await base.sendAndConfirm(tx, guard);
      const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if ("instructions" in message && message.instructions.some(ix => STATE.every((byte, i) => ix.data?.[i] === byte))) changes++;
      return receipt;
    } }),
    earn: { attended: true, checkExecutionReady: async ({ signal }) => { await asked(); signal?.throwIfAborted(); if (!waits) throw new Error("No bot waits."); }, chosenRoomEnabled: () => true, pollIntervalMs, executor: {
      argv: [process.execPath, "-e", "process.exit(3)", "{prompt}"], mode: "sandboxed", isolatedJobRoom: true, jobRoom: true, byHand: true, envAllowlist: [], timeoutMs: 20_000 } } });
  running.push(world);
  await world.openUsdc();
  const { agent, bot } = await world.setUp();
  const { sandbox, clock } = world.world;
  sandbox.fund(agent.address as Address, SOL);
  await world.fundUsdc(agent.address, 5_000_000n);
  const limit = async (allowed: Partial<WorkLimits>) => world.run("limits.set", { agentId: agent.id, limits: await limitsFor(world.world, { work: allowed }) });
  if (work !== "none") await limit(work === "off" ? { kinds: ["service"] } : work);
  if (work === "off") await world.owner.call("limits.off", { agentId: agent.id });
  /** A service offered or changed with the owner's yes. Another one can go off offer by itself between the quote and the yes. Then the owner looks once more. */
  const offer = async (terms: SellerOfferInput, offerId?: string, again = true): Promise<void> => {
    const quote = await world.owner.call("earn.quote", { agentId: agent.id, offer: terms, ...(offerId && { offerId }) });
    await world.run("earn.offer", { agentId: agent.id, offer: terms, fundingQuoteId: quote.quoteId, ...(offerId && { offerId }) }).catch((error: Error) => {
      if (!again || !/Review a new quote\.$/.test(error.message)) throw error;
      return offer(terms, offerId, false);
    });
  };
  await before(world);
  await offer(input);
  const view = async (name = input.name) => (await world.owner.call("overview", { fresh: true })).agents[0]!.earn.offers.find(row => row.name === name)!;
  const live = async (name = input.name) => {
    await bot.call("earn.attend", { seconds: 90 });
    await eventually(async () => { await world.wallet.tick(); return (await view(name)).status === "live"; });
    return (await view(name)).listing!;
  };
  const listing = await live();
  const onOffer = async (address = listing) => (await readListing(sandbox.chain, address as Address))!.state === ListingState.Active;

  const buyer = await AgencWallet.open({ dataDir: mkdtempSync(path.join(tmpdir(), "buyer-")), unlockSecret: randomBytes(32), chain: sandbox.chain, services: sandbox.services,
    prices: sandbox.prices, now: () => clock.now, waitForCreation: async ms => later(ms / 1000) });
  running.unshift({ stop: () => buyer.close() });
  sandbox.fund(buyer.mainAddress, 5n * SOL);
  const payer = await buyer.createAgent("Buyer");
  await world.fundUsdc(buyer.mainAddress, 50_000_000n);
  const order = async (request: string) => {
    const { approval } = await buyer.hire({ agentId: payer.id, listing, request, expectedMint: USDC, expectedPriceLamports: "2000000" }, true);
    const job = await buyer.decideApproval(approval!.id, true);
    if (job.status !== "waiting") throw new Error(job.error ?? job.statusText);
    return { id: job.id, task: job.task as Address };
  };
  const status = async (task: Address) => (await readTask(sandbox.chain, task))!.status;
  /** Time passes for everybody. */
  const later = (seconds: number) => { clock.now += seconds * 1000; sandbox.advanceClock(seconds); };
  const claim = (task: string) => bot.call("work.quote", { agentId: agent.id, task, action: "claim" });
  return { world, agent, bot, buyer, listing, limit, offer, view, live, onOffer, order, status, later, claim, changes: () => changes, waits: (now: boolean) => { waits = now; },
    /** The marketplace's clock and this wallet's say the same from now on, as on any computer. At the beginning they are weeks apart, so limits have to be set again. */
    oneClock: async () => { sandbox.advanceClock(Math.round(clock.now / 1000) - await sandbox.chain.clusterTime({ fresh: true })); await limit(typeof work === "string" ? { kinds: ["service"] } : work); },
    /** Without a word to anybody, so its services stay as they are. */
    vanish: async () => { gone = true; await world.stop(); gone = false; } };
}
