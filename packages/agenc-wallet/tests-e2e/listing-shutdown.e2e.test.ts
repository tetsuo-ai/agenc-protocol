import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { getCompiledTransactionMessageDecoder, type Address } from "@solana/kit";
import { readListing } from "../src/market.js";
import { earnOptions } from "../src/earn-bootstrap.js";
import { StateStore } from "../src/store.js";
import { abortableTransport, transportSignal } from "../src/transport-scope.js";
import { CENT, eventually, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
const releases: (() => void)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await world?.wallet.close();
  world = null;
});
function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  return { entered, release, wait: async () => { enter(); await released; } };
}
const EARN = {
  executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"], mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 10000 },
  pollIntervalMs: 100,
  retryDelayMs: 1000,
};
async function liveOffers(count: number) {
  const agent = await world!.wallet.createAgent();
  await setEarnWithApproval(world!.wallet, agent.id, true, 10);
  for (let i = 0; i < count; i++) {
    await setOfferWithApproval(world!.wallet, agent.id, { name: `Writer ${i}`, summary: "Write a line.", price: { usdCents: 50 } });
  }
  const offers = await eventually(async () => {
    await world!.wallet.tick();
    const current = saved(agent.id).offers!;
    return current.every((offer) => offer.status === "live") ? current : null;
  });
  return { agent, offers };
}
async function liveOffer() {
  const { agent, offers } = await liveOffers(1);
  return { agent, offer: offers[0]! };
}
function state() {
  return StateStore.open(path.join(world!.dataDir, "state.json")).state;
}
function saved(id: string) {
  return state().agents[id]!.earn;
}

// Use the worker's executor, including its nonzero exit handling. Start housekeeping
// as the CLI does. The file controls only the local self-test's exit status.
async function reopenSeller(count: number, exit: number, waitForKeyDoor = false) {
  world = await startWorld({ earn: EARN });
  const { agent, offers } = await liveOffers(count);
  await world.wallet.close();
  const script = path.join(world.dataDir, "probe.mjs");
  const attempts = path.join(world.dataDir, "attempts");
  const status = path.join(world.dataDir, "status");
  const setExit = (code: number) => writeFileSync(status, String(code));
  setExit(exit);
  writeFileSync(script, `
    import { appendFileSync, readFileSync } from "node:fs";
    if (process.argv[2] !== "self-test" || !process.argv.includes("admit")) process.exit(1);
    const code = Number(readFileSync(process.argv[4], "utf8"));
    appendFileSync(process.argv[3], String(code) + "\\n");
    process.exit(code);
  `);
  const earn = earnOptions({ ownerToken: "", unlockSecret: "", earn: {
    executor: { ...EARN.executor, readiness: { argv: [process.execPath, script, "self-test", attempts, status] } },
    waitForKeyDoor,
  } });
  world.wallet = await world.reopen({ earn: { ...earn, chosenRoomEnabled: () => true } });
  world.wallet.start();
  const calls = () => existsSync(attempts) ? readFileSync(attempts, "utf8").trim().split("\n").map(Number) : [];
  const states = async () => Promise.all(offers.map(async offer =>
    Number((await readListing(world!.sandbox.chain, offer.listing as Address))!.state)));
  return { wallet: world.wallet, id: agent.id, states, calls, setExit };
}

it("waits for Desktop before probing and retries only a missing key door before restoring four offers", async () => {
  const { wallet, id, calls, states, setExit } = await reopenSeller(4, 75, true);
  await eventually(async () => saved(id).listingReconciliationRequired);
  await delay(350);
  expect(calls()).toEqual([]);
  expect(await states()).toEqual([1, 1, 1, 1]);
  await wallet.checkRoom({ ready: true });
  await eventually(async () => calls().length >= 1, 3000);
  expect(await states()).toEqual([1, 1, 1, 1]);
  setExit(0);
  await eventually(async () => saved(id).offers!.every(o => o.status === "live"), 6500);
  expect(calls()).toEqual([75, 0, 0, 0, 0]);
  expect(await states()).toEqual([0, 0, 0, 0]);
  await wallet.checkRoom({ ready: true });
  expect(calls()).toHaveLength(5);
}, 20_000);

