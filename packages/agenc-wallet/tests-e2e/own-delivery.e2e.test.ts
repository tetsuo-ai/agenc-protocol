import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { address } from "@solana/kit";
import { findAgentPda, findClaimPda, findTaskSubmissionPda, getTaskSubmissionDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it, vi } from "vitest";
import { splitDelivery, withFiles } from "../src/client/delivery-files.js";
import { connectWallet } from "../src/client/socket-client.js";
import { agentToken, serveWallet } from "../src/server.js";
import type { MarketServices } from "../src/services.js";
import { CENT, confirmPayout, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

/** The folders that were flushed to disk since a file was last renamed into them. */
const flushed = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const names = new Map<number, string>();
  return { ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => { const fd = fs.openSync(...args); names.set(fd, String(args[0])); return fd; },
    renameSync: (from: string, to: string) => { fs.renameSync(from, to); flushed.delete(path.dirname(to)); },
    fsyncSync: (fd: number) => { fs.fsyncSync(fd); flushed.add(names.get(fd)!); } };
});

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; workerId = ""; });

const room = (program: string, ...args: string[]) => ({ argv: [process.execPath, "-e", program, ...args, "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 60_000, envAllowlist: [] });
const quick = room("process.stdout.write('What the room wrote')");
/** A room that never ends by itself. Each run adds its process to `runs`. */
const endless = (runs: string) => room("require('node:fs').appendFileSync(process.argv[1],process.pid+'\\n');setInterval(()=>{},1000)", runs);
const started = (runs: string) => existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n").map(Number) : [];
const runsFile = () => path.join(mkdtempSync(path.join(tmpdir(), "own-delivery-")), "runs.txt");
let workerId = "";
/** A room that cannot start: its agent is signed out from the moment a job is taken. */
const signedOutOnceTaken = async () => { if (workerId && journal(workerId).openClaim?.phase === "claimed") throw new Error("Signed out."); };
const PULL = "The pull request: https://github.com/example/project/pull/27";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const earn = (executor: ReturnType<typeof room>, ready: () => Promise<void> = async () => {}) =>
  ({ executor, chosenRoomEnabled: () => true, checkExecutionReady: ready, pollIntervalMs: 60 });
async function worker(executor: ReturnType<typeof room>, ready?: () => Promise<void>, services?: (base: MarketServices) => MarketServices) {
  world = await startWorld({ earn: earn(executor, ready), ...(services && { services }) });
  const { wallet } = world;
  const { id } = await wallet.createAgent("Worker");
  workerId = id;
  wallet.chooseWork(id, true);
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  return { wallet, id };
}
async function take(id: string, task: string) {
  const { wallet } = world!;
  await eventually(async () => (await wallet.openWork(id, 0, task).catch(() => null))?.jobs.some(job => job.task === task));
  const take = await wallet.quoteWork(id, task, "claim");
  await wallet.decideWork(take.id, true);
  return take.id;
}
// General owner edits may contain arbitrary prose. The PR contract is exercised separately below.
const open = async () => (await world!.sandbox.postOpenJob({ title: "Write an update", instructions: "Write a project update.",
  rewardLamports: 50n * CENT, deadlineSeconds: 7200 })).task;
/** The fingerprint the network holds for this agent's delivery. */
async function landed(id: string, task: string) {
  const [bidder] = await findAgentPda({ agentId: values.hexToBytes(journal(id).agentIdHex!) });
  const [claim] = await findClaimPda({ task: address(task), bidder });
  const [submission] = await findTaskSubmissionPda({ claim });
  return Buffer.from(getTaskSubmissionDecoder().decode((await world!.sandbox.chain.readAccount(submission))!).proofHash).toString("hex");
}

it("hands in the owner's own text in place of the room's result, only after the owner's yes", async () => {
  const { wallet, id } = await worker(quick);
  const task = await open();
  await expect(wallet.writeWork(id, task, PULL)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await take(id, task);
  const roomHash = await eventually(async () => (await wallet.openWork(id)).held?.resultHash);
  const stale = await wallet.quoteWork(id, task, "submit");
  expect(stale.job.preview).toContain("What the room wrote");
  const other = await wallet.createAgent("Other worker");
  await expect(wallet.writeWork(other.id, task, PULL)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(wallet.writeWork(id, task, "   ")).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const money = await world!.balance(wallet.mainAddress);

  const { hash } = await wallet.writeWork(id, task, `${PULL}\n`);
  expect(hash).toBe(sha(`${PULL}\n`));
  expect(hash).not.toBe(roomHash);
  // The card for the room's result is gone, and nothing left the wallet.
  await expect(wallet.decideWork(stale.id, true)).rejects.toThrow();
  expect(world!.sandbox.deliveries.size).toBe(0);
  expect(await world!.balance(wallet.mainAddress)).toBe(money);
  expect((await wallet.openWork(id)).held).toMatchObject({ resultHash: hash, canSubmit: true });

  // A second thought replaces the first text.
  const second = `${PULL}\nBoth checks pass.`;
  expect((await wallet.writeWork(id, task, second)).hash).toBe(sha(second));
  const quote = await wallet.quoteWork(id, task, "submit");
  expect(quote.job.preview).toBe(second);
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await landed(id, task)).toBe(sha(second));
  expect(Buffer.from(world!.sandbox.deliveries.get(sha(second))!).toString()).toBe(second);
  await expect(wallet.writeWork(id, task, "Too late")).rejects.toMatchObject({ code: expect.stringMatching(/NOT_FOUND|NOT_ALLOWED/) });
}, 60_000);

it("stops a room still at work, starts no other and counts no failed try", async () => {
  const runs = runsFile();
  const { wallet, id } = await worker(endless(runs));
  const task = await open();
  await take(id, task);
  const pid = await eventually(async () => started(runs)[0]);
  expect(alive(pid)).toBe(true);
  const { hash } = await wallet.writeWork(id, task, PULL);
  expect(alive(pid)).toBe(false);
  const held = journal(id).openClaim!;
  expect(held).toMatchObject({ phase: "claimed", ownerDecision: true });
  expect((await wallet.openWork(id)).held?.resultHash).toBe(hash);
  expect([held.failures, held.lastFailure, held.execution]).toEqual([undefined, undefined, undefined]);
  // The worker keeps looking at the job. It must leave the owner's text alone.
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(started(runs)).toHaveLength(1);
  const quote = await wallet.quoteWork(id, task, "submit");
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await landed(id, task)).toBe(hash);
}, 60_000);

it("hands in the one file the job names, so the buyer's wallet can pay", async () => {
  const { wallet, id } = await worker(room("process.stdout.write('https://github.com/example/project/pull/26')"));
  const { approval } = await wallet.quotePost({ request: "Open a pull request against https://github.com/example/project.", reward: { usdCents: 50 },
    outputs: { requiredFiles: ["result.md"], allowTextOnly: false } });
  const job = await wallet.decideApproval(approval!.id, true);
  await take(id, job.task!);
  await eventually(async () => (await wallet.openWork(id)).held?.resultHash);
  for (const invalid of ["GitHub was unavailable.", "https://example.com/pull/27", "https://github.com/another/project/pull/27"]) {
    await expect(wallet.writeWork(id, job.task!, invalid)).rejects.toMatchObject({
      code: "NOT_ALLOWED", message: expect.stringContaining("GitHub pull request URL"),
    });
  }
  await expect(wallet.writeWork(id, job.task!, "I'm sorry, but I can't complete this task.")).rejects.toMatchObject({
    code: "NOT_ALLOWED", message: expect.stringContaining("Give the job back"),
  });
  expect(world!.sandbox.deliveries.size).toBe(0);
  await wallet.writeWork(id, job.task!, PULL);
  expect(flushed).toContain(path.join(world!.dataDir, "earn", id, "own-outbox"));
  const quote = await wallet.quoteWork(id, job.task!, "submit");
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  // The file went out first, then the text that lists it.
  expect(Buffer.from(world!.sandbox.deliveries.get(sha(PULL))!).toString()).toBe(PULL);
  const delivered = await wallet.getJob(job.id, true);
  expect(delivered).toMatchObject({ status: "delivered", result: { files: [expect.objectContaining({ name: "result.md", sha256: sha(PULL) })] } });
  expect((await wallet.reviewRecord(job.id, undefined, { termsOnly: true })).quote).toMatchObject({ missingRequiredFiles: [], canPay: true });
  expect((await confirmPayout(wallet, job.id)).status).toBe("paid");
}, 60_000);

it("refuses a job that needs more than one text file", async () => {
  const { wallet, id } = await worker(quick);
  const { approval } = await wallet.quotePost({ request: "Draw two pictures.", reward: { usdCents: 50 },
    outputs: { requiredFiles: ["one.png", "two.png"], allowTextOnly: false } });
  const job = await wallet.decideApproval(approval!.id, true);
  await take(id, job.task!);
  await eventually(async () => journal(id).openClaim?.jobEvidenceRef);
  const before = journal(id).openClaim;
  await expect(wallet.writeWork(id, job.task!, PULL)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringContaining("one.png, two.png") });
  expect(journal(id).openClaim?.task).toBe(before?.task);
}, 60_000);

/** A job of this wallet that names result.md, taken by its own worker. */
async function takeWithFile(id: string) {
  const { wallet } = world!;
  const { approval } = await wallet.quotePost({ request: "Write a project update.", reward: { usdCents: 50 },
    outputs: { requiredFiles: ["result.md"], allowTextOnly: false } });
  const job = await wallet.decideApproval(approval!.id, true);
  await take(id, job.task!);
  return job.task!;
}
const listed = async (id: string, task: string) => Buffer.from(world!.sandbox.deliveries.get(await landed(id, task))!).toString();

it("takes the owner's text when the job's room never started", async () => {
  // So nothing here has read the job yet.
  const { wallet, id } = await worker(quick, signedOutOnceTaken);
  const task = await takeWithFile(id);
  await eventually(async () => journal(id).openClaim?.phase === "claimed");
  expect(journal(id).openClaim!.jobEvidenceRef).toBeUndefined();
  await wallet.writeWork(id, task, PULL);
  const quote = await wallet.quoteWork(id, task, "submit");
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  // The checks came from the network: the delivery lists the file the job names.
  expect(await listed(id, task)).toContain(`1. result.md (text/markdown, ${PULL.length} bytes)`);
}, 60_000);

it("uses the checks the room kept when the host of the job's text is down, and stops nothing without them", async () => {
  let dark = false;
  const runs = runsFile();
  const { wallet, id } = await worker(endless(runs), undefined, base => ({ ...base,
    resolveAgencUri: async uri => { if (dark) throw new Error("503"); return base.resolveAgencUri!(uri); } }));
  const task = await takeWithFile(id);
  const pid = await eventually(async () => started(runs)[0]);
  dark = true;
  const file = path.join(world!.dataDir, "earn", id, "own-outbox");
  rmSync(file, { recursive: true, force: true });
  writeFileSync(file, "");
  // Nothing can be kept, as on a full disk. The room goes on.
  await expect(wallet.writeWork(id, task, PULL)).rejects.toThrow();
  expect(alive(pid)).toBe(true);
  rmSync(file);
  await wallet.writeWork(id, task, PULL);
  expect(alive(pid)).toBe(false);
  const quote = await wallet.quoteWork(id, task, "submit");
  expect(quote.job.preview).toContain("1. result.md (text/markdown");
}, 60_000);

it("stops a room that a restart has just started", async () => {
  // Signed out from the take on, so the room first runs when the wallet starts again: as its worker's very first step.
  const runs = runsFile();
  const { wallet, id } = await worker(endless(runs), signedOutOnceTaken);
  const task = await open();
  await take(id, task);
  await wallet.close();
  expect(started(runs)).toEqual([]);
  world!.wallet = await world!.reopen({ earn: earn(endless(runs)) });
  const pid = await eventually(async () => started(runs)[0]);
  expect(alive(pid)).toBe(true);
  const { hash } = await world!.wallet.writeWork(id, task, PULL);
  expect(alive(pid)).toBe(false);
  expect(journal(id).openClaim).toMatchObject({ phase: "claimed", ownerDecision: true });
  expect((await world!.wallet.openWork(id)).held?.resultHash).toBe(hash);
  const quote = await world!.wallet.quoteWork(id, task, "submit");
  expect(await world!.wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await landed(id, task)).toBe(hash);
}, 60_000);

it("hands in the owner's text for a job whose room a restart cut off", async () => {
  const runs = runsFile();
  const { wallet, id } = await worker(endless(runs));
  const task = await open();
  await take(id, task);
  await eventually(async () => started(runs)[0]);
  await wallet.close();
  world!.wallet = await world!.reopen();
  // What the first run spent is unknown, so the room never runs again: the owner decides.
  await eventually(async () => journal(id).openClaim?.ownerDecision);
  const { hash } = await world!.wallet.writeWork(id, task, PULL);
  expect(started(runs)).toHaveLength(1);
  const quote = await world!.wallet.quoteWork(id, task, "submit");
  expect(await world!.wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await landed(id, task)).toBe(hash);
}, 60_000);

it("hands in the owner's text after the agent's room changed, never the old room's result", async () => {
  const { wallet, id } = await worker(quick);
  const task = await open();
  await take(id, task);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  await wallet.close();
  world!.wallet = await world!.reopen({ earn: earn(room("process.stdout.write('Another room')")) });
  const changed = world!.wallet;
  expect(await eventually(async () => (await changed.openWork(id).catch(() => null))?.held)).toMatchObject({ canSubmit: false });
  const { hash } = await eventually(async () => changed.writeWork(id, task, PULL).catch(() => null));
  const quote = await changed.quoteWork(id, task, "submit");
  expect(quote.job.resultHash).toBe(hash);
  expect(await changed.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await landed(id, task)).toBe(hash);
}, 60_000);

it("identifies the owner's text on the Submit card only for the matching result", async () => {
  const { wallet, id } = await worker(quick);
  const task = await open();
  await take(id, task);
  await eventually(async () => (await wallet.openWork(id)).held?.resultHash);
  expect((await wallet.quoteWork(id, task, "submit")).job).not.toHaveProperty("ownDeliveryText");
  const text = "Index\n" + "x".repeat(4_000) + "\n    > 100 USD\n" + "`".repeat(3) + "No license to distribute." + "`".repeat(3);
  const { hash } = await wallet.writeWork(id, task, text);
  expect((await wallet.quoteWork(id, task, "submit")).job).toMatchObject({ resultHash: hash, ownDeliveryText: expect.stringContaining(text) });
}, 60_000);

const ownOutbox = (id: string) => path.join(world!.dataDir, "earn", id, "own-outbox");
const outbox = (id: string) => path.join(world!.dataDir, "earn", id, "outbox");

it("keeps a declined result available to review, then removes its file and sends only the replacement", async () => {
  const { wallet, id } = await worker(quick);
  const task = await takeWithFile(id);
  await wallet.writeWork(id, task, "Draft");
  const original = await wallet.quoteWork(id, task, "submit");
  const first = splitDelivery(original.job.preview!).files[0]!.sha256;
  await wallet.decideWork(original.id, false);
  // Declining the card leaves the held result available for another review.
  expect(readdirSync(ownOutbox(id))).toEqual([first]);
  const final = `    123   Jones\n    345   Smith\nSupersedes ${first}  `;
  const { hash } = await wallet.writeWork(id, task, final);
  expect.soft(readdirSync(ownOutbox(id))).toEqual([sha(final)]);
  await wallet.close();
  // A crash before cleanup can leave an orphan in the outbox.
  writeFileSync(path.join(ownOutbox(id), first), "Draft");
  world!.wallet = await world!.reopen();
  const next = world!.wallet;
  await eventually(async () => (await next.openWork(id).catch(() => null))?.held?.canSubmit);
  expect.soft(readdirSync(ownOutbox(id))).toEqual([sha(final)]);
  const card = await next.quoteWork(id, task, "submit", hash);
  expect(card.job.resultHash).toBe(hash);
  expect(card.job.preview).toMatch(/^    123/);
  await next.decideWork(card.id, true);
  expect(await landed(id, task)).toBe(hash);
  expect([...world!.sandbox.deliveries.keys()].sort()).toEqual([hash, sha(final)].sort());
  expect(Buffer.from(world!.sandbox.deliveries.get(sha(final))!).toString()).toBe(final);
  expect(readdirSync(ownOutbox(id))).toEqual([]);
}, 60_000);

it("refuses a stale chat save over the socket before creating a card for an edit in Jobs", async () => {
  const { wallet, id: agentId } = await worker(quick);
  const task = await open();
  await take(agentId, task);
  const ownerToken = "test-own-delivery-two-windows-0123456789";
  const socketPath = path.join(world!.dataDir, "own.sock");
  const server = await serveWallet({ wallet, socketPath, ownerToken, agentExists: id => wallet.hasAgent(id) });
  const agent = await connectWallet({ socketPath, token: agentToken(ownerToken, agentId), actAs: agentId });
  try {
    await eventually(async () => (await agent.call("work.list", { agentId })).held?.preview === "What the room wrote");
    const prefix = "Report ".repeat(590);
    const first = await agent.call("work.write", { agentId, task, text: prefix + "Chat" });
    const next = await wallet.writeWork(agentId, task, prefix + "Jobs");
    const listed = (await agent.call("work.list", { agentId })).held!;
    expect.soft(listed.preview).toBeNull();
    expect.soft(listed.previousTextHash).toBeUndefined();
    await expect(agent.call("work.quote", { agentId, task, action: "submit", expectedResultHash: first.hash }))
      .rejects.toMatchObject({ code: "PRICE_CHANGED", message: expect.stringMatching(/Jobs/) });
    expect(wallet.pendingWork()).toEqual([]);
    await expect(agent.call("work.quote", { agentId, task, action: "submit", expectedResultHash: next.hash }))
      .rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringMatching(/owner.*Jobs/) });
    expect(wallet.pendingWork()).toHaveLength(0);
    const current = await wallet.quoteWork(agentId, task, "submit", next.hash);
    expect(wallet.pendingWork()[0]?.job.ownDeliveryText).toBe(prefix + "Jobs");
    expect(wallet.pendingWork()[0]?.job.preview).toBe(prefix.slice(0, 4000));
    await expect(wallet.quoteWork(agentId, task, "submit", first.hash)).rejects.toThrow();
    expect(wallet.pendingWork().map(q => q.id)).toEqual([current.id]);
    expect(world!.sandbox.deliveries.size).toBe(0);
  } finally { agent.close(); await server.close(); }
}, 60_000);

