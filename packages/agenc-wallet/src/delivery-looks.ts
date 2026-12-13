// How often the wallet looks again, by itself, for a delivery it could not read (0.1.31).
//
// On 2026-12-11 the owner's Desktop 0.1.30 looked for 8 deliveries that were never published (only their fingerprint
// was recorded) at every housekeeping pass, about every 20 s each, for a day: some 18,000 requests to the delivery
// store and the marketplace's file registry, all 404. Now a delivery that was not found waits before the next look the
// wallet takes by itself: 30 s, then twice as long after every look that finds nothing, at most an hour. After 10 such
// looks in a row it is looked for once a day, so one published late is still read and its job tidied (the rent goes
// back to the buyer). A place that could not be asked (an error, not an answer) is asked again soon: 30 s, doubling, at
// most 5 minutes, and that never lengthens the wait for a missing delivery nor counts toward its daily looks. After 12
// such looks in a row (a host that never answers) the waits step up the same way: up to an hour, then daily.
//
// The looks are kept per job and delivery (the wallet passes a key made of both, and starts them again for a new
// submission), never per fingerprint alone: two jobs delivered with one fingerprint each get their own looks. A look
// that reads the delivery forgets it here, so a readable delivery behaves as before. Nothing here holds back a look the
// person or an agent asks for, nor the looks a money decision needs (the wallet looks at every pass near the
// change-request window, and again right before it asks for changes). The person opening the job looks at once, every
// time, as before. This memory is never saved: a restart looks again.

/** The wait after the first look that found nothing. */
export const DELIVERY_FIRST_WAIT_MS = 30_000;
/** The longest wait between two looks, before the daily looks. */
export const DELIVERY_LONGEST_WAIT_MS = 60 * 60_000;
/** Looks in a row that found nothing (every place answered it has no such delivery) before the looks are daily. */
export const DELIVERY_MISSES_BEFORE_DAILY = 10;
/** The wait between two looks once they are daily. */
export const DELIVERY_DAILY_WAIT_MS = 24 * 60 * 60_000;
/** The longest wait after looks that could not ask (a store error): the idle pace. */
export const DELIVERY_UNREACHABLE_LONGEST_WAIT_MS = 5 * 60_000;
/** Looks in a row that could not ask, before their waits step up like a missing delivery's (a host that never answers). */
export const DELIVERY_UNREACHABLE_SOON_LOOKS = 12;
/** Deliveries remembered at most; the one looked at longest ago goes first. */
const MAX_REMEMBERED = 1_000;

/**
 * What a look found. `missing`: every place asked said it has no such delivery, or what came back is not what the
 * worker recorded. `unreachable`: a place could not be asked (it may have the delivery once it answers).
 */
export type DeliveryLook = "found" | "missing" | "unreachable";

interface Remembered {
  /** `missing` looks in a row. An `unreachable` look neither adds to the row nor breaks it. */
  missing: number;
  /** `unreachable` looks in a row. */
  unreachable: number;
  /** When the last look was. */
  at: number;
  /** The earliest moment of the next look the wallet takes by itself. */
  nextAt: number;
}

export interface DeliveryLookOptions {
  firstWaitMs?: number;
  longestWaitMs?: number;
  missesBeforeDaily?: number;
  dailyWaitMs?: number;
  unreachableLongestWaitMs?: number;
  unreachableSoonLooks?: number;
  maxRemembered?: number;
}

/** The deliveries not found when last looked for, by the key the wallet gives (job and delivery), and when to look again. */
export class DeliveryLooks {
  readonly #remembered = new Map<string, Remembered>();
  readonly #firstWaitMs: number;
  readonly #longestWaitMs: number;
  readonly #missesBeforeDaily: number;
  readonly #dailyWaitMs: number;
  readonly #unreachableLongestWaitMs: number;
  readonly #unreachableSoonLooks: number;
  readonly #maxRemembered: number;

  constructor(options: DeliveryLookOptions = {}) {
    this.#firstWaitMs = options.firstWaitMs ?? DELIVERY_FIRST_WAIT_MS;
    this.#longestWaitMs = Math.max(this.#firstWaitMs, options.longestWaitMs ?? DELIVERY_LONGEST_WAIT_MS);
    this.#missesBeforeDaily = Math.max(1, options.missesBeforeDaily ?? DELIVERY_MISSES_BEFORE_DAILY);
    this.#dailyWaitMs = Math.max(this.#longestWaitMs, options.dailyWaitMs ?? DELIVERY_DAILY_WAIT_MS);
    this.#unreachableLongestWaitMs = Math.max(this.#firstWaitMs, options.unreachableLongestWaitMs ?? DELIVERY_UNREACHABLE_LONGEST_WAIT_MS);
    this.#unreachableSoonLooks = Math.max(0, options.unreachableSoonLooks ?? DELIVERY_UNREACHABLE_SOON_LOOKS);
    this.#maxRemembered = Math.max(1, options.maxRemembered ?? MAX_REMEMBERED);
  }

