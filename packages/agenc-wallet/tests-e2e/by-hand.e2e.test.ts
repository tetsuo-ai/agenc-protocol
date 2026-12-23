// A job the owner's bot does itself: chosen from the list, held with no program started for it, handed in with
// `work.write` over the agent's own connection, sent back for changes, or given back within its first hour.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda, getTaskDecoder, getTaskEncoder } from "@tetsuo-ai/marketplace-sdk";
import type { Address } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import type { Chain, RawAccount } from "../src/chain.js";
import { withFiles } from "../src/client/delivery-files.js";
import { connectWallet, type WalletClient } from "../src/client/socket-client.js";
import type { OutputAgreement } from "../src/client/job-exchange.js";
import { agentToken, serveWallet, type WalletServer } from "../src/server.js";
import { CENT, confirmPayout, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
let server: WalletServer | undefined;
let bot: WalletClient | undefined;
afterEach(async () => {
  bot?.close();
  await server?.close();
  await world?.wallet.close();
  world = server = bot = undefined;
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const file = (name: string, text: string) => ({ name, base64: Buffer.from(text).toString("base64") });
const CSV = "name,open\nMail,3\n";

async function start({ asks = false, byHand = true, pollIntervalMs = 60, ...more }: { asks?: boolean; byHand?: boolean; pollIntervalMs?: number } & Pick<NonNullable<Parameters<typeof startWorld>[0]>, "chain" | "services"> = {}) {
  let there = true, asked = 0;
  const started = path.join(mkdtempSync(path.join(tmpdir(), "by-hand-")), "started");
  // An order for a service would run this. A job done by hand never may.
  const executor = { argv: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1],'')", started, "{prompt}"],
    mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, ...(byHand && { byHand }), timeoutMs: 60_000, envAllowlist: [] };
  world = await startWorld({ ...more, earn: { executor, chosenRoomEnabled: () => true, pollIntervalMs,
    checkExecutionReady: async () => { if (asks) { asked++; if (!there) throw new Error("No bot waits."); } } } });
  const { wallet } = world;
  const { id } = await wallet.createAgent("Bot");
  wallet.chooseWork(id, true);
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  const ownerToken = "owner".repeat(10);
  const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "by-hand-")), "wallet.sock");
  server = await serveWallet({ wallet, socketPath, ownerToken, agentExists: agent => wallet.hasAgent(agent) });
  bot = await connectWallet({ socketPath, token: agentToken(ownerToken, id), actAs: id });
  return { wallet, id, bot, started, there: { is: (now: boolean) => { there = now; }, asked: () => asked }, jobId: (task: string) => `earn_${id}_${task}` };
}
/** Posted from this wallet's own main balance, so the buyer's side is a complete wallet too. */
async function post(outputs?: OutputAgreement) {
  const { wallet } = world!;
  const { approval } = await wallet.quotePost({ request: "List the open mail.", reward: { usdCents: 50 }, ...(outputs && { outputs }) });
  return wallet.decideApproval(approval!.id, true);
}
async function take(id: string, task: string) {
  const { wallet } = world!;
  await eventually(async () => (await wallet.openWork(id, 0, task).catch(() => null))?.jobs.some(job => job.task === task));
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
}
/** What the wallet's limits do for the bot: its own quote for this exact result, then the yes. */
async function handIn(id: string, task: string, hash: string) {
  const quote = await bot!.call("work.quote", { agentId: id, task, action: "submit", expectedResultHash: hash });
  expect(quote.job).toMatchObject({ resultHash: hash, proposal: true });
  await world!.wallet.decideWork(quote.id, true);
}
const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));

