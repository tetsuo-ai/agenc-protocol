// Reading which agent a finished job paid from the transaction that settled
// it: only the program's own settlement of that very job counts, and only
// when the transaction went through.
import { describe, expect, it, vi } from "vitest";
import {
  fixEncoderSize,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Decoder,
  getBytesEncoder,
  getI64Encoder,
  getOptionEncoder,
  getStructEncoder,
  getU8Encoder,
  getU16Encoder,
  getU64Encoder,
  type Address,
  type Signature,
} from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  findTaskPda,
  OPERATOR_FEE_PAID_EVENT_DISCRIMINATOR,
  REJECT_FROZEN_EXPIRED_EVENT_DISCRIMINATOR,
  DISPUTE_BOND_SETTLED_EVENT_DISCRIMINATOR,
  REJECT_FROZEN_RESOLVED_EVENT_DISCRIMINATOR,
  TOKEN_CREDIT_DEFERRED_EVENT_DISCRIMINATOR,
  REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR,
  SERVICE_LISTING_HIRED_EVENT_DISCRIMINATOR,
  TASK_COMPLETED_EVENT_DISCRIMINATOR,
  TASK_CREATED_EVENT_DISCRIMINATOR,
  getAcceptTaskResultInstructionDataEncoder,
  getAcceptTurnDownInstructionDataEncoder,
  getAutoAcceptTaskResultInstructionDataEncoder,
  getCancelTaskInstructionDataEncoder,
  getCloseTaskInstructionDataEncoder,
  getCompleteTaskInstructionDataEncoder,
  getCreateTaskHumanlessInstructionDataEncoder,
  getExpireRejectFrozenInstructionDataEncoder,
  getHireFromListingHumanlessInstructionDataEncoder,
  getResolveRejectFrozenInstructionDataEncoder,
} from "@tetsuo-ai/marketplace-sdk";
import { createRpcChain, type RpcChainOptions } from "../src/chain.js";
import {
  HistoryGoesOn,
  readSettlementFacts,
  readSettlementWorker,
  settlementFactsIn,
  settlementFactsFromLogs,
  settlementOf,
  settlementWorkerIn,
  type HistoryLook,
  type SentInstruction,
  type SettlementHistoryRpc,
} from "../src/settlement.js";

import { readEndSignature } from "../src/job-end.js";
import { ata, SPL, tokenFunds, USDC } from "../src/token.js";
import { readAccountChange } from "../src/money-history.js";
import { readSettledDelivery, settledDeliveryFromLogs } from "../src/delivery-history.js";

