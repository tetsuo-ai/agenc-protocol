// The computer is lost after an order was placed, and the backup is older than the order. The restored wallet finds the
// order on the marketplace with its money, and handles it like any other: nobody took it, nobody delivered, a delivery is
// there. Nothing about it is paid without the owner's passphrase.
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Address } from "@solana/kit";
import { findTaskJobSpecPda, getTaskDecoder, getTaskEncoder } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { restoreBackup } from "../src/backup.js";
import type { Chain } from "../src/chain.js";
import type { WalletClient } from "../src/client/socket-client.js";
import { parseUsdc, USDC_MINT } from "../src/client/format.js";
import { searchOrders } from "../src/found-orders.js";
import { restoreForOwner } from "../src/owner-restore.js";
import type { WalletState } from "../src/store.js";
import { CENT, eventually, ownerShown, SOL } from "./harness.js";
import { GuardedWorld, NEEDS_OWNER, OTHER_SECRET, outsideWorker, SECRET, Traffic } from "./guarded-world.js";
import { limitsFor } from "./standing-world.js";

const programPath = process.env.AGENC_USDC_PROGRAM;
const CODE = "K7QF-2M9X-0ABC-DEFG-HJKM-NPQR-STVW";
const POEM = "Write a short poem about the coast.";
const asLocalnet = (chain: Chain): Chain => Object.create(chain, { network: { value: "localnet", enumerable: true } }) as Chain;
let guarded: GuardedWorld | undefined;
afterEach(async () => { await guarded?.stop(); guarded = undefined; });

/** A wallet with its passphrase and its bot, backed up before it orders anything. */
async function backedUp(usdc = false) {
  const traffic = new Traffic();
  const it = guarded = await GuardedWorld.start({ chain: asLocalnet, transport: traffic.transport, ...(programPath && { programPath }) });
  const { agent, bot } = await it.setUp();
  it.world.sandbox.fund(agent.address as Address, SOL);
  if (usdc) {
    await it.openUsdc();
    await it.priceServiceInUsdc(1_000_001n);
    await it.fundUsdc(agent.address, 5_000_000n);
  }
  const file = path.join(mkdtempSync(path.join(tmpdir(), "guard-found-")), "wallet.agencbackup");
  await it.run("backup.export", { password: CODE, file });
  /** Placed after the backup, with the passphrase. */
  const order = async (ask: (bot: WalletClient) => ReturnType<WalletClient["call"]>) => {
    const { approval } = await ask(bot) as { approval: { id: string } };
    return (await it.run("approvals.decide", { approvalId: approval.id, approve: true })).job;
  };
  /** The computer is gone. A new one gets the wallet back from the file, with a new passphrase. */
  const lost = async (overrides: Parameters<GuardedWorld["restart"]>[0] = {}) => {
    await it.stop();
    const [dataDir, unlockSecret] = [mkdtempSync(path.join(tmpdir(), "guard-found-new-")), randomBytes(32)];
    await restoreForOwner({ dataDir, unlockSecret, ownerSecret: Buffer.from(OTHER_SECRET, "base64"), text: readFileSync(file, "utf8"), password: CODE,
      network: "localnet", now: it.world.clock.now });
    await it.restart({ dataDir, unlockSecret, ...overrides });
    traffic.sent.length = it.log.length = 0;
    /** The new computer starts the service again. */
    return () => it.restart({ dataDir, unlockSecret, ...overrides });
  };
  return { it, agent, bot, traffic, order, lost, file };
}
const post = (agentId: string, more = {}) => (bot: WalletClient) => bot.call("market.post", { agentId, request: POEM, reward: { usdCents: 30 }, ...more });
/** Up to three may enter, and the owner chooses. */
const CONTEST = { contestEntries: 3, reviewWindowSecs: 60 };
const jobs = async () => (await guarded!.owner.call("jobs.list", {})).jobs;
const overview = async () => guarded!.owner.call("overview", { localOnly: true });
/** Both clocks go on, and the wallet looks. */
async function later(minutes: number): Promise<void> {
  guarded!.world.clock.now += minutes * 60_000;
  guarded!.world.sandbox.advanceClock(minutes * 60);
  await guarded!.wallet.tick();
}
const found = (count = 1) => eventually(async () => {
  await guarded!.wallet.tick();
  const rows = await jobs();
  return rows.length === count && rows.every((row) => row.foundAfterRestore?.textKnown) ? rows : null;
});

