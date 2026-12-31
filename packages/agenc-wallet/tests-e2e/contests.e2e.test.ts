import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Chain } from "../src/chain.js";
import type { WalletState } from "../src/store.js";
import { type TransactionSigner, type Address } from "@solana/kit";
import { createHash } from "node:crypto";
import { JobSpecError, JobSpecUnreachableError, uploadResult } from "@tetsuo-ai/agenc-worker";
import { findTaskSubmissionPda, getTaskSubmissionDecoder, getTaskSubmissionEncoder, findTaskAttestorConfigPda, getTaskAttestorConfigSize, facade, findAgentPda, findTaskJobSpecPda, findClaimPda, getTaskDecoder, getTaskDiscriminatorBytes, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { inTransportScope } from "../src/transport-scope.js";
import { runMarketTool } from "../src/client/tools.js";
import { agentToken, serveWallet } from "../src/server.js";
import { connectWallet } from "../src/client/socket-client.js";
import { contestRegistration } from "../src/contest.js";
import type { ContestQuote } from "../src/client/types.js";
import { withFiles, type DeliveryFile } from "../src/client/delivery-files.js";
import { readProtocolConfig } from "../src/market.js";
import { createHostedServices, sha256Hex } from "../src/services.js";
import { GuardedWorld } from "./guarded-world.js";
import { archive, ownerShown, confirmDecision, confirmPayout, startWorld, type World, SOL } from "./harness.js";

let world: World;
afterEach(async () => { await world?.wallet.close(); });
const brief = { request: "Enter a poem about rain.", acceptance: ["Use three lines."], reward: { lamports: "90000001" }, contestEntries: 3, reviewWindowSecs: 60 };
const outputs = { requiredFiles: ["welcome.txt"], allowTextOnly: false };
const deadlineWords = (ms: number) => new Date(ms).toLocaleString("en-US", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
});

async function post(agent = false, contestEntries = 3, required?: typeof outputs) {
  const { wallet, sandbox } = world;
  const deadline = await sandbox.chain.clusterTime() + 900;
  const input = { ...brief, contestEntries, deadline, idempotencyKey: "contest-post", ...(required && { outputs: required }) };
  const buyer = await wallet.createAgent("Judge");
  sandbox.fund(buyer.address as Address, SOL);
  await wallet.setBudget(buyer.id, 10000);
  const quoted = agent ? await wallet.post({ ...input, agentId: buyer.id }) : await wallet.quotePost(input);
  expect(quoted.job.task).toBeNull();
  expect(quoted.approval?.contestCosts?.entryDeposit.lamports).toBe("10000000");
  expect(BigInt(quoted.approval!.contestCosts!.entryRent.lamports)).toBeGreaterThan(0n);
  expect(BigInt(quoted.approval!.contestCosts!.firstWorkerRecord.lamports)).toBeGreaterThan(0n);
  expect(quoted.approval?.terms?.contest?.releaseAt).toBe(deadline + 172800);
  const job = await wallet.decideApproval(quoted.approval!.id, true);
  expect(job.status, job.error ?? "").toBe("waiting");
  const task = job.task as Address;
  const account = getTaskDecoder().decode((await sandbox.chain.readAccount(task))!);
  expect(account).toMatchObject({ creator: agent ? buyer.address : wallet.mainAddress, taskType: 2, maxWorkers: contestEntries, deadline: BigInt(deadline) });
  const [pointer] = await findTaskJobSpecPda({ task });
  const hash = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!).jobSpecHash;
  return { task, hash: Uint8Array.from(hash), job, buyer };
}

async function enter(task: Address, hash: Uint8Array, submit = true, delivery?: string | { body: Buffer; url: string }) {
  const { sandbox } = world;
  const authority = await sandbox.market.fundedSigner();
  const client = sandbox.chain.clientFor(authority);
  const agentId = values.randomId32();
  await client.registerAgent({ authority, agentId, capabilities: 1n, endpoint: "https://contest.invalid", metadataUri: null, stakeAmount: 10000000n });
  const [worker] = await findAgentPda({ agentId });
  await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: hash });
  const [claim] = await findClaimPda({ task, bidder: worker });
  const proofHash = typeof delivery === "object" ? createHash("sha256").update(delivery.body).digest() : await storeDelivery(delivery ?? "A short poem about rain.");
  const resultData = typeof delivery === "object" ? Buffer.from(delivery.url.padEnd(64, "\0")) : new Uint8Array(64).fill(1);
  const submitEntry = () => client.submitTaskResult({ task, worker, claim, authority, proofHash, resultData });
  if (submit) await submitEntry();
  return { worker, authority: authority.address, async revise(body: string, url?: string) {
    const resultData = new Uint8Array(64);
    resultData.set(Buffer.from(url ?? sha256Hex(Buffer.from(body))));
    await client.submitTaskResult({ task, worker, claim, authority, proofHash: await storeDelivery(body), resultData });
  }, async reenter() {
    sandbox.market.expireBlockhash();
    await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: hash });
    await submitEntry();
  } };
}

async function storeDelivery(body: string) {
  const bytes = Buffer.from(body);
  const { sandbox } = world;
  const uploader = sandbox.services.resultUploader(sandbox.market.moderator.signer)!;
  await uploadResult({ uploaderUrl: uploader.url, body: bytes, fetchImpl: uploader.fetch! });
  return createHash("sha256").update(bytes).digest();
}

const shownEntry = (jobId: string, quote: ContestQuote) => ownerShown(world.wallet, jobId, quote);

async function welcomeDelivery() {
  const body = "Welcome aboard!";
  const hash = (await storeDelivery(body)).toString("hex");
  return `Here is the welcome note.\n\n---\nFiles with this delivery:\n1. welcome.txt (text/plain, ${Buffer.byteLength(body)} bytes)\n   agenc://artifact/sha256/${hash}\n`;
}

async function postedWithFile(requiredFiles = outputs.requiredFiles, delivery?: string, agentId?: string) {
  const { wallet, sandbox } = world;
  const request = { request: "Send a welcome note.", reward: { usdCents: 50 }, reviewWindowSecs: 5 * 3600,
    outputs: { ...outputs, requiredFiles } };
  const made = agentId ? await wallet.post({ ...request, agentId }) : await wallet.quotePost(request);
  const job = made.approval ? await wallet.decideApproval(made.approval.id, true) : made.job;
  const task = job.task as Address;
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await enter(task, Uint8Array.from(jobSpecHash), true, delivery ?? await welcomeDelivery());
  return wallet.getJob(job.id, true);
}

const welcome = Buffer.from("Welcome aboard!");
const listedText = (name: string, bytes: Buffer): DeliveryFile =>
  ({ name, type: "text/plain", bytes: bytes.length, sha256: sha256Hex(bytes) });
const welcomeFile = listedText("welcome.txt", welcome);
/** Not the file the job names: a delivery that lists it is sent back at once. A plain text waits for the person (0.1.37). */
const otherFile = listedText("notes.txt", welcome);
const listedDelivery = (...files: DeliveryFile[]) => withFiles("Here is the note.", files, "https://store.test/artifacts/");

// Use the hosted reader for the listed files only. The sandbox still serves the manifest and review notes.
function withFileStore(files: DeliveryFile[], read: (hash: string, registry: boolean) => Uint8Array | number | Error) {
  const hosted = createHostedServices({
    artifactBaseUrl: "https://store.test",
    artifactRegistryUrl: "https://registry.test/artifacts",
    publicFetcher: async uri => {
      const answer = read(uri.split("/").pop()!, uri.startsWith("https://registry.test/"));
      if (answer instanceof Error) throw answer;
      if (typeof answer === "number") {
        const error = answer === 404 || answer === 410 ? new JobSpecError("missing") : new JobSpecUnreachableError("busy");
        throw Object.assign(error, { status: answer });
      }
      return answer;
    },
  });
  return startWorld({ services: base => ({ ...base,
    fetchFile: (...args) => files.some(file => file.sha256 === args[0]) ? hosted.fetchFile(...args) : base.fetchFile(...args),
  }) });
}

const invalidText = Buffer.from("not\0text");
it.each([
  ["404 from both stores", welcomeFile, 404],
  ["no upload to the practice store", welcomeFile, undefined],
  ["the wrong listed size", { ...welcomeFile, bytes: welcome.length + 1 }, welcome],
  ["invalid text with the listed hash", listedText("welcome.txt", invalidText), invalidText],
] as const)("automatically asks for changes for a listed file with %s", async (_, file, answer) => {
  world = answer === undefined ? await startWorld() : await withFileStore([file], (_, registry) => registry ? 404 : answer);
  const { wallet, sandbox } = world;
  const job = await postedWithFile(outputs.requiredFiles, listedDelivery(file));
  const before = await world.balance(wallet.mainAddress);
  const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  expect.soft(quote).toMatchObject({ canPay: false, missingRequiredFiles: [file.name] });
  await expect.soft(wallet.approveJob(job.id, undefined, true, undefined, quote!.id)).rejects.toThrow(/missing welcome\.txt/);
  await wallet.tick();
  await wallet.tick();
  expect(await wallet.getJob(job.id, true)).toMatchObject({
    status: "changes_requested", requiredFileNotice: "Asked for changes: welcome.txt is missing.", autoApproveAt: null,
  });
  expect(await world.balance(wallet.mainAddress)).toBe(before - sandbox.chain.transferFeeLamports);
  expect((await wallet.reviewRecord(job.id)).entries.filter(entry => entry.action === "change")).toEqual([
    expect.objectContaining({ note: "Missing required file: welcome.txt." }),
  ]);
});

it("asks for a missing file by itself only inside the agent's daily amount, and outside it on the owner's yes", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const delivery = async (budget: number) => {
    const agent = await wallet.createAgent("Buyer");
    sandbox.fund(agent.address as Address, SOL);
    await wallet.setBudget(agent.id, 10_000);
    const job = await postedWithFile(outputs.requiredFiles, listedDelivery(otherFile), agent.id);
    await wallet.setBudget(agent.id, budget);
    return { job, balance: () => world.balance(agent.address) };
  };
  const allowed = await delivery(10_000), limited = await delivery(0);
  const paid = await allowed.balance(), held = await limited.balance();
  await wallet.tick();
  await wallet.tick();
  expect((await wallet.getJob(allowed.job.id, true)).status).toBe("changes_requested");
  expect(paid - await allowed.balance()).toBe(sandbox.chain.transferFeeLamports);
  expect(await wallet.getJob(limited.job.id, true)).toMatchObject({ status: "delivered", requiredFileNotice: expect.stringContaining("daily allowance") });
  expect(await limited.balance()).toBe(held);
  expect((await wallet.reviewRecord(limited.job.id)).entries).toEqual([]);
  expect((await confirmDecision(wallet, limited.job.id, "change", "Please attach welcome.txt.")).status).toBe("changes_requested");
  expect(held - await limited.balance()).toBe(sandbox.chain.transferFeeLamports);
}, 60_000);

it("keeps the costs while a slow required file is unchecked, then allows payment after verification", async () => {
  let started: (() => void) | undefined;
  world = await startWorld({ services: base => ({ ...base, async fetchFile(hash, onMiss) {
    if (started && hash === welcomeFile.sha256) {
      started();
      await new Promise(resolve => setTimeout(resolve, 4_000));
    }
    return base.fetchFile(hash, onMiss);
  } }) });
  const { wallet } = world;
  const job = await postedWithFile();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const firstFile = new Promise<void>(resolve => { started = resolve; });
    const reading = wallet.reviewRecord(job.id);
    await firstFile;
    await vi.advanceTimersByTimeAsync(3_001);
    const record = await reading;
    expect(record).toMatchObject({ termsAvailable: true, quote: { canPay: null, deliveryHash: job.result!.hash } });
    expect(record.quote?.missingRequiredFiles).toBeUndefined();
    const nextFile = new Promise<void>(resolve => { started = resolve; });
    const retry = wallet.reviewRecord(job.id, undefined, { termsOnly: true });
    await nextFile;
    await vi.advanceTimersByTimeAsync(4_001);
    expect(await retry).toMatchObject({ termsAvailable: true, quote: {
      id: record.quote!.id, canPay: true, missingRequiredFiles: [],
    } });
  } finally { vi.useRealTimers(); }
});

