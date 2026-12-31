// Every call takes a turn from the same bucket. On AgenC's connection what
// the server says is left of its minute sets the pace (server-minute.ts).
// A 429 or 503 pauses background work for 15 seconds by default. Repeated
// refusals double the pause up to two minutes. An approved send can use
// its own bounded wait during the pause. Each retry still takes a turn.
// On a person's own provider the wallet's own calls wait while somebody waits
// for a price or a payment, and once the provider answers that person a few
// times in a pause, the pause is over.
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { isSolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } from "@solana/kit";
import { PublicShare } from "./public-share.js";
import { ServerMinute } from "./server-minute.js";

// Scheduling only. This confers no approval, spending authority or retry.
// Timers left behind by a completed step lose its priority.
const pickup = new AsyncLocalStorage<{ active: boolean }>();
export async function withClaimPriority<T>(work: () => Promise<T>): Promise<T> {
  const turn = { active: true };
  try { return await pickup.run(turn, work); }
  finally { turn.active = false; }
}

/** Execution and delivery use the ordinary queue, even inside a pickup. */
export function endClaimPriority(): void {
  const turn = pickup.getStore();
  if (turn) turn.active = false;
}

export interface RpcLimitOptions {
  /** Calls a second over time. `Infinity`: no pace, only the pause after refusals. */
  ratePerSecond: number;
  /** Calls that may start at once after a quiet time. */
  burst: number;
  /** Half as many calls after a refusal, a third at least. A sixth of all comes back with each quiet minute. */
  adaptive?: boolean;
  /** AgenC's server counts a minute and says what is left ({@link RpcLimit.observeLeft}). The wallet's own checks stay at 1.5 calls a second. */
  counted?: boolean;
  /** Solana's public connection beside others behind the same address: a third of what it counts ({@link PublicShare}). */
  shared?: boolean;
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
  /** The wallet's log of its calls, when another connection of the same wallet has one. */
  calls?: RpcCallLog;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Retry-After on a 429 or 503, plus the marketplace's daily reset (unix ms) when identified. */
  onRefusal?: (retryAfterMs: number | null, dailyResetAt?: number) => void;
  /** A call got an answer that is not a refusal. */
  /** `sentAt` is when the answered call was sent. */
  onAnswer?: (sentAt: number) => void;
}

/** This call was not sent: the connection turned calls away and is having a pause, or the wallet's own calls held every turn. */
export class RpcBusyError extends Error {
  override readonly name = "RpcBusyError";
  /** When the connection may be asked again (by the limit's clock). */
  readonly retryAt: number;
  constructor(retryAt: number, refused = true) {
    super(refused ? "The Solana connection is busy (429). Background checks are paused."
      : "The wallet's other calls held the Solana connection. This background check was left out.");
    this.retryAt = retryAt;
  }
}

/** Retry-After takes precedence. A reset can be a Unix timestamp or seconds from now. */
export function retryDelay(headers: Headers | undefined, now: number): number | null {
  const retry = headers?.get?.("retry-after");
  if (retry) {
    const seconds = Number(retry);
    if (Number.isFinite(seconds)) {
      if (seconds > 0) return seconds * 1000;
    } else {
      const date = Date.parse(retry);
      if (date > now) return date - now;
    }
  }
  const reset = Number(headers?.get?.("x-ratelimit-reset") ?? headers?.get?.("ratelimit-reset"));
  if (!Number.isSafeInteger(reset) || reset <= 0) return null;
  const ms = reset >= 1e12 ? reset : reset * 1000;
  if (reset < 1e9) return ms;
  return ms > now ? ms - now : null;
}

/** The HTTP status and requested wait, when the connection refused a call. */
export function refusedStatus(error: unknown, now = Date.now()): { status: number; retryAfterMs: number | null } | null {
  if (!isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) return null;
  const context = error.context as { statusCode?: number; headers?: Headers };
  return {
    status: context.statusCode ?? 0,
    retryAfterMs: retryDelay(context.headers, now),
  };
}

