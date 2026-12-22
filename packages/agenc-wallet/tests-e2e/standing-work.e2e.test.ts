// An agent takes, delivers and gives back jobs under its owner's standing limits, on the compiled marketplace program.
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { getTaskDecoder, getTaskEncoder, TaskType } from "@tetsuo-ai/marketplace-sdk";
import { connectWallet } from "../src/client/index.js";
import { serveWallet } from "../src/server.js";
import { dropLimits } from "../src/standing-limits.js";
import { StateStore } from "../src/store.js";
import type { AgencWallet } from "../src/wallet.js";
import { CENT, eventually, setEarnWithApproval, type World } from "./harness.js";
import { chainMs, CURRENCIES, executor, limitsFor, openJob, workingWorld } from "./standing-world.js";

let world: World | undefined;
let live: AgencWallet | undefined;
afterEach(async () => { await live?.close(); live = world = undefined; });

async function start(options: Parameters<typeof workingWorld>[0] = {}) {
  const made = await workingWorld(options);
  world = made.world;
  live = made.wallet;
  return made;
}
const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));
/** As the agent asks for it. */
const quote = (wallet: AgencWallet, id: string, task: string, action: "claim" | "submit" | "release" = "claim") => wallet.quoteWork(id, task, action, undefined, true);
const risk = { SOL: 50, USDC: 30 } as const;