describe("an order from after the backup", () => {
  const ORDERS = [
    { name: "a post in SOL", usdc: false, ask: (id: string) => post(id), price: (30n * CENT).toString(), status: "waiting" },
    { name: "a contest in SOL", usdc: false, ask: (id: string) => post(id, CONTEST), price: (30n * CENT).toString(), status: "waiting" },
    { name: "a hire in SOL", usdc: false, ask: (id: string) => (bot: WalletClient) => bot.call("market.hire", { agentId: id, listing: guarded!.world.listing, request: POEM }), price: (20n * CENT).toString(), status: "waiting" },
    { name: "a post in USDC", usdc: true, ask: (id: string) => post(id, { reward: parseUsdc("1.000001")! }), price: "1000001", status: "waiting" },
    { name: "a hire in USDC", usdc: true, ask: (id: string) => (bot: WalletClient) => bot.call("market.hire", { agentId: id, listing: guarded!.world.listing, request: POEM, expectedMint: USDC_MINT, expectedPriceLamports: "1000001" }), price: "1000001", status: "waiting" },
  ];
  it.each(ORDERS.filter(({ usdc }) => !usdc || programPath))("is found with its text, its price and its state, and kept: $name", async ({ usdc, ask, price, status }) => {
    const { it, agent, traffic, order, lost } = await backedUp(usdc);
    const placed = await order(ask(agent.id));
    expect(placed.status).toBe(status);
    const again = await lost();
    // Before the marketplace was read nobody says that there is none.
    expect((await overview()).restoredOrders).toEqual({ state: "looking", found: 0 });
    const [row] = await found();
    expect(row).toMatchObject({ role: "buying", task: placed.task, title: placed.title, request: POEM, status, agentId: agent.id,
      price: { lamports: price, ...(usdc && { mint: USDC_MINT }) }, foundAfterRestore: { textKnown: true }, error: null });
    expect(row!.kind).toBe(placed.kind);
    expect((await overview()).restoredOrders).toEqual({ state: "looking", found: 1 });
    const held = (await it.owner.call("overview", {})).agents[0]!;
    expect((usdc ? held.usdcHeld : held.held)!.lamports).toBe(price);
    // What was sent in the last minute of the old computer can still land. Then the look is complete.
    await later(3);
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
    // It is in the records now, and found once.
    await again();
    await later(5);
    expect(await jobs()).toHaveLength(1);
    expect((await jobs())[0]).toMatchObject({ id: row!.id, title: placed.title, status });
    expect((await overview()).restoredOrders).toEqual({ state: "done", found: 1 });
    expect((await it.owner.call("activity.list", {})).activity.filter(({ text }) => /missing here was found/.test(text))).toHaveLength(1);
    expect(traffic.sent).toEqual([]);
  }, 60_000);

  it("is not said to be missing while the marketplace cannot be read, and found once it can", async () => {
    const { it, agent, order, lost } = await backedUp();
    await order(post(agent.id));
    let down = true;
    const { gpa } = it.world.sandbox.chain;
    const chain: Chain = Object.create(asLocalnet(it.world.sandbox.chain), { gpa: { value: { getProgramAccounts: async (query: never) => {
      if (down) throw new Error("the network is down");
      return (gpa as { getProgramAccounts(q: never): Promise<unknown> }).getProgramAccounts(query);
    } } } }) as Chain;
    await lost({ chain });
    for (let pass = 0; pass < 5; pass += 1) await later(5);
    expect(await jobs()).toEqual([]);
    expect((await overview()).restoredOrders).toEqual({ state: "looking", found: 0 });
    expect(it.log.filter((line) => /orders this wallet does not know/.test(line))).toHaveLength(1);
    down = false;
    await later(11);
    await found();
    await later(3);
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
  }, 60_000);

  it("is found too when the first list comes late and lacks it", async () => {
    const { it, agent, order, lost } = await backedUp();
    const placed = await order(post(agent.id));
    // The new computer had no network for a while. The node that answers its first question is behind.
    let down = true, behind = 1;
    const { gpa } = it.world.sandbox.chain;
    await lost({ chain: Object.create(asLocalnet(it.world.sandbox.chain), { gpa: { value: { getProgramAccounts: async (query: { filters: unknown[] }) => {
      if (down) throw new Error("the network is down");
      const rows = await (gpa as unknown as { getProgramAccounts(q: unknown): Promise<unknown[]> }).getProgramAccounts(query);
      return query.filters.length === 2 && rows.length > 0 && behind-- > 0 ? [] : rows;
    } } } }) as Chain });
    down = false;
    await later(5);
    await eventually(async () => behind < 1 || null);
    expect((await overview()).restoredOrders).toEqual({ state: "looking", found: 0 });
    await later(3);
    expect((await found())[0]).toMatchObject({ task: placed.task });
    await later(3);
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
  }, 60_000);

  it("is shown by its address while its text cannot be read, is not paid then, and gets its text later", async () => {
    const { it, agent, order, lost } = await backedUp();
    const placed = await order(post(agent.id));
    let down = true;
    const services = Object.create(it.world.sandbox.services, { resolveAgencUri: { value: async (uri: string) => {
      if (down) throw new Error("the store is down");
      return it.world.sandbox.services.resolveAgencUri!(uri);
    } } });
    await lost({ services });
    const row = await eventually(async () => { await it.wallet.tick(); return (await jobs())[0] ?? null; });
    expect(row).toMatchObject({ title: `Order ${placed.task!.slice(0, 4)}...${placed.task!.slice(-4)}`, request: "", foundAfterRestore: { textKnown: false }, status: "waiting" });
    await expect(it.run("jobs.approve", { jobId: row.id, quoteId: "q" }, OTHER_SECRET)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    down = false;
    await later(11);
    expect((await found())[0]).toMatchObject({ id: row.id, title: placed.title, request: POEM });
  }, 60_000);

  it("is the same order after two restores from the same backup, and known after one from a newer backup", async () => {
    const { it, agent, order, lost } = await backedUp();
    await order(post(agent.id));
    await lost();
    const [first] = await found();
    await lost();
    const [second] = await found();
    expect(second!.id).toBe(first!.id);
    const file = path.join(mkdtempSync(path.join(tmpdir(), "guard-found-")), "newer.agencbackup");
    await it.run("backup.export", { password: CODE, file }, OTHER_SECRET);
    await it.stop();
    const [dataDir, unlockSecret] = [mkdtempSync(path.join(tmpdir(), "guard-found-new-")), randomBytes(32)];
    await restoreForOwner({ dataDir, unlockSecret, ownerSecret: Buffer.from(SECRET, "base64"), text: readFileSync(file, "utf8"), password: CODE, network: "localnet", now: it.world.clock.now });
    await it.restart({ dataDir, unlockSecret });
    expect((await jobs()).map(({ id }) => id)).toEqual([first!.id]);
    await it.wallet.tick();
    await later(4);
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
    expect(await jobs()).toHaveLength(1);
  }, 60_000);

  it.each(["unknown to it", "known to it as a quote", "known to it as a quote that ran out"])("is found too when the folder comes back as it was some time ago, and nobody speaks of a backup: %s", async (what) => {
    const { it, agent, bot, traffic } = await backedUp();
    const asked = what === "unknown to it" ? null : await post(agent.id)(bot);
    const older = mkdtempSync(path.join(tmpdir(), "guard-older-"));
    cpSync(it.world.dataDir, older, { recursive: true });
    const { approval } = asked ?? await post(agent.id)(bot);
    const placed = (await it.run("approvals.decide", { approvalId: approval!.id, approve: true })).job;
    if (what.endsWith("ran out")) it.world.clock.now += 86_400_000;
    await it.stop();
    // Whatever notices that these records are old says so with this one mark.
    const file = path.join(older, "state.json"), records = JSON.parse(readFileSync(file, "utf8")) as WalletState;
    searchOrders(records, it.world.clock.now);
    writeFileSync(file, JSON.stringify(records), { mode: 0o600 });
    traffic.sent.length = it.log.length = 0;
    await it.restart({ dataDir: older });
    const row = await eventually(async () => { await it.wallet.tick(); return (await jobs()).find((entry) => entry.status === "waiting" && entry.foundAfterRestore?.textKnown !== false) ?? null; });
    expect(row).toMatchObject({ task: placed.task, title: placed.title, request: POEM, error: null, price: { lamports: (30n * CENT).toString() }, ...(asked && { id: asked.job.id }) });
    await later(4);
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
    expect((await overview()).restoredOrders).toEqual({ state: "done", found: asked ? 0 : 1 });
    expect((await jobs()).filter((entry) => entry.task === placed.task)).toHaveLength(1);
    expect((await it.owner.call("approvals.list", {})).approvals).toEqual([]);
    expect(traffic.sent).toEqual([]);
    const words = [...(await it.owner.call("activity.list", {})).activity.map(({ text }) => text), ...it.log, ...(await jobs()).map(({ statusText }) => statusText)].join("\n");
    expect(words).not.toMatch(/backup|restor/i);
    // It is the owner's to call off, as before.
    expect((await it.owner.call("jobs.refund", { jobId: row.id })).job.status).toBe("refunded");
  }, 60_000);

  it("is found too when it reaches the marketplace only after the first look", async () => {
    const { it, agent, order, lost } = await backedUp();
    const placed = await order(post(agent.id));
    // The old computer sent it in its last second. The marketplace shows it a minute later.
    let there = false;
    const { gpa } = it.world.sandbox.chain;
    await lost({ chain: Object.create(asLocalnet(it.world.sandbox.chain), { gpa: { value: { getProgramAccounts: async (query: never) =>
      there ? (gpa as { getProgramAccounts(q: never): Promise<unknown> }).getProgramAccounts(query) : [] } } }) as Chain });
    for (const minutes of [0, 1]) await later(minutes);
    expect((await overview()).restoredOrders).toEqual({ state: "looking", found: 0 });
    there = true;
    await later(3);
    expect((await found())[0]).toMatchObject({ task: placed.task });
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
  }, 60_000);

  it("is found too when the passphrase is set only after the restore", async () => {
    const { it, agent, order, file } = await backedUp();
    const placed = await order(post(agent.id));
    await it.stop();
    const [dataDir, unlockSecret] = [mkdtempSync(path.join(tmpdir(), "guard-found-new-")), randomBytes(32)];
    await restoreBackup({ dataDir, unlockSecret, text: readFileSync(file, "utf8"), password: CODE, network: "localnet", now: it.world.clock.now });
    await it.restart({ dataDir, unlockSecret });
    await it.owner.call("owner.enroll", { secret: OTHER_SECRET });
    expect((await found())[0]).toMatchObject({ task: placed.task, title: placed.title });
  }, 60_000);

  it("is never shown with the words of another order", async () => {
    const { it, agent, order, lost } = await backedUp();
    const [mine, other] = [await order(post(agent.id)), await order(post(agent.id, { request: "Write a short poem about the hills." }))];
    const [wrong, right] = await Promise.all([mine, other].map(async ({ task }) => (await findTaskJobSpecPda({ task: task as Address }))[0]));
    const { readAccount } = it.world.sandbox.chain;
    await lost({ chain: Object.create(asLocalnet(it.world.sandbox.chain), { readAccount: { value: (key: Address) => readAccount(key === wrong ? right! : key) } }) as Chain });
    const rows = await eventually(async () => { await it.wallet.tick(); const all = await jobs(); return all.length === 2 && all.some((row) => row.foundAfterRestore?.textKnown) ? all : null; });
    expect(rows.find(({ task }) => task === other.task)).toMatchObject({ request: "Write a short poem about the hills.", foundAfterRestore: { textKnown: true } });
    expect(rows.find(({ task }) => task === mine.task)).toMatchObject({ request: "", foundAfterRestore: { textKnown: false } });
  }, 60_000);

  it("is no race, where the first delivery is paid without a look at it: this wallet posts none", async () => {
    const { it, agent, order, lost } = await backedUp();
    const [other, plain] = [await order(post(agent.id, CONTEST)), await order(post(agent.id))];
    const { gpa } = it.world.sandbox.chain;
    await lost({ chain: Object.create(asLocalnet(it.world.sandbox.chain), { gpa: { value: { getProgramAccounts: async (query: never) =>
      (await (gpa as { getProgramAccounts(q: never): Promise<{ address: string; data: Uint8Array }[]> }).getProgramAccounts(query)).map((row) =>
        row.address === other.task ? { ...row, data: Uint8Array.from(getTaskEncoder().encode({ ...getTaskDecoder().decode(row.data), constraintHash: new Uint8Array(32) })) } : row) } } }) as Chain });
    expect((await found())[0]).toMatchObject({ task: plain.task });
    await later(4);
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
    expect(await jobs()).toHaveLength(1);
  }, 60_000);

  it("leaves no trace in a wallet that has no such order, and none in one that was never restored", async () => {
    const { it, lost } = await backedUp();
    expect((await overview()).restoredOrders).toBeUndefined();
    await lost();
    await it.wallet.tick();
    await later(4);
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
    expect((await overview()).restoredOrders).toEqual({ state: "done", found: 0 });
    expect(await jobs()).toEqual([]);
  }, 60_000);
});

describe("an order found after a restore is handled like any other", () => {
  const run = <M extends Parameters<GuardedWorld["run"]>[0]>(method: M, params: Parameters<GuardedWorld["run"]>[1]) => guarded!.run(method, params as never, OTHER_SECRET);
  const job = async (jobId: string) => (await guarded!.owner.call("jobs.get", { jobId })).job;
  const state = (jobId: string, status: string) => eventually(async () => { await guarded!.wallet.tick(); return (await job(jobId)).status === status ? job(jobId) : null; });
  const quoted = async (jobId: string) => (await guarded!.owner.call("jobs.reviewRecord", { jobId, termsOnly: true })).quote!;

  it.each([false, true].filter((usdc) => !usdc || programPath))("comes back when the owner calls it off, without the passphrase while nobody took it (USDC: %s)", async (usdc) => {
    const { it, agent, traffic, order, lost } = await backedUp(usdc);
    const placed = await order(usdc ? post(agent.id, { reward: parseUsdc("1.000001")! }) : post(agent.id));
    await lost();
    const [row] = await found();
    const money = async () => usdc ? it.usdc(agent.address) : it.world.balance(agent.address);
    const before = await money();
    expect((await it.owner.call("jobs.refund", { jobId: row!.id })).job).toMatchObject({ status: "refunded", task: placed.task });
    expect(await money() - before).toBeGreaterThan(usdc ? 1_000_000n : 20n * CENT);
    expect(traffic.sent.filter(({ kind }) => kind === "cancel")).toEqual([{ payer: agent.address, kind: "cancel" }]);
    for (let pass = 0; pass < 3; pass += 1) await later(5);
    expect(traffic.count("cancel")).toBe(1);
  }, 60_000);

  it("comes back by itself when nobody takes it in time", async () => {
    const { agent, traffic, order, lost } = await backedUp();
    await order(post(agent.id, { deadlineDays: 1 }));
    await lost();
    const [row] = await found();
    await later(23 * 60);
    expect((await job(row!.id)).status).toBe("waiting");
    await later(62);
    await state(row!.id, "refunded");
    expect(traffic.count("cancel")).toBe(1);
  }, 60_000);

  it("comes back by itself when whoever took it never delivers", async () => {
    const { it, agent, traffic, order, lost } = await backedUp();
    const placed = await order(post(agent.id, { deadlineDays: 1 }));
    const worker = await outsideWorker(it.world, placed.task as Address);
    await lost();
    const [row] = await found();
    expect(await state(row!.id, "working")).toMatchObject({ parties: { workerWallet: worker.address } });
    // Somebody works on it: calling it off is not free any more, and not possible before its time is over.
    await expect(it.owner.call("jobs.refund", { jobId: row!.id })).rejects.toMatchObject(NEEDS_OWNER);
    await later(3 * 24 * 60);
    await state(row!.id, "refunded");
    expect(traffic.count("cancel")).toBe(1);
  }, 60_000);

  it.each(["paid", "sent back", "turned down"])("its delivery is read by the bot and decided with the passphrase: %s", async (what) => {
    const { it, agent, traffic, order, lost } = await backedUp();
    const placed = await order(post(agent.id));
    const worker = await outsideWorker(it.world, placed.task as Address);
    // Delivered while no computer looked.
    await it.stop();
    await worker.deliver("The coast is long and the wind is warm.", true);
    const again = await lost();
    const [row] = await found();
    const delivered = await state(row!.id, "delivered");
    expect(delivered.autoApproveAt).toBeGreaterThan(await it.world.sandbox.chain.clusterTime() * 1000);
    const bot = await it.connect(agent.id);
    expect((await bot.call("jobs.delivery", { jobId: row!.id })).result).toMatchObject({ text: "The coast is long and the wind is warm.", verified: true });
    const quote = await quoted(row!.id);
    const before = await it.world.balance(worker.address);
    if (what === "paid") {
      const pay = { jobId: row!.id, quoteId: quote.id, shown: await ownerShown(it.wallet, row!.id, quote) };
      await expect(it.owner.call("jobs.approve", pay)).rejects.toMatchObject(NEEDS_OWNER);
      // New limits let the bot pay for its orders alone. This one was not made under them.
      await run("limits.set", { agentId: agent.id, limits: await limitsFor(it.world) });
      await expect(bot.call("jobs.approve", { jobId: row!.id, quoteId: quote.id }))
        .rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: "This order was not made under these limits, so the owner pays for it." });
      expect((await run("jobs.approve", pay) as { job: { status: string } }).job.status).toBe("paid");
      expect(await it.world.balance(worker.address) - before).toBeGreaterThan(20n * CENT);
      // Its deposits come back later, and nothing is paid twice, also by a new start.
      await again();
      for (let pass = 0; pass < 4; pass += 1) await later(30);
      expect((await job(row!.id)).status).toBe("paid");
      expect((await it.owner.call("activity.list", {})).activity.some(({ kind, jobId }) => kind === "tidied" && jobId === row!.id)).toBe(true);
      return;
    }
    const review = { action: what === "sent back" ? "change" as const : "reject" as const, quoteId: quote.id, note: "Please name the harbour.", attachments: [] };
    await expect(it.owner.call("jobs.confirmReview", { jobId: row!.id, review })).rejects.toMatchObject(NEEDS_OWNER);
    const { job: decided } = await run("jobs.confirmReview", { jobId: row!.id, review }) as { job: { status: string } };
    expect(decided.status).toBe(what === "sent back" ? "changes_requested" : "in_review");
    expect(traffic.count("changes")).toBe(what === "sent back" ? 1 : 0);
  }, 90_000);

  it("goes back by itself when the file it names is missing", async () => {
    const { it, agent, traffic, order, lost } = await backedUp();
    const placed = await order(post(agent.id, { outputs: { requiredFiles: ["poem.txt", "notes.txt"], allowTextOnly: false } }));
    const worker = await outsideWorker(it.world, placed.task as Address);
    await lost();
    const [row] = await found();
    await worker.deliver("Only words.", true);
    expect((await state(row!.id, "changes_requested")).requiredFileNotice).toMatch(/^Asked for changes: /);
    expect(traffic.count("changes")).toBe(1);
  }, 60_000);

  it.each(["paid", "called off"])("one that was %s on the old computer stays so, and moves no money again", async (what) => {
    const { it, agent, traffic, order, lost } = await backedUp();
    const placed = await order(post(agent.id));
    if (what === "paid") {
      const worker = await outsideWorker(it.world, placed.task as Address);
      await worker.deliver("The coast is long.", true);
      await eventually(async () => { await it.wallet.tick(); return (await job(placed.id)).status === "delivered" || null; });
      const quote = await quoted(placed.id);
      await it.run("jobs.approve", { jobId: placed.id, quoteId: quote.id, shown: await ownerShown(it.wallet, placed.id, quote) });
    } else await it.owner.call("jobs.refund", { jobId: placed.id });
    await lost();
    const row = await eventually(async () => { await it.wallet.tick(); return (await jobs())[0] ?? null; }).catch(() => null);
    if (row) await state(row.id, what === "paid" ? "paid" : "refunded");
    for (let pass = 0; pass < 3; pass += 1) await later(30);
    expect(traffic.sent.filter(({ kind }) => kind !== null)).toEqual([]);
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
  }, 60_000);
});

