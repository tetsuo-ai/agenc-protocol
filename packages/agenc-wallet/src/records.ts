// Hire checks all payment candidates against the program accounts in batches.
// Opening a service checks its seller's newest payments against the program
// instructions and events. Older sites can still supply open jobs by agent.
import { settlementIndex, type Payment } from "./settlement-index.js";
import { paymentKey } from "./record-cache.js";
import { createHash } from "node:crypto";
import type { Address } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  facade,
  findAgentStatsPda,
  findHireRecordPda,
  getAgentRegistrationDecoder,
  getAgentRegistrationDiscriminatorBytes,
  getAgentStatsDecoder,
  getAgentStatsDiscriminatorBytes,
  getHireRatingDecoder,
  getHireRatingDiscriminatorBytes,
  getHireRecordDecoder,
  getHireRecordDiscriminatorBytes,
  getServiceListingDecoder,
  getServiceListingDiscriminatorBytes,
  getTaskDecoder,
  getTaskDiscriminatorBytes,
  resolveProgramAccountsTransport,
  TaskStatus,
} from "@tetsuo-ai/marketplace-sdk";
import { readFor, type Chain, type RawAccount } from "./chain.js";
import type { MarketServices } from "./services.js";
import { HistoryGoesOn, type SettlementFacts } from "./settlement.js";
import { USDC_MINT } from "./client/format.js";
import { isFirstPartyJob, tally, type FirstParty, type PaidJob, type TrustRecord } from "./trust.js";

/** What is known of the agent behind a service. */
export interface ProviderFacts {
  agent: string;
  /** The wallet that owns the agent, or null when its registration could not be read. */
  wallet: string | null;
  /** When the agent joined the marketplace, unix milliseconds. */
  since: number | null;
  /** What it keeps on deposit with the marketplace to take jobs. */
  depositLamports: bigint | null;
  /**
   * Deliveries of its that buyers turned down, as its stats record counts
   * them. Null when it has no stats record: nobody has to keep one, and
   * starting it costs whoever does, so a missing record says nothing.
   */
  turnedDown: number | null;
  /** Disputes about its work that it lost, from the same record. Null without one. */
  disputesLost: number | null;
  /** True while it may take jobs (not suspended or retired). */
  active: boolean;
  /** Jobs it finished, by its registration's own count (any size, any buyer). */
  finished: number;
}

export interface MarketRecord {
  /** By service: the jobs that counted. A service nobody paid for is absent. */
  listings: ReadonlyMap<string, TrustRecord>;
  /** By provider agent: every job of theirs that counted, from any of their services. */
  providers: ReadonlyMap<string, TrustRecord>;
  /** By provider agent. */
  facts: ReadonlyMap<string, ProviderFacts>;
  /** Provider agents whose finished jobs could not be read this time. */
  unread: ReadonlySet<string>;
  /**
   * Finished jobs found on the chain whose agent is still to be looked up:
   * a read looks up only so many, and the next read goes on.
   */
  pending: number;
}

/** What the record needs to know of a service on offer. */
export interface RecordRow {
  listing: string;
  providerAgent: string;
  /** The hash of the description the service committed to, as lowercase hex. */
  specHashHex: string | null;
}

function startsWith(data: Uint8Array, prefix: ArrayLike<number>): boolean {
  if (data.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (data[index] !== prefix[index]) return false;
  }
  return true;
}

/** Decode a program account, or null when it is not one of the kind expected. */
function decoded<T>(
  account: RawAccount | null,
  discriminator: ArrayLike<number>,
  decode: (data: Uint8Array) => T,
): T | null {
  if (account === null || account.owner !== AGENC_COORDINATION_PROGRAM_ADDRESS) return null;
  if (!startsWith(account.data, discriminator)) return null;
  try {
    return decode(account.data);
  } catch {
    return null;
  }
}

/** A completed sale. The mint distinguishes token units from lamports. */
interface FinishedTask {
  buyer: string;
  mint?: string;
  priceLamports: bigint;
  feeLamports: bigint;
}

/** A finished job whose record was compacted: only its buyer is left. */
interface CompactedTask {
  compacted: true;
  buyer: string;
}

function compactedTask(account: RawAccount | null): CompactedTask | null {
  if (account === null) return null;
  let read: facade.TaskAccountRead;
  try {
    read = facade.decodeTaskAccount({ owner: account.owner, data: account.data });
  } catch {
    return null;
  }
  return read.kind === "closed" && read.status === "completed"
    ? { compacted: true, buyer: read.marker.creator }
    : null;
}

