// How often the wallet's own housekeeping may read the chain.
//
// AgenC's server tells each install how fast to poll (GET /api/client-policy:
// walletTick, history, backgroundPolling, and Retry-After on a 429). Desktop
// reads that policy with the install's one id and hands it to the wallet here
// (`polls.set`). The same hints can arrive on existing marketplace RPC
// responses. No extra policy request or second install id is needed.
// Until Desktop says anything, and for a wallet started by something else, the
// built-in values below hold: the same pace as 0.1.28.

export interface PollSettings {
  /** Seconds between housekeeping passes while work is open (a job, a working agent, a service being checked). */
  walletTickSeconds: number;
  /** Seconds between passes while nothing is open; the deposit-history check rides on these. */
  historySeconds: number;
  /** False: the server asks for no polling while the window is hidden. */
  backgroundPolling: boolean;
  /** Whether the person can see the app. Unknown means yes. */
  visible: boolean;
  /** Whether Market or Earns is on screen (the app is visible and one of them is open). Unknown means yes. */
  looking: boolean;
}

export const DEFAULT_POLL_SETTINGS: Readonly<PollSettings> = {
  walletTickSeconds: 60,
  historySeconds: 300,
  backgroundPolling: true,
  visible: true,
  looking: true,
};

/** The range each value is held to, in seconds: a wrong policy cannot stop the wallet or make it spin. */
export const POLL_LIMITS = {
  walletTickSeconds: [20, 900],
  historySeconds: [300, 3_600],
} as const;

/** The pace of a look at what somebody waits for, on a connection that names no pace of its own. */
export const PROMPT_TICK_SECONDS = 20;
/** These looks take at most so much of what is left of a day's reads. One look counts as so many reads at AgenC's connection. */
const PROMPT_SHARE = 0.3, PROMPT_READS = 2, DAY_MS = 24 * 60 * 60_000;

/** A pass while nothing is time critical is never faster than this, whatever the server says. */
export const IDLE_TICK_FLOOR_SECONDS = 120;

/** The longest the wallet stays quiet after refusals, and the first quiet time when the server named none. */
export const BACKOFF_FIRST_MS = 60_000;
export const BACKOFF_MAX_MS = 60 * 60_000;

/**
 * A refusal that names a wait at least this long holds the wallet's own passes until the time it names (0.1.31). The
 * marketplace's daily limit names the time left until 00:00 UTC; its rate limits name a second or two. During that
 * time a few calls still get answers from the install's small reserve for its own actions (a turn-down, an
 * approval): such an answer does not mean the allowance is back, so it does not end the hold.
 */
export const HOLD_AFTER_MS = 10 * 60_000;
/** The longest hold: a day. */
export const HOLD_MAX_MS = 24 * 60 * 60_000;

/** How many history intervals pass before the history is read even when no balance changed. */
export const HISTORY_RECHECK_FACTOR = 6;
/** The history is read at least this often (0.1.28 value). */
export const HISTORY_RECHECK_FLOOR_MS = 30 * 60_000;

const clamp = (value: number, [low, high]: readonly [number, number]): number => Math.min(high, Math.max(low, value));

function seconds(value: unknown, range: readonly [number, number], fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? clamp(Math.round(value), range) : fallback;
}

export class PollPolicy {
  #settings: PollSettings = { ...DEFAULT_POLL_SETTINGS };
  #backoffUntil = Number.NEGATIVE_INFINITY;
  #heldUntil = Number.NEGATIVE_INFINITY;
  #lastRefusalAt = Number.NEGATIVE_INFINITY;
  #nextBackoffMs = BACKOFF_FIRST_MS;
  readonly #now: () => number;
  /** The server has named a pace. */
  #paced = false;
  /** What the server last said about this day: the reads that are left, and when the next day begins. */
  #day: { left: number; endsAt: number } | undefined;
  readonly #listeners = new Set<() => void>();
  /** The refusals and the quiet time of the connection that steps in for the chosen one (stand-in.ts). */
  #other: PollPolicy | undefined;
  #isElsewhere: () => boolean = () => false;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Told of the refusals and answers of the connection that steps in. */
  get elsewhere(): PollPolicy {
    return this.#other ??= new PollPolicy(this.#now);
  }

