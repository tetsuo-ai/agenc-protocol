// What opening Market costs the chain (0.1.29 mktvis): callers asking together share one balances read, and a
// fresh overview does not read a registration again that was read a moment ago.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, getAddressDecoder, getAddressEncoder, type Address } from "@solana/kit";
import * as market from "../src/market.js";
import { createRpcChain, pollRead, SYSTEM_PROGRAM_ADDRESS, type Chain, type RawAccount } from "../src/chain.js";
import * as earn from "../src/earn.js";
import { WalletError } from "../src/errors.js";
import { RpcBusyError, RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { PollPolicy } from "../src/poll-policy.js";
import { fixedPrice } from "../src/pricing.js";
import type { MarketServices } from "../src/services.js";
import { ata, SPL, USDC } from "../src/token.js";
import { KeyVault } from "../src/vault.js";
import { AgencWallet, type WalletConfig } from "../src/wallet.js";

const { EarnHost } = earn;
const address = "7Z9CYgQ4ytmGHW9a8qr998CiS6DJn7wdeWcCNQFBAGid";
const wallets: AgencWallet[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const wallet of wallets.splice(0)) await wallet.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function open(readRawAccounts?: Chain["readRawAccounts"], agents = ["A", "B"], prices = fixedPrice(100)) {
  let now = 1_800_000_000_000;
  const polls = new PollPolicy(() => now);
  const dir = mkdtempSync(join(tmpdir(), "market-open-"));
  dirs.push(dir);
  let release: (() => void) | null = null;
  let slow = false;
  const getBalances = vi.fn(async (list: unknown[]) => {
    if (slow) await new Promise<void>(resolve => { release = resolve; });
    return list.map(() => 1_000_000_000n);
  });
  const rent = vi.fn(async () => 1000n);
  const chain = {
    clientFor: () => ({}), network: "sandbox", transferFeeLamports: 5000n,
    getMinimumBalanceForRentExemption: rent, getBalances,
    getBalance: async () => 1_000_000_000n, readAccount: async () => null, readAccountInfo: async () => null, readRawAccount: async () => null,
    clusterTime: async () => Math.floor(now / 1000),
  } as unknown as Chain;
  let next = 0;
  vi.spyOn(KeyVault, "open").mockReturnValue({
    has: () => true, address: () => address, create: async () => getAddressDecoder().decode(new Uint8Array(32).fill(++next)),
    signer: async () => ({ address }), ids: () => [],
  } as unknown as KeyVault);
  vi.spyOn(market, "readProtocolConfig").mockResolvedValue({ protocolFeeBps: 100 } as Awaited<ReturnType<typeof market.readProtocolConfig>>);
  const registration = vi.spyOn(EarnHost.prototype, "registration").mockResolvedValue({
    address, account: { stake: 0n, activeTasks: 0, disputesAsDefendant: 0, activeDisputeVotes: 0, status: 1, reserved: new Uint8Array(4) },
  } as never);
  const log = vi.fn<(line: string) => void>();
  const config: WalletConfig = {
    chain, polls, log, dataDir: dir, now: () => now, unlockSecret: Buffer.alloc(32),
    prices, services: { resultUploader: () => null } as unknown as MarketServices,
  };
  const wallet = await AgencWallet.open(config);
  wallets.push(wallet);
  for (const name of agents) await wallet.createAgent(name);
  // Start the token fixture after the fresh reads from creating the agents.
  if (readRawAccounts) chain.readRawAccounts = readRawAccounts;
  return { wallet, polls, log, getBalances, rent, registration, advance: (ms: number) => { now += ms; }, hold: () => { slow = true; }, free: () => { slow = false; release?.(); } };
}

it("reads display costs alongside the first balances, and neither on a local check", async () => {
  const { wallet, getBalances, rent, hold, free } = await open(undefined, []);
  await wallet.overview({ localOnly: true });
  expect(getBalances).not.toHaveBeenCalled();
  expect(rent).not.toHaveBeenCalled();
  hold();
  const first = wallet.overview();
  try {
    await vi.waitFor(() => expect(getBalances).toHaveBeenCalled());
    expect(rent).toHaveBeenCalled();
  } finally {
    free();
    await first;
  }
});

async function panel() {
  const accounts = new Map<Address, RawAccount>();
  const batch = vi.fn<Chain["readRawAccounts"]>(async keys => keys.map(key => accounts.get(key) ?? null));
  const fixture = await open(batch);
  const { wallet, getBalances } = fixture;
  const [worker] = (await wallet.overview()).agents;
  wallet.setPolls({ visible: true, looking: true });
  getBalances.mockClear();
  const main = wallet.mainAddress;
  const agent = worker!.address as Address;
  const setSol = (lamports: bigint) => accounts.set(main, { lamports, data: Buffer.alloc(0), owner: SYSTEM_PROGRAM_ADDRESS });
  async function setUsdc(owner: Address, units: bigint, state = 1) {
    const data = Buffer.alloc(165);
    data.set(getAddressEncoder().encode(USDC));
    data.set(getAddressEncoder().encode(owner), 32);
    data.writeBigUInt64LE(units, 64);
    data[108] = state;
    accounts.set(await ata(owner), { lamports: 1n, data, owner: SPL });
  }
  setSol(100n);
  await setUsdc(main, 29_358_594n);
  return { ...fixture, accounts, batch, main, agent, setSol, setUsdc };
}

it.each([429, 503, "held"] as const)("distinguishes a busy balance read (%s) from an outage", async status => {
  const { wallet, batch, setSol } = await panel();
  await wallet.overview();
  const cause = status === "held" ? new RpcBusyError(1_800_000_120_000) :
    new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: status, headers: new Headers(), message: "Busy" });
  batch.mockRejectedValueOnce(new WalletError("NETWORK", "Unavailable", { cause }));
  const failed = await wallet.overview({ fresh: true });
  expect(failed).toMatchObject({ offline: true, rpcBusy: true, usdcEnabled: false,
    main: { balance: { lamports: "100" }, usdcBalance: null } });
  expect((await wallet.overview()).rpcBusy).toBe(true);
  for (const error of [new Error("fetch failed"), new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
    { statusCode: 500, headers: new Headers(), message: "Unavailable" })]) {
    batch.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    const down = await wallet.overview({ fresh: true });
    expect(down.offline).toBe(true);
    expect(down.rpcBusy).toBeUndefined();
  }
  setSol(77n);
  const online = await wallet.overview({ fresh: true });
  expect(online.rpcBusy).toBeUndefined();
  expect(online.offline).toBe(false);
  expect(online.main.balance.lamports).toBe("77");
});