function finishedTask(account: RawAccount | null): FinishedTask | CompactedTask | null {
  const compacted = compactedTask(account);
  if (compacted !== null) return compacted;
  const task = decoded(account, getTaskDiscriminatorBytes(), (data) => getTaskDecoder().decode(data));
  if (task === null) return null;
  if (Number(task.status) !== TaskStatus.Completed) return null;
  const mint = task.rewardMint.__option === "Some" ? task.rewardMint.value : undefined;
  if (mint && mint !== USDC_MINT) return null;
  const bps = BigInt(task.protocolFeeBps);
  if (bps <= 0n || bps > 10_000n || task.rewardAmount <= 0n) return null;
  return {
    buyer: task.creator,
    ...(mint && { mint }),
    priceLamports: task.rewardAmount,
    feeLamports: (task.rewardAmount * bps) / 10_000n,
  };
}

export interface RecordSource {
  chain: Chain;
  services: Pick<MarketServices, "finishedJobs" | "settlements">;
  firstParty: FirstParty;
  /**
   * The agent each finished job paid, as looked up so far, or null when its
   * history holds no settlement of it. A finished job's agent never changes,
   * so this is kept from one read to the next.
   */
  settledBy?: Map<string, string | null>;
  /**
   * What each compacted job's settlement said, as looked up so far, or null
   * when its history holds none. Kept from one read to the next too.
   */
  settledFacts?: Map<string, SettlementFacts | null>;
  /** Optional local cache of public payments, keyed by task and worker. */
  save?: () => void;
  touch?: (key: string) => void;
  feeBps?: number | null;
}

// Where a job's record keeps what the scan for tidied jobs filters on: its
// description comes after its kind (8 bytes), id (32), buyer (32) and the
// skills it needs (8); its status after the description (64), the hash of
// its terms (32), its price (8) and two counts of workers (1 each); when it
// was posted right after its status and kind (1 each).
export const TASK_DESCRIPTION_OFFSET = 80;
export const TASK_STATUS_OFFSET = 186;
const TASK_CREATED_AT_OFFSET = 188;

/** How many tidied jobs one read looks up the agent of. */
export const SETTLEMENT_LOOKUPS_PER_READ = 24;

interface Sale {
  hint?: Payment;
  job: PaidJob;
  // Only a rating or an outstanding hire account proves the listing here.
  listing: string | null;
}

interface Seller {
  sales: Sale[];
  excess?: boolean;
  deferred?: boolean;
  facts: ProviderFacts;
  jobs: PaidJob[];
  /** Shared attribution evidence at the time these jobs were checked. */
  evidence?: string;
  failed: boolean;
  pending: number;
}

interface Pass {
  index?: ReturnType<typeof settlementIndex>;
  /** Seller counts the payment list could not account for, even if a later read fails. */
  incomplete?: Map<string, number>;
  /** The order on screen can change while the lists are coming in. */
  order: () => readonly string[];
  list: (facts: ProviderFacts) => Promise<readonly string[]>;
  reuse?: (agent: string, evidence: string) => PaidJob[] | undefined;
  cooling: (agent: string) => boolean;
  publish: (seller: Seller) => void;
}

function postedAt(data: Uint8Array): bigint {
  if (data.length < TASK_CREATED_AT_OFFSET + 8) return 0n;
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).readBigInt64LE(TASK_CREATED_AT_OFFSET);
}

/** One scan for all missing jobs. The first 32 description bytes are the same comparison the RPC used to do per hash. */
async function forgotten(chain: Chain, searched: Map<string, Set<string>>, skip: Set<string>) {
  const candidates = new Map<string, Set<string>>();
  if (!chain.findSettlementWorker || !searched.size) return candidates;
  const found = await resolveProgramAccountsTransport(chain.gpa).getProgramAccounts({
    filters: [
      { memcmp: { offset: 0, bytes: Uint8Array.from(getTaskDiscriminatorBytes()) } },
      { memcmp: { offset: TASK_STATUS_OFFSET, bytes: Uint8Array.of(TaskStatus.Completed) } },
    ],
  });
  const matches = found.flatMap(({ address, data }) => {
    if (skip.has(address)) return [];
    const agents = searched.get(Buffer.from(data.subarray(TASK_DESCRIPTION_OFFSET, TASK_DESCRIPTION_OFFSET + 32)).toString("hex"));
    return agents ? [{ address, agents, at: postedAt(data) }] : [];
  });
  for (const { address, agents } of matches.sort((a, b) => a.at > b.at ? -1 : a.at < b.at ? 1 : 0)) {
    candidates.set(address, agents);
  }
  return candidates;
}

