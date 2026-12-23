// A stand-in for the marketplace's Solana connection as nginx runs it: 2 calls a
// second with a burst of 30, then 429. The sandbox chain answers; every call the
// wallet makes on it (reads, program scans, blockhashes, sends and their status
// checks) passes the stand-in first, through whatever the wallet puts in front
// of its connection.
import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, getSignatureFromTransaction, type RpcTransport } from "@solana/kit";
import type { Transport } from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "../src/chain.js";
import { RPC_UNITS } from "../src/rpc-limit.js";
import { transportSignal } from "../src/transport-scope.js";

export interface StandIn {
  /** What the wallet's own connection layer wraps (an RPC transport). */
  readonly base: RpcTransport;
  /** Turn every call away, or not (an outage of the limit, as when another client used it up). */
  refuseAll: boolean;
  /** Every call that reached the stand-in: when, which, and whether it was refused. */
  readonly calls: Array<{ at: number; method: string; refused: boolean }>;
  /** Signatures handed to the network, in order (a send counted once per dispatch). */
  readonly sent: string[];
  perMinute(from: number, to: number): { accepted: number; refused: number };
}

export function refusingConnection(options: { rate?: number; burst?: number; now?: () => number } = {}): StandIn {
  const rate = options.rate ?? 2;
  const burst = options.burst ?? 30;
  const now = options.now ?? Date.now;
  let tokens = burst;
  let at = now();
  const calls: StandIn["calls"] = [];
  const standIn: StandIn = {
    refuseAll: false,
    calls,
    sent: [],
    base: (async (config: { payload: { method: string; work: () => Promise<unknown> } }) => {
      const t = now();
      tokens = Math.min(burst, tokens + (t - at) / 1000 * rate);
      at = t;
      const refused = standIn.refuseAll || tokens < 1;
      calls.push({ at: t, method: config.payload.method, refused });
      if (refused) {
        throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
          statusCode: 429, message: "Too Many Requests", headers: new Headers(),
        } as never);
      }
      tokens -= 1;
      return config.payload.work();
    }) as unknown as RpcTransport,
    perMinute(from, to) {
      const inside = calls.filter((call) => call.at >= from && call.at < to);
      const minutes = (to - from) / 60_000;
      return {
        accepted: Math.round(inside.filter((call) => !call.refused).length / minutes),
        refused: Math.round(inside.filter((call) => call.refused).length / minutes),
      };
    },
  };
  return standIn;
}

/**
 * AgenC's server as its own code counts: the units of the last 60 seconds for one address, and every answer says what is left.
 * `take` counts one call, or throws the refusal.
 */
export function countedMinute(most = 360) {
  const taken: number[] = [], minute = { refused: 0, take };
  function take(method: string): Headers {
    const at = performance.now(), units = RPC_UNITS[method] ?? 1;
    while (taken.length > 0 && taken[0]! <= at - 60_000) taken.shift();
    const fits = taken.length + units <= most;
    if (fits) for (let i = 0; i < units; i++) taken.push(at);
    const headers = new Headers({ "x-ratelimit-remaining": String(most - taken.length), "x-agenc-rpc-global-remaining": "1500", ...(!fits && { "retry-after": "15" }) });
    if (fits) return headers;
    minute.refused += 1;
    throw Object.assign(new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too Many Requests", headers } as never), { headers });
  }
  return minute;
}

let nextId = 0;
/** Ask `connection` (the wallet's layer over the stand-in) to run `work` as one call. */
export function ask<T>(connection: RpcTransport, method: string, work: () => Promise<T>): Promise<T> {
  const signal = transportSignal();
  return connection({ payload: { id: ++nextId, jsonrpc: "2.0", method, params: [], work }, ...(signal && { signal }) } as never) as Promise<T>;
}

const PASS_THROUGH = new Set(["network", "transferFeeLamports", "clientFor", "sendSigned", "gpa"]);

/** The sandbox chain with every read going through `connection` as one call. */
export function chainThrough(chain: Chain, connection: () => RpcTransport): Chain {
  // The sandbox answers program scans as a transport (a promise), not as an RPC request.
  const scans = chain.gpa as unknown as { getProgramAccounts(params: unknown): Promise<unknown> };
  const gpa = { getProgramAccounts: (params: unknown) =>
    ask(connection(), "getProgramAccounts", () => scans.getProgramAccounts(params)) } as unknown as Chain["gpa"];
  return new Proxy(chain, {
    get(target, key) {
      if (key === "gpa") return gpa;
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function" || PASS_THROUGH.has(String(key))) return typeof value === "function" ? value.bind(target) : value;
      return (...args: unknown[]) => ask(connection(), String(key), () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
    },
  });
}

/** The sandbox's send path through `connection`: a blockhash read, a send, its status checks. */
export function transportThrough(base: Transport, connection: () => RpcTransport, standIn: () => StandIn): Transport {
  return {
    ...base,
    getLatestBlockhash: () => ask(connection(), "getLatestBlockhash", () => base.getLatestBlockhash()),
    ...(base.getSignatureStatus && {
      getSignatureStatus: (signature: string) => ask(connection(), "getSignatureStatuses", () => base.getSignatureStatus!(signature)),
    }),
    async sendAndConfirm(transaction, beforeSend) {
      const result = await ask(connection(), "sendTransaction", async () => {
        standIn().sent.push(getSignatureFromTransaction(transaction));
        return base.sendAndConfirm(transaction, beforeSend);
      });
      // The live transport polls the status at least once before it is confirmed.
      await ask(connection(), "getSignatureStatuses", async () => null).catch(() => null);
      return result;
    },
  };
}
