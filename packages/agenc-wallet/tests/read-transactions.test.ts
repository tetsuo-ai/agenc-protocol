// What was read of the chain a moment ago is not asked for again, and nothing is taken for more than it was read as.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Address } from "@solana/kit";
import { finalityReader } from "../src/finality.js";
import { finalTransaction, readTransaction, remembering, type TransactionRpc } from "../src/read-transactions.js";
import { lookThrough, type SettlementHistoryRpc } from "../src/settlement.js";

const TASK = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address, S = "5".repeat(88);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A network that answers with this transaction, or as `answers` says. */
function network(answers: { transaction?: () => Promise<unknown> } = {}) {
  const asked: string[] = [];
  const landed = { slot: 700, blockTime: 1_800_000_000, meta: { err: null }, transaction: { signatures: [S] } };
  const send = <T>(what: string, value: () => Promise<T>) => ({ send: () => { asked.push(what); return value(); } });
  const rpc = {
    getTransaction: (_signature: string, { commitment = "finalized" }: { commitment?: string }) => send(commitment, answers.transaction ?? (async () => landed)),
    getSignaturesForAddress: (_task: string, { commitment }: { commitment: string }) => send(`list ${commitment}`, async () => [{ signature: S, err: null, blockTime: 1 }]),
    getSignatureStatuses: () => send("status", async () => ({ value: [{ confirmationStatus: "finalized", err: null, slot: 700 }] })),
  };
  return { rpc: rpc as unknown as TransactionRpc & SettlementHistoryRpc, asked, landed, finality: finalityReader(rpc as never) };
}

it("gives two readers one transaction for one request, at the same moment and later", async () => {
  const { rpc, asked, landed } = network();
  expect(await Promise.all([readTransaction(rpc, S, "confirmed"), readTransaction(rpc, S, "confirmed")])).toEqual([landed, landed]);
  await readTransaction(rpc, S, "confirmed");
  expect(asked).toEqual(["confirmed"]);
  // Another connection has read nothing yet.
  await readTransaction(network().rpc, S, "confirmed");
  // A confirmed one can still be dropped, so it is asked for again after a minute.
  vi.advanceTimersByTime(61_000);
  await readTransaction(rpc, S, "confirmed");
  expect(asked).toEqual(["confirmed", "confirmed"]);
});

it("never takes a confirmed transaction for a final one, and a final one for both", async () => {
  const { rpc, asked, landed, finality } = network();
  await readTransaction(rpc, S, "confirmed");
  expect(await finalTransaction(rpc, S)).toBeNull();
  const final = [{ signature: S, state: "finalized", slot: 700, at: 1_800_000_000_000 }];
  // Whether a payment is final is asked of the network then, as before.
  expect(await finality([S])).toEqual(final);
  expect(asked).toEqual(["confirmed", "status", "finalized"]);

  // The same for whoever looks through a history for what is final.
  const third = network();
  await readTransaction(third.rpc, S, "confirmed");
  await readTransaction(third.rpc, S, "finalized");
  expect(third.asked).toEqual(["confirmed", "finalized"]);

  const other = network();
  // The reader of another package goes through the same memory.
  expect(await remembering(other.rpc).getTransaction(S, { commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }).send()).toEqual(landed);
  vi.advanceTimersByTime(3_600_000);
  expect(await readTransaction(other.rpc, S, "confirmed")).toEqual(landed);
  expect(await other.finality([S])).toEqual(final);
  expect(other.asked).toEqual(["finalized"]);
});

it("keeps no read that failed, and none that found nothing", async () => {
  const answers = [async () => { throw new Error("The network is busy."); }, async () => null, async () => ({ meta: { err: null } })];
  const { rpc, asked } = network({ transaction: () => answers.shift()!() });
  await expect(readTransaction(rpc, S, "finalized")).rejects.toThrow("busy");
  expect(await readTransaction(rpc, S, "finalized")).toBeNull();
  expect(await finalTransaction(rpc, S)).toBeNull();
  expect(await readTransaction(rpc, S, "finalized")).toEqual({ meta: { err: null } });
  expect(asked).toHaveLength(3);
});

it("looks for the end of one job with one list, once the end stands in it, and with a new list as long as it does not", async () => {
  const { rpc, asked } = network(), look = (finds: boolean) => lookThrough(rpc, TASK, 20, () => finds ? "the end" : null);
  // Two looks at the same moment, then one right behind them.
  expect(await Promise.all([look(true), look(true)])).toEqual(["the end", "the end"]);
  expect(await look(true)).toBe("the end");
  expect(asked).toEqual(["list confirmed", "confirmed"]);
  vi.advanceTimersByTime(10_001);
  // The job has not ended in what was read: the next look may find more.
  expect([await look(false), await look(false)]).toEqual([null, null]);
  expect(asked.filter(what => what === "list confirmed")).toHaveLength(3);
});