describe.each(CURRENCIES)("a job in %s", currency => {
  it("inside the limits is taken once by the agent alone, delivered, and its deposit is free again", async () => {
    let claims = 0;
    const { world, wallet, id } = await start({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) { claims++; return base.sendAndConfirm(tx, guard); } }) });
    const view = await wallet.setLimits(id, await limitsFor(world));
    expect(view).toMatchObject({ state: "on", limits: { id: expect.stringMatching(/^limits_/) }, left: { jobs: 3, riskCents: 200, networkLamports: "20000000" } });
    const { task } = await openJob(world, wallet, id, currency);
    const card = await quote(wallet, id, task);
    claims = 0;
    const [first, second] = await Promise.allSettled([wallet.applyWork(id, card.id), wallet.applyWork(id, card.id)]);
    expect(first).toEqual({ status: "fulfilled", value: { approved: true } });
    expect(second.status).toBe("rejected");
    expect(claims).toBe(1);
    expect(journal(id).openClaim).toMatchObject({ task, chosen: true });
    const held = await wallet.limits(id);
    expect(held.left).toMatchObject({ jobs: 2, riskCents: 200 - risk[currency] });
    // Its fee, the worker's record it keeps on the marketplace, and one later step.
    expect(BigInt(held.left!.networkLamports)).toBe(20_000_000n - BigInt(card.job.networkFee.lamports) - BigInt(card.job.recordRent.lamports) - 5_000n);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    const delivery = await quote(wallet, id, task, "submit");
    expect(await wallet.applyWork(id, delivery.id)).toEqual({ approved: true });
    expect(journal(id).submissions.map(row => row.task)).toEqual([task]);
    const done = await wallet.limits(id);
    expect(done.left).toMatchObject({ jobs: 2, riskCents: 200, networkLamports: held.left!.networkLamports });
  }, 40_000);

  it("outside the limits keeps its quote, and the owner can say yes to exactly this quote", async () => {
    const { world, wallet, id } = await start();
    const { task } = await openJob(world, wallet, id, currency);
    const card = await quote(wallet, id, task);
    const outside = async (why: RegExp) => {
      await expect(wallet.applyWork(id, card.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(why) });
      expect(wallet.pendingWork().map(row => row.id)).toEqual([card.id]);
      expect(journal(id).openClaim).toBeNull();
    };
    await outside(/No limits/);
    await wallet.setLimits(id, await limitsFor(world, { work: { perJobCents: risk[currency] - 1 } }));
    await outside(/per job/);
    await wallet.setLimits(id, await limitsFor(world, { work: { kinds: ["files", "contest"] } }));
    await outside(/text jobs/);
    await wallet.setLimits(id, await limitsFor(world, { work: { minPayCents: 96 } }));
    await outside(currency === "SOL" ? /pay is worth 0\.47 USDC/ : /pay is 0\.95 USDC/);
    await wallet.setLimits(id, await limitsFor(world, { networkLamports: "9999" }));
    await outside(/network cost/);
    await wallet.setLimits(id, await limitsFor(world, { work: null }));
    await outside(/do not cover taking jobs/);
    await wallet.setLimits(id, await limitsFor(world));
    await wallet.endLimits(id);
    await outside(/switched off/);
    expect(await wallet.decideWork(card.id, true)).toEqual({ approved: true });
    expect(journal(id).openClaim).toMatchObject({ task });
    // The owner's own yes is not one of the agent's jobs.
    await wallet.setLimits(id, await limitsFor(world));
    expect((await wallet.limits(id)).left).toMatchObject({ jobs: 3, riskCents: 200 });
  }, 40_000);

  it("is given back by the agent alone: early the deposit is free again, late it stays counted", async () => {
    const { world, wallet, id } = await start();
    await wallet.setLimits(id, await limitsFor(world));
    for (const late of [false, true]) {
      const { task } = await openJob(world, wallet, id, currency);
      await wallet.applyWork(id, (await quote(wallet, id, task)).id);
      if (late) world.sandbox.advanceClock(3601);
      const back = await quote(wallet, id, task, "release");
      expect(back.job.depositReturns).toBe(!late);
      expect(await wallet.applyWork(id, back.id)).toEqual({ approved: true });
      expect((await wallet.limits(id)).left).toMatchObject({ jobs: late ? 1 : 2, riskCents: late ? 200 - risk[currency] : 200 });
    }
  }, 40_000);

  it("in hand is finished after the limits are switched off, and nothing new is taken", async () => {
    const { world, wallet, id } = await start();
    await wallet.setLimits(id, await limitsFor(world));
    const { task } = await openJob(world, wallet, id, currency);
    const other = await openJob(world, wallet, id, currency);
    const waiting = await quote(wallet, id, other.task);
    await wallet.applyWork(id, (await quote(wallet, id, task)).id);
    expect(await wallet.endLimits(id)).toEqual({ limits: null, state: "off", endedBy: null, left: null });
    await expect(wallet.applyWork(id, waiting.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    expect(await wallet.applyWork(id, (await quote(wallet, id, task, "submit")).id)).toEqual({ approved: true });
    expect(journal(id).submissions.map(row => row.task)).toEqual([task]);
  }, 40_000);

  it("in hand is finished after their time is over by the chain's clock", async () => {
    const { world, wallet, id } = await start();
    await wallet.setLimits(id, await limitsFor(world, { until: await chainMs(world) + 600_000 }));
    const { task } = await openJob(world, wallet, id, currency);
    const other = await openJob(world, wallet, id, currency);
    await wallet.applyWork(id, (await quote(wallet, id, task)).id);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    const late = await quote(wallet, id, task, "submit");
    world.sandbox.advanceClock(601);
    expect(await wallet.applyWork(id, late.id)).toEqual({ approved: true });
    // Only the chain's clock moved. This computer's own says nothing of it.
    expect(await wallet.limits(id)).toMatchObject({ state: "ended", endedBy: "time", left: { ms: 0 } });
    await expect(wallet.applyWork(id, (await quote(wallet, id, other.task)).id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/time of the limits/) });
  }, 40_000);

  it("whose answer was lost, or that never left, is counted right after a restart", async () => {
    let cut: "after" | "before" | null = null;
    const { world, wallet, id } = await start({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (cut === null) return base.sendAndConfirm(tx, guard);
      if (cut === "after") await base.sendAndConfirm(tx, guard);
      throw new Error("The process ended here.");
    } }) });
    await wallet.setLimits(id, await limitsFor(world));
    const first = await openJob(world, wallet, id, currency), second = await openJob(world, wallet, id, currency);
    // It was signed and reserved, and the process ended before it left.
    cut = "before";
    await expect(wallet.applyWork(id, (await quote(wallet, id, first.task)).id)).rejects.toThrow();
    await wallet.close();
    cut = null;
    live = await world.reopen();
    await live.tick();
    await eventually(async () => journal(id).openClaim === null);
    // Until the network can prove that the signed claim will never land, it stays counted.
    expect((await live.limits(id)).left).toMatchObject({ jobs: 2, riskCents: 200 - risk[currency] });
    world.sandbox.market.svm.expireBlockhash();
    await live.tick();
    expect((await live.limits(id)).left).toMatchObject({ jobs: 3, riskCents: 200, networkLamports: "20000000" });
    // It landed, and the process ended before it heard so.
    await eventually(async () => (await live!.openWork(id, 0, second.task).catch(() => null))?.jobs.length);
    const card = await quote(live, id, second.task);
    cut = "after";
    await live.applyWork(id, card.id).catch(() => undefined);
    await live.close();
    cut = null;
    live = await world.reopen();
    await live.tick();
    await eventually(async () => journal(id).openClaim?.task === second.task);
    expect((await live.limits(id)).left).toMatchObject({ jobs: 2, riskCents: 200 - risk[currency] });
    await expect(live.applyWork(id, card.id)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  }, 60_000);
});

