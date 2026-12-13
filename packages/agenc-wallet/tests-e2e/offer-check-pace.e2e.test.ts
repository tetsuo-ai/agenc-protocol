import { getAddressDecoder, lamports } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, findModerationAttestorPda, getListingModerationDiscriminatorBytes, getModerationAttestorEncoder } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import type { Chain } from "../src/chain.js";
import { WalletError } from "../src/errors.js";
import type { AgencWallet } from "../src/wallet.js";
import { eventually, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

// B3 (0.1.19): the safety check passed within seconds on mainnet, but the service went
// on offer 40 to 90 seconds later: the result was read once a minute. For 2 minutes after
// the listing is created or the check is first asked, the result alone is now also read
// between housekeeping passes, at most every 10 seconds. Round 2 (review 24): those reads
// stay far below the AgenC connection's 120 calls a minute, and the check is still asked
// at most once a minute.

const EARN = {
  executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"], mode: "sandboxed" as const,
    envAllowlist: [], timeoutMs: 30_000 },
  // The job finder's own reads stay out of the counts.
  pollIntervalMs: 600_000,
};
const SERVICE = { name: "Line Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };
const MODERATION = getListingModerationDiscriminatorBytes();

let world: World | undefined;
afterEach(async () => {
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
});

/**
 * One agent with one new service. `hidden` keeps the check's record out of sight, as
 * while the marketplace's checker has not written it yet; `calls` counts every Solana call.
 */
async function offering(options: { failAsks?: boolean } = {}) {
  const seen = { asks: [] as number[], calls: 0, hidden: true };
  world = await startWorld({
    earn: EARN,
    chain: chain => new Proxy(chain, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        seen.calls++;
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (key !== "readAccountInfo") return result;
        return (result as ReturnType<Chain["readAccountInfo"]>).then(info =>
          seen.hidden && info !== null && MODERATION.every((byte, i) => info.data[i] === byte) ? null : info);
      };
    } }),
    services: base => ({ ...base, attestListing: input => {
      seen.asks.push(world!.clock.now);
      return options.failAsks ? Promise.reject(new WalletError("NETWORK", "The checker has not seen this listing yet."))
        : base.attestListing(input);
    } }),
  });
  const { wallet, clock } = world;
  const agentId = (await wallet.createAgent("Worker")).id;
  await setEarnWithApproval(wallet, agentId, true, 10);
  await setOfferWithApproval(wallet, agentId, SERVICE);
  await eventually(async () => { await wallet.tick(); return seen.asks.length === 1 && (await offer(wallet, agentId)).status === "being_checked"; });
  return { wallet, clock, agentId, seen };
}

const offer = async (wallet: AgencWallet, agentId: string) =>
  (await wallet.overview()).agents.find((agent) => agent.id === agentId)!.earn.offers[0]!;

/** Move the wallet clock and the fake timers on by 5 seconds, then let the fast read finish. */
async function step(current: { clock: { now: number } }) {
  current.clock.now += 5_000;
  vi.advanceTimersByTime(5_000);
  await new Promise((resolve) => setTimeout(resolve, 60));
}

it("puts a service on offer within 10 seconds of its check passing, between housekeeping passes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const current = await offering();
  const { wallet, agentId, seen } = current;
  // Housekeeping is far off: only the quick reads can notice the check.
  wallet.start(600_000);
  await wallet.tick();
  for (let i = 0; i < 3; i++) await step(current);
  expect((await offer(wallet, agentId)).status).toBe("being_checked");
  seen.hidden = false;
  await step(current);
  await step(current);
  await eventually(async () => (await offer(wallet, agentId)).status === "live", 5_000);
  // Read only: the check was not asked again.
  expect(seen.asks).toHaveLength(1);
}, 60_000);

