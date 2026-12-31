import { expect, it, vi } from "vitest";
import {
  AccountRole, createNoopSigner, getAddressDecoder, getCompiledTransactionMessageDecoder, getTransactionDecoder,
  type Instruction, type RpcTransport, type TransactionPartialSigner,
} from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, COMPUTE_BUDGET_PROGRAM_ADDRESS, COMPLETE_TASK_DISCRIMINATOR,
  lighthouse, RELEASE_CLAIM_DISCRIMINATOR, SUBMIT_TASK_RESULT_DISCRIMINATOR,
} from "@tetsuo-ai/marketplace-sdk";
import { createRpcChain, SYSTEM_PROGRAM_ADDRESS } from "../src/chain.js";
import { quoteTransfers } from "../src/worker-jobs.js";
import type { OpenWork, WorkerContext } from "@tetsuo-ai/agenc-worker";
import { purchaseStepFee } from "../src/job-money.js";
import { feeQuote, withFeeLimit } from "../src/priority-fee.js";
import { checkingOffer, forWorkAction } from "../src/simulation-previews.js";
import { RpcLimit } from "../src/rpc-limit.js";

const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const payer = key(1), recipient = key(2), guardAccount = key(3);
const ix: Instruction = { programAddress: SYSTEM_PROGRAM_ADDRESS, accounts: [
  { address: recipient, role: AccountRole.WRITABLE }, { address: guardAccount, role: AccountRole.READONLY },
] };
const guard: Instruction = { programAddress: SYSTEM_PROGRAM_ADDRESS, accounts: [
  { address: recipient, role: AccountRole.READONLY }, { address: payer, role: AccountRole.WRITABLE_SIGNER },
] };

function fixture(history: unknown, units: number | null = 80_001, error: unknown = null, configuredFloor?: bigint, pricedError = error) {
  const calls: string[] = [];
  const pricesFor: unknown[] = [];
  const account = { owner: SYSTEM_PROGRAM_ADDRESS, lamports: 1_000_000, data: ["AA==", "base64"], executable: false };
  const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1 });
  const budgets: { limit: number; price: bigint }[] = [];
  const transport: RpcTransport = async ({ payload }) => {
    const { method, params, id } = payload as { method: string; params: unknown[]; id: string };
    calls.push(method);
    let result: unknown;
    if (method === "simulateTransaction") {
      expect(params[1]).toMatchObject({ replaceRecentBlockhash: true, sigVerify: false });
      const tx = getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"));
      expect(Object.values(tx.signatures).every(s => s === null)).toBe(true);
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (msg.version !== 0) throw new Error("Expected a v0 simulation.");
      const [limitIx, priceIx] = msg.instructions;
      expect([limitIx, priceIx].map(i => msg.staticAccounts[i!.programAddressIndex])).toEqual(
        [COMPUTE_BUDGET_PROGRAM_ADDRESS, COMPUTE_BUDGET_PROGRAM_ADDRESS]);
      expect([limitIx!.data![0], priceIx!.data![0]]).toEqual([2, 3]);
      const limit = Buffer.from(limitIx!.data!).readUInt32LE(1);
      const price = Buffer.from(priceIx!.data!).readBigUInt64LE(1);
      budgets.push({ limit, price });
      const fee = 5_000 * msg.header.numSignerAccounts + Number((BigInt(limit) * price + 999_999n) / 1_000_000n);
      const preBalances = msg.staticAccounts.map(() => 1_000_000);
      result = { context: { slot: 1 }, value: { unitsConsumed: units, err: price === 0n ? error : pricedError, fee,
        preBalances, postBalances: preBalances.map((n, i) => i === 0 ? n - fee : n) } };
    } else if (method === "getMultipleAccounts") {
      result = { context: { slot: 1 }, value: (params[0] as unknown[]).map(() => account) };
    } else if (method === "getRecentPrioritizationFees") {
      pricesFor.push(params);
      if (history instanceof Error) throw history;
      result = history;
    } else if (method === "getLatestBlockhash") {
      result = { context: { slot: 1 }, value: { blockhash: key(4), lastValidBlockHeight: 100 } };
    } else {
      throw new Error("Unexpected RPC call " + method);
    }
    return { jsonrpc: "2.0", id, result } as never;
  };
  return { calls, budgets, pricesFor, account, limit, use: (next: number | null) => { units = next; },
    chain: createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.invalid", transport, limit,
    ...(configuredFloor !== undefined && { computeUnitPrice: configuredFloor }) }) };
}

