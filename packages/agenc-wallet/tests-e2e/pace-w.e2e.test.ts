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
async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 5_000) {
    await vi.advanceTimersByTimeAsync(Math.min(5_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, 3));
  }
}

async function counted(setup: (w: World) => Promise<unknown>, run: (w: World, calls: () => number) => Promise<void>, polls?: (p: PollPolicy) => void, startEvery?: number, services?: (s: MarketServices) => MarketServices) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  world = await startWorld({ config: { now: () => Date.now(), log: line => { if (process.env.PACE_LOG) console.log(line); } }, chain: chain => chainThrough(chain, () => connection.base), ...(services && { services }) });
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
  const near = await tenMinutes(900);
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

/** Calls in 10 minutes for one job, nobody looking (or looking), after `before` moved it to its state. */
async function quietCalls(setup: (w: World) => Promise<string>, opts: { looking?: boolean; skip?: (w: World, id: string) => Promise<void> } = {}, startEvery?: number) {
  let calls = 0;
  let jobId = "";
  await counted(async w => { jobId = await setup(w); }, async (w, count) => {
    w.wallet.setPolls({ looking: opts.looking ?? false });
    await opts.skip?.(w, jobId);
    await advance(5_000);
    const first = count();
    await advance(10 * 60_000);
    calls = count() - first;
  }, undefined, startEvery);
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return { calls, jobId };
}

// Housekeeping passes every 10 hours: only the 5 s required-file check reads in these tests.
const FAST_ONLY = 36_000_000;
const attachedJob = async (w: World, windowSecs: number) => (await postedAndDelivered(w, windowSecs, true)).id;
const turnedDown = async (w: World) => {
  const id = await attachedJob(w, 900);
  await w.wallet.tick();
  await w.wallet.confirmReview(id, await w.wallet.draftReview(id, "reject", "Not what I asked for."), true);
  return id;
};
// Both clocks jump to 10 minutes before the end of the hold after a turn-down.
const nearHoldEnd = async (w: World, id: string) => {
  const view = await w.wallet.getJob(id, true);
  const jump = Math.floor((view.turnDown!.disputeEndsAt! - 600_000 - Date.now()) / 1000);
  w.sandbox.advanceClock(jump);
  vi.setSystemTime(Date.now() + jump * 1000);
  await advance(5_000);
};
const pastDeadline = async (w: World) => { w.sandbox.advanceClock(11 * 60); await advance(11 * 60_000); };

it("a job turned down and on hold is not checked every 5 s", async () => {
  const idle = await quietCalls(turnedDown, { skip: nearHoldEnd }, FAST_ONLY);
  const looking = await quietCalls(turnedDown, { looking: true, skip: nearHoldEnd }, FAST_ONLY);
  // 10 minutes, idle pace 5 min: a pass or two. Looking, every 60 s: at most one read per pass. The old 5 s loop is 120 reads.
  expect(idle.calls).toBeLessThanOrEqual(20);
  expect(looking.calls).toBeLessThanOrEqual(100);
}, 240_000);

it("a job past its review deadline is not checked every 5 s", async () => {
  const idle = await quietCalls(w => attachedJob(w, 600), { skip: pastDeadline }, FAST_ONLY);
  const looking = await quietCalls(w => attachedJob(w, 600), { looking: true, skip: pastDeadline }, FAST_ONLY);
  expect(idle.calls).toBeLessThanOrEqual(20);
  expect(looking.calls).toBeLessThanOrEqual(100);
}, 240_000);

it("a job with changes asked and no new delivery is not checked every 5 s", async () => {
  const asked = async (w: World) => {
    const id = await attachedJob(w, 600);
    await w.wallet.tick();
    await w.wallet.confirmReview(id, await w.wallet.draftReview(id, "change", "Please add a line."), true);
    return id;
  };
  const idle = await quietCalls(asked, {}, FAST_ONLY);
  expect(idle.calls).toBeLessThanOrEqual(20);
}, 240_000);

it("a review ending in 10 minutes keeps its 5 s check (call count)", async () => {
  const near = await quietCalls(w => attachedJob(w, 900), {}, FAST_ONLY);
  expect(near.calls).toBeGreaterThan(60);
}, 240_000);

