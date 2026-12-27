// The command line worker as a process of its own, against a stand-in node on this computer. A node that refuses one send
// is no end of a job: the saved send goes out again or is settled, and never a second one beside it.
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  address, appendTransactionMessageInstruction, createKeyPairSignerFromBytes, createTransactionMessage, getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder, pipe, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners, type Address, type Blockhash,
} from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, AgentStatus, DependencyType, findAgentPda, findClaimPda, findTaskSubmissionPda,
  getAgentRegistrationEncoder, getTaskClaimEncoder, getTaskEncoder, getTaskSubmissionEncoder, SubmissionStatus, TaskStatus, TaskType,
} from "@tetsuo-ai/marketplace-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/result.js";
import { emptyState, loadState, saveState, type OpenClaim } from "../src/state.js";

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TASK = address("F1qYyDAYYS1sLxq5nDprfNknnwGPo7ssyKvhScv6f8Uc");
const CREATOR = address("7Y9dRMi8ZtyDjLdSpzUCsxDgHooZTfp3RyYs2eZWmL39");
const NONE = address("11111111111111111111111111111111");
const CLOCK = address("SysvarC1ock11111111111111111111111111111111");
const HASHES = ["4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR"] as Blockhash[];
const LAST_VALID = 250;
const NOW = Math.floor(Date.now() / 1000);
const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

