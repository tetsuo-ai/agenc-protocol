// AgenC's server and Solana's public connection in front of the same network, over the genuine connection code. AgenC's server can go
// away in each of the ways it can, and come back. The public one counts what one address asks for in 10 seconds, as it does.
import { createHash } from "node:crypto";
import { getBase58Decoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type RpcTransport } from "@solana/kit";
import { RpcLimit, rpcLimitFor, PUBLIC_STAND_IN, RPC_UNITS } from "../src/rpc-limit.js";
import type { PollPolicy } from "../src/poll-policy.js";
import type { ownProviderWorld } from "./own-provider.js";
import { Refusal } from "./from-the-past.js";
import { answered, sleep } from "./own-provider.js";

type World = Awaited<ReturnType<typeof ownProviderWorld>>;
type Request = Parameters<World["network"]>[0];
type Call = { at: number; method: string; wait: string | undefined; ok?: boolean; signature?: string; wire?: string };
const no = (statusCode: number, headers: Headers) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode, headers, message: "No" } as never);
const WAY_MS = 40, DAY_MS = 86_400_000;

/** What one address may ask the public connection in 10 seconds, by method and in all. */
export const PUBLIC_LIMITS: Readonly<Record<string, number>> = { getLatestBlockhash: 100, getMultipleAccounts: 50, getProgramAccounts: 10, getTokenAccountsByOwner: 10, getSignaturesForAddress: 10 };
const ONE_METHOD = 40, ALL_METHODS = 250;

/** The most calls in any `ms` long time. */
export function busiest(times: readonly number[], ms: number): number {
  const sorted = [...times].sort((a, b) => a - b);
  let most = 0;
  for (let first = 0, last = 0; last < sorted.length; last++) {
    while (sorted[last]! - sorted[first]! >= ms) first++;
    most = Math.max(most, last - first + 1);
  }
  return most;
}

export type Away = "no answer" | "silent" | "502" | "503" | "403" | "421" | "the day is used up" | "shut out";

/** The instructions of the marketplace in a transaction, by the program's own log. */
export function done(made: World, signature: string): string {
  const { meta } = made.network({ id: "1", method: "getTransaction", params: [signature] }) as { meta: { logMessages: string[] } };
  return meta.logMessages.flatMap(line => /^Program log: Instruction: (\w+)/.exec(line)?.[1] ?? []).join(" + ") || "a transfer";
}

const BLOCK_MS = 400, VALID_BLOCKS = 150, SLOT = 400_000_000;
/** The network with blockhashes that run out, as on mainnet: each one after 150 blocks, and a later one gives another signature. */
export function withBlocks(made: World): (request: Request, behind?: number) => unknown {
  const { svm } = made.world.sandbox.market, begun = Date.now(), valid = new Map<string, number>();
  svm.withBlockhashCheck(false);
  // The approver of the marketplace signs on a connection of its own.
  valid.set(svm.latestBlockhash(), Infinity);
  const height = () => 1_000 + Math.floor((Date.now() - begun) / BLOCK_MS);
  const newest = (at = height()) => {
    const blockhash = getBase58Decoder().decode(createHash("sha256").update(`${begun} ${at}`).digest());
    valid.set(blockhash, at + VALID_BLOCKS);
    return { context: {}, value: { blockhash, lastValidBlockHeight: at + VALID_BLOCKS } };
  };
  const known = (request: Request, at = height()) => {
    const until = valid.get(String(request.params[0])) ?? 0;
    return { context: {}, value: until === Infinity || (until >= at && until - VALID_BLOCKS <= at) };
  };
  /** Every block has its slot here, and every answer says from which one it is. */
  const inSlot = (answer: unknown, behind = 0) => answer && typeof answer === "object" && "context" in answer ? { ...answer, context: { slot: SLOT + height() - behind } } : answer;
  const now = (request: Request): unknown => {
    const answer = () => made.network(request) as { context: unknown; value?: unknown };
    switch (request.method) {
      case "getEpochInfo": return { ...answer(), blockHeight: height(), absoluteSlot: SLOT + height() };
      case "getLatestBlockhash": return newest();
      case "isBlockhashValid": return known(request);
      // The first transactions of every account are older than all of this.
      case "getBlock": return { blockHeight: 1_000 };
      case "sendTransaction": {
        const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(Buffer.from(String(request.params[0]), "base64")).messageBytes);
        if ((valid.get(message.lifetimeToken) ?? 0) < height()) throw new Error(`${request.method}: this blockhash has run out`);
        return answer();
      }
      default: return answer();
    }
  };
  const node = made.past.node(now, height, BLOCK_MS), late = (request: Request, behind: number) =>
    request.method === "getLatestBlockhash" ? newest(height() - behind) : request.method === "isBlockhashValid" ? known(request, height() - behind) : node(request, behind * BLOCK_MS);
  return (request, behind = 0) => {
    const slot = SLOT + height() - behind, least = Number((request.params[1] as { minContextSlot?: number | bigint } | undefined)?.minContextSlot ?? 0);
    if (least > slot) throw new Refusal({ code: -32016, message: "Minimum context slot has not been reached", data: { contextSlot: slot } });
    return inSlot(behind ? late(request, behind) : now(request), behind);
  };
}

