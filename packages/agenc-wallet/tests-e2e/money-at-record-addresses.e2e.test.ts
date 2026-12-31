// The addresses of a job's records follow from public data, so anybody can send money there before a record exists or after it
// was closed. That is no record: the wallet follows the worker who holds the job, and a contest is decided as without it.
import { createHash } from "node:crypto";
import path from "node:path";
import { lamports, type Address } from "@solana/kit";
import { loadState } from "@tetsuo-ai/agenc-worker";
import {
  facade, findCreateTaskHumanlessAuthorityRateLimitPda, getAuthorityRateLimitSize, findAgentPda, findAgentStatsPda, findClaimPda, findCreatorCompletionBondPda, findCreatorStatsPda, findTaskJobSpecPda, findTaskValidationConfigPda,
  findEscrowPda, findTaskSubmissionPda, findWorkerCompletionBondPda, getAgentRegistrationDecoder, getAgentRegistrationEncoder, getTaskDecoder, getTaskEncoder,
  getTaskJobSpecDecoder, lighthouse, values, findProtocolConfigPda, findWorkerStatsPda, SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET,
} from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { executor, openJob, usdcOf, workingWorld } from "./standing-world.js";
import { vmRpc } from "./startup-rpc.js";
import { createRpcChain, type RawAccount } from "../src/chain.js";
import { readProtocolConfig } from "../src/market.js";
import { feeQuote } from "../src/priority-fee.js";
import { accountsThrough, CENT, confirmDecision, eventually, ownerShown, REVIEW_ALLOWANCE, setEarnWithApproval, startWorld, type World } from "./harness.js";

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

/** A contest with two entries, of which the first is not wanted. */
async function contest(options: Parameters<typeof startWorld>[0] = {}) {
  world = await startWorld(options);
  const { wallet, sandbox } = world, deadline = await sandbox.chain.clusterTime() + 900, creator = wallet.mainAddress as Address;
  const quoted = await wallet.quotePost({ request: "Enter a poem about rain.", acceptance: ["Use three lines."], reward: { lamports: "90000001" }, contestEntries: 3, reviewWindowSecs: 60, deadline });
  const job = await wallet.decideApproval(quoted.approval!.id, true), task = job.task as Address;
  const enter = async (seed: number, submits = true) => {
    const entrant = await worker(seed), claim = await entrant.take(task);
    if (submits) await entrant.handIn(task, `Rain, by ${entrant.agent}`);
    return { ...entrant, claim, submission: (await findTaskSubmissionPda({ claim }))[0] };
  };
  const [stats] = await findCreatorStatsPda({ authority: creator }), [escrow] = await findEscrowPda({ task });
  /** More money on every account of the contest, and on the record that is not there yet. */
  const more = (...others: Address[]) => { for (const address of [task, escrow, ...others]) { sandbox.market.expireBlockhash(); sandbox.market.svm.airdrop(address, LEAST); } };
  const quote = async (input: Parameters<typeof wallet.quoteContest>[1]) => (await wallet.quoteContest(job.id, input)).contestQuote!;
  const entry = async (of: { agent: Address }) => (await wallet.getJob(job.id, true)).contestEntries!.find(e => e.worker === of.agent)!;
  return { wallet, sandbox, job, task, creator, stats, escrow, enter, more, quote, entry };
}

it("settles a contest as it was shown when its accounts hold more money by then", async () => {
  const { wallet, job, creator, stats, enter, more, quote, entry } = await contest(), [poor, good] = [await enter(81), await enter(82)];
  const rejection = await quote({ action: "reject", entryId: (await entry(poor)).id, reason: "It has one line." });
  more(stats, poor.claim, poor.submission);
  world!.sandbox.advanceClock(61);
  await poor.client.send([await facade.updateAgent({ authority: poor.signer, agent: poor.agent, endpoint: "https://moved.test" })]);
  const [mine, theirs] = [await world!.balance(creator), await world!.balance(poor.signer.address)];
  await wallet.decideContest(job.id, rejection.id, true);
  expect((await entry(poor)).status).toBe("rejected");
  expect(mine - await world!.balance(creator)).toBe(BigInt(rejection.networkFee.lamports) + BigInt(rejection.recordCost.lamports) - LEAST);
  expect(await world!.balance(poor.signer.address) - theirs).toBe(BigInt(rejection.entryRefund.lamports) + 2n * LEAST);
  const choice = await quote({ action: "winner", entryId: (await entry(good)).id });
  more(good.claim, good.submission);
  const before = await world!.balance(good.signer.address);
  expect((await wallet.decideContest(job.id, choice.id, true, await ownerShown(wallet, job.id, choice))).status).toBe("paid");
  expect(await world!.balance(good.signer.address) - before).toBe(BigInt(choice.prize.lamports) + BigInt(choice.entryRefund.lamports) + 2n * LEAST);
}, 60_000);

