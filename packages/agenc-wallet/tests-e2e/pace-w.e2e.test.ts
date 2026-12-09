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

it("a delivery that cannot be read, 2 hours before its end, is not busy: only what is due runs", async () => {
  const run = await readableIdle("unreadable", 2 * 3600);
  expect(run.record?.state).toBe("unreadable");
  // The looks and the change request are due moments; the 20 s loop is gone (121 calls before).
  expect(run.calls).toBeLessThanOrEqual(30);
}, 240_000);

it("a delivery with no readability record yet, 2 hours before its end, is not busy either", async () => {
  const run = await readableIdle("norecord", 2 * 3600);
  expect(run.record).toBeUndefined();
  expect(run.calls).toBeLessThanOrEqual(15);
}, 240_000);

// ---- a pass runs when a job has something due, not on a 20 s loop (busy-due)
// Both clocks move together: the fake wallet clock and the chain's.
async function advanceBoth(w: World, ms: number) {
  // 1 s steps: the wallet gives a review read 3 s of fake time, and a 5 s step would end it before the read answers.
  for (let left = ms; left > 0; left -= 1_000) {
    w.sandbox.advanceClock(1);
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, 3));
  }
}

/**
 * Calls from the delivery until the wallet has acted on the job (turn-down or change request) or `limitMs` passes.
 * The test's own look at the job is not counted. `act` runs once after the first minute.
 */
async function untilDecision(reviewSecs: number, limitMs: number, kind: "unreadable" | "attached" = "unreadable") {
  let calls = 0;
  let at = -1;
  let seen: unknown;
  // A longer real beat per step: the review read gives up after 3 s of fake time, and a busy PC must not make it.
  beatMs = 100;
  await counted(async w => {
    const job = kind === "unreadable" ? await unreadableDelivery(w, reviewSecs) : await postedAndDelivered(w, reviewSecs, false, false, false);
    seen = job.id;
  }, async (w, count) => {
    const jobId = seen as string;
    w.wallet.setPolls({ looking: false });
    const first = count();
    let own = 0;
    for (let t = 0; t < limitMs && at < 0; t += 30_000) {
      await advanceBoth(w, 30_000);
      const before = count();
      const view = await w.wallet.getJob(jobId, true);
      own += count() - before;
      seen = { status: view.status, turnDown: !!view.turnDown, changes: view.status === "changes_requested" };
      if (view.turnDown || view.status === "changes_requested") at = t + 30_000;
    }
    calls = count() - first - own;
  }, p => p.set({ looking: false, walletTickSeconds: 20 }));
  beatMs = 3;
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return { calls, at, seen };
}

// Old source (d7f62660), same runs: (a) 841 calls to the turn-down at 69 min, (b) the change request at 10 min after
// 121 calls (new: 37 calls, 10.5 min), (e) every 20 s pass reads all six jobs. New source: 73 calls, the same moments, one job read.
it("an unreadable delivery with 3.5 hours of review, nobody looking: about one call a minute, turned down at the same moment", async () => {
  const run = await untilDecision(3.5 * 3600, 4 * 3600_000);
  expect(run.seen).toMatchObject({ turnDown: true });
  // The third look (70 min after the first) opens the gate; the test looks every 30 s (the old source: 4140000).
  expect(run.at).toBeLessThanOrEqual(4_140_000 + 30_000);
  expect(run.at).toBeGreaterThanOrEqual(3_600_000);
  // About 2 calls a minute at most over the 69 minutes (the old source: 841).
  expect(run.calls).toBeLessThanOrEqual(2 * 70);
}, 900_000);

it("an unreadable delivery with 1.5 hours of review: the change request still goes out on time", async () => {
  const run = await untilDecision(1.5 * 3600, 40 * 60_000);
  expect(run.seen).toMatchObject({ changes: true });
  // Settle time 10 minutes after it was first seen (the old source: 10 min), then one wake (20 s) and the test's 30 s step.
  expect(run.at).toBeLessThanOrEqual(10 * 60_000 + 60_000);
  expect(run.calls).toBeLessThanOrEqual(2 * 12 + 20);
}, 900_000);

