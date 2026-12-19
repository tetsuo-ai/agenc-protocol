// 0.1.31: eight deliveries that cannot be read, as on the owner's Mac on 2026-12-11 (Desktop 0.1.30 sent 99.7% of the
// marketplace connection's calls that day and ran into its daily limit). Workers from outside recorded only the
// fingerprint of each delivery and published nothing: five were paid when their review time ran out, one was turned
// down and disputed, two wait for review. One hour of the wallet's own timers with the server's polling policy (a pass every 20 s with work open,
// every 300 s idle): the calls that reach the chain connection and the delivery store. Also: the same hour after the
// daily limit was reached, four requests taken and not delivered yet, and a hold with an open job of an hour's review
// time. Then what the waits keep: a delivery published later is still read, the person opening a job looks at once.
// RPC_UNREAD8_MODE=measure only prints (and appends to RPC_UNREAD8_OUT); the same file runs on the 0.1.30 source.
// RPC_UNREAD8_TRACE=1 also prints where the chain calls come from.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findTaskJobSpecPda, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { readProtocolConfig, sendDisputeTurnDown } from "../src/market.js";
import type { MarketServices } from "../src/services.js";
import { PollPolicy } from "../src/poll-policy.js";
import { confirmDecision, startWorld, type World } from "./harness.js";
import { chainThrough } from "./rpc-standin.js";

const realTimeout = setTimeout;
const MEASURE = process.env.RPC_UNREAD8_MODE === "measure";
const TRACE = process.env.RPC_UNREAD8_TRACE === "1";

let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

/**
 * A request taken by an outside worker that records only its delivery's fingerprint (as hex) and publishes nothing.
 * With `claimOnly` the worker has taken it and not delivered yet: `deliver` records the fingerprint later.
 */
async function hashOnly(w: World, n: number, reviewWindowSecs: number, claimOnly = false) {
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
  const couplet = new TextEncoder().encode(`The moon leans close to hear the sea, number ${n}`);
  const proof = createHash("sha256").update(couplet).digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  const deliver = async () => {
    await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  };
  if (!claimOnly) {
    sandbox.advanceClock(60);
    await deliver();
  }
  /** The worker publishes it after all, where Market reads deliveries from. */
  const publish = async () => {
    const uploader = sandbox.services.resultUploader(worker)!;
    await uploader.fetch(uploader.url, { method: "POST", body: couplet });
  };
  return { jobId: posted.id, task, worker, workerAgent, client, hash: proof.toString("hex"), text: new TextDecoder().decode(couplet), publish, deliver };
}

/**
 * Both clocks one second at a time, with a real beat after each so the wallet's promises settle. A step longer than
 * 3 s would end every read a decision bounds with a 3 s timer (`reviewRead`) before it answers, and no automatic
 * decision would ever run.
 */
async function advanceBoth(w: World, ms: number, each?: () => Promise<void>) {
  for (let left = ms; left > 0; left -= 1_000) {
    w.sandbox.advanceClock(1);
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, 5));
    await each?.();
  }
}

/** What the live connection sends for each chain method (createRpcChain). */
const RPC_OF: Record<string, string> = {
  readAccount: "getAccountInfo", readAccountInfo: "getAccountInfo", readRawAccount: "getAccountInfo", clusterTime: "getAccountInfo",
  readRawAccounts: "getMultipleAccounts", getBalances: "getMultipleAccounts",
};
/** The proxy's units: a program scan 5, a batch read 2, one account 1 (as in rpc-cuts). */
const unitsOf = (method: string): number => method === "getProgramAccounts" ? 5 : /^(readRawAccounts|getBalances)$/.test(method) ? 2 : 1;
const DELIVERY_METHODS = new Set(["fetchResult", "probeDelivery", "fetchFile", "probeFile"]);

