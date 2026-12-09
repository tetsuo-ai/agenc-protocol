// 0.1.29 pace: the wallet's background reads follow the server's pace. Fake timers; calls are counted through the
// stand-in connection. A review deadline within 15 minutes keeps the 5 s check and its protection exactly.
import { createHash } from "node:crypto";
import type { Address } from "@solana/kit";
import { findTaskJobSpecPda, getTaskJobSpecDecoder, findAgentPda, findClaimPda, facade, values } from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it, vi } from "vitest";
import { readProtocolConfig } from "../src/market.js";
import { PollPolicy } from "../src/poll-policy.js";
import { RpcCallLog } from "../src/rpc-limit.js";
import type { WalletEvent } from "../src/index.js";
import { startWorld, type World } from "./harness.js";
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
async function postedAndDelivered(w: World, reviewWindowSecs: number, attached = false, later = false) {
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
  await uploadResult({ uploaderUrl: uploader.url, body: Buffer.from(note), fetchImpl: uploader.fetch! });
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
async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 5_000) {
    await vi.advanceTimersByTimeAsync(Math.min(5_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, 3));
  }
}

async function counted(setup: (w: World) => Promise<unknown>, run: (w: World, calls: () => number) => Promise<void>, polls?: (p: PollPolicy) => void) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  world = await startWorld({ config: { now: () => Date.now() }, chain: chain => chainThrough(chain, () => connection.base) });
  await setup(world);
  await world.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const policy = new PollPolicy(() => Date.now());
  polls?.(policy);
  world.wallet = await world.reopen({ polls: policy });
  world.wallet.start();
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
  await counted(async w => { await postedAndDelivered(w, reviewWindowSecs); }, async (w, count) => {
    w.sandbox.advanceClock(5);
    await advance(10 * 60_000);
    calls = count();
  }, polls);
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return calls;
};

it("a review ending in 10 minutes is still checked every 5 s and protected in time", async () => {
  let status = "";
  let notice: string | undefined;
  let secondsToProtect = -1;
  let jobId = "";
  await counted(async w => { jobId = (await postedAndDelivered(w, 600)).id; }, async w => {
    // Not looking at all: the nearness of the deadline alone keeps the fast check.
    w.wallet.setPolls({ looking: false, visible: false, backgroundPolling: false });
    w.sandbox.advanceClock(20);
    for (let s = 5; s <= 30 && status !== "changes_requested"; s += 5) {
      await advance(5_000);
      const job = await w.wallet.getJob(jobId, true);
      status = job.status;
      notice = job.requiredFileNotice;
      if (status === "changes_requested") secondsToProtect = s;
    }
  });
  expect(status).toBe("changes_requested");
  expect(notice).toBe("Asked for changes: welcome.txt is missing.");
  expect(secondsToProtect).toBeLessThanOrEqual(15);
}, 120_000);

it("a short review time still gets its delivery seen early, whatever the pace", async () => {
  // 20 minutes of review time and nobody looking: a delivery is first seen within a sixth of it, not at the 5 minute idle pace.
  let jobId = "";
  let deliver: () => Promise<unknown> = async () => {};
  let status = "";
  await counted(async w => {
    const job = await postedAndDelivered(w, 1200, false, true);
    jobId = job.id; deliver = job.deliver;
  }, async w => {
    await w.wallet.getJob(jobId, true);
    await deliver();
    w.sandbox.advanceClock(1);
    for (let s = 0; s < 240 && status !== "changes_requested"; s += 5) {
      await advance(5_000);
      w.sandbox.advanceClock(5);
      status = (await w.wallet.getJob(jobId, false)).status;
    }
  }, p => p.set({ looking: false, visible: false, backgroundPolling: false, historySeconds: 3600 }));
  expect(status).toBe("changes_requested");
}, 120_000);

it("far from a deadline the check follows the server's pace; near one it keeps 5 s", async () => {
  const near = await tenMinutes(600);
  const far = await tenMinutes(4 * 3600);
  const farQuiet = await tenMinutes(4 * 3600, p => p.set({ looking: false }));
  expect(near).toBeGreaterThan(far * 3);
  expect(farQuiet).toBeLessThan(far);
}, 240_000);