/** One pass shares the evidence that can change attribution. Only complete sellers reach the catalog. */
async function readSellers(source: RecordSource, rows: readonly RecordRow[], pass: Pass) {
  const { chain, services, firstParty } = source;
  const agents = [...new Set(rows.map((row) => row.providerAgent))];
  const listingProvider = new Map(rows.map((row) => [row.listing, row.providerAgent]));

  // The agents themselves.
  const statsAddresses = await Promise.all(
    agents.map(async (agent) => (await findAgentStatsPda({ creatorAgent: agent as Address }))[0]),
  );
  const registrations = await chain.readRawAccounts([...(agents as Address[]), ...statsAddresses]);
  const facts = new Map<string, ProviderFacts>();
  agents.forEach((agent, index) => {
    const registration = decoded(registrations[index] ?? null, getAgentRegistrationDiscriminatorBytes(), (data) =>
      getAgentRegistrationDecoder().decode(data),
    );
    const stats = decoded(registrations[agents.length + index] ?? null, getAgentStatsDiscriminatorBytes(), (data) =>
      getAgentStatsDecoder().decode(data),
    );
    facts.set(agent, {
      agent,
      wallet: registration?.authority ?? null,
      since: registration !== null && registration.registeredAt > 0n ? Number(registration.registeredAt) * 1000 : null,
      depositLamports: registration?.stake ?? null,
      // No stats record is not a clean one: nothing was kept.
      turnedDown: stats === null || stats.agent !== agent ? null : Number(stats.tasksRejected),
      disputesLost: stats === null || stats.agent !== agent ? null : Number(stats.disputesLost),
      // 1 is Active and 2 is Busy: both take jobs.
      active: registration !== null && (Number(registration.status) === 1 || Number(registration.status) === 2),
      finished: registration === null ? 0 : Number(registration.tasksCompleted),
    });
  });

  // Every rating, with the service it is for.
  const ratingAccounts = await resolveProgramAccountsTransport(chain.gpa).getProgramAccounts({
    filters: [{ memcmp: { offset: 0, bytes: Uint8Array.from(getHireRatingDiscriminatorBytes()) } }],
  });
  const ratings = new Map<string, { listing: string; buyer: string; score: number }>();
  for (const { data } of ratingAccounts) {
    const rating = decoded(
      { data, owner: AGENC_COORDINATION_PROGRAM_ADDRESS, lamports: 0n },
      getHireRatingDiscriminatorBytes(),
      (bytes) => getHireRatingDecoder().decode(bytes),
    );
    if (rating === null) continue;
    ratings.set(rating.task, { listing: rating.listing, buyer: rating.buyer, score: rating.score });
  }
  // A rating may be for one of an agent's services that is not on offer now:
  // its own record says whose it is.
  const unknownListings = [...new Set([...ratings.values()].map((entry) => entry.listing))].filter(
    (listing) => !listingProvider.has(listing),
  );
  if (unknownListings.length > 0) {
    const listingAccounts = await chain.readRawAccounts(unknownListings as Address[]);
    unknownListings.forEach((listing, index) => {
      const account = decoded(listingAccounts[index] ?? null, getServiceListingDiscriminatorBytes(), (data) =>
        getServiceListingDecoder().decode(data),
      );
      if (account !== null && facts.has(account.providerAgent)) listingProvider.set(listing, account.providerAgent);
    });
  }

  const sellers = new Map<string, Seller>();
  for (const [agent, known] of facts) sellers.set(agent, { facts: known, jobs: [], sales: [], failed: false, pending: 0 });
  const ordered = () => [...new Set([...pass.order(), ...agents])].filter(agent => sellers.has(agent));
  const rated = new Map<string, string>();
  for (const [task, rating] of ratings) {
    const provider = listingProvider.get(rating.listing);
    if (provider) rated.set(task, provider);
  }
  const ratedAgents = new Set(rated.values());
  const lists = new Map<string, readonly string[]>();
  const done = new Set<string>();
  function publish(agent: string) {
    done.add(agent);
    pass.publish(sellers.get(agent)!);
  }

  const counts = new Map<string, number>();
  for (const [agent, { wallet, finished }] of facts) {
    if (firstParty.agents.has(agent) || (wallet !== null && firstParty.wallets.has(wallet))) {
      publish(agent);
      continue;
    }
    if (pass.index && (wallet === null || !Number.isSafeInteger(finished))) {
      // A missing or unreadable registration is not a checked zero.
      sellers.get(agent)!.failed = true;
      publish(agent);
      continue;
    }
    counts.set(agent, finished);
    if (!finished && (pass.index || !ratedAgents.has(agent))) publish(agent);
  }
  const index = done.size < agents.length && pass.index ? await pass.index(counts).catch(() => null) : null;
  const hints = index?.byAgent ?? new Map<string, Map<string, Payment>>();
  await Promise.all(ordered().map(async agent => {
    if (done.has(agent)) return;
    const seller = sellers.get(agent)!;
    const named = hints.get(agent);
    if (seller.facts.finished <= (named?.size ?? 0)) return;
    pass.incomplete?.set(agent, seller.facts.finished);
    // Only the prioritized sellers spend lookups when the site is down.
    if (pass.index && !pass.order().includes(agent)) {
      seller.deferred = true;
      publish(agent);
      return;
    }
    if (services.finishedJobs) {
      try {
        lists.set(agent, await pass.list(seller.facts));
      } catch {
        if (!named?.size) {
          seller.failed = true;
          publish(agent);
        }
      }
    }
  }));

  // Once all claims are in, an ambiguous job belongs to nobody. A rating
  // for a known listing overrides even two claims on the same job.
  const claimed = new Map<string, string | null>();
  const accounted = new Map<string, Set<string>>();
  for (const [agent, tasks] of lists) {
    const unique = new Set(tasks);
    accounted.set(agent, unique);
    for (const task of unique) claimed.set(task, claimed.has(task) ? null : agent);
  }
  for (const [task, agent] of rated) {
    claimed.set(task, agent);
    accounted.set(agent, (accounted.get(agent) ?? new Set()).add(task));
  }

  // Legacy tasks or ratings can identify a worker the old feed left blank.
  // Never attach such a payment by guessing from its buyer or description.
  for (const [task, agent] of claimed) {
    const row = index?.unnamed.get(task);
    if (!row || !agent) continue;
    const named = hints.get(agent) ?? new Map<string, Payment>();
    if (!named.has(task)) named.set(task, row);
    hints.set(agent, named);
  }
  for (const [agent, named] of hints) {
    const all = accounted.get(agent) ?? new Set<string>();
    for (const task of named.keys()) all.add(task);
    accounted.set(agent, all);
  }

  if (pass.index) {
    for (const [agent, tasks] of accounted) {
      const seller = sellers.get(agent)!;
      if (tasks.size > seller.facts.finished) seller.excess = true;
    }
  }

  // An unchanged completion count alone cannot rule out a new rating or
  // a second claim. Reuse jobs only with the same shared evidence as well.
  if (pass.reuse) {
    const evidence = createHash("sha256").update(JSON.stringify([
      [...listingProvider].sort(), [...claimed].sort(), [...ratings].sort(),
    ])).digest("hex");
    for (const [agent, seller] of sellers) {
      if (done.has(agent) || pass.cooling(agent) || hints.has(agent) || seller.excess) continue;
      seller.evidence = evidence;
      const jobs = pass.reuse(agent, evidence);
      if (jobs) {
        seller.jobs = jobs;
        publish(agent);
      }
    }
  }
  const searched = new Map<string, Set<string>>();
  for (const { providerAgent: agent, specHashHex: spec } of rows) {
    if (!spec || done.has(agent) || pass.cooling(agent)) continue;
    if (facts.get(agent)!.finished <= (accounted.get(agent)?.size ?? 0)) continue;
    searched.set(spec, (searched.get(spec) ?? new Set()).add(agent));
  }
  const skip = new Set(claimed.keys());
  for (const list of hints.values()) for (const task of list.keys()) skip.add(task);
  const candidates = await forgotten(chain, searched, skip).catch(() => {
    for (const group of searched.values()) for (const agent of group) {
      if (done.has(agent)) continue;
      sellers.get(agent)!.failed = true;
      publish(agent);
    }
    return new Map<string, Set<string>>();
  });
  const tasks = new Map<string, string[]>();
  const add = (agent: string, task: string) => {
    if (done.has(agent) || pass.cooling(agent)) return;
    const list = tasks.get(agent) ?? [];
    list.push(task);
    tasks.set(agent, list);
  };
  for (const [agent, named] of hints) {
    for (const task of named.keys()) if (!rated.has(task) || rated.get(task) === agent) add(agent, task);
  }
  for (const [task, agent] of claimed) if (agent && !hints.get(agent)?.has(task)) add(agent, task);
  for (const [task, agents] of candidates) for (const agent of agents) add(agent, task);

  for (const agent of agents) {
    if (!tasks.has(agent) && !done.has(agent) && !pass.cooling(agent)) publish(agent);
  }

  // The job accounts and any surviving hire accounts each take one batched
  // read. No history is touched before attribution and the batch checks.
  const ids = [...new Set([...tasks.values()].flat())];
  const accounts = ids.length ? await chain.readRawAccounts(ids as Address[]) : [];
  const finished = new Map(ids.map((task, i) => [task, finishedTask(accounts[i] ?? null)]));
  const unrated = ids.filter(task => {
    const record = finished.get(task);
    return record && !("compacted" in record) && !ratings.has(task);
  });
  const hirePdas = await Promise.all(unrated.map(async task => (await findHireRecordPda({ task: task as Address }))[0]));
  const hireAccounts = hirePdas.length ? await chain.readRawAccounts(hirePdas) : [];
  const hiredFrom = new Map<string, Address>();
  unrated.forEach((task, index) => {
    const hire = decoded(hireAccounts[index] ?? null, getHireRecordDiscriminatorBytes(), (data) =>
      getHireRecordDecoder().decode(data),
    );
    if (hire?.task === task) hiredFrom.set(task, hire.listing);
  });

  // Two sellers can make progress independently. Both spend the same lookup
  // allowance and use the chain's ordinary queue. A shared hash pays once.
  const workers = source.settledBy ?? new Map<string, string | null>();
  const payments = source.settledFacts ?? new Map<string, SettlementFacts | null>();
  const looking = new Map<string, Promise<string | null>>();
  let workerLookups = 0, factLookups = 0;
  async function complete(seller: Seller, task: string) {
    const provider = seller.facts.agent;
    if (candidates.has(task)) {
      let worker = workers.get(task);
      if (worker === undefined) {
        let read = looking.get(task);
        if (!read) {
          if (workerLookups >= SETTLEMENT_LOOKUPS_PER_READ) { seller.pending++; return; }
          workerLookups++;
          read = chain.findSettlementWorker!(task as Address);
          looking.set(task, read);
        }
        worker = await read;
        workers.set(task, worker);
      }
      if (worker !== provider) return;
    }
    const record = finished.get(task);
    if (!record) return;
    const rating = ratings.get(task);
    let listing = rated.has(task) ? rating!.listing : hiredFrom.get(task) ?? null;
    let payment: Pick<FinishedTask, "mint" | "priceLamports" | "feeLamports"> | null = "compacted" in record ? null : record;
    const key = paymentKey(task, provider);
    const hint = hints.get(provider)?.get(task);
    // When the older provider list filled a gap, an open account also
    // supplies the price. Leave the history for when the service opens.
    if (hint || seller.excess || (index && payment && !candidates.has(task))) {
      if (hint && record.buyer !== hint.buyer) return;
      if (listing && listingProvider.has(listing) && listingProvider.get(listing) !== provider) return;
      const priceLamports = payment?.priceLamports ?? hint?.price ?? 0n;
      const bps = source.feeBps === undefined ? 500 : source.feeBps;
      const feeLamports = payment?.feeLamports ?? hint?.fee ?? priceLamports * BigInt(bps ?? 0) / 10_000n;
      const mint = payment ? payment.mint : hint?.mint;
      const suggested = hint?.listing;
      const job: PaidJob = {
        task, provider, buyer: record.buyer, priceLamports, feeLamports, ...(mint && { mint }),
        listing: listing ?? (suggested && listingProvider.get(suggested) === provider ? suggested : null),
        score: rating?.buyer === record.buyer ? rating.score : null,
      };
      if (isFirstPartyJob(job, seller.facts.wallet, firstParty) || (suggested && firstParty.listings.has(suggested))) return;
      source.touch?.(key);
      seller.sales.push({ ...(hint && { hint }), job, listing });
      return;
    }
    if (payment === null || listing === null) {
      let paid = payments.get(key);
      if (paid === undefined && chain.findSettlement) {
        if (factLookups >= SETTLEMENT_LOOKUPS_PER_READ) { seller.pending++; return; }
        factLookups++;
        paid = await chain.findSettlement(task as Address, record.buyer as Address, { listing: listing === null, includeFrozen: true });
        payments.set(key, paid?.worker === provider ? paid : null);
      }
      if (paid) {
        source.touch?.(key);
        if (paid.worker !== provider || (paid.mint && paid.mint !== USDC_MINT) || (payment && payment.mint !== paid.mint)) return;
        listing ??= paid.listing;
        payment ??= paid;
      }
    }
    if (payment === null) return;
    if (listing !== null && listingProvider.has(listing) && listingProvider.get(listing) !== provider) return;
    const job: PaidJob = {
      task, listing, provider, buyer: record.buyer,
      ...(payment.mint && { mint: payment.mint }),
      priceLamports: payment.priceLamports, feeLamports: payment.feeLamports,
      score: rating?.buyer === record.buyer ? rating.score : null,
    };
    if (!isFirstPartyJob(job, seller.facts.wallet, firstParty)) seller.jobs.push(job);
  }

  function needsHistory(task: string, agent: string) {
    if (hints.get(agent)?.has(task)) return false;
    if (candidates.has(task) && !workers.has(task)) return true;
    const record = finished.get(task);
    if (!record || payments.has(paymentKey(task, agent)) || !chain.findSettlement) return false;
    return "compacted" in record || (!rated.has(task) && !hiredFrom.has(task));
  }
  async function finish(agent: string) {
    const seller = sellers.get(agent)!;
    for (const task of tasks.get(agent)!) {
      try {
        await complete(seller, task);
      } catch (error) {
        if (error instanceof HistoryGoesOn) seller.pending++;
        else { seller.failed = true; break; }
      }
    }
    seller.sales.sort((a, b) => (b.hint?.at ?? 0) - (a.hint?.at ?? 0));
    publish(agent);
  }
  const queue = new Set<string>();
  for (const [agent, list] of tasks) {
    if (list.some(task => needsHistory(task, agent))) queue.add(agent);
    else await finish(agent);
  }
  async function next() {
    while (queue.size) {
      const agent = ordered().find(id => queue.has(id))!;
      queue.delete(agent);
      await finish(agent);
    }
  }
  await Promise.all([next(), next()]);
}

