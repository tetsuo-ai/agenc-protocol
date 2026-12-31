// Reading the record a buyer sees, against a chain made of hand-built
// accounts: the marketplace's list of finished jobs is believed only about
// who did a job, and the job's own record decides whether it counts.
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicCatalog } from "../src/public-discovery.js";
import { RPC_UNITS, RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { createHostedServices, type CatalogRow, type MarketServices } from "../src/services.js";
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  findAgentStatsPda,
  getAgentRegistrationEncoder,
  getAgentStatsEncoder,
  getHireRatingEncoder,
  getServiceListingEncoder,
  getTaskEncoder,
  getTaskMarkerEncoder,
  TaskStatus,
  type GpaFilter,
} from "@tetsuo-ai/marketplace-sdk";
import type { Chain, RawAccount } from "../src/chain.js";
import {
  createRecordKeeper,
  readMarketRecord,
  SETTLEMENT_LOOKUPS_PER_READ,
  TASK_DESCRIPTION_OFFSET,
  TASK_STATUS_OFFSET,
  type RecordRow,
  type RecordSource,
} from "../src/records.js";
import { HistoryGoesOn, type SettlementFacts } from "../src/settlement.js";
import { NO_FIRST_PARTY, type FirstParty } from "../src/trust.js";
import { USDC } from "../src/token.js";
import { describeService } from "../src/client/discovery-tool.js";
import { serviceView } from "../src/service-discovery.js";

const PROGRAM = AGENC_COORDINATION_PROGRAM_ADDRESS;
const at = (seed: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const SYSTEM = "11111111111111111111111111111111" as Address;

const PROVIDER = at(1);
const OTHER_PROVIDER = at(2);
const OWNER = at(3);
const OTHER_OWNER = at(4);
const LISTING = at(5);
const RETIRED_LISTING = at(6);
const OTHER_LISTING = at(7);
const BUYER = at(8);
const SPEC = "ab".repeat(32);
const OTHER_SPEC = "cd".repeat(32);
const MINT = at(9);
const PRICE = 10_000_000n;

function bytes(hexText: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hexText, "hex"));
}

function taskData(input: {
  creator?: Address;
  status?: TaskStatus;
  reward?: bigint;
  bps?: number;
  mint?: Address | null;
  spec?: string;
}): Uint8Array {
  const description = new Uint8Array(64);
  description.set(bytes(input.spec ?? SPEC), 0);
  return Uint8Array.from(
    getTaskEncoder().encode({
      taskId: new Uint8Array(32),
      creator: input.creator ?? BUYER,
      requiredCapabilities: 1n,
      description,
      constraintHash: new Uint8Array(32),
      rewardAmount: input.reward ?? PRICE,
      maxWorkers: 1,
      currentWorkers: 0,
      status: input.status ?? TaskStatus.Completed,
      taskType: 0,
      createdAt: 0n,
      deadline: 0n,
      completedAt: 1n,
      escrow: SYSTEM,
      result: new Uint8Array(64),
      completions: 1,
      requiredCompletions: 1,
      bump: 0,
      protocolFeeBps: input.bps ?? 500,
      dependsOn: null,
      dependencyType: 0,
      minReputation: 0,
      rewardMint: input.mint ?? null,
      operator: SYSTEM,
      operatorFeeBps: 0,
      reserved: new Uint8Array(16),
      referrer: SYSTEM,
      referrerFeeBps: 0,
    }),
  );
}

function agentData(owner: Address, options: { finished?: number; since?: number; stake?: bigint } = {}): Uint8Array {
  return Uint8Array.from(
    getAgentRegistrationEncoder().encode({
      agentId: new Uint8Array(32).fill(1),
      authority: owner,
      capabilities: 1n,
      status: 1,
      endpoint: "",
      metadataUri: "",
      registeredAt: BigInt(options.since ?? 1_780_000_000),
      lastActive: 0n,
      tasksCompleted: BigInt(options.finished ?? 3),
      totalEarned: 0n,
      reputation: 3000,
      activeTasks: 0,
      stake: options.stake ?? 10_000_000n,
      bump: 0,
      lastTaskCreated: 0n,
      lastDisputeInitiated: 0n,
      taskCount24h: 0,
      disputeCount24h: 0,
      rateLimitWindowStart: 0n,
      activeDisputeVotes: 0,
      lastVoteTimestamp: 0n,
      lastStateUpdate: 0n,
      disputesAsDefendant: 0,
      reserved: new Uint8Array(4),
    }),
  );
}

function statsData(agent: Address, turnedDown: number, disputesLost: number): Uint8Array {
  return Uint8Array.from(
    getAgentStatsEncoder().encode({
      agent,
      tasksRejected: BigInt(turnedDown),
      disputesWon: 0n,
      disputesLost: BigInt(disputesLost),
      claimsExpired: 0n,
      totalCancelled: 0n,
      lastUpdated: 0n,
      bump: 0,
      reserved: new Uint8Array(32),
    }),
  );
}

function ratingData(task: Address, listing: Address, score: number, buyer: Address = BUYER): Uint8Array {
  return Uint8Array.from(
    getHireRatingEncoder().encode({
      task,
      listing,
      buyer,
      score,
      reviewHash: null,
      reviewUri: "",
      ratedAt: 0n,
      bump: 0,
      reserved: new Uint8Array(32),
    }),
  );
}

function listingData(provider: Address, owner: Address): Uint8Array {
  return Uint8Array.from(
    getServiceListingEncoder().encode({
      providerAgent: provider,
      authority: owner,
      listingId: new Uint8Array(32),
      name: new Uint8Array(32),
      category: new Uint8Array(32),
      tags: new Uint8Array(64),
      specHash: bytes(OTHER_SPEC),
      specUri: "",
      price: PRICE,
      priceMint: null,
      requiredCapabilities: 1n,
      defaultDeadlineSecs: 0n,
      operator: SYSTEM,
      operatorFeeBps: 0,
      state: 2,
      maxOpenJobs: 0,
      openJobs: 0,
      totalHires: 0n,
      totalRating: 0n,
      ratingCount: 0,
      version: 0n,
      createdAt: 0n,
      updatedAt: 0n,
      bump: 0,
      reserved: new Uint8Array(32),
    }),
  );
}