it("a hash-only delivery gets its first readability look and warning from the fast check alone", async () => {
  const events: WalletEvent[] = [];
  let jobId = "";
  let deliver: () => Promise<unknown> = async () => {};
  await counted(async w => {
    const job = await postedAndDelivered(w, 24 * 3600, true, true, false);
    jobId = job.id; deliver = job.deliver;
  }, async w => {
    w.wallet.on(event => { events.push(event); });
    await w.wallet.getJob(jobId, true);
    await deliver();
    w.sandbox.advanceClock(1);
    let state: string | undefined;
    // No housekeeping pass runs in this time (the interval is 10 hours): only the fast check can have looked.
    for (let s = 0; s < 420 && state === undefined; s += 5) {
      await advance(5_000);
      state = (await w.wallet.getJob(jobId, true)).deliveryRead?.state;
    }
    expect(state).toBe("unreadable");
    await advance(2_000);
    expect(events.some(event => event.type === "activity")).toBe(true);
    expect(events.some(event => event.type === "job" && event.jobId === jobId)).toBe(true);
  }, p => p.set({ looking: false }), 36_000_000);
}, 120_000);

it("when someone starts looking, a wait set at the idle pace is over", async () => {
  let jobId = "";
  let calls = -1;
  await counted(async w => { jobId = await attachedJob(w, 24 * 3600); }, async (w, count) => {
    w.wallet.setPolls({ looking: false });
    await advance(5 * 60_000);
    const before = count();
    w.wallet.setPolls({ looking: true });
    await advance(10_000);
    calls = count() - before;
  }, p => p.set({ looking: false, historySeconds: 3600 }), 36_000_000);
  expect(calls).toBeGreaterThan(0);
}, 120_000);

// A delivery waiting for review with 2 hours or 10 minutes left, nobody looking, the server asking for the 20 s tick.
// The 20 s passes show as call counts: the idle pace (300 s) is a pass or two in 10 minutes and a quiet one makes no
// call (readable: 0 now, 61 before; unreadable: 121; no record: 60, fewer calls per pass because nothing is probed).
async function readableIdle(kind: "readable" | "unreadable" | "norecord", windowSecs: number) {
  let calls = 0;
  let jobId = "";
  let record: { state?: string } | undefined;
  await counted(async w => {
    jobId = kind === "unreadable" ? (await unreadableDelivery(w, windowSecs)).id : (await postedAndDelivered(w, windowSecs, true)).id;
  }, async (w, count) => {
    w.wallet.setPolls({ looking: false });
    const first = count();
    await advance(10 * 60_000);
    calls = count() - first;
    record = (await w.wallet.getJob(jobId, true)).deliveryRead;
  }, p => p.set({ looking: false, walletTickSeconds: 20, historySeconds: 3600 }), undefined,
  kind === "norecord" ? s => { const { probeDelivery: _p, ...rest } = s; return rest; } : undefined);
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return { calls, record };
}

it("a delivery read once, 2 hours before its end and nobody looking, runs idle passes only", async () => {
  const run = await readableIdle("readable", 2 * 3600);
  expect(run.record?.state).toBe("readable");
  expect(run.calls).toBeLessThanOrEqual(5);
}, 240_000);

it("the same readable delivery 10 minutes before its end is busy", async () => {
  const run = await readableIdle("readable", 11 * 60);
  expect(run.record?.state).toBe("readable");
  expect(run.calls).toBeGreaterThan(150);
}, 240_000);

it("a delivery that cannot be read, 2 hours before its end, stays busy", async () => {
  const run = await readableIdle("unreadable", 2 * 3600);
  expect(run.record?.state).toBe("unreadable");
  expect(run.calls).toBeGreaterThan(100);
}, 240_000);

it("a delivery with no readability record yet, 2 hours before its end, stays busy", async () => {
  const run = await readableIdle("norecord", 2 * 3600);
  expect(run.record).toBeUndefined();
  expect(run.calls).toBeGreaterThan(50);
}, 240_000);