/** Where a chain call came from: the first frames of the wallet's own source. */
function origin(stack: string): string {
  return stack.split("\n").slice(1)
    .filter(line => /agenc-wallet\/src\//.test(line) && !/rpc-standin|\/chain\.ts|transport-scope\.ts|listingRequest|Proxy\./.test(line))
    .slice(0, 4)
    .map(line => (/at (?:async )?([^\s(]+)/.exec(line.trim())?.[1] ?? "?") + ":" + (/:(\d+):\d+\)?$/.exec(line)?.[1] ?? "?"))
    .join(" < ") || "(outside src)";
}

type Market = "closed" | "open";

/**
 * `unread8` (the default): the eight deliveries above. `claimed`: four requests outside workers have taken and not
 * delivered yet (the owner's posted jobs while their workers are at work).
 */
async function measure(market: Market, minutes = 60, options: { held?: boolean; world?: "unread8" | "claimed" | "short" } = {}) {
  const claimedWorld = options.world === "claimed" || options.world === "short";
  const chainCalls: Array<{ method: string; from?: string }> = [];
  const deliveryCalls: Array<{ method: string; hash: string }> = [];
  let counting = false;
  const counter = ((config: { payload: { method: string; work: () => Promise<unknown> } }) => {
    if (counting) {
      const from = TRACE ? origin(new Error("trace").stack ?? "") : undefined;
      chainCalls.push({ method: config.payload.method, ...(from && { from }) });
    }
    return config.payload.work();
  }) as never;
  const counted = (services: MarketServices): MarketServices => new Proxy(services, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function" || !DELIVERY_METHODS.has(String(key))) return value;
    return (...args: unknown[]) => {
      const first = args[0] as { proofHashHex?: string } | string | undefined;
      if (counting) deliveryCalls.push({ method: String(key), hash: typeof first === "string" ? first : first?.proofHashHex ?? "" });
      return (value as (...a: unknown[]) => unknown).apply(target, args);
    };
  } });
  if (TRACE) Error.stackTraceLimit = 40;
  world = await startWorld({
    config: { now: () => Date.now() },
    chain: chain => chainThrough(chain, () => counter),
    services: counted,
  });
  const w = world;
  const { sandbox } = w;
  const claimed = [];
  if (options.world === "claimed") for (let n = 1; n <= 4; n++) claimed.push(await hashOnly(w, n, 24 * 3600, true));
  // One taken with a review time of an hour: a delivery on it may go unseen 10 minutes at most.
  if (options.world === "short") claimed.push(await hashOnly(w, 1, 3600, true));
  // Five paid when their review time ran out (a keeper's auto-accept: here the worker's own), with the wallet closed.
  const paid = [];
  if (!claimedWorld) for (let n = 1; n <= 5; n++) paid.push(await hashOnly(w, n, 3600));
  sandbox.advanceClock(3600 + 600);
  const { treasury } = await readProtocolConfig(sandbox.chain);
  for (const job of paid) {
    await job.client.autoAcceptTaskResult({ task: job.task, worker: job.workerAgent, treasury, creator: w.wallet.mainAddress as Address,
      workerAuthority: job.worker.address, authority: job.worker });
  }
  // One the person turned down and its worker disputed (9SfhQ7 on the owner's Mac), and two that wait for review,
  // each with a day of review time.
  const disputed = claimedWorld ? undefined : await hashOnly(w, 6, 24 * 3600);
  const waiting = [];
  if (!claimedWorld) for (let n = 7; n <= 8; n++) waiting.push(await hashOnly(w, n, 24 * 3600));
  await w.wallet.tick();
  if (disputed) {
    await confirmDecision(w.wallet, disputed.jobId, "reject", "Nothing was uploaded for this delivery, only its fingerprint.");
    await sendDisputeTurnDown(sandbox.chain, disputed.worker, disputed.task, disputed.workerAgent);
  }
  await w.wallet.close();

  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  vi.setSystemTime(Number(await sandbox.chain.clusterTime()) * 1000);
  const policy = new PollPolicy(() => Date.now());
  // The server's client policy on 2026-12-11: x-agenc-poll-wallet-tick-seconds 20, x-agenc-poll-history-seconds 300.
  policy.set({ walletTickSeconds: 20, historySeconds: 300,
    ...(market === "open" ? { looking: true, visible: true, backgroundPolling: true } : { looking: false, visible: false, backgroundPolling: true }) });
  w.wallet = await w.reopen({ polls: policy });
  w.wallet.start();
  // Desktop's panel asks for the overview and the list every 20 s while Market is on screen.
  const panel = market === "open" ? async () => {
    if (Date.now() % 20_000 < 1_000) { await w.wallet.overview({}); await w.wallet.listJobs({ role: "buying" }, true); }
  } : undefined;
  await advanceBoth(w, 120_000, panel);
  for (let settled = 0; settled < 3;) { settled += 1; await new Promise<void>(resolve => realTimeout(resolve, 150)); }

  // The world is the one on the owner's Mac: five paid with nothing to read, three delivered with nothing to read.
  const jobs = await w.wallet.listJobs({ role: "buying" }, true);
  const byId = new Map(jobs.map(job => [job.id, job]));
  for (const job of paid) expect(byId.get(job.jobId)).toMatchObject({ status: "paid", result: null });
  for (const job of waiting) expect(byId.get(job.jobId)).toMatchObject({ status: "delivered", result: null, deliveryUnread: "unpublished" });
  if (disputed) {
    expect((byId.get(disputed.jobId) as { turnDown?: { disputed?: boolean } } | undefined)?.turnDown?.disputed).toBe(true);
    expect(byId.get(disputed.jobId)?.result).toBeNull();
  }
  // Taken and not delivered: the wallet knows who took each.
  for (const job of claimed) {
    const row = byId.get(job.jobId);
    expect(row?.result).toBeNull();
    expect(row?.status).not.toMatch(/^(delivered|paid|open)$/);
  }

  // The daily limit reached: a refusal names the 6 hours left until 00:00 UTC. Halfway, a call is answered from the
  // install's reserve (a person's own action): the hold stays.
  if (options.held) policy.noteRefusal(6 * 3_600_000);
  counting = true;
  if (options.held) {
    await advanceBoth(w, minutes * 30_000, panel);
    policy.noteAnswer(Date.now());
    await advanceBoth(w, minutes * 30_000, panel);
  } else {
    await advanceBoth(w, minutes * 60_000, panel);
  }
  counting = false;
  const per = 60 / minutes;
  const tally = <T extends { method: string }>(rows: T[], key: (row: T) => string = row => row.method) => {
    const out: Record<string, number> = {};
    for (const row of rows) out[key(row)] = (out[key(row)] ?? 0) + 1;
    return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]).map(([name, count]) => [name, +(count * per).toFixed(1)]));
  };
  const perHash = tally(deliveryCalls.filter(call => call.method === "fetchResult"), call => call.hash);
  const result = {
    market,
    ...(claimedWorld && { world: options.world }),
    ...(options.held && { held: true }),
    minutes,
    chainCallsPerHour: +(chainCalls.length * per).toFixed(1),
    unitsPerHour: +(chainCalls.reduce((sum, call) => sum + unitsOf(call.method), 0) * per).toFixed(1),
    rpcPerHour: tally(chainCalls, call => RPC_OF[call.method] ?? call.method),
    chainMethodsPerHour: tally(chainCalls),
    deliveryCallsPerHour: tally(deliveryCalls),
    fetchResultMaxPerHashPerHour: Math.max(0, ...Object.values(perHash)),
    fetchResultHashes: Object.keys(perHash).length,
  };
  const line = `RPC-UNREAD8 ${JSON.stringify(result)}`;
  console.log(line);
  const from = TRACE ? `RPC-UNREAD8-FROM ${market}${claimedWorld ? ` ${options.world}` : ""} ${JSON.stringify(Object.entries(tally(chainCalls, call => `${call.method} ${call.from}`)).slice(0, 40))}` : "";
  if (from) console.log(from);
  if (process.env.RPC_UNREAD8_OUT) appendFileSync(process.env.RPC_UNREAD8_OUT, line + "\n" + (from && from + "\n"));
  if (options.world === "short") return { result, paid, waiting, disputed, claimed, w, policy };
  await w.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return { result, paid, waiting, disputed, claimed, w, policy };
}

