// What goes on without the owner while the main key is locked: an order said yes to is carried out to the end, also after a
// kill. What only the main key could do waits, is not tried again and again, and is said once.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { lamports, type Address } from "@solana/kit";
import { afterEach, describe, expect, it } from "vitest";
import { restoreBackup } from "../src/backup.js";
import type { Chain } from "../src/chain.js";
import { readListing } from "../src/market.js";
import { CENT, confirmPayout, eventually, ownerShown, SOL } from "./harness.js";
import { GuardedWorld, Life, NEEDS_OWNER, SECRET, Traffic } from "./guarded-world.js";

let guarded: GuardedWorld | undefined;
afterEach(async () => {
  await guarded?.stop();
  guarded = undefined;
});

describe("an order above the limits, approved with the passphrase", () => {
  it.each([
    "goes on alone after the answer",
    "goes on after a kill right after the answer",
    "goes on after a kill before anything was sent",
    "goes on after a kill between the payment and its answer",
  ])("%s, to the end, paid by the bot's wallet once", async (what) => {
    const traffic = new Traffic();
    const first = new Life();
    let checks = 0;
    const it = guarded = await GuardedWorld.start({ transport: traffic.transport, chain: first.chain, services: (base) => first.services({ ...base,
      // The marketplace's safety check is busy the first time, so the answer comes before the order is published.
      attestTask: async (args) => { if (++checks === 1) throw new Error("busy"); return base.attestTask(args); } }) });
    const { agent, bot } = await it.setUp();
    it.world.sandbox.fund(agent.address as Address, SOL);
    const main = await it.world.balance(it.wallet.mainAddress);
    const { job, approval } = await bot.call("market.hire", { agentId: agent.id, listing: it.world.listing, request: "A haiku about the sea." });
    expect(job.status).toBe("needs_approval");
    traffic.sent.length = 0;

    let left: string | undefined;
    if (what.includes("before anything was sent")) first.before = (name) => { if (name === "publishJobSpec") left ??= first.kill(it.world.dataDir); };
    if (what.includes("between the payment")) traffic.landed = (kind) => { if (kind === "order") left ??= first.kill(it.world.dataDir); };
    const answer = await it.run("approvals.decide", { approvalId: approval!.id, approve: true }).catch(() => null);
    traffic.landed = undefined;
    if (what.includes("the answer") && !what.includes("between")) expect(answer!.job.status).toBe("starting");
    if (what.includes("right after the answer")) left = first.kill(it.world.dataDir);
    expect(left !== undefined).toBe(what.includes("kill"));
    expect(traffic.count("order")).toBe(what.includes("before anything") ? 0 : 1);

    // A new start of the service, or simply the next passes. Nobody types a passphrase.
    if (left) await it.restart({ dataDir: left, chain: it.world.sandbox.chain, services: it.world.sandbox.services });
    it.log.length = 0;
    const status = async () => (await it.owner.call("jobs.get", { jobId: job.id })).job.status;
    await eventually(async () => {
      it.world.clock.now += 61_000;
      await it.wallet.tick();
      return await status() === "waiting" || null;
    });
    expect(traffic.count("order")).toBe(1);

    await it.world.sandbox.workOnce();
    await eventually(async () => { await it.wallet.tick(); return await status() === "delivered" || null; });
    const { quote } = await it.owner.call("jobs.reviewRecord", { jobId: job.id, termsOnly: true });
    const pay = { jobId: job.id, quoteId: quote!.id, shown: await ownerShown(it.wallet, job.id, quote!) };
    await expect(it.owner.call("jobs.approve", pay)).rejects.toMatchObject(NEEDS_OWNER);
    expect((await it.run("jobs.approve", pay)).job.status).toBe("paid");
    // Its deposits come back later, without the owner.
    await eventually(async () => {
      it.world.clock.now += 30 * 60_000;
      await it.wallet.tick();
      return (await it.owner.call("activity.list", {})).activity.some((row) => row.kind === "tidied" && row.jobId === job.id) || null;
    });
    expect(traffic.count("order")).toBe(1);
    // The practice shop pays for its own steps. Everything else came from the bot's wallet, nothing from the owner's.
    const shop = (await readListing(it.world.sandbox.chain, it.world.listing))!.authority;
    expect([...new Set(traffic.sent.map((row) => row.payer))].filter((payer) => payer !== shop)).toEqual([agent.address]);
    expect(traffic.sent.find((row) => row.kind === "order")!.payer).toBe(agent.address);
    expect(await it.world.balance(it.wallet.mainAddress)).toBe(main);
    expect(it.log.join("\n")).not.toMatch(/locked|passphrase/i);
  }, 120_000);
});

