import { AsyncLocalStorage } from "node:async_hooks";
import { getSignatureFromTransaction, type Signature } from "@solana/kit";
import type { Transport } from "@tetsuo-ai/marketplace-sdk";
import { isRefusal, refusedStatus, type RpcLimit } from "./rpc-limit.js";
import type { Route } from "./stand-in.js";

export const REFUSAL_BUDGET_MS = 60_000;
export const CONFIRMATION_BUDGET_MS = 120_000;
/** A price is asked for again after a refusal for this long, and this often. Whoever waits for it can press again. */
const ASKED_BUDGET_MS = 5_000;
const ASKED_AGAIN = 2;

/** Give an approved purchase or review time to confirm without extending admission. */
export function sendDeadlines(approved: boolean) {
  const admission = AbortSignal.timeout(REFUSAL_BUDGET_MS);
  return approved ? { admission, signal: AbortSignal.timeout(REFUSAL_BUDGET_MS + CONFIRMATION_BUDGET_MS) }
    : { signal: admission };
}

interface Approval {
  active: boolean;
  /** A request from the panel, including publication after funding. */
  posting?: () => number;
  /** Start of the hash request, including the moderator's work and any retries of its simulation. */
  hashAt?: number;
  /** A recovery height for a different moderator hash must be observed after receipt. */
  moderatorAt?: number;
  postRetries?: number;
  remaining: () => number;
  retryUntil?: number;
  checkHeight?: boolean;
  /** Only asked for, such as a price. It approves nothing. */
  asked?: true;
  /** Only looked at in the app. It has no place before the wallet's own calls. */
  shown?: true;
  /** The connection it stays on, once one of them answered (stand-in.ts). A yes inside a request shares it. */
  route: Route;
}

// Only the decisions the person made get priority. Include the fresh reads
// before signing, but do not pass it on to timers left by the decision.
const approval = new AsyncLocalStorage<Approval>();

async function during<T>(kind: Omit<Approval, "active" | "route">, work: () => Promise<T>): Promise<T> {
  const context: Approval = { active: true, route: currentRequest()?.route ?? {}, ...kind }, waits = kind.shown ? 0 : 1;
  waiting += waits;
  try {
    return await approval.run(context, work);
  } finally {
    waiting -= waits;
    context.active = false;
  }
}

/** Somebody waits now. It can be for a payment of the wallet's own, which holds the same money until it is confirmed. */
let waiting = 0;
export const somebodyWaits = (): boolean => waiting > 0;

export function approvedSend<T>(work: () => Promise<T>, remaining = () => Infinity, posting = currentApproval()?.posting): Promise<T> {
  return during({ remaining, ...(posting && { posting }) }, work);
}

/**
 * What a person asked for and waits for, such as the price before a yes, or what came of the yes. On the person's own provider its
 * reads go before the wallet's own ones and are asked again after a refusal. It approves nothing: outside of the yes itself there
 * is no current approval.
 */
export function askedFor<T>(work: () => Promise<T>): Promise<T> {
  return currentStep() ? work() : during({ remaining: () => Infinity, asked: true }, work);
}

/** What the app shows a person. Its reads keep their place. Only their connection can be another one while the person's own is away. */
export function shownFor<T>(work: () => Promise<T>): Promise<T> {
  return currentRequest() ? work() : during({ remaining: () => Infinity, shown: true }, work);
}

/** Whatever a person did that is being answered now. */
export function currentRequest(): Approval | undefined {
  const context = approval.getStore();
  return context?.active ? context : undefined;
}

/** What somebody waits for now: an approval on its way, or something that was asked for. */
export function currentStep(): Approval | undefined {
  const context = currentRequest();
  return context?.shown ? undefined : context;
}

export function currentApproval(): Approval | undefined {
  const context = currentStep();
  return context?.asked ? undefined : context;
}

/** A queue wait counts too. Never renew the budget on each RPC or each refusal. */
export function timeLeft(context: Approval, limit: RpcLimit): number {
  return Math.min(context.remaining(), (context.retryUntil ?? Infinity) - limit.now());
}

function backoff(error: unknown, failures: number, now: number): number {
  const requested = refusedStatus(error, now)?.retryAfterMs ?? 0;
  return Math.max(requested, Math.min(8_000, 1_000 * 2 ** failures));
}

