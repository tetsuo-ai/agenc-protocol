// Getting money back: a job nobody starts refunds itself; a provider who
// starts and never delivers is cancelled after the deadline. A delivery is
// different: the buyer has read it, so turning it down (a person's call, not
// an agent's) holds the price instead of handing it back. Since revision 9
// the provider may dispute the turn-down within 72 hours, posting a bond; if
// it does not, the price comes back then. A disputed turn-down is ruled by
// the marketplace's reviewers; if nobody rules, the price comes back too.
import type { Address } from "@solana/kit";
import {
  TaskStatus,
  findClaimPda,
  findTaskJobSpecPda,
  findTaskSubmissionPda,
  getAgentStatsDecoder,
  getTaskDecoder,
  getTaskEncoder,
  getTaskJobSpecDecoder,
  getTaskSubmissionDecoder,
  values,
} from "@tetsuo-ai/marketplace-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { Chain, RawAccount } from "../src/chain.js";
import { providerRecordAddress, readListing, sendFrozenExpiry } from "../src/market.js";
import { confirmDecision, confirmPayout, REVIEW_ALLOWANCE, CENT, CHECK_FEE, MARKER_SPACE, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => {
  await world?.wallet.close();
  world = null;
});

/** How many of a provider's deliveries were turned down, as its marketplace record says. */
async function turnDowns(current: World, provider: string): Promise<bigint | null> {
  const data = await current.sandbox.chain.readAccount(await providerRecordAddress(provider as Address));
  return data === null ? null : getAgentStatsDecoder().decode(data).tasksRejected;
}

async function submissionOf(current: World, task: string, provider: string) {
  const [claim] = await findClaimPda({ task: task as Address, bidder: provider as Address });
  const [submission] = await findTaskSubmissionPda({ claim });
  return getTaskSubmissionDecoder().decode((await current.sandbox.chain.readAccount(submission))!);
}

/** The reason the chain holds for a delivery that was turned down. */
async function recordedReason(current: World, task: string, provider: string): Promise<string> {
  return values.bytesToHex(new Uint8Array((await submissionOf(current, task, provider)).rejectionHash));
}

async function fundedAgent(current: World, cents = 300) {
  const agent = await current.wallet.createAgent("My assistant");
  await current.wallet.setPolicy(agent.id, {
    askAboveCents: 100,
    refill: REVIEW_ALLOWANCE,
  });
  await current.wallet.fundAgent(agent.id, { usdCents: cents });
  return agent;
}