/** Posts `extra` more jobs nobody has taken, then the delivery that cannot be read; calls in the 3 minutes around the 10 minute look. */
async function sixJobs(extra: number) {
  let calls = 0;
  let jobId = "";
  let looked = 0;
  await counted(async w => {
    for (let i = 0; i < extra; i += 1) {
      const { approval } = await w.wallet.quotePost({ request: `Write a note number ${i}.`, reward: { usdCents: 45 }, reviewWindowSecs: 24 * 3600 });
      await w.wallet.decideApproval(approval!.id, true);
    }
    jobId = (await unreadableDelivery(w, 3.5 * 3600)).id;
  }, async (w, count) => {
    w.wallet.setPolls({ looking: false });
    // The first look is in the start-up pass; the second is due 10 minutes after it. No idle pass runs in this time.
    await advanceBoth(w, 8 * 60_000);
    const first = (await w.wallet.getJob(jobId, true)).deliveryRead?.checkedAt ?? 0;
    const before = count();
    await advanceBoth(w, 3 * 60_000);
    calls = count() - before;
    looked = ((await w.wallet.getJob(jobId, true)).deliveryRead?.checkedAt ?? 0) - first;
  }, p => p.set({ looking: false, walletTickSeconds: 20, historySeconds: 36_000 }));
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return { calls, looked };
}

it("six open jobs and one due: the due pass reads only that job", async () => {
  const one = await sixJobs(0);
  const six = await sixJobs(5);
  // The second look (10 minutes after the first) happened in both runs.
  expect(one.looked).toBeGreaterThan(0);
  expect(six.looked).toBeGreaterThan(0);
  // The pass for the due job costs the same with five more jobs open; the 20 s passes of the old source read all six.
  expect(six.calls).toBeLessThanOrEqual(one.calls + 3);
  expect(six.calls).toBeLessThanOrEqual(15);
}, 900_000);

// The release case: one delivery that cannot be read, in its watch time, and three cards waiting for the person.
// Nobody looks; the server asks for the 20 s tick; the app asks for the cards every 20 s. 10 minutes after the start-up.
// Old source (d7f62660): 511 calls in the 10 minutes. New source: 16.
it("one unreadable delivery in its watch time and three pending cards, nobody looking: a few calls a minute", async () => {
  const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };
  extraWorld = { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 3_600_000 };
  let calls = 0;
  let cards = 0;
  let tasks: string[] = [];
  let agent = "";
  try {
    await counted(async w => {
      const { wallet, sandbox } = w;
      const { id } = await wallet.createAgent("Worker");
      wallet.chooseWork(id, true);
      const jobs = [];
      for (let i = 0; i < 3; i++) jobs.push(await sandbox.postOpenJob({ title: `Job ${i}`, instructions: "Write one line.", rewardLamports: 50n * 10_000_000n, deadlineSeconds: 7200 }));
      await wallet.fundAgent(id, { usdCents: 2000 });
      await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
      const { setEarnWithApproval, eventually } = await import("./harness.js");
      await setEarnWithApproval(wallet, id, true);
      await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 3);
      tasks = jobs.map(j => j.task); agent = id;
      await unreadableDelivery(w, 3.5 * 3600);
    }, async (w, count) => {
      // The cards live in memory: made after the wallet was reopened.
      for (const t of tasks) await w.wallet.quoteWork(agent, t, "claim");
      w.wallet.setPolls({ looking: false });
      const first = count();
      for (let i = 0; i < 30; i += 1) { await advanceBoth(w, 20_000); await w.wallet.readPendingWork(); }
      calls = count() - first;
      cards = w.wallet.pendingWork().length;
    }, p => p.set({ looking: false, walletTickSeconds: 20 }));
  } finally { extraWorld = undefined; }
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  (await import("node:fs")).appendFileSync("/tmp/combo.txt", `calls=${calls} cards=${cards}\n`);
  expect(cards).toBe(3);
  expect(calls).toBeLessThanOrEqual(2 * 10 + 20);
}, 600_000);

// 0.1.29 mktvis: Market on screen (looking) must not read a job nobody delivered to at the busy pace.
const undelivered = async (w: World) => (await postedAndDelivered(w, 4 * 3600, true, true)).id;

it("a job nobody delivered to is checked at the idle pace while Market is on screen", async () => {
  const away = await quietCalls(undelivered, { looking: false }, FAST_ONLY);
  const looking = await quietCalls(undelivered, { looking: true }, FAST_ONLY);
  if (process.env.PACE_LOG) console.log(`undelivered, 10 min: away ${away.calls} looking ${looking.calls}`);
  expect(looking.calls).toBeLessThanOrEqual(away.calls + 2);
  // The old looking pace was one check each 20 to 30 s: 20 or more reads in 10 minutes.
  expect(looking.calls).toBeLessThanOrEqual(10);
}, 240_000);

it("a private-free job with no required file is never read by the required-file check", async () => {
  const calls = await quietCalls(async w => {
    const { approval } = await w.wallet.quotePost({ request: "Write a rhyming couplet.", reward: { usdCents: 45 }, reviewWindowSecs: 4 * 3600 });
    return (await w.wallet.decideApproval(approval!.id, true)).id;
  }, { looking: true }, FAST_ONLY);
  expect(calls.calls).toBe(0);
}, 240_000);

