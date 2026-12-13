// A storefront value must never decide a signed amount. The wallet's `#freshRate()` reads
// the price WITHOUT `fresh: true` in several money paths (the automatic top-up of an agent, `#toLamports` for
// transfers and service prices, the agent's daily room for a review). With shared reads on, that read is answered by
// the storefront.
import { afterEach, expect, it } from "vitest";
import { SharedReads, sharedPrice } from "../src/shared-reads.js";
import { startWorld, SOL, type World } from "./harness.js";

let w: World | undefined;
afterEach(async () => {
  await w?.wallet.close();
  w = undefined;
});

/** The lamports the automatic top-up moves to a new agent whose rule says "keep 2 dollars, at most 10 dollars a day". */
async function toppedUp(storefrontPrice: (chainPrice: number) => number | null): Promise<{ moved: bigint; chainPrice: number }> {
  let chainPrice = 0;
  w = await startWorld({ mainLamports: 500n * SOL });
  chainPrice = (await w.sandbox.prices.solUsd({ fresh: true }))!;
  const answer = storefrontPrice(chainPrice);
  const shared = new SharedReads({
    enabled: answer !== null,
    fetch: (async () => new Response(JSON.stringify({ solUsd: answer }), { status: 200 })) as unknown as typeof fetch,
  });
  await w.wallet.close();
  w.wallet = await w.reopen({ prices: sharedPrice(shared, w.sandbox.prices), shared });
  const agent = await w.wallet.createAgent("Helper");
  await w.wallet.setPolicy(agent.id, { askAboveCents: 100, refill: { enabled: true, topUpToCents: 200, perDayCents: 1000 } });
  const before = await w.balance(agent.address);
  await w.wallet.tick();
  await w.wallet.tick();
  return { moved: (await w.balance(agent.address)) - before, chainPrice };
}

it("the automatic top-up moves the same lamports whatever price the storefront shows", async () => {
  const honest = await toppedUp(() => null);                  // shared reads off: the chain's price
  await w!.wallet.close();
  const hostile = await toppedUp(price => price / 4);         // a storefront that shows a quarter of the price
  expect(honest.moved).toBeGreaterThan(0n);
  // A hostile storefront must not change what the wallet signs.
  expect(hostile.moved).toBe(honest.moved);
}, 120_000);

/** A wallet whose storefront shows `shown(chainPrice)` for display and whose chain price is the sandbox's own. */
async function openWith(shown: (chainPrice: number) => number | null, extra: Parameters<typeof startWorld>[0] = {}) {
  w = await startWorld({ mainLamports: 500n * SOL, ...extra });
  const chainPrice = (await w.sandbox.prices.solUsd({ fresh: true }))!;
  const answer = shown(chainPrice);
  const shared = new SharedReads({
    enabled: answer !== null,
    fetch: (async () => new Response(JSON.stringify({ solUsd: answer }), { status: 200 })) as unknown as typeof fetch,
  });
  await w.wallet.close();
  w.wallet = await w.reopen({ prices: sharedPrice(shared, w.sandbox.prices), shared });
  return w;
}

const hostile = (price: number): number => price / 4;

// Dollar conversions: fund, reclaim and withdraw in dollars all go through the chain price.
it("a dollar amount for an agent moves the same lamports whatever price the storefront shows", async () => {
  const moved: bigint[] = [];
  for (const shown of [() => null, hostile]) {
    await w?.wallet.close();
    const world = await openWith(shown);
    const agent = await world.wallet.createAgent("Helper");
    const before = await world.balance(agent.address);
    await world.wallet.fundAgent(agent.id, { usdCents: 300 });
    moved.push((await world.balance(agent.address)) - before);
  }
  expect(moved[0]).toBeGreaterThan(0n);
  expect(moved[1]).toBe(moved[0]);
}, 120_000);

// Service price: a price in dollars is turned into lamports with the chain price.
it("a service priced in dollars is quoted at the same lamports whatever price the storefront shows", async () => {
  const quoted: string[] = [];
  for (const shown of [() => null, hostile]) {
    await w?.wallet.close();
    const world = await openWith(shown, { earn: { executor: { argv: [process.execPath, "-e", "process.stdout.write('Done.')", "{prompt}"],
      mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 }, pollIntervalMs: 150 } });
    const agent = await world.wallet.createAgent("Seller");
    const quote = await world.wallet.quoteEarn(agent.id, { name: "Haiku", summary: "A haiku.", price: { usdCents: 20 } } as never);
    quoted.push(JSON.stringify(quote, (_key, value) => typeof value === "bigint" ? value.toString() : value).replace(/"(id|quoteId|expiresAt|agentId)":"?[^,}]*"?,?/g, ""));
  }
  expect(quoted[0]).toContain("lamports");
  expect(quoted[1]).toBe(quoted[0]);
}, 120_000);

// Allowances: the agent's daily room and its rule's amounts are lamports figured from the chain price. The panel
// (an overview) may show the storefront's price beside them, and nothing else does.
it("the price the storefront shows reaches the panel only", async () => {
  const asked: { fresh?: boolean; display?: boolean }[] = [];
  await w?.wallet.close();
  const world = await openWith(() => null);
  const inner = world.sandbox.prices;
  await world.wallet.close();
  world.wallet = await world.reopen({ prices: { ...(inner.remainingMs ? { remainingMs: () => inner.remainingMs!() } : {}), solUsd: async options => { asked.push({ ...options }); return inner.solUsd(options); } } });
  const agent = await world.wallet.createAgent("Helper");
  await world.wallet.setPolicy(agent.id, { askAboveCents: 100, refill: { enabled: true, topUpToCents: 200, perDayCents: 1000 } });
  await world.wallet.fundAgent(agent.id, { usdCents: 300 });
  await world.wallet.tick();
  await world.wallet.tick();
  const money = asked.filter(call => call.display !== true);
  expect(money.length).toBeGreaterThan(0);
  expect(asked.some(call => call.display === true && call.fresh === true)).toBe(false);
  await world.wallet.overview();
  expect(asked.some(call => call.display === true)).toBe(true);
}, 120_000);
