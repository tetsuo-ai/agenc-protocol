// 0.1.30 rpc cuts: calls, units and bytes at the stand-in connection per 10 minutes, for three states. With RPC_CUTS_MODE=measure
// the test only prints (and appends to RPC_CUTS_OUT); the same file runs on the 0.1.29 source and on the cut source.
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
import { appendFileSync } from "node:fs";
import { setEarnWithApproval } from "./harness.js";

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


const MEASURE = process.env.RPC_CUTS_MODE === "measure";
const executor = { argv: [process.execPath, "-e", "process.stdout.write('A friendly line.')", "{prompt}"],
  mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30_000 };

/** The size of an answer as JSON would carry it: byte arrays as base64, big numbers as text. */
function sizeOf(value: unknown): number {
  let total = 0;
  const walk = (item: unknown): void => {
    if (item === null || item === undefined) { total += 4; return; }
    if (item instanceof Uint8Array) { total += Math.ceil(item.length * 4 / 3) + 2; return; }
    if (typeof item === "bigint") { total += String(item).length + 2; return; }
    if (typeof item === "string") { total += item.length + 2; return; }
    if (typeof item !== "object") { total += String(item).length; return; }
    for (const [key, inner] of Object.entries(item)) { total += key.length + 4; walk(inner); }
  };
  walk(value);
  return total;
}
/** The proxy's units: getProgramAccounts 5, a batch read 2, one account 1. */
const unitsOf = (method: string): number => method === "getProgramAccounts" ? 5 : /^(readRawAccounts|getBalances)$/.test(method) ? 2 : 1;

interface Seen { method: string; bytes: number }
let seen: Seen[] = [];
let tracing = false;

async function advanceBoth(w: World, ms: number, each?: () => Promise<void>) {
  for (let left = ms; left > 0; left -= 5_000) {
    w.sandbox.advanceClock(5);
    await vi.advanceTimersByTimeAsync(Math.min(5_000, left));
    await new Promise<void>(resolve => realTimeout(resolve, 3));
    await each?.();
  }
}

/** A task that is open on the chain but has no job-spec pin, so the storefront's index (hasJobSpec=true) never lists it. */
async function hiddenOpenTask(w: World) {
  const { sandbox } = w;
  const buyer = await sandbox.market.fundedSigner();
  const client = sandbox.chain.clientFor(buyer);
  const agentId = values.randomId32();
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  await client.registerAgent({ authority: buyer, agentId, capabilities: 1n, endpoint: "https://hidden.invalid", metadataUri: null, stakeAmount: minAgentStake });
  const [creatorAgent] = await findAgentPda({ agentId });
  const now = BigInt(await sandbox.chain.clusterTime());
  await client.send([await facade.createTask({
    authority: buyer, creator: buyer, creatorAgent, taskId: values.randomId32(), requiredCapabilities: 1n,
    description: (await values.canonicalJobSpecHash({ title: "hidden", instructions: "no pin" })).bytes.length ? Uint8Array.from([...(await values.canonicalJobSpecHash({ title: "hidden", instructions: "no pin" })).bytes, ...new Uint8Array(32)]) : new Uint8Array(64), rewardAmount: 20_000_000n, maxWorkers: 1, deadline: now + 36_000n, taskType: 0,
    constraintHash: null, minReputation: 0, rewardMintArg: null,
  })]);
}

type State = "closed-no-job" | "closed-unreadable" | "open-no-job" | "open-unreadable";