const samples = (...prices: number[]) => prices.map((prioritizationFee, slot) => ({ slot, prioritizationFee }));

it("shares only display simulations, keyed by instructions, payer, account contents and fee terms", async () => {
  const history = samples(25_000);
  const { chain, account, budgets } = fixture(history);
  const preview = (item = ix, signer = payer) => chain.previewWork!(signer, item, [guard], "open");
  const [a, b] = await Promise.all([preview(), preview()]);
  expect(a).toEqual(b);
  expect(a).not.toBe(b);
  expect(a?.fee).toBe("7401");
  await preview();
  expect(budgets).toHaveLength(2);
  await preview({ ...ix, data: Uint8Array.of(1) });
  await preview({ ...ix, accounts: [{ address: recipient, role: AccountRole.READONLY }] });
  await preview(ix, key(9));
  await chain.previewWork!(payer, ix, [], "open");
  expect(budgets).toHaveLength(10);
  account.lamports++;
  await preview();
  account.data[0] = "AQ==";
  await preview();
  history[0]!.prioritizationFee = 1_000;
  expect((await preview())?.fee).toBe("5097");
  expect((await withFeeLimit(5_000n, 5_000n, () => preview()))?.fee).toBe("5000");
  expect(budgets).toHaveLength(18);
  await chain.simulateWork!(payer, ix, [guard]);
  await chain.quoteFee!(payer, [guard, ix]);
  await expect(chain.clientFor(createNoopSigner(payer), { expectedFee: 1n }).send([guard, ix])).rejects.toThrow(/fee changed/);
  expect(budgets).toHaveLength(22);
});

