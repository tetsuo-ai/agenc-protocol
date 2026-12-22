// An open job for two workers. As soon as one of them hands in, the whole job is under review. The other one's own part goes
// on: it is handed in, or given back for free when it cannot be done. An agent takes a contest, where each entrant does the
// whole job. It leaves a job that several workers share alone, but may still hold a claim on one from before that rule.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Address, KeyPairSigner } from "@solana/kit";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { facade, findAgentPda, findClaimPda, findHireRecordPda, findTaskPda, findTaskSubmissionPda, getTaskDecoder, getTaskDiscriminatorBytes, getTaskEncoder, TaskStatus, TaskType, values } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import type { Chain, RawAccount } from "../src/chain.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = null; });
const TASK_MARK = getTaskDiscriminatorBytes();
const CLEAN = { status: 0, riskScore: 0, categoryMask: 0n, policyHash: new Uint8Array(32), scannerHash: new Uint8Array(32), expiresAt: 0n } as const;

async function register(signer: KeyPairSigner): Promise<Address> {
  const agentId = values.randomId32();
  await world!.sandbox.chain.clientFor(signer).registerAgent({ authority: signer, agentId, capabilities: 1n, endpoint: "https://sandbox.invalid/other", metadataUri: null, stakeAmount: 10_000_000n });
  return (await findAgentPda({ agentId }))[0];
}

/** Reviewed by its buyer, open for two days. */
async function postForTwo(instructions: string, taskType: TaskType) {
  const { chain, market, services } = world!.sandbox;
  const buyer = await market.fundedSigner(), creatorAgent = await register(buyer), client = chain.clientFor(buyer);
  const spec = { title: "For two", instructions }, hash = await values.canonicalJobSpecHash(spec);
  await services.publishListing({ spec, specHashHex: hash.hex } as never);
  const description = new Uint8Array(64);
  description.set(hash.bytes, 0);
  const taskId = values.randomId32(), [task] = await findTaskPda({ creator: buyer.address, taskId });
  await client.send([await facade.createTask({ authority: buyer, creator: buyer, creatorAgent, taskId, requiredCapabilities: 1n, description, rewardAmount: 2_000n * CENT,
    maxWorkers: 2, deadline: BigInt(await chain.clusterTime()) + 172_800n, taskType, constraintHash: null, minReputation: 0, rewardMintArg: null })]);
  const [hireRecord] = await findHireRecordPda({ task });
  await client.send([await facade.configureTaskValidation({ task, creator: buyer, hireRecord, mode: 1, reviewWindowSecs: 3_600n, validatorQuorum: 0, attestor: null })]);
  await chain.clientFor(market.moderator.signer).send([await facade.recordTaskModeration({ moderator: market.moderator.signer, task, jobSpecHash: hash.bytes, ...CLEAN })]);
  await client.setTaskJobSpec({ task, creator: buyer, jobSpecHash: hash.bytes, jobSpecUri: `agenc://job-spec/sha256/${hash.hex}`, moderator: market.moderator.address });
  return { task, buyer: buyer.address, hash: hash.bytes };
}

/**
 * A shared job as the worker saw it before the rule: one it may take, as long as nobody has it. From the first claim on it
 * reads as it is. The chain itself is not touched.
 */
function beforeTheRule(chain: Chain): Chain {
  const seen = (data: Uint8Array): Uint8Array => {
    if (!TASK_MARK.every((byte, i) => data[i] === byte)) return data;
    const task = getTaskDecoder().decode(data);
    if (task.taskType !== TaskType.Collaborative || task.currentWorkers > 0) return data;
    const changed = Uint8Array.from(data);
    changed.set(getTaskEncoder().encode({ ...task, taskType: TaskType.Competitive }));
    return changed;
  };
  const row = (value: RawAccount | null) => value && { ...value, data: seen(value.data) };
  type Scan = { getProgramAccounts(request: unknown): Promise<{ address: Address; data: Uint8Array }[]> };
  return { ...chain,
    readAccount: async account => { const data = await chain.readAccount(account); return data && seen(data); },
    readAccountInfo: async account => { const info = await chain.readAccountInfo(account); return info && { ...info, data: seen(info.data) }; },
    readRawAccount: async account => row(await chain.readRawAccount(account)),
    readRawAccounts: async (accounts, slot) => (await chain.readRawAccounts(accounts, slot)).map(row),
    gpa: { getProgramAccounts: async (request: unknown) => (await (chain.gpa as Scan).getProgramAccounts(request)).map(found => ({ ...found, data: seen(found.data) })) } as never };
}