it("says with the figures for a worker whether the one job it is set up for can still be taken", async () => {
  const { wallet, id } = await start(), { task } = await post(), other = await wallet.createAgent("Not set up");
  const owner = await connectWallet({ socketPath: server!.socketPath, token: "owner".repeat(10) });
  try {
    const figures = (task?: string) => owner.call("work.quoteManual", { agentId: other.id, ...(task && { task }) });
    // Nothing reads a job for a worker that is not set up yet.
    await expect(wallet.quoteWork(other.id, task!, "claim")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(await figures()).not.toHaveProperty("closed");
    expect(await figures(task!)).not.toHaveProperty("closed");
    await take(id, task!);
    expect(await figures(task!)).toMatchObject({ quoteId: expect.any(String), closed: { task, code: "occupied", retryable: true } });
    const nowhere = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    expect((await figures(nowhere)).closed).toMatchObject({ task: nowhere, code: "missing" });
    await expect(figures("no address")).rejects.toMatchObject({ code: "BAD_REQUEST" });
  } finally { owner.close(); }
});

/** A worker that is not set up yet, and a connection on which reads can fail: of one account, or of the clock once it was read so often, `kept` or `fresh`. */
async function unset() {
  const away: { account?: string | undefined; kept?: number | undefined; fresh?: number | undefined } = {}, fails = () => Promise.reject(new Error("fetch failed"));
  const chain = (base: Chain): Chain => ({ ...base, readRawAccount: (account, ...rest) => account === away.account ? fails() : base.readRawAccount(account, ...rest),
    clusterTime: options => { const which = options?.fresh ? "fresh" : "kept", left = away[which]; if (left === undefined) return base.clusterTime(options); away[which] = left - 1; return left > 0 ? base.clusterTime(options) : fails(); } });
  const { wallet, id } = await start({ chain }), other = await wallet.createAgent("Not set up");
  wallet.chooseWork(other.id, true);
  await wallet.fundAgent(other.id, { usdCents: 2000 });
  /** Whether it takes jobs, whether a start is still on its way, and its money. A pass of the wallet comes first. */
  const stands = async () => {
    await world!.wallet.tick();
    const { earn } = (await world!.wallet.overview()).agents.find(agent => agent.id === other.id)!;
    return { enabled: earn.enabled, pending: earn.switchPending === true, has: await world!.balance(other.address) };
  };
  const restart = async (between = () => {}) => { await server!.close(); await world!.wallet.close(); between(); world!.wallet = await world!.reopen(); };
  return { id, other: other.id, away, stands, restart, figures: (task: string): Promise<{ quoteId: string; closed?: object }> => world!.wallet.quoteManualWork(other.id, task), begin: (quoteId: string) => world!.wallet.startManualWork(other.id, quoteId) };
}

it("never takes a job that could not be read for an open one", async () => {
  const { away, figures } = await unset(), { task } = await post();
  away.account = task!;
  expect((await figures(task!)).closed).toMatchObject({ task, code: "unavailable", retryable: true });
  // The figures themselves read the clock once before.
  Object.assign(away, { account: undefined, kept: 1 });
  expect((await figures(task!)).closed).toMatchObject({ task, code: "unavailable", retryable: true });
  away.kept = undefined;
  expect(await figures(task!)).not.toHaveProperty("closed");
});

it("starts nothing with a yes to figures for a job that is gone or cannot be read, also after a restart, and nothing by itself later", async () => {
  const { id, away, stands, restart, figures, begin } = await unset(), { task } = await post(), before = await stands(), quote = await figures(task!);
  expect(before).toMatchObject({ enabled: false, pending: false });
  await take(id, task!);
  await restart();
  await expect(begin(quote.quoteId)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "This job was taken by someone else. Check again if a worker releases it." });
  expect(await stands()).toEqual(before);

  const next = (await post()).task!, open = await figures(next);
  expect(open).not.toHaveProperty("closed");
  away.account = next;
  await expect(begin(open.quoteId)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringContaining("Try again.") });
  away.account = undefined;
  expect(await stands()).toEqual(before);
  // The same yes to new figures is for a job that is there.
  await begin((await figures(next)).quoteId);
  expect(await stands()).toMatchObject({ enabled: true, pending: false });
});

it("looks at the job again before it goes on with a start that was cut off", async () => {
  const { away, stands, restart, figures, begin } = await unset(), task = (await post()).task!, before = await stands(), { quoteId } = await figures(task), { svm } = world!.sandbox.market;
  // The look goes through, and then the network is away.
  away.fresh = 1;
  await expect(begin(quoteId)).rejects.toThrow();
  expect((await world!.wallet.overview({ localOnly: true })).agents.find(agent => agent.name === "Not set up")!.earn).toMatchObject({ enabled: false, switchPending: true });
  await restart(() => {
    const row = svm.getAccount(task as Address);
    if (!row.exists) throw new Error("There is no job");
    const data = Uint8Array.from(getTaskEncoder().encode({ ...getTaskDecoder().decode(row.data), currentWorkers: 1 }));
    svm.setAccount({ ...row, data, space: BigInt(data.length) });
    away.fresh = undefined;
  });
  await eventually(async () => !(await stands()).pending);
  expect(await stands()).toEqual(before);
});