it("clears a declined draft on release and cleans up interrupted writes on restart", async () => {
  const { wallet, id } = await worker(quick);
  const task = await takeWithFile(id);
  await wallet.writeWork(id, task, "Draft");
  await wallet.decideWork((await wallet.quoteWork(id, task, "submit")).id, false);
  await wallet.decideWork((await wallet.quoteWork(id, task, "release")).id, true);
  expect.soft(readdirSync(ownOutbox(id))).toEqual([]);
  await wallet.close();
  const dir = path.dirname(ownOutbox(id));
  const temp = path.join(dir, ".own-delivery-" + "0".repeat(32));
  writeFileSync(temp, "Draft");
  writeFileSync(path.join(ownOutbox(id), sha("Draft")), "Draft");
  world!.wallet = await world!.reopen();
  expect(existsSync(temp)).toBe(false);
  expect(readdirSync(ownOutbox(id))).toEqual([]);
  expect(existsSync(path.join(dir, "own-result.json"))).toBe(false);
  expect(world!.sandbox.deliveries.size).toBe(0);
}, 60_000);

it("recovers the previous text after a refused quote and a restart without staging the old file", async () => {
  const { wallet, id } = await worker(quick);
  const task = await takeWithFile(id);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  const prior = "\ufeff  " + "é".repeat(30_000) + "\n  ";
  const old = await wallet.writeWork(id, task, prior);
  expect((await wallet.inspectWork(id, task, old.hash, "text", 0)).totalBytes).toBe(Buffer.byteLength(prior));
  const room = (await wallet.openWork(id)).held!.previousTextHash!;
  expect(Buffer.from((await wallet.inspectWork(id, task, room, "previous", 0)).base64, "base64").toString()).toBe("What the room wrote");
  const replacement = await wallet.writeWork(id, task, "Saved");
  await expect(wallet.quoteWork(id, task, "submit", old.hash)).rejects.toThrow();
  // Retrying the same save must not overwrite the recovery copy.
  await wallet.writeWork(id, task, "Saved");
  await wallet.close();
  // Simulate exit after the journal committed, before the recovery record took its final name.
  const record = path.join(path.dirname(ownOutbox(id)), "own-result.json");
  renameSync(record, record + ".tmp");
  world!.wallet = await world!.reopen();
  const next = world!.wallet;
  const held = await eventually(async () => (await next.openWork(id).catch(() => null))?.held);
  expect(held).toMatchObject({ resultHash: replacement.hash, previousTextHash: sha(prior) });
  const first = await next.inspectWork(id, task, sha(prior), "previous", 0);
  const last = await next.inspectWork(id, task, sha(prior), "previous", first.next!);
  expect(Buffer.concat([first, last].map(p => Buffer.from(p.base64, "base64"))).toString()).toBe(prior);
  expect(readdirSync(ownOutbox(id))).toEqual([sha("Saved")]);
  await expect(next.inspectWork(id, task, room, "previous", 0)).rejects.toThrow();
  expect(world!.sandbox.deliveries.size).toBe(0);
}, 60_000);

