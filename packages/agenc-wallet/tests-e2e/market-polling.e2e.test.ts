// Cost the same wallet timers and panel reads as Desktop, using only the local program.
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findClaimPda, findCreateTaskHumanlessAuthorityRateLimitPda, findTaskJobSpecPda, findTaskSubmissionPda, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it, vi } from "vitest";
import type { Chain, RawAccount } from "../src/chain.js";
import { StateStore } from "../src/store.js";
import type { ChildHireRecord } from "../src/child-hire-store.js";
import { PollPolicy } from "../src/poll-policy.js";
import { readProtocolConfig } from "../src/market.js";
import { PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_ACCOUNT, PYTH_SOL_USD_FEED_ID, pythPrice } from "../src/pricing.js";
import { sha256Hex } from "../src/services.js";
import { ownerShown, approvedPost, confirmDecision, confirmPayout, REVIEW_ALLOWANCE, startWorld, type World } from "./harness.js";

const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const delay = setTimeout;
let batchCount = 0;
const settle = (ms = 10) => new Promise(resolve => delay(resolve, ms));
let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

function priceAccount() {
  const data = Buffer.alloc(101);
  data.set(Buffer.from("22f123639d7ef4cd", "hex"));
  data[40] = 1;
  data.set(Buffer.from(PYTH_SOL_USD_FEED_ID, "hex"), 41);
  data.writeBigInt64LE(100n, 73);
  data.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), 93);
  return { data, owner: PYTH_RECEIVER_PROGRAM, lamports: 1n };
}

type Counts = Record<string, number>;
function increment(counts: Counts, key: string, n = 1) { counts[key] = (counts[key] ?? 0) + n; }
function meter() {
  let methods: Counts = {}, singles: Counts = {}, batched: Counts = {};
  let last: Counts = {}, longestGapSecs: Counts = {};
  const transactions = new Map<Address, number>();
  const labels = new Map<string, string>([[CLOCK, "clock"], [PYTH_SOL_USD_ACCOUNT, "price"]]);
  const rents = new Map<number, Promise<bigint>>();
  const account = (counts: Counts, key: string) => {
    const label = labels.get(key) ?? "other";
    increment(counts, label);
    if (!/^(hire|(?:open|claimed|frozen|delivered|paid|third|changes)\d+)$/.test(label)) return;
    const now = Date.now();
    const previous = last[label];
    if (previous !== undefined) longestGapSecs[label] = Math.max(longestGapSecs[label] ?? 0, (now - previous) / 1000);
    last[label] = now;
  };
  // Accounts that are asked for in one moment go out in one request, as the connection sends them.
  let company = 0;
  const one = (address: string) => {
    if (company === 1) { increment(methods, "getAccountInfo", -1); increment(methods, "getMultipleAccounts"); }
    if (company++ === 0) { increment(methods, "getAccountInfo"); queueMicrotask(() => { company = 0; }); }
    account(singles, address);
  };
  const batch = (keys: readonly Address[]) => {
    batchCount++;
    increment(methods, "getMultipleAccounts", Math.ceil(keys.length / 100));
    for (const key of keys) account(batched, key);
  };
  return {
    labels, transactions,
    start() { methods = {}; singles = {}; batched = {}; last = {}; longestGapSecs = {}; },
    counts() { return { methods, singles, batched, longestGapSecs }; },
    transactionsRead: () => methods.getTransaction ?? 0,
    chain: (base: Chain): Chain => ({
      ...base,
      gpa: { getProgramAccounts(params: unknown) {
        increment(methods, "getProgramAccounts");
        return (base.gpa as unknown as { getProgramAccounts(p: unknown): Promise<unknown> }).getProgramAccounts(params);
      } } as Chain["gpa"],
      async readAccount(key) { one(key); return base.readAccount(key); },
      async readAccountInfo(key) { one(key); return base.readAccountInfo(key); },
      async readRawAccount(key) { one(key); return key === PYTH_SOL_USD_ACCOUNT ? priceAccount() : base.readRawAccount(key); },
      async clusterTime() { one(CLOCK); return base.clusterTime(); },
      async readRawAccounts(keys, slot) { batch(keys); return base.readRawAccounts(keys, slot); },
      async getBalances(keys) { batch(keys); return base.getBalances(keys); },
      async getBalance(key) { increment(methods, "getBalance"); return base.getBalance(key); },
      async getMinimumBalanceForRentExemption(bytes) {
        if (!rents.has(bytes)) {
          increment(methods, "getMinimumBalanceForRentExemption");
          rents.set(bytes, base.getMinimumBalanceForRentExemption(bytes));
        }
        return rents.get(bytes)!;
      },
      async accountChanges(...args) {
        increment(methods, "getSignaturesForAddress");
        const page = await base.accountChanges!(...args);
        increment(methods, "getTransaction", page.rows.length);
        return page;
      },
      async accountChange(...args) { increment(methods, "getTransaction"); return base.accountChange!(...args); },
      async reviewHistory(...args) {
        increment(methods, "getSignaturesForAddress");
        const page = await base.reviewHistory!(...args);
        // Price one transaction per signature involving this claim in the fixture.
        increment(methods, "getTransaction", transactions.get(args[1]) ?? 0);
        return page;
      },
    }),
  };
}