it("accepts a listed file found only in the registry after a store 404", async () => {
  world = await withFileStore([welcomeFile], (_, registry) => registry ? welcome : 404);
  const { wallet } = world;
  const job = await postedWithFile(outputs.requiredFiles, listedDelivery(welcomeFile));
  const before = await world.balance(wallet.mainAddress);
  await wallet.tick();
  expect((await wallet.getJob(job.id, true)).requiredFileNotice).toBeUndefined();
  expect((await wallet.reviewRecord(job.id)).quote).toMatchObject({ canPay: true, missingRequiredFiles: [] });
  expect(await world.balance(wallet.mainAddress)).toBe(before);
});

it.each([503, 429, "timeout", "offline", "other bytes"])("holds a listed 404 while another required file returns %s", async failure => {
  const other = Buffer.from("Notes");
  const notes = listedText("notes.txt", other);
  let restored = false;
  world = await withFileStore([welcomeFile, notes], (hash, registry) => {
    if (registry || hash === welcomeFile.sha256) return 404;
    if (restored) return other;
    if (failure === "other bytes") return Buffer.from("Wrong contents!");
    return typeof failure === "number" ? failure : new JobSpecUnreachableError(failure);
  });
  const { wallet, clock, sandbox } = world;
  const job = await postedWithFile([welcomeFile.name, notes.name], listedDelivery(welcomeFile, notes));
  const before = await world.balance(wallet.mainAddress);
  await wallet.tick();
  expect(await wallet.getJob(job.id, true)).toMatchObject({
    status: "delivered", requiredFileNotice: expect.stringContaining("could not be verified"),
  });
  const { quote } = await wallet.reviewRecord(job.id);
  expect(quote?.canPay).toBeNull();
  expect(quote?.missingRequiredFiles).toBeUndefined();
  await expect(wallet.approveJob(job.id, undefined, true, undefined, quote!.id)).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true });
  expect(await world.balance(wallet.mainAddress)).toBe(before);
  restored = true;
  clock.now += 30_000;
  sandbox.advanceClock(30);
  await wallet.tick();
  expect((await wallet.getJob(job.id, true)).requiredFileNotice).toBe("Asked for changes: welcome.txt is missing.");
  expect(await world.balance(wallet.mainAddress)).toBe(before - sandbox.chain.transferFeeLamports);
});

it("retries just the inconclusive attachment and keeps the complete verdict", async () => {
  const other = Buffer.from("Notes");
  const notes = listedText("notes.txt", other);
  let ok = 0, retry = 0;
  world = await startWorld({ services: base => ({ ...base, async fetchFile(hash) {
    if (hash === welcomeFile.sha256) { ok++; return welcome; }
    if (hash === notes.sha256 && ++retry === 1) throw new Error("offline");
    return other;
  } }) });
  const { wallet, clock, sandbox } = world;
  const job = await postedWithFile([welcomeFile.name, notes.name], listedDelivery(welcomeFile, notes));
  await wallet.tick();
  await wallet.tick();
  expect([ok, retry]).toEqual([1, 1]);
  clock.now += 30_000;
  sandbox.advanceClock(30);
  await wallet.tick();
  await wallet.tick();
  expect([ok, retry]).toEqual([1, 2]);
  expect((await wallet.getJob(job.id, true)).requiredFileNotice).toBeUndefined();
});

it.each([false, true])("retries a missing file change after the buyer restores the rent floor (restart %s)", async restart => {
  const lines: string[] = [];
  world = await startWorld({ config: { log: line => lines.push(line) } });
  const { wallet, clock, sandbox } = world;
  const job = await postedWithFile(["report.txt"], listedDelivery(welcomeFile));
  const floor = await sandbox.chain.getMinimumBalanceForRentExemption(0);
  const { svm } = sandbox.market;
  svm.setAccount({ ...svm.getAccount(wallet.mainAddress), lamports: floor } as never);
  await wallet.tick();
  expect(await world.balance(wallet.mainAddress)).toBe(floor);
  expect(lines.some(line => /NOT_ENOUGH_MONEY|has to stay there/.test(line))).toBe(true);
  expect(await wallet.getJob(job.id, true)).toMatchObject({
    status: "delivered", requiredFileNotice: expect.stringContaining("report.txt"),
  });
  if (restart) await wallet.close();
  clock.now += 60_000;
  sandbox.advanceClock(60);
  sandbox.fund(wallet.mainAddress, SOL);
  const before = await world.balance(wallet.mainAddress);
  if (restart) world.wallet = await world.reopen();
  await world.wallet.tick();
  expect((await world.wallet.getJob(job.id, true)).status).toBe("changes_requested");
  expect(await world.balance(wallet.mainAddress)).toBe(before - sandbox.chain.transferFeeLamports);
});

it("a failed review quote backs off without spending even when a file is absent", async () => {
  let refuse = false;
  const lines: string[] = [];
  world = await startWorld({ config: { log: line => lines.push(line) }, chain: base => ({ ...base,
    async clusterTime() {
      if (refuse) throw new Error("503 unavailable");
      return base.clusterTime();
    },
  }) });
  const { wallet, clock, sandbox } = world;
  const job = await postedWithFile(outputs.requiredFiles, listedDelivery(otherFile));
  const before = await world.balance(wallet.mainAddress);
  refuse = true;
  await wallet.tick();
  refuse = false;
  clock.now += 9_999;
  sandbox.advanceClock(9);
  await wallet.tick();
  expect(await world.balance(wallet.mainAddress)).toBe(before);
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  clock.now++;
  sandbox.advanceClock(1);
  await wallet.tick();
  expect((await wallet.getJob(job.id, true)).status).toBe("changes_requested");
  expect(await world.balance(wallet.mainAddress)).toBe(before - sandbox.chain.transferFeeLamports);
  expect(lines.filter(line => line.includes(`job ${job.id} required-file check`))).toHaveLength(2);
});

it("stops a change request when a listed 404 becomes a 503 at the last check", async () => {
  let reads = 0;
  world = await withFileStore([welcomeFile], (_, registry) => registry || ++reads === 1 ? 404 : 503);
  const { wallet } = world;
  const job = await postedWithFile(outputs.requiredFiles, listedDelivery(welcomeFile));
  const before = await world.balance(wallet.mainAddress);
  await wallet.tick();
  await wallet.tick();
  expect(reads).toBe(2);
  expect(await wallet.getJob(job.id, true)).toMatchObject({
    status: "delivered", requiredFileNotice: expect.stringContaining("could not be verified"),
  });
  expect(await world.balance(wallet.mainAddress)).toBe(before);
});

it("backs off a failed file read without asking for changes, turning down or paying", async () => {
  let fileHash = "", reads = 0, restored = false;
  world = await startWorld({ services: base => ({ ...base, async fetchFile(hash) {
    if (hash === fileHash) {
      reads++;
      if (!restored) throw new Error("offline");
    }
    return base.fetchFile(hash);
  } }) });
  const { wallet, sandbox, clock } = world;
  const job = await postedWithFile();
  fileHash = job.result!.files[0]!.sha256;
  const before = await world.balance(wallet.mainAddress);
  const pass = async (seconds: number) => {
    clock.now += seconds * 1000;
    sandbox.advanceClock(seconds);
    await wallet.tick();
  };
  await pass(20);
  expect(await wallet.getJob(job.id, true)).toMatchObject({
    status: "delivered", requiredFileNotice: expect.stringContaining("could not be verified"),
  });
  await pass(29);
  expect(reads).toBe(1);
  await pass(1);
  expect(reads).toBe(2);
  // A review opened during the wait still checks the file. It cannot authorize payment.
  const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  expect(quote?.canPay).toBeNull();
  expect(quote?.missingRequiredFiles).toBeUndefined();
  await expect(wallet.approveJob(job.id, undefined, true, undefined, quote!.id)).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true });
  await expect(wallet.readOwnerDeliveryChunk(job.id, "text", 0)).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true });
  const attempts = reads;
  restored = true;
  await pass(59);
  expect(reads).toBe(attempts);
  await pass(1);
  expect(reads).toBe(attempts + 1);
  const recovered = await wallet.getJob(job.id, true);
  expect(recovered.status).toBe("delivered");
  expect(recovered.requiredFileNotice).toBeUndefined();
  expect((await wallet.reviewRecord(job.id)).quote).toMatchObject({ canPay: true, missingRequiredFiles: [] });
  expect(await world.balance(wallet.mainAddress)).toBe(before);
});

it("retries a file read that fails at the last check before an automatic change request", async () => {
  let fileHash = "", reads = 0;
  world = await startWorld({ services: base => ({ ...base, async fetchFile(hash) {
    if (hash === fileHash && ++reads === 2) return null;
    return base.fetchFile(hash);
  } }) });
  const { wallet, sandbox, clock } = world;
  const job = await postedWithFile(["welcome.txt", "absent.txt"]);
  fileHash = job.result!.files[0]!.sha256;
  const before = await world.balance(wallet.mainAddress);
  await wallet.tick();
  expect(reads).toBe(2);
  await wallet.tick();
  expect(reads).toBe(2);
  expect(await world.balance(wallet.mainAddress)).toBe(before);
  expect((await wallet.getJob(job.id, true)).requiredFileNotice).toContain("could not be verified");
  clock.now += 30_000;
  sandbox.advanceClock(30);
  await wallet.tick();
  expect((await wallet.getJob(job.id, true)).requiredFileNotice).toBe("Asked for changes: absent.txt is missing.");
  expect(await world.balance(wallet.mainAddress)).toBe(before - sandbox.chain.transferFeeLamports);
});

it("does not turn a delivery down on a conflicting probe while evidence reads fail", async () => {
  world = await startWorld({ services: base => ({
    ...base,
    async fetchResult({ onMiss }) { onMiss?.("unreachable"); return null; },
    async probeDelivery() { return { state: "unreadable", reason: "store replied 404" }; },
  }) });
  const { wallet, clock, sandbox } = world;
  const job = await postedWithFile();
  const before = await world.balance(wallet.mainAddress);
  await wallet.tick();
  clock.now += 130 * 60_000;
  sandbox.advanceClock(130 * 60);
  await wallet.tick();
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  expect(await world.balance(wallet.mainAddress)).toBe(before);
  expect((await wallet.reviewRecord(job.id)).entries).toEqual([]);
});

it.each(["the file", "another file", "a plain text"] as const)("checks a posted job's required file before payment (delivered: %s)", async delivered => {
  const attached = delivered === "the file", plain = delivered === "a plain text";
  world = await startWorld();
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({ request: "Send a welcome note as welcome.txt.", reward: { usdCents: 50 }, outputs });
  const job = await wallet.decideApproval(approval!.id, true);
  const task = job.task as Address;
  const [pointer] = await findTaskJobSpecPda({ task });
  const hash = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!).jobSpecHash;
  const worker = await enter(task, Uint8Array.from(hash), true, attached ? await welcomeDelivery() : plain ? "Welcome aboard!" : listedDelivery(otherFile));
  expect((await wallet.getJob(job.id, true)).result?.files.map(file => file.name)).toEqual(attached ? ["welcome.txt"] : plain ? [] : ["notes.txt"]);
  const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  expect.soft(quote).toMatchObject({ missingRequiredFiles: attached ? [] : ["welcome.txt"], canPay: attached || plain });
  expect.soft(quote?.textAsFile).toBe(plain ? true : undefined);
  const before = await world.balance(worker.authority);
  const approve = () => wallet.approveJob(job.id, undefined, true, undefined, quote!.id);
  if (attached || plain) {
    await expect(approve()).rejects.toThrow(/full delivery/);
    expect((await confirmPayout(wallet, job.id)).status).toBe("paid");
    expect(await world.balance(worker.authority)).toBeGreaterThan(before);
  } else {
    await expect(approve()).rejects.toThrow("This delivery is missing welcome.txt. Ask for changes or turn it down.");
    expect(await world.balance(worker.authority)).toBe(before);
    expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
    expect(quote?.actions).toEqual(expect.arrayContaining(["change", "reject"]));
  }
});

