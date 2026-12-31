// How the wallet talks to a Solana endpoint that turns away anyone who asks
// too fast: it keeps to the endpoint's pace, and after a "too many requests"
// pauses every call before anything is asked again (0.1.20).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendTransactionMessageInstruction,
  createTransactionMessage,
  createNoopSigner,
  compileTransaction,
  address,
  type SignatureBytes,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SolanaError,
  type RpcTransport,
} from "@solana/kit";
import { AgencError } from "@tetsuo-ai/marketplace-sdk";
import { createRpcChain, isNetworkTrouble, limitedTransport, pollRead, readFor, UnsentSends } from "../src/chain.js";
import { inTransportScope } from "../src/transport-scope.js";
import { approvedSend, newDispatch, PreflightRefusal, signedRpc } from "../src/approved-send.js";
import { POLL_PATIENCE_MS, RpcBusyError, RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { PollPolicy } from "../src/poll-policy.js";
import { WalletError } from "../src/errors.js";

function refused(status: number, retryAfter?: string): SolanaError {
  return new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    statusCode: status,
    message: status === 429 ? "Too Many Requests" : "Refused",
    headers: new Headers(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
  } as never);
}

/**
 * A clock that stands still until everything is waiting, then jumps to the
 * next thing anybody is waiting for; and an endpoint that follows a script.
 */
function setup(script: Array<number | "ok"> = []) {
  let now = 0;
  const timers: Array<{ at: number; wake: () => void }> = [];
  const starts: Array<{ id: unknown; at: number }> = [];
  const base = (async (config: { payload: unknown }) => {
    starts.push({ id: (config.payload as { id: unknown }).id, at: now });
    const next = script.shift() ?? "ok";
    if (next !== "ok") throw refused(next);
    return { result: (config.payload as { id: unknown }).id };
  }) as unknown as RpcTransport;
  const options = {
    now: () => now,
    sleep: (ms: number) =>
      new Promise<void>((wake) => {
        timers.push({ at: now + ms, wake });
      }),
    jitter: () => 0,
  };
  const call = (transport: RpcTransport, id: number) =>
    transport({ payload: { id } }) as Promise<{ result: number }>;
  /** Let `work` finish, moving the clock on whenever nothing else can happen. */
  async function run<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    const outcome = work.then(
      (value) => {
        settled = true;
        return { value };
      },
      (error: unknown) => {
        settled = true;
        return { error };
      },
    );
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      if (settled) break;
      if (timers.length === 0) throw new Error("nothing is waiting and nothing finished");
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift()!;
      now = Math.max(now, next.at);
      next.wake();
    }
    const result = await outcome;
    if ("error" in result) throw result.error;
    return result.value;
  }
  return { starts, base, options, call, run, stall: (ms: number) => { now += ms; } };
}

/** A limit on the stand-still clock of `setup`. */
function limited(options: ReturnType<typeof setup>["options"], pace: Partial<ConstructorParameters<typeof RpcLimit>[0]> = {}) {
  return new RpcLimit({ ratePerSecond: Infinity, burst: 1, now: options.now, sleep: options.sleep, ...pace });
}

