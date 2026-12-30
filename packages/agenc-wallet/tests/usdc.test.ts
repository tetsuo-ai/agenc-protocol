import { describe, it, expect, expectTypeOf } from "vitest";
import { address, getAddressEncoder, type Address } from "@solana/kit";
import { formatMoney, parseUsdc, USDC_MINT } from "../src/client/format.js";
import type { TokenInput } from "../src/client/index.js";
import { money, approvalView } from "../src/views.js";
import { jobIdentity } from "../src/job-terms.js";
import { ASSOCIATED, ata, checkedBatch, readToken, requireUsdc, SPL, tokenInput, usdcText } from "../src/token.js";
import { sellerProceeds } from "../src/seller-terms.js";
import { buildJobQuote, checkPriceLimit } from "../src/job-quote.js";
import { fractionalQuoteUsd } from "../src/job-money.js";
import { solText } from "../src/market.js";
import type { JobRecord } from "../src/store.js";

it("keeps all significant digits in SOL and sub-cent quotes", () => {
  expect(solText(0n)).toBe("0 SOL");
  expect(solText(10_000_000_000n)).toBe("10 SOL");
  expect(solText(1_000_000_010n)).toBe("1.00000001 SOL");
  expect(solText(18446744073709551615n)).toBe("18446744073.709551615 SOL");
  expect(fractionalQuoteUsd(1_000_000n, 100)).toBeUndefined();
  expect(fractionalQuoteUsd(1_000_000_010n, 100.25)).toBe("100.2500010025");
});

describe("USDC", () => {
  it.each([undefined, USDC_MINT])("limits operator forfeiture to native jobs (%s)", mint => {
    const price = 1_000_000n;
    const proceeds = sellerProceeds(price, 100, 500, null, mint);
    expect(proceeds.sellerNet?.lamports).toBe("940000");
    expect(proceeds.sellerNetIfForfeited?.lamports).toBe(mint ? undefined : "950000");
    const { job } = buildJobQuote(
      { id: "j", mint, priceLamports: String(price), kind: "hire", terms: {} } as JobRecord,
      { approvalId: "a", payer: "main", service: { listingVersion: "1", operator: "op", operatorFeeBps: 100 } as never,
        protocolFeeBps: 500, rate: 100, now: 0, expiresAt: 1,
        deposits: { total: 99999999n, kept: 5n, networkFees: 10n, cancellationRent: 0n } });
    expect(job.terms!.hire!.minimumSellerNetIfOperatorCannotReceive.lamports).toBe(mint ? "940000" : "950000");
  });
  it("round trips six places and the full u64 range without a SOL rate", () => {
    expectTypeOf(parseUsdc).returns.toEqualTypeOf<TokenInput | null>();
    for (const [text, units] of [
      ["0.000001", "1"],
      ["1", "1000000"],
      ["18446744073709.551615", "18446744073709551615"],
    ] as const) {
      expect(parseUsdc(text)).toEqual({ mint: USDC_MINT, decimals: 6, units });
      expect(formatMoney(money(units, 137, USDC_MINT))).toBe((text === "1" ? "1.00" : text) + " USDC");
    }
  });
  it("refuses ambiguous, noncanonical and overflowing inputs", () => {
    for (const text of ["0", "1.0000001", "18446744073709.551616", "1e3", "-1", "0x101", "1.2.3"])
      expect(parseUsdc(text)).toBeNull();
    for (const extra of [
      { decimals: 9 },
      { mint: "bad" },
      { units: "01" },
      { lamports: "1" },
      { usdCents: 1 },
      { units: 1000000 },
    ])
      expect(() => tokenInput({ ...parseUsdc("1")!, ...extra })).toThrow();
    expect(jobIdentity({ request: "a", reward: parseUsdc("1")! }, true)).not.toBe(
      jobIdentity({ request: "a", reward: { lamports: "1000000" } }, true),
    );
  });
  it("writes an amount the same way everywhere: two to six decimals, never rounded", () => {
    for (const [units, text] of [
      [1_000_000n, "1.00 USDC"],
      [950_000n, "0.95 USDC"],
      [47_500n, "0.0475 USDC"],
      [30_210_791n, "30.210791 USDC"],
      [0n, "0.00 USDC"],
    ] as const) {
      expect(usdcText(units)).toBe(text);
      expect(formatMoney(money(units, null, USDC_MINT))).toBe(text);
    }
    expect(() => requireUsdc(300_000n, 600_000n, "bond")).toThrow("The bond needs 0.60 USDC. Add 0.30 USDC to the worker.");
    expect(() => requireUsdc(0n, 300_000n, "reward", "Writer")).toThrow("Add 0.30 USDC to Writer.");
    expect(() => requireUsdc(0n, 1_000_000n, "deposit", "this agent's balance")).toThrow("The deposit needs 1.00 USDC in this agent's balance.");
  });
  it("enforces a one-dollar cap to the last USDC unit or lamport at both SOL rates", () => {
    for (const [rate, solLimit] of [[100, 10_000_000n], [250, 4_000_000n]] as const) {
      expect(() => checkPriceLimit(1_000_000n, 100, rate, USDC_MINT)).not.toThrow();
      expect(() => checkPriceLimit(1_000_001n, 100, rate, USDC_MINT)).toThrow(/price limit/);
      expect(() => checkPriceLimit(solLimit, 100, rate)).not.toThrow();
      expect(() => checkPriceLimit(solLimit + 1n, 100, rate)).toThrow(/price limit/);
    }
  });
  it("splits token price and protocol share from SOL costs", () => {
    const { approval } = buildJobQuote(
      { id: "j", mint: USDC_MINT, priceLamports: "1023456", kind: "request" } as JobRecord,
      {
        approvalId: "a",
        payer: "main",
        service: null,
        protocolFeeBps: 500,
        rate: 100,
        now: 0,
        expiresAt: 1,
        deposits: { total: 99999999n, kept: 5n, networkFees: 10n, cancellationRent: 0n },
      },
    );
    const view = approvalView(approval, "Alice", 4);
    expect(formatMoney(view.price)).toBe("1.023456 USDC");
    expect(formatMoney(view.marketFee!.amount)).toBe("0.051172 USDC");
    expect(view.total).toEqual(view.deposits);
    expect(view.fromMain).toEqual(view.deposits);
  });
  it("validates classic accounts, missing replies and frozen accounts", async () => {
    const owner = address("11111111111111111111111111111111");
    const data = Buffer.alloc(165);
    data.set(getAddressEncoder().encode(address(USDC_MINT)));
    data.set(getAddressEncoder().encode(owner), 32);
    data.writeBigUInt64LE(1234567n, 64);
    data[108] = 1;
    const raw = { owner: SPL, lamports: 42n, data };
    expect(readToken(raw, owner)).toBe(1234567n);
    expect(readToken(null, owner)).toBe(0n);
    const prefunded = { owner, lamports: 890_000n, data: Buffer.alloc(0) };
    expect(readToken(prefunded, owner)).toBe(0n);
    for (const invalid of [{ owner: SPL }, { data: Buffer.alloc(1) }, { executable: true }, { lamports: -1n }])
      expect(() => readToken({ ...prefunded, ...invalid }, owner)).toThrow(/could not be verified/);
    expect(() => readToken({ ...raw, owner }, owner)).toThrow();
    expect(() => readToken(raw, address(USDC_MINT))).toThrow();
    data[108] = 2;
    expect(() => readToken(raw, owner)).toThrow("This USDC account is frozen.");
    expect(await ata(owner)).not.toBe(await ata(SPL));
    for (const rows of [[], new Array(1), [undefined]]) expect(() => checkedBatch(rows, 1)).toThrow();
  });
});

