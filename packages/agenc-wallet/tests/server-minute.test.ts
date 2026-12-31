// The pace on AgenC's connection against the server's own rule: weighted units of the last 60 seconds, 360 for one address and
// 1,500 for everybody together, and every answer says what is left.
import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError } from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcBusyError, RpcLimit, rpcLimitFor, withClaimPriority } from "../src/rpc-limit.js";
import { marketplaceTransport } from "../src/rpc-transport.js";

/** A clock that jumps to the next thing anybody waits for. */
function clock() {
  let now = 1_000_000;
  const timers: { at: number; wake: () => void }[] = [];
  const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((wake, stop) => {
    timers.push({ at: now + Math.max(1, ms), wake });
    signal?.addEventListener("abort", () => stop(signal.reason as Error), { once: true });
  });
  async function until(work: Promise<unknown>): Promise<void> {
    let settled = false;
    void work.then(() => { settled = true; }, () => { settled = true; });
    for (;;) {
      await new Promise(resolve => setImmediate(resolve));
      if (settled) return;
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift()!;
      now = Math.max(now, next.at);
      next.wake();
    }
  }
  return { now: () => now, sleep, until };
}

/** The server: the units of the last 60 seconds in one window and what is left of it in the headers. A call is `way` ms on its way, and so is the answer. */
function market({ everybody = 0, way = 60 } = {}) {
  const time = clock(), address: number[] = [], refused: number[] = [];
  const count = (units: number) => {
    const at = time.now();
    while (address.length > 0 && address[0]! <= at - 60_000) address.shift();
    const fits = address.length + units <= 360;
    if (fits) for (let i = 0; i < units; i++) address.push(at);
    else refused.push(at);
    return { fits, headers: new Headers({ "x-ratelimit-remaining": String(360 - address.length), "x-agenc-rpc-global-remaining": String(1_500 - everybody - address.length) }) };
  };
  /** One wallet. `ask` sends a call of so many units and says when it left. */
  const wallet = () => {
    const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), now: time.now, sleep: time.sleep }), left: number[] = [];
    const ask = (units: number, options: Parameters<RpcLimit["run"]>[1] = {}) => limit.run(async () => {
      const at = time.now();
      left.push(at);
      await time.sleep(way);
      const { fits, headers } = count(units);
      await time.sleep(way);
      limit.observeLeft(headers);
      if (!fits) throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too Many Requests", headers } as never);
      return at;
    }, options);
    /** So many calls one after the other, as a step makes them. */
    const chain = async (calls: number, options?: Parameters<RpcLimit["run"]>[1]) => {
      const begun = time.now();
      for (let i = 0; i < calls; i++) await ask([1, 2, 2, 1, 3][i % 5]!, options);
      return time.now() - begun;
    };
    return { limit, ask, chain, left };
  };
  return { ...time, address, refused, count, wallet };
}
afterEach(() => { vi.unstubAllGlobals(); });
const longest = (times: number[]) => Math.max(...times.slice(1).map((at, i) => at - times[i]!));