describe("a paced endpoint", () => {
  it("starts requests a set time apart, in the order they were made", async () => {
    const { starts, base, options, call, run } = setup();
    const transport = limitedTransport(base, limited(options, rpcLimitFor("rpc.example", 280)));

    const answers = await run(Promise.all([1, 2, 3, 4].map((id) => call(transport, id))));

    expect(answers.map((answer) => answer.result)).toEqual([1, 2, 3, 4]);
    expect(starts).toEqual([
      { id: 1, at: 0 },
      { id: 2, at: 280 },
      { id: 3, at: 560 },
      { id: 4, at: 840 },
    ]);
  });

  it("leaves two spare calls in every rolling second on a personal 10/s RPC", async () => {
    const { starts, base, options, call, run } = setup();
    const endpoint: RpcTransport = async config => {
      if (starts.filter(s => s.at > options.now() - 1_000).length >= 10) throw refused(429);
      return base(config);
    };
    const transport = limitedTransport(endpoint, limited(options, rpcLimitFor("rpc.example")));
    await run(Promise.all(Array.from({ length: 60 }, (_, id) => call(transport, id))));
    starts.forEach(({ at }, i) => expect(at).toBeCloseTo(Math.max(0, i - 1) * 1000 / 6));
    for (const { at } of starts)
      expect(starts.filter(s => s.at >= at - 1_000 && s.at <= at).length).toBeLessThanOrEqual(8);
  });

  it("gives a payment the next turn ahead of queued personal RPC display reads", async () => {
    const { starts, base, options, run } = setup();
    const transport = limitedTransport(base, limited(options, rpcLimitFor("rpc.example")));
    const display = (id: number) => readFor("display", () => transport({ payload: { method: "getBalance", id } }));
    const reads = Array.from({ length: 8 }, (_, id) => display(id));
    const payment = approvedSend(() => transport({ payload: { method: "sendTransaction", id: "payment" } }),
      () => 400 - options.now());
    const results = await run(Promise.allSettled([...reads, payment]));
    expect(starts[2]?.id).toBe("payment");
    expect(starts[2]?.at).toBe(0);
    expect(results.every(result => result.status === "fulfilled")).toBe(true);
    expect(starts).toHaveLength(9);
  });

  it("checks expiry after winning a personal RPC turn and before handing over a signed payment", async () => {
    const { starts, base, options, stall } = setup();
    const transport = limitedTransport(base, limited(options, rpcLimitFor("rpc.example")));
    const display = readFor("display", () => transport({ payload: { method: "getBalance", id: "screen" } }));
    const payment = approvedSend(() => signedRpc.run({}, () =>
      transport({ payload: { method: "sendTransaction", id: "payment" } })), () => 5 - options.now());
    // Both turns are free. The signed request still has an asynchronous handoff.
    await Promise.resolve();
    stall(5);
    const results = await Promise.allSettled([display, payment]);
    expect(starts.map(call => call.id)).toEqual(["screen"]);
    expect(results[1]?.status).toBe("rejected");
  });

  it("halves a personal connection down to two and adds one per quiet minute", async () => {
    let now = 0;
    const limit = new RpcLimit({ ...rpcLimitFor("rpc.example"), now: () => now, sleep: async ms => { now += ms; } });
    const pass = () => limit.run(async () => now);
    const refuse = (status: number) => limit.run(async () => { throw refused(status); });
    const gap = async () => {
      await pass();
      const last = await pass();
      return await pass() - last;
    };
    await expect(refuse(429)).rejects.toThrow();
    expect(limit.pausedUntil).toBe(15_000);
    now = limit.pausedUntil;
    expect(await gap()).toBeCloseTo(1000 / 3);
    now = 55_000;
    await expect(refuse(503)).rejects.toThrow();
    now = 100_000;
    expect(await gap()).toBeCloseTo(500);
    for (const [minute, rate] of [3, 4, 5, 6, 6].entries()) {
      now = 55_000 + (minute + 1) * 60_000;
      expect(await gap()).toBeCloseTo(1000 / rate);
    }
  });

  it("keeps the normal pace after a daily refusal and on a public connection", async () => {
    for (const host of ["rpc.example", "marketplace.agenc.tech", "api.mainnet-beta.solana.com"]) {
      let now = 86_400_000 - 20_000;
      const limit = new RpcLimit({ ...rpcLimitFor(host), now: () => now, sleep: async ms => { now += ms; } });
      const error = refused(429, "20");
      if (host === "rpc.example") {
        (error.context as { headers: Headers }).headers.set("x-agenc-rpc-daily-remaining", "0");
        (error.context as { headers: Headers }).headers.set("x-agenc-rpc-daily-reset", "86400");
      }
      await expect(limit.run(async () => { throw error; })).rejects.toThrow();
      now = limit.pausedUntil;
      const start = await limit.run(async () => now);
      const next = await limit.run(async () => now);
      expect(next - start).toBeCloseTo(host === "rpc.example" ? 1000 / 6 : host === "marketplace.agenc.tech" ? 1000 / 4 : 280);
    }
  });

  it("counts a refused burst once and paces approved turns even during the pause", async () => {
    const { options, run, stall } = setup();
    const limit = limited(options, rpcLimitFor("rpc.example"));
    const refuse = () => limit.run(async () => { throw refused(429); });
    await run(Promise.allSettled([refuse(), refuse()]));
    expect(limit.counts).toMatchObject({ refused: 2, pauses: 1 });
    const pass = () => limit.run(async () => options.now(), { wait: "approved" });
    const first = await run(pass());
    expect(await run(pass()) - first).toBeCloseTo(1000 / 3);
    await expect(limit.run(async () => 1, { wait: "poll" })).rejects.toThrow(RpcBusyError);
    stall(5 * 60_000);
    const after = await run(pass());
    for (let i = 0; i < 3; i++) expect(await run(pass())).toBeCloseTo(after);
    expect(await run(pass()) - after).toBeCloseTo(1000 / 6);
  });

  it("does not flush overdue timers as a burst after sleep", async () => {
    const { starts, base, options, call, run, stall } = setup();
    const transport = limitedTransport(base, limited(options, rpcLimitFor("rpc.example")));
    const work = Promise.all(Array.from({ length: 30 }, (_, id) => call(transport, id)));
    await new Promise(resolve => setImmediate(resolve));
    stall(5_000);
    await run(work);
    expect(starts).toHaveLength(30);
    for (const { at } of starts)
      expect(starts.filter(s => s.at > at - 1_000 && s.at <= at).length).toBeLessThanOrEqual(8);
  });

  it("gives a press four immediate personal turns then keeps six per second", async () => {
    const { starts, base, options, call, run } = setup();
    const transport = limitedTransport(base, limited(options, rpcLimitFor("rpc.example")));
    await run(approvedSend(() => Promise.all([1, 2, 3, 4, 5].map(id => call(transport, id)))));
    expect(starts.slice(0, 4).map(entry => entry.at)).toEqual([0, 0, 0, 0]);
    expect(starts[4]!.at).toBeGreaterThanOrEqual(166);
  });

  it("still honors an explicit zero gap", async () => {
    const { starts, base, options, call, run } = setup();
    const transport = limitedTransport(base, limited(options, rpcLimitFor("rpc.example", 0)));
    await run(Promise.all([1, 2, 3].map((id) => call(transport, id))));
    expect(starts.map((entry) => entry.at)).toEqual([0, 0, 0]);
  });

  it("is the pace a connection gets from its host", () => {
    // What AgenC's server says is left sets the pace below this (server-minute.test.ts).
    expect(rpcLimitFor("marketplace.agenc.tech")).toMatchObject({ ratePerSecond: 8, burst: 8, adaptive: true, counted: true });
    expect(rpcLimitFor("api.mainnet-beta.solana.com").ratePerSecond).toBeCloseTo(1000 / 280);
    expect(rpcLimitFor("rpc.example")).toMatchObject({ ratePerSecond: 6, burst: 2 });
    expect(rpcLimitFor("marketplace.agenc.tech", 0).ratePerSecond).toBe(Infinity);
  });
});