describe("a contest found after a restore is its owner's to decide, like one in the records", () => {
  const job = async (jobId: string) => (await guarded!.owner.call("jobs.get", { jobId })).job;
  const entries = (jobId: string, count: number) => eventually(async () => {
    await guarded!.wallet.tick();
    const { contestEntries: rows } = await job(jobId);
    return rows?.length === count && rows.every((entry) => entry.text !== null) ? rows : null;
  });
  const quote = async (jobId: string, input: { action: "winner" | "reject" | "cancel" | "cleanup"; entryId?: string; reason?: string }) =>
    (await guarded!.owner.call("jobs.quoteContest", { jobId, entryId: "", ...input })).job.contestQuote!;
  /** Refused without the passphrase, done with it. */
  const decide = async (jobId: string, input: Parameters<typeof quote>[1]) => {
    const wanted = await quote(jobId, input);
    const yes = { jobId, quoteId: wanted.id, approve: true, ...(input.action === "winner" && { shown: await ownerShown(guarded!.wallet, jobId, wanted) }) };
    await expect(guarded!.owner.call("jobs.decideContest", yes)).rejects.toMatchObject(NEEDS_OWNER);
    return (await guarded!.run("jobs.decideContest", yes, OTHER_SECRET)).job;
  };

  it("shows the entries of a contest, pays the one the owner chooses, once, and gives the deposits back", async () => {
    const { it, agent, order, lost } = await backedUp();
    const placed = await order(post(agent.id, CONTEST));
    const [good, short] = [await outsideWorker(it.world, placed.task as Address), await outsideWorker(it.world, placed.task as Address, 92)];
    await good.deliver("The coast is long and the wind is warm.", true);
    await short.deliver("No.", true);
    const again = await lost();
    const [row] = await found();
    expect(row).toMatchObject({ task: placed.task, terms: placed.terms, status: "delivered" });
    const both = await entries(row!.id, 2);
    expect(both.map(({ text }) => text).sort()).toEqual(["No.", "The coast is long and the wind is warm."]);
    const [chosen, other] = ["The coast is long and the wind is warm.", "No."].map((text) => both.find((entry) => entry.text === text)!);
    await decide(row!.id, { action: "reject", entryId: other!.id, reason: "It is no poem." });
    const before = await it.world.balance(good.address);
    expect((await decide(row!.id, { action: "winner", entryId: chosen!.id })).status).toBe("paid");
    const won = await it.world.balance(good.address);
    expect(won - before).toBeGreaterThan(25n * CENT);
    await again();
    for (let pass = 0; pass < 3; pass += 1) await later(5);
    expect((await job(row!.id)).status).toBe("paid");
    // The same backup once more, when the contest is over: it stays so, and what it still holds can be collected.
    await lost();
    const over = await eventually(async () => { await it.wallet.tick(); return (await jobs()).find((entry) => entry.status === "paid") ?? null; });
    expect(over).toMatchObject({ task: placed.task, terms: { contest: placed.terms!.contest } });
    const own = await it.world.balance(agent.address);
    await decide(over.id, { action: "cleanup" });
    expect(await it.world.balance(agent.address)).toBeGreaterThan(own);
    expect(await it.world.balance(good.address)).toBe(won);
  }, 90_000);

  it.each(["unknown to an older folder", "known to an older folder as a quote", "known to a backup as a quote"])("gives the prize back when nobody entered: %s", async (what) => {
    const { it, agent, bot } = await backedUp();
    const asked = what.startsWith("unknown") ? null : await post(agent.id, CONTEST)(bot);
    const older = { dataDir: mkdtempSync(path.join(tmpdir(), "guard-older-")), ...(what.includes("backup") && { unlockSecret: randomBytes(32) }) };
    const backup = path.join(mkdtempSync(path.join(tmpdir(), "guard-found-")), "quote.agencbackup");
    if (older.unlockSecret) await it.run("backup.export", { password: CODE, file: backup });
    else cpSync(it.world.dataDir, older.dataDir, { recursive: true });
    const { approval } = asked ?? await post(agent.id, CONTEST)(bot);
    const placed = (await it.run("approvals.decide", { approvalId: approval!.id, approve: true })).job;
    await it.stop();
    if (older.unlockSecret) await restoreForOwner({ dataDir: older.dataDir, unlockSecret: older.unlockSecret, ownerSecret: Buffer.from(SECRET, "base64"),
      text: readFileSync(backup, "utf8"), password: CODE, network: "localnet", now: it.world.clock.now });
    else {
      const file = path.join(older.dataDir, "state.json"), records = JSON.parse(readFileSync(file, "utf8")) as WalletState;
      searchOrders(records, it.world.clock.now);
      writeFileSync(file, JSON.stringify(records), { mode: 0o600 });
    }
    await it.restart(older);
    const row = await eventually(async () => { await it.wallet.tick(); return (await jobs()).find((entry) => entry.status === "waiting" && entry.foundAfterRestore?.textKnown !== false) ?? null; });
    expect(row).toMatchObject({ task: placed.task, title: placed.title, request: POEM, terms: placed.terms, error: null, ...(asked && { id: asked.job.id }) });
    await later(4);
    await eventually(async () => (await overview()).restoredOrders?.state === "done" || null);
    expect(await jobs()).toHaveLength(1);
    const before = await it.world.balance(agent.address);
    const wanted = await quote(row.id, { action: "cancel" });
    expect((await it.run("jobs.decideContest", { jobId: row.id, quoteId: wanted.id, approve: true })).job.status).toBe("refunded");
    expect(await it.world.balance(agent.address) - before).toBeGreaterThan(25n * CENT);
  }, 60_000);

  it("pays no entry while the text of the contest cannot be read", async () => {
    const { it, agent, order, lost } = await backedUp();
    const placed = await order(post(agent.id, CONTEST));
    await (await outsideWorker(it.world, placed.task as Address)).deliver("The coast is long and the wind is warm.", true);
    let down = true;
    await lost({ services: Object.create(it.world.sandbox.services, { resolveAgencUri: { value: async (uri: string) => {
      if (down) throw new Error("the store is down");
      return it.world.sandbox.services.resolveAgencUri!(uri);
    } } }) });
    const row = await eventually(async () => { await it.wallet.tick(); return (await jobs())[0] ?? null; });
    expect(row).toMatchObject({ foundAfterRestore: { textKnown: false }, terms: { ...placed.terms, eligibility: { minReputation: 0 } } });
    const [entry] = await entries(row.id, 1);
    await expect(quote(row.id, { action: "winner", entryId: entry!.id })).rejects.toMatchObject({ code: "NOT_AVAILABLE", message: expect.stringMatching(/^The text of this order could not be read yet\./) });
    down = false;
    await later(11);
    await found();
    expect((await decide(row.id, { action: "winner", entryId: entry!.id })).status).toBe("paid");
  }, 60_000);

  it("knows the registration that holds a deposit, for one that the main balance posted before the owner's lock was on", async () => {
    const it = guarded = await GuardedWorld.start({ chain: asLocalnet, config: { ownerGuard: false } });
    const { world } = it, older = mkdtempSync(path.join(tmpdir(), "guard-older-"));
    cpSync(world.dataDir, older, { recursive: true });
    const { approval } = await it.wallet.quotePost({ request: POEM, reward: { usdCents: 30 }, ...CONTEST });
    const placed = await it.wallet.decideApproval(approval!.id, true);
    const [before] = it.wallet.contestRegistrations();
    await it.stop();
    const file = path.join(older, "state.json"), records = JSON.parse(readFileSync(file, "utf8")) as WalletState;
    searchOrders(records, world.clock.now);
    writeFileSync(file, JSON.stringify(records), { mode: 0o600 });
    await it.restart({ dataDir: older, ownerGuard: true });
    const [row] = await found();
    expect(row).toMatchObject({ task: placed.task, terms: placed.terms, status: "waiting" });
    expect(it.wallet.contestRegistrations()).toEqual([{ agentId: before!.agentId, jobId: row!.id }]);
  }, 60_000);
});