it("keeps a resident seller paused during quit until the next key door announcement", async () => {
  const { wallet, id, calls, states } = await reopenSeller(1, 0, true);
  await wallet.checkRoom({ ready: false });
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.roomFailure === "The job room could not reach Desktop.", 3500);
  expect(calls()).toEqual([]);
  expect(await states()).toEqual([1]);
  await wallet.checkRoom({ ready: true });
  expect(calls()).toEqual([0]);
  expect(await states()).toEqual([0]);
}, 12_000);

it("releases the listing lock if the key door announcement never comes and accepts a late one", async () => {
  const { wallet, id, calls, states } = await reopenSeller(1, 0, true);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.roomFailure === "The job room could not reach Desktop.", 5500);
  expect(calls()).toEqual([]);
  expect(await states()).toEqual([1]);
  await wallet.checkRoom({ ready: true });
  expect(calls()).toEqual([0]);
  expect(await states()).toEqual([0]);
}, 12_000);

it("bounds door retries for the whole batch and wakes a waiting background seller on reconnect", async () => {
  const { wallet, id, states, calls, setExit } = await reopenSeller(4, 75);
  const why = "The job room could not reach Desktop.";
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.roomFailure === why, 6500);
  await delay(700);
  expect(calls()).toEqual([75, 75, 75]);
  expect((await wallet.openWork(id, 0, world!.listing)).eligibility).toMatchObject({ code: "room", message: why, retryable: true });
  expect(saved(id).listingReconciliationRequired).toBe(true);
  expect(await states()).toEqual([1, 1, 1, 1]);
  await expect(wallet.quoteWork(id, world!.listing, "claim")).rejects.toMatchObject({ message: why, code: "NOT_ALLOWED" });
  expect(wallet.pendingWork()).toEqual([]);
  setExit(0);
  await Promise.all([wallet.checkRoom({ ready: true }), wallet.checkRoom({ ready: true })]);
  await eventually(async () => saved(id).offers!.every(o => o.status === "live"), 5000);
  expect(calls()).toEqual([75, 75, 75, 0, 0, 0, 0]);
  expect(await states()).toEqual([0, 0, 0, 0]);
  expect((await wallet.openWork(id)).roomFailure).toBeUndefined();
}, 20_000);

it("keeps a failed self-test off offer until the owner checks again", async () => {
  const { wallet, id, states, calls, setExit } = await reopenSeller(1, 1);
  await eventually(async () => (await wallet.openWork(id).catch(() => null))?.roomFailure === "The service failed its job room check.", 3500);
  setExit(0);
  await wallet.checkRoom({ ready: true });
  expect(calls()).toEqual([1]);
  expect(await states()).toEqual([1]);
  await wallet.checkRoom({ agentId: id });
  expect(calls()).toEqual([1, 0]);
  expect(await states()).toEqual([0]);
  expect((await wallet.openWork(id)).roomFailure).toBeUndefined();
}, 15_000);

it("cancels the key door retry on shutdown", async () => {
  const { wallet, states, calls, setExit } = await reopenSeller(1, 75);
  await eventually(async () => calls().length === 1);
  setExit(0);
  await wallet.close();
  await delay(600);
  expect(calls()).toEqual([75]);
  expect(await states()).toEqual([1]);
}, 15_000);

it("keeps an agent switched off during a key door retry off after reconnect", async () => {
  const { wallet, id, calls, states, setExit } = await reopenSeller(1, 75);
  await eventually(async () => calls().length === 1);
  await wallet.setEarn(id, false);
  setExit(0);
  await wallet.checkRoom({ ready: true });
  await delay(700);
  expect(saved(id).enabled).toBe(false);
  expect(calls()).toEqual([75]);
  expect(await states()).toEqual([1]);
}, 15_000);

