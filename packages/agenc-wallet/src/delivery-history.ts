// Settlement closes the live submission. Its authenticated completion event
// retains the delivery commitment for a buyer who comes back after payment.
import type { Address } from "@solana/kit";
import { findTaskPda, parseAgencCoordinationEvents, values } from "@tetsuo-ai/marketplace-sdk";
import { decodeResultPointer, digestFromPointer } from "./services.js";
import { settlementIn, type SettlementHistoryRpc } from "./settlement.js";

export interface SettledDelivery {
  worker: Address;
  proofHashHex: string;
  resultData: Uint8Array;
}

export async function settledDeliveryFromLogs(
  logs: readonly string[], task: Address, creator: Address, worker: Address,
): Promise<SettledDelivery | null> {
  let delivery: SettledDelivery | null = null;
  for (const event of parseAgencCoordinationEvents(logs)) {
    // Frozen outcomes name the task address and can follow the completion in the log.
    if (event.eventName === "RejectFrozenResolved" && event.data.task === task && event.data.outcome !== 1) return null;
    if (event.eventName === "RejectFrozenExpired" && event.data.task === task && event.data.workerPayout === 0n) return null;
    if (event.eventName !== "TaskCompleted" || event.data.worker !== worker) continue;
    const [completed] = await findTaskPda({ creator, taskId: event.data.taskId });
    if (completed !== task) continue;
    // A task ID is scoped to its creator. Do not guess between two matching commitments in a batch.
    if (delivery !== null || event.data.rewardPaid === 0n) return null;
    const proofHashHex = values.bytesToHex(Uint8Array.from(event.data.proofHash));
    const resultData = Uint8Array.from(event.data.resultData);
    const digest = digestFromPointer(decodeResultPointer(resultData));
    if (proofHashHex === "0".repeat(64) || (digest !== null && digest !== proofHashHex)) return null;
    delivery = { worker, proofHashHex, resultData };
  }
  return delivery;
}

/** Only successful, matching settlements and program-authenticated logs count. */
export async function readSettledDelivery(
  rpc: SettlementHistoryRpc, task: Address, creator: Address, knownSignature?: string,
): Promise<SettledDelivery | null> {
  const read = async (signature: string) => {
    const transaction = await rpc.getTransaction(signature, {
      commitment: "confirmed", encoding: "jsonParsed", maxSupportedTransactionVersion: 0,
    }).send();
    // Frozen exits also name the worker on refunds. Require the completion in this transaction.
    const settlement = settlementIn(transaction, task, signature, true);
    if (settlement?.creator !== creator) return null;
    const logs = (transaction as { meta?: { logMessages?: unknown } }).meta?.logMessages;
    if (!Array.isArray(logs) || !logs.every((line) => typeof line === "string")) return null;
    return settledDeliveryFromLogs(logs, task, creator, settlement.worker);
  };
  if (knownSignature) {
    const delivery = await read(knownSignature);
    if (delivery) return delivery;
  }
  const history = await rpc.getSignaturesForAddress(task, { limit: 100, commitment: "confirmed" }).send();
  for (const entry of history) {
    if (typeof entry.signature !== "string" || entry.err !== null || entry.signature === knownSignature) continue;
    const delivery = await read(entry.signature);
    if (delivery) return delivery;
  }
  return null;
}
