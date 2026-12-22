// An agent orders and pays under its owner's standing limits, on the compiled marketplace program.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MethodParams } from "../src/client/index.js";
import { parseUsdc } from "../src/client/format.js";
import { StateStore } from "../src/store.js";
import type { AgencWallet } from "../src/wallet.js";
import { readTask } from "../src/market.js";
import type { Address } from "@solana/kit";
import { CENT, confirmPayout, eventually, setEarnWithApproval, type World } from "./harness.js";
import { buyingWorld, chainMs, CURRENCIES, executor, giveUsdc, limitsFor, priceInUsdc, readDelivery, usdcOf, type Currency } from "./standing-world.js";

let world: World | undefined;
let live: AgencWallet | undefined;
afterEach(async () => { await live?.close(); live = world = undefined; });
async function start(options: Parameters<typeof buyingWorld>[0] = {}) {
  const made = await buyingWorld(options);
  world = made.world;
  live = made.wallet;
  return made;
}

type Order = "hire" | "post";
/** The practice service costs 20 cents in SOL or 2.00 USDC. A post pays the same. */
const CENTS = { SOL: 20, USDC: 200 } as const;
let orders = 0;
async function order(wallet: AgencWallet, id: string, kind: Order, currency: Currency, key = `order-${++orders}`) {
  const units = currency === "SOL" ? (20n * CENT).toString() : "2000000";
  if (kind === "post") return wallet.post({ agentId: id, request: "Write one line about salt.", idempotencyKey: key,
    reward: currency === "SOL" ? { lamports: units } : parseUsdc("2")! });
  if (currency === "USDC") priceInUsdc(world!);
  return wallet.hire({ agentId: id, listing: world!.listing, request: "A haiku about salt.", idempotencyKey: key,
    ...(currency === "USDC" && { expectedMint: parseUsdc("2")!.mint, expectedPriceLamports: units }) } satisfies MethodParams<"market.hire">);
}
const counts = (transport: { sent: number }) => ({ transport: (base: import("@tetsuo-ai/marketplace-sdk").Transport) => ({ ...base,
  async sendAndConfirm(...args: Parameters<typeof base.sendAndConfirm>) { transport.sent++; return base.sendAndConfirm(...args); } }) });
const record = async (wallet: AgencWallet, id: string) => (await wallet.limits(id)).left!;

