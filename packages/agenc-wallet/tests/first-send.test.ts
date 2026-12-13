// 0.1.24: a worker's first Submit often failed on mainnet while the second landed at once (2026-12-03): one expired
// unlanded, one failed its preflight ("Transaction simulation failed", no detail logged). The wallet read the job
// again after signing, through a connection that allows 1.5 calls a second and pauses 15 s after a refusal, while the
// signed transaction's blockhash (about 150 blocks, some 30 s on mainnet) aged. A buyer's turn-down was handed to the
// node once, with the node told never to pass it on again, and it expired unlanded too. These tests play a busy
// connection where every call costs blocks, and a node that drops a first copy.
import { expect, it, vi } from "vitest";
import {
  generateKeyPairSigner, getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder, getSignatureFromTransaction,
  getTransactionDecoder, SolanaError, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, type Address, type RpcTransport, type Transaction,
} from "@solana/kit";
import { AGENC_COORDINATION_ERROR__SUBMISSION_ALREADY_PENDING, AGENC_COORDINATION_PROGRAM_ADDRESS, createMarketplaceClient, type Transport } from "@tetsuo-ai/marketplace-sdk";
import { createRpcChain, limitedTransport, REBROADCAST_MS, transferInstruction, type Chain } from "../src/chain.js";
import { reservationSigner } from "../src/child-reservations.js";
import { WalletError } from "../src/errors.js";
import { hideFromLog } from "../src/log.js";
import { RpcBusyError, RpcLimit } from "../src/rpc-limit.js";
import { describeSendFailure } from "../src/send-refusal.js";
import { CHECKS_FRESH_MS, inTransportScope, type PendingListingSend } from "../src/transport-scope.js";

/** Produced blocks a recent blockhash stays valid for, and the blocks a node's preflight needs left (Agave). */
const LIFETIME = 150;
const PREFLIGHT_MARGIN = 6;

/**
 * A node behind a busy connection: every call waits its turn, and the chain moves on meanwhile. `blocksPerCall`
 * 8 is about 1.6 s a call at mainnet's 5 blocks a second, a 1.5-calls-a-second connection shared with the rest of
 * the wallet. A transaction is refused in preflight (Blockhash not found) once its blockhash has 6 blocks or fewer
 * left, and lands once a copy of it is accepted, unless `dropFirst` loses the first copy on its way.
 */
function busyNode(options: { blocksPerCall: number; dropFirst?: boolean; msPerBlock?: number; refuse?: string }) {
  let calls = 0;
  const started = Date.now();
  // Blocks go by with every call, and with time when `msPerBlock` is set (a pause of the connection).
  const now = () => 10_000 + calls * options.blocksPerCall +
    (options.msPerBlock ? Math.floor((Date.now() - started) / options.msPerBlock) : 0);
  let height = now();
  const lifetimes = new Map<string, number>();
  const landed = new Set<string>();
  const methods: string[] = [];
  const copies: Array<{ wire: string; signature: string; config: Record<string, unknown> }> = [];
  let hashes = 0;
  const transport = (async ({ payload }) => {
    const { method, id, params } = payload as { id: string; method: string; params: unknown[] };
    methods.push(method);
    calls += 1;
    height = now();
    const answer = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "getBalance":
        // Another caller sharing the connection is turned away: the wallet pauses every call.
        if (params[0] === options.refuse)
          throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers: new Headers(), message: "Too Many Requests", statusCode: 429 });
        return answer({ context: { slot: height }, value: 1_000_000_000 });
      case "getLatestBlockhash": {
        hashes += 1;
        const blockhash = `${"1".repeat(31)}${"23456789ABCDEFGH"[hashes % 16]}`;
        lifetimes.set(blockhash, height + LIFETIME);
        return answer({ context: { slot: height }, value: { blockhash, lastValidBlockHeight: height + LIFETIME } });
      }
      case "sendTransaction": {
        const wire = Buffer.from(String(params[0]), "base64");
        const tx = getTransactionDecoder().decode(wire);
        const signature = getSignatureFromTransaction(tx);
        const blockhash = getCompiledTransactionMessageDecoder().decode(tx.messageBytes).lifetimeToken;
        const config = (params[1] ?? {}) as Record<string, unknown>;
        copies.push({ wire: String(params[0]), signature, config });
        const lastValid = lifetimes.get(blockhash) ?? 0;
        if (!config.skipPreflight && lastValid - height <= PREFLIGHT_MARGIN) {
          return { jsonrpc: "2.0", id, error: { code: -32002, message: "Transaction simulation failed: Blockhash not found",
            data: { err: "BlockhashNotFound", accounts: null, logs: [], unitsConsumed: 0, returnData: null } } };
        }
        if (height <= lastValid && !(options.dropFirst && copies.length === 1)) landed.add(signature);
        return answer(signature);
      }
      case "getRecentPrioritizationFees": return answer([]);
      case "simulateTransaction": {
        // The payer pays the fee and nothing else moves.
        const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64")).messageBytes);
        if (message.version !== 0) throw new Error("Expected a v0 simulation.");
        const limit = Buffer.from(message.instructions[0]!.data!).readUInt32LE(1);
        const price = Buffer.from(message.instructions[1]!.data!).readBigUInt64LE(1);
        const fee = 5_000 + Number((BigInt(limit) * price + 999_999n) / 1_000_000n);
        const pre = message.staticAccounts.map(() => 1_000_000_000);
        return answer({ context: { slot: height }, value: { err: null, logs: [], accounts: null, unitsConsumed: 1_000, returnData: null,
          preBalances: pre, postBalances: pre.map((lamports, i) => i === 0 ? lamports - fee : lamports), fee } });
      }
      case "getSignatureStatuses":
        return answer({ context: { slot: height }, value: (params[0] as string[]).map(signature =>
          landed.has(signature) ? { confirmationStatus: "confirmed", err: null, slot: height, confirmations: 1 } : null) });
      case "getEpochInfo":
        return answer({ absoluteSlot: height, blockHeight: height, epoch: 0, slotIndex: 0, slotsInEpoch: 432_000, transactionCount: null });
      default:
        throw new Error(`Unexpected call ${method}`);
    }
  }) as RpcTransport;
  return { transport, methods, copies, landed, height: () => height };
}

