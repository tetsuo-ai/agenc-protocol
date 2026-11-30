import { getListingModerationDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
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
