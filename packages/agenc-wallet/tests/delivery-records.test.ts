import { runMarketTool } from "../src/client/tools.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getAddressDecoder } from "@solana/kit";
import { emptyState, loadState, saveState } from "@tetsuo-ai/agenc-worker";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectWallet } from "../src/client/socket-client.js";
import { serveWallet } from "../src/server.js";
import type { Chain } from "../src/chain.js";
import { EarnHost } from "../src/earn.js";
import type { JobOnChain } from "../src/market.js";
import { PollPolicy } from "../src/poll-policy.js";
import { RpcBusyError } from "../src/rpc-limit.js";
import { WalletError } from "../src/errors.js";
import { fixedPrice } from "../src/pricing.js";
import type { MarketServices } from "../src/services.js";
import { MAX_WORK_RECORD_CACHE_BYTES, StateStore, type JobRecord } from "../src/store.js";
import { AgencWallet, type WalletConfig } from "../src/wallet.js";

const mocks = vi.hoisted(() => ({ inspect: vi.fn(), turnDown: vi.fn(), tidy: vi.fn(async () => null) }));
vi.mock("../src/market.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/market.js")>(),
  inspectJob: mocks.inspect,
  inspectTurnDown: mocks.turnDown,
  sendTidy: mocks.tidy,
}));
const NOW = 1_800_000_000_000;
const HASH = "ab".repeat(32);
const TASK = "7Z9CYgQ4ytmGHW9a8qr998CiS6DJn7wdeWcCNQFBAGid";
const URI = `https://artifacts.example/artifacts/${HASH}`;
const folders: string[] = [];
const wallets: AgencWallet[] = [];

afterEach(async () => {
  for (const wallet of wallets.splice(0)) await wallet.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
  mocks.inspect.mockReset();
  mocks.turnDown.mockReset();
  mocks.tidy.mockClear();
});

function job(patch: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "job_test", role: "buying", agentId: "", createdAt: NOW, updatedAt: NOW,
    idempotencyKey: null, listing: TASK, providerAgent: TASK, title: "A delivery",
    request: "Write a report.", acceptance: ["Include sources."], priceLamports: "2000000",
    expectedVersion: "1", listingSpecHashHex: HASH, payer: "main", taskIdHex: HASH,
    task: TASK, jobSpec: {}, jobSpecHashHex: HASH, jobSpecUri: null, phase: "active",
    hireAttemptAt: null, hiredAt: NOW, chainStatus: "pending_validation", deadline: null,
    reviewDeadlineAt: NOW / 1000 + 86400, autoRefundAt: null, outcome: null,
    changesRequested: false, result: null, rating: null, tidied: false, signatures: {},
    changes: [], error: null, providerRecorded: true, ...patch,
  };
}

function chainJob(status: JobOnChain["status"] = "pending_validation"): JobOnChain {
  return {
    status, deadline: 0, rewardLamports: 2000000n, workers: 1, completions: 1,
    turnDown: null, closed: false,
    submission: { address: TASK as never, status: status === "completed" ? 2 : 1, proofHashHex: HASH,
      resultData: new TextEncoder().encode("artifact pointer"), reviewDeadlineAt: NOW / 1000 + 86400, submissionCount: 1 },
  };
}

async function fixture(entries: JobRecord[] = [job()]) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "delivery-records-"));
  folders.push(dataDir);
  const clock = { now: NOW };
  const fetchResult = vi.fn<MarketServices["fetchResult"]>(async () => ({ bytes: new TextEncoder().encode("Complete work."), uri: URI }));
  const chain = {
    network: "sandbox", transferFeeLamports: 5000n,
    getMinimumBalanceForRentExemption: async () => 0n,
    getBalances: async (list: unknown[]) => list.map(() => 0n),
    getBalance: async () => 0n,
    clientFor: () => ({}),
    readAccount: async () => null,
    readAccountInfo: async () => null,
    clusterTime: async () => clock.now / 1000,
  } as unknown as Chain;
  const log = vi.fn();
  const config: WalletConfig = {
    log,
    dataDir, chain, unlockSecret: randomBytes(32), now: () => clock.now,
    services: { fetchResult } as unknown as MarketServices, prices: fixedPrice(100),
  };
  let wallet = await AgencWallet.open(config);
  const agent = await wallet.createAgent("Seller");
  await wallet.close();
  StateStore.open(path.join(dataDir, "state.json"), NOW).update((draft) => {
    for (const entry of entries) draft.jobs[entry.id] = entry;
  });
  wallet = await AgencWallet.open(config);
  wallets.push(wallet);
  mocks.inspect.mockResolvedValue(chainJob());
  return { wallet, agent, clock, dataDir, config, chain, fetchResult, log,
    async reopen() {
      await wallet.close();
      wallet = await AgencWallet.open(config);
      wallets.push(wallet);
      return wallet;
    },
  };
}