it("stops a submit if a listed local file vanishes even when the store has a copy", async () => {
  let hosted: Buffer | undefined;
  const { wallet, id } = await worker(quick, undefined, base => ({ ...base,
    fetchFile: async hash => hosted && hash === sha(hosted.toString()) ? hosted : base.fetchFile(hash) }));
  const task = await takeWithFile(id);
  await wallet.writeWork(id, task, "Only copy");
  const quote = await wallet.quoteWork(id, task, "submit");
  const file = splitDelivery(quote.job.preview!).files[0]!;
  const local = path.join(ownOutbox(id), file.sha256);
  hosted = readFileSync(local);
  rmSync(local);
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow(/Check the delivery/);
  expect(world!.sandbox.deliveries.size).toBe(0);
  await expect(wallet.quoteWork(id, task, "submit")).rejects.toThrow(/Check the delivery/);
}, 60_000);

it("offers no card for a saved file when the wallet reopens without a delivery store", async () => {
  const { wallet, id } = await worker(quick);
  const task = await takeWithFile(id);
  const { hash } = await wallet.writeWork(id, task, "Only copy");
  await wallet.close();
  world!.wallet = await world!.reopen({ services: { ...world!.sandbox.services, resultUploader: () => null } });
  const next = world!.wallet;
  await eventually(async () => (await next.openWork(id).catch(() => null))?.held?.canSubmit);
  await expect(next.quoteWork(id, task, "submit", hash)).rejects.toThrow(/store/);
  expect(next.pendingWork()).toEqual([]);
  expect(world!.sandbox.deliveries.size).toBe(0);
}, 60_000);

