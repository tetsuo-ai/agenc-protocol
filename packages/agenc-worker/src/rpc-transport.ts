// The connection to an RPC endpoint, for the command line worker and for a host that runs one: every answer has limits in
// size, time and numbers.
import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type RpcTransport } from "@solana/kit";

import { isAgencContentUri } from "./job-spec.js";

type Request = Parameters<RpcTransport>[0];

/**
 * How large one answer may be, and how long it may take from the request to its last byte. The largest one that is
 * asked for by keys is a batch of 100 accounts, about 1.5 MB if every one were the size of a full address table. A list of
 * program accounts grows with the marketplace: about 830 bytes for a task, so 32 MiB hold some 40,000 of them.
 */
const ANSWER = { bytes: 8 << 20, ms: 60_000 };
const LIST_ANSWER = { bytes: 32 << 20, ms: 120_000 };

/** An answer that is no answer: for the callers the connection was lost. */
const dropped = (why: string, cause?: unknown): Error => new Error(`fetch failed: ${why}`, { cause });

/** The whole answer as text. The rest of one that is larger than was asked for is not read. */
async function answerText(response: Response, most: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  // Keep a single bounded buffer rather than one allocation per network fragment.
  // The common single-chunk response needs no copy.
  let buffer: Uint8Array | undefined;
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      const end = bytes + value.byteLength;
      if (end > most) {
        void reader.cancel().catch(() => undefined);
        throw dropped("the answer is larger than " + most + " bytes");
      }
      if (!buffer) {
        buffer = value;
      } else {
        if (end > buffer.byteLength) {
          const next = new Uint8Array(Math.min(most, Math.max(4096, end, buffer.byteLength * 2)));
          next.set(buffer.subarray(0, bytes));
          buffer = next;
        }
        buffer.set(value, bytes);
      }
      bytes = end;
    }
  } finally {
    reader.releaseLock();
  }
  // Never silently substitute a replacement character into a field from the network.
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer?.subarray(0, bytes));
  } catch (cause) {
    throw dropped("the answer is not valid UTF-8", cause);
  }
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

/** A bigint is written as the whole number it is. */
const requestText = (payload: unknown): string => JSON.stringify(payload, (_key, value: unknown) =>
  typeof value === "bigint" ? (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(String(value)) : value);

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
        method: "POST", redirect: isAgencContentUri(url) ? "error" : "follow", headers: { accept: "application/json", "content-type": "application/json; charset=utf-8" },
        body: requestText(payload), signal: signal ? AbortSignal.any([signal, time]) : time,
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
    const key = requestText([method, params]);
    const reading = reads.get(key);
    if (reading) return reading;
    const answer = post(request);
    reads.set(key, answer);
    queueMicrotask(() => reads.delete(key));
    return answer;
  }) as RpcTransport;
}
