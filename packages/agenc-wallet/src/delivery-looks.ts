// How often the wallet looks again, by itself, for a delivery it could not read (0.1.31).
//
// On 2026-12-11 the owner's Desktop 0.1.30 looked for 8 deliveries that were never published (only their fingerprint
// was recorded) at every housekeeping pass, about every 20 s each, for a day: some 18,000 requests to the delivery
// store and the marketplace's file registry, all 404. Now a delivery that was not found waits before the next look the
// wallet takes by itself: 30 s, then twice as long after every look that finds nothing, at most an hour. After 10 looks
// that found nothing at all it is not looked for again by itself until the person opens the job or the wallet starts
// again (this memory is never saved). A look that reads it forgets the delivery here, so a readable delivery behaves
// as before. Nothing here holds back a look the person or an agent asks for, nor the looks right before a send: the
// person opening the job looks at once, every time, as before.

/** The wait after the first look that found nothing. */
export const DELIVERY_FIRST_WAIT_MS = 30_000;
/** The longest wait between two looks. */
export const DELIVERY_LONGEST_WAIT_MS = 60 * 60_000;
/** Looks that found nothing (every place answered it has no such delivery) before the looks stop. */
export const DELIVERY_MISSES_BEFORE_STOP = 10;
/** Deliveries remembered at most; the one looked at longest ago goes first. */
const MAX_REMEMBERED = 1_000;

/**
 * What a look found. `missing`: every place asked said it has no such delivery, or what came back is not what the
 * worker recorded. `unreachable`: a place could not be asked (it may have the delivery once it answers), which
 * waits as long but never stops the looks.
 */
export type DeliveryLook = "found" | "missing" | "unreachable";

interface Remembered {
  /** Looks in a row that found nothing. */
  misses: number;
  /** Of those, the ones that were `missing`. */
  missing: number;
  /** The earliest moment of the next look the wallet takes by itself. */
  nextAt: number;
  /** No more looks by itself. */
  stopped: boolean;
}

export interface DeliveryLookOptions {
  firstWaitMs?: number;
  longestWaitMs?: number;
  missesBeforeStop?: number;
  maxRemembered?: number;
}

/** The deliveries not found when last looked for, by fingerprint (hex), and when to look for each again. */
export class DeliveryLooks {
  readonly #remembered = new Map<string, Remembered>();
  readonly #firstWaitMs: number;
  readonly #longestWaitMs: number;
  readonly #missesBeforeStop: number;
  readonly #maxRemembered: number;

  constructor(options: DeliveryLookOptions = {}) {
    this.#firstWaitMs = options.firstWaitMs ?? DELIVERY_FIRST_WAIT_MS;
    this.#longestWaitMs = Math.max(this.#firstWaitMs, options.longestWaitMs ?? DELIVERY_LONGEST_WAIT_MS);
    this.#missesBeforeStop = Math.max(1, options.missesBeforeStop ?? DELIVERY_MISSES_BEFORE_STOP);
    this.#maxRemembered = Math.max(1, options.maxRemembered ?? MAX_REMEMBERED);
  }

  /** Whether the wallet may look for this delivery by itself now. A delivery it knows nothing about: yes. */
  due(hash: string, now: number): boolean {
    const kept = this.#remembered.get(hash);
    return kept === undefined || (!kept.stopped && now >= kept.nextAt);
  }

  /** The moment of the next look by itself: undefined when it may look now and knows nothing, or when the looks stopped. */
  nextAt(hash: string): number | undefined {
    const kept = this.#remembered.get(hash);
    return kept === undefined || kept.stopped ? undefined : kept.nextAt;
  }

  /** Whether the looks by itself stopped for this delivery. */
  stopped(hash: string): boolean {
    return this.#remembered.get(hash)?.stopped === true;
  }

  /** Looks in a row that found nothing (0 for a delivery that was read, or never looked for). */
  misses(hash: string): number {
    return this.#remembered.get(hash)?.misses ?? 0;
  }

  /** What a look found, whoever asked for it. A delivery that was read is forgotten. */
  note(hash: string, look: DeliveryLook, now: number): void {
    if (look === "found") {
      this.#remembered.delete(hash);
      return;
    }
    const kept = this.#remembered.get(hash) ?? { misses: 0, missing: 0, nextAt: now, stopped: false };
    kept.misses += 1;
    if (look === "missing") kept.missing += 1;
    kept.nextAt = now + Math.min(this.#longestWaitMs, this.#firstWaitMs * 2 ** Math.min(kept.misses - 1, 30));
    kept.stopped = kept.missing >= this.#missesBeforeStop;
    // The most recent last: the one looked at longest ago is the first to go when too many are kept.
    this.#remembered.delete(hash);
    this.#remembered.set(hash, kept);
    while (this.#remembered.size > this.#maxRemembered) this.#remembered.delete(this.#remembered.keys().next().value!);
  }

  /**
   * The person opened the job: look now, and start the waits again from the first one. Desktop reads a job when the
   * person opens it, once each time it changes while it is open, and on Try again, never on a timer.
   */
  reopen(hash: string, now: number): void {
    const kept = this.#remembered.get(hash);
    if (kept === undefined) return;
    kept.misses = 0;
    kept.missing = 0;
    kept.stopped = false;
    kept.nextAt = now;
  }

  /** Deliveries remembered now (tests). */
  get size(): number {
    return this.#remembered.size;
  }
}
