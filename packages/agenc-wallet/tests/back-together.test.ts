// A hundred wallets on AgenC's connection while its server is away for ten minutes, over the genuine connection code. When it is there
// again they do not all come back in the same second.
import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type RpcTransport } from "@solana/kit";
import { afterEach, expect, it, vi } from "vitest";
import { shownFor } from "../src/approved-send.js";
import { createRpcChain, pollRead } from "../src/chain.js";
import { PUBLIC_STAND_IN, RPC_UNITS, RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { agencUrl, me, unreachable } from "./two-connections.js";

afterEach(() => { vi.useRealTimers(); });
const WALLETS = 100, MINUTE = 60_000;
/** The same chance in every run. */
function chance(seed: number) {
  return () => { seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296; return seed / 4_294_967_296; };
}
/** The most of these in one second. */
function busiest(times: number[]): number {
  const seconds = new Map<number, number>();
  for (const at of times) seconds.set(Math.floor(at / 1000), (seconds.get(Math.floor(at / 1000)) ?? 0) + 1);
  return Math.max(0, ...seconds.values());
}

it("lets a hundred wallets come back one after the other", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const random = chance(7), sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); }), now = () => Date.now();
  let away = false, refused = 0;
  const calls: { at: number; wallet: number; kind: string }[] = [], units: { at: number; units: number }[] = [];
  const answer = (id: unknown) => ({ jsonrpc: "2.0", id, result: { context: { slot: Math.floor(Date.now() / 400) }, value: 1 } }) as never;
  for (let wallet = 0; wallet < WALLETS; wallet++) {
    let kind = "";
    const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), now, sleep });
    // All computers together have 1,500 units in a minute.
    const transport = (async ({ payload }) => {
      const { id, method } = payload as { id: string; method: string };
      calls.push({ at: Date.now(), wallet, kind: method === "getLatestBlockhash" ? "question" : kind });
      await sleep(40);
      if (away) throw unreachable();
      while (units.length > 0 && units[0]!.at <= Date.now() - MINUTE) units.shift();
      const left = 1_500 - units.reduce((sum, row) => sum + row.units, 0) - (RPC_UNITS[method] ?? 1), headers = new Headers({ "x-ratelimit-remaining": "300", "x-agenc-rpc-global-remaining": String(Math.max(0, left)) });
      limit.observeLeft(headers);
      if (left < 0) { refused += 1; throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "No", headers } as never); }
      units.push({ at: Date.now(), units: RPC_UNITS[method] ?? 1 });
      await sleep(40);
      return answer(id);
    }) as RpcTransport;
    const free = (async ({ payload }) => { await sleep(80); return answer((payload as { id: string }).id); }) as RpcTransport;
    const chain = createRpcChain({ network: "mainnet", rpcUrl: agencUrl, limit, transport, standIn: { limit: new RpcLimit({ ...PUBLIC_STAND_IN, now, sleep }), transport: free, random } });
    // A wallet with 54 jobs asks about so much: its pass once a minute, and the window every 20 seconds.
    const begin = (every: number, what: string, work: () => Promise<unknown>) => setTimeout(() => {
      const go = () => { kind = what; void work().catch(() => undefined); };
      go();
      setInterval(go, every);
    }, random() * every);
    begin(MINUTE, "own", () => pollRead(async () => { for (let i = 0; i < 5; i++) await chain.getBalance(me); }));
    begin(20_000, "window", () => shownFor(() => chain.getBalance(me)));
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms), between = (from: number, to: number) => calls.filter(call => call.at >= from && call.at < to);
  await pass(5 * MINUTE);
  const usual = between(now() - 3 * MINUTE, now()).map(call => call.at);
  away = true;
  await pass(10 * MINUTE);
  // Meanwhile each of them asks about once a minute whether it is there again.
  const meanwhile = between(now() - 5 * MINUTE, now());
  expect(new Set(meanwhile.map(call => call.kind))).toEqual(new Set(["question"]));
  expect(meanwhile.length).toBeGreaterThan(WALLETS * 3);
  expect(meanwhile.length).toBeLessThan(WALLETS * 7);
  away = false;
  const back = now();
  await pass(5 * MINUTE);
  const since = (kind: string) => Array.from({ length: WALLETS }, (_, wallet) => calls.find(call => call.at >= back && call.wallet === wallet && call.kind === kind)!.at - back).sort((a, b) => a - b);
  const own = since("own"), window = since("window");
  // The busiest second after it is no busier than a usual one, and so is the busiest minute.
  const after = between(back, back + 4 * MINUTE).map(call => call.at);
  expect(busiest(after)).toBeLessThanOrEqual(busiest(usual) + 3);
  expect(refused).toBe(0);
  // The wallet's own work comes back first. Half of them are there after two minutes, all of them after four.
  expect(own[WALLETS / 2]!).toBeLessThan(window[WALLETS / 2]!);
  expect(own[WALLETS / 2]!).toBeLessThan(2 * MINUTE);
  expect(Math.max(...own, ...window)).toBeLessThan(4 * MINUTE);
  expect(busiest(own)).toBeLessThanOrEqual(6);
  process.env.SAY && (await import("node:fs")).writeFileSync(process.env.SAY, JSON.stringify({ usualBusiest: busiest(usual), usualPerSecond: usual.length / 180, afterBusiest: busiest(after),
    firstMinute: between(back, back + MINUTE).length, secondMinute: between(back + MINUTE, back + 2 * MINUTE).length, third: between(back + 2 * MINUTE, back + 3 * MINUTE).length, fourth: between(back + 3 * MINUTE, back + 4 * MINUTE).length,
    own: [own[0], own[50], own[90], own[99]], window: [window[0], window[50], window[90], window[99]], ownBusiest: busiest(own), meanwhile: meanwhile.length / 5, refused }));
}, 120_000);