describe("orders the main balance paid before the lock", () => {
  it("are followed after a restore, never moved without the passphrase, and moved with it", async () => {
    const asLocalnet = (chain: Chain): Chain => Object.create(chain, { network: { value: "localnet", enumerable: true } }) as Chain;
    const traffic = new Traffic();
    const it = guarded = await GuardedWorld.start({ transport: traffic.transport, chain: asLocalnet, config: { ownerGuard: false } });
    const { sandbox, listing, clock } = it.world;
    const desktop = it.wallet;
    const client = await desktop.createAgent("Client");
    const hire = async (request: string) => {
      // Time to review for longer than the open order below has to find somebody.
      const { approval } = await desktop.hire({ agentId: client.id, listing, request, reviewWindowSecs: 5 * 86_400 });
      return (await desktop.decideApproval(approval!.id, true)).id;
    };
    const delivered = await hire("A haiku about rain.");
    const paid = await hire("A haiku about snow.");
    for (const id of [delivered, paid])
      await eventually(async () => { await sandbox.workOnce(); return (await desktop.getJob(id, true)).status === "delivered" || null; });
    await confirmPayout(desktop, paid);
    const open = await desktop.quotePost({ request: "Write a line about fog.", reward: { usdCents: 900 }, deadlineDays: 1 });
    await desktop.decideApproval(open.approval!.id, true);
    const quoted = await desktop.hire({ agentId: client.id, listing, request: "A haiku about hail." });
    expect(JSON.parse(readFileSync(path.join(it.world.dataDir, "state.json"), "utf8")).jobs[delivered].payer).toBe("main");

    const file = path.join(mkdtempSync(path.join(tmpdir(), "guard-desktop-")), "wallet.agencbackup");
    await desktop.exportBackup("a password of the desktop app", file);
    const [dataDir, unlockSecret] = [mkdtempSync(path.join(tmpdir(), "guard-new-")), randomBytes(32)];
    await restoreBackup({ dataDir, unlockSecret, text: readFileSync(file, "utf8"), password: "a password of the desktop app", network: "localnet", now: clock.now });
    await it.restart({ dataDir, unlockSecret, ownerGuard: true });
    await it.owner.call("owner.enroll", { secret: SECRET });

    // Two days later the open order can come back, and the deposits of the paid one as well.
    const ahead = 2 * 86_400;
    sandbox.advanceClock(ahead);
    clock.now += ahead * 1000;
    traffic.sent.length = it.log.length = 0;
    const main = await it.world.balance(it.wallet.mainAddress);
    for (let pass = 0; pass < 6; pass += 1) {
      await it.wallet.tick();
      clock.now += 5 * 60_000;
    }
    expect(traffic.sent).toEqual([]);
    expect(await it.world.balance(it.wallet.mainAddress)).toBe(main);
    // Not one line about them, at no pass.
    for (const id of [delivered, paid, open.job.id]) expect(it.log.filter((line) => line.includes(id))).toEqual([]);
    expect(it.log.join("\n")).not.toMatch(/locked|passphrase/i);
    const view = async (jobId: string) => (await it.owner.call("jobs.get", { jobId })).job;
    const sentence = /Your own balance paid for this order before it was locked\. AgenC only follows it: paying, cancelling and taking money back need your passphrase\./g;
    expect((await view(open.job.id)).status).toBe("waiting");
    expect((await view(delivered)).status).toBe("delivered");
    for (const id of [delivered, paid, open.job.id]) expect((await view(id)).statusText.match(sentence)).toHaveLength(1);
    expect((await it.owner.call("jobs.list", {})).jobs.find((row) => row.id === open.job.id)!.statusText).toMatch(sentence);
    for (const id of [delivered, paid, open.job.id]) expect((await view(id)).error).toBeNull();

    // A quote from before would still be paid from the main balance. It counts no more, with the passphrase either.
    await expect(it.run("approvals.decide", { approvalId: quoted.approval!.id, approve: true })).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    expect(traffic.sent).toEqual([]);

    // With the passphrase the owner finishes each one, and the money goes where it came from.
    await expect(it.owner.call("jobs.confirmReview", {} as never)).rejects.toMatchObject(NEEDS_OWNER);
    expect((await it.run("jobs.refund", { jobId: open.job.id })).job.status).toBe("refunded");
    expect(await it.world.balance(it.wallet.mainAddress)).toBeGreaterThan(main + 800n * CENT);
    const { quote } = await it.owner.call("jobs.reviewRecord", { jobId: delivered, termsOnly: true });
    const shown = await ownerShown(it.wallet, delivered, quote!);
    expect((await it.run("jobs.approve", { jobId: delivered, quoteId: quote!.id, shown })).job.status).toBe("paid");
    const before = await it.world.balance(it.wallet.mainAddress);
    await it.run("jobs.get", { jobId: paid });
    expect(await it.world.balance(it.wallet.mainAddress)).toBeGreaterThan(before);
    expect((await view(paid)).statusText).not.toMatch(sentence);
  }, 120_000);
});

it("a quote the main balance would have paid counts no more, also while it is fresh and with the passphrase", async () => {
  const it = guarded = await GuardedWorld.start({ config: { ownerGuard: false } });
  const client = await it.wallet.createAgent("Client");
  const { job, approval } = await it.wallet.hire({ agentId: client.id, listing: it.world.listing, request: "A haiku about hail." });
  expect(JSON.parse(readFileSync(path.join(it.world.dataDir, "state.json"), "utf8")).jobs[job.id].payer).toBe("main");
  await it.restart({ ownerGuard: true });
  await it.owner.call("owner.enroll", { secret: SECRET });
  const main = await it.world.balance(it.wallet.mainAddress);
  await expect(it.run("approvals.decide", { approvalId: approval!.id, approve: true }))
    .rejects.toMatchObject({ code: "NOT_AVAILABLE", message: "This quote needs to be made again. Decline it and request a new quote." });
  expect(await it.world.balance(it.wallet.mainAddress)).toBe(main);
}, 60_000);

