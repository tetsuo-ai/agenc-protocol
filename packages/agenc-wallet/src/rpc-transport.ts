import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type RpcTransport } from "@solana/kit";
import { httpTransport, parseRpcJson } from "@tetsuo-ai/agenc-worker";
import type { RpcLimit } from "./rpc-limit.js";
import { answerBegins } from "./stand-in.js";

// The limits of an answer are the worker's as well, so they stand there.
export { httpTransport, parseRpcJson };

type Request = Parameters<RpcTransport>[0];

/** The included connection: its answers also say what is left of the minute and of the daily allowance, and how often to poll. */
export function marketplaceTransport(url: string, limit: RpcLimit, polls?: { observeRpcHeaders?(headers: Headers): void }): RpcTransport {
  return httpTransport(url, headers => {
    answerBegins();
    limit.observeLeft(headers);
    limit.observeReserve(headers);
    polls?.observeRpcHeaders?.(headers);
  });
}

/** Solana's public connection. Its answers say what is left for the method that was asked. */
export function publicTransport(url: string, limit: RpcLimit): RpcTransport {
  const methods = new Map<string, RpcTransport>();
  return ((request: Request) => {
    const { method } = request.payload as { method: string };
    let transport = methods.get(method);
    if (!transport) methods.set(method, transport = httpTransport(url, headers => { answerBegins(); limit.observeLeft(headers, method); }));
    return transport(request);
  }) as RpcTransport;
}

/** What providers say in place of a 429, each in its own words. The node's own "scan results exceeded the limit" is not about calls. */
const TOO_MANY = /rate.?limit|too many (?:requests?|calls)|\b(?:requests?|calls|rate|usage|credits?|quota)\b.{0,40}\b(?:reached|exceeded)|exceeded\b.{0,60}\b(?:requests?|calls|rps|rate|credits?|quota|capacity)\b/i;
/** The node read these and says what is wrong with them: a transaction in its simulation, and a request that is not valid. */
const READ_AND_REFUSED = [-32002, -32602];

/** Some say "too many calls" in an answer with HTTP 200. For everybody behind this it is the same refusal as a 429. */
export function refusalsInAnswers(transport: RpcTransport): RpcTransport {
  return (async (request: Request) => {
    const answer = await transport(request), error = (answer as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    if (!error) return answer;
    const code = Number(error.code), message = String(error.message ?? "");
    if (code !== 429 && code !== -32429 && (READ_AND_REFUSED.includes(code) || !TOO_MANY.test(message))) return answer;
    throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too many calls", headers: new Headers() });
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

/**
 * Posts on one connection can add keys while a read waits for a paced turn.
 * Seal it before dispatch. Even a caller arriving during the HTTP request
 * needs a newer balance. A failed read leaves each decision its own retry.
 */
export function postReads() {
  type Answer = { id: string; error?: unknown; result?: { value: unknown[] } };
  type Group = { id: string; keys: string[]; answer: Promise<Answer> };
  const waiting = new Map<string, Group>();
  return async (request: Request, maximum: number, run: (depart: () => Request) => Promise<unknown>) => {
    const payload = request.payload as { method: string; id: string; params: [string[], ...unknown[]] };
    const [keys, ...options] = payload.params;
    const key = JSON.stringify([payload.method, ...options]);
    let group = waiting.get(key);
    const all = new Set([...(group?.keys ?? []), ...keys]);
    if (group && all.size <= maximum) group.keys = [...all];
    else {
      const clear = () => { if (waiting.get(key) === group) waiting.delete(key); };
      const answer = run(() => {
        clear();
        return { ...request, payload: { ...payload, params: [group!.keys, ...options] } };
      }).finally(clear) as Promise<Answer>;
      group = { id: payload.id, keys: [...keys], answer };
      waiting.set(key, group);
    }
    const answer = await group.answer;
    if (answer.id !== group.id) throw new Error("Wrong posting batch.");
    const result = answer.result;
    if (answer.error) return { ...answer, id: payload.id };
    if (!Array.isArray(result?.value) || result.value.length !== group.keys.length || result.value.includes(undefined))
      throw new Error("Incomplete posting batch.");
    return { ...answer, id: payload.id, result: { ...result, value: keys.map(k => result.value[group.keys.indexOf(k)]!) } };
  };
}
