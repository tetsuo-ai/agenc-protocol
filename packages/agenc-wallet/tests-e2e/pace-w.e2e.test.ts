// 0.1.29 pace: the wallet's background reads follow the server's pace. Fake timers; calls are counted through the
// stand-in connection. A review deadline within 15 minutes keeps the busy tracking pass.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Address } from "@solana/kit";
import { findTaskJobSpecPda, getTaskJobSpecDecoder, findAgentPda, findClaimPda, facade, values } from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it, vi } from "vitest";
import { inspectJob, readProtocolConfig } from "../src/market.js";
import type { Chain } from "../src/chain.js";
import { RpcBusyError } from "../src/rpc-limit.js";
import { WalletError } from "../src/errors.js";
import type { MarketServices } from "../src/services.js";
import { StateStore } from "../src/store.js";
import { PollPolicy } from "../src/poll-policy.js";
import { RpcCallLog } from "../src/rpc-limit.js";
import type { WalletEvent } from "../src/index.js";
import { startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection } from "./rpc-standin.js";

const realTimeout = setTimeout;
/** With PACE_OUT set, a measured figure is appended to that file (a passing test prints nothing). */
const note = (line: string) => { if (process.env.PACE_OUT) appendFileSync(process.env.PACE_OUT, line + "\n"); };
const outputs = { requiredFiles: ["welcome.txt"], allowTextOnly: false };

let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  beatMs = 3;
  chainHook = undefined;
  outerHook = undefined;
  wireQuiet = false;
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
  // A second delivery with another note (published, so it can be read); the note names no file.
  const redeliver = async (text: string) => {
    await uploadResult({ uploaderUrl: uploader.url, body: Buffer.from(text), fetchImpl: uploader.fetch! });
    await client.submitTaskResult({ task, worker, claim, authority, proofHash: createHash("sha256").update(text).digest(), resultData: new Uint8Array(64).fill(1) });
  };
  return Object.assign(job, { deliver: submit, redeliver, workerAgent: worker as Address });
}

/** A request taken by an outside worker that records only its delivery's fingerprint (never published): unreadable. */
async function unreadableDelivery(w: World, reviewWindowSecs: number, publish = false, later = false) {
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
  let claimed = false;
  const claim = async () => {
    if (claimed) return;
    claimed = true;
    await client.send([await facade.claimTaskWithJobSpec({ task, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  };
  const deliver = async () => {
  await claim();
  const proof = createHash("sha256").update("The moon leans close to hear the sea").digest();
  // With `publish` the note is on the uploader too: the delivery can be read, and there are no agreed files.
  if (publish) {
    const uploader = sandbox.services.resultUploader(sandbox.market.moderator.signer)!;
    await uploadResult({ uploaderUrl: uploader.url, body: Buffer.from("The moon leans close to hear the sea"), fetchImpl: uploader.fetch! });
  }
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  sandbox.advanceClock(60);
  await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  };
  // With `later` nobody has taken the request yet: `deliver` claims and delivers.
  if (!later) await deliver();
  // A second delivery that records only its fingerprint (never published): unreadable.
  const redeliver = async (text: string) => {
    const again = createHash("sha256").update(text).digest();
    const data = new Uint8Array(64);
    data.set(new TextEncoder().encode(again.toString("hex")));
    sandbox.advanceClock(1);
    await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: again, resultData: data })]);
  };
  return Object.assign(posted, { redeliver, workerAgent, deliver, claim });
}

/** A job that was taken or posted a moment ago is looked at more often. After this long that is over for both. */
const QUIET_MS = 31 * 60_000;

/** Fake time moves in 5 s steps, with a real beat after each so the wallet's promises settle. */
let beatMs = 3;
async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 5_000) {
    await vi.advanceTimersByTimeAsync(Math.min(5_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, beatMs));
  }
}

/**
 * Tests that need the quiet time after refusals (as the wallet's own connection layer makes it): a refused call (429
 * or 503) is passed to the polling policy, an answer ends the doubling and, when sent after the last refusal, the quiet time.
 */
let wiredPolls: PollPolicy | undefined;
let wireQuiet = false;
function quietWiring(chain: Chain): Chain {
  if (!wireQuiet) return chain;
  return new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function" || ["network", "transferFeeLamports", "clientFor", "sendSigned", "gpa"].includes(String(key))) return typeof value === "function" ? value.bind(target) : value;
    return async (...args: unknown[]) => {
      const sentAt = Date.now();
      try {
        const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        wiredPolls?.noteAnswer(sentAt);
        return result;
      } catch (error) {
        const status = (error as { context?: { statusCode?: number } }).context?.statusCode;
        if (status === 429 || status === 503) wiredPolls?.noteRefusal(null);
        throw error;
      }
    };
  } });
}