/**
 * A chain of hand-built accounts, the marketplace's list of who did which
 * job, and (when `settled` is given) the chain's history of who each
 * finished job paid.
 */
async function world(setup: {
  accounts: Array<[Address, Uint8Array, Address?]>;
  ratings?: Uint8Array[];
  finished?: Record<string, string[] | Error>;
  settled?: Record<string, Address | null | Error>;
  /** Historical hire events keyed by task, including those whose hire account has closed. */
  hires?: Array<[task: Address, listing: Address, provider?: Address]>;
}) {
  const accounts = new Map<string, RawAccount>(
    setup.accounts.map(([address, data, owner]) => [address, { data, owner: owner ?? PROGRAM, lamports: 1n }]),
  );
  const asked: string[] = [];
  const looked: string[] = [];
  const matches = (filter: GpaFilter, data: Uint8Array): boolean =>
    "dataSize" in filter
      ? data.length === filter.dataSize
      : filter.memcmp.bytes.every((byte, index) => data[filter.memcmp.offset + index] === byte);
  const settled = setup.settled;
  const hireEvents = new Map(setup.hires?.map(([task, listing, worker = PROVIDER]) => [task, {
    listing, worker, priceLamports: PRICE, feeLamports: PRICE / 20n,
  }]));
  const settledFacts = new Map<string, SettlementFacts | null>();
  const chain = {
    network: "mainnet",
    findSettlement: async (task: Address) => hireEvents.get(task) ?? null,
    readRawAccounts: async (list: readonly Address[]) => list.map((address) => accounts.get(address) ?? null),
    gpa: {
      getProgramAccounts: async ({ filters }: { filters: readonly GpaFilter[] }) =>
        [
          ...(setup.ratings ?? []).map((data, index) => ({ address: at(200 + index), data })),
          ...[...accounts]
            .filter(([, account]) => account.owner === PROGRAM)
            .map(([address, account]) => ({ address: address as Address, data: account.data })),
        ].filter(({ data }) => filters.every((filter) => matches(filter, data))),
    },
    ...(settled === undefined
      ? {}
      : {
          findSettlementWorker: async (task: Address) => {
            looked.push(task);
            const worker = settled[task];
            if (worker instanceof Error) throw worker;
            return worker ?? null;
          },
        }),
  } as unknown as Chain;
  const services = {
    finishedJobs: async (provider: Address) => {
      asked.push(provider);
      const list = setup.finished?.[provider] ?? [];
      if (list instanceof Error) throw list;
      return list;
    },
  };
  const source = (firstParty: FirstParty = NO_FIRST_PARTY): RecordSource => ({ chain, services, firstParty });
  return {
    accounts,
    asked,
    looked,
    source,
    read: (rows: RecordRow[], firstParty: FirstParty = NO_FIRST_PARTY, settledBy?: Map<string, string | null>) =>
      readMarketRecord({ ...source(firstParty), ...(settledBy === undefined ? {} : { settledBy, settledFacts }) }, rows),
  };
}

const ROW: RecordRow = { listing: LISTING, providerAgent: PROVIDER, specHashHex: SPEC };
const OTHER_ROW: RecordRow = { listing: OTHER_LISTING, providerAgent: OTHER_PROVIDER, specHashHex: OTHER_SPEC };

async function statsAddress(agent: Address): Promise<Address> {
  return (await findAgentStatsPda({ creatorAgent: agent }))[0];
}