describe("records removed during a chain read", () => {
  const id = "__proto__";

  it("leaves inherited fundingUnknown alone when a restored job disappears", async () => {
    const f = await fixture([]);
    const store = StateStore.open(path.join(f.dataDir, "state.json"), NOW);
    store.update(state => {
      state.jobs = { [id]: job({ id, hiredAt: null, fundingUnknown: true }) };
    });
    vi.spyOn(StateStore, "open").mockReturnValueOnce(store);
    const read = vi.fn(async () => {
      store.update(state => { delete state.jobs[id]; });
      return null;
    });
    f.chain.readAccountInfo = read;
    const wallet = await f.reopen();
    // A deletion on an empty prototype would otherwise be invisible.
    Object.defineProperty(Object.prototype, "fundingUnknown", { configurable: true, value: true });
    try {
      await wallet.tick();
      expect(read).toHaveBeenCalled();
      expect(Object.hasOwn(Object.prototype, "fundingUnknown")).toBe(true);
    } finally {
      Reflect.deleteProperty(Object.prototype, "fundingUnknown");
    }
  });

  it("leaves inherited receiptRetry and receipt alone when a review intent disappears", async () => {
    const f = await fixture([]);
    const store = StateStore.open(path.join(f.dataDir, "state.json"), NOW);
    const receipt = { signature: "pending", lastValidBlockHeight: "1" };
    store.update(state => {
      state.reviewIntents = { [id]: {
        payer: f.wallet.mainAddress, agentId: null, rate: null, quoteId: "review", action: "approve",
        createdAt: NOW, hashes: [], confirmed: false, receipt,
      } };
    });
    vi.spyOn(StateStore, "open").mockReturnValueOnce(store);
    const outcome = vi.fn(async () => {
      store.update(state => { delete state.reviewIntents![id]; });
      return "failed" as const;
    });
    f.chain.reviewSendOutcome = outcome;
    const wallet = await f.reopen();
    Object.defineProperties(Object.prototype, {
      receipt: { configurable: true, value: receipt },
      receiptRetry: { configurable: true, value: null },
    });
    try {
      await wallet.tick();
      expect(outcome).toHaveBeenCalledWith(receipt);
      expect.soft(Object.hasOwn(Object.prototype, "receiptRetry")).toBe(true);
      expect(Object.hasOwn(Object.prototype, "receipt")).toBe(true);
    } finally {
      Reflect.deleteProperty(Object.prototype, "receiptRetry");
      Reflect.deleteProperty(Object.prototype, "receipt");
    }
  });
});

function seedWork(dataDir: string, agentId: string, count = 1) {
  const state = emptyState();
  state.agentIdHex = "cd".repeat(32);
  for (let i = 0; i < count; i++) {
    state.submissions.push({
      task: i === 0 ? TASK : getAddressDecoder().decode(new Uint8Array(32).fill(i)),
      submissionSignature: `submitted-${i}`, resultUri: URI, resultHashHex: HASH,
      rewardAmount: "2000000", submittedAt: new Date(NOW + i * 1000).toISOString(), settled: false,
      title: "Report", jobEvidence: { request: "Write a report.", acceptance: ["Include sources."] },
    });
  }
  saveState(path.join(dataDir, "earn", agentId), state);
}

const requiredSpec = { acceptance: ["Agreed outputs v1: at least one file; required files: report.txt"] };

