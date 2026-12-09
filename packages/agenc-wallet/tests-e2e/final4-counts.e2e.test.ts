// 0.1.29 pace: the wallet's background reads follow the server's pace. Fake timers; calls are counted through the
// stand-in connection. A review deadline within 15 minutes keeps the 5 s check and its protection exactly.
import { createHash } from "node:crypto";
import type { Address } from "@solana/kit";
import { findTaskJobSpecPda, getTaskJobSpecDecoder, findAgentPda, findClaimPda, facade, values } from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it, vi } from "vitest";
import { readProtocolConfig } from "../src/market.js";
import type { MarketServices } from "../src/services.js";
import { PollPolicy } from "../src/poll-policy.js";
import { RpcCallLog } from "../src/rpc-limit.js";
import type { WalletEvent } from "../src/index.js";
import { confirmDecision, REVIEW_ALLOWANCE, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection } from "./rpc-standin.js";

const realTimeout = setTimeout;
const outputs = { requiredFiles: ["welcome.txt"], allowTextOnly: false };

let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

/** A job with a required file, taken by an outside worker whose delivery lacks it (or has it). */
async function postedAndDelivered(w: World, reviewWindowSecs: number, attached = false, later = false, publishNote = true) {
  const { wallet, sandbox } = w;
  const { approval } = await wallet.quotePost({ request: "Send a welcome note as welcome.txt.", reward: { usdCents: 50 }, reviewWindowSecs, outputs });
  const job = await wallet.decideApproval(approval!.id, true);
  const task = job.task as Address;
  const [pointer] = await findTaskJobSpecPda({ task });
  const hash = Uint8Array.from(getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!).jobSpecHash);
  const authority = await sandbox.market.fundedSigner();
  const client = sandbox.chain.clientFor(authority);
  const agentId = values.randomId32();
  await client.registerAgent({ authority, agentId, capabilities: 1n, endpoint: "https://pace.invalid", metadataUri: null, stakeAmount: 10000000n });
  const [worker] = await findAgentPda({ agentId });
  await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: hash });
  const [claim] = await findClaimPda({ task, bidder: worker });
  const body = Buffer.from("Welcome aboard!");
  const uploader = sandbox.services.resultUploader(sandbox.market.moderator.signer)!;
  await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
  const fileHash = createHash("sha256").update(body).digest();
  const note = attached ? `Here it is.\n\n---\nFiles with this delivery:\n1. welcome.txt (text/plain, ${body.length} bytes)\n   agenc://artifact/sha256/${fileHash.toString("hex")}\n` : "Welcome aboard!";
  const proof = createHash("sha256").update(note).digest();
  if (publishNote) await uploadResult({ uploaderUrl: uploader.url, body: Buffer.from(note), fetchImpl: uploader.fetch! });
  const submit = () => client.submitTaskResult({ task, worker, claim, authority, proofHash: proof, resultData: new Uint8Array(64).fill(1) });
  if (!later) await submit();
  return Object.assign(job, { deliver: submit });
}