it.each([false, true])("keeps only the files of the result left after a room correction, success %s", async success => {
  const draft = { name: "result.md", type: "text/markdown", sha256: sha("Draft"), bytes: 5 };
  const executor = room("require('node:fs').writeFileSync(require('node:path').join(process.argv[1], process.argv[2]),'Draft');process.stdout.write(process.argv[3])",
    "{outbox}", draft.sha256, withFiles("Draft", [draft], "agenc://file/"));
  const { wallet, id } = await worker(executor);
  const task = await takeWithFile(id);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  const old = { hash: (await wallet.openWork(id)).held!.resultHash! };
  const [first] = readdirSync(outbox(id));
  await wallet.close();
  const file = { name: "result.md", type: "text/markdown", sha256: sha("Final"), bytes: 5 };
  world!.wallet = await world!.reopen({ earn: { ...earn(executor), runReviewRoom: async ({ argv }) => {
    // Like a local job room, start by emptying the outbox it was given.
    const dir = argv[3]!;
    for (const name of readdirSync(dir)) rmSync(path.join(dir, name));
    writeFileSync(path.join(dir, file.sha256), "Final");
    writeFileSync(path.join(dir, sha("Extra")), "Extra");
    if (!success) throw new Error("Correction stopped");
    return { stdout: Buffer.from(withFiles("Replaces " + first + " and " + sha("Extra"), [file], "agenc://file/")), exitCode: 0 };
  } } });
  const next = world!.wallet;
  await eventually(async () => (await next.openWork(id).catch(() => null))?.held?.canSubmit);
  const correction = next.correctWork(id, task, old.hash, "Revise the file");
  if (!success) await expect(correction).rejects.toThrow("Correction stopped");
  const { hash } = success ? await correction : old;
  expect(flushed.has(outbox(id))).toBe(success);
  expect(readdirSync(outbox(id))).toEqual([success ? file.sha256 : first]);
  const quote = await next.quoteWork(id, task, "submit", hash);
  await next.decideWork(quote.id, true);
  expect([...world!.sandbox.deliveries.keys()].sort()).toEqual([hash, success ? file.sha256 : first].sort());
}, 60_000);

