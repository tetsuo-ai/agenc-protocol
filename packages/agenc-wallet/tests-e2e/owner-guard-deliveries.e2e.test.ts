// A delivery without what was ordered, for an order the bot's wallet paid while the main key is locked. The wallet sends it
// back by itself once, for one network fee, so that it is not paid for nothing when its review time ends. Every other
// decision about a delivery is the owner's.
import { createHash } from "node:crypto";
import { lamports, type Address } from "@solana/kit";
import { afterEach, describe, expect, it } from "vitest";
import { deliveryChunkAck } from "../src/client/job-exchange.js";
import { PRACTICE_SERVICES } from "../src/sandbox.js";
import { eventually, ownerShown, SOL } from "./harness.js";
import { GuardedWorld, Life, NEEDS_OWNER, outsideWorker, Traffic } from "./guarded-world.js";
import { limitsFor } from "./standing-world.js";

let guarded: GuardedWorld | undefined;
afterEach(async () => {
  await guarded?.stop();
  guarded = undefined;
});

const POSTCARD = PRACTICE_SERVICES.find((service) => service.picture === true)!;
const MISSING = "Asked for changes: welcome.txt is missing.";
const NOTHING_THERE = "Asked for changes by itself: nothing was uploaded for this delivery, only its fingerprint, and it was about to be paid.";

const view = async (jobId: string) => (await guarded!.owner.call("jobs.get", { jobId })).job;
const said = async (text: string | RegExp) => (await guarded!.owner.call("activity.list", { limit: 100 })).activity
  .filter((row) => typeof text === "string" ? row.text === text : text.test(row.text));

/** Both clocks go on, the wallet's and the chain's, and the wallet looks. */
async function later(minutes: number): Promise<void> {
  guarded!.world.clock.now += minutes * 60_000;
  guarded!.world.sandbox.advanceClock(minutes * 60);
  await guarded!.wallet.tick();
}

/** A postcard is ordered with the file `welcome.txt`. The shop delivers its picture without it. */
async function postcard(options: Parameters<typeof GuardedWorld.start>[0] = {}, limits = false) {
  const world = guarded = await GuardedWorld.start(options);
  const listing = await world.world.sandbox.addService(POSTCARD);
  const { agent, bot } = await world.setUp();
  world.world.sandbox.fund(agent.address as Address, SOL);
  if (limits) await world.run("limits.set", { agentId: agent.id, limits: await limitsFor(world.world) });
  const { job, approval } = await bot.call("market.hire", { agentId: agent.id, listing, request: "A postcard for my desk.",
    outputs: { requiredFiles: ["welcome.txt"], allowTextOnly: false } });
  expect(approval === null).toBe(limits);
  if (approval) await world.run("approvals.decide", { approvalId: approval.id, approve: true });
  expect(await world.world.sandbox.workOnce()).toBe(1);
  return { agent, bot, jobId: job.id };
}