// 0.1.30 on this world (RPC_UNREAD8_MODE=measure on the 0.1.30 source): Market closed 596 calls (955 units) and 1,437
// delivery fetches an hour, 180 for each delivery (a pass every 20 s, held at the busy pace by the five paid jobs).
it("eight unreadable deliveries, Market closed: one hour of passes", async () => {
  const { result } = await measure("closed");
  if (!MEASURE) {
    // Each delivery is looked for at most 7 times in an hour (30 s, doubling); the passes go at the idle pace (5 min).
    // Measured 38 fetches, 50 chain calls and 12 balance reads; the bounds leave room for timing, far below 0.1.30.
    expect(result.fetchResultMaxPerHashPerHour).toBeLessThanOrEqual(8);
    expect(result.deliveryCallsPerHour.fetchResult ?? 0).toBeLessThanOrEqual(64);
    expect(result.chainCallsPerHour).toBeLessThanOrEqual(100);
    expect(result.chainMethodsPerHour.getBalances ?? 0).toBeLessThanOrEqual(15);
  }
}, 600_000);

// 0.1.30: Market open, 581 calls (940 units) and 1,437 delivery fetches an hour.
it("eight unreadable deliveries, Market open (panel every 20 s): one hour of passes", async () => {
  const { result } = await measure("open");
  if (!MEASURE) {
    expect(result.fetchResultMaxPerHashPerHour).toBeLessThanOrEqual(8);
    expect(result.deliveryCallsPerHour.fetchResult ?? 0).toBeLessThanOrEqual(64);
    // The panel's own reads (the overview every 20 s) stay as they were; the passes are the idle ones (measured 12
    // batches, 0.1.30: 180).
    expect(result.chainMethodsPerHour.readRawAccounts ?? 0).toBeLessThanOrEqual(20);
    expect(result.chainCallsPerHour).toBeLessThanOrEqual(180);
  }
}, 600_000);

