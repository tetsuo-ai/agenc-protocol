import { hostedPayments } from "./settlement-index.js";
import { USDC_MINT } from "./client/format.js";
import type { Address } from "@solana/kit";
import { retryDelay } from "./rpc-limit.js";
import { JobSpecError, JobSpecUnreachableError, fetchListingText, isAgencContentUri, type UriFetcher } from "@tetsuo-ai/agenc-worker";
import { getServiceListingDecoder, getServiceListingDiscriminatorBytes, ListingState } from "@tetsuo-ai/marketplace-sdk";
import { WalletError } from "./errors.js";
import { record, safeAddress, safeBigInt, finite, tidyText } from "./hosted-http.js";
import { NO_DETAILS, listingDetails, openDetailsCache, summarize, verifiedListingPayload, withoutLeadingName, type ListingDetails } from "./listing-details.js";
import type { CatalogRow, DetailsState, HostedServicesOptions, MarketServices } from "./services.js";
import { SERVICE_STATES, type ServiceState } from "./client/discovery.js";
import { createPagedIndex, type ReadJson } from "./paged-index.js";

const HEX64 = /^[0-9a-f]{64}$/;
/**
 * How long the marketplace's list of services is kept before it is read
 * again. The site keeps the list 30 s at its edge, so reading it more often
 * gains little; keeping it a minute on top of that made a service put on offer
 * show on the Hire list up to a minute later than the site had it (0.1.23).
 */
const CATALOG_TTL_MS = 20_000;

const CATALOG_PAGE_SIZE = 100;
/** As many as a service's own description can have (`listingDetails`). */
const MAX_LISTED_TAGS = 8;
/** How long a provider's list of finished jobs is kept before it is read again. */
const FINISHED_TTL_MS = 10 * 60_000;
/** A provider's finished jobs are read in pages of this many, with no page cutoff. */
const FINISHED_PAGE = 100;

/**
 * The marketplace's read routes refuse a client that asks too often, so the
 * lists of finished jobs are read one at a time, this far apart.
 */
const DEFAULT_FINISHED_GAP_MS = 400;

/** A description that could not be read is tried again after this long. */
const DETAILS_RETRY_MS = 10 * 60_000;
// A buyer returning to one listing after a network outage should be able
// to get a fresh quote. Neither browsing nor invalid content gets this retry.
const SELECTED_RETRY_MS = 30_000;
/** Descriptions are read this many at a time. */
const DETAILS_AT_ONCE = 6;
const DEFAULT_DETAILS_WAIT_MS = 2_500;

/** A service as the marketplace's list gives it: no words yet, only where they are. */
interface ListedService {
  base: Pick<
    CatalogRow,
    | "listing"
    | "providerAgent"
    | "name"
    | "priceLamports" | "mint"
    | "rating"
    | "ratingCount"
    | "jobsDone"
    | "deliverySecs"
    | "state"
    | "listingVersion" | "maxOpenJobs" | "operator" | "operatorFeeBps"
    | "recordPending"
  >;
  listedTags: string[];
  /** Words the list itself carried, used when the description gives none. */
  listedCategory: string | null;
  /** The hash the listing committed its description to. */
  specHashHex: string | null;
  /** The original store address, or null to ask the marketplace by hash. */
  specUri: string | null;
}

/** The list's word on a seller's last report. A clock that runs ahead of this one counts as now. */
function lastReport(value: unknown, now: number): Pick<CatalogRow, "lastReport"> {
  if (value === null) return { lastReport: null };
  return Number.isSafeInteger(value) && Number(value) > 0 ? { lastReport: Math.min(Number(value), now) } : {};
}

function describedRow(
  entry: ListedService,
  details: ListingDetails,
  state: DetailsState,
): CatalogRow {
  return {
    ...entry.base,
    specHashHex: entry.specHashHex,
    category: details.category ?? entry.listedCategory,
    summary: state === "ready" ? summarize(entry.base.name, details.description) : null,
    ...(details.fulfilment && { fulfilment: details.fulfilment }),
    description:
      details.description === null ? null : withoutLeadingName(entry.base.name, details.description),
    tags: details.tags.length ? details.tags : entry.listedTags,
    inputs: details.inputs,
    outputs: details.outputs,
    terms: details.terms,
    details: state,
  };
}