function scope(beforeSend?: () => Promise<void>) {
  const pending: PendingListingSend[] = [];
  const context = {
    signal: new AbortController().signal, timeoutMs: 120_000,
    ...(beforeSend && { beforeSend }),
    sending: (receipt: PendingListingSend) => { pending.push(receipt); },
    confirmed: () => {},
  };
  return { pending, run: <T>(work: () => Promise<T>) => inTransportScope(context, work) };
}

it("reads a step's blockhash after its checks, so the checks' calls on a busy connection cannot age it", async () => {
  const node = busyNode({ blocksPerCall: 8 });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport });
  const signer = await generateKeyPairSigner();
  // A chosen Submit's last checks read the job again: about twenty calls (two of them simulations). Here twenty
  // reads at 8 blocks each, 160 blocks: more than a blockhash's whole life.
  let checks = 0;
  const active = scope(async () => {
    checks += 1;
    for (let read = 0; read < 20; read++) await chain.getBalance(signer.address);
  });
  const result = await active.run(() =>
    chain.clientFor(signer).send([transferInstruction(signer, signer.address, 1n)], { maxRetries: 0 }));
  expect(node.landed.has(result.signature)).toBe(true);
  expect(checks).toBe(1);
  // The checks first, then the blockhash, then the send: no call between the blockhash and the dispatch.
  const at = node.methods.indexOf("getLatestBlockhash");
  expect(node.methods.slice(0, at)).toEqual(["simulateTransaction", "getRecentPrioritizationFees", ...Array(20).fill("getBalance")]);
  expect(node.methods[at + 1]).toBe("sendTransaction");
  expect(active.pending).toHaveLength(1);
  expect(node.copies.map(copy => copy.signature)).toEqual([result.signature]);
});

it("previews the priced transaction without reading a blockhash or running send checks", async () => {
  // A chosen step simulates its instruction (the job's quote and its checks do) before its yes is authorized, and
  // its checks refuse until then: only a send's own blockhash may run them.
  const node = busyNode({ blocksPerCall: 1 });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport });
  const signer = await generateKeyPairSigner();
  let checks = 0;
  const active = scope(async () => {
    checks += 1;
    throw new Error("Review a new job quote.");
  });
  const simulated = await active.run(() => chain.simulateWork!(signer.address, transferInstruction(signer, signer.address, 1n)));
  expect(simulated).toEqual({ changes: [{ address: signer.address, delta: "-5002" }], fee: "5002" });
  expect(checks).toBe(0);
  expect(node.methods).toEqual(["simulateTransaction", "getRecentPrioritizationFees", "simulateTransaction"]);
});