// A refusal that names the daily limit (6 hours to 00:00 UTC): the wallet's own passes wait for it, an answer from the
// reserve does not end that, and the looks for the paid jobs' deliveries go on at their own waits (no chain read).
it("eight unreadable deliveries, Market closed, the daily limit reached: one hour held", async () => {
  const { result } = await measure("closed", 60, { held: true });
  if (!MEASURE) {
    // No full pass: no balance read, no history read, no batch of the jobs every 5 minutes.
    expect(result.chainMethodsPerHour.getBalances ?? 0).toBe(0);
    expect(result.chainMethodsPerHour.accountChanges ?? 0).toBe(0);
    // Only the readability looks due for the two deliveries waiting for review (hourly) read the chain.
    expect(result.chainCallsPerHour).toBeLessThanOrEqual(8);
  }
}, 600_000);

// Four requests taken by outside workers, nothing delivered yet. 0.1.30 read each one's claim once more on its own at
// every pass (#holdsClaim), though the pass's batch already held it: one getAccountInfo per job every 20 s.
it("four requests taken and not delivered yet: the claims come from the pass's batch", async () => {
  const { result } = await measure("closed", 60, { world: "claimed" });
  if (!MEASURE) {
    expect(result.chainMethodsPerHour.readAccountInfo ?? 0).toBe(0);
    expect(result.chainMethodsPerHour.readRawAccounts ?? 0).toBeGreaterThan(0);
  }
}, 600_000);

