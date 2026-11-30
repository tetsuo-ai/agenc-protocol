import { afterEach, expect, it, vi } from "vitest";
import { WalletError } from "../src/errors.js";
import type { AgencWallet } from "../src/wallet.js";
import { eventually, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

// B3 (0.1.19): the safety check passed within seconds on mainnet, but the service went
// on offer 40 to 90 seconds later: the result was read once a minute. It is now read
// every 5 seconds for the first 2 minutes after the listing is created or the check is
// first asked, and every 60 seconds after that.

const EARN = {
  executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"], mode: "sandboxed" as const,
    envAllowlist: [], timeoutMs: 30_000 },
  pollIntervalMs: 150,
};
const SERVICE = { name: "Line Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };

let world: World | undefined;
afterEach(async () => {
  await world?.wallet.close();
  world = undefined;
  vi.useRealTimers();
});

/** A checker that has not seen the new listing yet answers with a temporary failure. */
async function offering(failures: number) {
  let asks = 0;
  world = await startWorld({ earn: EARN, services: base => ({ ...base, attestListing: input => {
    asks++;
    if (asks <= failures) return Promise.reject(new WalletError("NETWORK", "The checker has not seen this listing yet."));
    return base.attestListing(input);
  } }) });
  const agent = await world.wallet.createAgent("Worker");
  return { wallet: world.wallet, clock: world.clock, agentId: agent.id, asks: () => asks };
}

const offer = async (wallet: AgencWallet, agentId: string) =>
  (await wallet.overview()).agents.find((agent) => agent.id === agentId)!.earn.offers[0]!;

it("asks again and reads the result 5 seconds after a new listing's first check, not a minute", async () => {
  const { wallet, clock, agentId, asks } = await offering(1);
  await setEarnWithApproval(wallet, agentId, true, 10);
  await setOfferWithApproval(wallet, agentId, SERVICE);
  await eventually(async () => { await wallet.tick(); return asks() === 1 && (await offer(wallet, agentId)).status === "being_checked"; });
  clock.now += 4_000;
  await wallet.tick();
  expect(asks()).toBe(1);
  clock.now += 1_000;
  await wallet.tick();
  expect(asks()).toBe(2);
  expect((await offer(wallet, agentId)).status).toBe("live");
}, 60_000);

it("backs off to once a minute 2 minutes after the check was first asked", async () => {
  const { wallet, clock, agentId, asks } = await offering(Number.MAX_SAFE_INTEGER);
  await setEarnWithApproval(wallet, agentId, true, 10);
  await setOfferWithApproval(wallet, agentId, SERVICE);
  await eventually(async () => { await wallet.tick(); return asks() === 1; });
  const times: number[] = [clock.now];
  const start = clock.now;
  let seen = 1;
  while (clock.now - start < 5 * 60_000) {
    clock.now += 5_000;
    await wallet.tick();
    if (asks() > seen) { seen = asks(); times.push(clock.now); }
  }
  const gaps = times.slice(1).map((at, i) => at - times[i]!);
  // Every 5 seconds inside the window, then every 60 seconds.
  expect(gaps.filter((_, i) => times[i + 1]! - start <= 2 * 60_000).every((gap) => gap === 5_000)).toBe(true);
  expect(gaps.filter((_, i) => times[i]! - start >= 2 * 60_000).every((gap) => gap === 60_000)).toBe(true);
  expect(gaps.filter((gap) => gap === 60_000).length).toBeGreaterThanOrEqual(2);
  expect((await offer(wallet, agentId)).status).toBe("being_checked");
}, 120_000);

it("reads a fresh check on a 5-second timer between the once-a-minute housekeeping passes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { wallet, clock, agentId, asks } = await offering(1);
  await setEarnWithApproval(wallet, agentId, true, 10);
  await setOfferWithApproval(wallet, agentId, SERVICE);
  await eventually(async () => { await wallet.tick(); return asks() === 1 && (await offer(wallet, agentId)).status === "being_checked"; });
  wallet.start();
  // start() runs one pass at once; let it finish so only the timers move on.
  await wallet.tick();
  clock.now += 5_000;
  // The housekeeping timer (60 seconds) does not fire; the quick-read timer does.
  vi.advanceTimersByTime(5_000);
  await eventually(async () => (await offer(wallet, agentId)).status === "live", 10_000);
  expect(asks()).toBe(2);
}, 60_000);

it("still waits the payment settle window before asking again inside the quick window", async () => {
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