import { workerJob, quoteTransfers, transfersAsShown } from "../src/worker-jobs.js";
import { jobPayCents } from "../src/earn.js";
import {
  workerMetas,
  tokenFunds,
  payeeTokens,
  tokenCancel,
  ingress,
  prefix,
  ledger,
  USDC,
  tokenLedger,
} from "../src/token.js";
import { AccountRole } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS as program } from "@tetsuo-ai/marketplace-sdk";
import { createHash } from "node:crypto";
import { listCredits } from "../src/usdc-credits.js";

const buyer = address("11111111111111111111111111111111");
const task = address("SysvarC1ock11111111111111111111111111111111");
const worker = program;
it("scans extended USDC ledgers once for all owned wallets and verifies each matching PDA", async () => {
  const data = Buffer.alloc(861 + 48);
  data.set(createHash("sha256").update("account:TokenLedger").digest().subarray(0, 8));
  const key = getAddressEncoder();
  for (const [i, address] of [task, USDC, buyer].entries()) data.set(key.encode(address!), 8 + 32 * i);
  data.writeBigUInt64LE(1n, 104);
  data.writeBigUInt64LE(1n, 112);
  data.writeUInt32LE(13, 281);
  for (let i = 0; i < 13; i++) {
    const start = 285 + 48 * i;
    data.set(i === 0 ? key.encode(buyer) : i === 12 ? key.encode(worker) : Buffer.alloc(32, i), start);
    data.writeBigUInt64LE(BigInt(i + 1), start + 32);
    data.writeBigUInt64LE(BigInt(i * 5000), start + 40);
  }
  const [book] = await ledger(task);
  let calls = 0;
  const rows = [{ address: book, data }];
  const gpa = { async getProgramAccounts({ filters }: { filters: readonly unknown[] }) {
    calls++;
    expect(filters).toEqual([
      { memcmp: { offset: 0, bytes: Uint8Array.from(data.subarray(0, 8)) } },
      { memcmp: { offset: 40, bytes: Uint8Array.from(key.encode(USDC)) } },
    ]);
    return rows;
  } };
  const own = new Set([buyer, worker]);
  expect(await listCredits({ gpa }, own)).toEqual([
    { task, recipient: buyer, credit: money(1n, null, USDC), rentRefund: money(0n, null) },
    { task, recipient: worker, credit: money(13n, null, USDC), rentRefund: money(60_000n, null) },
  ]);
  expect(calls).toBe(1);
  rows[0]!.address = task;
  await expect(listCredits({ gpa }, own)).rejects.toThrow();
  rows[0]!.address = book;
  data.set(key.encode(worker), 285);
  await expect(listCredits({ gpa }, own)).rejects.toThrow();
  data.set(key.encode(task), 40);
  await expect(listCredits({ gpa }, own)).rejects.toThrow();
});

