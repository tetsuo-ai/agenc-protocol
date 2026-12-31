// AgenC's server counts 60 seconds back: 360 units at most for one computer and for everybody behind its address, 1,500 for all
// computers together. Each answer says what is left. A wallet that listens need not be slow all the time to be safe: a call
// leaves quickly as long as 1.5 calls a second can be kept after it until the calls of the last minute stop counting. When less
// is left, it is spread over that time. So a hire or a payment takes seconds, a long list does not come to a standstill, and
// computers behind one address share what there is without being refused.

/** A call costs 1.8 units on average (RPC_UNITS). This only shapes the pace between two answers. */
const UNITS_A_CALL = 1.8;
/** Left alone, for calls of others that are on their way. */
const SPARE_UNITS = 20;
/** The server's 60 seconds, and one for the way there. */
const MINUTE_MS = 61_000;
/** The pace that has to stay possible after a quick call. */
const STEADY = 1.5 / 1000;
/** When nothing is left as far as this wallet knows, it asks this much later. Others may have stopped. */
const ASK_AGAIN_MS = 5_000;

export class ServerMinute {
  /** When the calls that still count left, the oldest first. */
  readonly #sent: number[] = [];
  #last = Number.NEGATIVE_INFINITY;
  /** The calls that fit beside them. Until the server says so: 8 quick ones and then 1.5 a second, which two computers can do at once. */
  #free = STEADY * MINUTE_MS + 8;

  /** What the server says is left. It may not know the calls that are on their way. */
  heard(units: number, underWay: number, now: number): void {
    this.#forget(now);
    this.#free = (units - SPARE_UNITS) / UNITS_A_CALL - underWay;
  }

  sent(now: number): void {
    this.#sent.push(now);
    this.#last = now;
    this.#free -= 1;
  }

  // A claim need not save a steady stream of turns for housekeeping.
  // Keep the reserve and room for the largest method (5 units, about 3 calls).
  // A low reported balance still paces the claim.
  forClaim(now: number): number {
    this.#forget(now);
    return this.#free >= 3 ? now : this.next(now);
  }

  /** When the next call may leave. `spare`: so many quick calls stay for others who wait. */
  next(now: number, spare = 0): number {
    this.#forget(now);
    // Whenever one of them stops counting, there is room for one more. What is free until then has to last.
    let free = this.#free - spare, pace = Infinity;
    for (const at of this.#sent) pace = Math.min(pace, free++ / (at + MINUTE_MS - now));
    pace = Math.min(pace, free / MINUTE_MS);
    if (pace >= STEADY) return now;
    return Math.max(now, this.#last + (pace > 1 / ASK_AGAIN_MS ? 1 / pace : ASK_AGAIN_MS));
  }

  #forget(now: number): void {
    while (this.#sent.length > 0 && this.#sent[0]! + MINUTE_MS <= now) {
      this.#sent.shift();
      this.#free += 1;
    }
  }
}