describe("reading a service's record", () => {
  it("counts verified USDC purchases before and after compaction without mixing fees or prices", async () => {
    const [native, open, closed] = [at(20), at(21), at(22)];
    const marker = Uint8Array.from(getTaskMarkerEncoder().encode({ creator: BUYER, status: TaskStatus.Completed,
      flags: 0, closedAt: 1n, reserved: new Uint8Array(6) }));
    const { source } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [native, taskData({})],
      [open, taskData({ mint: USDC, reward: 1000001n })], [closed, marker]],
      finished: { [PROVIDER]: [native, open, closed] } });
    const input = source();
    input.chain.findSettlement = async task => ({ worker: PROVIDER, listing: LISTING,
      ...(task !== native && { mint: USDC }), priceLamports: task === native ? PRICE : 1000001n, feeLamports: 50000n });
    const record = await readMarketRecord(input, [ROW]);
    for (const row of [record.providers.get(PROVIDER), record.listings.get(LISTING)])
      expect(row).toMatchObject({ jobs: 3, buyers: 1, paidLamports: PRICE, feeLamports: PRICE / 20n,
        paidUsdcUnits: 2000002n, feeUsdcUnits: 100000n });
    const service = serviceView({ listing: LISTING, providerAgent: PROVIDER, specHashHex: SPEC, name: "Report", category: "writing", summary: "Short.", description: "Short.",
      tags: [], inputs: [], outputs: [], terms: [], details: "ready", priceLamports: PRICE, rating: null,
      ratingCount: 0, jobsDone: 0, deliverySecs: 3600 },
      { known: {record, reading: false}, byProvider: new Map(), rate: 100, feeBps: 500 }, false);
    const paid_jobs = "3 jobs, 0.01 SOL + 2.000002 USDC paid by 1 buyer";
    expect(describeService(service)).toMatchObject({ paid_jobs, provider: { paid_jobs } });
  });
  it("is not complete while the history of one of its jobs is still read in parts, and counts the job afterwards", async () => {
    const [listed, found] = [at(22), at(23)];
    const marker = Uint8Array.from(getTaskMarkerEncoder().encode({ creator: BUYER, status: TaskStatus.Completed,
      flags: 0, closedAt: 1n, reserved: new Uint8Array(6) }));
    const facts = { worker: PROVIDER, listing: LISTING, priceLamports: PRICE, feeLamports: PRICE / 20n };
    const { source } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [listed, marker], [found, taskData({})]],
      finished: { [PROVIDER]: [listed] }, settled: { [found]: PROVIDER } });
    const goesOn = { settlement: 2, worker: 1 };
    const input = { ...source(), settledBy: new Map(), settledFacts: new Map() };
    const worker = input.chain.findSettlementWorker!;
    input.chain.findSettlementWorker = async task => { if (goesOn.worker-- > 0) throw new HistoryGoesOn(); return worker(task); };
    input.chain.findSettlement = async () => { if (goesOn.settlement-- > 0) throw new HistoryGoesOn(); return facts; };
    const states = [];
    for (let i = 0; i < 4; i++) {
      const record = await readMarketRecord(input, [ROW]);
      states.push([record.unread.has(PROVIDER), record.pending > 0, record.providers.get(PROVIDER)?.jobs ?? 0]);
    }
    expect(states.at(-1)).toEqual([false, false, 2]);
    expect(states[0]).toEqual([true, true, 0]);
  });

  it("counts a job only when its own record says it was finished and paid in SOL", async () => {
    const [done, running, inToken, missing, foreign] = [at(20), at(21), at(22), at(23), at(24)];
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER)],
        [done, taskData({})],
        [running, taskData({ status: TaskStatus.InProgress })],
        [inToken, taskData({ mint: MINT })],
        // Not the marketplace's account, whatever its bytes say.
        [foreign, taskData({}), SYSTEM],
      ],
      finished: { [PROVIDER]: [done, running, inToken, missing, foreign] },
      hires: [[done, LISTING]],
    });
    const record = await read([ROW]);
    expect(record.listings.get(LISTING)).toMatchObject({ jobs: 1, paidLamports: PRICE, feeLamports: PRICE / 20n, buyers: 1 });
    expect(record.providers.get(PROVIDER)).toMatchObject({ jobs: 1 });
  });

  it("takes who paid and how much from the chain, never from the list", async () => {
    const [first, second] = [at(25), at(26)];
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER)],
        [first, taskData({ creator: at(30), reward: 4n * PRICE })],
        [second, taskData({ creator: at(31), bps: 250 })],
      ],
      finished: { [PROVIDER]: [first, second] },
      hires: [[first, LISTING], [second, LISTING]],
    });
    const record = (await read([ROW])).listings.get(LISTING)!;
    expect(record.buyers).toBe(2);
    expect(record.paidLamports).toBe(5n * PRICE);
    // Each job's fee at its own rate: 5% of the first, 2.5% of the second.
    expect(record.feeLamports).toBe((4n * PRICE) / 20n + PRICE / 40n);
  });

  it("credits only the job whose hire names the listing, even when both descriptions match", async () => {
    const [named, unknown] = [at(27), at(28)];
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER)],
        [named, taskData({ spec: SPEC })],
        [unknown, taskData({ spec: SPEC })],
      ],
      finished: { [PROVIDER]: [named, unknown] },
      hires: [[named, LISTING]],
    });
    const record = await read([ROW]);
    // Both are the agent's; only one can be told to be this service's.
    expect(record.listings.get(LISTING)).toMatchObject({ jobs: 1 });
    expect(record.providers.get(PROVIDER)).toMatchObject({ jobs: 2 });
  });

  it("believes a rating about whose job it was, and nobody about a job two agents claim", async () => {
    const [rated, contested] = [at(32), at(33)];
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER)],
        [OTHER_PROVIDER, agentData(OTHER_OWNER)],
        [rated, taskData({})],
        [contested, taskData({ spec: OTHER_SPEC })],
      ],
      ratings: [ratingData(rated, LISTING, 4)],
      // The list says the other agent did both.
      finished: { [PROVIDER]: [contested], [OTHER_PROVIDER]: [rated, contested] },
    });
    const record = await read([ROW, OTHER_ROW]);
    expect(record.listings.get(LISTING)).toMatchObject({ jobs: 1, ratings: 1, rating: 4 });
    expect(record.providers.has(OTHER_PROVIDER)).toBe(false);
    expect(record.listings.has(OTHER_LISTING)).toBe(false);
  });

  it("counts a rating on an agent's service that is no longer on offer for that agent", async () => {
    const task = at(34);
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER, { finished: 0 })],
        [RETIRED_LISTING, listingData(PROVIDER, OWNER)],
        [task, taskData({})],
      ],
      ratings: [ratingData(task, RETIRED_LISTING, 5)],
    });
    const record = await read([ROW]);
    expect(record.providers.get(PROVIDER)).toMatchObject({ jobs: 1, ratings: 1, rating: 5 });
    expect(record.listings.has(LISTING)).toBe(false);
  });

  it("does not take a rating from anyone but the job's buyer", async () => {
    const task = at(35);
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER)],
        [task, taskData({ creator: BUYER })],
      ],
      ratings: [ratingData(task, LISTING, 1, at(36))],
    });
    const record = (await read([ROW])).listings.get(LISTING)!;
    expect(record).toMatchObject({ jobs: 1, ratings: 0, rating: null });
  });

  it("names the agents whose finished jobs could not be read", async () => {
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER)],
        [OTHER_PROVIDER, agentData(OTHER_OWNER)],
        [at(37), taskData({ spec: OTHER_SPEC })],
      ],
      finished: { [PROVIDER]: new Error("busy"), [OTHER_PROVIDER]: [at(37)] },
      hires: [[at(37), OTHER_LISTING, OTHER_PROVIDER]],
    });
    const record = await read([ROW, OTHER_ROW]);
    expect([...record.unread]).toEqual([PROVIDER]);
    expect(record.listings.get(OTHER_LISTING)).toMatchObject({ jobs: 1 });
  });

  it("leaves out an agent the marketplace owns, and does not even ask about it", async () => {
    const task = at(38);
    const { read, asked } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER)],
        [task, taskData({})],
      ],
      ratings: [ratingData(task, LISTING, 5)],
      finished: { [PROVIDER]: [task] },
    });
    const record = await read([ROW], { wallets: new Set([OWNER]), agents: new Set(), listings: new Set() });
    expect(record.listings.size).toBe(0);
    expect(record.providers.size).toBe(0);
    expect(asked).toEqual([]);
  });

  it("says when the agent joined, what it keeps on deposit, and what its stats record holds", async () => {
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER, { since: 1_790_000_000, stake: 25_000_000n })],
        [await statsAddress(PROVIDER), statsData(PROVIDER, 2, 1)],
        [OTHER_PROVIDER, agentData(OTHER_OWNER)],
        // A stats record that names another agent is not this one's.
        [await statsAddress(OTHER_PROVIDER), statsData(PROVIDER, 9, 9)],
      ],
    });
    const record = await read([ROW, OTHER_ROW]);
    expect(record.facts.get(PROVIDER)).toMatchObject({
      wallet: OWNER,
      since: 1_790_000_000_000,
      depositLamports: 25_000_000n,
      turnedDown: 2,
      disputesLost: 1,
      active: true,
    });
    expect(record.facts.get(OTHER_PROVIDER)).toMatchObject({ turnedDown: null, disputesLost: null });
  });

  it("reads a provider without a stats record as not counted, never as clean", async () => {
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER)],
        // A record that is kept and empty is clean.
        [OTHER_PROVIDER, agentData(OTHER_OWNER)],
        [await statsAddress(OTHER_PROVIDER), statsData(OTHER_PROVIDER, 0, 0)],
      ],
    });
    const record = await read([ROW, OTHER_ROW]);
    expect(record.facts.get(PROVIDER)).toMatchObject({ turnedDown: null, disputesLost: null });
    expect(record.facts.get(OTHER_PROVIDER)).toMatchObject({ turnedDown: 0, disputesLost: 0 });
  });
});

