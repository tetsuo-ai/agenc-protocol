import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as worker from "@tetsuo-ai/agenc-worker";
import * as market from "../src/market.js";
import { WalletError } from "../src/errors.js";
import type { Chain } from "../src/chain.js";
import { EarnHost } from "../src/earn.js";
import { fixedPrice } from "../src/pricing.js";
import { reviewBeforeFunding } from "../src/contentReview.js";
import type { MarketServices } from "../src/services.js";
import { StateStore } from "../src/store.js";
import { KeyVault } from "../src/vault.js";
import { AgencWallet, type WalletConfig } from "../src/wallet.js";

const address = "7Z9CYgQ4ytmGHW9a8qr998CiS6DJn7wdeWcCNQFBAGid";
const wallets: AgencWallet[] = [];
const dirs: string[] = [];
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "earning-intent-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const wallet of wallets.splice(0)) await wallet.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function seller(mode = "pending") {
  let now = 1_800_000_000_000;
  const balance = 10_000_000_000n;
  const getBalance = vi.fn(async () => balance);
  const outcome = vi.fn(async () => mode);
  const clock = vi.fn(async () => Math.floor(now / 1000));
  const chain = {
    listingSendOutcome: outcome, clientFor: () => ({}),
    network: "sandbox", transferFeeLamports: 5000n,
    getMinimumBalanceForRentExemption: async () => 1000n,
    getBalances: async (list: unknown[]) => list.map(() => balance),
    getBalance, readAccount: async () => null, readAccountInfo: async () => null,
    clusterTime: clock,
  } as unknown as Chain;
  vi.spyOn(KeyVault, "open").mockReturnValue({
    has: () => true, address: () => address, create: async () => address,
    signer: async () => ({ address }), ids: () => [],
  } as unknown as KeyVault);
  vi.spyOn(EarnHost.prototype, "startupRequirement").mockResolvedValue(1_000_000_000n);
  const start = vi.spyOn(EarnHost.prototype, "start").mockImplementation(async () => {});
  vi.spyOn(market, "readProtocolConfig").mockResolvedValue({ protocolFeeBps: 100 } as Awaited<ReturnType<typeof market.readProtocolConfig>>);
  vi.spyOn(EarnHost.prototype, "supportsService").mockReturnValue(true);
  const config: WalletConfig = {
    chain, dataDir: directory(), now: () => now, unlockSecret: Buffer.alloc(32),
    prices: fixedPrice(100), services: { resultUploader: () => null, checkWords: reviewBeforeFunding } as unknown as MarketServices,
    earn: { chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, executor: { argv: ["fixture"], mode: "sandboxed", envAllowlist: [], timeoutMs: 1000 } },
  };
  return { config, balance, getBalance, outcome, start, clock, now: () => now, setNow: (at: number) => { now = at; } };
}