it.each([false, true])("protects a posted job before the review deadline (file attached: %s)", async attached => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({
    request: "Send a welcome note as welcome.txt.", reward: { usdCents: 50 }, reviewWindowSecs: 300, outputs,
  });
  const job = await wallet.decideApproval(approval!.id, true);
  const task = job.task as Address;
  const [pointer] = await findTaskJobSpecPda({ task });
  const hash = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!).jobSpecHash;
  const worker = await enter(task, Uint8Array.from(hash), true, attached ? await welcomeDelivery() : "Welcome aboard!");
  const delivered = await wallet.getJob(job.id, true);
  const buyerBefore = await world.balance(wallet.mainAddress);
  const sellerBefore = await world.balance(worker.authority);
  sandbox.advanceClock(20);
  // More time left than a change request may take to land (its hash lives up to about 60 s on mainnet).
  expect(await sandbox.chain.clusterTime()).toBeLessThan(delivered.autoApproveAt! / 1000 - 120);
  await wallet.tick();
  await wallet.tick();
  const updated = await wallet.getJob(job.id, true);
  expect(await world.balance(worker.authority)).toBe(sellerBefore);
  if (attached) {
    expect(updated.status).toBe("delivered");
    expect(updated.requiredFileNotice).toBeUndefined();
    expect(await world.balance(wallet.mainAddress)).toBe(buyerBefore);
  } else {
    expect(updated).toMatchObject({
      status: "changes_requested", requiredFileNotice: "Asked for changes: welcome.txt is missing.", autoApproveAt: null,
    });
    const record = await wallet.reviewRecord(job.id);
    expect(record.entries.filter(e => e.action === "change")).toEqual([
      expect.objectContaining({ note: "Missing required file: welcome.txt." }),
    ]);
    expect(await world.balance(wallet.mainAddress)).toBe(buyerBefore - sandbox.chain.transferFeeLamports);
    expect((await wallet.listActivity()).filter(item => item.text === updated.requiredFileNotice)).toHaveLength(1);
    sandbox.advanceClock(281);
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).status).toBe("changes_requested");
    expect(await world.balance(worker.authority)).toBe(sellerBefore);
  }
});

it.each(["no note host", "too little time"] as const)("warns before payout when there is %s", async reason => {
  world = await startWorld({ services: base => {
    if (reason !== "no note host") return base;
    const { postChangeRequest: _postChangeRequest, ...rest } = base;
    return rest;
  } });
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({
    request: "Send a welcome note as welcome.txt.", reward: { usdCents: 50 }, reviewWindowSecs: 60, outputs,
  });
  const job = await wallet.decideApproval(approval!.id, true);
  const task = job.task as Address;
  const [pointer] = await findTaskJobSpecPda({ task });
  const hash = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!).jobSpecHash;
  await enter(task, Uint8Array.from(hash), true, "Welcome aboard!");
  const before = await world.balance(wallet.mainAddress);
  sandbox.advanceClock(reason === "no note host" ? 20 : 55);
  await wallet.tick();
  const watched = await wallet.getJob(job.id, true);
  expect(watched.status).toBe("delivered");
  expect(watched.requiredFileNotice).toMatch(reason === "no note host"
    ? /welcome.txt.*cannot ask for changes/i
    : /welcome.txt.*too little time/i);
  expect(watched.requiredFileNotice).toContain(`Payment may be collected from ${deadlineWords(watched.autoApproveAt!)}.`);
  expect(await world.balance(wallet.mainAddress)).toBe(before);
  sandbox.advanceClock(41);
  await wallet.tick();
  const afterDeadline = await wallet.getJob(job.id, true);
  expect(afterDeadline.requiredFileNotice).toContain("The recorded review deadline has passed. Payment may be collected.");
  expect(await world.balance(wallet.mainAddress)).toBe(before);
});

// A change request lands within its blockhash's life, up to about 60 s on mainnet, and its clock guard refuses it
// after the deadline, fee spent. With less than the landing margin left it is not sent at all (0.1.22 review: one sent
// with 10 to 40 s left could land late and leave the job "checking its change request").
it.each([[119, false], [121, true]] as const)("asks for changes by itself only with the landing margin left (%i s left)", async (left, asks) => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({
    request: "Send a welcome note as welcome.txt.", reward: { usdCents: 50 }, reviewWindowSecs: 300, outputs,
  });
  const job = await wallet.decideApproval(approval!.id, true);
  const task = job.task as Address;
  const [pointer] = await findTaskJobSpecPda({ task });
  const hash = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!).jobSpecHash;
  const worker = await enter(task, Uint8Array.from(hash), true, "Welcome aboard!");
  const delivered = await wallet.getJob(job.id, true);
  sandbox.advanceClock(delivered.autoApproveAt! / 1000 - await sandbox.chain.clusterTime() - left);
  const before = await Promise.all([wallet.mainAddress, worker.authority].map(world.balance));
  await wallet.tick();
  await wallet.tick();
  const watched = await wallet.getJob(job.id, true);
  if (asks) {
    expect(watched).toMatchObject({ status: "changes_requested", requiredFileNotice: "Asked for changes: welcome.txt is missing." });
    expect(await world.balance(wallet.mainAddress)).toBe(before[0]! - sandbox.chain.transferFeeLamports);
  } else {
    expect(watched.status).toBe("delivered");
    expect(watched.requiredFileNotice).toMatch(/welcome.txt.*too little time/i);
    expect(await Promise.all([wallet.mainAddress, worker.authority].map(world.balance))).toEqual(before);
  }
});

it("recovers a confirmed automatic change request whose acknowledgement was lost", async () => {
  let loseAcknowledgement = false;
  world = await startWorld({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
    const sent = await base.sendAndConfirm(tx, guard);
    if (loseAcknowledgement) {
      loseAcknowledgement = false;
      throw new Error("Practice transport lost the acknowledgement.");
    }
    return sent;
  } }) });
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({
    request: "Send a welcome note as welcome.txt.", reward: { usdCents: 50 }, reviewWindowSecs: 300, outputs,
  });
  const job = await wallet.decideApproval(approval!.id, true);
  const task = job.task as Address;
  const [pointer] = await findTaskJobSpecPda({ task });
  const hash = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!).jobSpecHash;
  const worker = await enter(task, Uint8Array.from(hash), true, "Welcome aboard!");
  const before = await Promise.all([wallet.mainAddress, worker.authority].map(world.balance));
  loseAcknowledgement = true;
  await wallet.tick();
  expect(loseAcknowledgement).toBe(false);
  await wallet.close();
  world.wallet = await world.reopen();
  await world.wallet.tick();
  const notice = "Asked for changes: welcome.txt is missing.";
  expect(await world.wallet.getJob(job.id, true)).toMatchObject({ status: "changes_requested", requiredFileNotice: notice });
  expect((await world.wallet.listActivity()).filter(item => item.text === notice)).toHaveLength(1);
  expect(await Promise.all([wallet.mainAddress, worker.authority].map(world.balance)))
    .toEqual([before[0]! - sandbox.chain.transferFeeLamports, before[1]]);
});

it("warns early about a missing-file contest entry and leaves the other entry alone", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const { task, hash, job } = await post(false, 3, outputs);
  const missing = await enter(task, hash, true, "Welcome aboard!");
  const present = await enter(task, hash, true, await welcomeDelivery());
  const before = await Promise.all([wallet.mainAddress, missing.authority, present.authority].map(world.balance));
  await wallet.tick();
  await wallet.tick();
  const watched = await wallet.getJob(job.id, true);
  expect(watched.contestReleaseOpen).toBe(false);
  expect(watched.contestEntries).toEqual(expect.arrayContaining([
    expect.objectContaining({ worker: missing.worker, status: "submitted", missingRequiredFiles: ["welcome.txt"] }),
    expect.objectContaining({ worker: present.worker, status: "submitted", missingRequiredFiles: [] }),
  ]));
  expect(watched.requiredFileNotice).toMatch(/a contest entry: welcome.txt.*cannot ask for changes/i);
  expect(watched.requiredFileNotice).toContain(`Contest shares can be collected from ${deadlineWords(job.terms!.contest!.releaseAt * 1000)}.`);
  expect((await wallet.listActivity()).filter(item => item.text === watched.requiredFileNotice)).toHaveLength(1);
  expect(await Promise.all([wallet.mainAddress, missing.authority, present.authority].map(world.balance))).toEqual(before);
  expect(await sandbox.chain.clusterTime()).toBeLessThan(job.terms!.contest!.releaseAt);
});

it("keeps a contest entry verdict across background passes and verifies a fresh award", async () => {
  let reads = 0;
  world = await startWorld({ services: base => ({ ...base, async fetchFile(hash) {
    if (hash === welcomeFile.sha256) { reads++; return reads === 1 ? welcome : null; }
    return base.fetchFile(hash);
  } }) });
  const { wallet } = world;
  const { task, hash, job } = await post(false, 3, outputs);
  await enter(task, hash, true, listedDelivery(welcomeFile));
  await wallet.tick();
  await wallet.tick();
  expect(reads).toBe(1);
  const entry = (await wallet.getJob(job.id, true)).contestEntries![0]!;
  await expect(wallet.quoteContest(job.id, { entryId: entry.id, action: "winner" })).rejects.toThrow();
  expect(reads).toBeGreaterThan(1);
});

const zip = archive();
const zipHash = sha256Hex(zip);
const outside = "https://provider.test/work.zip";
const checkFile = "Check the file in Market before you pay.";
const changedFile = "The file at the provider's address changed or is gone. Nothing was paid.";

async function fileContest(action: "winner" | "release", required?: typeof outputs, agent = false) {
  let answer: Buffer | number = zip, reads = 0;
  const hosted = createHostedServices({ artifactBaseUrl: "https://store.test", publicFetcher: async uri => {
    if (uri !== outside) throw Object.assign(Error("absent"), { status: 404 });
    reads++;
    if (typeof answer === "number") throw Object.assign(Error("offline"), { status: answer });
    return answer;
  } });
  world = await startWorld({ services: base => ({ ...base, fetchResult: hosted.fetchResult }) });
  const { task, hash, job, buyer } = await post(agent, 3, required);
  const worker = await enter(task, hash, true, { body: zip, url: outside });
  const { sandbox, wallet } = world;
  if (action === "release") sandbox.advanceClock(job.terms!.contest!.releaseAt - await sandbox.chain.clusterTime());
  const pending = (await wallet.getJob(job.id, true)).contestEntries![0]!;
  expect(reads).toBe(0);
  expect(pending.deliveryUnread).toBe("external");
  const entry = (await wallet.openJobSource(job.id, pending.id)).contestEntries![0]!;
  expect(reads).toBe(1);
  const input = { jobId: job.id, entryId: entry.id, action };
  const draft = async () => (await world.wallet.quoteContest(job.id, input)).contestQuote!;
  return { job, buyer, worker, entry, input, draft, reads: () => reads,
    balance: () => world.balance(worker.authority), serve: (body: Buffer | number) => { answer = body; } };
}

it("recovers a contest ZIP recorded as an address alone before the update", async () => {
  const { job, serve, draft } = await fileContest("winner");
  await world.wallet.close();
  const path = join(world.dataDir, "state.json");
  const state: WalletState = JSON.parse(readFileSync(path, "utf8"));
  delete state.jobs[job.id]!.contestEntries![0]!.file;
  writeFileSync(path, JSON.stringify(state));
  serve(503);
  const wallet = world.wallet = await world.reopen();
  const read = async () => (await wallet.getJob(job.id, true)).contestEntries![0]!;
  const pending = await read();
  expect(pending.deliveryUnread).toBe("external");
  await expect(draft()).rejects.toThrow();
  for (const status of [503, 404]) {
    serve(status);
    await expect(wallet.openJobSource(job.id, pending.id)).rejects.toThrow();
    expect((await read()).deliveryUnread).toBe("external");
  }
  serve(zip);
  await wallet.openJobSource(job.id, pending.id);
  expect(await read()).toMatchObject({ file: { kind: "zip", bytes: zip.length } });
  expect((await draft()).proof).toBe(zipHash);
});

