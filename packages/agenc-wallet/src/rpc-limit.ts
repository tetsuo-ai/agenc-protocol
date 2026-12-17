// One limit for every Solana call the wallet makes on one connection.
//
// 0.1.20 (W1): on mainnet the marketplace's connection admits 2 calls a second
// with a burst of 30 and answers 429 above that. The 0.1.19 wallet sent its
// calls unpaced and asked every refused call again up to six times, while the
// layers above it asked again on their own next pass: refusals grew from 50 to
// 281 a minute while accepted calls stayed near 100 a minute.
//
// Now every call takes a turn from one token bucket (for AgenC's connection
// at most 1.5 calls a second, a burst of 8), and a refusal (429 or 503) starts a
// pause for the whole wallet before anything is asked again: 15 s, doubling on
// every refusal that follows without an answer between, up to 2 minutes. A
// refused call is never asked again here: the caller's own next pass is the one
// layer that asks again.
import { setTimeout as delay } from "node:timers/promises";
import { isSolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } from "@solana/kit";

export interface RpcLimitOptions {
  /** Calls a second over time. `Infinity`: no pace, only the pause after refusals. */
  ratePerSecond: number;
  /** Calls that may start at once after a quiet time. */
  burst: number;
  /** Share the IP with another starting wallet. Refill at most once a second during this time. */
  startupMs?: number;
  /** The first pause after a refusal. Default 15 s. */
  pauseMs?: number;
  /** The longest pause. Default 2 minutes. */
  maxPauseMs?: number;
  /**
   * A call that may give up arrives while a pause has longer than this to go:
   * it fails at once with {@link RpcBusyError}, unsent. Default 10 s. (Calls
   * only waiting their turn in the bucket always wait: the callers are few
   * and each waits for its own calls.)
   */
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Retry-After on a 429 or 503, plus the marketplace's daily reset (unix ms) when identified. */
  onRefusal?: (retryAfterMs: number | null, dailyResetAt?: number) => void;
  /** A call got an answer that is not a refusal. */
  /** `sentAt` is when the answered call was sent. */
  onAnswer?: (sentAt: number) => void;
}

/** The connection turned calls away and is having a pause; this call was not sent. */
export class RpcBusyError extends Error {
  override readonly name = "RpcBusyError";
  /** When the connection may be asked again (by the limit's clock). */
  readonly retryAt: number;
  constructor(retryAt: number) {
    super("The Solana connection turned calls away (429); nothing is asked until its pause is over.");
    this.retryAt = retryAt;
  }
}

/** The HTTP status and Retry-After of a refused call, when that is what happened. */
export function refusedStatus(error: unknown): { status: number; retryAfterMs: number | null } | null {
  if (!isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) return null;
  const context = error.context as { statusCode?: number; headers?: Headers };
  const seconds = Number(context.headers?.get?.("retry-after") ?? "");
  return {
    status: context.statusCode ?? 0,
    retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null,
  };
}

// Kit drops the HTTP body (including MARKETPLACE_RPC_DAILY_LIMIT_REACHED). Minute limits also carry
// the daily counters. Only the daily 429 asks for the seconds to reset, rounded up by the proxy.
function dailyReset(error: unknown, retryAfterMs: number | null, sentAt: number, now: number): number | undefined {
  if (!retryAfterMs || !isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) return;
  const headers = error.context.headers;
  const remaining = headers?.get?.("x-agenc-rpc-daily-remaining");
  const reset = Number(headers?.get?.("x-agenc-rpc-daily-reset")) * 1000;
  if (!remaining || !/^\d+$/.test(remaining) || !Number.isSafeInteger(reset) || reset <= now || reset % 86_400_000 !== 0) return;
  // A refusal can leave units over when a call costs more than one or a shared limit is full.
  const second = reset - retryAfterMs;
  const date = Date.parse(headers.get("date") ?? "");
  if (date === second) return reset;
  return second <= now && second + 1000 > sentAt ? reset : undefined;
}

/** True for an answer that means "too many calls, wait": 429 or 503. */
export function isRefusal(error: unknown): boolean {
  const refused = refusedStatus(error);
  return refused !== null && (refused.status === 429 || refused.status === 503);
}

export interface RpcLimitCounts {
  /** Calls handed to the connection. */
  sent: number;
  /** Of those, refused (429 or 503). */
  refused: number;
  /** Calls given up before sending (see {@link RpcBusyError}). */
  heldBack: number;
  /** Pauses started. */
  pauses: number;
}