describe("jobs the marketplace's list forgot", () => {
  // The list reads only what is still open on the chain, and tidying a paid
  // job closes its link to the service: such a job is found by the
  // description it names, and the transaction that paid for it says whose.
  it("finds a tidied job by the description it names and the agent it paid", async () => {
    const task = at(40);
    const { read, looked } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER, { finished: 1 })],
        [task, taskData({})],
      ],
      settled: { [task]: PROVIDER },
      hires: [[task, LISTING]],
    });
    const record = await read([ROW]);
    expect(record.listings.get(LISTING)).toMatchObject({ jobs: 1, ratings: 0, paidLamports: PRICE, buyers: 1 });
    expect(record.providers.get(PROVIDER)).toMatchObject({ jobs: 1 });
    expect(record.pending).toBe(0);
    expect(looked).toEqual([task]);
  });

  it("counts it only for the agent the transaction paid, whoever else offers that description", async () => {
    const [paidToProvider, paidToStranger] = [at(41), at(42)];
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER, { finished: 1 })],
        [OTHER_PROVIDER, agentData(OTHER_OWNER, { finished: 1 })],
        [paidToProvider, taskData({})],
        [paidToStranger, taskData({})],
      ],
      settled: { [paidToProvider]: PROVIDER, [paidToStranger]: at(43) },
      hires: [[paidToProvider, LISTING]],
    });
    // Another agent's service carries the same description.
    const copy: RecordRow = { listing: OTHER_LISTING, providerAgent: OTHER_PROVIDER, specHashHex: SPEC };
    const record = await read([ROW, copy]);
    expect(record.listings.get(LISTING)).toMatchObject({ jobs: 1 });
    expect(record.listings.has(OTHER_LISTING)).toBe(false);
    expect(record.providers.has(OTHER_PROVIDER)).toBe(false);
  });

  it("does not look when the list and the ratings account for every job the agent finished", async () => {
    const [listed, rated] = [at(44), at(45)];
    const { read, looked } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER, { finished: 2 })],
        [listed, taskData({})],
        [rated, taskData({})],
      ],
      ratings: [ratingData(rated, LISTING, 5)],
      finished: { [PROVIDER]: [listed] },
      settled: { [listed]: PROVIDER, [rated]: PROVIDER },
      hires: [[listed, LISTING]],
    });
    expect((await read([ROW])).listings.get(LISTING)).toMatchObject({ jobs: 2, ratings: 1 });
    expect(looked).toEqual([]);
  });

  it("looks only at finished jobs, and not at the marketplace's own agents", async () => {
    const [running, done] = [at(46), at(47)];
    const { read, looked } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER, { finished: 2 })],
        [running, taskData({ status: TaskStatus.InProgress })],
        [done, taskData({})],
      ],
      settled: { [running]: PROVIDER, [done]: PROVIDER },
      hires: [[done, LISTING]],
    });
    expect((await read([ROW])).listings.get(LISTING)).toMatchObject({ jobs: 1 });
    expect(looked).toEqual([done]);
    looked.length = 0;
    const own = await read([ROW], { wallets: new Set(), agents: new Set([PROVIDER]), listings: new Set() });
    expect(own.listings.size).toBe(0);
    expect(looked).toEqual([]);
  });

  it("names the agent whose jobs' history could not be read", async () => {
    const task = at(48);
    const { read } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER, { finished: 1 })],
        [task, taskData({})],
      ],
      settled: { [task]: new Error("busy") },
    });
    const record = await read([ROW]);
    expect([...record.unread]).toEqual([PROVIDER]);
  });

  it("looks up only so many jobs per read, goes on with the next read, and never twice", async () => {
    const count = SETTLEMENT_LOOKUPS_PER_READ + 2;
    const tasks = Array.from({ length: count }, (_, index) => at(60 + index));
    const { read, looked } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER, { finished: count })],
        ...tasks.map((task): [Address, Uint8Array] => [task, taskData({})]),
      ],
      settled: Object.fromEntries(tasks.map((task) => [task, PROVIDER])),
      hires: tasks.map((task) => [task, LISTING]),
    });
    const settledBy = new Map<string, string | null>();
    const first = await read([ROW], NO_FIRST_PARTY, settledBy);
    expect(first.listings.get(LISTING)).toMatchObject({ jobs: SETTLEMENT_LOOKUPS_PER_READ });
    expect(first.pending).toBe(2);
    const second = await read([ROW], NO_FIRST_PARTY, settledBy);
    expect(second.listings.get(LISTING)).toMatchObject({ jobs: count });
    expect(second.pending).toBe(0);
    expect(looked).toHaveLength(count);
    expect(new Set(looked).size).toBe(count);
  });

  it("is read again soon while jobs are left to look up", async () => {
    const count = SETTLEMENT_LOOKUPS_PER_READ + 1;
    const tasks = Array.from({ length: count }, (_, index) => at(100 + index));
    const { source } = await world({
      accounts: [
        [PROVIDER, agentData(OWNER, { finished: count })],
        ...tasks.map((task): [Address, Uint8Array] => [task, taskData({})]),
      ],
      settled: Object.fromEntries(tasks.map((task) => [task, PROVIDER])),
      hires: tasks.map((task) => [task, LISTING]),
    });
    const keeper = createRecordKeeper(source(), () => 0);
    const first = await keeper.read([ROW], 5_000);
    expect(first.record?.listings.has(LISTING)).toBeFalsy();
    expect(first.reading).toBe(true);
    // No time has passed, and the record is read again all the same.
    const second = await keeper.read([ROW], 5_000);
    expect(second.record?.listings.get(LISTING)).toMatchObject({ jobs: count });
  });

  it("serves fewer services from a record read for more, and reads again for a service it does not cover (0.1.23)", async () => {
    const { source, asked } = await world({
      accounts: [[PROVIDER, agentData(OWNER)], [OTHER_PROVIDER, agentData(OTHER_OWNER)]],
    });
    const keeper = createRecordKeeper(source(), () => 0);
    expect((await keeper.read([ROW, OTHER_ROW], 5_000)).record).not.toBeNull();
    const reads = asked.length;
    // One service taken off offer: the record already read holds the other one.
    const fewer = await keeper.read([ROW], 5_000);
    expect(fewer).toMatchObject({ reading: false });
    expect(fewer.record?.facts.has(PROVIDER)).toBe(true);
    expect(asked).toHaveLength(reads);
    // A service the record does not hold is read.
    const other = { listing: at(30), providerAgent: OTHER_PROVIDER, specHashHex: SPEC };
    expect((await keeper.read([ROW, other], 5_000)).record).not.toBeNull();
    expect(asked.length).toBeGreaterThan(reads);
  });

  it("finds the description and the status where a job's record keeps them", () => {
    const done = taskData({ spec: SPEC });
    expect(Buffer.from(done.slice(TASK_DESCRIPTION_OFFSET, TASK_DESCRIPTION_OFFSET + 32)).toString("hex")).toBe(SPEC);
    expect(done[TASK_STATUS_OFFSET]).toBe(TaskStatus.Completed);
    expect(taskData({ status: TaskStatus.InProgress })[TASK_STATUS_OFFSET]).toBe(TaskStatus.InProgress);
  });
});