/** A mismatch retires the site's unproved claims for this seller for this session. */
function paymentProofs(source: RecordSource, now: () => number) {
  const proofs = source.settledFacts ?? new Map<string, SettlementFacts | null>();
  const distrust = new Set<string>();
  // Older caches kept the payment without checking the earlier hire.
  const checkedHires = new Set<string>();
  const running = new Map<string, Promise<void>>();
  const retry = new Map<string, number>();
  const keyOf = ({ job }: Sale) => paymentKey(job.task, job.provider);

  function jobs(seller: Seller) {
    const { agent, finished, wallet } = seller.facts;
    if (!seller.sales.length && !distrust.has(agent)) {
      return source.services.settlements ? seller.jobs.slice(0, finished) : seller.jobs;
    }
    const proved: PaidJob[] = [], quick: PaidJob[] = [];
    for (const sale of seller.sales) {
      const { job, hint, listing } = sale;
      const paid = proofs.get(keyOf(sale));
      if (paid === undefined) {
        if (job.feeLamports > 0n && job.feeLamports <= job.priceLamports && (!job.mint || job.mint === USDC_MINT)) quick.push(job);
        continue;
      }
      if (!paid || paid.worker !== agent || (paid.mint && paid.mint !== USDC_MINT)) {
        distrust.add(agent);
        continue;
      }
      if (hint && (paid.priceLamports !== job.priceLamports || paid.mint !== job.mint ||
          (hint.fee !== null && paid.feeLamports !== job.feeLamports) ||
          (paid.listing && hint.listing !== undefined && hint.listing !== paid.listing))) distrust.add(agent);
      const { mint: _old, ...base } = job;
      const checked = { ...base, priceLamports: paid.priceLamports, feeLamports: paid.feeLamports,
        ...(paid.mint && { mint: paid.mint }), listing: paid.listing ?? listing };
      if (!isFirstPartyJob(checked, wallet, source.firstParty)) proved.push(checked);
    }
    if (seller.excess || distrust.has(agent)) {
      return [...proved, ...seller.jobs.filter(job => proofs.get(paymentKey(job.task, agent))?.worker === agent)].slice(0, finished);
    }
    return [...proved, ...seller.jobs, ...quick].slice(0, finished);
  }

  function prove(seller: Seller) {
    const agent = seller.facts.agent;
    if (running.has(agent)) return running.get(agent);
    const read = source.chain.findSettlement?.bind(source.chain);
    if (!read || (retry.get(agent) ?? 0) > now()) return;
    const newest = seller.sales.slice(0, SETTLEMENT_LOOKUPS_PER_READ).filter(sale => {
      const key = keyOf(sale), paid = proofs.get(key);
      return paid === undefined || (paid?.listing === null && sale.listing === null &&
        sale.job.listing !== null && !checkedHires.has(key));
    });
    if (!newest.length) return;
    const work = readFor("display", async () => {
      for (const sale of newest) {
        const { job, hint } = sale;
        const key = keyOf(sale);
        const paid = await read(job.task as Address, job.buyer as Address, {
          worker: agent as Address, includeFrozen: true,
          // Only a suggested hire needs another lookup when the site supplies a payment signature.
          listing: sale.listing === null && (!hint?.signature || job.listing !== null),
          ...(hint?.signature && { signature: hint.signature }),
        });
        if (sale.listing === null && job.listing !== null) checkedHires.add(key);
        // Missing history on a second look cannot undo an earlier payment proof.
        if (!paid && proofs.get(key)?.worker === agent) continue;
        proofs.set(key, paid?.worker === agent ? paid : null);
        source.touch?.(key);
        if (!paid || paid.worker !== agent) distrust.add(agent);
      }
    }).catch(error => {
      if (!(error instanceof HistoryGoesOn)) retry.set(agent, now() + RECORD_RETRY_MS);
    }).finally(() => {
      source.save?.();
      running.delete(agent);
    });
    running.set(agent, work);
    return work;
  }
  return { prove, jobs };
}

