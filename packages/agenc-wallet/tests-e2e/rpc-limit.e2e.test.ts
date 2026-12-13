// W1 (0.1.20): one limit for the whole wallet on the Solana connection.
//
// On mainnet (2026-11-30) the 0.1.19 wallet with 2 selling agents and 5 jobs to track
// ran into the marketplace connection's limit (2 calls a second, a burst of 30, then
// 429): refusals grew from about 50 to 281 a minute while accepted calls stayed at 76
// to 112 a minute. Here the same world runs against a stand-in with that limit, on the
// wallet's real timers.
import { AsyncLocalStorage } from "node:async_hooks";
import type { RpcTransport } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import * as chainModule from "../src/chain.js";
import { REVIEW_ALLOWANCE, eventually, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection, transportThrough, type StandIn } from "./rpc-standin.js";

const EARN = {
  executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"], mode: "sandboxed" as const,
    envAllowlist: [], timeoutMs: 30_000 },
};

let world: World | undefined;
afterEach(async () => {
  await world?.wallet.close();
  world = undefined;
}, 120_000);

type Layer = (base: RpcTransport) => RpcTransport & { counts?: Record<string, number> };

/** The wallet's own layer over its connection: the 0.1.20 limit, or 0.1.19's polite retries. */
async function walletLayer(pace: { pauseMs?: number; maxPauseMs?: number } = {}): Promise<{ name: string; layer: Layer }> {
  const module = chainModule as Record<string, unknown>;
  if (typeof module.limitedTransport === "function") {
    const { RpcLimit, rpcLimitFor } = await import("../src/rpc-limit.js");
    return { name: "0.1.20 limit", layer: (base) => {
      const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), ...pace });
      const transport = (module.limitedTransport as (b: RpcTransport, l: unknown) => RpcTransport)(base, limit);
      return Object.assign(transport, { counts: limit.counts as unknown as Record<string, number> });
    } };
  }
  return { name: "0.1.19 polite retries", layer: (base) =>
    (module.politeTransport as (b: RpcTransport, o: { minGapMs: number }) => RpcTransport)(base, { minGapMs: 0 }) };
}

/**
 * 2 agents selling 1 service each, and a buyer with 5 jobs open. Built without any
 * limit; then every call goes through the wallet's layer over a fresh stand-in.
 */