it.each([true, false])("waits once for a short pause on a fresh panel read (recovers: %s)", async recovers => {
  const { wallet, getBalances, advance } = await open();
  getBalances.mockClear();
  const denied = new WalletError("NETWORK", "Unavailable", { cause: new RpcBusyError(1_800_000_015_000) });
  getBalances.mockRejectedValueOnce(denied);
  if (!recovers) getBalances.mockRejectedValueOnce(new RpcBusyError(1_800_000_030_000));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const ready = vi.fn();
    const read = wallet.overview({ fresh: true }).then(view => { ready(); return view; });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(getBalances).toHaveBeenCalledTimes(1);
    expect(ready).not.toHaveBeenCalled();
    advance(15_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(getBalances).toHaveBeenCalledTimes(2);
    const view = await read;
    expect(view.offline).toBe(!recovers);
    expect(view.rpcBusy).toBe(recovers ? undefined : true);
  } finally { vi.useRealTimers(); }
});

it("leaves a passive balance check behind the pause and reads again on the next timer", async () => {
  const { wallet, getBalances, advance } = await open();
  advance(121_000);
  getBalances.mockClear().mockRejectedValueOnce(new RpcBusyError(1_800_000_136_000));
  expect(await wallet.overview()).toMatchObject({ offline: true, rpcBusy: true });
  expect(getBalances).toHaveBeenCalledTimes(1);
  advance(15_000);
  getBalances.mockResolvedValueOnce([75n, 0n, 0n]);
  expect(await wallet.overview()).toMatchObject({ offline: false, main: { balance: { lamports: "75" } } });
});