it.each(["background", "shutdown"])("cancels a stalled %s listing read, releases ownership within the bound, and reconciles before discovery", async (where) => {
  const read = gate();
  let listing: string | null = null;
  let hold = false;
  let claims = 0;
  const signals: AbortSignal[] = [];
  world = await startWorld({ earn: EARN, config: { listingTimeoutMs: 1000 }, chain: (base) => ({ ...base,
    async readAccountInfo(address) {
      if (hold && address === listing) {
        signals.push(transportSignal()!);
        await read.wait();
      }
      return base.readAccountInfo(address);
    },
    clientFor(signer) {
      const original = base.clientFor(signer);
      return Object.create(original, { claimTaskWithJobSpec: { value: async (...args: Parameters<typeof original.claimTaskWithJobSpec>) => {
        claims += 1;
        return original.claimTaskWithJobSpec(...args);
      } } }) as typeof original;
    },
  }) });
  const { agent, offer } = await liveOffer();
  listing = offer.listing;
  hold = true;
  const tick = where === "background" ? world.wallet.tick() : Promise.resolve();
  if (where === "background") await read.entered;
  const started = Date.now();
  const old = world.wallet;
  const close = old.close();
  expect(old.close()).toBe(close);
  await Promise.all([close, tick]);
  expect(Date.now() - started).toBeLessThan(2000);
  expect(signals.length).toBe(where === "background" ? 2 : 1);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  expect(saved(agent.id).listingReconciliationRequired).toBe(true);
  const readsBeforeReopen = signals.length;
  await world.sandbox.postOpenJob({ title: "Wait for reconciliation", instructions: "Write one line.", rewardLamports: 50n * CENT });
  world.wallet = await world.reopen();
  await eventually(async () => signals.length > readsBeforeReopen);
  await delay(150);
  expect(claims).toBe(0);
  hold = false;
  read.release();
  await eventually(async () => !saved(agent.id).listingReconciliationRequired);
  await eventually(async () => claims === 1);
  await expect(old.setEarn(agent.id, false)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  expect(saved(agent.id).enabled).toBe(true);
});

it("journals a broadcast with a stalled response and checks its outcome before reopening admissions", async () => {
  const sent = gate();
  const check = gate();
  let stall = false;
  let unresolved = false;
  let checks = 0;
  let readAfterCheck = false;
  let listing: string | null = null;
  world = await startWorld({ earn: EARN, config: { listingTimeoutMs: 1000 },
    transport: (base) => ({ ...base, async sendAndConfirm(transaction) {
      const result = await base.sendAndConfirm(transaction);
      if (stall) {
        stall = false;
        await abortableTransport(transportSignal(), () => sent.wait());
      }
      return result;
    } }),
    chain: (base) => ({ ...base,
      async listingSendOutcome(receipt) {
        checks += 1;
        if (unresolved) return "pending";
        await check.wait();
        return base.listingSendOutcome!(receipt);
      },
      async readAccountInfo(address) {
        if (checks > 0 && address === listing) readAfterCheck = true;
        return base.readAccountInfo(address);
      },
    }),
  });
  const { agent, offer } = await liveOffer();
  listing = offer.listing;
  stall = true;
  unresolved = true;
  await world.wallet.setEarn(agent.id, false);
  await sent.entered;
  // The chain applied the pause but its response has not reached the wallet.
  expect(await readListing(world.sandbox.chain, listing as Address)).toMatchObject({ state: 1 });
  const started = Date.now();
  await world.wallet.close();
  expect(Date.now() - started).toBeLessThan(1000);
  const pending = saved(agent.id).pendingListingSends;
  expect(pending).toHaveLength(1);
  expect(pending![0]).toMatchObject({ signature: expect.any(String), lastValidBlockHeight: expect.any(String) });
  expect(saved(agent.id).listingReconciliationRequired).toBe(true);
  unresolved = false;
  world.wallet = await world.reopen();
  await check.entered;
  const on = world.wallet.setEarn(agent.id, true);
  await delay(150);
  expect(saved(agent.id).pendingListingSends).toEqual(pending);
  check.release();
  await on;
  await eventually(async () => (await readListing(world!.sandbox.chain, listing as Address))?.state === 0);
  expect(readAfterCheck).toBe(true);
  expect(saved(agent.id).pendingListingSends).toEqual([]);
  expect(saved(agent.id).listingReconciliationRequired).toBe(false);
  expect(await readListing(world.sandbox.chain, listing as Address)).toMatchObject({ state: 0 });
});

it.each([
  { readMs: 2000, config: {}, startupMs: 70_000 },
  { readMs: 100, config: { listingTimeoutMs: 1000 }, startupMs: 5000 },
])("restarts four live listings and claims on successful $readMs ms reads", async ({ readMs, config, startupMs }) => {
  let slow = false;
  let claims = 0;
  const readiness = gate();
  let checkRoom = false;
  world = await startWorld({ earn: {
    ...EARN,
    async checkExecutionReady() {
      if (checkRoom) await readiness.wait();
    },
  }, config, chain: (base) => ({
    ...base,
    async readAccountInfo(address) {
      if (slow) await delay(readMs);
      return base.readAccountInfo(address);
    },
    clientFor(signer) {
      const original = base.clientFor(signer);
      return Object.create(original, { claimTaskWithJobSpec: { value: async (...args: Parameters<typeof original.claimTaskWithJobSpec>) => {
        const result = await original.claimTaskWithJobSpec(...args);
        claims++;
        return result;
      } } }) as typeof original;
    },
  }) });
  releases.push(() => { slow = false; });
  const { agent, offers } = await liveOffers(4);
  await world.wallet.close();
  await world.sandbox.postOpenJob({ title: "Waiting for startup", instructions: "Write one line.", rewardLamports: 50n * CENT });
  checkRoom = slow = true;
  const started = Date.now();
  world.wallet = await world.reopen();
  await readiness.entered;
  for (const offer of offers) expect(await readListing(world.sandbox.chain, offer.listing as Address)).toMatchObject({ state: 1 });
  expect(claims).toBe(0);
  readiness.release();
  await eventually(async () => claims === 1, startupMs - (Date.now() - started));
  expect(Date.now() - started).toBeLessThan(startupMs);
  await eventually(async () => saved(agent.id).offers!.every((offer) => offer.status === "live"), startupMs);
  expect(claims).toBe(1);
}, 130_000);

it("releases ownership at the default deadline and fences a late shutdown read", async () => {
  const read = gate();
  let listing: string | undefined;
  let heldSignal: AbortSignal | undefined;
  world = await startWorld({ earn: EARN, chain: (base) => ({
    ...base,
    async readAccountInfo(address) {
      if (address === listing) {
        heldSignal = transportSignal();
        await read.wait();
      }
      return base.readAccountInfo(address);
    },
  }) });
  const { agent, offer } = await liveOffer();
  listing = offer.listing!;
  const started = Date.now();
  const closing = world.wallet.close();
  await read.entered;
  await closing;
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(29_500);
  expect(elapsed).toBeLessThan(32_000);
  expect(heldSignal?.aborted).toBe(true);
  expect(saved(agent.id).listingReconciliationRequired).toBe(true);
  listing = undefined;
  world.wallet = await world.reopen();
  await eventually(async () => !saved(agent.id).listingReconciliationRequired);
  await world.wallet.renameAgent(agent.id, "Fresh owner");
  read.release();
  await delay(100);
  expect(state().agents[agent.id]!.name).toBe("Fresh owner");
}, 40_000);

it.each(["in time", "late"])("quotes all of a seller's SOL when the offer reopens %s", async when => {
  const resume = gate();
  let reopening = false;
  world = await startWorld({ earn: EARN, transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
    if (reopening && transportSignal()) await resume.wait();
    return base.sendAndConfirm(tx, guard);
  } }) });
  const { agent } = await liveOffer();
  await world.wallet.close();
  const before = await world.balance(agent.address);
  reopening = true;
  world.wallet = await world.reopen();
  const { wallet } = world;
  await resume.entered;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let main, take;
  try {
    let quoted = false;
    const taking = wallet.quoteTransfer({ kind: "reclaim", asset: "SOL", agentId: agent.id, amount: "all" })
      .then(quote => { quoted = true; return quote; });
    // The main balance does not pay for the listing. It can be quoted independently.
    main = await wallet.quoteTransfer({ kind: "withdraw", asset: "SOL", to: "11111111111111111111111111111112", amount: "all" });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(quoted).toBe(false);
    if (when === "in time") resume.release();
    else await vi.advanceTimersByTimeAsync(1);
    take = await taking;
  } finally {
    vi.useRealTimers();
    resume.release();
  }
  await eventually(async () => saved(agent.id).offers![0]!.status === "live");
  const balance = await world.balance(agent.address);
  expect(balance).toBe(before - world.sandbox.chain.transferFeeLamports);
  expect(BigInt(take.maximumDebit.lamports) + BigInt(take.retained.lamports)).toBe(when === "late" ? before : balance);
  expect((await wallet.confirmTransfer(main.id)).state).toBe("confirmed");
  if (when === "late") {
    await expect(wallet.confirmTransfer(take.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    expect(await wallet.operationOutcome(take.id)).toBeNull();
    expect(await world.balance(agent.address)).toBe(balance);
    return;
  }
  expect((await wallet.confirmTransfer(take.id)).state).toBe("confirmed");
  expect(await world.balance(agent.address)).toBe(BigInt(take.retained.lamports));
  expect(await world.balance(wallet.mainAddress)).toBe(BigInt(take.credit.lamports));
});