it("retains the file when the store took the body but the worker still needs to retry after restart", async () => {
  let lost = true;
  const { wallet, id } = await worker(quick, undefined, base => ({ ...base, resultUploader: signer => {
    const uploader = base.resultUploader(signer)!;
    return { ...uploader, fetch: async (...args) => {
      const response = await uploader.fetch(...args);
      if (lost && splitDelivery(Buffer.from(args[1]!.body as Uint8Array).toString()).files.length) {
        lost = false;
        return Response.json({});
      }
      return response;
    } };
  } }));
  const task = await takeWithFile(id);
  const { hash } = await wallet.writeWork(id, task, "Final");
  const quote = await wallet.quoteWork(id, task, "submit");
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
  expect(world!.sandbox.deliveries.has(hash)).toBe(true);
  expect(readdirSync(ownOutbox(id))).toHaveLength(1);
  await wallet.close();
  world!.wallet = await world!.reopen();
  const next = world!.wallet;
  await eventually(async () => (await next.openWork(id).catch(() => null))?.held?.canSubmit);
  const retry = await next.quoteWork(id, task, "submit", hash);
  expect(await next.decideWork(retry.id, true)).toEqual({ approved: true });
  expect(await landed(id, task)).toBe(hash);
}, 60_000);

it("keeps a Jobs draft out of the old journal and out of every agent card", async () => {
  const { wallet, id } = await worker(quick);
  const task = await takeWithFile(id);
  const { hash } = await wallet.writeWork(id, task, PULL);
  const saved = await wallet.quoteWork(id, task, "submit", hash);
  expect(journal(id).openClaim).toMatchObject({ phase: "claimed", ownerDecision: true });
  expect(journal(id).openClaim?.execution).toBeUndefined();
  expect(readdirSync(outbox(id))).not.toContain(sha(PULL));
  const dir = path.dirname(outbox(id));
  await wallet.close();
  renameSync(path.join(dir, "own-result.json"), path.join(dir, "lost"));
  const next = world!.wallet = await world!.reopen();
  await eventually(async () => (await next.openWork(id).catch(() => null))?.held?.canSubmit);
  expect((await next.openWork(id)).held?.preview).toBe(saved.job.preview);
  expect((await next.openWork(id, 0, task, false, true)).held?.preview).toBeNull();
  expect((await next.openWork(id, 0, task, true)).held).toBeNull();
  await expect(next.quoteWork(id, task, "submit", hash, true)).rejects.toThrow(/owner.*Jobs/);
  expect(next.pendingWork()).toHaveLength(0);
  expect((await next.quoteWork(id, task, "release", undefined, true)).job.preview).toBeNull();
  expect(world!.sandbox.deliveries.size).toBe(0);
}, 60_000);

