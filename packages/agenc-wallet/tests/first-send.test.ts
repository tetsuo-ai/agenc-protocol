// 0.1.24: a worker's first Submit often failed on mainnet while the second landed at once (2026-12-03): one expired
// unlanded, one failed its preflight ("Transaction simulation failed", no detail logged). The wallet read the job
// again after signing, through a connection that allows 1.5 calls a second and pauses 15 s after a refusal, while the
// signed transaction's blockhash (about 150 blocks, some 30 s on mainnet) aged. A buyer's turn-down was handed to the
// node once, with the node told never to pass it on again, and it expired unlanded too. These tests play a busy
// connection where every call costs blocks, and a node that drops a first copy.
import { expect, it } from "vitest";
import {
  generateKeyPairSigner, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder,
  type RpcTransport,
} from "@solana/kit";
import { createRpcChain, REBROADCAST_MS, transferInstruction } from "../src/chain.js";
import { describeSendFailure, preflightRefusal } from "../src/send-refusal.js";
import { inTransportScope, type PendingListingSend } from "../src/transport-scope.js";

/** Produced blocks a recent blockhash stays valid for, and the blocks a node's preflight needs left (Agave). */
const LIFETIME = 150;
const PREFLIGHT_MARGIN = 6;

/**
 * A node behind a busy connection: every call waits its turn, and the chain moves on meanwhile. `blocksPerCall`
 * 8 is about 1.6 s a call at mainnet's 5 blocks a second, a 1.5-calls-a-second connection shared with the rest of
 * the wallet. A transaction is refused in preflight (Blockhash not found) once its blockhash has 6 blocks or fewer
 * left, and lands once a copy of it is accepted, unless `dropFirst` loses the first copy on its way.
 */
function busyNode(options: { blocksPerCall: number; dropFirst?: boolean }) {
  let height = 10_000;
  const lifetimes = new Map<string, number>();
  const landed = new Set<string>();
  const methods: string[] = [];
  const copies: Array<{ signature: string; config: Record<string, unknown> }> = [];
  let hashes = 0;
  const transport = (async ({ payload }) => {
    const { method, id, params } = payload as { id: string; method: string; params: unknown[] };
    methods.push(method);
    height += options.blocksPerCall;
    const answer = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "getBalance":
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
        copies.push({ signature, config });
        const lastValid = lifetimes.get(blockhash) ?? 0;
        if (!config.skipPreflight && lastValid - height <= PREFLIGHT_MARGIN) {
          return { jsonrpc: "2.0", id, error: { code: -32002, message: "Transaction simulation failed: Blockhash not found",
            data: { err: "BlockhashNotFound", accounts: null, logs: [], unitsConsumed: 0, returnData: null } } };
        }
        if (height <= lastValid && !(options.dropFirst && copies.length === 1)) landed.add(signature);
        return answer(signature);
      }
      case "simulateTransaction": {
        // The payer pays the fee and nothing else moves.
        const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64")).messageBytes);
        const pre = message.staticAccounts.map(() => 1_000_000_000);
        return answer({ context: { slot: height }, value: { err: null, logs: [], accounts: null, unitsConsumed: 1_000, returnData: null,
          preBalances: pre, postBalances: pre.map((lamports, i) => i === 0 ? lamports - 5_000 : lamports), fee: 5_000 } });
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
  expect(node.methods.slice(0, at)).toEqual(Array(20).fill("getBalance"));
  expect(node.methods[at + 1]).toBe("sendTransaction");
  expect(active.pending).toHaveLength(1);
  expect(node.copies.map(copy => copy.signature)).toEqual([result.signature]);
});

it("reads a simulation's blockhash without running a send's checks", async () => {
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
  expect(simulated).toEqual({ changes: [{ address: signer.address, delta: "-5000" }], fee: "5000" });
  expect(checks).toBe(0);
  expect(node.methods).toEqual(["getLatestBlockhash", "simulateTransaction"]);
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
    expect(node.copies[0]!.config).toMatchObject({ encoding: "base64", preflightCommitment: "confirmed" });
    // A buyer decision no longer tells the node never to pass it on (maxRetries 0).
    expect(node.copies[0]!.config.maxRetries).toBeUndefined();
    for (const copy of node.copies.slice(1)) expect(copy.config).toMatchObject({ encoding: "base64", skipPreflight: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(REBROADCAST_MS - 50);
    expect(active.pending).toHaveLength(1);
  }
}, 30_000);

it("tells a preflight refusal from an unknown outcome, and logs what the node's simulation said", async () => {
  const node = busyNode({ blocksPerCall: 200 });
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", transport: node.transport });
  const signer = await generateKeyPairSigner();
  // 200 blocks a call: the blockhash has run out by the time the send arrives.
  const failure = await scope().run(() => chain.clientFor(signer).send([transferInstruction(signer, signer.address, 1n)], { maxRetries: 0 }))
    .catch((error: unknown) => error);
  expect(preflightRefusal(failure)).toBe("blockhash");
  expect(describeSendFailure(failure)).toContain("Transaction simulation failed: Blockhash not found");
  expect(preflightRefusal(new Error("socket hang up"))).toBeNull();
  const logged = describeSendFailure(Object.assign(new Error("Transaction failed"), {
    logs: ["Program log: Instruction: SubmitTaskResult", `Program log: ${"x".repeat(500)}`],
  }));
  expect(logged).toContain("program logs: Program log: Instruction: SubmitTaskResult | Program log: ");
  expect(logged.length).toBeLessThan(600);
});