it("waits for the limiter on the visible page while a poll stays unsent", async () => {
  const { wallet, getBalances, advance } = await open();
  wallet.setPolls({ visible: true, looking: true });
  let now = 1_800_000_000_000;
  const limit = new RpcLimit({ ...rpcLimitFor("rpc.invalid"), now: () => now });
  const rpc = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", limit,
    transport: async ({ payload }) => {
      if (limit.counts.sent === 1) throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
        { statusCode: 429, headers: new Headers(), message: "Too many calls" });
      return { jsonrpc: "2.0", id: (payload as { id: string }).id, result: {
        context: { slot: 1 }, value: [null, null, null],
      } } as never;
    },
  });
  getBalances.mockImplementation(keys => rpc.getBalances(keys as Address[]));
  expect(await wallet.overview({ fresh: true })).toMatchObject({ offline: true, rpcBusy: true });
  // The short cache has expired. Eleven seconds of the pause remain.
  now += 4_000;
  advance(4_000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const read = wallet.overview();
    await vi.advanceTimersByTimeAsync(10_999);
    await expect(pollRead(() => rpc.getBalances([address as Address]))).rejects.toMatchObject({ code: "NETWORK" });
    expect(limit.counts.sent).toBe(1);
    now += 11_000;
    advance(11_000);
    await vi.advanceTimersByTimeAsync(1);
    const fresh = await read;
    expect(fresh.offline).toBe(false);
    expect(fresh.rpcBusy).toBeUndefined();
    expect(fresh.main.balance.lamports).toBe("0");
    expect(limit.counts.sent).toBe(2);
  } finally { vi.useRealTimers(); }
});

it("reads USDC on a visible Market open before the delayed looking flag arrives", async () => {
  const { wallet, polls, main, setUsdc, batch, getBalances } = await panel();
  wallet.setPolls({ visible: true, looking: false });
  await setUsdc(main, 24_132_672n);
  polls.noteRefusal(3_600_000);
  expect((await wallet.overview()).main.usdcBalance).toBeNull();
  expect(batch).not.toHaveBeenCalled();
  const opened = await wallet.overview({ fresh: true });
  expect(opened.main.usdcBalance?.units).toBe("24132672");
  wallet.setPolls({ looking: true });
  expect((await wallet.overview()).main.usdcBalance?.units).toBe("24132672");
  expect(batch).toHaveBeenCalledTimes(1);
  expect(getBalances).not.toHaveBeenCalled();
});

it("reads SOL and USDC once when a fresh overview arrives before window presence", async () => {
  const { wallet, main, batch, getBalances } = await panel();
  wallet.setPolls({ visible: false, looking: false });
  const opened = await wallet.overview({ fresh: true });
  expect(opened.main.balance.lamports).toBe("100");
  expect(opened.main.usdcBalance?.units).toBe("29358594");
  wallet.setPolls({ visible: true, looking: true });
  expect((await wallet.overview()).main.usdcBalance?.units).toBe("29358594");
  expect(batch).toHaveBeenCalledTimes(1);
  expect(batch.mock.calls[0]![0]).toEqual(expect.arrayContaining([main, await ata(main)]));
  expect(getBalances).not.toHaveBeenCalled();
});

it("keeps a held timer quiet and refreshes SOL and both USDC balances in one permitted read", async () => {
  const { wallet, polls, advance, batch, getBalances, main, agent, setSol, setUsdc } = await panel();
  const before = await wallet.overview();
  expect(before.main.usdcBalance?.units).toBe("29358594");
  expect(before.agents[0]!.usdcBalance?.units).toBe("0"); // Confirmed absent ATA.
  polls.noteRefusal(3_600_000);
  advance(180_000);
  setSol(90n);
  await setUsdc(main, 4_358_594n);
  await setUsdc(agent, 28_410_791n);
  const quiet = await wallet.overview();
  expect(quiet.main.balance.lamports).toBe("100");
  expect(quiet.main.usdcBalance).toBeNull();
  expect(quiet.agents[0]!.usdcBalance).toBeNull();
  expect(batch).toHaveBeenCalledTimes(1);
  const fresh = await wallet.overview({ fresh: true });
  expect(fresh.main.balance.lamports).toBe("90");
  expect(fresh.main.usdcBalance?.units).toBe("4358594");
  expect(fresh.agents[0]!.usdcBalance?.units).toBe("28410791");
  expect(batch).toHaveBeenCalledTimes(2);
  expect(batch.mock.calls[1]![0]).toEqual(expect.arrayContaining([main, agent, await ata(main), await ata(agent)]));
  expect(getBalances).not.toHaveBeenCalled();
  expect(polls.held()).toBe(true);
});

