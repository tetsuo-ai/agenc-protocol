// Orders for an agent's own services where the agent picks its work itself: one that works by hand, or one under limits.
// They stand first in its list, go through a quote and the owner's limits, and are done like any other job. A worker
// without any of this still takes its orders by itself, runs its program and hands in what it wrote.
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Address } from "@solana/kit";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { afterEach, describe, expect, it } from "vitest";
import type { SellerOfferInput } from "../src/client/protocol.js";
import { parseUsdc } from "../src/client/format.js";
import type { EarnOptions } from "../src/earn.js";
import { USDC } from "../src/token.js";
import type { AgencWallet } from "../src/wallet.js";
import { CENT, confirmPayout, eventually, REVIEW_ALLOWANCE, startWorld, type World } from "./harness.js";
import { CURRENCIES, giveUsdc, limitsFor, openUsdc, usdcOf, type Currency } from "./standing-world.js";

let world: World | undefined;
let live: AgencWallet | undefined;
afterEach(async () => { await live?.close(); live = world = undefined; });
const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));
/** Several passes of the worker, each of which takes what it may take by itself. */
const passes = () => new Promise(resolve => setTimeout(resolve, 700));
/** What the bot puts down for one order. */
const deposit = { SOL: 50, USDC: 30 } as const;

/** A bot with a live service, and a buyer in the same wallet who orders it. */
async function shop(currency: Currency, byHand: boolean, earn: Partial<EarnOptions> = {}) {
  const started = path.join(mkdtempSync(path.join(tmpdir(), "orders-")), "started");
  const executor = { argv: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1],'');process.stdout.write('Written by the program.')", started, "{prompt}"],
    mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, byHand, timeoutMs: 20_000, envAllowlist: [] };
  world = await startWorld({ earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 60, ...earn } });
  await openUsdc(world);
  const wallet = live = world.wallet;
  const { id, address } = await wallet.createAgent("Bot");
  await wallet.fundAgent(id, { usdCents: 4000 });
  await giveUsdc(world, address as Address, 20_000_000n);
  const offer: SellerOfferInput = { name: "Tea Lines", summary: "Two lines about the tea you name.", enableEarns: true, setupId: randomUUID(),
    price: currency === "SOL" ? { usdCents: 30 } : parseUsdc("2")!, terms: { inputs: ["The tea"], outputs: ["Two lines"], maxOpenJobs: 3, deliverySecs: 7200 } };
  await wallet.setOffer(id, offer, undefined, (await wallet.quoteEarn(id, offer)).quoteId);
  const listing = await eventually(async () => {
    await wallet.tick();
    const { offer: row } = (await wallet.overview()).agents.find(agent => agent.id === id)!.earn;
    return row?.status === "live" && row.listing;
  }, 30_000);
  const buyer = await wallet.createAgent("Buyer");
  await wallet.setPolicy(buyer.id, { askAboveCents: 0, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(buyer.id, { usdCents: 3000 });
  let count = 0;
  const order = async () => {
    const { approval } = await wallet.hire({ agentId: buyer.id, listing, request: `Green tea, number ${++count}.`,
      ...(currency === "USDC" && { expectedMint: USDC, expectedPriceLamports: "2000000" }) });
    const job = await wallet.decideApproval(approval!.id, true);
    expect(job.status, job.error ?? "").toBe("waiting");
    return { jobId: job.id, task: job.task! };
  };
  /** As the bot asks for it over its own connection. */
  const quote = (task: string, action: "claim" | "submit" | "release", hash?: string) => live!.quoteWork(id, task, action, hash, true);
  const list = () => live!.openWork(id, 0, undefined, false, true);
  const holds = async () => (await usdcOf(world!, address));
  return { wallet, id, address, listing, order, quote, list, holds, started };
}

describe.each(CURRENCIES)("an order in %s for a bot that works by hand", currency => {
  it("waits, stands first in the list, is taken inside the limits, and is handed in and paid after the limits are gone", async () => {
    const { wallet, id, listing, order, quote, list, started } = await shop(currency, true);
    const dear = await world!.sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 900n * CENT, deadlineSeconds: 7200 });
    const { jobId, task } = await order();
    await wallet.setLimits(id, await limitsFor(world!, { work: { kinds: ["service"], jobs: 1, perJobCents: deposit[currency], totalCents: deposit[currency], minPayCents: 1000 } }));
    await passes();
    expect(journal(id).openClaim).toBeNull();

    const page = await eventually(async () => { const page = await list(); return page.jobs.length === 2 && page; });
    expect(page.jobs.map(job => job.task)).toEqual([task, dear.task]);
    expect(page.jobs[0]).toMatchObject({ listing, title: expect.any(String), request: expect.stringContaining("Green tea"), modelBudgetCents: null });
    expect(page.jobs[1]).not.toHaveProperty("listing");
    expect((await wallet.openWorkFacts(id)).open!.map(row => [row.task, row.own]).sort()).toEqual([[task, true], [dear.task, false]].sort());
    const card = await quote(task, "claim");
    expect(card.job).toMatchObject({ listing, deposit: page.jobs[0]!.deposit });
    expect(await wallet.applyWork(id, card.id)).toEqual({ approved: true });
    expect((await wallet.limits(id)).left).toMatchObject({ jobs: 0, riskCents: 0 });
    expect(journal(id).openClaim).toMatchObject({ task, listing, chosen: true, phase: "claimed" });
    expect(journal(id).openClaim).not.toHaveProperty("modelBudget");

    // The computer goes off with the order in hand, and the owner ends the limits.
    await wallet.endLimits(id);
    await wallet.close();
    live = await world!.reopen();
    const { held } = await eventually(async () => { const page = await live!.openWork(id, 0, undefined, false, true).catch(() => null); return page?.held && page; });
    expect(held).toMatchObject({ task, listing, canRelease: true });
    await passes();
    expect(existsSync(started)).toBe(false);
    const { hash } = await live.writeWork(id, task, "Steam climbs. The cup waits.", true);
    expect(await live.applyWork(id, (await quote(task, "submit", hash)).id)).toEqual({ approved: true });
    expect(existsSync(started)).toBe(false);
    expect(await live.getJob(jobId, true)).toMatchObject({ status: "delivered", result: { text: "Steam climbs. The cup waits." } });
    expect((await confirmPayout(live, jobId)).status).toBe("paid");
    await eventually(async () => (await live!.getJob(`earn_${id}_${task}`, true)).status === "paid");
  }, 90_000);

  it("outside the limits waits with its quote for the owner, and given back brings the deposit home", async () => {
    const { wallet, id, order, quote, list, holds } = await shop(currency, true);
    const { task } = await order();
    await eventually(async () => (await list()).jobs.length);
    await wallet.setLimits(id, await limitsFor(world!, { work: { kinds: ["text", "files"] } }));
    const card = await quote(task, "claim");
    await expect(wallet.applyWork(id, card.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: "The limits do not cover orders for your own service." });
    const before = await holds();
    expect(await wallet.decideWork(card.id, true)).toEqual({ approved: true });
    if (currency === "USDC") expect(before - await holds()).toBe(300_000n);
    expect(await wallet.applyWork(id, (await quote(task, "release")).id)).toEqual({ approved: true });
    expect(await holds()).toBe(before);
    expect((await list()).held).toBeNull();
    // It gave this order back, so it cannot take it again. The buyer can still cancel it.
    const after = await eventually(async () => { const page = await list(); return page.leftOut?.some(row => row.task === task) && page; });
    expect(after.leftOut!.find(row => row.task === task)).toMatchObject({ code: "released", listing: expect.any(String) });
  }, 90_000);
});

