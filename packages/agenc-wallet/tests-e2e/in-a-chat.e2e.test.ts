// What a bot behind its owner's lock says in a chat is as it is now, however short ago its wallet looked.
import { afterEach, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { findAgentPda, getAgentRegistrationDecoder, getAgentRegistrationEncoder, type AgentRegistration } from "@tetsuo-ai/marketplace-sdk";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import path from "node:path";
import { CENT, eventually, SOL } from "./harness.js";
import { GuardedWorld, outsideWorker } from "./guarded-world.js";
import { sellingWorld, stopSelling } from "./selling-world.js";

let guarded: GuardedWorld | undefined;
afterEach(async () => { await guarded?.stop(); guarded = undefined; await stopSelling(); });

/** A bot that works by hand. Its worker looks at nothing by itself. */
async function start() {
  let reads = 0, registration: Address | undefined;
  const world = guarded = await GuardedWorld.start({
    chain: base => ({ ...base, readAccountInfo: async key => { if (key === registration) reads++; return base.readAccountInfo(key); } }),
    earn: { checkExecutionReady: async () => {}, chosenRoomEnabled: () => true, pollIntervalMs: 3_600_000, executor: {
      argv: [process.execPath, "-e", "process.exit(3)", "{prompt}"], mode: "sandboxed", isolatedJobRoom: true, jobRoom: true, byHand: true, envAllowlist: [], timeoutMs: 20_000 } } });
  const { agent, bot } = await world.setUp(), { sandbox, clock } = world.world;
  const now = async () => (await world.owner.call("overview", { fresh: true })).agents.find(({ id }) => id === agent.id)!;
  sandbox.fund(agent.address as Address, SOL);
  return { world, agent, bot, sandbox, clock, now, reads: () => reads,
    /** The marketplace knows the bot from here on. */
    async register() {
      await world.run("work.choose", { agentId: agent.id, manual: true });
      const { quoteId } = await world.owner.call("earn.quote", { agentId: agent.id, minPayCents: 1 });
      await world.run("earn.set", { agentId: agent.id, enabled: true, minPayCents: 1, fundingQuoteId: quoteId });
      [registration] = await eventually(async () => {
        const { agentIdHex } = loadState(path.join(world.world.dataDir, "earn", agent.id));
        return agentIdHex && await sandbox.chain.readRawAccount((await findAgentPda({ agentId: hexToBytes(agentIdHex) }))[0]) ? findAgentPda({ agentId: hexToBytes(agentIdHex) }) : null;
      });
    },
    /** Something of its registration is different on the chain. */
    change(part: Partial<AgentRegistration>) {
      const row = sandbox.market.svm.getAccount(registration!);
      if (!row.exists) throw new Error("The bot is not registered.");
      sandbox.market.svm.setAccount({ ...row, data: Uint8Array.from(getAgentRegistrationEncoder().encode({ ...getAgentRegistrationDecoder().decode(row.data), ...part })) });
    } };
}

it("has the money that came in a moment ago", async () => {
  const { agent, sandbox, now } = await start();
  expect((await now()).balance.lamports).toBe(String(SOL));
  sandbox.fund(agent.address as Address, SOL);
  expect((await now()).balance.lamports).toBe(String(2n * SOL));
}, 60_000);

it.each([["change", "changes_requested"], ["reject", "in_review"]] as const)("has its own decision about a delivery it had just looked at (%s)", async (action, stands) => {
  const { agent, bot, world } = await start();
  const { job, approval } = await bot.call("market.post", { agentId: agent.id, request: "Write two lines about the moon.", reward: { usdCents: 45 } });
  const { task } = (await world.run("approvals.decide", { approvalId: approval!.id, approve: true })).job;
  await (await outsideWorker(world.world, task as Address)).deliver("Two lines.");
  const status = async () => (await bot.call("jobs.get", { jobId: job.id })).job.status;
  // The wallet's own pass reads the job in this very second, too.
  world.wallet.start(3_600_000);
  await eventually(async () => await status() === "delivered" || null);
  const { quote } = await world.owner.call("jobs.reviewRecord", { jobId: job.id, termsOnly: true });
  await world.run("jobs.confirmReview", { jobId: job.id, review: { action, quoteId: quote!.id, note: "Please name the moon.", attachments: [] } });
  expect(await status()).toBe(stands);
}, 60_000);

it("has the deposit as it is, when a question about it comes a minute after another", async () => {
  const { register, change, now, clock } = await start();
  await register();
  const before = BigInt((await now()).earn.setAside.lamports);
  expect(before).toBeGreaterThan(0n);
  change({ stake: before - 1_000n });
  clock.now += 60_000;
  expect((await now()).earn.setAside.lamports).toBe(String(before - 1_000n));
}, 60_000);

it("reads its registration once for a start and the first answer behind it", async () => {
  const { register, now, reads, world } = await start();
  await register();
  const known = reads();
  await world.restart();
  await eventually(async () => (await world.owner.call("overview", { localOnly: true })).agents[0]!.earn.state === "watching" || null);
  await now();
  expect(reads() - known).toBe(1);
}, 60_000);

it("reads the balances and the registration for the balance of a bot that sells, and not what a service would cost", async () => {
  const asked: string[] = [];
  const { world } = await sellingWorld({ pollIntervalMs: 3_600_000, chain: base => new Proxy(base, { get: (target, name) => {
    const value = Reflect.get(target, name) as unknown;
    return typeof value === "function" && /^read|^getBalance/.test(String(name)) ? (...args: unknown[]) => { asked.push(String(name)); return (value as (...all: unknown[]) => unknown).apply(target, args); } : value;
  } }) });
  // Whatever its worker still did is over.
  await new Promise(resolve => setTimeout(resolve, 1_500));
  world.world.clock.now += 11 * 60_000;
  asked.length = 0;
  expect((await world.owner.call("overview", { fresh: true })).agents[0]).toMatchObject({ balanceKnown: true, earn: { offers: [{ name: "Tea Lines" }] } });
  expect(asked).toEqual(["readRawAccounts", "readAccountInfo"]);
}, 60_000);

it.each([[0, 0], [1, 1]])("does not read the registration again for pay, as long as no dispute can have ended with it (%i open: %i)", async (disputesAsDefendant, more) => {
  const { register, change, now, reads, agent, bot, world, sandbox, clock } = await start();
  await register();
  const job = await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await eventually(async () => (await bot.call("work.list", { agentId: agent.id }).catch(() => null))?.jobs.some(({ task }) => task === job.task));
  const decide = async (action: "claim" | "submit", hash?: string) => {
    const quote = await eventually(() => bot.call("work.quote", { agentId: agent.id, task: job.task, action, ...(hash && { expectedResultHash: hash }) }).catch(() => null));
    await world.run("work.decide", { id: quote.id, approve: true });
  };
  await decide("claim");
  const { hash } = await eventually(() => bot.call("work.write", { agentId: agent.id, task: job.task, text: "Harbor" }).catch(() => null));
  await decide("submit", hash);
  change({ disputesAsDefendant });
  clock.now += 60_000;
  await now();
  const known = reads();
  expect(known).toBeGreaterThan(0);
  await job.approve();
  expect((await bot.call("jobs.get", { jobId: `earn_${agent.id}_${job.task}` })).job.status).toBe("paid");
  await now();
  expect(reads() - known).toBe(more);
}, 60_000);

it("reads the figures for a decision about a delivery with one request, and they are the ones it decides by", async () => {
  // What is asked for in the same moment goes out as one request.
  let requests = 0, open = false;
  const ask = () => { if (!open) { requests++; open = true; queueMicrotask(() => { open = false; }); } };
  const world = guarded = await GuardedWorld.start({ chain: base => new Proxy(base, { get: (target, name) => {
    const value = Reflect.get(target, name) as unknown;
    return typeof value === "function" && /^read|^getBalance|^getMinimum|^clusterTime/.test(String(name)) ? (...args: unknown[]) => { ask(); return (value as (...all: unknown[]) => unknown).apply(target, args); } : value;
  } }) });
  const { agent, bot } = await world.setUp();
  world.world.sandbox.fund(agent.address as Address, SOL);
  const { job, approval } = await bot.call("market.post", { agentId: agent.id, request: "Write two lines about the moon.", reward: { usdCents: 45 } });
  const { task } = (await world.run("approvals.decide", { approvalId: approval!.id, approve: true })).job;
  await (await outsideWorker(world.world, task as Address)).deliver("Two lines.");
  await eventually(async () => { await world.wallet.tick(); return (await bot.call("jobs.get", { jobId: job.id })).job.status === "delivered" || null; });
  // The whole record reads one account after another, as every other wallet does.
  const { quote: whole } = await world.owner.call("jobs.reviewRecord", { jobId: job.id });
  requests = 0;
  const { quote } = await world.owner.call("jobs.reviewRecord", { jobId: job.id, termsOnly: true });
  expect(requests).toBe(1);
  expect(quote).toEqual(whole);
  expect(quote!.actions).toEqual(["reject", "change"]);
  await world.run("jobs.confirmReview", { jobId: job.id, review: { action: "reject", quoteId: quote!.id, note: "Please name the moon.", attachments: [] } });
  expect((await bot.call("jobs.get", { jobId: job.id })).job.status).toBe("in_review");
}, 60_000);
