import type { Address } from "@solana/kit";
import { writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { PYTH_SOL_USD_ACCOUNT, PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_FEED_ID, pythPrice } from "../src/pricing.js";
import { REVIEW_ALLOWANCE, eventually, setEarnWithApproval, setOfferWithApproval, startWorld } from "./harness.js";
import { chainThrough, refusingConnection, transportThrough } from "./rpc-standin.js";

const realTimeout = setTimeout;
const SAMPLE_MINUTES = 20;
const IDLE_CALLS_PER_MINUTE = 30;
const IDLE_PEAK_CALLS = 90;
const IDLE_WEIGHTED_UNITS_PER_HOUR = 2_300;
const executor = { argv: [process.execPath, "-e", "process.stdout.write('A friendly line.')", "{prompt}"],
  mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30_000 };

it("invalidates the displayed balance when an on-demand history read finds a deposit", async () => {
  const world = await startWorld();
  try {
    await world.wallet.tick();
    const before = (await world.wallet.overview()).main.balance.lamports;
    world.sandbox.fund(world.wallet.mainAddress, 123_456n);
    expect((await world.wallet.overview()).main.balance.lamports).toBe(before);
    expect((await world.wallet.readMoneyHistory()).rows)
      .toContainEqual(expect.objectContaining({ kind: "deposit", delta: "123456" }));
    expect((await world.wallet.overview()).main.balance.lamports).toBe(String(BigInt(before) + 123_456n));
  } finally {
    await world.wallet.close();
  }
});

function priceAccount() {
  const data = Buffer.alloc(101);
  data.set(Buffer.from("22f123639d7ef4cd", "hex"));
  data[40] = 1;
  data.set(Buffer.from(PYTH_SOL_USD_FEED_ID, "hex"), 41);
  data.writeBigInt64LE(100n, 73);
  data.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), 93);
  return { data, owner: PYTH_RECEIVER_PROGRAM, lamports: 1n };
}

