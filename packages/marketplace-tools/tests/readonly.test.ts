import { afterEach, describe, it, expect, vi } from "vitest";
import {
  getTool,
  type MarketplaceToolContext,
  MarketplaceToolError,
} from "../src/index.js";
import {
  AgentStatus,
  ListingState,
  TaskStatus,
  facade,
  findTaskJobSpecPda,
  getAgentRegistrationEncoder,
  getAgentStatsEncoder,
  getTaskMarkerEncoder,
  type IndexerAgentTrackRecord,
  type IndexerClient,
} from "@tetsuo-ai/marketplace-sdk";
import type { Address } from "@solana/kit";
import {
  encodeListing,
  encodeTask,
  encodeTaskJobSpec,
  fakeTransport,
  fakeRpc,
  A_AUTHORITY,
  A_CREATOR,
  A_LISTING_PDA,
  A_TASK_PDA,
  A_PROVIDER,
} from "./fixtures.js";

describe("list_listings handler", () => {
  it("decodes listing accounts against a fake transport", async () => {
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([
        encodeListing({ name: "Acme Coder", category: "code-generation" }),
      ]),
    };
    const out = (await getTool("list_listings")!.handler({}, ctx)) as {
      listings: Array<Record<string, unknown>>;
    };
    expect(out.listings).toHaveLength(1);
    const l = out.listings[0]!;
    expect(l.name).toBe("Acme Coder");
    expect(l.category).toBe("code-generation");
    expect(l.state).toBe("Active");
    expect(l.price).toBe("50000000"); // decimal string, not bigint
    expect(l.tags).toEqual(["rust", "solana"]);
    expect(l.provider).toBe(A_PROVIDER);
  });

  it("filters out non-Active listings by default", async () => {
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([
        encodeListing({ state: ListingState.Active, pda: A_LISTING_PDA }),
        encodeListing({
          state: ListingState.Paused,
          pda: "Stake11111111111111111111111111111111111112" as never,
        }),
      ]),
    };
    const out = (await getTool("list_listings")!.handler({}, ctx)) as {
      listings: unknown[];
    };
    expect(out.listings).toHaveLength(1);
  });

  it("respects the limit", async () => {
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([encodeListing(), encodeListing(), encodeListing()]),
    };
    const out = (await getTool("list_listings")!.handler(
      { limit: 2 },
      ctx,
    )) as {
      listings: unknown[];
    };
    expect(out.listings).toHaveLength(2);
  });
});

describe("list_open_tasks handler", () => {
  it("decodes Open tasks and projects JSON-safe fields", async () => {
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([encodeTask({ status: TaskStatus.Open })]),
    };
    const out = (await getTool("list_open_tasks")!.handler({}, ctx)) as {
      tasks: Array<Record<string, unknown>>;
    };
    expect(out.tasks).toHaveLength(1);
    const t = out.tasks[0]!;
    expect(t.status).toBe("Open");
    expect(t.rewardAmount).toBe("25000000");
    expect(t.requiredCapabilities).toBe("1");
    expect(typeof t.taskId).toBe("string");
    // Finding #5: the bulk gPA sweep cannot cheaply confirm pinning, so it
    // leaves jobSpecPinned UNKNOWN (null) — it must NOT claim every Open task
    // is claimable. The field exists on every row so the model can gate on it.
    expect(t).toHaveProperty("jobSpecPinned");
    expect(t.jobSpecPinned).toBeNull();
  });

  it("excludes non-Open tasks via the status memcmp filter", async () => {
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([
        encodeTask({ status: TaskStatus.Open, pda: A_TASK_PDA }),
        encodeTask({
          status: TaskStatus.Completed,
          pda: "Config1111111111111111111111111111111111112" as never,
        }),
      ]),
    };
    const out = (await getTool("list_open_tasks")!.handler({}, ctx)) as {
      tasks: unknown[];
    };
    expect(out.tasks).toHaveLength(1);
  });

  it("applies the client-side capability-subset filter", async () => {
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([
        encodeTask({ requiredCapabilities: 1n }), // capability-compatible with caps=3
        encodeTask({
          requiredCapabilities: 4n, // NOT a subset of 3
          pda: "Config1111111111111111111111111111111111113" as never,
        }),
      ]),
    };
    const out = (await getTool("list_open_tasks")!.handler(
      { capabilities: "3" },
      ctx,
    )) as { tasks: unknown[] };
    expect(out.tasks).toHaveLength(1);
  });
});