/** A worker's folder, its wallet and the node it asks. */
async function world() {
  const dir = mkdtempSync(path.join(tmpdir(), "agenc-worker-cli-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keypair = Buffer.concat([privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32), publicKey.export({ format: "der", type: "spki" }).subarray(-32)]);
  const walletPath = path.join(dir, "wallet.json");
  writeFileSync(walletPath, JSON.stringify([...keypair]), { mode: 0o600 });
  const signer = await createKeyPairSignerFromBytes(keypair);
  const agentId = new Uint8Array(32).fill(9);
  const [agentPda] = await findAgentPda({ agentId });
  const [claimPda] = await findClaimPda({ task: TASK, bidder: agentPda });
  const [submissionPda] = await findTaskSubmissionPda({ claim: claimPda });

  const clock = new Uint8Array(40);
  new DataView(clock.buffer).setBigInt64(32, BigInt(NOW), true);
  const accounts = new Map<Address, Uint8Array>([
    [CLOCK, clock],
    [agentPda, new Uint8Array(getAgentRegistrationEncoder().encode({
      agentId, authority: signer.address, capabilities: 1n, status: AgentStatus.Active, endpoint: "https://worker.example", metadataUri: "",
      registeredAt: 1n, lastActive: 1n, tasksCompleted: 0n, totalEarned: 0n, reputation: 3_000, activeTasks: 1, stake: 10_000_000n, bump: 255,
      lastTaskCreated: 0n, lastDisputeInitiated: 0n, taskCount24h: 0, disputeCount24h: 0, rateLimitWindowStart: 0n, activeDisputeVotes: 0,
      lastVoteTimestamp: 0n, lastStateUpdate: 0n, disputesAsDefendant: 0, reserved: new Uint8Array(4) }))],
  ]);
  const holdJob = (status = TaskStatus.InProgress) => {
    accounts.set(TASK, new Uint8Array(getTaskEncoder().encode({
      taskId: new Uint8Array(32).fill(1), creator: CREATOR, requiredCapabilities: 1n, description: new Uint8Array(64).fill(2),
      constraintHash: Buffer.from("agenc-manual-validation-v2-seed!"), rewardAmount: 4_200_000n, maxWorkers: 1, currentWorkers: 1,
      status, taskType: TaskType.Exclusive, createdAt: 1n, deadline: BigInt(NOW + 86_400), completedAt: 0n, escrow: NONE,
      result: new Uint8Array(64), completions: 0, requiredCompletions: 1, bump: 250, protocolFeeBps: 100, dependsOn: NONE,
      dependencyType: DependencyType.Data, minReputation: 0, rewardMint: null, operator: NONE, operatorFeeBps: 0, reserved: new Uint8Array(16),
      referrer: NONE, referrerFeeBps: 0 })));
    accounts.set(claimPda, new Uint8Array(getTaskClaimEncoder().encode({
      task: TASK, worker: agentPda, claimedAt: BigInt(NOW - 60), expiresAt: BigInt(NOW + 86_400), completedAt: 0n, proofHash: new Uint8Array(32),
      resultData: new Uint8Array(64), isCompleted: false, isValidated: false, rewardPaid: 0n, bump: 251 })));
  };

  /** What the node says next. A send it answers with 429 goes nowhere. */
  const node = { refusing: false, hash: 0, valid: true, height: LAST_VALID - 100, history: [] as { signature: string; slot: number }[] };
  const sent: { signature: string; blockhash: string; taken: boolean }[] = [];
  const statuses = new Map<string, unknown>();
  const answer = (method: string, params: unknown[]): unknown => {
    const at = <T>(value: T) => ({ context: { slot: 9000 }, value });
    switch (method) {
      case "getAccountInfo": {
        const data = accounts.get(params[0] as Address);
        return at(data === undefined ? null : { data: [Buffer.from(data).toString("base64"), "base64"], executable: false, lamports: 1_000_000,
          owner: AGENC_COORDINATION_PROGRAM_ADDRESS, rentEpoch: 0, space: data.length });
      }
      case "getProgramAccounts": return [];
      case "getBalance": return at(1_000_000_000);
      case "getMinimumBalanceForRentExemption": return 2_000_000;
      case "getLatestBlockhash": return at({ blockhash: HASHES[node.hash], lastValidBlockHeight: LAST_VALID + node.hash * 1000 });
      case "isBlockhashValid": return at(node.valid);
      case "getEpochInfo": return { absoluteSlot: 9000, blockHeight: node.height, epoch: 1, slotIndex: 1, slotsInEpoch: 432_000, transactionCount: 1 };
      case "getSignatureStatuses": return at((params[0] as string[]).map(signature => statuses.get(signature) ?? null));
      case "getSignaturesForAddress": return node.history.map(row => ({ ...row, err: null, memo: null, blockTime: null, confirmationStatus: "finalized" }));
      case "getBlock": return { blockHeight: LAST_VALID - 200, blockhash: HASHES[0], previousBlockhash: HASHES[0], parentSlot: 0, blockTime: null };
      case "sendTransaction": {
        const tx = getTransactionDecoder().decode(Buffer.from(params[0] as string, "base64"));
        const signature = getSignatureFromTransaction(tx);
        sent.push({ signature, blockhash: getCompiledTransactionMessageDecoder().decode(tx.messageBytes).lifetimeToken, taken: !node.refusing });
        if (node.refusing) return undefined;
        statuses.set(signature, { slot: 9000, confirmations: null, err: null, confirmationStatus: "finalized" });
        const held = loadState(dir).openClaim?.submission;
        if (held) accounts.set(submissionPda, new Uint8Array(getTaskSubmissionEncoder().encode({
          task: TASK, claim: claimPda, worker: agentPda, status: SubmissionStatus.Submitted, proofHash: Buffer.from(held.resultHashHex, "hex"),
          resultData: new Uint8Array(64), submissionCount: 1, submittedAt: BigInt(NOW), reviewDeadlineAt: BigInt(NOW + 3600), acceptedAt: 0n,
          rejectedAt: 0n, rejectionHash: new Uint8Array(32), bump: 1, reserved: new Uint8Array(5) })));
        return signature;
      }
      default: throw new Error("unexpected " + method);
    }
  };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: string; method: string; params: unknown[] };
    const result = answer(method, params ?? []);
    if (result === undefined) { response.writeHead(429, "Too Many Requests").end(); return; }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);

  const configPath = path.join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, walletPath, stateDir: dir,
    maxRewardLamports: "100000000", allowAnyCreator: true, executorMode: "sandboxed", executor: [process.execPath, "-e", "process.exit(3)", "{prompt}"] }), { mode: 0o600 });
  const run = (command: string) => new Promise<{ code: number | null; out: string; events: Record<string, unknown>[] }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", command, "--config", configPath], { cwd: PACKAGE, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { out += chunk; });
    child.on("error", reject).on("close", code => resolve({ code, out,
      events: out.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as Record<string, unknown>) }));
  });
  const save = (openClaim: OpenClaim | null, more: Partial<ReturnType<typeof emptyState>> = {}) =>
    saveState(dir, { ...emptyState(), agentIdHex: Buffer.from(agentId).toString("hex"), openClaim, ...more });
  return { dir, signer, node, sent, statuses, holdJob, save, run, accounts, claimPda };
}

