// Another connection steps in while the chosen one is away: AgenC's for a person's own provider, and Solana's public one for AgenC's.
// What somebody approved, asked the price of or looks at in the app goes there at once, each step as a whole: from its first read to
// its confirmation it stays on one connection. The wallet's own work follows when the chosen one has been away for a minute. That one
// is asked again from time to time, and its answer ends it. A computer can reach the chosen one only: then all goes as without another.
import { AsyncLocalStorage } from "node:async_hooks";
import type { RpcTransport } from "@solana/kit";
import { currentRequest } from "./approved-send.js";
import { dailyReset, refusedStatus, type RpcLimit } from "./rpc-limit.js";

type Request = Parameters<RpcTransport>[0];
/**
 * The connection of a step, once it has one: the chosen one has `answered`, or the other one `standsIn` and was `heard`. A step without
 * an answer tries both before it fails. `asked`: the chosen one gave none. `back`: neither did the other one, so it stays with the chosen.
 */
export interface Route { answered?: boolean; standsIn?: boolean; heard?: boolean; asked?: boolean; back?: boolean }
/** What a failed call says about the chosen connection. */
interface Trouble {
  /** The sentence for the person. */
  words: string;
  /** One failure is enough. Otherwise it takes two in a row: one alone can be a method that is not offered, or a lost answer. */
  sure?: boolean;
  /** The time that the server named. An answer before it does not mean that the connection is there again. */
  until?: number;
}

/** The first read of a step waits so long until the chosen connection begins to answer, and so does the question whether it is there again. */
const FIRST_ANSWER_MS = 3_000;
/** Every other read. */
const ANSWER_MS = 30_000;
/** Away for so long, and the wallet's own work goes on over the other connection, too. */
const OWN_WORK_AFTER_MS = 60_000;
/** It is asked again after 10, 20 and 40 seconds and then once a minute, half as long or half as long again by chance. */
const ASK_FIRST_MS = 10_000, ASK_MOST_MS = 60_000;
/** So many slots, about four seconds, two connections in step can be apart. While the chosen one is further behind it is not taken back. */
const BEHIND_SLOTS = 10;
/** So many calls without an answer from the other connection in a row, and nobody steps in. It is asked again after this time. */
const NOBODY_AFTER = 2, TRY_AGAIN_MS = 30_000;
/** Is it there? */
const QUESTION = { payload: { jsonrpc: "2.0", id: "stand-in", method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] } };

/** Which connection steps in for which one. */
interface Kind {
  /** A pause after too many calls is reason enough. */
  refused?: string;
  /** So is a day with hardly any sends left. */
  usedUp?: string;
  again: string;
  /** It answers from a time that is over. */
  behind: string;
  /** The one that would step in gives no answer. */
  nobody: string;
  /**
   * With many wallets on one connection not all of them come back in the same second. Each takes its own work back after a time of
   * its own within so many ms, and what a person does within so many ms after that.
   */
  backWithinMs: number;
  trouble(error: unknown, asked: number, now: number): Trouble | undefined;
}

const PROVIDER = {
  key: "AgenC's connection steps in because your own one does not accept its key.",
  silent: "AgenC's connection steps in because your own one does not answer.",
  refuses: "AgenC's connection steps in while your own one turns calls away.",
  behind: "AgenC's connection steps in because your own one is behind.",
};
export const FOR_OWN_PROVIDER: Kind = {
  refused: PROVIDER.refuses,
  again: "your own one answers again.",
  behind: PROVIDER.behind,
  nobody: "AgenC's one does not answer either.",
  backWithinMs: 0,
  trouble(error, _asked, now) {
    const refused = refusedStatus(error, now);
    if (!refused) return lost(error) ? { words: PROVIDER.silent } : undefined;
    const { status, retryAfterMs } = refused;
    if (status === 429 || status === 503) return { words: PROVIDER.refuses, sure: (retryAfterMs ?? 0) > FIRST_ANSWER_MS };
    return status === 401 || status === 403 ? { words: PROVIDER.key } : status >= 500 ? { words: PROVIDER.silent } : undefined;
  },
};