async function market(layer: Layer) {
  let connection: RpcTransport | null = null;
  let standIn: StandIn = refusingConnection();
  const direct = (async (config: { payload: { work: () => Promise<unknown> } }) => config.payload.work()) as unknown as RpcTransport;
  // The house (another party) sends on its own connection, not the wallet's.
  const current = () => house.getStore() ? direct : connection ?? direct;
  world = await startWorld({
    mainLamports: 50n * 1_000_000_000n,
    earn: EARN,
    config: { now: Date.now },
    chain: (chain) => chainThrough(chain, current),
    transport: (base) => transportThrough(base, current, () => standIn),
  });
  const { wallet, sandbox, listing } = world;
  const sellers: string[] = [];
  for (const name of ["Writer", "Painter"]) {
    const agent = await wallet.createAgent(name);
    await setEarnWithApproval(wallet, agent.id, true, 10);
    await setOfferWithApproval(wallet, agent.id, { name: `${name} service`, summary: "One friendly line.", price: { usdCents: 30 } });
    sellers.push(agent.id);
  }
  const buyer = await wallet.createAgent("Buyer");
  await wallet.setPolicy(buyer.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(buyer.id, { usdCents: 2000 });
  const jobs: string[] = [];
  for (let i = 0; i < 5; i++) {
    const { job } = await wallet.hire({ agentId: buyer.id, listing, request: `A haiku about lighthouse ${i}.`, acceptance: ["three lines"] });
    jobs.push(job.id);
  }
  await eventually(async () => {
    await wallet.tick();
    const view = await wallet.overview();
    return sellers.every((id) => view.agents.find((agent) => agent.id === id)!.earn.offers[0]?.status === "live");
  }, 120_000);
  if (process.env.AGENC_RPC_DEBUG) console.log("SETUP", JSON.stringify(await Promise.all(jobs.map(async (id) => (await wallet.getJob(id, true)).status))));
  // From here on every call meets the limit.
  standIn = refusingConnection();
  const wrapped = layer(standIn.base);
  connection = wrapped;
  return { wallet, sandbox, sellers, jobs, standIn: () => standIn, counts: () => wrapped.counts };
}

const house = new AsyncLocalStorage<true>();

/** The house delivers one job a call. */
function deliverAll(sandbox: World["sandbox"], count: number) {
  return house.run(true, async () => {
    let delivered = 0;
    for (let i = 0; i < count * 3 && delivered < count; i++) delivered += await sandbox.workOnce();
    return delivered;
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Desktop reads the overview while it is open; once every 10 s here. */
function desktopReads(wallet: World["wallet"]) {
  let stop = false;
  void (async () => { while (!stop) { await wallet.overview().catch(() => null); await sleep(10_000); } })();
  return () => { stop = true; };
}

async function converged(current: Awaited<ReturnType<typeof market>>) {
  const { wallet, sandbox, sellers, jobs } = current;
  const view = await wallet.overview();
  const balances = await Promise.all(view.agents.map(async (agent) => [BigInt(agent.balance.lamports), await sandbox.chain.getBalance(agent.address as never)]));
  const statuses = await Promise.all(jobs.map(async (id) => (await wallet.getJob(id, true)).status));
  return {
    offline: view.offline,
    balancesMatch: balances.every(([seen, truth]) => seen === truth),
    servicesLive: sellers.every((id) => view.agents.find((agent) => agent.id === id)!.earn.offers[0]?.status === "live"),
    jobsDelivered: statuses.every((status) => status === "delivered"),
    statuses,
  };
}

/**
 * The measurement for REPORT.md: idle for 3 minutes, then 2 minutes in which the
 * connection refuses everything (another client used the limit up), then 4 minutes
 * to come back. Real time: about 10 minutes. Run with AGENC_RPC_MEASURE=1.
 */
it.skipIf(!process.env.AGENC_RPC_MEASURE)("measures calls a minute: idle, while refused, and after", async () => {
  const { name, layer } = await walletLayer();
  const current = await market(layer);
  const { wallet, sandbox } = current;
  const startedAt = Date.now();
  wallet.start();
  const stopReads = desktopReads(wallet);
  await sleep(180_000);
  const refusingAt = Date.now();
  current.standIn().refuseAll = true;
  // The house delivers all 5 jobs while the wallet cannot read.
  expect(await deliverAll(sandbox, 5)).toBe(5);
  await sleep(120_000);
  current.standIn().refuseAll = false;
  const backAt = Date.now();
  let convergedAt: number | null = null;
  while (Date.now() - backAt < 240_000) {
    await sleep(5_000);
    if (convergedAt === null) {
      const state = await converged(current).catch(() => null);
      if (state && !state.offline && state.balancesMatch && state.servicesLive && state.jobsDelivered) convergedAt = Date.now();
    }
  }
  stopReads();
  const endAt = Date.now();
  const standIn = current.standIn();
  const result = {
    layer: name,
    idle: standIn.perMinute(startedAt, refusingAt),
    refusing: standIn.perMinute(refusingAt, backAt),
    after: standIn.perMinute(backAt, endAt),
    convergedAfterSeconds: convergedAt === null ? null : Math.round((convergedAt - backAt) / 1000),
    sends: standIn.sent.length,
    distinctSends: new Set(standIn.sent).size,
    byMethod: Object.fromEntries([...new Set(standIn.calls.map((call) => call.method))].map((method) =>
      [method, standIn.calls.filter((call) => call.method === method).length])),
    limit: current.counts() ?? null,
    final: await converged(current),
  };
  if (process.env.AGENC_RPC_MEASURE_OUT) (await import("node:fs")).writeFileSync(process.env.AGENC_RPC_MEASURE_OUT, `${JSON.stringify(result, null, 1)}\n`);
  expect(result.distinctSends).toBe(result.sends);
}, 900_000);

/**
 * The same world in short, with the pause made shorter (1 s doubling to 4 s) so it
 * fits a test: the connection refuses everything for 20 s, then not.
 */
it("stays under the connection's limit, sends nothing twice, and converges once refusals stop", async () => {
  const { name, layer } = await walletLayer({ pauseMs: 1_000, maxPauseMs: 4_000 });
  const current = await market(layer);
  const { wallet, sandbox } = current;
  wallet.start(5_000);
  const stopReads = desktopReads(wallet);
  const startedAt = Date.now();
  await sleep(10_000);
  if (process.env.AGENC_RPC_DEBUG) console.log("IDLE DONE", JSON.stringify(current.standIn().perMinute(startedAt, Date.now())));
  const refusingAt = Date.now();
  current.standIn().refuseAll = true;
  expect(await deliverAll(sandbox, 5)).toBe(5);
  await sleep(20_000);
  current.standIn().refuseAll = false;
  const backAt = Date.now();
  const state = await eventually(async () => {
    const seen = await converged(current).catch(() => null);
    if (process.env.AGENC_RPC_DEBUG) console.log("STATE", JSON.stringify(seen));
    return seen && !seen.offline && seen.balancesMatch && seen.servicesLive && seen.jobsDelivered ? seen : null;
  }, 60_000);
  stopReads();
  const standIn = current.standIn();
  const refusing = standIn.calls.filter((call) => call.at >= refusingAt && call.at <= backAt);
  console.log(`RPC-SHORT ${name} ${JSON.stringify({ idle: standIn.perMinute(startedAt, refusingAt), refusing: refusing.length, limit: current.counts() ?? null })}`);
  expect(state.jobsDelivered).toBe(true);
  // Nothing was refused while the connection took calls.
  expect(standIn.calls.filter((call) => call.refused && (call.at < refusingAt || call.at > backAt))).toEqual([]);
  // While it refused everything: one refusal starts a pause of 1, 2, then 4 s; with the
  // pause, at most one call (and the stragglers sent before it began) per pause.
  expect(refusing.length).toBeLessThanOrEqual(20);
  // Nothing sent twice.
  expect(new Set(standIn.sent).size).toBe(standIn.sent.length);
}, 180_000);
