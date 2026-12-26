import { expect, it } from "vitest";
import {
  generateKeyPairSigner, getAddressDecoder, getSignatureFromTransaction, getTransactionDecoder, SolanaError,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, type RpcTransport,
} from "@solana/kit";
import { approvedSend } from "../src/approved-send.js";
import { createRpcChain, pollRead, readFor, SYSTEM_PROGRAM_ADDRESS, transferInstruction } from "../src/chain.js";
import { RpcBusyError, RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { inTransportScope, type PendingListingSend } from "../src/transport-scope.js";

const start = Date.UTC(2026, 11, 17, 17);
const network = { code: "NETWORK", message: "The network could not be reached. Try again in a moment." };
const confirmed = { confirmationStatus: "confirmed", err: null };
function refusal(headers: Record<string, string> = {}, statusCode = 429) {
  return new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    statusCode, headers: new Headers(headers), message: "Busy",
  });
}

// Use the wallet's RPC, SDK client, limiter and receipt hooks. Only HTTP and
// the limiter's clock are fake. Every first copy carries a preflight.
async function fixture(reply: (method: string, n: number) => unknown = () => undefined, rate = Infinity) {
  const signer = await generateKeyPairSigner();
  const events: { method: string; at: number; params: unknown[] }[] = [];
  const receipts: PendingListingSend[] = [];
  const confirmations: string[] = [];
  const controller = new AbortController();
  let now = start;
  const elapsed = () => now - start;
  const limit = new RpcLimit({ ratePerSecond: rate, burst: 1, now: () => now,
    sleep: async ms => { now += ms; } });
  const attempts = (method: string) => events.filter(event => event.method === method);
  const transport = (async ({ payload }) => {
    const { method, id, params } = payload as { method: string; id: string; params: unknown[] };
    events.push({ method, at: elapsed(), params });
    const answer = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const value = (value: unknown) => answer({ context: { slot: 1 }, value });
    const result = await reply(method, attempts(method).length);
    if (result instanceof Error) throw result;
    switch (method) {
      case "getAccountInfo": return value(null);
      case "getMultipleAccounts": return value((params[0] as string[]).map(() => null));
      case "getBalance": return value(42);
      case "simulateTransaction": return value({ err: null, unitsConsumed: 1_000 });
      case "getRecentPrioritizationFees": return answer([]);
      case "getLatestBlockhash": return value({ blockhash: "1".repeat(32), lastValidBlockHeight: 150 });
      case "sendTransaction":
        return answer(getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"))));
      case "getSignatureStatuses": return value([result === undefined ? confirmed : result]);
      case "getEpochInfo": return answer(result === null ? {} : { blockHeight: result ?? 100 });
      default: throw new Error(method);
    }
  }) as RpcTransport;
  const chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", transport, limit });
  const read = () => chain.getBalance(signer.address);
  const send = (remaining?: () => number, finalCheck?: () => Promise<void>) => approvedSend(() => inTransportScope({
    signal: controller.signal,
    ...(finalCheck && { finalCheck }),
    sending: receipt => { receipts.push(receipt); },
    confirmed: signature => { confirmations.push(signature); },
  }, () => chain.clientFor(signer, { review: true }).send([transferInstruction(signer, signer.address, 1n)])), remaining);
  return { chain, limit, read, send, attempts, elapsed, receipts, confirmations, controller };
}

it.each([
  [429, "retry-after", "3", 3_000],
  [503, "retry-after", new Date(start + 5_000).toUTCString(), 5_000],
  [429, "x-ratelimit-reset", String(start / 1_000 + 4), 4_000],
  [429, "ratelimit-reset", "6", 6_000],
] as const)("waits for HTTP %i %s %s before repeating only the refused simulation", async (code, key, value, wait) => {
  const rpc = await fixture((method, n) => method === "simulateTransaction" && n === 1 ? refusal({ [key]: value }, code) : undefined);
  const { signature } = await rpc.send();
  expect(rpc.attempts("simulateTransaction").map(r => r.at)).toEqual([0, wait]);
  expect(rpc.attempts("getLatestBlockhash")).toHaveLength(1);
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
  expect(rpc.confirmations).toEqual([signature]);
  expect(rpc.limit.paused).toBe(true);
});

it.each([3_500, 60_000])("stops a persistent refusal at the earlier of the quote and one minute (%i ms)", async budget => {
  const rpc = await fixture(() => refusal());
  await expect(approvedSend(rpc.read, () => budget === 60_000 ? Infinity : budget - rpc.elapsed())).rejects.toMatchObject(network);
  expect(rpc.elapsed()).toBe(budget);
  const times = rpc.attempts("getBalance").map(r => r.at);
  expect(times.length).toBeGreaterThan(1);
  expect(times.length).toBeLessThanOrEqual(11);
  expect(times.at(-1)).toBeLessThan(budget);
  expect(rpc.receipts).toHaveLength(0);
});

it("shares the wait budget across approval reads and never tries early on a long Retry-After", async () => {
  const rpc = await fixture((_, n) => n === 2 ? undefined : refusal({ "Retry-After": "40" }));
  await expect(approvedSend(async () => { await rpc.read(); await rpc.read(); })).rejects.toMatchObject(network);
  expect(rpc.attempts("getBalance").map(r => r.at)).toEqual([0, 40_000, 40_000]);
  expect(rpc.elapsed()).toBe(60_000);
});

it("lets an approved send finish at the connection's pace during an unrelated background pause", async () => {
  let ready!: () => void;
  let resume!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const rpc = await fixture(method => {
    if (method === "simulateTransaction") { ready(); return gate; }
    if (method === "getBalance") return refusal({ "Retry-After": "120" });
  }, 2);
  const sending = rpc.send();
  await started;
  await expect(rpc.read()).rejects.toMatchObject(network);
  resume();
  await sending;
  await expect(pollRead(rpc.read)).rejects.toMatchObject(network);
  expect(rpc.attempts("getBalance")).toHaveLength(1);
  expect(rpc.limit.paused).toBe(true);
  expect(rpc.elapsed()).toBeGreaterThanOrEqual(2_000);
  expect(rpc.elapsed()).toBeLessThan(5_000);
});

it("charges approved turns at the pace after a refusal even across the end of a pause", async () => {
  let now = 0;
  const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), now: () => now,
    sleep: async ms => { now += ms; } });
  const startTime = async () => now;
  await expect(limit.run(async () => { throw refusal(); })).rejects.toBeInstanceOf(SolanaError);
  now = limit.pausedUntil - 300;
  expect(await limit.run(startTime, { wait: "approved" })).toBe(14_700);
  expect(await limit.run(startTime, { wait: "approved" })).toBeCloseTo(14_950);
  now = limit.pausedUntil;
  // A background check pays for its turn at the same pace.
  expect(await limit.run(startTime, { wait: "poll" })).toBeCloseTo(15_200);
  expect(await limit.run(startTime)).toBeCloseTo(15_450);
});

