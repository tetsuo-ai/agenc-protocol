import { createHash } from "node:crypto";
import { generateKeyPairSigner, type Address, type SignatureBytes, type TransactionPartialSigner } from "@solana/kit";
import {
  facade, findAgentPda, findClaimPda, findEscrowPda, findProtocolConfigPda, findTaskJobSpecPda,
  findTaskSubmissionPda, getProtocolConfigDecoder, getProtocolConfigEncoder, getTaskJobSpecDecoder,
  getTaskSubmissionDecoder, getTaskSubmissionEncoder, SURFACE_REVISION_ACCOUNTABLE_REVIEW,
  SURFACE_REVISION_REQUIRED_FILES, TaskStatus, values,
} from "@tetsuo-ai/marketplace-sdk";
import { resultDataFromHashHex, uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { readProtocolConfig, readSubmission, readTask } from "../src/market.js";
import { PRACTICE_SERVICES } from "../src/sandbox.js";
import { eventually, REVIEW_ALLOWANCE, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World;
afterEach(async () => { await world?.wallet.close(); });
const outputs = { requiredFiles: ["welcome.txt"], allowTextOnly: false };

async function post(contest = false) {
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({
    request: "Send the welcome note as welcome.txt.",
    reward: { lamports: "90000000" },
    outputs, reviewWindowSecs: 60,
    ...(contest && { contestEntries: 3, deadline: await sandbox.chain.clusterTime() + 900 }),
  });
  const job = await wallet.decideApproval(approval!.id, true);
  expect(job.status, job.error ?? "").toBe("waiting");
  return job.task as Address;
}

async function claim(task: Address) {
  const { sandbox } = world;
  const authority = await sandbox.market.fundedSigner();
  const client = sandbox.chain.clientFor(authority);
  const agentId = values.randomId32();
  await client.registerAgent({
    authority, agentId, capabilities: 1n, endpoint: "https://worker.invalid",
    metadataUri: null, stakeAmount: 10000000n,
  });
  const [worker] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: Uint8Array.from(jobSpecHash) });
  return { task, worker, authority, client };
}

async function upload(body: string) {
  const bytes = Buffer.from(body);
  const { sandbox } = world;
  const uploader = sandbox.services.resultUploader(sandbox.market.moderator.signer)!;
  await uploadResult({ uploaderUrl: uploader.url, body: bytes, fetchImpl: uploader.fetch });
  return createHash("sha256").update(bytes).digest("hex");
}

async function delivery(fileStored: boolean) {
  const body = "Welcome aboard!";
  const hash = fileStored ? await upload(body) : createHash("sha256").update(body).digest("hex");
  return upload(`Welcome note.\n\n---\nFiles with this delivery:\n1. welcome.txt (text/plain, ${Buffer.byteLength(body)} bytes)\n   agenc://artifact/sha256/${hash}\n`);
}

function verifierSigner(): TransactionPartialSigner {
  const verifier = world.sandbox.services.requiredFilesVerifier!;
  return {
    address: verifier.address,
    signTransactions: async transactions => Promise.all(transactions.map(async tx => ({
      [verifier.address]: await verifier.signSubmission(tx.messageBytes) as SignatureBytes,
    }))),
  };
}

function submitInput(entry: Awaited<ReturnType<typeof claim>>, hash: string) {
  return {
    task: entry.task, worker: entry.worker, authority: entry.authority,
    proofHash: Buffer.from(hash, "hex"), resultData: resultDataFromHashHex(hash),
  };
}

async function payout(entry: Awaited<ReturnType<typeof claim>>, contest = false) {
  const { sandbox } = world;
  const cranker = await sandbox.market.fundedSigner();
  const client = sandbox.chain.clientFor(cranker);
  const input = {
    task: entry.task, worker: entry.worker, creator: world.wallet.mainAddress,
    workerAuthority: entry.authority.address, treasury: (await readProtocolConfig(sandbox.chain)).treasury,
  };
  return contest
    ? client.send([await facade.distributeGhostShare({ ...input, cranker })])
    : client.autoAcceptTaskResult({ ...input, authority: cranker });
}

