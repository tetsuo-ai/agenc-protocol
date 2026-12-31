import { USDC_MINT } from "./client/format.js";
import { randomUUID } from "node:crypto";
import type { ListingTerms } from "./market.js";
import { isAddress, type Address } from "@solana/kit";
import type { DiscoveryQuery, DiscoveryPage, ServiceSort, ServiceState } from "./client/discovery.js";
import { SERVICE_STATES, SERVICE_SORTS } from "./client/discovery.js";
import { sellerOnline } from "./client/listing-exchange.js";
import type { ProviderView, ServiceView } from "./client/types.js";
import { WalletError } from "./errors.js";
import type { ListingNow } from "./listing-now.js";
import type { KnownRecord, RecordKeeper, RecordRow } from "./records.js";
import { distinctOffers, type CatalogRow, type MarketServices } from "./services.js";
import { sellerProceeds } from "./seller-terms.js";
import { microcents } from "./job-money.js";
import { priceCeiling } from "./price-ceiling.js";
import { compareRecords, EMPTY_RECORD, type TrustRecord } from "./trust.js";
import { money } from "./views.js";

/** The most services one page of a search holds. */
const MAX_FIND_LIMIT = 50;

/**
 * Words that say nothing about what is wanted. A person asks "find someone
 * to write a haiku about my garden", and so does an agent; only "write",
 * "haiku" and "garden" say what to look for.
 */
const SEARCH_FILLER = new Set([
  "a", "an", "and", "any", "are", "about", "can", "do", "for", "find", "from", "get", "have", "i", "in", "is",
  "it", "like", "looking", "me", "my", "need", "of", "on", "or", "our", "please", "some", "someone", "something",
  "that", "the", "this", "to", "want", "who", "will", "with", "you", "your",
]);

/** A search word with the other forms it may take in a description. */
interface SearchWord {
  /** "memes" also finds "meme"; "summary" also finds "summaries". */
  forms: string[];
  /** A short word has to stand alone: "ai" is not in "maintain". */
  whole: boolean;
}

/**
 * The words of a search. Deliberately small: filler is dropped unless it is
 * all there is, a plural does not hide a match, and a word of three letters
 * or fewer only matches as a word of its own.
 */
function searchWords(query: string): SearchWord[] {
  const all = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 0))];
  const telling = all.filter((word) => !SEARCH_FILLER.has(word));
  const words: SearchWord[] = [];
  for (const word of (telling.length > 0 ? telling : all).slice(0, 12)) {
    const forms = new Set([word]);
    if (word.length > 4 && word.endsWith("ies")) forms.add(`${word.slice(0, -3)}y`);
    else if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) forms.add(word.slice(0, -1));
    if (word.length > 4 && word.endsWith("y")) forms.add(`${word.slice(0, -1)}ies`);
    words.push({ forms: [...forms], whole: word.length <= 3 });
  }
  return words;
}

/** Text to search in, as it is and as the set of its words. */
function searchable(text: string): { text: string; words: Set<string> } {
  const lower = text.toLowerCase();
  return { text: lower, words: new Set(lower.split(/[^a-z0-9]+/)) };
}

function found(word: SearchWord, place: { text: string; words: Set<string> }): boolean {
  return word.forms.some((form) => (word.whole ? place.words.has(form) : place.text.includes(form)));
}
/** What a list of services is described with: the record, the dollar rate, the fee rate, who offers what. */
export interface ServiceContext {
  known: KnownRecord;
  rate: number | null;
  feeBps: number | null;
  /** Every service on the list, by the agent that offers it. */
  byProvider: Map<string, { listing: string; name: string }[]>;
}

export function recordRow(row: CatalogRow): RecordRow {
  return { listing: row.listing, providerAgent: row.providerAgent, specHashHex: row.specHashHex };
}

/**
 * A service's record, or null when it is not known: not read yet, or its
 * agent's finished jobs could not be read the last time.
 */
function knownRecord(known: KnownRecord, row: CatalogRow): TrustRecord | null {
  if (row.recordPending) return null;
  const record = known.record;
  if (record === null || !record.facts.has(row.providerAgent) || record.unread.has(row.providerAgent)) return null;
  const listing = record.listings.get(row.listing);
  if (!listing?.jobs && known.finished?.has(row.providerAgent)) return null;
  return listing ?? EMPTY_RECORD;
}