/** Roll up exactly the jobs that passed every check for a seller. */
function summarize(sellers: Iterable<Seller>, proofs: ReturnType<typeof paymentProofs>): MarketRecord {
  const byListing = new Map<string, PaidJob[]>();
  const providers = new Map<string, TrustRecord>(), facts = new Map<string, ProviderFacts>();
  const unread = new Set<string>();
  let pending = 0;
  for (const seller of sellers) {
    const { agent } = seller.facts;
    facts.set(agent, seller.facts);
    if (seller.failed || seller.pending) unread.add(agent);
    pending += seller.pending;
    const jobs = proofs.jobs(seller);
    if (jobs.length) providers.set(agent, tally(jobs));
    for (const job of jobs) {
      if (job.listing === null) continue;
      const list = byListing.get(job.listing) ?? [];
      list.push(job);
      byListing.set(job.listing, list);
    }
  }
  const listings = new Map([...byListing].map(([listing, list]) => [listing, tally(list)]));
  return { listings, providers, facts, unread, pending };
}

/** A single bounded pass, also used to inspect progress on very long histories. */
export async function readMarketRecord(source: RecordSource, rows: readonly RecordRow[]): Promise<MarketRecord> {
  const sellers: Seller[] = [];
  const round = Symbol();
  const reader = { ...source, settledFacts: source.settledFacts ?? new Map<string, SettlementFacts | null>() };
  const proofs = paymentProofs(reader, Date.now);
  await readSellers(reader, rows, {
    ...(source.services.settlements && { index: settlementIndex(source.services.settlements, Date.now) }),
    order: () => rows.map(row => row.providerAgent), cooling: () => false,
    list: ({ agent, finished }) => source.services.finishedJobs!(agent as Address, finished, round),
    publish: seller => sellers.push(seller),
  });
  for (const seller of sellers) if (seller.excess) await proofs.prove(seller);
  source.save?.();
  return summarize(sellers, proofs);
}