describe("the pace on AgenC's connection", () => {
  it("is quick for a hire after a start, and for a payment after it", async () => {
    const server = market(), { chain, left } = server.wallet(), begun = server.now();
    const at = async (second: number, calls: number) => { await server.sleep(second * 1000 - (server.now() - begun)); return chain(calls); };
    let start = 0, hire = 0, pay = 0;
    // With many jobs a start asks about a hundred times.
    await server.until((async () => { start = await chain(100); hire = await at(30, 35); pay = await at(50, 20); })());
    // As fast as one answer after the other comes back.
    expect(start).toBeLessThan(100 * 130);
    expect(hire).toBeLessThan(35 * 130);
    expect(pay).toBeLessThan(20 * 130);
    expect(left).toHaveLength(155);
    expect(server.refused).toEqual([]);
  });

  it("goes on with a list for as long as it takes and is never refused", async () => {
    const server = market(), { chain, left } = server.wallet();
    let took = 0;
    await server.until(chain(1_000).then(ms => { took = ms; }));
    expect(server.refused).toEqual([]);
    // 1,800 units, 360 of them a minute: 4 minutes and a little at the least.
    expect(took).toBeLessThan(5.5 * 60_000);
    // It gets slower instead of standing still until the minute is over.
    expect(longest(left)).toBeLessThan(3_000);
  });

  it("counts the calls that are still on their way when the answers come late", async () => {
    const server = market({ way: 1_500 }), wallets = [server.wallet(), server.wallet()];
    await server.until(Promise.all(wallets.flatMap(({ chain }) => Array.from({ length: 30 }, () => chain(12)))));
    expect(server.refused).toEqual([]);
  });

  it.each([2, 3])("lets %i computers behind one address be busy all the time without a refusal", async computers => {
    const server = market(), wallets = Array.from({ length: computers }, server.wallet);
    await server.until(Promise.all(wallets.map(({ chain }) => chain(300))));
    expect(server.refused).toEqual([]);
    for (const { left } of wallets) {
      expect(left).toHaveLength(300);
      expect(longest(left)).toBeLessThanOrEqual(5_400);
    }
    // Together they use what there is: 1.8 units a call, 360 a minute.
    const all = wallets.flatMap(({ left }) => left), minutes = (Math.max(...all) - Math.min(...all)) / 60_000;
    expect(computers * 300 * 1.8 / minutes).toBeGreaterThan(280);
  });

  it("asks once in five seconds while another computer holds the whole minute, and is quick when that is over", async () => {
    const server = market(), { chain, left } = server.wallet();
    // An older wallet took 345 of the 360 units a moment ago.
    server.count(300); server.count(45);
    let quick = 0;
    await server.until((async () => {
      await chain(3);
      expect(longest(left)).toBeGreaterThanOrEqual(4_900);
      await server.sleep(60_000);
      await chain(1);
      quick = await chain(30);
    })());
    expect(server.refused).toEqual([]);
    expect(quick).toBeLessThan(30 * 130);
  });

  it("slows down for everybody's sake when all computers together leave little", async () => {
    const quiet = market(), crowded = market({ everybody: 1_400 });
    const [alone, among] = [quiet.wallet(), crowded.wallet()];
    let one = 0, two = 0;
    await quiet.until(alone.chain(40).then(ms => { one = ms; }));
    await crowded.until(among.chain(40).then(ms => { two = ms; }));
    expect(one).toBeLessThan(40 * 130);
    expect(two).toBeGreaterThan(3 * one);
    expect(crowded.address.length).toBeLessThan(100);
  });

  it("keeps its own checks at 1.5 a second, and they wait while somebody's calls stand in line", async () => {
    const server = market(), { ask, left } = server.wallet();
    await server.until(Promise.all(Array.from({ length: 14 }, () => ask(2, { wait: "poll" }))));
    // Eight at once, as at every start, and one each 667 ms after them.
    expect(left.filter(at => at === left[0])).toHaveLength(8);
    expect(left.at(-1)! - left[0]!).toBeCloseTo(6 * 1000 / 1.5, -1);
    // Little is left now. What somebody asks for gets each place there is, and a check gives up after five seconds.
    server.count(360 - 25 - server.address.length);
    await server.until(ask(1));
    const person = Array.from({ length: 4 }, () => ask(1)), check = ask(2, { wait: "poll" }).catch((error: unknown) => error);
    await server.until(Promise.all([...person, check]));
    expect(await check).toBeInstanceOf(RpcBusyError);
    expect(server.refused).toEqual([]);
  });

  it("waits after a refusal, asks once, and goes by the answer", async () => {
    const server = market(), { limit, ask, chain, left } = server.wallet();
    server.count(200); server.count(159);
    await server.until(expect(ask(3)).rejects.toThrow());
    expect(server.refused).toHaveLength(1);
    expect(limit.paused).toBe(true);
    await server.until(server.sleep(60_000));
    expect(limit.paused).toBe(false);
    // Half the pace at first, and a sixth of it back with each quiet minute, as on a person's own connection.
    await server.until(Promise.all(Array.from({ length: 20 }, () => ask(1))));
    expect(left.at(-1)! - left.at(-2)!).toBeCloseTo(1000 / (8 / 2 + 8 / 6), 0);
    await server.until(server.sleep(3 * 60_000));
    let quick = 0;
    await server.until(chain(30).then(ms => { quick = ms; }));
    expect(quick).toBeLessThan(30 * 130);
    expect(server.refused).toHaveLength(1);
  });

  it("asks 8 times at once and then 1.5 times a second as long as the server says nothing", async () => {
    const time = clock(), limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), now: time.now, sleep: time.sleep }), left: number[] = [];
    await time.until(Promise.all(Array.from({ length: 100 }, () => limit.run(async () => { left.push(time.now()); }))));
    expect(left.filter(at => at === left[0]).length).toBeGreaterThanOrEqual(7);
    expect(left[12]! - left[0]!).toBeGreaterThan(2_000);
    for (const at of left) expect(left.filter(other => other > at - 60_000 && other <= at).length).toBeLessThanOrEqual(99);
    expect(longest(left)).toBeLessThan(800);
  });

  it("sends what waits for room in the order it was asked for, also what a window shows", async () => {
    const server = market(), { limit, ask, left } = server.wallet();
    server.count(300); server.count(35);
    await server.until(ask(1));
    const order: number[] = [];
    // Somebody asks anew every 30 ms. The last one waits longer than the ten seconds after which a personal connection leaves it out.
    await server.until(Promise.all([1, 2, 3, 4, 5].map(async id => {
      await server.sleep(id * 30);
      await ask(1, { wait: id === 5 ? "display" : "bounded" });
      order.push(id);
    })));
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(left.at(-1)! - left[0]!).toBeGreaterThan(15_000);
    expect(limit.counts.heldBack).toBe(0);
  });

  it("sends what somebody said yes to before everything that waits for room already", async () => {
    const server = market(), { ask } = server.wallet();
    server.count(300); server.count(35);
    await server.until(ask(1));
    const order: string[] = [], call = async (name: string, wait: "bounded" | "always" | "approved", after = 0) => { await server.sleep(after); await ask(1, { wait }); order.push(name); };
    await server.until(Promise.all([call("a window", "bounded"), call("a deposit", "always"), call("a list", "bounded"), call("a yes", "approved", 100), call("its next step", "approved", 200)]));
    expect(order).toEqual(["a yes", "its next step", "a window", "a deposit", "a list"]);
  });

  it("sends what somebody asked for before everything that is only shown", async () => {
    const server = market(), { ask } = server.wallet();
    server.count(300); server.count(35);
    await server.until(ask(1));
    const order: string[] = [], call = async (name: string, wait: "bounded" | "display" | "approved", after = 0) => { await server.sleep(after); await ask(1, { wait }); order.push(name); };
    await server.until(Promise.all([call("a delivery", "display"), call("another one", "display"), call("a price", "bounded", 100), call("a yes", "approved", 200), call("the balance", "bounded", 300)]));
    expect(order.slice(0, 3)).toEqual(["a yes", "a price", "the balance"]);
    expect(order.slice(3)).toEqual(["a delivery", "another one"]);
  });

  it("keeps a price and the hire after it quick while a window is being filled", async () => {
    const server = market(), { ask, chain } = server.wallet();
    const window = Array.from({ length: 150 }, () => ask(2, { wait: "display" }));
    let price = 0, hire = 0;
    await server.until((async () => {
      await server.sleep(20_000);
      price = await chain(6);
      hire = await chain(32, { wait: "approved" });
    })());
    // One answer after the other, each with one turn of the window before it at the most.
    expect(price).toBeLessThan(6 * 250);
    expect(hire).toBeLessThan(32 * 250);
    await server.until(Promise.all(window));
    expect(server.refused).toEqual([]);
  });

  it("gives what is only shown a turn now and then behind a long list, and what was asked for, too", async () => {
    const server = market(), { ask, chain } = server.wallet(), list = chain(300, { wait: "approved" }), waited: Record<"bounded" | "display", number[]> = { bounded: [], display: [] };
    await server.until((async () => {
      // The quick part of the minute is over.
      await server.sleep(40_000);
      await Promise.all((["bounded", "display"] as const).map(async wait => {
        for (let i = 0; i < 6; i++) { const begun = server.now(); await ask(1, { wait }); waited[wait].push(server.now() - begun); }
      }));
    })());
    // Five seconds, the next turn there is, and the answer.
    for (const times of Object.values(waited)) expect(Math.max(...times)).toBeLessThan(8_000);
    await server.until(list);
    expect(server.refused).toEqual([]);
  });

  it("lets a yes go during a pause, also when others have waited for long", async () => {
    const server = market(), { limit, ask } = server.wallet();
    server.count(300); server.count(35);
    await server.until(ask(1));
    const refused = limit.run(async () => {
      await server.sleep(200);
      throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too Many Requests", headers: new Headers() } as never);
    }).catch(() => undefined);
    const deposit = ask(1, { wait: "always" });
    await server.until(refused);
    await server.until(server.sleep(8_000));
    expect(limit.paused).toBe(true);
    const yes = server.now();
    let left = 0;
    await server.until(ask(1, { wait: "approved" }).then(at => { left = at; }));
    expect(left - yes).toBeLessThan(500);
    expect(limit.paused).toBe(true);
    await server.until(deposit);
  });

  it("sends nothing that waited for room into the pause after a refusal, except what somebody said yes to", async () => {
    const server = market(), { limit, ask, left } = server.wallet();
    server.count(300); server.count(35);
    await server.until(ask(1));
    const refused = limit.run(async () => {
      await server.sleep(200);
      throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too Many Requests", headers: new Headers() } as never);
    }).catch(() => undefined);
    const waits = ask(1).catch((error: unknown) => error), yes = ask(1, { wait: "approved" });
    await server.until(Promise.all([refused, waits, yes]));
    expect(await waits).toBeInstanceOf(RpcBusyError);
    expect(left).toHaveLength(2);
    expect(limit.paused).toBe(true);
  });

  it("takes a cancelled call out of the line at once", async () => {
    const server = market(), { ask, left } = server.wallet();
    server.count(300); server.count(35);
    await server.until(ask(1));
    const gone = new AbortController(), first = ask(1), second = ask(1, { signal: gone.signal }).catch((error: unknown) => error), third = ask(1);
    void server.sleep(300).then(() => gone.abort(new Error("closed")));
    await server.until(Promise.all([first, second, third]));
    expect(await second).toEqual(new Error("closed"));
    expect(left).toHaveLength(3);
  });

  it("hears the count in every answer of the connection, also in one that is refused", async () => {
    let now = 0;
    const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), now: () => now, sleep: async ms => { now += ms; } });
    const answers = [[200, "360"], [429, "0"], [200, "360"]] as const;
    let at = 0;
    vi.stubGlobal("fetch", vi.fn(async () => { const [status, left] = answers[at++]!; return Response.json({ jsonrpc: "2.0", id: 1, result: 1 }, { status, headers: { "X-RateLimit-Remaining": left, "X-AgenC-Rpc-Global-Remaining": "1500" } }); }));
    const send = marketplaceTransport("https://marketplace.agenc.tech/api/rpc", limit), ask = () => send({ payload: { jsonrpc: "2.0", id: 1, method: "getSlot", params: [] } });
    /** How long 30 calls take now. */
    const thirty = async () => { const begun = now; for (let i = 0; i < 30; i++) await limit.run(async () => undefined); return now - begun; };
    await ask();
    expect(await thirty()).toBeLessThan(3_500);
    now += 120_000;
    await expect(ask()).rejects.toThrow();
    expect(await thirty()).toBeGreaterThan(60_000);
    await ask();
    expect(await thirty()).toBeLessThan(3_500);
  });
});