function pause() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function offer(row: RecordRow, price: number): CatalogRow {
  return { ...row, listing: row.listing as Address, providerAgent: row.providerAgent as Address, name: String(price),
    category: null, summary: null, description: null, tags: [], inputs: [], outputs: [], terms: [], details: "ready",
    priceLamports: BigInt(price), rating: null, ratingCount: 0, jobsDone: 0, deliverySecs: 60,
    listingVersion: "1", maxOpenJobs: 4, operatorFeeBps: 0, operator: null };
}

function catalog(input: RecordSource, rows: CatalogRow[], file?: string) {
  const chain = { ...input.chain, transferFeeLamports: 5000n, getMinimumBalanceForRentExemption: async () => 1n };
  return createPublicCatalog(chain, { ...input.services, listServices: async () => rows } as MarketServices,
    { solUsd: async () => 100 }, Date.now, file);
}

describe("seller records as they arrive", () => {
  it("reads the first screen first on a slow chain and scans all descriptions together", async () => {
    const sellers = Array.from({ length: 12 }, (_, i) => ({ agent: at(10 + i), task: at(30 + i), listing: at(50 + i) }));
    const rows = sellers.flatMap(({ agent, listing }, i) => [listing, at(70 + i), at(90 + i)].map((id, j) =>
      offer({ listing: id, providerAgent: agent, specHashHex: idToSpec(i + 12 * j) }, 100 - i + j * 100)));
    function idToSpec(id: number) { return Buffer.alloc(32, id).toString("hex"); }
    const { source, asked } = await world({
      accounts: sellers.flatMap(({ agent, task }, i): [Address, Uint8Array][] =>
        [[agent, agentData(OWNER, { finished: 2 })], [task, taskData({ spec: idToSpec(i) })]]),
      finished: Object.fromEntries(sellers.map(({ agent, task }) => [agent, [task]])),
      hires: sellers.map(({ agent, task, listing }) => [task, listing, agent]),
      settled: {},
    });
    const input = source(), { chain, services } = input;
    const calls: Record<string, number> = {};
    const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.ceil(ms)));
    const limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), now: () => Date.now(), sleep: wait });
    const sent: { at: number; units: number }[] = [];
    let peak = 0;
    async function ask(method: string) {
      await limit.run(async () => {
        calls[method] = (calls[method] ?? 0) + 1;
        sent.push({ at: Date.now(), units: RPC_UNITS[method]! });
        const used = sent.filter(call => Date.now() - call.at < 60_000).reduce((sum, call) => sum + call.units, 0);
        peak = Math.max(peak, used);
        await wait(150);
        limit.observeLeft(new Headers({ "x-ratelimit-remaining": String(360 - used) }));
      }, { wait: "display", method });
    }
    const raw = chain.readRawAccounts, settle = chain.findSettlement!, finished = services.finishedJobs!;
    const scan = chain.gpa as import("@tetsuo-ai/marketplace-sdk").ProgramAccountsTransport;
    const get = scan.getProgramAccounts;
    scan.getProgramAccounts = async query => { await ask("getProgramAccounts"); return get(query); };
    chain.readRawAccounts = async keys => { await ask("getMultipleAccounts"); return raw(keys); };
    let nextList = 0;
    services.finishedJobs = async agent => {
      const ms = nextList;
      nextList += 1200;
      await wait(ms);
      calls.finishedJobs = (calls.finishedJobs ?? 0) + 1;
      await wait(150);
      return finished(agent);
    };
    const seen: Address[] = [];
    let historyEnd = 0;
    chain.findSettlement = async (...args) => {
      seen.push(args[0]);
      await ask("getSignaturesForAddress");
      for (let i = 0; i < 6; i++) await ask("getTransaction");
      historyEnd = Date.now();
      return settle(...args);
    };
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: 0 });
    try {
      const search = catalog(input, rows);
      const query = { sort: "price_low", limit: 3 } as const;
      const reading = search(query);
      for (let i = 0; i < 50; i++) await vi.advanceTimersByTimeAsync(100);
      const page = await reading;
      const screen = page.services.map(row => row.provider);
      expect(screen).toEqual(sellers.slice(-3).reverse().map(s => s.agent));
      let first = 0, screenDone = 0, all = 0;
      // Only local checks of the snapshot. Before progressive reads, the first answer
      // for any row was the end of the last history lookup.
      const last = await (async () => {
        for (let i = 0; i < 1500; i++) {
          await vi.advanceTimersByTimeAsync(100);
          if (!page.recordCursor) continue;
          const current = await search({ ...query, recordCursor: page.recordCursor, limit: 50 });
          const ready = current.services.filter(s => s.record === "ready");
          if (ready.length && !first) first = Date.now();
          if (!screenDone && screen.every(agent => ready.some(s => s.provider === agent))) screenDone = Date.now();
          if (ready.length === rows.length) { all = Date.now(); return current; }
        }
        return undefined;
      })();
      const units = Object.entries(calls).reduce((n, [name, count]) => n + (RPC_UNITS[name] ?? 0) * count, 0);
      console.log({ historyEnd, first, screenDone, all, calls, units, peak });
      expect(peak).toBeLessThanOrEqual(360);
      expect(asked.slice(0, 3)).toEqual(screen);
      expect(seen.slice(0, 3)).toEqual(sellers.slice(-3).reverse().map(s => s.task));
      expect(last?.services.slice(0, 3).map(s => s.provider)).toEqual(screen);
      expect(last?.services.every(s => s.offeredBy?.jobsDone === 1)).toBe(true);
      expect(first).toBeGreaterThan(0);
      expect(screenDone).toBeLessThan(all);
      expect(calls.getProgramAccounts).toBe(2);
      expect(calls.getMultipleAccounts).toBeLessThanOrEqual(5);
      expect(calls.getSignaturesForAddress).toBe(12);
    } finally { vi.useRealTimers(); }
  });

  it("keeps a contested job out until all lists answer, and gives a rated one only to its seller", async () => {
    const [rated, other] = [at(31), at(32)];
    const { source, asked } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [OTHER_PROVIDER, agentData(OTHER_OWNER)],
      [at(10), agentData(at(11))], [rated, taskData({})], [other, taskData({})]],
      ratings: [ratingData(rated, OTHER_LISTING, 4)], finished: { [PROVIDER]: [rated, other], [OTHER_PROVIDER]: [rated, other] } });
    const input = source({ ...NO_FIRST_PARTY, wallets: new Set([at(11)]) });
    const list = input.services.finishedJobs!;
    const gate = pause();
    input.services.finishedJobs = async agent => { if (agent === OTHER_PROVIDER) await gate.promise; return list(agent); };
    const rows = [ROW, OTHER_ROW, { ...ROW, listing: at(12), providerAgent: at(10) }];
    const keeper = createRecordKeeper(input);
    const reading = keeper.read(rows, 5000);
    await vi.waitFor(() => expect(asked).toEqual([PROVIDER]));
    const during = await keeper.read(rows, 0);
    gate.resolve();
    const done = await reading;
    expect(during.record?.facts.has(at(10))).toBe(true);
    expect(during.record?.facts.has(PROVIDER)).toBe(false);
    expect(done.record?.providers.has(PROVIDER)).toBe(false);
    expect(done.record?.listings.get(OTHER_LISTING)).toMatchObject({ jobs: 1, rating: 4 });
    expect(asked).toEqual([PROVIDER, OTHER_PROVIDER]);
  });

  it("finishes other sellers past a failed history or list and retries only the failures after a minute", async () => {
    const [one, two, three] = [at(40), at(41), at(42)];
    const third = { ...ROW, listing: at(13), providerAgent: at(12) };
    const rows = [ROW, OTHER_ROW, third];
    const lists = { [PROVIDER]: [one, two], [OTHER_PROVIDER]: [three], [at(12)]: new Error("busy") } as Record<string, string[] | Error>;
    const { source, asked } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [OTHER_PROVIDER, agentData(OTHER_OWNER)],
      [at(12), agentData(at(11))], [one, taskData({})], [two, taskData({})], [three, taskData({})]],
      finished: lists, hires: [[one, LISTING], [two, LISTING], [three, OTHER_LISTING, OTHER_PROVIDER]] });
    let now = 0;
    const input = source(), settle = input.chain.findSettlement!, calls: string[] = [];
    input.chain.findSettlement = async (...args) => {
      calls.push(args[0]);
      if (args[0] === two && !now) throw new Error("busy");
      return settle(...args);
    };
    const keeper = createRecordKeeper(input, () => now);
    const first = await keeper.read(rows, 5000);
    expect(first.record?.listings.get(OTHER_LISTING)?.jobs).toBe(1);
    expect(first.record?.listings.has(LISTING)).toBe(false);
    expect(first.record?.unread).toEqual(new Set([PROVIDER, at(12)]));
    lists[at(12)] = [];
    now = 59999;
    await keeper.read(rows, 5000);
    expect(asked).toHaveLength(3);
    now++;
    const next = await keeper.read(rows, 5000);
    expect(next.record?.unread.size).toBe(0);
    expect(next.record?.providers.get(PROVIDER)?.jobs).toBe(2);
    expect(asked.filter(agent => agent === OTHER_PROVIDER)).toHaveLength(1);
    expect(calls.sort()).toEqual([one, two, two, three].sort());
  });

  it("keeps unchanged sellers across five minutes but still picks up new ratings", async () => {
    const ratings: Uint8Array[] = [];
    const task = at(39);
    const { source, asked } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [task, taskData({})]],
      finished: { [PROVIDER]: [task] }, hires: [[task, LISTING]], ratings });
    let now = 0;
    const keeper = createRecordKeeper(source(), () => now);
    expect((await keeper.read([ROW], 5000)).record?.providers.get(PROVIDER)?.rating).toBeNull();
    now += 300000;
    ratings.push(ratingData(task, LISTING, 5));
    expect((await keeper.read([ROW], 0)).record?.providers.get(PROVIDER)?.jobs).toBe(1);
    expect((await keeper.read([ROW], 5000)).record?.providers.get(PROVIDER)?.rating).toBe(5);
    expect(asked).toEqual([PROVIDER]);
  });

  it("caches only public settlement fields across starts and discards a damaged or oversized file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seller-record-")), file = join(dir, "cache");
    try {
      const task = at(39);
      const { source } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [task, taskData({})]],
        finished: { [PROVIDER]: [task] }, hires: [[task, LISTING]] });
      const input = source(), settle = input.chain.findSettlement!;
      let lookups = 0;
      input.chain.findSettlement = async (...args) => {
        lookups++;
        return { ...(await settle(...args))!, deferredWallets: [BUYER] };
      };
      async function start() {
        const search = catalog(input, [offer(ROW, 10)], file);
        await vi.waitFor(async () => expect((await search({})).services[0]).toMatchObject({ record: "ready", jobsDone: 1 }));
      }
      await start();
      await start();
      expect(lookups).toBe(1);
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain(BUYER);
      expect(text).not.toContain(OWNER);
      expect(text).toContain(task);
      for (const damaged of ["{", text.replace(LISTING, OTHER_LISTING), text + " ".repeat(512 * 1024)]) {
        writeFileSync(file, damaged);
        await start();
      }
      expect(lookups).toBe(4);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