/** The explorer's display projection omits terms kept in the encoded listing account. */
function explorerTerms(listing: Record<string, unknown>, terms: Record<string, unknown>) {
  const projected = { ...terms, pda: listing.pda, providerAgent: terms.provider, priceLamports: terms.price };
  if (listing.accountData === undefined) return projected;
  try {
    if (typeof listing.accountData !== "string") throw new Error("Missing listing bytes");
    const bytes = Buffer.from(listing.accountData, "base64");
    // Listing accounts are allocated for the longest fields, so the encoded struct may end
    // before the account does (697 bytes on mainnet, often 544 of them used). The spare
    // space is ignored; the discriminator and a complete decode are still required.
    const [account, end] = getServiceListingDecoder().read(bytes, 0);
    if (end > bytes.length || !getServiceListingDiscriminatorBytes().every((byte, i) => bytes[i] === byte)) {
      throw new Error("Invalid listing account");
    }
    return {
      ...projected,
      providerAgent: account.providerAgent,
      priceLamports: account.price.toString(),
      priceMint: account.priceMint.__option === "Some" ? account.priceMint.value : null,
      state: account.state,
      maxOpenJobs: account.maxOpenJobs,
      openJobs: account.openJobs,
      specHash: Buffer.from(account.specHash).toString("hex"),
      specUri: account.specUri,
      defaultDeadlineSecs: Number(account.defaultDeadlineSecs),
      ratingCount: account.ratingCount,
      rawRatingAverage: account.ratingCount > 0 ? Number(account.totalRating) / account.ratingCount : null,
    };
  } catch (cause) {
    throw new WalletError("NETWORK", "The service could not be read.", { cause });
  }
}

