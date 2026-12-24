// A person opens the app again with many jobs under way, over the genuine connection code. The connection gives a wallet few turns,
// and the first minute has much to ask: the figures of the window, every job, the ones that ended meanwhile, and the history.
import { join } from "node:path";
import {
  findAgentPda, findClaimPda, findProtocolConfigPda, findTaskJobSpecPda, getTaskJobSpecDecoder, SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET, values,
} from "@tetsuo-ai/marketplace-sdk";
import { loadState, saveState, uploadResult } from "@tetsuo-ai/agenc-worker";
import { lamports, type Address } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import { createRpcChain } from "../src/chain.js";
import { readProtocolConfig } from "../src/market.js";
import { PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_ACCOUNT, PYTH_SOL_USD_FEED_ID, pythPrice } from "../src/pricing.js";
import { PollPolicy } from "../src/poll-policy.js";
import { RpcBusyError, RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { sha256Hex } from "../src/services.js";
import { approvedPost, eventually, ownerShown, startWorld, type World } from "./harness.js";
import { nodeHistory } from "./node-history.js";
import { countedMinute } from "./rpc-standin.js";
import { vmRpc } from "./startup-rpc.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

type Asked = { method: string; keys: string[]; wait: string | undefined };
const JOBS = 26, ENDED = 4, TAKEN = 20, DELIVERED = 6;

/**
 * Four agents and 26 posted jobs. While the wallet is closed the marketplace pays the last four. With `open` nobody had taken one
 * before, and meanwhile 20 are taken, each by a worker of its own, and 6 of them delivered. `full`: the wallet's own calls hold
 * every turn. `minute`: AgenC's connection at its own pace, where the first `delivered` jobs wait for the person's decision.
 */
async function comingBack({ full = false, open = false, delivered = 0, minute }: { full?: boolean; open?: boolean; delivered?: number; minute?: ReturnType<typeof countedMinute> } = {}) {
  world = await startWorld({ mainLamports: 50_000_000_000n });
  const { wallet, sandbox } = world, { svm } = sandbox.market, history = nodeHistory(svm);
  const body = Buffer.from("The report."), uploader = sandbox.services.resultUploader(sandbox.market.moderator.signer)!;
  await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
  const agents: string[] = [];
  for (const name of ["Buyer", "Writer", "Painter", "Reader"]) agents.push((await wallet.createAgent(name)).id);
  const { treasury } = await readProtocolConfig(sandbox.chain), tasks: string[] = [], end: (() => Promise<unknown>)[] = [];
  for (let i = 0; i < JOBS; i++) {
    const ends = !open && i >= JOBS - ENDED;
    const { task: at } = await approvedPost(wallet, { request: `Write report number ${i}.`, reward: { usdCents: 50 }, reviewWindowSecs: ends ? 3_600 : 86_400 });
    const task = at as Address, spec = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount((await findTaskJobSpecPda({ task }))[0]))!);
    const authority = await sandbox.market.fundedSigner(), client = sandbox.chain.clientFor(authority), agentId = values.randomId32();
    await client.registerAgent({ authority, agentId, capabilities: 1n, endpoint: "https://worker.invalid", metadataUri: null, stakeAmount: 10_000_000n });
    const [worker] = await findAgentPda({ agentId }), [claim] = await findClaimPda({ task, bidder: worker });
    const take = () => client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: Uint8Array.from(spec.jobSpecHash) });
    const deliver = () => client.submitTaskResult({ task, worker, claim, authority, proofHash: Buffer.from(sha256Hex(body), "hex"), resultData: new Uint8Array(64).fill(1) });
    tasks.push(task);
    if (open) { if (i < TAKEN) end.push(async () => { await take(); if (i < DELIVERED) await deliver(); }); continue; }
    await take();
    if (ends || i < delivered) await deliver();
    if (!ends) continue;
    end.push(() => client.autoAcceptTaskResult({ task, worker, treasury, creator: wallet.mainAddress as Address, workerAuthority: authority.address, authority }));
  }
  for (let pass = 0; pass < 2; pass++) await wallet.tick();
  await wallet.close();
  // One of the agents stands on the marketplace, as in a wallet that sells, too.
  const seller = await sandbox.market.fundedSigner(), registered = values.randomId32(), folder = join(world.dataDir, "earn", agents[1]!);
  await sandbox.chain.clientFor(seller).registerAgent({ authority: seller, agentId: registered, capabilities: 1n, endpoint: "https://worker.invalid", metadataUri: null, stakeAmount: 10_000_000n });
  saveState(folder, { ...loadState(folder), agentIdHex: values.bytesToHex(registered) });
  sandbox.advanceClock(3_700);
  for (const step of end) await step();
  const [protocol] = await findProtocolConfigPda(), config = svm.getAccount(protocol);
  if (!config.exists) throw new Error("no config");
  const stamped = Buffer.from(config.data); stamped.writeUInt16LE(SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET);
  svm.setAccount({ ...config, data: Uint8Array.from(stamped) });
  const price = Buffer.alloc(134);
  price.set(Buffer.from("22f123639d7ef4cd", "hex")); price[40] = 1; price.set(Buffer.from(PYTH_SOL_USD_FEED_ID, "hex"), 41);
  price.writeBigInt64LE(100n, 73); price.writeBigInt64LE(svm.getClock().unixTimestamp, 93);
  svm.setAccount({ address: PYTH_SOL_USD_ACCOUNT, data: Uint8Array.from(price), programAddress: PYTH_RECEIVER_PROGRAM, lamports: lamports(5_000_000n), executable: false, space: BigInt(price.length) });
  const rpc = vmRpc(svm), context = () => ({ slot: Number(svm.getClock().slot) }), asked: Asked[] = [], log: string[] = [], polls = new PollPolicy();
  // A scan finds the accounts of every transaction there was.
  rpc.sends.push({ keys: history.accounts() } as never);
  // How each call waits for its turn, as the genuine limit is told.
  const limit = new RpcLimit(minute ? rpcLimitFor("marketplace.agenc.tech") : { ratePerSecond: Infinity, burst: 1 }), run = limit.run.bind(limit);
  let wait: string | undefined;
  limit.run = (call, options) => full && ["poll", "display", "idle"].includes(options?.wait ?? "") ? Promise.reject(new RpcBusyError(Date.now() + 5_000, false))
    : run(() => { wait = options?.wait; return call(); }, options);
  const chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", polls, limit, transport: async ({ payload }) => {
    const request = payload as Parameters<typeof rpc.respond>[0], keys = request.params?.[0];
    asked.push({ method: request.method, keys: Array.isArray(keys) ? keys as string[] : [String(keys)], wait });
    const headers = minute?.take(request.method);
    // An answer takes a moment, as on every network.
    await new Promise(resolve => setTimeout(resolve, 20));
    if (headers) limit.observeLeft(headers);
    const result = history(request) ?? (request.method === "getTransaction" ? null
      : request.method === "getEpochInfo" ? { blockHeight: 100, absoluteSlot: context().slot, epoch: 0, slotIndex: 0, slotsInEpoch: 432_000 }
      : request.method === "isBlockhashValid" ? { context: context(), value: true } : rpc.respond(request));
    return { jsonrpc: "2.0", id: request.id, result } as never;
  } });
  const again = world.wallet = await world.reopen({ chain, polls, prices: pythPrice(chain), now: () => Date.now(), log: line => log.push(line) });
  /** The window asks for its figures, its jobs and what happened. */
  const window = async () => (await Promise.all([again.overview({ fresh: true }), again.listJobs({ role: "buying" }, true), again.listJobs({ role: "working" }, true), again.listActivity(30)]))[0];
  return { wallet: again, window, asked, log, tasks, balance: () => String(svm.getBalance(again.mainAddress as Address)) };
}