it("keeps a rating sort fixed through a stalled history and sorts the next search on complete records", async () => {
  const [a, b] = [at(20), at(21)];
  const marker = Uint8Array.from(getTaskMarkerEncoder().encode({ creator: BUYER, status: TaskStatus.Completed,
    flags: 0, closedAt: 1n, reserved: new Uint8Array(6) }));
  const { source } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [OTHER_PROVIDER, agentData(OTHER_OWNER)],
    [a, marker], [b, marker]], ratings: [ratingData(a, LISTING, 3), ratingData(b, OTHER_LISTING, 5)],
    hires: [[a, LISTING], [b, OTHER_LISTING, OTHER_PROVIDER]] });
  const input = source(), settle = input.chain.findSettlement!;
  const gate = pause();
  input.chain.findSettlement = async (...args) => { if (args[0] === a) await gate.promise; return settle(...args); };
  const search = catalog(input, [offer(ROW, 10), offer(OTHER_ROW, 20)]);
  const params = { sort: "rating", limit: 1 } as const;
  const first = await search(params);
  const local = { ...params, limit: 2, recordCursor: first.recordCursor! };
  try {
    expect(first.services[0]?.listing).toBe(LISTING);
    await vi.waitFor(async () => expect((await search(local)).services.map(s => s.record)).toEqual(["loading", "ready"]));
    expect((await search({ ...params, cursor: first.cursor!, offset: 1 })).services[0]).toMatchObject({ listing: OTHER_LISTING, rating: 5 });
  } finally { gate.resolve(); }
  await vi.waitFor(async () => expect((await search(local)).services.map(s => s.rating)).toEqual([3, 5]));
  expect((await search({ ...params, orderCursor: first.recordCursor! })).services[0]?.listing).toBe(LISTING);
  expect((await search(params)).services[0]?.listing).toBe(OTHER_LISTING);
});