// 0.1.29 mktvis: what the Market panel's own reads cost the chain, at the server's 20 s pace, on a wallet with 3
// agents and 6 open buying jobs. The first read is fresh (a view just opened), the rest are the timer's.
it("the panel's own reads cost few chain calls a minute after the first", async () => {
  let first = 0;
  let steady = 0;
  await counted(async w => {
    await w.wallet.createAgent("A"); await w.wallet.createAgent("B"); await w.wallet.createAgent("C");
    for (let i = 0; i < 6; i++) {
      const { approval } = await w.wallet.quotePost({ request: `Write couplet number ${i}.`, reward: { usdCents: 45 }, reviewWindowSecs: 4 * 3600 });
      await w.wallet.decideApproval(approval!.id, true);
    }
  }, async (w, count) => {
    w.wallet.setPolls({ looking: true });
    const read = async (fresh: boolean) => {
      await Promise.all([w.wallet.overview(fresh ? { fresh: true } : {}), w.wallet.listJobs({ role: "buying" }, true),
        w.wallet.listJobs({ role: "working" }, true), w.wallet.listActivity(30)]);
    };
    await read(true);
    first = count();
    for (let i = 0; i < 15; i++) { await advance(20_000); await read(false); }
    steady = (count() - first) / 5;
  }, undefined, FAST_ONLY);
  if (process.env.PACE_LOG) console.log(`panel reads: first ${first} calls, then ${steady} a minute`);
  expect(steady).toBeLessThanOrEqual(10);
}, 240_000);


// ---- the money review of 495a9e63 (Fable): five findings, one test each. Each fails on 2bd69625.
/** Runs an unreadable delivery (`reviewSecs`) in 5 s steps; `at(minutes)` runs before each step. Returns the minute of the turn-down or change request, or -1. */
async function minuteOfDecision(reviewSecs: number, limitMin: number, opts: {
  at?: (minute: number, w: World, refuse: (on: boolean) => void) => void | Promise<void>;
  services?: (s: MarketServices) => MarketServices;
  polls?: (p: PollPolicy) => void;
}) {
  let found = -1;
  let jobId = "";
  // A long real beat per step: the review read gives up after 3 s of fake time, and a loaded PC must not make it.
  beatMs = 100;
  await counted(async w => { jobId = (await unreadableDelivery(w, reviewSecs)).id; }, async w => {
    w.wallet.setPolls({ looking: false });
    const refuse = (on: boolean) => { lastConnection!.refuseAll = on; };
    for (let m = 0; m < limitMin * 60 && found < 0; m += 20) {
      await opts.at?.(m / 60, w, refuse);
      await advanceBoth(w, 20_000);
      if (lastConnection!.refuseAll) continue;
      const view = await w.wallet.getJob(jobId, true);
      if (view.turnDown || view.status === "changes_requested") found = (m + 20) / 60;
    }
  }, p => { p.set({ looking: false, walletTickSeconds: 20, historySeconds: 3600 }); opts.polls?.(p); }, undefined, opts.services);
  beatMs = 3;
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return found;
}

it("finding 1: a due pass that fails (429) is tried again at the next wake, not at the next idle pass", async () => {
  // The look at 70 minutes opens the turn-down. The connection refuses everything from minute 69 to 72.
  const minute = await minuteOfDecision(3.5 * 3600, 90, { at: (m, _w, refuse) => { if (m >= 69 && m < 72) refuse(true); else refuse(false); } });
  expect(minute).toBeGreaterThan(0);
  expect(minute).toBeLessThanOrEqual(74);
}, 900_000);

it("finding 2: a full pass that falls due during a long pass for one job runs right after it", async () => {
  let looks = 0;
  const slow = (s: MarketServices): MarketServices => ({ ...s, probeDelivery: async function (this: unknown, ...args: Parameters<NonNullable<MarketServices["probeDelivery"]>>) {
    looks += 1;
    // The second look (the due pass at about 10 minutes) takes 150 s.
    if (looks === 2) await new Promise<void>(resolve => setTimeout(resolve, 150_000));
    return s.probeDelivery!.apply(this, args);
  } });
  let balanceReads = -1;
  await counted(async w => { await unreadableDelivery(w, 24 * 3600); }, async w => {
    w.wallet.setPolls({ looking: false });
    // 60 s warm-up, then the run: the first look was at the start, the second is due 10 minutes later; the idle full pass (360 s) falls due at 720 s, inside it.
    await advanceBoth(w, 670_000);
    const before = lastConnection!.calls.filter(c => c.method === "getBalances").length;
    await advanceBoth(w, 130_000);
    balanceReads = lastConnection!.calls.filter(c => c.method === "getBalances").length - before;
  }, p => p.set({ looking: false, walletTickSeconds: 20, historySeconds: 360 }), undefined, slow);
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  // A full pass reads the balances; with the pass dropped (2bd69625) the next one is 6 minutes later.
  expect(balanceReads).toBeGreaterThan(0);
}, 900_000);

