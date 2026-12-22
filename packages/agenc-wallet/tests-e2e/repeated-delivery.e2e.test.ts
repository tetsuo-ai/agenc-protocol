// A buyer has a delivery and asks for changes with a note that no worker can use. The worker hands the same delivery in
// again: the buyer decides about the work it has, and the price is not free again before it did.
import { afterEach, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findHireRecordPda, findTaskPda, taskThread, TaskStatus, values } from "@tetsuo-ai/marketplace-sdk";
import { readProtocolConfig, readSubmission, readTask, sendCancel, sendChangesRequest } from "../src/market.js";
import { SOL, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close(); world = null; });
const REWARD = SOL / 2n;
const CLEAN = { status: 0, riskScore: 0, categoryMask: 0n, policyHash: new Uint8Array(32), scannerHash: new Uint8Array(32), expiresAt: 0n } as const;
const FINGERPRINT = "ab".repeat(32);

/** A buyer with software of its own. Its job is taken and delivered. Then it asks for changes with `note`. */
async function asksForChanges(note: Partial<taskThread.TaskThreadEnvelope>) {
  world = await startWorld({ earn: { executor: {
    argv: [process.execPath, "-e", "process.stdout.write('The finished work, round ' + (process.argv[1].includes('CHANGE REQUEST') ? 2 : 1))", "{prompt}"],
    mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000, isolatedJobRoom: true, reserveRevisionBudget: true }, pollIntervalMs: 100, retryDelayMs: 50 } });
  const { wallet, sandbox } = world, { chain, market, services } = sandbox;
  const agent = await wallet.createAgent("Seller");
  await wallet.fundAgent(agent.id, { lamports: String(SOL) });
  await setEarnWithApproval(wallet, agent.id, true, 10);
  const buyer = await market.fundedSigner(), client = chain.clientFor(buyer), agentId = values.randomId32(), taskId = values.randomId32();
  await client.registerAgent({ authority: buyer, agentId, capabilities: 1n, endpoint: "https://buyer.invalid", metadataUri: null, stakeAmount: 10_000_000n });
  const [creatorAgent] = await findAgentPda({ agentId });
  const spec = await services.publishJobSpec({ title: "A line", request: "Write one friendly line.", acceptance: [], listing: null, signer: buyer });
  const hash = values.hexToBytes(spec.hashHex), description = new Uint8Array(64);
  description.set(hash, 0);
  await client.send([await facade.createTask({ authority: buyer, creator: buyer, creatorAgent, taskId, requiredCapabilities: 1n, description, rewardAmount: REWARD,
    maxWorkers: 1, deadline: market.svm.getClock().unixTimestamp + 86_400n, taskType: 0, constraintHash: null, minReputation: 0, rewardMintArg: null })]);
  const [task] = await findTaskPda({ creator: buyer.address, taskId }), [hireRecord] = await findHireRecordPda({ task });
  await client.send([await facade.configureTaskValidation({ task, creator: buyer, hireRecord, mode: 1, reviewWindowSecs: 3_600n, validatorQuorum: 0, attestor: null })]);
  await chain.clientFor(market.moderator.signer).send([await facade.recordTaskModeration({ moderator: market.moderator.signer, task, jobSpecHash: hash, ...CLEAN })]);
  await client.setTaskJobSpec({ task, creator: buyer, jobSpecHash: hash, jobSpecUri: spec.uri, moderator: market.moderator.address });
  const worker = await eventually(async () => {
    const mine = (await wallet.listJobs({ role: "working" }, true)).find(job => job.task === task && job.status === "delivered");
    return mine && wallet.getJob(mine.id, true).then(job => job.parties?.workerRegistration as Address | undefined);
  }, 30_000);
  const first = (await readSubmission(chain, task, worker))!.account;
  const envelope = taskThread.assertTaskThreadEnvelope({ v: 1, taskPda: task, parentHash: null, role: "buyer", body: "Please change it.", attachments: [], ts: 1, ...note });
  await services.postChangeRequest!(envelope, buyer);
  await sendChangesRequest(chain, buyer, task, worker, (await taskThread.envelopeHash(envelope)).bytes, { submissionCount: first.submissionCount,
    deliveryHash: Buffer.from(first.proofHash).toString("hex"), claimGeneration: Buffer.from((await readTask(chain, task))!.reserved).readBigUInt64LE(3).toString() });
  const second = await eventually(async () => {
    const now = (await readSubmission(chain, task, worker))?.account;
    return now && now.submissionCount === first.submissionCount + 1 ? now : null;
  }, 60_000);
  return { agent, buyer, client, task, worker, first, second };
}

it.each([
  ["is too long to work with", { body: "漢".repeat(16_384) }, /too long to work with/],
  ["names a file nobody can save", { attachments: [{ uri: `https://store.invalid/artifacts/${FINGERPRINT}#a..b`, hash: FINGERPRINT }] }, /note could not be read/],
] as const)("hands the same delivery in again when the buyer's note %s, and is paid for it", async (_what, note, words) => {
  const { agent, buyer, client, task, worker, first, second } = await asksForChanges(note as Partial<taskThread.TaskThreadEnvelope>);
  const { wallet, sandbox } = world!, { chain } = sandbox;
  expect(Buffer.from(second.proofHash)).toEqual(Buffer.from(first.proofHash));
  expect((await readTask(chain, task))!.status).toBe(TaskStatus.PendingValidation);
  await expect(sendCancel(chain, buyer, task, null)).rejects.toThrow();
  const told = (await wallet.listActivity(50)).filter(row => row.text.includes("again without changes"));
  expect(told).toHaveLength(1);
  expect(told[0]!.text).toMatch(words);
  // The buyer says nothing more: the review time ends and the marketplace pays.
  const { treasury } = await readProtocolConfig(chain), before = await world!.balance(agent.address);
  sandbox.advanceClock(3_700);
  await client.send([await facade.autoAcceptTaskResult({ task, worker, authority: buyer, creator: buyer.address, workerAuthority: agent.address as Address, treasury } as never)]).catch(() => {});
  await eventually(async () => (await world!.balance(agent.address)) - before > REWARD / 2n, 30_000);
}, 120_000);

it("still answers an ordinary note with a new delivery", async () => {
  const { first, second } = await asksForChanges({ body: "Please make it friendlier." });
  expect(Buffer.from(second.proofHash)).not.toEqual(Buffer.from(first.proofHash));
  expect((await world!.wallet.listActivity(50)).some(row => row.text.includes("again without changes"))).toBe(false);
}, 120_000);