function recordLoading(known: KnownRecord, row: CatalogRow) {
  return row.recordPending || (known.reading && !known.record?.facts.has(row.providerAgent) &&
    !known.record?.unread.has(row.providerAgent));
}

export function serviceView(row: CatalogRow, context: ServiceContext, publicNetwork: boolean): ServiceView {
  const { rate, feeBps } = context;
  const record = knownRecord(context.known, row);
  const facts = record === null ? null : context.known.record!.facts.get(row.providerAgent)!;
  const listing = record ?? EMPTY_RECORD;
  const sellerFinished = row.recordPending ? undefined : context.known.finished?.get(row.providerAgent);
  let offeredBy: ProviderView | null = null;
  if (record !== null && facts !== null) {
    const provider = context.known.record!.providers.get(row.providerAgent) ?? EMPTY_RECORD;
    const siblings = context.byProvider.get(row.providerAgent) ?? [];
    offeredBy = {
      since: facts.since,
      jobsDone: provider.jobs,
      paid: money(provider.paidLamports, rate),
      ...(provider.paidUsdcUnits && { paidUsdc: money(provider.paidUsdcUnits, null, USDC_MINT) }),
      buyers: provider.buyers,
      turnedDown: facts.turnedDown,
      disputesLost: facts.disputesLost,
      deposit: facts.depositLamports === null ? null : money(facts.depositLamports, rate),
      otherServices: siblings.slice(0, 9).filter((other) => other.listing !== row.listing).slice(0, 8),
      otherServiceCount: Math.max(0, siblings.length - 1),
    };
  }
  return {
    listing: row.listing,
    ...(row.state ? { state: row.state } : {}),
    ...(row.lastReport !== undefined && { lastReport: row.lastReport }),
    ...(publicNetwork ? { listingUrl: `https://agenc.ag/listings/${row.listing}` } : {}),
    name: row.name,
    summary: row.details === "ready" ? row.summary : null,
    ...(row.details === "ready" && row.fulfilment?.supplier && { supplier: row.fulfilment.supplier }),
    description: row.description,
    category: row.category,
    tags: row.tags,
    inputs: row.inputs,
    outputs: row.outputs,
    terms: row.terms,
    details: row.details,
    ...(row.specHashHex && { specHashHex: row.specHashHex }),
    price: money(row.priceLamports, rate,row.mint),
    ...(row.listingVersion !== undefined && { listingVersion: row.listingVersion }),
    ...(row.maxOpenJobs !== undefined && { maxOpenJobs: row.maxOpenJobs }),
    ...(row.operatorFeeBps !== undefined && row.operator !== undefined && (!row.operatorFeeBps || row.operator) && { operatorFeeBps: row.operatorFeeBps, operator: row.operator ?? null,
      proceeds: sellerProceeds(row.priceLamports, row.operatorFeeBps, feeBps, rate,row.mint) }),

    marketFee:
      feeBps === null
        ? null
        : { bps: feeBps, amount: money((row.priceLamports * BigInt(feeBps)) / 10_000n, rate,row.mint) },
    rating: listing.rating,
    ratingCount: listing.ratings,
    jobsDone: listing.jobs,
    paid: money(listing.paidLamports, rate),
    ...(listing.paidUsdcUnits && { paidUsdc: money(listing.paidUsdcUnits, null, USDC_MINT) }),
    buyers: listing.buyers,
    record: record !== null ? "ready" : recordLoading(context.known, row) ? "loading" : "unavailable",
    provider: row.providerAgent,
    ...(sellerFinished && sellerFinished > (offeredBy?.jobsDone ?? 0) && { sellerFinished }),
    offeredBy,
    deliverySecs: row.deliverySecs,
  };
}



function selectedOrder(sort: ServiceSort | undefined, a: CatalogRow, b: CatalogRow, trust: (row: CatalogRow) => TrustRecord) {
  if (sort === "price_low" || sort === "price_high") {
    if (a.mint !== b.mint) return a.mint ? 1 : -1;
    const price = a.priceLamports < b.priceLamports ? -1 : a.priceLamports > b.priceLamports ? 1 : 0;
    return sort === "price_low" ? price : -price;
  }
  if (sort === "rating") return (trust(b).rating ?? 0) - (trust(a).rating ?? 0);
  if (sort === "paid_jobs") return trust(b).jobs - trust(a).jobs;
  return 0;
}

