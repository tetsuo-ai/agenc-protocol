import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type RpcTransport } from "@solana/kit";
import { stringifyJsonWithBigInts } from "@solana/rpc-spec-types";
import type { RpcLimit } from "./rpc-limit.js";

type Request = Parameters<RpcTransport>[0];

/**
 * How large one answer may be, and how long it may take from the request to its last byte. The largest one the wallet
 * asks for by keys is a batch of 100 accounts, about 1.5 MB if every one were the size of a full address table. A list of
 * program accounts grows with the marketplace: about 830 bytes for a task, so 32 MiB hold some 40,000 of them.
 */
const ANSWER = { bytes: 8 << 20, ms: 60_000 };
const LIST_ANSWER = { bytes: 32 << 20, ms: 120_000 };

/** An answer that is no answer: for the callers the connection was lost (`isNetworkTrouble`). */
const dropped = (why: string, cause?: unknown): Error => new Error(`fetch failed: ${why}`, { cause });

/** The whole answer as text. The rest of one that is larger than was asked for is not read. */
async function answerText(response: Response, most: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > most) {
      void reader.cancel().catch(() => undefined);
      throw dropped(`the answer is larger than ${most} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** No number of an RPC answer needs more digits than this: the largest floating-point number has 309. */
const MOST_DIGITS = 400;

/**
 * An answer's numbers as Kit reads them: a whole number as a bigint, any other as a number. Each is taken from its own
 * text, so none loses digits, and one with a huge exponent is refused before it is computed.
 */
export function parseRpcJson(text: string): unknown {
  return JSON.parse(text, ((_key: string, value: unknown, { source }: { source: string }) => {
    if (typeof value !== "number" || /\.|e-/i.test(source)) return value;
    const [units, exponent] = source.split(/e\+?/i) as [string, string?];
    if (units.length > MOST_DIGITS || Number(exponent ?? 0) > MOST_DIGITS) throw dropped("the answer has a number that is too large");
    return exponent === undefined ? BigInt(units) : BigInt(units) * 10n ** BigInt(exponent);
  }) as (key: string, value: unknown) => unknown);
}

/**
 * The connection to an RPC endpoint. Kit's own exposes HTTP headers only on errors: `observe` gets them of every answer.
 * Keep same-turn coalescing for identical reads with no cancellation scope.
 */
export function httpTransport(url: string, observe?: (headers: Headers) => void): RpcTransport {
  const reads = new Map<string, Promise<unknown>>();
  const post = async ({ payload, signal }: Request) => {
    const most = (payload as { method?: unknown }).method === "getProgramAccounts" ? LIST_ANSWER : ANSWER;
    const time = AbortSignal.timeout(most.ms);
    try {
      const response = await fetch(url, {
        method: "POST", headers: { accept: "application/json", "content-type": "application/json; charset=utf-8" },
        body: stringifyJsonWithBigInts(payload), signal: signal ? AbortSignal.any([signal, time]) : time,
      });
      observe?.(response.headers);
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
          headers: response.headers, statusCode: response.status, message: response.statusText,
        });
      }
      return parseRpcJson(await answerText(response, most.bytes));
    } catch (cause) {
      if (time.aborted && !signal?.aborted) throw dropped(`no whole answer in ${most.ms / 1000} seconds`, cause);
      throw cause;
    }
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

/** The included connection: its answers also say how much of the daily allowance is left and how often to poll. */
export function marketplaceTransport(url: string, limit: RpcLimit, polls?: { observeRpcHeaders?(headers: Headers): void }): RpcTransport {
  return httpTransport(url, headers => {
    limit.observeReserve(headers);
    polls?.observeRpcHeaders?.(headers);
  });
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
