// The transaction that ended a job, whoever sent it and however it ended. A bot tells its owner of the money only when that
// very transaction is final, and a computer that sleeps is often the second to see it.
import type { Address } from "@solana/kit";
import { AgencCoordinationInstruction as Ix } from "@tetsuo-ai/marketplace-sdk";
import { parsedMarketInstruction, sentInstruction, SETTLEMENT_HISTORY_LIMIT, type SentInstruction, type SettlementHistoryRpc } from "./settlement.js";

/**
 * The job `instruction` ended, or null. It paid the job, or gave its price back. Since revision 9 a turn-down ends when its
 * time runs out, when the provider accepts it, or when the reviewers rule on it.
 */
export function endedTask(instruction: SentInstruction): Address | null {
  const parsed = parsedMarketInstruction(instruction);
  switch (parsed?.instructionType) {
    case Ix.AcceptTaskResult: case Ix.AutoAcceptTaskResult: case Ix.CompleteTask: case Ix.CancelTask: case Ix.ResolveDispute:
    case Ix.ResolveRejectFrozen: case Ix.ExpireRejectFrozen: case Ix.AcceptTurnDown:
      return parsed.accounts.task.address;
    default:
      return null;
  }
}

/** Every instruction of a transaction that went through, the ones another program called too. None of another transaction. */
function instructionsOf(answer: unknown, signature: string): SentInstruction[] {
  const { meta, transaction } = (answer ?? {}) as {
    meta?: { err?: unknown; innerInstructions?: { instructions?: unknown }[] | null } | null;
    transaction?: { signatures?: unknown; message?: { instructions?: unknown } };
  };
  const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
  if (!meta || meta.err !== null || list(transaction?.signatures)[0] !== signature) return [];
  return [...list(transaction?.message?.instructions), ...list(meta.innerInstructions).flatMap(group => list((group as { instructions?: unknown } | null)?.instructions))]
    .flatMap(raw => sentInstruction(raw) ?? []);
}

/** The final transaction that ended `task`, from its own recent history on the chain, newest first. Null when none of it did. Throws when that cannot be read. */
export async function readEndSignature(rpc: SettlementHistoryRpc, task: Address, limit: number = SETTLEMENT_HISTORY_LIMIT): Promise<string | null> {
  const commitment = "finalized";
  const history = await rpc.getSignaturesForAddress(task, { limit, commitment }).send();
  for (const { signature, err } of history) {
    if (typeof signature !== "string" || err !== null) continue;
    const answer = await rpc.getTransaction(signature, { commitment, encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }).send();
    if (instructionsOf(answer, signature).some(instruction => endedTask(instruction) === task)) return signature;
  }
  return null;
}
