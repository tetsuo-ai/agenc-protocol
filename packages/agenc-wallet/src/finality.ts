// Is a payment final? (0.1.39) A payment is announced once and only when the network itself says that it can no longer
// change, so nothing here is worked out from a balance, a delivery or the number of confirmations.
import type { GetSignatureStatusesApi, GetTransactionApi, Rpc, Signature } from "@solana/kit";
import type { FinalityRow } from "./client/owner-guard.js";
import { WalletError } from "./errors.js";
import { finalTransaction, type TransactionRpc } from "./read-transactions.js";

const MOST_SIGNATURES = 64;
const MOST_KEPT = 1_000;

export function finalityRequest(signatures: unknown): string[] {
  if (!Array.isArray(signatures) || signatures.length === 0 || signatures.length > MOST_SIGNATURES ||
      signatures.some(entry => typeof entry !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(entry)))
    throw new WalletError("BAD_REQUEST", `Name 1 to ${MOST_SIGNATURES} transaction signatures.`);
  return signatures as string[];
}

/** What a transaction of the final state says. */
const rowOf = (signature: string, tx: { slot: unknown; blockTime?: unknown; meta?: { err?: unknown } | null; transaction?: { signatures?: readonly unknown[] } }): FinalityRow =>
  tx.meta?.err !== null ? { signature, state: "failed" } : { signature, state: "finalized", slot: Number(tx.slot), at: tx.blockTime == null ? null : Number(tx.blockTime) * 1000 };

/** Reads finality from `rpc`. A final answer never changes, so it is asked for once. */
export function finalityReader(rpc: Rpc<GetSignatureStatusesApi & GetTransactionApi>) {
  const kept = new Map<string, FinalityRow>();
  const keep = (answer: FinalityRow): FinalityRow => {
    if (kept.size >= MOST_KEPT) kept.delete(kept.keys().next().value!);
    kept.set(answer.signature, answer);
    return answer;
  };
  return async (signatures: readonly string[]): Promise<FinalityRow[]> => {
    const wanted = [...new Set(signatures)];
    // This answer has its own rows: a new one can take the place of an old one in the memory.
    const seen = new Map<string, FinalityRow>();
    await Promise.all(wanted.map(async signature => {
      const known = kept.get(signature);
      if (known) { seen.set(signature, known); return; }
      // Whoever looked for the end of a job may have read this very transaction from the final state already.
      const tx = await finalTransaction(rpc as unknown as TransactionRpc, signature) as Parameters<typeof rowOf>[1] | null;
      if (tx?.meta && tx.transaction?.signatures?.[0] === signature) seen.set(signature, keep(rowOf(signature, tx)));
    }));
    const open = wanted.filter(signature => !seen.has(signature));
    if (open.length > 0) {
      const { value } = await rpc.getSignatureStatuses(open as Signature[], { searchTransactionHistory: true }).send();
      if (value.length !== open.length) throw new WalletError("NETWORK", "The network's answer about these payments is incomplete. Try again.");
      await Promise.all(open.map(async (signature, index) => {
        const status = value[index];
        if (status == null) { seen.set(signature, { signature, state: "unknown" }); return; }
        // The finalized read names the block. It also has the last word: without it the payment is not final yet.
        const tx = status.confirmationStatus !== "finalized" ? null : await rpc.getTransaction(signature as Signature,
          { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 }).send();
        if (!tx?.meta) { seen.set(signature, { signature, state: "pending" }); return; }
        seen.set(signature, keep(rowOf(signature, tx)));
      }));
    }
    return signatures.map(signature => seen.get(signature)!);
  };
}