describe.each(["hire", "post"] as const)("a %s", kind => {
  describe.each(CURRENCIES)("in %s", currency => {
    it("inside the limits goes through once, paid by the agent, and is counted once", async () => {
      const { world, wallet, id, address } = await start();
      await wallet.setLimits(id, await limitsFor(world, { work: null }));
      const { job, approval } = await order(wallet, id, kind, currency, "same");
      expect(approval).toBeNull();
      expect(job).toMatchObject({ status: "waiting", agentId: id });
      expect((await readTask(world.sandbox.chain, job.task as Address))!.creator).toBe(address);
      if (currency === "USDC") expect(await usdcOf(world, address)).toBe(18_000_000n);
      const left = await record(wallet, id);
      expect(left).toMatchObject({ orders: 2, spendCents: 1000 - CENTS[currency] });
      expect((await order(wallet, id, kind, currency, "same")).job.id).toBe(job.id);
      expect(await record(wallet, id)).toEqual(left);
    }, 40_000);

    it("outside the limits waits with its quote, and the owner can say yes to exactly this quote", async () => {
      const { world, wallet, id } = await start();
      const outside = async (why: RegExp) => {
        const { job, approval } = await order(wallet, id, kind, currency);
        expect(job.status).toBe("needs_approval");
        expect(approval).toMatchObject({ outsideLimits: expect.stringMatching(why) });
        return { job, approval: approval! };
      };
      await wallet.setLimits(id, await limitsFor(world, { buy: null }));
      await outside(/do not cover buying/);
      await wallet.setLimits(id, await limitsFor(world, { buy: { perOrderCents: CENTS[currency] - 1 } }));
      await outside(/per order/);
      await wallet.setLimits(id, await limitsFor(world, { networkLamports: "20000" }));
      await outside(/network cost/);
      await wallet.setLimits(id, await limitsFor(world));
      await wallet.endLimits(id);
      const { job, approval } = await outside(/switched off/);
      await wallet.setLimits(id, await limitsFor(world));
      const posted = await wallet.decideApproval(approval.id, true);
      expect(posted).toMatchObject({ id: job.id, status: "waiting" });
      // The owner's own yes is not one of the agent's orders.
      expect(await record(wallet, id)).toMatchObject({ orders: 3, spendCents: 1000, networkLamports: "20000000" });
    }, 40_000);

    it("that comes back in full frees its sum", async () => {
      const { world, wallet, id, address } = await start();
      await wallet.setLimits(id, await limitsFor(world, { buy: { totalCents: CENTS[currency], perOrderCents: CENTS[currency] } }));
      const { job } = await order(wallet, id, kind, currency);
      expect(await record(wallet, id)).toMatchObject({ orders: 2, spendCents: 0 });
      expect((await order(wallet, id, kind, currency)).approval).toMatchObject({ outsideLimits: expect.stringMatching(/would be spent/) });
      await wallet.endLimits(id);
      // Cancelling what nobody took needs no limits.
      expect(await wallet.refundJob(job.id, false, id)).toMatchObject({ status: "refunded" });
      if (currency === "USDC") expect(await usdcOf(world, address)).toBe(20_000_000n);
      await wallet.setLimits(id, await limitsFor(world, { buy: { totalCents: CENTS[currency], perOrderCents: CENTS[currency] } }));
      const again = await order(wallet, id, kind, currency);
      expect(again.approval).toBeNull();
      expect(await record(wallet, id)).toMatchObject({ orders: 2, spendCents: 0 });
      await wallet.refundJob(again.job.id, false, id);
      expect(await record(wallet, id)).toMatchObject({ orders: 2, spendCents: CENTS[currency] });
      expect((await order(wallet, id, kind, currency)).approval).toBeNull();
    }, 60_000);

    it.each(["published", "signed"])("stopped between its reservation and the moment it is %s is sent once or never, and counted right", async at => {
      const sent = { sent: 0 };
      let stop = false, stopped: (() => void) | undefined;
      const halt = () => { stopped?.(); return new Promise<never>(() => {}); };
      const { world, wallet, id } = await start({
        transport: base => ({ ...counts(sent).transport(base), getLatestBlockhash: () => stop && at === "signed" ? halt() : base.getLatestBlockhash() }),
        services: base => ({ ...base, publishJobSpec: input => stop && at === "published" ? halt() : base.publishJobSpec(input) }),
      });
      await wallet.setLimits(id, await limitsFor(world));
      stop = true;
      const reached = new Promise<void>(resolve => { stopped = resolve; });
      void order(wallet, id, kind, currency, "cut").catch(() => undefined);
      await reached;
      expect(await record(wallet, id)).toMatchObject({ orders: 2, spendCents: 1000 - CENTS[currency] });
      sent.sent = 0;
      // The process ends here: its journal is what the next start finds.
      const { cpSync, mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const copy = mkdtempSync(`${tmpdir()}/standing-cut-`);
      cpSync(world.dataDir, copy, { recursive: true, filter: file => !/service-lock|service\.lock/.test(file) });
      stop = false;
      live = await world.reopen({ dataDir: copy });
      await live.tick();
      expect(await record(live, id)).toMatchObject({ orders: 2, spendCents: 1000 - CENTS[currency] });
      const [job] = await live.listJobs({ role: "buying" }, true);
      if (at === "published") {
        // Nothing was begun, so it goes on: made, checked and posted in three transactions.
        expect(job!.status).toBe("waiting");
        expect(sent.sent).toBe(3);
      } else {
        // Its sending had begun. Nobody can say more until the network had time, so it is not sent again.
        expect(sent.sent).toBe(0);
        world.clock.now += 151_000;
        await live.tick();
        expect((await live.getJob(job!.id, true)).status).toBe("failed");
        expect(sent.sent).toBe(0);
        expect(await record(live, id)).toMatchObject({ orders: 3, spendCents: 1000, networkLamports: "20000000" });
      }
      expect((await order(live, id, kind, currency, "cut")).job.id).toBe(job!.id);
      expect(await live.listJobs({ role: "buying" }, true)).toHaveLength(1);
      await live.close();
      live = undefined;
      rmSync(copy, { recursive: true, force: true });
    }, 60_000);
  });
});

it("an order given up counts again when it lands after all, sent by this wallet before its folder came back some minutes older", async () => {
  let hold = false, goOn: (() => void) | undefined, reached: (() => void) | undefined;
  const { world, wallet: first, id } = await start({ transport: base => ({ ...base, async getLatestBlockhash() {
    if (hold) { hold = false; reached!(); await new Promise<void>(resolve => { goOn = resolve; }); }
    return base.getLatestBlockhash();
  } }) });
  await first.setLimits(id, await limitsFor(world));
  const held = new Promise<void>(resolve => { reached = resolve; });
  hold = true;
  const sending = order(first, id, "post", "SOL");
  await held;
  const { cpSync, mkdtempSync } = await import("node:fs");
  const older = mkdtempSync(path.join((await import("node:os")).tmpdir(), "standing-older-"));
  cpSync(world.dataDir, older, { recursive: true, filter: file => !/service-lock|service\.lock/.test(file) });
  const back = await world.reopen({ dataDir: older });
  try {
    world.clock.now += 151_000;
    await back.tick();
    const [job] = await back.listJobs({ role: "buying" }, true);
    expect(job!.status).toBe("failed");
    expect(await record(back, id)).toMatchObject({ orders: 3, spendCents: 1000 });
    goOn!();
    expect((await sending).job.status).toBe("waiting");
    expect((await back.getJob(job!.id, true)).status).toBe("waiting");
    expect(await record(back, id)).toMatchObject({ orders: 2, spendCents: 980 });
  } finally { await back.close(); }
}, 60_000);

describe("a folder that comes back some minutes older, without a restore", () => {
  const search = async (wallet: AgencWallet) => (await wallet.overview()).restoredOrders;
  /** The wallet as it was, and how often it sent something. `lost`: what it did after that moment is missing in the folder. */
  async function older(lost: (wallet: AgencWallet, id: string) => Promise<unknown>, { ownerGuard = true, limits = true, ...options }: { ownerGuard?: boolean; limits?: boolean } & Pick<NonNullable<Parameters<typeof start>[0]>, "chain"> = {}) {
    const sent = { sent: 0 };
    const { world, wallet, id } = await start({ ...options, ...counts(sent), config: { ownerGuard } });
    // From its first pass on it remembers what it signs.
    await wallet.tick();
    world.sandbox.advanceClock(300);
    if (limits) await wallet.setLimits(id, await limitsFor(world));
    await order(wallet, id, "post", "SOL").then(({ approval }) => approval && wallet.decideApproval(approval.id, true));
    const { cpSync, mkdtempSync } = await import("node:fs");
    const dir = mkdtempSync(path.join((await import("node:os")).tmpdir(), "standing-back-"));
    cpSync(world.dataDir, dir, { recursive: true, filter: file => !/service-lock|service\.lock/.test(file) });
    await lost(wallet, id);
    await wallet.close();
    live = await world.reopen({ dataDir: dir });
    sent.sent = 0;
    return { world, wallet: live, id, sent, dir };
  }

  it("ends the limits before the next order, because its counts are too low", async () => {
    const { world, wallet, id, sent } = await older((before, id) => order(before, id, "post", "SOL"));
    // The folder knows one order. The chain has two.
    expect(await record(wallet, id)).toMatchObject({ orders: 2 });
    const { job, approval } = await order(wallet, id, "post", "SOL");
    expect(job.status).toBe("needs_approval");
    expect(approval).toMatchObject({ outsideLimits: "The records on this computer were older than the marketplace, so the limits are off and the owner decides." });
    expect(sent.sent).toBe(0);
    expect(await wallet.limits(id)).toMatchObject({ state: "off", limits: null, note: expect.stringMatching(/set the limits again/) });
    expect(await search(wallet)).toMatchObject({ state: "looking" });
    // With new limits it goes on.
    await wallet.setLimits(id, await limitsFor(world));
    expect(await wallet.limits(id)).not.toHaveProperty("note");
    expect((await order(wallet, id, "post", "SOL")).approval).toBeNull();
  }, 60_000);

  it.each([true, false])("notices it in its first pass, before anybody asks for anything (limits are on: %s)", async limits => {
    const { world, wallet, id, dir } = await older(async (before, id) => {
      const { approval } = await order(before, id, "post", "SOL");
      if (approval) await before.decideApproval(approval.id, true);
    }, { limits });
    expect(await search(wallet)).toBeUndefined();
    await wallet.tick();
    expect(await search(wallet)).toMatchObject({ state: "looking" });
    if (limits) expect(await wallet.limits(id)).toMatchObject({ state: "off", note: expect.any(String) });
    // It remembers anew from here: the next start finds nothing missing.
    const { since } = JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")).agents[id].signed;
    await wallet.setLimits(id, await limitsFor(world));
    await wallet.close();
    live = await world.reopen({ dataDir: dir });
    await live.tick();
    expect(await live.limits(id)).toMatchObject({ state: "on" });
    expect(JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")).agents[id].signed.since).toBe(since);
  }, 60_000);

  it("notices it also when the network refused the first look and the owner approved something since", async () => {
    let refused = false;
    const { world, wallet, id, sent } = await older((before, id) => order(before, id, "post", "SOL"), { chain: base => Object.assign(Object.create(base) as typeof base, {
      recentSignatures: (...args: Parameters<NonNullable<typeof base.recentSignatures>>) => refused ? Promise.reject(new Error("429 Too Many Requests")) : base.recentSignatures!(...args) }) });
    refused = true;
    await wallet.tick();
    expect(await wallet.limits(id)).toMatchObject({ state: "on" });
    // Until it is known nothing goes out under the limits. The owner's yes needs no limits.
    await expect(order(wallet, id, "post", "SOL")).rejects.toMatchObject({ code: "NETWORK" });
    expect(sent.sent).toBe(0);
    world.sandbox.advanceClock(900);
    const { approval } = await wallet.post({ agentId: id, request: "Write a long text about salt.", reward: { usdCents: 900 }, askOwner: true });
    expect((await wallet.decideApproval(approval!.id, true)).status).toBe("waiting");
    // The newest step on the chain is one the records know now. The one they lack is older.
    refused = false;
    await wallet.tick();
    expect(await wallet.limits(id)).toMatchObject({ state: "off", note: expect.any(String) });
    expect(await search(wallet)).toMatchObject({ state: "looking" });
  }, 60_000);

  it("finds the order the folder does not know, and pays it only with the owner's yes", async () => {
    const { world, wallet, id } = await older((before, id) => order(before, id, "post", "SOL"));
    const known = (await wallet.listJobs({ role: "buying" }, true)).map(job => job.id);
    await wallet.tick();
    const found = await eventually(async () => { world.clock.now += 60_000; await wallet.tick(); const jobs = await wallet.listJobs({ role: "buying" }, true); return jobs.length === 2 && jobs.find(job => !known.includes(job.id)); });
    expect(found).toMatchObject({ status: "waiting", agentId: id });
    await wallet.setLimits(id, await limitsFor(world));
    // It is none of the orders of any limits.
    expect(await record(wallet, id)).toMatchObject({ orders: 3, spendCents: 1000 });
    await expect(wallet.approveJob(found.id, undefined, false, id, "any")).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/not made under these limits/) });
  }, 60_000);

  it("goes on when nothing of its own is missing: only the owner's money came in meanwhile", async () => {
    let asked = 0;
    const { world, wallet, id, dir } = await older((before, id) => before.fundAgent(id, { usdCents: 100 }), { chain: base => Object.assign(Object.create(base) as typeof base, {
      accountChange: (...args: Parameters<NonNullable<typeof base.accountChange>>) => { asked += 1; return base.accountChange!(...args); } }) });
    asked = 0;
    await wallet.tick();
    expect(asked).toBeGreaterThan(0);
    expect(await wallet.limits(id)).toMatchObject({ state: "on" });
    expect(await search(wallet)).toBeUndefined();
    expect((await order(wallet, id, "post", "SOL")).approval).toBeNull();
    // What the owner decided is this wallet's own step too, and it is known at the next start.
    const outside = await wallet.post({ agentId: id, request: "Write a long text about salt.", reward: { usdCents: 900 } });
    await wallet.decideApproval(outside.approval!.id, true);
    await wallet.close();
    asked = 0;
    live = await world.reopen({ dataDir: dir });
    await live.tick();
    expect(await live.limits(id)).toMatchObject({ state: "on" });
    expect(asked).toBe(0);
  }, 60_000);

  it("changes nothing without the owner's lock", async () => {
    const { wallet, id, dir } = await older((before, id) => order(before, id, "post", "SOL"), { ownerGuard: false });
    await wallet.tick();
    expect(await wallet.limits(id)).toMatchObject({ state: "on" });
    expect(await search(wallet)).toBeUndefined();
    expect(JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")).agents[id]).not.toHaveProperty("signed");
  }, 60_000);
});

