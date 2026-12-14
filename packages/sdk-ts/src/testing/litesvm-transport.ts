// NODE-ONLY (see ./index.ts module doc): a Transport backed by litesvm — the
// SAME client pipeline that talks to a kit RPC in production runs here against
// the real compiled program, in-process. litesvm is synchronous and final, so
// "confirm" is simply the send result.
import type { LiteSVM } from "litesvm";
import { getBase58Decoder } from "@solana/kit";
import { ADDRESS_LOOKUP_TABLE_DISCRIMINATOR, ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS, getAddressLookupTableDecoder } from "@solana-program/address-lookup-table";
import type { Transport } from "../client/index.js";
import { loadLiteSvmPeer } from "./litesvm-peer.js";

/**
 * Build a {@link Transport} over a litesvm VM.
 *
 * - `getLatestBlockhash` returns litesvm's current blockhash with a synthetic
 *   `lastValidBlockHeight` (litesvm does not model block-height expiry).
 * - `sendAndConfirm` executes the signed transaction; on failure it throws an
 *   Error whose message embeds litesvm's `err()` text (which carries
 *   `custom program error: 0x…` fragments for program errors) and whose
 *   `logs` property carries the program logs — exactly the shapes the
 *   client's AgencError hydration consumes.
 *
 * Gotcha inherited from litesvm: a byte-identical repeat transaction is
 * deduped. Call `svm.expireBlockhash()` (or
 * `LocalMarketplace.expireBlockhash()`) before re-sending an identical
 * transaction.
 *
 * @param svm - The litesvm VM (typically with the agenc-coordination program
 * already loaded).
 * @returns A {@link Transport} accepted by `createMarketplaceClient`.
 */
export function createLiteSvmTransport(svm: LiteSVM): Transport {
  return {
    async getLatestBlockhash() {
      return {
        blockhash: svm.latestBlockhash(),
        lastValidBlockHeight: 0xffff_ffff_ffff_ffffn,
      };
    },
    async resolveAddressLookupTables(keys) {
      return Object.fromEntries(keys.map(key => {
        const account = svm.getAccount(key);
        if (!account.exists || account.programAddress !== ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS)
          throw new Error("Missing or invalid address lookup table.");
        const data = getAddressLookupTableDecoder().decode(account.data);
        if (data.discriminator !== ADDRESS_LOOKUP_TABLE_DISCRIMINATOR)
          throw new Error("Uninitialized address lookup table.");
        return [key, data.addresses];
      }));
    },
    async getRewardLookupAccounts(table, protocol) {
      const read = (address: typeof table) => {
        const account = svm.getAccount(address);
        return account.exists ? account : null;
      };
      return { slot: svm.getClock().slot, table: read(table), protocol: read(protocol) };
    },
    async simulateTransaction(tx) {
      // Synchronous critical section. Actual dispatch always verifies signatures.
      svm.withSigverify(false);
      try {
        const result = svm.simulateTransaction(tx);
        return {
          err: "err" in result ? String(result.err()) : null,
          unitsConsumed: result.meta().computeUnitsConsumed(),
          logs: result.meta().logs(),
        };
      } finally {
        svm.withSigverify(true);
      }
    },
    async sendAndConfirm(signedTx, beforeSend) {
      const { FailedTransactionMetadata } = await loadLiteSvmPeer();
      beforeSend?.();
      const result = svm.sendTransaction(signedTx);
      if (result instanceof FailedTransactionMetadata) {
        const logs = result.meta().logs();
        const error = new Error(
          `Transaction failed: ${result.err()}` +
            (logs.length > 0 ? `\n${logs.join("\n")}` : ""),
        ) as Error & { logs: readonly string[] };
        error.logs = logs;
        throw error;
      }
      return {
        signature: getBase58Decoder().decode(result.signature()),
        logs: result.logs(),
      };
    },
  };
}