it("still checks bytes signed elsewhere before their dispatch, and a failed check sends nothing", async () => {
  const node = busyNode({ blocksPerCall: 1 });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport });
  const signer = await generateKeyPairSigner();
  let refuse = false;
  const active = scope(async () => {
    await chain.getBalance(signer.address);
    if (refuse) throw new Error("The job changed.");
  });
  refuse = true;
  await expect(active.run(() => chain.clientFor(signer).send([transferInstruction(signer, signer.address, 1n)], { maxRetries: 0 })))
    .rejects.toThrow(/The job changed/);
  expect(node.methods).not.toContain("getLatestBlockhash");
  expect(node.methods).not.toContain("sendTransaction");
  expect(active.pending).toEqual([]);
});

it("hands a dropped first copy on again while its blockhash is valid, the same signature, for work and for buyer decisions", async () => {
  for (const review of [false, true]) {
    const node = busyNode({ blocksPerCall: 1, dropFirst: true });
    const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport });
    const signer = await generateKeyPairSigner();
    const active = scope();
    const started = Date.now();
    const result = await active.run(() => chain.clientFor(signer, { review }).send([transferInstruction(signer, signer.address, 1n)], { maxRetries: 0 }));
    expect(node.landed.has(result.signature)).toBe(true);
    // One signature: the first copy with its preflight, then the same bytes without one.
    expect(new Set(node.copies.map(copy => copy.signature))).toEqual(new Set([result.signature]));
    expect(node.copies.length).toBeGreaterThanOrEqual(2);
    expect(new Set(node.copies.map(copy => copy.wire)).size).toBe(1);
    expect(node.methods.filter(method => method === "simulateTransaction")).toHaveLength(1);
    expect(node.copies[0]!.config).toMatchObject({ encoding: "base64", preflightCommitment: "confirmed" });
    // A buyer decision no longer tells the node never to pass it on (maxRetries 0).
    expect(node.copies[0]!.config.maxRetries).toBeUndefined();
    for (const copy of node.copies.slice(1)) expect(copy.config).toMatchObject({ encoding: "base64", skipPreflight: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(REBROADCAST_MS - 50);
    expect(active.pending).toHaveLength(1);
  }
}, 30_000);

it("logs what the node's simulation said when it refused a send in its preflight", async () => {
  const node = busyNode({ blocksPerCall: 200 });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport });
  const signer = await generateKeyPairSigner();
  // 200 blocks a call: the blockhash has run out by the time the send arrives.
  const failure = await scope().run(() => chain.clientFor(signer).send([transferInstruction(signer, signer.address, 1n)]))
    .catch((error: unknown) => error);
  expect(node.copies).toHaveLength(1);
  expect(node.methods.filter(method => method === "getLatestBlockhash")).toHaveLength(1);
  expect(describeSendFailure(failure)).toContain("SolanaError #-32002 (preflight refused) unitsConsumed 0 <- SolanaError #7050008 (blockhash not found)");
  const logged = describeSendFailure(Object.assign(new Error("Transaction failed"), {
    logs: ["Program log: Instruction: SubmitTaskResult", `Program log: ${"x".repeat(500)}`],
  }));
  expect(logged).toBe("Error; program logs: Instruction: SubmitTaskResult (and 1 other line)");
});

it("keeps one signature when a caller asks the wallet to retry an expired blockhash", async () => {
  const node = busyNode({ blocksPerCall: 200 });
  const chain = createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.invalid", transport: node.transport });
  const signer = await generateKeyPairSigner();
  await expect(scope().run(() => chain.clientFor(signer).send(
    [transferInstruction(signer, signer.address, 1n)], { maxRetries: 3 },
  ))).rejects.toThrow();
  expect(node.copies).toHaveLength(1);
  expect(node.methods.filter(method => method === "getLatestBlockhash")).toHaveLength(1);
});

