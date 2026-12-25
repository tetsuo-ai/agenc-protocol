// The pace on Solana's public connection against its own rule: 10 seconds back for each address, all calls and each method, with every
// answer saying what is left. A wallet takes a third at most, because several can be behind one address.
import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError } from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_STAND_IN, RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { publicTransport } from "../src/rpc-transport.js";

afterEach(() => { vi.unstubAllGlobals(); });

/** A clock that jumps to the next thing anybody waits for. */
function clock() {
  let now = 1_000_000;
  const timers: { at: number; wake: () => void }[] = [];
  const sleep = (ms: number) => new Promise<void>(wake => { timers.push({ at: now + Math.max(1, ms), wake }); });
  async function until<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    const end = () => { settled = true; };
    void work.then(end, end);
    while (!settled) {
      await new Promise(resolve => setImmediate(resolve));
      if (settled) break;
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift();
      if (!next) continue;
      now = Math.max(now, next.at);
      next.wake();
    }
    return work;
  }
  return { now: () => now, sleep, until };
}

const LIMITS: Record<string, number> = { getLatestBlockhash: 100, getMultipleAccounts: 50, getProgramAccounts: 10, getTokenAccountsByOwner: 10, getSignaturesForAddress: 10 };
/** What it was not seen to count lower has 40, as its documentation says. */
const most = (method: string) => LIMITS[method] ?? 40, ALL = 250;
/** The most calls in any 10 seconds. */
const busiest = (times: number[]) => Math.max(0, ...times.map(from => times.filter(at => at >= from && at < from + 10_000).length));

/** One address in front of the server. Each call is `way` ms on its way, and so is its answer. */
function address({ way = 60, says = true } = {}) {
  const time = clock(), arrived: { at: number; method: string }[] = [], refused: string[] = [];
  let underWay = 0, together = 0;
  const wallet = () => {
    const limit = new RpcLimit({ ...PUBLIC_STAND_IN, now: time.now, sleep: time.sleep }), left: { at: number; method: string }[] = [];
    const ask = (method: string, options: Parameters<RpcLimit["run"]>[1] = {}) => limit.run(async () => {
      left.push({ at: time.now(), method });
      together = Math.max(together, ++underWay);
      try {
        await time.sleep(way);
        const now = time.now(), recent = arrived.filter(one => one.at > now - 10_000), mine = recent.filter(one => one.method === method).length;
        const fits = mine < most(method) && recent.length < ALL;
        if (fits) arrived.push({ at: now, method });
        else refused.push(method);
        await time.sleep(way);
        const headers = new Headers(says ? { "x-ratelimit-method-limit": String(most(method)), "x-ratelimit-method-remaining": String(Math.max(0, most(method) - mine - 1)),
          "x-ratelimit-rps-limit": String(ALL), "x-ratelimit-rps-remaining": String(Math.max(0, ALL - recent.length - 1)) } : {});
        limit.observeLeft(headers, method);
        if (!fits) throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too Many Requests", headers } as never);
        return time.now();
      } finally { underWay -= 1; }
    }, { method, ...options });
    const times = (method?: string) => left.filter(one => !method || one.method === method).map(one => one.at);
    return { limit, ask, left, times };
  };
  return { time, wallet, arrived, refused, together: () => together };
}
const METHODS = ["getMultipleAccounts", "getSignaturesForAddress", "getTransaction", "getMultipleAccounts", "getProgramAccounts", "getSignatureStatuses", "getLatestBlockhash", "getAccountInfo", "simulateTransaction"];