it("holds the job, starts nothing for it, and hands in a text with the files it asks for", async () => {
  const { wallet, id, bot, started, jobId } = await start();
  const job = await post({ requiredFiles: ["open.csv", "notes.md"], allowTextOnly: true });
  const task = job.task!;
  await take(id, task);

  // The bot asks the network about exactly this claim before it reads the job.
  const { job: held } = await bot.call("jobs.get", { jobId: jobId(task) });
  expect(held).toMatchObject({ status: "working", request: "List the open mail.", round: 0, claimSignature: journal(id).openClaim!.claimTransactionSignature });
  // Several passes of the worker later the job still waits, untouched.
  await new Promise(resolve => setTimeout(resolve, 700));
  expect(existsSync(started)).toBe(false);
  expect(journal(id).openClaim).toMatchObject({ phase: "claimed", chosen: true });
  expect(journal(id).openClaim).not.toHaveProperty("failures");

  const files = [file("open.csv", CSV), file("notes.md", "# One\n")];
  const write = (over: object = {}) => bot.call("work.write", { agentId: id, task, text: "Three are open.", files, ...over });
  await expect(write({ files: [files[0]] })).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "This job asks for notes.md. Hand it in with the others." });
  await expect(write({ files: [...files, file("run.exe", "x")] })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "A file cannot be sent: its name or kind is not one a delivery can carry." });
  await expect(write({ files: [files[0], files[1], file("Notes.md", "x")] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(write({ files: [files[0], { name: "notes.md", base64: "not base64!" }] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(write({ files: Array.from({ length: 9 }, (_, i) => file(`n${i}.txt`, "x")) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(world!.sandbox.deliveries.size).toBe(0);

  const { hash } = await write();
  await handIn(id, task, hash);
  const delivered = await wallet.getJob(job.id, true);
  expect(delivered).toMatchObject({ status: "delivered", result: { text: "Three are open.", files: [
    expect.objectContaining({ name: "open.csv", sha256: sha(CSV) }), expect.objectContaining({ name: "notes.md", sha256: sha("# One\n") })] } });
  expect(Buffer.from(world!.sandbox.deliveries.get(sha(CSV))!).toString()).toBe(CSV);
  expect((await bot.call("jobs.get", { jobId: jobId(task) })).job).not.toHaveProperty("claimSignature");
  // Nothing of it stays behind for a later job.
  expect(readdirSync(path.join(world!.dataDir, "earn", id, "proposal-outbox"))).toEqual([]);
  expect((await confirmPayout(wallet, job.id)).status).toBe("paid");
  await eventually(async () => (await bot.call("jobs.get", { jobId: jobId(task) })).job.status === "paid");
  expect(existsSync(started)).toBe(false);
}, 90_000);

it("hands in a job by its text as it was read, when the text cannot be read any more", async () => {
  let dark = false;
  const { wallet, id, bot, jobId } = await start({ services: base => ({ ...base,
    resolveAgencUri: async uri => { if (dark) throw new Error("503"); return base.resolveAgencUri!(uri); } }) });
  const job = await post({ requiredFiles: ["open.csv"], allowTextOnly: true });
  const task = job.task!;
  await take(id, task);
  const write = (over: object = {}) => bot.call("work.write", { agentId: id, task, text: "Three are open.", files: [file("open.csv", CSV)], ...over });
  // Nobody has read it yet, so nobody knows what it asks for.
  dark = true;
  await expect(write()).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true });
  dark = false;
  expect((await bot.call("jobs.get", { jobId: jobId(task) })).job.request).toBe("List the open mail.");
  dark = true;
  // What it asks for still counts.
  await expect(write({ files: [file("notes.md", "Sent.")] })).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "This job asks for open.csv. Hand it in with the others." });
  await handIn(id, task, (await write()).hash);
  expect(await wallet.getJob(job.id, true)).toMatchObject({ status: "delivered" });
}, 90_000);

it("waits again after the buyer asks for changes, and hands in the next round", async () => {
  const { id, bot, started, jobId } = await start();
  const { sandbox } = world!;
  const job = await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, job.task);
  const first = await bot.call("work.write", { agentId: id, task: job.task, text: "Harbor" });
  await handIn(id, job.task, first.hash);
  await job.requestChanges();
  // The worker leaves two minutes between a delivery and believing a change request it reads.
  sandbox.advanceClock(130);
  const real = Date.now;
  Date.now = () => real() + 130_000;
  try {
    const again = await eventually(async () => {
      const { job: row } = await bot.call("jobs.get", { jobId: jobId(job.task) });
      return row.status === "working" && row.round === 1 && row;
    });
    expect(again.claimSignature).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(existsSync(started)).toBe(false);
    const second = await bot.call("work.write", { agentId: id, task: job.task, text: "Quiet Harbor" });
    await handIn(id, job.task, second.hash);
    expect(Buffer.from(sandbox.deliveries.get(sha("Quiet Harbor"))!).toString()).toBe("Quiet Harbor");
    expect(await job.delivered()).toBe(true);
  } finally { Date.now = real; }
}, 90_000);

it("hears what the buyer did when the bot asks about the job, and believes no read that is older than its delivery", async () => {
  // A node of the network that is behind: `seen` is what the last look read, `behind` is what every look gets instead.
  let seen = new Map<Address, RawAccount | null>(), behind: typeof seen | undefined;
  const { id, bot, jobId } = await start({ pollIntervalMs: 3_600_000, chain: chain => new Proxy(chain, { get(target, key: keyof Chain) {
    const value = Reflect.get(target, key, target) as unknown;
    if (key !== "readRawAccounts") return typeof value === "function" ? value.bind(target) as unknown : value;
    return async (accounts: readonly Address[], slot?: number) => {
      const rows = await target.readRawAccounts(accounts, slot);
      if (!behind) accounts.forEach((account, at) => seen.set(account, rows[at]!));
      return accounts.map((account, at) => behind?.has(account) ? behind.get(account)! : rows[at]!);
    };
  } }) });
  const job = await world!.sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, job.task);
  const handInHarbor = async () => handIn(id, job.task, (await bot.call("work.write", { agentId: id, task: job.task, text: "Harbor" })).hash);
  /** One question of the bot. The next one that looks comes ten seconds later. */
  const ask = async () => { world!.clock.now += 10_000; const { job: row } = await bot.call("jobs.get", { jobId: jobId(job.task) }); return [row.status, row.round]; };

  await handInHarbor();
  expect(await ask()).toEqual(["delivered", undefined]);
  await job.requestChanges();
  seen = new Map();
  expect(await ask()).toEqual(["working", 1]);

  // The same words again. A node that is behind still shows the wish for changes to the first delivery of them.
  const old = new Map(seen);
  await handInHarbor();
  behind = old;
  expect(old.has(job.task as Address)).toBe(true);
  expect(await ask()).toEqual(["delivered", undefined]);
  behind = undefined;
  expect(await ask()).toEqual(["delivered", undefined]);
  await job.requestChanges();
  expect(await ask()).toEqual(["working", 2]);

  await handInHarbor();
  await job.turnDown();
  expect(await ask()).toEqual(["in_review", undefined]);
}, 60_000);

it("looks at a delivery that was sent again at once, however short ago it looked at the one before", async () => {
  const { id, bot, jobId } = await start({ pollIntervalMs: 3_600_000 }), { clock, sandbox } = world!;
  const job = await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, job.task);
  const handInText = async (text: string) => handIn(id, job.task, (await bot.call("work.write", { agentId: id, task: job.task, text })).hash);
  const ask = async () => { const { job: row } = await bot.call("jobs.get", { jobId: jobId(job.task) }); return [row.status, row.round]; };
  await handInText("Harbor");
  await job.requestChanges();
  expect(await ask()).toEqual(["working", 1]);
  await handInText("Quiet Harbor");
  await job.approve();
  // Two seconds after the look that found the wish for changes.
  clock.now += 2_000;
  expect((await ask())[0]).toBe("paid");
}, 60_000);