describe("refunds", () => {
  it("refunds a job nobody starts, by itself", async () => {
    world = await startWorld();
    const { wallet, listing, clock } = world;
    const agent = await fundedAgent(world);
    const before = await world.balance(agent.address);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    expect(job.status).toBe("waiting");

    clock.now += 9 * 60_000;
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).status).toBe("waiting");

    clock.now += 2 * 60_000;
    world.sandbox.advanceClock(11 * 60);
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).status).toBe("waiting");

    // The serial provider has the full agreed delivery window to start.
    world.sandbox.advanceClock(49 * 60 + 1);
    clock.now += (49 * 60 + 1) * 1000;
    await wallet.tick();
    await wallet.tick();
    const refunded = await wallet.getJob(job.id, true);
    expect(refunded.status).toBe("refunded");
    expect(refunded.statusText).toMatch(/price returned/);
    const after = await world.balance(agent.address);
    // The whole price came back. What is gone is exactly what the network
    // keeps: the marker the tidied job record was compacted into, the
    // buyer's one-time rate-limit record, four transaction fees, the
    // signatures of the safety check of the request (its deposit came back),
    // and (revision 9) the buyer's record of turn-downs and cancels, which
    // this first cancel started.
    const rent = (space: number) => world!.sandbox.chain.getMinimumBalanceForRentExemption(space);
    expect(before - after).toBe(
      (await rent(MARKER_SPACE)) +
        (await rent(67)) +
        (await rent(129)) +
        4n * 5_000n +
        CHECK_FEE,
    );
    expect((await wallet.overview()).agents[0]!.spent.lamports).toBe("0");
  });

  it("lets the buyer cancel a waiting job at once", async () => {
    world = await startWorld();
    const { wallet, listing } = world;
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    const refunded = await wallet.refundJob(job.id, false, agent.id);
    expect(refunded.status).toBe("refunded");
  });

  it.each(["automatic", "manual"])("cancels after the deadline when the provider started and never delivered (%s)", async mode => {
    world = await startWorld();
    const { wallet, sandbox, clock } = world;
    const listing = await sandbox.addService({
      name: "Sleepy Provider",
      category: "writing",
      summary: "Takes the job and goes quiet.",
      priceLamports: 30n * CENT,
      deliverySecs: 600,
      replyPrefix: "",
      noShow: true,
    });
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "Anything." });
    await sandbox.workOnce();
    const working = await wallet.getJob(job.id, true);
    expect(working.status).toBe("working");
    expect(working.canRefund).toBe(false);
    expect(working.refundQuote).toBeUndefined();
    // A started job cannot be cancelled before the provider's deadline.
    await expect(wallet.refundJob(job.id, true)).rejects.toMatchObject({ code: "NOT_ALLOWED" });

    sandbox.advanceClock(600 + 180);
    clock.now += 13 * 60_000;
    if (mode === "manual") await wallet.refundJob(job.id, true);
    else await wallet.tick();
    const refunded = await wallet.getJob(job.id, true);
    expect(refunded.status).toBe("refunded");
    if (mode === "automatic") expect(refunded.statusText).toMatch(/did not deliver in time/);
  });

  it("holds the price when a person turns a delivery down, and refunds the buyer when the provider does not dispute", async () => {
    world = await startWorld();
    const { wallet, sandbox, listing, clock } = world;
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    await sandbox.workOnce();
    const delivered = await wallet.getJob(job.id, false, agent.id);
    expect(delivered.status).toBe("delivered");
    // An agent cannot turn a delivery down. A person can.
    expect(delivered.canRefund).toBe(false);
    await expect(wallet.refundJob(job.id, false, agent.id)).rejects.toMatchObject({
      code: "NOT_ALLOWED",
    });
    const looked = await wallet.getJob(job.id, true);
    expect(looked.canRefund).toBe(true);
    // Revision 9: the provider's claim started its record, and every
    // turn-down counts there.
    expect(await turnDowns(world, looked.provider!)).toBe(0n);
    expect(looked.turnDownRecorded).toBe(true);
    // The buyer's own record does not exist yet: its first turn-down or
    // cancel starts it, and the screen says what that costs.
    const recordRent = await sandbox.chain.getMinimumBalanceForRentExemption(129);
    expect(looked.firstRecordCost?.lamports).toBe(recordRent.toString());

    const beforeTurnDown = await world.balance(agent.address);
    const turnedDown = await confirmDecision(wallet, job.id, "reject");
    expect(turnedDown.status).toBe("in_review");
    // The answer itself already has the new rule, its clock and its bond:
    // the wallet read the freeze back before answering.
    expect(turnedDown.statusText).toMatch(/The time to dispute it ends.*If nobody disputes it, the price comes back then/);
    expect(turnedDown.turnDown).toMatchObject({
      disputable: true,
      disputed: false,
      ifNobodyActs: "buyer_refunded",
      providerSuspended: false,
      bond: { lamports: values.MIN_DISPUTE_BOND_LAMPORTS.toString() },
    });
    expect(turnedDown.turnDown!.disputeEndsAt).not.toBeNull();
    expect(turnedDown.reviewEndsAt).toBe(turnedDown.turnDown!.disputeEndsAt);
    expect(await turnDowns(world, looked.provider!)).toBe(1n);
    // The delivery carries a reason anyone can work out again from what the
    // chain holds: this delivery, this request, and why.
    expect(await recordedReason(world, looked.task!, looked.provider!)).toBe(
      (await wallet.reviewRecord(job.id)).entries[0]!.hash,
    );
    await wallet.tick();
    const held = await wallet.getJob(job.id, true);
    expect(held.status).toBe("in_review");
    expect(held.statusText).toMatch(/The time to dispute it ends.*If nobody disputes it, the price comes back then/);
    expect(held.turnDown).toMatchObject({
      disputable: true,
      disputed: false,
      ifNobodyActs: "buyer_refunded",
      bond: { lamports: values.MIN_DISPUTE_BOND_LAMPORTS.toString() },
    });
    expect(held.reviewEndsAt).toBe(held.turnDown!.disputeEndsAt);
    // The next look reads the same clock the answer had.
    expect(held.turnDown!.disputeEndsAt).toBe(turnedDown.turnDown!.disputeEndsAt);
    expect(held.autoApproveAt).toBeNull();
    // Nothing more to decide while it is held, and no second turn-down.
    expect(held.canApprove).toBe(false);
    expect(held.canAskChanges).toBe(false);
    expect(held.canRefund).toBe(false);
    expect(held.canDispute).toBe(false);
    await expect(wallet.refundJob(job.id, true)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    // The price did not come back yet. The turn-down cost the transaction's
    // fee and the buyer's record, once.
    expect(beforeTurnDown - (await world.balance(agent.address))).toBe(5_000n + recordRent);
    expect((await wallet.overview()).agents[0]!.held.lamports).toBe(job.price.lamports);
    // Lately names what the turn-down moved (rt12-a): the fee and the record, the same as the balance.
    const turnDownLine = (await wallet.listActivity()).find((entry) => /turned down/.test(entry.text));
    expect(turnDownLine?.amount?.lamports).toBe((5_000n + recordRent).toString());

    // Before the dispute time is up nothing settles.
    sandbox.advanceClock(71 * 3600);
    clock.now += 71 * 3600_000;
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).status).toBe("in_review");

    // Nobody disputed. The price comes back, and this wallet is the one that
    // settles it, so the job is not left hanging. It is a refund, not a payment.
    const beforeRefund = await world.balance(agent.address);
    sandbox.advanceClock(3600 + 120);
    clock.now += 3600_000 + 120_000;
    await wallet.tick();
    await wallet.tick();
    const settled = await wallet.getJob(job.id, true);
    expect(settled.status).toBe("refunded");
    expect(settled.statusText).toMatch(/did not dispute your turn-down in time, so the price came back/);
    expect((await world.balance(agent.address)) - beforeRefund).toBeGreaterThanOrEqual(
      BigInt(job.price.lamports) - 5_000n,
    );
    expect((await wallet.overview()).agents[0]!.spent.lamports).toBe("0");
    expect((await wallet.overview()).agents[0]!.held.lamports).toBe("0");
  });

  it("refunds the buyer with the provider's bond when the reviewers uphold a disputed turn-down", async () => {
    world = await startWorld();
    const { wallet, sandbox, listing } = world;
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    await sandbox.workOnce();
    await wallet.getJob(job.id, true);
    await confirmDecision(wallet, job.id, "reject");
    await wallet.tick();
    const held = await wallet.getJob(job.id, true);
    expect(held.status).toBe("in_review");

    // The reviewers rule only on a turn-down the provider disputed.
    await expect(
      sandbox.ruleOnTurnedDown({
        task: held.task as never,
        providerAgent: held.provider as never,
        payProvider: false,
      }),
    ).rejects.toThrow();
    await sandbox.disputeTurnDown({ task: held.task as never, providerAgent: held.provider as never });
    await wallet.tick();
    const disputed = await wallet.getJob(job.id, true);
    expect(disputed.status).toBe("in_review");
    expect(disputed.turnDown?.disputed).toBe(true);
    expect(disputed.statusText).toMatch(/Your turn-down was disputed/);
    const beforeRuling = await world.balance(agent.address);

    await sandbox.ruleOnTurnedDown({
      task: held.task as never,
      providerAgent: held.provider as never,
      payProvider: false,
    });
    await wallet.tick();
    const refunded = await wallet.getJob(job.id, true);
    expect(refunded.status).toBe("refunded");
    // The price and the provider's bond.
    expect((await world.balance(agent.address)) - beforeRuling).toBeGreaterThanOrEqual(
      BigInt(job.price.lamports) + values.MIN_DISPUTE_BOND_LAMPORTS,
    );
    expect((await wallet.overview()).agents[0]!.spent.lamports).toBe("0");
  });

  it("pays the provider when the reviewers overturn a disputed turn-down", async () => {
    world = await startWorld();
    const { wallet, sandbox, listing } = world;
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    await sandbox.workOnce();
    await wallet.getJob(job.id, true);
    await confirmDecision(wallet, job.id, "reject");
    await wallet.tick();
    const held = await wallet.getJob(job.id, true);
    await sandbox.disputeTurnDown({ task: held.task as never, providerAgent: held.provider as never });

    await sandbox.ruleOnTurnedDown({
      task: held.task as never,
      providerAgent: held.provider as never,
      payProvider: true,
    });
    await wallet.tick();
    const paid = await wallet.getJob(job.id, true);
    expect(paid.status).toBe("paid");
    expect((await wallet.overview()).agents[0]!.spent.lamports).toBe(job.price.lamports);
  });

  it("refunds the buyer when nobody rules on a disputed turn-down", async () => {
    world = await startWorld();
    const { wallet, sandbox, listing, clock } = world;
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    await sandbox.workOnce();
    await wallet.getJob(job.id, true);
    await confirmDecision(wallet, job.id, "reject");
    await wallet.tick();
    const held = await wallet.getJob(job.id, true);
    await sandbox.disputeTurnDown({ task: held.task as never, providerAgent: held.provider as never });
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).turnDown?.disputed).toBe(true);

    sandbox.advanceClock(72 * 3600 + 120);
    clock.now += 72 * 3600_000 + 120_000;
    await wallet.tick();
    await wallet.tick();
    const settled = await wallet.getJob(job.id, true);
    expect(settled.status).toBe("refunded");
    expect(settled.statusText).toMatch(/disputed your turn-down and nobody ruled in time, so the price came back/);
    expect((await wallet.overview()).agents[0]!.spent.lamports).toBe("0");
  });

  it("says at once that the price is back when somebody else ended the hold a moment earlier", async () => {
    let faster: (() => Promise<unknown>) | undefined;
    const through = <T extends object>(inner: T, name: string, around: (own: (...args: never[]) => unknown) => unknown): T =>
      new Proxy(inner, { get(target, key) {
        const own = Reflect.get(target, key, target) as unknown;
        if (typeof own !== "function") return own;
        return key === name ? around(own.bind(target)) : own.bind(target);
      } });
    world = await startWorld({ chain: chain => through(chain, "clientFor", client => (...signer: never[]) =>
      through(client(...signer) as object, "send", send => async (...sent: never[]) => {
        const first = faster;
        faster = undefined;
        await first?.();
        return send(...sent);
      })) });
    const { wallet, sandbox, listing, clock } = world;
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    await sandbox.workOnce();
    await wallet.getJob(job.id, true);
    await confirmDecision(wallet, job.id, "reject");
    await wallet.tick();
    const held = await wallet.getJob(job.id, true);
    expect((await wallet.overview()).agents[0]!.held.lamports).toBe(job.price.lamports);

    sandbox.advanceClock(73 * 3600);
    clock.now += 73 * 3600_000;
    faster = () => sendFrozenExpiry(sandbox.chain, sandbox.market.moderator.signer, held.task as Address, held.provider as Address);
    for (let look = 0; look < 3 && faster !== undefined; look += 1) await wallet.tick();
    expect(faster).toBeUndefined();
    expect((await wallet.overview()).agents[0]!.held.lamports).toBe("0");
    expect((await wallet.getJob(job.id, true)).status).toBe("refunded");
    expect((await wallet.overview()).agents[0]!.spent.lamports).toBe("0");
  });

  it("counts every turn-down on the provider's record, and starts the buyer's own record once", async () => {
    world = await startWorld();
    const { wallet, sandbox, listing } = world;
    const agent = await fundedAgent(world, 500);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku about rain." });
    await sandbox.workOnce();
    const looked = await wallet.getJob(job.id, true);
    expect(looked.status).toBe("delivered");
    const provider = looked.provider!;
    expect(await turnDowns(world, provider)).toBe(0n);
    expect(looked.turnDownRecorded).toBe(true);
    const recordRent = await sandbox.chain.getMinimumBalanceForRentExemption(129);
    expect(looked.firstRecordCost?.lamports).toBe(recordRent.toString());

    // The first turn-down pays the fee and starts the buyer's record.
    const balance = await world.balance(agent.address);
    const turnedDown = await confirmDecision(wallet, job.id, "reject");
    expect(turnedDown.status).toBe("in_review");
    expect(balance - (await world.balance(agent.address))).toBe(5_000n + recordRent);
    expect(await turnDowns(world, provider)).toBe(1n);
    expect(await recordedReason(world, looked.task!, provider)).toBe(
      (await wallet.reviewRecord(job.id)).entries[0]!.hash,
    );

    // A later turn-down costs only its fee.
    const { job: next } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku about snow." });
    await sandbox.workOnce();
    const again = await wallet.getJob(next.id, true);
    expect(again.turnDownRecorded).toBe(true);
    expect(again.firstRecordCost).toBeNull();
    const balanceAgain = await world.balance(agent.address);
    await confirmDecision(wallet, next.id, "reject");
    expect(balanceAgain - (await world.balance(agent.address))).toBe(5_000n);
    expect(await turnDowns(world, provider)).toBe(2n);
    // Each reason names its own delivery.
    expect(await recordedReason(world, again.task!, provider)).not.toBe(
      await recordedReason(world, looked.task!, provider),
    );
  });

  it("does not let one agent touch another agent's job", async () => {
    world = await startWorld();
    const { wallet, listing } = world;
    const mine = await fundedAgent(world);
    const other = await wallet.createAgent("Someone else");
    const { job } = await wallet.hire({ agentId: mine.id, listing, request: "A haiku." });
    await expect(wallet.getJob(job.id, false, other.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(wallet.refundJob(job.id, false, other.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

/** The next `times` looks at the task of one job get `answer` in place of what the marketplace has. */
interface Said { task?: string; times: number; answer: (row: RawAccount) => RawAccount | null }
const answering = (said: Said) => (base: Chain): Chain => {
  const say = (key: string, row: RawAccount | null) => {
    if (key !== said.task || row === null || said.times === 0) return row;
    const answer = said.answer(row);
    if (answer !== row) said.times -= 1;
    return answer;
  };
  return { ...base,
    readRawAccount: async key => say(key, await base.readRawAccount(key)),
    readRawAccounts: async (keys, slot) => (await base.readRawAccounts(keys, slot)).map((row, i) => say(keys[i]!, row)) };
};
const statusOf = (row: RawAccount) => row.data.length === MARKER_SPACE ? null : getTaskDecoder().decode(row.data).status;
const withStatus = (status: TaskStatus) => (row: RawAccount): RawAccount => statusOf(row) === null || statusOf(row) === status ? row
  : { ...row, data: Uint8Array.from(getTaskEncoder().encode({ ...getTaskDecoder().decode(row.data), status })) };

describe("an end the marketplace does not show", () => {
  it.each([["a cancelled request", 1], ["a cancelled hire", 1], ["a paid request", 3]] as const)(
    "collects the deposits of %s when the first looks after its end show it as it was before", async (kind, looks) => {
      const said: Said = { times: 0, answer: row => row };
      world = await startWorld({ chain: answering(said) });
      const { wallet, sandbox, listing, clock } = world;
      const agent = await fundedAgent(world);
      const { job } = kind === "a cancelled hire" ? await wallet.hire({ agentId: agent.id, listing, request: "A haiku." })
        : await wallet.post({ agentId: agent.id, request: "A haiku.", reward: { lamports: (20n * CENT).toString() } });
      if (kind === "a paid request") expect(await sandbox.workOnce()).toBe(1);
      const task = (await wallet.getJob(job.id, true)).task as Address;
      const before = (await sandbox.chain.readRawAccount(task))!;
      // A node that has not seen the last transaction yet.
      Object.assign(said, { task, times: looks, answer: (row: RawAccount) => row.data.length === before.data.length && statusOf(row) !== statusOf(before) ? before : row });
      const [status, collected] = kind === "a paid request" ? ["paid", /^Collected the rest of the deposits/] as const : ["refunded", /^Collected the deposits/] as const;
      if (status === "paid") await confirmPayout(wallet, job.id);
      else await wallet.refundJob(job.id, false, agent.id);
      for (let round = 0; said.times > 0 && round < 30; round += 1, clock.now += 20_000) await wallet.tick();
      clock.now += 61_000;
      await wallet.tick();
      expect((await wallet.getJob(job.id, true)).status).toBe(status);
      expect((await sandbox.chain.readAccount(task))!.length).toBe(MARKER_SPACE);
      expect((await wallet.listActivity(20)).filter(row => row.jobId === job.id && collected.test(row.text))).toHaveLength(1);
      expect((await readListing(sandbox.chain, listing))!.openJobs).toBe(0);
    }, 60_000);

  it("does not end a job on one look, and goes on with one whose end was shown twice and did not happen", async () => {
    const said: Said = { times: 0, answer: withStatus(TaskStatus.Cancelled) };
    world = await startWorld({ chain: answering(said) });
    const { wallet, sandbox, listing, clock } = world;
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    said.task = (await wallet.getJob(job.id, true)).task!;
    const lines = async () => (await wallet.listActivity(20)).filter(row => row.jobId === job.id).map(row => row.text);
    const status = async () => (await wallet.listJobs({ role: "buying" }, true))[0]!.status;
    const first = await lines();

    said.times = 1;
    await wallet.tick();
    expect(said.times).toBe(0);
    expect([await status(), await lines()]).toEqual(["waiting", first]);

    said.times = 2;
    await wallet.tick();
    expect(said.times).toBe(0);
    expect(await status()).toBe("refunded");
    expect((await lines())[0]).toBe("Haiku Writer was cancelled and the price came back.");
    clock.now += 61_000;
    await wallet.tick();
    expect([await status(), await lines()]).toEqual(["waiting",
      ["Haiku Writer was shown as cancelled, but it was not. The job is still running and its price is still held.", ...first]]);

    // It is an order like any other again.
    expect(await sandbox.workOnce()).toBe(1);
    await wallet.tick();
    expect(await status()).toBe("delivered");
    expect((await confirmPayout(wallet, job.id)).status).toBe("paid");
  }, 60_000);

  it("takes a payment that did not happen off what the agent spent", async () => {
    const said: Said = { times: 0, answer: withStatus(TaskStatus.Completed) };
    world = await startWorld({ chain: answering(said) });
    const { wallet, listing, clock } = world;
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    said.task = (await wallet.getJob(job.id, true)).task!;
    const spent = async () => (await wallet.overview()).agents[0]!.spent.lamports;
    const status = async () => (await wallet.listJobs({ role: "buying" }, true))[0]!.status;
    said.times = 2;
    await wallet.tick();
    expect([await status(), await spent()]).toEqual(["paid", (20n * CENT).toString()]);
    for (const wait of [5 * 60_000, 61_000]) {
      clock.now += wait;
      await wallet.tick();
    }
    expect([await status(), await spent()]).toEqual(["waiting", "0"]);
    expect((await wallet.listActivity(20)).find(row => row.jobId === job.id)!.text)
      .toBe("Haiku Writer was shown as paid, but it was not. The job is still running and its price is still held.");
  }, 60_000);

  it("keeps looking for a finished job that is not shown at all, and collects its deposits when it is", async () => {
    const said: Said = { times: 0, answer: row => statusOf(row) === TaskStatus.Cancelled ? null : row };
    world = await startWorld({ chain: answering(said) });
    const { wallet, sandbox, listing, clock } = world;
    const agent = await fundedAgent(world);
    const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
    const task = (await wallet.getJob(job.id, true)).task as Address;
    Object.assign(said, { task, times: 4 });
    await wallet.refundJob(job.id, false, agent.id);
    for (let round = 0; said.times > 0 && round < 30; round += 1, clock.now += 5 * 60_000) await wallet.tick();
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).status).toBe("refunded");
    expect((await sandbox.chain.readAccount(task))!.length).toBe(MARKER_SPACE);
  }, 60_000);
});