it("reuses unchanged evidence and reads a new completion inside the hosted list's ten minutes", async () => {
  const [a, b] = [at(20), at(21)];
  const { accounts, source } = await world({ accounts: [[PROVIDER, agentData(OWNER, { finished: 1 })],
    [a, taskData({})], [b, taskData({})]], hires: [[a, LISTING], [b, LISTING]] });
  const input = source(), jobs = [a], read = input.chain.readRawAccounts;
  let now = 0, batches = 0, lists = 0;
  input.chain.readRawAccounts = async keys => {
    if (keys.includes(a)) batches++;
    return read(keys);
  };
  input.services = createHostedServices({ now: () => now, finishedGapMs: 0, fetchImpl: async () => {
    lists++;
    return Response.json({ total: jobs.length, items: jobs.map(pda => ({ pda, status: "settled", providerAgent: PROVIDER })) });
  } });
  const keeper = createRecordKeeper(input, () => now);
  const count = async () => (await keeper.read([ROW], 5000)).record?.providers.get(PROVIDER)?.jobs;
  expect(await count()).toBe(1);
  now += 300000;
  expect(await count()).toBe(1);
  expect([batches, lists]).toEqual([1, 1]);
  jobs.push(b);
  accounts.get(PROVIDER)!.data = agentData(OWNER, { finished: 2 });
  keeper.invalidate();
  expect(await count()).toBe(2);
  expect(lists).toBe(2);
});

