// A payment is announced once, when the network itself says it is final. Every doubt must answer something else.
import { expect, it } from "vitest";
import type { RpcTransport } from "@solana/kit";
import { createRpcChain } from "../src/chain.js";
import { finalityRequest } from "../src/finality.js";

const signature = (letter: string) => letter.repeat(88);
const [A, B, C, D] = ["A", "B", "C", "D"].map(signature) as [string, string, string, string];

interface Node {
  /** What the node says of each signature, by signature. Missing: it does not know it. */
  statuses: Record<string, { confirmationStatus: string; err: unknown; slot: number }>;
  /** The finalized transactions it can show. */
  finalized: Record<string, { slot: number; blockTime: number | null; err: unknown }>;
  /** An answer with fewer rows than asked for. */
  short?: boolean;
}

function chainOn(node: Node) {
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const chain = createRpcChain({ network: "localnet", rpcUrl: "http://localhost:8899", minRequestGapMs: 0, transport: (async config => {
    const { id, method, params } = config.payload as { id: string; method: string; params: unknown[] };
    calls.push({ method, params });
    // Kit leaves out "finalized": it is what a node answers with when no commitment is named.
    const { commitment = "finalized" } = params[1] as { commitment?: string };
    if (method === "getSignatureStatuses") {
      const value = (params[0] as string[]).map(row => node.statuses[row] ? { confirmations: 1, status: null, ...node.statuses[row] } : null);
      return { jsonrpc: "2.0", id, result: { context: { slot: 9 }, value: node.short ? value.slice(1) : value } };
    }
    if (method === "getTransaction") {
      const tx = node.finalized[params[0] as string];
      return { jsonrpc: "2.0", id, result: commitment === "finalized" && tx
        ? { slot: tx.slot, blockTime: tx.blockTime, meta: { err: tx.err, fee: 5000, logMessages: [], preBalances: [], postBalances: [] }, transaction: { message: {}, signatures: [params[0]] }, version: 0 } : null };
    }
    throw new Error("unexpected " + method);
  }) as RpcTransport });
  return { finality: chain.finality!, calls, node };
}
const landed = { err: null, slot: 700 };

it("says finalized only with the network's finalized answer, with its slot and time", async () => {
  const { finality, calls } = chainOn({
    statuses: { [A]: { confirmationStatus: "finalized", ...landed }, [B]: { confirmationStatus: "confirmed", ...landed }, [C]: { confirmationStatus: "processed", ...landed } },
    finalized: { [A]: { slot: 700, blockTime: 1_800_000_000, err: null } },
  });
  expect(await finality([D, C, B, A])).toEqual([
    { signature: D, state: "unknown" }, { signature: C, state: "pending" }, { signature: B, state: "pending" },
    { signature: A, state: "finalized", slot: 700, at: 1_800_000_000_000 },
  ]);
  expect(calls.map(call => call.method)).toEqual(["getSignatureStatuses", "getTransaction"]);
  expect(calls[0]!.params[1]).toMatchObject({ searchTransactionHistory: true });
  expect(calls[1]!.params[0]).toBe(A);
  expect((calls[1]!.params[1] as { commitment?: string }).commitment ?? "finalized").toBe("finalized");
});

it("does not take a status for the answer: without the finalized transaction the payment is pending", async () => {
  const { finality, node } = chainOn({ statuses: { [A]: { confirmationStatus: "finalized", ...landed } }, finalized: {} });
  expect(await finality([A])).toEqual([{ signature: A, state: "pending" }]);
  node.finalized[A] = { slot: 700, blockTime: null, err: null };
  expect(await finality([A])).toEqual([{ signature: A, state: "finalized", slot: 700, at: null }]);
});

it("calls a refused transaction failed only once that is final too", async () => {
  const err = { InstructionError: [0, { Custom: 6000 }] };
  const { finality, node } = chainOn({ statuses: { [A]: { confirmationStatus: "confirmed", err, slot: 700 } }, finalized: {} });
  expect(await finality([A])).toEqual([{ signature: A, state: "pending" }]);
  node.statuses[A]!.confirmationStatus = "finalized";
  node.finalized[A] = { slot: 700, blockTime: 1_800_000_000, err };
  expect(await finality([A])).toEqual([{ signature: A, state: "failed" }]);
});

it("asks once for what is final, and again for what is not", async () => {
  const { finality, calls, node } = chainOn({
    statuses: { [A]: { confirmationStatus: "finalized", ...landed }, [B]: { confirmationStatus: "confirmed", ...landed } },
    finalized: { [A]: { slot: 700, blockTime: 1, err: null } },
  });
  await finality([A, B, A]);
  calls.length = 0;
  // The node forgets old signatures. What was final stays final.
  node.statuses = { [B]: { confirmationStatus: "confirmed", ...landed } };
  expect((await finality([A, B, A])).map(row => row.state)).toEqual(["finalized", "pending", "finalized"]);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.params[0]).toEqual([B]);
});

it("refuses an incomplete answer and a request that names no signatures", async () => {
  const { finality } = chainOn({ statuses: { [A]: { confirmationStatus: "finalized", ...landed } }, finalized: {}, short: true });
  await expect(finality([A, B])).rejects.toMatchObject({ code: "NETWORK" });
  for (const asked of [undefined, "A", [], [5], ["short"], [A.replace("A", "0")], Array.from({ length: 65 }, () => A)])
    expect(() => finalityRequest(asked)).toThrowError(expect.objectContaining({ code: "BAD_REQUEST" }));
  expect(finalityRequest([A, B])).toEqual([A, B]);
});
