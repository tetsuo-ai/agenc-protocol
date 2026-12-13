// What opening Market costs the chain (0.1.29 mktvis): callers asking together share one balances read, and a
// fresh overview does not read a registration again that was read a moment ago.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as market from "../src/market.js";
import type { Chain } from "../src/chain.js";
import { EarnHost } from "../src/earn.js";
import { fixedPrice } from "../src/pricing.js";
import type { MarketServices } from "../src/services.js";
import { KeyVault } from "../src/vault.js";
import { AgencWallet, type WalletConfig } from "../src/wallet.js";

const address = "7Z9CYgQ4ytmGHW9a8qr998CiS6DJn7wdeWcCNQFBAGid";
const wallets: AgencWallet[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const wallet of wallets.splice(0)) await wallet.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function open() {
  let now = 1_800_000_000_000;
  const dir = mkdtempSync(join(tmpdir(), "market-open-"));
  dirs.push(dir);
  let release: (() => void) | null = null;
  let slow = false;
  const getBalances = vi.fn(async (list: unknown[]) => {
    if (slow) await new Promise<void>(resolve => { release = resolve; });
    return list.map(() => 1_000_000_000n);
  });
  const chain = {
    clientFor: () => ({}), network: "sandbox", transferFeeLamports: 5000n,
    getMinimumBalanceForRentExemption: async () => 1000n, getBalances,
    getBalance: async () => 1_000_000_000n, readAccount: async () => null, readAccountInfo: async () => null,
    clusterTime: async () => Math.floor(now / 1000),
  } as unknown as Chain;
  vi.spyOn(KeyVault, "open").mockReturnValue({
    has: () => true, address: () => address, create: async () => address,
    signer: async () => ({ address }), ids: () => [],
  } as unknown as KeyVault);
  vi.spyOn(market, "readProtocolConfig").mockResolvedValue({ protocolFeeBps: 100 } as Awaited<ReturnType<typeof market.readProtocolConfig>>);
  const registration = vi.spyOn(EarnHost.prototype, "registration").mockResolvedValue({
    address, account: { stake: 0n, activeTasks: 0, disputesAsDefendant: 0, activeDisputeVotes: 0, status: 1, reserved: new Uint8Array(4) },
  } as never);
  const config: WalletConfig = {
    chain, dataDir: dir, now: () => now, unlockSecret: Buffer.alloc(32),
    prices: fixedPrice(100), services: { resultUploader: () => null } as unknown as MarketServices,
  };
  const wallet = await AgencWallet.open(config);
  wallets.push(wallet);
  await wallet.createAgent("A");
  await wallet.createAgent("B");
  return { wallet, getBalances, registration, advance: (ms: number) => { now += ms; }, hold: () => { slow = true; }, free: () => { slow = false; release?.(); } };
}

it("two overviews asked together read the balances once", async () => {
  const { wallet, getBalances, advance, hold, free } = await open();
  advance(120_000);
  getBalances.mockClear();
  hold();
  const both = Promise.all([wallet.overview(), wallet.overview()]);
  await vi.waitFor(() => expect(getBalances).toHaveBeenCalled());
  free();
  await both;
  expect(getBalances).toHaveBeenCalledTimes(1);
});

it("a fresh overview keeps a registration read less than 30 s ago and reads it again after", async () => {
  const { wallet, registration, advance } = await open();
  await wallet.overview({ fresh: true });
  const first = registration.mock.calls.length;
  advance(10_000);
  await wallet.overview({ fresh: true });
  expect(registration.mock.calls.length).toBe(first);
  advance(25_000);
  await wallet.overview({ fresh: true });
  // Both agents read again.
  expect(registration.mock.calls.length).toBe(first + 2);
});