it("blocks automatic payment for a listed required file whose bytes were never stored", async () => {
  world = await startWorld({ requiredFiles: true });
  const { sandbox } = world;
  const task = await post();
  expect(facade.requiresVerifiedFiles((await readTask(sandbox.chain, task))!)).toBe(true);
  const entry = await claim(task);
  const input = submitInput(entry, await delivery(false));
  await expect(entry.client.submitTaskResult(input)).rejects.toThrow(/required files/i);
  await expect(entry.client.submitTaskResult({ ...input, requiredFilesVerifier: verifierSigner() }))
    .rejects.toThrow(/missing welcome\.txt/i);
  const wrongSigner = await generateKeyPairSigner();
  await expect(entry.client.submitTaskResult({ ...input, requiredFilesVerifier: wrongSigner }))
    .rejects.toThrow(/verifier is unauthorized/i);
  expect(await readSubmission(sandbox.chain, task, entry.worker)).toBeNull();
  const [escrow] = await findEscrowPda({ task });
  const balance = await world.balance(escrow);
  const workerBefore = await world.balance(entry.authority.address);
  sandbox.advanceClock(61);
  await expect(payout(entry)).rejects.toThrow();
  expect(await world.balance(escrow)).toBe(balance);
  expect(await world.balance(entry.authority.address)).toBe(workerBefore);
});