it("says that it is behind while it still reads how a delivered job went on, and only then", async () => {
  let known!: () => void, slow = false;
  const reading = new Promise<void>(resolve => { known = resolve; });
  // The buyer's answer is on the chain, and the network takes long to say in which transaction.
  const { id, bot, jobId } = await start({ pollIntervalMs: 3_600_000, chain: chain => ({ ...chain, findSettlementSignature: async (task, worker) => { if (slow) await reading; return chain.findSettlementSignature!(task, worker); } }) });
  const { clock, sandbox } = world!;
  const job = await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, job.task);
  await handIn(id, job.task, (await bot.call("work.write", { agentId: id, task: job.task, text: "Harbor" })).hash);
  const ask = async () => { const { job: row } = await bot.call("jobs.get", { jobId: jobId(job.task) }); return [row.status, row.behind]; };
  // Still with its buyer, and the network says so.
  expect(await ask()).toEqual(["delivered", undefined]);
  await job.approve();
  slow = true;
  clock.now += 10_000;
  expect(await ask()).toEqual(["delivered", true]);
  known();
  await eventually(async () => (await ask())[0] === "paid");
  expect(await ask()).toEqual(["paid", undefined]);
}, 60_000);

it("says that it is behind when the worker read the job a moment too early, and looks again for the next question", async () => {
  let old = 0, down = false;
  const seen = new Map<Address, RawAccount | null>(), reach = () => { if (down) throw new Error("fetch failed"); };
  const { id, bot, jobId } = await start({ pollIntervalMs: 3_600_000, chain: chain => ({ ...chain,
    // The worker reads its jobs in one request. `old` times more it gets the answer it got before.
    readRawAccounts: async (keys: readonly Address[]) => {
      reach();
      if (old > 0 && keys.every(key => seen.has(key))) { old--; return keys.map(key => seen.get(key)!); }
      const rows = await chain.readRawAccounts(keys);
      keys.forEach((key, i) => seen.set(key, rows[i]!));
      return rows;
    },
    readAccount: async key => { reach(); return chain.readAccount(key); },
    // The wallet looks at the one job behind the worker, and by then the network answers again.
    readRawAccount: async key => { down = false; return chain.readRawAccount(key); } }) });
  const { clock, sandbox } = world!;
  const job = await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, job.task);
  await handIn(id, job.task, (await bot.call("work.write", { agentId: id, task: job.task, text: "Harbor" })).hash);
  const ask = async () => { const { job: row } = await bot.call("jobs.get", { jobId: jobId(job.task) }); return [row.status, row.behind]; };
  expect(await ask()).toEqual(["delivered", undefined]);
  await job.approve();
  clock.now += 10_000;
  old = 100;
  expect(await ask()).toEqual(["delivered", true]);
  // In the same second. The worker's first look is too early once more, and its second one is not.
  old = 1;
  expect(await ask()).toEqual(["paid", undefined]);

  // The same when nobody answered the worker's first look.
  const other = await sandbox.postOpenJob({ title: "Name a boat", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, other.task);
  await handIn(id, other.task, (await bot.call("work.write", { agentId: id, task: other.task, text: "Gull" })).hash);
  await other.approve();
  down = true;
  expect((await bot.call("jobs.get", { jobId: jobId(other.task) })).job).toMatchObject({ status: "paid" });
}, 60_000);

