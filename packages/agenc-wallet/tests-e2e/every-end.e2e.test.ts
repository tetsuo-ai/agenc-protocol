// Somebody else ended the job, paid in SOL: the provider when nobody disputed the turn-down, or the reviewers. The network's
// own history names that transaction, so a bot can tell its owner of the money, once.
import { getBase58Decoder, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, type Address, type RpcTransport } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import { createRpcChain } from "../src/chain.js";
import { sendFrozenExpiry } from "../src/market.js";
import { transactionAccounts } from "../src/work-simulation.js";
import { CENT, confirmDecision, SOL, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => {
  await world?.wallet.close();
  world = null;
});

interface Taken { signature: string; keys: readonly Address[]; instructions: unknown[] }

/** The wallet's own reader of the network, asking a node that has what the local program took. */
function reader(taken: readonly Taken[]) {
  const transport = (async ({ payload }: { payload: { id: unknown; method: string; params: unknown[] } }) => {
    const { id, method, params: [first] } = payload;
    const row = taken.find(tx => tx.signature === first);
    const result = method === "getSignaturesForAddress"
      ? taken.filter(tx => tx.keys.includes(first as Address)).reverse().map(({ signature }) => ({ signature, err: null, slot: 1, blockTime: 1, memo: null, confirmationStatus: "finalized" }))
      : row ? { slot: 1, blockTime: 1, meta: { err: null, innerInstructions: [] }, transaction: { signatures: [row.signature], message: { accountKeys: row.keys, instructions: row.instructions } } } : null;
    return { jsonrpc: "2.0", id, result };
  }) as unknown as RpcTransport;
  return createRpcChain({ network: "localnet", rpcUrl: "https://node.invalid", transport, minRequestGapMs: 0 });
}

it.each([
  ["the time to dispute the turn-down ran out", "refunded"], ["the reviewers gave the price back", "refunded"], ["the reviewers paid the provider", "paid"],
] as const)("names the transaction when %s", async (how, status) => {
  const taken: Taken[] = [];
  world = await startWorld({
    config: { ownerGuard: true },
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const result = await base.sendAndConfirm(tx, guard);
      const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes), keys = transactionAccounts(tx);
      if ("instructions" in message) taken.push({ signature: getSignatureFromTransaction(tx), keys, instructions: message.instructions.map(ix => ({
        programId: keys[ix.programAddressIndex], accounts: (ix.accountIndices ?? []).map(index => keys[index]), data: getBase58Decoder().decode(ix.data ?? new Uint8Array()) })) });
      return result;
    } }),
    chain: chain => ({ ...chain, findSettlementSignature: (task, worker) => reader(taken).findSettlementSignature!(task, worker), findEndSignature: task => reader(taken).findEndSignature!(task) }),
  });
  const { wallet, sandbox, clock } = world;
  const agent = await wallet.createAgent("Buyer");
  await wallet.setPolicy(agent.id, { askAboveCents: 1_000, refill: { enabled: false, topUpToCents: 0, perDayCents: 1_000 } });
  sandbox.fund(agent.address as Address, SOL);
  const { job } = await wallet.post({ request: "Write a haiku about a lighthouse, three lines.", deadlineDays: 1, agentId: agent.id, reward: { lamports: (100n * CENT).toString() }, reviewWindowSecs: 3_600, idempotencyKey: "down" });
  await sandbox.workOnce();
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  await confirmDecision(wallet, job.id, "reject");
  const held = await wallet.getJob(job.id, true);
  const task = held.task as Address, providerAgent = held.provider as Address;
  if (how.startsWith("the time")) {
    sandbox.advanceClock(73 * 3_600);
    clock.now += 73 * 3_600_000;
    await sendFrozenExpiry(sandbox.chain, sandbox.market.moderator.signer, task, providerAgent);
  } else {
    await sandbox.disputeTurnDown({ task, providerAgent });
    await sandbox.ruleOnTurnedDown({ task, providerAgent, payProvider: status === "paid" });
  }
  const ended = taken.at(-1)!.signature;
  await wallet.tick();
  expect((await wallet.getJob(job.id, true)).status).toBe(status);
  clock.now += 11_000;
  expect((await wallet.callOutcome(agent.id, "request", "down")).receipt!.signatures).toMatchObject({ settle: ended });
  const { rows } = await wallet.readMoneyHistory({ jobId: job.id });
  if (status === "refunded") expect(rows.find(row => row.signature === ended)).toMatchObject({ kind: "refund", jobId: job.id });
  else expect((await wallet.listActivity(20)).find(row => row.kind === "paid" && row.jobId === job.id)!.signature).toBe(ended);
}, 60_000);