it.each([true, false])("isolates an approved account read from a concurrent settlement (approved first %s)", async first => {
  const rpc = await fixture(method => method === "getBalance" ? refusal() : undefined);
  await expect(rpc.read()).rejects.toMatchObject(network);
  const read = () => rpc.chain.readRawAccount(SYSTEM_PROGRAM_ADDRESS);
  const results = await Promise.allSettled(first ? [approvedSend(read), read()] : [read(), approvedSend(read)]);
  expect(results[first ? 0 : 1]).toEqual({ status: "fulfilled", value: null });
  expect(results[first ? 1 : 0]).toMatchObject({ status: "rejected", reason: network });
  expect(rpc.attempts("getAccountInfo")).toHaveLength(1);
  expect(rpc.limit.paused).toBe(true);
});

it("keeps approved bulk reads within the action reserve and display and poll batches wide", async () => {
  const rpc = await fixture();
  const keys = Array.from({ length: 10 }, (_, i) => getAddressDecoder().decode(new Uint8Array(32).fill(i + 1)));
  await approvedSend(async () => {
    await rpc.chain.readRawAccounts(keys);
    await rpc.chain.getBalances(keys);
    const read = () => Promise.all(keys.map(key => rpc.chain.readRawAccount(key)));
    await readFor("display", read);
    await pollRead(read);
  });
  const action = [keys.slice(0, 8), keys.slice(8)].map(part => [part, { commitment: "confirmed", encoding: "base64" }]);
  const calls = rpc.attempts("getMultipleAccounts");
  expect(calls.slice(0, 4).map(row => row.params)).toEqual([...action, ...action]);
  expect(calls.slice(4).map(row => row.params[0])).toEqual([keys, keys]);
});

it("batches duplicate receipt checks only within the same approval", async () => {
  const rpc = await fixture();
  const check = () => rpc.chain.reviewSendOutcome!({ signature: "a", lastValidBlockHeight: "150" });
  const checks = () => Promise.all([check(), check()]);
  const results = await Promise.all([checks(), approvedSend(checks), approvedSend(checks)]);
  expect(results.flat()).toEqual(Array(6).fill("landed"));
  expect(rpc.attempts("getSignatureStatuses")).toHaveLength(3);
});

