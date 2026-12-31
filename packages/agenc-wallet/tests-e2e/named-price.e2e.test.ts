// An order is paid without a question only at a price it names: the exact one, a ceiling, or the one the agent's last
// look at the service showed. Every other order waits for the owner with the price the service has now.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { findProtocolConfigPda, getServiceListingDecoder, getServiceListingEncoder } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { ShownServices } from "../src/client/discovery-tool.js";
import { USDC_MINT } from "../src/client/format.js";
import { connectWallet, type WalletClient } from "../src/client/socket-client.js";
import { runMarketTool } from "../src/client/tools.js";
import { serveWallet, type WalletServer } from "../src/server.js";
import { accountsThrough, CENT, startWorld, type World } from "./harness.js";
import { buyingWorld, giveUsdc, limitsFor, openUsdc, priceInUsdc, usdcOf } from "./standing-world.js";

let world: World | undefined;
const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  await world?.wallet.close();
  world = undefined;
});

/** The seller saves its service anew: every change counts the version up, as on the marketplace. */
function resave(w: World, change: { price?: bigint; words?: number; deliverySecs?: number }, listing: Address = w.listing) {
  const { svm } = w.sandbox.market;
  const raw = svm.getAccount(listing);
  if (!raw.exists) throw new Error("No listing");
  const account = getServiceListingDecoder().decode(raw.data);
  const bytes = getServiceListingEncoder().encode({ ...account, version: account.version + 1n,
    ...(change.price !== undefined && { price: change.price }),
    ...(change.words !== undefined && { specHash: new Uint8Array(32).fill(change.words) }),
    ...(change.deliverySecs !== undefined && { defaultDeadlineSecs: BigInt(change.deliverySecs) }) });
  svm.setAccount({ ...raw, data: Uint8Array.from(bytes), space: BigInt(bytes.length) });
}

/** An agent with money of its own that may spend up to 5.00 alone. The practice service costs 20 cents. */
async function buyer(options: Parameters<typeof startWorld>[0] = {}) {
  world = await startWorld({ ordersAsWritten: true, ...options });
  const { wallet } = world;
  const agent = await wallet.createAgent("Buyer");
  await wallet.fundAgent(agent.id, { usdCents: 1_000 });
  await wallet.setPolicy(agent.id, { askAboveCents: 500, refill: { enabled: false, topUpToCents: 0, perDayCents: 1_000 } });
  const order = { agentId: agent.id, listing: world.listing, request: "A haiku about rain." };
  return { world, wallet, agent, order };
}

const PRICE = (20n * CENT).toString();

describe("an order for a service", () => {
  it("waits for the owner with the current price when it names none, and the yes pays it from the agent's money", async () => {
    const { world, wallet, agent, order } = await buyer();
    resave(world, { price: 90n * CENT });
    const before = await world.balance(agent.address), main = await world.balance(wallet.mainAddress);
    const { job, approval } = await wallet.hire(order);
    expect(job.status).toBe("needs_approval");
    expect(approval).toMatchObject({ price: { lamports: (90n * CENT).toString(), usdCents: 90 }, fromMain: { lamports: "0" }, unpriced: true });
    expect(await wallet.getApproval(approval!.id)).toMatchObject({ approval: { unpriced: true } });
    expect(await world.balance(agent.address)).toBe(before);
    expect((await wallet.decideApproval(approval!.id, true)).status).toBe("waiting");
    expect(before - await world.balance(agent.address)).toBeGreaterThan(90n * CENT);
    expect(await world.balance(wallet.mainAddress)).toBe(main);
  });

  it.each([
    ["the exact price", { expectedPriceLamports: PRICE }],
    ["a ceiling", { maxPriceCents: 20 }],
    ["the displayed limit", { displayedLimitCents: 25 }],
    ["the last look", { seen: { price: PRICE, deliverySecs: 3_600 } }],
  ])("goes out at once when it names %s", async (_name, named) => {
    const { wallet, order } = await buyer();
    const { job, approval } = await wallet.hire({ ...order, ...named });
    expect([approval, job.status, job.price.usdCents]).toEqual([null, "waiting", 20]);
  });

  it.each([
    ["the exact price", { expectedPriceLamports: PRICE }],
    ["a ceiling", { maxPriceCents: 20 }],
    ["the last look", { seen: { price: PRICE, deliverySecs: 3_600 } }],
    ["the last look and a higher ceiling", { seen: { price: PRICE, deliverySecs: 3_600 }, maxPriceCents: 400 }],
  ])("is refused at a price that changed since it named %s", async (_name, named) => {
    const { world, wallet, agent, order } = await buyer();
    resave(world, { price: 90n * CENT });
    const before = await world.balance(agent.address);
    await expect(wallet.hire({ ...order, ...named })).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    expect(await world.balance(agent.address)).toBe(before);
    expect(await wallet.listApprovals()).toEqual([]);
  });

  it("asks for the main balance when the agent's own money does not cover it", async () => {
    world = await startWorld({ ordersAsWritten: true });
    const agent = await world.wallet.createAgent("Buyer");
    const { approval } = await world.wallet.hire({ agentId: agent.id, listing: world.listing, request: "A haiku.", maxPriceCents: 20 });
    expect(BigInt(approval!.fromMain.lamports)).toBeGreaterThan(20n * CENT);
    // It would wait with a price as well, so the missing one is not named as the reason.
    const unnamed = await world.wallet.hire({ agentId: agent.id, listing: world.listing, request: "Another haiku." });
    expect([approval, unnamed.approval].map(view => view!.unpriced)).toEqual([undefined, undefined]);
  });

  it("answers a repeated call with the job it made, whatever a later look showed", async () => {
    const { world, wallet, agent, order } = await buyer();
    const call = { ...order, idempotencyKey: "call-1" };
    const first = await wallet.hire({ ...call, seen: { price: PRICE, deliverySecs: 3_600 } });
    expect(first.approval).toBeNull();
    const after = await world.balance(agent.address);
    resave(world, { price: 90n * CENT });
    for (const again of [{ seen: { price: (90n * CENT).toString(), deliverySecs: 3_600 } }, {}])
      expect((await wallet.hire({ ...call, ...again })).job.id).toBe(first.job.id);
    expect(await world.balance(agent.address)).toBe(after);
  });
});