it.each(["missing", "damaged"])("requires positive room proof when the record is %s", async problem => {
  const { wallet, id } = await worker(quick);
  const task = await open();
  await take(id, task);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  const read = () => wallet.openWork(id, 0, task, false, true);
  expect((await read()).held?.preview).toBe("What the room wrote");
  const file = path.join(path.dirname(outbox(id)), "room-result.json");
  if (problem === "missing") rmSync(file, { force: true });
  else writeFileSync(file, "{");
  expect((await read()).held?.preview).toBeNull();
  expect((await wallet.openWork(id)).held?.preview).toBe("What the room wrote");
  expect((await wallet.quoteWork(id, task, "release", undefined, true)).job.preview).toBeNull();
  await expect(wallet.quoteWork(id, task, "submit", undefined, true)).rejects.toThrow(/Jobs/);
  expect(world!.sandbox.deliveries.size).toBe(0);
}, 60_000);

it.each([false, true])("isolates two proposals from saved work across restart, personal %s", async personal => {
  const content = "The original file";
  const file = { name: "result.md", type: "text/markdown", sha256: sha(content), bytes: content.length };
  const body = withFiles("Room result", [file], "agenc://file/");
  const executor = room("require('node:fs').writeFileSync(require('node:path').join(process.argv[1], process.argv[2]),process.argv[3]);process.stdout.write(process.argv[4])",
    "{outbox}", file.sha256, content, body);
  const { wallet, id } = await worker(executor);
  const task = await takeWithFile(id);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  if (personal) await wallet.writeWork(id, task, content);
  const original = await wallet.quoteWork(id, task, "submit");
  const hash = original.job.resultHash!;
  const ownerToken = "b".repeat(40);
  const socketPath = path.join(world!.dataDir, "separate.sock");
  const server = await serveWallet({ wallet, socketPath, ownerToken, agentExists: key => wallet.hasAgent(key) });
  const agent = await connectWallet({ socketPath, token: agentToken(ownerToken, id), actAs: id });
  try {
    let stale = "";
    for (const text of ["First", "Second"]) {
      const edit = await agent.call("work.write", { agentId: id, task, text });
      const card = await agent.call("work.quote", { agentId: id, task, action: "submit", expectedResultHash: edit.hash });
      expect((await wallet.openWork(id)).held?.resultHash).toBe(hash);
      expect(wallet.pendingWork().some(q => q.id === original.id)).toBe(true);
      expect(card.job.preview).toBeNull();
      expect((await wallet.inspectWork(id, task, edit.hash, sha(text), 0)).base64).toBe(Buffer.from(text).toString("base64"));
      if (stale) {
        await expect(wallet.decideWork(stale, true)).rejects.toThrow();
        await wallet.decideWork(card.id, false);
      }
      stale = card.id;
    }
  } finally { agent.close(); await server.close(); }
  await wallet.close();
  const next = world!.wallet = await world!.reopen();
  await eventually(async () => (await next.openWork(id).catch(() => null))?.held?.canSubmit);
  expect((await next.openWork(id)).held?.resultHash).toBe(hash);
  expect((await next.inspectWork(id, task, hash, file.sha256, 0)).base64).toBe(Buffer.from(content).toString("base64"));
  expect(world!.sandbox.deliveries.size).toBe(0);
  await next.decideWork((await next.quoteWork(id, task, "submit", hash)).id, true);
  expect([...world!.sandbox.deliveries.keys()].sort()).toEqual([hash, file.sha256].sort());
}, 60_000);