describe("daily send reserve", () => {
  function datedReserve() {
    const start = Date.UTC(2026, 11, 17, 12);
    const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1, now: () => start + 10_000 });
    const note = (remaining: number, second: number) => limit.observeReserve(new Headers({
      "x-agenc-rpc-reserve-remaining": String(remaining), date: new Date(start + second * 1000).toUTCString(),
    }));
    return { limit, note };
  }

  it("recognizes a top-up in the next second, even when sends were paused", () => {
    const { limit, note } = datedReserve();
    note(61, 0);
    expect(limit.savingReserve).toBe(false);
    note(30, 1);
    expect(limit.savingReserve).toBe(true);
    note(300, 2);
    expect(limit.reserveRemaining).toBe(300);
    expect(limit.savingReserve).toBe(false);
    expect(limit.sendPause).toBeUndefined();
    note(2, 3);
    expect(limit.sendPause).toBeDefined();
    note(300, 4);
    expect(limit.savingReserve).toBe(false);
    expect(limit.sendPause).toBeUndefined();
  });

  it("takes the minimum for racing or older answers without moving the latest second back", () => {
    const { limit, note } = datedReserve();
    note(30, 3);
    note(300, 3);
    note(300, 1);
    expect(limit.reserveRemaining).toBe(30);
    note(2, 1);
    note(300, 2);
    expect(limit.reserveRemaining).toBe(2);
    expect(limit.sendPause).toBeDefined();
  });

  it("reads successful responses and a bodyless refusal without losing precision or changing the client", async () => {
    const reset = Date.UTC(2026, 11, 18);
    let now = reset - 60_000;
    const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1, now: () => now });
    const url = "https://marketplace.agenc.tech/api/rpc?client=fixture";
    const headers = (remaining: string) => ({
      "X-AgenC-Rpc-Reserve-Remaining": remaining, "X-AgenC-Rpc-Daily-Remaining": "3000",
      "X-AgenC-Rpc-Daily-Reset": String(reset / 1000),
    });
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('{"jsonrpc":"2.0","id":"1","result":{"context":{"slot":1},"value":9007199254740993}}',
        { headers: headers("30") }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { ...headers("0"), "Retry-After": "60" } }));
    vi.stubGlobal("fetch", fetch);
    try {
      const chain = createRpcChain({ network: "mainnet", rpcUrl: url, limit });
      const account = address("11111111111111111111111111111111");
      expect(await chain.getBalance(account)).toBe(9007199254740993n);
      expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: "POST" }));
      expect(chain.savingReserve).toBe(true);
      expect(chain.sendPause).toBeUndefined();
      const local = new Date(reset).toLocaleString(undefined, {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
      });
      expect(chain.savingNotice).toEqual({ resetAt: reset, message:
        `Off offer until ${local} (00:00 UTC). Today's send limit is almost used up, and the rest is kept for jobs and payments. Wait or use your own RPC in Settings > Market.` });
      await expect(chain.getBalance(account)).rejects.toMatchObject({ code: "NETWORK" });
      expect(chain.sendPause?.resetAt).toBe(reset);
      expect(chain.sendPause?.message).toContain(`Payments and sends are paused until ${local} (00:00 UTC). Wait or use your own RPC in Settings > Market.`);
      await expect(chain.quoteFee!(getAddressDecoder().decode(new Uint8Array(32).fill(3)), [{ programAddress: account }]))
        .rejects.toThrow(/Payments and sends/);
      expect(fetch).toHaveBeenCalledTimes(2);
      limit.observeReserve(new Headers(headers("200")));
      expect(limit.reserveRemaining).toBe(0);
      now = reset;
      limit.observeReserve(new Headers(headers("0")));
      expect(limit.reserveRemaining).toBeUndefined();
      expect(chain.sendPause).toBeUndefined();
      expect(chain.savingNotice).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });

  it("saves low units for first sends and confirmation, keeping read-only probes available", async () => {
    const { options, base, starts } = setup();
    const limit = limited(options);
    const note = (n: string) => limit.observeReserve(new Headers({ "x-agenc-rpc-reserve-remaining": n }));
    limit.observeReserve(new Headers({ "x-agenc-rpc-daily-remaining": "0" }));
    for (const n of ["", "-1", "3.5", "bad"]) note(n);
    expect(limit.reserveRemaining).toBeUndefined();
    note("12");
    const rpc = limitedTransport(base, limit);
    const call = (id: number, method: string, opts = {}) => rpc({ payload: { method, params: ["fixture", opts], id } });
    await expect(call(0, "sendTransaction", { skipPreflight: true })).rejects.toThrow(/extra copy/);
    await call(1, "simulateTransaction");
    await call(2, "sendTransaction");
    note("2");
    await expect(call(3, "simulateTransaction")).rejects.toThrow(/send limit/);
    await call(4, "getSignatureStatuses");
    await call(5, "simulateTransaction", { accounts: { addresses: [] } });
    expect(starts.map(s => s.id)).toEqual([1, 2, 4, 5]);
  });
});

