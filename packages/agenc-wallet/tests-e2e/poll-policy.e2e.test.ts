// The wallet's housekeeping follows the polling policy the host passes (`polls.set`):
// walletTick and history paces, backgroundPolling with a hidden window, and the wait after a refusal.
// Calls are counted through the stand-in connection on a fake clock.
import type { Address } from "@solana/kit";
import { afterEach, expect, it, vi } from "vitest";
import { PollPolicy } from "../src/poll-policy.js";
import { PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_ACCOUNT, PYTH_SOL_USD_FEED_ID, pythPrice } from "../src/pricing.js";
import { REVIEW_ALLOWANCE, SOL, eventually, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection } from "./rpc-standin.js";

const realTimeout = setTimeout;
const executor = { argv: [process.execPath, "-e", "process.stdout.write('ok')", "{prompt}"], mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30_000 };

function priceAccount() {
  const data = Buffer.alloc(101);
  data.set(Buffer.from("22f123639d7ef4cd", "hex"));
  data[40] = 1;
  data.set(Buffer.from(PYTH_SOL_USD_FEED_ID, "hex"), 41);
  data.writeBigInt64LE(100n, 73);
  data.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)) + 100_000n, 93);
  return { data, owner: PYTH_RECEIVER_PROGRAM, lamports: 1n };
}

let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

/** Start a wallet with `polls`, let it settle, then count the calls of `minutes` quiet minutes. */
async function quiet(options: { minutes: number; setup?: (w: World) => Promise<void>; polls: PollPolicy; during?: (advance: (ms: number) => Promise<void>, count: () => number) => Promise<void> }) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  let prices: ReturnType<typeof pythPrice> | undefined;
  world = await startWorld({
    mainLamports: 50n * SOL,
    earn: { executor, pollIntervalMs: 3_600_000, checkExecutionReady: async () => {} },
    config: { now: () => Date.now() },
    chain: chain => {
      const counted = chainThrough({ ...chain, readRawAccount: async (account: Address) =>
        account === PYTH_SOL_USD_ACCOUNT ? priceAccount() : chain.readRawAccount(account) }, () => connection.base);
      prices = pythPrice(counted, { now: () => Date.now() });
      return counted;
    },
  });
  await (options.setup ?? (async (w: World) => { await w.wallet.createAgent("My assistant"); }))(world);
  await world.wallet.close();
  vi.useFakeTimers();
  world.wallet = await world.reopen({ prices: prices!, polls: options.polls, earn: { executor, pollIntervalMs: 3_600_000, checkExecutionReady: async () => {} } });
  world.wallet.start();
  const advance = async (ms: number) => {
    for (let left = ms; left > 0; left -= 5_000) {
      await vi.advanceTimersByTimeAsync(Math.min(5_000, left));
      await new Promise<void>(resolve => realTimeout(resolve, 3));
    }
  };
  await advance(120_000); // the first pass and its reads
  connection.calls.length = 0;
  if (options.during) await options.during(advance, () => connection.calls.length); else await advance(options.minutes * 60_000);
  return connection.calls.length;
}

it("a hidden window with background polling off makes no idle calls; showing it runs a pass", async () => {
  const polls = new PollPolicy(() => Date.now());
  const seen: Record<string, number> = {};
  await quiet({ minutes: 0, polls, during: async (advance, count) => {
    polls.set({ backgroundPolling: false, visible: false });
    await advance(40 * 60_000);
    seen.hidden = count();
    polls.set({ visible: true });
    await advance(10_000);
    seen.shown = count();
  } });
  expect(seen.hidden).toBe(0);
  expect(seen.shown).toBeGreaterThan(0);
}, 180_000);

it("with background polling on, a hidden window keeps the idle pace", async () => {
  const polls = new PollPolicy(() => Date.now());
  const seen: Record<string, number> = {};
  await quiet({ minutes: 0, polls, during: async (advance, count) => {
    polls.set({ backgroundPolling: true, visible: false });
    await advance(40 * 60_000);
    seen.hidden = count();
  } });
  expect(seen.hidden).toBeGreaterThan(0);
}, 180_000);

it("idle calls follow the history pace the server sets", async () => {
  const fast = await quiet({ minutes: 60, polls: new PollPolicy(() => Date.now()) });
  const slow = new PollPolicy(() => Date.now());
  slow.set({ historySeconds: 1_800 });
  const slower = await quiet({ minutes: 60, polls: slow });
  expect(fast).toBeGreaterThan(0);
  expect(slower).toBeLessThan(fast);
}, 240_000);

it("after a refusal with Retry-After the passes wait, then go on", async () => {
  const polls = new PollPolicy(() => Date.now());
  const seen: Record<string, number> = {};
  await quiet({ minutes: 0, polls, during: async (advance, count) => {
    polls.noteRefusal(20 * 60_000);
    await advance(18 * 60_000);
    seen.waiting = count();
    await advance(10 * 60_000);
    seen.after = count();
  } });
  expect(seen.waiting).toBe(0);
  expect(seen.after).toBeGreaterThan(0);
}, 180_000);

it("an open job still advances while the window is hidden and background polling is off", async () => {
  const polls = new PollPolicy(() => Date.now());
  const calls = await quiet({ minutes: 0, polls, setup: async w => {
    const buyer = await w.wallet.createAgent("Buyer");
    await w.wallet.setPolicy(buyer.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
    await w.wallet.fundAgent(buyer.id, { usdCents: 2000 });
    const { job } = await w.wallet.post({ agentId: buyer.id, request: "Prepare a report.", reward: { usdCents: 40 }, outputs: { requiredFiles: ["report.csv"], allowTextOnly: false } });
    await eventually(async () => (await w.wallet.getJob(job.id, true)).task ?? null);
  }, during: async advance => {
    polls.set({ backgroundPolling: false, visible: false });
    await advance(10 * 60_000);
  } });
  expect(calls).toBeGreaterThan(0);
}, 180_000);