  /** `elsewhere`: whether the caller's calls go over that one. Then its quiet time counts, and not that of the chosen one. */
  follow(elsewhere: () => boolean): void {
    this.#isElsewhere = elsewhere;
  }

  /** The caller's calls go over the connection that steps in. */
  get isElsewhere(): boolean {
    return this.#isElsewhere();
  }

  get #inUse(): PollPolicy | undefined {
    return this.isElsewhere ? this.elsewhere : undefined;
  }

  // Unknown presence preserves legacy timers but never enables optional token reads.
  #marketVisible = false;
  get marketVisible(): boolean {
    return this.#marketVisible && this.#settings.visible && this.#settings.looking;
  }

  get settings(): Readonly<PollSettings> {
    return this.#settings;
  }

  /** Called after the settings or the quiet time changed (not after a refusal that only extends it). */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Partial hints from the marketplace proxy. Leave visibility to Desktop,
   * and keep the last usable value on missing or malformed headers. */
  observeRpcHeaders(headers: Headers): void {
    const hints: Partial<PollSettings> = {};
    for (const [field, header] of [
      ["walletTickSeconds", "x-agenc-poll-wallet-tick-seconds"],
      ["historySeconds", "x-agenc-poll-history-seconds"],
    ] as const) {
      const value = headers.get(header);
      if (value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0) hints[field] = Number(value);
    }
    const left = headers.get("x-agenc-rpc-daily-remaining"), endsAt = Number(headers.get("x-agenc-rpc-daily-reset")) * 1_000;
    if (left && /^\d+$/.test(left) && Number.isSafeInteger(endsAt)) this.#day = { left: Number(left), endsAt };
    const background = headers.get("x-agenc-background-polling");
    if (background === "0" || background === "1") hints.backgroundPolling = background === "1";
    if (Object.keys(hints).length) this.set(hints);
  }

  /**
   * Take what Desktop passes. A missing field keeps the value it has; a field that is not a
   * usable value goes back to the built-in one, so a damaged policy cannot stall the wallet.
   */
  set(input: Partial<Record<keyof PollSettings, unknown>>): Readonly<PollSettings> {
    const before = JSON.stringify(this.#settings);
    const next = { ...this.#settings };
    if ("walletTickSeconds" in input) this.#paced = true;
    if ("walletTickSeconds" in input) next.walletTickSeconds = seconds(input.walletTickSeconds, POLL_LIMITS.walletTickSeconds, DEFAULT_POLL_SETTINGS.walletTickSeconds);
    if ("historySeconds" in input) next.historySeconds = seconds(input.historySeconds, POLL_LIMITS.historySeconds, DEFAULT_POLL_SETTINGS.historySeconds);
    if ("backgroundPolling" in input) next.backgroundPolling = typeof input.backgroundPolling === "boolean" ? input.backgroundPolling : true;
    if ("visible" in input) next.visible = typeof input.visible === "boolean" ? input.visible : true;
    if ("looking" in input) this.#marketVisible = input.looking === true;
    if ("looking" in input) next.looking = typeof input.looking === "boolean" ? input.looking : true;
    this.#settings = next;
    if (JSON.stringify(next) !== before) for (const listener of this.#listeners) listener();
    return next;
  }

  /** Pass the time of a pause the connection asked for (Retry-After) or a first pause when it named none. */
  noteRefusal(retryAfterMs: number | null, dailyResetAt?: number): void {
    const now = this.#checkTime();
    this.#lastRefusalAt = now;
    const daily = dailyResetAt !== undefined && dailyResetAt > now && dailyResetAt <= now + HOLD_MAX_MS;
    const asked = daily ? dailyResetAt - now
      : retryAfterMs !== null && Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 0;
    // An identified daily refusal holds even in the last ten minutes. Keep the long-wait fallback.
    if (daily || asked >= HOLD_AFTER_MS) {
      this.#heldUntil = Math.max(this.#heldUntil, now + Math.min(asked, HOLD_MAX_MS));
    }
    // Several calls of one burst are refused together: that is one refusal, not a doubling per call.
    if (now < this.#backoffUntil) {
      this.#backoffUntil = Math.max(this.#backoffUntil, now + Math.min(BACKOFF_MAX_MS, asked));
      return;
    }
    const wait = Math.min(BACKOFF_MAX_MS, daily ? asked : Math.max(this.#nextBackoffMs, asked));
    this.#nextBackoffMs = Math.min(BACKOFF_MAX_MS, this.#nextBackoffMs * 2);
    this.#backoffUntil = now + wait;
  }

  /**
   * Any answer from the connection ends the doubling. An answer to a call that was sent after the last
   * refusal also ends the quiet time: the connection takes calls again. An answer to a call sent before
   * it (several calls out together) does not. No answer ends a hold (`held`).
   */
  noteAnswer(sentAt?: number): void {
    this.#checkTime();
    this.#nextBackoffMs = BACKOFF_FIRST_MS;
    if (sentAt !== undefined && sentAt > this.#lastRefusalAt) this.#backoffUntil = Number.NEGATIVE_INFINITY;
  }

  /** Quiet until this time (ms since epoch), for the passes nobody asked for. At most an hour after a refusal. */
  get backoffUntil(): number {
    if (this.#inUse) return this.#inUse.backoffUntil;
    this.#checkTime();
    return this.#backoffUntil;
  }

  /** Held until this time (ms since epoch), the daily reset or the end of a long wait. */
  get heldUntil(): number {
    if (this.#inUse) return this.#inUse.heldUntil;
    this.#checkTime();
    return this.#heldUntil;
  }

  /** The passes nobody asked for wait: a quiet time after refusals, or a hold. */
  backingOff(): boolean {
    if (this.#inUse) return this.#inUse.backingOff();
    const now = this.#checkTime();
    return now < this.#backoffUntil || now < this.#heldUntil;
  }

  /**
   * During a daily limit or long wait the wallet sends nothing nobody asked for,
   * except for a job that cannot wait (see the wallet's timer). Calls the person makes still go.
   */
  held(): boolean {
    if (this.#inUse) return this.#inUse.held();
    return this.#checkTime() < this.#heldUntil;
  }

  #checkTime(): number {
    const now = this.#now();
    // Forget expired or impossible deadlines so a later clock change cannot revive them.
    if (this.#heldUntil <= now || this.#heldUntil - now > HOLD_MAX_MS) this.#heldUntil = Number.NEGATIVE_INFINITY;
    if (this.#backoffUntil <= now) this.#backoffUntil = Number.NEGATIVE_INFINITY;
    if (now < this.#lastRefusalAt) {
      // Keep at most the quiet time that remained at the last refusal.
      this.#backoffUntil += now - this.#lastRefusalAt;
      this.#lastRefusalAt = now;
    }
    return now;
  }

  /** Pace of a pass while something is open. */
  busyTickMs(): number {
    return this.#settings.walletTickSeconds * 1_000;
  }

  /**
   * Pace of a look at what somebody waits for: a job under way, a new order for an own service. It reads only that, in
   * one call, no more often than the server lets a pass be. It slows down when many computers share the connection or the
   * day's reads run short: what a person asks for needs them more. In steps of 20 seconds, so that it falls together with
   * the looks once a minute.
   */
  promptTickMs(): number {
    const step = PROMPT_TICK_SECONDS * 1_000, named = this.#paced ? this.#settings.walletTickSeconds * 1_000 : step;
    const rest = this.#day ? this.#day.endsAt - this.#now() : 0;
    const spared = this.#day && rest > 0 && rest <= DAY_MS ? PROMPT_READS * rest / (PROMPT_SHARE * Math.max(1, this.#day.left)) : 0;
    return Math.ceil(Math.max(named, spared) / step) * step;
  }

  /** Pace of a pass while nothing is open. Never faster than the busy pace. */
  idleTickMs(): number {
    return Math.max(IDLE_TICK_FLOOR_SECONDS, this.#settings.historySeconds, this.#settings.walletTickSeconds) * 1_000;
  }

  /** How often the deposit history is read although no balance moved. */
  historyRecheckMs(): number {
    return Math.max(HISTORY_RECHECK_FLOOR_MS, this.#settings.historySeconds * HISTORY_RECHECK_FACTOR * 1_000);
  }

  /** The idle pass runs unless the server wants no background polling and nobody looks. */
  idlePassAllowed(): boolean {
    return this.#settings.backgroundPolling || this.#settings.visible;
  }

  /** The timer wakes this often to decide: no later than either pace. */
  checkEveryMs(): number {
    return Math.min(this.busyTickMs(), this.idleTickMs());
  }
}