let lastConnection: ReturnType<typeof refusingConnection> | undefined;
let extraWorld: NonNullable<Parameters<typeof startWorld>[0]>["earn"] | undefined;
/** A wrapper the test puts on the sandbox chain before the stand-in connection (to make a read fail). */
let chainHook: ((chain: Chain) => Chain) | undefined;
/** The same, but above the stand-in connection (where the limiter's own pause answers). */
let outerHook: ((chain: Chain) => Chain) | undefined;
async function counted(setup: (w: World) => Promise<unknown>, run: (w: World, calls: () => number) => Promise<void>, polls?: (p: PollPolicy) => void, startEvery?: number, services?: (s: MarketServices) => MarketServices) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  lastConnection = connection;
  world = await startWorld({ config: { now: () => Date.now(), log: line => { if (process.env.PACE_LOG) appendFileSync(process.env.PACE_LOG, `${Date.now()} ${line}\n`); } }, chain: chain => { const through = quietWiring(chainThrough(chainHook ? chainHook(chain) : chain, () => connection.base)); return outerHook ? outerHook(through) : through; }, ...(services && { services }), ...(extraWorld && { earn: extraWorld as never }) });
  await setup(world);
  await world.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const policy = new PollPolicy(() => Date.now());
  wiredPolls = policy;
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