/** One state for `minutes` of fake time; calls, units and bytes per 10 minutes. */
async function measureState(state: State, minutes = 20) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  seen = [];
  const sized = ((config: { payload: { method: string } }) => {
    if (tracing && process.env.RPC_TRACE === config.payload.method) appendFileSync("/tmp/j130trace.txt", "TRACE " + new Error("x").stack + "\n");
    return (connection.base as never as (c: unknown) => Promise<unknown>)(config)
      .then(result => { seen.push({ method: config.payload.method, bytes: sizeOf(result) }); return result; });
  }) as never;
  const earnOn = state === "open-no-job";
  const shared = { enabled: true, probe: () => ({ keys: async () => [] as string[] }) } as never;
  world = await startWorld({
    config: { now: () => Date.now(), ...(earnOn && { shared }) },
    chain: chain => chainThrough(chain, () => sized),
    ...(earnOn && { earn: { executor, checkExecutionReady: async () => {} } as never }),
  });
  const w = world;
  if (state === "closed-unreadable" || state === "open-unreadable") await unreadableDelivery(w, 3.5 * 3600);
  if (earnOn) {
    for (const name of ["Writer", "Painter"]) {
      const agent = await w.wallet.createAgent(name);
      await setEarnWithApproval(w.wallet, agent.id, true, 10);
    }
    await hiddenOpenTask(w);
  }
  await w.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const policy = new PollPolicy(() => Date.now());
  policy.set(state === "open-no-job" || state === "open-unreadable" ? { looking: true } : { looking: false, visible: false, backgroundPolling: true });
  w.wallet = await w.reopen({ polls: policy });
  w.wallet.start();
  // Desktop's panel asks for the overview every 20 s while Market is on screen.
  const panel = state === "open-no-job" || state === "open-unreadable" ? async () => { if (Date.now() % 20_000 < 5_000) await w.wallet.overview({}); } : undefined;
  await advanceBoth(w, 120_000, panel);
  for (let before = -1; before !== seen.length;) { before = seen.length; await new Promise<void>(resolve => realTimeout(resolve, 150)); }
  seen = [];
  tracing = true;
  await advanceBoth(w, minutes * 60_000, panel);
  tracing = false;
  const per = 10 / minutes;
  const methods: Record<string, number> = {};
  for (const { method } of seen) methods[method] = (methods[method] ?? 0) + 1;
  const result = {
    state,
    calls: +(seen.length * per).toFixed(1),
    units: +(seen.reduce((sum, call) => sum + unitsOf(call.method), 0) * per).toFixed(1),
    bytes: Math.round(seen.reduce((sum, call) => sum + call.bytes, 0) * per),
    methods: Object.fromEntries(Object.entries(methods).map(([name, count]) => [name, +(count * per).toFixed(1)])),
  };
  const line = `RPC-CUTS ${JSON.stringify(result)}`;
  console.log(line);
  if (process.env.RPC_CUTS_OUT) appendFileSync(process.env.RPC_CUTS_OUT, line + "\n");
  await w.wallet.close();
  world = undefined;
  vi.useRealTimers();
  return result;
}

// Bounds of the cut source per 10 minutes (the 0.1.29 numbers are in REPORT.md).
it("count: Market closed, no job", async () => {
  const r = await measureState("closed-no-job");
  if (!MEASURE) {
    // Two passes in 10 minutes; the balances are read at the first only (30 minute rule), no clock, no job batch.
    expect(r.methods.getBalances ?? 0).toBeLessThanOrEqual(1);
    expect(r.calls).toBeLessThanOrEqual(2);
  }
}, 600_000);

it("count: Market closed, one unreadable delivery under watch", async () => {
  const r = await measureState("closed-unreadable");
  if (!MEASURE) {
    expect(r.methods.clusterTime ?? 0).toBeLessThanOrEqual(2);
  }
}, 600_000);

it("count: Market open, two earning agents, no job, an open task the index never lists", async () => {
  const r = await measureState("open-no-job");
  if (!MEASURE) {
    // The scan reads the full group once in 15 minutes at most, not at every sweep.
    expect(r.methods.getProgramAccounts ?? 0).toBeLessThanOrEqual(6);
    expect(r.methods.getBalances ?? 0).toBeLessThanOrEqual(6);
  }
}, 600_000);

it("count: Market open, one unreadable delivery under watch (busy pace, panel every 20 s)", async () => {
  const r = await measureState("open-unreadable");
  if (!MEASURE) {
    // 0.1.29 read the clock 4.5 times in 10 minutes here; under load the fake second can run on between the batch and a
    // step, which makes the 1 s age rule read again, so the bound is 3 and not 0.
    expect(r.methods.clusterTime ?? 0).toBeLessThanOrEqual(3);
    expect(r.methods.getBalances ?? 0).toBeLessThanOrEqual(8);
  }
}, 600_000);

// ---- the money moments with the cuts on, and what each cut must keep ----