// Kit drops the HTTP body (including MARKETPLACE_RPC_DAILY_LIMIT_REACHED). Minute limits also carry
// the daily counters. Only the daily 429 asks for the seconds to reset, rounded up by the proxy.
export function dailyReset(error: unknown, retryAfterMs: number | null, sentAt: number, now: number): number | undefined {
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
/** How long a background check waits for a free turn behind the wallet's own calls. */
export const POLL_PATIENCE_MS = 5_000;
/** On the public connection some methods have a turn every few seconds only. */
const PUBLIC_PATIENCE_MS = 15_000;
// Keep room to Submit or Release a held job plus a payment. This local
// threshold for optional work is independent of the daily read allowance.
export const RESERVE_FLOOR = 60;
const DAY_MS = 86_400_000;
/** The wallet's own checks on a counted connection: one each 667 ms, 8 at once. */
const CHECK_MS = 1000 / 1.5;
const CHECKS_AT_ONCE = 8;
/** A call that stands in line on a counted connection looks again this often: an answer may have said more. */
const LOOK_AGAIN_MS = 100;
/** The order of that line: what somebody said yes to, an order that an agent takes by itself, what was asked for, and what is only shown. */
const YES = 0, TAKE = 1, ASKED = 2, SHOWN = 3;
/** What is only shown leaves so many quick calls to the others: a price and the hire after it. */
const CALLS_FOR_OTHERS = 40;
/** Each of them has a turn after this time, so that a window does not stand still behind a long list. */
const STANDSTILL_MS = 5_000;
/**
 * A person's own provider: so long after the last call that somebody waited for, the wallet's own calls go on. The next one of
 * the same step follows its answer, or two seconds after the last look at a payment.
 */
const STEP_GOES_ON_MS = 2_500;
/** Longer than this they do not wait: a payment can take a minute to be confirmed, and a job in hand has an end. */
const STEP_AT_MOST_MS = 15_000;
/** So many answers in a row, and the provider takes calls again: no pause any more, and the full pace for who waits. */
const TAKES_CALLS_AGAIN = 3;
/** Another program can use the same key. A long step keeps to half of the full pace over time, with so many calls ahead of it. */
const CALLS_AHEAD = 8;

/** A moment in this computer's own time, with its time zone. */
const localMoment = (at: number): string => new Date(at).toLocaleString(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});

/** One call in the line. */
interface Waiting { rank: number; since: number; method: string | undefined; call: () => void }