it("keeps the worker model budget, claim collateral and refunds independent of SOL rent", () => {
  expect(jobPayCents(1_009_999n, 123, USDC)).toBe(100);
  const details = {
    rewardMint: USDC,
    worker,
    buyer,
    reward: "1000001",
    payout: "950001",
    deposit: "300000",
    claimAccount: "claim",
    escrowAccount: "escrow",
    task,
    recordAccount: "record",
    submissionAccount: "submission",
  };
  const open = {
    ...details,
    specHash: "abc",
    rent: "100",
    recordRent: "0",
    feeReserve: "5000",
    futureRent: "0",
    simulation: {
      fee: "5000",
      changes: [
        { address: worker, delta: "-5100" },
        { address: "claim", delta: "100" },
      ],
    },
  } as never;
  const job = workerJob(open, 123, 5000n);
  expect(job.offlineBlocker).toMatch(/could not verify/);
  expect(formatMoney(job.reward)).toBe("1.000001 USDC");
  expect(formatMoney(job.deposit)).toBe("0.30 USDC");
  const { flows, charge } = quoteTransfers(open, "claim", 123);
  expect(charge.lamports).toBe("5100");
  expect(flows.find((f) => f.amount.mint)?.amount.units).toBe("300000");
  const larger = {
    ...details,
    simulation: {
      fee: "5000",
      changes: [
        { address: worker, delta: "-5300" },
        { address: "claim", delta: "100" },
        { address: "ledger", delta: "200" },
      ],
    },
  };
  expect(quoteTransfers(larger as never, "claim", 123, "ledger").charge.units).toBe("5300");
  expect(() => quoteTransfers(larger as never, "claim", 123, "unbound")).toThrow();
  expect(transfersAsShown(flows, flows)).toBe(true);
  expect(transfersAsShown(flows.map((f) => ({ ...f, amount: { ...f.amount, mint: null } })), flows)).toBe(false);
  for (const action of ["submit", "release"] as const) {
    const held = {
      ...details,
      depositReturns: false,
      [action]: {
        fee: "5000",
        changes: [
          { address: worker, delta: "-4900" },
          { address: "claim", delta: "-100" },
        ],
      },
    };
    const transfers = quoteTransfers(held as never, action, 123);
    expect(transfers.charge.lamports).toBe("5000");
    expect(transfers.flows.find((f) => f.amount.mint)?.to).toBe(action === "release" ? buyer : worker);
  }
});

it("holds a step to the transfers it showed: a rent at most, what comes back at least, all else the same", () => {
  const flow = (label: string, lamports: string, to = "worker", from = "claim") => ({ label, from, to, amount: { lamports, mint: null } });
  const shown = [flow("Network fee", "5000", "Network", "worker"), flow("Submission rent", "700", "submission", "worker"),
    flow("Claim deposit returned or paid", "300"), flow("Claim rent and remaining balance returned", "200")];
  const other = (label: string, change: Partial<ReturnType<typeof flow>> | null) =>
    shown.flatMap(row => row.label !== label ? [row] : change ? [{ ...row, ...change }] : []);
  const amount = (lamports: string) => ({ amount: { lamports, mint: null } });
  for (const now of [shown, other("Submission rent", amount("1")), other("Submission rent", null), other("Claim rent and remaining balance returned", amount("201")),
    [...shown, flow("Submission rent returned", "9", "worker", "submission")]]) expect(transfersAsShown(now, shown)).toBe(true);
  for (const now of [other("Submission rent", amount("701")), other("Claim rent and remaining balance returned", amount("199")),
    other("Claim rent and remaining balance returned", null), other("Claim rent and remaining balance returned", { to: "buyer" }),
    other("Claim deposit returned or paid", amount("301")), other("Claim deposit returned or paid", { to: "buyer" }),
    other("Network fee", amount("5001")), other("Network fee", amount("4999")), [...shown, flow("Claim deposit", "1", "claim", "worker")],
    [...shown, flow("Worker record rent", "1", "record", "worker")]]) expect(transfersAsShown(now, shown)).toBe(false);
});