it("the stock worker uploads and verifies a complete hire, then collects automatically", async () => {
  world = await startWorld({ requiredFiles: true });
  const { sandbox, wallet } = world;
  const service = PRACTICE_SERVICES.find(row => row.picture)!;
  const listing = await sandbox.addService(service);
  const buyer = await wallet.createAgent("Buyer");
  await wallet.setPolicy(buyer.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(buyer.id, { usdCents: 400 });
  const { job, approval } = await wallet.hire({
    agentId: buyer.id, listing, request: "A postcard for my desk.", reviewWindowSecs: 60,
    outputs: { requiredFiles: ["postcard.png"], allowTextOnly: false },
  });
  if (approval) await wallet.decideApproval(approval.id, true);
  expect(await sandbox.workOnce()).toBe(1);
  const delivered = await wallet.getJob(job.id, true);
  expect(delivered.status, delivered.error ?? "").toBe("delivered");
  expect(delivered.result?.files.map(file => file.name)).toEqual(["postcard.png"]);
  sandbox.advanceClock(61);
  await sandbox.workOnce();
  expect((await wallet.getJob(job.id, true)).status).toBe("paid");
}, 30_000);

it("quotes both signatures without uploading, then sends a held delivery after approval", async () => {
  let verificationRequests = 0;
  const executor = [
    "const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');",
    "const [outbox, prefix] = process.argv.slice(1);",
    "const file = Buffer.from('Welcome aboard!');",
    "const hash = crypto.createHash('sha256').update(file).digest('hex');",
    "fs.writeFileSync(path.join(outbox, hash), file);",
    "process.stdout.write('Welcome note.\\n\\n---\\nFiles with this delivery:\\n1. welcome.txt (text/plain, ' + file.length + ' bytes)\\n   ' + prefix + hash + '\\n');",
  ].join(" ");
  world = await startWorld({
    requiredFiles: true,
    earn: {
      executor: { argv: [process.execPath, "-e", executor, "{outbox}", "{files}", "{prompt}"],
        mode: "sandboxed", jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] },
      chosenRoomEnabled: () => true,
      pollIntervalMs: 100,
    },
    services: original => ({
      ...original,
      requiredFilesVerifier: {
        ...original.requiredFilesVerifier!,
        async signSubmission(...args) {
          verificationRequests++;
          return original.requiredFilesVerifier!.signSubmission(...args);
        },
      },
    }),
  });
  const { wallet, sandbox } = world;
  const task = await post();
  const worker = await wallet.createAgent("Worker");
  wallet.chooseWork(worker.id, true);
  await wallet.fundAgent(worker.id, { usdCents: 2_000 });
  await wallet.setPolicy(worker.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  await setEarnWithApproval(wallet, worker.id, true);
  await eventually(async () => (await wallet.openWork(worker.id).catch(() => null))?.jobs.some(job => job.task === task));
  await wallet.decideWork((await wallet.quoteWork(worker.id, task, "claim")).id, true);
  await eventually(async () => (await wallet.openWork(worker.id)).held?.canSubmit);
  const quote = await wallet.quoteWork(worker.id, task, "submit");
  expect(quote.job.networkFee.lamports).toBe((2n * sandbox.chain.transferFeeLamports).toString());
  expect(verificationRequests).toBe(0);
  expect(sandbox.deliveries.size).toBe(0);
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(verificationRequests).toBe(1);
  expect(sandbox.deliveries.size).toBe(2);
  expect((await readTask(sandbox.chain, task))?.status).toBe(TaskStatus.PendingValidation);
}, 30_000);

it("an unrelated cranker can pay a complete delivery at its deadline while the buyer is offline", async () => {
  world = await startWorld({ requiredFiles: true });
  const { sandbox, wallet } = world;
  const entry = await claim(await post());
  const input = submitInput(entry, await delivery(true));
  await entry.client.submitTaskResult({ ...input, requiredFilesVerifier: verifierSigner() });
  const submission = (await readSubmission(sandbox.chain, entry.task, entry.worker))!.account;
  expect(facade.submissionFilesVerified(submission)).toBe(true);
  await wallet.close();

  const before = await world.balance(entry.authority.address);
  const seconds = Number(submission.reviewDeadlineAt) - await sandbox.chain.clusterTime();
  sandbox.advanceClock(seconds - 1);
  await expect(payout(entry)).rejects.toThrow(/review window/i);
  expect(await world.balance(entry.authority.address)).toBe(before);
  sandbox.advanceClock(1);
  await payout(entry);
  expect(await world.balance(entry.authority.address)).toBeGreaterThan(before);
  expect((await readTask(sandbox.chain, entry.task))?.status).toBe(TaskStatus.Completed);
});

it("an incomplete contest entry receives no share and does not dilute the complete entry", async () => {
  world = await startWorld({ requiredFiles: true });
  const { sandbox } = world;
  const task = await post(true);
  const complete = await claim(task);
  const incomplete = await claim(task);
  const beforeIncomplete = await world.balance(incomplete.authority.address);
  const missingHash = await upload("The required file is absent.");
  await expect(incomplete.client.submitTaskResult({ ...submitInput(incomplete, missingHash), requiredFilesVerifier: verifierSigner() }))
    .rejects.toThrow(/missing welcome\.txt/i);
  const completeHash = await delivery(true);
  await complete.client.submitTaskResult({ ...submitInput(complete, completeHash), requiredFilesVerifier: verifierSigner() });
  const onChain = (await readTask(sandbox.chain, task))!;
  expect(onChain.reserved[1]).toBe(1);
  sandbox.advanceClock(Number(onChain.deadline + facade.CONTEST_SELECTION_WINDOW_SECS) - await sandbox.chain.clusterTime());
  await expect(payout(incomplete, true)).rejects.toThrow();
  await payout(complete, true);
  expect(await world.balance(incomplete.authority.address)).toBe(beforeIncomplete);
  expect((await readTask(sandbox.chain, task))?.status).toBe(TaskStatus.Completed);
  expect(await world.balance((await findEscrowPda({ task }))[0])).toBe(0n);
});

it("the two payout instructions refuse a protected submission without its verification flag", async () => {
  world = await startWorld({ requiredFiles: true });
  const { sandbox } = world;
  for (const contest of [false, true]) {
    const entry = await claim(await post(contest));
    await entry.client.submitTaskResult({ ...submitInput(entry, await delivery(true)), requiredFilesVerifier: verifierSigner() });
    const [claimAddress] = await findClaimPda({ task: entry.task, bidder: entry.worker });
    const [pda] = await findTaskSubmissionPda({ claim: claimAddress });
    const account = sandbox.market.svm.getAccount(pda);
    if (!account.exists) throw new Error("Missing practice submission");
    const submission = getTaskSubmissionDecoder().decode(account.data);
    const reserved = Uint8Array.from(submission.reserved);
    reserved[3] = 0;
    const data = Uint8Array.from(getTaskSubmissionEncoder().encode({ ...submission, reserved }));
    sandbox.market.svm.setAccount({ ...account, data });
    const task = (await readTask(sandbox.chain, entry.task))!;
    const opens = contest ? task.deadline + facade.CONTEST_SELECTION_WINDOW_SECS : submission.reviewDeadlineAt;
    sandbox.advanceClock(Number(opens) - await sandbox.chain.clusterTime());
    const [escrow] = await findEscrowPda({ task: entry.task });
    const balance = await world.balance(escrow);
    await expect(payout(entry, contest)).rejects.toThrow(/required files/i);
    expect(await world.balance(escrow)).toBe(balance);
  }
}, 30_000);

it("an open revision-9 submission follows the original settlement terms", async () => {
  world = await startWorld({ requiredFiles: true });
  const { sandbox } = world;
  const [protocol] = await findProtocolConfigPda();
  const old = sandbox.market.svm.getAccount(protocol);
  if (!old.exists) throw new Error("Missing practice protocol config");
  const config = getProtocolConfigDecoder().decode(old.data);
  const stamp = (surfaceRevision: number) => {
    const data = Uint8Array.from(getProtocolConfigEncoder().encode({ ...config, surfaceRevision }));
    sandbox.market.svm.setAccount({ ...old, data });
  };
  stamp(SURFACE_REVISION_ACCOUNTABLE_REVIEW);
  const entry = await claim(await post());
  const task = (await readTask(sandbox.chain, entry.task))!;
  expect(facade.requiresVerifiedFiles(task)).toBe(false);
  await entry.client.submitTaskResult(submitInput(entry, await delivery(false)));
  stamp(SURFACE_REVISION_REQUIRED_FILES);
  sandbox.advanceClock(61);
  await payout(entry);
  expect((await readTask(sandbox.chain, entry.task))?.status).toBe(TaskStatus.Completed);
});