it("switched off, or over, between the reservation and the signature goes back to the owner with nothing sent", async () => {
  const sent = { sent: 0 };
  let meanwhile: (() => Promise<unknown>) | undefined;
  const { world, wallet, id } = await start({ ...counts(sent), services: base => ({ ...base, async publishJobSpec(input) {
    const published = await base.publishJobSpec(input);
    const act = meanwhile;
    meanwhile = undefined;
    await act?.();
    return published;
  } }) });
  for (const [change, why] of [[() => wallet.endLimits(id), /switched off/], [async () => world.sandbox.advanceClock(601), /time of the limits is over/]] as const) {
    await wallet.setLimits(id, await limitsFor(world, { until: await chainMs(world) + 600_000 }));
    sent.sent = 0;
    meanwhile = change;
    const { job, approval } = await order(wallet, id, "post", "SOL");
    expect(job.status).toBe("needs_approval");
    expect(approval).toMatchObject({ outsideLimits: expect.stringMatching(why) });
    expect(sent.sent).toBe(0);
    expect(await wallet.decideApproval(approval!.id, true)).toMatchObject({ status: "waiting" });
  }
}, 60_000);

it.each(["before the blockhash", "after the signature"])("a price that jumps %s does not carry an order past a limit", async when => {
  let dollars = 100, armed = false;
  const sent = { sent: 0 };
  const { world, wallet, id } = await start({ config: { prices: { solUsd: async () => dollars } },
    transport: base => ({ ...counts(sent).transport(base), async getLatestBlockhash() {
      if (armed && when === "after the signature") world!.sandbox.advanceClock(3 * 3600);
      return base.getLatestBlockhash();
    } }),
    chain: base => ({ ...base, async getBalance(key) {
      if (armed && when === "before the blockhash") dollars = 101;
      return base.getBalance(key);
    } }) });
  await wallet.setLimits(id, await limitsFor(world, { until: await chainMs(world) + 3_600_000, buy: { perOrderCents: 20 } }));
  // The jump comes in the last reads, after the order was reserved.
  const publish = world.sandbox.services.publishJobSpec;
  world.sandbox.services.publishJobSpec = async input => { const done = await publish(input); armed = true; return done; };
  sent.sent = 0;
  const { job, approval } = await order(wallet, id, "post", "SOL");
  armed = false;
  expect(job.status).toBe("needs_approval");
  expect(approval).toMatchObject({ outsideLimits: expect.stringMatching(when === "before the blockhash" ? /price is worth 0\.21 USDC/ : /time of the limits/) });
  expect(sent.sent).toBe(0);
  expect(await wallet.listApprovals()).toHaveLength(1);
}, 40_000);

