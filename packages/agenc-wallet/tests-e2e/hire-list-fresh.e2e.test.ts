// 0.1.23: the Hire list on mainnet comes from the public catalog (public-discovery.ts) over the marketplace's site,
// whose list can be minutes behind the chain. A service taken off offer or put back on offer on one computer showed
// its old state on another computer's Hire list for minutes. Here the site's list is frozen as it was at the start
// (as far behind as it can be) while the listings change on the chain, and every Solana request the catalog makes is
// counted with the weights AgenC's connection charges (agenc-services-storefront MARKETPLACE_RPC_METHOD_COSTS).
import { afterEach, expect, it, vi } from "vitest";
import type { Address } from "@solana/kit";
import { getServiceListingDecoder, getServiceListingEncoder, ListingState } from "@tetsuo-ai/marketplace-sdk";
import { startSandbox, type Sandbox } from "../src/sandbox.js";
import { createPublicCatalog } from "../src/public-discovery.js";
import { pythPrice } from "../src/pricing.js";
import { seedSolPrice } from "./harness.js";
import type { Chain } from "../src/chain.js";
import type { CatalogRow, MarketServices } from "../src/services.js";

/** What AgenC's connection charges a request, in its units: 120 a minute and 20,000 a day per caller. */
const WEIGHT: Record<string, number> = { getProgramAccounts: 5, getMultipleAccounts: 2 };

/** The chain, with every request it would send to a Solana connection counted. */
function counted(chain: Chain) {
  const calls: Record<string, number> = {};
  const add = (method: string, n = 1) => { calls[method] = (calls[method] ?? 0) + n; };
  const wrapped = new Proxy(chain, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key === "gpa") {
        return new Proxy(value as object, { get(scan, name, inner) {
          const method = Reflect.get(scan, name, inner);
          if (typeof method !== "function") return method;
          return (...args: unknown[]) => { add("getProgramAccounts"); return (method as (...a: unknown[]) => unknown).apply(scan, args); };
        } });
      }
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (key === "readRawAccounts" || key === "getBalances") add("getMultipleAccounts", Math.max(1, Math.ceil((args[0] as unknown[]).length / 100)));
        else if (key === "readAccount" || key === "readRawAccount" || key === "readAccountInfo" || key === "clusterTime") add("getAccountInfo");
        else add(String(key));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return {
    chain: wrapped,
    calls: () => Object.values(calls).reduce((sum, n) => sum + n, 0),
    units: () => Object.entries(calls).reduce((sum, [method, n]) => sum + n * (WEIGHT[method] ?? 1), 0),
    byMethod: () => ({ ...calls }),
    reset: () => { for (const key of Object.keys(calls)) delete calls[key]; },
  };
}

/** Change a listing on the practice chain, as its provider's own transaction would. */
function setListing(sandbox: Sandbox, listing: Address, changes: { state?: ListingState; updatedAtSecs: number }) {
  const account = sandbox.market.svm.getAccount(listing);
  if (!account.exists) throw new Error("Missing listing");
  const [raw] = getServiceListingDecoder().read(account.data, 0);
  const data = new Uint8Array(account.data);
  data.set(getServiceListingEncoder().encode({ ...raw, ...(changes.state === undefined ? {} : { state: changes.state }),
    version: raw.version + 1n, updatedAt: BigInt(changes.updatedAtSecs) }), 0);
  sandbox.market.svm.setAccount({ ...account, data } as never);
}

async function world() {
  const sandbox = await startSandbox({ followWallClock: false });
  for (const name of ["Haiku Writer", "Limerick Maker", "Plain Summary"]) {
    await sandbox.addService({ name, category: "writing", summary: `${name} does one thing.`, priceLamports: 20_000_000n, replyPrefix: "x" });
  }
  // The site's list as it was at the start, and never again.
  const site: CatalogRow[] = await sandbox.services.listServices();
  const clock = { now: 1_800_000_000_000 };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  const catalog: MarketServices = { ...sandbox.services, listServices: async () => site.map((row) => ({ ...row })) };
  // The normal read budget assumes a working feed. A missing price is retried sooner.
  seedSolPrice(sandbox.market.svm, BigInt(clock.now / 1000));
  const count = counted(sandbox.chain);
  const search = createPublicCatalog(count.chain, catalog, pythPrice(count.chain, { now: () => clock.now }), () => clock.now);
  const names = async () => (await search({ limit: 50 })).services.map((service) => service.name).sort();
  const listing = (name: string) => site.find((row) => row.name === name)!.listing;
  return { sandbox, clock, count, search, names, listing };
}

afterEach(() => { vi.restoreAllMocks(); });

it("shows a service taken off offer and put back on offer at the next read, while the site's list is behind", async () => {
  const { sandbox, clock, names, listing } = await world();
  expect(await names()).toEqual(["Haiku Writer", "Limerick Maker", "Plain Summary"]);
  // Taken off offer on another computer.
  clock.now += 20_000;
  setListing(sandbox, listing("Haiku Writer"), { state: ListingState.Paused, updatedAtSecs: clock.now / 1000 });
  expect(await names()).toEqual(["Limerick Maker", "Plain Summary"]);
  // Put back on offer.
  clock.now += 20_000;
  setListing(sandbox, listing("Haiku Writer"), { state: ListingState.Active, updatedAtSecs: clock.now / 1000 });
  expect(await names()).toEqual(["Haiku Writer", "Limerick Maker", "Plain Summary"]);
}, 120_000);

it("reads the Hire list every 20 s for ten minutes within a small share of AgenC's connection", async () => {
  const { clock, count, search } = await world();
  // Hire opened: the list, the dollar rate, the marketplace's fee and the services' record.
  await search({ limit: 50 });
  expect(count.units()).toBeLessThanOrEqual(16);
  count.reset();
  // Read again 20 s later: one request for the services it shows, and nothing else.
  clock.now += 20_000;
  await search({ limit: 50 });
  expect(count.byMethod()).toEqual({ getMultipleAccounts: 1 });
  count.reset();
  // Ten minutes more of it (the most Hire keeps reading by itself), with the dollar rate read once a minute and the
  // record every five. Before 0.1.23 the same reads cost the fee and the rent again each time (88 units, 80 requests).
  for (let read = 0; read < 30; read++) {
    clock.now += 20_000;
    await search({ limit: 50 });
  }
  expect(count.units()).toBeLessThanOrEqual(100);
  expect(count.calls()).toBeLessThanOrEqual(50);
  // Against AgenC's 120 units a minute and the 1.5 requests a second the wallet keeps to: 10 and 0.08.
  expect(count.units() / 10).toBeLessThanOrEqual(10);
  expect(count.calls() / 600).toBeLessThan(0.1);
}, 120_000);