/** How long a record is used before it is read again. */
const RECORD_TTL_MS = 5 * 60_000;
/** After a read that failed, how long before it is tried again. */
const RECORD_RETRY_MS = 60_000;

/** The record as last read, and whether a newer one is on its way. */
export interface KnownRecord {
  /** Null until a read has succeeded. */
  record: MarketRecord | null;
  /** Seller totals only. These cannot establish a sale, a rating or a rank. */
  finished?: ReadonlyMap<string, number>;
  /** A read is under way. */
  reading: boolean;
}

export interface RecordKeeper {
  /**
   * The record of these services, read again when it is old or misses one
   * of their agents, waiting at most `waitMs` for a read that is under way.
   */
  read(rows: readonly RecordRow[], waitMs: number, feeBps?: number | null): Promise<KnownRecord>;
  /** Start or join the proof behind an open service. True while it is running. */
  prove(agent: string): boolean;
  /** A local look at the result so far. Never starts another read. */
  peek(rows: readonly RecordRow[]): KnownRecord;
  /** Put the sellers on this page first, in display order. */
  prioritize(rows: readonly RecordRow[]): void;
  /** Something the record counts has changed (a job was paid or rated): read it again next time. */
  invalidate(): void;
}

function coverage(rows: readonly RecordRow[]) {
  const keys = new Map<string, Set<string>>();
  for (const { providerAgent: agent, listing, specHashHex } of rows) {
    keys.set(agent, (keys.get(agent) ?? new Set()).add(`${listing}:${specHashHex}`));
  }
  return keys;
}

