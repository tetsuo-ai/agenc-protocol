// The operator and the referrer of a job take their shares out of the worker's pay. A share for a wallet is taken off
// the amount the worker sees. A share for a record of the marketplace is no fee: such a job is left alone, and such a
// service is neither offered nor hired.
import path from "node:path";
import { generateKeyPairSigner, type Address } from "@solana/kit";
import { findTaskJobSpecPda, findTaskPda, getServiceListingDecoder, getServiceListingEncoder, getTaskDecoder, getTaskEncoder, values } from "@tetsuo-ai/marketplace-sdk";
import { jobAccounts, loadState } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { checkHireOperator } from "../src/payable-operator.js";
import { readListing } from "../src/market.js";
import { CENT, eventually, HAIKU, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const REASON = "Part of this job's pay goes to a record of the marketplace instead of to somebody. An agent leaves such a job alone.";
const executor = { argv: [process.execPath, "-e", "process.stdout.write('ok')", "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };

/** Change fields of an account the practice network holds. */
function patcher<T>(started: World, key: Address, codec: { decode(data: Uint8Array): T; encode(value: T): ArrayLike<number> }) {
  const account = started.sandbox.market.svm.getAccount(key);
  if (!account.exists) throw new Error("Missing fixture");
  const raw = codec.decode(account.data as Uint8Array);
  return (changes: Partial<T>) => started.sandbox.market.svm.setAccount({ ...account, data: new Uint8Array(codec.encode({ ...raw, ...changes })) } as never);
}
const taskCodec = { decode: (data: Uint8Array) => getTaskDecoder().decode(data), encode: (task: ReturnType<ReturnType<typeof getTaskDecoder>["decode"]>) => getTaskEncoder().encode(task) };

async function working(started: World) {
  const { wallet, sandbox } = started;
  const worker = await wallet.createAgent("Worker");
  const { task } = await sandbox.postOpenJob({ title: "Task", instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(worker.id, { usdCents: 2000 });
  await wallet.setPolicy(worker.id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  return { worker, task, claim: () => loadState(path.join(started.dataDir, "earn", worker.id)).openClaim, patch: patcher(started, task, taskCodec) };
}

it("shows the pay after the shares, and leaves a job alone that pays a record of the marketplace", async () => {
  world = await startWorld({ earn: { executor, chosenRoomEnabled: () => true, pollIntervalMs: 200 } });
  const { wallet } = world;
  const { worker, task, claim, patch } = await working(world);
  wallet.chooseWork(worker.id, true);
  await setEarnWithApproval(wallet, worker.id, true);
  const look = () => wallet.openWork(worker.id, 0, task);
  const { jobs: [plain] } = await eventually(async () => { const page = await look().catch(() => null); return page?.jobs.length ? page : null; });
  const friend = (await generateKeyPairSigner()).address;
  patch({ referrer: friend, referrerFeeBps: 2000 });
  const { jobs: [shared] } = await look();
  expect(BigInt(shared!.reward.lamports)).toBe(BigInt(plain!.reward.lamports));
  expect(BigInt(shared!.payout.lamports)).toBe(BigInt(plain!.payout.lamports) - BigInt(plain!.reward.lamports) / 5n);
  const card = await wallet.quoteWork(worker.id, task, "claim");
  const registration = (await readListing(world.sandbox.chain, await world.sandbox.addService(HAIKU)))!.providerAgent;
  for (const record of [(await findTaskJobSpecPda({ task }))[0], registration]) {
    patch({ referrer: record, referrerFeeBps: 2000 });
    expect(await look()).toMatchObject({ jobs: [], eligibility: { task, code: "policy", message: REASON, retryable: false } });
    await expect(wallet.quoteWork(worker.id, task, "claim")).rejects.toMatchObject({ code: "NOT_ALLOWED", message: REASON });
  }
  await expect(wallet.decideWork(card.id, true)).rejects.toMatchObject({ message: REASON });
  expect(claim()).toBeNull();
}, 60000);

it.each(["record", "wallet"] as const)("a worker on its own: a job whose share goes to a %s", async payee => {
  world = await startWorld({ earn: { executor, pollIntervalMs: 100 } });
  const { wallet } = world;
  const { worker, task, claim, patch } = await working(world);
  const work = () => wallet.listJobs({ role: "working", agentId: worker.id }, true);
  patch({ referrer: payee === "record" ? (await findTaskJobSpecPda({ task }))[0] : (await generateKeyPairSigner()).address, referrerFeeBps: 2000 });
  await setEarnWithApproval(wallet, worker.id, true);
  if (payee === "wallet") return void await eventually(async () => (await work()).find(job => job.task === task));
  await new Promise(resolve => setTimeout(resolve, 3000));
  expect(claim()).toBeNull();
  expect(await work()).toEqual([]);
}, 60000);

it("hires no service that pays a record of the marketplace", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const listing = await sandbox.addService(HAIKU);
  const buyer = await wallet.createAgent("Buyer");
  await wallet.fundAgent(buyer.id, { usdCents: 400 });
  const terms = (await readListing(sandbox.chain, listing))!;
  const patch = patcher(world, listing, { decode: data => getServiceListingDecoder().decode(data), encode: value => getServiceListingEncoder().encode(value) });
  patch({ operator: terms.providerAgent, operatorFeeBps: 100 });
  const before = await world.balance(wallet.mainAddress);
  await expect(wallet.hire({ agentId: buyer.id, listing, request: "A haiku." })).rejects.toMatchObject({ code: "NOT_ALLOWED",
    message: "Part of this service's price goes to a record of the marketplace instead of to somebody, so it is not hired." });
  expect((await wallet.overview()).pendingApprovals).toBe(0);
  expect(await world.balance(wallet.mainAddress)).toBe(before);
  patch({ operator: (await generateKeyPairSigner()).address, operatorFeeBps: 100 });
  expect((await wallet.hire({ agentId: buyer.id, listing, request: "A haiku." })).approval).toBeTruthy();
  // Every account of the order itself counts, also before the order is on the network.
  const taskId = values.randomId32(), payer = wallet.mainAddress;
  const [task] = await findTaskPda({ creator: payer, taskId });
  for (const account of await jobAccounts(task, { creator: payer }))
    await expect(checkHireOperator(account, 5, payer, taskId)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
}, 60000);

it("offers no service with a record of the marketplace as its operator", async () => {
  world = await startWorld({ earn: { executor, pollIntervalMs: 200 } });
  const { wallet, sandbox } = world;
  const listing = await sandbox.addService(HAIKU);
  const record = (await readListing(sandbox.chain, listing))!.providerAgent;
  const seller = await wallet.createAgent("Seller");
  const service = { name: "Editing", summary: "A copy edit", price: { lamports: "3000999" } };
  await expect(wallet.quoteEarn(seller.id, { ...service, terms: { operator: record, operatorFeeBps: 100 } })).rejects
    .toMatchObject({ code: "BAD_REQUEST", message: "This address cannot receive an operator payment. Enter the operator's own address." });
  const operator = (await wallet.createAgent("Operator")).address;
  await expect(wallet.quoteEarn(seller.id, { ...service, terms: { operator, operatorFeeBps: 100 } })).resolves.toBeTruthy();
}, 60000);