it("keeps a step's blockhash fresh when the connection pauses while its checks read the chain", async () => {
  // Review of 0.1.24: the limiter pauses every call for a while after a refusal (here 1.5 s, about 190 blocks at
  // 8 ms a block: longer than a blockhash lives). A pause between the blockhash and the send recreated the failure.
  const node = busyNode({ blocksPerCall: 1, msPerBlock: 8, refuse: "Refused1111111111111111111111111111111111111" });
  const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1, pauseMs: 1_500, maxWaitMs: 10_000 });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport, limit });
  const signer = await generateKeyPairSigner();
  const active = scope(async () => {
    // Another caller on the same connection is turned away as the checks start: the reads wait out the pause.
    await chain.getBalance("Refused1111111111111111111111111111111111111" as Address).catch(() => null);
    for (let read = 0; read < 3; read++) await chain.getBalance(signer.address);
  });
  const result = await active.run(() =>
    chain.clientFor(signer).send([transferInstruction(signer, signer.address, 1n)], { maxRetries: 0 }));
  expect(limit.counts.pauses).toBe(1);
  expect(node.landed.has(result.signature)).toBe(true);
  const at = node.methods.indexOf("getLatestBlockhash");
  expect(node.methods[at + 1]).toBe("sendTransaction");
});

it("sends another copy of a send only on a free turn, never waiting, and a refused copy pauses nothing", async () => {
  // Review of 0.1.24: copies waited in the send queue, held confirmation polls back and could pause the wallet.
  const signer = await generateKeyPairSigner();
  const capture: Transaction[] = [];
  await createMarketplaceClient({ signer, transport: {
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111112" as never, lastValidBlockHeight: 100n }),
    sendAndConfirm: async tx => { capture.push(tx); return { signature: getSignatureFromTransaction(tx), logs: [] }; },
  } }).send([transferInstruction(signer, signer.address, 1n)]);
  const base64 = getBase64EncodedWireTransaction(capture[0]! as never);
  let now = 0;
  let calls = 0;
  let refuse = false;
  const limit = new RpcLimit({ ratePerSecond: 1, burst: 1, pauseMs: 60_000, now: () => now, sleep: async ms => { now += ms; } });
  const rpc = limitedTransport((async ({ payload }: { payload: unknown }) => {
    calls += 1;
    if (refuse) throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers: new Headers(), message: "Too Many Requests", statusCode: 429 });
    return { jsonrpc: "2.0", id: (payload as { id: string }).id, result: "sig" };
  }) as RpcTransport, limit);
  const copy = () => rpc({ payload: { jsonrpc: "2.0", id: "1", method: "sendTransaction", params: [base64, { encoding: "base64", skipPreflight: true }] } });
  const read = () => rpc({ payload: { jsonrpc: "2.0", id: "2", method: "getBalance", params: ["x"] } });
  await read();
  // The one turn this second is taken: a copy gives up at once, unsent, and reserves nothing.
  await expect(copy()).rejects.toBeInstanceOf(RpcBusyError);
  expect(calls).toBe(1);
  now += 1_000;
  // A copy refused by the connection starts no pause; an ordinary call would.
  refuse = true;
  await expect(copy()).rejects.toBeInstanceOf(SolanaError);
  expect(limit.pausedUntil).toBeLessThanOrEqual(now);
  now += 1_000;
  await expect(read()).rejects.toBeInstanceOf(SolanaError);
  expect(limit.pausedUntil).toBeGreaterThan(now);
  // While the wallet pauses, a copy never waits it out.
  refuse = false;
  await expect(copy()).rejects.toBeInstanceOf(RpcBusyError);
});

it("checks a payer's reserved money before the blockhash is read, and signs without a second simulation", async () => {
  // Review of 0.1.24: the reservation check simulated after the blockhash was read.
  const steps: string[] = [];
  let reserved = 1_000n;
  const signer = reservationSigner(await generateKeyPairSigner(), {
    balanceAfter: async (tx: Transaction) => {
      steps.push(`simulate ${getCompiledTransactionMessageDecoder().decode(tx.messageBytes).lifetimeToken.slice(0, 4)}`);
      return 2_000n;
    },
  } as unknown as Chain, () => reserved);
  const transport: Transport = {
    getLatestBlockhash: async () => {
      steps.push("blockhash");
      return { blockhash: "11111111111111111111111111111112" as never, lastValidBlockHeight: 100n };
    },
    sendAndConfirm: async tx => {
      steps.push("send");
      return { signature: getSignatureFromTransaction(tx), logs: [] };
    },
  };
  const client = createMarketplaceClient({ signer, transport });
  await client.send([transferInstruction(signer, signer.address, 1n)]);
  expect(steps).toEqual(["simulate 1111", "blockhash", "send"]);
  // More money reserved meanwhile, still within what the check found the payer keeps: no second simulation.
  steps.length = 0;
  const raising = (to: bigint): Transport => ({ ...transport, getLatestBlockhash: async () => {
    reserved = to;
    return transport.getLatestBlockhash();
  } });
  await createMarketplaceClient({ signer, transport: raising(1_500n) }).send([transferInstruction(signer, signer.address, 1n)]);
  expect(steps).toEqual(["simulate 1111", "blockhash", "send"]);
  // More than it keeps: the signature checks again, on the transaction it signs.
  steps.length = 0;
  reserved = 1_000n;
  await expect(createMarketplaceClient({ signer, transport: raising(2_500n) }).send([transferInstruction(signer, signer.address, 1n)]))
    .rejects.toThrow(/reserved for another job/);
  expect(steps).toEqual(["simulate 1111", "blockhash", "simulate 1111"]);
});