it("checks history and lifetime before retrying a refused first copy with identical signed bytes", async () => {
  const rpc = await fixture((method, n) => {
    if (method === "sendTransaction" && n === 1) return refusal({ "Retry-After": "2" });
    if (method === "getSignatureStatuses" && n === 1) return null;
  });
  const { signature } = await rpc.send();
  const copies = rpc.attempts("sendTransaction");
  expect(copies.map(row => row.at)).toEqual([0, 2_000]);
  expect(copies[1]!.params).toEqual(copies[0]!.params);
  expect(rpc.attempts("getEpochInfo")).toHaveLength(1);
  expect(rpc.attempts("getLatestBlockhash")).toHaveLength(1);
  expect(rpc.receipts.map(row => row.signature)).toEqual([signature]);
  expect(rpc.confirmations).toEqual([signature]);
});

it.each(["sendTransaction", "getSignatureStatuses", "getEpochInfo"])(
  "confirms the original wire after a lost %s response and refused status reads", async lost => {
    const rpc = await fixture((method, n) => {
      if (lost === method && n === 1) return new DOMException("Request timed out", "TimeoutError");
      if (method !== "getSignatureStatuses") return;
      // Height is first needed at the rebroadcast check, after 14 polls.
      if (lost === "getEpochInfo") {
        if (n <= 14) return null;
        n -= 13;
      }
      if (n <= 3) return refusal({ "Retry-After": "2" });
    });
    const { signature } = await rpc.send(() => 500 - rpc.elapsed());
    const checks = rpc.attempts("getSignatureStatuses");
    expect(checks).toHaveLength(lost === "getEpochInfo" ? 17 : 4);
    expect(checks.every(r => String(r.params[0]) === signature)).toBe(true);
    expect(checks.at(-1)!.params[1]).toMatchObject({ searchTransactionHistory: true });
    expect(rpc.elapsed()).toBeGreaterThanOrEqual(5_000);
    expect(rpc.confirmations).toEqual([signature]);
    expect(rpc.attempts("sendTransaction")).toHaveLength(1);
    expect(rpc.receipts).toHaveLength(1);
  });

it("finds a landed signature on the history recheck past expiry even when that read is refused", async () => {
  const rpc = await fixture((method, n) => {
    if (method === "sendTransaction") return refusal();
    if (method === "getEpochInfo") return 151;
    if (method === "getSignatureStatuses") return n === 1 ? null : n === 2 ? refusal() : confirmed;
  });
  const { signature } = await rpc.send();
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
  expect(rpc.confirmations).toEqual([signature]);
});

it("keeps a confirmed on-chain error after a 429 as a failure with its own signature", async () => {
  const rpc = await fixture((method, n) => method === "getSignatureStatuses"
    ? n === 1 ? refusal() : { ...confirmed, err: { InstructionError: [0, "InvalidArgument"] } } : undefined);
  await expect(rpc.send()).rejects.toMatchObject({ signature: expect.any(String) });
  expect(rpc.attempts("getSignatureStatuses")).toHaveLength(2);
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
  expect(rpc.confirmations).toHaveLength(0);
});

it("adds no status or height calls to a healthy send", async () => {
  const rpc = await fixture();
  await rpc.send();
  expect(rpc.attempts("getLatestBlockhash")).toHaveLength(1);
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
  expect(rpc.attempts("getSignatureStatuses")).toHaveLength(1);
  expect(rpc.attempts("getEpochInfo")).toHaveLength(0);
});

it("never dispatches a transaction that expired during a refused final check", async () => {
  const rpc = await fixture((method, n) => {
    if (method === "getBalance" && n === 1) return refusal();
    if (method === "getEpochInfo") return 151;
  });
  await expect(rpc.send(undefined, async () => { await rpc.read(); })).rejects.toThrow();
  expect(rpc.attempts("sendTransaction")).toHaveLength(0);
  expect(rpc.receipts).toHaveLength(1);
  expect(await rpc.chain.workOutcome!(rpc.receipts[0]!)).toBe("expired");
  expect(rpc.attempts("getSignatureStatuses")).toHaveLength(0);
});

it("checks a plain timeout against history through the final block instead of sending again", async () => {
  const rpc = await fixture((method, n) => {
    if (method === "sendTransaction") return new Error("Request timed out");
    if (method === "getSignatureStatuses") return null;
    if (method === "getEpochInfo") return n === 1 ? 150 : 151;
  });
  await expect(rpc.send()).rejects.toMatchObject({ signature: expect.any(String) });
  // Two observations, the post-expiry recheck and the SDK's own final history check.
  expect(rpc.attempts("getSignatureStatuses")).toHaveLength(4);
  expect(rpc.attempts("getEpochInfo")).toHaveLength(2);
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
  expect(rpc.receipts).toHaveLength(1);
});