it("puts a noticed order ahead of queued reads and counts all starts in each second", async () => {
  const time = clock();
  const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), ...time });
  const starts: number[] = [];
  const ask = () => limit.run(async () => { starts.push(time.now()); });
  const work = (async () => {
    await Promise.all(Array.from({ length: 8 }, ask));
    const other = ask();
    await withClaimPriority(() => Promise.all(Array.from({ length: 44 }, ask)));
    expect(starts).toHaveLength(52);
    expect(starts.at(-1)! - starts[0]!).toBeLessThan(3_000);
    await other;
  })();
  await time.until(work);
  await work;
  for (let i = 25; i < starts.length; ++i) expect(starts[i]! - starts[i - 25]!).toBeGreaterThanOrEqual(1000);
});

/** The server is short of calls and names no time. */
const short = async () => { throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  { statusCode: 503, message: "Busy", headers: new Headers() } as never); };

it("lets a pressed Take job go on in a pause of our own, and holds what an agent takes by itself", async () => {
  const time = clock();
  const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), ...time });
  await expect(limit.run(short)).rejects.toThrow();
  const at = time.now();
  const alone = withClaimPriority(() => limit.run(async () => time.now(), { wait: "always" }));
  const pressed = withClaimPriority(() => limit.run(async () => time.now(), { wait: "approved" }));
  await time.until(Promise.all([alone, pressed]));
  expect(await pressed - at).toBeLessThan(2_000);
  expect(await alone - at).toBeGreaterThanOrEqual(15_000);
});