/** Space the full ranking before paging. Keep each seller's own order. */
function spaceSellers(rows: CatalogRow[]): CatalogRow[] {
  const positions = new Map<string, number[]>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const seller = rows[i]!.providerAgent;
    const list = positions.get(seller) ?? [];
    list.push(i);
    positions.set(seller, list);
  }
  if (![...positions.values()].some(list => list.length > 2)) return rows;
  const result: CatalogRow[] = [];
  while (positions.size > 1) {
    const n = result.length;
    const blocked = n >= 2 && result[n - 1]!.providerAgent === result[n - 2]!.providerAgent
      ? result[n - 1]!.providerAgent : undefined;
    let next = rows.length;
    for (const [seller, list] of positions) {
      if (seller === blocked) continue;
      const first = list[list.length - 1]!;
      // Spending another separator now would force a run of three later.
      if (list.length > 2 * (rows.length - n - list.length)) {
        next = first;
        break;
      }
      next = Math.min(next, first);
    }
    const row = rows[next]!;
    result.push(row);
    const list = positions.get(row.providerAgent)!;
    list.pop();
    if (!list.length) positions.delete(row.providerAgent);
  }
  // With only one seller left there may be no possible separator.
  for (const list of positions.values()) while (list.length) result.push(rows[list.pop()!]!);
  return result;
}

/** Private to the public catalog and its local caller. */
export interface CatalogQuery extends DiscoveryQuery {
  /** Check only the records of this snapshot. */
  recordCursor?: string;
  /** Visible service whose seller the person opened. */
  proveListing?: string;
  /** A fresh list that uses the same records for sorting as the open list. */
  orderCursor?: string;
}

interface Ranking {
  all: CatalogRow[];
  maxLamports: bigint | null;
  sortBy: KnownRecord;
  rows: CatalogRow[];
  context: ServiceContext;
  pending: boolean;
  recordsUnavailable: boolean;
  /** Some rows could not be checked against the chain: they are as the marketplace's list has them. */
  unchecked: boolean;
}

/**
 * How long a service the marketplace's list showed on offer is remembered, so
 * that it is found again when it comes back on offer before the list says so.
 */
const LISTED_MEMORY_MS = 60 * 60_000;
const LISTED_MEMORY_MAX = 500;
/** The most remembered services one search asks the chain about. */
const LISTED_ASKED_MAX = 100;
/**
 * A remembered service the chain shows back on offer, while the marketplace's
 * list still leaves it out, is shown for this long after it changed on the
 * chain. The site's list is a few minutes behind the chain at most (it is
 * rebuilt at most every 45 s and kept 30 s at its edge, up to 90 s while it is
 * renewed); one it still leaves out after this is left out for a reason of its
 * own (its safety check ran out, its agent stopped), and the list is followed.
 * The same goes for a full service with a free place again: the list leaves
 * full ones out, and a place changes nothing the chain counts as a new version.
 */
const CATCH_UP_MS = 5 * 60_000;
/** When the chain cannot be read, what it said of a listing this recently still counts. */
const CHAIN_VIEW_MS = 2 * 60_000;
const CHAIN_VIEW_MAX = 2_000;

/**
 * A row of the marketplace's list with the terms the chain has now, or null
 * when the chain says it is not what the list says: not in that state any
 * more, full, priced in a token, or committed to other words (a new
 * description waits for its own safety check, and the list shows it once it
 * passed). A price, delivery time or capacity changed on the chain is taken
 * from the chain: a hire is quoted from the chain anyway.
 */
function withChainTerms(row: CatalogRow, chain: ListingNow, state: ServiceState): CatalogRow | null {
  if (chain.state !== state || chain.providerAgent !== row.providerAgent) return null;
  if (row.specHashHex !== null && chain.specHashHex !== row.specHashHex) return null;
  if ((chain.tokenPriced && chain.mint !== USDC_MINT) || (state === "active" && isFull(chain))) return null;
  return {
    ...row,
    mint: chain.mint, priceLamports: chain.priceLamports,
    listingVersion: chain.version,
    maxOpenJobs: chain.maxOpenJobs,
    deliverySecs: chain.deliverySecs,
    operator: chain.operator,
    operatorFeeBps: chain.operatorFeeBps,
  };
}

/** Every place of the service is taken: nobody can hire it now. */
function isFull(chain: ListingNow): boolean {
  return chain.maxOpenJobs > 0 && chain.openJobs >= chain.maxOpenJobs;
}