/** A request taken by an outside worker that records only its delivery's fingerprint (never published): unreadable. */
async function unreadableDelivery(w: World, reviewWindowSecs: number) {
  const { wallet, sandbox } = w;
  const { approval } = await wallet.quotePost({ request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 }, reviewWindowSecs });
  const posted = await wallet.decideApproval(approval!.id, true);
  const task = posted.task as Address;
  const worker = await sandbox.market.fundedSigner();
  const agentId = new Uint8Array(32).fill(79);
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  const client = sandbox.chain.clientFor(worker);
  await client.send([await facade.registerAgent({ authority: worker, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [workerAgent] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.send([await facade.claimTaskWithJobSpec({ task, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  const proof = createHash("sha256").update("The moon leans close to hear the sea").digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  sandbox.advanceClock(60);
  await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  return posted;
}

/** Fake time moves in 5 s steps, with a real beat after each so the wallet's promises settle. */
let beatMs = 3;
async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 5_000) {
    await vi.advanceTimersByTimeAsync(Math.min(5_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, beatMs));
  }
}

let lastConnection: ReturnType<typeof refusingConnection> | undefined;
let extraWorld: NonNullable<Parameters<typeof startWorld>[0]>["earn"] | undefined;
async function counted(setup: (w: World) => Promise<unknown>, run: (w: World, calls: () => number) => Promise<void>, polls?: (p: PollPolicy) => void, startEvery?: number, services?: (s: MarketServices) => MarketServices) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  lastConnection = connection;
  world = await startWorld({ config: { now: () => Date.now(), log: line => { if (process.env.PACE_LOG) console.log(line); } }, chain: chain => chainThrough(chain, () => connection.base), ...(services && { services }), ...(extraWorld && { earn: extraWorld as never }) });
  await setup(world);
  await world.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const policy = new PollPolicy(() => Date.now());
  polls?.(policy);
  world.wallet = await world.reopen({ polls: policy });
  world.wallet.start(startEvery);
  await advance(60_000);
  // The start-up reads finish in real time: wait until the connection has been quiet for a moment.
  for (let seen = -1; seen !== connection.calls.length;) {
    seen = connection.calls.length;
    await new Promise<void>(resolve => realTimeout(resolve, 150));
  }
  connection.calls.length = 0;
  await run(world, () => connection.calls.length);
}

const tenMinutes = async (reviewWindowSecs: number, polls?: (p: PollPolicy) => void) => {
  let calls = 0;
  await counted(async w => { await postedAndDelivered(w, reviewWindowSecs, true); }, async (w, count) => {
    w.sandbox.advanceClock(5);
    await advance(10 * 60_000);
    calls = count();
  }, polls);
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return calls;
};

// Round 1 final4: RPC counts at the stand-in connection for three release cases, 10 minutes each. They print the
// counts and assert nothing; the same file runs on d7f62660 (before) and on the combined code (after).
const FAST_ONLY = 36_000_000;
async function advanceBoth(w: World, ms: number) {
  for (let left = ms; left > 0; left -= 1_000) {
    w.sandbox.advanceClock(1);
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, 3));
  }
}
const report = (name: string, calls: number) => console.log(`FINAL4-COUNT ${name}: ${calls} calls in 10 min`);

for (const looking of [true, false]) {
  it(`count: ${looking ? "Market on screen, panel set every 25 s" : "Market closed"}, a readable delivery under review, nothing due, 10 min`, async () => {
    await counted(async w => { await postedAndDelivered(w, 4 * 3600, true); }, async (w, count) => {
      w.wallet.setPolls(looking ? { looking: true } : { looking: false, visible: false, backgroundPolling: false });
      for (let i = 0; i < 24; i++) {
        await advanceBoth(w, 25_000);
        if (looking) await Promise.all([w.wallet.overview({}), w.wallet.listJobs({ role: "buying" }, true), w.wallet.listJobs({ role: "working" }, true), w.wallet.listActivity(30)]);
      }
      report(looking ? "a" : "b", count());
    }, undefined, FAST_ONLY);
  }, 600_000);
}

it("count: one unreadable delivery in its watch time, Market closed, 10 min", async () => {
  await counted(async w => { await unreadableDelivery(w, 3.5 * 3600); }, async (w, count) => {
    w.wallet.setPolls({ looking: false, visible: false, backgroundPolling: false });
    await advanceBoth(w, 10 * 60_000);
    report("c", count());
  }, p => p.set({ looking: false, walletTickSeconds: 20 }));
}, 600_000);

// Round 2 case (d): three turned-down buying jobs on hold (two hires, one posted job with an agreed file), nothing
// due, Market closed, 10 minutes.
it("count: three turned-down buying jobs (one with agreed files), nothing due, Market closed, 10 min", async () => {
  await counted(async w => {
    const { wallet, sandbox, listing } = w;
    const agent = await wallet.createAgent("My assistant");
    await wallet.setPolicy(agent.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });
    await wallet.fundAgent(agent.id, { usdCents: 900 });
    for (let i = 0; i < 2; i++) {
      const { job } = await wallet.hire({ agentId: agent.id, listing, request: `A haiku ${i}.` });
      await sandbox.workOnce();
      await wallet.getJob(job.id, true);
      await confirmDecision(wallet, job.id, "reject");
    }
    const posted = await postedAndDelivered(w, 4 * 3600, true);
    await wallet.getJob(posted.id, true);
    await confirmDecision(wallet, posted.id, "reject");
  }, async (w, count) => {
    w.wallet.setPolls({ looking: false, visible: false, backgroundPolling: true });
    await advanceBoth(w, 10 * 60_000);
    report("d", count());
  }, p => p.set({ looking: false, walletTickSeconds: 300 }));
}, 600_000);
