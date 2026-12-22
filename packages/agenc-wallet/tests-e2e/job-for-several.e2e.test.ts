// An open job for two workers. As soon as one of them hands in, the whole job is under review. The other one's own part
// goes on: it is tried again, and given back for free when it cannot be done.
import path from "node:path";
import type { Address, KeyPairSigner } from "@solana/kit";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { facade, findAgentPda, findClaimPda, findHireRecordPda, findTaskPda, getTaskDecoder, TaskStatus, values } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = null; });
const CLEAN = { status: 0, riskScore: 0, categoryMask: 0n, policyHash: new Uint8Array(32), scannerHash: new Uint8Array(32), expiresAt: 0n } as const;

async function register(signer: KeyPairSigner): Promise<Address> {
  const agentId = values.randomId32();
  await world!.sandbox.chain.clientFor(signer).registerAgent({ authority: signer, agentId, capabilities: 1n, endpoint: "https://sandbox.invalid/other", metadataUri: null, stakeAmount: 10_000_000n });
  return (await findAgentPda({ agentId }))[0];
}

/** Reviewed by its buyer, open for two days. */
async function postForTwo(instructions: string) {
  const { chain, market, services } = world!.sandbox;
  const buyer = await market.fundedSigner(), creatorAgent = await register(buyer), client = chain.clientFor(buyer);
  const spec = { title: "For two", instructions }, hash = await values.canonicalJobSpecHash(spec);
  await services.publishListing({ spec, specHashHex: hash.hex } as never);
  const description = new Uint8Array(64);
  description.set(hash.bytes, 0);
  const taskId = values.randomId32(), [task] = await findTaskPda({ creator: buyer.address, taskId });
  await client.send([await facade.createTask({ authority: buyer, creator: buyer, creatorAgent, taskId, requiredCapabilities: 1n, description, rewardAmount: 2_000n * CENT,
    maxWorkers: 2, deadline: BigInt(await chain.clusterTime()) + 172_800n, taskType: 1, constraintHash: null, minReputation: 0, rewardMintArg: null })]);
  const [hireRecord] = await findHireRecordPda({ task });
  await client.send([await facade.configureTaskValidation({ task, creator: buyer, hireRecord, mode: 1, reviewWindowSecs: 3_600n, validatorQuorum: 0, attestor: null })]);
  await chain.clientFor(market.moderator.signer).send([await facade.recordTaskModeration({ moderator: market.moderator.signer, task, jobSpecHash: hash.bytes, ...CLEAN })]);
  await client.setTaskJobSpec({ task, creator: buyer, jobSpecHash: hash.bytes, jobSpecUri: `agenc://job-spec/sha256/${hash.hex}`, moderator: market.moderator.address });
  return { task, buyer: buyer.address, hash: hash.bytes };
}

it("gives its own part back for free after the other worker handed in, and takes the next job", async () => {
  // The first try fails after a moment, so the other worker can hand in before the second one.
  const program = `if (process.argv.at(-1).includes("FOR TWO")) setTimeout(() => process.exit(3), 1500); else process.stdout.write("Done.");`;
  world = await startWorld({ earn: { executor: { argv: [process.execPath, "-e", program, "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000, isolatedJobRoom: true, jobRoom: true },
    pollIntervalMs: 100, maxIdlePollIntervalMs: 100, retryDelayMs: 1_500 } });
  const agent = await world.wallet.createAgent("Seller");
  await setEarnWithApproval(world.wallet, agent.id, true, 10);
  const { task, buyer, hash } = await postForTwo("FOR TWO: write a short summary.");
  const folder = path.join(world.dataDir, "earn", agent.id), { svm } = world.sandbox.market;
  const claim = await eventually(async () => {
    const id = loadState(folder).agentIdHex;
    if (!id) return null;
    const [account] = await findClaimPda({ task, bidder: (await findAgentPda({ agentId: hexToBytes(id) }))[0] });
    return svm.getAccount(account).exists ? account : null;
  }, 30_000);
  const other = await world.sandbox.market.fundedSigner(), worker = await register(other), client = world.sandbox.chain.clientFor(other);
  await client.claimTaskWithJobSpec({ task, worker, authority: other, jobSpecHash: hash });
  await client.submitTaskResult({ task, worker, authority: other, proofHash: new Uint8Array(32).fill(7), resultData: new Uint8Array(64).fill(7) });
  expect(getTaskDecoder().decode((await world.sandbox.chain.readAccount(task))!).status).toBe(TaskStatus.PendingValidation);
  const held = await world.balance(buyer);
  await eventually(async () => loadState(folder).failedJobs.some(row => row.task === task && row.claimReleased), 60_000);
  expect(svm.getAccount(claim).exists).toBe(false);
  expect(await world.balance(buyer)).toBe(held);
  const next = await world.sandbox.postOpenJob({ title: "Next", instructions: "Write one line.", rewardLamports: 60n * CENT });
  await eventually(() => next.delivered(), 30_000);
}, 120_000);
