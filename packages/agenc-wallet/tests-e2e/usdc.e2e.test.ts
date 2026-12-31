import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getCompiledTransactionMessageDecoder, getAddressEncoder, getSignatureFromTransaction, lamports, some,
  SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, type Address,
} from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS as program,
  AgencError, failedTokenPayment, toAgencError, facade, SURFACE_REVISION_OFFSET,
  findAgentPda, findWorkerStatsPda, findProtocolConfigPda, findCreatorStatsPda, findCreateTaskHumanlessAuthorityRateLimitPda,
  findClaimPda, findHireRecordPda, findTaskSubmissionPda,
  findTaskJobSpecPda,
  getCreatorStatsSize, getSetTaskJobSpecDiscriminatorBytes,
  getTaskModerationDiscriminatorBytes, getTaskJobSpecDiscriminatorBytes,
  getTaskDecoder, getTaskDiscriminatorBytes, getTaskEncoder, TaskStatus,
  getRewardMintEncoder,
  getServiceListingDecoder, getServiceListingEncoder,
  getTokenLedgerEncoder,
  WITHDRAW_TOKEN_CREDIT_DISCRIMINATOR,
  getTaskJobSpecDecoder,
  getTaskClaimDecoder,
  getCancelTaskDiscriminatorBytes,
  findWorkerCompletionBondPda,
  money,
  values,
} from "@tetsuo-ai/marketplace-sdk";
import { loadState, uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it, vi } from "vitest";
import { ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS, getAddressLookupTableEncoder } from "@solana-program/address-lookup-table";
import { openJob, priceInUsdc, workingWorld } from "./standing-world.js";
import { StateStore } from "../src/store.js";
import { pendingDebit } from "../src/child-reservations.js";
import { transactionAccounts } from "../src/work-simulation.js";
import { restoreBackup } from "../src/backup.js";
import { createRpcChain, SYSTEM_PROGRAM_ADDRESS } from "../src/chain.js";
import { vmRpc } from "./startup-rpc.js";
import { WalletError } from "../src/errors.js";
import { PollPolicy } from "../src/poll-policy.js";
import { RPC_UNITS, RpcBusyError, RpcLimit } from "../src/rpc-limit.js";
import { exactAmount, parseUsdc, formatMoney } from "../src/client/format.js";
import { onlyPlainTransfers } from "../src/revision.js";
import type { TransferRequest } from "../src/client/money-operations.js";
import { jobSpend } from "../src/job-money.js";
import {
  allowlist,
  ASSOCIATED,
  ata,
  outstandingCredit,
  payeeTokens,
  prefix,
  readToken,
  SPL,
  tokenFunds,
  USDC,
  workerMetas,
} from "../src/token.js";
import { FEE_HEADROOM_LAMPORTS, cancelShortfall, creatorRecordCost, readListing, readProtocolConfig, readTask, sendDisputeTurnDown, solText, waiverPlan } from "../src/market.js";
import { readSettledDelivery } from "../src/delivery-history.js";
import { readSettlementFacts } from "../src/settlement.js";
import { money as walletMoney } from "../src/views.js";
import { createHostedServices } from "../src/services.js";
import { reviewRpc } from "./review-rpc.js";
import { claimTrace } from "./claim-trace.js";
import { accountsThrough, approvedPost, confirmDecision, confirmPayout, eventually, startWorld, type World } from "./harness.js";

const programPath = process.env.AGENC_USDC_PROGRAM;
const input = { request: "Write a short report on salt water.", reward: parseUsdc("1.000001")! };
// Write the fixture result before the child exits, including with a pipe for stdout.
const reportArgv = [process.execPath, "-e", "require('node:fs').writeSync(1, 'A short report about salt water.')", "{prompt}"];
let world: World;
afterEach(async () => {
  await world?.wallet.close();
});
const key = (address: Address) => getAddressEncoder().encode(address);
function put(address: Address, data: Buffer, programAddress: Address = SPL, funded = 5_000_000n) {
  world.sandbox.market.svm.setAccount({
    address,
    data: Uint8Array.from(data),
    programAddress,
    lamports: lamports(funded),
    executable: false,
    space: BigInt(data.length),
  });
}
async function fund(owner: Address, units: bigint, state = 1) {
  const account = Buffer.alloc(165);
  account.set(key(USDC));
  account.set(key(owner), 32);
  account.writeBigUInt64LE(units, 64);
  account[108] = state;
  put(await ata(owner), account);
}
async function balance(owner: Address) {
  return readToken(await world.sandbox.chain.readRawAccount(await ata(owner)), owner);
}
async function enable(active = true) {
  const [entry, bump] = await allowlist();
  const data = getRewardMintEncoder().encode({
    mint: USDC, decimals: 6, enabled: active, bump,
    minReward: 1_000_000n, minDeposit: 300_000n, minBond: 600_000n,
  });
  put(entry, Buffer.from(data), program);
}
function emptyLedger(task: Address, creator: Address, deposit: bigint, bond: bigint) {
  // The program reserves room for twelve credits beyond the encoded vector.
  const data = Buffer.alloc(861);
  data.set(getTokenLedgerEncoder().encode({
    task, mint: USDC, creator, deposit, bond,
    depositRent: [0n, 0n, 0n, 0n], deposits: Array<Address>(4).fill(SYSTEM_PROGRAM_ADDRESS), sealed: false, credits: [],
  }));
  return data;
}
async function seed(mainUnits: bigint | null = 10_000_000n) {
  const mint = Buffer.alloc(82);
  mint[44] = 6;
  mint[45] = 1;
  mint.writeBigUInt64LE(100_000_000n, 36);
  mint.writeUInt32LE(1, 46);
  mint.set(key(program), 50);
  put(USDC, mint);
  await enable();
  const owner = world.wallet.mainAddress as Address;
  if (mainUnits !== null) await fund(owner, mainUnits);
  await fund((await readProtocolConfig(world.sandbox.chain)).treasury, 0n);
  return owner;
}

const outside = "11111111111111111111111111111113" as Address;

function containsInstruction(messageBytes: ArrayLike<number>, discriminator: ArrayLike<number>) {
  const message = getCompiledTransactionMessageDecoder().decode(Uint8Array.from(messageBytes));
  return "instructions" in message && message.instructions.some(ix =>
    Buffer.from(ix.data ?? []).subarray(0, 8).equals(Uint8Array.from(discriminator)));
}

// Keep the wallet, program, deposits, moderation payment and cleanup intact.
// Only the affected RPC replies are lost or delayed.
for (const currency of ["SOL", "USDC"] as const) {
  const post = async () => {
    if (currency === "USDC") await seed();
    return approvedPost(world.wallet, currency === "USDC" ? input : { request: input.request, reward: { usdCents: 30 } });
  };
  const stuck = async () => {
    expect((await world.wallet.listActivity()).filter(a => a.kind === "hired")).toHaveLength(0);
    if (currency === "USDC") expect(await balance(world.wallet.mainAddress as Address)).toBe(8_999_999n);
  };
  const refunded = async (id: string, task: string | null) => {
    const view = await world.wallet.getJob(id, true);
    expect(view).toMatchObject({ status: "refunded", canRefund: false });
    if (currency === "USDC") expect(view.statusText).toContain("Check USDC credits");
    await world.wallet.tick();
    const history = await world.wallet.readMoneyHistory({ jobId: id });
    const receipts = history.rows.filter(row => row.kind === "refund" && row.account === world.wallet.mainAddress);
    expect(receipts).toHaveLength(1);
    // The payer's token account receipt proves the USDC transfer, so the USDC line is a refund too.
    const refunds = (await world.wallet.listActivity()).filter(a => a.jobId === id && a.signature === receipts[0]!.signature);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.kind).toBe("refunded");
    expect(refunds[0]!.signature).toBeTruthy();
    expect(refunds[0]!.amount).toMatchObject(currency === "USDC" ?
      { units: "1000001", mint: USDC, decimals: 6 } : { units: "3000000", mint: null, decimals: 9 });
    if (currency === "USDC") expect(await balance(world.wallet.mainAddress as Address)).toBe(10_000_000n);
    expect((await world.sandbox.chain.readRawAccount(task as Address))?.data.length).toBe(56);
  };

  it.each([true, false])(`funded ${currency} post recovers a late funding read without a new posting window (receipt visible=%s)`, async visible => {
    let blind = false, first = false, moderation = 0;
    world = await startWorld({
      services: base => ({ ...base, async attestTask(args) { moderation++; return base.attestTask(args); } }),
      chain: base => ({ ...base,
        workOutcome: async receipt => visible || !blind ? base.workOutcome!(receipt) : "expired",
        async readAccountInfo(key) {
          const row = await base.readAccountInfo(key);
          return blind && row && Buffer.from(row.data).subarray(0, 8).equals(Uint8Array.from(getTaskDiscriminatorBytes())) ? null : row;
        },
      }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        const result = await base.sendAndConfirm(tx, guard);
        if (first) { first = false; blind = true; throw new Error("Lost funding reply"); }
        return result;
      } }),
    });
    first = true;
    const job = await post();
    expect(job).toMatchObject({ status: "starting", canRefund: false });
    await stuck();
    world.clock.now += 30 * 60_000;
    await world.wallet.tick();
    expect((await world.wallet.getJob(job.id, true)).status).toBe(visible ? "starting" : "failed");
    blind = false;
    if (!visible) expect(await world.wallet.getJob(job.id, true)).toMatchObject({ status: "starting", canRefund: true });
    await world.wallet.tick();
    await refunded(job.id, job.task);
    expect(moderation).toBe(0);
  });

  it(`funded ${currency} post refunds when paid moderation never becomes visible`, async () => {
    let payments = 0;
    const prefix = Buffer.from(getTaskModerationDiscriminatorBytes());
    world = await startWorld({
      services: base => ({ ...base, async attestTask(args) { payments++; return base.attestTask(args); } }),
      chain: base => accountsThrough(base, (_key, row) => row && Buffer.from(row.data).subarray(0, 8).equals(prefix) ? null : row),
    });
    // Speed up the twenty one-second waits for the moderation account.
    const sleep = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn, ms, ...args) =>
      sleep(fn, ms === 1000 ? 0 : ms, ...args)) as typeof setTimeout);
    try {
      const job = await post();
      expect(job.status).toBe("starting");
      await stuck();
      world.clock.now += 30 * 60_000 - 1;
      await world.wallet.tick();
      expect((await world.wallet.getJob(job.id, true)).status).toBe("starting");
      world.clock.now++;
      await world.wallet.tick();
      await refunded(job.id, job.task);
      expect(payments).toBe(1);
    } finally { timer.mockRestore(); }
  });

  it(`funded ${currency} post refunds after SetTaskJobSpec fails, including across restart`, async () => {
    let attempts = 0;
    world = await startWorld({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (containsInstruction(tx.messageBytes, getSetTaskJobSpecDiscriminatorBytes())) {
        attempts++;
        throw new Error("No activation reply");
      }
      return base.sendAndConfirm(tx, guard);
    } }) });
    const job = await post();
    expect(job.status).toBe("starting");
    await stuck();
    await world.wallet.close();
    world.wallet = await world.reopen();
    world.clock.now += 30 * 60_000;
    await world.wallet.tick();
    // An "expired" reply alone does not prove a signed transaction cannot still land.
    expect(await world.wallet.getJob(job.id, true)).toMatchObject({ status: "starting", canRefund: false });
    await expect(world.wallet.refundJob(job.id, true)).rejects.toThrow(/confirm/i);
    await stuck();
    world.sandbox.market.expireBlockhash();
    await world.wallet.tick();
    await refunded(job.id, job.task);
    expect(attempts).toBe(1);
  });

  it(`funded ${currency} post waits for the matching pointer after a confirmed activation`, async () => {
    let reply: "missing" | "wrong" | "correct" = "missing";
    let pins = 0;
    world = await startWorld({
      chain: base => accountsThrough(base, (_key, row) => {
        if (!row || !Buffer.from(row.data).subarray(0, 8).equals(Uint8Array.from(getTaskJobSpecDiscriminatorBytes()))) return row;
        if (reply === "missing") return null;
        if (reply === "correct") return row;
        const data = Uint8Array.from(row.data);
        data[72] = data[72]! ^ 1; // First byte of the spec hash.
        return { ...row, data };
      }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        if (containsInstruction(tx.messageBytes, getSetTaskJobSpecDiscriminatorBytes())) pins++;
        return base.sendAndConfirm(tx, guard);
      } }),
    });
    const job = await post();
    expect(job.status).toBe("starting");
    await stuck();
    reply = "wrong";
    await world.wallet.tick();
    expect((await world.wallet.getJob(job.id, true)).status).toBe("starting");
    await stuck();
    reply = "correct";
    world.clock.now += 30 * 60_000; // The pointer wins even on the abandonment pass.
    await world.wallet.tick();
    expect(await world.wallet.getJob(job.id, true)).toMatchObject({ status: "waiting", canRefund: true, publicationVerified: true });
    // A previous wallet could have saved "active" on the transaction reply alone.
    await world.wallet.close();
    const record = join(world.dataDir, "state.json");
    const saved = JSON.parse(readFileSync(record, "utf8"));
    delete saved.jobs[job.id].publicationVerified;
    writeFileSync(record, JSON.stringify(saved));
    reply = "wrong";
    world.wallet = await world.reopen();
    expect((await world.wallet.getJob(job.id, true)).publicationVerified).not.toBe(true);
    reply = "correct";
    expect((await world.wallet.getJob(job.id, true)).publicationVerified).toBe(true);
    expect((await world.wallet.listActivity()).filter(a => a.kind === "hired")).toHaveLength(1);
    expect(pins).toBe(1);
  });

  it(`funded ${currency} post quotes cancel, then reconciles a lost reply before any publication`, async () => {
    let online = false, cancels = 0, requests = 0, lag = false, pending = true;
    let cancelSignature: string | undefined;
    let stale: Awaited<ReturnType<World["sandbox"]["chain"]["readRawAccount"]>> = null;
    let task: string | null = null;
    world = await startWorld({
      services: base => ({ ...base, async attestTask(args) {
        requests++;
        if (!online) throw new Error("No moderator");
        return base.attestTask(args);
      } }),
      chain: base => ({ ...base,
        readRawAccount: async key => lag && key === task ? stale : base.readRawAccount(key),
        workOutcome: async receipt => lag && pending ? "pending" : base.workOutcome!(receipt),
      }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        if (!containsInstruction(tx.messageBytes, getCancelTaskDiscriminatorBytes()))
          return base.sendAndConfirm(tx, guard);
        cancels++;
        cancelSignature = getSignatureFromTransaction(tx);
        await base.sendAndConfirm(tx, guard);
        lag = true;
        throw new Error("Lost cancel reply");
      } }),
    });
    const job = await post();
    task = job.task;
    stale = await world.sandbox.chain.readRawAccount(task as Address);
    await stuck();
    expect(job).toMatchObject({ status: "starting", canRefund: true, firstRecordCost: { mint: null } });
    expect(job.refundQuote).toContain(currency === "USDC" ? "1.000001 USDC" : "0.003 SOL");
    expect(job.refundQuote).toContain("0.000005 SOL");
    expect(job.refundQuote).toMatch(/The quote had \d+\.\d+ SOL for that/);
    expect(job.refund).toMatchObject({ back: currency === "USDC" ? { units: "1000001" } : { lamports: "3000000" }, fees: { lamports: "10000" },
      record: { lamports: job.firstRecordCost!.lamports } });
    expect(job.refundQuote).toContain(solText(BigInt(job.firstRecordCost!.lamports)));
    expect((await world.wallet.listJobs({ role: "buying" }, true))[0]?.canRefund).toBe(true);
    await expect(world.wallet.refundJob(job.id, true)).rejects.toThrow(/confirm/i);
    await world.wallet.close();
    world.wallet = await world.reopen();
    online = true;
    await world.wallet.tick();
    expect(await world.wallet.getJob(job.id, true)).toMatchObject({ canRefund: false, statusText: expect.stringMatching(/confirm/i) });
    await expect(world.wallet.refundJob(job.id, true)).rejects.toThrow(/confirm/i);
    pending = false; // The signature is confirmed, but the account read still says Open.
    await world.wallet.tick();
    expect(await world.wallet.getJob(job.id, true)).toMatchObject({ canRefund: false, statusText: expect.stringMatching(/confirm/i) });
    if (currency === "USDC") {
      const { rows } = world.wallet.moneyHistory({ account: world.wallet.mainAddress });
      expect(rows.find(row => row.signature === cancelSignature)).toMatchObject({
        failed: false, tokenDelta: { mint: USDC, units: "1000001" },
      });
      expect((await world.wallet.listActivity()).some(a => a.jobId === job.id && a.kind === "refunded")).toBe(false);
    }
    lag = false;
    await world.wallet.tick();
    if (currency === "USDC") expect((await world.wallet.listActivity()).find(a => a.jobId === job.id && a.signature === cancelSignature))
      .toMatchObject({ kind: "refunded", text: expect.stringContaining("Refund transferred") });
    await refunded(job.id, task);
    expect({ requests, cancels }).toEqual({ requests: 1, cancels: 1 });
  });

  it(`funded ${currency} post stops a moderation retry as soon as the owner queues cancellation`, async () => {
    let attempts = 0, pins = 0;
    let resume!: () => void, entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    world = await startWorld({
      services: base => ({ ...base, async attestTask(args) {
        if (++attempts === 1) throw new Error("Offline");
        entered();
        await paused;
        return base.attestTask(args);
      } }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        if (containsInstruction(tx.messageBytes, getSetTaskJobSpecDiscriminatorBytes())) pins++;
        return base.sendAndConfirm(tx, guard);
      } }),
    });
    const job = await post();
    expect(job.canRefund).toBe(true);
    world.clock.now += 60_000;
    const retry = world.wallet.tick();
    await waiting;
    const cancel = world.wallet.refundJob(job.id, true);
    resume();
    await Promise.all([cancel, retry]);
    await refunded(job.id, job.task);
    expect(pins).toBe(0);
    expect((await world.wallet.listActivity()).some(a => a.kind === "hired")).toBe(false);
  });

  it(`funded ${currency} post requires a new quote when the cancellation record costs more`, async () => {
    let cancels = 0;
    world = await startWorld({
      services: base => ({ ...base, async attestTask() { throw new Error("Offline"); } }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        if (containsInstruction(tx.messageBytes, getCancelTaskDiscriminatorBytes())) cancels++;
        return base.sendAndConfirm(tx, guard);
      } }),
    });
    if (currency === "USDC") await seed();
    const job = await approvedPost(world.wallet, { request: input.request,
      reward: currency === "USDC" ? parseUsdc("1")! : { usdCents: 30 } });
    expect(job.refundQuote).toContain(currency === "USDC" ? "1.00 USDC" : "0.003 SOL");
    const { svm } = world.sandbox.market, rent = svm.getRent(), record = () => world.sandbox.chain.getMinimumBalanceForRentExemption(getCreatorStatsSize());
    const before = await record();
    rent.lamportsPerByteYear += 2n;
    svm.setRent(rent);
    const extraRent = await record() - before;
    expect(extraRent).toBeGreaterThan(0n);
    await expect(world.wallet.refundJob(job.id, true)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    expect(cancels).toBe(0);
    const next = await world.wallet.getJob(job.id, true);
    expect(next.refundQuote).toContain(solText(BigInt(job.firstRecordCost!.lamports) + extraRent));
    expect(next.refundQuote).not.toBe(job.refundQuote);
    // Refreshing the displayed rent cannot raise the original signing limit.
    await expect(world.wallet.refundJob(job.id, true)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    expect(cancels).toBe(0);
  });

  it(`funded ${currency} post waits for the full cancel fee after a stall and recovers a lost reply once`, async () => {
    let available: bigint | undefined;
    let cancels = 0;
    world = await startWorld({
      services: base => ({ ...base, async attestTask() { throw new Error("Offline"); } }),
      chain: base => ({ ...base, transferFeeLamports: 55_000n, quoteFee: async () => 5234n,
        getBalance: address => available !== undefined && address === world.wallet.mainAddress
          ? Promise.resolve(available) : base.getBalance(address) }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        if (!containsInstruction(tx.messageBytes, getCancelTaskDiscriminatorBytes()))
          return base.sendAndConfirm(tx, guard);
        cancels++;
        await base.sendAndConfirm(tx, guard);
        available = undefined;
        throw new Error("Lost cancel reply");
      } }),
    });
    const job = await post();
    expect(job.refundQuote).toContain("0.000055 SOL");
    available = BigInt(job.firstRecordCost!.lamports) + 5233n;
    world.clock.now += 30 * 60_000;
    await world.wallet.tick();
    expect(cancels).toBe(0);
    expect((await world.wallet.getJob(job.id, true)).statusText).toBe(
      "Add 0.000000001 SOL to your main balance for the refund fee and any record rent.");
    available++;
    await world.wallet.tick();
    await refunded(job.id, job.task);
    expect(cancels).toBe(1);
  });

  it(`funded ${currency} hire leaves main-balance cancellation to the owner and sends once`, async () => {
    let cancels = 0;
    world = await startWorld({
      services: base => ({ ...base, async attestTask() { throw new Error("Offline"); } }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        if (containsInstruction(tx.messageBytes, getCancelTaskDiscriminatorBytes())) cancels++;
        return base.sendAndConfirm(tx, guard);
      } }),
    });
    const { wallet, listing } = world;
    const hire = async () => {
      if (currency === "USDC") { await seed(); return approveUsdcHire(); }
      const buyer = await wallet.createAgent("Buyer");
      const asked = await wallet.hire({ agentId: buyer.id, listing, request: "Write a poem about salt." }, true);
      return wallet.decideApproval(asked.approval!.id, true);
    };
    const job = await hire();
    expect(job).toMatchObject({ status: "starting", canRefund: true });
    expect(job.refundQuote).toContain(currency === "USDC" ? "1.000001 USDC" : "0.002 SOL");
    expect((await wallet.getJob(job.id, false, job.agentId)).canRefund).toBe(false);
    await expect(wallet.refundJob(job.id, false, job.agentId)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(cancels).toBe(0);
    const results = await Promise.all([wallet.refundJob(job.id, true), wallet.refundJob(job.id, true), wallet.tick()]);
    expect(results.slice(0, 2)).toMatchObject([{ status: "refunded" }, { status: "refunded" }]);
    expect(cancels).toBe(1);
    if (currency === "USDC") expect(await balance(wallet.mainAddress as Address)).toBe(10_000_000n);
  });

  it(`funded ${currency} post rechecks for a claim or missing task before a retry and cancel`, async () => {
    let task: string | null = null, claimed = false, missing = false, attempts = 0, sends = 0;
    world = await startWorld({
      services: base => ({ ...base, async attestTask() { attempts++; throw new Error("Offline"); } }),
      chain: base => ({ ...base, async readRawAccount(key) {
        const row = await base.readRawAccount(key);
        if (key !== task || !row) return row;
        if (missing) return null;
        if (!claimed) return row;
        const data = Uint8Array.from(row.data);
        data.set(getTaskEncoder().encode({ ...getTaskDecoder().decode(data), currentWorkers: 1, status: TaskStatus.InProgress }));
        return { ...row, data };
      } }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        if (task) sends++;
        return base.sendAndConfirm(tx, guard);
      } }),
    });
    const job = await post();
    task = job.task;
    expect(job.canRefund).toBe(true);
    missing = true;
    await world.wallet.tick();
    expect((await world.wallet.getJob(job.id, true)).canRefund).toBe(false);
    await expect(world.wallet.refundJob(job.id, true)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    missing = false;
    claimed = true;
    world.clock.now += 30 * 60_000;
    await world.wallet.tick();
    expect(await world.wallet.getJob(job.id, true)).toMatchObject({ canRefund: false, publicationVerified: false });
    await expect(world.wallet.refundJob(job.id, true)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect({ attempts, sends }).toEqual({ attempts: 1, sends: 0 });
    await stuck();
    claimed = false;
    await world.wallet.tick();
    await refunded(job.id, job.task);
    expect(attempts).toBe(1);
  });
}

const transfer = { asset: "USDC", amount: { units: "1000001" } } as const;
const withdrawal = { ...transfer, kind: "withdraw", to: outside } as const;

async function missingRefund() {
  const { wallet } = world;
  const recipient = await seed(1_000_001n);
  const job = await approvedPost(wallet, input);
  const task = job.task as Address;
  put(await ata(recipient), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 0n);
  await enable(false); // Exit rights survive delisting.
  await wallet.refundJob(job.id, true);
  await wallet.tick();
  expect(await outstandingCredit(world.sandbox.chain, task, recipient)).toBe(1_000_001n);
  return { task, recipient, units: "1000001" };
}

it("lists a missing-account refund after cleanup and collects it once with the approved SOL costs", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const request = await missingRefund();
  const { task, recipient } = request;
  const { book, vault } = await tokenFunds(task);
  expect((await facade.readTask(sandbox.chain.readRawAccount, task)).kind).toBe("closed");
  expect((await wallet.overview()).capabilities).toContain("usdc-credits");
  expect((await wallet.listActivity()).some(a => a.text.includes("Refund credited") && a.amount?.units === request.units)).toBe(true);
  expect(await wallet.listUsdcCredits()).toMatchObject([
    { task, recipient, credit: { mint: USDC, decimals: 6, units: "1000001" }, rentRefund: { lamports: "0" } },
  ]);
  const before = await world.balance(recipient);
  const custodyRent = await world.balance(book) + await world.balance(vault);
  const quote = await wallet.quoteCredit(request);
  expect(quote).toMatchObject({ kind: "collect", asset: "USDC", task, recipient, payer: recipient,
    credit: { units: request.units, mint: USDC, decimals: 6 }, createRecipientAccount: true,
    rent: { mint: null, lamports: "2039280" }, fee: { mint: null, lamports: "5000" },
    maximumDebit: { mint: null, lamports: "2044280" } });
  expect(await wallet.operationOutcome(quote.id)).toBeNull();
  expect(await world.balance(recipient)).toBe(before);
  expect(await balance(recipient)).toBe(0n);
  const [send, repeat] = await Promise.all([wallet.confirmTransfer(quote.id), wallet.confirmTransfer(quote.id)]);
  expect(send).toMatchObject({ state: "confirmed", collected: quote.credit });
  expect(repeat.signature).toBe(send.signature);
  expect(await balance(recipient)).toBe(1_000_001n);
  expect(await world.balance(recipient)).toBe(before + custodyRent - 2_044_280n);
  expect(await wallet.listUsdcCredits()).toEqual([]);
  expect(await sandbox.chain.readRawAccount(book)).toBeNull();
  expect(await sandbox.chain.readRawAccount(vault)).toBeNull();
  const { rows } = await wallet.readMoneyHistory();
  expect(rows).toEqual(expect.arrayContaining(["credited", "collected"].map(kind => expect.objectContaining({
    usdcCredits: [{ task, kind, amount: quote.credit }],
  }))));
  expect(rows.filter(r => r.signature === send.signature)).toMatchObject([{
    account: recipient, kind: "collection", usdcMovements: [{ task, kind: "credit collected", recipient, amount: quote.credit }],
  }]);
  expect(rows.flatMap(r => r.usdcCredits ?? []).filter(c => c.task === task)).toHaveLength(2);
  expect((await wallet.listActivity()).filter(a => a.signature === send.signature)).toHaveLength(1);
});

it.each(["before", "after"])("leaves the SOL of a post on its way alone when a credit was reviewed %s it", async reviewed => {
  let drop = false;
  world = await startWorld({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
    if (drop) throw new Error("Connection lost before reply");
    return base.sendAndConfirm(tx, guard);
  } }) });
  const { wallet } = world;
  const request = await missingRefund();
  const post = async () => (await wallet.quotePost({ request: "Write about hail.", reward: { usdCents: 50 } })).approval!;
  // Funding already includes the missing creator record and room for this job's fees.
  put((await findCreatorStatsPda({ authority: request.recipient }))[0], Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 0n);
  const floor = await world.sandbox.chain.getMinimumBalanceForRentExemption(0);
  const enough = BigInt((await post()).fromMain!.lamports) + FEE_HEADROOM_LAMPORTS + floor;
  put(request.recipient, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, enough);
  const approval = await post();
  const early = reviewed === "before" ? await wallet.quoteCredit(request) : null;
  drop = true;
  await wallet.decideApproval(approval.id, true);
  drop = false;
  const collect = () => early ? wallet.confirmTransfer(early.id) : wallet.quoteCredit(request);
  await expect(collect()).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  expect(await world.balance(request.recipient)).toBe(enough);
  put(request.recipient, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, enough + 2_044_280n);
  const quote = await wallet.quoteCredit(request);
  expect((await wallet.confirmTransfer(quote.id)).state).toBe("confirmed");
  expect(await balance(request.recipient)).toBe(1_000_001n);
});