it.each([true, false])("keeps background RPC within budget with two services and five jobs (visible %s)", async visible => {
  const batches: (readonly Address[])[] = [];
  const connection = refusingConnection({ rate: 1_000, burst: 10_000 });
  const earn = { executor, checkExecutionReady: async () => {} };
  let heartbeatCount = 0;
  let prices: ReturnType<typeof pythPrice> | undefined;
  const world = await startWorld({
    mainLamports: 50_000_000_000n,
    earn: { ...earn, pollIntervalMs: 100 },
    config: { now: () => Date.now(), listingRelay: async () => { heartbeatCount++; return new Response("{}"); } },
    chain: chain => {
      const counted = chainThrough({ ...chain,
        readRawAccounts: (keys, slot) => {
          batches.push(keys);
          return chain.readRawAccounts(keys, slot);
        },
        readRawAccount: async (account: Address) =>
        account === PYTH_SOL_USD_ACCOUNT ? priceAccount() : chain.readRawAccount(account) }, () => connection.base);
      prices = pythPrice(counted, { now: () => Date.now() });
      return counted;
    },
    transport: base => transportThrough(base, () => connection.base, () => connection),
  });
  let stopHeartbeats = () => {};
  try {
    const sellers: string[] = [];
    for (const name of ["Writer", "Painter"]) {
      const agent = await world.wallet.createAgent(name);
      await setEarnWithApproval(world.wallet, agent.id, true, 10);
      await setOfferWithApproval(world.wallet, agent.id, { name: `${name} service`, summary: "One friendly line.", price: { usdCents: 30 }, terms: { maxOpenJobs: 4 } });
      sellers.push(agent.id);
    }
    const listings = await eventually(async () => {
      await world.wallet.tick();
      const view = await world.wallet.overview();
      const offers = sellers.map(id => view.agents.find(agent => agent.id === id)?.earn.offers[0]);
      return offers.every(offer => offer?.status === "live") ? offers.map(offer => offer!.listing!) : null;
    });
    const buyer = await world.wallet.createAgent("Buyer");
    await world.wallet.setPolicy(buyer.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
    await world.wallet.fundAgent(buyer.id, { usdCents: 2000 });
    const jobs: string[] = [];
    for (let i = 0; i < 5; i++) {
      const listing = listings[i] ?? world.listing;
      const { job } = await world.wallet.hire({ agentId: buyer.id, listing, request: `Write a friendly line about lighthouse ${i}.` });
      jobs.push(job.id);
      await eventually(async () => {
        const view = await world.wallet.getJob(job.id, true);
        return i < listings.length ? view.status === "delivered" : !!view.task;
      });
    }

    await world.wallet.close();
    vi.useFakeTimers();
    world.wallet = await world.reopen({ earn, prices: prices! });
    world.wallet.setPolls({ visible, looking: visible });
    world.wallet.start();
    stopHeartbeats = world.wallet.startListingHeartbeats();
    const minute = async () => {
      for (let i = 0; i < 12; i++) {
        await vi.advanceTimersByTimeAsync(5_000);
        // Give native PDA derivation and signatures time to finish between fake clock steps.
        await new Promise<void>(resolve => realTimeout(resolve, 5));
      }
    };
    // In their first quarter of an hour new orders are looked at more often.
    for (let i = 0; i < 16; i++) await minute();
    connection.calls.length = 0;
    batches.length = 0;
    const sentBefore = connection.sent.length;
    const heartbeatsBefore = heartbeatCount;
    const perMinute: number[] = [];
    for (let i = 0; i < SAMPLE_MINUTES; i++) {
      const before = connection.calls.length;
      await minute();
      perMinute.push(connection.calls.length - before);
    }
    const methods: Record<string, number> = {};
    for (const { method } of connection.calls) methods[method] = (methods[method] ?? 0) + 1;
    const callsPerMinute = connection.calls.length / SAMPLE_MINUTES;
    const units: Record<string, number> = { getBalances: 2, readRawAccounts: 2, accountChanges: 2, getProgramAccounts: 5 };
    const weightedPerHour = 60 / SAMPLE_MINUTES * Object.entries(methods).reduce((sum, [name, n]) => sum + n * (units[name] ?? 1), 0);
    const shared = batches.filter(keys => keys.includes(world.wallet.mainAddress as Address)).length;
    if (process.env.AGENC_IDLE_RPC_METRICS_FILE) writeFileSync(process.env.AGENC_IDLE_RPC_METRICS_FILE,
      JSON.stringify({ callsPerMinute, weightedPerHour, perMinute, methods, shared, heartbeats: heartbeatCount - heartbeatsBefore }, null, 2));
    expect(callsPerMinute).toBeLessThanOrEqual(IDLE_CALLS_PER_MINUTE);
    expect(Math.max(...perMinute)).toBeLessThanOrEqual(IDLE_PEAK_CALLS);
    expect(weightedPerHour).toBeLessThanOrEqual(IDLE_WEIGHTED_UNITS_PER_HOUR);
    expect(connection.sent.length).toBe(sentBefore);
    expect(heartbeatCount - heartbeatsBefore).toBeGreaterThanOrEqual(38);
    // A status batch now carries the balances. Expect a minute between
    // visible checks and five minutes when hidden, including the endpoint.
    expect(shared).toBeGreaterThanOrEqual(visible ? 19 : 3);
    expect(shared).toBeLessThanOrEqual(visible ? 21 : 5);
    expect(methods.getBalances ?? 0).toBeLessThanOrEqual(1);
    // Shared worker discovery also rests when hidden. The stand-in has
    // no data slice, so each key probe is a program read too.
    expect(methods.getProgramAccounts).toBeGreaterThanOrEqual(visible ? 20 : 2);

    const statuses = async () => {
      const rows = await world.wallet.listJobs({ role: "buying" }, true);
      return jobs.map(id => rows.find(row => row.id === id)?.status);
    };
    expect(await statuses()).toEqual(["delivered", "delivered", "waiting", "waiting", "waiting"]);
    world.sandbox.fund(world.wallet.mainAddress, 123_456n);
    expect(await world.sandbox.workOnce()).toBe(1);
    // A delivery on a job with a 24 h review time is first seen within one idle pass (5 minutes).
    for (let i = 0; i < 6; i++) await minute();
    await new Promise<void>(resolve => realTimeout(resolve, 100));
    expect((await statuses()).filter(status => status === "delivered")).toHaveLength(3);
    expect(world.wallet.moneyHistory().rows).toContainEqual(expect.objectContaining({ kind: "deposit", delta: "123456" }));
  } finally {
    stopHeartbeats();
    vi.useRealTimers();
    await world.wallet.close();
  }
}, 60_000);