it("uses the immutable worker deposit and dispute bond and checks the ledger binding", async () => {
  const data = Buffer.alloc(861);
  data.set(createHash("sha256").update("account:TokenLedger").digest().subarray(0, 8));
  for (const [i, key] of [task, USDC, buyer].entries()) data.set(getAddressEncoder().encode(key!), 8 + 32 * i);
  data.writeBigUInt64LE(344444n, 104);
  data.writeBigUInt64LE(700000n, 112);
  data.set(getAddressEncoder().encode(worker), 120);
  const chain = { readRawAccount: async () => ({ owner: program, data, lamports: 4000n }) };
  const terms = await tokenLedger(chain, task, buyer);
  expect(terms).toMatchObject({ deposit: 344444n, bond: 700000n });
  expect(terms.posted(worker)).toBe(true);
  const extended = Buffer.concat([data, Buffer.alloc(48)]);
  const extra = { readRawAccount: async () => ({ owner: program, data: extended, lamports: 4000n }) };
  const { outstandingCredit } = await import("../src/token.js");
  extended.writeUInt32LE(13, 281);
  extended.set(getAddressEncoder().encode(worker), 285 + 12 * 48);
  extended.writeBigUInt64LE(1234567n, 317 + 12 * 48);
  expect(await outstandingCredit(extra, task, worker)).toBe(1234567n);
  expect(await outstandingCredit(extra, task, buyer)).toBe(0n);
  expect(await outstandingCredit({ readRawAccount: async () => null }, task, buyer)).toBe(0n);
  await expect(
    outstandingCredit(
      {
        readRawAccount: async () => {
          throw new Error("offline");
        },
      },
      task,
      buyer,
    ),
  ).rejects.toThrow("offline");
  expect((await tokenLedger(extra, task, buyer)).bond).toBe(700000n);
  extended.writeUInt32LE(14, 281);
  await expect(tokenLedger(extra, task, buyer)).rejects.toThrow();
  await expect(tokenLedger(chain, task, SPL)).rejects.toThrow();
  data[40] = data[40]! ^ 1;
  await expect(tokenLedger(chain, task, buyer)).rejects.toThrow();
});

