import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type RpcTransport } from "@solana/kit";
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from "@solana/rpc-spec-types";
import type { RpcLimit } from "./rpc-limit.js";

type Request = Parameters<RpcTransport>[0];

/**
 * Kit exposes HTTP headers only on errors. For the included connection, read
 * them before decoding the answer with Kit's lossless Solana JSON codecs.
 * Keep same-turn coalescing for identical reads with no cancellation scope.
 */
export function marketplaceTransport(url: string, limit: RpcLimit, polls?: { observeRpcHeaders?(headers: Headers): void }): RpcTransport {
  const reads = new Map<string, Promise<unknown>>();
  const post = async ({ payload, signal }: Request) => {
    const response = await fetch(url, {
      method: "POST", headers: { accept: "application/json", "content-type": "application/json; charset=utf-8" },
      body: stringifyJsonWithBigInts(payload), ...(signal && { signal }),
    });
    limit.observeReserve(response.headers);
    polls?.observeRpcHeaders?.(response.headers);
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
        headers: response.headers, statusCode: response.status, message: response.statusText,
      });
    }
    return parseJsonWithBigInts(await response.text());
  };
  return ((request: Request) => {
    const { method, params } = request.payload as { method: string; params: unknown };
    if (request.signal || !method.startsWith("get")) return post(request);
    const key = stringifyJsonWithBigInts([method, params]);
    const reading = reads.get(key);
    if (reading) return reading;
    const answer = post(request);
    reads.set(key, answer);
    queueMicrotask(() => reads.delete(key));
    return answer;
  }) as RpcTransport;
}

type StatusRequest = { id: string; method: string; params: [string[], { searchTransactionHistory?: boolean }?] };
type StatusAnswer = { result?: { value: unknown[] }; error?: unknown };
type Waiter = {
  request: Request;
  payload: StatusRequest;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

/**
 * Join concurrent single-signature checks before taking a turn at the limit.
 * A new check after expiry always starts a new batch. Keep recent and history
 * queries separate, and never turn a short or failed answer into "not found".
 */
export function batchStatuses(base: RpcTransport): RpcTransport {
  const batches = new Map<boolean, Waiter[]>();
  async function flush(batch: Waiter[]) {
    const live = batch.filter(({ request, reject }) => {
      if (!request.signal?.aborted) return true;
      reject(request.signal.reason);
      return false;
    });
    if (!live.length) return;
    const { request, payload } = live[0]!;
    const signatures = [...new Set(live.map(row => row.payload.params[0][0]!))];
    // scopedRpcTransport cancels each caller's wait independently. Cancel
    // the shared HTTP request only if every caller has left.
    const controller = new AbortController();
    const abort = () => {
      if (live.every(row => row.request.signal?.aborted)) controller.abort();
    };
    for (const row of live) row.request.signal?.addEventListener("abort", abort);
    try {
      const answer = await base<StatusAnswer>(live.length === 1 ? request : {
        signal: controller.signal, payload: { ...payload, params: [signatures, ...payload.params.slice(1)] },
      });
      const values = answer.result?.value;
      if (!answer.error && (!Array.isArray(values) || values.length !== signatures.length || values.includes(undefined) ||
          values.some(row => row !== null && (typeof row !== "object" || !("err" in row) || row.err === undefined))))
        throw new Error("Incomplete signature status batch.");
      for (const row of live) {
        const index = signatures.indexOf(row.payload.params[0][0]!);
        row.resolve({ ...answer, id: row.payload.id, ...(answer.result && { result: { ...answer.result, value: [values![index]] } }) });
      }
    } catch (cause) {
      // The SDK attaches the wire signature to a thrown error. Each caller
      // needs its own error, even when they shared the HTTP request.
      for (const row of live) row.reject(live.length === 1 ? cause : new Error("Signature status check failed.", { cause }));
    } finally {
      for (const row of live) row.request.signal?.removeEventListener("abort", abort);
    }
  }
  return ((request: Request) => {
    const payload = request.payload as StatusRequest;
    if (payload.method !== "getSignatureStatuses" || payload.params?.[0]?.length !== 1) return base(request);
    const history = payload.params[1]?.searchTransactionHistory === true;
    let batch = batches.get(history);
    if (!batch || batch.length >= 256) {
      const group: Waiter[] = [];
      batches.set(history, group);
      batch = group;
      queueMicrotask(() => {
        if (batches.get(history) === group) batches.delete(history);
        void flush(group);
      });
    }
    return new Promise<unknown>((resolve, reject) => batch.push({ request, payload, resolve, reject }));
  }) as RpcTransport;
}