it("refunds a contest, returns a claim and tidies up as it was shown when more money lies there by then", async () => {
  const { wallet, sandbox, job, creator, stats, enter, more, quote, entry } = await contest(), [good, absent] = [await enter(82), await enter(83, false)];
  const choice = await quote({ action: "winner", entryId: (await entry(good)).id });
  await wallet.decideContest(job.id, choice.id, true, await ownerShown(wallet, job.id, choice));
  const recovery = await quote({ action: "reclaim", entryId: absent.claim }), theirs = await world!.balance(absent.signer.address);
  more(absent.claim);
  expect((await wallet.decideContest(job.id, recovery.id, true)).contestClaims).toHaveLength(0);
  expect(await world!.balance(absent.signer.address) - theirs).toBe(BigInt(recovery.entryRefund.lamports) + LEAST);
  const cleanup = await quote({ action: "cleanup", entryId: "" }), before = await world!.balance(creator);
  sandbox.market.expireBlockhash();
  sandbox.market.svm.airdrop(job.task as Address, LEAST);
  await wallet.decideContest(job.id, cleanup.id, true);
  expect(await world!.balance(creator) - before).toBe(BigInt(cleanup.transfers![0]!.amount.lamports) - BigInt(cleanup.networkFee.lamports) + LEAST);
  await wallet.close();

  const empty = await contest(), nobody = await empty.enter(84, false);
  empty.sandbox.advanceClock(1_200);
  await world!.wallet.tick();
  const refund = await empty.quote({ action: "cancel", entryId: "" }), mine = await world!.balance(empty.creator);
  empty.more(empty.stats, nobody.claim);
  expect((await empty.wallet.decideContest(empty.job.id, refund.id, true)).status).toBe("refunded");
  const back = refund.transfers!.filter(row => row.recipient === empty.creator).reduce((sum, row) => sum + BigInt(row.amount.lamports), 0n);
  // What came to the prize account and to the record counts for the buyer. The contest's own record still holds its share.
  expect(await world!.balance(empty.creator) - mine).toBe(back - BigInt(refund.networkFee.lamports) - BigInt(refund.recordCost.lamports) + 2n * LEAST);
  expect(stats).not.toBe(empty.stats);
}, 90_000);

it("lets a contest decision land when money comes to its accounts while it is on its way", async () => {
  let arrive: (() => void) | undefined;
  const { wallet, job, stats, enter, more, quote, entry } = await contest({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
    const run = arrive;
    arrive = undefined;
    run?.();
    return base.sendAndConfirm(tx, guard);
  } }) }), poor = await enter(81);
  const rejection = await quote({ action: "reject", entryId: (await entry(poor)).id, reason: "It has one line." });
  arrive = () => { for (const address of [job.task as Address, stats, poor.claim, poor.submission]) world!.sandbox.market.svm.airdrop(address, LEAST); };
  await wallet.decideContest(job.id, rejection.id, true);
  expect(arrive).toBeUndefined();
  expect((await entry(poor)).status).toBe("rejected");
}, 60_000);