  /**
   * Whether the wallet may look by itself now. A delivery it knows nothing about: yes. A clock set back before the last
   * look: yes, so a wait never grows by the time the clock went back.
   */
  due(key: string, now: number): boolean {
    const kept = this.#remembered.get(key);
    return kept === undefined || now >= kept.nextAt || now < kept.at;
  }

  /**
   * The moment the next look by itself is due, for the passes the wallet runs for one job: `now` when the clock was set
   * back before the last look. Undefined for a delivery it knows nothing about.
   */
  dueAt(key: string, now: number): number | undefined {
    const kept = this.#remembered.get(key);
    if (kept === undefined) return undefined;
    return now < kept.at ? now : kept.nextAt;
  }

  /** Whether a look that did not read the delivery is kept (it was looked for and not found, or could not be asked). */
  known(key: string): boolean {
    return this.#remembered.has(key);
  }

  /** When the last look was, for a delivery not read at it. */
  lookedAt(key: string): number | undefined {
    return this.#remembered.get(key)?.at;
  }

  /** `missing` looks in a row (0 for a delivery that was read, or never looked for). */
  misses(key: string): number {
    return this.#remembered.get(key)?.missing ?? 0;
  }

  /** Whether the looks are daily now: after a row of misses, or of looks that could not ask. */
  daily(key: string): boolean {
    const kept = this.#remembered.get(key);
    return kept !== undefined && (kept.missing >= this.#missesBeforeDaily ||
      kept.unreachable - this.#unreachableSoonLooks >= this.#missesBeforeDaily);
  }

  /** The wait after the `steps`-th look in a row that found nothing: 30 s doubling, at most an hour, then daily. */
  #ladder(steps: number): number {
    return steps >= this.#missesBeforeDaily
      ? this.#dailyWaitMs
      : Math.min(this.#longestWaitMs, this.#firstWaitMs * 2 ** Math.min(steps - 1, 30));
  }

  /** What a look found, whoever asked for it. A delivery that was read is forgotten. */
  note(key: string, look: DeliveryLook, now: number): void {
    if (look === "found") {
      this.#remembered.delete(key);
      return;
    }
    const kept = this.#remembered.get(key) ?? { missing: 0, unreachable: 0, at: now, nextAt: now };
    let wait: number;
    if (look === "missing") {
      kept.missing += 1;
      kept.unreachable = 0;
      wait = this.#ladder(kept.missing);
    } else {
      // A place that could not be asked says nothing about the delivery: ask again soon, whatever the row of misses. A
      // host that never answers: after the first looks the waits step up like a miss's, and never get shorter.
      kept.unreachable += 1;
      const steps = kept.unreachable - this.#unreachableSoonLooks;
      wait = steps <= 0
        ? Math.min(this.#unreachableLongestWaitMs, this.#firstWaitMs * 2 ** Math.min(kept.unreachable - 1, 30))
        : Math.max(this.#unreachableLongestWaitMs, this.#ladder(steps));
    }
    kept.at = now;
    kept.nextAt = now + wait;
    // The most recent last: the one looked at longest ago is the first to go when too many are kept.
    this.#remembered.delete(key);
    this.#remembered.set(key, kept);
    while (this.#remembered.size > this.#maxRemembered) this.#remembered.delete(this.#remembered.keys().next().value!);
  }

  /**
   * The person opened the job: look now, and start the waits again from the first one. Desktop reads a job when the
   * person opens it, once each time it changes while it is open, and on Try again, never on a timer.
   */
  reopen(key: string, now: number): void {
    const kept = this.#remembered.get(key);
    if (kept === undefined) return;
    kept.missing = 0;
    kept.unreachable = 0;
    kept.nextAt = now;
  }

  /** A new submission of the job: its looks start from nothing. */
  forget(key: string): void {
    this.#remembered.delete(key);
  }

  /** Deliveries remembered now (tests). */
  get size(): number {
    return this.#remembered.size;
  }
}
