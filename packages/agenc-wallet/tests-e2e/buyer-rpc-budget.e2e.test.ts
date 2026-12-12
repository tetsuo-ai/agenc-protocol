// One simulated hour per mode, after the initial sync. Use the same harness on the old and new wallet.
import type { Address } from "@solana/kit";
import { findAgentPda, findClaimPda, findTaskJobSpecPda, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it, vi } from "vitest";
import { withFiles } from "../src/client/delivery-files.js";
import { PollPolicy } from "../src/poll-policy.js";
import { PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_ACCOUNT, PYTH_SOL_USD_FEED_ID, pythPrice } from "../src/pricing.js";
import { RpcBusyError, RpcCallLog } from "../src/rpc-limit.js";
import { sha256Hex } from "../src/services.js";
import { approvedPost, confirmDecision, startWorld, type World } from "./harness.js";
import { chainThrough } from "./rpc-standin.js";

// The proxy's MARKETPLACE_RPC_METHOD_COSTS (server/app.ts). Poll settings come from marketplaceRpcPolicy.ts.
const costs: Record<string, number> = {
  getProgramAccounts: 5, getMultipleAccounts: 2, getSignaturesForAddress: 2, getTransaction: 2,
  getAccountInfo: 1, getBalance: 1, getMinimumBalanceForRentExemption: 1,
};
const rpcOf: Record<string, string> = {
  readAccount: "getAccountInfo", readRawAccount: "getAccountInfo", readAccountInfo: "getAccountInfo",
  clusterTime: "getAccountInfo", getBalances: "getMultipleAccounts", readRawAccounts: "getMultipleAccounts",
  accountChanges: "getSignaturesForAddress", accountChange: "getTransaction",
};

function priceAccount() {
  const data = Buffer.alloc(101);
  data.set(Buffer.from("22f123639d7ef4cd", "hex"));
  data[40] = 1;
  data.set(Buffer.from(PYTH_SOL_USD_FEED_ID, "hex"), 41);
  data.writeBigInt64LE(100n, 73);
  data.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), 93);
  return { data, owner: PYTH_RECEIVER_PROGRAM, lamports: 1n };
}

async function prepare(w: World) {
  const { wallet, sandbox } = w;
  const bytes = Buffer.from("Report");
  const file = { name: "report.txt", type: "text/plain", bytes: bytes.length, sha256: sha256Hex(bytes) };
  const manifest = Buffer.from(withFiles("Here is the report.", [file], "https://store.invalid/artifacts/"));
  const uploader = sandbox.services.resultUploader(sandbox.market.moderator.signer)!;
  for (const body of [bytes, manifest]) await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
  for (let i = 0; i < 25; i++) {
    const job = await approvedPost(wallet, { request: `Write report number ${i}.`, reward: { usdCents: 50 },
      reviewWindowSecs: 86_400, outputs: { requiredFiles: [file.name], allowTextOnly: false } });
    if (i < 15) continue;
    const task = job.task as Address;
    const [pointer] = await findTaskJobSpecPda({ task });
    const spec = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
    const authority = await sandbox.market.fundedSigner();
    const client = sandbox.chain.clientFor(authority);
    const agentId = values.randomId32();
    await client.registerAgent({ authority, agentId, capabilities: 1n, endpoint: "https://worker.invalid", metadataUri: null, stakeAmount: 10_000_000n });
    const [worker] = await findAgentPda({ agentId });
    await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: Uint8Array.from(spec.jobSpecHash) });
    if (i < 19) continue;
    const [claim] = await findClaimPda({ task, bidder: worker });
    await client.submitTaskResult({ task, worker, claim, authority, proofHash: Buffer.from(sha256Hex(manifest), "hex"), resultData: new Uint8Array(64).fill(1) });
    if (i >= 22) {
      await wallet.getJob(job.id, true);
      await confirmDecision(wallet, job.id, i === 24 ? "reject" : "change");
    }
  }
  // Fill the wallet's history and discover the new claims before timing steady operation.
  for (let pass = 0; pass < 6; pass++) await wallet.tick();
  const jobs = await wallet.listJobs({ role: "buying" }, true);
  const counts: Record<string, number> = {};
  for (const { status } of jobs) counts[status] = (counts[status] ?? 0) + 1;
  expect(counts).toEqual({ waiting: 15, working: 4, delivered: 3, changes_requested: 2, in_review: 1 });
}