type State = "open" | "claimed" | "delivered" | "third" | "frozen" | "paid" | "changes";
async function post(w: World, state: State, label: string, labels: Map<string, string>, reviewWindowSecs = 86_400, transactions?: Map<Address, number>) {
  const { wallet, sandbox } = w;
  const job = await approvedPost(wallet, { request: `Write report ${label}.`, reward: { usdCents: 50 }, reviewWindowSecs,
    ...(state === "third" && { outputs: { requiredFiles: ["welcome.txt"], allowTextOnly: false } }) });
  const task = job.task as Address;
  labels.set(task, label);
  const [pointer] = await findTaskJobSpecPda({ task });
  const spec = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  const authority = await sandbox.market.fundedSigner();
  const client = sandbox.chain.clientFor(authority);
  const agentId = values.randomId32();
  await client.registerAgent({ authority, agentId, capabilities: 1n, endpoint: "https://worker.invalid", metadataUri: null, stakeAmount: 10_000_000n });
  const [worker] = await findAgentPda({ agentId });
  const [claim] = await findClaimPda({ task, bidder: worker });
  const [submission] = await findTaskSubmissionPda({ claim });
  labels.set(worker, label + ".worker");
  labels.set(claim, label + ".claim");
  labels.set(submission, label + ".submission");
  labels.set(await facade.findRejectionDisputeBondPda(task), label + ".bond");
  const take = () => client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: Uint8Array.from(spec.jobSpecHash) });
  const deliver = async (round = 1) => {
    const body = Buffer.from(`Report ${label}, round ${round}.`);
    const uploader = sandbox.services.resultUploader(authority)!;
    await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
    await client.submitTaskResult({ task, worker, claim, authority, proofHash: Buffer.from(sha256Hex(body), "hex"), resultData: new Uint8Array(64).fill(1) });
  };
  const autoPay = async () => {
    const { treasury } = await readProtocolConfig(sandbox.chain);
    await client.autoAcceptTaskResult({ task, worker, treasury, creator: wallet.mainAddress as Address, workerAuthority: authority.address, authority });
  };
  if (state !== "open") {
    await take();
    transactions?.set(claim, 1);
  }
  if (state !== "open" && state !== "claimed") {
    for (let round = 1; round <= (state === "third" ? 3 : 1); round++) {
      await deliver(round);
      await wallet.getJob(job.id, true);
      transactions?.set(claim, (transactions.get(claim) ?? 0) + 1);
      if (state === "changes" || state === "third" && round < 3) {
        await confirmDecision(wallet, job.id, "change");
        transactions?.set(claim, (transactions.get(claim) ?? 0) + 1);
      }
    }
    if (state === "paid") await confirmPayout(wallet, job.id);
    if (state === "frozen") await confirmDecision(wallet, job.id, "reject");
  }
  return { id: job.id, task, worker, take, deliver, autoPay };
}

async function panel(w: World, fresh: boolean) {
  await Promise.all([w.wallet.overview({ fresh }), w.wallet.approvalPage(), w.wallet.listJobs({ role: "buying" }, true),
    w.wallet.listJobs({ role: "working" }, true), w.wallet.listActivity(30)]);
  w.wallet.jobInbox();
  await w.wallet.businessStatus();
  await w.wallet.readPendingWork();
}

async function advance(w: World, seconds: number) {
  for (let i = 0; i < seconds; i += 5) {
    const before = batchCount;
    w.sandbox.advanceClock(5);
    await vi.advanceTimersByTimeAsync(5000);
    // Give native PDA derivations time to finish within this simulated
    // second, including when a policy change shifts the wake by a second.
    await settle(5);
    if (batchCount !== before || i % 20 === 15) await settle(110);
  }
}