it("a price that jumps between the quote and the signature does not pass a limit", async () => {
  let dollars = 100, jump: number | null = null;
  const { world, wallet, id } = await start({
    config: { prices: { solUsd: async () => dollars } },
    transport: base => ({ ...base, async getLatestBlockhash() { return base.getLatestBlockhash(); } }),
    chain: base => ({ ...base, async simulateWork(...args) {
      const result = await base.simulateWork!(...args);
      if (jump !== null) dollars = jump;
      return result;
    } }),
  });
  await wallet.setLimits(id, await limitsFor(world, { work: { perJobCents: 50, minPayCents: 47 } }));
  const { task } = await openJob(world, wallet, id, "SOL");
  const card = await quote(wallet, id, task);
  jump = 101;
  await expect(wallet.applyWork(id, card.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/deposit is worth 0\.51 USDC/) });
  expect(journal(id).openClaim).toBeNull();
  expect(wallet.pendingWork().map(row => row.id)).toEqual([card.id]);
  expect((await wallet.limits(id)).left).toMatchObject({ jobs: 3, riskCents: 200, networkLamports: "20000000" });
  // A price that falls makes the pay too small, not the deposit too large.
  jump = null;
  dollars = 100;
  const next = await quote(wallet, id, task);
  jump = 98;
  await expect(wallet.applyWork(id, next.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/pay is worth 0\.46 USDC/) });
}, 40_000);

it("a price that suddenly rises does not make a job pay what the limits ask for", async () => {
  let dollars = 100;
  const { world, wallet, id } = await start({ config: { prices: { solUsd: async () => dollars } } });
  await wallet.setLimits(id, await limitsFor(world, { work: { perJobCents: 1_000, totalCents: 2_000, minPayCents: 100 } }));
  // It pays 47 cents after the fee.
  const { task } = await openJob(world, wallet, id, "SOL");
  dollars = 1_000;
  const card = await quote(wallet, id, task);
  await expect(wallet.applyWork(id, card.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/pay is worth 0\.5\d USDC/) });
  expect(journal(id).openClaim).toBeNull();
}, 40_000);

it("a claim that is signed when the time of the limits runs out is not sent, by the chain's clock", async () => {
  let late = false, sent = 0;
  const { world, wallet, id } = await start({ transport: base => ({ ...base,
    async getLatestBlockhash() {
      // Every check before the signature is over. Then the network takes its time.
      if (late) world!.sandbox.advanceClock(700);
      return base.getLatestBlockhash();
    },
    async sendAndConfirm(tx, guard) { sent++; return base.sendAndConfirm(tx, guard); } }) });
  await wallet.setLimits(id, await limitsFor(world, { until: await chainMs(world) + 600_000 }));
  const { task } = await openJob(world, wallet, id, "SOL");
  const card = await quote(wallet, id, task);
  late = true;
  sent = 0;
  await expect(wallet.applyWork(id, card.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/time of the limits is over/) });
  late = false;
  expect(sent).toBe(0);
  expect(journal(id).openClaim).toBeNull();
  expect(wallet.pendingWork().map(row => row.id)).toEqual([card.id]);
}, 40_000);

it("a folder that comes back some minutes older takes no job under counts that are too low", async () => {
  const { world, wallet, id } = await start({ config: { ownerGuard: true } });
  await wallet.tick();
  world.sandbox.advanceClock(300);
  await wallet.setLimits(id, await limitsFor(world));
  const { task } = await world.sandbox.postOpenJob({ title: "A line about salt", instructions: "Write one line.", rewardLamports: 5_000_000n, deadlineSeconds: 7200 });
  const { cpSync, mkdtempSync: made } = await import("node:fs");
  const dir = made(path.join(tmpdir(), "standing-back-"));
  cpSync(world.dataDir, dir, { recursive: true, filter: file => !/service-lock|service\.lock|\.active\.lock/.test(file) });
  // What it did after that moment is missing in the folder.
  expect((await wallet.post({ agentId: id, request: "Write one line about sand.", reward: { usdCents: 30 } })).approval).toBeNull();
  await wallet.close();
  live = await world.reopen({ dataDir: dir });
  // Without a passphrase nothing is taken up again by itself, so the test switches it on.
  await setEarnWithApproval(live, id, true);
  await eventually(async () => (await live!.openWork(id, 0, task).catch(() => null))?.jobs.length);
  await expect(live.applyWork(id, (await quote(live, id, task)).id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/records on this computer were older/) });
  expect(await live.limits(id)).toMatchObject({ state: "off", note: expect.any(String) });
  expect(journal(id).openClaim).toBeNull();
}, 60_000);

