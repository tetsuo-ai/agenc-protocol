// Round 2 (review 31) of W2 (0.1.20): an owner operation (a transfer, a funding, a
// rating) is sent, the network takes it, and its answer is lost. The owner retries the
// same signed bytes while the connection pauses after a refusal; the quote expires while
// the resend waits for its turn, so the resend gives up before it is handed over. The
// node's status view never shows the first send (a lagging node, one without history),
// but the payer's history on the chain does. The operation must not be settled as
// failed, nor its reservations released: that would let it be paid a second time.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateKeyPairSigner, getSignatureFromTransaction, getTransactionDecoder, type Address, type RpcTransport } from "@solana/kit";
import { expect, it } from "vitest";
import { createRpcChain, transferInstruction, type Chain } from "../src/chain.js";
import { RpcLimit } from "../src/rpc-limit.js";
import { reconcileOperation, sendOperation } from "../src/operation-receipts.js";
import { StateStore } from "../src/store.js";

const BLOCKHASH = "11111111111111111111111111111111";

it.each([false, true])("does not settle as failed, and so never pays again, an operation whose resend gave up after the first send went out (restart %s)", async restart => {
  let height = 1;
  let quoteExpired = false;
  let chain!: Chain;
  const dispatched: string[] = [];
  const refusals = { pending: false };
  const transport = (async (config: { payload: { id: unknown; method: string; params: unknown[] } }) => {
    const { id, method, params } = config.payload;
    const answer = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const context = { slot: 1 };
    if (refusals.pending && method === "getBalance") {
      refusals.pending = false;
      const { SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } = await import("@solana/kit");
      throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too Many Requests", headers: new Headers() } as never);
    }
    switch (method) {
      case "simulateTransaction": return answer({ context, value: { err: null, unitsConsumed: 1_000 } });
      case "getRecentPrioritizationFees": return answer([]);
      case "getLatestBlockhash": return answer({ context, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100 } });
      case "sendTransaction": {
        dispatched.push(getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(params[0] as string, "base64"))));
        // The network took it; the answer is lost.
        throw new Error("socket hang up");
      }
      case "getSignatureStatuses": return answer({ context, value: [null] });
      case "getEpochInfo": return answer({ absoluteSlot: 500, blockHeight: height, epoch: 1, slotIndex: 1, slotsInEpoch: 1, transactionCount: 1 });
      case "isBlockhashValid": {
        if (height <= 100 && !quoteExpired) {
          // Something else is refused just now: the connection pauses while the resend waits.
          refusals.pending = true;
          await (chain.gpa as unknown as { getBalance(a: string): { send(): Promise<unknown> } }).getBalance(BLOCKHASH).send().catch(() => null);
          // The quote runs out while the resend waits for its turn.
          setTimeout(() => { quoteExpired = true; }, 50);
        }
        return answer({ context, value: height <= 100 });
      }
      // The payer's history names the first send: it landed.
      case "getSignaturesForAddress": return answer(dispatched.map((signature) => ({ signature, slot: 400, err: null, memo: null, blockTime: null, confirmationStatus: "finalized" })));
      default: throw new Error(`Unexpected ${method}`);
    }
  }) as unknown as RpcTransport;
  const connect = () => createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.example", transport,
    limit: new RpcLimit({ ratePerSecond: Infinity, burst: 1, pauseMs: 300 }) });
  chain = connect();
  const file = path.join(mkdtempSync(path.join(tmpdir(), "agenc-wallet-resend-")), "state.json");
  let store = StateStore.open(file);
  const signer = await generateKeyPairSigner();
  const recipient = (await generateKeyPairSigner()).address as Address;
  let released = 0;
  const operation = {
    chain, store, signer, id: "op-1", fingerprint: "terms", kind: "transfer", recipient, amount: 1_000n,
    instructions: [transferInstruction(signer, recipient, 1_000n)],
    checkExpiry: () => { if (quoteExpired) throw new Error("The quote expired."); },
    refused: () => { released += 1; },
  };

  // The first send goes out; its outcome is unknown.
  expect((await sendOperation(operation)).state).toBe("pending");
  expect(dispatched).toHaveLength(1);
  if (restart) {
    store.close();
    operation.chain = chain = connect();
    operation.store = store = StateStore.open(file);
  }
  // The retry of the same bytes gives up at admission, after the pause, never handed over.
  expect((await sendOperation(operation)).state).toBe("pending");
  expect(quoteExpired).toBe(true);
  expect(dispatched).toHaveLength(1);

  // The blockhash expires. No status view shows the send; only the chain's history does.
  height = 200;
  const settled = await reconcileOperation(chain, store, "op-1", () => { released += 1; });
  expect(settled?.state).toBe("pending");
  expect(released).toBe(0);
  // Nothing is sent again for it, and its reservation is still held.
  expect((await sendOperation(operation)).state).toBe("pending");
  expect(dispatched).toHaveLength(1);
  expect(released).toBe(0);
  store.close();
}, 20_000);