it("reads every job and the balances while the wallet's own calls hold every turn", async () => {
  const { wallet, window, log } = await comingBack({ full: true });
  wallet.start();
  expect((await window()).offline).toBe(false);
  // The first pass, with every job in it.
  await wallet.tick();
  expect(log.filter(line => line.includes("left out"))).toEqual([]);
  const jobs = await wallet.listJobs({ role: "buying" }, true);
  expect(jobs.filter(job => job.status === "working")).toHaveLength(JOBS - ENDED);
  expect(jobs.filter(job => job.status === "paid")).toHaveLength(ENDED);
}, 120_000);

it("asks once for the window, for every job and for what the ended ones need, and for the history behind every other call", async () => {
  const { wallet, window, asked, tasks } = await comingBack();
  expect((await window()).offline).toBe(false);
  // The window has its figures, its lists and what happened, and behind them what a new job costs. It was 12, for a wallet that
  // does not sell. Each of them waits in line, so nothing that the wallet checks by itself comes before it.
  expect(asked.length).toBeLessThanOrEqual(6);
  expect(new Set(asked.map(({ wait }) => wait))).toEqual(new Set(["bounded"]));
  wallet.start();
  await wallet.tick();
  const said = asked.map(({ method, keys, wait }, i) => `${i + 1} ${method} ${keys.length} ${wait}`).join("\n");
  // Every job with the clock and the balances, and one second look at the ends that the wallet did not cause.
  const looks = asked.filter(({ keys }) => keys.filter(key => tasks.includes(key)).length > 1);
  expect(looks.map(({ wait }) => wait), said).toEqual(["poll", "poll", "poll"]);
  // The history of each address once, on turns that nobody else wants. It was read again after each tidied job.
  const history = asked.filter(({ method, keys }) => method === "getSignaturesForAddress" && !tasks.includes(keys[0]!));
  expect(history.length, said).toBeLessThanOrEqual(10);
  expect(new Set(history.map(({ wait }) => wait))).toEqual(new Set(["poll"]));
  // An ended job is looked up in 2 requests and tidied in 9. All together it was 169, and 164 of them held a turn.
  expect(asked.filter(({ wait }) => wait !== "poll").length, said).toBeLessThanOrEqual(51);
  expect(asked.length, said).toBeLessThanOrEqual(75);
}, 120_000);