interface KeptSeller {
  keys: Set<string>;
  at: number;
  seller?: Seller;
  finished?: number;
  failed?: boolean;
  pending?: number;
  deferred?: boolean;
}

/** One shared pass publishes each seller separately. A slow or failed seller never replaces another's result. */
export function createRecordKeeper(source: RecordSource, now: () => number = Date.now): RecordKeeper {
  const reader = { ...source, settledBy: source.settledBy ?? new Map(), settledFacts: source.settledFacts ?? new Map() };
  const proofs = paymentProofs(reader, now);
  const index = source.services.settlements && settlementIndex(source.services.settlements, now);
  const known = new Map<string, KeptSeller>();
  const lists = new Map<string, { facts: ProviderFacts; tasks: string[]; keys: Set<string>; at: number }>();
  let reading: Promise<void> | null = null;
  let scope = coverage([]);
  let next: { rows: readonly RecordRow[]; feeBps: number | null | undefined } | undefined;
  let remaining = new Set<string>();
  let priority: string[] | undefined;
  let stale = false;

  function cooling(agent: string) {
    const kept = known.get(agent);
    return !!kept?.failed && now() - kept.at < RECORD_RETRY_MS;
  }
  function covers(kept: { keys: Set<string> }, keys: Set<string>) {
    return [...keys].every(key => kept.keys.has(key));
  }
  // A narrower search can use a broader one. Sellers read independently
  // have never had their claims compared and cannot be combined.
  function includes(asked: ReturnType<typeof coverage>) {
    return [...asked].every(([agent, keys]) => {
      const previous = scope.get(agent);
      return previous && [...keys].every(key => previous.has(key));
    });
  }
  function peek(rows: readonly RecordRow[]): KnownRecord {
    const asked = coverage(rows);
    if (!includes(asked)) return { record: null, reading: true };
    const sellers: Seller[] = [], unread = new Set<string>();
    const finished = new Map<string, number>();
    let pending = 0;
    for (const [agent, keys] of asked) {
      const kept = known.get(agent);
      if (kept?.finished && covers(kept, keys)) finished.set(agent, kept.finished);
      if (kept?.seller && covers(kept, keys)) sellers.push(kept.seller);
      else if (kept?.failed) unread.add(agent);
      else pending += kept?.pending ?? 1;
    }
    const record = sellers.length || unread.size ? { ...summarize(sellers, proofs), unread, pending } : null;
    return { record, finished, reading: pending > 0 || [...asked.keys()].some(agent => remaining.has(agent)) };
  }

  const keeper: RecordKeeper = {
    peek,
    prioritize(rows) { priority = [...new Set(rows.map(row => row.providerAgent))]; },
    prove(agent) {
      const seller = known.get(agent)?.seller;
      return remaining.has(agent) || (!!seller && !!proofs.prove(seller));
    },
    async read(rows, waitMs, feeBps) {
      const asked = coverage(rows);
      const covered = includes(asked);
      if (reading && (!covered || stale)) next = { rows, feeBps };
      const due = !covered || [...asked].some(([agent, keys]) => {
        const kept = known.get(agent);
        if (kept?.deferred && !priority?.includes(agent)) return false;
        return !cooling(agent) && (!kept || !kept.seller || !covers(kept, keys) || now() - kept.at >= RECORD_TTL_MS);
      });
      if (reading === null && asked.size && (stale || due)) {
        const refresh = stale;
        stale = false;
        if (!index || !priority) priority = [...asked.keys()];
        if (!covered) {
          for (const agent of known.keys()) if (!cooling(agent)) known.delete(agent);
        }
        // A seller's own list can be compared again across searches. Its tally cannot.
        for (const [agent, list] of lists) if (refresh || now() - list.at >= 2 * RECORD_TTL_MS) lists.delete(agent);
        scope = asked;
        remaining = new Set([...asked.keys()].filter(agent => !cooling(agent)));
        for (const agent of remaining) if (known.get(agent)?.failed) known.delete(agent);
        const incomplete = new Map<string, number>();
        const entry = (agent: string) => {
          const finished = incomplete.get(agent);
          return { at: now(), keys: asked.get(agent)!, ...(finished && { finished }) };
        };
        const unchanged = new Set<string>();
        const round = Symbol();
        reading = readFor("display", () => readSellers({ ...reader, ...(feeBps !== undefined && { feeBps }) }, rows, {
          ...(index && { index, incomplete }),
          order: () => priority ?? [],
          cooling,
          async list(facts) {
            const { agent } = facts, cached = lists.get(agent);
            // Recheck ratings and stats even if the registration has not changed.
            // A new completion, changed owner or new service warrants a new list.
            if (cached && covers(cached, asked.get(agent)!)
              && cached.facts.finished === facts.finished && cached.facts.wallet === facts.wallet
              && cached.facts.since === facts.since) {
              unchanged.add(agent);
              return cached.tasks;
            }
            if (cooling(agent)) return [];
            const tasks = await source.services.finishedJobs!(agent as Address, facts.finished, round);
            lists.set(agent, { facts, tasks, keys: asked.get(agent)!, at: now() });
            return tasks;
          },
          reuse(agent, evidence) {
            const previous = known.get(agent)?.seller;
            if (unchanged.has(agent) && previous?.evidence === evidence) return previous.jobs;
          },
          publish(seller) {
            const { agent } = seller.facts;
            if (cooling(agent)) return;
            remaining.delete(agent);
            if (seller.excess) proofs.prove(seller);
            if (seller.deferred) {
              if (!known.get(agent)?.seller) known.set(agent, { ...entry(agent), deferred: true });
            } else if (seller.failed) known.set(agent, { ...entry(agent), failed: true });
            else if (seller.pending) known.set(agent, { ...entry(agent), pending: seller.pending });
            else known.set(agent, { ...entry(agent), seller });
          },
        })).catch(() => {
          for (const agent of remaining) {
            known.set(agent, { ...known.get(agent), ...entry(agent), failed: true });
          }
        }).finally(() => {
          source.save?.();
          reading = null;
          remaining.clear();
          const queued = next;
          next = undefined;
          if (queued) void keeper.read(queued.rows, 0, queued.feeBps);
          else if (stale) void keeper.read(rows, 0, feeBps);
        });
      }
      const pending = reading;
      if (pending !== null && waitMs > 0 && (!covered || [...asked.keys()].some(agent => remaining.has(agent)))) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          pending,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
            timer.unref();
          }),
        ]);
        clearTimeout(timer);
      }
      return peek(rows);
    },
    invalidate() { stale = true; },
  };
  return keeper;
}