it("does not call a job delivered that was paid while its wallet was closed, without saying that it is behind", async () => {
  const { id, bot, jobId } = await start({ pollIntervalMs: 3_600_000 }), { sandbox } = world!;
  const job = await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, job.task);
  await handIn(id, job.task, (await bot.call("work.write", { agentId: id, task: job.task, text: "Harbor" })).hash);
  bot.close();
  await server!.close();
  server = undefined;
  await world!.wallet.close();
  await job.approve();
  let go!: () => void;
  const started = new Promise<void>(resolve => { go = resolve; });
  // The worker reads its registration before anything else, and the network takes its time for that.
  const [registration] = await findAgentPda({ agentId: hexToBytes(journal(id).agentIdHex!) });
  const wallet = world!.wallet = await world!.reopen({ chain: { ...sandbox.chain, readAccount: async key => { if (key === registration) await started; return sandbox.chain.readAccount(key); } } });
  const ask = async () => { const { status, behind } = await wallet.getJob(jobId(job.task), false, id); return [status, behind]; };
  expect(await ask()).toEqual(["delivered", true]);
  go();
  // The next question waits for what the worker reads now, and asks for nothing itself.
  expect(await ask()).toEqual(["paid", undefined]);
}, 60_000);

it("asks whether the bot is there when a job is taken, not when jobs are looked at", async () => {
  const { wallet, id, bot, there } = await start({ asks: true });
  const { task } = await world!.sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await eventually(async () => (await bot.call("work.list", { agentId: id })).jobs.some(job => job.task === task));
  const asked = there.asked();
  await bot.call("work.list", { agentId: id });
  expect(there.asked()).toBe(asked);
  there.is(false);
  const quote = await bot.call("work.quote", { agentId: id, task, action: "claim" });
  await expect(wallet.decideWork(quote.id, true)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  expect(await world!.balance((await wallet.overview()).agents[0]!.address)).toBeGreaterThan(0n);
  expect((await wallet.openWork(id)).held).toBeNull();
  there.is(true);
  await wallet.decideWork((await bot.call("work.quote", { agentId: id, task, action: "claim" })).id, true);
  expect(there.asked()).toBeGreaterThan(asked);
}, 60_000);

it("gives a job back in its first hour with the deposit, at once, without a program in the way", async () => {
  const { wallet, id, bot } = await start();
  const { task } = await world!.sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, task);
  const before = await world!.balance((await wallet.overview()).agents[0]!.address);
  const quote = await bot.call("work.quote", { agentId: id, task, action: "release" });
  expect(quote.job).toMatchObject({ canRelease: true, depositReturns: true });
  await wallet.decideWork(quote.id, true);
  expect(await world!.balance((await wallet.overview()).agents[0]!.address) - before).toBeGreaterThan(5_000_000n);
  expect((await wallet.openWork(id)).held).toBeNull();
}, 60_000);