describe("Solana's public connection", () => {
  it.each([true, false])("gets a third of what it counts at most, with every wait together (its answers say what is left: %s)", async says => {
    const { time, wallet, refused, together } = address({ says }), one = wallet();
    const waits = ["approved", "bounded", "display", "always"] as const;
    await time.until(Promise.all(Array.from({ length: 360 }, (_, i) => one.ask(METHODS[i % METHODS.length]!, { wait: waits[i % 4]! }))));
    expect(refused).toEqual([]);
    for (const method of new Set(METHODS)) expect(busiest(one.times(method)), method).toBeLessThanOrEqual(Math.floor(most(method) / 3));
    // Without a word of the server its documentation counts: 100 calls.
    expect(busiest(one.times())).toBeLessThanOrEqual(says ? 83 : 33);
    // Each of them needs a connection of its own.
    expect(together()).toBeLessThanOrEqual(5);
  });

  it("has room for three wallets behind one address, and more of them share what is left", async () => {
    for (const wallets of [3, 6]) {
      const { time, wallet, refused, arrived } = address(), all = Array.from({ length: wallets }, wallet);
      await time.until(Promise.all(all.flatMap(one => Array.from({ length: 200 }, (_, i) => one.ask(METHODS[i % METHODS.length]!, { wait: "always" }).catch(() => undefined)))));
      if (wallets === 3) expect(refused).toEqual([]);
      else expect(refused.length / arrived.length).toBeLessThan(0.05);
    }
  });

  it("gets half as many calls after a refusal, and all of them back after some quiet minutes", async () => {
    const { time, wallet } = address(), one = wallet(), wanted = () => Promise.all(Array.from({ length: 40 }, () => one.ask("getMultipleAccounts", { wait: "always" })));
    await time.until(wanted());
    expect(busiest(one.times())).toBe(16);
    await time.until(one.limit.run(async () => { throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "No", headers: new Headers() } as never); }, { method: "getMultipleAccounts" }).catch(() => undefined));
    expect(one.limit.paused).toBe(true);
    await time.until(time.sleep(20_000));
    let from = one.left.length;
    await time.until(wanted());
    expect(busiest(one.times().slice(from))).toBe(8);
    await time.until(time.sleep(5 * 60_000));
    from = one.left.length;
    await time.until(wanted());
    expect(busiest(one.times().slice(from))).toBe(16);
  });

  it("lets a yes go first, and nobody waits because of a method that has to wait for its own turn", async () => {
    const { time, wallet } = address(), one = wallet(), begun = time.now();
    // The history of many addresses: three of them in 11 seconds.
    const history = Promise.all(Array.from({ length: 9 }, () => one.ask("getSignaturesForAddress")));
    const reads = Promise.all(Array.from({ length: 10 }, () => one.ask("getMultipleAccounts")));
    const checks = Promise.all(Array.from({ length: 3 }, () => one.ask("getAccountInfo", { wait: "poll" })));
    const yes = one.ask("sendTransaction", { wait: "approved" });
    await time.until(yes);
    expect(time.now() - begun).toBeLessThan(500);
    await time.until(Promise.all([reads, checks]));
    expect(time.now() - begun).toBeLessThan(4_000);
    await time.until(history);
    expect(time.now() - begun).toBeGreaterThan(20_000);
    expect(busiest(one.times("getSignaturesForAddress"))).toBe(3);
  });

  it("leaves half of its calls to the others when the wallet only checks something by itself, and waits when others took the rest", async () => {
    const { time, wallet } = address(), one = wallet(), begun = time.now(), kinds = ["getAccountInfo", "getTransaction", "getSignatureStatuses", "getEpochInfo", "getBalance"];
    await time.until(Promise.all(Array.from({ length: 60 }, (_, i) => one.ask(kinds[i % 5]!, { wait: "poll" }).catch(() => undefined))));
    expect(busiest(one.times())).toBeLessThanOrEqual(41);
    // Nothing is left of the method. The next call of it comes when that has changed, the other ones go on.
    await time.until(time.sleep(20_000));
    one.limit.observeLeft(new Headers({ "x-ratelimit-method-limit": "50", "x-ratelimit-method-remaining": "0", "x-ratelimit-rps-limit": "250", "x-ratelimit-rps-remaining": "120" }), "getMultipleAccounts");
    const from = time.now(), other = one.ask("getAccountInfo").then(at => at - from), accounts = one.ask("getMultipleAccounts").then(at => at - from);
    expect(await time.until(other)).toBeLessThan(300);
    expect(await time.until(accounts)).toBeGreaterThanOrEqual(11_000);
    expect(begun).toBeLessThan(from);
  });

  it("asks one thing after the other while others hold all connections of the address", async () => {
    const { time, wallet, together } = address({ says: false }), one = wallet(), some = () => time.until(Promise.all(Array.from({ length: 8 }, () => one.ask("getAccountInfo"))));
    one.limit.observeLeft(new Headers({ "x-ratelimit-conn-limit": "40", "x-ratelimit-conn-remaining": "0" }), "getAccountInfo");
    await some();
    expect(together()).toBe(1);
    one.limit.observeLeft(new Headers({ "x-ratelimit-conn-limit": "40", "x-ratelimit-conn-remaining": "22" }), "getAccountInfo");
    await some();
    expect(together()).toBe(5);
  });

  it("reads each answer's limits for the method that was asked", async () => {
    const limit = new RpcLimit(PUBLIC_STAND_IN), send = publicTransport("https://api.mainnet-beta.solana.com", limit), heard: [string | null, string | undefined][] = [];
    const observe = limit.observeLeft.bind(limit);
    limit.observeLeft = (headers, method) => { heard.push([headers.get("x-ratelimit-method-limit"), method]); observe(headers, method); };
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => new Response('{"jsonrpc":"2.0","id":"1","result":1}',
      { headers: { "x-ratelimit-method-limit": init.body.includes("getProgramAccounts") ? "10" : "100" } }));
    for (const method of ["getProgramAccounts", "getLatestBlockhash", "getProgramAccounts"]) await send({ payload: { jsonrpc: "2.0", id: "1", method, params: [] } });
    expect(heard).toEqual([["10", "getProgramAccounts"], ["100", "getLatestBlockhash"], ["10", "getProgramAccounts"]]);
  });

  it("keeps its pace for a wallet that has chosen it itself", () => {
    expect(rpcLimitFor("api.mainnet-beta.solana.com")).toEqual({ ratePerSecond: 1000 / 280, burst: 1 });
  });
});