it("a review ending in 10 minutes is protected in time", async () => {
  // Give the local quote time to finish before the fake clock jumps past its three-second timeout.
  beatMs = 50;
  let status = "";
  let notice: string | undefined;
  let secondsToProtect = -1;
  let jobId = "";
  await counted(async w => { jobId = (await postedAndDelivered(w, 600)).id; }, async w => {
    // Not looking at all: the nearness of the deadline alone keeps tracking busy.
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

// 0.1.37: the marketplace's command line hands in the one text file a job names as the delivery itself. The person reads
// it first. Without an answer the wallet asks for the file once a third of the review time is gone, nobody looking. The
// provider's server cannot change that: not by taking the text down, not by answering only the wallet's other read.
it.each(["stays up", "is taken down", "is there for one of two reads"] as const)("a plain text in place of the one file waits for the person, then goes back on time (the text %s)", async host => {
  beatMs = 50;
  const windowSecs = 9 * 3600, thirdSecs = 3 * 3600, earlySecs = 6 * 60;
  let task!: Address, worker!: Address, jobId = "", askedAt = -1, dark = false, reads = 0;
  let before: { status: string; requiredFileNotice?: string | undefined } | undefined;
  let verdict: { key: string; askAt?: number } | undefined;
  const saved = () => (JSON.parse(readFileSync(path.join(world!.dataDir, "state.json"), "utf8")).jobs[jobId]).requiredFileVerdict;
  await counted(async w => {
    const job = await postedAndDelivered(w, windowSecs);
    [jobId, task, worker] = [job.id, job.task as Address, job.workerAgent];
    w.sandbox.advanceClock(thirdSecs - earlySecs);
  }, async w => {
    if (host === "is there for one of two reads") for (let s = 0; s < 120 && !(await w.wallet.getJob(jobId, true)).requiredFileNotice?.includes("may be that file"); s += 5) await advanceBoth(w, 5_000);
    before = await w.wallet.getJob(jobId, true);
    verdict = saved();
    dark = host === "is taken down";
    // Read from the chain, not through the wallet: a look in Market must not be what wakes it.
    for (let t = 30; t <= 15 * 60 && askedAt < 0; t += 30) {
      await advanceBoth(w, 30_000);
      if ((await inspectJob(w.sandbox.chain, task, worker))?.status !== "pending_validation") askedAt = t;
    }
    expect(await w.wallet.getJob(jobId, true)).toMatchObject({ status: "changes_requested", requiredFileNotice: "Asked for changes: welcome.txt is missing." });
  }, p => p.set({ looking: false, visible: false, walletTickSeconds: 20 }), undefined, base => ({ ...base,
    async fetchResult(input) {
      const missing = dark || (host === "is there for one of two reads" && reads++ % 2 === 0);
      if (!missing) return base.fetchResult(input);
      input.onMiss?.("unpublished");
      return null;
    } }));
  expect(before?.status).toBe("delivered");
  expect(before?.requiredFileNotice).toContain("Missing required file: welcome.txt. The text of the delivery may be that file.");
  // A version before 0.1.37 takes a verdict under the plain key for its last word. Under this key it checks again and asks.
  expect(verdict).toMatchObject({ key: expect.stringMatching(/:wait$/), askAt: expect.any(Number) });
  expect(askedAt).toBeGreaterThanOrEqual(earlySecs - 150);
  expect(askedAt).toBeLessThanOrEqual(earlySecs + 150);
}, 120_000);

it("does not accelerate an unchanged text job when the review is shorter than the landing margin", async () => {
  beatMs = 50;
  await counted(async w => {
    const job = await unreadableDelivery(w, 30, false, true);
    await job.claim();
  }, async () => {
    const batches = () => lastConnection!.calls.filter(call => call.method === "readRawAccounts").length;
    await advance(55_000);
    expect(batches()).toBe(0);
    await advance(5_000);
    expect(batches()).toBe(1);
  }, p => p.set({ looking: false, visible: false, walletTickSeconds: 60 }));
}, 120_000);

it.each([60, 20])("protects a free job while another attestation blocks the full pass (%i s tick)", async tick => {
  let slow = false, restarting = false;
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  world = await startWorld({ config: { now: () => Date.now() }, services: base => ({ ...base,
    async attestTask(input) {
      if (!slow) return base.attestTask(input);
      if (!restarting) throw new Error("Attestation unavailable");
      entered();
      await blocked;
      return base.attestTask(input);
    },
  }) });
  const w = world;
  const job = await postedAndDelivered(w, 180, false, true);
  slow = true;
  const { approval } = await w.wallet.quotePost({ request: "Write a second note.", reward: { usdCents: 45 } });
  await w.wallet.decideApproval(approval!.id, true);
  await w.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const polls = new PollPolicy(() => Date.now());
  polls.set({ looking: false, walletTickSeconds: tick });
  restarting = true;
  w.wallet = await w.reopen({ polls });
  w.wallet.start();
  try {
    await started;
    await w.wallet.getJob(job.id, false); // Drain the first observation before delivery.
    await advanceBoth(w, 5_000);
    await w.wallet.getJob(job.id, false); // Also drain the legacy five-second observation.
    await job.deliver();
    expect(await waiting(w, job.task as Address, job.workerAgent)).toBe(true);
    // The job is due at 30 s, at the 20 s tick 20 s after it was taken, and the safe send interval ends at 65 s.
    // Keep the other attestation in flight for 100 s, inside its 120 s timeout.
    for (let t = 10; t <= 100; t += 5) {
      w.sandbox.advanceClock(5);
      await vi.advanceTimersByTimeAsync(5_000);
      // Let the quote finish at either version's first check. Observe only the
      // chain here, since opening the job could start a file check itself.
      if (t >= 15 && t <= 35) {
        for (let i = 0; i < 30 && await waiting(w, job.task as Address, job.workerAgent); i++)
          await new Promise<void>(resolve => realTimeout(resolve, 50));
      }
    }
    expect((await w.wallet.getJob(job.id, false)).status).toBe("changes_requested");
    expect(await waiting(w, job.task as Address, job.workerAgent)).toBe(false);
  } finally {
    release();
  }
}, 120_000);

it.each([false, true])("sees a new delivery during a hold before a slow tick (transport paused %s)", async pause => {
  let paused = false, batches = 0;
  world = await startWorld({ config: { now: () => Date.now() }, chain: base => ({ ...base,
    get rpcPaused() { return paused; },
    async readRawAccounts(keys) { batches++; await new Promise<void>(resolve => realTimeout(resolve, 50)); return base.readRawAccounts(keys); },
  }) });
  const w = world;
  const job = await postedAndDelivered(w, 600, false, true);
  await w.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  vi.setSystemTime(await w.sandbox.chain.clusterTime() * 1000);
  const polls = new PollPolicy(() => Date.now());
  polls.set({ looking: false, visible: false, walletTickSeconds: 900 });
  w.wallet = await w.reopen({ polls });
  w.wallet.start();
  await w.wallet.tick(); // Finish the initial observation of the claim.
  batches = 0;
  polls.noteRefusal(6 * 3_600_000);
  paused = pause;
  await advanceBoth(w, 1_000);
  await job.deliver();
  await advanceBoth(w, 98_000);
  expect(batches).toBe(0);
  await advanceBoth(w, 1_000);
  if (pause) {
    expect(batches).toBe(0);
    paused = false;
    await advanceBoth(w, 5_000);
  }
  // getJob can take the job lock away from a batch still reading the claim.
  // Leave both clocks here and watch the chain until the scheduled check acts.
  for (let i = 0; i < 500 && await waiting(w, job.task as Address, job.workerAgent); i++)
    await new Promise<void>(resolve => realTimeout(resolve, 10));
  expect(batches).toBeGreaterThan(0);
  expect((await w.wallet.getJob(job.id, false)).status).toBe("changes_requested");
  expect(await waiting(w, job.task as Address, job.workerAgent)).toBe(false);
}, 120_000);

it("a short review time still gets its delivery seen early, whatever the pace", async () => {
  beatMs = 50;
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
    // Opening the job can itself discover the submission. Leave it closed for the whole interval.
    await advance(200_000);
    status = (await w.wallet.getJob(jobId, false)).status;
  }, p => p.set({ looking: false, visible: false, backgroundPolling: false, walletTickSeconds: 900, historySeconds: 3600 }));
  expect(status).toBe("changes_requested");
}, 120_000);

it("a readable delivery near its deadline keeps the same pace without repeating file checks", async () => {
  const near = await tenMinutes(900);
  const far = await tenMinutes(4 * 3600);
  const farQuiet = await tenMinutes(4 * 3600, p => p.set({ looking: false }));
  expect(near).toBeLessThanOrEqual(far + 1);
  expect(farQuiet).toBe(far);
}, 240_000);

it("a buying job that waits for a review for hours does not keep the busy tick", async () => {
  const waiting = async (tick: number) => {
    let calls = 0;
    await counted(async w => {
      const { wallet } = w;
      const { approval } = await wallet.quotePost({ request: "Write a haiku.", reward: { usdCents: 40 } });
      await wallet.decideApproval(approval!.id, true);
    }, async (_w, count) => {
      await advance(QUIET_MS);
      const first = count();
      await advance(20 * 60_000);
      calls = count() - first;
    }, p => p.set({ walletTickSeconds: tick }));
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
    "rpc in the last 10 min: 4 calls (getAccountInfo 2, getMultipleAccounts 1, getProgramAccounts 1), units 9",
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

/** Calls in 10 minutes for one claimed job with nobody looking: measured on 36f2e967 and unchanged by the probe. */
const IDLE_CALLS_BOUND = 12;
// Housekeeping passes every 10 hours: only a new observation or retry can trigger a file check.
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

it("a checked submission makes no extra reads near the deadline", async () => {
  const near = await quietCalls(w => attachedJob(w, 900), {}, FAST_ONLY);
  expect(near.calls).toBe(0);
}, 240_000);

it("an observed hash-only delivery gets its first readability look without a full pass", async () => {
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
    // The owner view observes the delivery. No full pass runs in this time (the interval is 10 hours).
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

it("opening Market does not recheck an unchanged delivery", async () => {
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
  expect(calls).toBe(0);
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

it("the same readable delivery 10 minutes before its end gets only scheduled checks", async () => {
  const run = await readableIdle("readable", 11 * 60);
  expect(run.record?.state).toBe("readable");
  expect(run.calls).toBeGreaterThan(0);
  expect(run.calls).toBeLessThanOrEqual(5);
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
    // counted() already advanced the computer by a minute after the first look.
    w.sandbox.advanceClock(60);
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
    // As if they had been posted an hour ago: a request of a moment ago is looked at more often.
    await w.wallet.close();
    const store = StateStore.open(path.join(w.dataDir, "state.json"));
    store.update(state => { for (const job of Object.values(state.jobs)) if (job.id !== jobId) job.hiredAt! -= 3_600_000; });
    store.close();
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
  note(`calls=${calls} cards=${cards}`);
  expect(cards).toBe(3);
  expect(calls).toBeLessThanOrEqual(2 * 10 + 20);
}, 600_000);

// 0.1.29 mktvis: Market on screen (looking) must not read a job nobody delivered to at the busy pace.
const undelivered = async (w: World) => (await postedAndDelivered(w, 4 * 3600, true, true)).id;

it("a job nobody delivered to makes no separate reads while Market is on screen", async () => {
  const away = await quietCalls(undelivered, { looking: false }, FAST_ONLY);
  const looking = await quietCalls(undelivered, { looking: true }, FAST_ONLY);
  if (process.env.PACE_LOG) console.log(`undelivered, 10 min: away ${away.calls} looking ${looking.calls}`);
  expect(away.calls).toBe(0);
  expect(looking.calls).toBe(0);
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
  // Tried again 1, 2, 4 wakes after each failure (20, 40, 80 s): within a few minutes of the outage, not at the next idle pass.
  expect(minute).toBeLessThanOrEqual(76);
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
  let job: Awaited<ReturnType<typeof postedAndDelivered>> | undefined;
  let decidedAfter = -1;
  await counted(async w => {
    job = await postedAndDelivered(w, 900, true);
    id = job.id;
    await w.wallet.tick();
    await w.wallet.confirmReview(id, await w.wallet.draftReview(id, "change", "Please add a line."), true);
  }, async w => {
    w.wallet.setPolls({ looking: false });
    await advanceBoth(w, 60_000);
    // A worker delivers again without the agreed file. The wallet is not asked: the chain itself shows what it did.
    await job!.redeliver("Here is a note with no file.");
    expect(await waiting(w, job!.task as Address, job!.workerAgent)).toBe(true);
    // The review is 15 minutes; the first-sight time is a sixth of it (150 s), the idle pace 5 minutes.
    for (let t = 20; t <= 8 * 60 && decidedAfter < 0; t += 20) {
      await advanceBoth(w, 20_000);
      if (!(await waiting(w, job!.task as Address, job!.workerAgent))) decidedAfter = t;
    }
  }, p => p.set({ looking: false, walletTickSeconds: 20, historySeconds: 300 }));
  note(`after changes asked, resubmission answered after ${decidedAfter} s`);
  // Decided well inside the review time, and by the wallet's own passes (no 10 h interval, no read by the test).
  expect(decidedAfter).toBeGreaterThan(0);
  expect(decidedAfter).toBeLessThanOrEqual(8 * 60);
}, 240_000);

// ---- the money review of c76ad38e (Fable): findings 1 to 3. Each fails on 36f2e967.
/** Whether the job's review is still waiting, read from the chain itself (the wallet is not asked, so its quiet time is not ended). */
async function waiting(w: World, task: Address, workerAgent: Address) {
  const seen = await inspectJob(w.sandbox.chain, task, workerAgent);
  return seen?.status === "pending_validation";
}

/**
 * The connection refuses until the doubling quiet time is long (at least `quietMin` minutes left), then works again.
 * Two minutes later the worker delivers again. Returns the minutes from that delivery to the wallet's decision (change
 * request or turn-down, seen on the chain itself) or -1 when none came in time to the review end plus 10 minutes.
 */
async function resubmitAfterOutage(reviewSecs: number, kind: "files" | "unreadable" | "open", quietMin: number) {
  let decided = -1;
  beatMs = 100;
  wireQuiet = true;
  let job!: Awaited<ReturnType<typeof postedAndDelivered>> | Awaited<ReturnType<typeof unreadableDelivery>>;
  await counted(async w => {
    job = kind === "files" ? await postedAndDelivered(w, reviewSecs, true) : await unreadableDelivery(w, reviewSecs, false, kind === "open");
    // "open": a request nobody has taken yet, the wallet's record says open.
    if (kind === "open") return;
    await w.wallet.tick();
    await w.wallet.confirmReview(job.id, await w.wallet.draftReview(job.id, "change", "Please add a line."), true);
  }, async w => {
    w.wallet.setPolls({ looking: false });
    const task = job.task as Address;
    let outageEndedAt = -1;
    let delivered = -1;
    for (let at = 0; at < 6 * 3600 && decided < 0; at += 20) {
      if (outageEndedAt < 0 && wiredPolls!.backoffUntil - Date.now() >= quietMin * 60_000) outageEndedAt = at;
      lastConnection!.refuseAll = outageEndedAt < 0;
      if (delivered < 0 && outageEndedAt >= 0 && at >= outageEndedAt + (kind === "open" ? 90 : 120)) {
        if (kind === "open") await (job as Awaited<ReturnType<typeof unreadableDelivery>>).deliver();
        else if (kind === "files") await (job as Awaited<ReturnType<typeof postedAndDelivered>>).redeliver("Here is a note with no file.");
        else await (job as Awaited<ReturnType<typeof unreadableDelivery>>).redeliver("Another unreadable couplet");
        delivered = at;
      }
      await advanceBoth(w, 20_000);
      if (delivered >= 0 && !(await waiting(w, task, (job as { workerAgent: Address }).workerAgent))) decided = (at + 20 - delivered) / 60;
      if (delivered >= 0 && at - delivered > (reviewSecs + 600)) break;
    }
  }, p => { p.set({ looking: false, walletTickSeconds: 20, historySeconds: 300 }); });
  beatMs = 3;
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return decided;
}

it("r1 finding 1: a 30 min review with agreed files, changes asked, after an outage with growing quiet times: the change request goes before the review ends", async () => {
  const minutes = await resubmitAfterOutage(1800, "files", 31);
  note(`finding 1, files: decision ${minutes} min after the resubmission`);
  expect(minutes).toBeGreaterThan(0);
  expect(minutes).toBeLessThan(25);
}, 1_800_000);

it("r1 finding 1: the same with no agreed files and an unreadable resubmission, 1 h review", async () => {
  const minutes = await resubmitAfterOutage(3600, "unreadable", 59);
  note(`finding 1, unreadable: decision ${minutes} min after the resubmission`);
  expect(minutes).toBeGreaterThan(0);
  expect(minutes).toBeLessThan(55);
}, 1_800_000);

it("r1 finding 2: a step that always fails is retried 1, 2, 4 wakes apart and not after the review end plus 10 minutes", async () => {
  let failing = false;
  const tries: number[] = [];
  chainHook = chain => new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key === "readRawAccount" || key === "readRawAccounts") {
      return (...args: unknown[]) => {
        if (failing) { tries.push(Date.now()); throw new Error("the job state is not known"); }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
    return value.bind(target);
  } });
  let endMs = 0;
  let jobId = "";
  beatMs = 50;
  await counted(async w => {
    const job = await unreadableDelivery(w, 600, true);
    jobId = job.id;
    await w.wallet.tick();
    const seen = await inspectJob(w.sandbox.chain, job.task as Address, job.workerAgent);
    endMs = (seen?.submission?.reviewDeadlineAt ?? 0) * 1000;
  }, async w => {
    w.wallet.setPolls({ looking: false });
    // The wallet reads the delivery (its record then has the review end) before the steps start to fail.
    await w.wallet.tick();
    expect((await w.wallet.getJob(jobId, false)).status).toBe("delivered");
    // The review ends about 10 minutes after the delivery. From now on every step for the job fails.
    // The chain's clock and the wallet's differ a little: the end is judged by the chain's.
    endMs -= (await w.sandbox.chain.clusterTime()) * 1000 - Date.now();
    failing = true;
    await advanceBoth(w, 30 * 60_000);
  }, p => p.set({ looking: false, walletTickSeconds: 20, historySeconds: 3600 }));
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  note(`finding 2: ${tries.length} tries in 30 min, ${tries.filter(at => at > endMs + 600_000).length} after end+10, last ${tries.length ? Math.round(((tries.at(-1) ?? 0) - endMs) / 60_000 * 10) / 10 : -1} min after the end`);
  expect(tries.length).toBeGreaterThan(0);
  expect(tries.length).toBeLessThanOrEqual(40);
  expect(tries.filter(at => at > endMs + 600_000).length).toBe(0);
}, 1_800_000);

it("r1 finding 3: tick() during a pass for some jobs answers only after the full pass that follows", async () => {
  let looks = 0;
  const slow = (s: MarketServices): MarketServices => ({ ...s, probeDelivery: async function (this: unknown, ...args: Parameters<NonNullable<MarketServices["probeDelivery"]>>) {
    looks += 1;
    if (looks === 2) await new Promise<void>(resolve => setTimeout(resolve, 150_000));
    return s.probeDelivery!.apply(this, args);
  } });
  let balanceReadsAtAnswer = -1;
  await counted(async w => { await unreadableDelivery(w, 24 * 3600); }, async w => {
    w.wallet.setPolls({ looking: false });
    await advanceBoth(w, 670_000);
    const before = lastConnection!.calls.filter(c => c.method === "getBalances").length;
    const asked = w.wallet.tick().then(() => { balanceReadsAtAnswer = lastConnection!.calls.filter(c => c.method === "getBalances").length - before; });
    for (let t = 0; t < 400_000 && balanceReadsAtAnswer < 0; t += 10_000) await advanceBoth(w, 10_000);
    await asked;
  }, p => p.set({ looking: false, walletTickSeconds: 20, historySeconds: 3600 }), undefined, slow);
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  note(`finding 3: balance reads at the answer ${balanceReadsAtAnswer}`);
  // The full pass reads the balances: the answer comes after it.
  expect(balanceReadsAtAnswer).toBeGreaterThan(0);
}, 900_000);

it("one claimed job, nothing delivered, Market closed, the connection working: the quiet-time probe adds no calls in 10 minutes", async () => {
  const { calls } = await quietCalls(async w => (await postedAndDelivered(w, 1800, true, true)).id, { looking: false, skip: () => advance(QUIET_MS) });
  note(`idle cost: ${calls} calls in 10 min (one claimed job, Market closed)`);
  expect(calls).toBeLessThanOrEqual(IDLE_CALLS_BOUND);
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
  expect(listed[0]).toBe(`${key(11)} 14 (12 single + 2 batched)`);
  expect(listed[7]).toBe(`${key(4)} 5 (5 single + 0 batched)`);
  expect(line).not.toMatch(/not an address|secret/);
  // Counts start again; a key read once is not listed.
  calls.note("getAccountInfo", key(1));
  expect(calls.take(10)).toBe("rpc in the last 10 min: 1 calls (getAccountInfo 1), units 1");
});

// ---- the money review of 36f2e967 and 9729c50e (Fable), round 2. Each fails on 0cfe45e3.
it("r2 finding 1: an open request claimed and delivered 1.5 min after the connection is back is decided before the 30 min review ends", async () => {
  const minutes = await resubmitAfterOutage(1800, "open", 31);
  note(`r2 finding 1: decision ${minutes} min after the delivery`);
  expect(minutes).toBeGreaterThan(0);
  expect(minutes).toBeLessThan(25);
}, 1_800_000);

it("r2 finding 2: a 7 min review, an outage of 421 s, the delivery at 430 s: the pass reads the job within a minute of the delivery", async () => {
  // With agreed files the 5 s check would see the delivery anyway. A job with none is read by the pass alone.
  let firstRead = -1;
  let job!: Awaited<ReturnType<typeof unreadableDelivery>>;
  beatMs = 100;
  wireQuiet = true;
  await counted(async w => { job = await unreadableDelivery(w, 420, false, true); }, async w => {
    w.wallet.setPolls({ looking: false });
    let delivered = -1;
    let mark = 0;
    for (let at = 0; at < 15 * 60 && firstRead < 0; at += 10) {
      lastConnection!.refuseAll = at < 421;
      if (delivered < 0 && at >= 430) { await job.deliver(); delivered = at; mark = lastConnection!.calls.length; }
      await advanceBoth(w, 10_000);
      if (delivered >= 0 && lastConnection!.calls.slice(mark).some(c => !c.refused && c.method.startsWith("readRawAccount"))) firstRead = at + 10 - delivered;
    }
  }, p => { p.set({ looking: false }); });
  beatMs = 3;
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  note(`r2 finding 2: first read of the job ${firstRead} s after the delivery (review 420 s)`);
  expect(firstRead).toBeGreaterThan(0);
  expect(firstRead).toBeLessThanOrEqual(90);
}, 1_800_000);

it("r2 finding 3: a probe the limiter's pause turned away unsent is tried again at the next check, not after a whole gap", async () => {
  const clockCalls: number[] = [];
  let armed = false;
  let thrown = false;
  outerHook = chain => new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key === "clusterTime") {
      return () => {
        if (armed) clockCalls.push(Date.now());
        if (armed && !thrown) { thrown = true; throw new RpcBusyError(Date.now() + 10_000); }
        return (value as () => Promise<number>).call(target);
      };
    }
    return value.bind(target);
  } });
  let job!: Awaited<ReturnType<typeof postedAndDelivered>>;
  wireQuiet = true;
  await counted(async w => { job = await postedAndDelivered(w, 1800, true, true); }, async w => {
    w.wallet.setPolls({ looking: false });
    for (let at = 0; at < 3 * 3600 && clockCalls.length < 2; at += 5) {
      lastConnection!.refuseAll = true;
      if (!armed && wiredPolls!.backoffUntil > Date.now()) armed = true;
      await advanceBoth(w, 5_000);
    }
  }, p => { p.set({ looking: false, walletTickSeconds: 20, historySeconds: 300 }); });
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  note(`r2 finding 3: probe calls at ${clockCalls.map(at => at - clockCalls[0]!).join(", ")} ms`);
  expect(clockCalls.length).toBeGreaterThanOrEqual(2);
  expect(clockCalls[1]! - clockCalls[0]!).toBeLessThanOrEqual(15_000);
}, 1_800_000);

// ---- the money review of 7a3d6765 (Fable), follow-up: 0.1.30 findings F1 to F3 and the round 2 premise. Each fails on 7a3d6765 (F1 to F3).
it("F1: the limiter's error comes up wrapped in WalletError(NETWORK), as chain.ts network() makes it: the probe is tried again at the next check", async () => {
  const clockCalls: number[] = [];
  let armed = false;
  let thrown = false;
  // The limiter throws RpcBusyError inside the chain's transport and network() turns it into WalletError("NETWORK") with
  // the cause, so the wallet never sees the bare error (the "r2 finding 3" test above throws it bare).
  outerHook = chain => new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key === "clusterTime") {
      return () => {
        if (armed) clockCalls.push(Date.now());
        if (armed && !thrown) {
          thrown = true;
          return Promise.reject(new WalletError("NETWORK", "The network could not be reached. Try again in a moment.", { cause: new RpcBusyError(Date.now() + 10_000) }));
        }
        return (value as () => Promise<number>).call(target);
      };
    }
    return value.bind(target);
  } });
  let job!: Awaited<ReturnType<typeof postedAndDelivered>>;
  wireQuiet = true;
  await counted(async w => { job = await postedAndDelivered(w, 1800, true, true); }, async w => {
    w.wallet.setPolls({ looking: false });
    for (let at = 0; at < 3 * 3600 && clockCalls.length < 2; at += 5) {
      lastConnection!.refuseAll = true;
      if (!armed && wiredPolls!.backoffUntil > Date.now()) armed = true;
      await advanceBoth(w, 5_000);
    }
  }, p => { p.set({ looking: false, walletTickSeconds: 20, historySeconds: 300 }); });
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  note(`F1: probe calls at ${clockCalls.map(at => at - clockCalls[0]!).join(", ")} ms`);
  expect(clockCalls.length).toBeGreaterThanOrEqual(2);
  expect(clockCalls[1]! - clockCalls[0]!).toBeLessThanOrEqual(15_000);
}, 1_800_000);