/** Both servers, for `more` of a wallet that is opened. `agenc.away` says how AgenC's one is away. */
export function twoServers(made: World, options: { random?: () => number } = {}) {
  const network = withBlocks(made);
  const taken: { at: number; units: number }[] = [];
  const agenc = {
    calls: [] as Call[], refused: 0,
    away: undefined as Away | undefined,
    /** How long it shuts out whoever asks. */
    shutOutSecs: 3_600,
    /** It answers from so many slots ago. */
    behind: 0,
    /** Methods that it turns away once, as in a minute that is full. */
    turnsAwayOnce: new Set<string>(),
    /** What else the day has left for sends. */
    reserve: 10_000,
    /** Called when it has passed a transaction on, before it says so. */
    passedOn: undefined as (() => void) | undefined,
    /** Called with the number of each call as it leaves the wallet. */
    onCall: undefined as ((n: number) => void) | undefined,
    /** From the next answer on it is gone: that one is lost on its way. */
    lost: false,
    units: () => { const now = Date.now(); return taken.filter(row => row.at > now - 60_000).reduce((sum, row) => sum + row.units, 0); },
  };
  const free = { calls: [] as Call[], refused: 0, away: false, behind: 0, others: 0, refuses: new Set<string>() };
  const day = () => (Math.floor(Date.now() / DAY_MS) + 1) * DAY_MS;

  function takeAgenc(method: string, limit: RpcLimit): void {
    const now = Date.now();
    switch (agenc.away) {
      case "no answer": throw Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ECONNREFUSED") });
      case "502": case "503": case "403": case "421": throw no(Number(agenc.away), new Headers());
      case "shut out": throw no(429, new Headers({ "retry-after": String(agenc.shutOutSecs) }));
      case "the day is used up": throw no(429, new Headers({ "retry-after": String(Math.ceil((day() - now) / 1000)), date: new Date(now).toUTCString(),
        "x-agenc-rpc-daily-remaining": "0", "x-agenc-rpc-daily-reset": String(day() / 1000) }));
      default:
    }
    if (agenc.turnsAwayOnce.delete(method)) throw no(429, new Headers({ "retry-after": "3" }));
    const units = RPC_UNITS[method] ?? 1, left = 360 - agenc.units(), fits = units <= left;
    if (fits) taken.push({ at: now, units });
    else agenc.refused += 1;
    const headers = new Headers({ "x-ratelimit-remaining": String(fits ? left - units : left), "x-agenc-rpc-global-remaining": "1500", ...(!fits && { "retry-after": "15" }),
      date: new Date(now).toUTCString(), "x-agenc-rpc-daily-reset": String(day() / 1000), "x-agenc-rpc-reserve-remaining": String(agenc.reserve) });
    limit.observeLeft(headers);
    limit.observeReserve(headers);
    if (!fits) throw no(429, headers);
  }
  function takeFree(method: string, limit: RpcLimit): void {
    const now = Date.now(), recent = free.calls.filter(call => call.at > now - 10_000);
    const most = PUBLIC_LIMITS[method] ?? ONE_METHOD, mine = recent.filter(call => call.method === method).length + free.others, all = recent.length + free.others;
    const headers = new Headers({ "x-ratelimit-method-limit": String(most), "x-ratelimit-method-remaining": String(Math.max(0, most - mine)),
      "x-ratelimit-rps-limit": String(ALL_METHODS), "x-ratelimit-rps-remaining": String(Math.max(0, ALL_METHODS - all)) });
    if (free.away) throw Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ECONNREFUSED") });
    limit.observeLeft(headers, method);
    if (free.refuses.has(method)) throw no(403, headers);
    if (mine > most || all > ALL_METHODS) { free.refused += 1; throw no(429, headers); }
  }
  const told = (polls: { noteRefusal(ms: number | null, reset?: number): void; noteAnswer(at?: number): void }) =>
    ({ onRefusal: (ms: number | null, reset?: number) => polls.noteRefusal(ms, reset), onAnswer: (at: number) => polls.noteAnswer(at) });
  /** How each call waits for its turn, as the genuine limit is told. */
  const waits = (limit: RpcLimit) => {
    const run = limit.run.bind(limit), last: { wait: string | undefined } = { wait: undefined };
    limit.run = (call, how) => run(() => { last.wait = how?.wait; return call(); }, how);
    return last;
  };
  function more(polls: PollPolicy) {
    const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), now: () => Date.now(), sleep, ...told(polls) });
    const freeLimit = new RpcLimit({ ...PUBLIC_STAND_IN, now: () => Date.now(), sleep, ...told(polls.elsewhere) });
    const transport = (side: typeof agenc | typeof free, own: RpcLimit, take: (method: string, limit: RpcLimit) => void): RpcTransport => {
      const how = waits(own);
      return (async ({ payload }: Parameters<RpcTransport>[0]) => {
        const request = payload as Request, call: Call = { at: Date.now(), method: request.method, wait: how.wait };
        side.calls.push(call);
        if (side === agenc) agenc.onCall?.(agenc.calls.length);
        if (side === agenc && agenc.away === "silent") {
          // Nobody waits longer than a minute for a whole answer, as in rpc-transport.ts.
          await sleep(60_000);
          throw new Error("fetch failed: no whole answer in 60 seconds");
        }
        await sleep(WAY_MS);
        take(request.method, own);
        const answer = answered(asked => network(asked, side.behind), request);
        if (request.method === "sendTransaction" && "result" in answer) {
          Object.assign(call, { signature: String(answer.result), wire: String(request.params[0]) });
          if (side === agenc) agenc.passedOn?.();
        }
        if (side === agenc && agenc.lost) {
          Object.assign(agenc, { lost: false, away: "no answer" });
          throw new Error("socket hang up");
        }
        call.ok = true;
        await sleep(WAY_MS);
        return answer;
      }) as RpcTransport;
    };
    return { network: "mainnet" as const, rpcUrl: "https://marketplace.agenc.tech/api/rpc", limit, transport: transport(agenc, limit, takeAgenc),
      standIn: { limit: freeLimit, transport: transport(free, freeLimit, takeFree), ...(options.random && { random: options.random }) } };
  }
  return { agenc, free, more, height: () => (network({ id: "1", method: "getEpochInfo", params: [] }) as { blockHeight: number }).blockHeight };
}
export type TwoServers = ReturnType<typeof twoServers>;

/** Every method of the public connection stayed below a third of what one address may ask, and all of them together. */
export function overAThird({ free }: TwoServers): string[] {
  const over: string[] = [], methods = new Set(free.calls.map(call => call.method));
  for (const method of methods) {
    const most = busiest(free.calls.filter(call => call.method === method).map(call => call.at), 10_000), allowed = Math.max(1, Math.floor((PUBLIC_LIMITS[method] ?? ONE_METHOD) / 3));
    if (most > allowed) over.push(`${method} ${most} of ${allowed}`);
  }
  const all = busiest(free.calls.map(call => call.at), 10_000);
  if (all > Math.floor(ALL_METHODS / 3)) over.push(`all ${all}`);
  return over;
}
