// Behind the owner's lock the bot earns: the owner says yes once with the passphrase, and what follows goes on alone.
import { afterEach, describe, expect, it } from "vitest";
import { CENT, eventually, ownerShown, SOL } from "./harness.js";
import { GuardedWorld, NEEDS_OWNER } from "./guarded-world.js";

const EARN = {
  executor: { argv: [process.execPath, "-e", "process.stdout.write('Here is the finished work.')", "{prompt}"],
    mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30_000 },
  pollIntervalMs: 150,
};
const OFFER = { name: "Line Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };

let guarded: GuardedWorld | undefined;
afterEach(async () => {
  await guarded?.stop();
  guarded = undefined;
});

async function start() {
  guarded = await GuardedWorld.start({ earn: EARN });
  const { agent, bot } = await guarded.setUp();
  const view = async () => (await guarded!.owner.call("overview", {})).agents.find((row) => row.id === agent.id)!;
  const live = () => eventually(async () => {
    await guarded!.wallet.tick();
    return (await view()).earn.offer?.status === "live" || null;
  }, 30_000);
  return { it: guarded, agent, bot, view, live };
}

describe("earning behind the owner's lock", () => {
  it("offers a service with a yes, serves an order alone after a restart, and is paid with a yes", async () => {
    const { it, agent, view, live } = await start();
    const setup = await it.owner.call("earn.quote", { agentId: agent.id, offer: OFFER });
    const offer = { agentId: agent.id, offer: OFFER, fundingQuoteId: setup.quoteId };
    await expect(it.owner.call("earn.offer", offer)).rejects.toMatchObject(NEEDS_OWNER);
    const main = await it.world.balance(it.wallet.mainAddress);
    // The quote names what leaves the owner's balance for it. Nothing else does.
    await it.run("earn.offer", offer);
    expect(main - await it.world.balance(it.wallet.mainAddress)).toBe(BigInt(setup.totalFromMain.lamports));
    const enable = await it.owner.call("earn.quote", { agentId: agent.id, minPayCents: 10 });
    const switchOn = { agentId: agent.id, enabled: true, minPayCents: 10, fundingQuoteId: enable.quoteId };
    await expect(it.owner.call("earn.set", switchOn)).rejects.toMatchObject(NEEDS_OWNER);
    await it.run("earn.set", switchOn);
    await live();

    await it.restart();
    await live();
    const spent = await it.world.balance(it.wallet.mainAddress);

    // A second wallet of the same owner orders it and pays from its own money.
    const buyer = await it.run("agents.create", { name: "Buyer" });
    const topUp = await it.owner.call("wallet.transferQuote", { kind: "fund", asset: "SOL", agentId: buyer.id, amount: { lamports: String(SOL) } });
    await it.run("wallet.confirmTransfer", { id: topUp.id });
    const listing = (await view()).earn.offer!.listing!;
    const { approval, job } = await (await it.connect(buyer.id)).call("market.hire", { agentId: buyer.id, listing, request: "A line about rain." });
    await it.run("approvals.decide", { approvalId: approval!.id, approve: true });
    await eventually(async () => (await it.owner.call("jobs.get", { jobId: job.id })).job.status === "delivered" || null, 30_000);

    const { quote } = await it.owner.call("jobs.reviewRecord", { jobId: job.id, termsOnly: true });
    const pay = { jobId: job.id, quoteId: quote!.id, shown: await ownerShown(it.wallet, job.id, quote!) };
    await expect(it.owner.call("jobs.approve", pay)).rejects.toMatchObject(NEEDS_OWNER);
    expect((await it.run("jobs.approve", pay)).job.status).toBe("paid");
    await eventually(async () => (await view()).earn.jobsDone === 1 || null);
    expect(BigInt((await view()).earned.lamports)).toBe(30n * CENT * 95n / 100n);
    expect(spent - await it.world.balance(it.wallet.mainAddress)).toBe(SOL + 5_000n);

    // Switching off needs no passphrase.
    expect((await it.owner.call("earn.set", { agentId: agent.id, enabled: false })).earn.enabled).toBe(false);
  }, 120_000);

  it("moves nothing from the owner's balance by itself, also with a daily budget", async () => {
    const { it, agent } = await start();
    const main = await it.world.balance(it.wallet.mainAddress);
    await it.run("agents.setBudget", { agentId: agent.id, perDayCents: 500 });
    for (let pass = 0; pass < 3; pass += 1) await it.wallet.tick();
    await it.restart();
    for (let pass = 0; pass < 3; pass += 1) await it.wallet.tick();
    expect(await it.world.balance(it.wallet.mainAddress)).toBe(main);
    expect(await it.world.balance(agent.address)).toBe(0n);
  }, 60_000);

  it("keeps files for an order without the passphrase, and under no key of the owner's", async () => {
    const { it, agent } = await start();
    const bytes = Buffer.from("The coast at dawn.");
    const { createHash } = await import("node:crypto");
    const file = { name: "notes.txt", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), base64: bytes.toString("base64") };
    const stage = { files: [file], recipient: null, processing: "Read it for the poem.", outputs: { requiredFiles: [], allowTextOnly: true } };
    const requirement = await it.owner.call("jobs.stageInputs", stage);
    expect(requirement).toMatchObject({ required: true, commitment: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await it.restart();
    expect(await it.wallet.approvedJobInputs(requirement.commitment)).toBeTruthy();
    const order = { agentId: agent.id, request: "Write a poem from my notes.", reward: { usdCents: 30 }, privateCommitment: requirement.commitment };
    const { job, approval } = await (await it.connect(agent.id)).call("market.post", order);
    expect(job.status).toBe("needs_approval");
    expect(approval!.terms!.admission!.privateInputs!.commitment).toBe(requirement.commitment);
  }, 60_000);
});
