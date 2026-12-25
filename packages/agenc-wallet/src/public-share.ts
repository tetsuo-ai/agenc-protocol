// Solana's public connection counts 10 seconds back for each address: so many calls in all, so many of each method, and so many
// connections. Several computers can be behind one address, so a wallet takes a third at most. Every answer names the limits and
// says what is left of them.

/** The server's 10 seconds, and one for the way there. */
const WINDOW_MS = 11_000;
/** What its documentation names, until an answer says more. */
const CALLS = 100, CALLS_OF_ONE_METHOD = 40;
/** The methods that are counted lower. */
const LOWER: Readonly<Record<string, number>> = { getProgramAccounts: 10, getTokenAccountsByOwner: 10, getSignaturesForAddress: 10 };
/** A third of it, for one wallet. */
const SHARE = 3;
/**
 * So many calls at the same time at most. Each needs a connection of its own, which is open for some seconds after it for the next
 * one, and 40 new ones in 10 seconds are the limit.
 */
const AT_ONCE = 5, LOOK_AGAIN_MS = 50;
/** All methods together. */
const ALL = "";

export class PublicShare {
  /** The calls that still count, the oldest first. */
  readonly #sent: { at: number; method: string }[] = [];
  /** What the last answer said, for a method or for all of them. The calls since then are taken off. */
  readonly #said = new Map<string, { limit: number; left: number; at: number }>();
  #atOnce = AT_ONCE;
  #underWay = 0;

  /** The answer to a call of this method. It may not know the other calls that are on their way. */
  heard(headers: Headers, method: string, now: number): void {
    const others = Math.max(0, this.#underWay - 1);
    for (const [key, name] of [[method, "method"], [ALL, "rps"]] as const) {
      const limit = Number(headers.get(`x-ratelimit-${name}-limit`)), left = headers.get(`x-ratelimit-${name}-remaining`);
      if (limit > 0) this.#said.set(key, { limit, left: left === null || !(Number(left) >= 0) ? limit : Number(left) - others, at: now });
    }
    const connections = Number(headers.get("x-ratelimit-conn-limit")), free = Number(headers.get("x-ratelimit-conn-remaining") ?? connections);
    if (connections > 0) this.#atOnce = free < 1 ? 1 : Math.min(AT_ONCE, Math.ceil(connections / SHARE));
  }

  sent(now: number, method: string): void {
    this.#underWay += 1;
    this.#sent.push({ at: now, method });
    for (const key of [method, ALL]) {
      const said = this.#said.get(key);
      if (said) said.left -= 1;
    }
  }

  /** One of them has its answer, or none will come. */
  over(): void {
    this.#underWay -= 1;
  }

  /**
   * When the next call of this method may leave. `spare`: it can wait, so it leaves half of all calls to the others. `pace`: the part
   * of the share that a refusal left.
   */
  next(now: number, spare = 0, method = ALL, pace = 1): number {
    while (this.#sent.length > 0 && this.#sent[0]!.at + WINDOW_MS <= now) this.#sent.shift();
    let at = this.#underWay < this.#atOnce ? now : now + LOOK_AGAIN_MS;
    for (const key of [method, ALL]) {
      const said = this.#said.get(key), mine = key === ALL ? this.#sent : this.#sent.filter(one => one.method === key);
      const limit = said?.limit ?? (key === ALL ? CALLS : LOWER[key] ?? CALLS_OF_ONE_METHOD);
      const most = Math.max(1, Math.floor(limit / SHARE * pace / (spare > 0 && key === ALL ? 2 : 1)));
      if (mine.length >= most) at = Math.max(at, mine[mine.length - most]!.at + WINDOW_MS);
      // Others behind the same address took the rest.
      if (said && said.left < 1) at = Math.max(at, said.at + WINDOW_MS);
    }
    return at;
  }
}