describe("an endpoint that is too busy", () => {
  it("does not use a fee fallback or start another probe after a fee history refusal", async () => {
    const calls: string[] = [];
    const transport: RpcTransport = async ({ payload }) => {
      const { method, id } = payload as { method: string; id: string };
      calls.push(method);
      if (method === "getRecentPrioritizationFees") throw refused(429);
      return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: { unitsConsumed: 100, err: null } } } as never;
    };
    const chain = createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.example", transport });
    const quote = () => chain.quoteFee!(getAddressDecoder().decode(new Uint8Array(32).fill(3)),
      [{ programAddress: address("11111111111111111111111111111111") }]);
    await expect(quote()).rejects.toBeInstanceOf(SolanaError);
    await expect(quote()).rejects.toBeInstanceOf(RpcBusyError);
    expect(calls).toEqual(["simulateTransaction", "getRecentPrioritizationFees"]);
  });

  it("uses only marketplace RPC polling headers, including refusals, without changing presence", async () => {
    const polls = new PollPolicy();
    polls.set({ visible: false, looking: false });
    const headers = { "x-agenc-background-polling": "0", "x-agenc-poll-wallet-tick-seconds": "200",
      "x-agenc-poll-history-seconds": "800" };
    const ok = (fields: Record<string, string>) => Response.json({
      jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: 42 },
    }, { headers: fields });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(ok(headers)).mockResolvedValueOnce(ok(headers))
      .mockResolvedValueOnce(ok({ "x-agenc-poll-wallet-tick-seconds": "0", "x-agenc-poll-history-seconds": "bad",
        "x-agenc-background-polling": "unknown" }))
      .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { "x-agenc-poll-wallet-tick-seconds": "8000" } })));
    try {
      const read = (rpcUrl: string) => createRpcChain({ network: "mainnet", rpcUrl, polls });
      const key = address("11111111111111111111111111111111");
      await read("https://rpc.example").getBalance(key);
      expect(polls.busyTickMs()).toBe(60_000);
      const chain = read("https://marketplace.agenc.tech/api/rpc");
      for (let i = 0; i < 2; i++) {
        expect(await chain.getBalance(key)).toBe(42n);
        expect(polls.busyTickMs()).toBe(200_000);
        expect(polls.idleTickMs()).toBe(800_000);
        expect(polls.historyRecheckMs()).toBe(4_800_000);
        expect(polls.idlePassAllowed()).toBe(false);
        expect(polls.settings.looking).toBe(false);
      }
      await expect(chain.getBalance(key)).rejects.toMatchObject({ code: "NETWORK" });
      expect(polls.busyTickMs()).toBe(900_000);
      expect(polls.backingOff()).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([[true, 300], [true, 30], [false, 300]] as const)(
    "distinguishes a marketplace daily refusal (daily %s, %i seconds to reset)", async (daily, seconds) => {
      const reset = Date.UTC(2026, 11, 13);
      let now = reset - seconds * 1000 + 500;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const error = daily
        ? { code: "MARKETPLACE_RPC_DAILY_LIMIT_REACHED", scope: "client", resetAt: new Date(reset).toISOString() }
        : { code: "MARKETPLACE_RPC_RATE_LIMITED" };
      // Both proxy responses carry daily counters. Kit passes just the status and headers to the limiter.
      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(Response.json({ error }, { status: 429, headers: {
          "Retry-After": daily ? String(seconds) : "2",
          "X-AgenC-Rpc-Daily-Limit": "50000",
          "X-AgenC-Rpc-Daily-Remaining": "0",
          "X-AgenC-Rpc-Daily-Reset": String(reset / 1000),
        } }))
        .mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 2, result: { context: { slot: 1 }, value: 42 } })));
      try {
        const polls = new PollPolicy();
        const chain = createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.example", polls });
        const account = address("11111111111111111111111111111111");
        await expect(chain.getBalance(account)).rejects.toMatchObject({ code: "NETWORK" });
        expect(polls.backingOff()).toBe(true);
        if (seconds > 120) {
          now += 120_000;
          expect(chain.rpcPaused).toBe(false);
          await expect(chain.getBalance(account)).resolves.toBe(42n);
        }
        expect(polls.held()).toBe(daily);
        expect(polls.backingOff()).toBe(daily);
        if (daily) expect(polls.heldUntil).toBe(reset);
        now = reset;
        expect(polls.backingOff()).toBe(false);
      } finally {
        clock.mockRestore();
        vi.unstubAllGlobals();
      }
    });

  // W1 (0.1.20): a refused call was asked again up to six times (0.5 s, 1 s, 2 s...), and
  // the layers above asked again too. Now nothing is asked again here, and the whole
  // connection pauses: 15 s, doubling to 2 minutes.
  it("is not asked again by this layer: the refusal goes to the caller, once", async () => {
    const { starts, base, options, call, run } = setup([429]);
    const transport = limitedTransport(base, limited(options));
    const error = await run(call(transport, 7)).then(() => null, (cause: unknown) => cause);
    expect(isNetworkTrouble(error)).toBe(true);
    expect(starts).toEqual([{ id: 7, at: 0 }]);
  });

  it("pauses everything 15 s after a refusal, doubling on each refusal that follows, up to 2 minutes", async () => {
    const { starts, base, options, call, run } = setup([429, 429, 503, 429, 429, 429, "ok", 429]);
    const limit = limited(options, { maxWaitMs: Infinity });
    const transport = limitedTransport(base, limit);
    for (let id = 1; id <= 8; id++) await run(call(transport, id)).catch(() => null);
    expect(starts.map((entry) => entry.at)).toEqual([
      0, 15_000, 45_000, 105_000, 225_000, 345_000, 465_000,
      // An answer came between: the next refusal starts again at 15 s.
      465_000,
    ]);
    expect(limit.pausedUntil).toBe(480_000);
    expect(limit.counts).toMatchObject({ sent: 8, refused: 7, pauses: 7 });
  });

  it("is given the time it asks for, up to 2 minutes", async () => {
    const { starts, base, options, call, run } = setup();
    let first = true;
    const picky = (async (config: { payload: unknown }) => {
      if (first) {
        first = false;
        throw refused(429, "30");
      }
      return base(config as never);
    }) as unknown as RpcTransport;
    const transport = limitedTransport(picky, limited(options, { maxWaitMs: Infinity }));
    await run(call(transport, 1)).catch(() => null);
    await run(call(transport, 2));
    expect(starts).toEqual([{ id: 2, at: 30_000 }]);
  });

  it("makes every other call wait as well, then keeps the pace with an empty bucket", async () => {
    const { starts, base, options, call, run } = setup([429]);
    const transport = limitedTransport(base, limited(options, { ...rpcLimitFor("marketplace.agenc.tech"), maxWaitMs: Infinity }));
    const results = await run(Promise.all([1, 2, 3, 4].map((id) => call(transport, id).catch(() => null))));
    // The first is refused at 0 and not asked again. The other three were queued in the
    // same burst; they already went out with it, so only calls made later wait.
    expect(results[0]).toBeNull();
    const later = await run(Promise.all([5, 6, 7].map((id) => call(transport, id))));
    expect(later.map((answer) => answer.result)).toEqual([5, 6, 7]);
    const times = starts.filter((entry) => (entry.id as number) >= 5).map((entry) => entry.at);
    expect(times[0]).toBeGreaterThanOrEqual(15_000);
    // Half of AgenC's 8 a second.
    expect(times[1]! - times[0]!).toBeCloseTo(250, 0);
    expect(times[2]! - times[1]!).toBeCloseTo(250, 0);
  });

  it("refuses at once, unsent, a read while a pause has more than 10 s to go; a send waits", async () => {
    const { starts, base, options, run } = setup([429]);
    const transport = limitedTransport(base, limited(options));
    const ask = (id: number, method: string) => transport({ payload: { id, method } } as never) as Promise<{ result: number }>;
    await run(ask(1, "getBalance")).catch(() => null);
    const read = await run(ask(2, "getBalance")).then(() => null, (cause: unknown) => cause);
    expect(read).toBeInstanceOf(RpcBusyError);
    expect(isNetworkTrouble(read)).toBe(true);
    expect(await run(ask(3, "sendTransaction"))).toEqual({ result: 3 });
    expect(starts).toEqual([{ id: 1, at: 0 }, { id: 3, at: 15_000 }]);
  });

  it("does not lengthen the pause for a refusal of a call sent before it began", async () => {
    const { starts, base, options, call, run } = setup([429, 429, 429]);
    const limit = limited(options, { maxWaitMs: Infinity });
    const transport = limitedTransport(base, limit);
    await run(Promise.all([1, 2, 3].map((id) => call(transport, id).catch(() => null))));
    expect(starts.map((entry) => entry.at)).toEqual([0, 0, 0]);
    expect(limit.pausedUntil).toBe(15_000);
    expect(limit.counts.pauses).toBe(1);
  });

  it("passes a plain no straight through", async () => {
    for (const status of [400, 401, 403, 500]) {
      const { starts, base, options, call, run } = setup([status]);
      const limit = limited(options);
      const transport = limitedTransport(base, limit);
      await expect(run(call(transport, 1))).rejects.toBeInstanceOf(SolanaError);
      expect(starts).toHaveLength(1);
      expect(limit.pausedUntil).toBe(Number.NEGATIVE_INFINITY);
    }
  });
});

describe("telling a busy network from a no", () => {
  it("sees through the errors wrapped around it", () => {
    const wrapped = new AgencError("Transaction failed: HTTP error (429): Too Many Requests", {
      code: null,
      errorName: null,
      logs: [],
      signature: null,
      cause: refused(429),
    });
    expect(isNetworkTrouble(wrapped)).toBe(true);
    expect(isNetworkTrouble(new WalletError("NETWORK", "x", { cause: refused(503) }))).toBe(true);
    expect(isNetworkTrouble(new TypeError("fetch failed"))).toBe(true);
    expect(isNetworkTrouble(new Error("x", { cause: new Error("socket hang up") }))).toBe(true);
  });

  it("does not mistake an answer for trouble", () => {
    const program = new AgencError("custom program error: 0x1770", {
      code: 0x1770,
      errorName: "ListingChanged",
      logs: [],
      signature: null,
    });
    expect(isNetworkTrouble(program)).toBe(false);
    expect(isNetworkTrouble(refused(400))).toBe(false);
    expect(isNetworkTrouble(refused(403))).toBe(false);
    // A sentence written for a person is not a diagnosis.
    expect(isNetworkTrouble(new WalletError("NETWORK", "The network could not be reached."))).toBe(false);
    expect(isNetworkTrouble("fetch failed")).toBe(false);
    expect(isNetworkTrouble(null)).toBe(false);
  });
});

