import { join } from "node:path";
import { getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, type Transaction } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, AgencCoordinationInstruction, identifyAgencCoordinationInstruction, lighthouse, signerChecksBeforeBlockhash, type BlockhashFreeChecks } from "@tetsuo-ai/marketplace-sdk";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { expect } from "vitest";
import type { startWorld } from "./harness.js";
import { USDC } from "../src/token.js";

function isClaim(tx: Transaction) {
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (msg.version !== 0 || !msg.staticAccounts.includes(USDC)) return false;
  return msg.instructions.some(ix => msg.staticAccounts[ix.programAddressIndex] === AGENC_COORDINATION_PROGRAM_ADDRESS &&
    identifyAgencCoordinationInstruction(ix.data!) === AgencCoordinationInstruction.ClaimTaskWithJobSpec);
}

// Observe the worker and SDK on either side of the final VM simulation. Keep
// the worker's own pre-blockhash callback, signer and transport checks intact.
export function claimTrace(kind: "automatic" | "chosen", veto = kind === "chosen") {
  let dir: string | undefined;
  let admitted = false;
  let simulated: Transaction | undefined;
  const journal = () => dir ? loadState(dir).openClaim : null;
  const phases: string[] = [];
  const hooks: Pick<NonNullable<Parameters<typeof startWorld>[0]>, "chain" | "transport"> = {
    chain: base => ({
      ...base,
      clientFor(signer, options) {
        const check = (signer as Partial<BlockhashFreeChecks>)[signerChecksBeforeBlockhash];
        if (!check) return base.clientFor(signer, options);
        const observed = {
          ...signer,
          async [signerChecksBeforeBlockhash](tx: Transaction) {
            await check.call(signer, tx);
            if (isClaim(tx) && options?.expectedFee !== undefined) {
              expect(kind).toBe("automatic");
              expect(journal()?.phase).toBe("claiming");
              expect(options.expectedFee).toBe(5_000n);
              phases.push("funding");
            }
          },
        };
        return base.clientFor(observed, options);
      },
    }),
    transport: base => ({
      ...base,
      async getLatestBlockhash() {
        if (journal()?.phase === "claiming") phases.push("blockhash");
        return base.getLatestBlockhash();
      },
      async simulateTransaction(tx) {
        const result = await base.simulateTransaction!(tx);
        if (isClaim(tx)) {
          expect(result.err).toBeNull();
          expect(journal()?.phase).toBe("claiming");
          expect(Object.values(tx.signatures)).toEqual([null]);
          const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
          if (msg.version !== 0) throw Error("Expected v0");
          expect(msg.staticAccounts.includes(lighthouse.LIGHTHOUSE)).toBe(kind === "chosen");
          simulated = tx;
          phases.push("simulation");
        }
        return result;
      },
      async sendAndConfirm(tx, guard) {
        if (isClaim(tx)) {
          expect(admitted).toBe(true);
          expect(tx.messageBytes).toEqual(simulated!.messageBytes);
          const claim = journal()!;
          expect(claim.phase).toBe("claiming");
          expect(claim.claimTransactionSignature).toBe(getSignatureFromTransaction(tx));
          expect(claim.claimLastValidBlockHeight).toBe(String(tx.lifetimeConstraint.lastValidBlockHeight));
          if (kind === "automatic") expect(claim.claimSignedTransaction).toBe(getBase64EncodedWireTransaction(tx));
          else expect(claim.chosen).toBe(true);
          phases.push("dispatch");
        }
        return base.sendAndConfirm(tx, guard);
      },
    }),
  };
  return {
    hooks,
    watch(dataDir: string, agentId: string) { dir = join(dataDir, "earn", agentId); },
    admission() {
      if (!simulated) return;
      if (veto) {
        if (!phases.includes("veto")) phases.push("veto");
        throw Error("Claim admission closed after simulation");
      }
      admitted = true;
    },
    refused() {
      if (!phases.includes("veto") || journal() !== null) return false;
      expect(phases).toEqual(["funding", "blockhash", "simulation", "veto"]);
      if (process.env.AGENC_USDC_CU) console.log("CLAIM", kind, phases.join(" "));
      return true;
    },
    retry() {
      expect(journal()).toBeNull();
      expect(phases).toEqual(["blockhash", "simulation", "veto"]);
      veto = false;
      simulated = undefined;
    },
    verify() {
      const first = kind === "chosen" ? ["blockhash", "simulation", "veto"] : ["funding"];
      expect(phases).toEqual([...first, "blockhash", "simulation", "dispatch"]);
      if (process.env.AGENC_USDC_CU) console.log("CLAIM", kind, phases.join(" "));
    },
  };
}