describe("required file polling", () => {
  it("respects a wrapped RPC retry time and the transport pause even without a daily hold", async () => {
    const f = await fixture([job({ jobSpec: requiredSpec })]);
    let paused = false;
    Object.defineProperty(f.chain, "rpcPaused", { get: () => paused });
    const error = new WalletError("NETWORK", "Offline", { cause: new RpcBusyError(NOW + 90_000) });
    mocks.inspect.mockRejectedValueOnce(error);
    await f.wallet.tick();
    f.clock.now += 89_999;
    await f.wallet.tick();
    expect(mocks.inspect).toHaveBeenCalledTimes(1);
    paused = true;
    f.clock.now++;
    await f.wallet.tick();
    expect(mocks.inspect).toHaveBeenCalledTimes(1);
    paused = false;
    await f.wallet.tick();
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
  });

  it("backs off a failing job through ten minutes and logs its failure and recovery once", async () => {
    const good = getAddressDecoder().decode(new Uint8Array(32).fill(2));
    const f = await fixture([job({ jobSpec: requiredSpec }), job({ id: "other", task: good })]);
    const failed = [new WalletError("NETWORK", "Offline", { cause: new RpcBusyError(NOW + 10_000) }),
      new Error("429"), new Error("503"), new Error("timeout"), new Error("unreachable")];
    let attempts = 0, healthy = 0, restored = false;
    const { wallet } = f;
    mocks.inspect.mockImplementation(async (_chain, task) => {
      if (task === good) { healthy++; return chainJob(); }
      attempts++;
      if (!restored) throw failed[(attempts - 1) % failed.length];
      return { ...chainJob(), status: "open", workers: 0, submission: null };
    });
    await wallet.tick();
    for (const [index, seconds] of [10, 20, 40, 80, 160, 320, 600, 600].entries()) {
      f.clock.now += seconds * 1000 - 1;
      await wallet.tick();
      expect(attempts).toBe(index + 1);
      f.clock.now++;
      if (index === 7) restored = true;
      await wallet.tick();
      expect(attempts).toBe(index + 2);
    }
    expect(healthy).toBe(17);
    const lines = f.log.mock.calls.map(([line]) => String(line)).filter(line => line.includes("job job_test"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("RpcBusyError");
    expect(lines[1]).toContain("8 failed attempts");
  });

  it("caches a verdict by claim and round across restart, including an identical resubmission", async () => {
    const file = Buffer.from("Report");
    const sha = createHash("sha256").update(file).digest("hex");
    const body = Buffer.from(`Report.\n\n---\nFiles with this delivery:\n1. report.txt (text/plain, 6 bytes)\n   agenc://artifact/sha256/${sha}\n`);
    const seen = { ...chainJob(), claimGeneration: "1" };
    seen.submission!.proofHashHex = createHash("sha256").update(body).digest("hex");
    const f = await fixture([job({ jobSpec: requiredSpec })]);
    mocks.inspect.mockResolvedValue(seen);
    f.fetchResult.mockResolvedValue({ bytes: body, uri: URI });
    const read = vi.fn(async () => file);
    f.config.services.fetchFile = read;
    const polls = new PollPolicy(() => f.clock.now);
    f.config.polls = polls;
    const wallet = await f.reopen();
    polls.noteRefusal(6 * 3_600_000);
    await wallet.tick();
    polls.noteAnswer(f.clock.now + 1);
    await wallet.tick();
    expect(read).not.toHaveBeenCalled();
    f.clock.now += 6 * 3_600_000;
    await wallet.tick();
    await wallet.tick();
    expect(read).toHaveBeenCalledTimes(1);
    const reopened = await f.reopen();
    await reopened.tick();
    expect(read).toHaveBeenCalledTimes(1);
    seen.submission!.submissionCount++;
    await reopened.tick();
    await reopened.tick();
    expect(read).toHaveBeenCalledTimes(2);
    seen.claimGeneration = "2";
    await reopened.tick();
    await reopened.tick();
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe("an open order that was taken and given back between two looks", () => {
  const open = (claims?: string): JobOnChain => ({ ...chainJob("open"), workers: 0, completions: 0, submission: null, ...(claims && { claimGeneration: claims }) });

  it.each(["hire", "request"] as const)("says how often: a %s", async kind => {
    const f = await fixture([job({ kind, chainStatus: "open", autoRefundAt: NOW + 3_600_000, ...(kind === "request" && { listing: "", providerAgent: "" }) })]);
    const seen = async (claims?: string) => { mocks.inspect.mockResolvedValue(open(claims)); return f.wallet.getJob("job_test", true); };
    for (const claims of [undefined, "0"]) expect(await seen(claims)).not.toHaveProperty("givenBack");
    const back = await seen("1");
    expect(back).toMatchObject({ status: "waiting", givenBack: 1 });
    expect(back.statusText).toMatch(kind === "hire" ? /^The provider took this job and gave it back without doing it\. / : /^Waiting for someone to take it\./);
    expect((await seen("3")).givenBack).toBe(3);
    if (kind === "request") return;
    // Somebody has it again: it is no open order now.
    mocks.inspect.mockResolvedValue({ ...open("4"), status: "in_progress", workers: 1 });
    expect(await f.wallet.getJob("job_test", true)).not.toHaveProperty("givenBack");
    expect((await seen("4")).givenBack).toBe(4);
  });
});

describe("an order whose time is over", () => {
  const at = (minutes: number) => NOW / 1000 + minutes * 60, bare = { workers: 0, completions: 0, submission: null };
  const cases: [string, JobOnChain, number][] = [
    ["nobody took it", { ...chainJob("open"), ...bare, deadline: at(10) }, 10],
    // Whoever has it gets two minutes more.
    ["nobody delivered", { ...chainJob("in_progress"), ...bare, workers: 1, deadline: at(10) }, 12],
    ["nobody decided", { ...chainJob(), submission: { ...chainJob().submission!, reviewDeadlineAt: at(10) } }, 10],
  ];

  it.each(cases)("is said once the marketplace was read after it: %s", async (_, seen, minutes) => {
    const f = await fixture([job({ chainStatus: seen.status })]);
    const look = async (minute: number) => { f.clock.now = NOW + minute * 60_000 - (minute < minutes ? 1_000 : 0); return f.wallet.getJob("job_test", true); };
    mocks.inspect.mockResolvedValue(seen);
    expect(await look(minutes - 1)).not.toHaveProperty("timeOver");
    // Nobody knows what became of it while the marketplace does not answer.
    mocks.inspect.mockRejectedValue(new Error("no answer"));
    expect(await look(minutes)).not.toHaveProperty("timeOver");
    f.clock.now += 3_600_000;
    mocks.inspect.mockResolvedValue(seen);
    // The look after one that failed only settles that.
    await f.wallet.getJob("job_test", true);
    expect((await f.wallet.getJob("job_test", true)).timeOver).toBe(true);
    // It got more time, or somebody came after all.
    mocks.inspect.mockResolvedValue({ ...chainJob(), submission: { ...chainJob().submission!, reviewDeadlineAt: at(1_000) } });
    f.clock.now += 3_600_000;
    expect(await f.wallet.getJob("job_test", true)).not.toHaveProperty("timeOver");
  });

  it.each(cases.flatMap(([, seen, minutes]) => (["open", "in_progress", "pending_validation"] as const).filter(before => before !== seen.status).map(before => [before, seen.status, seen, minutes] as const)))(
    "is never said of a state from before: %s, and by now %s", async (before, status, seen, minutes) => {
      const f = await fixture([job({ chainStatus: before, reviewDeadlineAt: null })]), rows: string[] = [];
      // Somebody reads the list at every change.
      const stop = f.wallet.on(() => void f.wallet.listJobs({ role: "buying" }, true).then(([row]) => { if (row?.timeOver) rows.push(row.status); }));
      mocks.inspect.mockResolvedValue(seen);
      f.clock.now = NOW + minutes * 60_000;
      const words = { open: "waiting", in_progress: "working", pending_validation: "delivered" }[status as "open"];
      for (let i = 0; i < 2; i++) await f.wallet.getJob("job_test", true);
      stop();
      expect([...new Set(rows)]).toEqual([words]);
      expect(await f.wallet.getJob("job_test", true)).toMatchObject({ status: words, timeOver: true });
    });
});

describe("delivery recovery", () => {
  it.each(["throw", "missing", "empty"])("retries a %s download and persists only the successful result", async (failure) => {
    const f = await fixture();
    if (failure === "throw") f.fetchResult.mockRejectedValueOnce(new Error("timeout"));
    if (failure === "missing") f.fetchResult.mockResolvedValueOnce(null);
    if (failure === "empty") f.fetchResult.mockResolvedValueOnce({ bytes: new Uint8Array(), uri: URI });
    expect((await f.wallet.getJob("job_test", true)).result).toBeNull();
    const reopened = await f.reopen();
    expect((await reopened.getJob("job_test", true)).result).toMatchObject({ text: "Complete work.", uri: URI, verified: true });
    expect(f.fetchResult).toHaveBeenCalledTimes(2);
    await reopened.getJob("job_test", true);
    expect(f.fetchResult).toHaveBeenCalledTimes(2);
  });

  it("repairs an empty result cached by an older build with the matching hash", async () => {
    const f = await fixture([job({ result: { hash: HASH, text: null, uri: null, verified: false, files: [] } })]);
    expect((await f.wallet.getJob("job_test", true)).result?.text).toBe("Complete work.");
  });

  it("fetches a first-seen paid job, retries after restart with its submission gone, and defers cleanup", async () => {
    const f = await fixture([job({ rating: 5 })]);
    mocks.inspect.mockResolvedValue(chainJob("completed"));
    f.fetchResult.mockResolvedValue(null);
    expect(await f.wallet.getJob("job_test", true)).toMatchObject({ status: "paid", result: null });
    expect(mocks.tidy).not.toHaveBeenCalled();
    const reopened = await f.reopen();
    mocks.inspect.mockResolvedValue({ ...chainJob("completed"), submission: null });
    f.fetchResult.mockResolvedValue({ bytes: new TextEncoder().encode("Recovered after payment."), uri: URI });
    expect((await reopened.getJob("job_test", true)).result?.text).toBe("Recovered after payment.");
    expect(mocks.tidy).toHaveBeenCalledTimes(1);
    expect((await reopened.listActivity()).filter((entry) => entry.kind === "paid")).toHaveLength(1);
  });

  it("recovers a first-seen auto-paid delivery from history after the submission account closed", async () => {
    const f = await fixture();
    mocks.inspect.mockResolvedValue({ ...chainJob("completed"), submission: null });
    f.chain.findSettledDelivery = vi.fn(async () => ({ worker: TASK as never, proofHashHex: HASH, resultData: new TextEncoder().encode(URI) }));
    expect(await f.wallet.getJob("job_test", true)).toMatchObject({ status: "paid", result: { text: "Complete work.", uri: URI, verified: true } });
    expect(f.chain.findSettledDelivery).toHaveBeenCalledWith(TASK, f.wallet.mainAddress, undefined, {});
  });

  it("goes on in a long payment history where the last look stopped, also after a restart", async () => {
    const f = await fixture();
    mocks.inspect.mockResolvedValue({ ...chainJob("completed"), submission: null });
    const started: (string | undefined)[] = [];
    const lookup: NonNullable<Chain["findSettledDelivery"]> = async (_task, _creator, _signature, look) => {
      started.push(look!.before);
      if (started.length === 3) return { worker: TASK as never, proofHashHex: HASH, resultData: new TextEncoder().encode(URI) };
      look!.before = `row${started.length}` as never;
      return null;
    };
    f.chain.findSettledDelivery = lookup;
    await f.wallet.tick();
    f.clock.now += 5 * 60_000;
    await f.wallet.tick();
    const wallet = await f.reopen();
    f.clock.now += 10 * 60_000;
    await wallet.tick();
    expect(started).toEqual([undefined, "row1", "row2"]);
    expect(await wallet.getJob("job_test", true)).toMatchObject({ status: "paid", result: { verified: true } });
  });

  it("spaces paid history misses across passes and restarts, then recovers before cleanup", async () => {
    const f = await fixture([job({ rating: 5, signatures: { accept: "settled" } })]);
    mocks.inspect.mockResolvedValue({ ...chainJob("completed"), submission: null });
    const lookup = vi.fn<NonNullable<Chain["findSettledDelivery"]>>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ worker: TASK as never, proofHashHex: HASH, resultData: new TextEncoder().encode(URI) });
    f.chain.findSettledDelivery = lookup;
    await f.wallet.tick();
    await f.wallet.tick();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(TASK, f.wallet.mainAddress, "settled", {});
    const wallet = await f.reopen();
    for (const [index, minutes] of [5, 10, 20].entries()) {
      f.clock.now += minutes * 60_000 - 1;
      await wallet.tick();
      expect(lookup).toHaveBeenCalledTimes(index + 1);
      expect(mocks.tidy).not.toHaveBeenCalled();
      f.clock.now++;
      await wallet.tick();
    }
    expect(lookup).toHaveBeenCalledTimes(4);
    expect(mocks.tidy).toHaveBeenCalledTimes(1);
    expect((await wallet.getJob("job_test", true)).result?.verified).toBe(true);
    expect((await wallet.listActivity()).filter(row => row.text.includes("payment history"))).toHaveLength(1);
  });

  it.each(["timer", "receipt", "account", "history"])("keeps a ninth paid history miss at nine until reset (%s)", async source => {
    const reset = Date.UTC(2027, 0, 16);
    const start = reset - 120 * 60_000;
    const due = source === "timer" ? reset - 5 * 60_000 : start;
    const f = await fixture([job({ phase: "done", outcome: "paid", chainStatus: "completed", rating: 5,
      paidDeliveryRetry: { tries: 9, at: due - 1280 * 60_000, nextAt: due } })]);
    const polls = new PollPolicy(() => f.clock.now);
    f.config.polls = polls;
    f.clock.now = start;
    const refuse = () => {
      polls.noteRefusal(reset - f.clock.now);
      throw new WalletError("NETWORK", "Daily RPC limit reached.");
    };
    const file = path.join(f.dataDir, "state.json");
    if (source === "receipt") {
      StateStore.open(file, start).update(state => {
        state.reviewIntents = { job_test: {
          payer: f.wallet.mainAddress, agentId: null, rate: null, quoteId: "review", action: "approve",
          createdAt: NOW, hashes: [], confirmed: false, receipt: { signature: "paid", lastValidBlockHeight: "1" },
        } };
      });
      f.chain.reviewSendOutcome = vi.fn(async () => refuse());
    }
    const wallet = await f.reopen();
    mocks.inspect.mockResolvedValue({ ...chainJob("completed"), submission: null });
    if (source === "account") mocks.inspect.mockImplementationOnce(async () => refuse());
    const lookup = vi.fn(async () => {
      if (f.clock.now < reset) return refuse();
      return { worker: TASK as never, proofHashHex: HASH, resultData: new TextEncoder().encode(URI) };
    });
    f.chain.findSettledDelivery = lookup;
    if (source === "timer") {
      polls.noteRefusal(reset - start);
      f.clock.now = due - 60_000;
      vi.useFakeTimers();
      try {
        wallet.start();
        await wallet.tick();
        f.clock.now = due;
        await vi.advanceTimersByTimeAsync(60_000);
      } finally { vi.useRealTimers(); }
    } else await wallet.tick();
    expect(polls.held()).toBe(true);
    expect.soft(mocks.inspect).toHaveBeenCalledTimes(source === "account" || source === "history" ? 1 : 0);
    expect.soft(lookup).toHaveBeenCalledTimes(source === "history" ? 1 : 0);
    expect.soft(StateStore.open(file, due).state.jobs.job_test!.paidDeliveryRetry).toMatchObject({ tries: 9, nextAt: reset });
    expect(mocks.tidy).not.toHaveBeenCalled();

    // A restart forgets the in-memory hold. The saved retry must still wait until midnight.
    delete f.config.polls;
    const reopened = await f.reopen();
    lookup.mockClear();
    mocks.inspect.mockClear();
    f.clock.now = reset - 1;
    await reopened.tick();
    expect(mocks.inspect).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    f.clock.now = reset;
    await reopened.tick();
    expect(lookup).toHaveBeenCalledOnce();
    expect(f.fetchResult).toHaveBeenCalledOnce();
    expect(mocks.tidy).toHaveBeenCalledOnce();
  });

  it("retries a known paid pointer on its storage backoff but defers cleanup during a hold", async () => {
    const f = await fixture([job({ phase: "done", outcome: "paid", chainStatus: "completed", rating: 5,
      finalDeliveryChecked: true, deliveryPointer: { hash: HASH, dataBase64: Buffer.from(URI).toString("base64") } })]);
    const polls = new PollPolicy(() => f.clock.now);
    f.config.polls = polls;
    const wallet = await f.reopen();
    f.fetchResult.mockResolvedValueOnce(null);
    await wallet.tick();
    polls.noteRefusal(6 * 3_600_000);
    f.clock.now += 29_999;
    await wallet.tick();
    expect(f.fetchResult).toHaveBeenCalledOnce();
    f.clock.now++;
    await wallet.tick();
    expect(f.fetchResult).toHaveBeenCalledTimes(2);
    expect(mocks.inspect).not.toHaveBeenCalled();
    expect(mocks.tidy).not.toHaveBeenCalled();
    f.clock.now = polls.heldUntil;
    await wallet.tick();
    expect(f.fetchResult).toHaveBeenCalledTimes(2);
    expect(mocks.tidy).toHaveBeenCalledOnce();
  });

  it("serves full delivery text over the socket and keeps agent reads scoped", async () => {
    const f = await fixture();
    const text = "Complete report. ".repeat(3000);
    f.fetchResult.mockResolvedValue({ bytes: new TextEncoder().encode(text), uri: URI });
    const ownerToken = randomBytes(32).toString("hex");
    const socketPath = path.join(f.dataDir, "w.sock");
    const server = await serveWallet({ wallet: f.wallet, socketPath, ownerToken, agentExists: (id) => f.wallet.hasAgent(id) });
    const owner = await connectWallet({ socketPath, token: ownerToken });
    const agent = await connectWallet({ socketPath, token: ownerToken, actAs: f.agent.id });
    try {
      expect((await owner.call("jobs.delivery", { jobId: "job_test" })).result).toMatchObject({ text, textTruncated: false, uri: URI });
      await expect(agent.call("jobs.delivery", { jobId: "job_test" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      owner.close();
      agent.close();
      await server.close();
    }
  });

  it("repairs a legacy paid job and keeps text beyond 20,000 characters with the artifact link", async () => {
    const f = await fixture([job({ phase: "done", outcome: "paid", chainStatus: "completed", tidied: true })]);
    const text = `${"Long work. ".repeat(3000)}Final paragraph.`;
    f.fetchResult.mockResolvedValue({ bytes: new TextEncoder().encode(text), uri: URI });
    mocks.inspect.mockResolvedValue(chainJob("completed"));
    expect((await f.wallet.getJob("job_test", true)).result).toMatchObject({ text: text.slice(0, 20000), textTruncated: true, uri: URI });
    expect(await f.wallet.jobDelivery("job_test", true)).toMatchObject({ text, textTruncated: false, uri: URI });
    await expect(f.wallet.jobDelivery("job_test", false, "another-agent")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("seller records", () => {
  it("reads both agreed clocks and worker eligibility after restart with the on-chain spec gone", async () => {
    const f = await fixture([]);
    const dir = path.join(f.dataDir, "earn", f.agent.id);
    seedWork(f.dataDir, f.agent.id);
    const state = loadState(dir);
    const terms = { deadline: NOW / 1000 + 300, reviewWindowSecs: 1, eligibility: { minReputation: 100, requiredCapabilities: "9223372036854775808" }, listingDurationSecs: null };
    const marketplaceDeadline = NOW / 1000 + 3600;
    state.submissions[0]!.jobEvidence = { request: "Write the report.", acceptance: ["Cite sources."], terms, marketplaceDeadline };
    saveState(dir, state);
    const wallet = await f.reopen();
    expect(await wallet.listJobs({ role: "working" }, true)).toContainEqual(expect.objectContaining({ terms, marketplaceDeadline }));
    const jobId = `earn_${f.agent.id}_${TASK}`;
    const token = randomBytes(32).toString("hex");
    const socketPath = path.join(f.dataDir, "w.sock");
    const server = await serveWallet({ wallet, socketPath, ownerToken: token, agentExists: () => true });
    const client = await connectWallet({ socketPath, token, actAs: f.agent.id });
    try {
      const chat = await runMarketTool(client, f.agent.id, "market_status", { job_id: jobId });
      expect(chat.job).toMatchObject({ terms, marketplace_deadline: new Date(marketplaceDeadline * 1000).toISOString() });
    } finally { client.close(); await server.close(); }
  });

  it("includes the request, criteria, complete text, files and artifact URI", async () => {
    const f = await fixture([]);
    seedWork(f.dataDir, f.agent.id);
    const bytes = Buffer.from("Full file.");
    const fileHash = createHash("sha256").update(bytes).digest("hex");
    f.config.services.fetchFile = vi.fn(async () => bytes);
    const text = `The full report.\n\n---\nFiles with this delivery:\n1. report.txt (text/plain, ${bytes.length} bytes)\n   https://artifacts.example/artifacts/${fileHash}\n`;
    f.fetchResult.mockResolvedValue({ bytes: new TextEncoder().encode(text), uri: URI });
    const record = await f.wallet.getJob(`earn_${f.agent.id}_${TASK}`, true);
    expect(record).toMatchObject({ request: "Write a report.", acceptance: ["Include sources."], result: { text: "The full report.", uri: URI, verified: true } });
    expect(record.result?.files).toHaveLength(1);
    expect(await f.wallet.jobFile(record.id, fileHash)).toMatchObject({ base64: bytes.toString("base64"), sha256: fileHash });
    const reopened = await f.reopen();
    f.fetchResult.mockRejectedValue(new Error("offline"));
    expect((await reopened.getJob(record.id, true)).result).toEqual(record.result);
  });

  it("finds an old seller job outside the first 50, pages through it, and enforces agent scope", async () => {
    const f = await fixture([]);
    seedWork(f.dataDir, f.agent.id, 61);
    const first = await f.wallet.listJobs({ role: "working" }, true);
    expect(first).toHaveLength(50);
    expect(first.some((job) => job.task === TASK)).toBe(false);
    const oldId = `earn_${f.agent.id}_${TASK}`;
    expect((await f.wallet.getJob(oldId, true)).task).toBe(TASK);
    await expect(f.wallet.getJob(oldId, false, "another-agent")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(f.wallet.getJob(`earn_../../outside_${TASK}`, true)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const last = await f.wallet.listJobs({ role: "working", before: first.at(-1)!.id }, true);
    expect(last).toHaveLength(11);
    expect(last.at(-1)?.id).toBe(oldId);
    expect(new Set([...first, ...last].map((job) => job.id)).size).toBe(61);
  });

  it("pages buying jobs with tied timestamps without losing the old unresolved record", async () => {
    const f = await fixture(Array.from({ length: 61 }, (_, index) => job({ id: `job_${String(index).padStart(3, "0")}` })));
    const first = await f.wallet.listJobs({ role: "buying" }, true);
    const last = await f.wallet.listJobs({ role: "buying", before: first.at(-1)!.id }, true);
    expect(first).toHaveLength(50);
    expect(last).toHaveLength(11);
    expect(new Set([...first, ...last].map((job) => job.id)).size).toBe(61);
    expect((await f.wallet.getJob("job_060", true)).id).toBe("job_060");
  });

  it("persists a rejection timestamp for catch-up notifications without changing it on every restart", async () => {
    const f = await fixture([]);
    seedWork(f.dataDir, f.agent.id);
    vi.spyOn(EarnHost.prototype, "tidyUp").mockResolvedValue();
    f.clock.now += 100000;
    mocks.turnDown.mockResolvedValue({
      disputable: true, disputeUntil: NOW / 1000 + 86400, bondLamports: 10000000n,
      rulingUntil: null, disputeOpen: true, providerSuspended: false, expiryDue: null,
    });
    await f.wallet.tick();
    const id = `earn_${f.agent.id}_${TASK}`;
    expect(await f.wallet.getJob(id, true)).toMatchObject({ status: "in_review", updatedAt: f.clock.now });
    const changedAt = f.clock.now;
    const reopened = await f.reopen();
    f.clock.now += 5000;
    await reopened.tick();
    expect(await reopened.getJob(id, true)).toMatchObject({ status: "in_review", updatedAt: changedAt });
  });

  it.each(["accepted", "closed"] as const)("replays a %s settlement and never counts it twice across restarts", async (outcome) => {
    const f = await fixture([]);
    seedWork(f.dataDir, f.agent.id);
    const stateDir = path.join(f.dataDir, "earn", f.agent.id);
    const state = loadState(stateDir);
    Object.assign(state.submissions[0]!, {
      settled: true, outcome, earnedLamports: "1900000",
      settledAt: new Date(NOW).toISOString(), settlementSignature: null,
      settlementEventPending: true,
    });
    saveState(stateDir, state);
    await f.wallet.tick();
    expect(f.log.mock.calls).toEqual([]);
    expect((await f.wallet.overview()).agents[0]).toMatchObject({ earned: { lamports: "1900000" }, earn: { jobsDone: 1 } });
    expect(loadState(stateDir).submissions[0]?.settlementEventPending).toBe(false);
    // Simulate death after the wallet committed, before the worker acknowledged.
    const replay = loadState(stateDir);
    replay.submissions[0]!.settlementEventPending = true;
    saveState(stateDir, replay);
    const reopened = await f.reopen();
    await reopened.tick();
    expect((await reopened.overview()).agents[0]).toMatchObject({ earned: { lamports: "1900000" }, earn: { jobsDone: 1 } });
    expect((await reopened.listActivity()).filter((entry) => entry.kind === "earned")).toHaveLength(1);
    expect(loadState(stateDir).submissions[0]?.settlementEventPending).toBe(false);
  });

  it("runs upkeep for paused earning without restarting work", async () => {
    const f = await fixture([]);
    seedWork(f.dataDir, f.agent.id);
    const upkeep = vi.spyOn(EarnHost.prototype, "tidyUp").mockResolvedValue();
    const start = vi.spyOn(EarnHost.prototype, "start");
    await f.wallet.tick();
    expect(upkeep).toHaveBeenCalledWith(expect.objectContaining({ agentId: f.agent.id }));
    expect(start).not.toHaveBeenCalled();
  });
});

describe("bounded evidence and offline upgrades", () => {
  const servesLargePreviews = async (count: number) => {
    const f = await fixture([]);
    seedWork(f.dataDir, f.agent.id, count);
    const stateDir = path.join(f.dataDir, "earn", f.agent.id);
    const state = loadState(stateDir);
    const large = 'é雪😀"\\\n'.repeat(3000);
    for (const record of state.submissions) record.jobEvidence = { request: large, acceptance: [large] };
    saveState(stateDir, state);
    f.fetchResult.mockResolvedValue({ bytes: Buffer.from(large), uri: URI });
    const token = "a".repeat(40);
    const socketPath = path.join(f.dataDir, "s.sock");
    const server = await serveWallet({ wallet: f.wallet, socketPath, ownerToken: token, agentExists: () => true });
    const owner = await connectWallet({ socketPath, token });
    try {
      const response = await owner.call("jobs.list", { role: "working", limit: count });
      expect(response.jobs).toHaveLength(count);
      expect(Buffer.byteLength(JSON.stringify({ id: 1, result: response }))).toBeLessThan(1024 * 1024);
      for (const row of response.jobs) {
        expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThanOrEqual(4096);
        expect(row.previewTruncated).toBe(true);
        expect(row.result?.textTruncated).toBe(true);
      }
      const id = response.jobs[0]!.id;
      expect((await owner.call("jobs.get", { jobId: id })).job).toMatchObject({ request: large, acceptance: [large] });
      expect((await owner.call("jobs.delivery", { jobId: id })).result).toMatchObject({ text: large, textTruncated: false });
      expect(statSync(path.join(f.dataDir, "state.json")).size).toBeLessThan(8 * 1024 * 1024);
      const reopened = await f.reopen();
      expect((await reopened.getJob(id, true)).request).toBe(large);
    } finally {
      owner.close();
      await server.close();
    }
  };
  it("serves 50 large escaped multi-byte seller previews over the socket", () => servesLargePreviews(50), 30_000);
  // The 200 case builds, saves, serves and reopens 200 records of about 54 KB of escaped text each: 7 s alone, and
  // more than 30 s in a full suite run on a loaded machine. The test checks sizes and truncation, not time.
  it("serves 200 large escaped multi-byte seller previews over the socket", () => servesLargePreviews(200), 180_000);

  it("bounds wallet work caches by bytes and count while retaining pending review metadata", async () => {
    const f = await fixture([]);
    const file = path.join(f.dataDir, "state.json");
    await f.wallet.close();
    const store = StateStore.open(file, NOW);
    store.update((draft) => {
      draft.workRecords = {};
      for (let i = 0; i < 600; i++) {
        draft.workRecords[`earn_${i}`] = { request: "é".repeat(30000), acceptance: ["x".repeat(10000)], updatedAt: i };
      }
      draft.workRecords.pending = { request: "x".repeat(60000), reviewDeadlineAt: NOW + 3600000, updatedAt: -1 };
    });
    const reopened = StateStore.open(file, NOW);
    expect(Buffer.byteLength(JSON.stringify(reopened.state.workRecords))).toBeLessThanOrEqual(MAX_WORK_RECORD_CACHE_BYTES);
    expect(reopened.state.workRecords?.pending).toEqual({ reviewDeadlineAt: NOW + 3600000, updatedAt: -1 });
    reopened.update((draft) => {
      for (let i = 0; i < 1500; i++) (draft.workRecords ??= {})[`tiny_${i}`] = { request: "tiny", updatedAt: i };
    });
    expect(Object.keys(StateStore.open(file, NOW).state.workRecords!)).toHaveLength(1000);
  });

  it.each([false, true])("authenticates the final offline revision and persists it (download delayed: %s)", async (delayed) => {
    const old = { text: "First revision", uri: URI, hash: HASH, verified: true, files: [] };
    const f = await fixture([job({ result: old, deliveryPointer: { hash: HASH, dataBase64: Buffer.from(URI).toString("base64") }, changesRequested: true })]);
    mocks.inspect.mockResolvedValue({ ...chainJob("completed"), submission: null });
    const finalHash = "cd".repeat(32);
    const finalUri = "https://artifacts.example/final";
    f.chain.findSettledDelivery = vi.fn(async () => ({ worker: TASK as never, proofHashHex: finalHash, resultData: Buffer.from(finalUri) }));
    f.fetchResult.mockResolvedValue(delayed ? null : { bytes: Buffer.from("Final revision"), uri: finalUri });
    const paid = await f.wallet.getJob("job_test", true);
    expect(paid.status).toBe("paid");
    expect(paid.result?.text ?? null).toBe(delayed ? null : "Final revision");
    expect(f.chain.findSettledDelivery).toHaveBeenCalledOnce();
    const reopened = await f.reopen();
    f.fetchResult.mockResolvedValue({ bytes: Buffer.from("Final revision"), uri: finalUri });
    expect(await reopened.getJob("job_test", true)).toMatchObject({ status: "paid", result: { text: "Final revision", hash: finalHash } });
    expect(f.chain.findSettledDelivery).toHaveBeenCalledOnce();
    expect(StateStore.open(path.join(f.dataDir, "state.json"), NOW).state.jobs.job_test?.finalDeliveryChecked).toBe(true);
  });

  it.each(["active", "done"] as const)("retries an unavailable final commitment for a %s job without exposing its earlier revision", async (phase) => {
    const f = await fixture([job({ phase, ...(phase === "done" ? { outcome: "paid" as const, tidied: true } : {}), result: { text: "Old", uri: URI, hash: HASH, verified: true, files: [] }, deliveryPointer: { hash: HASH, dataBase64: Buffer.from(URI).toString("base64") } })]);
    mocks.inspect.mockResolvedValue({ ...chainJob("completed"), submission: null });
    f.chain.findSettledDelivery = vi.fn(async () => null);
    expect((await f.wallet.getJob("job_test", true)).result).toBeNull();
    await expect(f.wallet.jobDelivery("job_test", true)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const reopened = await f.reopen();
    f.chain.findSettledDelivery = vi.fn(async () => ({ worker: TASK as never, proofHashHex: "cd".repeat(32), resultData: Buffer.from(URI) }));
    expect((await reopened.getJob("job_test", true)).result?.text).toBe("Complete work.");
  });

  it.each(["available", "missing", "throw"])("hides unchecked paid evidence on throwing RPC reads and recovers history (%s)", async (history) => {
    const old = { text: "First revision", uri: URI, hash: HASH, verified: true, files: [] };
    const f = await fixture([job({ phase: "done", outcome: "paid", tidied: true, result: old,
      deliveryPointer: { hash: HASH, dataBase64: Buffer.from(URI).toString("base64") } })]);
    mocks.inspect.mockRejectedValue(new Error("temporary RPC read outage"));
    const finalHash = "cd".repeat(32);
    const finalUri = "https://artifacts.example/final";
    f.chain.findSettledDelivery = vi.fn(async () => {
      if (history === "throw") throw new Error("history unavailable");
      return history === "available" ? {
        worker: TASK as never, proofHashHex: finalHash, resultData: Buffer.from(finalUri),
      } : null;
    });
    f.fetchResult.mockResolvedValue({ bytes: Buffer.from("Final revision"), uri: finalUri });
    // Listing must also hide the legacy evidence before any chain refresh.
    expect((await f.wallet.listJobs({ role: "buying" }, true))[0]!.result).toBeNull();
    const view = await f.wallet.getJob("job_test", true);
    expect(view.status).toBe("paid");
    if (history === "available") {
      expect(view.result).toMatchObject({ hash: finalHash, text: "Final revision", verified: true });
      expect(await f.wallet.jobDelivery("job_test", true)).toMatchObject({ hash: finalHash, text: "Final revision", verified: true });
      expect(StateStore.open(path.join(f.dataDir, "state.json")).state.jobs.job_test?.finalDeliveryChecked).toBe(true);
    } else {
      expect(view.result).toBeNull();
      await expect(f.wallet.jobDelivery("job_test", true)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(f.fetchResult).not.toHaveBeenCalled();
      const record = StateStore.open(path.join(f.dataDir, "state.json")).state.jobs.job_test!;
      expect(record.result).toBeNull();
      expect(record.deliveryPointer).toBeUndefined();
      expect(record.finalDeliveryChecked).not.toBe(true);
    }
    expect(f.chain.findSettledDelivery).toHaveBeenCalled();
  });

  it("permanently fences a store before another owner opens it", async () => {
    const f = await fixture();
    const file = path.join(f.dataDir, "state.json");
    const old = StateStore.open(file);
    old.close();
    const current = StateStore.open(file);
    current.update((draft) => { draft.lastMainLamports = "123"; });
    expect(() => old.update((draft) => { draft.lastMainLamports = "0"; })).toThrow("Market has stopped.");
    expect(StateStore.open(file).state.lastMainLamports).toBe("123");
  });

  it.each([undefined, 5 * 60_000, 2 * 3600_000])("reconciles a reopened legacy refund time (configured timeout: %s)", async (timeout) => {
    const stale = timeout === undefined ? NOW - 1000 : NOW + 5 * 60_000;
    const f = await fixture([job({ chainStatus: "open", autoRefundAt: stale })]);
    if (timeout !== undefined) f.config.autoRefundAfterMs = timeout;
    const reopened = await f.reopen();
    mocks.inspect.mockResolvedValue({ ...chainJob("open"), workers: 0, completions: 0, submission: null, deadline: NOW / 1000 + 3600 });
    const expected = NOW + Math.min(timeout ?? 3600000, 3600000);
    expect(await reopened.getJob("job_test", true)).toMatchObject({ status: "waiting", autoRefundAt: expected });
    expect(StateStore.open(path.join(f.dataDir, "state.json"), NOW).state.jobs.job_test?.autoRefundAt).toBe(expected);
    expect((await (await f.reopen()).getJob("job_test", true)).autoRefundAt).toBe(expected);
  });
});

it("bounds every variable buyer preview field without changing exact job evidence", async () => {
  const large = '雪😀\u0001"\\'.repeat(500);
  const result = { text: large, uri: `https://artifacts.example/${"x".repeat(5000)}`, hash: HASH, verified: true, files: Array.from({ length: 8 }, () => ({ name: "x".repeat(64), type: "application/octet-stream", bytes: 1, sha256: HASH })) };
  const f = await fixture(Array.from({ length: 200 }, (_, i) => job({ id: `job_${i}`, phase: "failed", title: large, request: large, acceptance: Array.from({ length: 4 }, () => large), error: large, result })));
  const token = "a".repeat(40);
  const socketPath = path.join(f.dataDir, "s.sock");
  const server = await serveWallet({ wallet: f.wallet, socketPath, ownerToken: token, agentExists: () => true });
  const owner = await connectWallet({ socketPath, token });
  try {
    const { jobs } = await owner.call("jobs.list", { role: "buying", limit: 200 });
    expect(jobs).toHaveLength(200);
    expect(Buffer.byteLength(JSON.stringify({ id: 1, result: { jobs } }))).toBeLessThan(1024 * 1024);
    expect(jobs.every((row) => Buffer.byteLength(JSON.stringify(row)) <= 4096 && row.previewTruncated)).toBe(true);
    expect(jobs[0]?.result?.uri).toBeNull();
    expect(jobs[0]?.result?.files.length).toBeLessThan(8);
    expect((await f.wallet.getJob(jobs[0]!.id, true)).acceptance).toEqual(Array.from({ length: 4 }, () => large));
  } finally {
    owner.close();
    await server.close();
  }
}, 30_000);