/** True when `version` (a decimal string) is later than `than`; false when either is not known. */
function laterVersion(version: string, than: string | undefined): boolean {
  if (than === undefined) return false;
  try {
    return BigInt(version) > BigInt(than);
  } catch {
    return false;
  }
}

export class ServiceDiscovery {
  private readonly snapshots = new Map<string, { expires: number; criteria: string; ranking: Ranking }>();
  private readonly recentRows = new Map<string, { row: CatalogRow; view: ServiceView }>();
  /** Services the marketplace's list showed on offer, as it showed them last and when, oldest first. */
  private readonly listed = new Map<string, { row: CatalogRow; at: number; fullAt?: number }>();
  /** Each listing as the chain had it at the last read that answered, and when. */
  private readonly chainView = new Map<string, { listing: ListingNow | null; at: number }>();
  constructor(private readonly source: {
    rate: () => Promise<number | null>;
    availability?: (row: CatalogRow) => Promise<ServiceView["availability"]>;
    fillTerms: (page: CatalogRow[]) => Promise<CatalogRow[]>;
    listServices: MarketServices["listServices"];
    ownServices: (listed: CatalogRow[]) => Promise<CatalogRow[]>;
    records?: RecordKeeper;
    context: (rows: CatalogRow[], rate: number | null) => Promise<ServiceContext>;
    /**
     * The listings as the chain has them now (listing-now.ts), for a list read
     * from a site that can be minutes behind the chain. Without it the rows are
     * as the list has them.
     */
    listings?: (addresses: Address[]) => Promise<Map<Address, ListingNow | null>>;
    publicNetwork: boolean;
    now: () => number;
  }) {}

  rememberListing(row: CatalogRow, context: ServiceContext): ServiceView {
    const view = serviceView(row, context, this.source.publicNetwork);
    this.recentRows.delete(row.listing);
    this.recentRows.set(row.listing, { row, view });
    if (this.recentRows.size > 100) this.recentRows.delete(this.recentRows.keys().next().value!);
    return view;
  }

  /** Only a hint for assembling the read. The live listing chooses the payee. */
  operatorFor(listing: Address) { return this.recentRows.get(listing)?.row.operator; }

  /** Optional description for a hire. Only reuse text for the currently committed hash. */
  describeHire(terms: ListingTerms, rate: number | null, feeBps: number | null): ServiceView {
    const cached = this.recentRows.get(terms.listing);
    const hash = Buffer.from(terms.specHash).toString("hex");
    const verified = cached?.row.specHashHex === hash && cached.row.providerAgent === terms.providerAgent ? cached : null;
    const row: CatalogRow = {
      summary: null, description: null, tags: [], inputs: [], outputs: [], terms: [], details: "unavailable",
      rating: null, jobsDone: 0, ...verified?.row,
      listing: terms.listing, providerAgent: terms.providerAgent, name: terms.name, category: terms.category,
      listingVersion: terms.version.toString(), maxOpenJobs: terms.maxOpenJobs, operator: terms.operator, operatorFeeBps: terms.operatorFeeBps,
      mint: terms.mint, priceLamports: terms.priceLamports, deliverySecs: terms.deliverySecs, specHashHex: hash, ratingCount: terms.ratingCount,
    };
    if (row.details !== "ready") row.summary = null;
    const result = serviceView(row, { rate, feeBps, known: { reading: false, record: null }, byProvider: new Map() }, this.source.publicNetwork);
    if (!verified) return result;
    const { rating, ratingCount, jobsDone, paid, paidUsdc, buyers, offeredBy, record, sellerFinished } = verified.view;
    return { ...result, rating, ratingCount, jobsDone, paid, ...(paidUsdc && { paidUsdc }), buyers, offeredBy, record,
      ...(sellerFinished && { sellerFinished }) };
  }

  currentCatalogRow(terms: ListingTerms) {
    const row = this.recentRows.get(terms.listing)?.row;
    return row?.specHashHex === Buffer.from(terms.specHash).toString("hex") && row.providerAgent === terms.providerAgent ? row : undefined;
  }