it.each(["approved", "expired", "changed", "allowance", "landed", "failed", "manual", "offer", "unchecked", "transient", "off"])("reconciles an interrupted Earns On at startup (%s)", async mode => {
  const { config, balance, getBalance, outcome, now, setNow } = seller(mode);
  const old = await AgencWallet.open(config);
  wallets.push(old);
  const agent = await old.createAgent("Seller");
  const offer = { name: "Review", summary: "Review a short document.", price: { lamports: "100000000" }, enableEarns: true as const };
  const offering = mode === "offer" || mode === "unchecked";
  const quote = mode === "manual" ? await old.quoteManualWork(agent.id) : offering ? await old.quoteEarn(agent.id, offer) :
    mode === "allowance" ? undefined : await old.quoteEarn(agent.id, undefined, undefined, 75);
  let finish!: (value: bigint) => void;
  let checking!: () => void;
  const slow = new Promise<bigint>(resolve => { finish = resolve; });
  const entered = new Promise<void>(resolve => { checking = resolve; });
  getBalance.mockImplementationOnce(() => { checking(); return slow; });
  const enable = offering ? old.setOffer(agent.id, offer, undefined, quote!.quoteId) :
    mode === "manual" ? old.startManualWork(agent.id, quote!.quoteId) : old.setEarn(agent.id, true, 75, quote?.quoteId);
  try {
    await Promise.race([entered, enable.then(() => { throw new Error("Missing funding check"); })]);
    // This is the state a replacement inherits on forced exit, before the funding read returns.
    const restarted = directory();
    const snapshot = join(restarted, "state.json");
    copyFileSync(join(config.dataDir, "state.json"), snapshot);
    const earn = () => StateStore.open(snapshot, now()).state.agents[agent.id]!.earn;
    expect(earn()).toMatchObject({ enabled: false, pendingEnable: mode === "manual" ? { manual: true } :
      offering ? { offer: { input: offer } } : { minPayCents: 75 } });
    if (quote) expect(earn().pendingEnable?.approval?.quote).toEqual(quote);
    if (mode === "landed" || mode === "failed") {
      const approval = earn().pendingEnable!.approval!;
      StateStore.open(snapshot, now()).update(draft => {
        draft.agents[agent.id]!.earn.pendingListingSends = [{
          signature: "recorded", lastValidBlockHeight: "11",
          operation: { kind: "funding", text: "Funding", lamports: "1", mainBalance: String(balance), priorObservation: null,
            decision: { network: "sandbox", action: approval.action, quoteId: approval.quote.quoteId,
              effect: { minPayCents: 75 }, expiresAt: approval.quote.expiresAt } },
        }];
      });
      setNow(approval.quote.expiresAt + 1);
    }
    if (mode === "expired") setNow(now() + 300_001);
    if (mode === "changed") getBalance.mockResolvedValue(0n);
    let retrying = mode === "transient" || mode === "off";
    const failed = vi.fn();
    if (retrying) getBalance.mockImplementation(async () => {
      if (retrying) { failed(); throw new WalletError("NETWORK", "Funding check timed out."); }
      return balance;
    });
    // Without an answer about the wording nothing goes on by itself. The person reads why and presses again.
    const recovered = await AgencWallet.open({ ...config, dataDir: restarted,
      ...(mode === "unchecked" && { services: { ...config.services, checkWords: async () => null } }) });
    wallets.push(recovered);
    if (retrying) {
      await expect.poll(() => failed.mock.calls.length).toBeGreaterThan(0);
      expect(earn().pendingEnable?.approval?.quote).toEqual(quote);
      retrying = false;
      if (mode === "off") await recovered.setEarn(agent.id, false);
      else await recovered.tick();
    }
    await expect.poll(() => earn().pendingEnable).toBeUndefined();
    const valid = ["approved", "allowance", "landed", "manual", "offer", "transient"].includes(mode);
    expect(outcome).toHaveBeenCalledTimes(mode === "landed" || mode === "failed" ? 1 : 0);
    expect(earn().enabled).toBe(valid);
    if (mode === "manual") expect(earn().chooseOpenJobs).toBe(true);
    else if (mode === "offer") expect(earn().offers).toEqual([expect.objectContaining({ name: offer.name, summary: offer.summary, priceLamports: offer.price.lamports })]);
    else if (valid) expect(earn().minPayCents).toBe(75);
    else if (mode !== "off") expect(earn().lastError).toMatch(/expired|changed|did not land|couldn't check the wording/i);
  } finally {
    finish(balance);
    await enable.catch(() => {});
  }
});


it("retains another seller's approval across restart while a main-wallet transfer is pending", async () => {
  const { config, getBalance, now } = seller();
  // Make the agent need a transfer. The earlier payer receipt blocks it before signing.
  getBalance.mockResolvedValue(1_000_000n);
  const old = await AgencWallet.open(config);
  const { id } = await old.createAgent("Seller B");
  await old.close();
  const file = join(config.dataDir, "state.json");
  const store = StateStore.open(file, now());
  store.update(state => {
    state.moneyOperations = { first: { id: "first", network: "sandbox", fingerprint: "fixture", payer: address,
      recipient: address, kind: "withdraw", amount: "1", fee: "0", state: "pending",
      receipt: { signature: "pending", lastValidBlockHeight: "42" } } };
  });
  store.close();
  const wallet = await AgencWallet.open(config);
  wallets.push(wallet);
  const quote = await wallet.quoteEarn(id);
  expect(BigInt(quote.fromMain.lamports)).toBeGreaterThan(0n);
  await expect(wallet.setEarn(id, true, undefined, quote.quoteId)).rejects.toMatchObject({ retryable: true });
  await wallet.close();
  const checking = vi.fn(async () => "pending" as const);
  config.chain.reviewSendOutcome = checking;
  wallets.push(await AgencWallet.open(config));
  await expect.poll(() => checking.mock.calls.length).toBeGreaterThan(0);
  expect(StateStore.open(file, now()).state.agents[id]!.earn.pendingEnable?.approval?.quote).toEqual(quote);
});

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

it("keeps a manual approval when shutdown starts during the clock read", async () => {
  const { config, clock, now } = seller();
  const wallet = await AgencWallet.open(config);
  wallets.push(wallet);
  const agent = await wallet.createAgent("Seller");
  const quote = await wallet.quoteManualWork(agent.id);
  const entered = pending<void>(), time = pending<number>();
  clock.mockImplementationOnce(() => { entered.resolve(); return time.promise; });
  const enable = wallet.startManualWork(agent.id, quote.quoteId);
  await entered.promise;
  const closed = wallet.close();
  time.resolve(Math.floor(now() / 1000));
  await expect(enable).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  await closed;
  const snapshot = join(config.dataDir, "state.json");
  expect(StateStore.open(snapshot, now()).state.agents[agent.id]!.earn.pendingEnable?.approval?.quote).toEqual(quote);
  wallets.push(await AgencWallet.open(config));
  await expect.poll(() => StateStore.open(snapshot, now()).state.agents[agent.id]!.earn.chooseOpenJobs).toBe(true);
});

it("retries a valid approval after the funding clock RPC fails", async () => {
  const { config, clock, now } = seller();
  const wallet = await AgencWallet.open(config);
  wallets.push(wallet);
  const { id } = await wallet.createAgent("Seller");
  const quote = await wallet.quoteEarn(id);
  clock.mockRejectedValueOnce(new Error("clock unavailable"));
  await expect(wallet.setEarn(id, true, undefined, quote.quoteId)).rejects.toMatchObject({ code: "NETWORK" });
  const earn = () => StateStore.open(join(config.dataDir, "state.json"), now()).state.agents[id]!.earn;
  expect(earn().pendingEnable?.approval?.quote).toEqual(quote);
  await wallet.tick();
  expect(earn().enabled).toBe(true);
  expect(earn().pendingEnable).toBeUndefined();
});

it("persists Off while an older recovery owns the seller queue, including across restart", async () => {
  const { config, getBalance, balance, now } = seller();
  const old = await AgencWallet.open(config);
  wallets.push(old);
  const { id } = await old.createAgent("Seller");
  const quote = await old.quoteEarn(id);
  getBalance.mockRejectedValueOnce(new WalletError("NETWORK", "Retry."));
  await expect(old.setEarn(id, true, undefined, quote.quoteId)).rejects.toMatchObject({ code: "NETWORK" });
  await old.close();
  const entered = pending<void>(), balanceRead = pending<bigint>();
  getBalance.mockImplementationOnce(() => { entered.resolve(); return balanceRead.promise; });
  const wallet = await AgencWallet.open(config);
  wallets.push(wallet);
  await entered.promise;
  const off = wallet.setEarn(id, false, 83);
  const copy = directory();
  try {
    copyFileSync(join(config.dataDir, "state.json"), join(copy, "state.json"));
    const saved = () => StateStore.open(join(copy, "state.json"), now()).state.agents[id]!.earn;
    expect(saved().pendingEnable).toMatchObject({ disabled: true, minPayCents: 83 });
    wallets.push(await AgencWallet.open({ ...config, dataDir: copy }));
    await expect.poll(() => saved().pendingEnable).toBeUndefined();
    expect(saved()).toMatchObject({ enabled: false, minPayCents: 83 });
  } finally { balanceRead.resolve(balance); await off; }
  expect(StateStore.open(join(config.dataDir, "state.json"), now()).state.agents[id]!.earn).toMatchObject({ enabled: false, minPayCents: 83 });
});

it("drains paid work at startup and during upkeep while a preference receipt remains unresolved", async () => {
  const { config, getBalance, start, now } = seller();
  const old = await AgencWallet.open(config);
  wallets.push(old);
  const { id } = await old.createAgent("Seller");
  await old.setEarn(id, true);
  const quote = await old.quoteEarn(id, undefined, undefined, 75);
  getBalance.mockRejectedValueOnce(new WalletError("NETWORK", "Retry."));
  await expect(old.setEarn(id, true, 75, quote.quoteId)).rejects.toMatchObject({ code: "NETWORK" });
  await old.close();
  const store = StateStore.open(join(config.dataDir, "state.json"), now());
  store.update(draft => {
    const earn = draft.agents[id]!.earn;
    earn.pendingListingSends = [{ signature: "pending", lastValidBlockHeight: "42",
      operation: { kind: "funding", text: "Funding", lamports: "1", mainBalance: "1000", priorObservation: null,
        decision: { network: "sandbox", action: earn.pendingEnable!.approval!.action, quoteId: quote.quoteId,
          effect: { minPayCents: 75 }, expiresAt: quote.expiresAt } } }];
  });
  store.close();
  start.mockRestore();
  const dir = join(config.dataDir, "earn", id);
  const seed = () => {
    const state = worker.emptyState();
    state.agentIdHex = "ab".repeat(32);
    state.openClaim = { task: address, chosen: true, phase: "claimed", claimedAt: new Date().toISOString() };
    worker.saveState(dir, state);
  };
  vi.spyOn(worker, "checkSettlements").mockResolvedValue([]);
  vi.spyOn(worker, "runUpkeep").mockResolvedValue({ autoAccepted: [], released: [], turnDowns: [] });
  const checks: { gated: boolean; chosen: boolean }[] = [];
  vi.spyOn(worker, "resumeOpenClaim").mockImplementation(async ctx => {
    let gated = false;
    try { ctx.assertNewClaimsOpen?.(); } catch (error) { gated = String(error).includes("earning change is pending"); }
    checks.push({ gated, chosen: typeof ctx.withChosenRoom === "function" });
    const state = worker.loadState(dir);
    state.openClaim = null;
    worker.saveState(dir, state);
    return null;
  });
  seed();
  const wallet = await AgencWallet.open(config);
  wallets.push(wallet);
  await expect.poll(() => checks).toEqual([{ gated: true, chosen: true }]);
  seed();
  await wallet.tick();
  await expect.poll(() => checks.length).toBe(2);
  expect(checks[1]).toEqual(checks[0]);
  expect(StateStore.open(join(config.dataDir, "state.json"), now()).state.agents[id]!.earn.pendingEnable?.approval?.quote).toEqual(quote);
});

it("keeps a newer pending On through a replay of a spent quote and invalid approvals", async () => {
  const { config, getBalance, now, setNow } = seller();
  const wallet = await AgencWallet.open(config);
  wallets.push(wallet);
  const { id } = await wallet.createAgent("Seller");
  const spent = await wallet.quoteEarn(id);
  await wallet.setEarn(id, true, undefined, spent.quoteId);
  await wallet.setEarn(id, false);
  const expired = await wallet.quoteEarn(id);
  setNow(expired.expiresAt + 1);
  const newer = await wallet.quoteEarn(id, undefined, undefined, 75);
  getBalance.mockRejectedValueOnce(new WalletError("NETWORK", "Retry."));
  await expect(wallet.setEarn(id, true, 75, newer.quoteId)).rejects.toMatchObject({ code: "NETWORK" });
  await wallet.setEarn(id, true, undefined, spent.quoteId);
  for (const quote of [expired.quoteId, "missing", newer.quoteId])
    await expect(wallet.setEarn(id, true, undefined, quote)).rejects.toBeDefined();
  await expect(wallet.setOffer(id, { name: "Other", summary: "Other terms", price: { lamports: "5000000" }, enableEarns: true },
    undefined, newer.quoteId)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  const earn = () => StateStore.open(join(config.dataDir, "state.json"), now()).state.agents[id]!.earn;
  expect(earn().pendingEnable?.approval?.quote).toEqual(newer);
  await wallet.close();
  wallets.push(await AgencWallet.open(config));
  await expect.poll(() => earn().enabled).toBe(true);
  expect(earn().minPayCents).toBe(75);
});

function connectedSeller(firstTurnFits: (cents: number, bytes: number) => boolean) {
  const { config, now } = seller();
  vi.mocked(EarnHost.prototype.supportsService).mockRestore();
  vi.mocked(market.readProtocolConfig).mockResolvedValue({ protocolFeeBps: 500 } as Awaited<ReturnType<typeof market.readProtocolConfig>>);
  const room = { ...config.earn!, executor: { ...config.earn!.executor!, connectedAgent: "claude-code", isolatedJobRoom: true, reserveRevisionBudget: true },
    connectedPublicJobs: { "claude-code": { canDeliver: () => true, firstTurnFits } } };
  return { open: () => AgencWallet.open({ ...config, earn: room }), config, now };
}

it("resumes a published service at a working price below the floor for new offers", async () => {
  const { open, config, now } = connectedSeller(cents => cents >= 67);
  const first = await open();
  const { id } = await first.createAgent("Writer");
  // At 109 cents the first turn has 67. At 110 it has only 66. From 111 it always has enough.
  const offer = { name: "Report", summary: "Write a report.", price: { lamports: "11473684" } };
  const legacy = EarnHost.prototype.minimumPublicBudget;
  const old = vi.spyOn(EarnHost.prototype, "minimumPublicBudget").mockImplementation(function (this: EarnHost, agent, bytes) {
    return legacy.call(this, agent, bytes);
  });
  await first.setOffer(id, offer);
  await first.close();
  old.mockRestore();
  const store = StateStore.open(join(config.dataDir, "state.json"), now());
  store.update(state => { state.agents[id]!.earn.offers![0]!.listed = true; });
  const saved = store.state.agents[id]!.earn.offers![0]!;
  store.close();

  const wallet = await open();
  wallets.push(wallet);
  await wallet.setOffer(id, null, saved.id);
  const quote = await wallet.quoteEarn(id, offer, saved.id);
  expect(quote.serviceAdmission?.modelBudgetCents).toBe(109);
  await wallet.setOffer(id, offer, saved.id, quote.quoteId);
  expect(StateStore.open(join(config.dataDir, "state.json"), now()).state.agents[id]!.earn.offers![0]!.specHashHex).toBe(saved.specHashHex);
  await expect(wallet.quoteEarn(id, { ...offer, summary: "Write two reports." }, saved.id)).rejects.toThrow(/minimum/);
  await expect(wallet.quoteEarn(id, { ...offer, price: { lamports: "11578947" } }, saved.id)).rejects.toThrow(/minimum/);
});

it("quotes enough for the minimum written into a new service", async () => {
  const { open, config, now } = connectedSeller((cents, bytes) => cents >= bytes);
  const wallet = await open();
  wallets.push(wallet);
  const { id } = await wallet.createAgent("Writer");
  const offer = { name: "Report", summary: "Write a report.", price: { lamports: "500000000" } };
  const quote = await wallet.quoteEarn(id, offer);
  await wallet.setOffer(id, offer, undefined, quote.quoteId);
  const store = StateStore.open(join(config.dataDir, "state.json"), now());
  const spec = store.state.agents[id]!.earn.offers![0]!.spec;
  store.close();
  const { listingMetadata } = spec.custom as { listingMetadata: { fulfilment: { minimumModelCents: number } } };
  const price = BigInt(quote.serviceAdmission!.minimumPriceLamports);
  expect(Number((price - price / 20n) / 100_000n)).toBe(listingMetadata.fulfilment.minimumModelCents);
});
