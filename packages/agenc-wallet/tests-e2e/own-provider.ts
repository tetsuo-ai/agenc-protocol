// A person's wallet on their own Solana provider, over the genuine connection code, asked over its socket as the app asks it. The
// provider is a stand-in that counts ten calls a second. The clock is the test's: it goes on while nothing else is left to do.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  compileTransaction, decompileTransactionMessage, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder, getTransactionEncoder, lamports,
  partiallySignTransaction, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type Address, type RpcTransport,
} from "@solana/kit";
import {
  findAgentPda, findClaimPda, findProtocolConfigPda, findTaskJobSpecPda, getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction,
  getTaskJobSpecDecoder, SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET, values,
} from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { vi } from "vitest";
import { createRpcChain } from "../src/chain.js";
import { connectWallet, type WalletClient } from "../src/client/index.js";
import type { EarnOptions } from "../src/earn.js";
import { PollPolicy } from "../src/poll-policy.js";
import { PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_ACCOUNT, PYTH_SOL_USD_FEED_ID, pythPrice } from "../src/pricing.js";
import { RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { serveWallet } from "../src/server.js";
import { sha256Hex, type MarketServices } from "../src/services.js";
import type { WalletConfig } from "../src/wallet.js";
import { approvedPost, ownerShown, startWorld } from "./harness.js";
import { pastOf, Refusal } from "./from-the-past.js";
import { nodeHistory } from "./node-history.js";
import { vmRpc } from "./startup-rpc.js";
import { enableUsdc, setUsdc } from "./usdc-seed.js";

const realTimeout = setTimeout;
/** One request, as the network gets it. */
type Asked = { id: string; method: string; params: unknown[] };

/** The network's answer to a request, as it comes over the connection. */
export function answered(network: (request: Asked) => unknown, request: Asked) {
  try { return { jsonrpc: "2.0", id: request.id, result: network(request) }; }
  catch (error) { if (error instanceof Refusal) return { jsonrpc: "2.0", id: request.id, error: error.error }; throw error; }
}

/** Waits by the test's clock. */
export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason as Error);
  const stop = () => { clearTimeout(timer); reject(signal!.reason as Error); };
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  signal?.addEventListener("abort", stop, { once: true });
});

/** The clock goes on `step` ms at a time until the work is over. Each step leaves the computer a moment for a signature or a socket. */
export async function pass<T>(work: Promise<T>, step = 5): Promise<T> {
  let over = false;
  const end = () => { over = true; };
  work.then(end, end);
  while (!over) {
    await new Promise<void>(go => realTimeout(go, 1));
    vi.advanceTimersByTime(step);
  }
  return work;
}

/** So many calls a second, and as many at once after a quiet second. Then 429. */
export function provider(perSecond = 10) {
  let left = perSecond, at = Date.now();
  const self = {
    calls: 0, refused: 0,
    /** What another program with the same key takes of it all the time. */
    others: 0,
    /** It refuses the next call, and everything until then. With the seconds it asks to wait, if it names any. */
    refuseUntil: 0, refuseNext: false, retryAfter: undefined as number | undefined, namesTheTime: false,
    /** It takes no calls at all: a status such as 401, or no answer. */
    away: undefined as number | "no answer" | undefined,
    /** What a call meets in place of its answer, when it comes in and again when the network has `taken` it. */
    meets: undefined as ((method: string, taken: boolean) => Error | undefined) | undefined,
    take() {
      const now = Date.now();
      left = Math.min(perSecond, left + (now - at) / 1000 * (perSecond - self.others));
      at = now;
      self.calls += 1;
      if (self.away === "no answer") throw Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ECONNREFUSED") });
      const no = self.away ?? (self.refuseNext || now < self.refuseUntil || left < 1 ? 429 : undefined);
      if (no === undefined) { left -= 1; return; }
      self.refuseNext = false;
      if (no === 429) self.refused += 1;
      const wait = self.namesTheTime ? Math.ceil((self.refuseUntil - now) / 1000) : self.retryAfter;
      const headers = new Headers(no === 429 && wait !== undefined ? { "retry-after": String(wait) } : {});
      throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: no, message: "No", headers } as never);
    },
  };
  return self;
}
export type Provider = ReturnType<typeof provider>;

