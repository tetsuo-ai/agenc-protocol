import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { address } from "@solana/kit";
import { findAgentPda, findClaimPda, findTaskSubmissionPda, getTaskSubmissionDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { CENT, confirmPayout, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const room = (program: string, ...args: string[]) => ({ argv: [process.execPath, "-e", program, ...args, "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 60_000, envAllowlist: [] });
const quick = room("process.stdout.write('What the room wrote')");
const PULL = "The pull request: https://example.com/pull/27";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function worker(executor: ReturnType<typeof room>) {
  world = await startWorld({ earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 60 } });
  const { wallet } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  return { wallet, id };
}
async function take(id: string, task: string) {
  const { wallet } = world!;
  await eventually(async () => (await wallet.openWork(id, 0, task).catch(() => null))?.jobs.some(job => job.task === task));
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
}
const open = async () => (await world!.sandbox.postOpenJob({ title: "Open a pull request", instructions: "Open a PR.",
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
  expect((await wallet.writeWork(id, task, second)).hash).toBe(sha(`${second}\n`));
  const quote = await wallet.quoteWork(id, task, "submit");
  expect(quote.job.preview).toBe(`${second}\n`);
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await landed(id, task)).toBe(sha(`${second}\n`));
  expect(Buffer.from(world!.sandbox.deliveries.get(sha(`${second}\n`))!).toString()).toBe(`${second}\n`);
  await expect(wallet.writeWork(id, task, "Too late")).rejects.toMatchObject({ code: expect.stringMatching(/NOT_FOUND|NOT_ALLOWED/) });
}, 60_000);

it("stops a room still at work, starts no other and counts no failed try", async () => {
  const runs = path.join(mkdtempSync(path.join(tmpdir(), "own-delivery-")), "runs.txt");
  const { wallet, id } = await worker(room("require('node:fs').appendFileSync(process.argv[1],process.pid+'\\n');setInterval(()=>{},1000)", runs));
  const task = await open();
  await take(id, task);
  const pid = await eventually(async () => existsSync(runs) && Number(readFileSync(runs, "utf8").trim()));
  expect(alive(pid)).toBe(true);
  const { hash } = await wallet.writeWork(id, task, PULL);
  expect(alive(pid)).toBe(false);
  const held = journal(id).openClaim!;
  expect(held).toMatchObject({ phase: "executed", execution: { resultHashHex: hash } });
  expect([held.failures, held.lastFailure, held.ownerDecision]).toEqual([undefined, undefined, undefined]);
  // The worker keeps looking at the job. It must leave the owner's text alone.
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(1);
  const quote = await wallet.quoteWork(id, task, "submit");
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await landed(id, task)).toBe(hash);
}, 60_000);

it("hands in the one file the job names, so the buyer's wallet can pay", async () => {
  const { wallet, id } = await worker(quick);
  const { approval } = await wallet.quotePost({ request: "Open a pull request.", reward: { usdCents: 50 },
    outputs: { requiredFiles: ["result.md"], allowTextOnly: false } });
  const job = await wallet.decideApproval(approval!.id, true);
  await take(id, job.task!);
  await eventually(async () => (await wallet.openWork(id)).held?.resultHash);
  await wallet.writeWork(id, job.task!, PULL);
  const quote = await wallet.quoteWork(id, job.task!, "submit");
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  // The file went out first, then the text that lists it.
  expect(Buffer.from(world!.sandbox.deliveries.get(sha(`${PULL}\n`))!).toString()).toBe(`${PULL}\n`);
  const delivered = await wallet.getJob(job.id, true);
  expect(delivered).toMatchObject({ status: "delivered", result: { files: [expect.objectContaining({ name: "result.md", sha256: sha(`${PULL}\n`) })] } });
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
