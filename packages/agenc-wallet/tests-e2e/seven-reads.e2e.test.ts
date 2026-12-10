// The Market panel's reads, counted where the wallet meets the chain. Two agents have Earns on and have chosen their
// ids but are not registered on the marketplace (the live shape). Every single account read the panel set makes is
// one getAccountInfo on the real connection (readAccount, readAccountInfo, readRawAccount, clusterTime).
// Old source (495a9e63): 2 reads for every overview; now once per agent every 5 minutes, and after a pass or a fresh overview.
import path from "node:path";
import { loadState as loadWorkerState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import type { Chain } from "../src/chain.js";
import { REVIEW_ALLOWANCE, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };
let world: World | undefined;
afterEach(async () => { vi.useRealTimers(); await world?.wallet.close(); world = undefined; });

const SINGLE = /^(readAccount|readAccountInfo|readRawAccount|clusterTime)$/;
type Call = { method: string; key: string };
const calls: Call[] = [];
const unregistered = new Set<string>();
let counting = false;
function watched(chain: Chain): Chain {
  return new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (!SINGLE.test(String(key))) return value.bind(target);
    return (...args: unknown[]) => {
      const first = String(args[0] ?? "");
      if (counting) calls.push({ method: String(key), key: first });
      // The agents are not on the marketplace: their record does not exist.
      if (unregistered.has(first) && key !== "clusterTime") return Promise.resolve(null);
      return (value as (...a: unknown[]) => unknown).apply(target, args);
    };
  } });
}

async function setup() {
  calls.length = 0; unregistered.clear(); counting = false;
  world = await startWorld({ chain: watched,
    earn: { executor, chosenRoomEnabled: () => true, pollIntervalMs: 3_600_000, checkExecutionReady: async () => {} } });
  const w = world.wallet;
  const agents = [await w.createAgent("A"), await w.createAgent("B"), await w.createAgent("C")];
  await w.setPolicy(agents[0]!.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
  await w.fundAgent(agents[0]!.id, { usdCents: 4000 });
  for (const agent of agents.slice(0, 2)) { await setEarnWithApproval(w, agent.id, true, 10); w.chooseWork(agent.id, true); }
  await eventually(async () => (await w.overview({ fresh: true })).agents[0]?.earn.setAside.lamports !== "0" ? true : null, 30_000);
  // The two registration records: their addresses come from the worker's own state, then they stop existing.
  for (const agent of agents.slice(0, 2)) {
    const hex = loadWorkerState(path.join(world.dataDir, "earn", agent.id)).agentIdHex;
    expect(hex).not.toBeNull();
    unregistered.add((await findAgentPda({ agentId: Uint8Array.from(Buffer.from(hex!, "hex")) }))[0]);
  }
  await w.overview({ fresh: true });
  return w;
}

const panel = async (w: World["wallet"]) => {
  await Promise.all([w.overview(), w.approvalPage(), w.listJobs({ role: "buying" }, true), w.listJobs({ role: "working" }, true), w.listActivity(30)]);
  w.jobInbox(); await w.businessStatus().catch(() => null); await w.readPendingWork();
};

it("the panel set every 25 s for 10 minutes, Market on screen: no single read for an agent that is not registered", async () => {
  const w = await setup();
  w.setPolls({ looking: true, walletTickSeconds: 20 });
  await panel(w);
  calls.length = 0;
  for (let i = 0; i < 24; i++) { world!.clock.now += 25_000; counting = true; await panel(w); counting = false; }
  const registrations = calls.filter(c => unregistered.has(c.key));
  // Old source: 2 per read, 48 in 24 reads (measured).
  // Once every 5 minutes per agent (the cache time), not at every read.
  expect(registrations.length).toBeLessThanOrEqual(4);
  expect(calls.filter(c => SINGLE.test(c.method)).length).toBeLessThanOrEqual(12);
}, 120_000);

it("overview and the cards after each idle pass, hidden, 10 minutes", async () => {
  const w = await setup();
  w.setPolls({ looking: false });
  let reads = 0;
  for (let pass = 0; pass < 2; pass++) {
    world!.clock.now += 300_000;
    await w.tick();
    world!.clock.now += 8_000;
    calls.length = 0; counting = true;
    await Promise.all([w.overview(), w.readPendingWork()]);
    // A second look a few seconds later (the app's reader and the room's reader).
    world!.clock.now += 5_000;
    await Promise.all([w.overview(), w.readPendingWork()]);
    counting = false;
    reads += calls.filter(c => unregistered.has(c.key)).length;
  }
  // Old source: 4 per pass. Now the pass that just ran reads each record once; the looks after it read none.
  expect(reads).toBeLessThanOrEqual(4);
}, 120_000);

it("a registration that lands is shown after the next pass or a fresh overview", async () => {
  const w = await setup();
  await w.overview();
  unregistered.clear();
  expect((await w.overview({ fresh: true })).agents[0]?.earn.setAside.lamports).not.toBe("0");
}, 120_000);