it("finds the first order of a new wallet when its folder is from before that order", async () => {
  const traffic = new Traffic();
  const it = guarded = await GuardedWorld.start({ chain: asLocalnet, transport: traffic.transport, ...(programPath && { programPath }) });
  const { agent, bot } = await it.setUp(), { world } = it;
  // Money came in. The wallet has signed nothing and looked at nothing yet.
  world.sandbox.fund(agent.address as Address, SOL);
  const older = mkdtempSync(path.join(tmpdir(), "guard-first-"));
  cpSync(world.dataDir, older, { recursive: true, filter: (file) => !/lock/.test(path.basename(file)) });
  world.clock.now += 600_000;
  world.sandbox.advanceClock(600);
  const { approval } = await post(agent.id)(bot) as unknown as { approval: { id: string } };
  const { job: placed } = await it.run("approvals.decide", { approvalId: approval.id, approve: true });
  expect(placed.status).toBe("waiting");
  world.clock.now += 300_000;
  world.sandbox.advanceClock(300);
  await it.restart({ dataDir: older });
  expect(await jobs()).toEqual([]);
  const [row] = await found();
  expect(row).toMatchObject({ role: "buying", task: placed.task, status: "waiting", agentId: agent.id });
  expect(it.log.filter((line) => /records are older than the chain/.test(line))).toHaveLength(1);
}, 60_000);

it("takes nothing for an order of its own that somebody else paid into a new wallet", async () => {
  const it = guarded = await GuardedWorld.start({ chain: asLocalnet, ...(programPath && { programPath }) });
  const { agent } = await it.setUp();
  it.world.sandbox.fund(agent.address as Address, SOL);
  for (let pass = 0; pass < 3; pass += 1) await later(5);
  await it.restart();
  await later(5);
  expect(await jobs()).toEqual([]);
  expect((await overview()).restoredOrders).toBeUndefined();
  expect(it.log.filter((line) => /records are older than the chain/.test(line))).toEqual([]);
}, 60_000);