it("finding 3: a clock that ran ahead and was set back does not make the turn-down edge pass unseen", async () => {
  // 5 h 20 min review: the edge (end - 3 h) is at minute 140. At minute 133 the clock jumps 10 minutes ahead (a pass runs on it),
  // at 134 it is set back. The edge at 140 must still act.
  const minute = await minuteOfDecision(5 * 3600 + 20 * 60, 200, { at: (m) => {
    if (Math.abs(m - 133) < 0.01) vi.setSystemTime(Date.now() + 600_000);
    if (Math.abs(m - 134) < 0.01) vi.setSystemTime(Date.now() - 600_000);
  } });
  expect(minute).toBeGreaterThan(0);
  expect(minute).toBeLessThanOrEqual(143);
}, 900_000);

it("finding 4: a 1.5 h review with no readability record gets its change request when the settle time ends", async () => {
  const minute = await minuteOfDecision(1.5 * 3600, 30, { services: s => { const { probeDelivery: _p, ...rest } = s; return rest; } });
  expect(minute).toBeGreaterThan(0);
  expect(minute).toBeLessThanOrEqual(11.5);
}, 900_000);

// 0.1.29 seven: a buying job with agreed outputs, delivered, then changes asked (back in progress, no review deadline).
// Nothing is waiting for review: the required-file check has nothing to protect. A new delivery is seen by the pass
// (first-sight rule) and by the events, not by a read of this job every 25 s while Market is on screen.
const changesAsked = async (w: World) => {
  const id = (await postedAndDelivered(w, 4 * 3600, true)).id;
  await w.wallet.tick();
  await w.wallet.confirmReview(id, await w.wallet.draftReview(id, "change", "Please add a line."), true);
  expect((await w.wallet.getJob(id, true)).status).not.toBe("delivered");
  return id;
};

it("a job with changes asked and no new delivery makes no reads of its own, Market on screen or closed", async () => {
  const looking = await quietCalls(changesAsked, { looking: true }, FAST_ONLY);
  const away = await quietCalls(changesAsked, { looking: false }, FAST_ONLY);
  if (process.env.PACE_LOG) console.log(`changes asked, 4 h review, 10 min: looking ${looking.calls} away ${away.calls}`);
  // Old checks: looking up to one read of the job each 25 s (about 20 in 10 minutes), closed one each idle pace.
  expect(looking.calls).toBe(0);
  expect(away.calls).toBe(0);
}, 240_000);

it("after changes asked, a resubmitted delivery is still seen and protected", async () => {
  let id = "";
  let redeliver: (() => Promise<unknown>) | undefined;
  await counted(async w => {
    const job = await postedAndDelivered(w, 900, true);
    id = job.id; redeliver = job.deliver;
    await w.wallet.tick();
    await w.wallet.confirmReview(id, await w.wallet.draftReview(id, "change", "Please add a line."), true);
  }, async w => {
    w.wallet.setPolls({ looking: true });
    await advance(60_000);
    expect((await w.wallet.getJob(id, true)).status).not.toBe("delivered");
    // A worker delivers again: the job is seen waiting for review again within the first-sight time (a sixth of 15 min).
    await redeliver!().catch(() => {});
    await advance(3 * 60_000);
    const view = await w.wallet.getJob(id, true);
    expect(["delivered", "in_review", "turned_down"]).toContain(view.status);
  }, undefined, FAST_ONLY);
}, 240_000);

it("the call summary names at most 8 most-read addresses, each with its count, and nothing else", () => {
  const calls = new RpcCallLog();
  const key = (n: number) => "Key" + "ABCDEFGHJKLM"[n] + "1111111111111111111111111111111111111";
  for (let n = 0; n < 12; n++) for (let i = 0; i <= n; i++) calls.note("getAccountInfo", key(n));
  calls.note("getMultipleAccounts", [key(11), key(11), "not an address", { secret: "x" }]);
  calls.note("getBalance", key(3));
  calls.note("getAccountInfo", 5);
  const line = calls.take(10);
  const listed = line.split("most read: ")[1]!.split(", ");
  expect(listed).toHaveLength(8);
  expect(listed[0]).toBe(`${key(11)} 14`);
  expect(listed[7]).toBe(`${key(4)} 5`);
  expect(line).not.toMatch(/not an address|secret/);
  // Counts start again; a key read once is not listed.
  calls.note("getAccountInfo", key(1));
  expect(calls.take(10)).toBe("rpc in the last 10 min: 1 calls (getAccountInfo 1), units 1");
});
