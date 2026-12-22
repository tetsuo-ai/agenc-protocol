import type { Address } from "@solana/kit";
import { findTaskPda, parseAgencCoordinationEvents } from "@tetsuo-ai/marketplace-sdk";
import { lookThrough, SETTLEMENT_HISTORY_LIMIT, type HistoryLook, type SettlementHistoryRpc } from "./settlement.js";
import type { HistoryTransaction } from "./review-history.js";

export type EscrowReceipt = { status: "paid" | "refunded"; signature: string };

export async function escrowEvent(
  logs: readonly string[],
  task: Address,
  creator?: Address,
): Promise<EscrowReceipt["status"] | null> {
  for (const e of parseAgencCoordinationEvents(logs)) {
    if (e.eventName === "RejectFrozenResolved" && e.data.task === task)
      return e.data.outcome === 0 ? "refunded" : e.data.outcome === 1 ? "paid" : null;
    if (e.eventName === "RejectFrozenExpired" && e.data.task === task)
      return e.data.workerPayout > 0n ? "paid" : "refunded";
    if (e.eventName === "TaskResultAccepted" && e.data.task === task) return "paid";
    if (
      e.eventName === "TaskCancelled" &&
      (!creator || e.data.creator === creator) &&
      (await findTaskPda(e.data))[0] === task
    )
      return "refunded";
  }
  return null;
}

export async function readEscrowReceipt(
  rpc: SettlementHistoryRpc,
  task: Address,
  creator?: Address,
  look?: HistoryLook,
): Promise<EscrowReceipt | null> {
  return lookThrough(rpc, task, SETTLEMENT_HISTORY_LIMIT, async (transaction, signature) => {
    const tx = transaction as HistoryTransaction | null;
    if (tx?.meta?.err !== null || tx.transaction?.signatures?.[0] !== signature || !tx.meta.logMessages) return null;
    const status = await escrowEvent(tx.meta.logMessages, task, creator);
    return status && { status, signature };
  }, look);
}
