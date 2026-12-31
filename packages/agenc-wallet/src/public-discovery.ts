import { readAvailability } from "./listing-inquiry.js";
// Standalone catalog used before custody is initialized. It needs neither a data directory nor a signer.
import { getTaskMarkerSize } from "@tetsuo-ai/marketplace-sdk";
import { shownFor } from "./approved-send.js";
import { createRpcChain, type Chain } from "./chain.js";
import { DISCOVERY_CAPABILITY } from "./client/discovery.js";
import { createHostedServices, type MarketServices } from "./services.js";
import { publicSettlements } from "./record-cache.js";
import { createRecordKeeper } from "./records.js";
import { firstPartyAccounts } from "./first-party.js";
import { fillCatalogTerms } from "./seller-terms.js";
import { readListingsNow } from "./listing-now.js";
import { recordRow, ServiceDiscovery, type CatalogQuery } from "./service-discovery.js";
import { readProtocolConfig } from "./market.js";
import { pythPrice, type PriceSource } from "./pricing.js";
import { jobNetworkFees } from "./job-money.js";
import { money } from "./views.js";

/**
 * How long the marketplace's fee rate and the rent a job's marker keeps are
 * used before they are read again. Both change only with a release of the
 * marketplace; reading them for every search was two Solana requests a search,
 * and the Hire list now reads again every 20 s while it is on screen (0.1.23).
 */
const SETTINGS_TTL_MS = 10 * 60_000;

/** One value read at most once in `ttlMs`; a failed read is not kept. */
function keptFor<T>(ttlMs: number, now: () => number, read: () => Promise<T>): () => Promise<T> {
  let kept: { at: number; value: Promise<T> } | null = null;
  return () => {
    if (kept === null || now() - kept.at >= ttlMs) {
      const value = read();
      kept = { at: now(), value };
      value.catch(() => { if (kept?.value === value) kept = null; });
    }
    return kept.value;
  };
}

export function createPublicCatalog(chain: Chain, services: MarketServices, prices: PriceSource, now: () => number = Date.now, file?: string) {
  const records = createRecordKeeper({ chain, services, firstParty: firstPartyAccounts(chain.network),
    ...(file && chain.network === "mainnet" && publicSettlements(file)) }, now);
  const feeBps = keptFor(SETTINGS_TTL_MS, now, () => readProtocolConfig(chain).then(config => config.protocolFeeBps));
  const markerRent = keptFor(SETTINGS_TTL_MS, now, () => chain.getMinimumBalanceForRentExemption(getTaskMarkerSize()));
  const discovery = new ServiceDiscovery({
    records, publicNetwork: chain.network === "mainnet", now, rate: () => prices.solUsd(),
    listServices: filters => services.listServices(filters), fillTerms: rows => fillCatalogTerms(chain, rows),
    // The site's list can be minutes behind the chain: each search checks what it may show (service-discovery.ts).
    listings: addresses => readListingsNow(chain, addresses),
    ownServices: async () => [], availability: row => readAvailability(chain, row.listing, row.listingVersion),
    context: async (rows, rate) => {
      // Give a quick batch time to set the initial order. Never wait for payment proofs.
      const fee = await feeBps().catch(() => null);
      const known = await records.read(rows.filter(row => !row.recordPending).map(recordRow), services.settlements ? 1200 : 0, fee);
      const byProvider = new Map<string, { listing: string; name: string }[]>();
      for (const row of rows) {
        const list = byProvider.get(row.providerAgent) ?? [];
        list.push({ listing: row.listing, name: row.name });
        byProvider.set(row.providerAgent, list);
      }
      return { known, feeBps: fee, rate, byProvider };
    },
  });
  let lastRent: bigint | undefined;
  return async (params: CatalogQuery) => {
    if (params.offset && !params.cursor && !params.recordCursor) throw new Error("Start the search again for a new cursor.");
    const { page, rate } = await discovery.search(params);
    if (params.recordCursor === undefined) lastRent = await markerRent();
    if (lastRent === undefined) throw new Error("Start the search again.");
    const rent = lastRent;
    return { ...page, discovery: DISCOVERY_CAPABILITY, networkFee: money(rent + jobNetworkFees(chain), rate) };
  };
}

export async function servePublicCatalog(file?: string) {
  if (!process.send) throw new Error("Public discovery requires a local IPC connection.");
  const chain = createRpcChain({ network: "mainnet", rpcUrl: "https://marketplace.agenc.tech/api/rpc" });
  const search = createPublicCatalog(chain, createHostedServices(), pythPrice(chain), Date.now, file);
  let active = 0;
  process.on("message", async (request: { id: string; query: CatalogQuery }) => {
    if (!request || typeof request.id !== "string" || !request.query) return;
    if (active >= 8) { process.send?.({ id: request.id, error: "Too many searches. Try again." }); return; }
    active++;
    try { process.send?.({ id: request.id, page: await shownFor(() => search(request.query)) }); }
    catch (err) { process.send?.({ id: request.id, error: err instanceof Error ? err.message : "Search failed." }); }
    finally { active--; }
  });
  await new Promise<void>(resolve => process.once("disconnect", resolve));
  return 0;
}