it("never holds a pressed payment behind an order that an agent takes by itself", async () => {
  const time = clock();
  const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), ...time });
  await expect(limit.run(short)).rejects.toThrow();
  const at = time.now();
  const alone = withClaimPriority(() => Promise.all(Array.from({ length: 5 }, () => limit.run(async () => time.now(), { wait: "always" }))));
  const payment = limit.run(async () => time.now(), { wait: "approved" });
  await time.until(Promise.all([alone, payment]));
  expect(await payment - at).toBeLessThan(2_000);
  expect(Math.min(...await alone) - at).toBeGreaterThanOrEqual(15_000);
});

it("keeps a pressed Take job behind the time that the server named", async () => {
  const time = clock();
  const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), ...time });
  await expect(limit.run(async () => { throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
    { statusCode: 429, message: "Busy", headers: new Headers({ "retry-after": "18" }) } as never); })).rejects.toThrow();
  const at = time.now();
  const work = withClaimPriority(() => limit.run(async () => time.now(), { wait: "approved" }));
  await time.until(work);
  expect(await work - at).toBeGreaterThanOrEqual(18_000);
});

it("holds a claim for a longer Retry-After even when the ordinary pause has ended", async () => {
  let now = 0;
  const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), now: () => now, sleep: async ms => { now += ms; } });
  await expect(limit.run(async () => { throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
    { statusCode: 503, message: "Busy", headers: new Headers({ "retry-after": "180" }) } as never); })).rejects.toThrow();
  now = 121_000;
  await expect(withClaimPriority(() => limit.run(async () => now, { wait: "idle" }))).rejects.toBeInstanceOf(RpcBusyError);
  const next = withClaimPriority(() => limit.run(async () => now, { wait: "approved" }));
  expect(await next).toBeGreaterThanOrEqual(180_000);
});