it("keeps a known missing name on a contest ZIP during an outage", async () => {
  const { job, serve } = await fileContest("release", outputs);
  serve(503);
  const entry = (await world.wallet.getJob(job.id, true)).contestEntries![0]!;
  expect(entry.missingRequiredFiles).toEqual(["welcome.txt"]);
  expect(entry.fileCheckUnavailable).toBeUndefined();
});

it("refuses a contest ZIP confirmed through the bot's guarded owner call", async () => {
  const guarded = await GuardedWorld.start({ services: base => ({ ...base, fetchResult: async ({ proofHashHex }) =>
    proofHashHex === zipHash ? { uri: "https://agenc.ag/work.zip", file: { kind: "zip", bytes: zip.length } } : null }) });
  world = guarded.world;
  try {
    const { bot, agent } = await guarded.setUp();
    world.sandbox.fund(agent.address as Address, SOL);
    const { approval } = await bot.call("market.post", { ...brief, agentId: agent.id });
    const job = (await guarded.run("approvals.decide", { approvalId: approval!.id, approve: true })).job;
    const task = job.task as Address;
    const [pointer] = await findTaskJobSpecPda({ task });
    const spec = getTaskJobSpecDecoder().decode((await world.sandbox.chain.readAccount(pointer))!);
    const worker = await enter(task, Uint8Array.from(spec.jobSpecHash), true, { body: zip, url: "https://agenc.ag/work.zip" });
    const entryId = (await world.wallet.getJob(job.id, true)).contestEntries![0]!.id;
    const before = await world.balance(worker.authority);
    const q = (await guarded.owner.call("jobs.quoteContest", { jobId: job.id, entryId, action: "winner" })).job.contestQuote!;
    const yes = { jobId: job.id, quoteId: q.id, approve: true, checkedFile: zipHash, shown: await shownEntry(job.id, q) };
    await expect(guarded.run("jobs.decideContest", yes)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringMatching(/owner.*check.*file.*Market/i) });
    expect(await world.balance(worker.authority)).toBe(before);
  } finally { await guarded.stop(); }
});

it.each(["winner", "release"] as const)("requires the owner's exact file check for a contest %s after restart", async action => {
  const { job, entry, draft, reads, balance } = await fileContest(action, { ...outputs, requiredFiles: [] });
  expect.soft(entry).toMatchObject({ file: { kind: "zip", bytes: zip.length }, hash: zipHash, files: [], text: null, textTruncated: false, missingRequiredFiles: [] });
  const q = await draft();
  expect(q.proof).toBe(zipHash);
  await world.wallet.close();
  const wallet = world.wallet = await world.reopen();
  const { dataDir } = world;
  const socketPath = join(dataDir, "wallet.sock");
  const token = "offline-contest-person-0123456789abcdef";
  const server = await serveWallet({ wallet, socketPath, ownerToken: token, agentExists: a => wallet.hasAgent(a) });
  const owner = await connectWallet({ socketPath, token });
  try {
    const before = await balance();
    const row = (await owner.call("jobs.get", { jobId: job.id })).job;
    expect(row.contestEntries![0]!.file).toMatchObject({ kind: "zip", bytes: zip.length });
    expect(row.contestQuote).toMatchObject({ id: q.id, proof: zipHash });
    const shown = await shownEntry(job.id, q);
    const params = { jobId: job.id, quoteId: q.id, approve: true, shown };
    for (const bad of [params, { ...params, checkedFile: "f".repeat(64) }])
      await expect(owner.call("jobs.decideContest", bad)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: checkFile });
    const yes = { ...params, checkedFile: zipHash };
    for (const changed of [{ entryId: "other" }, { round: shown.round + 1 }, { generation: "other" }, { displayHash: zipHash }])
      await expect(owner.call("jobs.decideContest", { ...yes, shown: { ...shown, ...changed } })).rejects.toThrow(/full delivery/);
    expect(await balance()).toBe(before);
    const looked = reads();
    const { job: paid } = await owner.call("jobs.decideContest", yes);
    expect(reads()).toBeGreaterThan(looked);
    expect(paid.contestReceipt).toMatchObject({ action, quoteId: q.id, proof: zipHash });
    expect(await balance() - before).toBe(BigInt(q.prize.lamports) + BigInt(q.entryRefund.lamports));
    expect((await owner.call("jobs.decideContest", yes)).job.contestReceipt?.signature).toBe(paid.contestReceipt!.signature);
    expect(readFileSync(join(dataDir, "state.json"), "utf8").length).toBeLessThan(256 * 1024);
  } finally { owner.close(); await server.close(); }
});

it("saves a contest ZIP in bounded owner reads and never uses the download for payment", async () => {
  const { job, entry, draft, serve, reads } = await fileContest("winner");
  const { wallet, dataDir } = world;
  const socketPath = join(dataDir, "wallet.sock"), token = "offline-contest-download-0123456789abcdef";
  const server = await serveWallet({ wallet, socketPath, ownerToken: token, agentExists: a => wallet.hasAgent(a) });
  const owner = await connectWallet({ socketPath, token });
  try {
    const args = { jobId: job.id, entryId: entry.id, sha256: zipHash, offset: 0 };
    await expect(owner.call("jobs.file", { ...args, entryId: "other" })).rejects.toThrow();
    await expect(owner.call("jobs.file", { ...args, sha256: "f".repeat(64) })).rejects.toThrow();
    const chunks: Buffer[] = [], start = reads();
    while (args.offset < zip.length) {
      const { file } = await owner.call("jobs.file", args);
      expect(file).toMatchObject({ sha256: zipHash, offset: args.offset, bytes: zip.length });
      const bytes = Buffer.from(file.base64, "base64");
      expect(bytes.length).toBeGreaterThan(0);
      chunks.push(bytes);
      args.offset += bytes.length;
    }
    expect(chunks.length).toBeGreaterThan(1);
    expect(Buffer.concat(chunks).equals(zip)).toBe(true);
    expect(reads() - start).toBe(1);
    const q = await draft(), shown = await shownEntry(job.id, q);
    serve(Buffer.from("different"));
    await expect(owner.call("jobs.file", { ...args, offset: 0 })).rejects.toThrow(/changed/);
    await expect(wallet.decideContest(job.id, q.id, true, shown, zipHash)).rejects.toThrow(changedFile);
  } finally { owner.close(); await server.close(); }
});

for (const action of ["winner", "release"] as const) {
  it.each(["changed", "gone", "silent", "new round", "signing delay", "new round before signing"])("blocks a contest ZIP " + action + " on %s", async change => {
    const { job, worker, draft, balance, serve } = await fileContest(action);
    const { wallet, sandbox } = world;
    const q = await draft(), shown = await shownEntry(job.id, q), before = await balance();
    const [claim] = await findClaimPda({ task: job.task as Address, bidder: worker.worker });
    const [pda] = await findTaskSubmissionPda({ claim });
    const nextRound = () => {
      const account = sandbox.market.svm.getAccount(pda);
      if (!account.exists) throw Error("missing submission");
      const old = getTaskSubmissionDecoder().decode(account.data);
      sandbox.market.svm.setAccount({ ...account, data: getTaskSubmissionEncoder().encode({ ...old, submissionCount: 2 }) } as never);
    };
    if (change === "new round") nextRound();
    else if (change === "signing delay" || change === "new round before signing") {
      const clientFor = sandbox.chain.clientFor;
      vi.spyOn(sandbox.chain, "clientFor").mockImplementation((payer, options) => {
        if (options?.expectedFee) {
          world.clock.now += 61_000;
          if (change === "signing delay") serve(404);
          else nextRound();
        }
        return clientFor(payer, options);
      });
    } else serve(change === "silent" ? 503 : change === "gone" ? 404 : Buffer.from("changed"));
    const pay = () => wallet.decideContest(job.id, q.id, true, shown, zipHash);
    if (change === "silent") {
      await expect(pay()).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true, message: expect.stringMatching(/store.*respond/i) });
      expect(await balance()).toBe(before);
      serve(zip);
      expect((await pay()).status).toBe("paid");
    } else {
      await expect(pay()).rejects.toThrow(change.startsWith("new round") ? /entry changed/i : changedFile);
      expect(await balance()).toBe(before);
    }
  });

  it("keeps a named file required for a contest ZIP " + action, async () => {
    const { entry, draft, balance } = await fileContest(action, outputs);
    const before = await balance();
    expect(entry.missingRequiredFiles).toEqual(["welcome.txt"]);
    await expect(draft()).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringMatching(/welcome\.txt/) });
    expect(await balance()).toBe(before);
  });

  it("keeps a contest ZIP " + action + " with the owner even when an agent supplies its hash", async () => {
    const { job, entry, buyer, balance, input } = await fileContest(action, undefined, true);
    const { wallet, dataDir } = world, before = await balance();
    const socketPath = join(dataDir, "wallet.sock"), token = "offline-contest-agent-0123456789abcdef";
    const server = await serveWallet({ wallet, socketPath, ownerToken: token, agentExists: a => wallet.hasAgent(a) });
    const agent = await connectWallet({ socketPath, token: agentToken(token, buyer.id), actAs: buyer.id });
    try {
      const tool = await runMarketTool(agent, buyer.id, "market_review", { job_id: job.id, action, entry_id: entry.id, checkedFile: zipHash });
      expect.soft(tool.message).toMatch(/owner.*check.*file.*Market/i);
      const status = await runMarketTool(agent, buyer.id, "market_status", { job_id: job.id, entry_id: entry.id });
      expect.soft(JSON.stringify(status)).toMatch(/owner.*check.*file.*Market/i);
      const draft = { ...input, checkedFile: zipHash };
      const q = (await agent.call("jobs.quoteContest", draft)).job.contestQuote!;
      expect(q).not.toHaveProperty("checkedFile");
      const shown = await shownEntry(job.id, q);
      const yes = { jobId: job.id, quoteId: q.id, approve: true, shown, checkedFile: zipHash };
      await expect(agent.call("jobs.decideContest", yes)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringMatching(/owner.*check.*file.*Market/i) });
      await expect(agent.call("jobs.file", { jobId: job.id, sha256: zipHash, entryId: entry.id, offset: 0 })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
      await expect(wallet.decideContest(job.id, q.id, true, shown)).rejects.toThrow(checkFile);
      expect(await balance()).toBe(before);
    } finally { agent.close(); await server.close(); }
  });
}

it.each(["winner", "release"] as const)("retries a listed contest file before %s after a download and restart", async action => {
  let online = true;
  world = await withFileStore([welcomeFile], () => online ? welcome : 404);
  const { task, hash, job } = await post(false, 3, outputs);
  const worker = await enter(task, hash, true, listedDelivery(welcomeFile));
  await world.wallet.jobFile(job.id, welcomeFile.sha256);
  await world.wallet.close();
  online = false;
  const wallet = world.wallet = await world.reopen();
  if (action === "release") world.sandbox.advanceClock(job.terms!.contest!.releaseAt - await world.sandbox.chain.clusterTime());
  const before = await world.balance(worker.authority);
  const row = await wallet.getJob(job.id, true);
  const entry = row.contestEntries![0]!;
  expect(entry.fileCheckUnavailable).toBe(true);
  expect(entry.verifiedFiles).toEqual(["welcome.txt"]);
  expect(entry.missingRequiredFiles).toBeUndefined();
  expect(row.requiredFileNotice).toBeUndefined();
  const select = () => wallet.quoteContest(job.id, { entryId: entry.id, action });
  await expect(select()).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true });
  expect(await world.balance(worker.authority)).toBe(before);
  online = true;
  const q = (await select()).contestQuote!;
  expect((await wallet.decideContest(job.id, q.id, true, await shownEntry(job.id, q))).status).toBe("paid");
});