// One frozen hire. The summaries cannot tell whether a purchase was made for
// another job. Exercise the unbatched supplier path and run the same hire
// without the journal link as a control (POLL_CONTROL=1).
async function frozenHire(w: World, labels: Map<string, string>) {
  const agent = await w.wallet.createAgent("Buyer");
  await w.wallet.setPolicy(agent.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });
  await w.wallet.fundAgent(agent.id, { usdCents: 300 });
  const { job } = await w.wallet.hire({ agentId: agent.id, listing: w.listing, request: "Write a haiku." });
  await w.sandbox.workOnce();
  const view = await w.wallet.getJob(job.id, true);
  await confirmDecision(w.wallet, job.id, "reject");
  const task = view.task as Address;
  const worker = view.provider as Address;
  const [claim] = await findClaimPda({ task, bidder: worker });
  labels.set(task, "hire");
  labels.set(worker, "hire.worker");
  labels.set(claim, "hire.claim");
  labels.set((await findTaskSubmissionPda({ claim }))[0], "hire.submission");
  labels.set(await facade.findRejectionDisputeBondPda(task), "hire.bond");
  return { id: job.id, task };
}

function supplierLink(w: World, id: string, parent: string) {
  // Seed just the link and a reconciled receipt. Neither funding nor
  // settlement is part of the timed interval.
  const store = StateStore.open(join(w.dataDir, "state.json"));
  store.update(state => {
    const job = state.jobs[id]!;
    job.idempotencyKey = "child/" + parent + "/hire";
    state.childHires = { [parent]: {
      view: { child: { jobId: id, task: job.task }, phase: "funded" },
      dispatch: { signature: job.signatures.hire!, outcome: "landed", fee: "5000" },
    } as ChildHireRecord };
  });
  store.close();
}

/** After this long nothing that just happened is looked at more often than the rest. */
const SETTLED_SECS = 31 * 60;