it("ages a held job's display fee out in a minute and keeps an unchanged open offer", async () => {
  const { chain, budgets } = fixture([]);
  const preview = (kind: "open" | "held") => chain.previewWork!(payer, ix, [], kind);
  vi.useFakeTimers();
  try {
    for (let i = 0; i < 6; i++) {
      await preview("held");
      await preview("open");
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(budgets).toHaveLength(6);
  } finally { vi.useRealTimers(); }
});

it("reuses unchanged automatic result previews, keeping manual and signing checks fresh", async () => {
  const { chain, budgets, account } = fixture([]);
  const watch = () => chain.previewWork!(payer, ix, [guard], "watch");
  vi.useFakeTimers();
  try {
    for (let i = 0; i < 180; i++) {
      expect(await watch()).toBeTruthy();
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(budgets).toHaveLength(2);
    await watch();
    expect(budgets).toHaveLength(2);
    account.lamports++;
    await watch();
    expect(budgets).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(60_000);
    await chain.previewWork!(payer, ix, [guard], "held");
    await chain.simulateWork!(payer, ix, [guard]);
    expect(budgets).toHaveLength(8);
  } finally { vi.useRealTimers(); }
});

it.each(["release", "submit"] as const)("never supplies a preview to the selected %s, cleanup or an unknown program", async action => {
  const { chain, account, budgets } = fixture([]);
  const fresh = vi.fn(async () => null);
  const ctx = { signer: { address: payer }, simulateWork: fresh } as unknown as WorkerContext;
  const simulate = forWorkAction(ctx, action, chain.previewWork, new Map()).simulateWork!;
  const selected = action === "submit" ? SUBMIT_TASK_RESULT_DISCRIMINATOR : RELEASE_CLAIM_DISCRIMINATOR;
  const other = action === "submit" ? RELEASE_CLAIM_DISCRIMINATOR : SUBMIT_TASK_RESULT_DISCRIMINATOR;
  const item = { ...ix, programAddress: AGENC_COORDINATION_PROGRAM_ADDRESS, data: other };
  await simulate({ ...item, data: selected });
  await simulate({ ...item, data: Uint8Array.of(1) });
  await simulate({ ...ix, data: other });
  if (action === "submit") await simulate({ ...item, data: COMPLETE_TASK_DISCRIMINATOR });
  expect(fresh).toHaveBeenCalledTimes(action === "submit" ? 4 : 3);
  expect(budgets).toHaveLength(0);
  const workSizes = new Map<string, number>();
  const checked = new Set<string>();
  await feeQuote.run({ prices: new Map(), workSizes, checked }, async () => {
    await simulate(item);
    await simulate(item);
    expect(budgets).toHaveLength(2);
    account.lamports++;
    await simulate(item);
    expect(budgets).toHaveLength(4);
    expect(workSizes.size).toBe(0);
    expect(checked.size).toBe(0);
  });
});

it("keeps a release fee within the same clock window, invalidating at the boundary", async () => {
  const { chain, budgets } = fixture([]);
  const read = vi.spyOn(chain, "readRawAccounts");
  const before = lighthouse.assertClockBefore(100);
  const preview = (guard: Instruction) => chain.previewWork!(payer, ix, [guard], "held");
  await preview(before);
  await preview(before);
  expect(read.mock.calls[0]![0]).not.toContain(before.accounts![0]!.address);
  expect(budgets).toHaveLength(2);
  await preview(lighthouse.assertClockAtLeast(100));
  expect(budgets).toHaveLength(4);
});

it("defers repeated failed offer sizing only in housekeeping and checks again on changed inputs", async () => {
  const { chain, account, budgets } = fixture([], 80_001, { InstructionError: [2, "InvalidArgument"] });
  const size = () => chain.quoteFee!(payer, [ix]);
  const check = () => checkingOffer.run(true, size);
  await expect(check()).rejects.toThrow(/size this transaction/);
  await expect(check()).rejects.toThrow(/inputs to change/);
  expect(budgets).toHaveLength(1);
  await expect(size()).rejects.toThrow(/size this transaction/);
  account.lamports++;
  await expect(check()).rejects.toThrow(/size this transaction/);
  expect(budgets).toHaveLength(3);
});

it("bounds a repeated offer program failure over an hour and periodically checks for recovery", async () => {
  const offer = () => fixture([], 80_001, { InstructionError: [2, "InvalidArgument"] });
  const baseline = offer(), automatic = offer();
  vi.useFakeTimers();
  try {
    for (let minute = 0; minute < 60; minute++) {
      await expect(baseline.chain.quoteFee!(payer, [ix])).rejects.toThrow(/size this transaction/);
      await expect(checkingOffer.run(true, () => automatic.chain.quoteFee!(payer, [ix]))).rejects.toThrow(/transaction/);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(baseline.budgets).toHaveLength(60);
    expect(automatic.budgets).toHaveLength(4);
  } finally { vi.useRealTimers(); }
});

it("keeps held previews and requested quotes at the floor and never replays a successful sizing check", async () => {
  const { chain, budgets, limit } = fixture([]);
  const size = () => chain.quoteFee!(payer, [ix]);
  await checkingOffer.run(true, size);
  await checkingOffer.run(true, size);
  limit.observeReserve(new Headers({ "x-agenc-rpc-reserve-remaining": "60" }));
  await expect(checkingOffer.run(true, size)).rejects.toThrow(/send limit/);
  expect(await chain.previewWork!(payer, ix, [], "open")).toBeNull();
  expect(budgets).toHaveLength(2);
  expect((await chain.previewWork!(payer, ix, [], "held"))?.fee).toBe("5097");
  expect(budgets).toHaveLength(4);
  await size();
  expect(budgets).toHaveLength(5);
});

it.each([
  { name: "low", history: samples(0, 0, 5, 600), price: 1_000n, fee: 5_097 },
  { name: "normal", history: samples(50_000, 10_000, 25_000, 20_000), price: 25_000n, fee: 7_401 },
  { name: "spiking", history: samples(1e9, 1e9, 1e9), price: 520_822n, fee: 55_000 },
  { name: "empty", history: [], price: 1_000n, fee: 5_097 },
  { name: "missing method", history: Error("Method unavailable"), price: 1_000n, fee: 5_097 },
  { name: "missing fields", history: [null, { slot: 1 }, { slot: 2, prioritizationFee: -1 }], price: 1_000n, fee: 5_097 },
])("includes the $name fee in the work quote and its payer debit", async ({ history, price, fee }) => {
  const { chain, pricesFor, budgets } = fixture(history);
  const simulation = await chain.simulateWork!(payer, ix, [guard]);
  expect(simulation).toEqual({ fee: String(fee), changes: [{ address: payer, delta: String(-fee) }] });
  const job = { simulation, worker: payer, claimAccount: recipient, deposit: "0" } as OpenWork;
  const quote = quoteTransfers(job, "claim", 100);
  expect(quote.flows.map(row => [row.label, row.amount.lamports])).toEqual([
    ["Network fee", "5000"], ["Priority fee", String(fee - 5_000)],
  ]);
  expect(quote.charge.lamports).toBe(String(fee));
  expect(budgets).toEqual([{ limit: 1_400_000, price: 0n }, { limit: 96_002, price }]);
  expect(pricesFor).toEqual([[[payer, recipient].sort()]]);
  expect(chain.transferFeeLamports).toBe(55_000n);
});

it("caps a configured price floor during a quiet slot", async () => {
  const { chain } = fixture(samples(0), 80_001, null, 1_000_000_000n);
  expect(await chain.quoteFee!(payer, [ix])).toBe(55_000n);
});

it("uses the latest 20 slots and clamps the compute limit at the cluster maximum", async () => {
  const history = samples(...Array(40).fill(1e9), ...Array(20).fill(12_000)).reverse();
  const { chain, budgets } = fixture(history, 1_300_000);
  expect((await chain.simulateWork!(payer, ix))?.fee).toBe("21800");
  expect(budgets[1]).toEqual({ limit: 1_400_000, price: 12_000n });
});

it.each([{ units: null, err: null }, { units: 0, err: null }, { units: 1_400_001, err: null },
  { units: 80_001, err: { InsufficientFundsForRent: { account_index: 1 } } },
  { units: 80_001, err: { InstructionError: [2, "InvalidArgument"] } }])(
  "withholds a send when compute use is unavailable or execution failed (%j)", async ({ units, err }) => {
    const { chain, calls } = fixture([], units, err);
    await expect(chain.clientFor(createNoopSigner(payer)).send([guard, ix])).rejects.toThrow(/size this transaction/);
    expect(calls).toEqual(["simulateTransaction"]);
  });

it("sizes an all-balance transfer when only the zero-price probe leaves dust", async () => {
  const { chain, budgets } = fixture(samples(25_000), 80_001, { InsufficientFundsForRent: { account_index: 0 } }, undefined, null);
  expect(await chain.quoteFee!(payer, [ix])).toBe(7_401n);
  expect(budgets.map(b => b.price)).toEqual([0n, 25_000n]);
});

it("uses the priced rent check for the preview of the same packet", async () => {
  const { chain, budgets } = fixture(samples(25_000), 80_001, { InsufficientFundsForRent: { account_index: 0 } }, undefined, null);
  expect((await chain.simulateWork!(payer, ix))?.fee).toBe("7401");
  expect(budgets.map(b => b.price)).toEqual([0n, 25_000n]);
});

it("keeps the first result when the capped zero-price packet is already the final preview", async () => {
  const { chain, budgets } = fixture([], 1_300_000);
  const view = await withFeeLimit(5_000n, 5_000n, () => chain.simulateWork!(payer, ix));
  expect(view?.fee).toBe("5000");
  expect(budgets).toEqual([{ limit: 1_400_000, price: 0n }]);
});

it("reuses only the size of the exact quoted work and checks priced execution at every approval boundary", async () => {
  const { chain, budgets, use } = fixture(samples(25_000));
  const quote = { prices: new Map<string, bigint>(), workSizes: new Map<string, number>() };
  const work = (item = ix) => chain.simulateWork!(payer, item, [guard]);
  const original = await feeQuote.run(quote, work);
  expect(original?.fee).toBe("7401");
  expect(budgets).toHaveLength(2);
  // The SDK may only skip its sizing after the exact packet has passed
  // a fresh priced check in this decision.
  const send = () => chain.clientFor(createNoopSigner(payer), { expectedFee: 1n }).send([guard, ix]);
  await feeQuote.run({ ...quote, checked: new Set<string>() }, async () => {
    await expect(send()).rejects.toThrow(/fee changed/);
    expect(budgets).toHaveLength(3);
    expect(await work()).toEqual(original);
    await expect(send()).rejects.toThrow(/fee changed/);
    expect(await work()).toEqual(original);
    expect(budgets.map(b => b.price)).toEqual([0n, 25_000n, 0n, 25_000n, 25_000n]);
    await work({ ...ix, data: Uint8Array.of(9) });
    await chain.simulateWork!(payer, ix);
    await chain.simulateWork!(key(9), ix, [guard]);
    await withFeeLimit(5_000n, 5_000n, work);
    expect(budgets).toHaveLength(13);
    for (const used of [75_000, 90_000, 96_002]) {
      use(used);
      expect(await work()).toEqual(original);
    }
    use(96_003);
    expect(await work()).toBeNull();
    use(null);
    expect(await work()).toBeNull();
  });
  use(80_001);
  await work();
  expect(budgets.slice(-2).map(b => b.price)).toEqual([0n, 25_000n]);
});

it("rejects a payer still below rent with the final budget before reading the blockhash", async () => {
  const { chain, calls } = fixture([], 80_001, { InsufficientFundsForRent: { account_index: 0 } });
  await expect(chain.clientFor(createNoopSigner(payer)).send([guard, ix])).rejects.toThrow(/cannot pay/);
  expect(calls).toEqual(["simulateTransaction", "getRecentPrioritizationFees", "simulateTransaction"]);
});

it("keeps a funded job's saved single-signature fee limit through a fee spike", async () => {
  const { chain } = fixture(samples(1e9));
  const oldCosts = { networkFees: "30000", total: "30000", kept: "0", protocolFeeBps: 0, expiresAt: 0 };
  for (const [costs, expected] of [[oldCosts, 5_000n], [{ ...oldCosts, networkFees: "34000" }, 6_000n]] as const) {
    const cap = purchaseStepFee(chain, costs);
    expect(await withFeeLimit(cap, 5_000n, () => chain.quoteFee!(payer, [ix]))).toBe(expected);
  }
  expect(await chain.quoteFee!(payer, [ix])).toBe(55_000n);
});

it("quotes each required signature once and checks that total before signing", async () => {
  const { chain, calls } = fixture(samples(25_000));
  const twoSigners = { ...ix, accounts: [
    { address: payer, role: AccountRole.WRITABLE_SIGNER },
    { address: recipient, role: AccountRole.READONLY_SIGNER, signer: createNoopSigner(recipient) },
  ] };
  expect(await chain.quoteFee!(payer, [twoSigners, twoSigners])).toBe(12_401n);
  await expect(chain.clientFor(createNoopSigner(payer), { expectedFee: 7_401n }).send([twoSigners]))
    .rejects.toThrow(/fee changed/);
  expect(calls).not.toContain("getLatestBlockhash");
});

it("builds the quoted wire budget, allows a cheaper fee and refuses a higher fee before signing", async () => {
  const history = samples(25_000);
  const { chain, calls, pricesFor } = fixture(history);
  const prices = new Map<string, bigint>();
  const quote = await feeQuote.run({ prices }, () => chain.simulateWork!(payer, ix, [guard]));
  const expectedFee = BigInt(quote!.fee);
  history[0]!.prioritizationFee = 1e9;
  let bid = 25_000n;
  const inspect = vi.fn<TransactionPartialSigner["signTransactions"]>(async ([tx]) => {
    const msg = getCompiledTransactionMessageDecoder().decode(tx!.messageBytes);
    if (msg.version !== 0) throw new Error("Expected v0.");
    expect(msg.instructions).toHaveLength(4);
    expect(Buffer.from(msg.instructions[0]!.data!).readUInt32LE(1)).toBe(96_002);
    expect(Buffer.from(msg.instructions[1]!.data!).readBigUInt64LE(1)).toBe(bid);
    expect(msg.lifetimeToken).toBe(key(4));
    // Stop at the signing boundary. No private key or broadcast is needed.
    throw new Error("Wire inspected");
  });
  const signer = { address: payer, signTransactions: inspect };
  await expect(feeQuote.run({ prices, expectedFee }, () => chain.clientFor(signer).send([guard, ix])))
    .rejects.toThrow("Wire inspected");
  expect(pricesFor).toHaveLength(1);
  expect(calls.slice(-2)).toEqual(["simulateTransaction", "getLatestBlockhash"]);
  await expect(chain.clientFor(signer, { expectedFee }).send([guard, ix])).rejects.toThrow(/network fee changed/);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(calls.filter(method => method === "getLatestBlockhash")).toHaveLength(1);
  bid = 20_000n;
  history[0]!.prioritizationFee = Number(bid);
  await expect(chain.clientFor(signer, { expectedFee }).send([guard, ix])).rejects.toThrow("Wire inspected");
  expect(inspect).toHaveBeenCalledTimes(2);
});
