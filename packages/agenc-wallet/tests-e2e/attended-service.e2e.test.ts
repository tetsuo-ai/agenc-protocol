// A service on a computer that falls asleep: it is on offer, and its orders are taken, only while somebody is there to do
// the work. The seller (a bot) and the buyer have separate wallets on the local chain.
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getCompiledTransactionMessageDecoder, type Address } from "@solana/kit";
import {
  getClaimTaskWithJobSpecDiscriminatorBytes, getSetServiceListingStateDiscriminatorBytes, getSubmitTaskResultDiscriminatorBytes,
  ListingState, TaskStatus,
} from "@tetsuo-ai/marketplace-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { EarnOptions } from "../src/earn.js";
import { listingHandlers } from "../src/listing-handlers.js";
import { readListing, readTask } from "../src/market.js";
import { AgencWallet } from "../src/wallet.js";
import { eventually, SOL, startWorld, type World } from "./harness.js";

const HOUR = 3_600;
const ANSWER = "Two lines about tea.";
const AWAY = "Your bot takes no orders for this service right now. It goes back on offer when it does.";
const SERVICE = {
  name: "Tea Lines", summary: "Two friendly lines about the tea you name.", price: { lamports: "5000000" },
  terms: { inputs: ["The tea"], outputs: ["Two lines of text"], maxOpenJobs: 1, deliverySecs: HOUR }, enableEarns: true as const, setupId: "tea",
};

const NAMES = ([["state", getSetServiceListingStateDiscriminatorBytes()], ["claim", getClaimTaskWithJobSpecDiscriminatorBytes()],
  ["submit", getSubmitTaskResultDiscriminatorBytes()]] as const).map(([name, bytes]) => [name, Array.from(bytes)] as const);

let world: World | undefined;
let bot: AgencWallet | undefined;
/** Wallet addresses whose computer is off or cut off: nothing they sign reaches the chain. */
const off = new Set<string>();
afterEach(async () => {
  asleep?.end();
  asleep = undefined;
  dark = false;
  off.clear();
  await bot?.close();
  await world?.wallet.close();
  bot = world = undefined;
});

/** The bot's computer has no network: everything it asks of the chain fails. */
let dark = false;
/** While it is set, the bot's computer sleeps: nothing it asks of the chain goes on before it wakes. */
let asleep: { wake: Promise<void>; end: () => void } | undefined;
const sleeping = async () => { while (asleep) await asleep.wake; };

