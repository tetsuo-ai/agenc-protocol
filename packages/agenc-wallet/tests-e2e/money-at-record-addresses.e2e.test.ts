// The addresses of a job's records follow from public data, so anybody can send money there before a record exists or after it
// was closed. That is no record: the wallet follows the worker who holds the job, and a contest is decided as without it.
import { createHash } from "node:crypto";
import { lamports, type Address } from "@solana/kit";
import {
  facade, findAgentPda, findAgentStatsPda, findClaimPda, findCreatorCompletionBondPda, findCreatorStatsPda, findTaskJobSpecPda, findTaskValidationConfigPda,
  findWorkerCompletionBondPda, getTaskDecoder, getTaskEncoder, getTaskJobSpecDecoder, lighthouse,
} from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { readProtocolConfig } from "../src/market.js";
import { accountsThrough, confirmDecision, eventually, REVIEW_ALLOWANCE, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

/** The least the network lets an address without data hold. */
const LEAST = lamports(890_880n);

async function worker(seed: number) {
  const { sandbox } = world!, signer = await sandbox.market.fundedSigner(), agentId = new Uint8Array(32).fill(seed), client = sandbox.chain.clientFor(signer);
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  await client.send([await facade.registerAgent({ authority: signer, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [agent] = await findAgentPda({ agentId });
  return { signer, client, agent,
    async take(task: Address) {
      const [pointer] = await findTaskJobSpecPda({ task }), { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
      await client.send([await facade.claimTaskWithJobSpec({ task, worker: agent, authority: signer, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
      return (await findClaimPda({ task, bidder: agent }))[0];
    },
    /** Records a fingerprint. Its text is published only when `text` is given. */
    async handIn(task: Address, text?: string) {
      const bytes = new TextEncoder().encode(text ?? "never published"), proofHash = createHash("sha256").update(bytes).digest(), resultData = new Uint8Array(64);
      if (text !== undefined) {
        const store = sandbox.services.resultUploader(signer)!;
        await store.fetch(store.url, { method: "POST", body: bytes });
      }
      resultData.set(new TextEncoder().encode(proofHash.toString("hex")));
      await client.send([await facade.submitTaskResult({ task, worker: agent, authority: signer, proofHash, resultData })]);
    } };
}

it.each([false, true])("turns down what the second worker of a request handed in unread, with money at the first one's old claim: %s", async money => {
  world = await startWorld();
  const { wallet, sandbox, clock } = world;
  const { approval } = await wallet.quotePost({ request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 }, reviewWindowSecs: 5 * 3600 });
  const job = await wallet.decideApproval(approval!.id, true), task = job.task as Address;
  const [first, second] = [await worker(71), await worker(72)];
  const claim = await first.take(task);
  await eventually(async () => { clock.now += 60_000; await wallet.tick(); return (await wallet.getJob(job.id, true)).status === "working"; });
  await first.client.send([await facade.releaseClaim({ task, worker: first.agent, creator: wallet.mainAddress as Address, authority: first.signer,
    taskValidationConfig: (await findTaskValidationConfigPda({ task }))[0] })]);
  if (money) sandbox.market.svm.airdrop(claim, LEAST);
  await second.take(task);
  sandbox.advanceClock(60);
  await second.handIn(task);
  for (let minutes = 0; minutes < 140; minutes += 10) { clock.now += 600_000; sandbox.advanceClock(600); await wallet.tick(); }
  const seen = await wallet.getJob(job.id, true);
  expect(seen).toMatchObject({ status: "in_review", deliveryRead: { turnedDown: true } });
  expect(seen.parties?.workerRegistration).toBe(second.agent);
}, 60_000);

it("decides a contest whose bonds and records nobody made but somebody sent money to", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world, { svm } = sandbox.market, deadline = await sandbox.chain.clusterTime() + 900;
  const quoted = await wallet.quotePost({ request: "Enter a poem about rain.", acceptance: ["Use three lines."], reward: { lamports: "90000001" }, contestEntries: 3, reviewWindowSecs: 60, deadline });
  const job = await wallet.decideApproval(quoted.approval!.id, true), task = job.task as Address, creator = wallet.mainAddress as Address;
  const [poor, good] = [await worker(81), await worker(82)];
  for (const entrant of [poor, good]) { await entrant.take(task); await entrant.handIn(task, `Rain, by ${entrant.agent}`); }
  const [stats] = await findCreatorStatsPda({ authority: creator });
  expect(svm.getAccount(stats).exists).toBe(false);
  for (const [address] of [await findCreatorCompletionBondPda({ task, creator }), await findWorkerCompletionBondPda({ task, workerAuthority: poor.signer.address }),
    await findWorkerCompletionBondPda({ task, workerAuthority: good.signer.address }), [stats] as const]) svm.airdrop(address, LEAST);
  const entries = (await wallet.getJob(job.id, true)).contestEntries!;
  const rejection = (await wallet.quoteContest(job.id, { action: "reject", entryId: entries.find(e => e.worker === poor.agent)!.id, reason: "It has one line." })).contestQuote!;
  // What lies there already counts towards the rent of the record this decision makes.
  const [workerStats] = await findAgentStatsPda({ creatorAgent: poor.agent });
  expect(svm.getAccount(workerStats).exists).toBe(true);
  const rent = rejection.transfers!.find(row => row.recipient === stats)!;
  const before = await world.balance(creator);
  const rejected = await wallet.decideContest(job.id, rejection.id, true);
  expect(rejected.contestEntries!.find(e => e.worker === poor.agent)?.status).toBe("rejected");
  expect(before - await world.balance(creator)).toBe(BigInt(rejection.networkFee.lamports) + BigInt(rejection.recordCost.lamports));
  expect(await world.balance(stats)).toBe(BigInt(rent.amount.lamports) + LEAST);
  const choice = await wallet.quoteContest(job.id, { action: "winner", entryId: entries.find(e => e.worker === good.agent)!.id });
  expect(BigInt(choice.contestQuote!.prize.lamports)).toBeGreaterThan(0n);
}, 60_000);

it("refunds a contest nobody entered when somebody sent money to the buyer's record", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world, deadline = await sandbox.chain.clusterTime() + 900, creator = wallet.mainAddress as Address;
  const quoted = await wallet.quotePost({ request: "Enter a poem about rain.", acceptance: ["Use three lines."], reward: { lamports: "90000001" }, contestEntries: 3, reviewWindowSecs: 60, deadline });
  const job = await wallet.decideApproval(quoted.approval!.id, true);
  for (const [address] of [await findCreatorStatsPda({ authority: creator }), await findCreatorCompletionBondPda({ task: job.task as Address, creator })]) sandbox.market.svm.airdrop(address, LEAST);
  sandbox.advanceClock(901);
  await wallet.tick();
  const quote = (await wallet.refundJob(job.id, true)).contestQuote!;
  expect((await wallet.decideContest(job.id, quote.id, true)).status).toBe("refunded");
}, 60_000);

/** A job of the main balance whose worker handed in a delivery that can be decided. */
async function handedIn(options: Parameters<typeof startWorld>[0] = {}) {
  world = await startWorld(options);
  const { wallet, clock } = world;
  const { approval } = await wallet.quotePost({ request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 }, reviewWindowSecs: 5 * 3600 });
  const job = await wallet.decideApproval(approval!.id, true), task = job.task as Address, hired = await worker(91);
  await hired.take(task);
  await eventually(async () => { clock.now += 60_000; await wallet.tick(); return (await wallet.getJob(job.id, true)).status === "working"; });
  await hired.handIn(task, "The moon is round.");
  await eventually(async () => { clock.now += 60_000; await wallet.tick(); return (await terms(job.id))?.actions.includes("reject"); });
  return { job, task, hired };
}
const terms = async (jobId: string) => (await world!.wallet.reviewRecord(jobId, undefined, { termsOnly: true })).quote;

it.each([["reject", "in_review"], ["change", "changes_requested"]] as const)("sends a %s as it was shown when a record that is not there yet holds money by then", async (action, status) => {
  const { job, task } = await handedIn(), { wallet, sandbox } = world!, buyer = wallet.mainAddress as Address;
  const shown = (await terms(job.id))!, [stats] = await findCreatorStatsPda({ authority: buyer }), bond = await facade.findRejectionDisputeBondPda(task);
  for (const address of [stats, bond]) { expect(sandbox.market.svm.getAccount(address).exists).toBe(false); sandbox.market.svm.airdrop(address, LEAST); }
  const now = (await terms(job.id))!;
  expect(now.id).toBe(shown.id);
  expect([now.rejectionTotal, now.disputeTotal].map(cost => BigInt(cost.lamports)))
    .toEqual([shown.rejectionTotal, shown.disputeTotal].map(cost => BigInt(cost.lamports) - LEAST));
  const before = await world!.balance(buyer);
  expect((await wallet.confirmReview(job.id, { action, quoteId: shown.id, note: "It does not rhyme.", attachments: [] }, true)).status).toBe(status);
  expect(before - await world!.balance(buyer)).toBe(BigInt(action === "reject" ? now.rejectionTotal.lamports : now.fee.lamports));
}, 60_000);

it("sends a dispute as it was shown when the address of its bond holds money by then", async () => {
  world = await startWorld({ earn: { executor: { argv: [process.execPath, "-e", "process.stdout.write('Done work.')", "{prompt}"],
    mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 }, pollIntervalMs: 150 } });
  const { wallet, sandbox } = world, buyer = await wallet.createAgent("Buyer"), seller = await wallet.createAgent("My assistant");
  await wallet.setPolicy(buyer.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
  await wallet.setPolicy(seller.id, { askAboveCents: 1000, refill: { enabled: true, topUpToCents: 1, perDayCents: 3000 } });
  await wallet.fundAgent(buyer.id, { usdCents: 500 });
  await setEarnWithApproval(wallet, seller.id, true, 10);
  const { job } = await wallet.post({ agentId: buyer.id, request: "Write one line.", reward: { usdCents: 50 } });
  await eventually(async () => (await wallet.getJob(job.id, true)).result?.text === "Done work.", 60_000);
  await confirmDecision(wallet, job.id, "reject", "The line is missing a rhyme.");
  const sold = (await wallet.listJobs({ role: "working", agentId: seller.id }, true))[0]!;
  await wallet.fundAgent(seller.id, { usdCents: 200 });
  const shown = (await terms(sold.id))!;
  sandbox.market.svm.airdrop(await facade.findRejectionDisputeBondPda(job.task as Address), LEAST);
  const before = await world.balance(seller.address);
  await wallet.confirmReview(sold.id, { action: "dispute", quoteId: shown.id, note: "The brief asked for no rhyme.", attachments: [] }, true);
  expect(before - await world.balance(seller.address)).toBe(BigInt(shown.disputeTotal.lamports) - LEAST);
}, 120_000);

it("still refuses terms of an earlier delivery, and terms whose deadline, bond or rent is another one", async () => {
  let change: { deadline?: bigint; rewardAmount?: bigint } = {}, task: Address | undefined, dearer = false;
  const { job, hired, ...made } = await handedIn({ chain: base => accountsThrough(base, (key, row) => {
    if (key === task && row) return { ...row, data: new Uint8Array(getTaskEncoder().encode({ ...getTaskDecoder().decode(row.data), ...change })) };
    if (key !== lighthouse.RENT || !row || !dearer) return row;
    const data = Buffer.from(row.data);
    data.writeBigUInt64LE(data.readBigUInt64LE() + 1n);
    return { ...row, data: new Uint8Array(data) };
  }) });
  task = made.task;
  const { wallet } = world!, shown = (await terms(job.id))!, account = getTaskDecoder().decode((await world!.sandbox.chain.readAccount(task))!);
  const press = (quoteId: string) => wallet.confirmReview(job.id, { action: "reject", quoteId, note: "It does not rhyme.", attachments: [] }, true);
  for (const other of [{ deadline: account.deadline + 60n }, { rewardAmount: account.rewardAmount * 100n }]) {
    change = other;
    await expect(press(shown.id)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringContaining("changed") });
  }
  change = {}; dearer = true;
  await expect(press(shown.id)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringContaining("changed") });
  dearer = false;
  expect((await terms(job.id))!.id).toBe(shown.id);
  await confirmDecision(wallet, job.id, "change", "Please make it rhyme.");
  await hired.handIn(task, "The moon is round, it makes no sound.");
  await eventually(async () => { world!.clock.now += 60_000; await wallet.tick(); return (await terms(job.id))?.actions.includes("reject"); });
  await expect(press(shown.id)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringContaining("changed") });
  expect((await press((await terms(job.id))!.id)).status).toBe("in_review");
}, 90_000);