it("a buying job that waits for a review for hours does not keep the busy tick", async () => {
  const waiting = async (tick: number) => {
    let calls = 0;
    await counted(async w => {
      const { wallet } = w;
      const { approval } = await wallet.quotePost({ request: "Write a haiku.", reward: { usdCents: 40 } });
      await wallet.decideApproval(approval!.id, true);
    }, async (_w, count) => { await advance(20 * 60_000); calls = count(); }, p => p.set({ walletTickSeconds: tick }));
    await world?.wallet.close();
    world = undefined;
    vi.useRealTimers();
    return calls;
  };
  const fast = await waiting(20);
  const slow = await waiting(300);
  // At 20 s the busy pace would be 60 passes in 20 minutes; the idle pace (300 s) is 4, whatever the busy pace is.
  expect(fast).toBe(slow);
}, 240_000);

it("job and activity events come only when the readability state or the warning changes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  world = await startWorld({ config: { now: () => Date.now() } });
  const { wallet, sandbox } = world;
  const job = await unreadableDelivery(world, 6 * 3600);
  await wallet.tick();
  const events: WalletEvent[] = [];
  wallet.on(event => { events.push(event); });
  expect((await wallet.getJob(job.id, true)).deliveryRead?.state).toBe("unreadable");
  // More looks, same answer: nothing new is said about this job's readability.
  for (let i = 0; i < 4; i++) {
    sandbox.advanceClock(11 * 60);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    events.length = 0;
    await wallet.tick();
    expect(events.filter(e => e.type === "activity")).toEqual([]);
    expect(events.filter(e => e.type === "job" && e.jobId === job.id)).toEqual([]);
  }
}, 120_000);

it("overview events: at most one per 2 s, a trailing one follows", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  world = await startWorld({ config: { now: () => Date.now() } });
  const { wallet } = world;
  const overviews: number[] = [];
  wallet.on(event => { if (event.type === "overview") overviews.push(Date.now()); });
  await vi.advanceTimersByTimeAsync(5_000);
  overviews.length = 0;
  for (let i = 0; i < 6; i++) { wallet.turnDownUnreadableSetting(i % 2 === 0); await vi.advanceTimersByTimeAsync(100); }
  expect(overviews).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2_100);
  expect(overviews).toHaveLength(2);
  expect(overviews[1]! - overviews[0]!).toBeGreaterThanOrEqual(2_000);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(overviews).toHaveLength(2);
  wallet.turnDownUnreadableSetting(true);
  expect(overviews).toHaveLength(3);
}, 60_000);

it("every 10 minutes the wallet logs how many calls went out, by method, with units and no addresses", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const log: string[] = [];
  const calls = new RpcCallLog();
  world = await startWorld({
    config: { now: () => Date.now(), log: line => log.push(line) },
    chain: chain => new Proxy(chain, { get: (target, key) => key === "rpcCalls" ? calls : Reflect.get(target, key, target) }),
  });
  world.wallet.start();
  for (const method of ["getAccountInfo", "getAccountInfo", "getMultipleAccounts", "getProgramAccounts"]) calls.note(method);
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(log.filter(line => line.startsWith("rpc in the last"))).toEqual([]);
  await vi.advanceTimersByTimeAsync(61_000);
  expect(log.filter(line => line.startsWith("rpc in the last"))).toEqual([
    "rpc in the last 10 min: 4 calls (getAccountInfo 2, getMultipleAccounts 1, getProgramAccounts 1), units 8",
  ]);
}, 60_000);

it("the call summary counts a program scan as 5 units and starts again after each line", () => {
  const calls = new RpcCallLog();
  expect(calls.take(10)).toBe("rpc in the last 10 min: 0 calls (none), units 0");
  calls.note("getProgramAccounts");
  calls.note("getBalance");
  expect(calls.take(10)).toBe("rpc in the last 10 min: 2 calls (getProgramAccounts 1, getBalance 1), units 6");
  expect(calls.take(10)).toBe("rpc in the last 10 min: 0 calls (none), units 0");
});