it("the kind comes from the verified job text, not from what the agent says", async () => {
  const { world, wallet, id } = await start();
  await wallet.setLimits(id, await limitsFor(world));
  const { task } = await openJob(world, wallet, id, "SOL", { outputs: { requiredFiles: ["report.md"], allowTextOnly: true } });
  await expect(wallet.applyWork(id, (await quote(wallet, id, task)).id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/need files/) });
  await wallet.setLimits(id, await limitsFor(world, { work: { kinds: ["files"] } }));
  expect(await wallet.applyWork(id, (await quote(wallet, id, task)).id)).toEqual({ approved: true });
}, 40_000);

describe("a job that pays only the first of several agents to deliver", () => {
  async function first() {
    const made = await start();
    const { svm } = made.world.sandbox.market;
    const { task } = await made.world.sandbox.postOpenJob({ title: "First", instructions: "Write one line.", rewardLamports: 5000n * CENT, deadlineSeconds: 7200, settlement: "auto" });
    const raw = svm.getAccount(task);
    if (!raw.exists) throw new Error("Missing task");
    svm.setAccount({ ...raw, data: Uint8Array.from(getTaskEncoder().encode({ ...getTaskDecoder().decode(raw.data), taskType: TaskType.Competitive, maxWorkers: 3 })) } as never);
    await eventually(async () => (await made.wallet.openWork(made.id, 0, task).catch(() => null))?.jobs.length);
    return { ...made, task };
  }
  const kinds = (...names: ("text" | "contest")[]) => ({ kinds: names, perJobCents: 500, totalCents: 500 });

  it("counts with its whole deposit, and as a contest, and is given back like any other job", async () => {
    const { world, wallet, id, task } = await first();
    for (const [work, why] of [
      [{ ...kinds("text", "contest"), perJobCents: 499 }, /deposit is worth 5\.00 USDC/], [kinds("text"), /do not cover contests/],
    ] as const) {
      await wallet.setLimits(id, await limitsFor(world, { work }));
      await expect(wallet.applyWork(id, (await quote(wallet, id, task)).id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(why) });
    }
    await wallet.setLimits(id, await limitsFor(world, { work: kinds("contest") }));
    const card = await quote(wallet, id, task);
    expect(card.job).toMatchObject({ direct: true, contest: false, race: true, selectionDeadline: null });
    expect(await wallet.applyWork(id, card.id)).toEqual({ approved: true });
    expect((await wallet.limits(id)).left).toMatchObject({ riskCents: 0 });
    const back = await quote(wallet, id, task, "release");
    expect(back.job.depositReturns).toBe(true);
    expect(await wallet.applyWork(id, back.id)).toEqual({ approved: true });
    expect((await wallet.limits(id)).left).toMatchObject({ riskCents: 500 });
  }, 40_000);

  it("is closed after its time, and the agent is free again", async () => {
    const { world, wallet, id, task } = await first();
    const card = await quote(wallet, id, task);
    await wallet.decideWork(card.id, true);
    const { expiresAt } = (await eventually(async () => (await wallet.openWork(id)).held))!;
    world.sandbox.advanceClock(expiresAt! - await world.sandbox.chain.clusterTime() + 1);
    const end = await quote(wallet, id, task, "release");
    expect(end.job).toMatchObject({ cleanup: true, cleanupRecipient: card.job.buyer });
    expect(end.flows).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: card.job.buyer, amount: card.job.deposit }), expect.objectContaining({ to: card.job.worker, amount: card.job.rent }),
    ]));
    await wallet.decideWork(end.id, true);
    expect((await wallet.openWork(id)).held).toBeNull();
  }, 40_000);
});