describe("reading many accounts", () => {
  function counter(short = false, limit?: RpcLimit) {
    type ReadCall = { method: string; params: [string | string[], unknown] };
    const batches: ReadCall[] = [];
    const keys = Array.from({ length: 101 }, (_, i) => getAddressDecoder().decode(new Uint8Array(32).fill(i + 1)));
    const chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0, ...(limit && { limit }),
      transport: async ({ payload }) => {
        const { method, params, id } = payload as ReadCall & { id: string };
        const group = Array.isArray(params[0]) ? params[0] : [params[0]];
        batches.push({ method, params });
        const rows = group.map(key => key === keys[1] ? null : {
          owner: keys[0], executable: false, lamports: keys.findIndex(k => k === key) + 1,
          data: [Buffer.from(key).toString("base64"), "base64"],
        });
        const value = method === "getAccountInfo" ? rows[0] : short ? rows.slice(1) : rows;
        return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } } as never;
      } });
    return { batches, keys, chain };
  }

  it("batches concurrent account lookups before pacing and isolates later observations", async () => {
    const { chain, batches, keys } = counter();
    const [data, info, rows] = await Promise.all([chain.readAccount(keys[0]!), chain.readAccountInfo(keys[0]!),
      Promise.all(keys.map(key => chain.readRawAccount(key)))]);
    const count = Math.ceil(keys.length / 8);
    expect(batches.map(call => call.params[0])).toEqual(Array.from({ length: count }, (_, i) => keys.slice(i * 8, i * 8 + 8)));
    expect(info).toMatchObject({ owner: keys[0], executable: false, lamports: 1n, data });
    data![0] = 0;
    expect(info!.data[0]).not.toBe(0);
    expect(rows[1]).toBeNull();
    expect(rows.at(-1)).toMatchObject({ lamports: 101n });
    await chain.readAccount(keys[0]!);
    expect(batches).toHaveLength(count + 1);
  });

  it("keeps strict account decoding and one fresh observation per claim step", async () => {
    const { chain, batches, keys } = counter();
    const group = keys.slice(0, 5);
    for (let i = 0; i < 2; i++) {
      const rows = await chain.readClaimAccounts!(group);
      expect(rows[0]).toMatchObject({ owner: keys[0], executable: false, lamports: 1n });
      expect(rows[1]).toBeNull();
    }
    expect(batches.map(call => call.params[0])).toEqual([group, group]);
    const bad = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
      transport: async () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value:
        group.map(() => ({ owner: keys[0], executable: false, lamports: 1, data: ["%%%", "base64"] })) } }) as never });
    await expect(bad.readClaimAccounts!(group)).rejects.toThrow();
  });

  it("keeps nine concurrent reads within the settlement reserve as eight plus one", async () => {
    const { chain, batches, keys } = counter();
    await Promise.all(keys.slice(0, 9).map(key => chain.readRawAccount(key)));
    const config = { commitment: "confirmed", encoding: "base64" };
    expect(batches).toStrictEqual([
      { method: "getMultipleAccounts", params: [keys.slice(0, 8), config] },
      { method: "getAccountInfo", params: [keys[8], config] },
    ]);
  });

  it("merges poll reads up to 100 without absorbing a concurrent owner read", async () => {
    const { chain, batches, keys } = counter();
    const [rows, owner] = await Promise.all([
      pollRead(() => Promise.all(keys.map(key => chain.readRawAccount(key)))),
      chain.readRawAccount(keys[0]!),
    ]);
    expect(batches.map(call => call.params[0])).toEqual([keys.slice(0, 100), keys[100], keys[0]]);
    expect(rows[0]).toEqual(owner);
    expect(rows[1]).toBeNull();
    expect(rows.at(-1)?.lamports).toBe(101n);
  });

  it("isolates wide display reads from the same keys in an action", async () => {
    const { chain, batches, keys } = counter();
    const group = keys.slice(0, 19);
    const read = () => Promise.all(group.map(key => chain.readRawAccount(key)));
    const [display, action] = await Promise.all([readFor("display", read), read()]);
    expect(batches.map(call => call.params[0])).toEqual([group, group.slice(0, 8), group.slice(8, 16), group.slice(16)]);
    expect(action).toEqual(display);
  });

  it("bounds explicit action batches too and preserves the minimum slot on every part", async () => {
    const { chain, batches, keys } = counter();
    const group = keys.slice(0, 19);
    const rows = await readFor("action", () => chain.readRawAccounts(group, 123));
    const config = { commitment: "confirmed", encoding: "base64", minContextSlot: 123 };
    expect(batches).toStrictEqual([group.slice(0, 8), group.slice(8, 16), group.slice(16)].map(part =>
      ({ method: "getMultipleAccounts", params: [part, config] })));
    expect(rows.map(row => row?.lamports ?? null)).toEqual(group.map((_, i) => i === 1 ? null : BigInt(i + 1)));
  });

  it("fits a request in one batch until the connection needs its reserve", async () => {
    const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1 });
    const { chain, batches, keys } = counter(false, limit);
    const group = keys.slice(0, 17);
    const read = () => readFor("request", () => chain.readRawAccounts(group, 123));
    const first = await read();
    limit.observeReserve(new Headers({ "x-agenc-rpc-reserve-remaining": "1" }));
    expect(await read()).toEqual(first);
    expect(batches.map(row => row.params[0])).toEqual([group, group.slice(0, 8), group.slice(8, 16), group.slice(16)]);
  });

  it("uses a data slice only for background balances", async () => {
    const { chain, batches, keys } = counter();
    const group = keys.slice(0, 10);
    const panel = await chain.getBalances(group);
    const balances = await readFor("action", () => chain.getBalances(group));
    const config = { commitment: "confirmed", encoding: "base64" };
    expect(batches.map(call => call.params)).toStrictEqual([
      [group, { ...config, dataSlice: { offset: 0, length: 0 } }],
      [group.slice(0, 8), config], [group.slice(8), config],
    ]);
    expect(balances).toEqual(panel);
    expect(balances[1]).toBe(0n);
  });

  it("never splits or treats a short batch as missing accounts", async () => {
    const { chain, batches, keys } = counter(true);
    const answers = await Promise.allSettled(keys.slice(0, 3).map(key => chain.readAccount(key)));
    expect(answers.map(r => r.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(batches).toHaveLength(1);
  });

  it("keeps polls and separately cancellable reads out of an owner's batch", async () => {
    const { chain, batches, keys } = counter();
    const request = () => chain.readAccount(keys[0]!);
    const scoped = () => inTransportScope({ signal: new AbortController().signal, sending() {}, confirmed() {} }, request);
    await Promise.all([request(), request(), pollRead(request), scoped(), scoped()]);
    expect(batches).toHaveLength(4);
  });

  it("asks for at most a hundred at a time and keeps the order", async () => {
    const asked: string[][] = [];
    const transport = (async (config: { payload: { id: unknown; method: string; params: unknown[] } }) => {
      const { id, method, params } = config.payload;
      expect(method).toBe("getMultipleAccounts");
      const addresses = params[0] as string[];
      asked.push(addresses);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          context: { slot: 1 },
          value: addresses.map((address, index) =>
            index % 2 === 1
              ? null
              : {
                  data: [Buffer.from(address.slice(0, 4)).toString("base64"), "base64"],
                  executable: false,
                  lamports: 7,
                  owner: "11111111111111111111111111111111",
                  rentEpoch: 0,
                  space: 4,
                },
          ),
        },
      };
    }) as unknown as RpcTransport;
    const chain = createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.example", transport, minRequestGapMs: 0 });
    const addresses = Array.from({ length: 150 }, (_, index) =>
      getAddressDecoder().decode(new Uint8Array(32).fill(index + 1)),
    );
    const accounts = await chain.readRawAccounts(addresses);
    expect(asked.map((batch) => batch.length)).toEqual([100, 50]);
    expect(accounts).toHaveLength(150);
    expect(accounts[1]).toBeNull();
    expect(accounts[100]).toEqual({
      data: new Uint8Array(Buffer.from(addresses[100]!.slice(0, 4))),
      owner: "11111111111111111111111111111111",
      lamports: 7n,
      executable: false,
    });
  });
});