/** An agent that takes open jobs by itself and does them with `program`. Returns its folder. */
async function startSeller(program: string, chain?: (chain: Chain) => Chain): Promise<string> {
  world = await startWorld({ ...(chain && { chain }), earn: { executor: { argv: [process.execPath, "-e", program, "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 60_000, isolatedJobRoom: true, jobRoom: true },
    pollIntervalMs: 100, maxIdlePollIntervalMs: 100, retryDelayMs: 100 } });
  const agent = await world.wallet.createAgent("Seller");
  await setEarnWithApproval(world.wallet, agent.id, true, 10);
  return path.join(world.dataDir, "earn", agent.id);
}

/** The agent works on a job for two while the other worker claims and hands in. `then` is what its program does after that. */
async function secondOfTwo(taskType: TaskType, then: string, chain?: (chain: Chain) => Chain) {
  const handedIn = path.join(mkdtempSync(path.join(tmpdir(), "job-for-several-")), "handed-in");
  const folder = await startSeller(`if (!process.argv.at(-1).includes("FOR TWO")) process.stdout.write("Done.");
else { const wait = setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(handedIn)})) { clearInterval(wait); ${then} } }, 50); }`, chain);
  const { sandbox, balance } = world!, { svm } = sandbox.market;
  const { task, buyer, hash } = await postForTwo("FOR TWO: write a short summary.", taskType);
  const claim = await eventually(async () => {
    const id = loadState(folder).agentIdHex;
    if (!id) return null;
    const [account] = await findClaimPda({ task, bidder: (await findAgentPda({ agentId: hexToBytes(id) }))[0] });
    return svm.getAccount(account).exists ? account : null;
  }, 30_000);
  const other = await sandbox.market.fundedSigner(), worker = await register(other), client = sandbox.chain.clientFor(other);
  await client.claimTaskWithJobSpec({ task, worker, authority: other, jobSpecHash: hash });
  await client.submitTaskResult({ task, worker, authority: other, proofHash: new Uint8Array(32).fill(7), resultData: new Uint8Array(64).fill(7) });
  expect(getTaskDecoder().decode((await sandbox.chain.readAccount(task))!)).toMatchObject({ status: TaskStatus.PendingValidation, taskType });
  const held = await balance(buyer);
  writeFileSync(handedIn, "");
  return { sandbox, balance, task, buyer, claim, folder, svm, held };
}

it("gives its own part back for free after the other worker handed in, and takes the next job", async () => {
  const { sandbox, balance, task, buyer, claim, folder, svm, held } = await secondOfTwo(TaskType.Collaborative, "process.exit(3);", beforeTheRule);
  await eventually(async () => loadState(folder).failedJobs.some(row => row.task === task && row.claimReleased), 60_000);
  expect(svm.getAccount(claim).exists).toBe(false);
  expect(await balance(buyer)).toBe(held);
  const next = await sandbox.postOpenJob({ title: "Next", instructions: "Write one line.", rewardLamports: 60n * CENT });
  await eventually(() => next.delivered(), 30_000);
}, 120_000);

it("takes a contest for two, and hands its entry in after the other worker did", async () => {
  const { task, claim, folder, svm } = await secondOfTwo(TaskType.Competitive, `process.stdout.write("My entry.");`);
  const [entry] = await findTaskSubmissionPda({ claim });
  await eventually(async () => svm.getAccount(entry).exists, 60_000);
  await eventually(async () => loadState(folder).submissions.some(row => row.task === task));
  expect(loadState(folder)).toMatchObject({ openClaim: null, failedJobs: [] });
}, 120_000);

it("leaves a job that several workers share alone", async () => {
  await startSeller(`process.stdout.write("Done.");`);
  const { sandbox } = world!, { task } = await postForTwo("FOR TWO: write a short summary.", TaskType.Collaborative);
  // The one after it is taken, so this one was looked at.
  const next = await sandbox.postOpenJob({ title: "Next", instructions: "Write one line.", rewardLamports: 60n * CENT });
  await eventually(() => next.delivered(), 30_000);
  expect(getTaskDecoder().decode((await sandbox.chain.readAccount(task))!)).toMatchObject({ status: TaskStatus.Open, currentWorkers: 0 });
}, 60_000);
