// What a node keeps of the transactions a test VM executes, for the two methods a history is read with.
import { getAddressLookupTableDecoder } from "@solana-program/address-lookup-table";
import { getBase58Decoder, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, type Address } from "@solana/kit";
import type { LiteSVM } from "litesvm";
import { transactionAccounts } from "../src/work-simulation.js";

/** Keeps every transaction from now on, with its accounts, balances and log. `undefined`: the request asks for something else. `accounts`: all it saw. */
export function nodeHistory(svm: LiteSVM) {
  const kept = new Map<string, { blockTime: number; transaction: object; meta: object }>(), byKey = new Map<string, string[]>();
  const execute = svm.sendTransaction.bind(svm);
  svm.sendTransaction = tx => {
    const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes), tables: Record<string, Address[]> = {};
    if (message.version !== 0) return execute(tx);
    for (const { lookupTableAddress: key } of message.addressTableLookups ?? []) {
      const table = svm.getAccount(key);
      if (table.exists) tables[key] = getAddressLookupTableDecoder().decode(table.data).addresses;
    }
    const keys = transactionAccounts(tx, tables), balances = () => keys.map(key => Number(svm.getBalance(key) ?? 0n)), preBalances = balances();
    const outcome = execute(tx);
    if ("err" in outcome) return outcome;
    const postBalances = balances(), signature = String(getSignatureFromTransaction(tx));
    if (!kept.has(signature)) for (const key of new Set(keys)) byKey.set(key, [signature, ...byKey.get(key) ?? []]);
    kept.set(signature, { blockTime: Number(svm.getClock().unixTimestamp),
      transaction: { signatures: [signature], message: { accountKeys: keys.map(pubkey => ({ pubkey })), instructions: message.instructions.map(ix => ({
        programId: keys[ix.programAddressIndex], accounts: (ix.accountIndices ?? []).map(i => keys[i]), data: getBase58Decoder().decode(ix.data ?? new Uint8Array()) })) } },
      meta: { err: null, fee: preBalances.reduce((sum, amount, i) => sum + amount - postBalances[i]!, 0), preBalances, postBalances, innerInstructions: [],
        logMessages: outcome.logs(), preTokenBalances: [], postTokenBalances: [] } });
    return outcome;
  };
  return Object.assign(({ method, params }: { method: string; params: unknown[] }) => {
    if (method === "getTransaction") return kept.get(String(params[0])) ?? null;
    if (method !== "getSignaturesForAddress") return undefined;
    const { before, limit = 1_000 } = (params[1] ?? {}) as { before?: string; limit?: number }, all = byKey.get(String(params[0])) ?? [];
    const from = before === undefined ? 0 : all.indexOf(before) + 1;
    return all.slice(from, from + Number(limit)).map(signature => ({ signature, err: null, slot: 1, blockTime: kept.get(signature)!.blockTime, confirmationStatus: "finalized" }));
  }, { accounts: () => [...byKey.keys()] });
}