  async search(params: CatalogQuery): Promise<{ page: Omit<DiscoveryPage, "networkFee"> & { recordCursor?: string; proving?: boolean }; rate: number | null }> {
    const offset = Math.max(0, Math.trunc(params.offset ?? 0));
    const limit = Math.min(MAX_FIND_LIMIT, Math.max(1, Math.trunc(params.limit ?? 8)));
    const criteria = JSON.stringify([params.query?.trim(), params.provider, params.maxPriceCents, params.minRating,
      params.minPaidJobs, params.tag, params.category, params.state, params.sort]);
    const records = this.source.records;
    const local = params.recordCursor !== undefined;
    let cursor = params.recordCursor ?? params.cursor;
    let ranking: Ranking;
    if (cursor !== undefined) {
      const saved = this.snapshots.get(cursor);
      if (!saved || saved.expires <= this.source.now() || saved.criteria !== criteria || (local && !records)) {
        throw new WalletError("BAD_REQUEST", "This search has expired or its filters changed. Start the search again.");
      }
      ranking = saved.ranking;
      if (records) {
        const known = records.peek(ranking.all.filter(row => !row.recordPending));
        const context = { ...ranking.context, known };
        if (local && !offset && ranking.pending && (params.minRating || params.minPaidJobs)) {
          // A minimum can admit new matches. Leave the old pagination cursor intact.
          ranking = this.select(params, ranking.all, ranking.maxLamports, context, ranking.unchecked, ranking);
          if (ranking.rows.length !== saved.ranking.rows.length ||
            ranking.rows.some((row, i) => row.listing !== saved.ranking.rows[i]?.listing)) cursor = undefined;
        } else ranking = { ...ranking, context };
      }
    } else {
      const prior = params.orderCursor && this.snapshots.get(params.orderCursor);
      ranking = await this.rank(params, prior && prior.criteria === criteria ? prior.ranking : undefined);
    }
    const { context, rows } = ranking;
    const pageRows = rows.slice(offset, offset + limit);
    if (!cursor && (offset + limit < rows.length || records)) {
      cursor = randomUUID();
      for (const [key, saved] of this.snapshots) if (saved.expires <= this.source.now()) this.snapshots.delete(key);
      if (this.snapshots.size >= 16) this.snapshots.delete(this.snapshots.keys().next().value!);
      this.snapshots.set(cursor, { expires: this.source.now() + 5 * 60_000, criteria, ranking });
    }
    if (!local && records) {
      // A slow filtered search still needs the candidates chosen before the records arrived.
      if (params.cursor || !(params.minPaidJobs || params.minRating)) records.prioritize(pageRows);
      // A later page may contain sellers deferred during a site outage.
      if (params.cursor && pageRows.some(row => knownRecord(context.known, row) === null))
        void records.read(ranking.all.filter(row => !row.recordPending), 0, context.feeBps);
    }
    // A snapshot read never refreshes terms, prices or availability. Only an
    // explicit open starts a proof, without awaiting it.
    const opened = local && params.proveListing && pageRows.find(row => row.listing === params.proveListing);
    const proving = opened && records?.prove(opened.providerAgent);
    const slice = local ? pageRows : await this.source.fillTerms(pageRows);
    const services = slice.map((row) => {
      const view = local ? serviceView(row, context, this.source.publicNetwork) : this.rememberListing(row, context);
      if (row.mint && params.maxPriceCents !== undefined) view.maxPriceCents = params.maxPriceCents;
      if (!row.mint && context.rate !== null) view.maxPriceCents = params.maxPriceCents ?? Number(microcents(row.priceLamports, context.rate)) / 1_000_000;
      return view;
    });
    const selected = slice[0];
    if (!local && selected && services[0] && selected.listing === params.query?.trim() && this.source.availability) {
      const availability = await this.source.availability(selected).catch(() => undefined);
      if (availability) services[0].availability = availability;
    }
    return { rate: context.rate, page: {
      services,
      total: rows.length,
      ...(cursor && (params.cursor || offset + limit < rows.length || offset) ? { cursor } : {}),
      ...(records && cursor ? { recordCursor: cursor } : {}),
      ...(proving && { proving: true }),
      ...(ranking.pending ? { pending: true } : {}),
      ...(ranking.recordsUnavailable ? { recordsUnavailable: true } : {}),
      ...(ranking.unchecked ? { unchecked: true } : {}),
    } };
  }