async function run(size: number) {
  const rpc = meter();
  let prices!: ReturnType<typeof pythPrice>;
  world = await startWorld({ config: { now: () => Date.now() }, chain: base => {
    const chain = rpc.chain(base);
    prices = pythPrice(chain, { now: () => Date.now() });
    return chain;
  } });
  const w = world;
  const mix: State[] = ["frozen", "frozen", "frozen", "frozen", "frozen", "third", "paid", "open", "open", "claimed"];
  if (size === 25) mix.push("delivered", "delivered", "delivered", "changes", "changes", "claimed", "claimed", "claimed",
    "open", "open", "open", "open", "open", "open", "open");
  const jobs = [await frozenHire(w, rpc.labels)];
  const control = process.env.POLL_CONTROL;
  for (const [index, state] of mix.entries()) {
    if (!index) continue;
    // The older claim's original review length is unknown. A short one
    // exercises the busy pass. POLL_CONTROL=long removes both assumptions.
    const secs = index === 9 && control !== "long" ? 1_500 : state === "third" ? 23_400 + SETTLED_SECS : 86_400;
    jobs.push(await post(w, state, state + index, rpc.labels, secs, rpc.transactions));
  }
  await w.wallet.close();
  if (!control) supplierLink(w, jobs[0]!.id, jobs[9]!.task);
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  vi.setSystemTime(await w.sandbox.chain.clusterTime() * 1000);
  const polls = new PollPolicy(() => Date.now());
  polls.set({ walletTickSeconds: 20, historySeconds: 300, visible: true, looking: true, backgroundPolling: true });
  w.wallet = await w.reopen({ polls, prices });
  w.wallet.start();
  await panel(w, true);
  await advance(w, 120);
  await settle(250);
  const rows = await w.wallet.listJobs({ role: "buying" }, true);
  const status: Counts = {};
  for (const row of rows) increment(status, row.status);
  expect(status).toEqual(size === 10
    ? { working: 1, waiting: 2, paid: 1, delivered: 1, in_review: 5 }
    : { working: 4, waiting: 9, paid: 1, delivered: 4, in_review: 5, changes_requested: 2 });
  // A job in hand and a fresh request are looked at more often at first. That is counted by itself below.
  await advance(w, SETTLED_SECS);
  // What happened before the wallet was opened is read once, a page of each account at every pass. It is no part of a day.
  for (let read = -1; read !== rpc.transactionsRead();) { read = rpc.transactionsRead(); await advance(w, 330); }
  for (const mode of size === 25 ? ["home"] : ["home", "job", "hidden"]) {
    const visible = mode !== "hidden";
    polls.set({ visible, looking: visible });
    rpc.start();
    if (mode === "job") {
      const id = jobs[5]!.id;
      await w.wallet.reviewRecord(id, undefined, { termsOnly: true });
      await w.wallet.reviewRecord(id);
    }
    const duration = Number(process.env.POLL_MINUTES ?? 60);
    for (let step = 0; step < 3 * duration; step++) {
      if (visible) await panel(w, false);
      await advance(w, 20);
    }
    await settle(200);
    const { methods, singles, batched, longestGapSecs } = rpc.counts();
    const costs: Counts = { getMultipleAccounts: 2, getTransaction: 2, getSignaturesForAddress: 2, getProgramAccounts: 5 };
    const hourly = Object.entries(methods).reduce((sum, [name, n]) => sum + n * (costs[name] ?? 1), 0) * 60 / duration;
    console.log("POLL", JSON.stringify({ size, mode, control, duration, hourly, daily: hourly * 24, methods, singles, longestGapSecs, batched }));
    expect.soft(batched.open7).toBeGreaterThan(0);
    expect.soft((batched.paid6 ?? 0) + (singles.paid6 ?? 0)).toBe(0);
    expect.soft(longestGapSecs.open7).toBeLessThanOrEqual(visible ? 65 : 305);
    expect.soft(longestGapSecs.claimed9).toBeLessThanOrEqual(visible ? 65 : 305);
    expect.soft(longestGapSecs.third5).toBeLessThanOrEqual(305);
    if (duration >= 45) expect.soft(longestGapSecs.hire).toBeGreaterThanOrEqual(895);
    expect.soft((batched.clock ?? 0) + (singles.clock ?? 0)).toBeLessThanOrEqual(Math.ceil(duration / 10) + (mode === "job" ? 5 : 0));
    expect.soft(batched["third5.worker"] ?? 0).toBeLessThanOrEqual(Math.ceil(duration / 10));
    // Include opening the record in the log. It is an owner request, outside the idle Home budget.
    if (mode !== "job") expect.soft(hourly * 24).toBeLessThan(size === 25 ? 8_000 : visible ? 4_000 : 2_000);
  }
}

it("keeps the buyer's Market Home, open job and hidden window within the daily budget", () => run(10), 480_000);
it("keeps 25 mixed jobs within the daily budget", () => run(25), 480_000);

async function startTimer(w: World, visible = true) {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  vi.setSystemTime(await w.sandbox.chain.clusterTime() * 1000);
  w.wallet.setPolls({ visible, looking: visible, walletTickSeconds: 20, historySeconds: 300 });
  w.wallet.start();
  await w.wallet.tick(); // join the initial pass
}

async function status(w: World, id: string) {
  return (await w.wallet.listJobs({ role: "buying" }, true)).find(job => job.id === id)?.status;
}

it("looks at a job in hand every 20 seconds for half an hour, then once a minute, and at a fresh request for a quarter of an hour", async () => {
  const rpc = meter();
  world = await startWorld({ config: { now: () => Date.now() }, chain: rpc.chain });
  const w = world;
  const job = await post(w, "claimed", "claimed1", rpc.labels, 86_400);
  await post(w, "open", "open1", rpc.labels, 86_400);
  await startTimer(w);
  const looks = async (minutes: number) => {
    rpc.start();
    await advance(w, minutes * 60);
    await settle(100);
    const { batched, longestGapSecs } = rpc.counts();
    return { claimed: batched.claimed1 ?? 0, open: batched.open1 ?? 0, gap: longestGapSecs };
  };
  const first = await looks(14);
  expect.soft(first.gap.claimed1).toBeLessThanOrEqual(25);
  expect.soft(first.gap.open1).toBeLessThanOrEqual(25);
  // One look covers both.
  expect.soft(first.claimed).toBeLessThanOrEqual(3 * 14 + 2);
  await advance(w, 120);
  const second = await looks(10);
  expect.soft(second.gap.claimed1).toBeLessThanOrEqual(25);
  expect.soft(second.open).toBeLessThanOrEqual(12);
  await advance(w, 6 * 60);
  const third = await looks(10);
  expect.soft(third.claimed).toBeLessThanOrEqual(12);
  expect.soft(third.gap.claimed1).toBeLessThanOrEqual(65);
  // Something happened: it was sent in, so the ordinary pace of a delivery holds.
  await job.deliver();
  await advance(w, 60);
  await settle(250);
  expect(await status(w, job.id)).toBe("delivered");
}, 240_000);

