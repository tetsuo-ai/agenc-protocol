// 0.1.31 regression, from the review of the first 0.1.31 build: two requests, two outside workers, one delivery
// fingerprint, nothing published. The looks for a delivery are kept per job and delivery, so a second job delivered
// with a fingerprint whose looks wait (or went daily) on another job is still looked at at once, and its automatic
// change request or turn-down comes as before 0.1.31, at the same pass. Passes every 20 s with both clocks moved
// together, through the public API only; nobody opens a job as the person (Desktop closed or on another view).
// DECISIONS_OUT=<file> appends every status change of each job with its time, to compare with the 0.1.30 source.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findTaskJobSpecPda, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { readProtocolConfig } from "../src/market.js";
import { startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => {
  await world?.wallet.close();
  world = undefined;
});

const WORDS = "The moon leans close to hear the sea";

async function hashOnly(w: World, n: number, reviewWindowSecs: number, words: string) {
  const { wallet, sandbox } = w;
  const { approval } = await wallet.quotePost({ request: `Write a rhyming couplet about the moon, number ${n}.`, reward: { usdCents: 45 }, reviewWindowSecs });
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
  const proof = createHash("sha256").update(new TextEncoder().encode(words)).digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  return { jobId: posted.id, task, worker, workerAgent, client, hash: proof.toString("hex"), at: w.clock.now };
}

/** Every status change of the jobs watched, with the seconds since each job's delivery: the money decisions and when. */
function decisions(w: World, scenario: string) {
  const watched = new Map<string, { name: string; since: number; status?: string }>();
  const lines: string[] = [];
  return {
    watch(name: string, job: { jobId: string; at: number }) { watched.set(job.jobId, { name, since: job.at }); },
    async check() {
      const rows = await w.wallet.listJobs({ role: "buying" }, true);
      for (const [id, entry] of watched) {
        const status = rows.find(row => row.id === id)?.status;
        if (status === undefined || status === entry.status) continue;
        entry.status = status;
        lines.push(`DECISION ${scenario} ${entry.name} ${Math.round((w.clock.now - entry.since) / 1000)}s ${status}`);
      }
    },
    write() {
      console.log(lines.join("\n"));
      if (process.env.DECISIONS_OUT) appendFileSync(process.env.DECISIONS_OUT, lines.join("\n") + "\n");
    },
  };
}

/** Passes every 20 s, both clocks moved together; the statuses are read after each pass. */
async function passes(w: World, minutes: number, log: ReturnType<typeof decisions>) {
  for (let i = 0; i < minutes * 3; i++) {
    await w.wallet.tick();
    await log.check();
    w.clock.now += 20_000;
    w.sandbox.advanceClock(20);
  }
}

const row = async (w: World, id: string) => (await w.wallet.listJobs({ role: "buying" }, true)).find(job => job.id === id)!;

it("a second job delivered with a fingerprint whose looks went daily on another job is asked for changes", async () => {
  world = await startWorld();
  const w = world;
  w.clock.now = Number(await w.sandbox.chain.clusterTime()) * 1000;
  const log = decisions(w, "samehash-30min");
  // Job A: 24 h review time, nothing published, about 4 hours of passes (its looks go daily after 10).
  const a = await hashOnly(w, 1, 24 * 3600, WORDS);
  log.watch("A", a);
  await passes(w, 4 * 60, log);
  // Job B: 30 min review time, the same fingerprint, nothing published.
  const b = await hashOnly(w, 2, 30 * 60, WORDS);
  log.watch("B", b);
  expect(b.hash).toBe(a.hash);
  await passes(w, 20, log);
  const seen = await row(w, b.jobId);
  // Past its end: the worker's own auto-accept pays only when nothing was sent back.
  await passes(w, 15, log);
  let paid = false;
  try {
    const { treasury } = await readProtocolConfig(w.sandbox.chain);
    await b.client.autoAcceptTaskResult({ task: b.task, worker: b.workerAgent, treasury, creator: w.wallet.mainAddress as Address,
      workerAuthority: b.worker.address, authority: b.worker });
    paid = true;
  } catch {
    // Refused: the delivery was sent back in time.
  }
  log.write();
  expect(seen.status).toBe("changes_requested");
  expect(paid).toBe(false);
}, 600_000);

// The default review time (24 h) with the turn-down setting off and on, and with A only in its waits (20 min).
it.each([[240, false], [20, false], [240, true]] as const)("same fingerprint, A looked at for %i min, B 24 h, turn-down setting on: %s", async (aMinutes, setting) => {
  world = await startWorld();
  const w = world;
  w.clock.now = Number(await w.sandbox.chain.clusterTime()) * 1000;
  if (!setting) w.wallet.turnDownUnreadableSetting(false, true);
  const log = decisions(w, `samehash-24h-a${aMinutes}-${setting ? "on" : "off"}`);
  const a = await hashOnly(w, 1, 24 * 3600, WORDS);
  log.watch("A", a);
  await passes(w, aMinutes, log);
  const b = await hashOnly(w, 2, 24 * 3600, WORDS);
  log.watch("B", b);
  // To 10 min before B's end.
  await passes(w, 24 * 60 - 10, log);
  log.write();
  expect((await row(w, b.jobId)).status).not.toBe("delivered");
  // A's own decision came after its looks went daily (or while they waited).
  expect((await row(w, a.jobId)).status).not.toBe("delivered");
}, 900_000);

// Default settings (turn-down on), B with a 2 h review time: too short for the turn-down, so changes are asked.
it("same fingerprint, B 2 h review, default settings", async () => {
  world = await startWorld();
  const w = world;
  w.clock.now = Number(await w.sandbox.chain.clusterTime()) * 1000;
  const log = decisions(w, "samehash-2h");
  const a = await hashOnly(w, 1, 24 * 3600, WORDS);
  log.watch("A", a);
  await passes(w, 4 * 60, log);
  const b = await hashOnly(w, 2, 2 * 3600, WORDS);
  log.watch("B", b);
  await passes(w, 90, log);
  log.write();
  expect((await row(w, b.jobId)).status).toBe("changes_requested");
}, 600_000);