it("does not post again after the quote expires, even if an earlier HTTP refusal hid a landing", async () => {
  const rpc = await fixture((method, n) => {
    if (method === "sendTransaction") return refusal({ "Retry-After": "3" });
    if (method === "getSignatureStatuses" && n === 1) return null;
  });
  const { signature } = await rpc.send(() => 2_500 - rpc.elapsed());
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
  expect(rpc.confirmations).toEqual([signature]);
});

it("leaves a long outage for reconciliation without losing the signature or reporting a failure", async () => {
  let outage = true;
  const rpc = await fixture(method => method === "getSignatureStatuses" && outage ? refusal() : undefined);
  await expect(rpc.send()).rejects.toMatchObject({ signature: expect.any(String) });
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
  expect(rpc.attempts("getSignatureStatuses").length).toBeLessThan(20);
  expect(rpc.elapsed()).toBe(120_000);
  expect(rpc.receipts).toHaveLength(1);
  expect(rpc.confirmations).toHaveLength(0);
  outage = false;
  expect(await rpc.chain.workOutcome!(rpc.receipts[0]!)).toBe("landed");
});

it("keeps a follow-up read available after the send's refusal budget has ended", async () => {
  const rpc = await fixture((method, n) => method === "getBalance" && n === 1 ? refusal() : undefined);
  await approvedSend(async () => {
    await rpc.read();
    await rpc.limit.sleep(60_000);
    await expect(rpc.read()).resolves.toBe(42n);
  });
});

it("keeps polls and display reads behind a pause even inside an approval", async () => {
  const rpc = await fixture((_, n) => n === 1 ? refusal() : undefined);
  await expect(rpc.read()).rejects.toMatchObject(network);
  await approvedSend(async () => {
    await expect(pollRead(rpc.read)).rejects.toMatchObject(network);
    await expect(readFor("display", rpc.read)).rejects.toMatchObject(network);
    await expect(rpc.read()).resolves.toBe(42n);
  });
  expect(rpc.attempts("getBalance")).toHaveLength(2);
});

it("does not mistake an incomplete height read for expiry after a refused status read", async () => {
  const rpc = await fixture((method, n) => {
    if (method === "getSignatureStatuses") return n === 1 ? refusal() : n < 5 ? null : confirmed;
    if (method === "getEpochInfo") return null;
  });
  const { signature } = await rpc.send();
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
  expect(rpc.confirmations).toEqual([signature]);
});

it("stops repeating an HTTP refusal at the quote and checks the same receipt through expiry", async () => {
  const rpc = await fixture((method, n) => {
    if (method === "sendTransaction") return refusal();
    if (method === "getSignatureStatuses") return null;
    if (method === "getEpochInfo") return n === 4 ? 151 : 150;
  });
  await expect(rpc.send(() => 3_500 - rpc.elapsed())).rejects.toMatchObject({ signature: expect.any(String) });
  const copies = rpc.attempts("sendTransaction");
  expect(copies.map(r => r.at)).toEqual([0, 1_000, 3_000]);
  expect(new Set(copies.map(r => r.params[0])).size).toBe(1);
  expect(rpc.receipts).toHaveLength(1);
  expect(rpc.attempts("getEpochInfo").at(-1)?.at).toBeGreaterThan(3_500);
});

it("does not retry or wait out a program's preflight rejection", async () => {
  const rpc = await fixture(method => method === "sendTransaction"
    ? new Error("Transaction simulation failed") : undefined);
  await expect(rpc.send()).rejects.toThrow(/simulation failed/);
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
  expect(rpc.elapsed()).toBe(0);
});

it("checks a person's signature every 300 ms from the reply without looking up height on a short wait", async () => {
  const rpc = await fixture((method, n) => method === "getSignatureStatuses" && n < 5 ? null : undefined);
  await rpc.send();
  expect(rpc.attempts("getSignatureStatuses").map(row => row.at)).toEqual([300, 600, 900, 1200, 1500]);
  expect(rpc.attempts("getEpochInfo")).toHaveLength(0);
  expect(rpc.attempts("sendTransaction")).toHaveLength(1);
});

it("slows a long wait after six seconds and again after thirty", async () => {
  const rpc = await fixture((method, n) => method === "getSignatureStatuses" && n < 46 ? null : undefined);
  await rpc.send();
  const times = rpc.attempts("getSignatureStatuses").map(row => row.at);
  expect(times.slice(18, 22)).toEqual([5700, 6000, 7000, 8000]);
  expect(times.slice(-3)).toEqual([30000, 32000, 34000]);
  expect(rpc.attempts("getEpochInfo")[0]!.at).toBeGreaterThanOrEqual(4000);
});