// On 0.1.34 (2026-12-18) 265 of a wallet's 651 requests in ten minutes read the clock, each one by itself.
describe("the chain's clock", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** A connection whose clock answers when the test says so. */
  function clock() {
    const asked: ((answer: number | Error) => void)[] = [];
    const chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid",
      limit: new RpcLimit({ ratePerSecond: Infinity, burst: 1, now: () => 0 }),
      transport: ({ payload }) => new Promise((resolve, reject) => {
        asked.push(answer => {
          if (answer instanceof Error) return reject(answer);
          const data = Buffer.alloc(40);
          data.writeBigInt64LE(BigInt(answer), 32);
          resolve({ jsonrpc: "2.0", id: (payload as { id: string }).id, result: { context: { slot: 1 }, value: {
            owner: "Sysvar1111111111111111111111111111111111111", executable: false, lamports: 1, data: [data.toString("base64"), "base64"],
          } } } as never);
        });
      }) });
    /** The requests sent so far, once everything asked for has gone out. */
    const sent = async () => { await new Promise(resolve => setTimeout(resolve, 5)); return asked.length; };
    const read = async (answer: number, options?: { fresh: boolean }) => {
      const before = asked.length;
      const seconds = chain.clusterTime(options);
      if (await sent() > before) asked.at(-1)!(answer);
      return seconds;
    };
    return { chain, asked, sent, read };
  }

  it("is read once for everyone who asks before the answer", async () => {
    const { chain, asked, sent } = clock();
    const first = chain.clusterTime();
    expect(await sent()).toBe(1);
    const second = chain.clusterTime();
    expect(await sent()).toBe(1);
    asked[0]!(1_000);
    expect(await Promise.all([first, second])).toEqual([1_000, 1_000]);
  });

  it("is kept for under two seconds, as it was read", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 50_000 });
    const { asked, read } = clock();
    expect(await read(1_000)).toBe(1_000);
    vi.setSystemTime(51_999);
    expect(await read(1_002)).toBe(1_000);
    expect(asked).toHaveLength(1);
    vi.setSystemTime(52_000);
    expect(await read(1_002)).toBe(1_002);
    // This computer's clock was set back: how old the answer is cannot be told.
    vi.setSystemTime(51_000);
    expect(await read(1_003)).toBe(1_003);
    expect(asked).toHaveLength(3);
  });

  it("is read again for whoever needs it now, and that answer serves the others", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 50_000 });
    const { chain, asked, sent, read } = clock();
    expect(await read(1_000)).toBe(1_000);
    expect(await read(1_001, { fresh: true })).toBe(1_001);
    expect(await read(1_002)).toBe(1_001);
    const waiting = chain.clusterTime({ fresh: true });
    expect(await sent()).toBe(3);
    const fresh = chain.clusterTime({ fresh: true });
    expect(await sent()).toBe(4);
    // The older request answers last.
    asked[3]!(1_003);
    asked[2]!(1_002);
    expect(await Promise.all([waiting, fresh])).toEqual([1_002, 1_003]);
    expect(await read(1_004)).toBe(1_003);
  });

  it("is never kept from a failed read", async () => {
    const { chain, asked, sent, read } = clock();
    const failed = Promise.allSettled([chain.clusterTime(), chain.clusterTime()]);
    expect(await sent()).toBe(1);
    asked[0]!(new Error("offline"));
    expect((await failed).map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(await read(1_000)).toBe(1_000);
    expect(asked).toHaveLength(2);
  });

  it("is not awaited with a check that waits or gives up on its own terms", async () => {
    const { chain, asked, sent } = clock();
    const read = () => chain.clusterTime();
    const stop = new AbortController();
    const scoped = () => inTransportScope({ signal: stop.signal, sending() {}, confirmed() {} }, read);
    const all = [read(), pollRead(read), readFor("display", read), scoped(), approvedSend(read)];
    expect(await sent()).toBe(5);
    const later = [read(), pollRead(read), readFor("display", read), scoped()];
    expect(await sent()).toBe(5);
    stop.abort();
    for (const answer of asked) answer(1_000);
    const results = await Promise.allSettled([...all, ...later]);
    expect(results.map(result => result.status === "fulfilled")).toEqual([true, true, true, false, true, true, true, true, false]);
    // A check that was told to stop does not go on with a kept clock.
    await expect(scoped()).rejects.toThrow();
  });
});