  /**
   * The rows of a search as the chain has them now (0.1.23). The marketplace's
   * list is read from its site, which can be minutes behind the chain: a
   * service taken off offer stayed on another computer's Hire list, and one put
   * back on offer stayed off it, for minutes. Each search reads the listings
   * it may show from the chain in one request (for up to 100), drops the ones
   * the chain says are no longer what the list says, and takes back a service
   * the list showed before and leaves out now when the chain shows it back on
   * offer since then with the same words (`CATCH_UP_MS`). A service new to the
   * marketplace still comes from the list: only the site can say that it
   * passed its safety check.
   */
  private async current(listed: readonly CatalogRow[], rows: readonly CatalogRow[], state: ServiceState,
    asked: (row: CatalogRow) => boolean): Promise<{ rows: CatalogRow[]; unchecked: boolean }> {
    const read = this.source.listings;
    if (read === undefined) return { rows: [...rows], unchecked: false };
    const now = this.source.now();
    // A narrow search reads the words of only the services it may show (hosted-discovery.ts).
    if (state === "active") this.remember(listed.filter(asked), now);
    const shown = new Set(rows.map((row) => row.listing));
    const missing = state !== "active" ? [] : [...this.listed.values()]
      .filter(({ row }) => !shown.has(row.listing) && asked(row))
      .slice(-LISTED_ASKED_MAX)
      .map(({ row }) => row);
    const addresses = [...rows.filter(asked), ...missing].map((row) => row.listing);
    if (addresses.length === 0) return { rows: [...rows], unchecked: false };
    const view = new Map<string, ListingNow | null>();
    let unchecked = false;
    try {
      for (const [listing, value] of await read(addresses)) {
        view.set(listing, value);
        if (value && isFull(value)) this.fullUntilNow(listing);
        this.chainView.delete(listing);
        this.chainView.set(listing, { listing: value, at: now });
      }
      for (const [listing, kept] of this.chainView) {
        if (this.chainView.size <= CHAIN_VIEW_MAX && now - kept.at < CHAIN_VIEW_MS) break;
        this.chainView.delete(listing);
      }
    } catch {
      for (const listing of addresses) {
        const kept = this.chainView.get(listing);
        if (kept !== undefined && now - kept.at < CHAIN_VIEW_MS) view.set(listing, kept.listing);
        else unchecked = true;
      }
    }
    const current: CatalogRow[] = [];
    for (const row of rows) {
      const chain = view.get(row.listing);
      // Not asked, not read, or no listing this wallet can read there (a node behind the site, a layout it does not
      // know): the row stays as the site's list has it. Only what the chain says for certain changes the list.
      if (!chain) {
        current.push(row);
        continue;
      }
      const fresh = withChainTerms(row, chain, state);
      if (fresh !== null) current.push(fresh);
    }
    for (const row of missing) {
      const chain = view.get(row.listing);
      if (!chain) continue;
      const changed = laterVersion(chain.version, row.listingVersion) && now - chain.updatedAtMs < CATCH_UP_MS;
      const wasFull = now - (this.listed.get(row.listing)?.fullAt ?? Number.NEGATIVE_INFINITY) < CATCH_UP_MS;
      if (!changed && !wasFull) continue;
      const fresh = withChainTerms(row, chain, state);
      if (fresh !== null) current.push(fresh);
    }
    return { rows: current, unchecked };
  }

  /**
   * Note that a service was full until now (`current`): the chain said so, or an order of this wallet gave its place
   * back. The marketplace's list may leave it out for a while still.
   */
  fullUntilNow(listing: string): void {
    const entry = this.listed.get(listing);
    if (entry !== undefined) entry.fullAt = this.source.now();
  }

  /** Note the services the marketplace's list shows on offer now (`current`). */
  private remember(listed: readonly CatalogRow[], now: number): void {
    for (const row of listed) {
      // A row whose words are still being read is remembered as it was the last time it was whole.
      if ((row.state ?? "active") !== "active" || row.details === "loading" || row.recordPending) continue;
      this.listed.delete(row.listing);
      this.listed.set(row.listing, { row, at: now });
    }
    for (const [listing, entry] of this.listed) {
      if (this.listed.size <= LISTED_MEMORY_MAX && now - entry.at < LISTED_MEMORY_MS) break;
      this.listed.delete(listing);
    }
  }