it("still refuses a contest decision when an account holds less or says something else than was shown", async () => {
  const asIs = (_: Address, row: RawAccount | null) => row;
  let seen: typeof asIs = asIs;
  const { wallet, job, stats, escrow, enter, quote, entry } = await contest({ chain: base => accountsThrough(base, (key, row) => seen(key, row)) }), good = await enter(82);
  const refused = async (input: Parameters<typeof quote>[0], then: typeof asIs) => {
    seen = then;
    const shown = await quote(input);
    seen = asIs;
    await expect(wallet.decideContest(job.id, shown.id, true, await ownerShown(wallet, job.id, shown))).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  };
  const winner = { action: "winner" as const, entryId: (await entry(good)).id };
  for (const richer of [escrow, good.claim, good.submission]) await refused(winner, (key, row) => key === richer && row ? { ...row, lamports: row.lamports + 1n } : row);
  await refused(winner, (key, row) => key === good.agent && row
    ? { ...row, data: new Uint8Array(getAgentRegistrationEncoder().encode({ ...getAgentRegistrationDecoder().decode(row.data), reputation: 9_600 })) } : row);
  // The record this rejection makes was cheaper when it was shown.
  await refused({ action: "reject", entryId: winner.entryId, reason: "It has one line." }, (key, row) => key === stats
    ? { owner: "11111111111111111111111111111111" as Address, lamports: LEAST, data: new Uint8Array(), executable: false } : row);
  const shown = await quote(winner);
  expect((await wallet.decideContest(job.id, shown.id, true, await ownerShown(wallet, job.id, shown))).status).toBe("paid");
}, 60_000);

it("never pays more network fee for a contest decision than was shown, and less when the network asks less", async () => {
  let price = 2_000n;
  const sent: (bigint | undefined)[] = [];
  const { wallet, job, enter, quote, entry } = await contest({ chain: base => ({ ...base,
    quoteFee: async () => { const most = feeQuote.getStore()?.maximumPriorityFee; return 5_000n + (most !== undefined && most < price ? most : price); },
    clientFor: (signer, options) => { sent.push(options?.expectedFee); return base.clientFor(signer, options); } }) }), [first, second] = [await enter(81), await enter(82)];
  for (const [entrant, later, paid] of [[first, 90_000n, 7_000n], [second, 1_000n, 6_000n]] as const) {
    price = 2_000n;
    const shown = await quote({ action: "reject", entryId: (await entry(entrant)).id, reason: "It has one line." });
    expect(shown.networkFee.lamports).toBe("7000");
    price = later;
    await wallet.decideContest(job.id, shown.id, true);
    expect(sent.filter(fee => fee !== undefined).at(-1)).toBe(paid);
    expect((await entry(entrant)).status).toBe("rejected");
  }
}, 60_000);