it.each(["SOL", "USDC"] as const)("under standing limits an order in %s goes out only at a price it names", async currency => {
  const made = await buyingWorld({ ordersAsWritten: true });
  world = made.world;
  const { wallet, id } = made;
  await wallet.setLimits(id, await limitsFor(world, { work: null }));
  if (currency === "USDC") priceInUsdc(world);
  const named = currency === "SOL" ? { expectedPriceLamports: PRICE } : { expectedMint: USDC_MINT, expectedPriceLamports: "2000000" };
  const order = { agentId: id, listing: world.listing, request: "A haiku about salt." };
  if (currency === "SOL") {
    const { job, approval } = await wallet.hire(order);
    expect(job.status).toBe("needs_approval");
    expect(approval).toMatchObject({ unpriced: true, outsideLimits: "No price was named for this service, so the owner decides." });
  } else await expect(wallet.hire(order)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect((await wallet.hire({ ...order, ...named })).approval).toBeNull();
}, 40_000);

describe("market_hire after market_find", () => {
  /** An agent's own connection, and one conversation of its tools. */
  async function chat(rate = () => 100) {
    const made = await buyer({ config: { prices: { solUsd: async () => rate() } } });
    const token = randomBytes(32).toString("hex"), socketPath = join(made.world.dataDir, "sock", "wallet.sock");
    const server: WalletServer = await serveWallet({ wallet: made.wallet, ownerToken: token, socketPath, agentExists: id => made.wallet.hasAgent(id) });
    const client: WalletClient = await connectWallet({ socketPath, token, actAs: made.agent.id });
    closers.push(() => server.close(), () => client.close());
    const shown = new ShownServices();
    const tool = (name: "market_find" | "market_hire", args: Record<string, unknown>, conversation = shown) =>
      runMarketTool(client, made.agent.id, name, args, { approvalWaitMs: 1, shown: conversation });
    const find = (args = {}) => tool("market_find", { query: made.world.listing, ...args });
    const hire = (more: Record<string, unknown> = {}, conversation?: ShownServices) =>
      tool("market_hire", { service: made.world.listing, request: "A haiku about rain.", ...more }, conversation);
    return { ...made, find, hire };
  }

  it("keeps a SOL price across a dollar move and still enforces the buyer's own dollar limit", async () => {
    let rate = 100;
    const { world, agent, find, hire } = await chat(() => rate);
    expect(await find({ max_price_usd: 0.201 })).toMatchObject({ max_price_usd: 0.201, services: [{ max_price_usd: 0.201 }] });
    const service = (await find()).services![0]!;
    expect(service).toMatchObject({ price: "$0.20", price_lamports: PRICE });
    const before = await world.balance(agent.address);
    world.clock.now += 60_000;
    rate = 101;
    expect(await hire({ max_price_usd: 0.20 })).toMatchObject({ ok: false });
    expect(await world.balance(agent.address)).toBe(before);
    expect(service).not.toHaveProperty("max_price_usd");
    world.sandbox.fund(agent.address as Address, 1n);
    expect(await hire()).toMatchObject({ ok: true, job: { status: "waiting" } });
  });

  it("keeps the USDC units and any fractional dollar limit through chat approval", async () => {
    let rate = 100;
    const { world, wallet, find, hire } = await chat(() => rate);
    await openUsdc(world);
    priceInUsdc(world, 2_000_001n);
    const found = await find({ max_price_usd: 2.001 });
    expect(found).toMatchObject({ services: [{ price_mint: USDC_MINT, price_units: "2000001", max_price_usd: 2.001 }] });
    const service = (await find()).services![0]!;
    if (!("price_mint" in service)) throw Error("No USDC price");
    const pin = { price_mint: service.price_mint, price_units: service.price_units, price_decimals: service.price_decimals };
    rate = 101;
    world.clock.now += 60_000;
    expect(await hire({ ...pin, max_price_usd: 2 })).toMatchObject({ ok: false });
    expect(await wallet.listApprovals()).toHaveLength(0);
    expect(await hire(pin)).toMatchObject({ job: { status: "needs_approval" } });
    const [order] = await wallet.listApprovals();
    await giveUsdc(world, wallet.mainAddress, 50_000_001n);
    expect((await wallet.decideApproval(order!.id, true)).status).toBe("waiting");
    expect(await usdcOf(world, wallet.mainAddress)).toBe(48_000_000n);
  });

  it("hires at the price and the terms the agent saw", async () => {
    const { find, hire } = await chat();
    expect(await find()).toMatchObject({ ok: true, services: [{ price: "$0.20" }] });
    expect(await hire()).toMatchObject({ ok: true, job: { status: "waiting", price: "$0.20" } });
  });

  it.each([
    ["price", { price: 90n * CENT }, /costs \$0\.90 now/],
    ["delivery time", { deliverySecs: 2_592_000 }, /changed its description or its delivery time/],
    ["description", { words: 7 }, /changed its description or its delivery time/],
  ])("spends nothing when the %s changed since, and hires after another look", async (what, change, words) => {
    const { world, agent, find, hire } = await chat();
    await find();
    resave(world, change);
    const before = await world.balance(agent.address);
    // Also with a ceiling the new price stays under.
    for (const more of [{}, { max_price_usd: 4 }])
      expect(await hire(more)).toMatchObject({ ok: false, message: expect.stringMatching(words) });
    expect(await world.balance(agent.address)).toBe(before);
    // The practice marketplace has not checked the new description, so it takes no hire for it.
    if (what === "description") return;
    await find();
    expect(await hire()).toMatchObject({ ok: true, job: { status: "waiting" } });
  });

  it("asks the owner for a service this conversation never looked up, unless a ceiling is given", async () => {
    const { world, agent, find, hire } = await chat();
    await find();
    const before = await world.balance(agent.address);
    expect(await hire({}, new ShownServices())).toMatchObject({ ok: true, message: expect.stringContaining("Waiting for the user to approve $0.20"), job: { status: "needs_approval" } });
    expect(await world.balance(agent.address)).toBe(before);
    expect(await hire({ max_price_usd: 0.2 }, new ShownServices())).toMatchObject({ ok: true, job: { status: "waiting" } });
  });
});

it.each(["quote", "list"])("recovers a missing fee on the next %s without another successful chain read", async path => {
  const [protocol] = await findProtocolConfigPda();
  let reads = 0, count = false;
  const { world, wallet, order } = await buyer({ chain: base => accountsThrough(base, (key, row) => {
    if (count && key === protocol && ++reads === 1) throw new Error("fee unavailable");
    return row;
  }) });
  count = true;
  const list = async () => (await wallet.find({ query: world.listing })).services[0]!.marketFee;
  expect(await list()).toBeFalsy();
  expect(await list()).toBeFalsy();
  expect(reads).toBe(1);
  if (path === "quote") {
    expect((await wallet.hire(order, true)).approval).toBeTruthy();
  } else {
    world.clock.now += 5_000;
    expect(await list()).toBeTruthy();
  }
  expect(reads).toBe(2);
  world.clock.now += 590_000;
  expect(await list()).toBeTruthy();
  expect(reads).toBe(2);
});