it("F2: a step that fails after 10 s each pass for 25 min does not cost an extra idle pace: the delivery is read by the pass 3 min after it, not 8", async () => {
  // Claimed job, 30 min review, no agreed files. The computer is offline for 25 min: every read of the job's account
  // fails after 10 s (a timeout, no refusal, so no quiet time and no probe). Online at 26 min, delivery at 27 min.
  let failing = false;
  let deliveredAt = -1;
  let firstRead = -1;
  const reads: string[] = [];
  chainHook = chain => new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key === "readRawAccount" || key === "readRawAccounts") {
      return async (...args: unknown[]) => {
        // Only the reads of the job's own account time out: the pass's other reads answer, so the pass reaches its job list at once.
        const own = failing && taskAddress !== "" && JSON.stringify(args).includes(taskAddress);
        if (own) {
          reads.push(`${Date.now()} fail`);
          await new Promise<void>(resolve => setTimeout(resolve, 10_000));
          throw new Error("timed out");
        }
        reads.push(`${Date.now()} ok`);
        if (deliveredAt >= 0 && firstRead < 0) firstRead = Date.now() - deliveredAt;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
    return value.bind(target);
  } });
  let taskAddress = "";
  let job!: Awaited<ReturnType<typeof unreadableDelivery>>;
  beatMs = 50;
  await counted(async w => { job = await unreadableDelivery(w, 1800, false, true); taskAddress = job.task as string; }, async w => {
    w.wallet.setPolls({ looking: false });
    const start = Date.now();
    failing = true;
    for (let at = 0; at < 45 * 60 && firstRead < 0; at += 10) {
      if (failing && at >= 26 * 60) failing = false;
      if (deliveredAt < 0 && at >= 27 * 60) { await job.deliver(); deliveredAt = Date.now(); }
      await advanceBoth(w, 10_000);
    }
    for (const r of reads) note(`F2 ${Math.round((Number(r.split(" ")[0]) - start) / 1000)} ${r.split(" ")[1]}`);
  }, p => { p.set({ looking: false, walletTickSeconds: 20, historySeconds: 300 }); });
  beatMs = 3;
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  note(`F2: first read of the job ${Math.round(firstRead / 1000)} s after the delivery`);
  expect(firstRead).toBeGreaterThan(0);
  // The pass 5 min after the one at 26 min or so; one idle pace later would be 8 min after the delivery.
  expect(firstRead).toBeLessThanOrEqual(5 * 60_000);
}, 1_800_000);