const PROGRAM = AGENC_COORDINATION_PROGRAM_ADDRESS;
const at = (seed: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const TASK = at(1);
const WORKER = at(2);
const OTHER_TASK = at(3);

/** `count` accounts with the job first and the agent at `workerAt`. */
function accounts(count: number, workerAt: number, task: Address = TASK, mintAt?: number, mint: Address = PROGRAM): Address[] {
  // For a SOL job Anchor puts the program address in the optional mint slot.
  return Array.from({ length: count }, (_, index) =>
    index === 0 ? task : index === workerAt ? WORKER : index === mintAt ? mint : at(100 + index),
  );
}

const accept = (task: Address = TASK, mint?: Address): SentInstruction => ({
  programAddress: PROGRAM,
  accounts: accounts(21, 5, task, 18, mint),
  data: Uint8Array.from(getAcceptTaskResultInstructionDataEncoder().encode({})),
});
const autoAccept = (): SentInstruction => ({
  programAddress: PROGRAM,
  accounts: accounts(22, 5, TASK, 19),
  data: Uint8Array.from(getAutoAcceptTaskResultInstructionDataEncoder().encode({})),
});
const complete = (): SentInstruction => ({
  programAddress: PROGRAM,
  accounts: accounts(19, 4, TASK, 12),
  data: Uint8Array.from(
    getCompleteTaskInstructionDataEncoder().encode({ proofHash: new Uint8Array(32).fill(7), resultData: null }),
  ),
});
const tidy = (): SentInstruction => ({
  programAddress: PROGRAM,
  accounts: accounts(9, 99),
  data: Uint8Array.from(getCloseTaskInstructionDataEncoder().encode({})),
});

/** An instruction as JSON-RPC sends one of a program it cannot read. */
const asSent = (instruction: SentInstruction) => ({
  programId: instruction.programAddress,
  accounts: instruction.accounts,
  data: getBase58Decoder().decode(instruction.data),
  stackHeight: null,
});

/** A "jsonParsed" getTransaction answer. */
function answer(
  instructions: unknown[],
  options: { err?: unknown; signature?: string; inner?: unknown[] } = {},
): unknown {
  return {
    meta: {
      err: options.err ?? null,
      innerInstructions: options.inner === undefined ? [] : [{ index: 0, instructions: options.inner }],
    },
    transaction: {
      signatures: [options.signature ?? "settled"],
      message: { accountKeys: [], instructions },
    },
  };
}

describe("a settlement's instruction", () => {
  it("names the job and the agent an approval, a late approval or a job without review paid", () => {
    for (const [instruction, creator, operator] of [
      [accept(), at(108), at(111)], [autoAccept(), at(108), at(111)], [complete(), at(103), at(115)],
    ] as const) {
      expect(settlementOf(instruction)).toEqual({ task: TASK, creator, worker: WORKER, operator });
    }
  });

  it("keeps the settlement currency when the mint slot is present", () => {
    expect(settlementOf(accept(TASK, USDC))).toEqual({ task: TASK, creator: at(108), worker: WORKER, workerAuthority: at(109), operator: at(111), mint: USDC });
  });

  it("settles nothing when it is another instruction, another program's, or short of accounts", () => {
    expect(settlementOf(tidy())).toBeNull();
    expect(settlementOf({ ...accept(), programAddress: at(9) })).toBeNull();
    expect(settlementOf({ ...accept(), accounts: accept().accounts.slice(0, 20) })).toBeNull();
    expect(settlementOf({ ...accept(), data: Uint8Array.of(1, 2, 3) })).toBeNull();
  });
});

describe("a settlement's transaction", () => {
  it("says which agent it paid for the job asked about", () => {
    expect(settlementWorkerIn(answer([asSent(tidy()), asSent(accept())]), TASK, "settled")).toBe(WORKER);
    // A settlement another program asked for counts the same.
    expect(settlementWorkerIn(answer([], { inner: [asSent(accept())] }), TASK, "settled")).toBe(WORKER);
  });

  it("says nothing when it failed, is another transaction, or settles another job", () => {
    expect(settlementWorkerIn(answer([asSent(accept())], { err: { InstructionError: [0, "Custom"] } }), TASK, "settled")).toBeNull();
    expect(settlementWorkerIn(answer([asSent(accept())]), TASK, "another")).toBeNull();
    expect(settlementWorkerIn(answer([asSent(accept(OTHER_TASK))]), TASK, "settled")).toBeNull();
    // Instructions the endpoint read itself (a transfer, say) are not the program's.
    expect(settlementWorkerIn(answer([{ program: "system", programId: at(0), parsed: {} }]), TASK, "settled")).toBeNull();
    expect(settlementWorkerIn(null, TASK, "settled")).toBeNull();
  });
});

function historyChain(rpc: SettlementHistoryRpc) {
  const transport = (async ({ payload }: { payload: { id: string; method: string; params: never[] } }) => {
    const { id, method, params } = payload;
    const result = method === "getSignaturesForAddress" ? await rpc.getSignaturesForAddress(params[0]!, params[1]!).send()
      : method === "getTransaction" ? await rpc.getTransaction(params[0]!, params[1]!).send()
        : { context: { slot: 1n }, value: null };
    return { jsonrpc: "2.0", id, result };
  }) as NonNullable<RpcChainOptions["transport"]>;
  return createRpcChain({ network: "localnet", rpcUrl: "http://127.0.0.1", transport, minRequestGapMs: 0 });
}

describe("a job's history", () => {
  function history(entries: Array<{ signature: string; err?: unknown; transaction: unknown }>) {
    const fetched: string[] = [];
    const rpc: SettlementHistoryRpc = {
      getSignaturesForAddress: () => ({
        send: async () => entries.map((entry) => ({ signature: entry.signature, err: entry.err ?? null })),
      }),
      getTransaction: (signature) => ({
        send: async () => {
          fetched.push(signature);
          return entries.find((entry) => entry.signature === signature)?.transaction ?? null;
        },
      }),
    };
    return { rpc, fetched };
  }

  it("is read newest first until the settlement, skipping transactions that failed", async () => {
    const { rpc, fetched } = history([
      { signature: "tidied", transaction: answer([asSent(tidy())], { signature: "tidied" }) },
      { signature: "failed", err: { InstructionError: [0, "Custom"] }, transaction: null },
      { signature: "settled", transaction: answer([asSent(accept())], { signature: "settled" }) },
      { signature: "claimed", transaction: answer([], { signature: "claimed" }) },
    ]);
    expect(await readSettlementWorker(rpc, TASK)).toBe(WORKER);
    expect(fetched).toEqual(["tidied", "settled"]);
  });

  it("names nobody when none of it settles the job", async () => {
    const { rpc } = history([{ signature: "tidied", transaction: answer([asSent(tidy())], { signature: "tidied" }) }]);
    expect(await readSettlementWorker(rpc, TASK)).toBeNull();
  });

  /** `foreign` transactions that only name the job, sent at `at`, on top of the one that settled it at 1000. */
  function longHistory(foreign: number, at: number | null, settled = true) {
    const calls = { lists: 0, transactions: 0 };
    const rows = [...Array.from({ length: foreign }, (_, i) => ({ signature: `foreign${i}`, err: null, blockTime: at === null ? null : BigInt(at) })),
      ...(settled ? [{ signature: "settled", err: null, blockTime: 1_000n }] : []), { signature: "claimed", err: null, blockTime: 900n }];
    const rpc: SettlementHistoryRpc = {
      getSignaturesForAddress: (_task, { limit, before }) => ({ send: async () => {
        calls.lists++;
        const start = before === undefined ? 0 : rows.findIndex((row) => row.signature === before) + 1;
        return rows.slice(start, start + limit);
      } }),
      getTransaction: (signature) => ({ send: async () => {
        calls.transactions++;
        return answer(signature === "settled" ? [asSent(accept())] : [], { signature });
      } }),
    };
    return { rpc, calls };
  }

  it("goes on where the last look stopped, a bounded part each time", async () => {
    // Sent in the minute the job ended, so nothing tells them apart before they are read.
    const { rpc, calls } = longHistory(130, 1_030);
    const look = { endedBy: async () => 1_000 };
    const seen = [];
    for (let i = 0; i < 7; i++) {
      calls.transactions = 0;
      seen.push([await readSettlementWorker(rpc, TASK, 20, look), "before" in look, calls.transactions]);
    }
    expect(seen).toEqual([...Array(6).fill([null, true, 20]), [WORKER, false, 11]]);
  });

  it("passes over what came after the end of the job without reading it", async () => {
    const { rpc, calls } = longHistory(450, 2_000);
    const endedBy = vi.fn(async () => 1_000);
    expect(await readSettlementWorker(rpc, TASK, 20, { endedBy })).toBe(WORKER);
    expect(calls).toEqual({ lists: 5, transactions: 1 });
    expect(endedBy).toHaveBeenCalledTimes(1);
    // A short history costs no look at the job's own record.
    expect(await readSettlementWorker(longHistory(5, 2_000).rpc, TASK, 20, { endedBy })).toBe(WORKER);
    expect(endedBy).toHaveBeenCalledTimes(1);
  });

  it("keeps the place of each look for the connection, and says that it is not done yet", async () => {
    const { rpc, calls } = longHistory(30, 1_030);
    const chain = historyChain(rpc);
    await expect(chain.findSettlementWorker!(TASK)).rejects.toBeInstanceOf(HistoryGoesOn);
    // Another question about the same job has a place of its own.
    expect(await chain.findEndSignature!(TASK)).toBeNull();
    expect(await chain.findSettlementWorker!(TASK)).toBe(WORKER);
    expect(await chain.findEndSignature!(TASK)).toBe("settled");
    expect(calls.transactions).toBe(62);
  });

  it("does not look for ever: at most a thousand rows and twenty transactions a time, and from the start again after the end", async () => {
    const long = longHistory(2_500, 2_000);
    const look: HistoryLook = { endedBy: async () => 1_000 };
    expect(await readSettlementWorker(long.rpc, TASK, 20, look)).toBeNull();
    expect(long.calls).toEqual({ lists: 10, transactions: 0 });
    expect(look.before).toBe("foreign999");
    const none = longHistory(25, null, false);
    const other: HistoryLook = {};
    expect([await readSettlementWorker(none.rpc, TASK, 20, other), other.before]).toEqual([null, "foreign19"]);
    expect([await readSettlementWorker(none.rpc, TASK, 20, other), other.before]).toEqual([null, undefined]);
    expect(none.calls.transactions).toBe(26);
  });
});

// Revision 9: a tidied job's record is compacted into a marker without its
// price, so what it paid is read from the events the program logged when it
// settled, and its service from the event of its hire.
describe("the transaction that ended a job", () => {
  const sent = (data: ArrayLike<number>, count = 19): SentInstruction => ({ programAddress: PROGRAM, accounts: accounts(count, 4), data: Uint8Array.from(data) });
  const ruling = (approveCompletion: boolean) => sent(getResolveRejectFrozenInstructionDataEncoder().encode({ approveCompletion, rationaleHash: new Uint8Array(32).fill(1), rationaleUri: "" }));
  /** Newest first, as the network answers. Only what is final. */
  const node = (...rows: { signature: string; err?: unknown; instructions: SentInstruction[] }[]) => ({
    getSignaturesForAddress: (address: Address, config: { commitment: string }) => ({ send: async () =>
      address === TASK && config.commitment === "finalized" ? rows.map(({ signature, err }) => ({ signature, err: err ?? null })) : [] }),
    getTransaction: (signature: string) => ({ send: async () => {
      const row = rows.find(entry => entry.signature === signature)!;
      return answer(row.instructions.map(asSent), { signature, err: row.err });
    } }),
  }) as unknown as SettlementHistoryRpc;

  it.each([
    ["the buyer paid", accept()], ["nobody reviewed it in time", autoAccept()], ["it needed no review", complete()],
    ["the buyer cancelled", sent(getCancelTaskInstructionDataEncoder().encode({}))],
    ["the time to dispute a turn-down ran out", sent(getExpireRejectFrozenInstructionDataEncoder().encode({}))],
    ["the provider accepted the turn-down", sent(getAcceptTurnDownInstructionDataEncoder().encode({ expectedDeadline: 1n }))],
    ["the reviewers paid the provider", ruling(true)], ["the reviewers gave the price back", ruling(false)],
  ] as const)("is found when %s", async (_, end) => {
    const rows = [{ signature: "tidied", instructions: [tidy()] }, { signature: "ended", instructions: [end] }, { signature: "before", instructions: [tidy()] }];
    expect(await readEndSignature(node(...rows), TASK)).toBe("ended");
  });

  it("is none that failed, and none of another job", async () => {
    expect(await readEndSignature(node({ signature: "failed", err: { InstructionError: [0, "Custom"] }, instructions: [accept()] },
      { signature: "another", instructions: [accept(OTHER_TASK)] }, { signature: "tidied", instructions: [tidy()] }), TASK)).toBeNull();
  });
});

const BUYER = at(4);
const TASK_ID = new Uint8Array(32).fill(9);
const LISTING = at(5);
const [PAID_TASK] = await findTaskPda({ creator: BUYER, taskId: TASK_ID });

function eventLine(discriminator: ArrayLike<number>, payload: Uint8Array): string {
  const bytes = new Uint8Array(8 + payload.length);
  bytes.set(discriminator, 0);
  bytes.set(payload, 8);
  return `Program data: ${Buffer.from(bytes).toString("base64")}`;
}

const rewardPayload = (taskId: Uint8Array, recipient: Address, amount: bigint, fee: bigint) =>
  Uint8Array.from(
    getStructEncoder([
      ["taskId", fixEncoderSize(getBytesEncoder(), 32)],
      ["recipient", getAddressEncoder()],
      ["amount", getU64Encoder()],
      ["protocolFee", getU64Encoder()],
      ["timestamp", getI64Encoder()],
    ]).encode({ taskId, recipient, amount, protocolFee: fee, timestamp: 1n }),
  );

const operatorPayload = (taskId: Uint8Array, amount: bigint) =>
  Uint8Array.from(
    getStructEncoder([
      ["taskId", fixEncoderSize(getBytesEncoder(), 32)],
      ["operator", getAddressEncoder()],
      ["amount", getU64Encoder()],
      ["operatorFeeBps", getU16Encoder()],
      ["timestamp", getI64Encoder()],
    ]).encode({ taskId, operator: at(6), amount, operatorFeeBps: 100, timestamp: 1n }),
  );

const hiredPayload = (task: Address, buyer: Address, provider: Address) =>
  Uint8Array.from(
    getStructEncoder([
      ["listing", getAddressEncoder()],
      ["task", getAddressEncoder()],
      ["providerAgent", getAddressEncoder()],
      ["buyer", getAddressEncoder()],
      ["price", getU64Encoder()],
      ["totalHires", getU64Encoder()],
      ["openJobs", getU16Encoder()],
      ["moderationAttestor", getOptionEncoder(getAddressEncoder())],
      ["timestamp", getI64Encoder()],
    ]).encode({
      listing: LISTING,
      task,
      providerAgent: provider,
      buyer,
      price: 2_000_000n,
      totalHires: 1n,
      openJobs: 1,
      moderationAttestor: null,
      timestamp: 1n,
    }),
  );

/** Lines the program itself logged, inside its own invocation. */
const byProgram = (...lines: string[]) => [`Program ${PROGRAM} invoke [1]`, ...lines, `Program ${PROGRAM} success`];

function paidAnswer(logs: string[], signature = "settled", task: Address = PAID_TASK): unknown {
  const approval = asSent(accept(task));
  approval.accounts = approval.accounts.map((key, index) => index === 8 ? BUYER : key);
  const settled = answer([approval], { signature }) as { meta: Record<string, unknown> };
  settled.meta.logMessages = logs;
  return settled;
}

describe("both ends of a finished job", () => {
  const reward = eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(TASK_ID, WORKER, 1_900_000n, 100_000n));
  const hire = eventLine(SERVICE_LISTING_HIRED_EVENT_DISCRIMINATOR, hiredPayload(PAID_TASK, BUYER, WORKER));
  const paid = { worker: WORKER, priceLamports: 2_000_000n, feeLamports: 100_000n, listing: LISTING };
  const options = { listing: true, includeFrozen: true };

  function row(signature: string, logs: string[] = [], ix?: SentInstruction, inner = false) {
    const sent = ix ? [asSent(ix)] : [];
    const tx = answer(inner ? [] : sent, { signature, inner: inner ? sent : [] }) as { meta: Record<string, unknown> };
    tx.meta.logMessages = logs;
    return { signature, tx, err: null as unknown };
  }
  function job(ix: SentInstruction, creatorAt = 8): SentInstruction {
    return { ...ix, accounts: ix.accounts.map((key, i) => i === 0 ? PAID_TASK : i === creatorAt ? BUYER : key) };
  }
  const closed = row("closed", [], job(tidy()));
  const accepted = row("accepted", byProgram(reward), job(accept()));
  const created = eventLine(TASK_CREATED_EVENT_DISCRIMINATOR, Buffer.concat([
    TASK_ID, Buffer.from(getAddressEncoder().encode(BUYER)), Buffer.alloc(36), // Remaining fields with no mint.
  ]));
  const hired = row("hired", byProgram(created, hire));
  const middle = ["submitted", "claimed", "terms", "funded"].map(name => row(name));
  const post = job({ programAddress: PROGRAM, accounts: accounts(7, 99),
    data: Uint8Array.from(getCreateTaskHumanlessInstructionDataEncoder().encode({
      taskId: TASK_ID, requiredCapabilities: 1n, description: new Uint8Array(64), rewardAmount: 2_000_000n,
      deadline: 1000n, minReputation: 0, reviewWindowSecs: 3600n, referrer: null, referrerFeeBps: 0,
    })) }, 5);

  const hireInstruction = job({ programAddress: PROGRAM, accounts: accounts(14, 5),
    data: Uint8Array.from(getHireFromListingHumanlessInstructionDataEncoder().encode({
      taskId: TASK_ID, expectedPrice: 2_000_000n, expectedVersion: 1n, reviewWindowSecs: 3600n,
      referrer: null, referrerFeeBps: 0, moderator: at(9), taskJobSpecHash: TASK_ID,
    })) }, 12);

  // Count what crosses the transport, including the worker lookup before the facts.
  function play(rows: ReturnType<typeof row>[]) {
    const reads: string[] = [], lists: (string | undefined)[] = [];
    const rpc: SettlementHistoryRpc = {
      getSignaturesForAddress: (_, { before, limit }) => ({ send: async () => {
        lists.push(before);
        const start = before ? rows.findIndex(r => r.signature === before) + 1 : 0;
        return rows.slice(start, start + Number(limit)).map(({ signature, err }) => ({ signature, err }));
      } }),
      getTransaction: signature => ({ send: async () => {
        reads.push(signature);
        return rows.find(r => r.signature === signature)!.tx;
      } }),
    };
    return { rpc, reads, lists, chain: historyChain(rpc) };
  }

  it.each([
    ["buyer approval", accepted, middle, hired, LISTING],
    ["review timeout", row("auto", byProgram(reward), job(autoAccept())), middle, hired, LISTING],
    ["posted request", accepted, middle, row("posted", byProgram(created)), null],
    ["inner creation instruction", accepted, middle, row("inner", [], post, true), null],
    ["many claims", accepted, Array.from({ length: 17 }, (_, i) => row(`claim${i}`)), hired, LISTING],
    ["cut off hire log", accepted, middle, row("cut", [`Program ${PROGRAM} invoke [1]`, "Log truncated"], hireInstruction), null],
    ["another provider", accepted, middle, row("wrong", byProgram(created,
      eventLine(SERVICE_LISTING_HIRED_EVENT_DISCRIMINATOR, hiredPayload(PAID_TASK, BUYER, at(7))))), null],
  ] as const)("shares one list and three transactions for %s", async (_, end, between, start, listing) => {
    const rows = [closed, end, ...between, start];
    const { chain, reads, lists } = play(rows);
    expect(await chain.findSettlementWorker!(PAID_TASK)).toBe(WORKER);
    expect(await chain.findSettlement!(PAID_TASK, BUYER, options)).toEqual({ ...paid, listing });
    expect(lists).toEqual([undefined]);
    expect(reads).toEqual(["closed", end.signature, start.signature]);
  });

  it("reads just the payment and the earlier hire for a suggested service", async () => {
    const { rpc, reads, lists } = play([closed, accepted, ...middle, hired]);
    const hint = { signature: accepted.signature, worker: WORKER };
    expect(await readSettlementFacts(rpc, PAID_TASK, BUYER, hint)).toEqual({ ...paid, listing: null });
    expect(lists).toEqual([]);
    expect(await readSettlementFacts(rpc, PAID_TASK, BUYER, { ...hint, listing: true })).toEqual(paid);
    expect(lists).toHaveLength(1);
    expect(reads).toEqual(["accepted", "hired"]);
  });

  it("passes strangers on either side and skips a failed oldest transaction", async () => {
    const foreign = byProgram(hire).map(line => line.replace(PROGRAM, at(7)));
    const wrong = { ...post, accounts: post.accounts.map(key => key === BUYER ? at(7) : key) };
    const { chain, reads, lists } = play([row("after", byProgram(hire)), closed, accepted, ...middle, row("between"), hired,
      row("otherBuyer", [], wrong), row("otherTask", [], { ...post, accounts: post.accounts.map(key => key === PAID_TASK ? OTHER_TASK : key) }),
      row("before", foreign, { ...post, programAddress: at(7) }), { ...row("failed", byProgram(hire)), err: {} }]);
    expect(await chain.findSettlementWorker!(PAID_TASK)).toBe(WORKER);
    expect(await chain.findSettlement!(PAID_TASK, BUYER, options)).toEqual(paid);
    expect(lists).toHaveLength(1);
    expect(reads).toEqual(["after", "closed", "accepted", "before", "otherTask", "otherBuyer", "hired"]);
  });

  it("requires a payment for a disputed job and shares the worker scan even on refund", async () => {
    const refund = job({ programAddress: PROGRAM, accounts: accounts(19, 4),
      data: Uint8Array.from(getAcceptTurnDownInstructionDataEncoder().encode({ expectedDeadline: 1n })) }, 7);
    const refunded = [closed, row("refunded", [], refund), row("rejected"), ...middle, hired];
    const rejected = play(refunded);
    expect(await rejected.chain.findSettlementWorker!(PAID_TASK)).toBeNull();
    expect(await rejected.chain.findSettlement!(PAID_TASK, BUYER, options)).toBeNull();
    expect(rejected.lists).toHaveLength(2);
    expect(rejected.reads).toEqual(refunded.map(r => r.signature));
    for (const approveCompletion of [false, true]) {
      const ruling = job({ programAddress: PROGRAM, accounts: accounts(19, 4),
        data: Uint8Array.from(getResolveRejectFrozenInstructionDataEncoder().encode({
          approveCompletion, rationaleHash: TASK_ID, rationaleUri: "",
        })) }, 7);
      const rows = [closed, row("ruling", approveCompletion ? byProgram(reward) : [], ruling),
        row("disputed"), row("rejected"), ...middle, hired];
      const { chain, reads, lists } = play(rows);
      expect(await chain.findSettlementWorker!(PAID_TASK)).toBeNull();
      expect(await chain.findSettlement!(PAID_TASK, BUYER, options)).toEqual(approveCompletion ? paid : null);
      expect(lists).toHaveLength(2);
      expect(reads).toEqual(rows.map(r => r.signature));
      const only = play(rows);
      expect(await only.chain.findSettlement!(PAID_TASK, BUYER, options)).toEqual(approveCompletion ? paid : null);
      expect(only.reads).toHaveLength(approveCompletion ? 3 : rows.length);
    }
  });

  it("keeps the newest-first order for a full list, a cursor, a known row and a small budget", async () => {
    const rows = [closed, accepted, ...middle, hired];
    const names = rows.map(r => r.signature);
    const full = play([...rows, ...Array.from({ length: 100 - rows.length }, (_, i) => ({ ...row(`failed${i}`), err: {} }))]);
    expect(await readSettlementFacts(full.rpc, PAID_TASK, BUYER, { ...options, limit: 100 })).toEqual(paid);
    expect(full.reads).toEqual(names);
    const long = play([...Array.from({ length: 100 }, (_, i) => ({ ...row(`skip${i}`), err: {} })), ...rows]);
    expect(await readSettlementFacts(long.rpc, PAID_TASK, BUYER, options)).toEqual(paid);
    expect(long.lists).toEqual([undefined, "skip99"]);
    expect(long.reads).toEqual(names);
    const resumed = play([row("prior"), ...rows]);
    expect(await readSettlementFacts(resumed.rpc, PAID_TASK, BUYER, options, { before: "prior" as Signature })).toEqual(paid);
    expect(resumed.reads).toEqual(names);
    const known = play(rows);
    expect(await readSettlementFacts(known.rpc, PAID_TASK, BUYER, options, { known: "claimed" })).toEqual(paid);
    expect(known.reads).toEqual(names.filter(n => n !== "claimed"));
    const limited = play(rows);
    const look: HistoryLook = {};
    expect(await readSettlementFacts(limited.rpc, PAID_TASK, BUYER, { ...options, limit: 3 }, look)).toEqual({ ...paid, listing: null });
    expect([limited.reads, look.before]).toEqual([names.slice(0, 3), "submitted"]);
    const split = play([...Array.from({ length: 20 }, (_, i) => row(`later${i}`)), ...rows]);
    await expect(split.chain.findSettlement!(PAID_TASK, BUYER, options)).rejects.toBeInstanceOf(HistoryGoesOn);
    expect(split.reads).toHaveLength(20);
    expect(await split.chain.findSettlement!(PAID_TASK, BUYER, options)).toEqual(paid);
    expect(split.reads.slice(20)).toEqual(names);
    const fresh = play(rows);
    expect(await readSettlementFacts(fresh.rpc, PAID_TASK, BUYER, { ...options, limit: rows.length })).toEqual(paid);
    expect(fresh.reads).toEqual(["closed", "accepted", "hired"]);
  });
});