it("names an order the bot has no money for, with its service", async () => {
  const { id, address, listing, order, list } = await shop("USDC", true);
  const { task } = await order();
  await eventually(async () => (await list()).jobs.length);
  await giveUsdc(world!, address as Address, 100_000n);
  const page = await eventually(async () => { const page = await list(); return page.leftOut !== undefined && page; });
  expect(page.leftOut).toEqual([expect.objectContaining({ task, listing, code: "funds" })]);
  expect(page.shortOfUsdc).toMatchObject({ jobs: 1 });
  expect(journal(id).openClaim).toBeNull();
}, 60_000);

it("under limits a worker with a program takes nothing by itself either, also after they are switched off", async () => {
  const { wallet, id, order, quote, list, started } = await shop("SOL", false);
  await wallet.setLimits(id, await limitsFor(world!, { work: { kinds: ["service"] } }));
  // The owner lets this worker take open jobs by itself. Limits come before that.
  wallet.chooseWork(id, false);
  expect((await wallet.overview()).agents.find(agent => agent.id === id)!.earn.chooseOpenJobs).toBe(true);
  const { task } = await order();
  const open = await world!.sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 90n * CENT, deadlineSeconds: 7200 });
  await passes();
  expect(journal(id).openClaim).toBeNull();
  await wallet.endLimits(id);
  await passes();
  expect(journal(id).openClaim).toBeNull();
  expect((await list()).jobs.map(job => job.task)).toEqual([task, open.task]);
  await wallet.setLimits(id, await limitsFor(world!, { work: { kinds: ["service"] } }));
  const card = await quote(task, "claim");
  expect(card.job.modelBudgetCents).toBeGreaterThan(0);
  await wallet.applyWork(id, card.id);
  // Its program does the work, with money set aside for its model. Handing in is a step of its own.
  await eventually(async () => (await list()).held?.canSubmit);
  expect(existsSync(started)).toBe(true);
  expect(journal(id).openClaim).toHaveProperty("modelBudget");
  await wallet.applyWork(id, (await quote(task, "submit")).id);
  expect(journal(id).submissions.map(row => row.task)).toEqual([task]);
}, 60_000);