// In a hold, what money needs still goes: a request taken with an hour of review time is looked at every 10 minutes
// (a sixth of its review time, the longest a delivery may go unseen), a delivery made during the hold is seen, and
// when nothing was published for it the automatic change request is sent before its review time ends.
it("in a hold, an open job is still looked at every sixth of its review time, a delivery made then is seen and sent back", async () => {
  const { result, claimed, w } = await measure("closed", 60, { held: true, world: "short" });
  if (!MEASURE) {
    // No full pass; one batch read of the job each 10 minutes (and its clock with it).
    expect(result.chainMethodsPerHour.getBalances ?? 0).toBe(0);
    expect(result.chainMethodsPerHour.readRawAccounts ?? 0).toBeGreaterThanOrEqual(5);
    expect(result.chainMethodsPerHour.readRawAccounts ?? 0).toBeLessThanOrEqual(7);
  }
  const job = claimed[0]!;
  await job.deliver();
  await advanceBoth(w, 11 * 60_000);
  for (let settled = 0; settled < 3;) { settled += 1; await new Promise<void>(resolve => realTimeout(resolve, 150)); }
  expect((await w.wallet.listJobs({ role: "buying" }, true)).find(row => row.id === job.jobId)?.status).toBe("delivered");
  // Nothing was published for it: after the 10-minute settle time the change request goes, in the hold.
  await advanceBoth(w, 15 * 60_000);
  for (let settled = 0; settled < 3;) { settled += 1; await new Promise<void>(resolve => realTimeout(resolve, 150)); }
  expect((await w.wallet.listJobs({ role: "buying" }, true)).find(row => row.id === job.jobId)?.status).toBe("changes_requested");
}, 600_000);

// ---- what the waits keep ----

/** A world that counts the delivery fetches; the wallet's clock is moved by hand and passes are run by the test. */
async function fetchCounted() {
  const fetches: string[] = [];
  world = await startWorld({ services: services => new Proxy(services, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key !== "fetchResult" || typeof value !== "function") return value;
    return (input: { proofHashHex: string }, ...rest: unknown[]) => {
      fetches.push(input.proofHashHex);
      return (value as (...a: unknown[]) => unknown).call(target, input, ...rest);
    };
  } }) });
  return { w: world, fetchesOf: (hash: string) => fetches.filter(seen => seen === hash).length };
}

/** Passes every 20 s of the wallet's clock, as the busy pace would run them. */
async function passes(w: World, minutes: number, advanceChain = false) {
  for (let i = 0; i < minutes * 3; i++) {
    await w.wallet.tick();
    w.clock.now += 20_000;
    if (advanceChain) w.sandbox.advanceClock(20);
  }
}

it("a delivery never published: 10 looks by itself, then one a day; the person opening the job looks at once", async () => {
  const { w, fetchesOf } = await fetchCounted();
  const job = await hashOnly(w, 1, 24 * 3600);
  await passes(w, 6 * 60);
  // 30 s, 1, 2, 4, 8, 16, 32 minutes, then an hour: the tenth look about 3 hours after the first (183.5 minutes).
  expect(fetchesOf(job.hash)).toBe(10);
  const unread = await w.wallet.listJobs({ role: "buying" }, true);
  expect(unread.find(row => row.id === job.jobId)).toMatchObject({ status: "delivered", result: null, deliveryUnread: "unpublished" });
  // An agent's read of the job does not start the looks again.
  await w.wallet.getJob(job.jobId, false);
  await passes(w, 30);
  expect(fetchesOf(job.hash)).toBe(10);
  // Then one look a day: the eleventh a day after the tenth (at 1,623.5 minutes), none before.
  await passes(w, 1_623 - 390);
  expect(fetchesOf(job.hash)).toBe(10);
  await passes(w, 1);
  expect(fetchesOf(job.hash)).toBe(11);
  await passes(w, 60);
  expect(fetchesOf(job.hash)).toBe(11);
  // The person opens the job: a look at once, then the waits from 30 s again.
  await w.wallet.getJob(job.jobId, true);
  expect(fetchesOf(job.hash)).toBe(12);
  await passes(w, 2);
  expect(fetchesOf(job.hash)).toBe(14);
  // A wallet that starts again looks at its first pass.
  await w.wallet.close();
  w.wallet = await w.reopen();
  const before = fetchesOf(job.hash);
  await w.wallet.tick();
  expect(fetchesOf(job.hash)).toBe(before + 1);
}, 600_000);

