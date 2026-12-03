import { AsyncLocalStorage } from "node:async_hooks";
import type { SellerDecision } from "./seller-decision.js";
import { getBase64EncodedWireTransaction, getSignatureFromTransaction, type RpcTransport } from "@solana/kit";
import type { Transport } from "@tetsuo-ai/marketplace-sdk";

export const LISTING_TRANSPORT_TIMEOUT_MS = 30_000;

export interface AllowanceCharge {
  ts: number;
  lamports: string;
  usdCents?: number | null;
  id?: string;
  signature?: string;
  work?: { lastValidBlockHeight: string; signedTransaction?: string; fee: string; rate: number };
}

export type ListingOperation =
  | { kind: "funding"; decision?: SellerDecision; lamports: string; fee?: string; text: string; charge?: AllowanceCharge; mainBalance: string; priorObservation: string | null }
  | { kind: "create"; listing: string; offerId?: string; listingId?: string; name: string; lamports: string }
  | { kind: "state"; state: "Active" | "Paused" | "Retired"; listings: readonly string[]; lamports: string }
  | { kind: "update" | "approval"; listings: readonly string[]; lamports: string };

/** The offer a signed funding decision will save if the transfer lands. */
export function fundedOfferId(operation: ListingOperation | undefined): string | undefined {
  const effect = operation?.kind === "funding" ? operation.decision?.effect : undefined;
  return effect && "offer" in effect ? effect.offer.id : undefined;
}

export type ListingSendOutcome = "landed" | "failed" | "pending";

/** Written before dispatch; an interrupted send is unresolved until chain reconciliation. */
export interface PendingListingSend {
  signature: string;
  lastValidBlockHeight: string;
  signedTransaction?: string;
  /** Absent on receipts written before operation bookkeeping. */
  operation?: ListingOperation;
}

interface TransportScope {
  signal: AbortSignal;
  timeoutMs?: number;
  operation?: ListingOperation;
  startConfirmation?: () => void;
  /**
   * The send's last checks against the chain. They run before the send's
   * blockhash is read (see `scopedSendTransport`), never between its
   * signature and its dispatch.
   */
  beforeSend?: () => Promise<void>;
  /**
   * A last look at the chain's clock only, after the transaction is signed
   * and right before its dispatch: a step whose time ran out while its
   * blockhash was read and it was signed is not sent. One read, so the
   * blockhash keeps nearly all of its life.
   */
  finalCheck?: () => Promise<void>;
  sending: (receipt: PendingListingSend) => void;
  confirmed: (signature: string, operation?: ListingOperation) => void;
}

// Listing work also calls funding, revision checks and marketplace services.
// Carry its cancellation through those shared helpers without cancelling
// unrelated worker or owner requests using the same chain instance.
const scope = new AsyncLocalStorage<TransportScope>();
export function inTransportScope<T>(context: TransportScope, work: () => Promise<T>): Promise<T> {
  return scope.run(context, work);
}
export async function withListingOperation(operation: ListingOperation, send: () => Promise<string>): Promise<string> {
  const context = scope.getStore();
  if (!context) return send();
  const signature = await scope.run({ ...context, operation }, send);
  context.confirmed(signature, operation);
  return signature;
}

export function listingTimeoutMs(): number | undefined {
  const context = scope.getStore();
  return context && (context.timeoutMs ?? LISTING_TRANSPORT_TIMEOUT_MS);
}

export function transportSignal(): AbortSignal | undefined {
  return scope.getStore()?.signal;
}