it("opens a job that ended meanwhile with what was delivered, and tidies up behind that", async () => {
  const { wallet, tasks } = await comingBack();
  wallet.start();
  const last = (await wallet.listJobs({ role: "buying" }, true)).find(job => job.task === tasks.at(-1))!;
  const tidied = async () => (await wallet.listActivity(100)).filter(({ kind }) => kind === "tidied").map(({ jobId }) => jobId);
  const opened = await wallet.getJob(last.id, true);
  expect([opened.status, opened.result?.text]).toEqual(["paid", "The report."]);
  // Whoever opened it did not wait until the wallet had collected its deposits.
  expect(await tidied()).not.toContain(last.id);
  await wallet.tick();
  expect(await eventually(async () => { const all = await tidied(); return all.length === ENDED && all; })).toContain(last.id);
}, 120_000);

it("asks once who took the jobs that changed meanwhile, and for all of them together, behind the window", async () => {
  const { wallet, window, asked, tasks } = await comingBack({ open: true });
  wallet.start();
  expect((await window()).offline).toBe(false);
  await wallet.tick();
  const status = (await wallet.listJobs({ role: "buying" }, true)).map(job => job.status);
  expect(["waiting", "working", "delivered"].map(one => status.filter(other => other === one).length)).toEqual([JOBS - TAKEN, TAKEN - DELIVERED, DELIVERED]);
  const said = asked.map(({ method, keys, wait }, i) => `${i + 1} ${method} ${keys.length} ${wait}`).join("\n");
  // One scan for 20 jobs, and what each of them reads besides in a few requests. It was 20, and more than one for each.
  const own = asked.filter(({ method, keys }) => method === "getProgramAccounts" || keys.some(key => tasks.includes(key)));
  expect(own.filter(({ method }) => method === "getProgramAccounts"), said).toHaveLength(1);
  expect(own.length, said).toBeLessThanOrEqual(5);
  // They take turns that nobody else wants. What the window needs waits in line.
  expect(new Set(own.map(({ wait }) => wait))).toEqual(new Set(["poll"]));
}, 120_000);

it("pays one delivery after the other in seconds on AgenC's connection, and the balance follows each payment", async () => {
  const minute = countedMinute(), { wallet, window, asked, log, tasks, balance } = await comingBack({ delivered: 5, minute });
  wallet.start();
  expect((await window()).offline).toBe(false);
  const waiting = (await wallet.listJobs({ role: "buying" }, true)).filter(job => tasks.indexOf(job.task!) < 5);
  expect(waiting.map(job => job.status)).toEqual(Array(5).fill("delivered"));
  const before = asked.length, begun = performance.now();
  for (const { id } of waiting) {
    // The card, its figures, the yes, and the window behind it.
    await wallet.getJob(id, true);
    const { quote } = await wallet.reviewRecord(id, undefined, { termsOnly: true });
    expect((await wallet.approveJob(id, undefined, true, undefined, quote!.id, undefined, undefined, await ownerShown(wallet, id, quote!))).status).toBe("paid");
    const view = await window();
    expect([view.offline, !!view.rpcBusy, view.main.balance.lamports]).toEqual([false, false, balance()]);
  }
  // It was 15 to 29 seconds for each of them, with about as many calls. A busy computer needs ten where a quiet one needs three.
  expect(performance.now() - begun).toBeLessThan(5 * 13_000);
  expect(asked.length - before).toBeLessThan(5 * 45);
  expect(minute.refused).toBe(0);
  expect(log.filter(line => line.includes("left out") || line.includes("429"))).toEqual([]);
}, 180_000);