export function hostedDiscovery(options: HostedServicesOptions, read: ReadJson, publicFetcher: UriFetcher):
    Pick<MarketServices, "servicePayload" | "listServices" | "finishedJobs" | "settlements"> {
  const now = options.now ?? Date.now;
  const detailsCache = options.detailsCache ?? openDetailsCache({ now });
  const detailsWaitMs = Math.max(0, options.detailsWaitMs ?? DEFAULT_DETAILS_WAIT_MS);
  const normalGapMs = Math.max(0, options.finishedGapMs ?? DEFAULT_FINISHED_GAP_MS);
  let finishedGapMs = normalGapMs;
  let finishedRound: symbol | undefined;
  let retryAfter = 0;
  const finished = new Map<string, { completed: number | undefined; index: ReturnType<typeof finishedIndex> }>();
  /** The last read of finished jobs, which the next one waits for. */
  let finishedTurn: Promise<unknown> = Promise.resolve();
  /** When the marketplace was last asked for a list of finished jobs (the real clock). */
  let finishedAskedAt = Number.NEGATIVE_INFINITY;

  /** When a description last failed to load, by hash and address. */
  const detailsFailedAt = new Map<string, { at: number; unreachable: boolean; hold?: number }>();
  /** Descriptions being read right now, by hash and address. */
  const detailsInFlight = new Map<string, Promise<void>>();
  let detailsRunning = 0;
  const detailsWaiting: Array<() => void> = [];

  /** No off-site address reaches a transport, including after a failed read by hash. */
  async function loadDetails(specHashHex: string, uri: string | null): Promise<void> {
    if (detailsRunning >= DETAILS_AT_ONCE) {
      await new Promise<void>((resolve) => detailsWaiting.push(resolve));
    }
    detailsRunning += 1;
    const key = `${specHashHex} ${uri}`;
    try {
      const payload = uri !== null ? await verifiedListingPayload(await publicFetcher(uri), specHashHex)
        : (await fetchListingText(specHashHex, publicFetcher)).payload;
      if (payload === null) {
        detailsFailedAt.set(key, { at: now(), unreachable: false });
      } else {
        detailsCache.set(specHashHex, listingDetails(payload), payload);
        detailsFailedAt.delete(key);
      }
    } catch (error) {
      const at = now();
      const hold = error instanceof JobSpecError && error.retryAfter && (error.status === 429 || error.status === 503)
        ? retryDelay(new Headers({ "retry-after": error.retryAfter }), at) : null;
      detailsFailedAt.set(key, { at, unreachable: error instanceof JobSpecUnreachableError, ...(hold && { hold }) });
    } finally {
      detailsRunning -= 1;
      detailsWaiting.shift()?.();
    }
  }

  /** Waits for these reads, but only a moment. */
  async function settled(reads: Promise<void>[]) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(reads), new Promise<void>((resolve) => {
      timer = setTimeout(resolve, detailsWaitMs);
      timer.unref();
    })]);
    clearTimeout(timer);
  }

  /** A listed service with whatever is known of its description, starting to read it when nothing is. */
  function describe(entry: ListedService, selected: boolean): CatalogRow {
    const { specHashHex, specUri } = entry;
    if (specHashHex === null) return describedRow(entry, NO_DETAILS, "unavailable");
    const known = detailsCache.get(specHashHex);
    // Older disk entries contain only the display fields. They stay on show while the original of the selected listing is read once.
    const shown = describedRow(entry, known ?? NO_DETAILS, known ? "ready" : "loading");
    if (known !== undefined && (!selected || !detailsCache.payload || detailsCache.payload(specHashHex))) return shown;
    const key = `${specHashHex} ${specUri}`;
    const failed = detailsFailedAt.get(key);
    const retryMs = selected && failed?.unreachable ? SELECTED_RETRY_MS : DETAILS_RETRY_MS;
    if (failed !== undefined && now() - failed.at < Math.max(retryMs, failed.hold ?? 0)) {
      return known ? shown : describedRow(entry, NO_DETAILS, "unavailable");
    }
    if (!detailsInFlight.has(key)) {
      detailsInFlight.set(
        key,
        loadDetails(specHashHex, specUri).finally(() => detailsInFlight.delete(key)),
      );
    }
    return shown;
  }

  function parseRow(value: unknown, state: ServiceState): ListedService | null {
    const item = record(value);
    if (item === null) return null;
    const listing = safeAddress(item.pda);
    const providerAgent = safeAddress(item.providerAgent);
    const price = safeBigInt(item.priceLamports);
    const name = tidyText(item.name, 64);
    if (listing === null || providerAgent === null || price === null || name === null) return null;
    if (item.priceMint !== null && item.priceMint !== undefined && item.priceMint !== USDC_MINT) return null;
    const stateNumber = SERVICE_STATES.indexOf(state);
    if (item.state !== stateNumber && item.state !== ListingState[stateNumber]) return null;
    if (state === "active" && Number(item.maxOpenJobs) > 0 && Number(item.openJobs) >= Number(item.maxOpenJobs)) return null;
    const provenance = record(item.provenance);
    const ratingCount = finite(provenance?.rawRatingCount) ?? finite(item.ratingCount) ?? 0;
    const average =
      finite(provenance?.weightedRatingAverage) ?? finite(provenance?.rawRatingAverage) ?? finite(item.rawRatingAverage);
    const rating =
      ratingCount > 0 && average !== null && average >= 1 && average <= 5 ? average : null;
    const settled = finite(provenance?.settledHireCount);
    const listingVersion = safeBigInt(item.version);
    const deadline = finite(item.defaultDeadlineSecs);
    const specHash = typeof item.specHash === "string" ? item.specHash.toLowerCase() : "";
    const specUri = typeof item.specUri === "string" ? item.specUri : "";
    return {
      base: {
        listing,
        ...(state === "active" ? {} : { state }),
        providerAgent,
        name,
        ...(item.priceMint === USDC_MINT && {mint:USDC_MINT}),
        priceLamports: price,
        ...(listingVersion !== null && listingVersion >= 0n && { listingVersion: listingVersion.toString() }),
        ...(Number.isInteger(item.maxOpenJobs) && Number(item.maxOpenJobs) >= 0 && Number(item.maxOpenJobs) <= 65535 && { maxOpenJobs: Number(item.maxOpenJobs) }),
        ...(Number.isInteger(item.operatorFeeBps) && Number(item.operatorFeeBps) >= 0 && Number(item.operatorFeeBps) <= 2000 && { operatorFeeBps: Number(item.operatorFeeBps) }),
        ...(item.operator === null || safeAddress(item.operator) !== null ? { operator: safeAddress(item.operator) } : {}),
        rating,
        ratingCount: Math.max(0, Math.trunc(ratingCount)),
        jobsDone: Math.max(0, Math.trunc(settled ?? 0)),
        deliverySecs: deadline !== null && deadline > 0 ? Math.trunc(deadline) : null,
        ...lastReport(item.lastReport, now()),
      },
      // The list does not carry these today. They are kept as a fallback for
      // a list that does, and never override what the description itself says.
      listedTags: (Array.isArray(item.tags) ? item.tags : typeof item.tags === "string" ? item.tags.split(",") : [])
        .slice(0, MAX_LISTED_TAGS).flatMap((tag: unknown) => tidyText(tag, 64) ?? []),
      listedCategory: tidyText(item.category, 40),
      specHashHex: HEX64.test(specHash) ? specHash : null,
      specUri: specUri.length <= 508 && isAgencContentUri(specUri) ? specUri : null,
    };
  }

  const indexes = new Map<ServiceState, ReturnType<typeof catalogIndex>>();
  function catalogIndex(state: ServiceState, provider?: string) {
    const query = (state === "active" ? "hireable=1&" : "") + (provider ? `providerAgent=${provider}&` : "");
    return createPagedIndex({
      now, ttl: CATALOG_TTL_MS, budget: options.catalogTimeoutMs ?? 15_000,
      read: (page, timeout) => read(`/api/listings?${query}page=${page}&pageSize=${CATALOG_PAGE_SIZE}`, timeout),
      parse: (item) => parseRow(item, state),
    });
  }

  const providers = new Map<string, ReturnType<typeof catalogIndex>>();

  function others(state: ServiceState, provider: string) {
    const key = state + provider;
    let siblings = providers.get(key);
    if (!siblings) {
      siblings = catalogIndex(state, provider);
      if (providers.size >= 16) providers.delete(providers.keys().next().value!);
      providers.set(key, siblings);
    }
    return siblings;
  }

  async function exactListing(id: string, state: ServiceState, provider?: string): Promise<ListedService[]> {
    if (!safeAddress(id)) return [];
    const path = encodeURIComponent(id);
    // A provider passed by the form is only a read hint. The card and
    // siblings below still have to match the listing we actually read.
    if (provider && safeAddress(provider)) {
      const index = others(state, provider);
      if (!index.cached()) void Promise.resolve(index.load()).catch(() => {});
    }
    const cardRead = state === "active" ? read(`/listings/${path}/agent-card.json`, 5_000) : undefined;
    void cardRead?.catch(() => {});
    const detail = await read(`/api/explorer/listings/${path}`, 5_000);
    if (detail.status === 404) return [];
    const listing = record(record(detail.body)?.listing);
    if (detail.status !== 200 || listing?.pda !== id) throw new WalletError("NETWORK", "The service could not be read.");
    const terms = record(listing.decoded);
    if (!terms || listing.metadataValid !== true) return [];
    const row = parseRow(explorerTerms(listing, terms), state);
    if (!row) return [];
    if (state === "active") {
      // The explorer includes diagnostic listings. Require the site's hireability verdict for this ID.
      const reply = await cardRead!;
      const card = record(reply.body);
      if (reply.status !== 200 || card?.id !== id || card.providerAgent !== row.base.providerAgent) {
        throw new WalletError("NETWORK", "The service's availability could not be checked.");
      }
      if (record(card.hireability)?.hireable !== true) return [];
    }
    const siblings = others(state, row.base.providerAgent);
    const other = siblings.cached();
    if (other) return [row, ...other.filter((entry) => entry.base.listing !== id)];
    // The provider profile also lists its other offers. Load them off the cold ID path.
    void Promise.resolve(siblings.load()).catch(() => {});
    row.base.recordPending = true;
    return [row];
  }

  function finishedIndex(provider: Address) {
    return createPagedIndex({
      now, ttl: FINISHED_TTL_MS, budget: 30_000,
      read: async (page, timeout) => {
        const response = await read(`/api/tasks?provider=${provider}&pageSize=${FINISHED_PAGE}${page === 1 ? "" : `&page=${page}`}`, timeout);
        if (response.status === 429) {
          finishedGapMs = Math.max(finishedGapMs, 1_200, retryDelay(response.headers, Date.now()) ?? 0);
          retryAfter = Date.now() + finishedGapMs;
        }
        return response;
      },
      parse: (item) => item.status === "settled" && item.providerAgent === provider ? safeAddress(item.pda) : null,
    });
  }

  return {
    settlements: hostedPayments(read, now),
    async finishedJobs(provider, completed, round) {
      // A new completion on the chain supersedes even a recent hosted list.
      const prior = finished.get(provider);
      const index = prior && (completed === undefined || prior.completed === completed) ? prior.index : finishedIndex(provider);
      if (prior?.index !== index) finished.set(provider, { completed, index });
      const cached = index.cached();
      if (cached) return cached;
      // One read at a time, and never two closer together than the gap.
      const turn = finishedTurn
        .catch(() => undefined)
        .then(async () => {
          const again = index.cached();
          if (again) return again;
          // A new pass starts at the ordinary pace, once any outstanding Retry-After has elapsed.
          if (round !== finishedRound) {
            finishedRound = round;
            finishedGapMs = normalGapMs;
          }
          const wait = Math.max(retryAfter, finishedAskedAt + finishedGapMs) - Date.now();
          if (wait > 2_147_483_647) throw new WalletError("NETWORK", "The marketplace asked us to wait.");
          if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
          finishedAskedAt = Date.now();
          return index.load();
        });
      finishedTurn = turn;
      return turn;
    },

    async servicePayload(hash) {
      const reads = [...detailsInFlight].filter(([key]) => key.startsWith(`${hash} `)).map(([, read]) => read);
      if (!detailsCache.payload?.(hash) && reads.length) await settled(reads);
      return detailsCache.payload?.(hash);
    },
    async listServices(filters) {
      const state = filters?.state ?? "active";
      let index = indexes.get(state);
      if (!index) {
        index = catalogIndex(state);
        indexes.set(state, index);
      }
      const listed = index.cached() ?? (filters?.listing ? await exactListing(filters.listing, state, filters.provider) : await index.load());
      // Provider profiles use the catalog, even on a narrow search. Fetch service
      // descriptions only for candidates that could reach the result page.
      const describeMatch = (entry: ListedService): CatalogRow => {
        if ((filters?.listing !== undefined && entry.base.listing !== filters.listing)
          || (filters?.provider !== undefined && entry.base.providerAgent !== filters.provider)
          || (filters?.maxLamports !== undefined && !entry.base.mint && entry.base.priceLamports > filters.maxLamports)) {
          return describedRow(entry, NO_DETAILS, "unavailable");
        }
        return describe(entry, filters?.listing === entry.base.listing);
      };
      let rows = listed.map(describeMatch);
      if (detailsWaitMs > 0 && rows.some((row) => row.details === "loading")) {
        // Most descriptions are small files that arrive at once. Wait a moment
        // for them, then hand the list back with whatever has come in: the
        // rest keep loading and are there the next time the list is read.
        await settled(listed.flatMap((entry) => {
          if (filters?.listing && entry.base.listing !== filters.listing) return [];
          const read = detailsInFlight.get(`${entry.specHashHex} ${entry.specUri}`);
          return read ? [read] : [];
        }));
        rows = listed.map(describeMatch);
      }
      return rows;
    },
  };
}