it.each(["a pending claim", "the quoted balance"])("protects %s when the agent pays to collect its credit", async guard => {
  let drop = false, deliver: (() => Promise<unknown>) | undefined;
  const worker = await workingWorld({
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (drop) {
        deliver = () => base.sendAndConfirm(tx);
        throw new Error("Connection lost before reply");
      }
      return base.sendAndConfirm(tx, guard);
    } }),
    chain: base => ({ ...base, workOutcome: receipt => deliver ? Promise.resolve("pending") : base.workOutcome!(receipt) }),
  });
  world = worker.world;
  const { id, address: recipient, wallet } = worker;
  const { task } = await openJob(world, wallet, id, "USDC");
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  put(await ata(recipient), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 0n);
  await wallet.decideWork((await wallet.quoteWork(id, task, "release")).id, true);
  await wallet.close();
  const live = world.wallet = await world.reopen({ ownerGuard: true });
  await live.ownerGuard!.enroll(new Uint8Array(32).fill(7));
  await live.setEarn(id, true);
  const next = await world.sandbox.postOpenJob({ title: "A poem", instructions: "Write one line.", rewardLamports: 5_000_000n, deadlineSeconds: 7200 });
  await eventually(async () => (await live.openWork(id, 0, next.task).catch(() => null))?.jobs.length);
  const request = { task, recipient, units: "300000" };
  const early = await live.quoteCredit(request);
  expect(early.payer).toBe(recipient);
  if (guard === "the quoted balance") {
    const sol = await world.balance(recipient);
    put(recipient, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, sol - 1n);
    await expect(live.confirmTransfer(early.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    expect(await outstandingCredit(world.sandbox.chain, task as Address, recipient)).toBe(300_000n);
    world.sandbox.fund(recipient, 2n);
    expect((await live.confirmTransfer(early.id)).state).toBe("confirmed");
    expect(await balance(recipient)).toBe(300_000n);
    return;
  }
  const claim = await live.quoteWork(id, next.task, "claim");
  drop = true;
  await expect(live.decideWork(claim.id, true)).rejects.toThrow();
  drop = false;
  const take = await live.quoteTransfer({ kind: "reclaim", asset: "SOL", amount: "all", agentId: id });
  expect((await live.confirmTransfer(take.id)).state).toBe("confirmed");
  await expect(live.quoteCredit(request)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  await expect(live.confirmTransfer(early.id)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  await deliver!();
});

it("keeps a USDC credit listed through refusal, expiry, a changed fee and an unsafe account", async () => {
  let fee = 5_000n;
  world = await startWorld({ chain: base => ({ ...base, quoteFee: async () => fee }) });
  const { wallet } = world;
  const request = await missingRefund();
  const { recipient } = request;
  const quote = await wallet.quoteCredit(request);
  for (const patch of [{ recipient: outside }, { units: "1" }, { units: "0" }, { to: outside }, { asset: "SOL" }])
    await expect(wallet.quoteCredit({ ...request, ...patch })).rejects.toThrow();
  fee++;
  await expect(wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  fee--;
  put(await ata(recipient), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000n);
  const partial = await wallet.quoteCredit(request);
  put(await ata(recipient), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 999_999n);
  await expect(wallet.confirmTransfer(partial.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(partial.rent.lamports).toBe("1039280");
  await fund(recipient, 0n, 2);
  await expect(wallet.confirmTransfer(partial.id)).rejects.toThrow(/frozen/);
  const reassigned = Buffer.from((await world.sandbox.chain.readRawAccount(await ata(recipient)))!.data);
  reassigned[108] = 1;
  reassigned.set(key(outside), 32);
  put(await ata(recipient), reassigned);
  await expect(wallet.quoteCredit(request)).rejects.toThrow(/original owner/);
  await fund(recipient, 0n);
  const ready = await wallet.quoteCredit(request);
  expect(ready.createRecipientAccount).toBe(false);
  expect(ready.rent.lamports).toBe("0");
  put(await ata(recipient), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 2_039_280n);
  await expect(wallet.confirmTransfer(ready.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  await fund(recipient, 0n);
  world.clock.now += 121_000;
  await expect(wallet.confirmTransfer(ready.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(await wallet.pendingTransfers()).toEqual([]);
  put(recipient, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 5_000n);
  await expect(wallet.quoteCredit(request)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  expect(await wallet.listUsdcCredits()).toHaveLength(1);
  expect(await balance(recipient)).toBe(0n);
  put(recipient, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000_000n);
  const current = await wallet.quoteCredit(request);
  put(recipient, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 999_999_999n);
  await expect(wallet.confirmTransfer(current.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  world.sandbox.fund(recipient, 2n);
  expect((await wallet.confirmTransfer(current.id)).state).toBe("confirmed");
  expect(await balance(recipient)).toBe(1_000_001n);
});

it.each(["partly funded", "open"])("collects a credit when the recipient account is %s by confirmation", async state => {
  let fee = 5_001n;
  world = await startWorld({ chain: base => ({ ...base, transferFeeLamports: 5_002n, quoteFee: async () => fee }) });
  const request = await missingRefund(), { wallet } = world;
  const quote = await wallet.quoteCredit(request);
  if (state === "open") await fund(request.recipient, 0n);
  else put(await ata(request.recipient), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000n);
  fee++;
  await expect(wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  fee = 5_000n;
  expect((await wallet.confirmTransfer(quote.id)).state).toBe("confirmed");
  expect(await balance(request.recipient)).toBe(1_000_001n);
});

it.each(["failed", "lost reply", "status offline", "ledger changed"])("retains a USDC collection receipt after %s without sending again", async scenario => {
  let interrupt = false;
  let book: Address;
  let sends = 0;
  world = await startWorld({
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (!interrupt || !("instructions" in message) || !message.instructions.some(ix =>
          message.staticAccounts[ix.programAddressIndex] === program &&
          Buffer.from(ix.data ?? []).equals(Buffer.from(WITHDRAW_TOKEN_CREDIT_DISCRIMINATOR)))) return base.sendAndConfirm(tx, guard);
      sends++;
      if (scenario === "failed") await fund(world.wallet.mainAddress, 0n, 2);
      if (scenario === "ledger changed") {
        // The withdrawal takes the entire merged row. Simulate a change between signing and execution.
        const raw = (await world.sandbox.chain.readRawAccount(book))!;
        const data = Buffer.from(raw.data);
        data.writeBigUInt64LE(1_000_000n, 317);
        put(book, data, program, raw.lamports);
      }
      await base.sendAndConfirm(tx, guard);
      throw new Error("Lost reply");
    } }),
    chain: base => ({ ...base, async accountChanges(...args) {
      const page = await base.accountChanges!(...args);
      if (scenario !== "lost reply") return page;
      return { ...page, rows: page.rows.map(row => {
        if (!row.usdcCredits?.some(e => e.kind === "collected")) return row;
        const { usdcCredits, usdcMovements, ...withoutLogs } = row;
        return withoutLogs;
      }) };
    }, async reviewSendOutcome(receipt) {
      if (interrupt && scenario === "status offline") throw new Error("offline");
      return interrupt && scenario === "lost reply" ? "pending" : base.reviewSendOutcome!(receipt);
    } }),
  });
  const request = await missingRefund();
  book = (await tokenFunds(request.task)).book;
  const quote = await world.wallet.quoteCredit(request);
  interrupt = true;
  const first = await world.wallet.confirmTransfer(quote.id);
  await world.wallet.close();
  world.wallet = await world.reopen();
  const { wallet } = world;
  if (scenario === "failed" || scenario === "ledger changed") {
    expect(first.state).toBe("failed");
    expect(await wallet.listUsdcCredits()).toMatchObject([{ credit: { units: scenario === "failed" ? "1000001" : "1000000" } }]);
    expect((await wallet.confirmTransfer(quote.id)).state).toBe("failed");
    if (scenario === "ledger changed") {
      expect(await world.sandbox.chain.readRawAccount(await ata(request.recipient))).toBeNull();
      await expect(wallet.quoteCredit(request)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    }
  } else {
    expect(first.state).toBe("pending");
    expect(await wallet.pendingTransfers()).toMatchObject([{ quote, outcome: { signature: first.signature, canRetry: false } }]);
    expect((await wallet.confirmTransfer(quote.id)).state).toBe("pending");
    if (scenario === "lost reply") {
      const indexed = (await wallet.readMoneyHistory()).rows.filter(row => row.signature === first.signature);
      expect(indexed).toHaveLength(1);
      expect(indexed[0]!.usdcCredits).toBeUndefined();
    }
    interrupt = false;
    expect(await wallet.operationOutcome(quote.id)).toMatchObject({ state: "confirmed", collected: quote.credit });
    if (scenario === "lost reply") expect(wallet.moneyHistory().rows.filter(row => row.signature === first.signature))
      .toMatchObject([{ account: request.recipient, usdcCredits: [{ kind: "collected", task: request.task, amount: quote.credit }] }]);
    expect(await wallet.listUsdcCredits()).toEqual([]);
    expect(await balance(request.recipient)).toBe(1_000_001n);
  }
  expect(sends).toBe(1);
});

it("finds the agent's deposit credit on an active task after the claim was released", async () => {
  const { eventually, setEarnWithApproval } = await import("./harness.js");
  world = await startWorld({ earn: {
    chosenRoomEnabled: () => true, pollIntervalMs: 100,
    executor: { argv: reportArgv, jobRoom: true, isolatedJobRoom: true, mode: "sandboxed", timeoutMs: 10_000, envAllowlist: [] },
  } });
  const main = await seed();
  const { wallet, sandbox } = world;
  const worker = await wallet.createAgent("Writer");
  const recipient = worker.address as Address;
  wallet.chooseWork(worker.id, true);
  await fund(recipient, 300_000n);
  await wallet.fundAgent(worker.id, { usdCents: 2000 });
  await setEarnWithApproval(wallet, worker.id, true);
  const task = (await approvedPost(wallet, input)).task as Address;
  await eventually(async () => (await wallet.openWork(worker.id).catch(() => null))?.jobs.some(row => row.task === task));
  await wallet.decideWork((await wallet.quoteWork(worker.id, task, "claim")).id, true);
  await eventually(async () => (await wallet.openWork(worker.id)).held?.canSubmit);
  put(await ata(recipient), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 0n);
  await wallet.decideWork((await wallet.quoteWork(worker.id, task, "release")).id, true);
  expect((await wallet.openWork(worker.id)).held).toBeNull();
  expect(await outstandingCredit(sandbox.chain, task, recipient)).toBe(300_000n);
  expect(await wallet.listUsdcCredits()).toMatchObject([{ task, recipient, credit: { units: "300000" } }]);
  const before = await world.balance(recipient);
  const quote = await wallet.quoteCredit({ task, recipient, units: "300000" });
  expect(quote.payer).toBe(main);
  const collected = await wallet.confirmTransfer(quote.id);
  expect(collected.state).toBe("confirmed");
  const rows = (await wallet.readMoneyHistory()).rows.filter(row => row.signature === collected.signature);
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.account === main)).toMatchObject({ payerFee: quote.fee.lamports });
  expect(rows.find(row => row.account === recipient)).toMatchObject({
    tokenDelta: quote.credit, usdcCredits: [{ task, kind: "collected", amount: quote.credit }],
    usdcMovements: [{ task, kind: "credit collected", recipient, amount: quote.credit }],
  });
  expect(rows.flatMap(row => row.usdcCredits ?? [])).toHaveLength(1);
  expect(rows.flatMap(row => row.usdcMovements ?? [])).toHaveLength(1);
  expect(await world.balance(recipient)).toBe(before);
  expect(await balance(recipient)).toBe(300_000n);
  expect(await wallet.listUsdcCredits()).toEqual([]);
  expect((await wallet.overview()).agents[0]?.usdcEarned?.units).toBe("0");
}, 30_000);

it.each(["SOL", "USDC"])("reports only a verified failed %s fee and never repeats the transfer", async asset => {
  let sends = 0, simulateFailure = false;
  world = await startWorld({ transport: base => ({
    ...base, async sendAndConfirm(tx, guard) {
      if (!simulateFailure) return base.sendAndConfirm(tx, guard);
      sends++;
      throw new AgencError("No reply", { signature: getSignatureFromTransaction(tx) });
    },
  }) });
  const { wallet, sandbox } = world;
  const owner = await seed();
  const quote = await wallet.quoteTransfer(asset === "USDC" ? withdrawal :
    { kind: "withdraw", asset: "SOL", amount: { lamports: "1000000" }, to: outside });
  sandbox.chain.reviewSendOutcome = async () => "pending";
  simulateFailure = true;
  const pending = await wallet.confirmTransfer(quote.id);
  expect(pending.state).toBe("pending");
  expect(pending.actualFee).toBeUndefined();
  sandbox.chain.reviewSendOutcome = async () => "failed";
  const change = { failed: true, delta: "-5300", payerFee: "5300", at: null, externalSender: null, account: owner };
  sandbox.chain.accountChange = async () => ({ ...change, signature: "another" });
  expect((await wallet.operationOutcome(quote.id))?.actualFee).toBeUndefined();
  sandbox.chain.accountChange = async () => ({ ...change, signature: pending.signature });
  expect(await wallet.confirmTransfer(quote.id)).toMatchObject({
    state: "failed", actualFee: { lamports: "5300", mint: null }, signature: pending.signature,
  });
  expect(sends).toBe(1);
});

for (const kind of ["fund", "reclaim", "withdraw"] as const) {
  it.each([true, false])(`moves exact USDC for ${kind} with recipient ATA present=%s`, async present => {
    let probes = 0;
    world = await startWorld({ chain: base => ({ ...base, async quoteFee(payer, instructions) {
      expect(payer).toBe(main);
      expect(onlyPlainTransfers(instructions)).toBe(true);
      expect(instructions.map(ix => ix.programAddress).slice(0, -1)).toEqual(present ? [SPL] : [ASSOCIATED, SPL]);
      if (!present) {
        expect([...instructions[0]!.data!]).toEqual([1]);
        expect(instructions[0]!.accounts![0]!.address).toBe(main);
      }
      const ix = instructions.at(-2)!;
      expect([...ix.data!]).toEqual([12, 65, 66, 15, 0, 0, 0, 0, 0, 6]);
      expect(ix.accounts!.map(a => a.address)).toEqual([await ata(sender), USDC, await ata(recipient), sender]);
      probes++;
      return fee;
    } }) });
    const { wallet, sandbox } = world;
    const main = await seed();
    const agent = await wallet.createAgent("Writer");
    const address = agent.address as Address;
    const sender = kind === "reclaim" ? address : main;
    const recipient = kind === "withdraw" ? outside : kind === "fund" ? address : main;
    if (kind === "reclaim") {
      await fund(sender, 10_000_000n);
      if (!present) put(await ata(main), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 0n);
    }
    if (present) await fund(recipient, 7n);
    const before = await world.balance(main);
    const rent = present ? 0n : await sandbox.chain.getMinimumBalanceForRentExemption(165);
    const fee = sandbox.chain.transferFeeLamports * (kind === "reclaim" ? 2n : 1n);
    const debit = rent + fee;
    const request: TransferRequest = kind === "withdraw" ? withdrawal : { ...transfer, kind, agentId: agent.id };
    const q = await wallet.quoteTransfer(request);
    expect(q).toMatchObject({ asset: "USDC", kind, payer: sender, recipient, createRecipientAccount: !present,
      credit: { mint: USDC, decimals: 6, units: "1000001", usdCents: null }, retained: { units: "8999999" },
      feePayer: main, feeNote: "Fees and rent use SOL.",
      fee: { mint: null, lamports: String(fee) }, rent: { lamports: String(rent) },
      maximumDebit: { mint: null, lamports: String(debit) }, retainedSol: { lamports: String(before - debit) } });
    expect(await balance(sender)).toBe(10_000_000n);
    const outcome = await wallet.confirmTransfer(q.id);
    expect(outcome).toMatchObject({ asset: "USDC", state: "confirmed", fee: String(fee) });
    expect((await wallet.confirmTransfer(q.id)).signature).toBe(outcome.signature);
    expect(probes).toBe(2);
    expect(await balance(sender)).toBe(8_999_999n);
    expect(await balance(recipient)).toBe(present ? 1_000_008n : 1_000_001n);
    expect(await world.balance(main)).toBe(before - debit);
    expect(await world.balance(address)).toBe(0n);
    const history = (await wallet.listActivity()).filter(a => a.signature === outcome.signature);
    expect(history).toHaveLength(1);
    expect(formatMoney(history[0]!.amount!)).toBe("1.000001 USDC");
    for (let pass = 0; pass < 2; pass++) {
      const rows = (await wallet.readMoneyHistory()).rows.filter(row => row.signature === outcome.signature);
      expect(rows).toHaveLength(kind === "withdraw" ? 1 : 2);
      expect(rows.find(row => row.account === sender)?.tokenDelta?.units).toBe("-1000001");
      if (kind !== "withdraw") expect(rows.find(row => row.account === recipient)?.tokenDelta?.units).toBe("1000001");
      expect(rows.find(row => row.account === main)).toMatchObject({ delta: String(-debit), payerFee: String(fee) });
    }
  });
}

/** An agent with USDC and SOL of its own, as one that is paid straight into its wallet has. */
async function ownPurse(units: bigint, lamports: bigint) {
  world = await startWorld();
  const main = await seed();
  const agent = await world.wallet.createAgent("Writer"), address = agent.address as Address;
  await fund(address, units);
  put(address, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, lamports);
  const rent = await world.sandbox.chain.getMinimumBalanceForRentExemption(165), floor = await world.sandbox.chain.getMinimumBalanceForRentExemption(0);
  return { ...world, main, agent, address, rent, floor, fee: world.sandbox.chain.transferFeeLamports };
}

it.each([true, false])("sends USDC out of an agent's own wallet, which pays for it itself, with recipient ATA present=%s", async present => {
  const { wallet, main, agent, address, rent, fee } = await ownPurse(10_000_000n, 20_000_000n);
  if (present) await fund(outside, 7n);
  const before = await world.balance(main), debit = fee + (present ? 0n : rent);
  const q = await wallet.quoteTransfer({ ...withdrawal, agentId: agent.id });
  expect(q).toMatchObject({ asset: "USDC", kind: "withdraw", payer: address, recipient: outside, feePayer: address, createRecipientAccount: !present,
    credit: { units: "1000001" }, retained: { units: "8999999" }, fee: { lamports: String(fee) }, maximumDebit: { lamports: String(debit) },
    retainedSol: { lamports: String(20_000_000n - debit) } });
  const outcome = await wallet.confirmTransfer(q.id);
  expect(outcome.state).toBe("confirmed");
  expect((await wallet.confirmTransfer(q.id)).signature).toBe(outcome.signature);
  expect([await balance(address), await balance(outside)]).toEqual([8_999_999n, present ? 1_000_008n : 1_000_001n]);
  expect([await world.balance(address), await world.balance(main)]).toEqual([20_000_000n - debit, before]);
  expect((await wallet.listActivity()).filter(row => row.signature === outcome.signature).map(row => row.text)).toEqual(["Sent money out of Writer's wallet."]);
});

it("keeps the way out for an agent's USDC when it sends all of its SOL", async () => {
  const { wallet, main, agent, address, rent, floor, fee } = await ownPurse(5_000_000n, 20_000_000n);
  const before = await world.balance(main);
  const send = await wallet.quoteTransfer({ kind: "withdraw", asset: "SOL", agentId: agent.id, to: outside, amount: "all" });
  expect(send).toMatchObject({ payer: address, retained: { lamports: String(floor + fee + rent) }, reserveNote: `Keeps ${exactAmount(send.retained)} so its USDC can still be sent.` });
  expect((await wallet.confirmTransfer(send.id)).state).toBe("confirmed");
  const move = await wallet.quoteTransfer({ ...withdrawal, agentId: agent.id, amount: { units: "5000000" } });
  expect((await wallet.confirmTransfer(move.id)).state).toBe("confirmed");
  expect([await world.balance(address), await balance(outside), await world.balance(main)]).toEqual([floor, 5_000_000n, before]);
  // Nothing is left to keep SOL for, so the rest can go as well.
  expect(await wallet.quoteTransfer({ kind: "withdraw", asset: "SOL", agentId: agent.id, to: outside, amount: "all" })).toMatchObject({
    credit: { lamports: String(floor - fee) }, retained: { lamports: "0" } });
});

it("refuses to send out of an agent's wallet what it does not have, and to an address of this wallet", async () => {
  const { wallet, main, agent } = await ownPurse(1_000_000n, 900_000n);
  const from = { ...withdrawal, agentId: agent.id };
  await expect(wallet.quoteTransfer(from)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY", message: "Writer has less USDC than that." });
  await expect(wallet.quoteTransfer({ ...from, amount: { units: "1000000" } })).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY",
    message: "Writer needs more SOL for the network fee, for the recipient's USDC account and its reserve." });
  await expect(wallet.quoteTransfer({ ...from, to: main })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(wallet.quoteTransfer({ ...from, agentId: "nobody" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(wallet.quoteTransfer({ ...from, agentId: "" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("keeps enough for a new USDC account after sending all SOL, including for a legacy request", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const main = await seed();
  const all = { kind: "withdraw", to: outside, amount: "all" } as const;
  const floor = await sandbox.chain.getMinimumBalanceForRentExemption(0);
  const reserve = floor + sandbox.chain.transferFeeLamports + await sandbox.chain.getMinimumBalanceForRentExemption(165);
  const quote = await wallet.quoteTransfer(all);
  expect(quote).toMatchObject({ asset: "SOL", retained: { lamports: String(reserve) },
    reserveNote: `Keeps ${exactAmount(quote.retained)} so you can still move your USDC.` });
  expect((await wallet.confirmTransfer(quote.id)).state).toBe("confirmed");
  expect(await world.balance(main)).toBe(reserve);
  const move = await wallet.quoteTransfer({ ...withdrawal, amount: { units: "10000000" } });
  expect(move).toMatchObject({ createRecipientAccount: true, retainedSol: { lamports: String(floor) } });
  expect((await wallet.confirmTransfer(move.id)).state).toBe("confirmed");
  expect(await world.balance(main)).toBe(floor);
  expect(await balance(outside)).toBe(10_000_000n);
});

it.each([0n, 890_000n])("sends all SOL then takes back Writer's 5 USDC with %s lamports at the main USDC address", async prefunded => {
  world = await startWorld({ mainLamports: 50_000_000n });
  const { wallet, sandbox } = world;
  const main = await seed(null);
  const writer = await wallet.createAgent("Writer");
  await fund(writer.address as Address, 5_000_000n);
  const destination = await ata(main);
  if (prefunded) put(destination, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, prefunded);
  const floor = await sandbox.chain.getMinimumBalanceForRentExemption(0);
  const rent = await sandbox.chain.getMinimumBalanceForRentExemption(165);
  const fee = 10_000n;
  const send = await wallet.quoteTransfer({ kind: "withdraw", to: outside, amount: "all" });
  expect(send).toMatchObject({
    retained: { lamports: String(floor + fee + rent) },
    reserveNote: `Keeps ${exactAmount(send.retained)} in your main balance so you can take back your agents' USDC.`,
  });
  expect((await wallet.confirmTransfer(send.id)).state).toBe("confirmed");
  expect(await world.balance(main)).toBe(floor + fee + rent);
  const back = await wallet.quoteTransfer({ kind: "reclaim", asset: "USDC", agentId: writer.id, amount: { units: "5000000" } });
  expect(back).toMatchObject({ feePayer: main, createRecipientAccount: true,
    fee: { lamports: String(fee) }, rent: { lamports: String(rent - prefunded) } });
  expect((await wallet.confirmTransfer(back.id)).state).toBe("confirmed");
  expect(await world.balance(main)).toBe(floor + prefunded);
  expect(await world.balance(writer.address)).toBe(0n);
  expect(await balance(main)).toBe(5_000_000n);
  expect(await balance(writer.address as Address)).toBe(0n);
  expect((await sandbox.chain.readRawAccount(destination))?.owner).toBe(SPL);
});

it.each(["withdraw", "fund"] as const)("rechecks all agents in one batch for an all-SOL %s, including the second signature only once", async kind => {
  const batches: (readonly Address[])[] = [];
  const maxFee = 55_000n;
  world = await startWorld({ chain: base => ({ ...base, transferFeeLamports: maxFee,
    quoteFee: async () => 5_000n,
    async readRawAccounts(keys) {
      batches.push(keys);
      return base.readRawAccounts(keys);
    },
  }) });
  const { wallet, sandbox } = world;
  const main = await seed(0n); // An initialized, empty account needs no rent.
  const editor = await wallet.createAgent("Editor");
  const writer = await wallet.createAgent("Writer");
  const request: TransferRequest = kind === "fund" ? { kind, agentId: editor.id, amount: "all" }
    : { kind, to: outside, amount: "all" };
  batches.length = 0;
  const old = await wallet.quoteTransfer(request);
  await fund(writer.address as Address, 5_000_000n);
  await expect(wallet.confirmTransfer(old.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(await wallet.operationOutcome(old.id)).toBeNull();
  await fund(editor.address as Address, 1n);
  const next = await wallet.quoteTransfer(request);
  expect(next.retained.lamports).toBe(String(await sandbox.chain.getMinimumBalanceForRentExemption(0) + maxFee + 5_000n));
  expect((await wallet.confirmTransfer(next.id)).state).toBe("confirmed");
  expect(await world.balance(main)).toBe(BigInt(next.retained.lamports));
  expect(batches).toHaveLength(4);
  for (const keys of batches) {
    expect(keys).toEqual(expect.arrayContaining([main, next.recipient, await ata(main),
      await ata(editor.address as Address), await ata(writer.address as Address)]));
    expect(new Set(keys).size).toBe(keys.length);
  }
});

it("keeps enough for either next move when both main and an agent have USDC", async () => {
  world = await startWorld();
  const { wallet } = world;
  const main = await seed();
  const writer = await wallet.createAgent("Writer");
  const request = { kind: "withdraw", to: outside, amount: "all" } as const;
  const sending = await wallet.quoteTransfer(request);
  await fund(writer.address as Address, 1_000_001n);
  const combined = await wallet.quoteTransfer(request);
  expect(combined).toMatchObject({ retained: sending.retained,
    reserveNote: `Keeps ${exactAmount(combined.retained)} in your main balance to send USDC or take it back from your agents.` });
  expect((await wallet.confirmTransfer(combined.id)).state).toBe("confirmed");
  const back = await wallet.quoteTransfer({ ...transfer, kind: "reclaim", agentId: writer.id });
  expect((await wallet.confirmTransfer(back.id)).state).toBe("confirmed");
  expect(await balance(main)).toBe(11_000_001n);
});

it("takes all SOL back from an idle agent and can still take back its USDC", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const main = await seed(0n);
  const agent = await wallet.createAgent("Writer");
  const address = agent.address as Address;
  sandbox.fund(address, 50_000_000n);
  await fund(address, 1_000_001n);
  const sol = await wallet.quoteTransfer({ kind: "reclaim", agentId: agent.id, amount: "all" });
  expect(sol.retained.lamports).toBe("0");
  expect(sol).not.toHaveProperty("reserveNote");
  expect((await wallet.confirmTransfer(sol.id)).state).toBe("confirmed");
  expect(await world.balance(address)).toBe(0n);
  const back = await wallet.quoteTransfer({ ...transfer, kind: "reclaim", agentId: agent.id });
  expect((await wallet.confirmTransfer(back.id)).state).toBe("confirmed");
  expect(await balance(main)).toBe(1_000_001n);
});

it("shows frozen USDC and refuses its transfer without blocking SOL or reserving any of it", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const main = await seed();
  const agent = await wallet.createAgent("Writer");
  const writer = agent.address as Address;
  const pending = await wallet.quoteTransfer(withdrawal);
  await fund(main, 10_000_000n, 2);
  await fund(writer, 5_000_000n, 2);
  const view = await wallet.overview({ fresh: true });
  expect(view.main.usdcBalance?.units).toBe("10000000");
  expect(view.agents[0]!.usdcBalance?.units).toBe("5000000");
  expect(view.main).toMatchObject({ usdcFrozen: true });
  expect(view.agents[0]).toMatchObject({ usdcFrozen: true });
  const frozen = "This USDC account is frozen.";
  await expect(wallet.confirmTransfer(pending.id)).rejects.toThrow(frozen);
  await expect(wallet.quoteTransfer(withdrawal)).rejects.toThrow(frozen);
  await expect(wallet.quoteTransfer({ ...transfer, kind: "reclaim", agentId: agent.id })).rejects.toThrow(frozen);
  sandbox.fund(writer, 5_000_000n);
  const reclaim = await wallet.quoteTransfer({ kind: "reclaim", agentId: agent.id, amount: "all" });
  expect(reclaim.retained.lamports).toBe("0");
  expect((await wallet.confirmTransfer(reclaim.id)).state).toBe("confirmed");
  const send = await wallet.quoteTransfer({ kind: "withdraw", to: outside, amount: "all" });
  expect(send.retained.lamports).toBe("0");
  expect(send).not.toHaveProperty("reserveNote");
  expect((await wallet.confirmTransfer(send.id)).state).toBe("confirmed");
  expect(await world.balance(main)).toBe(0n);
});

it("rechecks all SOL against a new USDC deposit and refuses an unreadable batch", async () => {
  let offline = false;
  const batches: (readonly Address[])[] = [];
  world = await startWorld({ chain: base => ({ ...base, async readRawAccounts(keys) {
    if (keys.includes(USDC)) {
      batches.push(keys);
      if (offline) throw new Error("offline");
    }
    return base.readRawAccounts(keys);
  } }) });
  const main = await seed();
  const { wallet } = world;
  const all = { asset: "SOL", kind: "withdraw", to: outside, amount: "all" } as const;
  await fund(main, 0n);
  const quote = await wallet.quoteTransfer(all);
  expect(quote.retained.lamports).toBe("0");
  await fund(main, 1n);
  await expect(wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(batches).toHaveLength(2);
  for (const keys of batches) expect(keys).toEqual(expect.arrayContaining([main, outside, await ata(main)]));
  offline = true;
  await expect(wallet.quoteTransfer(all)).rejects.toMatchObject({ code: "NETWORK" });
  await expect(wallet.quoteTransfer(withdrawal)).rejects.toMatchObject({ code: "NETWORK" });
  expect((await wallet.overview()).offline).toBe(true);
  expect(await wallet.operationOutcome(quote.id)).toBeNull();
});

it("keeps the existing job reserve as well as a future USDC send", async () => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  await approvedPost(wallet, { request: "Write a haiku about a lighthouse.", reward: { usdCents: 5 } });
  const all = { kind: "withdraw", asset: "SOL", to: outside, amount: "all" } as const;
  const busy = await wallet.quoteTransfer(all);
  await seed();
  const quote = await wallet.quoteTransfer(all);
  expect(BigInt(quote.retained.lamports) - BigInt(busy.retained.lamports)).toBe(
    sandbox.chain.transferFeeLamports + await sandbox.chain.getMinimumBalanceForRentExemption(165));
  expect(quote).toMatchObject({ reserveNote: `Keeps ${exactAmount(quote.retained)} so you can still move your USDC.` });
  await wallet.confirmTransfer(quote.id);
  const move = await wallet.quoteTransfer(withdrawal);
  expect(move).toMatchObject({ retainedSol: { lamports: busy.retained.lamports } });
});

it("keeps the job reserve through a take-back and names the full amount on the SOL quote", async () => {
  world = await startWorld();
  const { wallet } = world;
  const main = await seed(0n);
  const writer = await wallet.createAgent("Writer");
  await approvedPost(wallet, { request: "Write a haiku about a lighthouse.", reward: { usdCents: 5 } });
  const all = { kind: "withdraw", to: outside, amount: "all" } as const;
  const busy = await wallet.quoteTransfer(all);
  await fund(writer.address as Address, 1_000_001n);
  const send = await wallet.quoteTransfer(all);
  expect(send).toMatchObject({ retained: { lamports: String(BigInt(busy.retained.lamports) + 10_000n) },
    reserveNote: `Keeps ${exactAmount(send.retained)} in your main balance so you can take back your agents' USDC.` });
  expect((await wallet.confirmTransfer(send.id)).state).toBe("confirmed");
  const back = await wallet.quoteTransfer({ ...transfer, kind: "reclaim", agentId: writer.id });
  expect((await wallet.confirmTransfer(back.id)).state).toBe("confirmed");
  expect(await world.balance(main)).toBe(BigInt(busy.retained.lamports));
});

it("accepts only missing or empty System wallets for a USDC recipient", async () => {
  world = await startWorld();
  await seed();
  const { wallet } = world;
  const quote = await wallet.quoteTransfer(withdrawal);
  for (const [owner, size] of [
    ["Stake11111111111111111111111111111111111111", 200],
    ["Vote111111111111111111111111111111111111111", 0],
    [SYSTEM_PROGRAM_ADDRESS, 80],
  ] as const) {
    put(outside, Buffer.alloc(size), owner as Address);
    await expect(wallet.quoteTransfer(withdrawal)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  put(outside, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS);
  expect((await wallet.quoteTransfer(withdrawal)).recipient).toBe(outside);
});

it("rechecks USDC, SOL rent, fee and account state before an owner transfer", async () => {
  let fee = 5_000n;
  world = await startWorld({ chain: base => ({ ...base, quoteFee: async () => fee }) });
  const { wallet } = world;
  const main = await seed();
  const quote = await wallet.quoteTransfer(withdrawal);
  fee++;
  await expect(wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  fee--;
  await fund(main, 9_999_999n);
  await expect(wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  await fund(main, 10_000_001n);
  await fund(outside, 7n);
  expect((await wallet.confirmTransfer(quote.id)).state).toBe("confirmed");
  expect(await balance(outside)).toBe(1_000_008n);
  expect(await balance(main)).toBe(9_000_000n);
  await fund(main, 10_000_000n);
  const next = await wallet.quoteTransfer(withdrawal);
  await fund(main, 1_000_000n);
  await expect(wallet.confirmTransfer(next.id)).rejects.toThrow(/enough USDC/);
  await expect(wallet.quoteTransfer(withdrawal)).rejects.toThrow(/enough USDC/);
  await fund(main, 10_000_000n);
  await fund(outside, 0n, 2);
  await expect(wallet.confirmTransfer(next.id)).rejects.toThrow(/frozen/);
  expect(await wallet.operationOutcome(next.id)).toBeNull();
  expect(await balance(main)).toBe(10_000_000n);
});

it("retains SOL for fees and only charges the missing part of the ATA rent", async () => {
  world = await startWorld();
  await seed();
  const rent = await world.sandbox.chain.getMinimumBalanceForRentExemption(165);
  const address = await ata(outside);
  put(address, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, rent - 1n);
  const quote = await world.wallet.quoteTransfer(withdrawal);
  expect(quote).toMatchObject({ createRecipientAccount: true, rent: { lamports: "1" } });
  put(address, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, rent - 2n);
  await expect(world.wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  put(address, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, rent);
  const fresh = await world.wallet.quoteTransfer(withdrawal);
  expect(fresh).toMatchObject({ createRecipientAccount: true, rent: { lamports: "0" } });
  expect((await world.wallet.confirmTransfer(quote.id)).state).toBe("confirmed");
  expect(await balance(outside)).toBe(1_000_001n);
});

it.each(["withdraw", "reclaim"] as const)("keeps a pending USDC %s bound to its receipt after restart", async kind => {
  let interrupted = false;
  world = await startWorld({
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (interrupted) throw new Error("Lost connection");
      return base.sendAndConfirm(tx, guard);
    } }),
    chain: base => ({ ...base, reviewSendOutcome: receipt =>
      interrupted ? Promise.resolve("pending") : base.reviewSendOutcome!(receipt) }),
  });
  const main = await seed();
  const agent = await world.wallet.createAgent("Writer");
  const source = kind === "reclaim" ? agent.address as Address : main;
  const request = kind === "reclaim" ? { ...transfer, kind, agentId: agent.id } as const : withdrawal;
  if (kind === "reclaim") await fund(source, 10_000_000n);
  const quote = await world.wallet.quoteTransfer(request);
  interrupted = true;
  const pending = await world.wallet.confirmTransfer(quote.id);
  expect(pending).toMatchObject({ asset: "USDC", state: "pending" });
  await world.wallet.close();
  world.wallet = await world.reopen();
  expect(await world.wallet.pendingTransfers()).toMatchObject([
    { quote, outcome: { asset: "USDC", signature: pending.signature, state: "pending" } },
  ]);
  await expect(world.wallet.quoteTransfer(withdrawal)).rejects.toThrow(/awaiting confirmation/);
  await expect(world.wallet.quoteTransfer(request)).rejects.toThrow(/awaiting confirmation/);
  interrupted = false;
  const twice = await Promise.all([world.wallet.confirmTransfer(quote.id), world.wallet.confirmTransfer(quote.id)]);
  for (const result of twice) expect(result).toMatchObject({ asset: "USDC", signature: pending.signature, state: "confirmed" });
  expect(await balance(source)).toBe(8_999_999n);
  expect(await balance(kind === "reclaim" ? main : outside)).toBe(kind === "reclaim" ? 11_000_001n : 1_000_001n);
});

it.each([["fee", 1_000_000n], ["rent", 1_500_000n]] as const)(
  "refuses insufficient SOL for the %s before dispatch", async (why, mainLamports) => {
    world = await startWorld({ mainLamports, chain: base => ({ ...base,
      getMinimumBalanceForRentExemption: async size => size === 0 ? 1_000_000n : 2_000_000n,
    }) });
    await seed();
    await expect(world.wallet.quoteTransfer(withdrawal)).rejects.toThrow(new RegExp("SOL.*" + why));
  },
);

it("refuses self sends, malformed amounts, mixed assets and a mint with the wrong decimals", async () => {
  world = await startWorld();
  const main = await seed();
  const agent = await world.wallet.createAgent("Writer");
  for (const to of [main, agent.address, await ata(main), "11111111111111111111111111111112", "bad"])
    await expect(world.wallet.quoteTransfer({ ...withdrawal, to })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  put(outside, Buffer.alloc(165));
  await expect(world.wallet.quoteTransfer(withdrawal)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  put(outside, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS);
  for (const patch of [{ asset: "XYZ" }, { asset: undefined }, { asset: "SOL" }, { amount: "all" },
      { amount: { usdCents: 2 } }, { amount: { units: "1", lamports: "1" } },
      ...[1, "0", "01", "1.1", "1e2", "-1", "18446744073709551616"].map(units => ({ amount: { units } }))])
    await expect(world.wallet.quoteTransfer({ ...withdrawal, ...patch } as TransferRequest)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const mint = Buffer.alloc(82);
  mint[44] = 9;
  mint[45] = 1;
  put(USDC, mint);
  await expect(world.wallet.quoteTransfer(withdrawal)).rejects.toThrow(/USDC accounts/);
});

it("checks the agent's USDC before the main wallet's SOL on a return", async () => {
  world = await startWorld();
  const main = await seed();
  const { wallet } = world;
  const agent = await wallet.createAgent("Writer");
  await fund(agent.address as Address, 1_000_001n);
  const request = { ...transfer, kind: "reclaim", agentId: agent.id } as const;
  const quote = await wallet.quoteTransfer(request);
  const floor = await world.sandbox.chain.getMinimumBalanceForRentExemption(0);
  put(main, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, floor + 9_999n); // One lamport short of two signatures.
  await fund(agent.address as Address, 1_000_000n);
  await expect(wallet.quoteTransfer(request)).rejects.toThrow(/too much to give back.*Writer.*USDC/);
  await expect(wallet.confirmTransfer(quote.id)).rejects.toThrow(/too much to give back.*Writer.*USDC/);
  await fund(agent.address as Address, 1_000_001n);
  await expect(wallet.confirmTransfer(quote.id)).rejects.toThrow(/main balance.*SOL.*fee/);
  expect(await balance(agent.address as Address)).toBe(1_000_001n);
  expect(await wallet.operationOutcome(quote.id)).toBeNull();
});

it("names the main balance when its USDC account needs rent and treats a prefunded source as empty", async () => {
  world = await startWorld({ mainLamports: 1_500_000n });
  const main = await seed(null);
  const { wallet } = world;
  const agent = await wallet.createAgent("Writer");
  const address = agent.address as Address;
  const request = { ...transfer, kind: "reclaim", agentId: agent.id } as const;
  await fund(address, 1_000_001n);
  await expect(wallet.quoteTransfer(request)).rejects.toThrow(
    "Your main balance needs more SOL for the network fee and the rent of its USDC account.");
  await fund(main, 0n);
  const quote = await wallet.quoteTransfer(request);
  put(await ata(address), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 890_000n);
  await expect(wallet.confirmTransfer(quote.id)).rejects.toThrow(/too much to give back.*Writer.*USDC/);
  await expect(wallet.quoteTransfer(request)).rejects.toThrow(/too much to give back.*Writer.*USDC/);
  put(await ata(main), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 890_000n);
  await expect(wallet.quoteTransfer(withdrawal)).rejects.toThrow("There is not enough USDC in your main balance.");
  expect((await wallet.overview()).offline).toBe(false);
});

it.each(["reopen", "fresh"])("refreshes a zero agent ATA after an external deposit on %s", async mode => {
  world = await startWorld();
  const { wallet } = world;
  const agent = await wallet.createAgent("Writer");
  wallet.setPolls({ visible: true, looking: true });
  expect((await wallet.overview({ fresh: true })).agents[0]!.usdcBalance?.units).toBe("0");
  if (mode === "reopen") wallet.setPolls({ visible: false, looking: false });
  await fund(agent.address as Address, 28_410_000n);
  if (mode === "reopen") {
    await wallet.overview({ fresh: true }); // An explicit refresh also reads tokens before presence arrives.
    wallet.setPolls({ visible: true, looking: true });
  }
  const overview = await wallet.overview({ fresh: mode === "fresh" });
  expect(overview.capabilities).toContain("usdc-transfers");
  expect(formatMoney(overview.agents[0]!.usdcBalance!)).toBe("28.41 USDC");
});

it("reclaims a token balance without changing the agent's spending policy or charging its allowance", async () => {
  world = await startWorld();
  const { wallet } = world;
  const main = await seed();
  const agent = await wallet.createAgent("Writer");
  const policy = { askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } };
  await wallet.setPolicy(agent.id, policy);
  await enable(false); // The job allowlist does not control the owner's transfers.
  const move = async (kind: "fund" | "reclaim") =>
    wallet.confirmTransfer((await wallet.quoteTransfer({ ...transfer, kind, agentId: agent.id })).id);
  await move("fund");
  const before = await world.balance(main);
  await move("reclaim");
  expect(before - await world.balance(main)).toBe(10_000n);
  expect(await world.balance(agent.address)).toBe(0n);
  await expect(move("reclaim")).rejects.toThrow(/Writer.*USDC/);
  expect(await balance(agent.address as Address)).toBe(0n);
  expect(await balance(main)).toBe(10_000_000n);
  expect((await wallet.overview()).agents[0]).toMatchObject({ policy, budgetCents: 0, spent: { lamports: "0" } });
});

it("reads the entry, mint and ATA in the visible balance batch and skips them on a hidden poll", async () => {
  let reads = 0;
  world = await startWorld({
    chain: (chain) => ({
      ...chain,
      async readRawAccounts(keys, slot) {
        if (keys.includes(USDC)) {
          expect(keys).toContain(await ata(world.wallet.mainAddress as Address));
          expect(keys).toContain((await allowlist())[0]);
          reads++;
        }
        return chain.readRawAccounts(keys, slot);
      },
    }),
  });
  await seed();
  world.wallet.setPolls({ visible: false, looking: false });
  await world.wallet.overview();
  expect(reads).toBe(0);
  world.wallet.setPolls({ visible: true, looking: true });
  const overview = await world.wallet.overview({ fresh: true });
  expect(overview.usdcEnabled).toBe(true);
  expect(formatMoney(overview.main.usdcBalance!)).toBe("10.00 USDC");
  expect(reads).toBe(1);
});

it.each([false, true])("finds an ATA-only receipt on a cold history request (first batch offline %s)", async offline => {
  const reads: Address[] = [];
  let probes = 0;
  world = await startWorld({ chain: base => ({ ...base, async readRawAccounts(keys) {
    probes++;
    if (offline && probes === 1) throw Error("offline");
    return base.readRawAccounts(keys);
  }, async accountChanges(...args) {
    const [address, , until, owner] = args;
    reads.push(address);
    if (!owner || address === owner) return base.accountChanges!(...args);
    return { rows: until ? [] : [{ signature: "incoming", account: owner, delta: "0", payerFee: "0",
      at: 1, failed: false, externalSender: null, tokenDelta: walletMoney(123n, null, USDC) }], end: true };
  } }) });
  const owner = await seed(123n);
  const { wallet } = world;
  const page = await wallet.readMoneyHistory();
  expect(page.rows.some(row => row.kind === "deposit")).toBe(true);
  expect(page.catchingUp).toBe(offline);
  if (offline) {
    expect(reads).toEqual([owner]);
    reads.length = 0;
    world.clock.now += 5 * 60_000;
    await wallet.tick();
  }
  expect(reads).toEqual([owner, await ata(owner)]);
  expect(probes).toBe(offline ? 2 : 1);
  expect(wallet.moneyHistory().rows.filter(row => row.signature === "incoming"))
    .toMatchObject([{ account: owner, tokenDelta: { units: "123" } }]);
});

it("skips missing and rent-only token addresses, then indexes an empty frozen account", async () => {
  const reads: Address[] = [];
  world = await startWorld({ chain: base => ({ ...base,
    accountChanges: (...args) => { reads.push(args[0]); return base.accountChanges!(...args); },
  }) });
  const owner = await seed(null);
  const { wallet } = world;
  const agent = (await wallet.createAgent("Writer")).address as Address;
  put(await ata(owner), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS);
  await wallet.tick();
  expect(reads).toEqual([owner, agent]);
  reads.length = 0;
  await wallet.overview({ fresh: true });
  await wallet.tick();
  await wallet.overview({});
  await wallet.tick();
  expect(reads).toEqual([]);
  await fund(agent, 0n, 2);
  await wallet.overview({ fresh: true });
  await wallet.tick();
  expect(reads).toEqual([owner, agent, await ata(agent)]);
  reads.length = 0;
  world.clock.now += 5 * 60_000;
  await wallet.tick();
  expect(reads).toEqual([]);
});

it.each(["offline", "wrong owner"])("retries only the failed token history at the next idle pass (%s)", async failure => {
  const reads: Address[] = [];
  let balances = 0;
  let deposit = false, failing = false;
  world = await startWorld({ chain: base => ({ ...base,
    readRawAccounts: (...args) => { balances++; return base.readRawAccounts(...args); },
    getBalances: keys => { balances++; return base.getBalances(keys); },
    async accountChanges(...args) {
      const [address, , until, owner] = args;
      reads.push(address);
      if (!deposit || !owner || address === owner) return base.accountChanges!(...args);
      if (failing && failure === "offline") throw Error("offline");
      const row = { signature: "incoming", account: failing ? address : owner, delta: "0", payerFee: "0",
        at: 1, failed: false, externalSender: null, tokenDelta: walletMoney(321_000n, null, USDC) };
      return { rows: until === row.signature ? [] : [row], end: true };
    },
  }) });
  const owner = await seed(0n);
  const token = await ata(owner);
  const { wallet } = world;
  wallet.setPolls({ visible: true, looking: true });
  await wallet.tick();
  await wallet.tick();
  reads.length = 0;
  deposit = failing = true;
  await fund(owner, 321_000n);
  await wallet.overview({ fresh: true });
  await wallet.tick();
  expect(reads).toEqual([owner, token]);
  expect(wallet.moneyHistory().gaps).toEqual([{ account: owner, message: expect.stringContaining("USDC") }]);
  failing = false;
  reads.length = 0;
  balances = 0;
  world.clock.now += 5 * 60_000;
  await wallet.tick();
  expect(reads).toEqual([token]);
  expect(balances).toBe(0);
  expect(wallet.moneyHistory().gaps).toEqual([]);
  expect(wallet.moneyHistory().rows.filter(r => r.signature === "incoming"))
    .toMatchObject([{ account: owner, tokenDelta: { units: "321000" } }]);
});

it("advances a token head and fills its gap after restart and account closure", async () => {
  const pages: [string | undefined, string | undefined][] = [];
  let pruned = true;
  world = await startWorld({ chain: base => ({ ...base, async accountChanges(...args) {
    const [address, before, until, owner] = args;
    if (!owner || address === owner) return base.accountChanges!(...args);
    pages.push([before, until]);
    const row = (signature: string) => ({ signature, account: owner, delta: "0", payerFee: "0",
      at: 1, failed: false, externalSender: null, tokenDelta: walletMoney(1_000_000n, null, USDC) });
    if (before === "older" && !pruned) return { rows: [row("missing")], end: true };
    if (until) return { rows: until === "older" ? [row("new")] : [], end: true };
    return { rows: before ? [] : [row("older")], end: false, gap: "Receipt is pruned." };
  } }) });
  const owner = await seed();
  await world.wallet.overview({ fresh: true });
  await world.wallet.tick();
  await world.wallet.close();
  put(await ata(owner), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS);
  world.wallet = await world.reopen();
  await world.wallet.tick();
  const page = world.wallet.moneyHistory({ account: owner });
  expect(page.gaps).toEqual([{ account: owner, message: "USDC history. Receipt is pruned." }]);
  expect(page.rows.map(r => r.signature)).toContain("new");
  pruned = false;
  await world.wallet.tick();
  expect(pages).toEqual([[undefined, undefined], [undefined, "older"], ["older", undefined],
    [undefined, "new"], ["older", undefined]]);
  const caught = world.wallet.moneyHistory({ account: owner });
  expect(caught.gaps).toEqual([]);
  expect(caught.rows.filter(r => r.tokenDelta).map(r => r.signature).sort()).toEqual(["missing", "new", "older"]);
});

it.skipIf(!programPath)("does not rescan history on a SOL-only pass and detects the next USDC change", async () => {
  const reads: Address[] = [];
  world = await startWorld({ programPath: programPath!, chain: base => ({
    ...base,
    accountChanges: (...args) => { reads.push(args[0]); return base.accountChanges!(...args); },
  }) });
  const owner = await seed();
  const { wallet } = world;
  wallet.setPolls({ visible: true, looking: true });
  await approvedPost(wallet, input);
  await wallet.tick();
  expect((await wallet.overview()).main.usdcBalance?.units).toBe("8999999");
  reads.length = 0;
  wallet.setPolls({ visible: false, looking: false });
  await wallet.tick();
  expect((await wallet.overview()).main.usdcBalance).toBeNull();
  expect(reads).toEqual([]);
  wallet.setPolls({ visible: true, looking: true });
  await wallet.tick();
  expect(reads).toEqual([]);
  await fund(owner, 9_000_000n);
  await wallet.tick();
  expect(reads).toEqual([owner, await ata(owner)]);
});

it.skipIf(!programPath).each([true, false])("refreshes after a post and shares the job read with balances (visible %s)", async visible => {
  const batches: (readonly Address[])[] = [];
  let solOnly = 0;
  world = await startWorld({
    programPath: programPath!,
    chain: chain => ({
      ...chain,
      readRawAccounts(keys, slot) { batches.push(keys); return chain.readRawAccounts(keys, slot); },
      getBalances(keys) { solOnly++; return chain.getBalances(keys); },
    }),
  });
  const { wallet } = world;
  const owner = await seed();
  wallet.setPolls({ visible: true, looking: true });
  await wallet.tick(); // Index the initial SOL deposit.
  expect((await wallet.overview()).main.usdcBalance?.units).toBe("10000000");
  const job = await approvedPost(wallet, input);
  expect((await wallet.overview()).main.usdcBalance?.units).toBe("8999999");

  await fund(owner, 5_000_000n);
  wallet.setPolls({ visible, looking: visible });
  batches.length = 0;
  solOnly = 0;
  wallet.start(3_600_000);
  await wallet.tick(); // Join the first periodic pass.
  const view = await wallet.overview();
  const shared = batches.filter(keys => keys.includes(owner));
  expect(shared).toHaveLength(1);
  expect(shared[0]).toContain(job.task);
  expect(shared[0]!.includes(await ata(owner))).toBe(visible);
  expect(solOnly).toBe(0);
  expect(view.main.balance.lamports).toBe(String(await world.balance(owner)));
  if (visible) expect(view.main.usdcBalance?.units).toBe("5000000");
  else expect(view.main.usdcBalance).toBeNull();
});

it.each(["missing", "frozen", "disabled", "short", "rpc"])(
  "does not spend when a quoted currency becomes %s",
  async (problem) => {
    let approved = false,
      sends = 0;
    world = await startWorld({
      transport: (base) => ({
        ...base,
        async sendAndConfirm(tx, guard) {
          if (approved) sends++;
          return base.sendAndConfirm(tx, guard);
        },
      }),
      chain: (chain) => {
        const seen = accountsThrough(chain, (key, row) => {
          if (approved && problem === "rpc" && key === USDC) throw new Error("fixture unavailable");
          // One answer lacks a row, the other says that nothing is there.
          if (approved && problem === "short" && key === USDC) return undefined as never;
          return approved && problem === "missing" ? null : row;
        });
        return { ...seen, readRawAccounts: async (keys, slot) => approved && problem === "short" && keys.includes(USDC) ? [null] : seen.readRawAccounts(keys, slot) };
      },
    });
    const owner = await seed();
    const { approval } = await world.wallet.quotePost(input);
    expect(formatMoney(approval!.price)).toBe("1.000001 USDC");
    expect(approval!.total!.mint).toBeNull();
    if (problem === "frozen") await fund(owner, 10_000_000n, 2);
    if (problem === "disabled") await enable(false);
    approved = true;
    const result = await world.wallet.decideApproval(approval!.id, true).catch(() => null);
    expect(result?.status).not.toBe("open");
    expect(sends).toBe(0);
  },
);

it("refuses unsupported denominations, a missing source and prices below the governed minimum", async () => {
  world = await startWorld();
  const owner = await seed();
  await expect(world.wallet.quotePost({ ...input, reward: parseUsdc("0.999999")! })).rejects.toThrow();
  await expect(world.wallet.quotePost({ ...input, reward: { ...input.reward, mint: SPL } })).rejects.toThrow();
  await fund(owner, 1n);
  await expect(world.wallet.quotePost(input)).rejects.toThrow(/USDC/);
});

// Never send a token transaction through the revision 9 SOL-only test asset.
it.skipIf(!programPath).each(["short", "logged", "unrelated", "unknown", "lost reply"])(
  "reconciles a %s reward payment without a second debit", async scenario => {
    let owner: Address | undefined;
    let sends = 0;
    world = await startWorld({programPath:programPath!, transport: base => ({
      ...base, async sendAndConfirm(tx, guard) {
        if (!owner || !getCompiledTransactionMessageDecoder().decode(tx.messageBytes).staticAccounts.includes(USDC))
          return base.sendAndConfirm(tx, guard);
        sends++;
        if (sends === 1) {
          if (scenario === "short") await fund(owner, 1_000_000n);
          if (scenario === "logged") throw new AgencError("Transfer failed", { code: 1, logs: [
            `Program ${program} invoke [1]`, "Program log: Instruction: CreateTaskHumanless",
            `Program ${SPL} invoke [2]`, "Program log: Instruction: Transfer", "Program log: Error: insufficient funds",
            `Program ${SPL} failed: custom program error: 0x1`, `Program ${program} failed: custom program error: 0x1`,
          ] });
          if (scenario === "unrelated") throw new AgencError("Other transfer", {code:1, logs:[]});
          if (scenario === "unknown") throw new AgencError("No reply", {signature:"unknown"});
        }
        try {
          const receipt = await base.sendAndConfirm(tx,guard);
          if (scenario === "lost reply") throw new AgencError("No reply", {signature:receipt.signature});
          return receipt;
        } catch (error) {
          if (scenario === "short") {
            const failure = toAgencError(error);
            expect(failure.code).toBe(1);
            // The bundled VM Token program omits the Transfer instruction label.
            expect(failedTokenPayment(failure)).toBeNull();
          }
          throw error;
        }
      },
    })});
    owner = await seed();
    const {wallet, sandbox} = world;
    const sol = () => sandbox.chain.getBalance(owner!);
    const before = await sol();
    if (scenario === "short") {
      await fund(owner, 1_000_000n);
      await expect(wallet.quotePost(input)).rejects.toThrow(/reward.*USDC.*SOL/i);
      expect(await sol()).toBe(before);
      expect(sends).toBe(0);
      await fund(owner, 1_000_001n);
    }
    const job = await approvedPost(wallet, input);
    await wallet.tick();
    const current = await wallet.getJob(job.id, true);
    expect(sends).toBe(1);
    if (scenario === "short") {
      expect(current.statusText).toMatch(/SOL fee/);
      expect(current.statusText).not.toContain("USDC balance");
      expect(before - await sol()).toBe(5000n);
      expect(await balance(owner)).toBe(1_000_000n);
      await fund(owner,1_000_001n);
      sandbox.market.svm.expireBlockhash();
      await approvedPost(wallet,input);
      expect(sends).toBe(2);
      expect(await balance(owner)).toBe(0n);
      console.log("PAYMENT", JSON.stringify({purpose:"reward",local:"0",failureFee:"5000",retry:"1000001"}));
    } else {
      expect(await balance(owner)).toBe(scenario === "lost reply" ? 8_999_999n : 10_000_000n);
      if (scenario === "unrelated") {
        expect(current.statusText).toMatch(/SOL fee/);
        expect(current.statusText).not.toMatch(/USDC balance|Nothing was spent/);
      }
      if (scenario === "logged") expect(current.statusText).toMatch(/Your main balance had too little USDC for the reward.*SOL fee/);
      if (scenario === "logged" || scenario === "unrelated") {
        expect(job.status).toBe("failed");
        expect(job.statusText).toBe(current.statusText);
      }
      if (scenario === "unknown") {
        expect(job.statusText).toMatch(/awaiting confirmation/);
        expect(current.status).not.toBe("failed");
      }
    }
  },
);

it
  .skipIf(!programPath)
  .each([
    "cancel",
    "frozen refund",
    "release",
    "no-show",
    "accept",
    "auto",
    "ruling",
    "deferred refund and bond",
    "frozen award",
    "worker wins",
    "accepted early",
    "expire",
    "no ruling",
    "partial records",
  ])("settles a local USDC request through %s", async (exit) => {
  let race: {payer:Address, short:bigint} | undefined;
  let sends = 0;
  world = await startWorld({ programPath: programPath!, transport: base => ({
    ...base, async sendAndConfirm(tx,guard) {
      sends++;
      if (race) await fund(race.payer,race.short);
      return base.sendAndConfirm(tx,guard);
    },
  }) });
  const { wallet, sandbox } = world;
  const owner = await seed();
  const job = await approvedPost(wallet, input);
  const task = job.task as Address;
  const { vault, book } = await tokenFunds(task);
  expect(await balance(owner)).toBe(8_999_999n);
  await enable(false);
  if (exit === "cancel" || exit === "frozen refund") {
    if (exit === "frozen refund") await fund(owner, 8_999_999n, 2);
    const refunded = await wallet.refundJob(job.id, true);
    expect(refunded.status).toBe("refunded");
    expect(refunded.usdcReceipts).toContainEqual(expect.objectContaining({
      payerFee: expect.stringMatching(/^[1-9]/), usdcMovements: [
        expect.objectContaining({kind: "refund", recipient: owner, deferred: exit === "frozen refund"}),
      ],
    }));
    if (exit === "frozen refund") {
      wallet.setPolls({ visible: true, looking: true });
      expect(await outstandingCredit(sandbox.chain, task, owner)).toBe(1_000_001n);
      expect((await wallet.getJob(job.id, true)).statusText).toContain("1.000001 USDC is still owed");
      // Thaw the fixture. A permissionless withdrawal pays the original address only.
      await fund(owner, 8_999_999n);
      const { escrow } = await tokenFunds(task);
      const withdrawal = await facade.withdrawTokenCredit(task, USDC, owner, owner);
      expect(withdrawal.accounts.map(({ address }) => address)).toEqual([
        book, escrow, vault, USDC, owner, await ata(owner), owner, SPL,
      ]);
      const payer = await sandbox.market.fundedSigner();
      await sandbox.chain.clientFor(payer).send([withdrawal]);
    }
    expect(await balance(owner)).toBe(10_000_000n);
  } else {
    const authority = await sandbox.market.fundedSigner();
    await fund(authority.address, 2_000_000n);
    const client = sandbox.chain.clientFor(authority);
    const agentId = values.randomId32();
    await client.registerAgent({
      authority,
      agentId,
      capabilities: 1n,
      endpoint: "https://worker.invalid",
      metadataUri: null,
      stakeAmount: 10_000_000n,
    });
    const [worker] = await findAgentPda({ agentId });
    const [claim] = await findClaimPda({ task, bidder: worker });
    const [pointer] = await findTaskJobSpecPda({ task });
    const spec = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
    const pay = async (purpose: "deposit" | "bond", units: bigint, send: () => Promise<unknown>) => {
      const payer = authority.address;
      const sol = () => sandbox.chain.getBalance(payer);
      const starting = await balance(payer);
      if (exit === "ruling") {
        const before = await sol();
        const count = sends;
        await fund(payer, units - 1n);
        await expect(send()).rejects.toThrow(new RegExp(purpose + ".*USDC.*SOL", "i"));
        expect(sends).toBe(count);
        expect(await sol()).toBe(before);
        await fund(payer, units);
        race = { payer, short: units - 1n };
        const failed = await send().catch(error => error);
        race = undefined;
        expect(failed).toMatchObject({code:1});
        expect(failedTokenPayment(failed as AgencError)).toBeNull();
        expect(sends).toBe(count + 1);
        expect(before - await sol()).toBe(5000n);
        expect(await balance(payer)).toBe(units - 1n);
        sandbox.market.svm.expireBlockhash();
        await fund(payer, starting);
      }
      const before = await sol();
      await send();
      expect(await balance(payer)).toBe(starting - units);
      if (exit === "ruling") console.log("PAYMENT", JSON.stringify({
        purpose,local:"0",failureFee:"5000",retry:String(units),retrySol:String(before - await sol()),
      }));
    };
    await pay("deposit",300000n, () => client.claimTaskWithJobSpec({
      task, worker, authority, jobSpecHash: Uint8Array.from(spec.jobSpecHash),
      rewardToken: {mint:USDC,readAccount:sandbox.chain.readRawAccount},
    }));
    expect(await balance(authority.address)).toBe(1_700_000n);
    const { treasury } = await readProtocolConfig(sandbox.chain);
    if (exit === "release" || exit === "no-show") {
      const [workerCompletionBond] = await findWorkerCompletionBondPda({ task, workerAuthority: authority.address });
      const noShow = exit === "no-show";
      if (noShow) {
        const { expiresAt } = getTaskClaimDecoder().decode((await sandbox.chain.readAccount(claim))!);
        sandbox.advanceClock(Number(expiresAt) - (await sandbox.chain.clusterTime()) + 1);
      }
      const leave = noShow
        ? await facade.expireClaim({
            authority,
            task,
            worker,
            treasury,
            creator: owner,
            rentRecipient: authority.address,
            workerCompletionBond,
          })
        : await facade.releaseClaim({ task, worker, creator: owner, authority });
      await client.send([prefix(leave, await workerMetas("release", task, authority.address, owner))]);
      expect(await balance(authority.address)).toBe(noShow ? 1_700_000n : 2_000_000n);
      await wallet.getJob(job.id, true);
      await wallet.refundJob(job.id, true);
      expect(await balance(owner)).toBe(noShow ? 10_300_000n : 10_000_000n);
    } else {
      const deliver = async (version: number) => {
        const body = Buffer.from("The report on salt water. Version " + version);
        const uploader = sandbox.services.resultUploader(authority)!;
        await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
        const submit = await facade.submitTaskResult({
          task,
          worker,
          claim,
          authority,
          proofHash: createHash("sha256").update(body).digest(),
          resultData: new Uint8Array(64).fill(version),
        });
        await client.send([prefix(submit, await workerMetas("submit", task, authority.address))]);
        expect(await balance(authority.address)).toBe(2_000_000n);
        await wallet.getJob(job.id, true);
      };
      await deliver(1);
      if (exit === "auto") {
        sandbox.advanceClock(72 * 3600 + 1);
        const tokens = await payeeTokens(task, (await readTask(sandbox.chain, task))!, authority.address, treasury);
        const settle = await facade.autoAcceptTaskResult({
          task,
          worker,
          treasury,
          creator: owner,
          workerAuthority: authority.address,
          authority,
          ...tokens.named,
        });
        await client.send([prefix(settle, tokens.completion)]);
        expect(await balance(authority.address)).toBe(2_950_001n);
      } else if (exit === "accept") {
        await confirmDecision(wallet, job.id, "change");
        await deliver(2);
        await confirmPayout(wallet, job.id);
        expect(await balance(authority.address)).toBe(2_950_001n);
      } else {
        await confirmDecision(wallet, job.id, "reject");
        if (exit === "accepted early") {
          const plan = await waiverPlan(sandbox.chain, task, worker, authority);
          expect(plan!.terms).toMatchObject({ task, worker: authority.address, buyer: owner });
          await client.send([plan!.ix]);
        } else if (exit !== "expire") {
          if (exit === "partial records") {
            const bond = await facade.findRejectionDisputeBondPda(task);
            const deposit = (amount: bigint) => put(bond, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, amount);
            const dispute = (amount: bigint, approved = 600000n) => sendDisputeTurnDown({
              ...sandbox.chain, quoteFee: async () => { deposit(amount); return 5000n; },
            }, authority, task, worker, undefined, undefined, undefined, approved);
            deposit(1000000n);
            await expect(dispute(1000001n, 599999n)).rejects.toThrow(/bond changed/);
            await expect(dispute(999999n)).rejects.toThrow(/rent/);
            deposit(1000000n);
            await pay("bond", 600000n, () => dispute(1000001n));
          } else await pay("bond",600000n, () => sendDisputeTurnDown(sandbox.chain, authority, task, worker));
          expect(await balance(authority.address)).toBe(1_400_000n);
          if (exit === "deferred refund and bond") await fund(owner, 8_999_999n, 2);
          if (exit === "partial records") {
            const { findCreatorStatsPda } = await import("@tetsuo-ai/marketplace-sdk");
            const { sendFrozenExpiry } = await import("../src/market.js");
            sandbox.advanceClock(3 * 86400 + 1);
            const [workerStats] = await findWorkerStatsPda({worker});
            const [creatorStats] = await findCreatorStatsPda({authority:owner});
            const crank = await sandbox.market.fundedSigner();
            put(workerStats,Buffer.alloc(0),SYSTEM_PROGRAM_ADDRESS,1000000n);
            put(creatorStats,Buffer.alloc(0),SYSTEM_PROGRAM_ADDRESS,1500000n);
            const debit = 733040n + 288720n + 5000n;
            put(crank.address,Buffer.alloc(0),SYSTEM_PROGRAM_ADDRESS,debit-1n);
            const count = sends;
            await expect(sendFrozenExpiry(sandbox.chain,crank,task,worker)).rejects.toThrow(/SOL/);
            expect(sends).toBe(count);
            put(crank.address,Buffer.alloc(0),SYSTEM_PROGRAM_ADDRESS,debit);
            await sendFrozenExpiry(sandbox.chain,crank,task,worker);
            expect(await sandbox.chain.getBalance(crank.address)).toBe(0n);
            console.log("EXPIRY",JSON.stringify({creator:"288720",worker:"733040",fee:"5000",debit:String(debit)}));
          } else if (exit === "no ruling") sandbox.advanceClock(3 * 86400 + 1);
          else {
            if (exit === "frozen award") await fund(owner, 8_999_999n, 2);
            await sandbox.ruleOnTurnedDown({ task, providerAgent: worker, payProvider: exit === "worker wins" });
            if (exit === "frozen award") {
              expect(await outstandingCredit(sandbox.chain, task, owner)).toBe(1_600_001n);
              await fund(owner, 8_999_999n);
              const crank = await sandbox.market.fundedSigner();
              await sandbox.chain.clientFor(crank).send([await facade.withdrawTokenCredit(task, USDC, owner, owner)]);
            }
          }
        } else sandbox.advanceClock(3 * 86400 + 1);
        await wallet.tick();
        if (exit === "deferred refund and bond") {
          expect(await wallet.listUsdcCredits()).toMatchObject([{ task, recipient: owner, credit: { units: "1600001" } }]);
          const events = (await wallet.readMoneyHistory()).rows.filter(row => row.account === owner)
            .flatMap(row => row.usdcCredits ?? []).filter(e => e.task === task && e.kind === "credited");
          expect(events.map(e => e.amount.units).sort()).toEqual(["1000001", "600000"]);
          await fund(owner, 8_999_999n);
          const quote = await wallet.quoteCredit({ task, recipient: owner, units: "1600001" });
          expect(quote.rent.lamports).toBe("0");
          expect((await wallet.confirmTransfer(quote.id)).collected?.units).toBe("1600001");
          expect(await wallet.listUsdcCredits()).toEqual([]);
        }
        const buyerWon = exit === "ruling" || exit === "deferred refund and bond" || exit === "frozen award";
        expect(await balance(owner)).toBe(
          exit === "worker wins" ? 8_999_999n : buyerWon ? 10_600_000n : 10_000_000n,
        );
        expect(await balance(authority.address)).toBe(
          exit === "worker wins" ? 2_950_001n : buyerWon ? 1_400_000n : 2_000_000n,
        );
      }
    }
  }
  await wallet.tick();
  expect(await sandbox.chain.readRawAccount(vault)).toBeNull();
  expect(await sandbox.chain.readRawAccount(book)).toBeNull();
  const rows = (await wallet.readMoneyHistory({ account: owner, jobId: job.id })).rows;
  const legs = rows.flatMap(r => r.usdcMovements ?? []);
  const leg = (kind: string, units: string, recipient?: string, deferred = false) => {
    expect(legs.filter(m => m.kind === kind)).toEqual([expect.objectContaining({
      signature: expect.any(String), task, deferred, ...(recipient && {recipient}),
      amount: expect.objectContaining({ mint: USDC, decimals: 6, units }),
    })]);
  };
  leg("funding", "1000001");
  if (["worker wins", "auto", "accept"].includes(exit)) {
    leg("reward", "950001");
    leg("marketplace fee", "50000");
  } else leg("refund", "1000001", owner, exit === "frozen refund" || exit === "frozen award" || exit === "deferred refund and bond");
  if (exit === "frozen award" || exit === "deferred refund and bond") {
    leg("bond award", "600000", owner, true);
    leg("credit collected", "1600001", owner);
  }
  if (exit === "frozen refund") leg("credit collected", "1000001", owner);
  if (exit === "no-show") leg("deposit award", "300000", owner);
  if (exit === "ruling") leg("bond award", "600000", owner);
  if (["no ruling", "partial records", "worker wins"].includes(exit)) leg("bond return", "600000");
  if (exit === "ruling" || exit === "no-show") {
    const kind = exit === "ruling" ? "bond award" : "deposit award";
    expect((await wallet.listActivity()).filter(a => a.jobId === job.id && a.text.toLowerCase().includes(kind))).toHaveLength(1);
    expect(await wallet.getJob(job.id, true)).toMatchObject({ usdcReceipts: expect.arrayContaining([
      expect.objectContaining({ usdcMovements: expect.arrayContaining([expect.objectContaining({kind})]) }),
    ]) });
  }
});

async function rejectedHire(token: boolean) {
  const { wallet } = world;
  if (token) await seed();
  const seller = await wallet.createAgent("Writer");
  const buyer = await wallet.createAgent("Buyer");
  const offer = {
    name: "Salt report", summary: "One page on salt water.", enableEarns: true as const, setupId: "ruling",
    price: token ? input.reward : { lamports: "2000000" }, terms: { maxOpenJobs: 1 },
  };
  const funding = await wallet.quoteEarn(seller.id, offer);
  await wallet.setOffer(seller.id, offer, undefined, funding.quoteId);
  const listing = await eventually(async () => {
    await wallet.tick();
    const row = (await wallet.overview()).agents.find(a => a.id === seller.id)?.earn.offer;
    return row?.status === "live" && (row.listing as Address);
  });
  await wallet.fundAgent(seller.id, { usdCents: 200 });
  if (token) await fund(seller.address as Address, 1_000_000n);
  const { approval } = await wallet.hire({
    agentId: buyer.id, listing, request: input.request,
    ...(token && { expectedMint: USDC, expectedPriceLamports: "1000001" }),
  }, true);
  const job = await wallet.decideApproval(approval!.id, true);
  const task = job.task as Address;
  const delivered = await eventually(async () => (await wallet.getJob(job.id, true)).result);
  expect(delivered).toMatchObject({ verified: true, text: "A short report about salt water." });
  await confirmDecision(wallet, job.id, "reject");
  return { seller, listing, job, task, delivered };
}

it.each(["SOL", "USDC"])("restores a seller's pending %s dispute from 0.1.45", async currency => {
  let drop = false, unavailable = "", deliver: (() => Promise<unknown>) | undefined;
  world = await startWorld({
    earn: { executor: { argv: reportArgv, mode: "sandboxed", envAllowlist: [], timeoutMs: 30000 }, pollIntervalMs: 150 },
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (drop) {
        deliver = () => base.sendAndConfirm(tx);
        throw new Error("Connection lost before reply");
      }
      return base.sendAndConfirm(tx, guard);
    } }),
    chain: base => ({ ...base,
      readRawAccount: key => key === unavailable ? Promise.reject(new Error("Ledger unavailable")) : base.readRawAccount(key),
      // For SOL the sandbox reports expiry, but the signed bytes can still land.
      reviewSendOutcome: receipt => currency === "USDC" && deliver ? Promise.resolve("pending") : base.reviewSendOutcome!(receipt),
    }),
  });
  const token = currency === "USDC";
  const { seller, task } = await rejectedHire(token);
  const id = `earn_${seller.id}_${task}`, payer = seller.address as Address;
  const terms = (await world.wallet.reviewRecord(id)).quote!;
  drop = true;
  await expect(confirmDecision(world.wallet, id, "dispute", "The report covers the requested topic.")).rejects.toThrow();
  drop = false;
  await world.wallet.close();
  const file = join(world.dataDir, "state.json");
  const store = StateStore.open(file);
  store.update(draft => {
    expect(draft.jobs[id]).toBeUndefined();
    const intent = draft.reviewIntents![id]!;
    expect(intent.receipt).toBeDefined();
    delete intent.held;
    delete intent.heldUsdc;
    // The daily record may already have aged out.
    if (!token) draft.agents[seller.id]!.refills = [];
  });
  store.close();
  const reclaim = () => world.wallet.quoteTransfer({ kind: "reclaim", asset: "USDC", agentId: seller.id, amount: { units: "600000" } });
  if (token) unavailable = (await tokenFunds(task)).book;
  world.wallet = await world.reopen();
  if (token) {
    await expect(reclaim()).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    unavailable = "";
  }
  await world.wallet.tick();
  if (token) await expect(reclaim()).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  const held = () => pendingDebit({ state: JSON.parse(readFileSync(file, "utf8")) } as StateStore, payer);
  expect(held()).toEqual({ sol: BigInt(terms.disputeTotal.lamports), usdc: token ? BigInt(terms.bond.units!) : 0n });
  const take = await world.wallet.quoteTransfer({ kind: "reclaim", asset: "SOL", amount: "all", agentId: seller.id });
  expect((await world.wallet.confirmTransfer(take.id)).state).toBe("confirmed");
  expect(await world.balance(payer)).toBeGreaterThanOrEqual(BigInt(terms.disputeTotal.lamports));
  await deliver!();
  deliver = undefined;
  world.clock.now += 60_000;
  await world.wallet.tick();
  expect(held()).toEqual({ sol: 0n, usdc: 0n });
});

it.each(["SOL", "USDC"])("recovers a disputed %s hire and frees its only slot after a worker ruling", async currency => {
  const history = reviewRpc();
  let corrupt = false;
  world = await startWorld({
    // Let the buyer read the VM's actual instructions and logs through the production history reader.
    transport: history.transport,
    chain: base => ({ ...base, findSettledDelivery: (...args) => readSettledDelivery(history.rpc, ...args) }),
    services: (base, sandbox) => ({
      ...base,
      fetchResult: createHostedServices({
        artifactBaseUrl: "https://delivery.invalid",
        publicFetcher: async uri => corrupt ? Buffer.from("Different delivery") : sandbox.deliveries.get(uri.split("/").at(-1)!)!,
      }).fetchResult,
    }),
    earn: {
      executor: { argv: reportArgv, mode: "sandboxed", envAllowlist: [], timeoutMs: 30000 },
      pollIntervalMs: 150,
    },
  });
  const { wallet, sandbox } = world;
  const { chain } = sandbox;
  const token = currency === "USDC";
  const { seller, listing, job, task, delivered } = await rejectedHire(token);
  await confirmDecision(wallet, `earn_${seller.id}_${task}`, "dispute", "The report covers the requested topic.");
  corrupt = true;
  await sandbox.ruleOnTurnedDown({ task, payProvider: true });

  const [claim] = await findClaimPda({ task, bidder: job.provider as Address });
  const [submission] = await findTaskSubmissionPda({ claim });
  const [hire] = await findHireRecordPda({ task });
  expect(await chain.readAccount(claim)).toBeNull();
  expect(await chain.readAccount(submission)).toBeNull();
  const creator = wallet.mainAddress as Address;
  expect(await readSettlementFacts(history.rpc, task, creator, { includeFrozen: true })).toMatchObject({
    worker: job.provider, priceLamports: token ? 1_000_001n : 2_000_000n,
    ...(token && { mint: USDC, sellerUnits: 950_001n }),
  });
  if (token) expect(await balance(seller.address as Address)).toBe(1_950_001n);

  // Neither the old preview nor a download with the wrong hash may authorize cleanup.
  await wallet.tick();
  expect(await wallet.getJob(job.id, true)).toMatchObject({ status: "paid", result: null, deliveryUnread: "mismatch" });
  expect(await chain.readAccount(hire)).not.toBeNull();
  expect(await readListing(chain, listing)).toMatchObject({ openJobs: 1, maxOpenJobs: 1 });
  corrupt = false;
  world.clock.now += 60_000;
  await wallet.tick();
  expect(await facade.readTask(chain.readRawAccount, task)).toMatchObject({ kind: "closed", status: "completed" });
  expect(await chain.readAccount(hire)).toBeNull();
  expect(await readListing(chain, listing)).toMatchObject({ openJobs: 0, maxOpenJobs: 1 });
  const paid = await wallet.getJob(job.id, true);
  expect(paid).toMatchObject({ status: "paid", result: delivered });
  expect(exactAmount(paid.price)).toBe(token ? "1.000001 USDC" : "0.002 SOL");
  expect(await wallet.jobDelivery(job.id, true)).toMatchObject({ hash: delivered.hash, text: delivered.text, verified: true });
  expect(await chain.findSettledDelivery!(task, creator)).toMatchObject({
    worker: job.provider, proofHashHex: delivered.hash,
  });
}, 60000);

it("refuses supplier terms on a USDC quote or edit and keeps the SOL policy", async () => {
  world = await startWorld({ earn: { executor: { argv: reportArgv, jobRoom: true, isolatedJobRoom: true, mode: "sandboxed", envAllowlist: [], timeoutMs: 10000 } } });
  await seed();
  const { wallet, listing } = world;
  const seller = await wallet.createAgent("Writer");
  const childPolicy = { allowedListings: [listing], maxDebitLamports: "10000000",
    reviewWindowSecs: 60, returnBeforeSecs: 60, sharing: "public-brief" as const };
  const offer = { name: "Salt report", summary: "One page.", price: input.reward };
  const bad = { ...offer, terms: { childPolicy } };
  const sol = await wallet.quoteEarn(seller.id, { ...bad, price: { lamports: "20000000" } });
  expect(sol.sellerTerms?.childPolicy).toEqual(childPolicy);
  await expect(wallet.quoteEarn(seller.id, bad)).rejects.toThrow(/supplier.*SOL/i);
  const good = await wallet.quoteEarn(seller.id, offer);
  await expect(wallet.setOffer(seller.id, bad, undefined, good.quoteId)).rejects.toThrow(/supplier.*SOL/i);
  const saved = await wallet.setOffer(seller.id, offer, undefined, good.quoteId);
  const id = saved.earn.offer!.id;
  await expect(wallet.quoteEarn(seller.id, bad, id)).rejects.toThrow(/supplier.*SOL/i);
  expect((await wallet.quoteEarn(seller.id, { ...offer, terms: { childPolicy: null } }, id)).offerPrice).toMatchObject(input.reward);
});

it("quotes a listing with no provider ATA, separating account rent and the per-slot token deposits", async () => {
  world = await startWorld({
    earn: {
      executor: {
        argv: [process.execPath, "-e", "process.stdout.write('Done')", "{prompt}"],
        mode: "sandboxed",
        envAllowlist: [],
        timeoutMs: 30000,
      },
    },
  });
  await seed();
  const seller = await world.wallet.createAgent("Writer");
  const offer = {
    name: "Salt report",
    summary: "One page on salt water.",
    price: input.reward,
    terms: { maxOpenJobs: 2 },
  };
  const quote = await world.wallet.quoteEarn(seller.id, offer);
  expect(formatMoney(quote.offerPrice!)).toBe("1.000001 USDC");
  expect(quote.sellerFunding!.listingRent.lamports).toBe("5742000");
  expect(formatMoney(quote.sellerFunding!.usdcDeposits!)).toBe("0.60 USDC");
  expect(quote.sellerFunding!.claimDeposits.lamports).toBe("0");
  expect(quote.sellerFunding!.usdcAccountRent!.lamports).toBe(
    String(await world.sandbox.chain.getMinimumBalanceForRentExemption(165)),
  );
  expect(formatMoney(quote.proceeds!.sellerNet!)).toBe("0.950001 USDC");
  const providerAta = await ata(seller.address as Address);
  for (const [paid, due] of [[1_000_000n, 1_039_280n], [2_039_280n, 0n]] as const) {
    world.sandbox.market.svm.setAccount({ address: providerAta, data: new Uint8Array(),
      lamports:lamports(paid), programAddress:SYSTEM_PROGRAM_ADDRESS, executable:false, space:0n });
    const updated = await world.wallet.quoteEarn(seller.id, offer);
    expect(updated.sellerFunding!.usdcAccountRent!.lamports).toBe(String(due));
  }
  await enable(false);
  await expect(world.wallet.quoteEarn(seller.id, offer)).rejects.toThrow();
});

it("binds the buyer's approval to both listing price and mint, including agent hires", async () => {
  const { getServiceListingDecoder, getServiceListingEncoder } = await import("@tetsuo-ai/marketplace-sdk");
  const { some } = await import("@solana/kit");
  world = await startWorld();
  await seed();
  const { wallet, listing, sandbox } = world;
  const raw = sandbox.market.svm.getAccount(listing);
  if (!raw.exists) throw new Error("No listing");
  const account = getServiceListingDecoder().decode(raw.data);
  const bytes = getServiceListingEncoder().encode({ ...account, price: 1_000_001n, priceMint: some(USDC) });
  sandbox.market.svm.setAccount({ ...raw, data: Uint8Array.from(bytes), space: BigInt(bytes.length) });
  const agent = await wallet.createAgent("Buyer");
  const buy = { agentId: agent.id, listing, request: "Write a haiku about salt.", expectedPriceLamports: "1000001" };
  await expect(wallet.hire(buy, true)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  await expect(wallet.hire({ agentId: agent.id, listing, request: buy.request, expectedMint: USDC })).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  await expect(wallet.hire({ ...buy, expectedMint: USDC, expectedPriceLamports: "1000000" })).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  await expect(wallet.hire({ ...buy, expectedMint: USDC, maxPriceCents: 100 })).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  const pinned = { ...buy, expectedMint: USDC, idempotencyKey: "token-order" };
  const pending = await wallet.hire(pinned);
  expect(pending.approval?.fromMain?.lamports).toEqual(pending.approval!.total!.lamports);
  expect(pending.job.status).toBe("needs_approval");
  expect((await wallet.hire(pinned)).job.id).toBe(pending.job.id);
  await expect(wallet.hire({ ...pinned, expectedPriceLamports: "1000002" })).rejects.toThrow();
  await wallet.decideApproval(pending.approval!.id, false);
  const found = (await wallet.find({ query: "haiku" })).services.find((row) => row.listing === listing);
  expect(found?.price.mint).toBe(USDC);
  const { job, approval } = await wallet.hire({ ...buy, expectedMint: USDC }, true);
  expect(formatMoney(job.price)).toBe("1.000001 USDC");
  expect(approval!.price.mint).toBe(USDC);
  expect(approval!.service!.price.mint).toBe(USDC);
  expect(approval!.total!.mint).toBeNull();
  sandbox.market.svm.setAccount(raw);
  const result = await wallet.decideApproval(approval!.id, true).catch(() => null);
  expect(result?.task).toBeFalsy();
});

it("charges one dollar per USDC and prices only the SOL costs at the SOL rate", () => {
  const job = { kind: "request" as const, mint: USDC, priceLamports: "25000001" };
  expect(jobSpend(job, 5_000n, 100)).toEqual({ price: 2_500_000_100n, charge: 2_500_050_100n });
  expect(jobSpend(job, 5_000n, 50)).toEqual({ price: 2_500_000_100n, charge: 2_500_025_100n });
  expect(jobSpend({ kind: "request", priceLamports: "25000001" }, 5_000n, 100))
    .toEqual({ price: 250_000_010n, charge: 250_050_010n });
});

it("quotes both costs from main on either agent shortfall and refuses USDC contests", async () => {
  // The token accounts the wallet looked at, in order.
  const looked: Address[] = [], tokens = new Set<Address>();
  const singles: Address[] = [];
  world = await startWorld({ chain: base => ({
    ...accountsThrough(base, (key, row) => { if (tokens.has(key)) looked.push(key); return row; }),
    async getBalance(address) {
      singles.push(address);
      return base.getBalance(address);
    },
  }) });
  const owner = await seed();
  const { wallet } = world;
  const agent = await wallet.createAgent("Buyer");
  const post = { ...input, agentId: agent.id };
  await expect(wallet.post({ ...post, contestEntries: 2 })).rejects.toThrow(/one worker.*SOL/);
  const payer = agent.address as Address;
  for (const one of [payer, owner]) tokens.add(await ata(one));
  const before = await world.balance(owner);
  await wallet.setPolicy(agent.id, { askAboveCents: 5000, refill: { enabled: true, topUpToCents: 0, perDayCents: 5000 } });
  for (const short of ["SOL", "USDC"]) {
    if (short === "USDC") world.sandbox.fund(payer, 1_000_000_000n);
    await fund(payer, short === "SOL" ? 1_000_001n : 1_000_000n);
    looked.length = singles.length = 0;
    const { job, approval } = await wallet.post(post);
    expect(job).toMatchObject({ status: "needs_approval", approvalInMarket: true });
    expect(approval?.price).toMatchObject(input.reward);
    expect(approval?.fromMain).toEqual(approval?.total);
    expect(BigInt(approval!.fromMain.lamports)).toBeGreaterThan(0n);
    expect(approval?.spendLimitExceeded).toBeUndefined();
    // Once at the agent's, then once at the main balance.
    expect(looked).toEqual([...tokens]);
    expect(singles).not.toContain(agent.address);
    await wallet.tick();
    expect((await wallet.decideApproval(approval!.id, false)).status).toBe("declined");
    expect(await balance(owner)).toBe(10_000_000n);
    expect(await world.balance(owner)).toBe(before);
  }
  await fund(payer, 1_000_001n, 2);
  await expect(wallet.post(post)).rejects.toThrow(/frozen/);
  expect(await wallet.listApprovals()).toHaveLength(0);
});

it("keeps the exact main balance shortfall out of chat when neither balance covers the reward", async () => {
  world = await startWorld();
  await seed(500_000n);
  const { wallet } = world;
  const buyer = await wallet.createAgent("Buyer");
  await expect(wallet.post({ ...input, agentId: buyer.id })).rejects.toMatchObject({
    code: "NOT_ENOUGH_MONEY", message: "The main balance needs more USDC for this reward. Fees and rent use SOL.",
  });
  await expect(wallet.quotePost(input)).rejects.toThrow(/Add 0\.500001 USDC to your main balance/);
  expect(await wallet.listApprovals()).toHaveLength(0);
});

it.skipIf(!programPath)("binds an approved chat post and its refund to main even if the agent is topped up", async () => {
  world = await startWorld({ programPath: programPath! });
  const main = await seed();
  const { wallet, sandbox } = world;
  const buyer = await wallet.createAgent("Buyer");
  const agent = buyer.address as Address;
  const post = { ...input, agentId: buyer.id, reward: parseUsdc("5")!, idempotencyKey: "chat-report" };
  await wallet.setPolicy(buyer.id, { askAboveCents: 5000, refill: { enabled: true, topUpToCents: 0, perDayCents: 5000 } });
  const { job, approval } = await wallet.post(post);
  expect(job.status).toBe("needs_approval");
  expect(approval!.price.units).toBe("5000000");
  sandbox.fund(agent, 1_000_000_000n);
  await fund(agent, 8_000_000n);
  const before = await world.balance(agent);
  const again = await wallet.post(post);
  expect(again.approval?.id).toBe(approval!.id);
  const { approval: fresh } = await wallet.refreshApproval(approval!.id);
  expect(fresh.fromMain).toEqual(fresh.total);
  const posted = await wallet.decideApproval(fresh.id, true);
  expect(posted).toMatchObject({ status: "waiting", approvalInMarket: true });
  expect((await readTask(sandbox.chain, posted.task as Address))!.creator).toBe(main);
  expect(await balance(main)).toBe(5_000_000n);
  expect.soft(posted.refundQuote).toContain("5.00 USDC comes back to your main balance");
  await expect(wallet.refundJob(job.id, false, buyer.id)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  expect((await wallet.refundJob(job.id, true)).status).toBe("refunded");
  expect(await balance(main)).toBe(10_000_000n);
  expect(await balance(agent)).toBe(8_000_000n);
  expect(await world.balance(agent)).toBe(before);
  const receipts = (await wallet.listActivity()).filter(a => a.jobId === job.id && a.amount?.units === "5000000");
  expect.soft(receipts.length).toBeGreaterThanOrEqual(2);
  for (const receipt of receipts) expect.soft(receipt.text).toContain("your main balance");

  // A new request after the top-up uses the agent for both the payment and the refund.
  const own = await wallet.post({ ...post, idempotencyKey: "next-report" });
  expect(own.approval).toBeNull();
  expect.soft(own.job.refundQuote).toContain("5.00 USDC comes back to the paying agent");
  expect((await readTask(sandbox.chain, own.job.task as Address))!.creator).toBe(agent);
  expect(await balance(agent)).toBe(3_000_000n);
  expect((await wallet.refundJob(own.job.id, false, buyer.id)).status).toBe("refunded");
  expect(await balance(agent)).toBe(8_000_000n);
  expect(await balance(main)).toBe(10_000_000n);
});

it.each(["SOL", "USDC"])("rechecks main %s under the payer lock after approving a chat post", async asset => {
  let main: Address | undefined;
  let reads = 0;
  world = await startWorld({ chain: base => accountsThrough(base, (key, row) => key === main && ++reads === 2 ? null : row) });
  const owner = await seed();
  const { wallet } = world;
  const buyer = await wallet.createAgent("Buyer");
  const { approval } = await wallet.post({ ...input, agentId: buyer.id });
  const before = await world.balance(owner);
  main = asset === "SOL" ? owner : await ata(owner);
  const refused = await wallet.decideApproval(approval!.id, true);
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(refused.status).toBe("failed");
  expect(refused.error).toContain(asset);
  expect(await balance(owner)).toBe(10_000_000n);
  expect(await world.balance(owner)).toBe(before);
});

it.each([
  { askAboveCents: 100, perDayCents: 10000 },
  { askAboveCents: 10000, perDayCents: 101 },
])("asks before exceeding the agent's reward or daily limit ($askAboveCents/$perDayCents)", async ({ askAboveCents, perDayCents }) => {
  world = await startWorld();
  await seed();
  const { wallet, sandbox } = world;
  const buyer = await wallet.createAgent("Buyer");
  const payer = buyer.address as Address;
  sandbox.fund(payer, 1_000_000_000n);
  await fund(payer, 1_000_001n);
  await wallet.setPolicy(buyer.id, { askAboveCents, refill: { enabled: true, topUpToCents: 0, perDayCents } });
  const before = await world.balance(payer);
  const { job, approval } = await wallet.post({ ...input, agentId: buyer.id });
  expect(job.status).toBe("needs_approval");
  expect(approval).toMatchObject({ spendLimitExceeded: true, fromMain: { lamports: "0" }, price: input.reward });
  expect(formatMoney(approval!.price)).toBe("1.000001 USDC");
  expect(approval!.total!.mint).toBeNull();
  expect(await world.balance(payer)).toBe(before);
  expect(await balance(payer)).toBe(1_000_001n);
  const refreshed = await wallet.refreshApproval(approval!.id);
  expect(refreshed.approval).toMatchObject({ spendLimitExceeded: true, price: input.reward });
  put(payer, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000n);
  await expect(wallet.decideApproval(refreshed.approval.id, true)).rejects.toThrow(/Buyer needs more SOL/);
  expect(await balance(payer)).toBe(1_000_001n);
  sandbox.fund(payer, 1_000_000_000n);
  await fund(payer, 1_000_000n);
  await expect(wallet.decideApproval(refreshed.approval.id, true)).rejects.toThrow(/Not enough USDC.*Buyer/);
});

it.each(["owner", "agent"])("posts a USDC request with buyer review in one humanless instruction from the %s", async payer => {
  const { getTransactionEncoder, getCompiledTransactionMessageDecoder } = await import("@solana/kit");
  const { getCreateTaskHumanlessInstructionDataDecoder } = await import("@tetsuo-ai/marketplace-sdk");
  let size = 0;
  let captured: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]> | undefined;
  world = await startWorld({
    transport: (base) => ({
      ...base,
      async sendAndConfirm(tx, guard) {
        const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
        if (message.staticAccounts.includes(USDC)) {
          size = getTransactionEncoder().encode(tx).length;
          captured = message;
          throw new Error("Stopped before the SOL-only fixture.");
        }
        return base.sendAndConfirm(tx, guard);
      },
    }),
  });
  let owner = await seed();
  if (payer === "agent") {
    const buyer = await world.wallet.createAgent("Buyer");
    owner = buyer.address as Address;
    world.sandbox.fund(owner, 1_000_000_000n);
    await fund(owner, 1_000_001n);
    await world.wallet.setPolicy(buyer.id, { askAboveCents: 101, refill: { enabled: true, topUpToCents: 0, perDayCents: 1000 } });
    const { approval } = await world.wallet.post({ ...input, agentId: buyer.id });
    expect(approval).toBeNull();
  } else {
    const { approval } = await world.wallet.quotePost(input);
    await world.wallet.decideApproval(approval!.id, true).catch(() => null);
  }
  expect(captured).toBeDefined();
  const msg = captured!;
  if (!("instructions" in msg)) throw new Error("Unsupported message format.");
  expect(size).toBeLessThanOrEqual(1232);
  const instructions = msg.instructions.filter((ix) => msg.staticAccounts[ix.programAddressIndex] === program);
  expect(instructions).toHaveLength(1);
  const create = instructions[0]!;
  const keys = create.accountIndices!.map((i) => msg.staticAccounts[i]);
  expect(keys.slice(7, 14)).toEqual([
    (await allowlist())[0],
    (await tokenFunds(keys[0]!)).book,
    USDC,
    await ata(owner),
    await ata(keys[1]!),
    SPL,
    ASSOCIATED,
  ]);
  const data = getCreateTaskHumanlessInstructionDataDecoder().decode(create.data!);
  expect(data.rewardAmount).toBe(1000001n);
  expect(data.reviewWindowSecs).toBeGreaterThan(0n);
  console.log("USDC humanless create bytes", size);
});

it("constructs token listing and edited price instructions without creating payee accounts on read", async () => {
  const { sendCreateListing, sendUpdateListing } = await import("../src/market.js");
  const { DEFAULT_SELLER_TERMS: terms } = await import("../src/client/seller-terms.js");
  world = await startWorld();
  await seed();
  const provider = await world.sandbox.market.fundedSigner();
  const agentId = values.randomId32();
  const [providerAgent] = await findAgentPda({ agentId });
  const instructions: import("@solana/kit").Instruction[] = [];
  const chain = {
    ...world.sandbox.chain,
    clientFor: () => ({
      send: async (ix: import("@solana/kit").Instruction[]) => {
        instructions.push(...ix);
        return { signature: "fixture" };
      },
    }),
  } as unknown as typeof world.sandbox.chain;
  const termsInput = { providerAgent, priceLamports: 1000001n, mint: USDC, terms };
  await sendCreateListing(chain, provider, {
    ...termsInput,
    listingId: values.randomId32(),
    specHash: values.randomId32(),
    name: "Summary",
    specUri: "https://writer.invalid/spec",
    category: "other",
    deliverySecs: 86400,
  });
  const accounts = instructions[0]!.accounts!.map((a) => a.address);
  expect(accounts.slice(5, 9)).toEqual([(await allowlist())[0], USDC, await ata(provider.address), SPL]);
  expect(await chain.readRawAccount(await ata(provider.address))).toBeNull();
  const update = { ...termsInput, listing: accounts[0]!, spec: null };
  await sendUpdateListing(chain, provider, update);
  expect(instructions[1]!.accounts?.at(-1)?.address).toBe((await allowlist())[0]);
  await enable(false);
  await expect(sendUpdateListing(chain, provider, update)).rejects.toThrow();
  expect(instructions).toHaveLength(2);
});

async function approveUsdcHire() {
  const { wallet, listing, sandbox } = world;
  const buyer = await wallet.createAgent("Buyer");
  const raw = sandbox.market.svm.getAccount(listing);
  if (!raw.exists) throw new Error("No listing");
  const bytes = getServiceListingEncoder().encode({
    ...getServiceListingDecoder().decode(raw.data),
    price: 1000001n,
    priceMint: some(USDC),
  });
  sandbox.market.svm.setAccount({ ...raw, data: Uint8Array.from(bytes), space: BigInt(bytes.length) });
  const { approval } = await wallet.hire(
    {
      agentId: buyer.id,
      listing,
      idempotencyKey: "coast-poem",
      request: "Write a short poem about the coast.",
      expectedMint: USDC,
      expectedPriceLamports: "1000001",
    },
    true,
  );
  return wallet.decideApproval(approval!.id, true);
}

function refused() {
  return new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    statusCode: 429, message: "Too Many Requests", headers: new Headers(),
  });
}

function networkError(cause: unknown) {
  return new WalletError("NETWORK", "The network could not be reached. Try again in a moment.", { cause });
}

it.skipIf(!programPath)("retries a USDC hire as the RPC pause ends, while background passes still wait", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const polls = new PollPolicy();
    polls.set({ walletTickSeconds: 900, visible: false, backgroundPolling: false });
    const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1, onRefusal: ms => polls.noteRefusal(ms) });
    let attempts = 0, payments = 0;
    world = await startWorld({
      programPath: programPath!, config: { polls, now: () => Date.now() },
      chain: base => ({
        ...base,
        get rpcPaused() { return limit.paused; },
        async quoteFee() {
          attempts++;
          return limit.run(async () => {
            if (attempts === 1) throw refused();
            return base.transferFeeLamports;
          }).catch(cause => { throw networkError(cause); });
        },
      }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        if (getCompiledTransactionMessageDecoder().decode(tx.messageBytes).staticAccounts.includes(USDC)) payments++;
        return base.sendAndConfirm(tx, guard);
      } }),
    });
    const owner = await seed();
    const { wallet, sandbox } = world;
    const job = await approveUsdcHire();
    expect(job.status).toBe("starting");
    expect(limit.paused).toBe(true);
    wallet.start();
    await wallet.tick();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(attempts).toBe(1);
    expect(payments).toBe(0);
    expect(await balance(owner)).toBe(10_000_000n);
    await vi.advanceTimersByTimeAsync(1);
    expect(polls.backingOff()).toBe(true);
    expect(await wallet.getJob(job.id, true)).toMatchObject({ status: "waiting", task: job.task });
    await wallet.tick();
    expect(attempts).toBe(2);
    expect(payments).toBe(1);
    expect(await wallet.listJobs({ role: "buying" }, true)).toHaveLength(1);
    expect(await readTask(sandbox.chain, job.task as Address)).toMatchObject({ creator: owner, rewardAmount: 1_000_001n });
    expect(await balance(owner)).toBe(8_999_999n);
  } finally {
    vi.useRealTimers();
  }
});

it.skipIf(!programPath)("keeps a restored USDC hire funded through an RPC pause after eight refusals", async () => {
  let attempts = 0, paused = false;
  world = await startWorld({ programPath: programPath!, chain: base => ({
    ...base, network: "localnet",
    get rpcPaused() { return paused; },
    async quoteFee() {
      if (++attempts <= 8) throw networkError(refused());
      return base.transferFeeLamports;
    },
  }) });
  const owner = await seed();
  const { wallet, clock } = world;
  const job = await approveUsdcHire();
  for (let i = 1; i < 8; i++) {
    clock.now += 15_000;
    await wallet.tick();
  }
  expect(attempts).toBe(8);
  const saved = join(world.dataDir, "hire.agencbackup");
  const password = "local hire backup";
  await wallet.exportBackup(password, saved);
  clock.now += 15_000;
  await wallet.tick();
  expect(attempts).toBe(9);
  expect(await balance(owner)).toBe(8_999_999n);
  await wallet.close();

  const dataDir = join(world.dataDir, "restored");
  await restoreBackup({ dataDir, unlockSecret: world.secret, text: readFileSync(saved, "utf8"),
    password, network: "localnet", now: clock.now });
  world.wallet = await world.reopen({ dataDir });
  // Opening the job adopts the funded task before the next housekeeping pass.
  expect((await world.wallet.getJob(job.id, true)).statusText).not.toContain("Nothing was spent");
  paused = true;
  clock.now += 120_000;
  await world.wallet.tick();
  const current = await world.wallet.getJob(job.id, true);
  expect(current).toMatchObject({ status: "waiting", task: job.task });
  expect(current.statusText).not.toContain("Nothing was spent");
  expect(attempts).toBe(9);
  expect(await balance(owner)).toBe(8_999_999n);
}, 120_000);

it.skipIf(!programPath)("respects failure back-off when a USDC retry cannot read the trusted moderators", async () => {
  let attempts = 0, reads = 0, task: string | null = null;
  world = await startWorld({
    programPath: programPath!, config: { now: () => Date.now() },
    chain: base => ({
      ...base,
      async quoteFee() {
        if (++attempts === 1) throw networkError(refused());
        return base.transferFeeLamports;
      },
      async readAccountInfo(account) {
        if (account === task) reads++;
        return base.readAccountInfo(account);
      },
    }),
  });
  const owner = await seed();
  const job = await approveUsdcHire();
  task = job.task;
  const attest = vi.spyOn(world.sandbox.services, "trustedModerators")
    .mockRejectedValue(new WalletError("NETWORK", "The safety check is unavailable."));
  vi.useFakeTimers();
  try {
    const { wallet } = world;
    const start = Date.now();
    wallet.start();
    await wallet.tick(); // Join the initial pass.
    // Retry at 5 s, then wait 60, 120, 240 and 300 s. Opening a starting job
    // waits for its lock without running another funding step.
    for (const seconds of [5, 65, 185, 425, 600]) {
      await vi.advanceTimersByTimeAsync(start + seconds * 1_000 - Date.now());
      expect((await wallet.getJob(job.id, true)).status).toBe("starting");
    }
    expect(attest).toHaveBeenCalledTimes(4);
    expect(reads).toBe(4);
    expect(attempts).toBe(1);
    expect(await balance(owner)).toBe(10_000_000n);
  } finally {
    vi.useRealTimers();
    attest.mockRestore();
  }
});

it.skipIf(!programPath)("bounds a USDC hire through consecutive RPC pauses without sending into the pause", async () => {
  let attempts = 0;
  world = await startWorld({ programPath: programPath!, chain: base => ({
    ...base,
    get rpcPaused() { return attempts > 0; },
    async quoteFee() { attempts++; throw networkError(refused()); },
  }) });
  const owner = await seed();
  const { wallet, clock } = world;
  const job = await approveUsdcHire();
  for (let i = 0; i < 8; i++) {
    clock.now += 119_999;
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).status).toBe("starting");
    clock.now++;
    await wallet.tick();
  }
  expect(attempts).toBe(1);
  expect(await wallet.getJob(job.id, true)).toMatchObject({
    status: "failed", statusText: "The order did not reach the marketplace. Nothing was spent.",
  });
  expect(await balance(owner)).toBe(10_000_000n);
});

it.skipIf(!programPath).each(["order", "request"])("ends a repeatedly refused USDC %s after eight retries", async what => {
  let attempts = 0;
  world = await startWorld({ programPath: programPath!, chain: base => ({
    ...base, async quoteFee() { attempts++; throw networkError(refused()); },
  }) });
  const { wallet, clock, sandbox } = world;
  const owner = await seed();
  const before = await world.balance(owner);
  const job = what === "order" ? await approveUsdcHire() : await approvedPost(wallet, input);
  await wallet.tick();
  expect(attempts).toBe(1);
  for (let i = 0; i < 10; i++) {
    clock.now += 15_000;
    await wallet.tick();
  }
  expect(attempts).toBe(9);
  expect(await wallet.getJob(job.id, true)).toMatchObject({
    status: "failed", statusText: `The ${what} did not reach the marketplace. Nothing was spent.`,
  });
  expect(await readTask(sandbox.chain, job.task as Address)).toBeNull();
  expect(await balance(owner)).toBe(10_000_000n);
  expect(await world.balance(owner)).toBe(before);
});

it.skipIf(!programPath)("waits for a wrapped RPC pause and a successful task read before retrying a USDC hire", async () => {
  let attempts = 0, blockRead: string | null = null, blocked = 0;
  const log: string[] = [];
  world = await startWorld({ programPath: programPath!, config: { log: line => log.push(line) }, chain: base => ({
    ...base,
    async quoteFee() {
      if (++attempts === 1) throw networkError(new RpcBusyError(world.clock.now + 30_000));
      if (attempts === 2) throw networkError(Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" }));
      return base.transferFeeLamports;
    },
    async readAccountInfo(account) {
      if (blockRead === account) {
        blocked++;
        throw new WalletError("NETWORK", `Could not read ${account} at https://rpc.invalid/?private=test`, { cause: refused() });
      }
      return base.readAccountInfo(account);
    },
  }) });
  const owner = await seed();
  const { wallet, clock } = world;
  const job = await approveUsdcHire();
  clock.now += 29_999;
  await wallet.tick();
  expect(attempts).toBe(1);
  blockRead = job.task;
  clock.now++;
  await wallet.tick();
  expect(blocked).toBe(1);
  expect(attempts).toBe(1);
  blockRead = null;
  clock.now += 15_000;
  await wallet.tick();
  expect(attempts).toBe(2);
  clock.now += 15_000;
  await wallet.tick();
  expect(attempts).toBe(3);
  expect((await wallet.getJob(job.id, true)).status).toBe("waiting");
  expect(await balance(owner)).toBe(8_999_999n);
  expect(log.filter(line => line.startsWith(`job ${job.id} `))).toEqual(
    [1, 2, 3].map(n => `job ${job.id} send refused before signing (WalletError). Retry ${n} of 8.`),
  );
});

it.skipIf(!programPath).each([false, true])("never resends after a signed USDC hire loses its reply (landed=%s)", async landed => {
  let sends = 0, blind = false, signature = "";
  world = await startWorld({
    programPath: programPath!,
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (!getCompiledTransactionMessageDecoder().decode(tx.messageBytes).staticAccounts.includes(USDC))
        return base.sendAndConfirm(tx, guard);
      sends++;
      signature = getSignatureFromTransaction(tx);
      if (landed) await base.sendAndConfirm(tx, guard);
      blind = true;
      throw networkError(refused());
    } }),
    chain: base => ({
      ...base,
      clientFor(signer, options) {
        const client = base.clientFor(signer, options);
        return { ...client, async send(...args) {
          try { return await client.send(...args); }
          catch (error) {
            // Even an adapter that loses the SDK's signature cannot turn a signed send into a refusal.
            if (!landed) throw new AgencError("No reply", { cause: networkError(refused()) });
            throw error;
          }
        } };
      },
      async readAccountInfo(account) {
        if (blind) throw networkError(refused());
        return base.readAccountInfo(account);
      },
    }),
  });
  const owner = await seed();
  const job = await approveUsdcHire();
  expect(job.status).toBe("starting");
  expect(signature).not.toBe("");
  await world.wallet.close();
  world.wallet = await world.reopen();
  blind = false;
  world.clock.now += 15_000;
  await world.wallet.tick();
  world.clock.now += 151_000;
  await world.wallet.tick();
  const current = await world.wallet.getJob(job.id, true);
  expect(sends).toBe(1);
  expect((await world.wallet.callOutcome(job.agentId, "hire", "coast-poem")).receipt?.signatures.hire).toBe(signature);
  expect(current.task).toBe(job.task);
  expect(current.status).toBe(landed ? "waiting" : "failed");
  if (!landed) expect(current.statusText).toBe("The task could not be confirmed. Check its address and balances before retrying. A SOL fee may apply.");
  expect(await balance(owner)).toBe(landed ? 8_999_999n : 10_000_000n);
});

it("constructs a guarded humanless USDC hire with the buyer and vault ATAs", async () => {
  let keys: readonly (Address | undefined)[] = [];
  world = await startWorld({
    transport: (base) => ({
      ...base,
      async sendAndConfirm(tx, guard) {
        const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
        if (message.staticAccounts.includes(USDC)) {
          if (!("instructions" in message)) throw new Error("Unsupported message format.");
          const hire = message.instructions.find((ix) => message.staticAccounts[ix.programAddressIndex] === program)!;
          keys = hire.accountIndices!.map((index) => message.staticAccounts[index]);
          throw new Error("Stopped before the SOL-only fixture.");
        }
        return base.sendAndConfirm(tx, guard);
      },
    }),
  });
  const owner = await seed();
  await approveUsdcHire().catch(() => null);
  expect(keys.length).toBeGreaterThan(16);
  const { book, vault } = await tokenFunds(keys[0]!);
  expect(keys.slice(-7, -1)).toEqual([(await allowlist())[0], book, USDC, await ata(owner), vault, SPL]);
});

it.skipIf(!programPath).each([
  ["lists, hires, delivers and pays a USDC service through the wallet worker", "ready"],
  ["runs a USDC tool hire below the open work floor with main balance approval and owner settlement", "tool"],
  ["confirms a USDC payout and credits the seller while Market is hidden", "hidden"],
  ["waits for collection of a deferred USDC seller payment", "frozen"],
  ["reserves a USDC operator credit without increasing seller proceeds", "operator"],
  ["clears the automatic claim journal on an admission veto after SDK simulation", "veto"],
  ["quotes a single partial provider ATA across two new USDC listings", "quote"],
] as const)(
  "%s",
  async (_, state) => {
    const { eventually } = await import("./harness.js");
    const trace = claimTrace("automatic", state === "veto");
    const table = state === "operator" ? (await (await import("@solana/kit")).generateKeyPairSigner()).address : undefined;
    world = await startWorld({
      programPath: programPath!,
      ...(table && { rewardLookupTable: { address: table, mint: USDC } }),
      ...trace.hooks,
      earn: {
        assertNewClaimsOpen: trace.admission,
        executor: {
          argv: reportArgv,
          mode: "sandboxed",
          envAllowlist: [],
          timeoutMs: 30000,
        },
        pollIntervalMs: 150,
      },
    });
    const { wallet } = world;
    const creator = await seed();
    const seller = await wallet.createAgent("Writer");
    const buyer = await wallet.createAgent("Buyer");
    const operator = state === "operator" ? (await world.sandbox.market.fundedSigner()).address : undefined;
    if (table) {
      const { treasury } = await readProtocolConfig(world.sandbox.chain);
      const [protocol] = await findProtocolConfigPda();
      put(table, Buffer.from(getAddressLookupTableEncoder().encode({
        addresses: [protocol, SYSTEM_PROGRAM_ADDRESS, SPL, USDC, treasury, await ata(treasury)],
        authority: null, deactivationSlot: 0xffff_ffff_ffff_ffffn,
        lastExtendedSlot: 0n, lastExtendedSlotStartIndex: 0,
      })), ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS);
      world.sandbox.market.svm.warpToSlot(2n);
    }
    const { DEFAULT_SELLER_TERMS } = await import("../src/client/seller-terms.js");
    const offer = {
      name: "Salt report",
      ...(operator && { terms: { ...DEFAULT_SELLER_TERMS, operator, operatorFeeBps: 100 } }),
      summary: "One page on salt water.",
      price: input.reward,
      enableEarns: true as const,
      setupId: "usdc-test",
    };
    if (state === "tool") {
      const enable = await wallet.quoteEarn(seller.id, undefined, undefined, 200);
      await wallet.setEarn(seller.id, true, 200, enable.quoteId);
    }
    const destination = await ata(seller.address as Address);
    put(destination, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000n);
    const old = await wallet.quoteEarn(seller.id, offer);
    put(destination, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 999_999n);
    await expect(wallet.setOffer(seller.id, offer, undefined, old.quoteId)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    put(destination, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000n);
    const funding = await wallet.quoteEarn(seller.id, offer);
    expect(funding.sellerFunding!.usdcAccountRent!.lamports).toBe("1039280");
    put(destination, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_001n);
    await wallet.setOffer(seller.id, offer, undefined, funding.quoteId);
    const listing = await eventually(async () => {
      await wallet.tick();
      const row = (await wallet.overview()).agents.find((a) => a.id === seller.id)?.earn.offer;
      return row?.status === "live" && row.listing;
    });
    const provider = seller.address as Address;
    expect(await world.sandbox.chain.readRawAccount(await ata(provider))).not.toBeNull();
    if (state === "tool") {
      await expect(wallet.childHires.setPolicy(seller.id, listing, { allowedListings: [world.listing],
        maxDebitLamports: "10000000", returnBeforeSecs: 60, reviewWindowSecs: 60, sharing: "public-brief" }))
        .rejects.toThrow(/parent priced in SOL/i);
      await wallet.childHires.setPolicy(seller.id, listing, null);
      expect((await wallet.overview()).agents.find(agent => agent.id === seller.id)?.earn.minPayCents).toBe(200);
    }
    if (state === "quote") {
      // The old offer needs a replacement listing. The second offer shares its ATA.
      const { getServiceListingDecoder, getServiceListingEncoder, ListingState } = await import("@tetsuo-ai/marketplace-sdk");
      const { svm } = world.sandbox.market;
      const raw = svm.getAccount(listing as Address);
      if (!raw.exists) throw new Error("Missing first listing");
      const bytes = getServiceListingEncoder().encode({
        ...getServiceListingDecoder().decode(raw.data), state: ListingState.Retired,
      });
      svm.setAccount({ ...raw, data: Uint8Array.from(bytes) });
      put(await ata(provider), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000n);
      const both = await wallet.quoteEarn(seller.id, { ...offer, name: "Second report", setupId: "second" });
      expect(both.sellerFunding!.usdcAccountRent!.lamports).toBe("1039280");
      expect(both.sellerFunding!.listingRent.lamports).toBe(String(2 * 5_742_000));
      return;
    }
    trace.watch(world.dataDir, seller.id);
    await fund(provider, 1_000_000n);
    const approvalId = await (async () => {
      if (state !== "tool") return (await wallet.hire(
        { agentId: buyer.id, listing, request: input.request, expectedMint: USDC, expectedPriceLamports: "1000001" },
        true,
      )).approval!.id;
      const { runMarketTool } = await import("../src/client/tools.js");
      const client: import("../src/client/socket-client.js").WalletClient = {
        agentId: buyer.id, role: "agent", close() {},
        call: (async (method: string, args: unknown) => {
          if (method === "market.find") return wallet.findPage(args as Parameters<typeof wallet.findPage>[0]);
          if (method === "market.hire") return wallet.hire(args as Parameters<typeof wallet.hire>[0]);
          if (method === "approvals.wait") return wallet.waitApproval((args as { approvalId: string }).approvalId, 1, buyer.id);
          throw new Error("Unexpected method " + method);
        }) as import("../src/client/socket-client.js").WalletClient["call"],
      };
      const found = await runMarketTool(client, buyer.id, "market_find", { query: "Salt report" });
      const service = found.services!.find(row => row.id === listing)!;
      expect(service).toMatchObject({ price: "1.000001 USDC", price_mint: USDC, price_units: "1000001" });
      if (!("price_mint" in service)) throw new Error("Missing token price");
      const hire = () => runMarketTool(client, buyer.id, "market_hire", {
        service: listing, request: input.request, price_mint: service.price_mint,
        price_units: service.price_units, price_decimals: service.price_decimals, max_price_usd: 2,
      }, { idempotencyKey: "hire-once", approvalWaitMs: 1 });
      const pending = await hire();
      expect(pending.job).toMatchObject({ status: "needs_approval", price: "1.000001 USDC" });
      expect((await hire()).job?.job_id).toBe(pending.job!.job_id);
      const cards = await wallet.listApprovals();
      expect(cards).toHaveLength(1);
      expect(cards[0]!.fromMain.lamports).toEqual(cards[0]!.total!.lamports);
      expect(cards[0]!.price).toMatchObject(input.reward);
      return cards[0]!.id;
    })();
    const before = await world.balance(provider);
    const job = await wallet.decideApproval(approvalId, true);
    if (state === "veto") {
      await eventually(async () => trace.refused());
      expect(await balance(provider)).toBe(1_000_000n);
      expect(await world.balance(provider)).toBe(before);
      return;
    }
    await eventually(async () => (await wallet.getJob(job.id, true)).status === "delivered");
    expect(await balance(provider)).toBe(1_000_000n);
    trace.verify();
    const visible = state !== "hidden";
    wallet.setPolls({ visible, looking: visible });
    const displayedUsdc = async () => (await wallet.overview({ fresh: !visible })).agents.find(a => a.id === seller.id)?.usdcBalance?.units;
    expect(await displayedUsdc()).toBe("1000000");
    if (state === "frozen") await fund(provider, 1_000_000n, 2);
    if (state === "tool") {
      const record = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
      await expect(wallet.approveJob(job.id, undefined, false, buyer.id, record.quote!.id)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
      expect(await balance(provider)).toBe(1_000_000n);
    }
    const paid = await confirmPayout(wallet, job.id);
    if (operator) {
      expect(paid.usdcReceipts).toContainEqual(expect.objectContaining({ payerFee: expect.stringMatching(/^[1-9]/),
        usdcMovements: expect.arrayContaining([expect.objectContaining({kind: "operator fee", deferred: true})]) }));
      expect(await balance(provider)).toBe(1_940_001n);
      expect(await outstandingCredit(world.sandbox.chain, job.task as Address, operator)).toBe(10_000n);
      const history = await wallet.readMoneyHistory({ jobId: job.id });
      const receipt = await wallet.getJob(job.id, true);
      expect(receipt.operatorPayment).toMatchObject({ address: operator, paid: { units: "0" },
        credited: { units: "10000" }, forfeited: { units: "0" }, sellerNet: { units: "940001" } });
      expect(receipt.statusText).toContain("Seller received 0.940001 USDC");
      expect(history.rows.filter(row => row.account === creator).flatMap(row => row.usdcMovements ?? []))
        .toContainEqual(expect.objectContaining({ kind: "operator fee", recipient: operator, deferred: true }));
      return;
    }
    if (state === "frozen") {
      const task = job.task as Address;
      const sellerJob = "earn_" + seller.id + "_" + task;
      const { chain } = world.sandbox;
      const open = () => wallet.getJob(sellerJob, true);
      const pending = await eventually(async () => {
        const view = await open();
        return view.statusText.includes("still owed") && view;
      });
      expect(await outstandingCredit(chain, task, provider)).toBe(950_001n);
      expect(pending.status).toBe("problem");
      const readAsSeller = () => wallet.getJob(sellerJob, false, seller.id);
      await expect(wallet.getJob(sellerJob, false, buyer.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
      wallet.setPolls({ visible: false, looking: false });
      const sellerView = await readAsSeller();
      for (const view of [pending, sellerView]) {
        expect(view.statusText).toMatch(/buyer paid.*0\.950001 USDC is still owed/i);
        expect(view.statusText).toMatch(/owner.*Market.*Home.*Check USDC credits/i);
        expect(view.error).not.toMatch(/Open this job again/);
      }
      expect(sellerView.status).toBe("problem");
      const listed = (await wallet.listJobs({ agentId: seller.id, role: "working" }, false)).find(row => row.id === sellerJob)!;
      expect(listed.statusText).toMatch(/buyer paid.*0\.950001 USDC at settlement.*Check USDC credits/i);
      expect(listed.statusText).not.toContain("still owed");
      const { book, vault } = await tokenFunds(task);
      const saved = world.sandbox.market.svm.getAccount(book);
      if (!saved.exists) throw new Error("Missing token ledger");
      put(book, Buffer.alloc(saved.data.length), program);
      const unchecked = await readAsSeller();
      world.sandbox.market.svm.setAccount(saved);
      expect(unchecked.statusText).toContain("Check USDC credits");
      expect(unchecked.statusText).not.toMatch(/still owed/);
      wallet.setPolls({ visible: true, looking: true });
      expect((await wallet.overview()).agents.find(a => a.id === seller.id)?.usdcEarned?.units).toBe("0");
      const request = { task, recipient: provider, units: "950001" };
      await expect(wallet.quoteCredit(request)).rejects.toThrow(/frozen/);
      await fund(provider, 1_000_000n);
      // The wallet closes the paid job by itself and brings its deposits back to this same balance. That comes first.
      await eventually(async () => (await wallet.listActivity()).some(a => a.kind === "tidied" && a.jobId === job.id && a.text.startsWith("Collected")));
      const before = await chain.getBalance(wallet.mainAddress);
      const returned = await chain.getBalance(book) + await chain.getBalance(vault);
      const quote = await wallet.quoteCredit(request);
      expect(quote.createRecipientAccount).toBe(false);
      const collected = await wallet.confirmTransfer(quote.id);
      expect(collected.collected?.units).toBe("950001");
      expect(await chain.getBalance(wallet.mainAddress)).toBe(before + returned - 5_000n);
      expect(await outstandingCredit(chain, task, provider)).toBe(0n);
      await eventually(async () => (await wallet.overview()).agents.find(a => a.id === seller.id)?.usdcEarned?.units === "950001");
      expect((await wallet.listActivity()).filter(a => a.signature === collected.signature)).toHaveLength(1);
      expect((await open()).status).toBe("paid");
      expect((await open()).price.units).toBe("950001");
      expect((await readAsSeller()).statusText).not.toMatch(/still owed|Check USDC credits/);
    }
    expect(await balance(provider)).toBe(1_950_001n);
    expect(await displayedUsdc()).toBe("1950001");
    await eventually(
      async () =>
        (await wallet.overview({ fresh: true })).agents.find((a) => a.id === seller.id)?.usdcEarned?.units === "950001",
    );
  },
  60000,
);

it("keeps dispute evidence private until the USDC bond and SOL rent have landed", async () => {
  const { eventually } = await import("./harness.js");
  let watching = false;
  let sends = 0;
  let drain = false;
  let provider: Address;
  let sol: bigint | null = null;
  const events: string[] = [];
  world = await startWorld({
    earn: { executor: { argv: reportArgv, mode: "sandboxed", envAllowlist: [], timeoutMs: 30000 }, pollIntervalMs: 150 },
    chain: base => accountsThrough(base, (key, row) => key === provider && sol !== null && row ? { ...row, lamports: sol } : row),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (!watching) return base.sendAndConfirm(tx, guard);
      sends++;
      if (drain) await fund(provider, 599_999n);
      const result = await base.sendAndConfirm(tx, guard);
      events.push("confirmed");
      return result;
    } }),
    services: base => ({ ...base, resultUploader(signer) {
      const uploader = base.resultUploader(signer);
      return uploader && { ...uploader, fetch: async (url, init) => {
        if (watching) events.push("file");
        return uploader.fetch(url, init);
      } };
    }, async postChangeRequest(envelope, signer, options) {
      if (envelope.role === "worker") events.push("note");
      await base.postChangeRequest!(envelope, signer, options);
    } }),
  });
  const { wallet, sandbox } = world;
  await seed();
  const seller = await wallet.createAgent("Writer");
  const buyer = await wallet.createAgent("Buyer");
  provider = seller.address as Address;
  const offer = { name: "Salt report", summary: "One page on salt water.", price: input.reward,
    enableEarns: true as const, setupId: "usdc-dispute" };
  const funding = await wallet.quoteEarn(seller.id, offer);
  await wallet.setOffer(seller.id, offer, undefined, funding.quoteId);
  const listing = await eventually(async () => {
    await wallet.tick();
    const row = (await wallet.overview()).agents.find(a => a.id === seller.id)?.earn.offer;
    return row?.status === "live" && row.listing;
  });
  await fund(provider, 1_000_000n);
  const { approval } = await wallet.hire({ agentId: buyer.id, listing, request: input.request,
    expectedMint: USDC, expectedPriceLamports: "1000001" }, true);
  const job = await wallet.decideApproval(approval!.id, true);
  await eventually(async () => (await wallet.getJob(job.id, true)).status === "delivered");
  await confirmDecision(wallet, job.id, "reject");
  const id = "earn_" + seller.id + "_" + job.task;
  const terms = (await wallet.reviewRecord(id)).quote!;
  expect(terms.bond.units).toBe("600000");
  const draft = await wallet.draftReview(id, "dispute", "The report covers the requested topic.", [], seller.id);
  const file = Buffer.from("The requested evidence.");
  const hash = createHash("sha256").update(file).digest("hex");
  const confirm = () => wallet.confirmReview(id, { ...draft, files: [{ name: "proof.txt", base64: file.toString("base64") }] }, true);
  const before = await world.balance(provider);
  watching = true;
  await fund(provider, 599_999n);
  await expect(confirm()).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY", message: expect.stringContaining("0.000001 USDC") });
  expect(events).toEqual([]);
  expect((await wallet.reviewRecord(id)).publication).toBeUndefined();
  await fund(provider, 600_000n, 2);
  await expect(confirm()).rejects.toThrow(/frozen/);
  const foreign = Buffer.from((await sandbox.chain.readRawAccount(await ata(provider)))!.data);
  foreign.set(key(buyer.address as Address), 32);
  foreign[108] = 1;
  put(await ata(provider), foreign);
  await expect(confirm()).rejects.toThrow(/USDC accounts could not be verified/);
  put(await ata(provider), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 0n);
  await expect(confirm()).rejects.toThrow(/0\.60 USDC/);
  await fund(provider, 600_000n);
  sol = BigInt(terms.disputeTotal.lamports) - 1n;
  await expect(confirm()).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY", message: expect.stringContaining("0.000000001 SOL") });
  sol += 2n;
  await expect(confirm()).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY", message: expect.stringContaining("minimum balance") });
  sol = null;
  expect(sends).toBe(0);
  expect(events).toEqual([]);
  expect(await sandbox.services.fetchFile(hash)).toBeNull();
  expect(await world.balance(provider)).toBe(before);

  // The token balance changes after the last check. The program refuses the
  // signed transaction. A subsequent owner decision needs a fresh blockhash.
  drain = true;
  await expect(confirm()).rejects.toThrow(/Check the review transaction/);
  expect(sends).toBe(1);
  expect(events).toEqual([]);
  expect(await sandbox.services.fetchFile(hash)).toBeNull();
  expect(await world.balance(provider)).toBe(before - 5000n);
  drain = false;
  sandbox.market.expireBlockhash();
  await fund(provider, 600_000n);
  const record = await wallet.reviewRecord(id);
  expect(record.publication).toMatchObject({ notSent: true, hashes: [], published: [] });
  await confirm();
  expect(sends).toBe(2);
  expect(events).toEqual(["confirmed", "file", "note"]);
  expect(await balance(provider)).toBe(0n);
  expect(before - await world.balance(provider)).toBe(5000n + BigInt(terms.disputeTotal.lamports));
  expect(Buffer.from((await sandbox.services.fetchFile(hash))!)).toEqual(file);
  const entry = (await wallet.reviewRecord(id)).entries.find(e => e.action === "dispute");
  expect(entry?.note).toBe(draft.note);
  expect(entry?.attachments[0]?.hash).toBe(hash);
}, 60_000);

// Use the SOL fixture to reach the lifecycle state, then replace only the
// reward accounts. Simulate, sign and execute each exit against the VM.
it.each(["approve", "cancel", "bond", "expiry", "ruling"])(
  "signs a USDC %s with canonical payees",
  async (action) => {
    const { generateKeyPairSigner, some } = await import("@solana/kit");
    const { getTaskEncoder } = await import("@tetsuo-ai/marketplace-sdk");
    const { readAgent } = await import("../src/market.js");
    const { REVIEW_ALLOWANCE } = await import("./harness.js");
    const table = (await generateKeyPairSigner()).address;
    let metas: Address[] = [];
    let loadedMint = false;
    world = await startWorld({
      rewardLookupTable: { address: table, mint: USDC },
      transport: (base) => ({
        ...base,
        async sendAndConfirm(tx, guard) {
          const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
          const lookups = message.version === 0 ? message.addressTableLookups : undefined;
          const keys = transactionAccounts(tx, lookups?.length
            ? await base.resolveAddressLookupTables!(lookups.map(t => t.lookupTableAddress)) : undefined);
          const result = await base.sendAndConfirm(tx, guard);
          if (message.version === 0) {
            const current = message.instructions.find(ix =>
              keys[ix.programAddressIndex] === program && ix.accountIndices?.some(i => keys[i] === USDC));
            if (current) {
              metas = current.accountIndices!.map(i => keys[i]!);
              loadedMint = !message.staticAccounts.includes(USDC);
            }
          }
          return result;
        },
      }),
    });
    const { wallet, sandbox, listing } = world;
    const buyer = await wallet.createAgent("Buyer");
    await wallet.setPolicy(buyer.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
    await wallet.fundAgent(buyer.id, { usdCents: 500 });
    const { job } = await wallet.hire({ agentId: buyer.id, listing, request: "Write a haiku." });
    if (action !== "cancel") {
      await sandbox.workOnce();
      await wallet.getJob(job.id, true);
      if (action !== "approve") await confirmDecision(wallet, job.id, "reject");
    }
    const task = job.task as Address;
    const worker = job.provider as Address;
    const source = (await readTask(sandbox.chain, task))!;
    const provider = (await readAgent(sandbox.chain, worker))!.authority;
    const { treasury } = await readProtocolConfig(sandbox.chain);
    await seed();
    await fund(source.creator, 9_000_000n);
    await fund(provider, 90_000_000n);
    const { vault, book, escrow } = await tokenFunds(task);
    // A distinct operator pushes the multisig ruling above the inline limit.
    const operator = (await generateKeyPairSigner()).address;
    if (action === "ruling") await fund(operator, 0n);
    const raw = sandbox.market.svm.getAccount(task)!;
    if (!raw.exists) throw new Error("Expected a funded task.");
    sandbox.market.svm.setAccount({
      ...raw,
      data: getTaskEncoder().encode({
        ...source, rewardMint: some(USDC), ...(action === "ruling" && { operator, operatorFeeBps: 100 }),
      }),
    } as never);
    const [protocol] = await findProtocolConfigPda();
    put(table, Buffer.from(getAddressLookupTableEncoder().encode({
      addresses: [protocol, SYSTEM_PROGRAM_ADDRESS, SPL, USDC, treasury, await ata(treasury)],
      authority: null, deactivationSlot: 0xffff_ffff_ffff_ffffn,
      lastExtendedSlot: 0n, lastExtendedSlotStartIndex: 0,
    })), ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS);
    sandbox.market.svm.warpToSlot(2n);
    await fund(escrow, source.rewardAmount);
    put(book, emptyLedger(task, source.creator, 300_000n, 640_045n), program, 6_883_440n);
    await enable(false);
    if (action === "ruling") await sandbox.disputeTurnDown({ task, providerAgent: worker });
    if (action === "expiry") sandbox.advanceClock(3 * 86400 + 1);
    const show = await wallet.getJob(job.id, true);
    expect(show.price.mint).toBe(USDC);
    const overview = await wallet.overview();
    expect(overview.main.usdcHeld?.units).toBe("0");
    expect(overview.agents.find((agent) => agent.id === buyer.id)?.usdcHeld?.units).toBe(String(source.rewardAmount));
    if (action === "approve") {
      const record = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
      expect(record.quote?.bond).toMatchObject({ units: "640045", mint: USDC });
      await confirmPayout(wallet, job.id);
    } else if (action === "cancel") await wallet.refundJob(job.id, true);
    else if (action === "ruling")
      await sandbox.ruleOnTurnedDown({ task, providerAgent: worker, payProvider: true });
    else if (action === "bond") await sandbox.disputeTurnDown({ task, providerAgent: worker });
    else await wallet.tick();
    if (action === "ruling") {
      expect(loadedMint).toBe(true);
      expect(metas).toContain(await ata(operator));
      expect(await balance(operator)).toBe(source.rewardAmount / 100n);
    }
    expect(metas).toContain(book);
    expect(metas).toContain(vault);
    expect(metas).toContain(SPL);
    if (action === "cancel") expect(metas).toContain(await ata(source.creator));
    else expect(metas).toContain(await ata(provider));
    if (action === "expiry" || action === "ruling")
      expect(metas.slice(19, 27)).toEqual([
        book,
        escrow,
        vault,
        USDC,
        SPL,
        await ata(source.creator),
        await ata(provider),
        await ata(treasury),
      ]);
    if (action === "approve") expect(metas).toContain(await ata(treasury));
  },
  15000,
);

it.skipIf(!("withRewardAccounts" in facade))(
  "quotes a chosen worker's USDC deposit and blocks signing after it disappears",
  async () => {
    const { some } = await import("@solana/kit");
    const { getTaskEncoder } = await import("@tetsuo-ai/marketplace-sdk");
    const { eventually, setEarnWithApproval } = await import("./harness.js");
    let sends = 0;
    let checking = false;
    let simulated = true;
    let walletBalance: bigint | null = null;
    let signer: Address | undefined;
    let fee = 5350n;
    world = await startWorld({
      earn: {
        executor: {
          argv: reportArgv,
          jobRoom: true,
          isolatedJobRoom: true,
          mode: "sandboxed",
          timeoutMs: 10000,
          envAllowlist: [],
        },
        chosenRoomEnabled: () => true,
        checkExecutionReady: async () => {},
        pollIntervalMs: 100,
      },
      chain: (base) => ({
        ...base,
        async getBalance(key) {
          return key === signer && walletBalance !== null ? walletBalance : base.getBalance(key);
        },
        async simulateWork(payer, ix, guards) {
          if (!simulated) return null;
          if (!ix.accounts?.some((meta) => meta.address === USDC)) return base.simulateWork!(payer, ix, guards);
          const claim = ix.accounts[5]!.address;
          const record = ix.accounts[10]!.address;
          if (!await base.readRawAccount(record)) put(record, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000n);
          return {
            changes: [
              { address: payer, delta: String(-3160256n - fee) },
              { address: claim, delta: "2303760" },
              { address: ix.accounts[10]!.address, delta: "733040" },
              { address: ix.accounts[11]!.address, delta: "123456" },
            ],
            fee: String(fee),
          };
        },
      }),
      transport: (base) => ({
        ...base,
        async sendAndConfirm(tx, guard) {
          if (checking) {
            sends++;
            throw new Error("Unexpected payment.");
          }
          return base.sendAndConfirm(tx, guard);
        },
      }),
    });
    const { wallet, sandbox } = world;
    await seed();
    const worker = await wallet.createAgent("Worker");
    wallet.chooseWork(worker.id, true);
    const { task } = await sandbox.postOpenJob({
      title: "Write one line",
      instructions: "One line about water.",
      rewardLamports: 50_000_000n,
      deadlineSeconds: 7200,
    });
    const data = (await readTask(sandbox.chain, task))!;
    const raw = sandbox.market.svm.getAccount(task)!;
    if (!raw.exists) throw new Error("Expected an open task.");
    sandbox.market.svm.setAccount({
      ...raw,
      data: getTaskEncoder().encode({ ...data, rewardAmount: 1_000_001n, rewardMint: some(USDC) }),
    } as never);
    const { book } = await tokenFunds(task);
    const ledger = emptyLedger(task, data.creator, 300_011n, 600_022n);
    ledger.writeUInt32LE(1, 281);
    ledger.set(key(data.creator), 285);
    ledger.writeBigUInt64LE(1n, 317);
    put(book, ledger, program, 7_094_064n);
    await fund(worker.address as Address, 500_000n);
    await wallet.fundAgent(worker.id, { usdCents: 2000 });
    await wallet.setPolicy(worker.id, {
      askAboveCents: 500,
      refill: { enabled: true, topUpToCents: 1, perDayCents: 500 },
    });
    await setEarnWithApproval(wallet, worker.id, true);
    await eventually(
      async () => (await wallet.openWork(worker.id).catch(() => null))?.jobs.some((row) => row.task === task),
      5000,
    );
    signer = worker.address as Address;
    const required = 3_160_256n + 2_790_960n + 1_000_000n;
    walletBalance = required - 1n;
    for (simulated of [false, true]) {
      const page = await wallet.openWork(worker.id, 0, task);
      expect(page.jobs).toHaveLength(0);
      expect(page.shortOfMoney?.needs.units).toBe("1");
    }
    walletBalance = required;
    const quote = await wallet.quoteWork(worker.id, task, "claim");
    expect(quote.job.reward).toMatchObject({ units: "1000001", mint: USDC });
    expect(quote.job.deposit).toMatchObject({ units: "300011", mint: USDC });
    expect(quote.charge).toMatchObject({ units: "3165606", mint: null });
    expect(quote.job.ledgerGrowth?.units).toBe("123456");
    expect(quote.job.recordRent.units).toBe("733040");
    expect(quote.flows.find(flow => flow.label === "Priority fee")?.amount.units).toBe("350");
    checking = true;
    fee++;
    await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
    fee--;
    const changed = await wallet.quoteWork(worker.id, task, "claim");
    ledger.writeBigUInt64LE(2n, 317);
    put(book, ledger, program, 7_094_064n);
    await expect(wallet.decideWork(changed.id, true)).rejects.toThrow();
    const last = await wallet.quoteWork(worker.id, task, "claim");
    await fund(worker.address as Address, 300_010n);
    await expect(wallet.decideWork(last.id, true)).rejects.toThrow();
    const unfunded = await wallet.openWork(worker.id,0,task);
    expect(unfunded.eligibility?.message).toBe("Not enough USDC for the claim deposit. Add 0.000001 USDC to this agent. Fees and rent use SOL.");
    expect(unfunded.shortOfUsdc).toEqual({ jobs: 1, add: "0.000001 USDC" });
    const list = await wallet.openWork(worker.id);
    expect(list.shortOfUsdc).toEqual(unfunded.shortOfUsdc);
    expect(list.shortOfMoney).toBeUndefined();
    await expect(wallet.quoteWork(worker.id, task, "claim")).rejects.toThrow(/Add 0\.000001 USDC to this agent/);
    put(await ata(worker.address as Address), Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 890_000n);
    expect((await wallet.openWork(worker.id, 0, task)).shortOfUsdc).toEqual({ jobs: 1, add: "0.300011 USDC" });
    expect(sends).toBe(0);
  },
  15000,
);

it.each(["closed", "accepted"] as const)("recovers a seller's %s USDC receipt after a hold and counts it once", async outcome => {
  const { emptyState, saveState } = await import("@tetsuo-ai/agenc-worker");
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  let reads = 0;
  let worker: Address;
  world = await startWorld({
    chain: (chain) => ({
      ...chain,
      async findSettlement() {
        reads++;
        if (reads === 1) throw new Error("offline");
        return {
          worker: reads === 2 ? program : worker,
          mint: USDC, priceLamports: 25_000_000n, feeLamports: 1_250_000n, sellerUnits: 23_750_000n, listing: null,
        };
      },
    }),
  });
  const agent = await world.wallet.createAgent("Writer");
  worker = (await world.sandbox.market.fundedSigner()).address;
  const task = (await world.sandbox.market.fundedSigner()).address;
  const owner = world.wallet.mainAddress;
  await world.wallet.close();
  const jobId = "earn_" + agent.id + "_" + task;
  const record = join(world.dataDir, "state.json");
  const store = JSON.parse(readFileSync(record, "utf8"));
  store.workRecords = {
    [jobId]: {
      partiesFinal: true,
      parties: { rewardMint: USDC, creatorWallet: owner, workerRegistration: worker, workerWallet: agent.address,
        claimedAt: null, workerProfile: null },
    },
  };
  writeFileSync(record, JSON.stringify(store));
  const state = emptyState();
  const hash = "ab".repeat(32);
  state.agentIdHex = "cd".repeat(32);
  const at = new Date(world.clock.now).toISOString();
  state.submissions.push({
    task, submissionSignature: "submitted", resultUri: "https://artifacts.example/artifacts/" + hash,
    resultHashHex: hash, rewardAmount: "25000000", title: "Short report",
    ...(outcome === "accepted" && { rewardValue: money(25_000_000n, USDC) }),
    submittedAt: at, settled: true, outcome, settledAt: at, earnedLamports: null, settlementSignature: null,
  });
  saveState(join(world.dataDir, "earn", agent.id), state);
  const polls = new PollPolicy(() => world.clock.now);
  const wallet = (world.wallet = await world.reopen({ polls }));
  const earned = async () => (await wallet.overview()).agents[0]!.usdcEarned?.units;
  wallet.setPolls({ visible: false, looking: false });
  await wallet.getJob(jobId, true);
  expect(reads).toBe(0);
  wallet.setPolls({ visible: true, looking: true });
  polls.noteRefusal(3_600_000);
  await wallet.getJob(jobId, true);
  expect(reads).toBe(0);
  expect(await earned()).toBe("0");
  world.clock.now += 3_600_001;
  expect((await wallet.getJob(jobId, true)).statusText).toContain("could not verify");
  expect((await wallet.getJob(jobId, true)).status).toBe("problem");
  expect(await earned()).toBe("0");
  expect((await wallet.getJob(jobId, true)).price.units).toBe("23750000");
  await wallet.getJob(jobId, true);
  expect(await earned()).toBe("23750000");
  expect(reads).toBe(3);
});

async function registeredWorker() {
  const { market, chain } = world.sandbox;
  const authority = await market.fundedSigner();
  const client = chain.clientFor(authority);
  const agentId = values.randomId32();
  await client.registerAgent({
    authority, agentId, capabilities: 1n, endpoint: "https://worker.invalid",
    metadataUri: null, stakeAmount: 10_000_000n,
  });
  const [worker] = await findAgentPda({ agentId });
  return { authority, worker, client };
}

for (const currency of ["SOL", "USDC"] as const) {
  const token = currency === "USDC";
  const request = token ? input : { request: input.request, reward: { usdCents: 50 } };

  it.each(["early cancel", "late cancel", "expire"])(
    `checks the ${currency} deposit on a claim taken ten minutes before the deadline (%s)`, async exit => {
      world = await startWorld();
      const { wallet, sandbox } = world;
      const { chain } = sandbox;
      const creator = await seed();
      const { authority, worker, client } = await registeredWorker();
      if (token) await fund(authority.address, 1_000_000n);
      const job = await approvedPost(wallet, request);
      const task = job.task as Address;
      const { deadline } = (await readTask(chain, task))!;
      const [pointer] = await findTaskJobSpecPda({ task });
      const spec = getTaskJobSpecDecoder().decode((await chain.readAccount(pointer))!);
      sandbox.advanceClock(Number(deadline) - await chain.clusterTime() - 600);
      const reward = token ? { rewardToken: { mint: USDC, readAccount: chain.readRawAccount } } : {};
      await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: Uint8Array.from(spec.jobSpecHash), ...reward });
      const [claim] = await findClaimPda({ task, bidder: worker });
      const { claimedAt, expiresAt } = getTaskClaimDecoder().decode((await chain.readAccount(claim))!);
      expect(claimedAt).toBe(deadline - 600n);
      expect(expiresAt).toBe(deadline + 3600n);
      expect(expiresAt).toBeGreaterThan(claimedAt + values.CLAIM_RELEASE_GRACE_SECS);
      const [workerCompletionBond] = await findWorkerCompletionBondPda({ task, workerAuthority: authority.address });
      const { treasury } = await readProtocolConfig(chain);
      const expire = async () => client.send([await facade.expireClaim({ authority, task, worker, creator,
        workerCompletionBond, treasury, rentRecipient: authority.address, ...reward })]);
      sandbox.advanceClock(721);
      await expect(expire()).rejects.toThrow(/ClaimNotExpired|not expired|6055|17a7/i);
      sandbox.market.expireBlockhash();
      if (exit !== "early cancel") sandbox.advanceClock(Number(expiresAt) - await chain.clusterTime() + 1);
      const buyerBefore = token ? await balance(creator) : await chain.getBalance(creator);
      const before = token ? await balance(authority.address) : await chain.getBalance(authority.address);
      const rent = await chain.getMinimumBalanceForRentExemption((await chain.readAccount(claim))!.length);
      if (exit === "expire") await expire();
      else {
        await wallet.tick();
        expect((await wallet.getJob(job.id, true)).status).toBe("refunded");
      }
      expect(await chain.readAccount(claim)).toBeNull();
      const returned = exit === "early cancel";
      if (token) {
        expect(await balance(authority.address) - before).toBe(returned ? 300_000n : 0n);
        const priceRefund = exit === "expire" ? 0n : 1_000_001n;
        expect(await balance(creator) - buyerBefore).toBe(priceRefund + (returned ? 0n : 300_000n));
      } else {
        expect(await chain.getBalance(authority.address) - before).toBe(
          rent + (returned ? values.MIN_CLAIM_DEPOSIT_LAMPORTS : 0n) + (exit === "expire" ? 1000n - 5000n : 0n));
        if (exit === "expire") expect(await chain.getBalance(creator) - buyerBefore).toBe(values.MIN_CLAIM_DEPOSIT_LAMPORTS);
      }
    });

  it(`counts the ${currency} cancellation fee with and without record rent`, async () => {
    world = await startWorld();
    const { wallet, sandbox: { chain } } = world;
    const payer = await seed();
    const job = await approvedPost(wallet, request);
    for (const first of [true, false]) {
      const rent = await creatorRecordCost(chain, payer, undefined, token);
      expect(rent > 0n).toBe(first);
      const short = (have: bigint) => cancelShortfall({ ...chain, getBalance: async () => have }, payer, token);
      expect.soft(await short(rent + chain.transferFeeLamports - 1n)).toBe(1n);
      expect.soft(await short(rent + chain.transferFeeLamports)).toBe(0n);
      if (first) await wallet.refundJob(job.id, true);
    }
  });

  it.each([true, false])(`blocks the automatic ${currency} refund until the payer can cover the full fee (first record %s)`, async first => {
    let available: bigint | undefined;
    let sends = 0;
    world = await startWorld({
      chain: base => ({ ...base, transferFeeLamports: 55_000n,
        getBalance: address => available !== undefined && address === world.wallet.mainAddress
          ? Promise.resolve(available) : base.getBalance(address),
        quoteFee: async () => 5234n }),
      transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
        const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
        if (!("instructions" in message)) throw new Error("Unsupported message format.");
        if (available !== undefined && message.instructions.some(ix =>
          getCancelTaskDiscriminatorBytes().every((byte, i) => byte === ix.data?.[i]))) sends++;
        return base.sendAndConfirm(tx, guard);
      } }),
    });
    const { wallet, sandbox } = world;
    const payer = await seed();
    if (!first) {
      await wallet.refundJob((await approvedPost(wallet, request)).id, true);
      await wallet.tick();
    }
    const job = await approvedPost(wallet, request);
    const rent = await creatorRecordCost(sandbox.chain, payer, undefined, token);
    expect(rent > 0n).toBe(first);
    const { deadline } = (await readTask(sandbox.chain, job.task as Address))!;
    sandbox.advanceClock(Number(deadline) - await sandbox.chain.clusterTime() + 1);
    available = rent + 5233n;
    await wallet.tick();
    const blocked = await wallet.getJob(job.id, true);
    expect(sends).toBe(0);
    expect(blocked.statusText).toBe("Add 0.000000001 SOL to your main balance for the refund fee and any record rent.");
    available = rent + 5234n;
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).status).toBe("refunded");
    expect(sends).toBe(1);
  });
}

it.skipIf(!programPath)("redeems merged credits out of order after compaction with a separate crank", async () => {
  const { tokenLedger, pendingCredit } = await import("../src/token.js");
  const { tokenLedgerGrowth } = await import("@tetsuo-ai/marketplace-sdk");
  world = await startWorld({ programPath: programPath! });
  const { wallet, sandbox } = world;
  const { chain, market } = sandbox;
  const sol = (address: Address) => chain.getBalance(address);
  const creator = await seed();
  const job = await approvedPost(wallet, input);
  const task = job.task as Address;
  const { book, vault } = await tokenFunds(task);
  const read = () => tokenLedger(chain, task, creator);
  const [pointer] = await findTaskJobSpecPda({ task });
  const spec = getTaskJobSpecDecoder().decode((await chain.readAccount(pointer))!);
  expect((await read()).ledgerSize).toBe(861);
  expect(await sol(book)).toBe(6_883_440n);
  expect(await sol(vault)).toBe(2_039_280n);
  const crank = await market.fundedSigner();
  const workers = [];
  for (let i = 0; i < 4; i++) {
    const peer = await registeredWorker();
    await fund(peer.authority.address, 2_000_000n);
    workers.push(peer);
  }
  await enable(false);
  for (const [index, topUp, back, late] of [
    [0, 0n, 0n, false],
    [1, 123456n, 0n, false],
    [2, 334080n, 0n, false],
    [1, 334080n, 334080n, false],
    [3, 334080n, 334080n, true],
  ] as const) {
    const { authority, worker, client } = workers[index]!;
    const who = authority.address;
    const [stats] = await findWorkerStatsPda({ worker });
    const [claim] = await findClaimPda({task,bidder:worker});
    const first = !await chain.readRawAccount(stats);
    if (first) put(stats, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000n);
    if (topUp === 123456n) {
      const row = (await chain.readRawAccount(book))!;
      put(book, Buffer.from(row.data), program, row.lamports + 210624n);
    }
    const before = await sol(who);
    const tokens = 2_000_000n - (first ? 0n : 300_000n);
    await fund(who, tokens);
    const terms = await read();
    expect(await tokenLedgerGrowth(terms, chain.getMinimumBalanceForRentExemption)).toBe(topUp);
    const rewardToken = {mint:USDC, readAccount:chain.readRawAccount};
    await client.claimTaskWithJobSpec({ rewardToken, task, worker, authority,
      jobSpecHash: Uint8Array.from(spec.jobSpecHash) });
    const debit = before - await sol(who);
    const claimRent = 2_303_760n;
    const record = first ? 733040n : 0n;
    expect(await sol(stats)).toBe(1_733_040n);
    expect(await sol(claim)).toBe(claimRent);
    expect(debit).toBe(claimRent + record + topUp + 5000n);
    expect(await balance(who)).toBe(tokens - 300000n);
    const held = await read();
    expect(held.depositRent[held.deposits.indexOf(worker)]).toBe(topUp);
    if (late) sandbox.advanceClock(3601);
    else await fund(who, tokens - 300000n, 2);
    const buyerBefore = await balance(creator);
    const nativeBefore = await sol(creator);
    const prior = await sol(who);
    await client.releaseClaim({task,worker,authority,creator,rewardToken});
    const returned = await sol(who) - prior;
    expect(returned).toBe(claimRent + back - 5000n);
    expect(await sol(creator)).toBe(nativeBefore);
    expect(await balance(creator) - buyerBefore).toBe(late ? 300000n : 0n);
    expect((await read()).posted(worker)).toBe(false);
    expect((await pendingCredit(chain, task, who))?.amount ?? 0n).toBe(late ? 0n : first ? 300000n : 600000n);
    console.log("LEDGER", JSON.stringify({index,first,late,record:String(record),claimRent:String(claimRent),
      growth:String(topUp),claimDebit:String(debit),deposit:"300000",rentBack:String(back),
      releaseNet:String(returned),buyerTokens:late?"300000":"0",feePerSend:"5000"}));
  }
  expect((await read()).ledgerSize).toBe(957);
  expect((await read()).credits).toHaveLength(3);
  await wallet.getJob(job.id, true);
  await wallet.refundJob(job.id, true);
  await wallet.tick();
  expect((await facade.readTask(chain.readRawAccount, task)).kind).toBe("closed");
  expect((await read()).sealed).toBe(true);
  expect(await balance(creator)).toBe(10_300_000n);
  const before = await sol(creator);
  for (const [index, units, rent, size] of [
    [1, 600000n, 123456n, 909], [0, 300000n, 0n, 909], [2, 300000n, 334080n, 0],
  ] as const) {
    const who = workers[index]!.authority.address;
    expect(await pendingCredit(chain, task, who)).toMatchObject({amount:units,rentLamports:rent});
    await fund(who, 2_000_000n - units);
    const ix = await facade.withdrawTokenCredit(task, USDC, creator, who);
    expect(ix.accounts[4]).toMatchObject({address:who,role:1});
    const workerBefore = await sol(who);
    const feeBefore = await sol(crank.address);
    await chain.clientFor(crank).send([ix]);
    expect(await sol(who) - workerBefore).toBe(rent);
    expect(await balance(who)).toBe(2_000_000n);
    expect(feeBefore - await sol(crank.address)).toBe(5000n);
    expect(await pendingCredit(chain, task, who)).toBeNull();
    expect((await chain.readRawAccount(book))?.data.length ?? 0).toBe(size);
    const creatorReturn = await sol(creator) - before;
    expect(creatorReturn).toBe(size ? 0n : 6_883_440n + 2_039_280n + 210624n);
    console.log("REDEEM", JSON.stringify({index,units:String(units),rent:String(rent),size,creatorReturn:String(creatorReturn),crankFee:"5000"}));
  }
  expect(await chain.readRawAccount(vault)).toBeNull();
}, 20000);

it.skipIf(!programPath).each(["absent", "partial", "full", "initialized", "invalid"])(
  "prices the %s provider ATA at the signed listing debit", async state => {
    const { sendCreateListing, LISTING_ACCOUNT_SPACE } = await import("../src/market.js");
    const { tokenEntry } = await import("../src/token.js");
    const { DEFAULT_SELLER_TERMS: terms } = await import("../src/client/seller-terms.js");
    let checked = false, sends = 0;
    world = await startWorld({programPath:programPath!, transport: base => ({
      ...base, async sendAndConfirm(tx, guard) {
        if (checked) sends++;
        return base.sendAndConfirm(tx,guard);
      },
    })});
    await seed();
    const { chain } = world.sandbox;
    const {authority,worker} = await registeredWorker();
    const provider = authority.address;
    const key = await ata(provider);
    if (state === "initialized") await fund(provider, 1000000n);
    if (state === "invalid") put(key, Buffer.alloc(0), program);
    if (state === "partial" || state === "full")
      put(key, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, state === "full" ? 2039280n : 1000000n);
    const offer = { providerAgent:worker, priceLamports:1000001n, mint:USDC, terms,
      listingId:values.randomId32(),specHash:values.randomId32(),name:"Summary",
      specUri:"https://writer.invalid/spec", category:"other", deliverySecs:86400 };
    checked = true;
    if (state === "invalid") {
      await expect(sendCreateListing(chain,authority,offer)).rejects.toThrow();
      expect(sends).toBe(0);
      return;
    }
    const entry = await tokenEntry(chain,provider,offer.priceLamports,true);
    const rent = state === "absent" ? 2039280n : state === "partial" ? 1039280n : 0n;
    expect(entry.rent).toBe(rent);
    expect(entry.missing).toBe(state !== "initialized");
    const listing = await chain.getMinimumBalanceForRentExemption(LISTING_ACCOUNT_SPACE);
    const due = listing + rent + 5000n;
    put(provider, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, due - 1n);
    await expect(sendCreateListing(chain,authority,offer)).rejects.toThrow(/SOL/);
    expect(sends).toBe(0);
    put(provider, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, due);
    await sendCreateListing(chain,authority,offer);
    expect(sends).toBe(1);
    expect(await chain.getBalance(provider)).toBe(0n);
    expect(await balance(provider)).toBe(state === "initialized" ? 1000000n : 0n);
    console.log("PROVIDER",JSON.stringify({state,listing:String(listing),rent:String(rent),fee:"5000",debit:String(due)}));
  },
);

it.skipIf(!programPath).each(["request","hire"])(
  "matches the partially funded %s and cancellation to the VM at the exact balance", async kind => {
    const { sendRequest, sendHire, readHireableListing, findListingGate, requestDeposits, purchaseDeposits,
      taskAddressFor, sendCancel, creatorRecordCost } = await import("../src/market.js");
    const { readHireRent } = await import("../src/money-assertions.js");
    const { getServiceListingEncoder, getServiceListingDecoder, findCreatorStatsPda, findTaskValidationConfigPda,
      findHireRecordPda, findCreateTaskHumanlessAuthorityRateLimitPda } = await import("@tetsuo-ai/marketplace-sdk");
    const { some } = await import("@solana/kit");
    let checking = false, sends = 0;
    world = await startWorld({programPath:programPath!, transport: base => ({
      ...base, async sendAndConfirm(tx,guard) {
        if (checking) sends++;
        return base.sendAndConfirm(tx,guard);
      },
    })});
    await seed();
    const { sandbox, listing } = world;
    const { chain, market } = sandbox;
    const payer = await market.fundedSigner();
    const owner = payer.address;
    const taskId = values.randomId32();
    const task = await taskAddressFor(owner,taskId);
    const { book,vault,escrow } = await tokenFunds(task);
    const [validation] = await findTaskValidationConfigPda({task});
    const [record] = await findCreateTaskHumanlessAuthorityRateLimitPda({creator:owner});
    const [hire] = await findHireRecordPda({task});
    const [stats] = await findCreatorStatsPda({authority:owner});
    const hired = kind === "hire";
    if (hired) {
      const row = market.svm.getAccount(listing);
      if (!row.exists) throw new Error("Missing listing");
      const data = getServiceListingEncoder().encode({
        ...getServiceListingDecoder().decode(row.data), price:1000001n, priceMint:some(USDC),
      });
      market.svm.setAccount({...row, data:Uint8Array.from(data), space:BigInt(data.length)});
    }
    await fund(owner,1000001n);
    const add = (key:Address,amount:bigint) => put(key,Buffer.alloc(0),SYSTEM_PROGRAM_ADDRESS,amount);
    for (const key of [task,book,vault,escrow,validation,record,stats,...(hired ? [hire] : [])]) add(key,1000000n);
    const costs = await (hired ? purchaseDeposits : requestDeposits)(chain,owner,undefined,task);
    const custody = await facade.tokenCustodyRent(chain.readRawAccount,chain.getMinimumBalanceForRentExemption,task,USDC);
    expect(custody).toEqual({ledger:5883440n,vault:1039280n});
    const charged = [...costs.creationRent!,custody.ledger,custody.vault];
    const due = charged.reduce((a,b) => a+b,5000n);
    const common = {taskId,jobSpecHash:values.randomId32(),mint:USDC,reviewWindowSecs:86400n};
    const send = async (target: typeof chain) => {
      if (!hired) return sendRequest(target,payer,{...common,minReputation:0,requiredCapabilities:1n,
        rewardLamports:1000001n,deadline:BigInt(await target.clusterTime()) + 86400n});
      const terms = await readHireableListing(target,listing);
      const gate = await findListingGate(target,sandbox.services,terms);
      return sendHire(target,payer,{...common,listing,providerAgent:terms.providerAgent,priceLamports:terms.priceLamports,
        listingVersion:terms.version,listingSpecHash:terms.specHash},gate!,
        (await readProtocolConfig(target)).protocolFeeBps,(await readHireRent(target)).hex);
    };
    checking = true;
    add(owner,due-1n);
    await expect(send(chain)).rejects.toThrow(/SOL/);
    add(owner,due);
    await expect(send({...chain,quoteFee:async () => { add(book,999999n); return 5000n; }})).rejects.toThrow(/rent/);
    add(book,1000000n);
    expect(sends).toBe(0);
    await send({...chain, quoteFee: async () => { add(book, 1890880n); return 5000n; }});
    expect(sends).toBe(1);
    expect(await chain.getBalance(owner)).toBe(890880n);
    expect(await balance(owner)).toBe(0n);
    expect(await balance(escrow)).toBe(1000001n);
    const cancel = await creatorRecordCost(chain,owner,undefined,true);
    expect(cancel).toBe(788720n);
    add(owner,cancel + 4999n);
    await expect(sendCancel(chain,payer,task,null)).rejects.toThrow(/SOL/);
    expect(sends).toBe(1);
    add(owner,cancel + 5000n);
    const cancelWith = (balance: bigint) => sendCancel({ ...chain, quoteFee: async () => {
      add(stats, balance);
      return 5000n;
    } }, payer, task, null);
    await expect(cancelWith(999999n)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    add(stats, 1000000n);
    await cancelWith(1000001n);
    expect(await chain.getBalance(stats)).toBe(1788720n);
    expect(await balance(owner)).toBe(1000001n);
    expect(await chain.readRawAccount(escrow)).toBeNull();
    expect(await chain.getBalance(owner)).toBe(6883440n + 2039280n + 1294560n + 1n);
    console.log("CREATION",JSON.stringify({kind,charged:charged.map(String),fee:"5000",debit:String(due - 890880n),
      principal:"1000001",cancelRecord:String(cancel - 1n),cancelFee:"5000",returned:"10217280"}));
  },
);

it.skipIf(!programPath)("approves one over-limit USDC post from the agent without raising its limit", async () => {
  world = await startWorld({ programPath: programPath! });
  const owner = await seed();
  const { wallet, sandbox } = world;
  const buyer = await wallet.createAgent("Buyer");
  const payer = buyer.address as Address;
  sandbox.fund(payer, 1_000_000_000n);
  await fund(payer, 2_000_002n);
  await wallet.setPolicy(buyer.id, { askAboveCents: 100, refill: { enabled: true, topUpToCents: 0, perDayCents: 1000 } });
  const post = { ...input, agentId: buyer.id };
  const first = await wallet.post(post);
  expect(first.approval?.spendLimitExceeded).toBe(true);
  expect((await wallet.decideApproval(first.approval!.id, true)).status).toBe("waiting");
  expect((await wallet.post(post)).approval?.spendLimitExceeded).toBe(true);
  expect(await balance(payer)).toBe(1_000_001n);
  expect(await balance(owner)).toBe(10_000_000n);
});

it.skipIf(!programPath)("reserves the daily amount once when two USDC posts compete for it", async () => {
  world = await startWorld({ programPath: programPath! });
  const owner = await seed();
  const { wallet, sandbox } = world;
  const buyer = await wallet.createAgent("Buyer");
  const payer = buyer.address as Address;
  sandbox.fund(payer, 1_000_000_000n);
  await fund(payer, 50_000_000n);
  await wallet.setPolicy(buyer.id, { askAboveCents: 2500, refill: { enabled: true, topUpToCents: 0, perDayCents: 4000 } });
  const jobs = await Promise.all(["salt water", "fresh water"].map(topic => wallet.post({
    agentId: buyer.id, request: `Write a short report on ${topic}.`, reward: parseUsdc("25")!,
  })));
  expect(jobs.map(result => result.job.status).sort()).toEqual(["needs_approval", "waiting"]);
  const waiting = jobs.find(result => result.approval)?.approval;
  expect(waiting).toMatchObject({ spendLimitExceeded: true, price: parseUsdc("25"), fromMain: { lamports: "0" } });
  expect(await balance(payer)).toBe(25_000_000n);
  expect(await balance(owner)).toBe(10_000_000n);
});

it.skipIf(!programPath).each(["SOL", "USDC"])("checks the chosen %s minimum at the last unit for browsing and quoting", async currency => {
  const { eventually, setEarnWithApproval } = await import("./harness.js");
  world = await startWorld({
    programPath: programPath!,
    earn: { chosenRoomEnabled: () => true, pollIntervalMs: 150,
      executor: { argv: reportArgv, jobRoom: true, isolatedJobRoom: true, mode: "sandboxed", timeoutMs: 10000, envAllowlist: [] } },
  });
  await seed();
  const { wallet } = world;
  const worker = await wallet.createAgent("Worker");
  await fund(worker.address as Address, 1_000_000n);
  wallet.chooseWork(worker.id, true);
  await wallet.fundAgent(worker.id, { usdCents: 2000 });
  await setEarnWithApproval(wallet, worker.id, true, 201);
  const post = (reward: {lamports:string} | typeof input.reward) => approvedPost(wallet, { request: input.request, reward });
  const low = await post(currency === "USDC" ? parseUsdc("2.009999")! : { lamports: "20099999" });
  const exact = await post(currency === "USDC" ? parseUsdc("2.01")! : { lamports: "20100000" });
  const page = await eventually(async () => {
    const list = await wallet.openWork(worker.id).catch(() => null);
    return list?.jobs.some(row => row.task === exact.task) && list;
  });
  expect(page.jobs.map(row => row.task)).not.toContain(low.task);
  expect((await wallet.openWork(worker.id, 0, low.task!)).eligibility?.code).toBe("policy");
  await expect(wallet.quoteWork(worker.id, low.task!, "claim")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  expect((await wallet.quoteWork(worker.id, exact.task!, "claim")).job.reward.units).toBe(exact.price.units);
}, 30000);

it.skipIf(!programPath)("takes a USDC job at once while the SOL price moves", async () => {
  const { eventually, setEarnWithApproval } = await import("./harness.js");
  // 2026-12-18: the SOL price moved during the take of a 1 USDC job, and the take was refused.
  const sol = { usd: 150, step: 0 };
  world = await startWorld({
    programPath: programPath!,
    config: { prices: { solUsd: async () => sol.usd += sol.step } },
    earn: { chosenRoomEnabled: () => true, pollIntervalMs: 100,
      executor: { argv: reportArgv, jobRoom: true, isolatedJobRoom: true, mode: "sandboxed", timeoutMs: 10_000, envAllowlist: [] } },
  });
  await seed();
  const { wallet } = world;
  const worker = await wallet.createAgent("Worker");
  wallet.chooseWork(worker.id, true);
  await fund(worker.address as Address, 1_000_000n);
  await wallet.fundAgent(worker.id, { usdCents: 2000 });
  await setEarnWithApproval(wallet, worker.id, true);
  const { task } = await approvedPost(wallet, input);
  await eventually(async () => (await wallet.openWork(worker.id).catch(() => null))?.jobs.some(row => row.task === task));
  const claim = await wallet.quoteWork(worker.id, task!, "claim");
  sol.step = -4;
  expect(await wallet.decideWork(claim.id, true)).toEqual({ approved: true });
  sol.step = 0;
  expect(sol.usd).toBeLessThan(150);
  expect(loadState(join(world.dataDir, "earn", worker.id)).openClaim).toMatchObject({ task, modelBudget: { totalCents: 100 } });
}, 30_000);

it.skipIf(!programPath)("posts from the agent, takes a 25 USDC job, returns the worker's deposit and pays the worker", async () => {
  const { eventually, setEarnWithApproval } = await import("./harness.js");
  world = await startWorld({
    programPath: programPath!,
    earn: {
      chosenRoomEnabled: () => true,
      pollIntervalMs: 100,
      executor: {
        argv: reportArgv,
        jobRoom: true, isolatedJobRoom: true, mode: "sandboxed", timeoutMs: 10_000, envAllowlist: [],
      },
    },
  });
  const owner = await seed();
  const { wallet, sandbox } = world;
  const buyer = await wallet.createAgent("Buyer");
  const worker = await wallet.createAgent("Worker");
  const payer = buyer.address as Address;
  const who = worker.address as Address;
  sandbox.fund(payer, 1_000_000_000n);
  await fund(owner, 62_500_000n);
  for (const [agentId, units] of [[buyer.id, "50000000"], [worker.id, "2500000"]] as const) {
    const give = await wallet.quoteTransfer({ kind: "fund", asset: "USDC", agentId, amount: { units } });
    await wallet.confirmTransfer(give.id);
  }
  expect(await balance(owner)).toBe(10_000_000n);
  expect(await balance(who)).toBe(2_500_000n);
  await wallet.setPolicy(buyer.id, { askAboveCents: 2500, refill: { enabled: true, topUpToCents: 0, perDayCents: 3000 } });
  const post = { agentId: buyer.id, request: input.request, reward: parseUsdc("25")!, idempotencyKey: "post-once" };
  const { job, approval } = await wallet.post(post);
  expect(approval).toBeNull();
  expect(job).toMatchObject({ status: "waiting", price: post.reward, approvalInMarket: false });
  expect((await wallet.post(post)).job.id).toBe(job.id);
  expect(await balance(payer)).toBe(25_000_000n);
  expect(await balance(owner)).toBe(10_000_000n);
  const second = await wallet.post({ ...post, idempotencyKey: "second" });
  expect(second.approval?.spendLimitExceeded).toBe(true);
  await wallet.decideApproval(second.approval!.id, false);
  expect(await balance(payer)).toBe(25_000_000n);

  wallet.chooseWork(worker.id, true);
  await wallet.fundAgent(worker.id, { usdCents: 2000 });
  await setEarnWithApproval(wallet, worker.id, true);
  await wallet.setBudget(worker.id, 0);
  expect((await wallet.overview()).agents.find(a => a.id === worker.id)?.earn.workDailyEmpty).toBe(true);
  const task = job.task!;
  const open = await eventually(async () => (await wallet.openWork(worker.id).catch(() => null))?.jobs.find(row => row.task === task));
  expect(formatMoney(open.reward)).toBe("25.00 USDC");
  const claim = await wallet.quoteWork(worker.id, task, "claim");
  expect(formatMoney(claim.job.deposit)).toBe("2.50 USDC");
  expect(formatMoney(claim.job.payout)).toBe("23.75 USDC");
  expect(claim.dailyRemaining.lamports).toBe("0");
  expect((await wallet.readPendingWork()).map(quote => quote.id)).toContain(claim.id);
  expect(claim.charge.mint).toBeNull();
  await wallet.decideWork(claim.id, true);
  expect(await balance(who)).toBe(0n);
  await eventually(async () => (await wallet.openWork(worker.id)).held?.canSubmit);
  const submit = await wallet.quoteWork(worker.id, task, "submit");
  await wallet.decideWork(submit.id, true);
  expect(await balance(who)).toBe(2_500_000n);
  await eventually(async () => (await wallet.getJob(job.id, true)).status === "delivered");
  await confirmPayout(wallet, job.id);
  expect(await balance(who)).toBe(2_500_000n + BigInt(claim.job.payout.units!));
  expect(await balance(owner)).toBe(10_000_000n);
  const { rows } = await wallet.readMoneyHistory({ limit: 100 });
  const events = (account: string) => rows.filter(row => row.account === account)
    .flatMap(row => row.usdcMovements ?? []).filter(leg => leg.task === task);
  expect(events(owner)).toEqual([]);
  expect(events(payer)).toContainEqual(expect.objectContaining({kind: "funding", amount: expect.objectContaining({ units: "25000000" })}));
  const workerEvents = events(who);
  for (const [kind, units] of [["deposit posted", "2500000"], ["deposit return", "2500000"],
    ["reward", "23750000"], ["marketplace fee", "1250000"]]) {
    expect(workerEvents.filter(leg => leg.kind === kind)).toEqual([expect.objectContaining({
      amount: expect.objectContaining({ units, mint: USDC, decimals: 6 }), deferred: false,
    })]);
  }
  const view = await wallet.getJob(`earn_${worker.id}_${task}`, true);
  const receipts = view.usdcReceipts ?? [];
  expect(receipts.every(row => row.account === who)).toBe(true);
  expect(receipts.flatMap(row => row.usdcMovements ?? [])).toHaveLength(workerEvents.length);
  expect(receipts.filter(row => row.payerFee !== "0")).toHaveLength(2);
}, 30_000);

it("bounds RPC for a cold restart, nine steady minutes and two USDC owner decisions", async () => {
  const { eventually, setEarnWithApproval } = await import("./harness.js");
  const earn = {
    chosenRoomEnabled: () => true, checkExecutionReady: async () => {},
    executor: { argv: reportArgv, jobRoom: true, isolatedJobRoom: true, mode: "sandboxed" as const, timeoutMs: 10_000, envAllowlist: [] },
  };
  world = await startWorld({ ...(programPath && { programPath }), earn: { ...earn, pollIntervalMs: 100 } });
  const { sandbox } = world;
  await seed();
  const worker = await world.wallet.createAgent("Worker");
  const who = worker.address as Address;
  world.wallet.chooseWork(worker.id, true);
  await fund(who, 300_000n);
  await world.wallet.fundAgent(worker.id, { usdCents: 2000 });
  await world.wallet.setPolicy(worker.id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(world.wallet, worker.id, true);
  const { task } = await approvedPost(world.wallet, input);
  await world.wallet.close();

  const rpc = vmRpc(sandbox.market.svm);
  const [protocol] = await findProtocolConfigPda();
  const config = sandbox.market.svm.getAccount(protocol);
  if (!config.exists) throw Error("Missing protocol");
  const bytes = Buffer.from(config.data);
  bytes.writeUInt16LE(9, SURFACE_REVISION_OFFSET);
  sandbox.market.svm.setAccount({ ...config, data: Uint8Array.from(bytes) });
  const calls: string[] = [];
  let clocks = 0;
  let outsideReserve = 0;
  let previousUnits = 0;
  const connect = () => createRpcChain({
    network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const request = payload as Parameters<typeof rpc.respond>[0];
      calls.push(request.method);
      const key = request.params[0];
      if (request.method === "getMultipleAccounts") {
        const fields = Object.keys(request.params[1] ?? {});
        if (!Array.isArray(key) || key.length < 1 || key.length > 8 ||
          fields.some(field => !["commitment", "encoding", "minContextSlot"].includes(field))) outsideReserve++;
      }
      if ((request.method === "getAccountInfo" || request.method === "getMultipleAccounts") &&
        [key].flat().includes("SysvarC1ock11111111111111111111111111111111")) clocks++;
      return { jsonrpc: "2.0", id: request.id, result: rpc.respond(request) } as never;
    },
  });
  const measure = (phase: string) => {
    const stats = {
      calls: calls.length, clocks, outsideReserve, reserve: rpc.reserveUnits - previousUnits,
      units: calls.reduce((n, method) => n + (RPC_UNITS[method] ?? 1), 0),
      methods: Object.fromEntries([...new Set(calls)].map(k => [k, calls.filter(i => i === k).length])),
    };
    if (process.env.RPC_VOLUME_TRACE) console.log(phase, JSON.stringify(stats));
    calls.length = clocks = outsideReserve = 0;
    previousUnits = rpc.reserveUnits;
    return stats;
  };
  world.wallet = await world.reopen({ chain: connect(), earn: { ...earn, pollIntervalMs: 1_000 } });
  await eventually(async () => (await world.wallet.openWork(worker.id, 0, task!).catch(() => null))?.jobs.length);
  measure("browse");
  expect((await world.wallet.openWork(worker.id, 0, task!)).jobs).toHaveLength(1);
  const repeat = measure("browse again");
  await fund(who, 0n);
  expect((await world.wallet.openWork(worker.id, 0, task!)).jobs).toEqual([]);
  await fund(who, 300_000n);
  measure("deposit removed");
  const take = await world.wallet.quoteWork(worker.id, task!, "claim");
  const takeQuote = measure("quote claim");
  await world.wallet.decideWork(take.id, true);
  const claim = measure("claim");
  expect(await balance(who)).toBe(0n);
  await eventually(async () => loadState(join(world.dataDir, "earn", worker.id)).openClaim?.execution);
  await world.wallet.close();
  measure("execute");

  const settle = setTimeout;
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  try {
    // Reconnect cold, including the rent cache. The wallet also tracks the
    // buyer's job, checks deposits and runs the Earns watcher on its own timer.
    const wallet = world.wallet = await world.reopen({ chain: connect(), earn, now: () => Date.now() });
    wallet.setPolls({ visible: true, looking: true });
    wallet.start();
    await Promise.all([wallet.overview(), wallet.listJobs({}, true), wallet.tick()]);
    const watch = () => wallet.openWork(worker.id, 0, undefined, true);
    const minute = async (phase: string) => {
      for (let i = 0; i < 3; i++) {
        await wallet.overview();
        await wallet.readPendingWork();
        expect((await watch()).held?.canSubmit).toBe(true);
        sandbox.advanceClock(20);
        await vi.advanceTimersByTimeAsync(i === 2 ? 19_999 : 20_000);
        // Give native PDA derivations time to finish between fake clock steps.
        await new Promise(resolve => settle(resolve, 10));
      }
      const result = measure(phase);
      await vi.advanceTimersByTimeAsync(1);
      return result;
    };
    const startup = await minute("restart");
    const steady = [];
    for (let i = 1; i < 10; i++) steady.push(await minute("steady" + i));
    // At ten minutes the clock is due. Re-sampling the clock within
    // the same release window must not itself consume send reserve.
    expect((await watch()).held?.canSubmit).toBe(true);
    const resync = measure("resync");
    expect(resync.clocks).toBeGreaterThanOrEqual(1);
    expect(resync.reserve).toBe(0);
    expect((await watch()).held?.canSubmit).toBe(true);
    expect(measure("repeat").reserve).toBe(0);
    // Both actions remain visible, but only a new Submit needs pricing
    // when a still-valid release preview is unchanged.
    const quote = await wallet.quoteWork(worker.id, task!, "submit");
    expect(quote.job).toMatchObject({ canSubmit: true, canRelease: true });
    const deliveryQuote = measure("quote submit");
    await wallet.decideWork(quote.id, true);
    const submit = measure("submit");
    expect(await balance(who)).toBe(300_000n);
    expect(rpc.sends).toHaveLength(2);
    expect(repeat.calls).toBeLessThanOrEqual(8);
    // The first look's clock sample can still serve the second.
    expect(repeat.clocks).toBeLessThanOrEqual(1);
    expect(repeat.reserve).toBe(0);
    expect(startup.calls).toBeLessThanOrEqual(60);
    expect(startup.reserve).toBeLessThanOrEqual(12);
    expect(steady.reduce((n, sample) => n + sample.calls, startup.calls)).toBeLessThanOrEqual(165);
    for (const sample of steady) {
      expect(sample.calls).toBeLessThanOrEqual(16);
      expect(sample.clocks).toBeLessThanOrEqual(2);
      // Two of these reads look at the buyer's job, which the worker has in hand, between two looks a minute apart.
      expect(sample.units).toBeLessThanOrEqual(24 + 2 * 2);
      expect(sample.reserve).toBe(0);
    }
    expect(takeQuote.reserve).toBe(6);
    expect(deliveryQuote.reserve).toBe(6);
    expect(claim.reserve + submit.reserve).toBeLessThanOrEqual(26);
    for (const step of [takeQuote, claim, deliveryQuote, submit]) expect(step.outsideReserve).toBe(0);
    // The node checks the signed bytes itself before it sends them. No second simulation goes out for that.
    expect(rpc.probes.filter(probe => !probe.replace)).toHaveLength(0);
  } finally { vi.useRealTimers(); }
}, 30_000);

it.skipIf(!programPath)("rechecks admission after SDK simulation and journals a chosen USDC claim before dispatch", async () => {
  const { eventually, setEarnWithApproval } = await import("./harness.js");
  const trace = claimTrace("chosen");
  world = await startWorld({
    programPath: programPath!,
    ...trace.hooks,
    earn: {
      assertNewClaimsOpen: trace.admission,
      chosenRoomEnabled: () => true,
      pollIntervalMs: 100,
      executor: {
        argv: reportArgv,
        jobRoom: true, isolatedJobRoom: true, mode: "sandboxed", timeoutMs: 10_000, envAllowlist: [],
      },
    },
  });
  const { wallet } = world;
  await seed();
  const worker = await wallet.createAgent("Worker");
  const who = worker.address as Address;
  wallet.chooseWork(worker.id, true);
  await fund(who, 300_000n);
  await wallet.fundAgent(worker.id, { usdCents: 2000 });
  await wallet.setPolicy(worker.id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(wallet, worker.id, true);
  const { task } = await approvedPost(wallet, input);
  await eventually(async () => (await wallet.openWork(worker.id).catch(() => null))?.jobs.some(row => row.task === task));
  trace.watch(world.dataDir, worker.id);
  wallet.setPolls({ visible: true, looking: true });
  const displayedUsdc = async () => (await wallet.overview()).agents.find(a => a.id === worker.id)?.usdcBalance?.units;
  expect(await displayedUsdc()).toBe("300000");
  const quote = () => wallet.quoteWork(worker.id, task!, "claim");
  const first = await quote();
  const before = await world.balance(who);
  await expect(wallet.decideWork(first.id, true)).rejects.toThrow();
  expect(await balance(who)).toBe(300_000n);
  expect(await world.balance(who)).toBe(before);
  trace.retry();
  const second = await quote();
  expect(second.job.deposit).toMatchObject({ units: "300000", mint: USDC });
  await expect(wallet.decideWork(second.id, true)).resolves.toEqual({ approved: true });
  trace.verify();
  expect(await balance(who)).toBe(0n);
  expect(await displayedUsdc()).toBe("0");
  expect(before - await world.balance(who)).toBe(BigInt(second.charge.units!));
  await eventually(async () => (await wallet.openWork(worker.id)).held?.canSubmit);
  const submit = await wallet.quoteWork(worker.id, task!, "submit");
  await wallet.decideWork(submit.id, true);
  expect(await balance(who)).toBe(300_000n);
  expect(await displayedUsdc()).toBe("300000");
}, 30_000);

it("does not leave a second approval on a refused panel post after a SOL withdrawal", async () => {
  let short = false;
  world = await startWorld({ chain: base => accountsThrough(base, (key, row) => short && key === world.wallet.mainAddress ? null : row) });
  const owner = await seed();
  const { wallet } = world;
  const { approval } = await wallet.quotePost(input);
  short = true;
  await expect(wallet.decideApproval(approval!.id, true)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  expect((await wallet.listApprovals()).map(q => q.id)).toEqual([]);
  expect(await balance(owner)).toBe(10_000_000n);
  await wallet.close();
  world.wallet = await world.reopen();
  expect(await world.wallet.listApprovals()).toEqual([]);
});

it("keeps a short main balance private after approval loses the USDC before funding", async () => {
  let main: Address | undefined, tokens: Address | undefined;
  let reads = 0;
  world = await startWorld({ chain: base => accountsThrough(base, async (key, row) => {
    if (!main || key !== tokens || ++reads !== 2) return row;
    await fund(main, 400_013n);
    return base.readRawAccount(key);
  }) });
  const owner = await seed();
  tokens = await ata(owner);
  const { wallet } = world;
  const buyer = await wallet.createAgent("Buyer");
  const post = { ...input, agentId: buyer.id, idempotencyKey: "chat-short" };
  const { approval } = await wallet.post(post);
  main = owner;
  const result = await wallet.decideApproval(approval!.id, true);
  expect(result.status).toBe("failed");
  expect(result.error).toContain("0.599988 USDC");
  await wallet.close();
  world.wallet = await world.reopen();
  for (const byAgent of [
    await world.wallet.getJob(result.id, false, buyer.id),
    (await world.wallet.listJobs({ agentId: buyer.id }, false))[0]!,
    (await world.wallet.post(post)).job,
  ]) {
    expect(byAgent.error).toContain("USDC");
    expect(byAgent.error).not.toContain("0.599988 USDC");
    expect(byAgent.statusText).not.toContain("0.599988 USDC");
  }
});

it.each(["SOL", "USDC"])("stops a %s request when approval expires during the last funding read", async currency => {
  let expire: (() => void) | undefined;
  world = await startWorld({ transport: base => ({ ...base, async getLatestBlockhash() {
    const result = await base.getLatestBlockhash();
    expire?.();
    return result;
  } }) });
  const owner = await seed();
  const { wallet, clock } = world;
  const buyer = await wallet.createAgent("Buyer");
  const { approval } = await wallet.post({ ...input, agentId: buyer.id,
    reward: currency === "USDC" ? input.reward : { usdCents: 100 } });
  expect(approval!.fromMain).toEqual(approval!.total);
  const before = await world.balance(owner);
  expire = () => { clock.now = approval!.expiresAt; };
  const result = await wallet.decideApproval(approval!.id, true);
  expect(clock.now).toBe(approval!.expiresAt);
  expect(result.status).toBe("failed");
  expect(result.error).toMatch(/expired/i);
  await wallet.tick();
  expect(await world.balance(owner)).toBe(before);
  expect(await balance(owner)).toBe(10_000_000n);
});

it("does not report an idle pending quote while the decision still runs", async () => {
  let block = false;
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const done = new Promise<void>(resolve => { release = resolve; });
  world = await startWorld({ chain: base => accountsThrough(base, async (key, row) => {
    if (block && key === USDC) { entered(); await done; }
    return row;
  }) });
  const main = await seed();
  const { wallet } = world;
  const { approval } = await wallet.quotePost(input);
  const id = approval!.id;
  expect((await wallet.approvalOutcome(id)).status).toBe("pending");
  block = true;
  const decision = wallet.decideApproval(id, true);
  await reading;
  try {
    await expect.soft(wallet.approvalOutcome(id)).rejects.toMatchObject({ code: "BUSY" });
  } finally { release(); }
  await decision;
  expect((await wallet.approvalOutcome(id)).status).toBe("approved");
  await wallet.decideApproval(id, true);
  expect(await balance(main)).toBe(10_000_000n - 1_000_001n);
});

it("commits a panel decision and its job together even if the app stops at the first write", async () => {
  const { StateStore } = await import("../src/store.js");
  world = await startWorld();
  const main = await seed();
  const { wallet } = world;
  const { approval } = await wallet.quotePost(input);
  const original = StateStore.prototype.update;
  let stopped = false;
  const crash = vi.spyOn(StateStore.prototype, "update").mockImplementation(function (this: import("../src/store.js").StateStore, edit) {
    const value = original.call(this, edit);
    if (!stopped && this.state.approvals[approval!.id]) {
      stopped = true;
      throw new Error("Stopped after the first commit");
    }
    return value;
  });
  try {
    await expect(wallet.decideApproval(approval!.id, true)).rejects.toThrow("Stopped after the first commit");
  } finally { crash.mockRestore(); }
  await wallet.close();
  world.wallet = await world.reopen();
  expect((await world.wallet.approvalOutcome(approval!.id)).status).toBe("approved");
  await world.wallet.tick();
  await world.wallet.decideApproval(approval!.id, true);
  expect(await balance(main)).toBe(8_999_999n);
});

it.each(["submit", "release"] as const)("does a %s of a USDC job as it was shown when its accounts hold more money and the buyer's account changed by then", async action => {
  const { setEarnWithApproval } = await import("./harness.js");
  world = await startWorld({ ...(programPath && { programPath }), earn: { chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100,
    executor: { argv: reportArgv, jobRoom: true, isolatedJobRoom: true, mode: "sandboxed", timeoutMs: 10_000, envAllowlist: [] } } });
  const { wallet, sandbox } = world, main = await seed(), worker = await wallet.createAgent("Worker"), who = worker.address as Address;
  await fund(who, 300_000n);
  await wallet.fundAgent(worker.id, { usdCents: 2000 });
  await wallet.setPolicy(worker.id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  wallet.chooseWork(worker.id, true);
  await setEarnWithApproval(wallet, worker.id, true);
  const task = (await approvedPost(wallet, { ...input, reward: parseUsdc("1")! })).task! as Address;
  await eventually(async () => (await wallet.openWork(worker.id).catch(() => null))?.jobs.some(row => row.task === task));
  await wallet.decideWork((await wallet.quoteWork(worker.id, task, "claim")).id, true);
  await eventually(async () => (await wallet.openWork(worker.id)).held?.canSubmit);
  // After the first hour a give-back would pay the deposit to the buyer, so whether the buyer can receive it is read too.
  if (action === "submit") sandbox.advanceClock(3601);
  const quote = await wallet.quoteWork(worker.id, task, action), before = await sandbox.chain.getBalance(who);
  const [bidder] = await findAgentPda({ agentId: values.hexToBytes(loadState(join(world.dataDir, "earn", worker.id)).agentIdHex!) });
  const [claim] = await findClaimPda({ task, bidder }), [submission] = await findTaskSubmissionPda({ claim }), [book] = await facade.findTokenLedgerPda(task);
  for (const account of [claim, submission, book]) sandbox.market.svm.airdrop(account, lamports(890_880n));
  if (action === "submit") await fund(main, 9_000_000n, 2);
  expect(await wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(await balance(who)).toBe(300_000n);
  expect(await sandbox.chain.getBalance(who) - before).toBe(BigInt(quote.balances.find(row => row.account === who)!.net.lamports) + 890_880n);
}, 60_000);

it.skipIf(!programPath)("restricts a chosen USDC job to the quoted deposit and pays only that task", async () => {
  const { setEarnWithApproval } = await import("./harness.js");
  world = await startWorld({programPath:programPath!});
  await seed();
  const worker = await world.wallet.createAgent("Local writer");
  const who = worker.address as Address;
  await fund(who, 300_000n);
  await world.wallet.fundAgent(worker.id, {usdCents:2000});
  const request = {request:"Write one sentence about salt water.", reward:parseUsdc("1")!};
  const other = await approvedPost(world.wallet, request);
  const job = await approvedPost(world.wallet, request);
  const task = job.task! as Address;
  const chain = world.sandbox.chain;
  const [pointer] = await findTaskJobSpecPda({task});
  const spec = getTaskJobSpecDecoder().decode((await chain.readAccount(pointer))!);
  const data = (await readTask(chain,task))!;
  const selection = {
    task, worker:who, buyer:data.creator, rewardMint:USDC, rewardUnits:"1000000", depositUnits:"300000",
    specHash:Buffer.from(spec.jobSpecHash).toString("hex"),
    generation:Buffer.from(data.reserved).readBigUInt64LE(3).toString(), expiresAt:Date.now()+90_000,
  };
  const start = async (depositUnits: string) => {
    await world.wallet.close();
    world.wallet = await world.reopen({earn:{
      oneJob:{...selection,depositUnits}, chosenRoomEnabled:()=>true, checkExecutionReady:async()=>{},
      pollIntervalMs:100, executor:{argv:reportArgv,jobRoom:true,isolatedJobRoom:true,mode:"sandboxed",timeoutMs:10000,envAllowlist:[]},
    }});
    world.wallet.chooseWork(worker.id,true);
  };
  await start("300001");
  await setEarnWithApproval(world.wallet, worker.id, true);
  const refused = await eventually(async () => (await world.wallet.openWork(worker.id,0,task).catch(()=>null))?.eligibility, 5000);
  expect(refused.code).toBe("policy");
  await expect(world.wallet.quoteWork(worker.id,task,"claim")).rejects.toThrow();
  expect(await balance(who)).toBe(300_000n);
  await start("300000");
  const {wallet} = world;
  const selected = await eventually(async () => wallet.openWork(worker.id,0,task).catch(()=>null), 5000);
  expect(selected.jobs.map(j=>j.task), JSON.stringify(selected.eligibility)).toEqual([task]);
  await expect(wallet.quoteWork(worker.id,other.task!,"claim")).rejects.toThrow();
  const claim = await wallet.quoteWork(worker.id,task,"claim");
  expect(claim.job.deposit.units).toBe("300000");
  expect(claim.job.payout.units).toBe("950000");
  expect(await balance(who)).toBe(300_000n);
  expect(await wallet.decideWork(claim.id,true)).toEqual({approved:true});
  expect(await balance(who)).toBe(0n);
  await eventually(async () => (await wallet.openWork(worker.id)).held?.canSubmit);
  const submit = await wallet.quoteWork(worker.id,task,"submit");
  expect(await wallet.decideWork(submit.id,true)).toEqual({approved:true});
  expect(await balance(who)).toBe(300_000n);
  await eventually(async () => (await wallet.getJob(job.id, true)).status === "delivered");
  await confirmPayout(wallet,job.id);
  expect(await balance(who)).toBe(1_250_000n);
  expect((await wallet.getJob(other.id,true)).status).toBe("waiting");
}, 60_000);

it.each(["fund", "reclaim", "withdraw"] as const)("sends only the SOL shown for %s all after a payment", async kind => {
  world = await startWorld();
  const { wallet, sandbox } = world;
  const agent = await wallet.createAgent("Writer");
  const source = kind === "fund" ? wallet.mainAddress : agent.address as Address;
  sandbox.fund(agent.address as Address, 100_000_000n);
  const quote = await wallet.quoteTransfer(kind === "withdraw" ? { kind, agentId: agent.id, to: outside, amount: "all" }
    : { kind, agentId: agent.id, amount: "all" });
  const before = await world.balance(quote.recipient), row = sandbox.market.svm.getAccount(source);
  if (!row.exists) throw Error("Missing payer");
  sandbox.market.svm.setAccount({ ...row, lamports: lamports(row.lamports - 1n) });
  await expect(wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  sandbox.fund(source, 2n);
  const retained = BigInt(quote.retained.lamports);
  if (!retained) {
    // Money can only leave an empty wallet or one with at least the network minimum.
    // Leaving one lamport would lose a fee. Sending it would exceed the approval.
    await expect(wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    expect(await wallet.operationOutcome(quote.id)).toBeNull();
    sandbox.fund(source, 999_999n);
  }
  expect((await wallet.confirmTransfer(quote.id)).state).toBe("confirmed");
  expect(await world.balance(quote.recipient) - before).toBe(BigInt(quote.credit.lamports));
  expect(await world.balance(source)).toBe(retained + (retained ? 1n : 1_000_000n));
});

it.each(["hire", "post"])("allows a cheaper first USDC %s and refuses a higher record cost", async kind => {
  world = await startWorld();
  const main = await seed(), { wallet, sandbox, listing } = world;
  priceInUsdc(world);
  const buyer = await wallet.createAgent("Buyer");
  const [posting] = await findCreateTaskHumanlessAuthorityRateLimitPda({ creator: main });
  const [stats] = await findCreatorStatsPda({ authority: main });
  const quote = async () => (kind === "hire"
    ? await wallet.hire({ agentId: buyer.id, listing, request: input.request, expectedMint: USDC, expectedPriceLamports: "2000000" }, true)
    : await wallet.quotePost(input)).approval!;
  put(stats, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1_000_000n);
  const stale = await quote();
  put(stats, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 999_999n);
  await expect(wallet.decideApproval(stale.id, true)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(await balance(main)).toBe(10_000_000n);
  const cheaperRent = await quote();
  const rent = sandbox.market.svm.getRent();
  rent.lamportsPerByteYear -= 1n;
  sandbox.market.svm.setRent(rent);
  await expect(wallet.decideApproval(cheaperRent.id, true)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  rent.lamportsPerByteYear += 1n;
  sandbox.market.svm.setRent(rent);
  const shown = await quote();
  sandbox.fund(posting, 890_880n);
  sandbox.fund(stats, 1n);
  const job = await wallet.decideApproval(shown.id, true);
  expect(job.status).toBe("waiting");
  expect(await balance(main)).toBe(kind === "hire" ? 8_000_000n : 8_999_999n);
});

it("lists after the provider receives USDC, but refuses a newly missing account even at zero rent", async () => {
  const { sendCreateListing } = await import("../src/market.js");
  const { DEFAULT_SELLER_TERMS: terms } = await import("../src/client/seller-terms.js");
  world = await startWorld();
  await seed();
  const { chain } = world.sandbox;
  const { authority, worker } = await registeredWorker();
  const provider = authority.address, key = await ata(provider);
  const offer = { providerAgent: worker, priceLamports: 1000001n, mint: USDC, terms,
    listingId: values.randomId32(), specHash: values.randomId32(), name: "Summary",
    specUri: "https://writer.invalid/spec", category: "other", deliverySecs: 86400 };
  await fund(provider, 0n);
  await expect(sendCreateListing({ ...chain, quoteFee: async () => {
    put(key, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 2039280n);
    return 5000n;
  } }, authority, offer)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  put(key, Buffer.alloc(0), SYSTEM_PROGRAM_ADDRESS, 1000000n);
  await sendCreateListing({ ...chain, quoteFee: async () => {
    await fund(provider, 1n);
    return 5000n;
  } }, authority, offer);
  expect(await balance(provider)).toBe(1n);
});