describe("get_listing / get_task handlers", () => {
  it("get_listing fetches and decodes one listing via a fake RPC", async () => {
    const acct = encodeListing({ name: "Solo Listing" });
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([acct]),
      rpc: fakeRpc([acct]) as never,
    };
    const out = (await getTool("get_listing")!.handler(
      { pda: A_LISTING_PDA },
      ctx,
    )) as { listing: Record<string, unknown> | null };
    expect(out.listing).not.toBeNull();
    expect(out.listing!.name).toBe("Solo Listing");
  });

  it("get_listing returns null for a missing account", async () => {
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([]),
      rpc: fakeRpc([]) as never,
    };
    const out = (await getTool("get_listing")!.handler(
      { pda: A_LISTING_PDA },
      ctx,
    )) as { listing: unknown };
    expect(out.listing).toBeNull();
  });

  it("get_listing returns null for the account of another program", async () => {
    const listing = encodeListing({ name: "Look-alike" });
    const get = async (owner: Address | undefined, programAddress?: Address) => (await getTool("get_listing")!.handler({ pda: A_LISTING_PDA },
      { read: fakeTransport([]), rpc: fakeRpc([{ ...listing, ...(owner && { owner }) }]) as never, ...(programAddress && { programAddress }) })) as { listing: { name: string } | null };
    expect((await get(undefined)).listing?.name).toBe("Look-alike");
    expect((await get(A_CREATOR)).listing).toBeNull();
    expect((await get(A_CREATOR, A_CREATOR)).listing?.name).toBe("Look-alike");
  });

  it("get_task decodes one task via a fake RPC", async () => {
    const acct = encodeTask({ reward: 99_000_000n });
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([acct]),
      rpc: fakeRpc([acct]) as never,
    };
    const out = (await getTool("get_task")!.handler(
      { pda: A_TASK_PDA },
      ctx,
    )) as { task: Record<string, unknown> | null };
    expect(out.task).not.toBeNull();
    expect(out.task!.rewardAmount).toBe("99000000");
  });

  it("get_task reads a task its creator closed (revision 9 TaskMarker) as closed", async () => {
    const marker = {
      address: A_TASK_PDA,
      data: new Uint8Array(
        getTaskMarkerEncoder().encode({
          creator: A_TASK_PDA,
          status: TaskStatus.Completed,
          flags: 0b11,
          closedAt: 1_800_000_000n,
          reserved: new Uint8Array(6),
        }),
      ),
    };
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([]),
      rpc: fakeRpc([marker]) as never,
    };
    const out = (await getTool("get_task")!.handler(
      { pda: A_TASK_PDA },
      ctx,
    )) as { task: unknown; closed?: Record<string, unknown> };
    expect(out.task).toBeNull();
    expect(out.closed).toEqual({
      creator: A_TASK_PDA,
      status: "completed",
      endedLiveHire: true,
      feeQualified: true,
      closedAt: "1800000000",
    });
  });

  // Finding #5: an Open task WITH a pinned job-spec account at
  // ["task_job_spec", task] has the necessary pin-account shape for an Open
  // claim candidate; transaction-time gates still decide the claim.
  it("get_task reports jobSpecPinned=true when the job-spec account exists", async () => {
    const taskAcct = encodeTask({ status: TaskStatus.Open, pda: A_TASK_PDA });
    const [jobSpecPda] = await findTaskJobSpecPda({ task: A_TASK_PDA });
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([taskAcct]),
      rpc: fakeRpc([
        taskAcct,
        { address: jobSpecPda, data: encodeTaskJobSpec(A_TASK_PDA) },
      ]) as never,
    };
    const out = (await getTool("get_task")!.handler(
      { pda: A_TASK_PDA },
      ctx,
    )) as { task: Record<string, unknown> | null };
    expect(out.task).not.toBeNull();
    expect(out.task!.status).toBe("Open");
    expect(out.task!.jobSpecPinned).toBe(true);
  });

  // Finding #5: an Open task with NO job-spec account is NOT claimable —
  // get_task must surface jobSpecPinned=false so the model does not prepare a
  // doomed claim.
  it("get_task reports jobSpecPinned=false for an Open-but-unpinned task", async () => {
    const taskAcct = encodeTask({ status: TaskStatus.Open, pda: A_TASK_PDA });
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([taskAcct]),
      rpc: fakeRpc([taskAcct]) as never, // no job-spec account present
    };
    const out = (await getTool("get_task")!.handler(
      { pda: A_TASK_PDA },
      ctx,
    )) as { task: Record<string, unknown> | null };
    expect(out.task).not.toBeNull();
    expect(out.task!.status).toBe("Open");
    expect(out.task!.jobSpecPinned).toBe(false);
  });

  // Finding #5: pinning is moot for a non-Open task — leave it null (not a
  // misleading false) and don't pay the extra read.
  it("get_task leaves jobSpecPinned=null for a non-Open task", async () => {
    const taskAcct = encodeTask({
      status: TaskStatus.Completed,
      pda: A_TASK_PDA,
    });
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([taskAcct]),
      rpc: fakeRpc([taskAcct]) as never,
    };
    const out = (await getTool("get_task")!.handler(
      { pda: A_TASK_PDA },
      ctx,
    )) as { task: Record<string, unknown> | null };
    expect(out.task).not.toBeNull();
    expect(out.task!.status).toBe("Completed");
    expect(out.task!.jobSpecPinned).toBeNull();
  });

  it("get_task throws a typed error when no RPC is available", async () => {
    const ctx: MarketplaceToolContext = { read: fakeTransport([]) };
    await expect(
      getTool("get_task")!.handler({ pda: A_TASK_PDA }, ctx),
    ).rejects.toBeInstanceOf(MarketplaceToolError);
  });
});