// W2 (0.1.20): a listing send cancelled while it waited for its turn at the limit never
// left the wallet. Its outcome is known at once, not unknown until its blockhash expires.
describe("a send that never left the wallet", () => {
  function fixtureTransfer() {
    const payer = address("11111111111111111111111111111111");
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as never, lastValidBlockHeight: 100n }, m),
      (m) => appendTransactionMessageInstruction({ programAddress: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", data: new Uint8Array([1]) } as never, m),
    );
    // The transport identifies copies by their wire signature. It never authenticates the fixture.
    const tx = { ...compileTransaction(message), signatures: { [payer]: new Uint8Array(64).fill(7) as SignatureBytes } };
    return { wire: getBase64EncodedWireTransaction(tx), signature: getSignatureFromTransaction(tx) };
  }

  function chainWith(answers: (method: string, params: unknown[]) => unknown, pauseMs = 60_000) {
    const methods: string[] = [];
    const transport = (async (config: { payload: { id: unknown; method: string; params: unknown[] } }) => {
      methods.push(config.payload.method);
      const result = answers(config.payload.method, config.payload.params);
      if (result instanceof Error) throw result;
      return { jsonrpc: "2.0", id: config.payload.id, result };
    }) as unknown as RpcTransport;
    const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1, pauseMs });
    const chain = createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.example", transport, limit });
    return { chain, methods, rpc: chain.gpa as unknown as { sendTransaction(wire: string, config: object): { send(o: object): Promise<unknown> }; getBalance(a: string): { send(): Promise<unknown> } } };
  }

  it("batches simultaneous receipts by signature, leaves recent queries separate and rechecks after expiry", async () => {
    const history: unknown[] = [];
    const { chain, methods } = chainWith((method, params) => {
      if (method === "getEpochInfo") return { blockHeight: 201 };
      expect(method).toBe("getSignatureStatuses");
      const confirmed = { err: null, confirmationStatus: "confirmed" };
      if (!params[1]) return { value: [confirmed] };
      expect(params[1]).toEqual({ searchTransactionHistory: true });
      history.push(params[0]);
      return { context: { slot: 1 }, value: history.length === 1
        ? [confirmed, { ...confirmed, err: "failed" }, null] : [confirmed] };
    });
    const check = (signature: string) => chain.reviewSendOutcome!({ signature, lastValidBlockHeight: "200" });
    const recent = chain.gpa as unknown as { getSignatureStatuses(a: string[]): { send(): Promise<unknown> } };
    const results = await Promise.all([check("a"), check("b"), check("a"), check("c"), recent.getSignatureStatuses(["b"]).send()]);
    expect(results.slice(0, 4)).toEqual(["landed", "failed", "landed", "landed"]);
    expect(history).toEqual([["a", "b", "c"], ["c"]]);
    expect(methods.filter(m => m === "getSignatureStatuses")).toHaveLength(3);
  });

  it.each(["short", "refused"])("does not interpret a %s batch as missing or retry its rows", async kind => {
    const { chain, methods } = chainWith(() => kind === "short" ? { value: [null] } : refused(429));
    const checks = ["a", "b"].map(signature => chain.reviewSendOutcome!({ signature, lastValidBlockHeight: "1" }));
    expect((await Promise.allSettled(checks)).map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(methods).toEqual(["getSignatureStatuses"]);
  });

  it("retains a missing automatic claim past confirmed expiry until finalized history proves absence", async () => {
    const { signature, wire } = fixtureTransfer();
    let height = 100;
    const { chain } = chainWith((method, params) => {
      if (method === "getSignatureStatuses") return { context: { slot: 200 }, value: [null] };
      if (method === "getEpochInfo") {
        // The SDK omits the default finalized commitment on the wire.
        const commitment = (params[0] as { commitment?: string } | undefined)?.commitment ?? "finalized";
        return { absoluteSlot: 200, blockHeight: commitment === "finalized" ? height : 250 };
      }
      if (method === "isBlockhashValid") return { context: { slot: 200 }, value: false };
      if (method === "getSignaturesForAddress") return [{ slot: 1, signature: "older" }];
      if (method === "getBlock") return { blockHeight: 1 };
      throw new Error(method);
    });
    const receipt = { signature, lastValidBlockHeight: "200", signedTransaction: wire };
    expect(await chain.automaticClaimOutcome!(receipt)).toBe("pending");
    height = 210;
    expect(await chain.automaticClaimOutcome!({ signature })).toBe("pending");
    expect(await chain.automaticClaimOutcome!({ signature, lastValidBlockHeight: "200" })).toBe("pending");
    expect(await chain.automaticClaimOutcome!(receipt)).toBe("expired");
  });

  it("is known never to have landed when it was cancelled before its turn", async () => {
    let refuse = true;
    const { chain, methods, rpc } = chainWith((method) => {
      if (refuse) { refuse = false; return refused(429); }
      return method === "getSignatureStatuses" ? { context: { slot: 1 }, value: [null] } : { absoluteSlot: 1, blockHeight: 1, epoch: 1, slotIndex: 1, slotsInEpoch: 1 };
    });
    // A refusal: the connection pauses for a minute.
    await expect(rpc.getBalance("11111111111111111111111111111111").send()).rejects.toBeTruthy();
    const { wire, signature } = fixtureTransfer();
    const cancel = new AbortController();
    const sending = rpc.sendTransaction(wire, { encoding: "base64" }).send({ abortSignal: cancel.signal });
    setTimeout(() => cancel.abort(new DOMException("Listing transport timed out", "TimeoutError")), 20);
    await expect(sending).rejects.toBeTruthy();
    expect(methods).toEqual(["getBalance"]);
    const receipt = { signature, lastValidBlockHeight: "100" };
    expect(await chain.listingSendOutcome!(receipt)).toBe("failed");
    expect(await chain.sendNeverLands!(receipt)).toBe(true);
    // Answered from what the wallet knows: nothing was asked.
    expect(methods).toEqual(["getBalance"]);
  });

  it("never treats a second provider's refusal of the same wire as a first dispatch", async () => {
    const { wire, signature } = fixtureTransfer();
    const seen = new UnsentSends(), limit = new RpcLimit({ ratePerSecond: Infinity, burst: 2 });
    const first = limitedTransport(async () => { throw Error("No answer"); }, limit, seen);
    const second = limitedTransport((async () => ({ jsonrpc: "2.0", id: 1,
      error: { code: -32002, data: { err: "BlockhashNotFound" } } })) as RpcTransport, limit, seen);
    const payload = { jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [wire, { encoding: "base64" }] };
    await expect(first({ payload })).rejects.toThrow("No answer");
    const result = await newDispatch(async () => {
      await second({ payload });
      throw Error("Preflight failed");
    }).catch(error => error);
    expect(result).not.toBeInstanceOf(PreflightRefusal);
    expect(result).toMatchObject({ signature });
  });

  // Round 2 (review 31): the same signed bytes are sent more than once (an owner
  // operation's retry, the worker's claim resend). A resend that gives up says nothing
  // about the first send, which went out.
  it("is not taken for never sent when an earlier send of the same bytes went out", async () => {
    let refuseNext = false;
    const { chain, methods, rpc } = chainWith((method) => {
      if (refuseNext) { refuseNext = false; return refused(429); }
      if (method === "sendTransaction") return new Error("socket hang up");
      return method === "getSignatureStatuses" ? { context: { slot: 1 }, value: [null] }
        : { absoluteSlot: 1, blockHeight: 1, epoch: 1, slotIndex: 1, slotsInEpoch: 1, transactionCount: 1 };
    }, 300);
    const { wire, signature } = fixtureTransfer();
    // Handed to the connection: its outcome is unknown.
    await expect(rpc.sendTransaction(wire, { encoding: "base64" }).send({})).rejects.toBeTruthy();
    // A refusal pauses the connection; the resend of the same bytes is cancelled while it waits.
    refuseNext = true;
    await expect(rpc.getBalance("11111111111111111111111111111111").send()).rejects.toBeTruthy();
    const cancel = new AbortController();
    const resend = rpc.sendTransaction(wire, { encoding: "base64" }).send({ abortSignal: cancel.signal });
    setTimeout(() => cancel.abort(new DOMException("Listing transport timed out", "TimeoutError")), 20);
    await expect(resend).rejects.toBeTruthy();
    expect(methods).toEqual(["sendTransaction", "getBalance"]);
    // Still unknown: the chain is asked, and no proof of a send that never landed is made up.
    const receipt = { signature, lastValidBlockHeight: "100" };
    // The chain is asked once the pause is over; it has not seen the send, which is not proof.
    expect(await chain.listingSendOutcome!(receipt)).toBe("pending");
    expect(await chain.sendNeverLands!(receipt)).toBe(false);
    expect(methods.slice(0, 4)).toEqual(["sendTransaction", "getBalance", "getSignatureStatuses", "getEpochInfo"]);
  });

  it("keeps a reopened worker claim pending when the copy never reaches the provider", async () => {
    const { wire, signature } = fixtureTransfer();
    const { chain, rpc, methods } = chainWith(method => method === "getBalance" ? refused(429) : method === "getSignatureStatuses"
      ? { context: { slot: 1 }, value: [null] } : { absoluteSlot: 1, blockHeight: 1 }, 300);
    const worker = chain.clientFor(createNoopSigner(address("11111111111111111111111111111111")));
    await worker.transport!.getSignatureStatus!(signature);
    await expect(rpc.getBalance("11111111111111111111111111111111").send()).rejects.toBeTruthy();
    await expect(rpc.sendTransaction(wire, { encoding: "base64" }).send({
      abortSignal: AbortSignal.timeout(20),
    })).rejects.toBeTruthy();
    expect(methods).toEqual(["getSignatureStatuses", "getBalance"]);
    expect(await chain.workOutcome!({ signature, lastValidBlockHeight: "100" })).toBe("pending");
  });

  it("forgets nothing handed when a later resend of other bytes gives up", () => {
    const unsent = new UnsentSends();
    unsent.handed("S");
    unsent.gaveUp("S");
    expect(unsent.neverSent("S")).toBe(false);
    expect(unsent.dispatched("S")).toBe(true);
    unsent.gaveUp("T");
    expect(unsent.neverSent("T")).toBe(true);
    expect(unsent.dispatched("T")).toBe(false);
    unsent.handed("T");
    unsent.gaveUp("T");
    expect(unsent.neverSent("T")).toBe(false);
  });

  it("stays unknown once it was handed to the connection, until the chain says otherwise", async () => {
    const { chain, methods, rpc } = chainWith((method) => method === "sendTransaction" ? new Error("socket hang up")
      : method === "getSignatureStatuses" ? { context: { slot: 1 }, value: [null] }
      : { absoluteSlot: 1, blockHeight: 1, epoch: 1, slotIndex: 1, slotsInEpoch: 1, transactionCount: 1 });
    const { wire, signature } = fixtureTransfer();
    await expect(rpc.sendTransaction(wire, { encoding: "base64" }).send({})).rejects.toBeTruthy();
    expect(await chain.listingSendOutcome!({ signature, lastValidBlockHeight: "100" })).toBe("pending");
    expect(methods).toEqual(["sendTransaction", "getSignatureStatuses", "getEpochInfo"]);
  });
});