export const JOBS = 40, RUNNING = 5;
/** A call and its answer are on their way so long each. */
const WAY_MS = 40;

/**
 * A wallet with 40 posted jobs: 5 that somebody works on, some (`waiting`) that are delivered and wait for the person's yes, the rest open.
 * `open` starts it once on a provider of its own, with the app beside it that looks at Market.
 */
export async function ownProviderWorld(waiting = 4, { jobs = JOBS, earn }: { jobs?: number; earn?: EarnOptions } = {}) {
  const world = await startWorld({ mainLamports: 50_000_000_000n, ...(earn && { earn }) });
  const { wallet, sandbox } = world, { svm, moderator } = sandbox.market, history = nodeHistory(svm), past = pastOf(svm);
  past.scans(() => history.accounts() as Address[]);
  await enableUsdc(sandbox);
  await setUsdc(sandbox, wallet.mainAddress, 50_000_000n);
  const body = Buffer.from("The report."), uploader = sandbox.services.resultUploader(moderator.signer)!;
  await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
  const { id: agentId } = await wallet.createAgent("Writer");
  const delivered: string[] = [], working: { jobId: string; deliver(): Promise<unknown> }[] = [];
  for (let i = 0; i < jobs; i++) {
    const { id, task: at } = await approvedPost(wallet, { request: `Write report number ${i}.`, reward: { usdCents: 50 }, reviewWindowSecs: 86_400 });
    if (i >= RUNNING + waiting) continue;
    const task = at as Address, spec = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount((await findTaskJobSpecPda({ task }))[0]))!);
    const authority = await sandbox.market.fundedSigner(), client = sandbox.chain.clientFor(authority), marketId = values.randomId32();
    await client.registerAgent({ authority, agentId: marketId, capabilities: 1n, endpoint: "https://worker.invalid", metadataUri: null, stakeAmount: 10_000_000n });
    const [worker] = await findAgentPda({ agentId: marketId }), [claim] = await findClaimPda({ task, bidder: worker });
    await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: Uint8Array.from(spec.jobSpecHash) });
    const deliver = () => client.submitTaskResult({ task, worker, claim, authority, proofHash: Buffer.from(sha256Hex(body), "hex"), resultData: new Uint8Array(64).fill(1) });
    if (i < RUNNING) { working.push({ jobId: id, deliver }); continue; }
    await deliver();
    delivered.push(id);
  }
  for (let round = 0; round < 2; round++) await wallet.tick();
  // What the person sees of each delivery before they pay for it.
  const seen = new Map<string, Awaited<ReturnType<typeof ownerShown>>>();
  for (const id of delivered) seen.set(id, await ownerShown(wallet, id, (await wallet.reviewRecord(id, undefined, { termsOnly: true })).quote!));
  await wallet.close();

  const [protocol] = await findProtocolConfigPda(), config = svm.getAccount(protocol);
  if (!config.exists) throw new Error("no config");
  const stamped = Buffer.from(config.data);
  stamped.writeUInt16LE(SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET);
  svm.setAccount({ ...config, data: Uint8Array.from(stamped) });
  const price = () => {
    const data = Buffer.alloc(134);
    data.set(Buffer.from("22f123639d7ef4cd", "hex")); data[40] = 1; data.set(Buffer.from(PYTH_SOL_USD_FEED_ID, "hex"), 41);
    data.writeBigInt64LE(100n, 73); data.writeBigInt64LE(svm.getClock().unixTimestamp, 93);
    svm.setAccount({ address: PYTH_SOL_USD_ACCOUNT, data: Uint8Array.from(data), programAddress: PYTH_RECEIVER_PROGRAM, lamports: lamports(5_000_000n), executable: false, space: BigInt(data.length) });
  };
  price();
  const rpc = vmRpc(svm), context = () => ({ slot: Number(svm.getClock().slot) }), sentAt = new Map<string, number>(), begun = Date.now();
  let moved = 0;
  /** A payment is confirmed so long after it was sent. */
  const pace = { confirmedAfterMs: 900 };
  /** What the network says. Its clock goes with the test's. */
  function network(request: Asked): unknown {
    const behind = Math.floor((Date.now() - begun) / 1000) - moved;
    if (behind > 0) { sandbox.advanceClock(behind); moved += behind; price(); }
    // A scan finds the accounts of every transaction there was.
    if (request.method === "getProgramAccounts") rpc.sends.push({ keys: history.accounts() } as never);
    if (request.method === "getEpochInfo") return { blockHeight: 100, absoluteSlot: context().slot, epoch: 0, slotIndex: 0, slotsInEpoch: 432_000 };
    if (request.method === "isBlockhashValid") return { context: context(), value: true };
    const told = history(request);
    if (told !== undefined) return told;
    if (request.method === "getTransaction") return null;
    if (request.method === "sendTransaction") {
      // One signature lands once. The sandbox keeps no history that would tell, so it would run the same transaction again.
      const [wire, { skipPreflight } = {}] = request.params as [string, { skipPreflight?: boolean }?], signature = getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(wire, "base64")));
      if (sentAt.has(signature) && !skipPreflight)
        throw new Refusal({ code: -32002, message: "Transaction simulation failed: This transaction has already been processed", data: { err: "AlreadyProcessed", logs: [], accounts: null, unitsConsumed: 0, returnData: null } });
      if (sentAt.has(signature)) return signature;
    }
    const result = rpc.respond(request);
    if (request.method === "sendTransaction") sentAt.set(String(result), Date.now());
    if (request.method !== "getSignatureStatuses") return result;
    const signatures = request.params[0] as string[], { value } = result as { value: unknown[] };
    for (const [i, signature] of signatures.entries()) if (past.refused.has(signature)) value[i] = { confirmationStatus: "confirmed", err: { InstructionError: [0, { Custom: 1 }] } };
    return { context: context(), value: value.map((status, i) => Date.now() - (sentAt.get(signatures[i]!) ?? 0) < pace.confirmedAfterMs ? null : status) };
  }
  /** The approver of the marketplace sizes and prices its transaction by itself, on a connection of its own. */
  const aside = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
    transport: async ({ payload }) => ({ jsonrpc: "2.0", id: (payload as { id: string }).id, result: network(payload as never) }) as never });
  const services: MarketServices = { ...sandbox.services, trustedModerators: async () => [moderator.address],
    async attestTask(input) {
      const payment = await sandbox.services.attestTask(input);
      if (!payment) return null;
      const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(payment.transaction).messageBytes);
      const body = decompileTransactionMessage(message as Parameters<typeof decompileTransactionMessage>[0]), budget = await aside.computeBudgetFor!(input.payer, body.instructions);
      const priced = compileTransaction({ ...body, instructions: [getSetComputeUnitLimitInstruction(budget.computeUnitLimit), getSetComputeUnitPriceInstruction(budget.computeUnitPrice), ...body.instructions] } as Parameters<typeof compileTransaction>[0]);
      return { ...payment, transaction: Uint8Array.from(getTransactionEncoder().encode(await partiallySignTransaction([moderator.signer.keyPair], priced))) };
    } };

  type More = Partial<Parameters<typeof createRpcChain>[0]>;
  async function open(options: { more?: More | ((polls: PollPolicy) => More); window?: boolean; config?: Partial<WalletConfig>; network?: typeof network } = {}) {
    const own = provider(), polls = new PollPolicy(() => Date.now()), log: string[] = [], asked: { at: number; method: string; wait: string | undefined; refused?: true; wire?: unknown }[] = [];
    const limit = new RpcLimit({ ...rpcLimitFor("rpc.example"), now: () => Date.now(), sleep,
      onRefusal: (ms, reset) => polls.noteRefusal(ms, reset), onAnswer: at => polls.noteAnswer(at) });
    const run = limit.run.bind(limit);
    let wait: string | undefined;
    limit.run = (call, how) => run(() => { wait = how?.wait; return call(); }, how);
    const transport = (async ({ payload }: Parameters<RpcTransport>[0]) => {
      const request = payload as Asked;
      const one: (typeof asked)[number] = { at: Date.now(), method: request.method, wait, ...(request.method === "sendTransaction" && { wire: request.params[0] }) };
      asked.push(one);
      await sleep(WAY_MS);
      try {
        own.take();
        const instead = own.meets?.(request.method, false);
        if (instead) throw instead;
      } catch (error) { one.refused = true; throw error; }
      const answer = answered(options.network ?? network, request), lost = own.meets?.(request.method, true);
      if (lost) throw lost;
      await sleep(WAY_MS);
      return answer;
    }) as RpcTransport;
    const chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.example", polls, limit, transport, ...(typeof options.more === "function" ? options.more(polls) : options.more) });
    const opened = await world.reopen({ chain, polls, services, prices: pythPrice(chain), now: () => Date.now(), log: line => log.push(line), ...options.config });
    world.wallet = opened;
    const ownerToken = randomBytes(32).toString("hex"), socketPath = join(world.dataDir, "w.sock");
    const server = await pass(serveWallet({ wallet: opened, socketPath, ownerToken, agentExists: id => opened.hasAgent(id), log: line => log.push(line) }));
    const app = await pass(connectWallet({ socketPath, token: ownerToken })) as WalletClient;
    opened.start();
    const look = () => Promise.allSettled([app.call("overview", { fresh: true }), app.call("jobs.list", { role: "buying" }), app.call("jobs.list", { role: "working" }), app.call("activity.list", { limit: 30 })]);
    void look();
    const looking = options.window === false ? undefined : setInterval(() => { void look(); }, 20_000);
    /** What the app waits for, in seconds, and what the provider counted meanwhile. */
    async function timed<T>(work: () => Promise<T>) {
      const from = Date.now(), calls = own.calls, refused = own.refused;
      const answer = await pass(work().then(value => ({ value }), (error: unknown) => ({ error: error as Error })));
      const waits: Record<string, number> = {};
      for (const one of asked) if (one.at >= from) waits[one.wait ?? "none"] = (waits[one.wait ?? "none"] ?? 0) + 1;
      return { ...answer, seconds: (Date.now() - from) / 1000, calls: own.calls - calls, refused: own.refused - refused, waits };
    }
    const later = (ms: number) => pass(sleep(ms), 50);
    /** Until the wallet's timer begins to check the jobs, or until one of its checks was refused. */
    async function until(happened: () => boolean) {
      for (let i = 0; !happened(); i++) {
        if (i > 7_000) throw new Error("nothing happened");
        await later(50);
      }
    }
    const checks = () => asked.filter(one => one.wait === "poll").length;
    return {
      own, app, wallet: opened, limit, polls, log, asked, chain, timed, look, agentId, listing: world.listing,
      /** The first of the deliveries that is not paid yet. */
      delivery: () => { const jobId = delivered.shift()!; return { jobId, shown: seen.get(jobId)! }; },
      later,
      async checksBegin() { const before = checks(); await until(() => checks() > before); },
      async checkRefused() { const before = own.refused; await until(() => own.refused > before); },
      async close() {
        if (looking) clearInterval(looking);
        app.close();
        await pass(server.close());
        await pass(opened.close());
      },
    };
  }
  /** The jobs that somebody works on and can deliver meanwhile. */
  return { world, open, network, sentAt, working, pace, past };
}
export type Opened = Awaited<ReturnType<Awaited<ReturnType<typeof ownProviderWorld>>["open"]>>;