describe("what a settlement paid (revision 9)", () => {
  it.each([undefined, USDC])("only marks matching token credits on a settlement with mint %s", async mint => {
    const deferred = (wallet: Address, amount: bigint, task = PAID_TASK) =>
      eventLine(TOKEN_CREDIT_DEFERRED_EVENT_DISCRIMINATOR, Uint8Array.from(getStructEncoder([
        ["task", getAddressEncoder()], ["mint", getAddressEncoder()], ["wallet", getAddressEncoder()], ["amount", getU64Encoder()],
      ]).encode({ task, mint: USDC, wallet, amount })));
    const instruction = accept(PAID_TASK, mint);
    const tx = answer([asSent(instruction)]) as { meta: Record<string, unknown> };
    const reward = eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(TASK_ID, WORKER, 1_850_000n, 100_000n));
    const operator = eventLine(OPERATOR_FEE_PAID_EVENT_DISCRIMINATOR, operatorPayload(TASK_ID, 50_000n));
    tx.meta.logMessages = byProgram(deferred(at(6), 50_000n, OTHER_TASK), reward, operator);
    expect((await settlementFactsIn(tx, PAID_TASK, "settled", BUYER))?.operatorPayment?.paid).toBe(50_000n);
    tx.meta.logMessages = byProgram(deferred(at(109), 1_850_000n), deferred(at(6), 50_000n), reward, operator);
    const result = await settlementFactsIn(tx, PAID_TASK, "settled", BUYER);
    expect(result?.priceLamports).toBe(2_000_000n);
    expect(result?.operatorPayment).toEqual({ address: at(6), paid: mint ? 0n : 50_000n, forfeited: 0n, sellerNet: 1_850_000n,
      ...(mint && { credited: 50_000n, sellerCredited: 1_850_000n }) });
    expect(result?.usdcMovements?.map(m => [m.kind, m.recipient, m.amount.units, m.deferred])).toEqual(mint ? [
      ["reward", at(109), "1850000", true],
      ["marketplace fee", at(107), "100000", false],
      ["operator fee", at(6), "50000", true],
    ] : undefined);
  });

  it("reads a refund after the bond from parsed transfers and ignores dust, failed and foreign events", async () => {
    const { funds, vault } = await tokenFunds(PAID_TASK);
    const destination = await ata(BUYER);
    const keys = accounts(19, 4, PAID_TASK);
    keys[7] = BUYER;
    keys.push(...funds.map(meta => meta.address), destination, at(33), at(34));
    const ix = asSent({ programAddress: PROGRAM, accounts: keys,
      data: Uint8Array.from(getResolveRejectFrozenInstructionDataEncoder().encode({
        approveCompletion: false, rationaleHash: new Uint8Array(32).fill(1), rationaleUri: "",
      })) });
    const task = Buffer.from(getAddressEncoder().encode(PAID_TASK));
    const bond = eventLine(DISPUTE_BOND_SETTLED_EVENT_DISCRIMINATOR, Buffer.concat([
      task, Buffer.of(0), Buffer.from(getAddressEncoder().encode(BUYER)), Buffer.from(getU64Encoder().encode(600000n)), Buffer.alloc(8),
    ]));
    const resolved = eventLine(REJECT_FROZEN_RESOLVED_EVENT_DISCRIMINATOR, Buffer.concat([task, Buffer.alloc(9)]));
    const logs = byProgram(bond, resolved);
    const read = (logMessages: string[], err: unknown = null) => readAccountChange({ getTransaction: () => ({ send: async () => ({
      transaction: { signatures: ["ruling"], message: { instructions: [ix], accountKeys: keys.map(pubkey => ({ pubkey })) } },
      meta: { err, logMessages, fee: 5000n, preBalances: keys.map(() => 100n), postBalances: keys.map(() => 100n),
        innerInstructions: [{ index: 0, instructions: ["600000", "1000001", "3"].map(amount => ({
          programId: SPL, parsed: { type: "transfer", info: { source: vault, destination, amount } },
        })) }] },
    }) }) } as never, BUYER, "ruling" as never);
    expect((await read(logs))?.usdcMovements).toMatchObject([
      { kind: "bond award", recipient: BUYER, amount: { units: "600000" } },
      { kind: "refund", recipient: BUYER, amount: { units: "1000001" } },
    ]);
    expect((await read(logs, {}))?.usdcMovements).toBeUndefined();
    expect((await read([...logs, "Log truncated"]))?.usdcMovements).toBeUndefined();
    expect((await read(logs.map(line => line.replace(PROGRAM, at(77)))))?.usdcMovements).toBeUndefined();
    keys[keys.indexOf(vault)] = at(88);
    expect((await read(logs))?.usdcMovements).toBeUndefined();
  });

  it("distinguishes an operator credit from a transfer by task, mint, wallet and amount", async () => {
    const reward = eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(TASK_ID, WORKER, 940000n, 50000n));
    const fee = eventLine(OPERATOR_FEE_PAID_EVENT_DISCRIMINATOR, operatorPayload(TASK_ID, 10000n));
    const logs = (task = PAID_TASK, mint: Address = USDC, wallet = at(6), amount = 10000n, operator = fee) => byProgram(reward, operator,
      eventLine(TOKEN_CREDIT_DEFERRED_EVENT_DISCRIMINATOR, Buffer.concat([
        ...[task, mint, wallet].map(a => Buffer.from(getAddressEncoder().encode(a))), Buffer.from(getU64Encoder().encode(amount)),
      ])));
    const facts = (lines: string[]) => settlementFactsFromLogs(lines, PAID_TASK, WORKER, BUYER, at(6), "sig", USDC);
    expect(await facts(logs())).toMatchObject({ priceLamports: 1000000n, sellerUnits: 940000n,
      operatorPayment: { paid: 0n, credited: 10000n, forfeited: 0n, sellerNet: 940000n } });
    for (const lines of [logs(TASK), logs(PAID_TASK, at(8)), logs(PAID_TASK, USDC, BUYER), logs(PAID_TASK, USDC, at(6), 1n)])
      expect((await facts(lines))?.operatorPayment?.paid).toBe(10000n);
    expect((await facts([...byProgram(reward, fee), "Log truncated"]))?.operatorPayment?.paid).toBeUndefined();
    // Two equal legs to one destination can only claim the same event once.
    const sameFee = eventLine(OPERATOR_FEE_PAID_EVENT_DISCRIMINATOR, operatorPayload(TASK_ID, 50000n));
    const equal = await settlementFactsFromLogs(logs(PAID_TASK, USDC, at(6), 50000n, sameFee),
      PAID_TASK, WORKER, BUYER, at(6), "sig", USDC, at(109), { treasury: at(6) });
    const fees = equal?.usdcMovements?.filter(m => m.recipient === at(6));
    expect(fees).toHaveLength(2);
    expect(fees?.filter(m => m.deferred)).toHaveLength(1);
  });
  it("is the agent's share, the fee and any operator share, from the program's own events", async () => {
    const logs = byProgram(
      eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(TASK_ID, WORKER, 1_850_000n, 100_000n)),
      eventLine(OPERATOR_FEE_PAID_EVENT_DISCRIMINATOR, operatorPayload(TASK_ID, 50_000n)),
    );
    expect(await settlementFactsIn(paidAnswer(logs), PAID_TASK, "settled", BUYER)).toEqual({
      worker: WORKER,
      operatorPayment: { address: at(6), paid: 50_000n, forfeited: 0n, sellerNet: 1_850_000n },
      priceLamports: 2_000_000n,
      feeLamports: 100_000n,
      listing: null,
    });
  });

  it("reads a zero operator leg only with a named settlement account and complete logs", async () => {
    const reward = eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(TASK_ID, WORKER, 8550n, 450n));
    const logs = byProgram(reward);
    const facts = (lines: string[]) => settlementFactsIn(paidAnswer(lines), PAID_TASK, "settled", BUYER);
    expect((await facts(logs))?.unpaidOperator).toEqual({ address: at(111), sellerNet: 8550n });
    expect((await facts([...byProgram(), ...logs.slice(0, -1)]))?.unpaidOperator).toBeUndefined();
    expect((await facts([...logs, "Log truncated"]))?.unpaidOperator).toBeUndefined();
    const instruction = accept(PAID_TASK);
    const absent = { ...instruction, accounts: instruction.accounts.map((a, i) => i === 11 ? PROGRAM : a) };
    const tx = answer([asSent(absent)]) as { meta: Record<string, unknown> };
    tx.meta.logMessages = logs;
    expect((await settlementFactsIn(tx, PAID_TASK, "settled", BUYER))?.unpaidOperator).toBeUndefined();
  });

  it("counts nothing another program logged, nor an event of another job or another agent", async () => {
    const reward = eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(TASK_ID, WORKER, 1n, 1n));
    const foreign = [`Program ${at(7)} invoke [1]`, reward, `Program ${at(7)} success`];
    expect(await settlementFactsIn(paidAnswer(foreign), PAID_TASK, "settled", BUYER)).toBeNull();
    const otherJob = byProgram(
      eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(new Uint8Array(32).fill(8), WORKER, 1n, 1n)),
    );
    expect(await settlementFactsIn(paidAnswer(otherJob), PAID_TASK, "settled", BUYER)).toBeNull();
    const otherAgent = byProgram(
      eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(TASK_ID, at(8), 1n, 1n)),
    );
    expect(await settlementFactsIn(paidAnswer(otherAgent), PAID_TASK, "settled", BUYER)).toBeNull();
    // Another buyer gives another job address for the same id.
    const logs = byProgram(reward);
    expect(await settlementFactsIn(paidAnswer(logs), PAID_TASK, "settled", at(9))).toBeNull();
  });

  it("names the service its hire's event names, reading back only when asked", async () => {
    const settledLogs = byProgram(
      eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(TASK_ID, WORKER, 1_900_000n, 100_000n)),
    );
    const hiredLogs = byProgram(eventLine(SERVICE_LISTING_HIRED_EVENT_DISCRIMINATOR, hiredPayload(PAID_TASK, BUYER, WORKER)));
    const entries = [
      { signature: "tidied", transaction: answer([asSent(tidy())], { signature: "tidied" }) },
      { signature: "settled", transaction: paidAnswer(settledLogs) },
      { signature: "hired", transaction: { ...(answer([], { signature: "hired" }) as object), meta: { err: null, logMessages: hiredLogs } } },
    ];
    const fetched: string[] = [];
    const rpc: SettlementHistoryRpc = {
      getSignaturesForAddress: () => ({
        send: async () => entries.map((entry) => ({ signature: entry.signature, err: null })),
      }),
      getTransaction: (signature) => ({
        send: async () => {
          fetched.push(signature);
          return entries.find((entry) => entry.signature === signature)?.transaction ?? null;
        },
      }),
    };
    expect(await readSettlementFacts(rpc, PAID_TASK, BUYER)).toMatchObject({ listing: null, priceLamports: 2_000_000n });
    expect(fetched).toEqual(["tidied", "settled"]);
    fetched.length = 0;
    expect(await readSettlementFacts(rpc, PAID_TASK, BUYER, { listing: true })).toMatchObject({
      worker: WORKER,
      listing: LISTING,
    });
    // What the first look read on this connection is not asked for again.
    expect(fetched).toEqual(["hired"]);
    // The payment and the hire are separate transactions even when the site supplies the payment signature.
    expect(await readSettlementFacts(rpc, PAID_TASK, BUYER, { signature: "settled", worker: WORKER, listing: true }))
      .toMatchObject({ worker: WORKER, listing: LISTING });
  });
});


