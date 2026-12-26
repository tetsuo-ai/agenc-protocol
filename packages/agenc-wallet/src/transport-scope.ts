import { AsyncLocalStorage } from "node:async_hooks";
import { CONFIRMATION_BUDGET_MS, currentApproval, REFUSAL_BUDGET_MS } from "./approved-send.js";
import { allowsWirePriorityFee } from "./priority-fee.js";
import { WalletError } from "./errors.js";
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
  /** `usdc`: moved in the same transaction. */
  | { kind: "funding"; decision?: SellerDecision; lamports: string; usdc?: string; fee?: string; text: string; charge?: AllowanceCharge; mainBalance: string; priorObservation: string | null }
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
  /** A matching RPC acknowledgement, before confirmation. */
  submitted?: (signature: string) => void;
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
  /**
   * The last moment this scope's send may be handed to the connection (an
   * automatic change request's landing time, 0.1.24). It is looked at as the
   * send is handed over, after any wait for its turn, and never once it is
   * out: a send that went out in time keeps its confirmation (review of
   * 0.1.24). `signal` still ends everything, confirmation included.
   */
  admission?: AbortSignal;
  sending: (receipt: PendingListingSend) => void;
  confirmed: (signature: string, operation?: ListingOperation) => void;
}

// Listing work also calls funding, revision checks and marketplace services.
// Carry its cancellation through those shared helpers without cancelling
// unrelated worker or owner requests using the same chain instance.
const scope = new AsyncLocalStorage<TransportScope>();
// An owner socket can observe its own request. Its final RPC answer is
// unchanged, including when a chat or an older client waits for it.
export const onSubmission = new AsyncLocalStorage<(signature: string) => void>();
export function transportSubmitted(signature: string): void {
  onSubmission.getStore()?.(signature);
  scope.getStore()?.submitted?.(signature);
}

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
export async function listingRequest<T>(work: () => Promise<T>, kind?: "rpc" | "send"): Promise<T> {
  const context = scope.getStore();
  if (!context) return work();
  context.signal.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([context.signal, deadline.signal]);
  // The normal per-request timeout must not cancel a requested wait or
  // confirmation. Explicit adapter timeouts and parent cancellation still win.
  const signed = kind === "send";
  const extra = kind && currentApproval() ? REFUSAL_BUDGET_MS + (signed ? CONFIRMATION_BUDGET_MS : 0) : 0;
  const timer = setTimeout(() => deadline.abort(new DOMException("Listing transport timed out", "TimeoutError")),
    context.timeoutMs ?? LISTING_TRANSPORT_TIMEOUT_MS + extra);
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

/** A method that only passes a request on waits as long as the one it asks, and its reads go out with their company. */
export function passesOn<T extends (...args: never[]) => unknown>(method: T, asks: unknown): T {
  if (typeof asks === "function" && requestAwareMethods.has(asks)) requestAwareMethods.add(method);
  return method;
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
const claimAdmission = new AsyncLocalStorage<{ admit: (copy: boolean) => void; until?: AbortSignal }>();
/** A send's own first copy, not a copy of one already out (those go without a preflight, see `REBROADCAST_MS`). */
function firstSend(config: Parameters<RpcTransport>[0]): boolean | null {
  const payload = config.payload as { method?: string; params?: [unknown, { skipPreflight?: unknown }?] };
  return payload.method === "sendTransaction" ? payload.params?.[1]?.skipPreflight !== true : null;
}
export function assertRpcAdmission(config: Parameters<RpcTransport>[0]) {
  const first = firstSend(config);
  if (first !== null) claimAdmission.getStore()?.admit(!first);
}
/**
 * The scope's last moment for a send's first copy (`admission`), for its wait
 * for a turn at the connection's limit (0.1.24): a send that can no longer go
 * in time stops waiting then, and its payer is free at once (review of
 * 0.1.24). Not passed on with the call itself: once handed over, it is out.
 */
export function sendAdmissionSignal(config: Parameters<RpcTransport>[0]): AbortSignal | undefined {
  return firstSend(config) === true ? claimAdmission.getStore()?.until : undefined;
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
  }, "rpc")) as RpcTransport;
}

/**
 * Blockhashes read right after a scope's checks passed, by check. A
 * transaction on one of them was signed after its own checks, so it is not
 * checked again between its signature and its dispatch. Each authorizes one
 * dispatch.
 */
const checkedBlockhashes = new WeakMap<() => Promise<void>, Set<string>>();

/**
 * A scope's checks hold for a blockhash read within this long after them. A
 * longer wait for the read (a paused connection) ran their freshness out: they
 * run again, and a new blockhash is read after them (review of 0.1.24: a file
 * could arrive meanwhile). At most {@link CHECK_ROUNDS} rounds; the signed
 * guards still hold after that.
 */
export const CHECKS_FRESH_MS = 3_000;
const CHECK_ROUNDS = 3;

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
      if (context === undefined || check === undefined) return listingRequest(() => base.getLatestBlockhash(), "rpc");
      // The checks' own reads (simulations included) run without the checks, so they never start them again.
      const { beforeSend: _checks, ...reads } = context;
      for (let round = 1; ; round += 1) {
        context.signal.throwIfAborted();
        await scope.run(reads, check);
        context.signal.throwIfAborted();
        const checkedAt = Date.now();
        const latest = await listingRequest(() => base.getLatestBlockhash(), "rpc");
        if (Date.now() - checkedAt > CHECKS_FRESH_MS && round < CHECK_ROUNDS) continue;
        let checked = checkedBlockhashes.get(check);
        if (checked === undefined) checkedBlockhashes.set(check, checked = new Set());
        checked.add(latest.blockhash);
        return latest;
      }
    },
    ...(base.getSignatureStatus && {
      getSignatureStatus: (signature: string) => listingRequest(() => base.getSignatureStatus!(signature), "rpc"),
    }),
    ...(base.resolveAddressLookupTables && {
      resolveAddressLookupTables: (addresses: Parameters<NonNullable<Transport["resolveAddressLookupTables"]>>[0]) =>
        listingRequest(() => base.resolveAddressLookupTables!(addresses), "rpc"),
    }),
    async sendAndConfirm(transaction, beforeSend) {
      if (!allowsWirePriorityFee(transaction))
        throw new WalletError("NOT_ALLOWED", "The network fee of this step is higher than Market allows.");
      const context = scope.getStore();
      const admission = context?.admission;
      // Looked at as each copy is handed to the connection; a scope's last moment only for the first one.
      const admit = (copy: boolean) => {
        if (!copy) admission?.throwIfAborted();
        beforeSend?.();
      };
      const send = () => {
        beforeSend?.();
        const dispatch = () => base.sendAndConfirm(transaction, beforeSend);
        return beforeSend || admission ? claimAdmission.run({ admit, ...(admission && { until: admission }) }, dispatch) : dispatch();
      };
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
      // Too late to hand it over: nothing is written for it, and nothing is sent.
      admission?.throwIfAborted();
      beforeSend?.();
      context.sending({
        signature,
        ...((!context.operation || (context.operation.kind === "funding" && context.operation.decision)) && { signedTransaction: getBase64EncodedWireTransaction(transaction) }),
        lastValidBlockHeight: transaction.lifetimeConstraint.lastValidBlockHeight.toString(),
        ...(context.operation && { operation: context.operation }),
      });
      const result = await listingRequest(send, "send");
      if (result.signature !== signature) throw new Error("Transport returned a different transaction signature");
      if (!context.operation) context.confirmed(signature);
      return result;
    },
  };
}