const AGENC = {
  silent: "Solana's public connection steps in because AgenC's own one does not answer.",
  refuses: "Solana's public connection steps in while AgenC's own one turns calls away.",
  usedUp: "Solana's public connection steps in because today's calls on AgenC's own one are used up.",
  behind: "Solana's public connection steps in because AgenC's own one is behind.",
};
export const FOR_AGENC: Kind = {
  usedUp: AGENC.usedUp,
  again: "AgenC's own one answers again.",
  behind: AGENC.behind,
  nobody: "Solana's public one does not answer either.",
  backWithinMs: 45_000,
  trouble(error, asked, now) {
    const refused = refusedStatus(error, now);
    if (!refused) return lost(error) ? { words: AGENC.silent } : undefined;
    const { status, retryAfterMs } = refused, until = now + (retryAfterMs ?? 0);
    const reset = status === 429 ? dailyReset(error, retryAfterMs, asked, now) : undefined;
    if (reset !== undefined) return { words: AGENC.usedUp, sure: true, until: reset };
    if ((status === 429 || status >= 500) && until > now + 60_000) return { words: AGENC.refuses, sure: true, until };
    // Too many calls in this second or this minute is its normal pace.
    return status >= 500 ? { words: AGENC.silent } : status === 401 || status === 403 || status === 421 ? { words: AGENC.refuses } : undefined;
  },
};

/** No answer came: the address cannot be reached, the time was over, or what came is none. */
function lost(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 6; current = current.cause, depth += 1) {
    if (current.name === "TimeoutError" || current instanceof SyntaxError ||
        /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(current.message)) return true;
  }
  return false;
}

/** Nothing came, or the server cannot answer, or not for more than a minute. */
function gone(error: unknown, now: number): boolean {
  const refused = refusedStatus(error, now);
  return refused ? refused.status >= 500 || (refused.status === 429 && (refused.retryAfterMs ?? 0) > 60_000) : lost(error);
}

const methodOf = ({ payload }: Request): string => (payload as { method?: string }).method ?? "";
/** The slot that an answer is from. Not every one says it. */
const slotOf = (answer: unknown): number => {
  const said = (answer as { result?: { context?: { slot?: unknown }; absoluteSlot?: unknown } } | undefined)?.result;
  return Number(said?.context?.slot ?? said?.absoluteSlot);
};

const answering = new AsyncLocalStorage<() => void>();
/** Called when an answer begins. It can take its time from then on, as a large one does on a slow line. */
export const answerBegins = (): void => answering.getStore()?.();

/** Waits no longer than so many ms until something is heard of the answer. */
function heardWithin<T>(ms: number, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DOMException("The connection did not answer in time.", "TimeoutError")), ms);
    const heard = () => clearTimeout(timer);
    answering.run(heard, work).then(resolve, reject).finally(heard);
  });
}

const look = new AsyncLocalStorage<Route & { active: boolean }>();
/**
 * What has to come from one connection, such as the answer whether a transaction landed before its time was over. It stays on the one
 * that its first call takes, also inside a step on the other one.
 */
export async function onOneConnection<T>(work: () => Promise<T>): Promise<T> {
  const route = { active: true };
  try { return await look.run(route, work); } finally { route.active = false; }
}

export class StandIn {
  readonly #limit: RpcLimit;
  readonly #kind: Kind;
  readonly #log: (line: string) => void;
  readonly #random: () => number;
  readonly #isBack: (sentAt: number) => void;
  /** Why the chosen connection is away, since when, and until when for certain. */
  #away: { words: string; since: number; until: number } | undefined;
  /** Since when it answers again, from when the wallet's own work and a person's steps take it, and since when it had been away. */
  #back: { at: number; own: number; steps: number; since: number } | undefined;
  /** Failures in a row, each of a call that was sent after the one before. */
  #failures = 0;
  #failingSince = 0;
  #failedAt = Number.NEGATIVE_INFINITY;
  #stepsIn = false;
  /** When it is asked again, how often that was put off, and when for the last time. */
  #askAt = 0;
  #asks = 0;
  #putOffAt = 0;
  #asking = false;
  #ask: (() => Promise<unknown>) | undefined;
  /** The newest slot that the other connection answered from, and the last one that the chosen one did. */
  #slot = 0;
  #chosenSlot = 0;
  #heard = false;
  /** Its calls without an answer in a row, and when the last one failed. */
  #missed = 0;
  #missedAt = 0;
  #asksOther = false;