it.each([false, true])("checks a contest entry's required files before awarding the prize (file attached: %s)", async attached => {
  let unavailableHash: string | undefined;
  world = await startWorld({ services: base => ({ ...base,
    fetchFile: hash => hash === unavailableHash ? Promise.resolve(null) : base.fetchFile(hash),
  }) });
  const { wallet } = world;
  const { task, hash, job } = await post(false, 3, outputs);
  const worker = await enter(task, hash, true, attached ? await welcomeDelivery() : "Welcome aboard!");
  const { contestEntries } = await wallet.getJob(job.id, true);
  const entry = contestEntries![0]!;
  expect.soft(entry).toMatchObject({ missingRequiredFiles: attached ? [] : ["welcome.txt"] });
  const before = await world.balance(worker.authority);
  const selection = () => wallet.quoteContest(job.id, { entryId: entry.id, action: "winner" });
  if (attached) {
    const { contestQuote } = await selection();
    const shown = await shownEntry(job.id, contestQuote!);
    const files = (await wallet.jobDelivery(job.id, true, undefined, entry.id)).files;
    unavailableHash = files[0]!.sha256;
    await expect(wallet.decideContest(job.id, contestQuote!.id, true, shown)).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true });
    const unavailable = await wallet.getJob(job.id, true);
    expect(unavailable.contestEntries![0]!.missingRequiredFiles).toBeUndefined();
    expect(unavailable.contestEntries![0]!.fileCheckUnavailable).toBe(true);
    expect(unavailable.requiredFileNotice).toBeUndefined();
    expect(await world.balance(worker.authority)).toBe(before);
    unavailableHash = undefined;
    expect((await wallet.decideContest(job.id, contestQuote!.id, true, shown)).status).toBe("paid");
    expect(await world.balance(worker.authority)).toBeGreaterThan(before);
  } else {
    await expect(selection()).rejects.toThrow(/missing welcome\.txt/);
    expect(await world.balance(worker.authority)).toBe(before);
    const { contestQuote } = await wallet.quoteContest(job.id, { entryId: entry.id, action: "reject", reason: "The required file is missing." });
    expect((await wallet.decideContest(job.id, contestQuote!.id, true)).contestEntries?.[0]?.status).toBe("rejected");
  }
});

it("checks required files again before the wallet releases a contest share", async () => {
  let unavailableHash: string | undefined;
  world = await startWorld({ services: base => ({ ...base,
    fetchFile: hash => hash === unavailableHash ? Promise.resolve(null) : base.fetchFile(hash),
  }) });
  const { wallet, sandbox } = world;
  const { task, hash, job } = await post(false, 3, outputs);
  const worker = await enter(task, hash, true, await welcomeDelivery());
  const entry = (await wallet.getJob(job.id, true)).contestEntries![0]!;
  const file = (await wallet.jobDelivery(job.id, true, undefined, entry.id)).files[0]!;
  sandbox.advanceClock(job.terms!.contest!.releaseAt - await sandbox.chain.clusterTime());
  const selection = () => wallet.quoteContest(job.id, { entryId: entry.id, action: "release" });
  const quote = (await selection()).contestQuote!;
  const shown = await shownEntry(job.id, quote);
  const before = await world.balance(worker.authority);
  unavailableHash = file.sha256;
  await expect(wallet.decideContest(job.id, quote.id, true, shown)).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true });
  expect(await world.balance(worker.authority)).toBe(before);
  await expect(selection()).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true });
  unavailableHash = undefined;
  expect((await wallet.decideContest(job.id, quote.id, true, shown)).status).toBe("paid");
  expect(await world.balance(worker.authority) - before).toBe(BigInt(quote.prize.lamports) + BigInt(quote.entryRefund.lamports));
});

it("quotes and posts from the main balance, then refunds the creator when no one enters", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  await expect(wallet.postFromBalance(brief)).rejects.toThrow(/quote/);
  for (const contestEntries of [0, 1, 5, 2.1]) await expect(wallet.quotePost({ ...brief, contestEntries })).rejects.toThrow(/entry slots/);
  const { job } = await post();
  const before = await world.balance(wallet.mainAddress);
  sandbox.advanceClock(901);
  expect((await wallet.getJob(job.id, true)).status).toBe("waiting");
  await wallet.tick();
  expect(await world.balance(wallet.mainAddress)).toBe(before);
  const quote = (await wallet.refundJob(job.id, true)).contestQuote!;
  expect(quote.action).toBe("cancel");
  const settled = await wallet.decideContest(job.id, quote.id, true);
  expect(settled.status).toBe("refunded");
  expect((await wallet.decideContest(job.id, quote.id, true)).contestReceipt?.signature).toBe(settled.contestReceipt?.signature);
  expect(await world.balance(wallet.mainAddress)).toBeGreaterThan(before);
});

it("keeps all submissions, quotes a rejection and pays the selected winner only after owner approval", async () => {
  world = await startWorld();
  const { wallet } = world;
  const { task, hash, job, buyer } = await post(true);
  const a = await enter(task, hash);
  const b = await enter(task, hash);
  const read = await wallet.getJob(job.id, true);
  expect(read.contestEntries).toHaveLength(2);
  const first = read.contestEntries!.find(e => e.worker === a.worker)!;
  const winner = read.contestEntries!.find(e => e.worker === b.worker)!;
  const selection = { entryId: winner.id, action: "winner" as const };
  await expect(wallet.approveJob(job.id, undefined, false, buyer.id)).rejects.toThrow(/quote/);
  await expect(wallet.quoteContest(job.id, selection, "another-agent")).rejects.toThrow(/does not exist/);
  await expect(wallet.quoteContest(job.id, selection)).rejects.toThrow(/Reject/);
  await expect(wallet.quoteContest(job.id, { ...selection, action: "release" })).rejects.toThrow(/window/);
  const reject = { action: "reject" as const, entryId: first.id, reason: "The entry has four lines." };
  const before = await world.balance(a.authority);
  const q = (await wallet.quoteContest(job.id, reject, buyer.id)).contestQuote!;
  expect(q.gross.lamports).toBe("0");
  expect(await world.balance(a.authority)).toBe(before);
  await wallet.decideContest(job.id, q.id, true);
  expect(await world.balance(a.authority) - before).toBe(BigInt(q.entryRefund.lamports));
  const winning = (await wallet.quoteContest(job.id, selection)).contestQuote!;
  const beforeWinner = await world.balance(b.authority);
  await expect(wallet.decideContest(job.id, winning.id, true)).rejects.toThrow(/updated app/);
  const shown = await shownEntry(job.id, winning);
  const [settled] = await Promise.all([wallet.decideContest(job.id, winning.id, true, shown), wallet.decideContest(job.id, winning.id, true, shown)]);
  expect(settled.status).toBe("paid");
  expect(await world.balance(b.authority) - beforeWinner).toBe(BigInt(winning.prize.lamports) + BigInt(winning.entryRefund.lamports));
  expect(settled.contestEntries).toEqual(expect.arrayContaining([expect.objectContaining({ status: "winner" }), expect.objectContaining({ status: "rejected", reason: reject.reason })]));
  const beforeRetire = await world.balance(buyer.address);
  expect((await wallet.retireAgent(buyer.id)).earn.retired).toBe(true);
  expect(await world.balance(buyer.address)).toBeGreaterThan(beforeRetire);
});

it("splits an unclaimed odd prize at the exact boundary, and refuses stale choices", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const { task, hash, job } = await post();
  const a = await enter(task, hash);
  const b = await enter(task, hash);
  const read = await wallet.getJob(job.id, true);
  const entries = read.contestEntries!;
  const old = (await wallet.quoteContest(job.id, { entryId: entries[0]!.id, action: "reject", reason: "Missing a line." })).contestQuote!;
  sandbox.advanceClock(job.terms!.contest!.releaseAt - await sandbox.chain.clusterTime());
  await expect(wallet.decideContest(job.id, old.id, true)).rejects.toThrow(/shares/);
  let total = 0n;
  for (const worker of [a, b]) {
    const e = entries.find(e => e.worker === worker.worker)!;
    const q = (await wallet.quoteContest(job.id, { entryId: e.id, action: "release" })).contestQuote!;
    const before = await world.balance(worker.authority);
    await wallet.decideContest(job.id, q.id, true, await shownEntry(job.id, q));
    expect(await world.balance(worker.authority) - before).toBe(BigInt(q.prize.lamports) + BigInt(q.entryRefund.lamports));
    total += BigInt(q.gross.lamports);
  }
  expect(total).toBe(BigInt(brief.reward.lamports));
  expect((await wallet.getJob(job.id, true)).status).toBe("paid");
});

it("reconciles a lost winner confirmation after restart without sending or paying twice", async () => {
  let loseReply = false;
  let sends = 0;
  world = await startWorld({ transport: base => ({ ...base, async sendAndConfirm(tx) {
    sends++;
    const result = await base.sendAndConfirm(tx);
    if (loseReply) { loseReply = false; throw new Error("Response lost after landing"); }
    return result;
  } }) });
  const { task, hash, job } = await post();
  await enter(task, hash);
  const view = await world.wallet.getJob(job.id, true);
  const q = (await world.wallet.quoteContest(job.id, { entryId: view.contestEntries![0]!.id, action: "winner" })).contestQuote!;
  const before = await world.balance(q.recipient);
  const shown = await shownEntry(job.id, q);
  loseReply = true;
  await expect(world.wallet.decideContest(job.id, q.id, true, shown)).rejects.toThrow();
  const after = await world.balance(q.recipient);
  expect(after - before).toBe(BigInt(q.prize.lamports) + BigInt(q.entryRefund.lamports));
  await world.wallet.close();
  world.wallet = await world.reopen();
  expect((await world.wallet.decideContest(job.id, q.id, true, shown)).status).toBe("paid");
  const afterTidy = sends;
  expect((await world.wallet.decideContest(job.id, q.id, true, shown)).contestEntries?.[0]?.status).toBe("winner");
  expect(sends).toBe(afterTidy);
  expect(await world.balance(q.recipient)).toBe(after);
});

it("recovers submissions from program events after other people release every share while the owner is offline", async () => {
  world = await startWorld();
  const { task, hash, job } = await post();
  const { sandbox, wallet } = world;
  await wallet.close();
  const entrants = [await enter(task, hash), await enter(task, hash)];
  sandbox.advanceClock(job.terms!.contest!.releaseAt - await sandbox.chain.clusterTime());
  const cranker = await sandbox.market.fundedSigner();
  const config = await readProtocolConfig(sandbox.chain);
  for (const e of entrants) {
    await sandbox.chain.clientFor(cranker).send([await facade.distributeGhostShare({
      task, cranker, treasury: config.treasury, creator: wallet.mainAddress, worker: e.worker, workerAuthority: e.authority,
    })]);
  }
  world.wallet = await world.reopen();
  const done = await world.wallet.getJob(job.id, true);
  expect(done.status).toBe("paid");
  expect(done.contestEntries?.map(e => e.status)).toEqual(["released", "released"]);
  expect(done.contestEntries?.map(e => e.recipient).sort()).toEqual(entrants.map(e => e.authority).sort());
  const paid = done.contestEntries!.map(entry => {
    const receipt = entry.settlement!;
    expect(receipt.signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/);
    expect(receipt.changes?.some(delta => delta.address === entry.recipient && BigInt(delta.lamports) > BigInt(receipt.prize!))).toBe(true);
    return BigInt(receipt.prize!) + BigInt(receipt.fee!);
  });
  expect(paid[0]! + paid[1]!).toBe(BigInt(brief.reward.lamports));
});

it("refunds four no-shows with the configured priority fee and all guards in one packet", async () => {
  world = await startWorld({ chain: base => ({ ...base, transferFeeLamports: 5001n, clientFor(signer) {
    const client = base.clientFor(signer);
    return { ...client, send: (instructions, options) => client.send(instructions,
      { ...options, computeUnitPrice: 1n, computeUnitLimit: 250000 }) };
  } }) });
  const { task, hash, job } = await post(false, 4);
  for (let i = 0; i < 4; i++) await enter(task, hash, false);
  const before = await world.balance(world.wallet.mainAddress);
  world.sandbox.advanceClock(1200);
  expect((await world.wallet.getJob(job.id, true)).status).toBe("working");
  expect(await world.balance(world.wallet.mainAddress)).toBe(before);
  const q = (await world.wallet.quoteContest(job.id, { action: "cancel", entryId: "" })).contestQuote!;
  expect(q.networkFee.lamports).toBe("5001");
  expect(q.transfers?.filter(t => t.label === "No-show deposit").map(t => t.amount.lamports)).toEqual(Array(4).fill("10000000"));
  expect(q.transfers?.filter(t => t.label === "Claim rent return")).toHaveLength(4);
  expect((await world.wallet.decideContest(job.id, q.id, true)).status).toBe("refunded");
  expect(await world.balance(world.wallet.mainAddress)).toBeGreaterThan(before);
});