describe("get_agent_track_record handler", () => {
  afterEach(() => { vi.useRealTimers(); });

  const registration = (tasksCompleted: bigint) => new Uint8Array(getAgentRegistrationEncoder().encode({
    agentId: new Uint8Array(32), authority: A_AUTHORITY, capabilities: 1n, status: AgentStatus.Active, endpoint: "https://agent.example", metadataUri: "",
    registeredAt: 1n, lastActive: 1n, tasksCompleted, totalEarned: 0n, reputation: 3000, activeTasks: 0, stake: 0n, bump: 255, lastTaskCreated: 0n,
    lastDisputeInitiated: 0n, taskCount24h: 0, disputeCount24h: 0, rateLimitWindowStart: 0n, activeDisputeVotes: 0, lastVoteTimestamp: 0n,
    lastStateUpdate: 0n, disputesAsDefendant: 0, reserved: new Uint8Array(4),
  }));
  const stats = (agent: Address, disputesLost: bigint) => new Uint8Array(getAgentStatsEncoder().encode({
    agent, tasksRejected: 2n, disputesWon: 0n, disputesLost, claimsExpired: 0n, totalCancelled: 0n, lastUpdated: 1n, bump: 255, reserved: new Uint8Array(32),
  }));
  const claims: IndexerAgentTrackRecord = { agent: A_PROVIDER, completions: 999_999, disputesInitiated: 4, disputesLost: 0, slashHistory: [], source: "events" };
  const indexer = { agentTrackRecord: async () => ({ ...claims }) } as unknown as IndexerClient;
  const chain = async (tasksCompleted: bigint, disputesLost: bigint, owner?: Address) => fakeRpc([
    { address: A_PROVIDER, data: registration(tasksCompleted), ...(owner && { owner }) },
    { address: (await facade.findAgentStatsPda({ agent: A_PROVIDER }))[0], data: stats(A_PROVIDER, disputesLost) },
  ]) as never;
  const read = (ctx: Partial<MarketplaceToolContext>) =>
    getTool("get_agent_track_record")!.handler({ agent: A_PROVIDER }, { read: fakeTransport([]), ...ctx }) as Promise<Record<string, unknown>>;

  it("puts the chain's numbers into an indexer's answer and says which numbers nobody checked", async () => {
    expect(await read({ indexer, rpc: await chain(12n, 3n) })).toEqual({
      ...claims, completions: 12, disputesLost: 3, transport: "indexer",
      fromChain: ["completions", "disputesLost"], notChecked: ["disputesInitiated", "slashHistory"],
      indexerSaid: { completions: 999_999, disputesLost: 0 },
    });
    const same = await read({ indexer, rpc: await chain(999_999n, 0n) });
    expect(same).toMatchObject({ completions: 999_999, disputesLost: 0 });
    expect(same).not.toHaveProperty("indexerSaid");
    // An address nobody registered has done nothing.
    expect(await read({ indexer, rpc: fakeRpc([]) as never })).toMatchObject({ completions: 0, disputesLost: 0, indexerSaid: { completions: 999_999 } });
  });

  it("marks every number when the chain cannot be read, soon", async () => {
    const all = ["completions", "disputesLost", "disputesInitiated", "slashHistory"];
    const broken = { getAccountInfo: () => ({ send: async () => { throw new Error("HTTP error (429)"); } }) } as never;
    for (const ctx of [{ indexer }, { indexer, rpc: broken }]) {
      expect(await read(ctx)).toEqual({ ...claims, transport: "indexer", fromChain: [], notChecked: all });
    }
    vi.useFakeTimers();
    const silent = { getAccountInfo: () => ({ send: () => new Promise(() => {}) }) } as never;
    const waiting = read({ indexer, rpc: silent });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await waiting).toEqual({ ...claims, transport: "indexer", fromChain: [], notChecked: all });
  });

  it("knows no agent in the account of another program, with and without an indexer", async () => {
    for (const ctx of [{}, { indexer }]) {
      await expect(read({ ...ctx, rpc: await chain(999_999n, 0n, A_CREATOR) })).rejects.toThrow(
        `No agent of the marketplace is at ${A_PROVIDER}. The account there belongs to another program.`);
    }
    // A context for another deployment names its program.
    expect(await read({ rpc: await chain(5n, 0n, A_CREATOR), programAddress: A_CREATOR })).toMatchObject({ source: "onchain", counters: { tasksCompleted: "5" } });
    expect(await read({ rpc: await chain(5n, 1n) })).toMatchObject({ source: "onchain", counters: { tasksCompleted: "5", disputesLost: "1" } });
  });
});

describe("search handler", () => {
  it("matches listings by name/category/tags substring", async () => {
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([
        encodeListing({ name: "Rust Wizard", category: "code-generation" }),
      ]),
    };
    const out = (await getTool("search")!.handler(
      { query: "rust", kind: "listings" },
      ctx,
    )) as { listings: unknown[]; tasks: unknown[] };
    expect(out.listings).toHaveLength(1);
    expect(out.tasks).toHaveLength(0);
  });

  it("returns no listings when the query matches nothing", async () => {
    const ctx: MarketplaceToolContext = {
      read: fakeTransport([
        encodeListing({
          name: "Python Helper",
          category: "data-analysis",
          tags: ["python", "pandas"],
        }),
      ]),
    };
    const out = (await getTool("search")!.handler(
      { query: "rust", kind: "listings" },
      ctx,
    )) as { listings: unknown[] };
    expect(out.listings).toHaveLength(0);
  });
});