it("keeps the files of an unsent result over a restart and sends exactly those", async () => {
  const { id } = await start();
  const { task } = await world!.sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, task);
  const { hash } = await bot!.call("work.write", { agentId: id, task, text: "See the list.", files: [file("names.txt", "Harbor\nQuill\n")] });
  bot!.close();
  await server!.close();
  server = bot = undefined;
  await world!.wallet.close();
  const wallet = world!.wallet = await world!.reopen();
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.held);
  const quote = await wallet.quoteWork(id, task, "submit", hash, true);
  await wallet.decideWork(quote.id, true);
  const list = { name: "names.txt", type: "text/plain", bytes: 13, sha256: sha("Harbor\nQuill\n") };
  expect(Buffer.from(world!.sandbox.deliveries.get(hash)!).toString()).toBe("See the list." + withFiles("", [list], world!.sandbox.services.fileLinkPrefix!));
  expect(world!.sandbox.deliveries.has(list.sha256)).toBe(true);
}, 60_000);

it("names every open job the list leaves out, with the words an exact look at it gives", async () => {
  const { id, bot } = await start();
  const { sandbox } = world!;
  const open = (title: string, over: object = {}) => sandbox.postOpenJob({ title, instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200, ...over });
  const fine = await open("Name a cafe");
  const picky = await open("Only the best", { minReputation: 9000 });
  const odd = await open("Draw it", { brief: { instructions: "Draw a cup.", acceptance: ["Agreed outputs v1: at least one file; required files: cup.exe"] } });
  const dear = await open("Large job", { rewardLamports: 20_000n * CENT });
  const page = await eventually(async () => { const list = await bot.call("work.list", { agentId: id }); return list.jobs.length === 1 && list; });
  expect(page.jobs[0]!.task).toBe(fine.task);
  const left = Object.fromEntries(page.leftOut!.map(row => [row.task, row]));
  expect(Object.keys(left).sort()).toEqual([picky.task, odd.task, dear.task].sort());
  expect(left[picky.task]).toMatchObject({ code: "reputation", reward: { lamports: "5000000" } });
  expect(left[odd.task]).toMatchObject({ code: "room", message: "The job has invalid agreed outputs." });
  for (const row of page.leftOut!) {
    const exact = await bot.call("work.list", { agentId: id, task: row.task });
    expect(exact.eligibility, row.task).toMatchObject({ code: row.code, message: row.message });
    // The named job alone, with the same words about it.
    expect(exact.leftOut, row.task).toEqual([row]);
  }
}, 60_000);