it("reads the check at most every 10 seconds, at most 60 Solana calls a minute, for one new service", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const current = await offering();
  const { wallet, agentId, seen } = current;
  wallet.start(600_000);
  await wallet.tick();
  const start = current.clock.now;
  const perMinute = [0, 0];
  while (current.clock.now - start < 2 * 60_000) {
    const before = seen.calls;
    await step(current);
    perMinute[current.clock.now - start <= 60_000 ? 0 : 1]! += seen.calls - before;
  }
  expect(perMinute[0]).toBeGreaterThan(0);
  expect(perMinute[0]).toBeLessThanOrEqual(60);
  expect(perMinute[1]).toBeLessThanOrEqual(60);
  expect(seen.asks).toHaveLength(1);
  // After the window nothing reads between passes.
  const after = seen.calls;
  for (let i = 0; i < 4; i++) await step(current);
  expect(seen.calls).toBe(after);
  expect((await offer(wallet, agentId)).status).toBe("being_checked");
}, 120_000);

it("asks the check again at most once a minute, inside the quick window too", async () => {
  const { wallet, clock, seen } = await offering({ failAsks: true });
  const start = clock.now;
  while (clock.now - start < 5 * 60_000) {
    clock.now += 5_000;
    await wallet.tick();
  }
  const gaps = seen.asks.slice(1).map((at, i) => at - seen.asks[i]!);
  expect(gaps.length).toBeGreaterThanOrEqual(4);
  expect(gaps.every((gap) => gap === 60_000)).toBe(true);
}, 120_000);

it("still waits the payment settle window before asking again", async () => {
  let asks = 0, drop = false;
  world = await startWorld({ earn: EARN,
    // The first payment for the check is lost on its way, as a broadcast can be.
    chain: chain => new Proxy(chain, { get(target, key) {
      if (key === "sendSigned") return async (tx: Parameters<typeof chain.sendSigned>[0]) => {
        if (drop) { drop = false; throw new Error("The payment was not confirmed."); }
        return target.sendSigned(tx);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } }),
    services: base => ({ ...base, attestListing: input => { asks++; if (asks === 1) drop = true; return base.attestListing(input); } }) });
  const { wallet, clock } = world;
  const agentId = (await wallet.createAgent("Worker")).id;
  await setEarnWithApproval(wallet, agentId, true, 10);
  await setOfferWithApproval(wallet, agentId, SERVICE);
  await eventually(async () => { await wallet.tick(); return asks === 1; });
  const paidAt = clock.now;
  while (clock.now - paidAt < 115_000) {
    clock.now += 5_000;
    await wallet.tick();
    expect(asks).toBe(1);
  }
  clock.now = paidAt + 120_000;
  await wallet.tick();
  expect(asks).toBe(2);
  expect((await offer(wallet, agentId)).status).toBe("live");
}, 120_000);

// Round 3 (review 25): a service whose check passed was left being checked while a sibling
// service's step kept failing, and the quick reads ran a full pass every 5 seconds. The
// quick reads had no budget across services and moderators either.

/** Fake trusted moderators the marketplace's services may name besides its own. */
const extraModerator = (i: number) => {
  const bytes = new Uint8Array(32);
  bytes[0] = 200 + i;
  return getAddressDecoder().decode(bytes);
};

async function store(names: string[], options: { brokenName?: string; extraModerators?: number } = {}) {
  const seen = { asks: 0, calls: 0, hidden: true };
  world = await startWorld({
    earn: EARN,
    chain: chain => new Proxy(chain, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        seen.calls++;
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (key !== "readAccountInfo") return result;
        return (result as ReturnType<Chain["readAccountInfo"]>).then(info =>
          seen.hidden && info !== null && MODERATION.every((byte, i) => info.data[i] === byte) ? null : info);
      };
    } }),
    services: base => ({ ...base,
      trustedModerators: async () => [...await base.trustedModerators(),
        ...Array.from({ length: options.extraModerators ?? 0 }, (_, i) => extraModerator(i))],
      publishListing: input => options.brokenName && JSON.stringify(input.spec).includes(options.brokenName)
        ? Promise.reject(new Error("The description host is not answering.")) : base.publishListing(input),
      attestListing: input => { seen.asks++; return base.attestListing(input); } }),
  });
  const { wallet } = world;
  const agentId = (await wallet.createAgent("Worker")).id;
  await setEarnWithApproval(wallet, agentId, true, 10);
  for (const name of names) await setOfferWithApproval(wallet, agentId, { ...SERVICE, name });
  await eventually(async () => {
    await wallet.tick();
    const offers = (await wallet.overview()).agents.find((agent) => agent.id === agentId)!.earn.offers;
    return seen.asks === names.length && offers.filter((o) => o.status === "being_checked").length === names.length;
  });
  return { wallet, clock: world.clock, agentId, seen };
}

