// AgenC's connection steps in while a person's own provider is away: it does not accept its key, does not answer, or turns calls
// away. What somebody approved, asked the price of or looks at in the app goes there then, each step as a whole: from its first read
// to its confirmation it stays on one connection. The wallet's own checks stay with the provider, and its first answer ends it.
import type { RpcTransport } from "@solana/kit";
import { currentRequest } from "./approved-send.js";
import { refusedStatus, type RpcLimit } from "./rpc-limit.js";
import { abortableTransport } from "./transport-scope.js";

type Request = Parameters<RpcTransport>[0];
type Route = NonNullable<ReturnType<typeof currentRequest>>["route"];

/** The first read of a step waits so long for the provider, and no longer for a time that it names. */
const FIRST_ANSWER_MS = 3_000;
/** So long after it did not accept its key or did not answer no step asks it. The wallet's own checks do, once a minute. */
const AWAY_MS = 90_000;
/** After a refusal the next step asks it again after this time: it can have room before it said so. */
const REFUSED_MS = 10_000;

type Why = "key" | "silent" | "refuses";
const WORDS: Record<Why, string> = {
  key: "AgenC's connection steps in because your own one does not accept its key.",
  silent: "AgenC's connection steps in because your own one does not answer.",
  refuses: "AgenC's connection steps in while your own one turns calls away.",
};

const isSend = ({ payload }: Request): boolean => (payload as { method?: string }).method === "sendTransaction";

export class StandIn {
  readonly #limit: RpcLimit;
  readonly #log: (line: string) => void;
  /** Why the provider is away and when that was seen last. */
  #away: { why: Why; at: number } | undefined;
  /** Failures in a row, each of a call that was sent after the one before. One alone can be a method that it does not offer. */
  #failures = 0;
  #failedAt = Number.NEGATIVE_INFINITY;
  #stepsIn = false;

  /** `limit`: the provider's own. */
  constructor(limit: RpcLimit, log: (line: string) => void = () => {}) {
    this.#limit = limit;
    this.#log = log;
  }

  /** That it steps in now, and why, in one sentence for the person. */
  get message(): string | undefined {
    return this.#stepsIn && this.#away ? WORDS[this.#away.why] : undefined;
  }

  /** The provider's connection, which tells how it is. */
  watch(provider: RpcTransport): RpcTransport {
    return (async (config: Request) => {
      const asked = this.#limit.now(), step = currentRequest();
      const first = step && !step.route.answered && !isSend(config) ? AbortSignal.timeout(FIRST_ANSWER_MS) : undefined;
      const signal = first && config.signal ? AbortSignal.any([config.signal, first]) : first ?? config.signal;
      try {
        const answer = await (first ? abortableTransport(signal, () => provider({ ...config, ...(signal && { signal }) })) : provider(config));
        this.#answered(asked);
        return answer;
      } catch (error) {
        if (!config.signal?.aborted) this.#failed(error, asked);
        throw error;
      }
    }) as RpcTransport;
  }

  /** One connection for everybody. Whoever waits for nothing, and a step that the provider has answered, stays with the provider. */
  over(provider: RpcTransport, agenc: RpcTransport): RpcTransport {
    return (async (config: Request) => {
      const route = currentRequest()?.route, sends = isSend(config);
      if (!route) return provider(config);
      for (;;) {
        if (!route.standsIn && !route.answered && !sends && this.#knownAway()) this.#stepIn(route);
        if (route.standsIn) return agenc(config);
        try {
          const answer = await provider(config);
          // Another read of this step found it away meanwhile. What the provider said is not used beside AgenC's answers.
          if (route.standsIn) continue;
          route.answered = true;
          return answer;
        } catch (error) {
          if (config.signal?.aborted || sends) throw error;
          if (route.standsIn) continue;
          if (route.answered || !(this.#away || this.#limit.paused || whyAway(error))) throw error;
          this.#stepIn(route);
        }
      }
    }) as RpcTransport;
  }

  /** A step that has read nothing yet goes to AgenC's connection instead of asking the provider again. */
  leaves(): boolean {
    const route = currentRequest()?.route;
    return this.#away !== undefined && route !== undefined && !route.answered;
  }

  #knownAway(): boolean {
    return this.#away !== undefined && this.#limit.now() - this.#away.at < (this.#away.why === "refuses" ? REFUSED_MS : AWAY_MS);
  }

  #stepIn(route: Route): void {
    route.standsIn = true;
    // In the pause after a refusal nothing is sent there, so nothing fails a second time.
    if (this.#limit.paused) this.#away ??= { why: "refuses", at: this.#failedAt };
    if (this.#stepsIn || !this.#away) return;
    this.#stepsIn = true;
    this.#log(`connection: ${WORDS[this.#away.why]}`);
  }

  #answered(asked: number): void {
    if (asked < this.#failedAt) return;
    if (this.#stepsIn) this.#log("connection: your own one answers again.");
    this.#failures = 0;
    this.#away = undefined;
    this.#stepsIn = false;
  }

  #failed(error: unknown, asked: number): void {
    const why = whyAway(error), at = this.#limit.now();
    if (!why) return;
    if (asked >= this.#failedAt) this.#failures += 1;
    this.#failedAt = at;
    if (this.#failures >= 2 || (why === "refuses" && (refusedStatus(error, at)?.retryAfterMs ?? 0) > FIRST_ANSWER_MS)) this.#away = { why, at };
  }
}

/** What a failed call says about the provider. Nothing, when it only did not like this call. */
function whyAway(error: unknown): Why | undefined {
  const status = refusedStatus(error)?.status;
  if (status === undefined) return lost(error) ? "silent" : undefined;
  return status === 429 || status === 503 ? "refuses" : status === 401 || status === 403 ? "key" : status >= 500 ? "silent" : undefined;
}

/** No answer came: the address cannot be reached, or the time was over. */
function lost(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 6; current = current.cause, depth += 1) {
    if (current.name === "TimeoutError" || /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(current.message)) return true;
  }
  return false;
}