/** Marketplace proxy method prices. Unlisted calls cost one unit. */
export const RPC_UNITS: Readonly<Record<string, number>> = {
  getProgramAccounts: 5, getParsedProgramAccounts: 5,
  getTokenAccountsByOwner: 3, getParsedTokenAccountsByOwner: 3, sendTransaction: 3, simulateTransaction: 3,
  getMultipleAccounts: 2, getSignaturesForAddress: 2, getTransaction: 2, getBlock: 2, getBlocks: 2,
};

/**
 * The calls handed to the connection since the last summary, by method, and the (at most 8) account addresses read
 * most often. Only method names, addresses and counts: no call contents.
 */
export class RpcCallLog {
  #byMethod = new Map<string, number>();
  /** Reads by address, for the summary's most-read list. Capped, so a long scan cannot grow it. */
  #byKey = new Map<string, { single: number; batched: number }>();
  note(method: string, keys?: unknown): void {
    this.#byMethod.set(method || "unknown", (this.#byMethod.get(method || "unknown") ?? 0) + 1);
    // Account reads: the address (getAccountInfo) or each address (getMultipleAccounts). Nothing else is kept.
    if (method !== "getAccountInfo" && method !== "getMultipleAccounts") return;
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      if (typeof key !== "string" || !ADDRESS.test(key)) continue;
      if (!this.#byKey.has(key) && this.#byKey.size >= KEY_LIMIT) continue;
      const counts = this.#byKey.get(key) ?? { single: 0, batched: 0 };
      if (method === "getAccountInfo") counts.single++;
      else counts.batched++;
      this.#byKey.set(key, counts);
    }
  }
  /** The summary line for the calls since the last one, and a fresh count. */
  take(minutes: number): string {
    let calls = 0;
    let units = 0;
    const parts = [...this.#byMethod].sort((a, b) => b[1] - a[1]).map(([method, count]) => {
      calls += count;
      units += count * (RPC_UNITS[method] ?? 1);
      return `${method} ${count}`;
    });
    // Only an address read more than once says anything: a burst that repeats.
    const top = [...this.#byKey].map(([key, { single, batched }]) => ({ key, single, batched, total: single + batched }))
      .filter(row => row.total > 1).sort((a, b) => b.total - a.total).slice(0, 8)
      .map(({ key, single, batched, total }) => `${key} ${total} (${single} single + ${batched} batched)`);
    this.#byMethod = new Map();
    this.#byKey = new Map();
    return `rpc in the last ${minutes} min: ${calls} calls (${parts.join(", ") || "none"}), units ${units}` +
      (top.length ? `, most read: ${top.join(", ")}` : "");
  }
}

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const KEY_LIMIT = 500;

export const DEFAULT_PAUSE_MS = 15_000;
export const DEFAULT_MAX_PAUSE_MS = 120_000;
export const DEFAULT_MAX_WAIT_MS = 10_000;
// Keep room to Submit or Release a held job plus a payment. This local
// threshold for optional work is independent of the daily read allowance.
export const RESERVE_FLOOR = 60;
const DAY_MS = 86_400_000;

export class RpcLimit {
  readonly #interval: number;
  readonly #startupMs: number;
  #startupUntil?: number;
  readonly #tolerance: number;
  readonly #pauseMs: number;
  readonly #maxPauseMs: number;
  readonly #maxWaitMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #onRefusal: RpcLimitOptions["onRefusal"];
  readonly #onAnswer: ((sentAt: number) => void) | undefined;
  /** Theoretical arrival time of the next call (GCRA): the bucket, as one number. */
  #tat = Number.NEGATIVE_INFINITY;
  // Timers can all wake together after sleep. Also pace actual departures.
  #departures = Number.NEGATIVE_INFINITY;
  #pausedUntil = Number.NEGATIVE_INFINITY;
  #reserve: { remaining: number; resetAt: number; second: number } | undefined;
  /** Calls sent when the current pause began: a refusal of one of them does not lengthen it. */
  #sentBeforePause = 0;
  /** The next pause's length; back to the first after any answer. */
  #nextPauseMs: number;
  readonly counts: RpcLimitCounts = { sent: 0, refused: 0, heldBack: 0, pauses: 0 };
  /** Calls handed to the connection, by method, for the wallet's periodic summary. */
  readonly calls = new RpcCallLog();

