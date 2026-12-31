import { channel } from "node:diagnostics_channel";
import { limitsFor } from "./standing-world.js";
import { getCompiledTransactionMessageDecoder, type Address, type RpcTransport } from "@solana/kit";
import { getClaimTaskWithJobSpecDiscriminatorBytes, getSetTaskJobSpecDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { limitedTransport } from "../src/chain.js";
import { DEFAULT_EARN_POLL_INTERVAL_MS, type EarnOptions } from "../src/earn.js";
import { readListing } from "../src/market.js";
import { PollPolicy } from "../src/poll-policy.js";
import { RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { CENT, REVIEW_ALLOWANCE, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection, transportThrough } from "./rpc-standin.js";

const second = 1_000;
const minute = 60 * second;
const nativeTimeout = setTimeout;
/** A wait of one second is too short on a busy computer. */
const BUSY = { timeout: 10_000 };
let world: World | undefined;
let stop = () => {};
afterEach(async () => {
  stop();
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

function gate() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, pause: () => { enter(); return wait; } };
}

async function seller(manual: boolean, options: {
  timedRoom?: boolean;
  staleIndex?: boolean;
  maxOpenJobs?: number;
  firstClaim?: Promise<void>;
  beforePin?: () => Promise<void>;
  checkExecutionReady?: EarnOptions["checkExecutionReady"];
  badSpec?: () => boolean;
} = {}) {
  const polls = new PollPolicy(() => Date.now());
  const connection = refusingConnection({ rate: 1_000, burst: 10_000, now: () => Date.now() });
  let transport = connection.base;
  const pace = (host?: string, base: RpcTransport = connection.base, queued?: WeakMap<object, number>) => {
    const paced = host ? limitedTransport(base, new RpcLimit({
      ...rpcLimitFor(host), now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    })) : connection.base;
    transport = !queued ? paced : (config => {
      queued.set(config.payload as object, Date.now());
      return paced(config);
    }) as RpcTransport;
  };
  const claims: number[] = [];
  const sweeps: number[] = [];
  const pinReads: number[] = [];
  const claim = getClaimTaskWithJobSpecDiscriminatorBytes();
  const pin = getSetTaskJobSpecDiscriminatorBytes();
  world = await startWorld({
    config: { polls, now: () => Date.now(), listingRelay: async () => Response.json({ ok: true }) },
    services: base => ({ ...base, resolveAgencUri: async uri => options.badSpec?.()
      ? Buffer.from("{}") : base.resolveAgencUri!(uri) }),
    earn: {
      executor: { argv: [process.execPath, "-e", "process.stdout.write('Bring a book.')",
        ...(options.timedRoom ? ["{jobDeadline}", "{requestSource}"] : []), "{prompt}"],
        mode: "sandboxed", jobRoom: true, isolatedJobRoom: true, timeoutMs: options.timedRoom ? 900_000 : 30_000,
        ...(options.timedRoom && { reserveRevisionBudget: true }), envAllowlist: [] },
      chosenRoomEnabled: () => true,
      ...(options.checkExecutionReady && { checkExecutionReady: options.checkExecutionReady }),
      sharedProbe: () => options.staleIndex ? { keys: async () => [] } : undefined,
      scan: { onCall: ({ what, kind }) => {
        if (what === "open" || what === "index-open") sweeps.push(Date.now());
        if (what === "pins" && kind === "rows") pinReads.push(Date.now());
      } },
    },
    chain: chain => chainThrough(chain, () => transport),
    transport: base => {
      const counted = transportThrough(base, () => transport, () => connection);
      return { ...counted, async sendAndConfirm(tx, guard) {
        const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
        if ("instructions" in message && message.instructions.some(ix => pin.every((byte, i) => byte === ix.data?.[i]))) {
          await options.beforePin?.();
        }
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
  return { wallet, sandbox, id: agent.id, listing: earn.offer!.listing as Address, other: world.listing, claims, sweeps, pinReads, polls, connection, pace };
}

async function buyerFor(wallet: World["wallet"]) {
  const buyer = await wallet.createAgent("Buyer");
  await wallet.setPolicy(buyer.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(buyer.id, { usdCents: 1000 });
  return (listing: Address) => wallet.hire({ agentId: buyer.id, listing, request: "Suggest an indoor activity." });
}

// Let native signing and PDA derivation finish at each simulated clock reading.
async function advance(ms: number, done?: () => boolean) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 200; i++) {
    await new Promise<void>(resolve => nativeTimeout(resolve, 10));
    if (!done || done()) return;
  }
  throw new Error("The expected work did not finish at this clock reading.");
}

// Hold SetTaskJobSpec so the first heartbeat reads the hire before publication.
async function startHire(s: Awaited<ReturnType<typeof seller>>, pin: ReturnType<typeof gate>) {
  const hire = await buyerFor(s.wallet);
  const start = Date.now();
  await advance(42 * second);
  const buying = hire(s.listing);
  try {
    await pin.entered;
    await advance(18 * second, () => s.pinReads.at(-1) === start + minute);
    expect(s.sweeps.at(-1)).toBe(start + minute);
    expect(s.claims).toEqual([]);
    return { start, publish: () => { pin.release(); return buying; } };
  } catch (error) {
    pin.release();
    await buying;
    throw error;
  }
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
  await advance(19 * second);
  if (!heartbeat) {
    expect(claims).toEqual([]);
    await advance(40 * second + 4 * minute);
  }
  await vi.waitFor(() => expect(claims).toHaveLength(1), { interval: 10, timeout: 2000 });
  // The seller looks at its service between two heartbeats too: the buyer waits 20 seconds at most, not a minute.
  expect(sweeps[3]! - landed).toBeGreaterThanOrEqual(heartbeat ? 14_000 : 299_000);
  expect(claims[0]! - landed).toBeLessThanOrEqual(heartbeat ? 20 * second : 5 * minute);
  await vi.waitFor(() => expect(sandbox.deliveries.size).toBe(1), BUSY);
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

it.each([false, true])("picks up a hire seen before its spec, with a stale index=%s", async staleIndex => {
  const pin = gate();
  const room = gate();
  const checks: number[] = [];
  const s = await seller(true, {
    staleIndex, beforePin: pin.pause,
    checkExecutionReady: async ({ admission }) => {
      if (admission?.deadlineMs === undefined) return; // Offer checks are separate from admission for a job.
      checks.push(Date.now());
      await room.pause();
    },
  });
  const { wallet, claims, sandbox } = s;
  const { start, publish } = await startHire(s, pin);
  try {
    await advance(10 * second);
    expect(checks).toEqual([]);
    expect(claims).toEqual([]);
    const { job } = await publish();
    const published = Date.now();
    expect(published - (start + 42 * second)).toBe(28 * second); // T2
    await advance(20 * second, () => checks.length > 0);
    expect(checks.map(at => at - published)).toEqual([20 * second]);
    await advance(6 * second);
    expect(claims).toEqual([]);
    room.release();
    await advance(0, () => claims.length > 0);
    expect(claims.map(at => at - published)).toEqual([26 * second]);
    await vi.waitFor(() => expect(sandbox.deliveries.size).toBe(1), BUSY);
    expect((await wallet.listJobs({ role: "working" }, true)).map(row => row.task)).toEqual([job.task]);
    await advance(3 * minute);
    expect(claims).toHaveLength(1);
  } finally { room.release(); pin.release(); }
}, 30_000);

it.each(["own.invalid", "marketplace.agenc.tech"])("sends within a minute of publication with %s pacing", async host => {
  const pin = gate();
  let delayAdmission = true;
  const s = await seller(true, {
    staleIndex: true, beforePin: pin.pause,
    checkExecutionReady: async ({ admission }) => {
      if (delayAdmission && admission?.deadlineMs !== undefined) await new Promise(resolve => setTimeout(resolve, 6 * second));
    },
  });
  const { publish } = await startHire(s, pin);
  await advance(10 * second);
  await publish();
  const published = Date.now();
  s.connection.calls.length = 0;
  // The buyer is done. Pace all seller calls, including the send, on the fixture transport.
  s.pace(host);
  try {
    for (let i = 0; i < 60 && !s.connection.calls.some(c => c.method === "sendTransaction"); i++) await advance(second);
    const sent = s.connection.calls.find(c => c.method === "sendTransaction");
    expect(s.claims).toHaveLength(1);
    expect(sent!.at - published).toBeLessThan(minute);
    expect(s.connection.calls.some(c => c.refused)).toBe(false);
    console.log("Seller claim after publication (ms)", host, sent!.at - published);
  } finally {
    s.pace();
    delayAdmission = false;
    if (s.claims.length) {
      await advance(10 * second);
      await vi.waitFor(() => expect(s.sandbox.deliveries.size).toBe(1), { timeout: 2_000 });
    }
  }
}, 30_000);

it("looks again twice if the buyer never pins during pickup", async () => {
  const pin = gate();
  const s = await seller(false, { beforePin: pin.pause });
  const { start, publish } = await startHire(s, pin);
  try {
    const rechecks = [start + minute + 10 * second, start + minute + 30 * second];
    await advance(10 * second, () => s.pinReads.at(-1) === rechecks[0]);
    await advance(20 * second, () => s.pinReads.at(-1) === rechecks[1]);
    await advance(90 * second);
    expect(s.sweeps).toEqual([start, start + minute, ...rechecks]);
    for (const recheck of rechecks) {
      const reads = s.connection.calls.filter(call => call.at === recheck);
      expect(reads.length).toBeLessThanOrEqual(6);
      expect(reads.filter(call => call.method === "getProgramAccounts")).toHaveLength(4);
    }
    // The pending pin blocks cancellation. A buyer record lookup can finish on either side of the recheck.
    expect(s.connection.calls.filter(call => call.at > start + minute && call.at < start + 2 * minute &&
      call.method === "readAccountInfo")).toHaveLength(0);
    expect(s.claims).toEqual([]);
  } finally { await publish(); }
}, 30_000);

it.each(["spec", "room"])("keeps the delayed pickup behind the hold and rejects a bad %s", async failure => {
  const pin = gate();
  let published = false;
  const badSpec = vi.fn(() => published && failure === "spec");
  const room = vi.fn();
  const s = await seller(true, {
    staleIndex: true, beforePin: pin.pause, badSpec,
    checkExecutionReady: async ({ admission }) => {
      if (admission?.deadlineMs !== undefined) {
        room();
        throw new Error("Room unavailable");
      }
    },
  });
  const { polls, sweeps, claims } = s;
  const { publish } = await startHire(s, pin);
  await advance(5 * second); // before the first recheck
  await publish();
  published = true;
  badSpec.mockClear();
  polls.noteRefusal(null, Date.now() + 30 * second);
  await advance(29 * second);
  expect(sweeps).toHaveLength(2);
  expect(badSpec).not.toHaveBeenCalled();
  await advance(second, () => failure === "spec" ? badSpec.mock.calls.length > 0 : room.mock.calls.length > 0);
  expect(sweeps).toHaveLength(3);
  expect(badSpec).toHaveBeenCalled();
  expect(room).toHaveBeenCalledTimes(failure === "spec" ? 0 : 1);
  expect(claims).toEqual([]);
}, 30_000);

it("notices a hire in the listing reread after a slow availability check", async () => {
  const slow = gate();
  let delayOffer = false;
  const { wallet, listing, sweeps, claims } = await seller(true, {
    staleIndex: true,
    checkExecutionReady: async ({ admission }) => {
      if (delayOffer && admission?.deadlineMs === undefined) await slow.pause();
    },
  });
  const hire = await buyerFor(wallet);
  delayOffer = true;
  await advance(minute);
  await slow.entered;
  await hire(listing);
  const published = Date.now();
  await advance(10 * second);
  expect(claims).toEqual([]);
  slow.release();
  await advance(0, () => claims.length > 0);
  expect(sweeps.at(-1)! - published).toBe(10 * second);
  expect(claims[0]! - published).toBeLessThan(minute);
  await wallet.tick();
  await advance(minute);
  expect(claims).toHaveLength(1);
}, 30_000);

it("defers the pin recheck while another claim is in flight", async () => {
  const first = gate(), pin = gate();
  let pins = 0;
  const s = await seller(true, {
    staleIndex: true, maxOpenJobs: 2, firstClaim: first.pause(),
    beforePin: async () => { if (++pins === 2) await pin.pause(); },
  });
  const hire = await buyerFor(s.wallet);
  await advance(42 * second);
  const { job } = await hire(s.listing);
  const buying = hire(s.listing);
  try {
    await pin.entered;
    await advance(18 * second, () => s.claims.length === 1);
    pin.release();
    await buying;
    await advance(30 * second);
    expect(s.claims).toHaveLength(1);
    expect(s.sweeps).toHaveLength(2);
  } finally { pin.release(); first.release(); await buying; }
  await vi.waitFor(async () => expect((await s.wallet.getJob(job.id, true)).status).toBe("delivered"), BUSY);
  await advance(5 * second, () => s.claims.length === 2);
  expect(s.sweeps).toHaveLength(3);
  const secondJob = (await buying).job;
  expect(secondJob.task).not.toBe(job.task);
  await vi.waitFor(async () => expect((await s.wallet.getJob(secondJob.id, true)).status).toBe("delivered"), BUSY);
  expect(s.claims).toHaveLength(2);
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
    await vi.waitFor(() => expect(claims).toHaveLength(1), BUSY);
    next = (await hire(listing)).job.task;
    expect(next).not.toBe(first.job.task);
    await expect(hire(listing)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    await wallet.tick();
    await advance(5 * second);
    expect(claims).toHaveLength(1);
  } finally { release(); }
  await vi.waitFor(async () => expect((await wallet.getJob(first.job.id, true)).status).toBe("delivered"), BUSY);
  await advance(5 * second);
  await vi.waitFor(() => expect(claims).toHaveLength(2), BUSY);
  expect((await wallet.listJobs({ role: "working" }, true)).map(row => row.task).sort())
    .toEqual([first.job.task, next].sort());
}, 30_000);

it("looks for the next order between two heartbeats while the agent has no job in hand", async () => {
  const claim = gate();
  const { wallet, sandbox, listing, claims } = await seller(true, { staleIndex: true, maxOpenJobs: 2, firstClaim: claim.pause() });
  const single = vi.spyOn(sandbox.chain, "readRawAccount");
  const looks = () => single.mock.calls.filter(([key]) => key === listing).length;
  const hire = await buyerFor(wallet);
  try {
    single.mockClear();
    await advance(55 * second);
    expect(looks()).toBe(2); // after 20 and 40 seconds, not once more just before the heartbeat
    const { job } = await hire(listing);
    await advance(5 * second, () => claims.length === 1);
    single.mockClear();
    await advance(50 * second);
    expect(looks()).toBe(0);
    claim.release();
    await vi.waitFor(async () => expect((await wallet.getJob(job.id, true)).status).toBe("delivered"), BUSY);
    // The buyer has days to decide. Until then the second place is free.
    single.mockClear();
    await advance(65 * second);
    expect(looks()).toBeGreaterThanOrEqual(2);
  } finally { claim.release(); single.mockRestore(); }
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
  await vi.waitFor(() => expect(claims).toHaveLength(1), BUSY);
}, 30_000);

it("rechecks a live listing missing from the background batch without sending again", async () => {
  const { wallet, sandbox, listing, connection } = await seller(true);
  stop();
  const sent = connection.sent.length;
  const read = sandbox.chain.readRawAccounts;
  const batch = vi.spyOn(sandbox.chain, "readRawAccounts").mockImplementation(async (keys, slot) =>
    (await read(keys, slot)).map((row, i) => keys[i] === listing ? null : row));
  const single = vi.spyOn(sandbox.chain, "readAccountInfo");
  try {
    await wallet.tick();
    expect(batch.mock.calls.some(([keys]) => keys.includes(listing))).toBe(true);
    expect(single).toHaveBeenCalledWith(listing);
    expect(connection.sent).toHaveLength(sent);
  } finally { batch.mockRestore(); single.mockRestore(); }
});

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
  // Two half-hour passes over the main and agent wallets. Neither has a USDC account.
  expect(methods.accountChanges).toBe(4);
  // Two looks at the service between two heartbeats, one account each. The rest is as it was.
  expect(methods.readRawAccount).toBe(120);
  expect(connection.calls.length - 120).toBeLessThanOrEqual(170);
}, 30_000);

// A published order halfway between two looks. Only the seller uses the timed
// connection. Stop at the launch of the room command, before any model work.
it.each(["Hire", "Take job"])("prints the path to the room for %s", async kind => {
  const traces: string[] = [];
  let start = 0, room = 0, previous = 0;
  const queued = new WeakMap<object, number>();
  const rpc = refusingConnection({ rate: 25, burst: 25, now: () => Date.now() });
  const note = (what: string) => {
    const elapsed = Date.now() - start;
    traces.push(`${elapsed}ms (+${elapsed - previous}) #${rpc.calls.length} ${what}`);
    previous = elapsed;
  };
  let ordered = 0;
  const s = await seller(true, { timedRoom: true, beforePin: async () => { ordered = Date.now(); }, checkExecutionReady: async ({ admission }) => {
    if (!start) return;
    note(admission?.ledger ? "held room check" : admission ? "admission" : "availability");
    await new Promise(resolve => setTimeout(resolve, 2000));
    note("check complete");
  } });
  const hire = await buyerFor(s.wallet);
  if (kind === "Take job") await s.wallet.setLimits(s.id, await limitsFor(world!, { work: null }));
  const interval = s.polls.promptTickMs();
  await advance(interval / 2);
  const { job } = await hire(s.listing);
  const quote = kind === "Take job" ? await s.wallet.quoteWork(s.id, job.task!, "claim") : null;
  start = quote ? Date.now() : ordered;
  expect(start).toBeGreaterThan(0);
  note(quote ? "pressed" : "hire on chain, pin published");
  s.pace("marketplace.agenc.tech", (async config => {
    const method = (config.payload as { method: string }).method;
    const reply = rpc.base(config);
    const waited = Date.now() - queued.get(config.payload as object)!;
    note(`${method} (queued ${waited}ms)`);
    const [result] = await Promise.all([reply, new Promise(resolve => setTimeout(resolve, 200))]);
    if (method === "getSignatureStatuses") note("confirmed");
    return result;
  }) as RpcTransport, queued);
  const spawned = () => { if (!room) { room = Date.now(); note("room command"); } };
  const children = channel("child_process");
  children.subscribe(spawned);
  let failed: unknown;
  const decision = quote && s.wallet.decideWork(quote.id, true).catch(error => { failed = error; });
  try {
    for (let i = 0; i < 2 * DEFAULT_EARN_POLL_INTERVAL_MS && !room && !failed; i += 20) {
      await vi.advanceTimersByTimeAsync(20);
      if (i % 200 === 180) await new Promise<void>(resolve => nativeTimeout(resolve, 12));
    }
    console.log(kind, "poll", interval, "worker", DEFAULT_EARN_POLL_INTERVAL_MS, "RPC 200ms, readiness 2000ms\n", traces.join("\n"));
    if (failed) throw failed;
    expect(room).toBeGreaterThan(start);
    expect(room - start).toBeLessThan(quote ? 18_000 : 25_000);
    expect(rpc.calls.length).toBeLessThan(quote ? 54 : 27);
    expect(s.claims).toHaveLength(1);
    expect(rpc.calls.some(c => c.refused)).toBe(false);
  } finally {
    children.unsubscribe(spawned);
    s.pace();
    start = 0;
    await advance(3000);
    await decision;
  }
});

it("still vetoes the deposit when the room closes during the faster pickup", async () => {
  let vetoes = 0;
  const s = await seller(true, { checkExecutionReady: async ({ admission }) => {
    if (admission?.deadlineMs) return () => { ++vetoes; throw new Error("Room closed"); };
  } });
  const hire = await buyerFor(s.wallet);
  const { job } = await hire(s.listing);
  const batch = vi.spyOn(s.sandbox.chain, "readRawAccounts");
  await advance(s.polls.promptTickMs(), () => vetoes > 0);
  expect(s.claims).toEqual([]);
  expect(batch.mock.calls.some(([keys]) => keys.includes(job.task as Address) && keys.length >= 3)).toBe(true);
});

it("leaves a noticed hire for the owner when automatic work is off", async () => {
  const s = await seller(true);
  await s.wallet.setLimits(s.id, await limitsFor(world!, { work: null }));
  const hire = await buyerFor(s.wallet);
  const { job } = await hire(s.listing);
  const batch = vi.spyOn(s.sandbox.chain, "readRawAccounts");
  await advance(s.polls.promptTickMs());
  await advance(DEFAULT_EARN_POLL_INTERVAL_MS);
  await s.wallet.tick();
  const quote = await s.wallet.quoteWork(s.id, job.task!, "claim");
  await expect(s.wallet.applyWork(s.id, quote.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
  expect(s.claims).toEqual([]);
  await s.wallet.decideWork(quote.id, true);
  expect(s.claims).toHaveLength(1);
  expect(batch.mock.calls.some(([keys]) => keys.includes(job.task as Address) && keys.length >= 5)).toBe(true);
});

it("takes an order once on two presses and a worker tick", async () => {
  const s = await seller(true);
  await s.wallet.setLimits(s.id, await limitsFor(world!, { work: null }));
  const hire = await buyerFor(s.wallet);
  const { job } = await hire(s.listing);
  const quote = await s.wallet.quoteWork(s.id, job.task!, "claim");
  const batch = vi.spyOn(s.sandbox.chain, "readRawAccounts");
  const results = await Promise.allSettled([s.wallet.decideWork(quote.id, true), s.wallet.decideWork(quote.id, true)]);
  expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  await advance(DEFAULT_EARN_POLL_INTERVAL_MS);
  expect(s.claims).toHaveLength(1);
  expect(batch.mock.calls.some(([keys]) => keys.includes(job.task as Address) && keys.length >= 5)).toBe(true);
});