it("keeps only codes and known log forms of a failed send, never the words of an RPC or a program", () => {
  // Review of 0.1.24: an RPC message with `X-API-Key: <value>` or a JSON `access_token` passed the old filters, and
  // the service log keeps every nested cause.
  const secret = "s3cr3tVALUE0123456789";
  hideFromLog(`https://rpc.example.test/v1/${secret}`);
  const preflightFailure = new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, {
    __serverMessage: `upstream refused it; X-API-Key: ${secret}`,
    accounts: null, fee: null, loadedAccountsDataSize: null, loadedAddresses: null,
    logs: [`Program ${AGENC_COORDINATION_PROGRAM_ADDRESS} invoke [1]`, "Program log: Instruction: SubmitTaskResult",
      `Program log: X-API-Key: ${secret}`, `Program ${AGENC_COORDINATION_PROGRAM_ADDRESS} failed: custom program error: 0x1771`],
    postBalances: null, postTokenBalances: null, preBalances: null, preTokenBalances: null, replacementBlockhash: null,
    returnData: null, unitsConsumed: 1_200n,
    cause: new SolanaError(SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, { code: 6001, index: 2 }),
  } as never);
  const failure = new Error(`send failed {"access_token":"${secret}"}`, {
    cause: new WalletError("NETWORK", `X-API-Key: ${secret}`, { cause: Object.assign(new Error(`connect ECONNREFUSED https://rpc.example.test/v1/${secret}`), {
      code: "ECONNREFUSED", cause: preflightFailure }) }),
  });
  const line = describeSendFailure(failure);
  expect(line).not.toContain(secret);
  expect(line).not.toContain("access_token");
  expect(line).not.toContain("X-API-Key");
  expect(line).toBe("Error <- WalletError NETWORK <- Error ECONNREFUSED <- SolanaError #-32002 (preflight refused) unitsConsumed 1200" +
    " <- SolanaError #4615026 (program error) index 2 code 6001; program logs: AgenC invoke [1] | Instruction: SubmitTaskResult" +
    " | AgenC failed: custom program error: 0x1771 (and 1 other line)");
});

it("reads the blockhash again after its checks run again when the wait for it ran their freshness out", async () => {
  // Review of 0.1.24: a file could arrive while a paused connection held the blockhash read back, after the checks
  // that said it was missing. A blockhash read long after the checks is read again after they run once more.
  const node = busyNode({ blocksPerCall: 1, refuse: "Refused1111111111111111111111111111111111111" });
  const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1, pauseMs: CHECKS_FRESH_MS + 500, maxWaitMs: 30_000 });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport, limit });
  const signer = await generateKeyPairSigner();
  let checks = 0;
  const active = scope(async () => {
    checks += 1;
    // Another caller on the same connection is turned away as the first checks end: the blockhash waits out the pause.
    if (checks === 1) await chain.getBalance("Refused1111111111111111111111111111111111111" as Address).catch(() => null);
  });
  const result = await active.run(() => chain.clientFor(signer).send([transferInstruction(signer, signer.address, 1n)], { maxRetries: 0 }));
  expect(node.landed.has(result.signature)).toBe(true);
  expect(checks).toBe(2);
  expect(node.methods.filter(method => method === "getLatestBlockhash")).toHaveLength(2);
  expect(node.methods.slice(-3, -1)).toEqual(["getLatestBlockhash", "sendTransaction"]);
}, 30_000);