it("sees a delivery on Home in 25 seconds and another while hidden in a minute", async () => {
  const rpc = meter();
  world = await startWorld({ config: { now: () => Date.now() }, chain: rpc.chain });
  const w = world;
  const first = await post(w, "claimed", "first", rpc.labels);
  const second = await post(w, "open", "second", rpc.labels);
  await startTimer(w);
  await first.deliver();
  await advance(w, 25);
  await settle(250);
  expect.soft(await status(w, first.id)).toBe("delivered");
  w.wallet.setPolls({ visible: false, looking: false });
  rpc.start();
  await second.take();
  await second.deliver();
  await advance(w, 65);
  await settle(250);
  expect(await status(w, second.id)).toBe("delivered");
  // One check in a minute. It found a worker, so it read the job once more with that worker's accounts, in one request.
  expect(rpc.counts().batched.second).toBe(2);
  expect(rpc.counts().singles.second ?? 0).toBe(0);
}, 90_000);

it("sees an automatic payment just after the third delivery's deadline and stops reading the closed job", async () => {
  const rpc = meter();
  world = await startWorld({ config: { now: () => Date.now() }, chain: rpc.chain });
  const w = world;
  const third = await post(w, "third", "third", rpc.labels, 945);
  await startTimer(w, false);
  rpc.start();
  await advance(w, 940);
  expect(await status(w, third.id)).toBe("delivered");
  expect.soft(rpc.counts().batched.third ?? 0).toBeLessThanOrEqual(4);
  w.sandbox.advanceClock(6);
  await third.autoPay();
  await vi.advanceTimersByTimeAsync(10_000);
  await settle(800);
  expect.soft(await status(w, third.id)).toBe("paid");
  rpc.start();
  await advance(w, 620);
  expect((rpc.counts().batched.third ?? 0) + (rpc.counts().singles.third ?? 0)).toBeLessThanOrEqual(1);
}, 120_000);

it("looks for an absent task at the idle pace, excludes failed batches and lets an owner refresh recover it", async () => {
  let key: Address | undefined;
  let attempts = 0;
  let offline = true;
  const polls = new PollPolicy(() => Date.now());
  let probes = 0;
  world = await startWorld({ config: { polls, now: () => Date.now() }, chain: base => ({
    ...base,
    async clusterTime() {
      if (polls.backingOff()) {
        probes++;
        polls.noteAnswer(Date.now());
      }
      return base.clusterTime();
    },
    async readRawAccounts(keys, slot) {
      if (offline && key && keys.includes(key)) {
        attempts++;
        if (attempts === 1) throw new Error("timeout");
        return (await base.readRawAccounts(keys, slot)).map((row, i) => keys[i] === key ? null : row);
      }
      return base.readRawAccounts(keys, slot);
    },
  }) });
  const w = world;
  const job = await post(w, "open", "missing", new Map());
  await post(w, "open", "live", new Map());
  key = job.task;
  await startTimer(w);
  await advance(w, 910);
  // The failed batch, two looks close together, then one every five minutes.
  expect.soft(attempts).toBe(6);
  expect(await status(w, job.id)).toBe("waiting");
  // A different job can end a rate-limit pause. The recovery pass
  // must still leave the absent task to its own pace.
  polls.noteRefusal(60_000);
  await advance(w, 10);
  expect(probes).toBe(1);
  expect.soft(attempts).toBe(6);
  offline = false;
  await job.take();
  expect((await w.wallet.getJob(job.id, true)).status).toBe("working");
  await job.deliver();
  await advance(w, 60);
  await settle(250);
  expect(await status(w, job.id)).toBe("delivered");
}, 90_000);

