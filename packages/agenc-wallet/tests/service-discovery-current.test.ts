// 0.1.23: a service taken off offer, or put back on offer, showed its old state on another computer's Hire list for
// minutes. The list comes from the marketplace's site, which can be minutes behind the chain; each search now checks
// the services it may show against the chain (service-discovery.ts `current`).
import { describe, expect, it } from "vitest";
import { getAddressDecoder, type Address } from "@solana/kit";
import type { ListingNow } from "../src/listing-now.js";
import { ServiceDiscovery, type ServiceContext } from "../src/service-discovery.js";
import type { CatalogRow } from "../src/services.js";

const at = (seed: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const PROVIDER = at(1);
const SPEC = "ab".repeat(32);
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

function row(seed: number, overrides: Partial<CatalogRow> = {}): CatalogRow {
  return {
    listing: at(seed), providerAgent: PROVIDER, name: `Service ${seed}`, category: "writing", summary: "Short.",
    description: "Short.", tags: [], inputs: [], outputs: [], terms: [], details: "ready", priceLamports: 10_000_000n,
    rating: null, ratingCount: 0, jobsDone: 0, deliverySecs: 3600, specHashHex: SPEC, listingVersion: "1",
    maxOpenJobs: 4, operator: null, operatorFeeBps: 0, ...overrides,
  };
}

function onChain(seed: number, overrides: Partial<ListingNow> = {}): ListingNow {
  return {
    state: "active", providerAgent: PROVIDER, specHashHex: SPEC, priceLamports: 10_000_000n, tokenPriced: false,
    maxOpenJobs: 4, openJobs: 0, version: "1", deliverySecs: 3600, operator: null, operatorFeeBps: 0,
    updatedAtMs: NOW - 30 * MINUTE, ...overrides,
  };
}

/** A marketplace whose site's list and chain the test sets by hand. */
function market() {
  const clock = { now: NOW };
  /** What the site's list says. */
  let list: CatalogRow[] = [];
  /** What the chain says. */
  const chain = new Map<string, ListingNow | null>();
  let chainDown = false;
  let rate = async (): Promise<number | null> => 100;
  let listed = (): void => {};
  const asked: Address[][] = [];
  const discovery = new ServiceDiscovery({
    rate: () => rate(),
    fillTerms: async (rows) => rows,
    listServices: async () => { listed(); return list.map((entry) => ({ ...entry })); },
    ownServices: async () => [],
    context: async (rows, rate): Promise<ServiceContext> => ({ known: { reading: false, record: null }, rate, feeBps: 500, byProvider: new Map() }),
    listings: async (addresses) => {
      asked.push([...addresses]);
      if (chainDown) throw new Error("429");
      return new Map(addresses.map((listing) => [listing, chain.has(listing) ? chain.get(listing)! : null]));
    },
    publicNetwork: true,
    now: () => clock.now,
  });
  return {
    clock, chain, asked,
    setList: (rows: CatalogRow[]) => { list = rows; },
    chainDown: (down: boolean) => { chainDown = down; },
    /** The price of SOL is known only once the site's list was asked for. */
    rateAfterList: () => { const asks = new Promise<void>((resolve) => { listed = resolve; }); rate = async () => { await asks; return 100; }; },
    rateFails: () => { rate = async () => { throw new Error("no price"); }; },
    find: async (params: Parameters<ServiceDiscovery["search"]>[0] = { limit: 50 }) => (await discovery.search(params)).page,
    /** An order of this wallet gave its place back. */
    cancelled: (listing: Address) => discovery.fullUntilNow(listing),
    names: async (params?: Parameters<ServiceDiscovery["search"]>[0]) => (await discovery.search(params ?? { limit: 50 })).page.services.map((s) => s.name).sort(),
  };
}

describe("sellers who are online", () => {
  const all = [10, 11, 12, 13];
  const order = async (m: ReturnType<typeof market>, params: Parameters<ServiceDiscovery["search"]>[0] = { limit: 50 }) =>
    (await m.find(params)).services.map((s) => s.name);
  function offers() {
    const m = market();
    for (const seed of all) m.chain.set(at(seed), onChain(seed, { priceLamports: BigInt(seed) * 1_000_000n }));
    m.setList([row(10, { lastReport: NOW - 18 * 60 * MINUTE }), row(11, { lastReport: null }), row(12), row(13, { lastReport: NOW - 2 * MINUTE })]);
    return m;
  }

  it("come first, and nobody goes down for an old report, for none, or because the list does not say", async () => {
    const m = offers();
    expect(await order(m)).toEqual(["Service 13", "Service 10", "Service 11", "Service 12"]);
    m.clock.now += 4 * MINUTE;
    expect(await order(m)).toEqual(["Service 10", "Service 11", "Service 12", "Service 13"]);
  });

  it("leaves the order that the person chose as it is", async () => {
    const m = offers();
    expect(await order(m, { limit: 50, sort: "price_low" })).toEqual(["Service 10", "Service 11", "Service 12", "Service 13"]);
    expect(await order(m, { limit: 50, sort: "price_high" })).toEqual(["Service 13", "Service 12", "Service 11", "Service 10"]);
  });

  it("passes the time of the last report on, also with the chain's terms", async () => {
    const services = (await offers().find()).services;
    expect(Object.fromEntries(services.map((s) => [s.name, s.lastReport])))
      .toEqual({ "Service 10": NOW - 18 * 60 * MINUTE, "Service 11": null, "Service 12": undefined, "Service 13": NOW - 2 * MINUTE });
    expect("lastReport" in services.find((s) => s.name === "Service 12")!).toBe(false);
  });
});

describe("a search checks the site's list against the chain", () => {
  it("leaves out a service taken off offer while the site's list still shows it", async () => {
    const m = market();
    m.setList([row(10), row(11)]);
    m.chain.set(at(10), onChain(10));
    m.chain.set(at(11), onChain(11));
    expect(await m.names()).toEqual(["Service 10", "Service 11"]);
    // Taken off offer on another computer: the chain says so at once, the site's list minutes later.
    m.chain.set(at(11), onChain(11, { state: "paused", version: "2", updatedAtMs: NOW }));
    const page = await m.find();
    expect(page.services.map((s) => s.name)).toEqual(["Service 10"]);
    expect(page.total).toBe(1);
    expect(page.unchecked).toBeUndefined();
  });

  it("shows a service put back on offer while the site's list still leaves it out, with the chain's terms", async () => {
    const m = market();
    m.setList([row(10), row(11)]);
    m.chain.set(at(10), onChain(10));
    m.chain.set(at(11), onChain(11));
    await m.find();
    // Off offer: the site's list catches up and leaves it out.
    m.chain.set(at(11), onChain(11, { state: "paused", version: "2", updatedAtMs: NOW }));
    m.setList([row(10)]);
    expect(await m.names()).toEqual(["Service 10"]);
    // Back on offer at a new price: the chain says so at once; the site's list still leaves it out.
    m.clock.now += MINUTE;
    m.chain.set(at(11), onChain(11, { state: "active", version: "3", priceLamports: 20_000_000n, updatedAtMs: m.clock.now }));
    const page = await m.find();
    expect(page.services.map((s) => s.name).sort()).toEqual(["Service 10", "Service 11"]);
    const back = page.services.find((s) => s.name === "Service 11")!;
    expect(back.price.lamports).toBe("20000000");
    expect(back.listingVersion).toBe("3");
    expect(back.details).toBe("ready");
  });

  it("follows the site's list again once it had time to catch up", async () => {
    const m = market();
    m.setList([row(11)]);
    m.chain.set(at(11), onChain(11));
    await m.find();
    m.setList([]);
    m.chain.set(at(11), onChain(11, { version: "3", updatedAtMs: NOW }));
    expect(await m.names()).toEqual(["Service 11"]);
    // Five minutes after it came back the site still leaves it out: it has a reason of its own.
    m.clock.now += 5 * MINUTE;
    expect(await m.names()).toEqual([]);
  });

  it("does not take back a service whose terms did not change since the site's list showed it", async () => {
    const m = market();
    m.setList([row(11)]);
    m.chain.set(at(11), onChain(11, { updatedAtMs: NOW }));
    await m.find();
    // The site left it out without any change on the chain (its safety check ran out, its agent stopped): followed.
    m.setList([]);
    expect(await m.names()).toEqual([]);
  });

  it("shows a full service as soon as a place is free, while the site's list still leaves it out", async () => {
    const m = market();
    m.setList([row(10), row(11)]);
    m.chain.set(at(10), onChain(10));
    m.chain.set(at(11), onChain(11, { maxOpenJobs: 1 }));
    await m.find();
    // Its only place is taken. The site's list leaves it out a little later.
    m.chain.set(at(11), onChain(11, { maxOpenJobs: 1, openJobs: 1 }));
    expect(await m.names()).toEqual(["Service 10"]);
    m.setList([row(10)]);
    m.clock.now += MINUTE;
    expect(await m.names()).toEqual(["Service 10"]);
    // The order is cancelled: the same version, a free place.
    m.clock.now += MINUTE;
    m.chain.set(at(11), onChain(11, { maxOpenJobs: 1 }));
    expect(await m.names()).toEqual(["Service 10", "Service 11"]);
    // Five minutes later the site still leaves it out: it has a reason of its own.
    m.clock.now += 5 * MINUTE;
    expect(await m.names()).toEqual(["Service 10"]);
  });

  it("shows a service again after this wallet's own order was cancelled, when no search saw it full", async () => {
    const m = market();
    m.setList([row(11)]);
    m.chain.set(at(11), onChain(11, { maxOpenJobs: 1 }));
    await m.find();
    m.setList([]);
    expect(await m.names()).toEqual([]);
    m.cancelled(at(11));
    m.cancelled(at(12));
    expect(await m.names()).toEqual(["Service 11"]);
    m.chain.set(at(11), onChain(11, { state: "paused", version: "2", updatedAtMs: m.clock.now }));
    expect(await m.names()).toEqual([]);
  });

  it("never shows a service the site's list never showed: only the site can say it passed its safety check", async () => {
    const m = market();
    m.setList([row(10)]);
    m.chain.set(at(10), onChain(10));
    m.chain.set(at(12), onChain(12, { version: "9", updatedAtMs: NOW }));
    expect(await m.names()).toEqual(["Service 10"]);
    expect(m.asked.flat()).not.toContain(at(12));
  });

  it("leaves out a service whose words changed, a full one and one priced in a token, until the site's list shows them", async () => {
    const m = market();
    m.setList([row(10), row(11), row(12), row(13)]);
    m.chain.set(at(10), onChain(10, { specHashHex: "cd".repeat(32), version: "2" }));
    m.chain.set(at(11), onChain(11, { maxOpenJobs: 2, openJobs: 2 }));
    m.chain.set(at(12), onChain(12, { tokenPriced: true }));
    m.chain.set(at(13), onChain(13));
    expect(await m.names()).toEqual(["Service 13"]);
  });

  it("keeps a service as the site's list has it where the chain holds no listing it can read (a node behind the site)", async () => {
    const m = market();
    m.setList([row(10), row(11)]);
    m.chain.set(at(10), onChain(10));
    m.chain.set(at(11), null);
    const page = await m.find();
    expect(page.services.map((s) => s.name)).toEqual(["Service 10", "Service 11"]);
    expect(page.unchecked).toBeUndefined();
  });

  it("takes a new price from the chain, so the dollar figure and the price limit are the chain's", async () => {
    const m = market();
    m.setList([row(10)]);
    m.chain.set(at(10), onChain(10, { priceLamports: 30_000_000n, version: "2", deliverySecs: 7200 }));
    const [service] = (await m.find()).services;
    expect(service).toMatchObject({ price: { lamports: "30000000", usdCents: 300 }, deliverySecs: 7200, listingVersion: "2", maxPriceCents: 300 });
  });

  it("puts a service without a delivery period last in every order: nobody can hire it", async () => {
    const m = market();
    // The cheapest of the three, with a better record than the others.
    const stuck = { deliverySecs: null, priceLamports: 1_000_000n };
    m.setList([row(10, { ...stuck, rating: 5, ratingCount: 9, jobsDone: 9 }), row(11), row(12, { priceLamports: 20_000_000n })]);
    m.chain.set(at(10), onChain(10, stuck));
    m.chain.set(at(11), onChain(11));
    m.chain.set(at(12), onChain(12, { priceLamports: 20_000_000n }));
    const order = async (params: Parameters<typeof m.find>[0]) => (await m.find(params)).services.map((s) => s.name);
    expect((await order({ limit: 50 })).at(-1)).toBe("Service 10");
    expect(await order({ limit: 50, sort: "price_low" })).toEqual(["Service 11", "Service 12", "Service 10"]);
    expect(await order({ limit: 50, sort: "price_high" })).toEqual(["Service 12", "Service 11", "Service 10"]);
    // The words of the search do not lift it either.
    expect((await order({ limit: 50, query: "service" })).at(-1)).toBe("Service 10");
  });

  it("asks the chain once a search, and only about the services it may show", async () => {
    const m = market();
    m.setList([row(10), row(11), row(12)]);
    for (const seed of [10, 11, 12]) m.chain.set(at(seed), onChain(seed));
    await m.find();
    expect(m.asked).toEqual([[at(10), at(11), at(12)]]);
    await m.find({ query: at(11), limit: 1 });
    expect(m.asked[1]).toEqual([at(11)]);
  });

  it("keeps the site's rows when the chain cannot be read, says so, and uses what it read in the last two minutes", async () => {
    const m = market();
    m.setList([row(10), row(11)]);
    m.chain.set(at(10), onChain(10));
    m.chain.set(at(11), onChain(11, { state: "paused", version: "2" }));
    expect(await m.names()).toEqual(["Service 10"]);
    m.chainDown(true);
    m.clock.now += MINUTE;
    // What the chain said a minute ago still counts: the paused one stays out, and nothing is unchecked.
    const recent = await m.find();
    expect(recent.services.map((s) => s.name)).toEqual(["Service 10"]);
    expect(recent.unchecked).toBeUndefined();
    m.clock.now += 2 * MINUTE;
    const old = await m.find();
    expect(old.services.map((s) => s.name).sort()).toEqual(["Service 10", "Service 11"]);
    expect(old.unchecked).toBe(true);
    m.chainDown(false);
    const again = await m.find();
    expect(again.services.map((s) => s.name)).toEqual(["Service 10"]);
    expect(again.unchecked).toBeUndefined();
  });

  it("reads the list beside the price of SOL, and waits for the price first only where a price limit needs it", async () => {
    const m = market();
    m.setList([row(10)]);
    m.chain.set(at(10), onChain(10));
    m.rateAfterList();
    expect(await m.names()).toEqual(["Service 10"]);
    m.rateFails();
    await expect(m.find()).rejects.toThrow("no price");
    await expect(m.find({ limit: 50, maxPriceCents: 500 })).rejects.toThrow("no price");
  });

  it("checks a list filtered by state against the chain's state", async () => {
    const m = market();
    m.setList([row(10, { state: "paused" }), row(11, { state: "paused" })]);
    m.chain.set(at(10), onChain(10, { state: "paused" }));
    m.chain.set(at(11), onChain(11, { state: "active", version: "2" }));
    expect((await m.find({ state: "paused", limit: 50 })).services.map((s) => s.name)).toEqual(["Service 10"]);
  });
});