/** What a person asks the price of, and then says yes to. */
export const STEPS = {
  "sending money": (w: Opened) => ({
    price: async () => (await w.app.call("wallet.transferQuote", { kind: "fund", asset: "USDC", agentId: w.agentId, amount: { units: "300000" } })).id,
    yes: async (id: string) => (await w.app.call("wallet.confirmTransfer", { id })).state,
    done: "confirmed",
  }),
  "paying for a delivery": (w: Opened) => {
    const { jobId, shown } = w.delivery();
    return {
      price: async () => (await w.app.call("jobs.reviewRecord", { jobId, termsOnly: true })).quote!.id,
      yes: async (quoteId: string) => {
        // The job is open in the window, which reads it now and then. The yes comes in the middle of that.
        void w.app.call("jobs.get", { jobId }).catch(() => undefined);
        await sleep(20);
        return (await w.app.call("jobs.approve", { jobId, quoteId, shown })).job.status;
      },
      done: "paid",
    };
  },
  "a hire": (w: Opened) => ({
    price: async () => (await w.app.call("wallet.quoteHire", { agentId: w.agentId, listing: w.listing, request: "Write a haiku about salt water." })).approval!.id,
    yes: async (approvalId: string) => (await w.app.call("approvals.decide", { approvalId, approve: true })).job.status,
    done: "waiting",
  }),
} as const;
export type Step = keyof typeof STEPS;
