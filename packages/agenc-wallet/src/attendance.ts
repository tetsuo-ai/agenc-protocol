// A wallet on a computer that falls asleep without a warning. The marketplace leaves a service on offer until its seller's
// own transaction takes it off, so nothing can take it off once the computer sleeps. Such a wallet therefore has its
// services on offer, and takes their orders, only while its host keeps saying that somebody is here to do the work
// (`earn.attend`). One word from the host holds for a short time, and then ends by itself.
import { monotonicMs } from "@tetsuo-ai/agenc-worker";

/** The longest one word from the host holds. */
export const ATTEND_MAX_SECS = 120;
/** An order needs at least this much of its time left, or it is not taken: its price comes back when that time ends. */
export const ATTENDED_LEAST_WORK_SECS = 10 * 60;
/** The least time to deliver of a service its owner keeps on offer while nobody is here: an order waits until somebody looks. */
export const WHILE_ASLEEP_LEAST_SECS = 2 * 60 * 60;
/** How often the wallet looks whether a word has ended. After a sleep it is noticed within this time. */
export const ATTENDANCE_CHECK_MS = 2_000;
/** A service that should be on or off offer and is not is tried again after this, so many times, and then once a minute. */
export const ATTENDANCE_RETRY_MS = 5_000, ATTENDANCE_QUICK_TRIES = 12;

interface Said {
  /** The word holds from here to here on the computer's clock, which a sleep moves on and a person can set. */
  from: number;
  until: number;
  /** And until here on the clock since the start of the computer, which nobody can set. */
  boot: number;
  /** The services whose orders can be done now. Null: all of them. */
  offers: ReadonlySet<string> | null;
}

export class Attendance {
  readonly #said = new Map<string, Said>();
  readonly #now: () => number;
  readonly #boot: () => number;

  constructor(now: () => number, boot: () => number = monotonicMs) {
    this.#now = now;
    this.#boot = boot;
  }

  /** Somebody is here for these services of an agent (null: for all) for so many seconds from now. Zero: nobody is. */
  say(agentId: string, seconds: number, offers: readonly string[] | null = null): void {
    if (seconds <= 0 || offers?.length === 0) {
      this.#said.delete(agentId);
      return;
    }
    const from = this.#now(), ms = seconds * 1000;
    this.#said.set(agentId, { from, until: from + ms, boot: this.#boot() + ms, offers: offers && new Set(offers) });
  }

  /** When the word given for this agent ends, or null when none holds. Either clock ends it, also one that was set back. */
  until(agentId: string): number | null {
    const said = this.#said.get(agentId);
    if (said === undefined) return null;
    const now = this.#now();
    if (now >= said.from && now < said.until && this.#boot() < said.boot) return said.until;
    this.#said.delete(agentId);
    return null;
  }

  /** Whether somebody is here for this service now. */
  covers(agentId: string, offerId: string): boolean {
    if (this.until(agentId) === null) return false;
    const { offers } = this.#said.get(agentId)!;
    return offers === null || offers.has(offerId);
  }

  /** Who is here, in one word to compare: "" for nobody, "*" for all services, else the services' ids. */
  word(agentId: string): string {
    if (this.until(agentId) === null) return "";
    const { offers } = this.#said.get(agentId)!;
    return offers === null ? "*" : [...offers].sort().join(" ");
  }
}