it("recovers one activity entry and allowance charge for a landed funding transfer", async () => {
  const sent = gate();
  let stall = false;
  let main: string | undefined;
  let landed: string | undefined;
  let checkOutcome = false;
  world = await startWorld({ earn: EARN, config: { listingTimeoutMs: 1000 },
    chain: (base) => ({ ...base, listingSendOutcome: (receipt) =>
      checkOutcome ? base.listingSendOutcome!(receipt) : Promise.resolve("pending") }),
    transport: (base) => ({ ...base, async sendAndConfirm(transaction) {
      const result = await base.sendAndConfirm(transaction);
      const payer = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).staticAccounts[0];
      if (stall && transportSignal() && payer === main) {
        stall = false;
        landed = result.signature;
        await sent.wait();
      }
      return result;
    } }),
  });
  const { agent } = await liveOffer();
  main = world.wallet.mainAddress;
  // Leave room for the earlier registration and listing as well as the interrupted transfer.
  await world.wallet.setPolicy(agent.id, { askAboveCents: 1500, refill: { enabled: true, topUpToCents: 0, perDayCents: 1500 } });
  await world.wallet.confirmTransfer((await world.wallet.quoteTransfer({ kind: "reclaim", asset: "SOL", agentId: agent.id, amount: "all" })).id);
  const before = await world.balance(main);
  const initialCharges = state().agents[agent.id]!.refills.length;
  stall = true;
  const setting = world.wallet.setOffer(agent.id, { name: "Extra writer", summary: "Write a line.", price: { usdCents: 50 } });
  await sent.entered;
  await setting;
  const debit = before - await world.balance(main);
  const amount = (debit - world.sandbox.chain.transferFeeLamports).toString();
  expect(BigInt(amount)).toBeGreaterThan(0n);
  expect(saved(agent.id).pendingListingSends).toMatchObject([{ signature: landed, operation: { kind: "funding", lamports: amount } }]);
  expect(state().activity.some((entry) => entry.signature === landed)).toBe(false);
  expect(state().agents[agent.id]!.refills).toHaveLength(initialCharges + 1);
  // Isolate recovery from new funding that the second offer would otherwise request.
  await world.wallet.setPolicy(agent.id, { askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } });
  await world.wallet.close();
  checkOutcome = true;
  for (let i = 0; i < 2; i++) {
    world.wallet = await world.reopen();
    await eventually(async () => saved(agent.id).pendingListingSends?.length === 0);
    sent.release();
    const journal = state();
    expect(journal.activity.filter((entry) => entry.signature === landed)).toMatchObject([
      // What left the main balance, the transfer fee included (rt15-c).
      { kind: "allowance", agentId: agent.id, lamports: debit.toString() },
    ]);
    expect(journal.agents[agent.id]!.refills).toHaveLength(initialCharges + 1);
    expect(journal.agents[agent.id]!.refills.filter((charge) => charge.signature === landed)).toMatchObject([
      { lamports: debit.toString() },
    ]);
    await world.wallet.close();
  }
});

it("resumes an interrupted pass from its unfinished listing across retries and reopen", async () => {
  let failing: string | undefined;
  const reads: string[] = [];
  world = await startWorld({ earn: EARN, chain: (base) => ({ ...base,
    async readAccountInfo(address) {
      if (failing && transportSignal()) {
        reads.push(address);
        if (address === failing) throw new Error("temporarily unavailable");
      }
      return base.readAccountInfo(address);
    },
  }) });
  const { agent, offers } = await liveOffers(4);
  await world.wallet.close();
  failing = offers[3]!.listing!;
  world.wallet = await world.reopen();
  await eventually(async () => !!saved(agent.id).lastError);
  const earlier = offers.slice(0, 3).map((offer) => offer.listing!);
  for (const address of earlier) expect(reads).toContain(address);
  reads.length = 0;
  await world.wallet.tick();
  await world.wallet.close();
  world.wallet = await world.reopen();
  await eventually(async () => reads.filter((address) => address === failing).length >= 3);
  expect(reads.filter((address) => earlier.includes(address))).toEqual([]);
  failing = undefined;
  await world.wallet.tick();
  await eventually(async () => saved(agent.id).offers!.every((offer) => offer.status === "live"));
});
