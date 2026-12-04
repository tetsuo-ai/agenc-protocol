import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as market from "../src/market.js";
import { WalletError } from "../src/errors.js";
import type { Chain } from "../src/chain.js";
import { EarnHost } from "../src/earn.js";
import { fixedPrice } from "../src/pricing.js";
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

it.each(["approved", "expired", "changed", "allowance", "landed", "failed", "manual", "offer", "transient", "off"])("reconciles an interrupted Earns On at startup (%s)", async mode => {
  let now = 1_800_000_000_000;
  const balance = 10_000_000_000n;
  const getBalance = vi.fn(async () => balance);
  const outcome = vi.fn(async () => mode);
  const chain = {
    listingSendOutcome: outcome,
    network: "sandbox", transferFeeLamports: 5000n,
    getMinimumBalanceForRentExemption: async () => 1000n,
    getBalances: async (list: unknown[]) => list.map(() => balance),
    getBalance, readAccount: async () => null, readAccountInfo: async () => null,
    clusterTime: async () => Math.floor(now / 1000),
  } as unknown as Chain;
  vi.spyOn(KeyVault, "open").mockReturnValue({
    has: () => true, address: () => address, create: async () => address,
    signer: async () => ({ address }), ids: () => [],
  } as unknown as KeyVault);
  vi.spyOn(EarnHost.prototype, "startupRequirement").mockResolvedValue(1_000_000_000n);
  vi.spyOn(EarnHost.prototype, "start").mockImplementation(async () => {});
  vi.spyOn(market, "readProtocolConfig").mockResolvedValue({ protocolFeeBps: 100 } as Awaited<ReturnType<typeof market.readProtocolConfig>>);
  vi.spyOn(EarnHost.prototype, "supportsService").mockReturnValue(true);
  const config: WalletConfig = {
    chain, dataDir: directory(), now: () => now, unlockSecret: Buffer.alloc(32),
    prices: fixedPrice(100), services: {} as MarketServices,
    earn: { chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, executor: { argv: ["fixture"], mode: "sandboxed", envAllowlist: [], timeoutMs: 1000 } },
  };
  const old = await AgencWallet.open(config);
  wallets.push(old);
  const agent = await old.createAgent("Seller");
  const offer = { name: "Review", summary: "Review a short document.", price: { lamports: "100000000" }, enableEarns: true as const };
  const quote = mode === "manual" ? await old.quoteManualWork(agent.id) : mode === "offer" ? await old.quoteEarn(agent.id, offer) :
    mode === "allowance" ? undefined : await old.quoteEarn(agent.id, undefined, undefined, 75);
  let finish!: (value: bigint) => void;
  let checking!: () => void;
  const slow = new Promise<bigint>(resolve => { finish = resolve; });
  const entered = new Promise<void>(resolve => { checking = resolve; });
  getBalance.mockImplementationOnce(() => { checking(); return slow; });
  const enable = mode === "offer" ? old.setOffer(agent.id, offer, undefined, quote!.quoteId) :
    mode === "manual" ? old.startManualWork(agent.id, quote!.quoteId) : old.setEarn(agent.id, true, 75, quote?.quoteId);
  try {
    await Promise.race([entered, enable.then(() => { throw new Error("Missing funding check"); })]);
    // This is the state a replacement inherits on forced exit, before the funding read returns.
    const restarted = directory();
    const snapshot = join(restarted, "state.json");
    copyFileSync(join(config.dataDir, "state.json"), snapshot);
    const earn = () => StateStore.open(snapshot, now).state.agents[agent.id]!.earn;
    expect(earn()).toMatchObject({ enabled: false, pendingEnable: mode === "manual" ? { manual: true } :
      mode === "offer" ? { offer: { input: offer } } : { minPayCents: 75 } });
    if (quote) expect(earn().pendingEnable?.approval?.quote).toEqual(quote);
    if (mode === "landed" || mode === "failed") {
      const approval = earn().pendingEnable!.approval!;
      StateStore.open(snapshot, now).update(draft => {
        draft.agents[agent.id]!.earn.pendingListingSends = [{
          signature: "recorded", lastValidBlockHeight: "11",
          operation: { kind: "funding", text: "Funding", lamports: "1", mainBalance: String(balance), priorObservation: null,
            decision: { network: "sandbox", action: approval.action, quoteId: approval.quote.quoteId,
              effect: { minPayCents: 75 }, expiresAt: approval.quote.expiresAt } },
        }];
      });
      now = approval.quote.expiresAt + 1;
    }
    if (mode === "expired") now += 300_001;
    if (mode === "changed") getBalance.mockResolvedValue(0n);
    let retrying = mode === "transient" || mode === "off";
    const failed = vi.fn();
    if (retrying) getBalance.mockImplementation(async () => {
      if (retrying) { failed(); throw new WalletError("NETWORK", "Funding check timed out."); }
      return balance;
    });
    const recovered = await AgencWallet.open({ ...config, dataDir: restarted });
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
    else if (mode !== "off") expect(earn().lastError).toMatch(/expired|changed|did not land/i);
  } finally {
    finish(balance);
    await enable.catch(() => {});
  }
});