it("shows zero for prefunded main and agent USDC addresses in the same online snapshot", async () => {
  const { wallet, main, agent, accounts, batch, getBalances } = await panel();
  for (const owner of [main, agent]) {
    accounts.set(await ata(owner), { owner: SYSTEM_PROGRAM_ADDRESS, lamports: 890_000n, data: Buffer.alloc(0), executable: false });
  }
  const view = await wallet.overview({ fresh: true });
  expect(view.offline).toBe(false);
  expect(view.main.balance.lamports).toBe("100");
  expect(view.main.usdcBalance?.units).toBe("0");
  expect(view.agents[0]!.usdcBalance?.units).toBe("0");
  expect(batch).toHaveBeenCalledTimes(1);
  expect(getBalances).not.toHaveBeenCalled();
});

it("shows frozen USDC alongside SOL and other ATAs, including on a hidden refresh after an outage", async () => {
  const { wallet, polls, batch, getBalances, main, agent, setSol, setUsdc } = await panel();
  await wallet.overview();
  polls.noteRefusal(1_000);
  setSol(80n);
  await setUsdc(main, 10n, 2);
  await setUsdc(agent, 4_660_791n);
  const view = await wallet.overview({ fresh: true });
  expect(view.offline).toBe(false);
  expect(view.main.balance.lamports).toBe("80");
  expect(view.main.usdcBalance?.units).toBe("10");
  expect(view.agents[0]!.usdcBalance?.units).toBe("4660791");
  batch.mockRejectedValueOnce(new Error("offline"));
  const offline = await wallet.overview({ fresh: true });
  expect(offline.offline).toBe(true);
  expect(offline.main.balance.lamports).toBe("80");
  expect(offline.agents[0]!.usdcBalance).toBeNull();
  expect(getBalances).not.toHaveBeenCalled();
  wallet.setPolls({ visible: false });
  const hidden = await wallet.overview({ fresh: true });
  expect(hidden.offline).toBe(false);
  expect(hidden.main.balance.lamports).toBe("80");
  expect(hidden.main.usdcBalance?.units).toBe("10");
  expect(hidden.agents[0]!.usdcBalance?.units).toBe("4660791");
  expect(getBalances).not.toHaveBeenCalled();
  expect(batch).toHaveBeenCalledTimes(4);
});

it("keeps the SOL rows when a token slot is unreadable, without retrying", async () => {
  const { wallet, batch, setSol, getBalances } = await panel();
  await wallet.overview();
  setSol(75n);
  const read = batch.getMockImplementation()!;
  batch.mockImplementationOnce(async keys => {
    const rows = await read(keys);
    delete rows[3]; // The first ATA is missing from this reply, not a confirmed null.
    return rows;
  });
  const view = await wallet.overview({ fresh: true });
  expect(view.main.usdcBalance).toBeNull();
  expect(view.main.balance.lamports).toBe("75");
  expect(view.offline).toBe(false);
  expect(batch).toHaveBeenCalledTimes(2);
  expect(getBalances).not.toHaveBeenCalled();
});

it("does not reuse a zero during the ten-minute empty panel cooldown", async () => {
  const { wallet, main, setUsdc, advance, getBalances, batch } = await panel();
  await setUsdc(main, 0n);
  expect((await wallet.overview()).main.usdcBalance?.units).toBe("0");
  await setUsdc(main, 4_660_791n);
  advance(120_000);
  expect((await wallet.overview()).main.usdcBalance).toBeNull();
  expect(getBalances).toHaveBeenCalledTimes(1);
  expect(batch).toHaveBeenCalledTimes(1);
  advance(480_000);
  expect((await wallet.overview()).main.usdcBalance?.units).toBe("4660791");
  expect(batch).toHaveBeenCalledTimes(2);
});

async function panelWithNotices() {
  const host = vi.spyOn(earn, "EarnHost").mockImplementation(function (options) {
    return new EarnHost(options);
  });
  const fixture = await panel();
  return { ...fixture, notify: host.mock.calls[0]![0].notify };
}