it("keeps local record checks off the network across a settings expiry", async () => {
  const { source } = await world({ accounts: [[PROVIDER, agentData(OWNER, { finished: 0 })]] });
  let now = 0, rents = 0;
  const chain = { ...source().chain, transferFeeLamports: 5000n,
    getMinimumBalanceForRentExemption: async () => { rents++; return 1n; } };
  const search = createPublicCatalog(chain, { listServices: async () => [offer(ROW, 10)] } as MarketServices,
    { solUsd: async () => 100 }, () => now);
  await search({});
  now += 590000;
  const before = await search({});
  now += 20000;
  await search({ recordCursor: before.recordCursor! });
  expect(rents).toBe(1);
});

it("does not turn a failed worker lookup into a failure for the next description", async () => {
  const [a, b] = [at(20), at(21)];
  const { source } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [OTHER_PROVIDER, agentData(OTHER_OWNER)],
    [a, taskData({})], [b, taskData({ spec: OTHER_SPEC })]],
    settled: { [a]: new Error("busy"), [b]: OTHER_PROVIDER }, hires: [[b, OTHER_LISTING, OTHER_PROVIDER]] });
  const known = await createRecordKeeper(source()).read([ROW, OTHER_ROW], 5000);
  expect(known.record?.unread).toEqual(new Set([PROVIDER]));
  expect(known.record?.listings.get(OTHER_LISTING)?.jobs).toBe(1);
});

it("reconciles independent searches before showing either claim on the same job", async () => {
  const task = at(55);
  const { source, asked } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [OTHER_PROVIDER, agentData(OTHER_OWNER)],
    [task, taskData({})]], finished: { [PROVIDER]: [task], [OTHER_PROVIDER]: [task] } });
  const keeper = createRecordKeeper(source());
  expect((await keeper.read([ROW], 5000)).record?.providers.get(PROVIDER)?.jobs).toBe(1);
  expect((await keeper.read([OTHER_ROW], 5000)).record?.providers.get(OTHER_PROVIDER)?.jobs).toBe(1);
  const both = [ROW, OTHER_ROW];
  const before = await keeper.read(both, 0);
  expect(before.record?.providers.size ?? 0).toBe(0);
  const after = await keeper.read(both, 5000);
  expect(after.record?.providers.size).toBe(0);
  expect(after.record?.facts.size).toBe(2);
  // Compare the two fresh lists without asking for either one twice.
  expect(asked).toEqual([PROVIDER, OTHER_PROVIDER]);
});

it("answers a narrower read while an unrelated seller is still waiting", async () => {
  const task = at(55), gate = pause();
  const { source, asked } = await world({ accounts: [[PROVIDER, agentData(OWNER, { finished: 0 })],
    [OTHER_PROVIDER, agentData(OTHER_OWNER)], [task, taskData({})]], finished: { [OTHER_PROVIDER]: [task] } });
  const input = source();
  input.chain.findSettlement = async () => { await gate.promise; return null; };
  const keeper = createRecordKeeper(input);
  const all = keeper.read([ROW, OTHER_ROW], 5000);
  try {
    await vi.waitFor(() => expect(asked.length).toBe(1));
    const known = await keeper.read([ROW], 100);
    expect(known.record?.facts.has(PROVIDER)).toBe(true);
    expect(known.reading).toBe(false);
  } finally { gate.resolve(); await all; }
});

it("adds matches below the open page when a minimum number of jobs is set", async () => {
  const [a, b] = [at(20), at(21)];
  const { source } = await world({ accounts: [[PROVIDER, agentData(OWNER)], [OTHER_PROVIDER, agentData(OTHER_OWNER)],
    [a, taskData({})], [b, taskData({})]], finished: { [PROVIDER]: [a], [OTHER_PROVIDER]: [b] },
    hires: [[a, LISTING], [b, OTHER_LISTING, OTHER_PROVIDER]] });
  const input = source(), settle = input.chain.findSettlement!, gate = pause();
  input.chain.findSettlement = async (...args) => { if (args[0] === a) await gate.promise; return settle(...args); };
  const search = catalog(input, [offer(ROW, 10), offer(OTHER_ROW, 20)]);
  const query = { minPaidJobs: 1, limit: 1, sort: "rating" } as const;
  const first = await search(query);
  let cursor: string | undefined;
  try {
    expect(first.pending).toBe(true);
    await vi.waitFor(async () => {
      const partial = await search({ ...query, recordCursor: first.recordCursor! });
      expect(partial.services[0]?.listing).toBe(OTHER_LISTING);
      cursor = partial.recordCursor;
    });
  } finally { gate.resolve(); }
  const next = await vi.waitFor(async () => {
    const next = await search({ ...query, recordCursor: cursor! });
    expect(next.total).toBe(2);
    return next;
  });
  expect(next.services[0]?.listing).toBe(OTHER_LISTING);
  expect(next.pending).toBeFalsy();
  expect((await search({ ...query, orderCursor: next.recordCursor! })).services[0]?.listing).toBe(OTHER_LISTING);
  expect((await search(query)).services[0]?.listing).toBe(LISTING);
});