describe("delivery recovery after payment", () => {
  const proofHash = new Uint8Array(32).fill(7);
  const resultData = new Uint8Array(64).fill(8);
  const completion = { taskId: TASK_ID, worker: WORKER, proofHash, resultData, rewardPaid: 1_900_000n, timestamp: 1n };
  const completed = (changes: Partial<typeof completion> = {}) => eventLine(TASK_COMPLETED_EVENT_DISCRIMINATOR,
    Uint8Array.from(getStructEncoder([
      ["taskId", fixEncoderSize(getBytesEncoder(), 32)], ["worker", getAddressEncoder()],
      ["proofHash", fixEncoderSize(getBytesEncoder(), 32)], ["resultData", fixEncoderSize(getBytesEncoder(), 64)],
      ["rewardPaid", getU64Encoder()], ["timestamp", getI64Encoder()],
    ]).encode({ ...completion, ...changes })),
  );

  function frozen(mint?: Address, outcome: "approve" | "refund" | "expire" = "approve"): SentInstruction {
    // The eight token accounts, if any, precede the reviewer signers.
    const keys = accounts(mint ? 27 : 19, 4, PAID_TASK, 22, mint);
    keys[7] = BUYER;
    if (outcome !== "expire") keys.push(at(10), at(11));
    const data = outcome === "expire" ? getExpireRejectFrozenInstructionDataEncoder().encode({})
      : getResolveRejectFrozenInstructionDataEncoder().encode({
          approveCompletion: outcome === "approve", rationaleHash: new Uint8Array(32).fill(1), rationaleUri: "",
        });
    return { programAddress: PROGRAM, accounts: keys, data: Uint8Array.from(data) };
  }

  function historyFor(instruction: SentInstruction, logs: string[], options: { err?: unknown; signature?: string } = {}) {
    const tx = answer([asSent(instruction)], options) as { meta: Record<string, unknown> };
    tx.meta.logMessages = logs;
    return {
      getSignaturesForAddress: () => ({ send: async () => [{ signature: "settled", err: null }] }),
      getTransaction: () => ({ send: async () => tx }),
    };
  }

  it.each([["SOL", undefined], ["USDC", USDC]] as const)(
    "recovers a %s ruling from its completion without treating the instruction alone as payment", async (_, mint) => {
      const rpc = historyFor(frozen(mint), byProgram(completed()));
      expect(await readSettlementWorker(rpc, PAID_TASK)).toBeNull();
      expect(await readSettledDelivery(rpc, PAID_TASK, BUYER)).toEqual({
        worker: WORKER, proofHashHex: Buffer.from(proofHash).toString("hex"), resultData,
      });
      expect(await readSettledDelivery(historyFor(frozen(mint), byProgram()), PAID_TASK, BUYER)).toBeNull();
    },
  );

  it("recognizes a legacy paying expiry only with the matching completion", async () => {
    const lookup = (logs: string[]) => readSettledDelivery(historyFor(frozen(undefined, "expire"), logs), PAID_TASK, BUYER, "settled");
    const expired = (workerPayout: bigint) => eventLine(REJECT_FROZEN_EXPIRED_EVENT_DISCRIMINATOR, Uint8Array.from(
      getStructEncoder([["task", getAddressEncoder()], ["workerPayout", getU64Encoder()], ["timestamp", getI64Encoder()]])
        .encode({ task: PAID_TASK, workerPayout, timestamp: 1n }),
    ));
    expect(await lookup(byProgram(expired(1_900_000n)))).toBeNull();
    expect(await lookup(byProgram(completed(), expired(1_900_000n)))).toMatchObject({ worker: WORKER });
    expect(await lookup(byProgram(completed(), expired(0n)))).toBeNull();
  });

  const ix = frozen(USDC);
  const logs = byProgram(completed());
  const refund = eventLine(REJECT_FROZEN_RESOLVED_EVENT_DISCRIMINATOR, Uint8Array.from(
    getStructEncoder([["task", getAddressEncoder()], ["outcome", getU8Encoder()], ["timestamp", getI64Encoder()]])
      .encode({ task: PAID_TASK, outcome: 0, timestamp: 1n }),
  ));
  const wrongAccount = (index: number) => ({ ...ix, accounts: ix.accounts.map((key, i) => i === index ? at(8) : key) });
  it.each([
    ["failed transaction", historyFor(ix, logs, { err: { InstructionError: [0, "Custom"] } })],
    ["wrong signature", historyFor(ix, logs, { signature: "different" })],
    ["foreign instruction", historyFor({ ...ix, programAddress: at(7) }, logs)],
    ["wrong task account", historyFor(wrongAccount(0), logs)],
    ["wrong worker account", historyFor(wrongAccount(4), logs)],
    ["wrong creator account", historyFor(wrongAccount(7), logs)],
    ["buyer refund", historyFor(frozen(USDC, "refund"), logs)],
    ["contradictory refund event", historyFor(ix, byProgram(completed(), refund))],
    ["foreign log", historyFor(ix, byProgram(`Program ${at(7)} invoke [2]`, completed(), `Program ${at(7)} success`))],
    ["wrong event task", historyFor(ix, byProgram(completed({ taskId: new Uint8Array(32).fill(30) })))],
    ["wrong event worker", historyFor(ix, byProgram(completed({ worker: at(9) })))],
    ["contradictory pointer", historyFor(ix, byProgram(completed({ resultData: new TextEncoder().encode("ab".repeat(32)) })))],
    ["empty hash", historyFor(ix, byProgram(completed({ proofHash: new Uint8Array(32) })))],
    ["zero payout", historyFor(ix, byProgram(completed({ rewardPaid: 0n })))],
    ["ambiguous completion", historyFor(ix, byProgram(completed(), completed({ proofHash: TASK_ID })))],
  ] as const)("refuses a frozen settlement for %s", async (_, rpc) => {
    expect(await readSettledDelivery(rpc, PAID_TASK, BUYER)).toBeNull();
  });

  it("checks a known settlement first, then skips that signature in the fallback scan", async () => {
    const reads: string[] = [];
    const rpc: SettlementHistoryRpc = {
      getSignaturesForAddress: () => ({ send: async () => {
        reads.push("history");
        return [{ signature: "wrong", err: null }, { signature: "settled", err: null }];
      } }),
      getTransaction: signature => ({ send: async () => {
        reads.push(signature);
        return paidAnswer(byProgram(completed()));
      } }),
    };
    expect(await readSettledDelivery(rpc, PAID_TASK, BUYER, "settled")).toMatchObject({ worker: WORKER });
    expect(reads).toEqual(["settled"]);
    reads.length = 0;
    expect(await readSettledDelivery(rpc, PAID_TASK, BUYER, "wrong")).toMatchObject({ worker: WORKER });
    expect(reads).toEqual(["wrong", "history", "settled"]);
  });

  it("recovers a commitment from the matching successful settlement transaction", async () => {
    const rpc: SettlementHistoryRpc = {
      getSignaturesForAddress: () => ({ send: async () => [{ signature: "settled", err: null }] }),
      getTransaction: () => ({ send: async () => paidAnswer(byProgram(completed())) }),
    };
    expect(await readSettledDelivery(rpc, PAID_TASK, BUYER)).toEqual({
      worker: WORKER, proofHashHex: Buffer.from(proofHash).toString("hex"), resultData,
    });
    // Another connection: a transaction does not change on the same one.
    const other: SettlementHistoryRpc = { ...rpc, getTransaction: () => ({ send: async () => paidAnswer(byProgram(completed()), "different") }) };
    expect(await readSettledDelivery(other, PAID_TASK, BUYER)).toBeNull();
  });

  it("rejects another program, task, buyer, worker or failed transaction", async () => {
    const foreign = [`Program ${at(7)} invoke [1]`, completed(), `Program ${at(7)} success`];
    expect(await settledDeliveryFromLogs(foreign, PAID_TASK, BUYER, WORKER)).toBeNull();
    expect(await settledDeliveryFromLogs(byProgram(completed({ taskId: new Uint8Array(32).fill(30) })), PAID_TASK, BUYER, WORKER)).toBeNull();
    expect(await settledDeliveryFromLogs(byProgram(completed()), PAID_TASK, at(9), WORKER)).toBeNull();
    expect(await settledDeliveryFromLogs(byProgram(completed({ worker: at(9) })), PAID_TASK, BUYER, WORKER)).toBeNull();
    const failed = paidAnswer(byProgram(completed())) as { meta: Record<string, unknown> };
    failed.meta.err = { InstructionError: [0, "Custom"] };
    const rpc: SettlementHistoryRpc = {
      getSignaturesForAddress: () => ({ send: async () => [{ signature: "settled", err: null }] }),
      getTransaction: () => ({ send: async () => failed }),
    };
    expect(await readSettledDelivery(rpc, PAID_TASK, BUYER)).toBeNull();
  });
});