it("says of a job whose text cannot be opened here that this is why it is left out", async () => {
  let shut = "";
  const { id, bot } = await start({ services: services => ({ ...services, resolveAgencUri: async (...args) => {
    if (shut && args[0].includes(shut)) throw new Error("refusing non-public job-spec target");
    return services.resolveAgencUri!(...args);
  } }) });
  const { sandbox } = world!;
  const open = await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await eventually(async () => (await bot.call("work.list", { agentId: id })).jobs.length === 1);
  shut = "sha256";
  const other = await sandbox.postOpenJob({ title: "Name a boat", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  const page = await eventually(async () => { const list = await bot.call("work.list", { agentId: id }); return list.leftOut?.some(row => row.task === other.task) && list; });
  expect(page.leftOut!.find(row => row.task === other.task)).toMatchObject({ code: "unavailable", message: "The text of this job could not be read from here." });
  expect(open.task).toBeTruthy();
}, 60_000);

it("finds the transaction of a SOL payment later, keeps it over a restart and does not look on every read", async () => {
  // The worker looks for it once. Confirmed and not final yet, or a busy network: no answer.
  let final = false, looks = 0;
  const { wallet, id, bot, jobId } = await start({ chain: chain => ({ ...chain, findSettlementSignature: async () => null, findEndSignature: async (task: Address) => { looks++; return final ? chain.findEndSignature!(task) : null; } }) });
  const { sandbox } = world!;
  const job = await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await take(id, job.task);
  await handIn(id, job.task, (await bot.call("work.write", { agentId: id, task: job.task, text: "Harbor" })).hash);
  await job.approve();
  const earned = async () => (await world!.wallet.listActivity(20)).find(row => row.kind === "earned" && row.jobId === jobId(job.task));
  expect((await eventually(earned)).signature).toBeNull();
  const read = () => bot.call("jobs.get", { jobId: jobId(job.task) });
  await read();
  const before = looks;
  await read();
  expect(looks).toBe(before);
  final = true;
  world!.clock.now += 60_000;
  await read();
  const { signature } = (await earned())!;
  expect(signature).toBe(await sandbox.chain.findSettlementSignature!(job.task));
  const found = looks;
  bot.close();
  await server!.close();
  server = undefined;
  await wallet.close();
  world!.wallet = await world!.reopen();
  await world!.wallet.getJob(jobId(job.task), true);
  expect((await earned())!.signature).toBe(signature);
  expect(looks).toBe(found);
}, 60_000);

it("names every open job by one scan, without an exact look at any", async () => {
  const { id, bot } = await start();
  const { sandbox } = world!;
  const tasks = [];
  for (const cents of [30n, 50n]) tasks.push((await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: cents * CENT, deadlineSeconds: 7200, minReputation: 9000 })).task);
  const look = await bot.call("work.list", { agentId: id, facts: true });
  expect(look).toMatchObject({ jobs: [], held: null, next: null });
  expect(look.open!.map(row => [row.task, row.reward.lamports, row.contest, row.own]).sort()).toEqual([[tasks[0], "3000000", false, false], [tasks[1], "5000000", false, false]].sort());
  expect(look.open![0]!.deadline).toBeGreaterThan(1_700_000_000);
}, 60_000);

it("changes no answer for an agent whose program does the work", async () => {
  let looks = 0;
  const { wallet, id, bot, jobId } = await start({ byHand: false, chain: chain => ({ ...chain, findEndSignature: async () => { looks++; return null; } }) });
  const { sandbox } = world!;
  await sandbox.postOpenJob({ title: "Only the best", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200, minReputation: 9000 });
  const { task } = await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  const page = await eventually(async () => { const list = await bot.call("work.list", { agentId: id }); return list.jobs.length === 1 && list; });
  expect(page).not.toHaveProperty("leftOut");
  // The question for the scan alone is not known there: it is answered like any other look.
  const same = await bot.call("work.list", { agentId: id, facts: true });
  expect(same.jobs).toHaveLength(1);
  expect(same).not.toHaveProperty("open");
  await take(id, task);
  const { job } = await bot.call("jobs.get", { jobId: jobId(task) });
  expect(job.status).toBe("working");
  expect(job).not.toHaveProperty("round");
  expect(job).not.toHaveProperty("claimSignature");
  expect(looks).toBe(0);
  expect((await wallet.openWork(id)).held?.task).toBe(task);
}, 60_000);
