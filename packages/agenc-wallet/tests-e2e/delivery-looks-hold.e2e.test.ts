// 0.1.31 regression, from the review of the first 0.1.31 build: in a hold (a refusal naming 6 h, the marketplace's daily
// limit), the wallet's own timers alone still send the automatic change request (1 h review time) and the automatic
// turn-down (4 h review time) in time, as without a hold. And a delivery published 8 minutes before its change-request
// window opens, while its looks wait, is read and never sent back: no public note, and no unsent decision that gives the
// job a pass on every tick of the hold. Time moves one second at a time with a real pause after each, so the reads a
// decision bounds with a 3 s timer (`reviewRead`) finish.
// DECISIONS_OUT=<file> appends every status change with its time, to compare with the 0.1.30 source (which has no hold:
// the same refusal is an hour of quiet there).
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findTaskJobSpecPda, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { readProtocolConfig } from "../src/market.js";
import { PollPolicy } from "../src/poll-policy.js";
import { startWorld, type World } from "./harness.js";

const realTimeout = setTimeout;
let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

async function hashOnly(w: World, n: number, reviewWindowSecs: number, required = false) {
  const { wallet, sandbox } = w;
  const { approval } = await wallet.quotePost({ request: `Write a rhyming couplet about the moon, number ${n}.`, reward: { usdCents: 45 }, reviewWindowSecs,
    ...(required && { outputs: { requiredFiles: ["welcome.txt"], allowTextOnly: false } }) });
  const posted = await wallet.decideApproval(approval!.id, true);
  const task = posted.task as Address;
  const worker = await sandbox.market.fundedSigner();
  const agentId = values.randomId32();
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  const client = sandbox.chain.clientFor(worker);
  await client.send([await facade.registerAgent({ authority: worker, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [workerAgent] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.send([await facade.claimTaskWithJobSpec({ task, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  const words = new TextEncoder().encode(`words ${n} ${Math.random()}`);
  const proof = createHash("sha256").update(words).digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  return {
    jobId: posted.id,
    publish: async () => {
      const uploader = sandbox.services.resultUploader(worker)!;
      await uploader.fetch(uploader.url, { method: "POST", body: words });
    },
  };
}

/** Starts the wallet's own timers at the server's pace (20 s with work open, 300 s idle), Market closed. */
async function ownTimers(w: World) {
  await w.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  vi.setSystemTime(Number(await w.sandbox.chain.clusterTime()) * 1000);
  const policy = new PollPolicy(() => Date.now());
  policy.set({ walletTickSeconds: 20, historySeconds: 300, looking: false, visible: false, backgroundPolling: true });
  w.wallet = await w.reopen({ polls: policy });
  w.wallet.start();
  return policy;
}

/** The hold, where there is one (the 0.1.30 source has none). */
const held = (policy: PollPolicy) => (policy as { held?: () => boolean }).held?.();

/** One second at a time, both clocks, with a real pause after each; the job's status is read every 20 s. */
async function advanceBoth(w: World, ms: number, every20s?: () => Promise<void>) {
  for (let left = ms; left > 0; left -= 1_000) {
    w.sandbox.advanceClock(1);
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, 8));
    if (every20s && Math.round(left / 1_000) % 20 === 0) await every20s();
  }
}

/** Every status change of the job, with the seconds since its delivery. */
function decisions(w: World, scenario: string, jobId: string, deliveredAt: number) {
  const lines: string[] = [];
  let status: string | undefined;
  let read = false;
  return {
    async check() {
      const row = (await w.wallet.listJobs({ role: "buying" }, true)).find(r => r.id === jobId)!;
      const at = `${Math.round((Date.now() - deliveredAt) / 1000)}s`;
      if (row.status !== status) { status = row.status; lines.push(`DECISION ${scenario} job ${at} ${row.status}`); }
      if (!read && row.result) { read = true; lines.push(`READ ${scenario} job ${at}`); }
    },
    get status() { return status; },
    get read() { return read; },
    lines,
    write() {
      console.log(lines.join("\n"));
      if (process.env.DECISIONS_OUT) appendFileSync(process.env.DECISIONS_OUT, lines.join("\n") + "\n");
    },
  };
}

it.each([[3600, 60, true], [4 * 3600, 90, true], [3600, 60, false], [4 * 3600, 90, false]] as const)("review time %i s, %i min, held %s", async (windowSecs, minutes, hold) => {
  world = await startWorld({ config: { now: () => Date.now() } });
  const w = world;
  const job = await hashOnly(w, 1, windowSecs);
  const deliveredAt = Number(await w.sandbox.chain.clusterTime()) * 1000;
  const policy = await ownTimers(w);
  const log = decisions(w, `hold-${windowSecs / 3600}h-${hold ? "held" : "free"}`, job.jobId, deliveredAt);
  await advanceBoth(w, 30_000, () => log.check());
  if (hold) policy.noteRefusal(6 * 3_600_000);
  if (held(policy) !== undefined) expect(held(policy)).toBe(hold);
  await advanceBoth(w, minutes * 60_000, () => log.check());
  await log.check();
  log.write();
  if (held(policy) !== undefined) expect(held(policy)).toBe(hold);
  // Asked for changes (a review time too short for the turn-down) or turned down: never paid for nothing.
  expect(log.status).toBe(windowSecs <= 3600 ? "changes_requested" : "in_review");
}, 600_000);

it("protects an unpublished delivery with required files during a daily hold", async () => {
  const lines: string[] = [];
  world = await startWorld({ config: { now: () => Date.now(), log: line => lines.push(line) } });
  const w = world;
  const job = await hashOnly(w, 1, 3600, true);
  const policy = await ownTimers(w);
  await advanceBoth(w, 30_000);
  const status = async () => (await w.wallet.listJobs({ role: "buying" }, true)).find(row => row.id === job.jobId)!.status;
  expect(await status()).toBe("delivered");
  const before = await w.balance(w.wallet.mainAddress);
  policy.noteRefusal(6 * 3_600_000);
  await advanceBoth(w, 550_000);
  // Let each timer pass finish its quote before advancing the three-second read timeout.
  for (let i = 0; i < 5; i++) {
    w.sandbox.advanceClock(20);
    await vi.advanceTimersByTimeAsync(20_000);
    await new Promise<void>(resolve => realTimeout(resolve, 500));
  }
  if (held(policy) !== undefined) expect(held(policy)).toBe(true);
  expect(await status(), lines.join("\n")).toBe("changes_requested");
  expect(await w.balance(w.wallet.mainAddress)).toBe(before - w.sandbox.chain.transferFeeLamports);
}, 120_000);

it("in a hold, a delivery published 8 minutes before its change-request window is read and never sent back", async () => {
  let batches = 0;
  let counting = false;
  world = await startWorld({ config: { now: () => Date.now() }, chain: chain => new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === "readRawAccounts" && typeof value === "function") return (...args: unknown[]) => {
      if (counting) batches += 1;
      return (value as (...a: unknown[]) => unknown).apply(target, args);
    };
    return value;
  } }) });
  const w = world;
  // A 3 h review: the turn-down window is open from the start, the change-request window opens after 60 minutes.
  const job = await hashOnly(w, 1, 3 * 3600);
  const deliveredAt = Number(await w.sandbox.chain.clusterTime()) * 1000;
  const policy = await ownTimers(w);
  w.wallet.turnDownUnreadableSetting(false, true);
  const log = decisions(w, "hold-late", job.jobId, deliveredAt);
  await advanceBoth(w, 30_000, () => log.check());
  policy.noteRefusal(6 * 3_600_000);
  await advanceBoth(w, 52 * 60_000 - 30_000, () => log.check());
  await job.publish();
  await advanceBoth(w, 8 * 60_000, () => log.check());
  counting = true;
  await advanceBoth(w, 30 * 60_000, () => log.check());
  counting = false;
  const record = await w.wallet.reviewRecord(job.jobId);
  log.lines.push(`RESULT hold-late publication ${record.publication ? record.publication.action ?? "some" : "none"}`);
  log.lines.push(`RESULT hold-late batch reads in the 30 min after the window opened: ${batches}`);
  log.write();
  if (held(policy) !== undefined) expect(held(policy)).toBe(true);
  expect(record.publication).toBeUndefined();
  expect(log.read).toBe(true);
  expect(log.status).toBe("delivered");
  // A pass every 5 minutes in the window, and its moments; 90 when an unsent change request gave a pass on every tick.
  expect(batches).toBeLessThanOrEqual(20);
}, 600_000);