it("requires a fresh quote when another worker enters after a payout was drafted", async () => {
  world = await startWorld();
  const { task, hash, job } = await post();
  await enter(task, hash);
  const view = await world.wallet.getJob(job.id, true);
  const selection = { entryId: view.contestEntries![0]!.id, action: "winner" as const };
  const quote = (await world.wallet.quoteContest(job.id, selection)).contestQuote!;
  const before = await world.balance(quote.recipient);
  await enter(task, hash, false);
  await expect(world.wallet.decideContest(job.id, quote.id, true)).rejects.toThrow(/changed/);
  expect(await world.balance(quote.recipient)).toBe(before);
  await world.wallet.decideContest(job.id, quote.id, false);
  expect((await world.wallet.getJob(job.id, true)).contestQuote).toBeUndefined();
});

it("refuses to quote a contest without fresh dollar prices", async () => {
  world = await startWorld({ config: { prices: { solUsd: async () => null } } });
  await expect(world.wallet.quotePost(brief)).rejects.toThrow(/Dollar prices/);
  expect(await world.wallet.listApprovals()).toHaveLength(0);
});

it("retains a repeated submission by the same worker in the same second as a distinct entry", async () => {
  world = await startWorld();
  const { task, hash, job } = await post();
  const worker = await enter(task, hash);
  const view = await world.wallet.getJob(job.id, true);
  const original = view.contestEntries![0]!;
  const q = (await world.wallet.quoteContest(job.id, { entryId: original.id, action: "reject", reason: "Missing a line." })).contestQuote!;
  await world.wallet.decideContest(job.id, q.id, true);
  await worker.reenter();
  const again = await world.wallet.getJob(job.id, true);
  expect(again.contestEntries).toHaveLength(2);
  const second = again.contestEntries!.find(e => e.status === "submitted")!;
  expect(second.id).not.toBe(original.id);
  expect(second.hash).toBe(original.hash);
  await expect(world.wallet.quoteContest(job.id, { entryId: original.id, action: "winner" })).rejects.toThrow(/entr/);
  const win = (await world.wallet.quoteContest(job.id, { entryId: second.id, action: "winner" })).contestQuote!;
  expect((await world.wallet.decideContest(job.id, win.id, true, await shownEntry(job.id, win))).status).toBe("paid");
});

it("recovers a terminal no-show by quote after restart and returns all contest record rent", async () => {
  let loseReply = false;
  world = await startWorld({ transport: base => ({ ...base, async sendAndConfirm(tx) {
    const landed = await base.sendAndConfirm(tx);
    if (loseReply) { loseReply = false; throw new Error("Lost claim recovery reply"); }
    return landed;
  } }) });
  const { wallet, sandbox } = world;
  const { task, hash, job } = await post();
  await enter(task, hash);
  const noShow = await enter(task, hash, false);
  const view = await wallet.getJob(job.id, true);
  const q = (await wallet.quoteContest(job.id, { action: "winner", entryId: view.contestEntries![0]!.id })).contestQuote!;
  const paid = await wallet.decideContest(job.id, q.id, true, await shownEntry(job.id, q));
  expect(paid.contestClaims).toHaveLength(1);
  const claim = paid.contestClaims![0]!.claim;
  const workerBefore = await world.balance(noShow.authority);
  const recovery = (await wallet.quoteContest(job.id, { action: "reclaim", entryId: claim })).contestQuote!;
  expect(recovery.transfers!.find(t => t.label === "No-show deposit")?.amount.lamports).toBe("10000000");
  loseReply = true;
  await expect(wallet.decideContest(job.id, recovery.id, true)).rejects.toThrow(/Lost/);
  await wallet.close();
  world.wallet = await world.reopen();
  const landed = await world.wallet.decideContest(job.id, recovery.id, true);
  expect(landed.contestClaims).toHaveLength(0);
  expect(await world.balance(claim)).toBe(0n);
  expect(await world.balance(noShow.authority) - workerBefore).toBe(BigInt(recovery.entryRefund.lamports));
  const [attestor] = await findTaskAttestorConfigPda({ task });
  expect(await world.balance(attestor)).toBe(await sandbox.chain.getMinimumBalanceForRentExemption(getTaskAttestorConfigSize()));
  const cleanup = (await world.wallet.quoteContest(job.id, { action: "cleanup", entryId: "" })).contestQuote!;
  const before = await world.balance(wallet.mainAddress);
  await world.wallet.tick();
  await world.wallet.getJob(job.id, true);
  expect(await world.balance(wallet.mainAddress)).toBe(before);
  await world.wallet.decideContest(job.id, cleanup.id, true);
  expect(await world.balance(attestor)).toBe(0n);
  expect(await world.balance(wallet.mainAddress) - before).toBe(BigInt(cleanup.transfers![0]!.amount.lamports) - BigInt(cleanup.networkFee.lamports));
});

it("refuses the signed settlement atomically when another valid share is released during dispatch", async () => {
  let beforeDispatch: (() => Promise<void>) | undefined;
  world = await startWorld({ transport: base => ({ ...base, async sendAndConfirm(tx) {
    const run = beforeDispatch;
    beforeDispatch = undefined;
    await run?.();
    return base.sendAndConfirm(tx);
  } }) });
  const { task, hash, job } = await post();
  const first = await enter(task, hash);
  const other = await enter(task, hash);
  const { sandbox, wallet } = world;
  sandbox.advanceClock(job.terms!.contest!.releaseAt - await sandbox.chain.clusterTime());
  const entry = (await wallet.getJob(job.id, true)).contestEntries!.find(e => e.worker === first.worker)!;
  const q = (await wallet.quoteContest(job.id, { action: "release", entryId: entry.id })).contestQuote!;
  const before = await world.balance(first.authority);
  const caller = await sandbox.market.fundedSigner();
  beforeDispatch = async () => {
    const share = await facade.distributeGhostShare({ task, creator: wallet.mainAddress, worker: other.worker,
      workerAuthority: other.authority, treasury: q.treasury as Address, cranker: caller });
    // A separate caller has its own dispatch journal.
    await inTransportScope({ signal: new AbortController().signal, sending() {}, confirmed() {} }, () => sandbox.chain.clientFor(caller).send([share]));
  };
  await expect(wallet.decideContest(job.id, q.id, true, await shownEntry(job.id, q))).rejects.toThrow();
  expect(await world.balance(first.authority)).toBe(before);
  const fresh = (await wallet.quoteContest(job.id, { action: "release", entryId: entry.id })).contestQuote!;
  expect(BigInt(fresh.prize.lamports)).toBe(BigInt(q.prize.lamports) + 1n);
  expect((await wallet.decideContest(job.id, fresh.id, true, await shownEntry(job.id, fresh))).status).toBe("paid");
});

it("expires during a delayed final balance read without dispatching a transaction", async () => {
  let expire = false, sends = 0;
  world = await startWorld({ chain: base => ({ ...base, async getBalance(address) {
    if (expire) world.clock.now += 31 * 60_000;
    return base.getBalance(address);
  } }), transport: base => ({ ...base, async sendAndConfirm(tx) { sends++; return base.sendAndConfirm(tx); } }) });
  const { task, hash, job } = await post();
  await enter(task, hash);
  const { wallet } = world;
  const entry = (await wallet.getJob(job.id, true)).contestEntries![0]!;
  const q = (await wallet.quoteContest(job.id, { action: "winner", entryId: entry.id })).contestQuote!;
  const before = sends;
  expire = true;
  await expect(wallet.decideContest(job.id, q.id, true, await shownEntry(job.id, q))).rejects.toThrow(/expired/);
  expect(sends).toBe(before);
});