describe("a delivery without what was ordered, behind the owner's lock", () => {
  it.each(["the owner's yes", "the limits"])("goes back once when the named file is missing (ordered with %s)", async (how) => {
    const traffic = new Traffic();
    const { agent, jobId } = await postcard({ transport: traffic.transport }, how === "the limits");
    const { world, wallet } = guarded!;
    const [bot, main] = [await world.balance(agent.address), await world.balance(wallet.mainAddress)];
    for (let pass = 0; pass < 3; pass += 1) await later(1);
    expect(await view(jobId)).toMatchObject({ status: "changes_requested", requiredFileNotice: MISSING });
    expect(traffic.sent.filter((row) => row.kind === "changes")).toEqual([{ payer: agent.address, kind: "changes" }]);
    expect(bot - await world.balance(agent.address)).toBe(world.sandbox.chain.transferFeeLamports);
    expect(await world.balance(wallet.mainAddress)).toBe(main);

    // The same delivery is not sent back again, also not by a new start of the service.
    await guarded!.restart();
    for (let pass = 0; pass < 3; pass += 1) await later(30);
    expect(traffic.count("changes")).toBe(1);
    expect(await said(MISSING)).toHaveLength(1);
    expect(await said(/daily|allowance/i)).toEqual([]);
  }, 60_000);

  it("goes back once also when the service is killed between the transaction and its answer", async () => {
    const [traffic, life] = [new Traffic(), new Life()];
    const { agent, jobId } = await postcard({ transport: traffic.transport, chain: life.chain });
    const { world } = guarded!;
    const bot = await world.balance(agent.address);
    let left: string | undefined;
    traffic.landed = (kind) => { if (kind === "changes") left ??= life.kill(world.dataDir); };
    await later(1);
    expect(left).toBeDefined();
    await guarded!.restart({ dataDir: left!, chain: world.sandbox.chain });
    for (let pass = 0; pass < 3; pass += 1) await later(1);
    expect(await view(jobId)).toMatchObject({ status: "changes_requested", requiredFileNotice: MISSING });
    expect(traffic.count("changes")).toBe(1);
    expect(await said(MISSING)).toHaveLength(1);
    expect(bot - await world.balance(agent.address)).toBe(world.sandbox.chain.transferFeeLamports);
  }, 60_000);

  it("says what is missing when the bot's wallet cannot pay the fee, and goes back once it can", async () => {
    const traffic = new Traffic();
    const { agent, jobId } = await postcard({ transport: traffic.transport });
    const { sandbox } = guarded!.world;
    sandbox.market.svm.setAccount({ address: agent.address as Address, data: new Uint8Array(), executable: false, lamports: lamports(3_000n),
      programAddress: "11111111111111111111111111111111" as Address, space: 0n });
    await later(1);
    const short = await view(jobId);
    expect(short.status).toBe("delivered");
    expect(short.requiredFileNotice).toMatch(/^Missing required file: welcome\.txt\. The wallet asks for changes as soon as the agent's wallet has a little more SOL for the network fee\. Payment may be collected from /);
    expect(short.requiredFileNotice).not.toMatch(/daily|allowance/i);
    for (let pass = 0; pass < 3; pass += 1) await later(1);
    expect(await said(short.requiredFileNotice!)).toHaveLength(1);
    expect(traffic.count("changes")).toBe(0);
    sandbox.fund(agent.address as Address, SOL);
    await later(1);
    expect(await view(jobId)).toMatchObject({ status: "changes_requested", requiredFileNotice: MISSING });
    expect(traffic.count("changes")).toBe(1);
  }, 60_000);

  it("goes back before it is paid when nothing was uploaded, and a third one like it waits for the owner", async () => {
    const traffic = new Traffic();
    const world = guarded = await GuardedWorld.start({ transport: traffic.transport });
    const { agent, bot } = await world.setUp();
    world.world.sandbox.fund(agent.address as Address, SOL);
    const { job, approval } = await bot.call("market.post", { agentId: agent.id, request: "Write two lines about the moon.", reward: { usdCents: 45 }, reviewWindowSecs: 5 * 3600 });
    const task = (await world.run("approvals.decide", { approvalId: approval!.id, approve: true })).job.task as Address;
    const { deliver } = await outsideWorker(world.world, task);
    const delivered = (text: string) => deliver(text).then(() => eventually(async () => {
      await world.wallet.tick();
      return (await view(job.id)).deliveryRead?.state === "unreadable" || null;
    }));

    for (const round of [1, 2]) {
      await delivered(`Draft ${round}`);
      // By now AgenC Desktop has turned such a delivery down by itself. Here that is the owner's decision.
      await later(131);
      expect(await view(job.id)).toMatchObject({ status: "delivered", deliveryRead: { state: "unreadable", autoTurnDown: false, asksChanges: true } });
      expect(traffic.count("changes")).toBe(round - 1);
      // In the last two hours of its review time it goes back.
      await later(60);
      expect(await view(job.id)).toMatchObject({ status: "changes_requested", requiredFileNotice: NOTHING_THERE });
      expect(traffic.count("changes")).toBe(round);
      expect(await said(NOTHING_THERE)).toHaveLength(round);
    }

    // The marketplace takes no request for changes to a third delivery.
    await delivered("Draft 3");
    for (const minutes of [131, 60, 60]) await later(minutes);
    const third = await view(job.id);
    expect(third).toMatchObject({ status: "delivered", canAskChanges: false, canRefund: true });
    expect(third.deliveryRead).toMatchObject({ state: "unreadable", autoTurnDown: false });
    expect(third.deliveryRead?.asksChanges).toBeUndefined();
    expect(traffic.count("changes")).toBe(2);
    expect(await said(/^This delivery can't be read\. Turn it down before .+ or it is paid automatically\.$/)).toHaveLength(3);
    expect(await said(/daily|allowance/i)).toEqual([]);
    const { quote } = await world.owner.call("jobs.reviewRecord", { jobId: job.id, termsOnly: true });
    const review = { action: "reject" as const, quoteId: quote!.id, note: "Nothing was uploaded.", attachments: [] };
    await expect(world.owner.call("jobs.confirmReview", { jobId: job.id, review })).rejects.toMatchObject(NEEDS_OWNER);
    expect((await world.run("jobs.confirmReview", { jobId: job.id, review })).job.status).toBe("in_review");
  }, 120_000);
});

it("a delivery with its file is read whole by the bot while the main key is locked, and paid with the passphrase", async () => {
  const world = guarded = await GuardedWorld.start();
  const listing = await world.world.sandbox.addService(POSTCARD);
  const { agent, bot } = await world.setUp();
  world.world.sandbox.fund(agent.address as Address, SOL);
  const { job, approval } = await bot.call("market.hire", { agentId: agent.id, listing, request: "A postcard for my desk.",
    outputs: { requiredFiles: ["postcard.png"], allowTextOnly: false } });
  await world.run("approvals.decide", { approvalId: approval!.id, approve: true });
  await world.world.sandbox.workOnce();
  await eventually(async () => { await world.wallet.tick(); return (await view(job.id)).status === "delivered" || null; });

  const { result } = await bot.call("jobs.delivery", { jobId: job.id });
  expect(result.files.map((file) => file.name)).toEqual(["postcard.png"]);
  const read: Record<string, Buffer> = {};
  for (const part of ["text", "postcard.png"]) {
    const pieces: Buffer[] = [];
    for (let offset = 0, end = 1; offset < end;) {
      const chunk = await bot.call("jobs.readDeliveryChunk", { jobId: job.id, part, offset });
      await bot.call("jobs.acknowledgeDeliveryChunk", { jobId: job.id, ack: await deliveryChunkAck(chunk) });
      pieces.push(Buffer.from(chunk.base64, "base64"));
      end = chunk.totalBytes;
      offset += Math.max(1, pieces.at(-1)!.length);
    }
    read[part] = Buffer.concat(pieces);
  }
  expect(read.text!.toString("utf8")).toBe(result.text);
  expect(createHash("sha256").update(read["postcard.png"]!).digest("hex")).toBe(result.files[0]!.sha256);
  const { file } = await world.owner.call("jobs.file", { jobId: job.id, sha256: result.files[0]!.sha256 });
  expect(Buffer.from(file.base64, "base64").equals(read["postcard.png"]!)).toBe(true);

  const { quote } = await world.owner.call("jobs.reviewRecord", { jobId: job.id, termsOnly: true });
  const pay = { jobId: job.id, quoteId: quote!.id, shown: await ownerShown(world.wallet, job.id, quote!) };
  await expect(world.owner.call("jobs.approve", pay)).rejects.toMatchObject(NEEDS_OWNER);
  expect((await world.run("jobs.approve", pay)).job.status).toBe("paid");
}, 60_000);

describe("the owner asks for changes to a delivery that is there", () => {
  it.each([false, true])("with the passphrase, paid by the bot's wallet (limits on: %s)", async (limits) => {
    const traffic = new Traffic();
    const world = guarded = await GuardedWorld.start({ transport: traffic.transport });
    const { agent, bot } = await world.setUp();
    world.world.sandbox.fund(agent.address as Address, SOL);
    if (limits) await world.run("limits.set", { agentId: agent.id, limits: await limitsFor(world.world) });
    const { job, approval } = await bot.call("market.hire", { agentId: agent.id, listing: world.world.listing, request: "A haiku about the sea." });
    if (approval) await world.run("approvals.decide", { approvalId: approval.id, approve: true });
    await world.world.sandbox.workOnce();
    await eventually(async () => { await world.wallet.tick(); return (await view(job.id)).status === "delivered" || null; });

    const { quote } = await world.owner.call("jobs.reviewRecord", { jobId: job.id, termsOnly: true });
    const review = { action: "change" as const, quoteId: quote!.id, note: "Please name the harbour.", attachments: [] };
    await expect(world.owner.call("jobs.confirmReview", { jobId: job.id, review })).rejects.toMatchObject(NEEDS_OWNER);
    await expect(bot.call("jobs.confirmReview", { jobId: job.id, review })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(traffic.count("changes")).toBe(0);
    const before = await world.world.balance(agent.address);
    expect((await world.run("jobs.confirmReview", { jobId: job.id, review })).job.status).toBe("changes_requested");
    expect(traffic.count("changes")).toBe(1);
    expect(before - await world.world.balance(agent.address)).toBe(world.world.sandbox.chain.transferFeeLamports);
  }, 60_000);
});