it("keeps a hidden fresh read when payout arrives before the batch leaves", async () => {
  const { wallet, batch, agent, setUsdc, notify, getBalances } = await panelWithNotices();
  await setUsdc(agent, 1_000_000n);
  const worker = (await wallet.overview()).agents[0]!;
  expect(worker.usdcBalance?.units).toBe("1000000");
  wallet.setPolls({ visible: false, looking: false });
  await setUsdc(agent, 1_950_001n);
  batch.mockClear();
  const reading = wallet.overview({ fresh: true });
  // The token addresses are being derived. The pending RPC will see the payout.
  expect(batch).not.toHaveBeenCalled();
  notify(worker.id, { type: "paid", task: "job", mint: USDC, earnedLamports: 950_001n, signature: null });
  const paid = (await reading).agents[0]!;
  expect(paid.usdcBalance?.units).toBe("1950001");
  expect(paid.usdcEarned?.units).toBe("950001");
  expect(batch).toHaveBeenCalledTimes(1);
  expect(getBalances).not.toHaveBeenCalled();
});

it("keeps a fresh USDC read when a hidden SOL read follows a payout", async () => {
  const { wallet, batch, agent, setUsdc, notify, getBalances } = await panelWithNotices();
  await setUsdc(agent, 1_000_000n);
  const worker = (await wallet.overview()).agents[0]!;
  wallet.setPolls({ visible: false, looking: false });
  const read = batch.getMockImplementation()!;
  batch.mockImplementationOnce(async keys => {
    const stale = await read(keys);
    await setUsdc(agent, 1_950_001n);
    notify(worker.id, { type: "paid", task: "job", mint: USDC, earnedLamports: 950_001n, signature: null });
    await wallet.overview();
    return stale;
  });
  const paid = (await wallet.overview({ fresh: true })).agents[0]!;
  expect(getBalances).toHaveBeenCalledTimes(1);
  expect(paid.usdcBalance?.units).toBe("1950001");
  expect(batch).toHaveBeenCalledTimes(3);
});

it("reads again when a payout overtakes the batch, so the panel never lacks USDC", async () => {
  const { wallet, batch, agent, setUsdc, notify } = await panelWithNotices();
  await setUsdc(agent, 1_000_000n);
  const worker = (await wallet.overview()).agents[0]!;
  const read = batch.getMockImplementation()!;
  batch.mockImplementationOnce(async keys => {
    const stale = await read(keys);
    await setUsdc(agent, 1_950_001n);
    notify(worker.id, { type: "paid", task: "job", mint: USDC, earnedLamports: 950_001n, signature: null });
    return stale;
  });
  // The overtaken batch is never shown and never kept. The second one is the read the next look would have made.
  expect((await wallet.overview({ fresh: true })).agents[0]!.usdcBalance?.units).toBe("1950001");
  expect((await wallet.overview()).agents[0]!.usdcBalance?.units).toBe("1950001");
  expect(batch).toHaveBeenCalledTimes(3);
});

it.each([
  ["a visible look", {}, 3, "1950001"],
  ["a fresh look", { fresh: true }, 3, "1950001"],
  ["a look behind a pause", { fresh: true }, 1, null],
] as const)("ends after two more reads when changes keep coming (%s)", async (name, options, most, units) => {
  const { wallet, polls, batch, agent, advance, setUsdc, notify } = await panelWithNotices();
  await setUsdc(agent, 1_950_001n);
  const worker = (await wallet.overview()).agents[0]!;
  advance(180_000);
  batch.mockClear();
  const read = batch.getMockImplementation()!;
  let paid = 0;
  const change = () => notify(worker.id, { type: "paid", task: `job ${paid++}`, mint: USDC, earnedLamports: 1n, signature: null });
  let changes = most - 1;
  batch.mockImplementation(async keys => {
    const rows = await read(keys);
    if (name === "a look behind a pause") polls.noteRefusal(3_600_000);
    if (name === "a look behind a pause" || changes-- > 0) change();
    return rows;
  });
  expect((await wallet.overview(options)).agents[0]!.usdcBalance?.units ?? null).toBe(units);
  expect(batch).toHaveBeenCalledTimes(most);
  if (units === null) return;
  // Without an end to the changes it still answers.
  advance(180_000);
  changes = Infinity;
  expect((await wallet.overview(options)).agents[0]!.usdcBalance).toBeNull();
  expect(batch).toHaveBeenCalledTimes(most + 3);
});

