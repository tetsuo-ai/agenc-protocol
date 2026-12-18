import { AsyncLocalStorage } from "node:async_hooks";
import { getSignatureFromTransaction, type Signature } from "@solana/kit";
import type { Transport } from "@tetsuo-ai/marketplace-sdk";
import { isRefusal, refusedStatus, type RpcLimit } from "./rpc-limit.js";

export const REFUSAL_BUDGET_MS = 60_000;
export const CONFIRMATION_BUDGET_MS = 120_000;

/** Give an approved purchase or review time to confirm without extending admission. */
export function sendDeadlines(approved: boolean) {
  const admission = AbortSignal.timeout(REFUSAL_BUDGET_MS);
  return approved ? { admission, signal: AbortSignal.timeout(REFUSAL_BUDGET_MS + CONFIRMATION_BUDGET_MS) }
    : { signal: admission };
}

interface Approval {
  active: boolean;
  remaining: () => number;
  retryUntil?: number;
  checkHeight?: boolean;
}

// Only the decisions the person made get priority. Include the fresh reads
// before signing, but do not pass it on to timers left by the decision.
const approval = new AsyncLocalStorage<Approval>();

export async function approvedSend<T>(work: () => Promise<T>, remaining = () => Infinity): Promise<T> {
  const context: Approval = { active: true, remaining };
  try {
    return await approval.run(context, work);
  } finally {
    context.active = false;
  }
}

export function currentApproval(): Approval | undefined {
  const context = approval.getStore();
  return context?.active ? context : undefined;
}

/** A queue wait counts too. Never renew the budget on each RPC or each refusal. */
export function timeLeft(context: Approval, limit: RpcLimit): number {
  return Math.min(context.remaining(), (context.retryUntil ?? Infinity) - limit.now());
}

function backoff(error: unknown, failures: number, now: number): number {
  const requested = refusedStatus(error, now)?.retryAfterMs ?? 0;
  return Math.max(requested, Math.min(8_000, 1_000 * 2 ** failures));
}

/** Repeat one refused read, never the wallet method, signer or receipt hooks. */
export async function approvedRead<T>(
  context: Approval, limit: RpcLimit, read: (retry: boolean) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  for (let failures = 0; ; failures++) {
    try {
      return await read(failures > 0);
    } catch (error) {
      if (!context.active || !isRefusal(error)) throw error;
      context.retryUntil ??= limit.now() + REFUSAL_BUDGET_MS;
      context.checkHeight = true;
      const wait = Math.min(timeLeft(context, limit), backoff(error, failures, limit.now()));
      if (wait > 0) await limit.sleep(wait, signal);
      if (!context.active || timeLeft(context, limit) <= 0) throw error;
    }
  }
}

// The SDK attaches the local signature to both a failed POST and a failed
// confirmation poll. Only a direct HTTP refusal of the first POST can lead
// to another attempt with preflight. A timeout is always ambiguous.
interface SignedAttempt { lostReply?: boolean; confirming?: boolean }
export const signedRpc = new AsyncLocalStorage<SignedAttempt>();

export type Observation = "landed" | "expired" | "pending" | "unseen" | { transactionError: unknown };

/** Keep the SDK's normal polling and optional identical copies on the happy path. */
export function recoverSend(
  send: Transport["sendAndConfirm"], limit: RpcLimit,
  inspect: (signature: Signature, lastValid: bigint) => Promise<Observation>,
  signal: () => AbortSignal | undefined,
): Transport["sendAndConfirm"] {
  return async (tx, admit) => {
    const context = currentApproval();
    if (!context) return send(tx, admit);
    const signature = getSignatureFromTransaction(tx);
    const lastValid = tx.lifetimeConstraint.lastValidBlockHeight;
    const cancellation = signal();
    let until: number | undefined;
    let failures = 0;
    for (;;) {
      const attempt: SignedAttempt = {};
      try {
        return await signedRpc.run(attempt, () => send(tx, admit));
      } catch (error) {
        if ((!attempt.lostReply && !attempt.confirming) || cancellation?.aborted ||
            (error instanceof Error && "transactionError" in error)) throw error;
        let retry = attempt.lostReply && isRefusal(error);
        if (retry) context.retryUntil ??= limit.now() + REFUSAL_BUDGET_MS;
        // Quote expiry ends permission to dispatch, never the search for
        // the transaction. An outage outlasting this foreground check leaves
        // the original signature in the journal for later reconciliation.
        until ??= limit.now() + CONFIRMATION_BUDGET_MS;
        let trouble = error;
        for (;;) {
          const wait = Math.min(until - limit.now(), backoff(trouble, failures++, limit.now()));
          if (wait > 0) await limit.sleep(wait, cancellation);
          if (limit.now() >= until) throw error;
          let outcome: Observation;
          try {
            outcome = await signedRpc.run({ confirming: true }, () => inspect(signature, lastValid));
          } catch (cause) {
            cancellation?.throwIfAborted();
            trouble = cause;
            continue;
          }
          if (outcome === "landed") return { signature, logs: [] };
          if (typeof outcome === "object") {
            throw Object.assign(new Error("The transaction failed on chain."), { signature, ...outcome });
          }
          if (outcome === "expired")
            throw Object.assign(new Error("The blockhash expired without confirmation.", { cause: error }), { signature });
          if (outcome === "pending") retry = false;
          if (outcome === "unseen" && retry && timeLeft(context, limit) > 0) break;
          trouble = undefined;
        }
      }
    }
  };
}