  /** `limit`: that of the chosen connection. `isBack` is told when that one is there again, with the time of the call that it answered. */
  constructor(limit: RpcLimit, kind: Kind, options: { log?: ((line: string) => void) | undefined; random?: (() => number) | undefined; isBack?: ((sentAt: number) => void) | undefined } = {}) {
    this.#limit = limit;
    this.#kind = kind;
    this.#log = options.log ?? (() => {});
    this.#random = options.random ?? Math.random;
    this.#isBack = options.isBack ?? (() => {});
  }

  /** That it steps in now, and why, in one sentence for the person. */
  get message(): string | undefined {
    return this.#stepsIn && !this.#nobody ? this.#away?.words : undefined;
  }

  /** The other connection gives no answer, as on a computer that only reaches listed sites. */
  get #nobody(): boolean { return this.#missed >= NOBODY_AFTER; }

  /** The caller's next call takes the other connection. What has to come from one connection has it from here on. */
  get elsewhere(): boolean {
    const one = look.getStore(), request = currentRequest(), standsIn = request?.route.standsIn === true;
    if (one?.active) return one.standsIn ??= standsIn || this.#goes(!request);
    return standsIn || (!request?.route.answered && this.#goes(!request));
  }

  /** The chosen connection, which tells how it is. */
  watch(chosen: RpcTransport): RpcTransport {
    this.#ask = () => heardWithin(FIRST_ANSWER_MS, () => chosen(QUESTION));
    return (async (config: Request) => {
      const asked = this.#limit.now(), route = currentRequest()?.route, method = methodOf(config);
      // Nobody waits long for the first read of a step, or for a connection that is away, unless it is the only one there is. A server
      // looks for a list a while before it answers.
      const soon = !this.#nobody && (this.#away !== undefined || (route !== undefined && !route.answered)) && method !== "getProgramAccounts";
      try {
        const answer = await (method === "sendTransaction" ? chosen(config) : heardWithin(soon ? FIRST_ANSWER_MS : ANSWER_MS, () => chosen(config)));
        this.#hears(answer, asked);
        return answer;
      } catch (error) {
        if (!config.signal?.aborted) this.#failed(error, asked);
        throw error;
      }
    }) as RpcTransport;
  }

  /** One connection for everybody. A step that the chosen one has answered stays there. */
  over(chosen: RpcTransport, other: RpcTransport): RpcTransport {
    const elsewhere = async (config: Request) => {
      try {
        // Nobody waits long for one that was not there before.
        const answer = await (this.#nobody && methodOf(config) !== "sendTransaction" ? heardWithin(FIRST_ANSWER_MS, () => other(config)) : other(config)), slot = slotOf(answer);
        if (slot > this.#slot) this.#slot = slot;
        this.#heard = true;
        this.#missed = 0;
        return answer;
      } catch (error) {
        if (!config.signal?.aborted) this.#noAnswer(error);
        throw error;
      }
    };
    return (async (config: Request) => {
      this.#isUsedUp();
      this.#askAgain();
      this.#askOther(elsewhere);
      const route = currentRequest()?.route, sends = methodOf(config) === "sendTransaction", store = look.getStore(), one = store?.active ? store : undefined;
      if (one || !route) {
        if (!this.elsewhere) {
          const answer = await chosen(config);
          // What belongs together stays where it has begun, and a transaction is handed to one of them only.
          if (sends || one?.answered || !this.#isOld(answer)) {
            if (one) one.answered = true;
            return answer;
          }
          if (one) one.standsIn = true;
        }
        this.#says();
        return elsewhere(config);
      }
      for (;;) {
        if (!route.standsIn && !route.answered && !route.back && !sends && this.#goes(false)) this.#stepIn(route);
        if (route.standsIn) {
          try {
            const answer = await elsewhere(config);
            // Another read of this step went back meanwhile. What this one said is not used beside the chosen one's answers.
            if (!route.standsIn && !sends) continue;
            route.heard = true;
            return answer;
          } catch (error) {
            if (config.signal?.aborted || sends) throw error;
            if (!route.standsIn) continue;
            // A chosen one that only turns calls away is worth another wait. One that gave no answer a moment ago is not.
            if (route.heard || (route.asked && !this.#limit.paused) || !(this.#nobody || gone(error, this.#limit.now()))) throw error;
            Object.assign(route, { standsIn: false, back: true });
          }
        }
        try {
          const answer = await chosen(config);
          // Another read of this step found it away meanwhile. What it said is not used beside the other answers.
          if (route.standsIn && !sends) continue;
          if (!route.answered && !route.back && !sends && this.#isOld(answer)) {
            this.#stepIn(route);
            continue;
          }
          route.answered = true;
          return answer;
        } catch (error) {
          if (config.signal?.aborted || sends) throw error;
          if (route.standsIn) continue;
          const now = this.#limit.now();
          // In the pause after a refusal nothing is sent there, so nothing fails a second time.
          const paused = this.#limit.paused && (this.#kind.refused !== undefined || this.#failures > 0);
          if (route.answered || route.back || !(this.#away || paused || this.#kind.trouble(error, now, now))) throw error;
          route.asked = true;
          this.#stepIn(route);
        }
      }
    }) as RpcTransport;
  }

  /**
   * From before what the other connection has already said: a job from the time in between would not be there, and one that went on
   * would be back where it was. The other one is asked instead.
   */
  #isOld(answer: unknown): boolean {
    const slot = slotOf(answer);
    return !this.#nobody && (slot >= 0 ? slot : this.#chosenSlot) < this.#slot;
  }

  /** The chosen connection answers. It is there again unless it is behind. */
  #hears(answer: unknown, asked: number): void {
    const slot = slotOf(answer);
    if (slot >= 0) this.#chosenSlot = slot;
    if (this.#chosenSlot + BEHIND_SLOTS >= this.#slot) this.#answered(asked);
    else if (slot >= 0) this.#fails({ words: this.#kind.behind, sure: true }, asked);
  }

  /** A step that has read nothing yet goes to the other connection instead of asking the chosen one again. */
  leaves(): boolean {
    const route = currentRequest()?.route;
    return this.#away !== undefined && !this.#nobody && route !== undefined && !route.answered && !route.back;
  }

  /** Whether the other connection takes what begins now: a step of a person at once, the wallet's own work after a minute. */
  #goes(own: boolean): boolean {
    const now = this.#limit.now(), back = this.#back;
    // Everything asks the chosen one first then, and a person's step the other one when that fails.
    if (this.#nobody) return false;
    // A computer's clock can be set back meanwhile.
    if (this.#away) return !own || Math.abs(now - this.#away.since) >= OWN_WORK_AFTER_MS;
    return back !== undefined && now >= back.at && now < (own ? back.own : back.steps);
  }

  /** The other connection gave no answer. A no to one method says nothing once it has answered anything: it can be one that is not offered. */
  #noAnswer(error: unknown): void {
    const now = this.#limit.now(), status = refusedStatus(error, now)?.status, before = this.#missed;
    if (!gone(error, now) && (status === undefined || status === 429 || this.#heard)) return;
    this.#missed += status === 429 ? NOBODY_AFTER : 1;
    this.#missedAt = now;
    if (this.#nobody && before < NOBODY_AFTER) this.#log(`connection: ${this.#kind.nobody}`);
  }

  /** Asks from time to time whether the other one is there now, while the chosen one is away and it was not. */
  #askOther(other: (config: Request) => Promise<unknown>): void {
    if (!this.#away || !this.#nobody || this.#asksOther || Math.abs(this.#limit.now() - this.#missedAt) < TRY_AGAIN_MS) return;
    this.#asksOther = true;
    void other(QUESTION).catch(() => undefined).finally(() => { this.#asksOther = false; });
  }

  #stepIn(route: Route): void {
    route.standsIn = true;
    if (this.#kind.refused && this.#limit.paused) this.#away ??= this.#begins({ words: this.#kind.refused }, this.#failures > 0 ? this.#failingSince : this.#limit.now());
    this.#says();
  }

  #says(): void {
    if (this.#stepsIn || !this.#away) return;
    this.#stepsIn = true;
    this.#log(`connection: ${this.#away.words}`);
  }

  /** AgenC's server says how many sends are left of the day. A step that begins with few of them could end in the middle. */
  #isUsedUp(): void {
    const { usedUp } = this.#kind, reset = this.#away || !usedUp ? undefined : this.#limit.savingNotice?.resetAt;
    if (usedUp && reset !== undefined) this.#away = this.#begins({ words: usedUp, until: reset }, this.#limit.now());
  }

  /** Asks whether the chosen connection is there again, beside whoever needs something now. Nobody waits for the answer. */
  #askAgain(): void {
    const now = this.#limit.now();
    if (!this.#away || !this.#ask || this.#asking || (now < this.#askAt && now >= this.#putOffAt)) return;
    this.#asking = true;
    void this.#ask().then(answer => { this.#hears(answer, now); }, error => { this.#failed(error, now); }).finally(() => {
      this.#asking = false;
      this.#putOff();
    });
  }

  #putOff(until = this.#away?.until ?? 0): void {
    const now = this.#putOffAt = this.#limit.now(), wait = Math.min(ASK_MOST_MS, ASK_FIRST_MS * 2 ** this.#asks++) * (0.5 + this.#random());
    // The end of the day is the same one for every wallet.
    this.#askAt = Math.max(now + wait, until + this.#random() * ASK_MOST_MS);
  }

  #answered(asked: number): void {
    if (asked < this.#failedAt) return;
    this.#failures = 0;
    const away = this.#away, now = this.#limit.now();
    if (!away || now < away.until) return;
    if (this.#stepsIn) this.#log(`connection: ${this.#kind.again}`);
    const within = this.#kind.backWithinMs;
    const own = within && this.#goes(true) ? Math.max(now + this.#random() * within, this.#limit.pausedUntil) : now;
    this.#back = { at: now, own, steps: own + this.#random() * within, since: away.since };
    this.#away = undefined;
    this.#stepsIn = false;
    this.#isBack(asked);
  }

  #failed(error: unknown, asked: number): void {
    const trouble = this.#kind.trouble(error, asked, this.#limit.now());
    if (trouble) this.#fails(trouble, asked);
  }

  #fails(trouble: Trouble, asked: number): void {
    const now = this.#limit.now(), away = this.#away;
    if (this.#failures === 0) this.#failingSince = asked;
    if (asked >= this.#failedAt) this.#failures += 1;
    this.#failedAt = now;
    if (!away) { if (this.#failures >= 2 || trouble.sure) this.#away = this.#begins(trouble, this.#failingSince); }
    // What the server named counts more than what fails until then.
    else if (trouble.until || now >= away.until) Object.assign(away, { words: trouble.words, until: trouble.until ?? 0 });
  }

  #begins({ words, until = 0 }: Trouble, since: number): { words: string; since: number; until: number } {
    this.#asks = 0;
    this.#putOff(until);
    // Gone again before everything was back: that is still the same time away.
    const back = this.#back;
    if (back && since < back.steps) since = Math.min(since, back.since);
    this.#back = undefined;
    return { words, since, until };
  }
}