it("F3: a probe answered while a full pass runs is not lost: the pass that follows reads the job that waits for its retry, at once", async () => {
  // Two open requests with a 10 min review (busy pace, a pass every 20 s). Y's reads fail, so Y waits for its retry time
  // and most passes skip it. A pass that skips Y is held for a minute on the other request; the quiet time starts and
  // the probe is answered while that pass runs. The next full pass must read Y without waiting for its retry time.
  let yTask = "";
  let xTask = "";
  let yFailing = true;
  let holdNext = false;
  let heldAt = -1;
  let heldUntil = -1;
  let answeredAt = -1;
  let lastYRead = -Infinity;
  const yReadsAfterHold: number[] = [];
  chainHook = chain => new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key === "readRawAccount" || key === "readRawAccounts") {
      return async (...args: unknown[]) => {
        const text = JSON.stringify(args);
        if (yTask !== "" && text.includes(yTask)) {
          lastYRead = Date.now();
          if (heldUntil >= 0) yReadsAfterHold.push(Date.now());
          if (yFailing) throw new Error("the job state is not known");
        } else if (holdNext && xTask !== "" && text.includes(xTask)) {
          // A pass that did not read Y (Y is in its retry wait) holds here.
          await new Promise<void>(resolve => realTimeout(resolve, 30));
          if (Date.now() - lastYRead > 2_000) {
            holdNext = false;
            heldAt = Date.now();
            await new Promise<void>(resolve => setTimeout(resolve, 60_000));
            heldUntil = Date.now();
          }
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
    return value.bind(target);
  } });
  wireQuiet = true;
  beatMs = 50;
  await counted(async w => {
    const y = await unreadableDelivery(w, 600, false, true);
    const x = await postedAndDelivered(w, 600, true, true);
    yTask = y.task as string;
    xTask = x.task as string;
  }, async w => {
    w.wallet.setPolls({ looking: false });
    for (let at = 0; at < 5 * 60; at += 1) await advanceBoth(w, 1_000);
    holdNext = true;
    for (let at = 0; at < 20 * 60 && answeredAt < 0; at += 1) {
      await advanceBoth(w, 1_000);
      // The pass is held: the connection has just refused a call (a quiet time) and then works.
      if (heldAt >= 0 && heldUntil < 0 && answeredAt < 0) { wiredPolls!.noteRefusal(null); answeredAt = Date.now(); }
    }
    for (let at = 0; at < 3 * 60 && heldUntil < 0; at += 1) await advanceBoth(w, 1_000);
    for (let at = 0; at < 5 * 60 && yReadsAfterHold.length === 0; at += 1) await advanceBoth(w, 1_000);
  }, p => { p.set({ looking: false, walletTickSeconds: 20, historySeconds: 300 }); });
  beatMs = 3;
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  note(`F3: held ${heldAt}..${heldUntil}, first read of Y ${yReadsAfterHold.length ? Math.round((yReadsAfterHold[0]! - heldUntil) / 100) / 10 : -1} s after the held pass ended`);
  expect(heldUntil).toBeGreaterThan(0);
  expect(yReadsAfterHold.length).toBeGreaterThan(0);
  // At once: the pass that follows is queued behind the held one, not left to the next 20 s wake or the retry time.
  expect(yReadsAfterHold[0]! - heldUntil).toBeLessThanOrEqual(5_000);
}, 1_800_000);