/** A world whose reads are counted by method; real timers, passes run by the test. */
async function countedWorld(extra: Partial<NonNullable<Parameters<typeof startWorld>[0]>> = {}) {
  const calls: Array<{ method: string; keys?: string[] }> = [];
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  const w = await startWorld({
    chain: chain => {
      const through = chainThrough(chain, () => ((config: { payload: { method: string } }) => { calls.push({ method: config.payload.method }); return (connection.base as never as (c: unknown) => Promise<unknown>)(config); }) as never);
      return new Proxy(through, { get(target, key) {
        if (key !== "readRawAccounts") return Reflect.get(target, key, target);
        return (keys: readonly string[], ...rest: unknown[]) => { const out = (target.readRawAccounts as (...a: unknown[]) => Promise<unknown>)(keys, ...rest); calls.at(-1)!.keys = [...keys]; return out; };
      } });
    },
    ...extra,
  });
  world = w;
  return { w, calls, count: (method: string) => calls.filter(call => call.method === method).length };
}

it("cut 6: the overview's balances are kept 120 s; a fresh ask, a spend and a pass read at once", async () => {
  const { w, calls } = await countedWorld();
  const balanceReads = () => calls.filter(call => call.method === "getBalances" ||
    (call.method === "readRawAccounts" && call.keys?.includes(w.wallet.mainAddress))).length;
  let now = 1_800_000_000_000;
  w.clock.now = now;
  await w.wallet.overview({ fresh: true });
  const first = balanceReads();
  for (const gap of [20, 40, 60, 80, 100, 118]) { w.clock.now = now + gap * 1000; await w.wallet.overview({}); }
  expect(balanceReads()).toBe(first);   // the 20 s panel timer costs nothing inside 120 s
  w.clock.now = now + 121_000;
  await w.wallet.overview({});
  expect(balanceReads()).toBe(first + 1);
  await w.wallet.overview({ fresh: true });   // Refresh, window shown
  expect(balanceReads()).toBe(first + 2);
  const agent = await w.wallet.createAgent("Spender");
  const beforeSpend = balanceReads();
  await w.wallet.fundAgent(agent.id, { usdCents: 100 });   // a spend ends the kept figure: the figure after it is read again
  const view = await w.wallet.overview({});
  expect(balanceReads()).toBeGreaterThan(beforeSpend);
  expect(view.agents.find(a => a.id === agent.id)?.balance.lamports).not.toBe("0");
});

it("cut 3: a pass keeps what the overview read of an agent's registration (10 minutes), a fresh overview and a state change read it again", async () => {
  const { w, count } = await countedWorld({ earn: { executor, checkExecutionReady: async () => {} } as never });
  const agent = await w.wallet.createAgent("Writer");
  await setEarnWithApproval(w.wallet, agent.id, true, 10);
  await w.wallet.tick();   // a first pass notes the opening deposit, which ends what an overview kept
  await w.wallet.overview({ fresh: true });
  const first = count("readAccountInfo");
  await w.wallet.tick();
  await w.wallet.overview({});
  await w.wallet.tick();
  await w.wallet.overview({});
  // 0.1.29 read the registration again after every pass (here: 2 more reads).
  expect(count("readAccountInfo")).toBe(first);
  w.clock.now += 5 * 60_000 + 1;
  await w.wallet.overview({});
  expect(count("readAccountInfo")).toBe(first);
  w.clock.now += 5 * 60_000;
  await w.wallet.overview({});
  expect(count("readAccountInfo")).toBeGreaterThan(first);
  // A change of state (the agent stops earning) ends it at once.
  await setEarnWithApproval(w.wallet, agent.id, false);
  const view = await w.wallet.overview({});
  expect(view.agents.find(a => a.id === agent.id)?.earn.enabled).toBe(false);
}, 120_000);

it("cut 2: an idle pass reads the balances at most every 30 minutes; a deposit is seen by the next pass after a fresh overview, or by the 30 minute read", async () => {
  const { w, count } = await countedWorld();
  const pass = async (minutes: number) => { w.clock.now += minutes * 60_000; await w.wallet.tick(); };
  await w.wallet.tick();   // the first pass notes the opening deposit, which makes the next pass read once more
  await pass(5);
  const first = count("getBalances");
  expect(first).toBe(2);
  for (const gap of [5, 5, 5, 5, 5]) await pass(gap);
  expect(count("getBalances")).toBe(first);   // 25 minutes of idle passes: no balance read
  // A deposit, then the window is shown (a fresh overview saw a new figure): the next pass reads and notes it.
  w.sandbox.fund(w.wallet.mainAddress, 777_000n);
  await w.wallet.overview({ fresh: true });
  const afterWindow = count("getBalances");
  await pass(5);
  expect(count("getBalances")).toBe(afterWindow + 1);
  expect(w.wallet.moneyHistory().rows).toContainEqual(expect.objectContaining({ kind: "deposit", delta: "777000" }));
  await pass(5);   // the deposit just noted makes this pass read once more; after it the 30 minutes run again
  // A deposit nobody asked about is seen by the first pass at or after 30 minutes.
  w.sandbox.fund(w.wallet.mainAddress, 555_000n);
  for (let i = 0; i < 5; i++) await pass(5);
  expect(w.wallet.moneyHistory().rows).not.toContainEqual(expect.objectContaining({ delta: "555000" }));
  await pass(5 + 1);
  expect(w.wallet.moneyHistory().rows).toContainEqual(expect.objectContaining({ kind: "deposit", delta: "555000" }));
}, 120_000);