/** An agent of this wallet that picks its jobs by hand, and one open job. */
async function picking(options: NonNullable<Parameters<typeof startWorld>[0]> = {}) {
  world = await startWorld({ ...options, earn: { chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100,
    executor: { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"], mode: "sandboxed", jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] } } });
  const { wallet, sandbox, dataDir } = world, { id, address } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const { task } = await sandbox.postOpenJob({ title: "A job", instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  await wallet.fundAgent(id, { usdCents: 2000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, id, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.jobs.length === 1);
  const [agent] = await findAgentPda({ agentId: values.hexToBytes(loadState(path.join(dataDir, "earn", id)).agentIdHex!) });
  const [claim] = await findClaimPda({ task: task as Address, bidder: agent }), [submission] = await findTaskSubmissionPda({ claim });
  return { wallet, sandbox, id, task, worker: address as Address, claim, submission,
    async take() {
      await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
      await eventually(async () => (await wallet.openWork(id)).held?.resultHash);
    } };
}

it.each(["claim", "submit", "release"] as const)("does a %s as it was shown when its accounts hold more money by then", async action => {
  const { wallet, sandbox, id, task, worker, claim, submission, take } = await picking(), { svm } = sandbox.market;
  if (action !== "claim") await take();
  const before = await sandbox.chain.getBalance(worker), quote = await wallet.quoteWork(id, task, action);
  for (const address of action === "claim" ? [claim] : [claim, submission]) svm.airdrop(address, LEAST);
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  const net = await sandbox.chain.getBalance(worker) - before, shown = BigInt(quote.balances.find(row => row.account === worker)!.net.lamports);
  // The rent of a new account is lower by what lay there, and what came to the claim goes back with the deposit.
  expect(net).toBe(shown + (action === "submit" ? 2n : 1n) * LEAST);
}, 60_000);

it("lands a give-back when money comes to its claim while it is on its way", async () => {
  let sent = () => {};
  const { wallet, sandbox, id, task, worker, claim, take } = await picking({ transport: base => ({ ...base, sendAndConfirm: async (tx, guard) => { sent(); return base.sendAndConfirm(tx, guard); } }) });
  await take();
  const before = await sandbox.chain.getBalance(worker), quote = await wallet.quoteWork(id, task, "release");
  sent = () => { sent = () => {}; sandbox.market.svm.airdrop(claim, lamports(1n)); };
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await sandbox.chain.getBalance(worker) - before).toBe(BigInt(quote.balances.find(row => row.account === worker)!.net.lamports) + 1n);
}, 60_000);

it.each(["submit", "release"] as const)("still refuses a %s when the claim holds less than was shown", async action => {
  const { wallet, sandbox, id, task, claim, submission, take } = await picking(), { svm } = sandbox.market;
  await take();
  const quote = await wallet.quoteWork(id, task, action), raw = svm.getAccount(claim);
  if (!raw.exists) throw new Error("Missing claim");
  svm.setAccount({ ...raw, lamports: lamports(raw.lamports - 1n) });
  await expect(wallet.decideWork(quote.id, true)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "The job or its quote changed. Review a new quote." });
  expect(svm.getAccount(claim)).toMatchObject({ exists: true, lamports: raw.lamports - 1n });
  expect(svm.getAccount(submission).exists).toBe(false);
}, 60_000);

async function usdcJob(options: Parameters<typeof workingWorld>[0] = {}) {
  const started = await workingWorld(options);
  world = started.world;
  const { id, wallet, address } = started, { sandbox, dataDir } = world;
  const { task } = await openJob(world, wallet, id, "USDC");
  const [agent] = await findAgentPda({ agentId: values.hexToBytes(loadState(path.join(dataDir, "earn", id)).agentIdHex!) });
  const [claim] = await findClaimPda({ task: task as Address, bidder: agent });
  const [record] = await findWorkerStatsPda({ worker: agent });
  const [book] = await facade.findTokenLedgerPda(task as Address);
  const [submission] = await findTaskSubmissionPda({ claim });
  return { sandbox, wallet, id, address, task, claim, record, book, submission };
}

it.each(["read", "simulation"])("takes a USDC job when a payment reaches the worker record after the %s", async first => {
  let target: Address | undefined;
  // Work by hand reads the record ahead. A room asks for it after simulating.
  const { wallet, id, task, record, sandbox } = await usdcJob({
    earn: { executor: { ...executor, byHand: first === "read" } },
    chain: (base, sandbox) => ({
      ...base,
      async simulateWork(...args) {
        const account = target;
        if (account && first === "read") sandbox.market.svm.airdrop(account, LEAST);
        const result = await base.simulateWork!(...args);
        if (account && first === "simulation") sandbox.market.svm.airdrop(account, LEAST);
        target = undefined;
        return result;
      },
    }),
  });
  target = record;
  const quote = await wallet.quoteWork(id, task, "claim");
  const rent = BigInt(quote.job.recordRent.lamports);
  expect(target).toBeUndefined();
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await sandbox.chain.getBalance(record)).toBe(rent + (first === "read" ? LEAST : 0n));
});

it.each(["submit", "release"] as const)("keeps the USDC take and %s fees when a payment changes compute use", async action => {
  const { sandbox, wallet, id, address, task, claim, record, book, submission } = await usdcJob();
  const { svm } = sandbox.market;
  const before = await usdcOf(world!, address);
  await wallet.close();
  // Price and sign through the app's RPC path, served in process by this same VM.
  const [protocol] = await findProtocolConfigPda(), config = svm.getAccount(protocol);
  if (!config.exists) throw Error("Missing protocol");
  const bytes = Buffer.from(config.data);
  bytes.writeUInt16LE(SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET);
  svm.setAccount({ ...config, data: Uint8Array.from(bytes) });
  const rpc = vmRpc(svm);
  const live = world!.wallet = await world!.reopen({ chain: createRpcChain({
    network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const request = payload as Parameters<typeof rpc.respond>[0];
      return { jsonrpc: "2.0", id: request.id, result: rpc.respond(request) } as never;
    },
  }) });
  await eventually(async () => (await live.openWork(id, 0, task).catch(() => null))?.jobs.length);
  for (const step of ["claim", action] as const) {
    if (step !== "claim") await eventually(async () => (await live.openWork(id)).held?.canSubmit);
    const quote = await live.quoteWork(id, task, step), balance = await world!.balance(address);
    const net = BigInt(quote.balances.find(row => row.account === address)!.net.lamports);
    // A take saves the two new rents. Submit opens the submission and keeps
    // the claim in place. Giving back closes the claim.
    const accounts = step === "claim" ? (action === "release" ? [claim, record, book] : []) : [claim, submission];
    for (const key of accounts) { sandbox.market.expireBlockhash(); svm.airdrop(key, LEAST); }
    expect(await live.decideWork(quote.id, true)).toEqual({ approved: true });
    expect(rpc.sends.at(-1)?.fee).toBe(Number(quote.job.networkFee.lamports));
    expect(await world!.balance(address) - balance).toBe(net + (step === "claim" ? (accounts.length ? 2n : 0n) : 1n) * LEAST);
    expect(await usdcOf(world!, address)).toBe(step === "claim" ? before - 300_000n : before);
  }
});

it("refuses a USDC take when the claim costs more than shown", async () => {
  const { sandbox, wallet, id, task, claim, address } = await usdcJob();
  const { svm } = sandbox.market;
  svm.airdrop(claim, LEAST);
  const quote = await wallet.quoteWork(id, task, "claim"), raw = svm.getAccount(claim);
  if (!raw.exists) throw Error("Missing payment");
  svm.setAccount({ ...raw, lamports: lamports(0n) });
  const before = await usdcOf(world!, address);
  await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
  expect(await usdcOf(world!, address)).toBe(before);
  expect(svm.getAccount(claim).exists).toBe(false);
});

it("takes a USDC job when the ledger balance changes between its reads", async () => {
  let pay: (() => void) | undefined;
  const { wallet, id, task, sandbox, book } = await usdcJob({ chain: base => ({
    ...base,
    async simulateWork(...args) {
      pay?.();
      pay = undefined;
      return base.simulateWork!(...args);
    },
  }) });
  pay = () => sandbox.market.svm.airdrop(book, LEAST);
  const quote = await wallet.quoteWork(id, task, "claim");
  expect(pay).toBeUndefined();
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
});

it.each([false, true])("guards a late give-back when a payment fills the forfeitable deposit (%s)", async fills => {
  let sent = () => {};
  const { wallet, sandbox, id, task, worker, claim, take } = await picking({
    transport: base => ({ ...base, sendAndConfirm: async (tx, guard) => { sent(); return base.sendAndConfirm(tx, guard); } }),
  });
  await take();
  sandbox.advanceClock(Number(values.CLAIM_RELEASE_GRACE_SECS) + 1);
  const { svm } = sandbox.market, full = svm.getAccount(claim);
  if (!full.exists) throw new Error("Missing claim");
  // A prior delivery can leave the claim short of the deposit.
  svm.setAccount({ ...full, lamports: lamports(full.lamports - 2n) });
  const before = await sandbox.chain.getBalance(worker), quote = await wallet.quoteWork(id, task, "release");
  let attempted = false;
  sent = () => {
    sent = () => {};
    attempted = true;
    svm.airdrop(claim, lamports(fills ? 2n : 1n));
  };
  if (fills) {
    await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
    expect(svm.getAccount(claim)).toMatchObject({ exists: true, lamports: full.lamports });
  } else {
    expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
    expect(await sandbox.chain.getBalance(worker) - before).toBe(BigInt(quote.balances.find(row => row.account === worker)!.net.lamports) + 1n);
  }
  expect(attempted).toBe(true);
}, 60_000);

it("shows full posting rent for a funded SOL address and refuses a higher rent", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world, { svm } = sandbox.market;
  const [record] = await findCreateTaskHumanlessAuthorityRateLimitPda({ creator: wallet.mainAddress as Address });
  const full = await sandbox.chain.getMinimumBalanceForRentExemption(getAuthorityRateLimitSize());
  svm.airdrop(record, LEAST);
  const post = () => wallet.quotePost({ request: "Write one line about salt.", reward: { usdCents: 50 } });
  const { approval } = await post();
  expect(approval!.firstRecordRent?.lamports).toBe(String(full));
  const rent = svm.getRent();
  rent.lamportsPerByteYear += 1n;
  svm.setRent(rent);
  await expect(wallet.decideApproval(approval!.id, true)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(svm.getAccount(record)).toMatchObject({ lamports: LEAST });
  rent.lamportsPerByteYear -= 1n;
  svm.setRent(rent);
  expect((await wallet.decideApproval((await post()).approval!.id, true)).status).toBe("waiting");
  expect(svm.getAccount(record)).toMatchObject({ exists: true, lamports: full });
  expect((await post()).approval!.firstRecordRent).toBeUndefined();
});
