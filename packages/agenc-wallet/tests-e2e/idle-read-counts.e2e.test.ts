// How many upstream reads an idle wallet makes, counted through the stand-in connection
// (every chain call is one call; units are what the marketplace proxy charges per call).
// Run with AGENC_IDLE_COUNTS_FILE=<path> to keep the numbers. The same file runs on the
// 0.1.27 source (before) and this one (after): it uses only calls both have.
import type { Address } from "@solana/kit";
import { appendFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_ACCOUNT, PYTH_SOL_USD_FEED_ID, pythPrice } from "../src/pricing.js";
import { REVIEW_ALLOWANCE, SOL, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection } from "./rpc-standin.js";

const realTimeout = setTimeout;
const UNITS: Record<string, number> = { getBalances: 2, readRawAccounts: 2, accountChanges: 2, getProgramAccounts: 5 };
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

/** `settled`: minutes that pass first, two unless it says so. */
type Scenario = { name: string; minutes: number; panel: boolean; settled?: number; setup(w: World): Promise<void> };

async function measure(s: Scenario) {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  const priceReads: number[] = [];
  let prices: ReturnType<typeof pythPrice> | undefined;
  world = await startWorld({
    mainLamports: 50n * SOL,
    earn: { executor, pollIntervalMs: 3_600_000, checkExecutionReady: async () => {} },
    config: { now: () => Date.now() },
    chain: chain => {
      const counted = chainThrough({ ...chain, readRawAccount: async (account: Address) =>
        account === PYTH_SOL_USD_ACCOUNT ? (priceReads.push(Date.now()), priceAccount()) : chain.readRawAccount(account) }, () => connection.base);
      prices = pythPrice(counted, { now: () => Date.now() });
      return counted;
    },
  });
  await s.setup(world);
  await world.wallet.close();
  vi.useFakeTimers();
  world.wallet = await world.reopen({ prices: prices!, earn: { executor, pollIntervalMs: 3_600_000, checkExecutionReady: async () => {} } });
  world.wallet.setPolls?.({ visible: s.panel, looking: s.panel });
  world.wallet.start();
  const step = async () => {
    await vi.advanceTimersByTimeAsync(5_000);
    await new Promise<void>(resolve => realTimeout(resolve, 3));
  };
  for (let i = 0; i < 12 * (s.settled ?? 2); i++) await step(); // settle: the first pass, first reads
  connection.calls.length = 0;
  priceReads.length = 0;
  const steps = s.minutes * 12;
  for (let i = 0; i < steps; i++) {
    // The Market panel reads every 20 s while it is open: the overview, the job list and the activity list together.
    if (s.panel && i % 4 === 0) await Promise.all([world.wallet.overview(), world.wallet.listJobs({}, true), world.wallet.listActivity()]);
    await step();
  }
  const methods: Record<string, number> = {};
  for (const { method } of connection.calls) methods[method] = (methods[method] ?? 0) + 1;
  const calls = connection.calls.length;
  const units = Object.entries(methods).reduce((sum, [m, n]) => sum + n * (UNITS[m] ?? 1), 0);
  const row = { scenario: s.name, minutes: s.minutes, calls, units, unitsPerDay: Math.round(units / s.minutes * 1440), methods, priceReads: priceReads.length };
  if (process.env.AGENC_IDLE_COUNTS_FILE) appendFileSync(process.env.AGENC_IDLE_COUNTS_FILE, JSON.stringify(row) + "\n");
  console.log("IDLE-COUNT " + JSON.stringify(row));
  return row;
}

const unregistered = async (w: World) => { await w.wallet.createAgent("My assistant"); };
const registered = async (w: World) => {
  const agent = await w.wallet.createAgent("My assistant");
  await setEarnWithApproval(w.wallet, agent.id, true, 10);
  await eventually(async () => { await w.wallet.tick(); return (await w.wallet.overview()).agents[0]?.earn.setAside.lamports !== "0" ? true : null; }, 30_000);
  await setEarnWithApproval(w.wallet, agent.id, false);
};

it("counts: wallet and one unregistered agent, Market panel open", async () => {
  await measure({ name: "A-prime panel open", minutes: 10, panel: true, setup: unregistered });
}, 120_000);

it("counts: wallet and one unregistered agent, window hidden", async () => {
  await measure({ name: "A-prime hidden", minutes: 30, panel: false, setup: unregistered });
}, 120_000);

it("counts: registered agent, Earns off, Market panel open", async () => {
  await measure({ name: "B panel open", minutes: 10, panel: true, setup: registered });
}, 180_000);

it("counts: registered agent, Earns off, window hidden", async () => {
  await measure({ name: "B hidden", minutes: 30, panel: false, setup: registered });
}, 180_000);

const openJob = async (w: World) => {
  const buyer = await w.wallet.createAgent("Buyer");
  await w.wallet.setPolicy(buyer.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
  await w.wallet.fundAgent(buyer.id, { usdCents: 2000 });
  const { job } = await w.wallet.post({ agentId: buyer.id, request: "Prepare a report.", reward: { usdCents: 40 }, outputs: { requiredFiles: ["report.csv"], allowTextOnly: false } });
  await eventually(async () => (await w.wallet.getJob(job.id, true)).task ?? null);
};

it("counts: one open job that requires a file, nobody has taken it", async () => {
  const usage = await measure({ name: "C open job with required file, hidden", minutes: 10, panel: false, settled: 16, setup: openJob });
  // Two hidden passes in ten minutes, with the balances in those same calls.
  expect(usage.methods.readRawAccounts).toBe(2);
  expect(usage.methods.getBalances ?? 0).toBeLessThanOrEqual(1);
}, 120_000);

it("counts: the same job in its first quarter of an hour, when somebody may take it any moment", async () => {
  const usage = await measure({ name: "C open job just posted, hidden", minutes: 10, panel: false, setup: openJob });
  // Once a minute, and nothing else is read for it.
  expect(usage.methods.readRawAccounts).toBeGreaterThanOrEqual(9);
  expect(usage.methods.readRawAccounts).toBeLessThanOrEqual(12);
}, 120_000);