it("r2 finding 2, with the step failing: a 7 min review, the job in progress, every read of it failing for 421 s, the delivery at 430 s: read within 90 s of it", async () => {
  // The same timeline as "r2 finding 2" above, but the failure is in the step itself (a read of the job's account
  // throws, no refusal), so the job has a failed-step record. On 0cfe45e3 its retry wait is capped only at the idle
  // pace (5 min): tries at 0, 60, 120, 240 and 420 s, then nothing until 720 s. On 7a3d6765 the cap is the first-sight time.
  let failing = true;
  let deliveredAt = -1;
  let firstRead = -1;
  let taskAddress = "";
  chainHook = chain => new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key === "readRawAccount" || key === "readRawAccounts") {
      return async (...args: unknown[]) => {
        if (taskAddress !== "" && JSON.stringify(args).includes(taskAddress)) {
          if (failing) throw new Error("the job state is not known");
          if (deliveredAt >= 0 && firstRead < 0) firstRead = Date.now() - deliveredAt;
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
    return value.bind(target);
  } });
  let job!: Awaited<ReturnType<typeof unreadableDelivery>>;
  beatMs = 50;
  await counted(async w => { job = await unreadableDelivery(w, 420, false, true); await job.claim(); taskAddress = job.task as string; }, async w => {
    w.wallet.setPolls({ looking: false });
    for (let at = 0; at < 15 * 60 && firstRead < 0; at += 10) {
      if (at >= 421) failing = false;
      if (deliveredAt < 0 && at >= 430) { await job.deliver(); deliveredAt = Date.now(); }
      await advanceBoth(w, 10_000);
    }
  }, p => { p.set({ looking: false }); });
  beatMs = 3;
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
  note(`r2 finding 2 (step failing): first read of the job ${Math.round(firstRead / 1000)} s after the delivery`);
  expect(firstRead).toBeGreaterThan(0);
  expect(firstRead).toBeLessThanOrEqual(90_000);
}, 1_800_000);

it("prices the ten-minute Market sample at the proxy's method rates", () => {
  const log = new RpcCallLog();
  for (const [method, count] of Object.entries({
    getAccountInfo: 264, getMultipleAccounts: 52, getTransaction: 23, getSignaturesForAddress: 5,
  })) for (let i = 0; i < count; i++) log.note(method);
  expect(log.take(10)).toMatch(/344 calls .*units 424$/);
});