it("sees a delivery by itself after two looks that did not find the job", async () => {
  let key: Address | undefined, hidden = 2;
  const see = (keys: readonly Address[], rows: (RawAccount | null)[]) => {
    if (key === undefined || hidden === 0 || !keys.includes(key)) return rows;
    hidden--;
    return rows.map((row, i) => keys[i] === key ? null : row);
  };
  world = await startWorld({ config: { now: () => Date.now() }, chain: base => ({
    ...base,
    async readRawAccount(account) { return see([account], [await base.readRawAccount(account)])[0]!; },
    async readRawAccounts(keys, slot) { return see(keys, await base.readRawAccounts(keys, slot)); },
  }) });
  const w = world;
  const job = await post(w, "claimed", "hidden", new Map());
  key = job.task;
  await startTimer(w);
  await advance(w, 90);
  expect(hidden).toBe(0);
  await job.deliver();
  await advance(w, 300);
  await settle(250);
  expect(await status(w, job.id)).toBe("delivered");
}, 90_000);

it("an owner's payment passes a stalled background batch and its late answer cannot undo payment", async () => {
  let stall = false;
  let arrived!: () => void, resume!: () => void;
  const waiting = new Promise<void>(resolve => { arrived = resolve; });
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  world = await startWorld({ config: { now: () => Date.now() }, chain: base => ({
    ...base,
    async readRawAccounts(keys, slot) {
      const rows = await base.readRawAccounts(keys, slot);
      if (stall) {
        stall = false;
        arrived();
        await blocked;
      }
      return rows;
    },
  }) });
  const w = world;
  const job = await post(w, "delivered", "review", new Map());
  const { quote } = await w.wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  const shown = await ownerShown(w.wallet, job.id, quote!);
  stall = true;
  w.wallet.start();
  try {
    await waiting;
    const paid = w.wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, shown);
    expect((await Promise.race([paid, settle(10_000).then(() => null)]))?.status).toBe("paid");
  } finally { resume(); }
  await w.wallet.tick();
  expect(await status(w, job.id)).toBe("paid");
}, 60_000);

it("a daily hold stops optional Home reads, including prices and posting costs", async () => {
  const rpc = meter();
  const polls = new PollPolicy(() => Date.now());
  world = await startWorld({ config: { now: () => Date.now() }, chain: rpc.chain });
  const w = world;
  await post(w, "frozen", "frozen", rpc.labels);
  await w.wallet.close();
  w.wallet = await w.reopen({ polls, prices: pythPrice(rpc.chain(w.sandbox.chain), { now: () => Date.now() }) });
  await startTimer(w);
  await panel(w, true);
  await settle(100);
  polls.noteRefusal(3600_000);
  rpc.start();
  w.sandbox.advanceClock(1200);
  await vi.advanceTimersByTimeAsync(1200_000);
  await panel(w, false);
  await settle(100);
  expect(rpc.counts().methods).toEqual({});
}, 60_000);

it("reuses permanent posting records between overviews while direct quotes still read them", async () => {
  const rpc = meter();
  world = await startWorld({ chain: rpc.chain });
  const w = world, [record] = await findCreateTaskHumanlessAuthorityRateLimitPda({ creator: w.wallet.mainAddress as Address });
  rpc.labels.set(record, "record");
  await post(w, "frozen", "frozen", rpc.labels);
  await w.wallet.overview();
  await settle(150);
  rpc.start();
  w.clock.now += 11 * 60_000;
  await w.wallet.overview();
  await settle(150);
  expect.soft(rpc.counts().methods.getAccountInfo ?? 0).toBe(0);
  expect.soft(rpc.counts().singles.record ?? 0).toBe(0);
  await w.wallet.quotePost({ request: "Write another report.", reward: { usdCents: 50 } });
  expect(rpc.counts().singles.record).toBeGreaterThan(0);
}, 60_000);

it("refunds a frozen job just after its dispute window without a panel refresh, then retires it", async () => {
  const rpc = meter();
  world = await startWorld({ config: { now: () => Date.now() }, chain: rpc.chain });
  const w = world;
  const job = await post(w, "frozen", "frozen", rpc.labels);
  // Start close enough to expiry that even the first ordinary hidden pass
  // would be late. Only look at the journal. Opening a job can advance it.
  w.sandbox.advanceClock(72 * 3600 - 35);
  await startTimer(w, false);
  rpc.start();
  await advance(w, 35);
  expect(await status(w, job.id)).toBe("in_review");
  await advance(w, 5);
  await settle(750);
  expect(await status(w, job.id)).toBe("refunded");
  rpc.start();
  await advance(w, 930);
  expect((rpc.counts().batched.frozen ?? 0) + (rpc.counts().singles.frozen ?? 0)).toBeLessThanOrEqual(1);
}, 60_000);
