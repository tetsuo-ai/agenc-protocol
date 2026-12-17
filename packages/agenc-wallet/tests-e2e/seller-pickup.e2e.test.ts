import { getCompiledTransactionMessageDecoder, type Address } from "@solana/kit";
import { getClaimTaskWithJobSpecDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { readListing } from "../src/market.js";
import { PollPolicy } from "../src/poll-policy.js";
import { CENT, REVIEW_ALLOWANCE, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection, transportThrough } from "./rpc-standin.js";

const second = 1_000;
const minute = 60 * second;
const nativeTimeout = setTimeout;
let world: World | undefined;
let stop = () => {};
afterEach(async () => {
  stop();
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

async function seller(manual: boolean, options: { staleIndex?: boolean; maxOpenJobs?: number; firstClaim?: Promise<void> } = {}) {
  const polls = new PollPolicy(() => Date.now());
  const connection = refusingConnection({ rate: 1_000, burst: 10_000, now: () => Date.now() });
  const claims: number[] = [];
  const sweeps: number[] = [];
  const claim = getClaimTaskWithJobSpecDiscriminatorBytes();
  world = await startWorld({
    config: { polls, now: () => Date.now(), listingRelay: async () => Response.json({ ok: true }) },
    earn: {
      executor: { argv: [process.execPath, "-e", "process.stdout.write('Bring a book.')", "{prompt}"],
        mode: "sandboxed", jobRoom: true, isolatedJobRoom: true, timeoutMs: 30_000, envAllowlist: [] },
      chosenRoomEnabled: () => true,
      sharedProbe: () => options.staleIndex ? { keys: async () => [] } : undefined,
      scan: { onCall: ({ what }) => { if (what === "open" || what === "index-open") sweeps.push(Date.now()); } },
    },
    chain: chain => chainThrough(chain, () => connection.base),
    transport: base => {
      const counted = transportThrough(base, () => connection.base, () => connection);
      return { ...counted, async sendAndConfirm(tx, guard) {
        const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
        if ("instructions" in message && message.instructions.some(ix => claim.every((byte, i) => byte === ix.data?.[i]))) {
          claims.push(Date.now());
          if (claims.length === 1 && options.firstClaim) await options.firstClaim;
        }
        return counted.sendAndConfirm(tx, guard);
      } };
    },
  });
  const { wallet, sandbox } = world;
  const agent = await wallet.createAgent("Writer");
  wallet.chooseWork(agent.id, manual);
  vi.useFakeTimers();
  await setEarnWithApproval(wallet, agent.id, true, 10);
  await setOfferWithApproval(wallet, agent.id, {
    name: "Rainy Day Ideas", summary: "One idea for a rainy day.", price: { usdCents: 30 },
    terms: { maxOpenJobs: options.maxOpenJobs ?? 1, deliverySecs: 3600 },
  });
  await wallet.tick();
  const earn = (await wallet.overview()).agents[0]!.earn;
  expect(earn).toMatchObject({ chooseOpenJobs: manual, offer: { status: "live" } });
  wallet.setPolls({ visible: false, looking: false });
  stop = wallet.startListingHeartbeats();
  return { wallet, sandbox, listing: earn.offer!.listing as Address, other: world.listing, claims, sweeps, polls, connection };
}

async function buyerFor(wallet: World["wallet"]) {
  const buyer = await wallet.createAgent("Buyer");
  await wallet.setPolicy(buyer.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(buyer.id, { usdCents: 1000 });
  return (listing: Address) => wallet.hire({ agentId: buyer.id, listing, request: "Suggest an indoor activity." });
}

// Let native signing and PDA derivation finish at each simulated clock reading.
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await new Promise<void>(resolve => nativeTimeout(resolve, 10));
}

it.each([
  { manual: true, heartbeat: false, stale: false }, // Control with only the watcher's own chain probes.
  { manual: true, heartbeat: true, stale: true },
  { manual: false, heartbeat: true, stale: false },
])("times a one-slot hire with chooseOpenJobs=$manual and listing updates=$heartbeat", async ({ manual, heartbeat, stale }) => {
  const { wallet, sandbox, listing, other, claims, sweeps } = await seller(manual, { staleIndex: stale });
  const hire = await buyerFor(wallet);
  const start = Date.now();
  // Empty sweeps at 0, 120 and 360 seconds. The next one sleeps for five minutes.
  for (let i = 0; i < 6; i++) await advance(minute);
  expect(sweeps.map(at => at - start)).toEqual([0, 120_000, 360_000]);
  if (!heartbeat) stop();
  await advance(second);
  if (manual) await sandbox.postOpenJob({ title: "Open job", instructions: "Write a line.", rewardLamports: 50n * CENT });
  else await hire(other); // A different provider's hire must be left alone.
  const { job } = await hire(listing);
  expect(job.task).toBeTruthy();
  const landed = Date.now();
  expect(await readListing(sandbox.chain, listing)).toMatchObject({ openJobs: 1, totalHires: 1n, maxOpenJobs: 1 });
  await expect(hire(listing)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  await advance(59 * second);
  if (!heartbeat) {
    expect(claims).toEqual([]);
    await advance(4 * minute);
  }
  await vi.waitFor(() => expect(claims).toHaveLength(1), { interval: 10, timeout: 2000 });
  expect(sweeps[3]! - landed).toBeGreaterThanOrEqual(heartbeat ? 59_000 : 299_000);
  expect(claims[0]! - landed).toBeLessThanOrEqual(heartbeat ? minute : 5 * minute);
  await vi.waitFor(() => expect(sandbox.deliveries.size).toBe(1));
  expect((await wallet.listJobs({ role: "working" }, true)).map(row => row.task)).toEqual([job.task]);
  // Housekeeping and later heartbeats see the same occupied slot.
  if (heartbeat) {
    const before = sweeps.length;
    await wallet.tick();
    await advance(5 * second);
    expect(sweeps).toHaveLength(before);
  }
  await advance(5 * minute);
  expect(claims).toHaveLength(1);
}, 30_000);

it("leaves an in-flight claim alone and takes the second slot while the first delivery awaits review", async () => {
  let release!: () => void;
  const firstClaim = new Promise<void>(resolve => { release = resolve; });
  const { wallet, listing, claims } = await seller(true, { staleIndex: true, maxOpenJobs: 2, firstClaim });
  const hire = await buyerFor(wallet);
  const first = await hire(listing);
  await wallet.tick();
  let next: string | null;
  try {
    await vi.waitFor(() => expect(claims).toHaveLength(1));
    next = (await hire(listing)).job.task;
    expect(next).not.toBe(first.job.task);
    await expect(hire(listing)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    await wallet.tick();
    await advance(5 * second);
    expect(claims).toHaveLength(1);
  } finally { release(); }
  await vi.waitFor(async () => expect((await wallet.getJob(first.job.id, true)).status).toBe("delivered"));
  await advance(5 * second);
  await vi.waitFor(() => expect(claims).toHaveLength(2));
  expect((await wallet.listJobs({ role: "working" }, true)).map(row => row.task).sort())
    .toEqual([first.job.task, next].sort());
}, 30_000);

it("keeps a hire seen by housekeeping during a daily hold until discovery can resume", async () => {
  const { wallet, listing, claims, sweeps, polls } = await seller(true, { staleIndex: true });
  stop();
  const hire = await buyerFor(wallet);
  await hire(listing);
  polls.noteRefusal(null, Date.now() + 30 * second);
  await wallet.tick();
  await advance(29 * second);
  expect(sweeps).toHaveLength(1);
  expect(claims).toHaveLength(0);
  await advance(second);
  await vi.waitFor(() => expect(claims).toHaveLength(1));
}, 30_000);

it("counts a hidden idle hour with one live service and no hires", async () => {
  const { wallet, connection } = await seller(true);
  wallet.start();
  await advance(10 * second);
  connection.calls.length = 0;
  for (let i = 0; i < 60; i++) {
    await advance(50 * second);
    await advance(10 * second);
  }
  const methods: Record<string, number> = {};
  for (const { method } of connection.calls) methods[method] = (methods[method] ?? 0) + 1;
  console.log("Seller idle hour", connection.calls.length, methods);
  expect(methods.sendTransaction).toBeUndefined();
  expect(methods.getProgramAccounts).toBe(40);
  expect(connection.calls.length).toBeLessThanOrEqual(170);
}, 30_000);
