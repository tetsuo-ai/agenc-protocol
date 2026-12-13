// 0.1.31 regression, from the review of the first 0.1.31 build: a store error is not a missing delivery. A look that
// cannot reach the delivery store is asked again within minutes, never waits like a missing file, and never holds back
// the automatic change request: it comes at the same pass as before 0.1.31. A request, one outside worker, a hash-only
// delivery, nothing published; the store fails for a while at a look. Passes every 20 s with both clocks moved
// together, through the public API only; nobody opens the job as the person.
// DECISIONS_OUT=<file> appends every status change with its time, to compare with the 0.1.30 source.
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

async function hashOnly(w: World, reviewWindowSecs: number) {
  const { wallet, sandbox } = w;
  const { approval } = await wallet.quotePost({ request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 }, reviewWindowSecs });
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
  const proof = createHash("sha256").update(new TextEncoder().encode("The moon leans close to hear the sea")).digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  return { jobId: posted.id, at: w.clock.now };
}

/** A world whose delivery store fails while `failing.on` is set: every fetch ends as unreachable (a network error), and is counted. */
async function storeThatFails() {
  const failing = { on: false, asked: 0 };
  world = await startWorld({ services: services => new Proxy(services, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key !== "fetchResult" || typeof value !== "function") return value;
    return (input: { onMiss?: (why: string) => void }, ...rest: unknown[]) => {
      if (!failing.on) return (value as (...a: unknown[]) => unknown).call(target, input, ...rest);
      failing.asked += 1;
      input.onMiss?.("unreachable");
      return Promise.resolve(null);
    };
  } }) });
  world.clock.now = Number(await world.sandbox.chain.clusterTime()) * 1000;
  return { w: world, failing };
}

/** Every status change of the job, with the seconds since its delivery: the money decision and when. */
function decisions(w: World, scenario: string, job: { jobId: string; at: number }) {
  const lines: string[] = [];
  let last: string | undefined;
  return {
    async check() {
      const status = (await w.wallet.listJobs({ role: "buying" }, true)).find(row => row.id === job.jobId)?.status;
      if (status === undefined || status === last) return;
      last = status;
      lines.push(`DECISION ${scenario} job ${Math.round((w.clock.now - job.at) / 1000)}s ${status}`);
    },
    get status() { return last; },
    write(...more: string[]) {
      lines.push(...more);
      console.log(lines.join("\n"));
      if (process.env.DECISIONS_OUT) appendFileSync(process.env.DECISIONS_OUT, lines.join("\n") + "\n");
    },
  };
}

/** Passes every 20 s up to `untilSecs` after the delivery, both clocks moved together; the status read after each. */
async function passesUntil(w: World, job: { at: number }, untilSecs: number, log: ReturnType<typeof decisions>) {
  while (w.clock.now - job.at < untilSecs * 1000) {
    await w.wallet.tick();
    await log.check();
    w.clock.now += 20_000;
    w.sandbox.advanceClock(20);
  }
}

// The 3 h review, turn-down off: the store is down from 30 minutes to 125 minutes after the delivery, through the
// opening of the change-request window (2 hours before the end). Changes are asked at the first pass after it is
// back, as before; the first 0.1.31 build waited an hour after each failed look and its next look came after the end.
it("3 h review, turn-down off: a store outage through the window's opening does not lose the change request", async () => {
  const { w, failing } = await storeThatFails();
  w.wallet.turnDownUnreadableSetting(false, true);
  const job = await hashOnly(w, 3 * 3600);
  const log = decisions(w, "unreachable-3h", job);
  await passesUntil(w, job, 30 * 60, log);
  failing.on = true;
  await passesUntil(w, job, 125 * 60, log);
  failing.on = false;
  await passesUntil(w, job, 125 * 60 + 40, log);
  const atItsTime = log.status;
  await passesUntil(w, job, 3 * 3600 - 600, log);
  log.write();
  expect(atItsTime).toBe("changes_requested");
}, 600_000);

// The 2 h review, default settings: the store fails for 2 minutes just before the change request is due (10 minutes
// after the delivery was first seen). Changes are asked at that same pass, not at a later look.
it("2 h review, default settings: a store error just before the change request does not delay it", async () => {
  const { w, failing } = await storeThatFails();
  const job = await hashOnly(w, 2 * 3600);
  const log = decisions(w, "unreachable-2h", job);
  await passesUntil(w, job, 400, log);
  failing.on = true;
  await passesUntil(w, job, 520, log);
  failing.on = false;
  await passesUntil(w, job, 640, log);
  const atItsTime = log.status;
  await passesUntil(w, job, 30 * 60, log);
  log.write();
  expect(atItsTime).toBe("changes_requested");
}, 600_000);

// The 24 h review, turn-down off: the store does not answer for 23 hours. It is asked less and less, once a day after about
// 4 hours. From 10 minutes before the change-request window every pass asks again, so the first pass after it is back sees
// that nothing was published. Changes are asked when the 10 minutes of settle time from there are over, as before.
it("24 h review, turn-down off: a host that never answers is asked less and less, and does not delay the change request", async () => {
  const { w, failing } = await storeThatFails();
  w.wallet.turnDownUnreadableSetting(false, true);
  failing.on = true;
  const job = await hashOnly(w, 24 * 3600);
  const log = decisions(w, "unreachable-24h", job);
  await passesUntil(w, job, (22 * 60 - 11) * 60, log);
  const asked = failing.asked;
  await passesUntil(w, job, 23 * 3600, log);
  failing.on = false;
  await passesUntil(w, job, 23 * 3600 + 640, log);
  log.write(`RESULT unreachable-24h the store was asked ${asked} times in the first 21 h 49 min`);
  expect(log.status).toBe("changes_requested");
  // 22 looks in about 4 hours, the next one a day later.
  expect(asked).toBeLessThanOrEqual(22);
}, 600_000);