it("a delivery published later is read at its next look; one waiting for review, after its looks went daily, at its hourly readability look", async () => {
  const { w, fetchesOf } = await fetchCounted();
  const early = await hashOnly(w, 1, 24 * 3600);
  const late = await hashOnly(w, 2, 24 * 3600);
  await w.wallet.tick();
  expect(fetchesOf(early.hash)).toBe(1);
  // Published 10 s after the first look: the next look (30 s after it) reads it.
  await early.publish();
  w.clock.now += 20_000;
  await w.wallet.tick();
  expect((await w.wallet.listJobs({ role: "buying" }, true)).find(row => row.id === early.jobId)?.result).toBeNull();
  w.clock.now += 20_000;
  await w.wallet.tick();
  const read = (await w.wallet.listJobs({ role: "buying" }, true)).find(row => row.id === early.jobId)!;
  expect(read.result).toMatchObject({ text: early.text, verified: true });
  expect(read.deliveryUnread).toBeUndefined();
  // Read once and kept: no more looks.
  const settled = fetchesOf(early.hash);
  await passes(w, 10);
  expect(fetchesOf(early.hash)).toBe(settled);
  // The other is published only after its looks went daily. The readability watch (0.1.29: every hour while it waits
  // for review) still looks; once it finds it readable, the next pass reads it.
  await passes(w, 6 * 60, true);
  expect(fetchesOf(late.hash)).toBe(10);
  await late.publish();
  await passes(w, 61, true);
  expect(fetchesOf(late.hash)).toBe(11);
  const shown = (await w.wallet.listJobs({ role: "buying" }, true)).find(row => row.id === late.jobId)!;
  expect(shown.result).toMatchObject({ text: late.text, verified: true });
  expect(shown.deliveryUnread).toBeUndefined();
}, 600_000);

it("a paid job's delivery published after its looks went daily is read at once when opened, or at its daily look, and tidied", async () => {
  const { w, fetchesOf } = await fetchCounted();
  const opened = await hashOnly(w, 4, 3600);
  const unopened = await hashOnly(w, 5, 3600);
  // Their review times ran out and both were paid (a keeper's auto-accept).
  w.sandbox.advanceClock(3600 + 600);
  const { treasury } = await readProtocolConfig(w.sandbox.chain);
  for (const job of [opened, unopened]) {
    await job.client.autoAcceptTaskResult({ task: job.task, worker: job.workerAgent, treasury, creator: w.wallet.mainAddress as Address,
      workerAuthority: job.worker.address, authority: job.worker });
  }
  await passes(w, 6 * 60);
  expect(fetchesOf(opened.hash)).toBe(10);
  expect(fetchesOf(unopened.hash)).toBe(10);
  const listed = async (id: string) => (await w.wallet.listJobs({ role: "buying" }, true)).find(row => row.id === id)!;
  expect(await listed(opened.jobId)).toMatchObject({ status: "paid", result: null });
  await opened.publish();
  await unopened.publish();
  await passes(w, 2 * 60);
  expect(fetchesOf(opened.hash)).toBe(10);
  expect((await listed(opened.jobId)).result).toBeNull();
  // The person opens one: read at once.
  const shown = await w.wallet.getJob(opened.jobId, true);
  expect(shown.result).toMatchObject({ text: opened.text, verified: true });
  expect(fetchesOf(opened.hash)).toBe(11);
  await passes(w, 2);
  // The other is read at its daily look (a day after its tenth look, at 1,623.5 minutes), then tidied: the rent of its
  // accounts goes back to the buyer.
  await passes(w, 1_623 - 482);
  expect(fetchesOf(unopened.hash)).toBe(10);
  const before = await w.balance(w.wallet.mainAddress);
  await passes(w, 2);
  expect(fetchesOf(unopened.hash)).toBe(11);
  expect((await listed(unopened.jobId)).result).toMatchObject({ text: unopened.text, verified: true });
  expect(await w.balance(w.wallet.mainAddress)).toBeGreaterThan(before);
}, 600_000);

it("a readable delivery is read at the first pass, once, as before", async () => {
  const { w, fetchesOf } = await fetchCounted();
  const job = await hashOnly(w, 3, 24 * 3600);
  await job.publish();
  await w.wallet.tick();
  expect(fetchesOf(job.hash)).toBe(1);
  expect((await w.wallet.getJob(job.jobId, true)).result).toMatchObject({ text: job.text, verified: true });
  await passes(w, 10);
  expect(fetchesOf(job.hash)).toBe(1);
}, 600_000);