const text = Buffer.from("Finished work.");
const finished: OpenClaim = { task: TASK, claimedAt: new Date(NOW * 1000).toISOString(), phase: "executed",
  execution: { resultBytesBase64: text.toString("base64"), resultHashHex: sha256Hex(text), rewardAmount: "4200000", executedAt: new Date(NOW * 1000).toISOString() } };

/** Finished work whose one send the node refused, two minutes and more ago. */
async function refusedOnce() {
  const world_ = await world();
  world_.holdJob();
  world_.save(finished);
  world_.node.refusing = true;
  expect((await world_.run("once")).code).toBe(1);
  expect(world_.sent).toEqual([expect.objectContaining({ blockhash: HASHES[0], taken: false })]);
  world_.node.refusing = false;
  const state = loadState(world_.dir);
  expect(state.openClaim).toMatchObject({ phase: "submitting" });
  state.openClaim!.submission!.lastBroadcastAt = new Date(Date.now() - 180_000).toISOString();
  saveState(world_.dir, state);
  return world_;
}

describe("the command line worker", { timeout: 60_000 }, () => {
  it("hands in finished work whose send the node refused, with the same signature while that can still land", async () => {
    const { run, sent, dir } = await refusedOnce();
    const second = await run("once");
    expect(second.out).toContain("task.submitted");
    expect(second.code).toBe(0);
    expect(sent.map(row => row.taken)).toEqual([false, true]);
    expect(sent[1]!.signature).toBe(sent[0]!.signature);
    expect(loadState(dir)).toMatchObject({ openClaim: null, submissions: [expect.objectContaining({ task: TASK, submissionSignature: sent[0]!.signature })] });
  });

  it("signs once more only on proof that the refused send can never land", async () => {
    const { run, sent, node, dir } = await refusedOnce();
    Object.assign(node, { hash: 1, valid: false, height: LAST_VALID + 1 });
    // The wallet's history does not reach back to before that send: it proves nothing, and nothing is sent.
    expect((await run("once")).code).toBe(1);
    expect(sent).toHaveLength(1);
    node.history = [{ signature: "older", slot: 700 }];
    const state = loadState(dir);
    state.openClaim!.submission!.lastBroadcastAt = new Date(Date.now() - 180_000).toISOString();
    saveState(dir, state);
    expect((await run("once")).code).toBe(0);
    expect(sent.map(row => [row.blockhash, row.taken])).toEqual([[HASHES[0], false], [HASHES[1], true]]);
    expect(loadState(dir)).toMatchObject({ openClaim: null, submissions: [expect.objectContaining({ submissionSignature: sent[1]!.signature })] });
  });

  it("is free again once a refused claim can never land, and holds it until then", async () => {
    const { run, node, dir, signer, save, sent } = await world();
    const message = pipe(createTransactionMessage({ version: 0 }), m => setTransactionMessageFeePayerSigner(signer, m),
      m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: HASHES[0]!, lastValidBlockHeight: BigInt(LAST_VALID) }, m),
      m => appendTransactionMessageInstruction({ programAddress: AGENC_COORDINATION_PROGRAM_ADDRESS, accounts: [], data: new Uint8Array(8) }, m));
    const signed = await signTransactionMessageWithSigners(message);
    save({ task: TASK, claimedAt: new Date(NOW * 1000 - 600_000).toISOString(), phase: "claiming",
      claimTransactionSignature: getSignatureFromTransaction(signed), claimLastValidBlockHeight: String(LAST_VALID),
      claimSignedTransaction: getBase64EncodedWireTransaction(signed) });
    expect((await run("once")).events).toContainEqual(expect.objectContaining({ event: "tick.done", outcome: "held" }));
    expect(loadState(dir).openClaim).toMatchObject({ phase: "claiming" });
    Object.assign(node, { valid: false, height: LAST_VALID + 1, history: [{ signature: "older", slot: 700 }] });
    expect((await run("once")).events).toContainEqual(expect.objectContaining({ event: "tick.done", outcome: "idle" }));
    expect(loadState(dir).openClaim).toBeNull();
    expect(sent).toEqual([]);
  });

  it("lets go of a job that is open again without its claim at a later run, not at the first look", async () => {
    const { run, dir, save, holdJob, accounts, claimPda } = await world();
    holdJob(TaskStatus.Open);
    accounts.delete(claimPda);
    const { execution: _none, ...claimed } = finished;
    save({ ...claimed, phase: "claimed" });
    expect((await run("once")).events).toContainEqual(expect.objectContaining({ event: "tick.done", outcome: "execution-failed" }));
    expect(loadState(dir).openClaim).toMatchObject({ task: TASK });
    // Each run is a process of its own. The next one goes on from what this one saw.
    const looks = path.join(dir, "looks.json");
    if (existsSync(looks)) writeFileSync(looks, JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(readFileSync(looks, "utf8")) as Record<string, number>).map(([key, at]) => [key, at - 61_000]))));
    expect((await run("once")).events).toContainEqual(expect.objectContaining({ event: "tick.done", outcome: "idle" }));
    expect(loadState(dir)).toMatchObject({ openClaim: null, failedJobs: [expect.objectContaining({ task: TASK, cause: "expired", claimReleased: true })] });
  });

  it("says that it takes no new jobs after several failed, and takes them again when told to", async () => {
    const { run, dir, save } = await world();
    save(null, { consecutiveFailures: 3, pause: { since: "2026-12-22T08:00:00.000Z", reason: "the model has no credits left" } });
    expect((await run("once")).events).toContainEqual(expect.objectContaining({ event: "worker.paused", since: "2026-12-22T08:00:00.000Z",
      reason: "the model has no credits left", note: expect.stringContaining("agenc-worker resume") }));
    expect((await run("status")).out).toMatch(/^paused: {6}since 2026-12-22T08:00:00\.000Z, no new job is taken: the model has no credits left\./m);
    expect(await run("resume")).toMatchObject({ code: 0, out: "The worker takes new jobs again.\n" });
    expect(loadState(dir)).toMatchObject({ pause: null, consecutiveFailures: 0 });
    expect(await run("resume")).toMatchObject({ code: 0, out: "The worker was not paused.\n" });
    expect((await run("status")).out).not.toContain("paused");
  });
});