it("hands a copy on between two polls, so a connection with one free turn still passes it on", async () => {
  // Review of 0.1.24: on a limit with one turn at a time, the poll's height read took that turn just before each copy
  // asked for a free one, so no copy ever went and a dropped first copy expired.
  const node = busyNode({ blocksPerCall: 0, msPerBlock: 100, dropFirst: true });
  const limit = new RpcLimit({ ratePerSecond: 1.5, burst: 1 });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport, limit });
  const signer = await generateKeyPairSigner();
  const result = await scope().run(() => chain.clientFor(signer).send([transferInstruction(signer, signer.address, 1n)], { maxRetries: 0 }));
  expect(node.landed.has(result.signature)).toBe(true);
  expect(node.copies.length).toBeGreaterThanOrEqual(2);
  expect(new Set(node.copies.map(copy => copy.signature))).toEqual(new Set([result.signature]));
}, 30_000);

it("checks a payer's reserved money again at signing after a long wait for the blockhash", async () => {
  // Review of 0.1.24: a debit could land while a paused connection held the blockhash read back, with the same bytes
  // and the same reservation, and the check before the blockhash still passed it.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    let after = 2_000n;
    const steps: string[] = [];
    const signer = reservationSigner(await generateKeyPairSigner(), {
      balanceAfter: async () => { steps.push("simulate"); return after; },
    } as unknown as Chain, () => 1_000n);
    const transport: Transport = {
      getLatestBlockhash: async () => {
        steps.push("blockhash");
        vi.setSystemTime(Date.now() + 60_000);
        after = 500n;
        return { blockhash: "11111111111111111111111111111112" as never, lastValidBlockHeight: 100n };
      },
      sendAndConfirm: async tx => {
        steps.push("send");
        return { signature: getSignatureFromTransaction(tx), logs: [] };
      },
    };
    await expect(createMarketplaceClient({ signer, transport }).send([transferInstruction(signer, signer.address, 1n)]))
      .rejects.toThrow(/reserved for another job/);
    expect(steps).toEqual(["simulate", "blockhash", "simulate"]);
  } finally {
    vi.useRealTimers();
  }
});

it("stops a send's wait for its turn once its last moment to go has passed, and never hands it over", async () => {
  // Review of 0.1.24: with a second left and a paused connection, an automatic change request waited out the pause,
  // its payer locked, only to be refused as it was handed over. Its wait now ends with its last moment.
  const node = busyNode({ blocksPerCall: 1, refuse: "Refused1111111111111111111111111111111111111" });
  const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1, pauseMs: 5_000, maxWaitMs: 30_000 });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport, limit });
  const signer = await generateKeyPairSigner();
  const pending: PendingListingSend[] = [];
  const started = Date.now();
  const failure = await inTransportScope({
    signal: new AbortController().signal, timeoutMs: 120_000, admission: AbortSignal.timeout(300),
    // Another caller on the same connection is turned away just after this send is signed: the connection pauses.
    finalCheck: async () => { await chain.getBalance("Refused1111111111111111111111111111111111111" as Address).catch(() => null); },
    sending: receipt => { pending.push(receipt); }, confirmed: () => {},
  }, () => chain.clientFor(signer).send([transferInstruction(signer, signer.address, 1n)], { maxRetries: 0 })).then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(Date.now() - started).toBeLessThan(2_500);
  expect(limit.counts.pauses).toBe(1);
  expect(node.methods).not.toContain("sendTransaction");
});

it("keeps an instruction or error name from a program's log only when it is one of AgenC's own", () => {
  // Review of 0.1.24: names in a log line's known forms were copied as they came, and a log line is RPC text. Now
  // they go through AgenC's own names, from its IDL as the SDK generates them; any other is "unknown".
  const logs = [
    "Program log: Instruction: SubmitTaskResult",
    "Program log: Instruction: s3cr3tVALUE0123456789",
    `Program log: AnchorError occurred. Error Code: SubmissionAlreadyPending. Error Number: ${AGENC_COORDINATION_ERROR__SUBMISSION_ALREADY_PENDING}. Error Message: Task submission already pending review.`,
    "Program log: AnchorError occurred. Error Code: s3cr3tVALUE0123456789. Error Number: 6084. Error Message: x.",
  ];
  const line = describeSendFailure(Object.assign(new Error("Transaction failed"), { logs }));
  expect(line).not.toContain("s3cr3t");
  expect(line).toBe("Error; program logs: Instruction: SubmitTaskResult | Instruction: unknown" +
    ` | AnchorError AGENC_COORDINATION_ERROR__SUBMISSION_ALREADY_PENDING (${AGENC_COORDINATION_ERROR__SUBMISSION_ALREADY_PENDING}) | AnchorError unknown`);
});