const delay = setTimeout;
let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

it("keeps 25 buyer jobs below 10,000 units a day and quiet during a daily pause", async () => {
  let counting = false, paused = false, fileReads = 0, blocked = 0;
  let methods: Record<string, number> = {};
  const log: string[] = [];
  const rpcCalls = new RpcCallLog();
  const charge = (method: string, count = 1) => {
    methods[method] = (methods[method] ?? 0) + count;
    for (let n = 0; n < count; n++) rpcCalls.note(method);
  };
  const counter = (async ({ payload }: { payload: { method: string; work(): Promise<unknown> } }) => {
    if (!counting) return payload.work();
    if (paused) { blocked++; throw new RpcBusyError(Date.now() + 120_000); }
    charge(rpcOf[payload.method] ?? payload.method);
    const answer = await payload.work();
    if (payload.method === "accountChanges") charge("getTransaction", (answer as { rows: unknown[] }).rows.length);
    return answer;
  }) as never;
  let prices!: ReturnType<typeof pythPrice>;
  world = await startWorld({
    config: { now: () => Date.now(), log: line => { if (counting) log.push(line); } },
    chain: base => {
      const chain = chainThrough({ ...base, rpcCalls, readRawAccount: async key =>
        key === PYTH_SOL_USD_ACCOUNT ? priceAccount() : base.readRawAccount(key) }, () => counter);
      prices = pythPrice(chain, { now: () => Date.now() });
      // createRpcChain memoizes each rent size for the life of the connection.
      const rents = new Map<number, Promise<bigint>>();
      return { ...chain, gpa: chain.gpa, getMinimumBalanceForRentExemption(size) {
        const read = rents.get(size) ?? chain.getMinimumBalanceForRentExemption(size);
        rents.set(size, read);
        return read;
      } };
    },
    services: base => ({ ...base, fetchFile(...args) { if (counting) fileReads++; return base.fetchFile(...args); } }),
  });
  const w = world;
  await prepare(w);
  await w.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  vi.setSystemTime(await w.sandbox.chain.clusterTime() * 1000);
  const polls = new PollPolicy(() => Date.now());
  polls.set({ walletTickSeconds: 20, historySeconds: 300, visible: false, looking: false, backgroundPolling: true });
  w.wallet = await w.reopen({ polls, prices });
  w.wallet.start();
  const step = async () => {
    w.sandbox.advanceClock(5);
    await vi.advanceTimersByTimeAsync(5_000);
    await new Promise(resolve => delay(resolve, 3));
  };
  for (let i = 0; i < 24; i++) await step();
  await new Promise(resolve => delay(resolve, 100));
  for (const mode of ["idle", "market", "paused"]) {
    const panel = mode === "market";
    polls.set({ visible: panel, looking: panel });
    paused = mode === "paused";
    if (paused) polls.noteRefusal(6 * 3_600_000);
    methods = {};
    fileReads = blocked = log.length = 0;
    counting = true;
    for (let i = 0; i < 720; i++) {
      if (panel && i % 4 === 0) await Promise.all([w.wallet.overview({ fresh: i === 0 }),
        w.wallet.listJobs({ role: "buying" }, true), w.wallet.listJobs({ role: "working" }, true), w.wallet.listActivity(30)]);
      await step();
      if (i % 60 === 59) await new Promise(resolve => delay(resolve, 30));
    }
    await new Promise(resolve => delay(resolve, 100));
    counting = false;
    const units = Object.entries(methods).reduce((sum, [name, n]) => sum + n * costs[name]!, 0);
    const jobLines = log.filter(line => line.includes("job ")).length;
    console.log("BUYER-HOUR", JSON.stringify({ mode, methods, units, daily: units * 24, fileReads, blocked, lines: log.length, jobLines }));
    if (paused) {
      expect.soft(blocked).toBe(0);
      expect.soft(jobLines).toBe(0);
      expect.soft(log.length).toBeLessThanOrEqual(6);
    } else {
      expect.soft(units).toBeGreaterThan(0);
      expect.soft(units * 24).toBeLessThan(10_000);
      expect.soft(fileReads).toBe(0);
    }
  }
}, 120_000);