describe("a node whose answers have no end", { timeout: 60_000 }, () => {
  /** Starts an answer to every request and goes on as `more` says. The worker's own time limits are shorter here, by `faster`. */
  async function runAgainst(more: (response: ServerResponse) => void, faster = 1_000) {
    const configPath = path.join((await world()).dir, "config.json"), sent = { bytes: 0 };
    const server = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.on("error", () => {});
      const write = response.write.bind(response) as (chunk: Buffer) => boolean;
      response.write = ((chunk: Buffer) => { sent.bytes += chunk.length; return write(chunk); }) as typeof response.write;
      more(response);
    });
    servers.push(server);
    const port = await new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")) as object, rpcUrl: `http://127.0.0.1:${port}/` }));
    const quick = "data:text/javascript,const real=AbortSignal.timeout.bind(AbortSignal);AbortSignal.timeout=ms=>real(ms/" + faster + ")";
    const child = spawn(process.execPath, ["--import", "tsx", "--import", quick, "src/cli.ts", "once", "--config", configPath], { cwd: PACKAGE, stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    child.stderr.on("data", part => { said += String(part); });
    const stuck = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const code = await new Promise<number | null>(resolve => child.on("exit", resolve));
    clearTimeout(stuck);
    server.closeAllConnections();
    return { code, said, mib: sent.bytes / (1 << 20) };
  }

  it("reads no more than the largest answer it asks for", async () => {
    const blanks = Buffer.alloc(1 << 20, 0x20);
    const { code, said, mib } = await runAgainst(response => {
      const go = () => { while (!response.destroyed && response.write(blanks)); };
      response.on("drain", go);
      go();
    }, 20);   // The size ends this one, so a busy computer gets three seconds for the eight megabytes.
    expect(said).toContain("the answer is larger than 8388608 bytes");
    expect(code).toBe(1);
    expect(mib).toBeLessThan(64);
  });

  it("waits a minute at most for the whole of one", async () => {
    const { code, said } = await runAgainst(response => { response.write(Buffer.from('{"jsonrpc":"2.0",')); });
    expect(said).toContain("no whole answer in 60 seconds");
    expect(code).toBe(1);
  });
});