/** Repeat one refused read, never the wallet method, signer or receipt hooks. `leaves`: the step goes on elsewhere instead. */
export async function approvedRead<T>(
  context: Approval, limit: RpcLimit, read: (retry: boolean) => Promise<T>, signal?: AbortSignal, leaves?: () => boolean,
): Promise<T> {
  for (let failures = 0; ; failures++) {
    try {
      return await read(failures > 0);
    } catch (error) {
      if (!context.active || !isRefusal(error) || leaves?.()) throw error;
      context.retryUntil ??= limit.now() + (context.asked ? ASKED_BUDGET_MS : REFUSAL_BUDGET_MS);
      context.checkHeight = true;
      const asks = backoff(error, failures, limit.now());
      // Nobody waits for a price until a time that is too far off.
      if (context.asked && (failures >= ASKED_AGAIN || asks > timeLeft(context, limit))) throw error;
      const wait = Math.min(timeLeft(context, limit), asks);
      if (wait > 0) await limit.sleep(wait, signal);
      if (!context.active || timeLeft(context, limit) <= 0) throw error;
    }
  }
}

// The SDK attaches the local signature to both a failed POST and a failed
// confirmation poll. Only a direct HTTP refusal of the first POST can lead
// to another attempt with preflight. A timeout is always ambiguous.
interface SignedAttempt { original?: Signature; submittedAt?: number; lostReply?: boolean; confirming?: boolean }
export const signedRpc = new AsyncLocalStorage<SignedAttempt>();

// Only the first dispatch of newly signed bytes can prove a preflight
// refusal. In particular a refusal of a resend says nothing about the first
// copy. Never infer this from an error message, status, timeout or logs.
const sizing = new AsyncLocalStorage<{ full: boolean; refused?: string }>();
export const fullAllowance = () => sizing.getStore()?.full === true;

/** Installed only around a new journal entry. Replaying a saved transaction cannot prove the original was refused. */
const firstDispatch = new AsyncLocalStorage<{ refused?: string }>();
export class PreflightRefusal extends Error {
  constructor(readonly signature: string, cause: unknown) {
    super("The network refused the transaction before sending it.", { cause });
  }
}
export async function newDispatch<T>(send: () => Promise<T>): Promise<T> {
  const first: { refused?: string } = {};
  try { return await firstDispatch.run(first, send); }
  catch (error) {
    if (first.refused) throw new PreflightRefusal(first.refused, error);
    throw error;
  }
}

export function notePreflightRefusal(signature: string, reply: unknown, request: unknown, limit: number) {
  const attempt = signedRpc.getStore();
  if (attempt && (attempt.original !== signature || attempt.lostReply || attempt.confirming)) return;
  const response = reply as { id?: unknown; error?: { code?: number; data?: { unitsConsumed?: unknown; err?: { InstructionError?: unknown } } } };
  const id = (request as { id?: unknown }).id;
  if (id == null || !response || response.id !== id || "result" in response || response.error?.code !== -32002) return;
  if (response.error.data?.err == null) return;
  const first = firstDispatch.getStore();
  if (first) first.refused = signature;
  const turn = sizing.getStore();
  if (!turn || turn.full || !attempt || !limit) return;
  const problem = response.error.data.err.InstructionError;
  if (!Array.isArray(problem) || problem.length !== 2 || !Number.isInteger(problem[0])) return;
  const used = response.error.data?.unitsConsumed;
  if (problem[1] === "ComputationalBudgetExceeded" || (problem[1] === "ProgramFailedToComplete" &&
      typeof used === "number" && Number.isSafeInteger(used) && used >= limit && limit > 0))
    turn.refused = signature;
}

export function unitRefused(signature: string | undefined) {
  return !!signature && sizing.getStore()?.refused === signature;
}

/** Raised only after releasing the refused signature in its journal. */
export class MoreUnits extends Error {}
export async function retryCompute<T>(work: () => Promise<T>): Promise<T> {
  if (!currentApproval() || sizing.getStore()) return work();
  try { return await sizing.run({ full: false }, work); }
  catch (error) {
    if (!(error instanceof MoreUnits)) throw error;
    return sizing.run({ full: true }, work);
  }
}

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
      const attempt: SignedAttempt = until === undefined ? { original: signature } : {};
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
        until ??= (attempt.submittedAt ?? limit.now()) + CONFIRMATION_BUDGET_MS;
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