const statuses = async (wallet: AgencWallet, agentId: string) =>
  Object.fromEntries((await wallet.overview()).agents.find((agent) => agent.id === agentId)!.earn.offers.map((o) => [o.name, o.status]));

it("puts a checked service on offer within 10 seconds while a sibling service's step keeps failing", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const current = await store(["Line Writer"], { brokenName: "Broken Writer" });
  const { wallet, agentId, seen } = current;
  // A second service whose description never publishes: every pass ends with it unsettled,
  // so the first one is marked done for that pass and no later pass takes its step.
  await setOfferWithApproval(wallet, agentId, { ...SERVICE, name: "Broken Writer" });
  for (let i = 0; i < 2; i++) await wallet.tick();
  expect(await statuses(wallet, agentId)).toMatchObject({ "Line Writer": "being_checked" });
  wallet.start(600_000);
  await wallet.tick();
  const before = seen.calls;
  seen.hidden = false;
  await step(current);
  await step(current);
  await eventually(async () => (await statuses(wallet, agentId))["Line Writer"] === "live", 5_000);
  // No listing pass ran: a quick read and one read of the listing.
  expect(seen.calls - before).toBeLessThanOrEqual(10);
  // Settled: nothing more is read between passes.
  const after = seen.calls;
  for (let i = 0; i < 4; i++) await step(current);
  expect(seen.calls).toBe(after);
}, 60_000);

it("reads at most one service of an agent every 10 seconds: 4 new services, 2 extra moderators", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const names = ["Line Writer", "Poem Writer", "Joke Writer", "Card Writer"];
  const current = await store(names, { extraModerators: 2 });
  const { wallet, agentId, seen } = current;
  wallet.start(600_000);
  await wallet.tick();
  const start = current.clock.now;
  const before = seen.calls;
  while (current.clock.now - start < 60_000) await step(current);
  const minute = seen.calls - before;
  expect(minute).toBeGreaterThan(0);
  expect(minute).toBeLessThanOrEqual(60);
  // The checks pass: every service goes on offer from the quick reads, one every 10 seconds.
  seen.hidden = false;
  const passed = seen.calls;
  for (let i = 0; i < 9; i++) await step(current);
  await eventually(async () => Object.values(await statuses(wallet, agentId)).every((status) => status === "live"), 5_000);
  expect(seen.calls - passed).toBeLessThanOrEqual(60 * 45 / 60);
}, 120_000);

// Round 4 (review 28): the quick read's settle rechecked the service before reading the
// listing back, but not after. A person who took it off offer during that read saw it live.
it("never shows a service live that was taken off offer while its quick read was reading the listing", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let hold: Promise<void> | null = null, release = () => {}, held = () => {};
  const reading = new Promise<void>((resolve) => { held = resolve; });
  const seen = { asks: 0, hidden: true };
  let listingAddress = "";
  world = await startWorld({
    earn: EARN,
    chain: chain => new Proxy(chain, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "readAccountInfo") return value.bind(target);
      return async (address: string, ...rest: unknown[]) => {
        if (hold && address === listingAddress) { held(); await hold; }
        const info = await (value as (...a: unknown[]) => ReturnType<Chain["readAccountInfo"]>).apply(target, [address, ...rest]);
        return seen.hidden && info !== null && MODERATION.every((byte, i) => info.data[i] === byte) ? null : info;
      };
    } }),
    services: base => ({ ...base, attestListing: input => { seen.asks++; return base.attestListing(input); } }),
  });
  const current = { clock: world.clock };
  const { wallet } = world;
  const agentId = (await wallet.createAgent("Worker")).id;
  await setEarnWithApproval(wallet, agentId, true, 10);
  await setOfferWithApproval(wallet, agentId, SERVICE);
  await eventually(async () => { await wallet.tick(); return seen.asks === 1 && (await offer(wallet, agentId)).status === "being_checked"; });
  const { id, listing } = await offer(wallet, agentId);
  listingAddress = listing!;
  const shown: string[] = [];
  wallet.on((event) => { if (event.type === "overview") void offer(wallet, agentId).then((o) => shown.push(o.status)); });
  wallet.start(600_000);
  await wallet.tick();
  // The check passed; the quick read finds it and holds on reading the listing back.
  hold = new Promise<void>((resolve) => { release = resolve; });
  seen.hidden = false;
  current.clock.now += 5_000;
  vi.advanceTimersByTime(5_000);
  await reading;
  const off = wallet.setOffer(agentId, null, id);
  await new Promise((resolve) => setTimeout(resolve, 50));
  hold = null;
  release();
  await off;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(shown).not.toContain("live");
  expect(await offer(wallet, agentId)).toMatchObject({ status: "paused", wanted: false });
}, 60_000);