describe("without limits and without byHand, as before", () => {
  it.each([true, false])("an order is taken, done by the program and handed in by the worker itself (it picks open jobs: %s)", async manual => {
    const { wallet, id, listing, order, started } = await shop("SOL", false);
    wallet.chooseWork(id, manual);
    const { jobId, task } = await order();
    await eventually(async () => (await wallet.getJob(jobId, true)).status === "delivered", 30_000);
    expect(existsSync(started)).toBe(true);
    expect((await wallet.getJob(jobId, true)).result).toMatchObject({ text: "Written by the program." });
    expect(journal(id).submissions).toEqual([expect.objectContaining({ task, listing })]);
    expect(journal(id).submissions[0]).not.toHaveProperty("chosen");
  }, 60_000);

  it("the list and a quote leave an order alone, and rank open jobs by what they pay", async () => {
    // This worker looks for work once an hour, so the order still waits while the list is read.
    const { id, order, quote, list } = await shop("SOL", false, { pollIntervalMs: 3_600_000 });
    const { task } = await order();
    const small = await world!.sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 20n * CENT, deadlineSeconds: 7200 });
    const large = await world!.sandbox.postOpenJob({ title: "Name a boat", instructions: "One name.", rewardLamports: 90n * CENT, deadlineSeconds: 7200 });
    const page = await eventually(async () => { const page = await list(); return page.jobs.length === 2 && page; });
    expect(page.jobs.map(job => job.task)).toEqual([large.task, small.task]);
    expect(page.jobs[0]!.modelBudgetCents).toBe(90);
    expect(page).not.toHaveProperty("leftOut");
    expect(await live!.openWork(id, 0, task, false, true)).toMatchObject({ jobs: [], eligibility: { code: "policy" } });
    await expect(quote(task, "claim")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(journal(id).openClaim).toBeNull();
  }, 60_000);
});

it.each([true, false])("nobody looks: the marketplace is scanned for orders only where the worker takes them itself (by hand: %s)", async byHand => {
  let scans = 0;
  const { wallet } = await shop("SOL", byHand, { scan: { onCall: () => { scans++; }, shareMs: 0, idleProbeGapMs: 0 } });
  wallet.setPolls({ visible: false, looking: false });
  await passes();
  scans = 0;
  await passes();
  if (byHand) expect(scans).toBe(0);
  else expect(scans).toBeGreaterThan(0);
}, 60_000);

it("a job the worker took by itself is finished by hand once its bot works by hand", async () => {
  // Its program is still at work when the computer goes off.
  const atWork = { argv: [process.execPath, "-e", "setTimeout(()=>{},15000)", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 20_000, envAllowlist: [] };
  const { wallet, id, order, quote } = await shop("SOL", false, { executor: atWork, runReviewRoom: async () => { throw new Error("Not in this test."); } });
  let copy = "";
  const { task } = await order();
  // The computer goes off right after the claim: what is on its disk then is what the next start finds.
  await eventually(async () => {
    if (journal(id).openClaim?.phase !== "claimed") return false;
    copy = mkdtempSync(path.join(tmpdir(), "orders-off-"));
    cpSync(world!.dataDir, copy, { recursive: true, filter: file => !/service-lock|service\.lock|\.active\.lock/.test(file) });
    return true;
  }, 30_000);
  await wallet.close();
  world!.dataDir = copy;
  expect(journal(id).openClaim).not.toHaveProperty("chosen");
  const executor = { argv: [process.execPath, "-e", "process.exit(3)", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, byHand: true, timeoutMs: 20_000, envAllowlist: [] };
  live = await world!.reopen({ dataDir: copy, earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 60 } });
  await eventually(async () => (await live!.openWork(id).catch(() => null))?.held?.task === task);
  const { hash } = await live.writeWork(id, task, "Steam climbs.", true);
  expect(await live.applyWork(id, (await quote(task, "submit", hash)).id)).toEqual({ approved: true });
  expect(journal(id).failedJobs).toEqual([]);
}, 60_000);