describe("a background check's turn", () => {
  /** A limit of one call a second whose clock moves only when the test says so. */
  function stepped() {
    let now = 0;
    let sleepers: { at: number; wake: () => void }[] = [];
    const limit = new RpcLimit({ ratePerSecond: 1, burst: 1, now: () => now,
      sleep: ms => new Promise(resolve => { sleepers.push({ at: now + ms, wake: resolve }); }) });
    const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    /** Wakes whoever is due at each whole second, in the order they went to sleep. */
    const until = async (to: number) => {
      await settle();
      while (now < to) {
        now = Math.min(to, ...sleepers.filter(entry => entry.at > now).map(entry => entry.at));
        const due = sleepers.filter(entry => entry.at <= now);
        sleepers = sleepers.filter(entry => entry.at > now);
        for (const entry of due) { entry.wake(); await settle(); }
      }
    };
    return { limit, at: async () => now, until, now: () => now };
  }

  it("waits for a free turn and reserves none: a send that comes later still goes first", async () => {
    const { limit, at, until } = stepped();
    expect(await limit.run(at)).toBe(0);
    const poll = limit.run(at, { wait: "poll" });
    const send = limit.run(at, { wait: "always" });
    await until(5_000);
    expect(await send).toBe(1_000);
    expect(await poll).toBe(2_000);
    expect(limit.counts).toMatchObject({ sent: 3, heldBack: 0, pauses: 0 });
  });

  it("is left out after a few seconds behind the wallet's own calls, and does not call that a refusal", async () => {
    const { limit, at, until, now } = stepped();
    const own = Array.from({ length: 9 }, () => limit.run(at, { wait: "always" }));
    let left = -1;
    const poll = limit.run(at, { wait: "poll" }).catch((error: unknown) => { left = now(); return error; });
    await until(20_000);
    expect(await Promise.all(own)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(second => second * 1_000));
    const error = await poll;
    expect(error).toBeInstanceOf(RpcBusyError);
    expect((error as Error).message).toBe("The wallet's other calls held the Solana connection. This background check was left out.");
    expect(left).toBeLessThanOrEqual(POLL_PATIENCE_MS);
    expect(limit.counts).toMatchObject({ sent: 9, heldBack: 1, pauses: 0 });
  });

  it("does not wait out a pause, and a refused check still starts one", async () => {
    const { limit, at, until } = stepped();
    await expect(limit.run(async () => { throw refused(429); }, { wait: "poll" })).rejects.toBeInstanceOf(SolanaError);
    expect(limit.paused).toBe(true);
    await expect(limit.run(at, { wait: "poll" })).rejects.toThrow("The Solana connection is busy (429). Background checks are paused.");
    await until(limit.pausedUntil);
    const next = limit.run(at, { wait: "poll" });
    await until(limit.pausedUntil + 2_000);
    expect(await next).toBeGreaterThanOrEqual(limit.pausedUntil);
  });
});