it("quotes a fractional contest overage and preserves its outcome across a chat replay", async () => {
  let rate = 100;
  world = await startWorld({ config: { prices: { solUsd: async () => rate } } });
  const { wallet, sandbox } = world;
  const agent = await wallet.createAgent("Contest buyer");
  sandbox.fund(agent.address as Address, SOL);
  await wallet.setBudget(agent.id, 1);
  const input = { ...brief, reward: { usdCents: 19.9 }, agentId: agent.id, idempotencyKey: "fractional-contest" };
  const quote = (await wallet.post(input)).approval!;
  expect(quote.maxPriceCents).toBe(19.9);
  expect(quote.contestOverBudget).toBe(true);
  const before = await world.balance(agent.address);
  rate = 101;
  await expect(wallet.decideApproval(quote.id, true)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(await world.balance(agent.address)).toBe(before);
  rate = 100;
  const job = await wallet.decideApproval(quote.id, true);
  expect(job.status).toBe("waiting");
  const refund = (await wallet.refundJob(job.id, true)).contestQuote!;
  await wallet.decideContest(job.id, refund.id, true);
  const tidy = (await wallet.quoteContest(job.id, { action: "cleanup", entryId: "" })).contestQuote!;
  await wallet.decideContest(job.id, tidy.id, true);
  await wallet.close();
  const file = join(world.dataDir, "state.json");
  const state: WalletState = JSON.parse(readFileSync(file, "utf8"));
  const { terms: _terms, ...finished } = state.jobs[job.id]!;
  for (let i = 0; i < 500; i++) {
    const id = "later-" + i;
    state.jobs[id] = { ...finished, id, idempotencyKey: null, updatedAt: finished.updatedAt + 1 };
  }
  writeFileSync(file, JSON.stringify(state));
  world.wallet = await world.reopen();
  await world.wallet.renameAgent(agent.id, "Contest buyer again");
  expect(JSON.parse(readFileSync(file, "utf8")).jobs[job.id]).toBeUndefined();
  await world.wallet.close();
  world.wallet = await world.reopen();
  expect((await world.wallet.post(input)).job.task).toBe(job.task);
  expect((await world.wallet.callOutcome(agent.id, "request", input.idempotencyKey)).job.id).toBe(job.id);
  await expect(world.wallet.post({ ...input, contestEntries: 4 })).rejects.toThrow();
});

it("quotes a fresh main registration after its previous identity retires", async () => {
  let creator: TransactionSigner | undefined;
  world = await startWorld({ chain: base => ({ ...base, clientFor(signer) {
    if (signer.address === world?.wallet.mainAddress) creator = signer;
    return base.clientFor(signer);
  } }) });
  const { wallet, sandbox } = world;
  const { task, job } = await post();
  const registration = await contestRegistration(sandbox.chain, wallet.mainAddress, "");
  const [agent] = await findAgentPda({ agentId: values.hexToBytes(registration.agentId) });
  const q = (await wallet.refundJob(job.id, true)).contestQuote!;
  await wallet.decideContest(job.id, q.id, true);
  const tidy = (await wallet.quoteContest(job.id, { action: "cleanup", entryId: "" })).contestQuote!;
  await wallet.decideContest(job.id, tidy.id, true);
  await sandbox.chain.clientFor(creator!).send([await facade.deregisterAgent({ agent, authority: creator! })]);
  const fresh = (await wallet.quotePost({ ...brief, idempotencyKey: "after-retirement" })).approval!;
  expect(BigInt(fresh.contestCosts!.registrationStake.lamports)).toBeGreaterThan(0n);
  const next = await wallet.decideApproval(fresh.id, true);
  expect(next.status).toBe("waiting");
  expect(next.task).not.toBe(task);
});

it("pages a roster bigger than a socket frame and reads individual long entries by ID", async () => {
  const content = new Map<string, string>();
  world = await startWorld({ services: base => ({ ...base, async fetchResult({ proofHashHex }) {
    const text = content.get(proofHashHex);
    return text ? { bytes: Buffer.from(text), uri: "https://example.invalid/entry/" + proofHashHex } : null;
  } }) });
  const { task, job, hash } = await post();
  for (const i of [0, 1]) {
    const text = `entry ${i} `.repeat(4000);
    content.set(sha256Hex(Buffer.from(text)), text);
    await enter(task, hash, true, text);
  }
  const { wallet } = world;
  const entries = (await wallet.getJob(job.id, true)).contestEntries!;
  for (const e of entries) expect((await wallet.jobDelivery(job.id, true, undefined, e.id)).text).toBe(content.get(e.hash));
  await wallet.close();
  const file = join(world.dataDir, "state.json");
  const state = JSON.parse(readFileSync(file, "utf8")) as WalletState;
  const record = state.jobs[job.id]!;
  for (let i = 0; i < 120; i++) record.contestEntries!.push({ ...record.contestEntries![0]!, status: "closed", id: `saved-${i}`, text: "x".repeat(20000) });
  writeFileSync(file, JSON.stringify(state));
  world.wallet = await world.reopen();
  const view = await world.wallet.getJob(job.id, true);
  expect(JSON.stringify(view).length).toBeLessThan(64000);
  const ids = view.contestEntries!.map(e => e.id);
  let next = view.contestNext;
  while (next) {
    const page = world.wallet.contestPage(job.id, next);
    ids.push(...page.entries.map(e => e.id));
    next = page.next;
  }
  expect(new Set(ids).size).toBe(122);
  const draft = await world.wallet.quoteContest(job.id, { action: "reject", entryId: entries[0]!.id, reason: "Review complete." });
  expect(world.wallet.savedContestQuote(job.id, draft.contestQuote!.id).quote.proof).toBe(entries[0]!.hash);
  const confirmed = await world.wallet.decideContest(job.id, draft.contestQuote!.id, true);
  expect(JSON.stringify(confirmed).length).toBeLessThan(64000);
});

it("charges only the quoted first cancellation and returns the attestor deposit", async () => {
  world = await startWorld();
  const { wallet } = world;
  const before = await world.balance(wallet.mainAddress);
  const post = (await wallet.quotePost(brief)).approval!;
  const job = await wallet.decideApproval(post.id, true);
  const refund = (await wallet.refundJob(job.id, true)).contestQuote!;
  expect(refund.recordCost.lamports).toBe(post.cancellationRent!.lamports);
  await wallet.decideContest(job.id, refund.id, true);
  const tidy = (await wallet.quoteContest(job.id, { entryId: "", action: "cleanup" })).contestQuote!;
  await wallet.decideContest(job.id, tidy.id, true);
  const registration = BigInt(post.contestCosts!.registrationRent.lamports) + BigInt(post.contestCosts!.registrationStake.lamports);
  expect(before - await world.balance(wallet.mainAddress) - registration).toBeLessThanOrEqual(BigInt(post.fees.lamports));
});

it("finds the attestor rent on a previously tidied contest and quotes its return", async () => {
  let creator: TransactionSigner | undefined;
  world = await startWorld({ chain: base => ({ ...base, clientFor(signer) {
    if (signer.address === world?.wallet.mainAddress) creator = signer;
    return base.clientFor(signer);
  } }) });
  const { task, job } = await post();
  const { wallet, sandbox } = world;
  const refund = (await wallet.refundJob(job.id, true)).contestQuote!;
  await wallet.decideContest(job.id, refund.id, true);
  // A revision 9 close from an older wallet compacts the task but omits its attestor.
  await sandbox.chain.clientFor(creator!).send([await facade.closeTask({ task, authority: creator! })]);
  const [attestor] = await findTaskAttestorConfigPda({ task });
  const rent = await world.balance(attestor);
  expect(rent).toBeGreaterThan(0n);
  await wallet.close();
  const file = join(world.dataDir, "state.json");
  const state: WalletState = JSON.parse(readFileSync(file, "utf8"));
  const legacy = state.jobs[job.id]!;
  legacy.tidied = true;
  delete legacy.contestScanned;
  writeFileSync(file, JSON.stringify(state));
  world.wallet = await world.reopen();
  await world.wallet.tick();
  expect((await world.wallet.getJob(job.id, true)).contestCleanup).toBe(true);
  expect(await world.balance(attestor)).toBe(rent);
  const quote = (await world.wallet.quoteContest(job.id, { action: "cleanup", entryId: "" })).contestQuote!;
  const owner = await world.balance(wallet.mainAddress);
  await world.wallet.decideContest(job.id, quote.id, true);
  expect(await world.balance(attestor)).toBe(0n);
  expect(await world.balance(wallet.mainAddress) - owner).toBe(BigInt(quote.transfers![0]!.amount.lamports) - BigInt(quote.networkFee.lamports));
});

it("lists an entry submitted between the history and live reads only once", async () => {
  let submit: (() => Promise<unknown>) | undefined;
  world = await startWorld({ chain: base => ({ ...base, async contestHistory(...params) {
    const page = await base.contestHistory!(...params);
    const next = submit;
    submit = undefined;
    await next?.();
    return page;
  } }) });
  const { job, task, hash } = await post();
  submit = () => enter(task, hash);
  const first = (await world.wallet.getJob(job.id, true)).contestEntries!;
  expect(first.map(e => e.status)).toEqual(["submitted"]);
  const second = (await world.wallet.getJob(job.id, true)).contestEntries!;
  expect(second.map(e => [e.id, e.status])).toEqual([[first[0]!.id, "submitted"]]);
});

it("reconciles funding on read and refunds an interrupted publication on a fresh owner quote", async () => {
  let dispatches = 0;
  world = await startWorld({ transport: base => ({ ...base, async sendAndConfirm(tx) {
    dispatches++;
    return base.sendAndConfirm(tx);
  } }) });
  const { job } = await post();
  await world.wallet.close();
  const file = join(world.dataDir, "state.json");
  const state: WalletState = JSON.parse(readFileSync(file, "utf8"));
  const record = state.jobs[job.id]!;
  record.phase = "hiring";
  record.approvedCosts!.expiresAt = world.clock.now - 1;
  writeFileSync(file, JSON.stringify(state));
  const count = dispatches;
  world.wallet = await world.reopen();
  await world.wallet.tick();
  // It was published already, so it goes on as it is. Nothing is sent for that.
  expect((await world.wallet.getJob(job.id, true)).status).toBe("waiting");
  expect(dispatches).toBe(count);
  const quote = (await world.wallet.refundJob(job.id, true)).contestQuote!;
  expect((await world.wallet.decideContest(job.id, quote.id, true)).status).toBe("refunded");
  expect(dispatches).toBe(count + 1);
});

it.each(["knows its signature", "has forgotten its signature"] as const)("keeps the prize of a contest whose answer was lost while the network %s", async how => {
  let lose = false, behind = false;
  const state = () => JSON.parse(readFileSync(join(world.dataDir, "state.json"), "utf8")) as WalletState;
  const isTask = (data: Uint8Array | null | undefined) => !!data && Buffer.from(data.subarray(0, 8)).equals(Buffer.from(getTaskDiscriminatorBytes()));
  world = await startWorld({
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const receipt = await base.sendAndConfirm(tx, guard);
      if (!lose) return receipt;
      const [task] = Object.values(state().jobs).flatMap(job => job.task && job.phase === "hiring" ? [job.task as Address] : []);
      if (!task || !world.sandbox.market.svm.getAccount(task).exists) return receipt;
      // The contest is there. The wallet hears nothing, and for some minutes the network answers from before.
      lose = false;
      behind = true;
      throw new Error("The connection was lost.");
    } }),
    chain: base => Object.create(base, {
      readAccountInfo: { value: async (...args: Parameters<Chain["readAccountInfo"]>) => { const row = await base.readAccountInfo(...args); return behind && isTask(row?.data) ? null : row; } },
      readRawAccounts: { value: async (...args: Parameters<Chain["readRawAccounts"]>) => (await base.readRawAccounts(...args)).map(row => behind && isTask(row?.data) ? null : row) },
      workOutcome: { value: async (...args: Parameters<NonNullable<Chain["workOutcome"]>>) => behind && how === "has forgotten its signature" ? "expired" : base.workOutcome!(...args) },
    }) as Chain,
  });
  const { wallet, sandbox, clock } = world;
  const pass = async (seconds: number) => { clock.now += seconds * 1000; sandbox.advanceClock(seconds); await wallet.tick(); };
  const quoted = await wallet.quotePost({ ...brief, deadline: await sandbox.chain.clusterTime() + 900 });
  const before = await world.balance(wallet.mainAddress);
  lose = true;
  const job = await wallet.decideApproval(quoted.approval!.id, true);
  expect(job.status).toBe("starting");
  expect(state().jobs[job.id]).toMatchObject({ signatures: { hire: expect.any(String) }, hireLastValidBlockHeight: expect.any(String) });
  for (let n = 0; n < 4; n++) await pass(50);
  const late = await wallet.getJob(job.id, true);
  // Without an answer about its signature nobody says that nothing was spent.
  expect({ status: late.status, error: late.error ?? null }).toEqual(how === "knows its signature" ? { status: "starting", error: null }
    : { status: "failed", error: expect.stringMatching(/could not be confirmed/) });
  behind = false;
  await pass(50);
  expect((await wallet.getJob(job.id, true)).error ?? null).toBeNull();
  // The owner takes the prize back like that of any other contest.
  const quote = (await wallet.refundJob(job.id, true)).contestQuote!;
  expect((await wallet.decideContest(job.id, quote.id, true)).status).toBe("refunded");
  expect(before - await world.balance(wallet.mainAddress)).toBeLessThan(BigInt(brief.reward.lamports));
}, 60_000);

it("protects a posted job that asks for a file without naming it", async () => {
  world = await startWorld();
  const { wallet, clock, sandbox } = world;
  const job = await postedWithFile([], "Welcome aboard!");
  expect(job.acceptance.join(" ")).toContain("at least one file");
  const first = (await wallet.reviewRecord(job.id)).quote!;
  expect(first).toMatchObject({ fileChangeAt: first.reviewEndsAt - 12_000_000 });
  await wallet.tick();
  const waiting = await wallet.getJob(job.id, true);
  expect(waiting.requiredFileNotice).toContain("This job asks for a file");
  expect(waiting.requiredFileNotice).toContain("Without an answer");
  // Five hours to review. After one third the wallet asks with over three hours left.
  for (const seconds of [5999, 1]) {
    sandbox.advanceClock(seconds);
    clock.now += seconds * 1000;
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).status).toBe(seconds === 1 ? "changes_requested" : "delivered");
  }
  expect((await wallet.reviewRecord(job.id)).entries.filter(entry => entry.action === "change"))
    .toEqual([expect.objectContaining({ note: "This job asks for a file. The delivery has none." })]);
});

it("checks an unnamed file's bytes before payment", async () => {
  world = await withFileStore([welcomeFile], () => 404);
  const job = await postedWithFile([], listedDelivery(welcomeFile));
  const { wallet } = world;
  const { quote } = await wallet.reviewRecord(job.id);
  expect(quote).toMatchObject({ canPay: false, actions: expect.arrayContaining(["change", "reject"]) });
  await expect(wallet.approveJob(job.id, undefined, true, undefined, quote!.id)).rejects.toThrow("missing welcome.txt");
  await wallet.tick();
  expect((await wallet.getJob(job.id, true)).status).toBe("changes_requested");
});

it("accepts a verified unnamed file and never treats contest text as a file", async () => {
  world = await startWorld();
  const { wallet } = world;
  const { task, hash, job } = await post(false, 3, { requiredFiles: [], allowTextOnly: false });
  const missing = await enter(task, hash, true, "Welcome aboard!");
  const present = await enter(task, hash, true, await welcomeDelivery());
  await wallet.tick();
  const watched = await wallet.getJob(job.id, true);
  expect(watched.contestEntries).toEqual(expect.arrayContaining([
    expect.objectContaining({ worker: missing.worker, missingRequiredFiles: ["at least one file"] }),
    expect.objectContaining({ worker: present.worker, missingRequiredFiles: [] }),
  ]));
});