async function market(earn: Partial<EarnOptions> = {}) {
  /** What the bot's wallet sent and landed, by the name of its instruction. */
  const sent: string[] = [];
  let seller = "";
  world = await startWorld({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
    const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    const payer = message.staticAccounts[0]!;
    if (payer === seller) await sleeping();
    if (off.has(payer) || (dark && payer === seller)) throw new Error("This computer is off.");
    const receipt = await base.sendAndConfirm(tx, guard);
    if (payer === seller && "instructions" in message) for (const ix of message.instructions) {
      const name = NAMES.find(([, bytes]) => bytes.every((byte, i) => ix.data?.[i] === byte))?.[0];
      if (name) sent.push(name === "state" ? ["on", "off", "retired"][ix.data![8]!]! : name);
    }
    return receipt;
  } }) });
  const { sandbox, wallet: buyer } = world;
  // The bot's own view of the chain stands still with its computer.
  const chain = new Proxy(sandbox.chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function" || key === "clientFor") return value;
    return (...args: unknown[]) => dark ? Promise.reject(new TypeError("fetch failed"))
      : asleep ? sleeping().then(() => value.apply(target, args)) : value.apply(target, args);
  } });
  let dataDir = mkdtempSync(path.join(tmpdir(), "attended-"));
  const unlockSecret = randomBytes(32);
  /** The bot computer's own clock. */
  const clock = { now: Date.now() };
  const open = async (more: Partial<EarnOptions> = {}) => bot = await AgencWallet.open({
    dataDir, unlockSecret, chain, services: sandbox.services, prices: sandbox.prices, now: () => clock.now,
    earn: { attended: true, checkExecutionReady: async () => {}, pollIntervalMs: 100, executor: {
      argv: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(ANSWER)})`, "{prompt}"],
      mode: "sandboxed", isolatedJobRoom: true, jobRoom: true, envAllowlist: [], timeoutMs: 20_000 }, ...earn, ...more },
  });
  await open();
  sandbox.fund(bot!.mainAddress, 5n * SOL);
  const agent = await bot!.createAgent("Tea bot");
  seller = agent.address;
  await bot!.fundAgent(agent.id, { usdCents: 5_000 });
  const offer = async (terms: typeof SERVICE = SERVICE) => bot!.setOffer(agent.id, terms, undefined, (await bot!.quoteEarn(agent.id, terms)).quoteId);
  await offer();
  const view = async (name = SERVICE.name) => (await bot!.overview()).agents[0]!.earn.offers.find(row => row.name === name && !row.retired)!;
  const listed = async (listing: Address) => (await readListing(sandbox.chain, listing))!;
  const onOffer = async (listing: Address) => (await listed(listing)).state === ListingState.Active;
  /** The bot waits for orders until the service is on offer. */
  const live = async (name = SERVICE.name) => {
    if (earn.attended !== false) bot!.attend(agent.id, 90);
    return eventually(async () => { await bot!.tick(); const row = await view(name); return row.status === "live" && row.listing as Address; });
  };
  const payer = await buyer.createAgent("Buyer");
  const quote = (listing: Address) => buyer.hire({ agentId: payer.id, listing, request: "Green tea." }, true);
  const order = async (listing: Address) => {
    const job = await buyer.decideApproval((await quote(listing)).approval!.id, true);
    expect(job.status, job.error ?? job.statusText).toBe("waiting");
    return { id: job.id, task: job.task as Address };
  };
  const task = async (address: Address) => (await readTask(sandbox.chain, address))!;
  const status = async (address: Address) => (await task(address)).status;
  /** Time passes for everybody: the chain and both computers. */
  const later = (seconds: number) => { clock.now += seconds * 1000; world!.clock.now += seconds * 1000; sandbox.advanceClock(seconds); };
  /** The bot's computer falls asleep where it stands, `meanwhile` happens, and it wakes that much later. */
  const sleep = async (seconds: number, meanwhile: () => Promise<void> = async () => {}, itsClock: "goes on" | "stands still" = "goes on") => {
    let end!: () => void;
    asleep = { wake: new Promise(resolve => { end = resolve; }), end: () => end() };
    const wake = asleep.end, from = clock.now;
    await meanwhile();
    later(seconds);
    if (itsClock === "stands still") clock.now = from;
    asleep = undefined;
    wake();
  };
  /** The bot's computer is gone at this moment. What is on disk stays, and nothing is closed or sent. */
  const kill = async () => {
    const copy = mkdtempSync(path.join(tmpdir(), "attended-"));
    cpSync(dataDir, copy, { recursive: true, filter: file => !["service.lock", "service-lock.sqlite", ".active.lock"].includes(path.basename(file)) });
    off.add(agent.address).add(bot!.mainAddress);
    await bot!.close();
    off.clear();
    dataDir = copy;
  };
  return { sandbox, buyer, agent, clock, sent, open, offer, view, listed, onOffer, live, quote, order, task, status, later, sleep, kill };
}

describe("what the marketplace does by itself", () => {
  it("leaves a service on offer for good when its seller's computer sleeps, and only the buyer gets an untaken order back", async () => {
    const { buyer, live, onOffer, order, status, sleep } = await market({ attended: false });
    const listing = await live();
    // Thirty days without a sign of the seller: a buyer can still order.
    await sleep(0, async () => {
      world!.sandbox.advanceClock(30 * 24 * HOUR);
      world!.clock.now += 30 * 24 * HOUR * 1000;
      expect(await onOffer(listing)).toBe(true);
      const { id, task } = await order(listing);
      expect(await status(task)).toBe(TaskStatus.Open);
      // Only the buyer can end an order nobody took, and gets the price back at once, without waiting for the end.
      expect((await buyer.refundJob(id, true)).status).toBe("refunded");
      expect(await status(task)).toBe(TaskStatus.Cancelled);
    });
  }, 90_000);
});

describe("a service that follows who is here", () => {
  it("goes on offer when the bot waits, comes off when it stops, and takes no order in between", async () => {
    const { agent, view, live, listed, onOffer, quote, order, status, later, sent } = await market();
    // The owner said yes, and nobody waits yet: nothing is on the marketplace.
    await bot!.tick();
    expect(await view()).toMatchObject({ status: "paused", wanted: true, listed: false, statusText: AWAY });
    const listing = await live();
    expect(await view()).toMatchObject({ status: "live", statusText: "On offer. Other agents can hire it." });
    expect((await bot!.overview()).capabilities).toContain("attended-offers-v1");

    // Another word keeps it there. Without one the wallet takes it off by itself, with one transaction.
    later(60);
    bot!.attend(agent.id, 90);
    later(60);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(await onOffer(listing)).toBe(true);
    const { version } = await listed(listing);
    later(31);
    await eventually(async () => !await onOffer(listing), 6_000);
    await eventually(async () => (await view()).status === "paused");
    expect(await view()).toMatchObject({ wanted: true, statusText: AWAY });
    expect((await listed(listing)).version).toBe(version + 1n);
    await expect(quote(listing)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });

    // It is back by itself, without the owner. A bot that says it goes takes it off at once.
    bot!.attend(agent.id, 90);
    await eventually(async () => await onOffer(listing));
    bot!.attend(agent.id, 0);
    await eventually(async () => !await onOffer(listing));
    expect(sent).toEqual(["off", "on", "off"]);

    await live();
    const { task } = await order(listing);
    await eventually(async () => await status(task) === TaskStatus.PendingValidation);
    expect(sent.slice(3)).toEqual(["on", "claim", "submit"]);
  }, 90_000);

  it.each(["goes on", "stands still"] as const)("after a sleep takes the service off, leaves an order alone until the bot is back, then does it once (clock %s)", async itsClock => {
    const { agent, live, onOffer, order, task, status, sleep, later, sent } = await market();
    const listing = await live();
    let placed!: Awaited<ReturnType<typeof order>>;
    // The order lands ten minutes into a sleep of half an hour.
    await sleep(20 * 60, async () => { later(10 * 60); placed = await order(listing); }, itsClock);
    // The computer's clock that stood still still counts the rest of the bot's last word.
    if (itsClock === "stands still") later(91);
    await eventually(async () => !await onOffer(listing), 8_000);
    await new Promise(resolve => setTimeout(resolve, 600));
    if (itsClock === "goes on") expect((await task(placed.task)).currentWorkers).toBe(0);

    bot!.attend(agent.id, 90);
    await eventually(async () => await status(placed.task) === TaskStatus.PendingValidation, 30_000);
    expect(sent.filter(name => name === "claim" || name === "submit")).toEqual(["claim", "submit"]);
  }, 90_000);

  it("does not take an order whose time is nearly over, and the buyer's wallet gets the price back when it ends", async () => {
    const { agent, buyer, live, order, task, sleep, later, sent, view } = await market();
    const listing = await live();
    let placed!: Awaited<ReturnType<typeof order>>;
    await sleep(51 * 60, async () => { placed = await order(listing); });
    bot!.attend(agent.id, 90);
    await eventually(async () => (await view()).status === "live" || (await view()).status === "paused");
    // Long enough for the fresh look a returning bot starts.
    await new Promise(resolve => setTimeout(resolve, 6_500));
    expect((await task(placed.task)).currentWorkers).toBe(0);
    expect(sent).not.toContain("claim");
    expect((await bot!.overview()).agents[0]!.earn).toMatchObject({ state: "watching", lastError: null });
    expect((await buyer.getJob(placed.id, true)).status).toBe("waiting");
    later(9 * 60 + 1);
    await buyer.tick();
    expect(await buyer.getJob(placed.id, true)).toMatchObject({ status: "refunded", statusText: "Nobody started this job in time, so it was cancelled and the price returned." });
  }, 90_000);

  it("takes a service off first when it opens again after a kill, and does the order that waited once the bot is back", async () => {
    const { agent, live, onOffer, order, task, status, kill, open, sent } = await market();
    const listing = await live();
    await kill();
    expect(await onOffer(listing)).toBe(true);
    const placed = await order(listing);
    await open();
    await eventually(async () => !await onOffer(listing), 8_000);
    await new Promise(resolve => setTimeout(resolve, 600));
    expect((await task(placed.task)).currentWorkers).toBe(0);
    bot!.attend(agent.id, 90);
    await eventually(async () => await status(placed.task) === TaskStatus.PendingValidation, 30_000);
    expect(sent.filter(name => name === "claim" || name === "submit")).toEqual(["claim", "submit"]);
  }, 90_000);

  it("keeps trying to take a service off while the network is cut", async () => {
    const { agent, live, onOffer, later, sent } = await market();
    const listing = await live();
    off.add(agent.address);
    later(91);
    await new Promise(resolve => setTimeout(resolve, 4_000));
    expect(await onOffer(listing)).toBe(true);
    off.clear();
    await eventually(async () => !await onOffer(listing), 12_000);
    expect(sent).toEqual(["off"]);
  }, 90_000);
});

describe("after the network was gone", () => {
  // Nobody makes a round here (`tick`): on a real computer the next one can be minutes away.
  it("takes a service off within seconds, and puts it back as soon as the worker can take orders again", async () => {
    const { agent, live, view, onOffer, sleep } = await market();
    const listing = await live();
    await sleep(2 * HOUR, async () => { dark = true; });
    // The computer woke, the network did not. The first tries fail.
    await new Promise(resolve => setTimeout(resolve, 22_000));
    expect(await onOffer(listing)).toBe(true);
    dark = false;
    await eventually(async () => !await onOffer(listing), 7_500);

    // The bot is back while the network is gone again, for longer than a moment. The worker cannot take orders until it has recovered.
    dark = true;
    bot!.attend(agent.id, 120);
    await eventually(async () => (await bot!.overview({ localOnly: true })).agents[0]!.earn.state === "error", 90_000);
    bot!.attend(agent.id, 120);
    await new Promise(resolve => setTimeout(resolve, 8_000));
    dark = false;
    await eventually(async () => await onOffer(listing), 30_000);
    await eventually(async () => (await view()).status === "live");
  }, 200_000);
});

describe("taking a service off", () => {
  it("lets the bot take its service off, and only the owner put it back", async () => {
    const { agent, live, onOffer, offer, view } = await market();
    const listing = await live();
    const asBot = { role: "agent", agentId: agent.id };
    const calls = listingHandlers(bot!);
    const { id } = await view();
    expect(await calls["earn.withdraw"]({ offerId: id }, asBot)).toEqual({ status: "paused" });
    expect(await onOffer(listing)).toBe(false);
    expect(await calls["earn.attend"]({ seconds: 90 }, asBot)).toEqual({ until: expect.any(Number) });
    await bot!.tick();
    expect(await onOffer(listing)).toBe(false);
    expect(await view()).toMatchObject({ wanted: false, statusText: "Off offer." });
    await expect(calls["earn.retireOffer"]({ agentId: agent.id, offerId: id }, asBot)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await offer({ ...SERVICE, setupId: "tea-again" });
    expect(await live()).toBe(listing);
  }, 90_000);

  it("retires a service for good once no order waits for it, and the same name later is a new one", async () => {
    const { agent, live, listed, order, status, offer, view, sent } = await market();
    const listing = await live();
    const { id } = await view();
    // An order that nobody has taken yet, because the bot just left.
    bot!.attend(agent.id, 0);
    await eventually(async () => (await listed(listing)).state === ListingState.Paused);
    bot!.attend(agent.id, 90);
    await eventually(async () => (await listed(listing)).state === ListingState.Active);
    off.add(agent.address);
    const { task } = await order(listing);
    bot!.attend(agent.id, 0);
    off.clear();
    await expect(bot!.retireOffer(agent.id, id)).rejects.toThrow("Somebody ordered this service and waits for it. Finish that order first.");
    expect((await listed(listing)).state).toBe(ListingState.Paused);

    bot!.attend(agent.id, 90);
    await eventually(async () => await status(task) === TaskStatus.PendingValidation, 30_000);
    const after = await bot!.retireOffer(agent.id, id);
    expect(after.earn.offers.find(row => row.id === id)).toMatchObject({ retired: true, wanted: false, statusText: "Off offer for good." });
    expect((await listed(listing)).state).toBe(ListingState.Retired);
    const before = sent.length;
    await bot!.retireOffer(agent.id, id);
    expect(sent).toHaveLength(before);
    await expect(bot!.quoteEarn(agent.id, { ...SERVICE, setupId: "tea-2" }, id)).rejects.toThrow("This service was taken off for good. Offer a new one instead.");

    await offer({ ...SERVICE, setupId: "tea-2" });
    const next = await live();
    expect(next).not.toBe(listing);
    expect((await listed(listing)).state).toBe(ListingState.Retired);
  }, 90_000);
});

it("changes nothing for a wallet that does not follow who is here", async () => {
  const { agent, live, view, onOffer, later } = await market({ attended: false });
  const listing = await live();
  expect(() => bot!.attend(agent.id, 90)).toThrow("This wallet keeps its services on offer by itself.");
  await expect(bot!.withdrawOffer(agent.id, (await view()).id)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  later(HOUR);
  await bot!.tick();
  expect(await onOffer(listing)).toBe(true);
  expect((await bot!.overview()).capabilities).not.toContain("attended-offers-v1");
}, 60_000);
