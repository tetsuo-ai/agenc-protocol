import { getBase58Decoder, type Address } from "@solana/kit";
import { getResolveRejectFrozenInstructionDataEncoder } from "@tetsuo-ai/marketplace-sdk";
import { describe, expect, it } from "vitest";

import {
  AGENC_PROGRAM_ID,
  findVerifiedSettlementSignature,
  isVerifiedSettlementTransaction,
} from "../src/settlement.js";

const TASK = "11111111111111111111111111111111" as Address;
const OTHER = "SysvarRent111111111111111111111111111111111" as Address;
const SIGNATURE = "signature-settlement";
const discriminator = getBase58Decoder().decode(
  new Uint8Array([109, 167, 192, 41, 129, 108, 220, 196]),
);

function transaction(overrides: Record<string, unknown> = {}) {
  return {
    meta: { err: null },
    transaction: {
      signatures: [SIGNATURE],
      message: {
        accountKeys: [TASK, AGENC_PROGRAM_ID],
        instructions: [{ programId: AGENC_PROGRAM_ID, accounts: [TASK], data: discriminator }],
      },
    },
    ...overrides,
  };
}

describe("verified settlement receipt attribution", () => {
  it("accepts only a successful AgenC terminal instruction for the exact task", () => {
    expect(isVerifiedSettlementTransaction(transaction(), { task: TASK, signature: SIGNATURE })).toBe(true);
    expect(isVerifiedSettlementTransaction(transaction(), { task: OTHER, signature: SIGNATURE })).toBe(false);
    expect(isVerifiedSettlementTransaction(transaction(), { task: TASK, signature: "different" })).toBe(false);
    expect(isVerifiedSettlementTransaction(transaction({ meta: { err: {} } }), { task: TASK, signature: SIGNATURE })).toBe(false);
    const spam = transaction();
    spam.transaction.message.instructions[0]!.programId = OTHER;
    expect(isVerifiedSettlementTransaction(spam, { task: TASK, signature: SIGNATURE })).toBe(false);
  });

  it("tells the settlement of one worker from that of another", async () => {
    const paid = transaction();
    paid.transaction.message.instructions[0]!.accounts = [TASK, OTHER];
    const named = { task: TASK, signature: SIGNATURE };
    expect(isVerifiedSettlementTransaction(paid, { ...named, worker: OTHER })).toBe(true);
    expect(isVerifiedSettlementTransaction(paid, { ...named, worker: AGENC_PROGRAM_ID })).toBe(false);
    const rpc = {
      getSignaturesForAddress: () => ({ send: async () => [{ signature: SIGNATURE, err: null, confirmationStatus: "finalized" }] }),
      getTransaction: () => ({ send: async () => paid }),
    };
    await expect(findVerifiedSettlementSignature(rpc, TASK, undefined, OTHER)).resolves.toBe(SIGNATURE);
    await expect(findVerifiedSettlementSignature(rpc, TASK, undefined, AGENC_PROGRAM_ID)).resolves.toBeNull();
  });

  it("takes the reviewers' ruling on a turn-down for a settlement only when it pays the worker", () => {
    const ruling = (approveCompletion: boolean) => {
      const sent = transaction();
      sent.transaction.message.instructions[0] = { programId: AGENC_PROGRAM_ID, accounts: [TASK, OTHER],
        data: getBase58Decoder().decode(getResolveRejectFrozenInstructionDataEncoder().encode({ approveCompletion, rationaleHash: new Uint8Array(32).fill(1), rationaleUri: "" })) };
      return sent;
    };
    const named = { task: TASK, signature: SIGNATURE };
    expect(isVerifiedSettlementTransaction(ruling(true), { ...named, worker: OTHER })).toBe(true);
    expect(isVerifiedSettlementTransaction(ruling(true), { ...named, worker: AGENC_PROGRAM_ID })).toBe(false);
    expect(isVerifiedSettlementTransaction(ruling(false), { ...named, worker: OTHER })).toBe(false);
  });

  it("skips spam/newer failed transactions and returns the bounded finalized settlement", async () => {
    const calls: string[] = [];
    const rpc = {
      getSignaturesForAddress: (_task: Address, config: unknown) => ({
        send: async () => {
          expect(config).toEqual({ limit: 20, commitment: "finalized" });
          return [
            { signature: "spam", err: null, confirmationStatus: "finalized" },
            { signature: "failed", err: {}, confirmationStatus: "finalized" },
            { signature: SIGNATURE, err: null, confirmationStatus: "finalized" },
          ];
        },
      }),
      getTransaction: (signature: string, config: unknown) => ({
        send: async () => {
          calls.push(signature);
          expect(config).toEqual({
            commitment: "finalized",
            encoding: "jsonParsed",
            maxSupportedTransactionVersion: 0,
          });
          if (signature === "spam") {
            const spam = transaction();
            spam.transaction.signatures = ["spam"];
            spam.transaction.message.instructions[0]!.programId = OTHER;
            return spam;
          }
          return transaction();
        },
      }),
    };
    await expect(findVerifiedSettlementSignature(rpc, TASK)).resolves.toBe(SIGNATURE);
    expect(calls).toEqual(["spam", SIGNATURE]);
  });

  it.each([[5, 1], [150, 2], [900, 9]])("passes over %i transactions from after the task ended", async (later, pages) => {
    const ENDED = 1_800_000_000, reads: string[] = [];
    const rows = [
      ...Array.from({ length: later }, (_, i) => ({ signature: `later ${i}`, err: null, confirmationStatus: "finalized", blockTime: BigInt(ENDED + 3_600) })),
      { signature: SIGNATURE, err: null, confirmationStatus: "finalized", blockTime: BigInt(ENDED + 1) },
      { signature: "claim", err: null, confirmationStatus: "finalized", blockTime: BigInt(ENDED - 600) },
    ];
    let asked = 0;
    const rpc = {
      getSignaturesForAddress: (_task: Address, { limit, before }: { limit: number; before?: string }) => ({ send: async () => {
        asked += 1;
        const from = before === undefined ? 0 : rows.findIndex((row) => row.signature === before) + 1;
        return rows.slice(from, from + limit);
      } }),
      getTransaction: (signature: string) => ({ send: async () => { reads.push(signature); return signature === SIGNATURE ? transaction() : null; } }),
    };
    expect(await findVerifiedSettlementSignature(rpc, TASK, undefined, undefined, async () => ENDED)).toBe(SIGNATURE);
    // A short history is read as before, and nobody asks when the task ended.
    expect(reads).toEqual(later < 20 ? [...rows.slice(0, later).map((row) => row.signature), SIGNATURE] : [SIGNATURE]);
    expect(asked).toBeLessThanOrEqual(pages + 1);
    // While nobody knows when it ended, one look reads as much as before.
    if (later > 20) expect(await findVerifiedSettlementSignature(rpc, TASK, undefined, undefined, async () => null)).toBeNull();
  });

  it("returns null when no finalized terminal transaction can be proven", async () => {
    const rpc = {
      getSignaturesForAddress: () => ({
        send: async () => [{ signature: "processed", err: null, confirmationStatus: "processed" }],
      }),
      getTransaction: () => ({ send: async () => null }),
    };
    await expect(findVerifiedSettlementSignature(rpc, TASK)).resolves.toBeNull();
    await expect(findVerifiedSettlementSignature(rpc, TASK, 0)).rejects.toThrow(/1\.\.100/);
  });
});