it("nothing runs by itself before a passphrase is set, and it starts with the passphrase", async () => {
  const life = new Life();
  const it = guarded = await GuardedWorld.start({ chain: life.chain });
  let asked = 0;
  life.before = () => { asked += 1; };
  it.wallet.start(20);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(asked).toBe(0);
  await it.owner.call("owner.enroll", { secret: SECRET });
  await eventually(async () => asked > 0 || null);
}, 60_000);

describe("money a service would need from the main balance", () => {
  const EARN = { executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"], mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30_000 }, pollIntervalMs: 150 };
  const OFFER = { name: "Line Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };

  it("is not taken, asked for once, and not tried again at every pass", async () => {
    const it = guarded = await GuardedWorld.start({ earn: EARN });
    const { agent } = await it.setUp();
    const offered = await it.owner.call("earn.quote", { agentId: agent.id, offer: OFFER });
    await it.run("earn.offer", { agentId: agent.id, offer: OFFER, fundingQuoteId: offered.quoteId });
    const enable = await it.owner.call("earn.quote", { agentId: agent.id, minPayCents: 10 });
    await it.run("earn.set", { agentId: agent.id, enabled: true, minPayCents: 10, fundingQuoteId: enable.quoteId });
    // AgenC Desktop would fill the agent up from the main balance with such a budget.
    await it.run("agents.setBudget", { agentId: agent.id, perDayCents: 5_000 });
    const view = async () => (await it.owner.call("overview", {})).agents[0]!.earn.offer!;
    await eventually(async () => { await it.wallet.tick(); return (await view()).status === "live" || null; }, 30_000);

    // The listing has to be made anew, and the bot's wallet cannot pay for it.
    const { svm } = it.world.sandbox.market;
    const address = (await view()).listing as Address;
    const account = svm.getAccount(address);
    if (!account.exists) throw new Error("no listing");
    svm.setAccount({ ...account, data: new Uint8Array(), space: 0n, lamports: lamports(0n) });
    svm.setAccount({ address: agent.address as Address, data: new Uint8Array(), executable: false, lamports: lamports(3_000_000n), programAddress: "11111111111111111111111111111111" as Address, space: 0n });
    await it.restart();
    const main = await it.world.balance(it.wallet.mainAddress);
    it.log.length = 0;
    await eventually(async () => { await it.wallet.tick(); return (await view()).status === "problem" || null; }, 30_000);
    for (let pass = 0; pass < 5; pass += 1) await it.wallet.tick();
    expect(await it.world.balance(it.wallet.mainAddress)).toBe(main);
    expect((await view()).statusText).toMatch(/needs your approval/);
    expect(it.log.filter((line) => /approval|locked|passphrase/i.test(line)).length).toBeLessThanOrEqual(1);
  }, 120_000);

  it("is not sent after a kill either: a yes that had not moved anything is asked for again", async () => {
    const life = new Life();
    const it = guarded = await GuardedWorld.start({ earn: EARN, chain: life.chain });
    const { agent } = await it.setUp();
    const setup = await it.owner.call("earn.quote", { agentId: agent.id, minPayCents: 10 });
    expect(BigInt(setup.fromMain.lamports)).toBeGreaterThan(0n);
    const main = await it.world.balance(it.wallet.mainAddress);
    let left: string | undefined;
    life.before = (name) => { if (name === "clientFor") left ??= life.kill(it.world.dataDir); };
    await it.run("earn.set", { agentId: agent.id, enabled: true, minPayCents: 10, fundingQuoteId: setup.quoteId }).catch(() => null);
    expect(JSON.parse(readFileSync(path.join(left!, "state.json"), "utf8")).agents[agent.id].earn.pendingEnable).toBeTruthy();

    await it.restart({ dataDir: left!, chain: it.world.sandbox.chain });
    it.log.length = 0;
    for (let pass = 0; pass < 4; pass += 1) await it.wallet.tick();
    const [view] = (await it.owner.call("overview", {})).agents;
    expect(await it.world.balance(it.wallet.mainAddress)).toBe(main);
    expect(view!.earn.enabled).toBe(false);
    expect(it.log.filter((line) => /approval|locked|passphrase/i.test(line)).length).toBeLessThanOrEqual(1);
    // Asked again, it works.
    const again = await it.owner.call("earn.quote", { agentId: agent.id, minPayCents: 10 });
    expect((await it.run("earn.set", { agentId: agent.id, enabled: true, minPayCents: 10, fundingQuoteId: again.quoteId })).earn.enabled).toBe(true);
    expect(main - await it.world.balance(it.wallet.mainAddress)).toBe(BigInt(again.totalFromMain.lamports));
  }, 120_000);
});