it("places canonical token accounts before the original worker and signer bundles", async () => {
  const { funds, book, vault, escrow } = await tokenFunds(task);
  const workerAta = await ata(worker),
    buyerAta = await ata(buyer);
  const write = AccountRole.WRITABLE;
  expect(funds.map((f) => f.address)).toEqual([book, escrow, vault, USDC, SPL]);
  expect(funds.map((f) => f.role)).toEqual([write, 0, write, 0, 0]);
  const ix = {
    programAddress: program,
    accounts: [
      { address: task, role: 0 },
      { address: buyer, role: 2 },
    ],
  } as const;
  const create = await ingress(ix, buyer, task);
  expect(create.accounts!.slice(-6, -2).map((f) => f.address)).toEqual([book, USDC, buyerAta, vault]);
  expect((await ingress(ix, worker)).accounts!.at(-3)?.address).toBe(workerAta);
  for (const action of ["claim", "submit", "dispute", "settle", "release"] as const) {
    const extra = await workerMetas(action, task, worker, buyer);
    expect(extra.slice(0, 5)).toEqual(funds);
    expect(extra[5]).toEqual({ address: action === "release" ? buyerAta : workerAta, role: write });
    expect(extra).toHaveLength(action === "claim" || action === "release" ? 7 : 6);
  }
  const payout = await payeeTokens(
    task,
    { creator: buyer, operatorFeeBps: 20, operator: buyer, referrerFeeBps: 2, referrer: worker } as never,
    worker,
    SPL,
  );
  expect(payout.named).toMatchObject({
    rewardMint: USDC,
    tokenProgram: SPL,
    tokenEscrowAta: vault,
    workerTokenAccount: workerAta,
    treasuryTokenAccount: await ata(SPL),
  });
  expect(payout.completion.map((f) => f.address)).toEqual([book, buyerAta, workerAta]);
  expect(prefix(ix, payout.frozen, 1).accounts?.map((f) => f.address)).toEqual([
    task,
    book,
    escrow,
    vault,
    USDC,
    SPL,
    buyerAta,
    workerAta,
    await ata(SPL),
    buyerAta,
    workerAta,
    buyer,
  ]);
  const cancel = await tokenCancel(task, buyer, worker);
  expect(cancel.remaining.map((f) => f.address)).toEqual([(await ledger(task))[0], workerAta]);
  expect(cancel.named.creatorTokenAccount).toBe(buyerAta);
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../src/store.js";
import type { Chain } from "../src/chain.js";
import { classifyChange, indexAccountChanges, readAccountChange, readChangePage, usdcRefundActivity, type HistoryRow } from "../src/money-history.js";

it("repairs an older archive row from the ATA cursor and reads a shared signature once", async () => {
  const account = await ata(buyer);
  const ownerRow = { signature: "shared", account: buyer, kind: "fee" as const, payerFee: "5000", delta: "-5000",
    at: 1000, failed: false, externalSender: null };
  const file = join(mkdtempSync(join(tmpdir(), "usdc-history-")), "state.json");
  const store = StateStore.open(file);
  let fetched = 0, missing = true;
  const rpc = {
    getSignaturesForAddress: (key: string) => ({ send: async () => (key === buyer ? ["shared"] : ["incoming", "shared"]).map(signature => ({ signature })) }),
    getTransaction: (signature: string) => ({ send: async () => {
      fetched++;
      const incoming = signature === "incoming";
      if (incoming && missing) return null;
      const token = (amount: string) => ({ accountIndex: 1, mint: USDC, programId: SPL, owner: buyer, uiTokenAmount: { amount, decimals: 6 } });
      return { transaction: { signatures: [signature], message: {
        accountKeys: [{ pubkey: incoming ? worker : buyer }, { pubkey: account }], instructions: [] } },
        blockTime: incoming ? 2n : 1n, meta: { fee: 5000n, err: null, preBalances: [10000n, 2039280n], postBalances: [5000n, 2039280n],
          preTokenBalances: [token(incoming ? "1" : "10")], postTokenBalances: [token(incoming ? "21" : "1")] } };
    } }),
  };
  let connection = rpc;
  const chain: Pick<Chain, "accountChanges"> = {
    accountChanges: (...args) => readChangePage(connection as never, ...args),
  };
  const pass = () => indexAccountChanges(chain as Chain, store, buyer, buyer, new Set([buyer]), () => { throw Error("Unexpected SOL deposit"); });
  try {
    store.update(s => { s.moneyRows = { ["shared/" + buyer]: ownerRow }; s.moneyCursors = { [buyer]: { head: "shared" } }; });
    store.checkpoint();
    await pass();
    expect(store.state.moneyCursors?.[account]).toMatchObject({ owner: buyer, gap: expect.stringContaining("incoming") });
    expect(store.state.moneyCursors?.[buyer]).toEqual({ head: "shared" });
    missing = false;
    await pass();
    await pass();
    store.checkpoint();
    expect(store.archive.page({ account: buyer }, []).rows).toMatchObject([
      { signature: "incoming", kind: "transfer", account: buyer, delta: "0", payerFee: "0", tokenDelta: { units: "20" } },
      { signature: "shared", kind: "transfer", account: buyer, delta: "-5000", payerFee: "5000", tokenDelta: { units: "-9" } },
    ]);
    expect(store.state.moneyCursors?.[account]).toEqual({ head: "incoming", owner: buyer });
    store.update(s => { delete s.moneyCursors; });
    fetched = 0;
    await pass();
    // Both were read on this connection already. A new one reads each of them once.
    expect(fetched).toBe(0);
    store.update(s => { delete s.moneyCursors; });
    connection = { ...rpc };
    await pass();
    expect(fetched).toBe(2);
  } finally { store.close(); }
});

it("reads a canonical ATA without the owner's key and checks both sides of a first transfer", async () => {
  const account = await ata(buyer);
  const row = { accountIndex: 1, mint: String(USDC), owner: String(buyer), programId: String(SPL), uiTokenAmount: { amount: "300001", decimals: 6 } };
  const create = { programId: ASSOCIATED, parsed: { type: "createIdempotent",
    info: { mint: USDC, wallet: buyer, account, tokenProgram: SPL, source: worker } } };
  const meta = { err: null, fee: 5000n, preBalances: [3000000n, 0n], postBalances: [955720n, 2039280n],
    preTokenBalances: [] as typeof row[], postTokenBalances: [row] };
  const message = { instructions: [create], accountKeys: [{ pubkey: worker }, { pubkey: account }] };
  const get = () => readAccountChange({ getTransaction: () => ({ send: async () => ({
    meta, transaction: { signatures: ["sig"], message },
  }) }) } as never, buyer, "sig" as never);
  expect(await get()).toMatchObject({ account: buyer, delta: "0", payerFee: "0", tokenDelta: { units: "300001" } });
  meta.preBalances[1] = 100n;
  // Idempotent creation alone can succeed against an already open ATA.
  expect((await get())?.tokenDelta).toBeUndefined();
  create.parsed.type = "create";
  expect((await get())?.tokenDelta?.units).toBe("300001");
  message.instructions = [];
  expect((await get())?.tokenDelta).toBeUndefined();
  meta.preTokenBalances = [{ ...row, uiTokenAmount: { ...row.uiTokenAmount, amount: "1" } }];
  expect((await get())?.tokenDelta?.units).toBe("300000");
  for (const bad of [{ owner: worker }, { programId: worker }, { mint: worker },
    { uiTokenAmount: { amount: "300001", decimals: 8 } }, { uiTokenAmount: { amount: "18446744073709551616", decimals: 6 } }]) {
    meta.postTokenBalances = [{ ...row, ...bad }];
    expect((await get())?.tokenDelta).toBeUndefined();
  }
});
import { workerMint } from "../src/worker-jobs.js";
it("keeps verified credit events separate from SOL movement and transferred USDC", async () => {
  const event = (name: string, owner: Address = buyer, mint: Address = USDC) => {
    const data = Buffer.alloc(112);
    data.set(createHash("sha256").update("event:" + name).digest().subarray(0, 8));
    for (const [i, key] of [task, mint, owner].entries()) data.set(getAddressEncoder().encode(key!), 8 + 32 * i);
    data.writeBigUInt64LE(300_000n, 104);
    return "Program data: " + data.toString("base64");
  };
  const tx = (logMessages: string[], err: unknown = null) => readAccountChange({ getTransaction: () => ({ send: async () => ({
    transaction: { signatures: ["sig"], message: { accountKeys: [{ pubkey: buyer }], instructions: [] } },
    meta: { err, fee: 5000n, preBalances: [55_000n], postBalances: [50_000n], logMessages },
  }) }) } as never, buyer, "sig" as never);
  const logs = [`Program ${program} invoke [1]`, event("TokenCreditDeferred"), event("TokenCreditDeferred", worker),
    event("TokenCreditDeferred", buyer, SPL), event("TokenCreditWithdrawn"), `Program ${program} success`];
  const receipt = await tx(logs);
  expect(receipt?.delta).toBe("-5000");
  expect(receipt?.tokenDelta).toBeUndefined();
  expect(receipt?.usdcCredits).toEqual(["credited", "collected"].map(kind => ({ kind, task, amount: money(300_000n, null, USDC) })));
  expect((await tx(logs, {}))?.usdcCredits).toBeUndefined();
  expect((await tx([`Program ${SPL} invoke [1]`, event("TokenCreditDeferred"), `Program ${SPL} success`]))?.usdcCredits).toBeUndefined();
});

it("recovers a collection from the confirmed receipt only for the recipient when logs are missing", () => {
  const credit = money(300_000n, null, USDC);
  const op = { id: "q", kind: "collect", asset: "USDC", recipient: worker, state: "confirmed",
    amount: credit.units, receipt: { signature: "sig" } };
  const quote = { kind: "collect", task, recipient: worker, credit };
  const state = { moneyOperations: { q: op }, transferQuotes: { q: { quote } } };
  const history = (account: Address, failed = false) => classifyChange(state as never, {
    signature: "sig", delta: "0", payerFee: "0", externalSender: null, at: null, account, failed,
  }, new Set([buyer, worker]));
  expect(history(worker).usdcCredits).toEqual([{ kind: "collected", task, amount: credit }]);
  expect(history(buyer).usdcCredits).toBeUndefined();
  expect(history(worker, true).usdcCredits).toBeUndefined();
  op.state = "pending";
  expect(history(worker).usdcCredits).toBeUndefined();
});

it("updates a refund only from the payer's own credit or transfer receipt", async () => {
  const job = { id: "job", task, mint: USDC, payer: "main", agentId: "agent", title: "Work",
    outcome: "refunded", signatures: { cancel: "sig" }, priceLamports: "300000" };
  const note = { signature: "sig", kind: "note", jobId: job.id, mint: USDC, text: "Refund recorded" };
  const state = { jobs: { job }, agents: { agent: { address: worker } }, activity: [note] };
  const store = { state, update: (apply: (s: typeof state) => void) => apply(state), archive: {
    change: () => undefined, bySignature: () => undefined,
  } };
  async function index(account: Address, deferred: boolean) {
    const amount = money(300_000n, null, USDC);
    const row = { signature: "sig", delta: "0", payerFee: "0", account, failed: false,
      ...(deferred ? { usdcCredits: [{ kind: "credited", task, amount }] } : { tokenDelta: amount }) };
    const chain = { accountChanges: async () => ({ end: true, rows: [row] }) };
    await indexAccountChanges(chain as never, store as never, account, buyer, new Set([buyer, worker]), () => {});
  }
  await index(worker, true);
  expect(note.text).toBe("Refund recorded");
  await index(buyer, false);
  expect(note).toMatchObject({ kind: "refunded", text: "Refund transferred to your main balance for Work." });
});

it("checks an already indexed cancellation against the paying agent, signature and exact USDC price", () => {
  const job: Partial<JobRecord> = { id: "job", task, mint: USDC, payer: "agent", agentId: "agent", title: "Work",
    outcome: "refunded", signatures: { cancel: "sig" }, priceLamports: "300000" };
  const amount = money(300_000n, null, USDC);
  const receipt: HistoryRow = { signature: "sig", account: worker, kind: "transfer", delta: "0", payerFee: "0",
    failed: false, externalSender: null, at: null, tokenDelta: amount };
  const store = { archive: { change: () => undefined } };
  const check = (patch: Partial<HistoryRow>) => {
    const row = { ...receipt, ...patch };
    const state = { agents: { agent: { address: worker } }, moneyRows: { [row.signature + "/" + row.account]: row } };
    return usdcRefundActivity(store as never, state as never, job as JobRecord, buyer);
  };
  expect(check({ account: buyer })).toBeUndefined();
  expect(check({ signature: "other" })).toBeUndefined();
  expect(check({ failed: true })).toBeUndefined();
  expect(check({ tokenDelta: money(300_001n, null, USDC) })).toBeUndefined();
  expect(check({ tokenDelta: money(300_000n, null) })).toBeUndefined();
  expect(check({ usdcCredits: [{ kind: "credited", task, amount }] })).toEqual({ kind: "note", text: "Refund credited to the agent's balance for Work." });
  expect(check({})).toEqual({ kind: "refunded", text: "Refund transferred to the agent's balance for Work." });
});

import { scanMintLimits, serviceMintLimits } from "../src/earn.js";
it("indexes a receipt's signed token and SOL deltas without another RPC", async () => {
  const accountKeys = [{ pubkey: buyer }, { pubkey: await ata(buyer) }];
  const row = (amount: string) => ({
    accountIndex: 1,
    mint: USDC,
    owner: buyer,
    programId: SPL,
    uiTokenAmount: { amount, decimals: 6 },
  });
  const meta = {
    err: null,
    fee: 5000n,
    preBalances: [701000n],
    postBalances: [696000n],
    preTokenBalances: [row("9007199254740993")],
    postTokenBalances: [row("9007199253740992")],
  };
  const get = () =>
    readAccountChange(
      {
        getTransaction: () => ({
          send: async () => ({
            meta,
            transaction: { signatures: ["sig"], message: { instructions: [], accountKeys } },
          }),
        }),
      } as never,
      buyer,
      "sig" as never,
    );
  const receipt = await get();
  expect(receipt?.delta).toBe("-5000");
  expect(formatMoney(receipt!.tokenDelta!)).toBe("-1.000001 USDC");
  meta.postTokenBalances = [];
  expect((await get())?.tokenDelta).toBeUndefined();
  meta.postTokenBalances = [row("25")];
  accountKeys[1]!.pubkey = worker;
  expect((await get())?.tokenDelta).toBeUndefined();
});

it("reads the worker's token journal and limits automatic claims to approved deposits", () => {
  expect(workerMint({ rewardValue: { mint: USDC, decimals: 6, amount: "4000000" } })).toBe(USDC);
  expect(workerMint({ reward: { mint: USDC, decimals: 6 } })).toBe(USDC);
  expect(workerMint({ rewardValue: { mint: "SOL", decimals: 9 } })).toBeUndefined();
  expect(() => workerMint({ rewardValue: { mint: USDC, decimals: 9 } })).toThrow();
  const none = serviceMintLimits({});
  expect(none.mintCaps[USDC]!.maxSinglePaymentAmount).toBe("0");
  expect(scanMintLimits(none, false)).toEqual({});
  expect(scanMintLimits(none, true)).toEqual(none);
  const review = { settled: false, rewardValue: { mint: USDC, decimals: 6, amount: "1000001" } };
  expect(scanMintLimits(none, false, [review])).toEqual(none);
  expect(scanMintLimits(none, false, [{ ...review, settled: true }])).toEqual({});
  expect(scanMintLimits(none, false, [{ settled: false }])).toEqual({});
  const caps = serviceMintLimits({
    serviceDeposits: () =>
      new Map([
        [1_000_000n, 300_000n],
        [4_000_000n, 400_000n],
      ]),
  });
  expect(scanMintLimits(caps, false)).toEqual(caps);
  expect(caps.mintCaps[USDC]).toMatchObject({ maxRewardAmount: "4000000", maxSinglePaymentAmount: "400000" });
});

it("binds a recovered listing receipt to its currency before publication", async () => {
  const { sellerReceipt } = await import("../src/seller-operation.js");
  const offer = { id: "offer", mint: USDC, priceLamports: "1000001", signatures: {} };
  const decision = { network: "local", quoteId: "quote", effect: { offer } };
  const pending = { operation: { kind: "funding", decision, lamports: "5000" }, signature: "sig" };
  const agent = { address: worker, earn: { pendingListingSends: [pending] } };
  expect(sellerReceipt(agent as never, "quote")).toMatchObject({
    priceMint: USDC,
    priceDecimals: 6,
    priceLamports: "1000001",
    fundedLamports: "5000",
  });
});

it("refuses a seller split which silently converts the fee to SOL", async () => {
  const { admitQuotedService } = await import("../src/service-economics.js");
  const price = { mint: USDC, lamports: "1000000" };
  const split = {
    listingVersion: "1",
    price,
    operator: null,
    operatorFeeBps: 0,
    marketplaceFeeBps: 500,
    operatorFee: { mint: USDC, lamports: "0" },
    minimumSellerNet: { mint: USDC, lamports: "950000" },
  };
  expect(admitQuotedService(split, 150).sellerNetLamports).toBe(950000n);
  expect(() => admitQuotedService({ ...split, operatorFee: { lamports: "0" } }, 150)).toThrow();
});

it("returns ledger rent to the worker even when a late release pays the buyer", () => {
  const job = {
    rewardMint: USDC, worker, buyer, task, deposit: "300000", depositReturns: false,
    claimAccount: "claim", escrowAccount: "vault",
    release: { fee: "5350", changes: [
      {address:worker, delta:"2421866"}, {address:"claim",delta:"-2303760"},
      {address:"ledger", delta:"-123456"},
    ] },
  };
  const {flows,charge} = quoteTransfers(job as never,"release",100,"ledger");
  expect(charge.units).toBe("5350");
  expect(flows).toContainEqual(expect.objectContaining({from:"ledger",to:worker,amount:expect.objectContaining({mint:null,units:"123456"})}));
  expect(flows.find(row=>row.amount.mint)?.to).toBe(buyer);
});

it("keeps a deferred deposit and its reserved rent out of the worker's spendable returns", () => {
  const job = {
    rewardMint: USDC, worker, buyer, task, deposit:"300000", reward:"1000001", payout:"950001",
    depositReturns:true, releaseDeferred:true, ledgerAddress:"ledger", ledgerReservation:"123456",
    claimAccount:"claim", escrowAccount:"escrow", releaseBy:200, releaseWindow:{phase:"early"},
    release:{ fee:"5350", baseFee:"5100", changes:[
      {address:worker, delta:"2298410"}, {address:"claim",delta:"-2303760"},
    ] },
  };
  const view = workerJob(job as never,100,5000n,"release");
  expect(view.depositDeferred).toBe(true);
  expect(view.releaseWindow?.notice).toContain("credit");
  expect(view.ledgerRentReturned?.units).toBe("0");
  expect(view.ledgerRentDeferred?.units).toBe("123456");
  const {flows,charge} = quoteTransfers(job as never,"release",100,"ledger");
  expect(flows.map(row => [row.label,row.amount.units])).toEqual([
    ["Network fee","5100"],["Priority fee","250"],["Claim deposit deferred","300000"],
    ["Claim rent and remaining balance returned","2303760"],
  ]);
  expect(charge.units).toBe("5350");
});

it.each(["entry", "mint", "source", "none"])("checks the executable flag on USDC reads (%s)", async (flag) => {
  const { createRpcChain } = await import("../src/chain.js");
  const { allowlist, tokenEntry } = await import("../src/token.js");
  const { getRewardMintEncoder } = await import("@tetsuo-ai/marketplace-sdk");
  const [entry, bump] = await allowlist();
  const source = await ata(buyer);
  const policy = getRewardMintEncoder().encode({
    mint: USDC, decimals: 6, enabled: true, minReward: 1_000_000n, minDeposit: 300_000n,
    minBond: 600_000n, bump,
  });
  const mint = Buffer.alloc(82);
  mint.set([6, 1], 44);
  const balance = Buffer.alloc(165);
  balance.set(getAddressEncoder().encode(USDC));
  balance.set(getAddressEncoder().encode(buyer), 32);
  balance.writeBigUInt64LE(1_000_001n, 64);
  balance[108] = 1;
  const row = (name: string, data: Uint8Array) => ({
    data: [Buffer.from(data).toString("base64"), "base64"], owner: name === "entry" ? program : SPL,
    executable: name === flag, lamports: 5_000_000, rentEpoch: 0, space: data.length,
  });
  const chain = createRpcChain({
    network: "localnet", rpcUrl: "http://127.0.0.1", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
      const token = row("source", balance);
      if (method === "getMultipleAccounts") expect(params[0]).toEqual([entry, USDC, source]);
      else {
        expect(method).toBe("getAccountInfo");
        expect(params[0]).toBe(source);
      }
      const value = method === "getMultipleAccounts"
        ? [row("entry", Uint8Array.from(policy)), row("mint", mint), token] : token;
      return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } } as never;
    },
  });
  if (flag === "none") {
    await expect(tokenEntry(chain, buyer, 999_999n, true)).rejects.toThrow("The minimum service price is 1.00 USDC. Raise the price by 0.000001 USDC.");
    await expect(tokenEntry(chain, buyer, 1_000_000n, true)).resolves.toMatchObject({ reward: 1_000_000n });
    await expect(tokenEntry(chain, buyer, 999_999n)).rejects.toThrow("The USDC amount is below the marketplace minimum.");
  }
  const admission = tokenEntry(chain, buyer, 1_000_001n);
  if (flag === "none") await expect(admission).resolves.toMatchObject({ balance: 1_000_001n });
  else await expect(admission).rejects.toMatchObject({ code: "NETWORK" });
  const raw = await chain.readRawAccount(source);
  if (flag === "source") expect(() => readToken(raw, buyer)).toThrow();
  else expect(readToken(raw, buyer)).toBe(1_000_001n);
});