it("submits only the approved proposal and keeps the personal file until it lands", async () => {
  const { wallet, id } = await worker(quick);
  const task = await takeWithFile(id);
  const original = await wallet.writeWork(id, task, PULL);
  const primary = await wallet.quoteWork(id, task, "submit", original.hash);
  const ownerToken = "c".repeat(40);
  const socketPath = path.join(world!.dataDir, "proposal.sock");
  const server = await serveWallet({ wallet, socketPath, ownerToken, agentExists: key => wallet.hasAgent(key) });
  const agent = await connectWallet({ socketPath, token: agentToken(ownerToken, id), actAs: id });
  try {
    const { hash } = await agent.call("work.write", { agentId: id, task, text: "Approved" });
    const card = await agent.call("work.quote", { agentId: id, task, action: "submit", expectedResultHash: hash });
    expect((await wallet.openWork(id)).held?.resultHash).toBe(original.hash);
    expect(wallet.pendingWork().find(q => q.id === card.id)?.job.ownDeliveryText).toMatch(/^Approved\n/);
    await wallet.decideWork(card.id, true);
    expect(await landed(id, task)).toBe(hash);
    expect(wallet.pendingWork().map(q => q.id)).not.toContain(primary.id);
    expect([...world!.sandbox.deliveries.keys()].sort()).toEqual([hash, sha("Approved")].sort());
  } finally { agent.close(); await server.close(); }
}, 60_000);

it.each(["paired", "broken", "wrong size", "wrong hash"])("preserves staged files on restart with a %s list", async problem => {
  const content = "The table";
  const file = { name: "result.md", type: "text/markdown", sha256: sha(content), bytes: content.length };
  const correct = withFiles("Table", [file], "agenc://file/");
  const body = (problem === "wrong size" ? correct.replace("9 bytes", "8 bytes") : correct) + (problem === "broken" ? "\n\n" : "\n");
  const executor = room("require('node:fs').writeFileSync(require('node:path').join(process.argv[1],process.argv[2]),process.argv[3]);process.stdout.write(process.argv[4])",
    "{outbox}", file.sha256, problem === "wrong hash" ? "Bad table" : content, body);
  const { wallet, id } = await worker(executor);
  const task = await takeWithFile(id);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  await wallet.close();
  const next = world!.wallet = await world!.reopen();
  await eventually(async () => (await next.openWork(id).catch(() => null))?.held?.canSubmit);
  expect(readdirSync(outbox(id))).toContain(file.sha256);
  await expect(next.quoteWork(id, task, "submit", sha(body))).rejects.toThrow();
  expect(next.pendingWork()).toHaveLength(0);
  expect(world!.sandbox.deliveries.size).toBe(0);
  if (problem === "paired") {
    const card = await next.quoteWork(id, task, "submit");
    expect(card.job.resultHash).toBe(sha(correct));
    expect(card.job.preview).toBe(correct);
    await next.decideWork(card.id, true);
    expect(await landed(id, task)).toBe(sha(correct));
  } else await expect(next.quoteWork(id, task, "submit")).rejects.toThrow();
}, 60_000);