it.each(["winner", "release"] as const)("binds the whole entry to the %s, including text cut only by the roster", async action => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const { task, hash, job } = await post();
  const text = "a".repeat(512) + "\nCorrection";
  await enter(task, hash, true, text);
  if (action === "release") sandbox.advanceClock(job.terms!.contest!.releaseAt - await sandbox.chain.clusterTime());
  const entry = (await wallet.getJob(job.id, true)).contestEntries![0]!;
  expect(entry.textTruncated).toBe(true);
  const quote = (await wallet.quoteContest(job.id, { entryId: entry.id, action })).contestQuote!;
  await expect(wallet.decideContest(job.id, quote.id, true)).rejects.toThrow(/full/i);
  const shown = await shownEntry(job.id, quote);
  await expect(wallet.decideContest(job.id, quote.id, true, { ...shown, entryId: "other" })).rejects.toThrow(/full/i);
  expect((await wallet.decideContest(job.id, quote.id, true, shown)).status).toBe("paid");
});

it("checks an attached file and the exact caption on each owner confirmation, even after restart", async () => {
  world = await startWorld();
  const text = "\ufeff<svg></svg>\n" + "a".repeat(20000) + "\nCorrection  \t\n";
  const suffix = withFiles("", [welcomeFile], "agenc://file/");
  await storeDelivery(welcome.toString());
  const job = await postedWithFile(["welcome.txt"], text + suffix);
  expect(job.result?.files).toEqual([welcomeFile]);
  expect(job.result?.textTruncated).toBe(true);
  const quote = (await world.wallet.reviewRecord(job.id)).quote!;
  const full = await world.wallet.jobDelivery(job.id, true);
  expect(full.text).toBe(text);
  await world.wallet.close();
  const wallet = world.wallet = await world.reopen();
  const shown = { jobId: job.id, claim: quote.claim!, generation: quote.claimGeneration!, round: quote.submissionCount, hash: quote.deliveryHash,
    displayHash: sha256Hex(Buffer.from(JSON.stringify([text, full.files.map(f => [f.name, f.type, f.bytes, f.sha256])]))) };
  const yes = (proof?: typeof shown) => wallet.approveJob(job.id, undefined, true, undefined, quote.id, undefined, undefined, proof);
  await expect(yes()).rejects.toThrow(/full/i);
  for (const change of [{ jobId: "another" }, { claim: "another" }, { generation: "999" }, { round: 2 },
    { hash: "wrong" }, { displayHash: sha256Hex(Buffer.from(text)) }]) await expect(yes({ ...shown, ...change })).rejects.toThrow(/full/i);
  world.sandbox.deliveries.get(welcomeFile.sha256)!.fill(0);
  await expect(yes(shown)).rejects.toThrow();
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  await storeDelivery(welcome.toString());
  expect((await yes(shown)).status).toBe("paid");
});

it("does not pay for missing extra files even when every named one was delivered", async () => {
  world = await startWorld();
  await storeDelivery(welcome.toString());
  const extra = listedText("other.txt", Buffer.from("never published"));
  const job = await postedWithFile(["welcome.txt"], listedDelivery(welcomeFile, extra));
  const { wallet } = world;
  const quote = (await wallet.reviewRecord(job.id)).quote!;
  expect.soft(quote.canPay).not.toBe(true);
  expect(quote.actions).toContain("reject");
  await expect(wallet.approveJob(job.id, undefined, true, undefined, quote.id)).rejects.toThrow();
});

it("explains the contest cutoff and separates missing files from a store outage", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const { task, hash, job } = await post(false, 3, outputs);
  await enter(task, hash, true, "No file.");
  const read = () => wallet.getJob(job.id, true);
  const before = await read();
  expect.soft(before.requiredFileNotice).toContain("Reject");
  sandbox.advanceClock(job.terms!.contest!.releaseAt - await sandbox.chain.clusterTime());
  const after = await read();
  expect.soft(after.requiredFileNotice).toMatch(/welcome.txt.*cannot.*share.*support/i);
  await expect(wallet.quoteContest(job.id, { entryId: after.contestEntries![0]!.id, action: "release" })).rejects.toThrow(/support/i);
});

it("requires the replacement shown over the owner socket even if the whole text fits", async () => {
  world = await startWorld();
  const { wallet } = world;
  const socketPath = join(world.dataDir, "review.sock");
  const ownerToken = "a".repeat(40);
  const server = await serveWallet({ wallet, socketPath, ownerToken, agentExists: id => wallet.hasAgent(id) });
  const owner = await connectWallet({ socketPath, token: ownerToken });
  try {
    for (const length of [20000, 20001]) {
      const job = await postedWithFile(["welcome.txt"], "x".repeat(length));
      const jobId = job.id;
      const { quote } = await owner.call("jobs.reviewRecord", { jobId, termsOnly: true });
      const args = { jobId, quoteId: quote!.id };
      expect(quote?.actions).toEqual(expect.arrayContaining(["change", "reject"]));
      const { result } = await owner.call("jobs.delivery", { jobId });
      await expect(owner.call("jobs.approve", args)).rejects.toThrow(/full delivery/);
      const shown = { jobId, claim: quote!.claim!, generation: quote!.claimGeneration!, round: quote!.submissionCount,
        hash: quote!.deliveryHash, displayHash: sha256Hex(Buffer.from(JSON.stringify([result.text, []]))) };
      expect((await owner.call("jobs.approve", { ...args, shown })).job.status).toBe("paid");
    }
  } finally { owner.close(); await server.close(); }
});

it("restores a final caption and files that an earlier wallet saved as one drawing", async () => {
  world = await startWorld();
  const text = "<svg></svg>\n\n# Findings\nRows 12 to 15 are excluded.";
  await storeDelivery(welcome.toString());
  const job = await postedWithFile(["welcome.txt"], withFiles(text, [welcomeFile], "agenc://file/"));
  await world.wallet.close();
  const file = join(world.dataDir, "state.json");
  const state: WalletState = JSON.parse(readFileSync(file, "utf8"));
  state.jobs[job.id]!.result = { hash: job.result!.hash, text: null, textTruncated: false, uri: job.result!.uri, files: [], verified: true };
  writeFileSync(file, JSON.stringify(state));
  world.wallet = await world.reopen();
  const restored = await world.wallet.getJob(job.id, true);
  expect(restored.result).toMatchObject({ text, files: [welcomeFile] });
});

async function revisedFileJob(round: number, files: DeliveryFile[], url?: string, reviewWindowSecs = url ? 240 : 3600) {
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({ request: "Send the notes.", reward: { usdCents: 50 },
    outputs: { ...outputs, requiredFiles: files.map(f => f.name) }, reviewWindowSecs });
  const { id, task } = await wallet.decideApproval(approval!.id, true);
  const [spec] = await findTaskJobSpecPda({ task: task as Address });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(spec))!);
  const manifest = listedDelivery(...files);
  const worker = await enter(task as Address, Uint8Array.from(jobSpecHash), true, round === 1 ? manifest : "Draft");
  for (let n = 2; n <= round; n++) {
    await wallet.getJob(id, true);
    await confirmDecision(wallet, id, "change", "Please attach the notes.");
    sandbox.advanceClock(3);
    await worker.revise(n === round ? manifest : "Another draft", url);
  }
  expect((await wallet.getJob(id, true)).result?.files).toEqual(files);
  return { id, hash: sha256Hex(Buffer.from(manifest)) };
}

it("one verified download covers both names of the same file", async () => {
  let online = false;
  world = await withFileStore([welcomeFile], () => online ? welcome : 404);
  const { id } = await revisedFileJob(3, [welcomeFile, otherFile]);
  await world.wallet.tick();
  online = true;
  await world.wallet.jobFile(id, welcomeFile.sha256);
  online = false;
  await world.wallet.close();
  world.wallet = await world.reopen();
  world.sandbox.advanceClock(1801);
  world.clock.now += 1801000;
  await world.wallet.tick();
  expect((await world.wallet.getJob(id, true)).status).toBe("delivered");
});

it.each(["matching", "different round", "different deadline", "current"])(
  "keeps uncertain file downloads from an earlier wallet scoped to the saved submission (%s)", async fixture => {
    world = await startWorld();
    const { id, hash } = await revisedFileJob(3, [welcomeFile]);
    await world.wallet.tick();
    expect((await world.wallet.getJob(id, true)).finalMissingFile).toBe(true);
    if (fixture === "matching") {
      await storeDelivery(welcome.toString());
      const saved = await world.wallet.jobFile(id, welcomeFile.sha256);
      expect(Buffer.from(saved.base64, "base64")).toEqual(welcome);
      (world.sandbox.deliveries as Map<string, Uint8Array>).delete(welcomeFile.sha256);
    }
    await world.wallet.close();
    if (fixture !== "current") {
      // 0.1.36 recorded the body check and the file miss, but never the intervening download.
      const file = join(world.dataDir, "state.json");
      const state: WalletState = JSON.parse(readFileSync(file, "utf8"));
      const job = state.jobs[id]!;
      delete job.deliveryPointer!.reviewKey;
      delete job.verifiedReads;
      job.deliveryRead = { key: hash + (fixture === "different round" ? ":2" : ":3"),
        checks: [{ at: world.clock.now, state: "readable", reason: "the delivery was read" }],
        everReadable: true, nextAt: world.clock.now };
      if (fixture === "different deadline") job.reviewDeadlineAt = job.reviewDeadlineAt! - 1;
      writeFileSync(file, JSON.stringify(state));
    }
    for (const gap of [1, 1801]) {
      world.wallet = await world.reopen();
      world.sandbox.advanceClock(gap);
      world.clock.now += gap * 1000;
      await world.wallet.tick();
      if (gap === 1) await world.wallet.close();
    }
    const row = await world.wallet.getJob(id, true);
    expect(row.status).toBe(fixture === "matching" ? "delivered" : "in_review");
    if (fixture === "matching") {
      expect(row.finalMissingFile).toBeUndefined();
      expect(row.requiredFileNotice).toContain("Review the delivery in Market");
      expect(row.requiredFileNotice).not.toContain("Missing required file");
      expect((await world.wallet.reviewRecord(id)).quote?.canPay).toBe(false);
    }
  });

it.each([1, 2, 3])("checks the verified list when its host removes it in round %i", async round => {
  world = await startWorld();
  const { id, hash } = await revisedFileJob(round, [welcomeFile]);
  if (round === 3) await world.wallet.tick();
  (world.sandbox.deliveries as Map<string, Uint8Array>).delete(hash);
  await world.wallet.close();
  world.wallet = await world.reopen();
  world.sandbox.advanceClock(1801);
  world.clock.now += 1801000;
  await world.wallet.tick();
  expect((await world.wallet.getJob(id, true)).status).toBe(round === 3 ? "in_review" : "changes_requested");
});

it.each([1920, 1980])("only offers automatic turn-down with time for both checks and landing in %i seconds", async seconds => {
  world = await startWorld();
  const { id } = await revisedFileJob(3, [welcomeFile], undefined, seconds);
  await world.wallet.tick();
  const { deliveryRead } = await world.wallet.getJob(id, true);
  expect(deliveryRead?.autoTurnDown).toBe(seconds > 1920);
  expect(deliveryRead?.asksChanges).toBeUndefined();
});

it("checks contest files with the same time allowance as an ordinary delivery", async () => {
  world = await startWorld({ services: base => ({ ...base, async fetchResult(input) {
    await new Promise(resolve => setTimeout(resolve, 3200));
    return base.fetchResult(input);
  } }) });
  const { task, hash, job } = await post(false, 3, outputs);
  const worker = await enter(task, hash, false);
  await worker.revise(await welcomeDelivery(), "https://worker.test/entry");
  const { contestEntries } = await world.wallet.getJob(job.id, true);
  expect(contestEntries![0]!.missingRequiredFiles).toEqual([]);
});

it("allows a slow worker address at the second change request's last check", async () => {
  let slow = false, calls = 0;
  world = await startWorld({ services: base => ({ ...base, async fetchResult(input) {
    if (slow) {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 3200));
    }
    return base.fetchResult(input);
  } }) });
  const { id } = await revisedFileJob(2, [welcomeFile], "https://worker.test/notes");
  slow = true;
  await world.wallet.tick();
  slow = false;
  expect(calls).toBeGreaterThanOrEqual(2);
  expect((await world.wallet.getJob(id, true)).status).toBe("changes_requested");
}, 30000);