it("checks a supplied payment first and searches history for the right task and worker on a mismatch", async () => {
  const reward = (worker: Address) => byProgram(
    eventLine(REWARD_DISTRIBUTED_EVENT_DISCRIMINATOR, rewardPayload(TASK_ID, worker, 1_900_000n, 100_000n)),
  );
  for (const bad of ["failed", "other task", "other worker", "missing", "bad logs", "another signature"]) {
    const reads: string[] = [];
    const wrong = paidAnswer(reward(bad === "other worker" ? at(44) : WORKER), "hint",
      bad === "other task" ? OTHER_TASK : PAID_TASK) as {
      meta: { err: unknown; logMessages: string[] };
      transaction: { signatures: string[]; message: { instructions: { accounts: Address[] }[] } };
    };
    if (bad === "failed") wrong.meta.err = "failed";
    if (bad === "other worker") wrong.transaction.message.instructions[0]!.accounts[5] = at(44);
    if (bad === "bad logs") wrong.meta.logMessages = reward(at(44));
    if (bad === "another signature") wrong.transaction.signatures = ["another"];
    const rpc: SettlementHistoryRpc = {
      getSignaturesForAddress: () => ({ send: async () => {
        reads.push("history");
        return [{ signature: "paid", err: null }, { signature: "hire", err: null }];
      } }),
      getTransaction: signature => ({ send: async () => {
        reads.push(signature);
        if (signature === "hint") return bad === "missing" ? null : wrong;
        if (signature === "paid") return paidAnswer(reward(WORKER), signature);
        return { ...answer([], { signature }) as object, meta: { err: null, logMessages: byProgram(
          eventLine(SERVICE_LISTING_HIRED_EVENT_DISCRIMINATOR, hiredPayload(PAID_TASK, BUYER, WORKER))) } };
      } }),
    };
    expect(await readSettlementFacts(rpc, PAID_TASK, BUYER, { signature: "hint", worker: WORKER, listing: true }))
      .toMatchObject({ worker: WORKER, listing: LISTING, priceLamports: 2_000_000n });
    expect(reads).toEqual(["hint", "history", "paid", "hire"]);
  }
});