it("cut 2: a pass with open work reads the balances at every pass, as before", async () => {
  const { w, count } = await countedWorld();
  await unreadableDelivery(w, 3.5 * 3600);
  await w.wallet.tick();
  const first = count("getBalances");
  for (let i = 0; i < 3; i++) { w.clock.now += 5 * 60_000; await w.wallet.tick(); }
  expect(count("getBalances")).toBe(first + 3);
}, 120_000);

it("cut 4: one clock sample in ten minutes covers the job batches without separate reads", async () => {
  const { w, calls, count } = await countedWorld({ config: { now: () => Date.now() } });
  const job = await unreadableDelivery(w, 3.5 * 3600);
  await w.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const policy = new PollPolicy(() => Date.now());
  policy.set({ looking: false, visible: false, backgroundPolling: true });
  const services = w.sandbox.services;
  w.wallet = await w.reopen({ polls: policy, services: {
    ...services,
    probeDelivery: async input => {
      const answer = await services.probeDelivery!(input);
      calls.push({ method: "deliveryAnswer" });
      return answer;
    },
  } });
  w.wallet.start();
  await advanceBoth(w, 60_000);
  for (let before = -1; before !== calls.length;) { before = calls.length; await new Promise<void>(resolve => realTimeout(resolve, 150)); }
  calls.length = 0;
  await advanceBoth(w, 11 * 60_000);
  const batches = calls.filter(call => call.method === "readRawAccounts" && call.keys?.includes(job.task!));
  expect(batches.length).toBeGreaterThanOrEqual(2);
  expect(batches.filter(batch => batch.keys?.includes("SysvarC1ock11111111111111111111111111111111"))).toHaveLength(1);
  // Only the look may read the clock separately, once immediately after the answer if the batch sample is stale.
  expect(count("deliveryAnswer")).toBe(1);
  for (const [i, call] of calls.entries()) {
    if (call.method === "clusterTime") expect(calls[i - 1]?.method).toBe("deliveryAnswer");
  }
}, 120_000);

it("rpcfix 4: a deposit history read that fails is tried again at the next idle pass, not 30 minutes later", async () => {
  const failing = { on: false };
  const { w, calls } = await countedWorld({ chain: chain => new Proxy(chain, { get(target, key) {
    if (key === "accountChanges" && (target as { accountChanges?: unknown }).accountChanges) {
      // A page the wallet cannot record (its amount is not a number): the history read throws, as a failed store write would.
      return (...args: unknown[]) => { if (failing.on) { calls.push({ method: "accountChanges-failed" }); return { rows: [{ signature: "bad", delta: "x", payerFee: "0", externalSender: "Outsider1111111111111111111111111111111111" }], end: true }; } return (target as never as Record<string, (...a: unknown[]) => unknown>).accountChanges!(...args); };
    }
    return Reflect.get(target, key, target);
  } }) });
  const pass = async (minutes: number) => { w.clock.now += minutes * 60_000; await w.wallet.tick().catch(() => undefined); };
  await w.wallet.tick();
  await pass(5);
  await pass(5);
  await w.wallet.overview({ fresh: true });
  failing.on = true;
  w.sandbox.fund(w.wallet.mainAddress, 321_000n);
  await w.wallet.overview({ fresh: true });
  await pass(5);   // the balance read works, the history read fails
  expect(calls.filter(call => call.method === "accountChanges-failed").length).toBeGreaterThan(0);
  failing.on = false;
  await pass(5);   // the next idle pass, 5 minutes later: the history is read again
  expect(w.wallet.moneyHistory().rows).toContainEqual(expect.objectContaining({ kind: "deposit", delta: "321000" }));
}, 120_000);