it("binds the signed Take card across a restart and refuses edits for a different claim", async () => {
  const { wallet, id } = await worker(quick);
  const task = await open();
  const claimId = await take(id, task);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  expect((await wallet.openWork(id)).held?.claimId).toBe(claimId);
  await wallet.close();
  const next = world!.wallet = await world!.reopen();
  await eventually(async () => (await next.openWork(id).catch(() => null))?.held?.canSubmit);
  expect((await next.openWork(id)).held?.claimId).toBe(claimId);
  await expect(next.writeWork(id, task, PULL, false, "other")).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect((await next.openWork(id)).held?.preview).toBe("What the room wrote");
  await next.writeWork(id, task, PULL, false, claimId);
  expect((await next.quoteWork(id, task, "submit")).job.ownDeliveryText).toBe(PULL);
}, 60_000);

it("reuses a repeated proposal and expires only its own file", async () => {
  const { wallet, id } = await worker(quick);
  const task = await takeWithFile(id);
  const saved = await wallet.writeWork(id, task, PULL);
  const propose = async () => {
    const { hash } = await wallet.writeWork(id, task, "My edit", true);
    return wallet.quoteWork(id, task, "submit", hash, true);
  };
  const proposal = await propose();
  expect(await propose()).toMatchObject({ id: proposal.id, reused: true });
  world!.clock.now = proposal.expiresAt + 1;
  expect(wallet.pendingWork()).toHaveLength(0);
  expect(readdirSync(path.join(path.dirname(outbox(id)), "proposal-outbox"))).toEqual([]);
  expect((await wallet.inspectWork(id, task, saved.hash, sha(PULL), 0)).base64).toBe(Buffer.from(PULL).toString("base64"));
  expect((await wallet.quoteWork(id, task, "submit")).job.resultHash).toBe(saved.hash);
  expect(world!.sandbox.deliveries.size).toBe(0);
}, 60_000);

it("keeps personal cards out of an older app's unscoped chat watcher", async () => {
  const { wallet, id: agentId } = await worker(quick);
  const task = await open();
  await take(agentId, task);
  await wallet.writeWork(agentId, task, PULL);
  const socketPath = path.join(world!.dataDir, "scope.sock");
  const ownerToken = "d".repeat(40);
  const server = await serveWallet({ wallet, socketPath, ownerToken, agentExists: id => wallet.hasAgent(id) });
  const owner = await connectWallet({ socketPath, token: ownerToken });
  try {
    const params = { agentId, task, action: "submit" as const };
    await expect(owner.call("work.quote", params)).rejects.toThrow(/updated app/);
    const card = await owner.call("work.quote", { ...params, scopedWork: true });
    expect(await owner.call("work.pending", {})).toEqual([]);
    expect(await owner.call("work.pending", { scopedWork: true })).toMatchObject([{ id: card.id, job: { ownDeliveryText: PULL } }]);
    expect((await owner.call("work.quote", { agentId, task, action: "release" })).job.preview).toBeNull();
  } finally { owner.close(); await server.close(); }
}, 60_000);

it("lets older Jobs inspect the room without routing by task alone", async () => {
  const { wallet, id: agentId } = await worker(quick);
  const task = await open();
  await take(agentId, task);
  await eventually(async () => (await wallet.openWork(agentId)).held?.canSubmit);
  const socketPath = path.join(world!.dataDir, "old-watch.sock");
  const ownerToken = "e".repeat(40);
  const server = await serveWallet({ wallet, socketPath, ownerToken, agentExists: id => wallet.hasAgent(id) });
  const owner = await connectWallet({ socketPath, token: ownerToken });
  try {
    expect((await owner.call("work.list", { agentId })).held?.preview).toBe("What the room wrote");
    const watch = { agentId, resultWatch: true, workWatch: true as const };
    expect((await owner.call("work.list", watch)).held).toBeNull();
    expect((await owner.call("work.list", { ...watch, scopedWork: true })).held?.roomResult).toBe(true);
    const card = await owner.call("work.quote", { agentId, task, action: "submit" });
    expect(await owner.call("work.pending", { workWatch: true })).toEqual([]);
    expect(await owner.call("work.pending", {})).toMatchObject([{ id: card.id }]);
  } finally { owner.close(); await server.close(); }
}, 60_000);

it("finishes an interrupted private save before pruning either file", async () => {
  const { wallet, id } = await worker(quick);
  const task = await takeWithFile(id);
  const { hash } = await wallet.writeWork(id, task, PULL);
  const dir = path.dirname(outbox(id));
  await wallet.close();
  for (const name of ["saved-result.json", "own-result.json"]) renameSync(path.join(dir, name), path.join(dir, name + ".tmp"));
  const next = world!.wallet = await world!.reopen();
  await eventually(async () => (await next.openWork(id).catch(() => null))?.held?.canSubmit);
  expect((await next.openWork(id, 0, task, false, true)).held?.preview).toBeNull();
  expect((await next.inspectWork(id, task, hash, sha(PULL), 0)).base64).toBe(Buffer.from(PULL).toString("base64"));
  await expect(next.correctWork(id, task, hash, "Edit")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  expect((await next.quoteWork(id, task, "submit")).job.resultHash).toBe(hash);
}, 60_000);