/** Only transport waits belong here, never wallet/store mutation continuations. */
export function abortableTransport<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  if (signal === undefined) return work();
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Bound one transport call. Its late continuations inherit the aborted signal. */
export async function listingRequest<T>(work: () => Promise<T>, signed = false): Promise<T> {
  const context = scope.getStore();
  if (!context) return work();
  context.signal.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([context.signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(new DOMException("Listing transport timed out", "TimeoutError")),
    context.timeoutMs ?? LISTING_TRANSPORT_TIMEOUT_MS);
  try {
    return await scope.run({
      ...context, signal, ...(signed ? { startConfirmation: () => timer.refresh() } : {}),
    }, () => abortableTransport(signal, work));
  } finally {
    clearTimeout(timer);
  }
}

// First-party adapters bound each underlying RPC or HTTP request themselves.
// An injected adapter may only expose a single opaque transport wait.
const requestAwareMethods = new WeakSet<object>();

export function usesScopedRequests<T extends object>(adapter: T): T {
  for (const value of Object.values(adapter)) {
    if (typeof value === "function") requestAwareMethods.add(value);
  }
  return adapter;
}

export function scopeAdapterRequests<T extends object>(adapter: T, methods: readonly (keyof T)[]): T {
  const requests = new Set<PropertyKey>(methods);
  return new Proxy({} as T, {
    get(_target, property) {
      const value: unknown = Reflect.get(adapter, property, adapter);
      if (typeof value !== "function") return value;
      if (!requests.has(property) || requestAwareMethods.has(value)) return value.bind(adapter);
      return (...args: unknown[]) => listingRequest(() => value.apply(adapter, args));
    },
  });
}

/** Forward cancellation all the way to Kit's HTTP fetch, including queued RPCs. */
const claimAdmission = new AsyncLocalStorage<() => void>();
export function assertRpcAdmission(config: Parameters<RpcTransport>[0]) {
  if ((config.payload as {method?:string}).method === "sendTransaction") claimAdmission.getStore()?.();
}
export function scopedRpcTransport(base: RpcTransport): RpcTransport {
  return ((config: Parameters<RpcTransport>[0]) => listingRequest(async () => {
    const parent = transportSignal();
    const signal = parent === undefined ? config.signal
      : config.signal === undefined ? parent : AbortSignal.any([parent, config.signal]);
    const response = await abortableTransport(signal, () => {
      assertRpcAdmission(config);
      return base({ ...config, ...(signal === undefined ? {} : { signal }) });
    });
    // The SDK polls for confirmation after this RPC. Give that wait its own budget.
    if ((config.payload as { method?: string }).method === "sendTransaction") scope.getStore()?.startConfirmation?.();
    return response;
  })) as RpcTransport;
}

/**
 * Blockhashes read right after a scope's checks passed, by check. A
 * transaction on one of them was signed after its own checks, so it is not
 * checked again between its signature and its dispatch. Each authorizes one
 * dispatch.
 */
const checkedBlockhashes = new WeakMap<() => Promise<void>, Set<string>>();

/**
 * The signed transport has no local store writes. Cancelling its wait is safe:
 * all later RPC continuations inherit the aborted scope and cannot dispatch.
 * A broadcast already accepted by the cluster remains in the journal.
 *
 * A scope's `beforeSend` runs before the send's blockhash is read (0.1.24).
 * It used to run after signing: a chosen Submit re-read the job (about twenty
 * calls, two of them simulations) through a connection that allows 1.5 calls a
 * second and pauses 15 s after a refusal, while the signed transaction's
 * blockhash, about 30 s of life on mainnet, aged. On 2026-12-03 a first Submit
 * failed its preflight (nothing more was logged; a blockhash past its life
 * reads so) and another expired unlanded; each one sent again landed. Now the
 * checks run first, the blockhash is read after them and the transaction goes
 * out right after it is signed, with only a scope's `finalCheck` (one clock
 * read) in between. A transaction whose blockhash was not read here (bytes
 * signed elsewhere) is still checked before its dispatch, as before. So this
 * `getLatestBlockhash` is a send's own: read a blockhash for anything else (a
 * simulation) from the transport underneath.
 */
export function scopedSendTransport(base: Transport): Transport {
  return {
    ...base,
    async getLatestBlockhash() {
      const context = scope.getStore();
      const check = context?.beforeSend;
      if (context === undefined || check === undefined) return listingRequest(() => base.getLatestBlockhash());
      context.signal.throwIfAborted();
      // The checks' own reads (simulations included) run without the checks, so they never start them again.
      const { beforeSend: _checks, ...reads } = context;
      await scope.run(reads, check);
      context.signal.throwIfAborted();
      const latest = await listingRequest(() => base.getLatestBlockhash());
      let checked = checkedBlockhashes.get(check);
      if (checked === undefined) checkedBlockhashes.set(check, checked = new Set());
      checked.add(latest.blockhash);
      return latest;
    },
    ...(base.getSignatureStatus && {
      getSignatureStatus: (signature: string) => listingRequest(() => base.getSignatureStatus!(signature)),
    }),
    ...(base.resolveAddressLookupTables && {
      resolveAddressLookupTables: (addresses: Parameters<NonNullable<Transport["resolveAddressLookupTables"]>>[0]) =>
        listingRequest(() => base.resolveAddressLookupTables!(addresses)),
    }),
    async sendAndConfirm(transaction, beforeSend) {
      const send = () => {
        beforeSend?.();
        const dispatch = () => base.sendAndConfirm(transaction, beforeSend);
        return beforeSend ? claimAdmission.run(beforeSend, dispatch) : dispatch();
      };
      const context = scope.getStore();
      if (context === undefined) return send();
      context.signal.throwIfAborted();
      const signature = getSignatureFromTransaction(transaction);
      // Checked just before its blockhash was read (`getLatestBlockhash`): it goes out now, on a fresh blockhash.
      const checkedFirst = context.beforeSend !== undefined &&
        checkedBlockhashes.get(context.beforeSend)?.delete(transaction.lifetimeConstraint.blockhash) === true;
      if (context.beforeSend && !checkedFirst) {
        await context.beforeSend();
        context.signal.throwIfAborted();
      }
      if (context.finalCheck) {
        await context.finalCheck();
        context.signal.throwIfAborted();
      }
      beforeSend?.();
      context.sending({
        signature,
        ...((!context.operation || (context.operation.kind === "funding" && context.operation.decision)) && { signedTransaction: getBase64EncodedWireTransaction(transaction) }),
        lastValidBlockHeight: transaction.lifetimeConstraint.lastValidBlockHeight.toString(),
        ...(context.operation && { operation: context.operation }),
      });
      const result = await listingRequest(send, true);
      if (result.signature !== signature) throw new Error("Transport returned a different transaction signature");
      if (!context.operation) context.confirmed(signature);
      return result;
    },
  };
}