it("shares the panel retry bound between a short pause and payouts during the next two reads", async () => {
  const { wallet, batch, notify } = await panelWithNotices();
  const worker = (await wallet.overview()).agents[0]!;
  const read = batch.getMockImplementation()!;
  batch.mockClear().mockRejectedValueOnce(new RpcBusyError(1_800_000_000_005));
  batch.mockImplementation(async keys => {
    const rows = await read(keys);
    notify(worker.id, { type: "paid", task: "job " + batch.mock.calls.length, mint: USDC, earnedLamports: 1n, signature: null });
    return rows;
  });
  expect((await wallet.overview({ fresh: true })).main.usdcBalance).toBeNull();
  expect(batch).toHaveBeenCalledTimes(3);
});

it("does not start a payout reread during another call's short refusal pause", async () => {
  const { wallet, batch, polls, notify } = await panelWithNotices();
  const worker = (await wallet.overview()).agents[0]!;
  const read = batch.getMockImplementation()!;
  batch.mockClear().mockImplementationOnce(async keys => {
    const rows = await read(keys);
    polls.noteRefusal(15_000);
    notify(worker.id, { type: "paid", task: "job", mint: USDC, earnedLamports: 1n, signature: null });
    return rows;
  });
  await wallet.overview({ fresh: true });
  expect(batch).toHaveBeenCalledTimes(1);
});

it("logs once and shows offline balances when a read fails after a payout invalidates it", async () => {
  const { wallet, batch, notify, log } = await panelWithNotices();
  const before = await wallet.overview();
  expect(before.main.usdcBalance?.units).toBe("29358594");
  batch.mockImplementationOnce(async () => {
    notify(before.agents[0]!.id, { type: "paid", task: "job", mint: USDC, earnedLamports: 1n, signature: null });
    throw new Error("offline");
  }).mockRejectedValueOnce(new Error("offline"));
  const failed = await wallet.overview({ fresh: true });
  expect(failed.offline).toBe(true);
  expect(failed.main.balance.lamports).toBe("100");
  expect(failed.main.usdcBalance).toBeNull();
  expect(log.mock.calls).toEqual([["balances unavailable: Error: offline"]]);
});

it("invalidates the cached USDC deposit on claim and submit without waiting for the next poll", async () => {
  const { wallet, batch, agent, setUsdc, polls, notify } = await panelWithNotices();
  await setUsdc(agent, 4_660_791n);
  const worker = (await wallet.overview()).agents[0]!;
  expect(worker.usdcBalance?.units).toBe("4660791");
  const jobs = vi.spyOn(EarnHost.prototype, "jobs");
  for (const [state, amount] of [["working", 2_160_791n], ["delivered", 4_660_791n]] as const) {
    await setUsdc(agent, amount);
    jobs.mockReturnValue([{
      task: "job", mint: USDC, state, rewardLamports: 25_000_000n, earnedLamports: null,
      at: 0, createdAt: 0, resultHashHex: null, resultUri: null, request: "", acceptance: [],
      settlementSignature: null, title: null, listing: null, failure: null,
    }]);
    notify(worker.id, { type: "job-changed", task: "job" });
    expect((await wallet.overview()).agents[0]!.usdcBalance?.units).toBe(String(amount));
  }
  expect(batch).toHaveBeenCalledTimes(3);
  polls.noteRefusal(3_600_000);
  notify(worker.id, { type: "job-changed", task: "job" });
  expect((await wallet.overview()).agents[0]!.usdcBalance).toBeNull();
  expect(batch).toHaveBeenCalledTimes(3);
});

it("keeps each overview's SOL and USDC together across overlapping reads", async () => {
  const { wallet, advance, registration, main, setSol, setUsdc } = await panel();
  advance(60_000);
  let release!: () => void;
  registration.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return null;
  });
  const earlier = wallet.overview({ fresh: true });
  await vi.waitFor(() => expect(release).toBeDefined());
  try {
    setSol(90n);
    await setUsdc(main, 4_358_594n);
    const later = await wallet.overview({ fresh: true });
    expect(later.main.balance.lamports).toBe("90");
    expect(later.main.usdcBalance?.units).toBe("4358594");
  } finally { release(); }
  const first = await earlier;
  expect(first.main.balance.lamports).toBe("100");
  expect(first.main.usdcBalance?.units).toBe("29358594");
});