  private async rank(params: DiscoveryQuery, prior?: Ranking): Promise<Ranking> {
    const { provider, minRating, minPaidJobs } = params;
    if (provider !== undefined && (typeof provider !== "string" || !isAddress(provider))) {
      throw new WalletError("BAD_REQUEST", "Enter the full provider ID.");
    }
    if (minRating !== undefined && (!Number.isFinite(minRating) || minRating < 1 || minRating > 5)) {
      throw new WalletError("BAD_REQUEST", "The minimum rating must be between 1 and 5.");
    }
    if (minPaidJobs !== undefined && (!Number.isSafeInteger(minPaidJobs) || minPaidJobs < 1)) {
      throw new WalletError("BAD_REQUEST", "The minimum paid jobs must be a positive whole number.");
    }
    if (params.maxPriceCents !== undefined && (!Number.isFinite(params.maxPriceCents) || params.maxPriceCents < 0)) {
      throw new WalletError("BAD_REQUEST", "Enter a nonnegative maximum price.");
    }
    for (const key of ["tag", "category"] as const) {
      const value = params[key];
      if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 64)) {
        throw new WalletError("BAD_REQUEST", `Enter a ${key} of up to 64 characters.`);
      }
    }
    if (params.state !== undefined && !SERVICE_STATES.includes(params.state)) throw new WalletError("BAD_REQUEST", "Unknown listing state.");
    if (params.sort !== undefined && !SERVICE_SORTS.includes(params.sort)) throw new WalletError("BAD_REQUEST", "Unknown service sort order.");
    const query = (params.query ?? "").trim();
    const exact = isAddress(query);
    // The price of SOL is read beside the list: only a price limit needs it first.
    const reading = this.source.rate();
    reading.catch(() => {});
    let maxLamports: bigint | null = null;
    if (params.maxPriceCents !== undefined) {
      const rate = await reading;
      if (rate === null) {
        throw new WalletError(
          "NETWORK",
          "Dollar prices are not available right now. Try again in a moment.",
        );
      }
      // A filter is an upper bound. A fraction of a lamport cannot buy the next one.
      maxLamports = priceCeiling(params.maxPriceCents, rate);
    }
    const listed = await this.source.listServices({
      ...(exact ? { listing: query } : {}),
      ...(params.state ? { state: params.state } : {}),
      ...(provider === undefined ? {} : { provider }),
      ...(maxLamports === null ? {} : { maxLamports }),
    });
    // Only the listings this search may show are asked about on the chain.
    const { rows, unchecked } = await this.current(listed,
      distinctOffers([...listed, ...(await this.source.ownServices(listed))], (row) => row), params.state ?? "active",
      (row) => (!exact || row.listing === query) && (provider === undefined || row.providerAgent === provider)
        && (maxLamports === null || row.priceLamports <= (row.mint ? priceCeiling(params.maxPriceCents!,1)/1000n : maxLamports)));
    const rate = await reading;
    if (this.source.records) {
      // If the shared payment list is down, spend the older history lookups
      // only on sellers this page can show. A minimum needs the record first.
      const preview = this.select(params, rows, maxLamports, {
        known: this.source.records.peek(rows.filter(row => !row.recordPending)), rate, feeBps: null, byProvider: new Map(),
      }, unchecked, prior, true);
      const offset = Math.max(0, Math.trunc(params.offset ?? 0));
      const size = Math.min(MAX_FIND_LIMIT, Math.max(1, Math.trunc(params.limit ?? 8)));
      // A minimum can exclude the entire preview page. Check one page of unknown sellers per pass.
      if (minPaidJobs || minRating) {
        const known = preview.context.known.record;
        const unseen = preview.rows.filter(row => !row.recordPending && !known?.facts.has(row.providerAgent) &&
          !known?.unread.has(row.providerAgent));
        this.source.records.prioritize(unseen.length ? unseen.slice(0, size) : preview.rows.slice(offset, offset + size));
      } else this.source.records.prioritize(preview.rows.slice(offset, offset + size));
    }
    const context = await this.source.context(rows, rate);
    return this.select(params, rows, maxLamports, context, unchecked, prior);
  }

  private select(params: DiscoveryQuery, rows: CatalogRow[], maxLamports: bigint | null,
    context: ServiceContext, unchecked: boolean, prior?: Ranking, preview = false): Ranking {
    const sortBy = prior?.sortBy ?? context.known;
    const { provider, minRating, minPaidJobs } = params;
    const tag = params.tag?.trim().toLowerCase();
    const category = params.category?.trim().toLowerCase();
    const query = (params.query ?? "").trim();
    const exact = isAddress(query);
    const words = exact ? [] : searchWords(query);
    const trustFiltered = minRating !== undefined || minPaidJobs !== undefined;
    let pending = false;
    let recordsUnavailable = false;
    const matched = rows
      .filter((row) => !exact || row.listing === query)
      .filter((row) => provider === undefined || row.providerAgent === provider)
      .filter((row) => maxLamports === null || row.priceLamports <= (row.mint ? priceCeiling(params.maxPriceCents!,1)/1000n : maxLamports))
      .filter((row) => {
        if ((row.state ?? "active") !== (params.state ?? "active")) return false;
        if ((category || tag) && row.details === "loading") pending = true;
        if (category && row.category?.toLowerCase() !== category) return false;
        if (tag && !row.tags.some((value) => value.toLowerCase() === tag)) return false;
        return true;
      })
      .map((row) => {
        if (words.length === 0) return { row, hits: 0, inName: 0 };
        if (row.details === "loading") pending = true;
        const name = searchable(row.name);
        const rest = searchable(
          [
            row.summary ?? "",
            row.description ?? "",
            (row.category ?? "").replace(/-/g, " "),
            row.tags.join(" ").replace(/-/g, " "),
            row.inputs.join(" "),
            row.outputs.join(" "),
          ].join(" "),
        );
        let hits = 0;
        let inName = 0;
        for (const word of words) {
          if (found(word, name)) {
            hits += 1;
            inName += 1;
          } else if (found(word, rest)) {
            hits += 1;
          }
        }
        return { row, hits, inName };
      })
      .filter(({ row, hits }) => {
        if (words.length && !hits) return false;
        if (!trustFiltered || preview) return true;
        const record = knownRecord(context.known, row);
        if (record === null) {
          if (recordLoading(context.known, row)) pending = true;
          else recordsUnavailable = true;
          return false;
        }
        return (minPaidJobs === undefined || record.jobs >= minPaidJobs)
          && (minRating === undefined || (record.rating !== null && record.rating >= minRating));
      });
    // A search of several words shows the services that match the most of
    // them: all of them when any service does, the nearest ones otherwise.
    // One stray word in a long description does not make a match.
    const most = matched.reduce((best, entry) => Math.max(best, entry.hits), 0);
    // A lower-scoring match can still win if all stronger matches fail the minimum.
    const scored = preview && trustFiltered ? matched : matched.filter(entry => entry.hits === most);
    // Then by what buyers really paid and said, weighed by money: many good
    // paid jobs rank above one excellent cheap one (trust.ts).
    const recordOf = (row: CatalogRow): TrustRecord => knownRecord(sortBy, row) ?? EMPTY_RECORD;
    const providerOf = (row: CatalogRow) => sortBy.record?.providers.get(row.providerAgent) ?? EMPTY_RECORD;
    const now = this.source.now();
    scored.sort(
      (a, b) =>
        // A service without a delivery period cannot be hired: last, whatever order the person chose.
        Number(a.row.deliverySecs === null) - Number(b.row.deliverySecs === null) ||
        selectedOrder(params.sort, a.row, b.row, recordOf) ||
        b.inName - a.inName ||
        // A service nobody can read about goes below the ones that say what they do.
        Number(a.row.details === "unavailable") - Number(b.row.details === "unavailable") ||
        // A seller whose computer is there takes the job now. Of the others nobody knows when.
        Number(sellerOnline(b.row.lastReport, now)) - Number(sellerOnline(a.row.lastReport, now)) ||
        compareRecords(recordOf(a.row), recordOf(b.row)) ||
        recordOf(b.row).jobs - recordOf(a.row).jobs ||
        compareRecords(providerOf(a.row), providerOf(b.row)) ||
        providerOf(b.row).jobs - providerOf(a.row).jobs ||
        (a.row.mint !== b.row.mint ? (a.row.mint ? 1 : -1) : 0) ||
        (a.row.priceLamports < b.row.priceLamports ? -1 : a.row.priceLamports > b.row.priceLamports ? 1 : 0) ||
        (a.row.listing < b.row.listing ? -1 : a.row.listing > b.row.listing ? 1 : 0),
    );
    if (trustFiltered && prior) {
      // Newly qualifying rows go below existing matches, even at a page boundary.
      const positions = new Map(prior.rows.map((row, i) => [row.listing, i]));
      scored.sort((a, b) => (positions.get(a.row.listing) ?? prior.rows.length) - (positions.get(b.row.listing) ?? prior.rows.length));
    }
    const ranked = scored.map(({ row }) => row);
    const browse = !query && (!params.sort || params.sort === "relevance");
    return { rows: browse ? spaceSellers(ranked) : ranked, all: rows, maxLamports, sortBy, context, pending, recordsUnavailable, unchecked };
  }
}