export class RpcLimit {
  #interval: number;
  readonly #adaptiveMax: number;
  #rate: number;
  #recoverAt = Infinity;
  #sentBeforeSlowdown = 0;
  /** What the server counts of the calls, where it says so. */
  readonly #minute: ServerMinute | PublicShare | undefined;
  /** Everybody who waits there, in the order they go, and when somebody of each rank went last. */
  readonly #line: Waiting[] = [];
  readonly #went = [YES, TAKE, ASKED, SHOWN].map(() => Number.NEGATIVE_INFINITY);
  #underWay = 0;
  #checks = Number.NEGATIVE_INFINITY;
  // All calls on the included connection count, even an idle poll or an extra copy.
  readonly #second: number[] = [];
  #secondFree(now: number): number {
    if (!(this.#minute instanceof ServerMinute)) return now;
    while (this.#second.length && this.#second[0]! <= now - 1000) this.#second.shift();
    return this.#second.length < 25 ? now : this.#second[0]! + 1000;
  }
  #tolerance: number;
  readonly #extraTurns: number;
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
  /** A person's own provider: when a call that somebody waits for was asked or answered last, and since when there are any. */
  #waitedFor = Number.NEGATIVE_INFINITY;
  #waitedSince = Number.NEGATIVE_INFINITY;
  /** Its answers since the last refusal. */
  #answers = TAKES_CALLS_AGAIN;
  /** Its pace for what somebody waits for, and the clock of that pace. The other clocks go on with every call, so the rest pays for it. */
  #quick: number;
  #quickTat = Number.NEGATIVE_INFINITY;
  #longTat = Number.NEGATIVE_INFINITY;
  #reserve: { remaining: number; resetAt: number; second: number } | undefined;
  /** Calls sent when the current pause began: a refusal of one of them does not lengthen it. */
  #sentBeforePause = 0;
  // Even a concurrent refusal can name a wait longer than the ordinary pause cap.
  #claimHeldUntil = 0;
  /** The next pause's length; back to the first after any answer. */
  #nextPauseMs: number;
  readonly counts: RpcLimitCounts = { sent: 0, refused: 0, heldBack: 0, pauses: 0 };
  /** Calls handed to the connection, by method, for the wallet's periodic summary. */
  readonly calls: RpcCallLog;

  constructor(options: RpcLimitOptions) {
    this.#interval = Number.isFinite(options.ratePerSecond) && options.ratePerSecond > 0 ? 1000 / options.ratePerSecond : 0;
    this.#rate = options.ratePerSecond;
    this.#adaptiveMax = options.adaptive && this.#interval ? this.#rate : 0;
    this.#quick = this.#rate;
    this.#minute = options.counted ? new ServerMinute() : options.shared ? new PublicShare() : undefined;
    this.#extraTurns = Math.max(0, Math.floor(options.burst) - 1);
    this.#tolerance = this.#interval * this.#extraTurns;
    this.#pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
    this.#maxPauseMs = Math.max(this.#pauseMs, options.maxPauseMs ?? DEFAULT_MAX_PAUSE_MS);
    this.#maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, signal === undefined ? {} : { signal }));
    this.#nextPauseMs = this.#pauseMs;
    this.calls = options.calls ?? new RpcCallLog();
    this.#onRefusal = options.onRefusal;
    this.#onAnswer = options.onAnswer;
  }

  /** Use the same clock for turns and a send's backoff. */
  now(): number { return this.#now(); }
  sleep(ms: number, signal?: AbortSignal): Promise<void> { return this.#sleep(ms, signal); }

  /** The connection is the person's own provider: not AgenC's, and not a free public one. */
  get personal(): boolean {
    return this.#adaptiveMax > 0 && this.#minute === undefined;
  }

  /** Until when background work waits after a refusal. */
  get pausedUntil(): number {
    return this.#pausedUntil;
  }

  get paused(): boolean {
    return this.#now() < this.#pausedUntil;
  }

  /** AgenC's server says what is left of its minute: for this computer and its address, and for everybody together. The public one says it for the method, too. */
  observeLeft(headers: Headers, method = ""): void {
    if (this.#minute instanceof PublicShare) return this.#minute.heard(headers, method, this.#now());
    const left = Math.min(Number(headers.get("x-ratelimit-remaining") ?? NaN), Number(headers.get("x-agenc-rpc-global-remaining") ?? Infinity));
    // The call that is being answered is in the server's count.
    if (left >= 0) this.#minute?.heard(left, Math.max(0, this.#underWay - 1), this.#now());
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

  /** Why optional sends wait, and until when, while {@link savingReserve}: the words for a service held off offer. */
  get savingNotice(): { resetAt: number; message: string } | undefined {
    if (!this.savingReserve) return;
    const { resetAt } = this.#reserve!;
    return { resetAt, message: `Off offer until ${localMoment(resetAt)} (00:00 UTC). Today's send limit is almost used up, and the rest is kept for jobs and payments. Wait or use your own RPC in Settings > Market.` };
  }

  /** One or two units still buy a status check, but cannot pay for a send. */
  get sendPause(): { resetAt: number; message: string } | undefined {
    if ((this.reserveRemaining ?? Infinity) >= RPC_UNITS.sendTransaction!) return;
    const { resetAt } = this.#reserve!;
    return { resetAt, message: `Today's send limit was reached. Payments and sends are paused until ${localMoment(resetAt)} (00:00 UTC). Wait or use your own RPC in Settings > Market.` };
  }

  /**
   * Wait for a turn, then run `call` once. `wait: "always"` is for calls that
   * must not give up because of the limit. An approved call can take a
   * paced turn during a pause. A bounded call fails at once with {@link RpcBusyError} while a pause has
   * longer than the longest wait to go. `wait: "idle"` is for calls that may
   * simply be skipped (another copy of a send already out, 0.1.24): one runs
   * only on a turn free right now, never waits behind other calls or a
   * pause, and a refusal of it starts no pause. Polls also take only a free
   * turn, but look again for a few seconds until one is free ({@link POLL_PATIENCE_MS}),
   * and still respect refusals and start a pause. On AgenC's connection everybody else stands in one line:
   * a yes before what was asked for, and that before `wait: "display"`. On a person's own provider, too: a yes, then what a
   * person asked for (`wait: "asked"`, elsewhere the same as "bounded") and "always", then the rest, which waits as long as
   * somebody does. `ofStep`: a poll that somebody waits for himself, inside such a step. It does not wait for the step.
   * `urgent`: whether somebody waits now. Then "always" does not wait for the end of a pause there. `method`: for a server that
   * counts each method by itself.
   */
  async run<T>(call: () => Promise<T>, options: {
    signal?: AbortSignal; wait?: "always" | "bounded" | "idle" | "poll" | "display" | "approved" | "asked"; remaining?: () => number;
    ofStep?: boolean; urgent?: () => boolean; method?: string;
  } = {}): Promise<T> {
    if (this.#adaptiveMax) this.#recover(this.#now());
    const waitedFor = this.personal && (options.wait === "approved" || options.wait === "asked");
    if (waitedFor) {
      const now = this.#now();
      if (now >= this.#waitedFor + STEP_GOES_ON_MS) this.#waitedSince = now;
      this.#waitedFor = now;
    }
    if (options.wait === "idle") this.#idleTurn(options.method);
    else if (options.wait === "poll") await this.#pollTurn(options.signal, false, options.ofStep, options.method);
    // On a personal connection, queued display reads must not reserve a payment's next turn.
    else if (options.wait === "display" && this.personal) await this.#pollTurn(options.signal, true, options.ofStep);
    else if (this.#minute || this.personal) await this.#standInLine(options);
    else await this.#turn(options.signal, options.wait === "display" || options.wait === "asked" ? "bounded" : options.wait, options.remaining);
    const sequence = ++this.counts.sent;
    const sentAt = this.#now();
    this.#underWay += 1;
    try {
      const value = await call();
      if (sequence > this.#sentBeforePause) this.#nextPauseMs = this.#pauseMs;
      if (this.personal && sequence > this.#sentBeforeSlowdown && ++this.#answers >= TAKES_CALLS_AGAIN && this.paused) {
        this.#pausedUntil = this.#now();
        this.#tat = this.#departures;
      }
      if (!this.paused) this.#onAnswer?.(sentAt);
      return value;
    } catch (error) {
      const refused = refusedStatus(error, this.#now());
      if (refused !== null && (refused.status === 429 || refused.status === 503)) {
        this.counts.refused += 1;
        const now = this.#now();
        const reset = refused.status === 429 ? dailyReset(error, refused.retryAfterMs, sentAt, now) : undefined;
        if (this.#adaptiveMax && reset === undefined) {
          this.#recover(now);
          // Several calls already in flight can meet the same full bucket.
          if (sequence > this.#sentBeforeSlowdown) {
            if (waitedFor) this.#quick = Math.max(this.#adaptiveMax / 3, this.#quick / 2);
            this.#setRate(Math.max(this.#adaptiveMax / 3, this.#rate / 2));
            this.#sentBeforeSlowdown = this.counts.sent;
          }
          this.#answers = 0;
          // What a person's calls took ahead of the slower pace is for the others to wait out, not for the next try.
          if (this.personal) this.#departures = Math.min(this.#departures, now + this.#tolerance + this.#interval);
          this.#recoverAt = now + 60_000;
        }
        if (options.wait !== "idle" && !((options.wait === "approved" || waitedFor || (options.wait === "always" && options.urgent?.())) && this.paused)) this.#refused(sequence, refused.retryAfterMs);
        if (refused.retryAfterMs !== null) this.#claimHeldUntil = Math.max(this.#claimHeldUntil, now + refused.retryAfterMs);
        this.#onRefusal?.(refused.retryAfterMs, reset);
      } else if (refused !== null && refused.status < 500) {
        // A plain no is an answer: the connection is taking calls again.
        if (sequence > this.#sentBeforePause) this.#nextPauseMs = this.#pauseMs;
        this.#onAnswer?.(sentAt);
      }
      throw error;
    } finally {
      this.#underWay -= 1;
      if (this.#minute instanceof PublicShare) this.#minute.over();
      if (waitedFor) this.#waitedFor = this.#now();
    }
  }

  #setRate(rate: number): void {
    this.#rate = rate;
    this.#interval = 1000 / rate;
    // Keep the next reserved turn in place as the burst allowance changes.
    const tolerance = this.#interval * this.#extraTurns;
    this.#tat += tolerance - this.#tolerance;
    this.#departures += tolerance - this.#tolerance;
    this.#tolerance = tolerance;
  }

  #recover(now: number): void {
    if (now < this.#recoverAt) return;
    this.#quick = this.#adaptiveMax;
    const steps = 1 + Math.floor((now - this.#recoverAt) / 60_000);
    this.#setRate(Math.min(this.#adaptiveMax, this.#rate + steps * this.#adaptiveMax / 6));
    this.#recoverAt = this.#rate === this.#adaptiveMax ? Infinity : this.#recoverAt + steps * 60_000;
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
    this.#departures = Math.max(this.#departures, now + this.#tolerance);
  }

  /** When the server has room for one more call. `spare`: so many quick ones stay for others who wait. */
  #roomAt(now: number, method: string | undefined, spare = 0): number {
    return this.#minute?.next(now, spare, method, this.#rate / this.#adaptiveMax) ?? now;
  }

  /** Who in the line can go as far as the server is concerned. Where it counts each method by itself, one that waits for its own holds up nobody else. */
  #ready(now: number): Waiting[] {
    if (!(this.#minute instanceof PublicShare)) return this.#line;
    const room = new Map<string, boolean>();
    return this.#line.filter(({ method = "", rank }) => {
      const key = `${rank === SHOWN} ${method}`;
      if (!room.has(key)) room.set(key, this.#roomAt(now, method, rank === SHOWN ? CALLS_FOR_OTHERS : 0) <= now);
      return room.get(key);
    });
  }

  /** When a call that reserves nothing finds a free turn. */
  #freeAt(now: number, method?: string): number {
    const room = this.#ready(now).length > 0 ? now + LOOK_AGAIN_MS : this.#roomAt(now, method, this.#minute instanceof PublicShare ? CALLS_FOR_OTHERS : 0);
    const until = pickup.getStore()?.active ? Math.max(this.#pausedUntil, this.#claimHeldUntil) : this.#pausedUntil;
    return Math.max(this.#secondFree(now), this.#tat - this.#tolerance, until, room);
  }

  /** Until when the wallet's own calls let a person's step go on, on their own provider. */
  get #stepUntil(): number {
    return Math.min(this.#waitedFor + STEP_GOES_ON_MS, this.#waitedSince + STEP_AT_MOST_MS);
  }

  /** Who goes next. In a pause that is always who is first. Between two calls of a person's step it is nobody. */
  #first(now: number) {
    const line = this.#ready(now);
    // Signed approvals cannot wait behind reads while their blockhash ages.
    const send = line.find(row => row.rank <= TAKE && row.method === "sendTransaction");
    if (send) return send;
    const first = line.find(({ rank, since }) => now >= this.#pausedUntil && now - Math.max(since, this.#went[rank]!) >= STANDSTILL_MS) ?? line[0] ?? this.#line[0];
    return first === this.#line[0] && first?.rank === SHOWN && now < this.#stepUntil && now - Math.max(first.since, this.#went[SHOWN]!) < STANDSTILL_MS ? undefined : first;
  }

  /**
   * A turn on a counted connection or a person's own: behind everybody of the same rank and before the next one, as soon as the
   * pace and the server's minute allow it.
   */
  async #standInLine({ signal, wait, remaining, urgent, method }: NonNullable<Parameters<RpcLimit["run"]>[1]>): Promise<void> {
    const minute = this.#minute, waitedFor = !minute && (wait === "approved" || wait === "asked");
    const claim = pickup.getStore()?.active === true;
    const rank = wait === "approved" ? YES : claim ? TAKE : (minute ? wait === "display" : wait !== "asked" && wait !== "always") ? SHOWN : ASKED;
    const me: Waiting = { rank, since: this.#now(), method, call: () => {} };
    const next = this.#line.findIndex(other => other.rank > rank);
    this.#line.splice(next < 0 ? this.#line.length : next, 0, me);
    try {
      for (;;) {
        signal?.throwIfAborted();
        const now = this.#now(), left = remaining?.() ?? Infinity;
        // A take waits as long as the server itself named. A pause of ours holds only what the agent does alone:
        // what a person said yes to goes on at the pace of the pause, as every approved step does.
        const held = claim ? this.#claimHeldUntil : Number.NEGATIVE_INFINITY;
        const until = Math.max(this.#pausedUntil, held);
        const paused = now < until;
        const through = now >= held && (wait === "approved" || waitedFor || (!minute && wait === "always" && urgent?.() === true));
        const tooLong = claim ? until - now > this.#maxPauseMs : wait !== "always" && until - now > this.#maxWaitMs;
        if (left <= 0 || (paused && !through && tooLong)) {
          this.counts.heldBack += 1;
          throw new RpcBusyError(until);
        }
        const spare = rank === SHOWN && this.#line[0] === me ? CALLS_FOR_OTHERS : 0;
        // An approved signing look on a personal provider may start four
        // calls together. Every one counts against both rolling clocks.
        // Leave the reduced pace after a refusal and all other bursts alone.
        const ahead = rank === YES && !paused && this.#quick === this.#adaptiveMax
          ? Math.max(this.#extraTurns, 3) : this.#extraTurns;
        const turn = this.#first(now) !== me ? Infinity : paused && !through ? until
          : claim && minute instanceof ServerMinute && this.#rate === this.#adaptiveMax ? minute.forClaim(now)
          : waitedFor && this.#answers >= TAKES_CALLS_AGAIN ? Math.max(this.#quickTat - ahead * 1000 / this.#quick, this.#longTat - (CALLS_AHEAD - 1) * 2000 / this.#adaptiveMax)
          : Math.max((paused ? this.#departures : this.#tat) - this.#tolerance, this.#roomAt(now, method, spare));
        const at = Math.max(turn, this.#secondFree(now));
        if (at <= now) {
          this.#went[rank] = now;
          if (paused) {
            // There is no burst during a pause. Others pay for this turn at the same pace, also across the end of it.
            minute?.sent(now, method ?? "");
            this.#noteQuick(now);
            this.#departures = Math.max(this.#departures, now + this.#tolerance) + this.#interval;
            this.#tat = Math.max(this.#tat, this.#departures);
          } else this.#takeFree(now, method);
          return;
        }
        const called = new Promise<void>(resolve => { me.call = resolve; });
        await Promise.race([called, this.#sleep(Math.min(at - now, LOOK_AGAIN_MS, left), signal)]);
      }
    } finally {
      this.#line.splice(this.#line.indexOf(me), 1);
      this.#first(this.#now())?.call();
    }
  }

  /** Take a turn only if one is free right now; otherwise give up at once, unsent, and reserve nothing. */
  #idleTurn(method?: string): void {
    const now = this.#now();
    const start = this.#freeAt(now, method);
    if (start > now) {
      this.counts.heldBack += 1;
      throw new RpcBusyError(start, now < this.#pausedUntil);
    }
    this.#takeFree(now, method);
  }

  /**
   * A background check's turn. Every wallet start has a few calls of its own under way, and a check that gave up
   * because of them left every job unread until the next wake. So it looks again whenever a turn should come free.
   * It reserves nothing while it waits. A display can wait out a short pause. A poll stops at once.
   */
  async #pollTurn(signal: AbortSignal | undefined, display = false, ofStep = false, method?: string): Promise<void> {
    const until = this.#now() + (display ? this.#maxWaitMs : this.#minute instanceof PublicShare ? PUBLIC_PATIENCE_MS : POLL_PATIENCE_MS);
    for (;;) {
      signal?.throwIfAborted();
      const now = this.#now();
      const refused = now < this.#pausedUntil;
      const start = Math.max(this.#freeAt(now, method), this.#checks - (CHECKS_AT_ONCE - 1) * CHECK_MS, ofStep ? now : this.#stepUntil);
      if ((!display && refused) || start > until) {
        this.counts.heldBack += 1;
        throw new RpcBusyError(start, refused);
      }
      if (start <= now) {
        if (this.#minute) this.#checks = Math.max(this.#checks, now) + CHECK_MS;
        this.#takeFree(now, method);
        return;
      }
      await this.#sleep(start - now, signal);
    }
  }

  /** Every call counts for the pace of what somebody waits for. */
  #noteQuick(now: number): void {
    if (this.#minute instanceof ServerMinute) this.#second.push(now);
    this.#quickTat = Math.max(this.#quickTat, now) + 1000 / this.#quick;
    this.#longTat = Math.max(this.#longTat, now) + 2000 / this.#adaptiveMax;
  }

  #takeFree(now: number, method = ""): void {
    this.#minute?.sent(now, method);
    this.#noteQuick(now);
    this.#tat = Math.max(this.#tat, now) + this.#interval;
    this.#departures = Math.max(this.#departures, now) + this.#interval;
  }

  /** Reserve the next turn (first come, first served) and wait for it. */
  async #turn(signal: AbortSignal | undefined, wait?: "always" | "bounded" | "approved", remaining?: () => number): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const now = this.#now();
      const left = remaining?.() ?? Infinity;
      if (left <= 0) {
        this.counts.heldBack += 1;
        throw new RpcBusyError(this.#pausedUntil);
      }
      // Future reservations are behind the pause. Use the actual departure
      // clock here and charge the same bucket, even across the end of the pause.
      // Fixed-gap providers keep the approved read's existing retry delay.
      // A server-specified wait also applies to the next independent call.
      if (pickup.getStore()?.active && now < this.#claimHeldUntil) {
        const delay = this.#claimHeldUntil - now;
        if (delay > this.#maxPauseMs) throw new RpcBusyError(this.#claimHeldUntil);
        await this.#sleep(Math.min(delay, left), signal);
        continue;
      }
      if (wait === "approved" && now < this.#pausedUntil) {
        const gap = this.#departures - this.#tolerance - now;
        if (gap > 1) {
          await this.#sleep(Math.min(gap, left), signal);
          continue;
        }
        this.#departures = Math.max(this.#departures, now + this.#tolerance) + this.#interval;
        this.#tat = Math.max(this.#tat, this.#departures);
        return;
      }
      const start = Math.max(now, this.#tat - this.#tolerance, this.#pausedUntil);
      if (wait !== "always" && this.#pausedUntil - now > this.#maxWaitMs) {
        this.counts.heldBack += 1;
        throw new RpcBusyError(this.#pausedUntil);
      }
      if (start - now >= left) {
        await this.#sleep(left, signal);
        continue;
      }
      this.#tat = Math.max(this.#tat, start) + this.#interval;
      if (start > now) await this.#sleep(start - now, signal);
      // A pause may have begun while this call waited: wait it out with a new turn.
      const after = this.#now();
      if (remaining && remaining() <= 0) throw new RpcBusyError(this.#pausedUntil);
      if (after < this.#pausedUntil) continue;
      // Timers round down fractional milliseconds. A later wake-up that
      // exhausted the burst needs a new turn, even with an old reservation.
      if (after + 1 < this.#departures - this.#tolerance) continue;
      this.#departures = Math.max(this.#departures, after) + this.#interval;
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
  if (AGENC_RPC_HOSTS.has(host)) return { ratePerSecond: 8, burst: 8, adaptive: true, counted: true };
  // 40 calls of one kind per 10 s per address: one call every 280 ms keeps under it.
  if (PUBLIC_RPC_HOSTS.has(host)) return { ratePerSecond: 1000 / 280, burst: 1 };
  // Leave room for jitter and other callers on a 10/s plan.
  return { ratePerSecond: 6, burst: 2, adaptive: true };
}

/** Solana's public connection when it steps in for AgenC's (stand-in.ts), with several wallets behind one address. */
export const PUBLIC_STAND_IN: RpcLimitOptions = { ratePerSecond: 8, burst: 5, adaptive: true, shared: true };

/** The marketplace's connection: 360 units ({@link RPC_UNITS}) in 60 seconds for one computer and for one address, then 429. */
export const AGENC_RPC_HOSTS = new Set(["marketplace.agenc.tech"]);

/** The free public endpoints. They answer anyone, and turn away anyone who asks too fast. */
export const PUBLIC_RPC_HOSTS = new Set([
  "api.mainnet-beta.solana.com",
  "api.devnet.solana.com",
  "api.testnet.solana.com",
]);