// Round 4 (review 28): the quick-read budget was per agent, so several agents together
// still went over the AgenC connection's 120 calls a minute. It is now one read every
// 10 seconds for the whole wallet.
it("keeps the quick reads of 2 agents' new services within 60 Solana calls a minute, with 2 registered moderators", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const seen = { asks: 0, calls: 0, hidden: true };
  const moderators = [extraModerator(0), extraModerator(1)];
  world = await startWorld({
    earn: EARN,
    chain: chain => new Proxy(chain, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        seen.calls++;
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (key !== "readAccountInfo") return result;
        return (result as ReturnType<Chain["readAccountInfo"]>).then(info =>
          seen.hidden && info !== null && MODERATION.every((byte, i) => info.data[i] === byte) ? null : info);
      };
    } }),
    services: base => ({ ...base,
      trustedModerators: async () => [...await base.trustedModerators(), ...moderators],
      attestListing: input => { seen.asks++; return base.attestListing(input); } }),
  });
  // Both are registered attestors, not exiting: each quick read also reads their records.
  for (const moderator of moderators) {
    const [pda, bump] = await findModerationAttestorPda({ attestor: moderator });
    const data = getModerationAttestorEncoder().encode({ attestor: moderator, assignedBy: moderator, assignedAt: 1n, bump,
      bondLamports: 0n, registeredAt: 1n, exitAt: 0n, reserved: new Uint8Array(8) });
    world.sandbox.market.svm.setAccount({ address: pda, data: data as Uint8Array, executable: false, lamports: lamports(10_000_000n),
      programAddress: AGENC_COORDINATION_PROGRAM_ADDRESS, space: BigInt(data.length) });
  }
  const { wallet } = world;
  const agents: string[] = [];
  for (const name of ["Writer", "Painter"]) {
    const agentId = (await wallet.createAgent(name)).id;
    agents.push(agentId);
    await setEarnWithApproval(wallet, agentId, true, 10);
    for (const service of ["Line", "Card"]) await setOfferWithApproval(wallet, agentId, { ...SERVICE, name: `${service} ${name}` });
  }
  const all = async () => (await Promise.all(agents.map((agentId) => statuses(wallet, agentId)))).flatMap(Object.values);
  await eventually(async () => {
    await wallet.tick();
    return seen.asks === 4 && (await all()).every((status) => status === "being_checked");
  });
  const current = { clock: world.clock };
  wallet.start(600_000);
  await wallet.tick();
  const start = current.clock.now;
  const before = seen.calls;
  while (current.clock.now - start < 60_000) await step(current);
  const minute = seen.calls - before;
  expect(minute).toBeGreaterThan(0);
  expect(minute).toBeLessThanOrEqual(60);
  // The checks pass: each service of both agents goes on offer from the quick reads.
  seen.hidden = false;
  for (let i = 0; i < 9; i++) await step(current);
  await eventually(async () => (await all()).every((status) => status === "live"), 5_000);
}, 120_000);