  constructor(options: RpcLimitOptions) {
    this.#interval = Number.isFinite(options.ratePerSecond) && options.ratePerSecond > 0 ? 1000 / options.ratePerSecond : 0;
    this.#tolerance = this.#interval * Math.max(0, Math.floor(options.burst) - 1);
    this.#pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
    this.#maxPauseMs = Math.max(this.#pauseMs, options.maxPauseMs ?? DEFAULT_MAX_PAUSE_MS);
    this.#maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.#now = options.now ?? Date.now;
    this.#startupMs = options.startupMs ?? 0;
    this.#sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, signal === undefined ? {} : { signal }));
    this.#nextPauseMs = this.#pauseMs;
    this.#onRefusal = options.onRefusal;
    this.#onAnswer = options.onAnswer;
  }

  /** Until when everything waits after a refusal; in the past when not paused. */
  get pausedUntil(): number {
    return this.#pausedUntil;
  }

  get paused(): boolean {
    return this.#now() < this.#pausedUntil;
  }

  /** Only the included connection reports a reserve. Never infer it from read units. */
  observeReserve(headers: Headers): void {
    const raw = headers.get("x-agenc-rpc-reserve-remaining");
    if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) return;
    const now = this.#now();
    const date = Date.parse(headers.get("date") ?? "");
    const resetAt = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
    // Ignore answers from another UTC day.
    const reset = headers.get("x-agenc-rpc-daily-reset");
    if ((reset && Number(reset) * 1000 !== resetAt) || date < resetAt - DAY_MS || date >= resetAt) return;
    // Only a later Date second can show a top-up. A racing or undated
    // answer can lower the balance, but must never move the clock back.
    const second = Math.floor(date / 1000);
    if (this.#reserve?.resetAt === resetAt && (Number.isNaN(second) || second <= this.#reserve.second)) {
      this.#reserve.remaining = Math.min(Number(raw), this.#reserve.remaining);
      return;
    }
    this.#reserve = { remaining: Number(raw), resetAt, second: Number.isNaN(second) ? Math.floor(now / 1000) : second };
  }

  get reserveRemaining(): number | undefined {
    const now = this.#now();
    if (this.#reserve && (now >= this.#reserve.resetAt || now < this.#reserve.resetAt - DAY_MS)) this.#reserve = undefined;
    return this.#reserve?.remaining;
  }

  get savingReserve(): boolean {
    return (this.reserveRemaining ?? Infinity) <= RESERVE_FLOOR;
  }

  /** One or two units still buy a status check, but cannot pay for a send. */
  get sendPause(): { resetAt: number; message: string } | undefined {
    if ((this.reserveRemaining ?? Infinity) >= RPC_UNITS.sendTransaction!) return;
    const { resetAt } = this.#reserve!;
    const local = new Date(resetAt).toLocaleString(undefined, {
      month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
    });
    return { resetAt, message: `Today's send limit was reached. Payments and sends are paused until ${local} (00:00 UTC). Wait or use your own RPC in Settings > Market.` };
  }

  /**
   * Wait for a turn, then run `call` once. `wait: "always"` is for calls that
   * must not give up because of the limit (a send and its confirmation);
   * any other call fails at once with {@link RpcBusyError} while a pause has
   * longer than the longest wait to go. `wait: "idle"` is for calls that may
   * simply be skipped (another copy of a send already out, 0.1.24): one runs
   * only on a turn free right now, never waits behind other calls or a
   * pause, and a refusal of it starts no pause. Polls also take only a free
   * turn, but still respect refusals and start a pause.
   */
  async run<T>(call: () => Promise<T>, options: { signal?: AbortSignal; wait?: "always" | "bounded" | "idle" | "poll" } = {}): Promise<T> {
    const idle = options.wait === "idle";
    if (idle || options.wait === "poll") this.#idleTurn();
    else await this.#turn(options.signal, options.wait === "always");
    const sequence = ++this.counts.sent;
    const sentAt = this.#now();
    try {
      const value = await call();
      if (sequence > this.#sentBeforePause) this.#nextPauseMs = this.#pauseMs;
      this.#onAnswer?.(sentAt);
      return value;
    } catch (error) {
      const refused = refusedStatus(error);
      if (refused !== null && (refused.status === 429 || refused.status === 503)) {
        this.counts.refused += 1;
        if (!idle) this.#refused(sequence, refused.retryAfterMs);
        this.#onRefusal?.(refused.retryAfterMs, refused.status === 429
          ? dailyReset(error, refused.retryAfterMs, sentAt, this.#now()) : undefined);
      } else if (refused !== null && refused.status < 500) {
        // A plain no is an answer: the connection is taking calls again.
        if (sequence > this.#sentBeforePause) this.#nextPauseMs = this.#pauseMs;
        this.#onAnswer?.(sentAt);
      }
      throw error;
    }
  }

  #refused(sequence: number, retryAfterMs: number | null): void {
    const now = this.#now();
    // Sent before the current pause began: the same refusal, already counted.
    if (sequence <= this.#sentBeforePause && now < this.#pausedUntil) return;
    const pause = Math.min(this.#maxPauseMs, Math.max(this.#nextPauseMs, retryAfterMs ?? 0));
    this.#nextPauseMs = Math.min(this.#maxPauseMs, this.#nextPauseMs * 2);
    this.#sentBeforePause = this.counts.sent;
    this.#pausedUntil = now + pause;
    this.counts.pauses += 1;
    // The connection's own bucket is empty now: start again at the steady pace, not a burst.
    this.#tat = this.#pausedUntil + this.#tolerance;
    this.#departures = this.#tat;
  }

  // Keep the same time allowance for a burst. At the slower startup pace
  // this admits five simultaneous starts per install, eight thereafter.
  #spacing(at: number) {
    if (!this.#startupMs) return this.#interval;
    this.#startupUntil ??= at + this.#startupMs;
    return at < this.#startupUntil ? Math.max(this.#interval, 1000) : this.#interval;
  }

  /** Take a turn only if one is free right now; otherwise give up at once, unsent, and reserve nothing. */
  #idleTurn(): void {
    const now = this.#now();
    const start = Math.max(now, this.#tat - this.#tolerance, this.#pausedUntil);
    if (start > now) {
      this.counts.heldBack += 1;
      throw new RpcBusyError(start);
    }
    this.#tat = Math.max(this.#tat, start) + this.#spacing(start);
    this.#departures = Math.max(this.#departures, now) + this.#spacing(now);
  }

  /** Reserve the next turn (first come, first served) and wait for it. */
  async #turn(signal: AbortSignal | undefined, always: boolean): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const now = this.#now();
      const start = Math.max(now, this.#tat - this.#tolerance, this.#pausedUntil);
      if (!always && this.#pausedUntil - now > this.#maxWaitMs) {
        this.counts.heldBack += 1;
        throw new RpcBusyError(this.#pausedUntil);
      }
      this.#tat = Math.max(this.#tat, start) + this.#spacing(start);
      if (start > now) await this.#sleep(start - now, signal);
      // A pause may have begun while this call waited: wait it out with a new turn.
      const after = this.#now();
      if (after < this.#pausedUntil) continue;
      // Timers round down fractional milliseconds. A later wake-up that
      // exhausted the burst needs a new turn, even with an old reservation.
      if (after + 1 < this.#departures - this.#tolerance) continue;
      this.#departures = Math.max(this.#departures, after) + this.#spacing(after);
      this.#tat = Math.max(this.#tat, this.#departures);
      return;
    }
  }
}

/** The pace for a connection: AgenC's, a free public one, or the person's own. */
export function rpcLimitFor(host: string, minRequestGapMs?: number): RpcLimitOptions {
  if (minRequestGapMs !== undefined) {
    return minRequestGapMs > 0 ? { ratePerSecond: 1000 / minRequestGapMs, burst: 1 } : { ratePerSecond: Infinity, burst: 1 };
  }
  if (AGENC_RPC_HOSTS.has(host)) return { ratePerSecond: 1.5, burst: 8, startupMs: 60_000 };
  // 40 calls of one kind per 10 s per address: one call every 280 ms keeps under it.
  if (PUBLIC_RPC_HOSTS.has(host)) return { ratePerSecond: 1000 / 280, burst: 1 };
  // Two immediately, then another every 125 ms. Leave room on a 10/s plan.
  return { ratePerSecond: 8, burst: 2 };
}

/** The marketplace's connection: 2 calls a second, a burst of 30, then 429. */
export const AGENC_RPC_HOSTS = new Set(["marketplace.agenc.tech"]);

/** The free public endpoints. They answer anyone, and turn away anyone who asks too fast. */
export const PUBLIC_RPC_HOSTS = new Set([
  "api.mainnet-beta.solana.com",
  "api.devnet.solana.com",
  "api.testnet.solana.com",
]);