it.each([["rises inside the limits", 120, 120], ["falls", 80, 100]] as const)("a price that %s until the order leaves is counted at the highest it was checked at, also after a restart", async (_how, later, cents) => {
  let reads: number | null = null;
  // Once the request is published, the first look at the price reserves the order at 1.00 dollar. It moves before the next
  // one, right before the order is signed.
  const { world, wallet, id } = await start({ config: { prices: { solUsd: async () => reads === null || ++reads === 1 ? 100 : later } } });
  await wallet.setLimits(id, await limitsFor(world, { buy: { perOrderCents: 200 } }));
  const publish = world.sandbox.services.publishJobSpec;
  world.sandbox.services.publishJobSpec = async input => { const done = await publish(input); reads = 0; return done; };
  const { approval } = await wallet.post({ agentId: id, request: "Write one line about salt.", reward: { lamports: (100n * CENT).toString() } });
  expect(approval).toBeNull();
  expect(reads).toBeGreaterThan(1);
  expect(await record(wallet, id)).toMatchObject({ orders: 2, spendCents: 1000 - cents });
  await wallet.close();
  live = await world.reopen();
  expect(await record(live, id)).toMatchObject({ orders: 2, spendCents: 1000 - cents });
}, 40_000);

describe("paying for an order", () => {
  /** Another agent of this computer takes the post and delivers it. `exact`: the limits hold this one order and not a lamport more. */
  async function delivered(currency: Currency, buy: { payAlone: boolean } = { payAlone: true }, exact = false, options: Parameters<typeof start>[0] = {}) {
    const made = await start({ earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 }, ...options });
    const { world, wallet, id } = made;
    const worker = await wallet.createAgent("Worker");
    wallet.chooseWork(worker.id, true);
    await wallet.fundAgent(worker.id, { usdCents: 4000 });
    await giveUsdc(world, worker.address as Address, 5_000_000n);
    await setEarnWithApproval(wallet, worker.id, true);
    await wallet.setLimits(id, await limitsFor(world, { buy }));
    if (exact) {
      // The first order also pays for the wallet's own record. The second one tells what every later one needs.
      await order(wallet, id, "post", currency);
      const before = BigInt((await record(wallet, id)).networkLamports);
      await order(wallet, id, "post", currency);
      const need = before - BigInt((await record(wallet, id)).networkLamports);
      await wallet.setLimits(id, await limitsFor(world, { networkLamports: need.toString(), buy: { ...buy, orders: 1, perOrderCents: CENTS[currency], totalCents: CENTS[currency] } }));
    }
    const { job, approval } = await order(wallet, id, "post", currency);
    expect(approval).toBeNull();
    const task = job.task!;
    await eventually(async () => (await wallet.openWork(worker.id, 0, task).catch(() => null))?.jobs.length);
    await wallet.decideWork((await wallet.quoteWork(worker.id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(worker.id)).held?.canSubmit);
    await wallet.decideWork((await wallet.quoteWork(worker.id, task, "submit")).id, true);
    await eventually(async () => (await wallet.getJob(job.id, false, id)).status === "delivered");
    let quoteId = "";
    const pay = async () => {
      quoteId = (await wallet.reviewRecord(job.id, id, { termsOnly: true })).quote?.id ?? quoteId;
      return wallet.approveJob(job.id, undefined, false, id, quoteId);
    };
    return { ...made, jobId: job.id, worker, pay };
  }

  it.each(CURRENCIES)("in %s: only after the delivery was read, once, also when all orders are used", async currency => {
    const { world, wallet, id, jobId, worker, pay } = await delivered(currency);
    const before = currency === "USDC" ? await usdcOf(world, worker.address) : await world.balance(worker.address);
    await expect(pay()).rejects.toThrow(/[Rr]ead/);
    await readDelivery(wallet, jobId, id);
    await wallet.setPolicy(id, { askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } });
    expect(await pay()).toMatchObject({ status: "paid" });
    const earned = currency === "USDC" ? await usdcOf(world, worker.address) - before : await world.balance(worker.address) - before;
    expect(earned).toBeGreaterThanOrEqual(currency === "USDC" ? 1_900_000n : 19n * CENT);
    expect(await record(wallet, id)).toMatchObject({ orders: 2, spendCents: 1000 - CENTS[currency] });
    // Its answer was lost and it asks again: the same answer, no second payment.
    expect(await pay()).toMatchObject({ status: "paid" });
    expect(currency === "USDC" ? await usdcOf(world, worker.address) - before : await world.balance(worker.address) - before).toBe(earned);
    world.clock.now += 100_000;
    await wallet.tick();
    await wallet.tick();
    // Its true cost: four transactions of its own, one of them with the moderator's signature, and the rent that stays.
    const view = await record(wallet, id);
    expect(BigInt(view.networkLamports)).toBeGreaterThan(20_000_000n - 4_000_000n);
    expect(BigInt(view.networkLamports)).toBeLessThan(20_000_000n - 25_000n);
  }, 60_000);

  it.each(CURRENCIES)("in %s: goes through once with exactly the last of every limit, as its order did", async currency => {
    const sent = { sent: 0 };
    const { wallet, id, jobId, pay } = await delivered(currency, { payAlone: true }, true, counts(sent));
    expect(await record(wallet, id)).toMatchObject({ orders: 0, spendCents: 0, networkLamports: "0" });
    await readDelivery(wallet, jobId, id);
    sent.sent = 0;
    expect(await pay()).toMatchObject({ status: "paid" });
    expect(sent.sent).toBe(1);
  }, 60_000);

  it.each(["order", "payment"] as const)("an %s goes on although the owner switches the limits off between two copies of it", async step => {
    let meanwhile: (() => Promise<unknown>) | undefined;
    const copies: string[] = [];
    const { wallet, id, jobId, pay } = await delivered("SOL", { payAlone: true }, false, { transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const receipt = await base.sendAndConfirm(tx, guard);
      const act = meanwhile;
      meanwhile = undefined;
      if (act) {
        await act();
        // The network has not answered yet, so the same transaction goes out once more.
        try { guard?.(); copies.push("sent"); } catch (error) { copies.push((error as Error).message); }
      }
      return receipt;
    } }) });
    await readDelivery(wallet, jobId, id);
    meanwhile = () => wallet.endLimits(id);
    if (step === "payment") expect(await pay()).toMatchObject({ status: "paid" });
    else expect(await order(wallet, id, "post", "SOL")).toMatchObject({ job: { status: "waiting" }, approval: null });
    expect((await wallet.limits(id)).state).toBe("off");
    expect(copies).toEqual(["sent"]);
  }, 60_000);

  it("is refused while the owner keeps payments, once the limits end, and for an order the owner approved", async () => {
    const { world, wallet, id, jobId, pay } = await delivered("SOL", { payAlone: false });
    await readDelivery(wallet, jobId, id);
    await expect(pay()).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/every payment to the owner/) });
    await wallet.setLimits(id, await limitsFor(world));
    await expect(pay()).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/not made under these limits/) });
    await wallet.endLimits(id);
    await expect(pay()).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/switched off/) });
    expect((await wallet.getJob(jobId, true)).status).toBe("delivered");
    expect((await confirmPayout(wallet, jobId)).status).toBe("paid");
  }, 60_000);

  it("waits for the owner once the network cost is used up, as the limits themselves say", async () => {
    const { world, wallet, id, jobId } = await delivered("SOL");
    await wallet.close();
    StateStore.open(path.join(world.dataDir, "state.json"), world.clock.now).update(draft => {
      const { standing } = draft.agents[id]!;
      standing!.spentLamports = (BigInt(standing!.limits.networkLamports) - 4_999n).toString();
    });
    live = await world.reopen();
    expect(await live.limits(id)).toMatchObject({ state: "ended", endedBy: "network" });
    await eventually(async () => (await live!.getJob(jobId, true)).status === "delivered");
    await readDelivery(live, jobId, id);
    await expect(live.approveJob(jobId, undefined, false, id, (await live.reviewRecord(jobId, id, { termsOnly: true })).quote!.id))
      .rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: "The network cost of the limits is used up, so the owner decides." });
    expect((await confirmPayout(live, jobId)).status).toBe("paid");
  }, 60_000);

  it("waits for the owner when the folder came back older than the chain", async () => {
    const { world, wallet, id, jobId } = await delivered("SOL", { payAlone: true }, false, { config: { ownerGuard: true } });
    await wallet.tick();
    world.sandbox.advanceClock(300);
    const { cpSync, mkdtempSync } = await import("node:fs");
    const dir = mkdtempSync(path.join((await import("node:os")).tmpdir(), "standing-back-"));
    cpSync(world.dataDir, dir, { recursive: true, filter: file => !/service-lock|service\.lock|\.active\.lock/.test(file) });
    await order(wallet, id, "post", "SOL");
    await wallet.close();
    live = await world.reopen({ dataDir: dir });
    await eventually(async () => (await live!.getJob(jobId, true)).status === "delivered");
    await expect(live.approveJob(jobId, undefined, false, id, "any")).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/records on this computer were older/) });
    expect((await confirmPayout(live, jobId)).status).toBe("paid");
  }, 60_000);

  it("is refused after their time is over, by the chain's clock", async () => {
    const { world, wallet, id, jobId, pay } = await delivered("SOL");
    await readDelivery(wallet, jobId, id);
    world.sandbox.advanceClock(6 * 3600);
    await expect(pay()).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/time of the limits/) });
  }, 60_000);
});

it("a daily amount does not let an agent buy past its limits", async () => {
  const { world, wallet, id } = await start();
  await wallet.setPolicy(id, { askAboveCents: 5000, refill: { enabled: true, topUpToCents: 0, perDayCents: 5000 } });
  await wallet.setLimits(id, await limitsFor(world, { buy: { orders: 1 } }));
  expect((await order(wallet, id, "post", "SOL")).approval).toBeNull();
  expect((await order(wallet, id, "post", "SOL")).approval).toMatchObject({ outsideLimits: expect.stringMatching(/allow 1 order/) });
  await wallet.endLimits(id);
  expect((await order(wallet, id, "post", "SOL")).approval).toMatchObject({ outsideLimits: expect.stringMatching(/switched off/) });
}, 40_000);