it("never splits a SOL read to fit optional token accounts", async () => {
  const { wallet, batch, getBalances } = await panel();
  await wallet.overview();
  wallet.setPolls({ visible: false });
  for (let i = 0; i < 48; i++) await wallet.createAgent();
  wallet.setPolls({ visible: true });
  batch.mockClear();
  getBalances.mockClear();
  const view = await wallet.overview({ fresh: true });
  expect(view.main.usdcBalance).toBeNull();
  expect(view.agents).toHaveLength(50);
  expect(view.agents.every(a => a.balanceKnown)).toBe(true);
  expect(batch).not.toHaveBeenCalled();
  expect(getBalances).toHaveBeenCalledTimes(1);
});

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

it.each(["recovered", "down"])("tries one lost balance read quietly on the panel (%s)", async state => {
  const { wallet, advance, getBalances, log } = await open(undefined, []);
  wallet.setPolls({ looking: true });
  await wallet.overview({ fresh: true });
  advance(300_000);
  getBalances.mockClear();
  getBalances.mockRejectedValueOnce(new Error("lost"));
  if (state === "down") getBalances.mockRejectedValueOnce(new Error("offline"));
  vi.useFakeTimers();
  try {
    const received = vi.fn();
    void wallet.overview().then(received);
    await vi.advanceTimersByTimeAsync(1);
    expect(received).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ offline: state === "down" }));
    expect(log).toHaveBeenCalledTimes(state === "down" ? 1 : 0);
    expect(getBalances).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("waits for a slow answer and never repeats a read that failed slowly", async () => {
  const { wallet, advance, getBalances, log } = await open(undefined, []);
  wallet.setPolls({ looking: true });
  await wallet.overview({ fresh: true });
  vi.useFakeTimers();
  try {
    for (const lost of [false, true]) {
      advance(300_000);
      getBalances.mockClear();
      getBalances.mockImplementationOnce(() => new Promise((resolve, reject) => {
        setTimeout(() => lost ? reject(new Error("offline")) : resolve([777n]), 8_000);
      }));
      const received = vi.fn();
      void wallet.overview().then(received);
      await vi.advanceTimersByTimeAsync(7_999);
      expect(received).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(400);
      expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ offline: lost }));
      expect(received.mock.lastCall![0].main.balance.lamports).toBe("777");
      expect(getBalances).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledTimes(lost ? 1 : 0);
    }
  } finally { vi.useRealTimers(); }
});

it.each(["SOL", "USDC"])("notices the first %s on the next visible panel interval", async currency => {
  const { wallet, main, setSol, setUsdc, advance, batch, getBalances } = await panel();
  setSol(0n);
  await setUsdc(main, 0n);
  expect((await wallet.overview({ fresh: true })).main.balance.lamports).toBe("0");
  if (currency === "SOL") setSol(2_000_000n);
  else await setUsdc(main, 1_000_000n);
  advance(19_999);
  await wallet.overview();
  expect(batch).toHaveBeenCalledTimes(1);
  advance(1);
  const updated = (await wallet.overview()).main;
  expect(currency === "SOL" ? updated.balance.lamports : updated.usdcBalance?.units).toBe(currency === "SOL" ? "2000000" : "1000000");
  advance(20_000);
  await wallet.overview();
  expect(batch).toHaveBeenCalledTimes(2);
  expect(getBalances).not.toHaveBeenCalled();
});

it("waits ten seconds after a panel price failure and five minutes after success", async () => {
  let rate: number | null = null;
  const solUsd = vi.fn(async () => rate);
  const { wallet, advance } = await open(undefined, [], { solUsd });
  expect((await wallet.overview()).solUsd).toBeNull();
  const calls = solUsd.mock.calls.length;
  rate = 99;
  advance(9_999);
  expect((await wallet.overview()).solUsd).toBeNull();
  expect(solUsd).toHaveBeenCalledTimes(calls);
  advance(1);
  expect((await wallet.overview()).solUsd).toBe(99);
  advance(299_999);
  expect((await wallet.overview()).solUsd).toBe(99);
  expect(solUsd).toHaveBeenCalledTimes(calls + 1);
});