describe("a job in hand when no limits exist any more, as after a restore", () => {
  async function inHand(byHand: boolean) {
    const { world, wallet, id } = await start({ earn: { executor: { ...executor, byHand } } });
    await wallet.setLimits(id, await limitsFor(world));
    const [job, next] = [await openJob(world, wallet, id, "SOL"), await openJob(world, wallet, id, "SOL")];
    await wallet.applyWork(id, (await quote(wallet, id, job.task)).id);
    if (!byHand) await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    await wallet.close();
    StateStore.open(path.join(world.dataDir, "state.json"), world.clock.now).update(draft => { expect(dropLimits(draft)).toBe(true); });
    live = await world.reopen();
    await eventually(async () => (await live!.openWork(id).catch(() => null))?.held);
    expect(await live.limits(id)).toMatchObject({ state: "off", limits: null });
    return { wallet: live, id, task: job.task, next: next.task };
  }

  it.each(["submit", "release"] as const)("is still finished by a bot that works by hand (%s), and no new one is taken", async action => {
    const { wallet, id, task, next } = await inHand(true);
    const hash = action === "submit" ? (await wallet.writeWork(id, task, "Salt keeps.", true)).hash : undefined;
    expect(await wallet.applyWork(id, (await wallet.quoteWork(id, task, action, hash, true)).id)).toEqual({ approved: true });
    expect((await wallet.openWork(id)).held).toBeNull();
    await eventually(async () => (await wallet.openWork(id, 0, next).catch(() => null))?.jobs.length);
    await expect(wallet.applyWork(id, (await quote(wallet, id, next)).id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/No limits/) });
    expect(journal(id).openClaim).toBeNull();
  }, 60_000);

  it("waits for the owner's yes where a program does the work, as before", async () => {
    const { wallet, id, task } = await inHand(false);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    const card = await quote(wallet, id, task, "submit");
    await expect(wallet.applyWork(id, card.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: "The owner decides this step." });
    expect(await wallet.decideWork(card.id, true)).toEqual({ approved: true });
  }, 60_000);
});

it("over the socket the owner sets the limits and the agent only reads and uses its own", async () => {
  const { world, wallet, id } = await start();
  const other = await wallet.createAgent("Other");
  const ownerToken = randomBytes(32).toString("hex");
  const server = await serveWallet({ wallet, ownerToken, socketPath: path.join(mkdtempSync(path.join(tmpdir(), "limits-")), "w.sock"), agentExists: agent => wallet.hasAgent(agent) });
  const owner = await connectWallet({ socketPath: server.socketPath, token: ownerToken });
  const agent = await connectWallet({ socketPath: server.socketPath, token: ownerToken, actAs: id });
  const stranger = await connectWallet({ socketPath: server.socketPath, token: ownerToken, actAs: other.id });
  try {
    const limits = await limitsFor(world);
    for (const [method, params] of [["limits.set", { agentId: id, limits }], ["limits.get", { agentId: id }], ["limits.off", { agentId: id }]] as const)
      await expect(agent.call(method, params as never)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(await agent.call("limits.mine", {})).toEqual({ limits: null, state: "off", endedBy: null, left: null });
    expect((await owner.call("overview", {})).capabilities).not.toContain("standing-limits-v1");
    const set = await owner.call("limits.set", { agentId: id, limits });
    expect(set).toMatchObject({ state: "on", limits });
    expect((await agent.call("limits.mine", {})).limits).toEqual(set.limits);
    expect((await owner.call("limits.get", { agentId: id })).limits).toEqual(set.limits);
    expect((await stranger.call("limits.mine", {})).state).toBe("off");
    expect((await owner.call("overview", {})).capabilities).toEqual(expect.arrayContaining(["standing-limits-v1", "by-hand-v1"]));
    const { task } = await openJob(world, wallet, id, "SOL");
    const card = await agent.call("work.quote", { agentId: id, task, action: "claim" });
    await expect(stranger.call("work.apply", { id: card.id })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(owner.call("work.apply", { id: card.id })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(owner.call("limits.set", { agentId: "nobody", limits })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await agent.call("work.apply", { id: card.id })).toEqual({ approved: true });
    const again = await owner.call("limits.set", { agentId: id, limits });
    expect(again.limits!.id).not.toBe(set.limits!.id);
    expect(again.left).toMatchObject({ jobs: 3, riskCents: 200 });
    expect((await owner.call("limits.off", { agentId: id })).state).toBe("off");
  } finally {
    for (const client of [owner, agent, stranger]) client.close();
    await server.close();
  }
}, 40_000);
