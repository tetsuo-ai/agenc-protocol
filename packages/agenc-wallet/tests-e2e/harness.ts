// Shared setup for the end-to-end suite: a sandbox marketplace (the real
// compiled program in litesvm) plus a wallet opened on a throwaway folder.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { getCompiledTransactionMessageDecoder, isOffCurveAddress, lamports, type Address } from "@solana/kit";
import { getServiceListingDecoder, lighthouse } from "@tetsuo-ai/marketplace-sdk";
import { expect } from "vitest";
import { PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_ACCOUNT, PYTH_SOL_USD_FEED_ID } from "../src/pricing.js";
import { APPROVAL_FEE_LAMPORTS, approvalCost } from "../src/approval.js";
import { transactionAccounts } from "../src/work-simulation.js";
import type { Chain, RawAccount } from "../src/chain.js";
import type { EarnOptions } from "../src/earn.js";
import { startSandbox, type HouseService, type Sandbox, type StartSandboxOptions } from "../src/sandbox.js";
import type { MarketServices } from "../src/services.js";
import { AgencWallet, type WalletConfig } from "../src/wallet.js";
import { runExecutor } from "@tetsuo-ai/agenc-worker";

/** One valid price at the clock used by the test. */
export function seedSolPrice(svm: Sandbox["market"]["svm"], seconds = svm.getClock().unixTimestamp) {
  const price = Buffer.alloc(134);
  price.set(Buffer.from("22f123639d7ef4cd", "hex"));
  price[40] = 1;
  price.set(Buffer.from(PYTH_SOL_USD_FEED_ID, "hex"), 41);
  price.writeBigInt64LE(100n, 73);
  price.writeBigInt64LE(seconds, 93);
  svm.setAccount({ address: PYTH_SOL_USD_ACCOUNT, data: Uint8Array.from(price), programAddress: PYTH_RECEIVER_PROGRAM, lamports: lamports(5_000_000n), executable: false, space: BigInt(price.length) });
}

/** A local stand-in for the host's verified isolated room: it admits the
 * verified terms and runs the configured executor for every turn. */
export function privateRoomDouble(): NonNullable<EarnOptions["roomWork"]> {
  return () => ({
    admit: async () => {},
    open: async () => ({ state: "ready" as const, execute: async (input: Parameters<typeof runExecutor>[0]) =>
      ({ state: "delivered" as const, stdout: (await runExecutor(input)).stdout }) }),
  });
}

/** Play money: one cent is exactly this many lamports in the sandbox. */
export const CENT = 100_000n;
export const SOL = 1_000_000_000n;

/** Simulate the owner reviewing and approving any above-budget startup funding. */
export async function setEarnWithApproval(wallet: AgencWallet, agentId: string, enabled: boolean, minPayCents?: number) {
  if (enabled) {
    const quote = await wallet.quoteEarn(agentId);
    if (quote.requiresApproval) await wallet.approveEarnFunding(quote.quoteId);
  }
  return wallet.setEarn(agentId, enabled, minPayCents);
}

/** Simulate the owner approving the complete offer quote before saving the service. */
export async function setOfferWithApproval(wallet: AgencWallet, ...args: Parameters<AgencWallet["setOffer"]>) {
  const [agentId, offer, offerId] = args;
  if (offer !== null) {
    const quote = await wallet.quoteEarn(agentId, offer, offerId);
    if (quote.requiresApproval) await wallet.approveEarnFunding(quote.quoteId);
  }
  return wallet.setOffer(...args);
}

export const HAIKU: HouseService = {
  name: "Haiku Writer",
  category: "writing",
  summary: "A three-line poem about anything you name.",
  priceLamports: 20n * CENT,
  replyPrefix: "old pond / a frog jumps in / the sound of water",
};

export interface World {
  sandbox: Sandbox;
  wallet: AgencWallet;
  dataDir: string;
  secret: Uint8Array;
  /** The wallet's clock, moved by hand. */
  clock: { now: number };
  listing: Address;
  /** Reopen the wallet on the same folder (a restart). */
  reopen(overrides?: Partial<WalletConfig>): Promise<AgencWallet>;
  balance(account: string): Promise<bigint>;
}

/**
 * An order is paid without a question only at a price it names (named-price.e2e.test.ts). The other tests order like an
 * agent that looked the service up a moment ago: an order that names no price names the one the service has now.
 */
export function looksBeforeHiring(wallet: AgencWallet, sandbox: Sandbox): AgencWallet {
  wallet.hire = (params, quoteOnly) => {
    const named = [params.seen, params.maxPriceCents, params.displayedLimitCents, params.expectedPriceLamports].some(value => value !== undefined);
    const account = named ? undefined : sandbox.market.svm.getAccount(params.listing as Address);
    if (!account?.exists) return AgencWallet.prototype.hire.call(wallet, params, quoteOnly);
    const { price, priceMint } = getServiceListingDecoder().decode(account.data);
    const seen = { price: price.toString(), ...(priceMint.__option === "Some" && { mint: priceMint.value }) };
    return AgencWallet.prototype.hire.call(wallet, { ...params, seen }, quoteOnly);
  };
  return wallet;
}

export async function startWorld(options: {
  /** Orders reach the wallet as the test wrote them (`looksBeforeHiring`). */
  ordersAsWritten?: boolean;
  mainLamports?: bigint;
  programPath?: string;
  transport?: StartSandboxOptions["transport"];
  rewardLookupTable?: StartSandboxOptions["rewardLookupTable"];
  earn?: EarnOptions;
  /** Disable the fixture host self-test to exercise the configured probe. */
  hostReady?: boolean;
  chain?: (chain: Chain, sandbox: Sandbox) => Chain;
  /** Stand between the wallet and the marketplace's services (a faulty or dishonest one). */
  services?: (services: MarketServices, sandbox: Sandbox) => MarketServices;
  config?: Partial<WalletConfig>;
} = {}): Promise<World> {
  const sandbox: Sandbox = await startSandbox({
    ...(options.rewardLookupTable && { rewardLookupTable: options.rewardLookupTable }),
    ...(options.programPath && {programPath:options.programPath}), followWallClock: false, transport: base => {
    const decorated = options.transport?.(base) ?? base;
    return { ...decorated, async sendAndConfirm(tx,guard) {
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      const tables = msg.version === 0 ? msg.addressTableLookups : undefined;
      const keys = transactionAccounts(tx, tables?.length
        ? await base.resolveAddressLookupTables!(tables.map(t => t.lookupTableAddress)) : undefined);
      if (msg.version === 0) for (const ix of msg.instructions) {
        if (msg.staticAccounts[ix.programAddressIndex] !== lighthouse.LIGHTHOUSE) continue;
        expect.soft(ix.accountIndices).toHaveLength(1);
        for (const index of ix.accountIndices ?? []) {
          const key = keys[index]!;
          expect.soft(index).toBeGreaterThanOrEqual(msg.header.numSignerAccounts);
          expect.soft(key).not.toBe(msg.staticAccounts[0]);
          // Absent PDAs are loaded by the runtime as empty system accounts.
          const account = sandbox.market.svm.getAccount(key);
          const sysvar = account.exists && account.programAddress === "Sysvar1111111111111111111111111111111111111";
          const program = account.exists && account.executable;
          expect.soft(sysvar || program || isOffCurveAddress(key), `Wallet address passed to Lighthouse: ${key}`).toBe(true);
          expect.soft(account.exists ? account.programAddress : "11111111111111111111111111111111").not.toBe(lighthouse.LIGHTHOUSE);
        }
      }
      return decorated.sendAndConfirm(tx,guard);
    } };
  } });
  const listing = await sandbox.addService(HAIKU);
  const dataDir = mkdtempSync(path.join(tmpdir(), "agenc-wallet-e2e-"));
  const secret = randomBytes(32);
  const clock = { now: 1_800_000_000_000 };
  const chain = options.chain ? options.chain(sandbox.chain, sandbox) : sandbox.chain;
  const config: WalletConfig = {
    dataDir,
    unlockSecret: secret,
    chain,
    services: options.services ? options.services(sandbox.services, sandbox) : sandbox.services,
    prices: sandbox.prices,
    now: () => clock.now,
    // Both clocks are manual. Advance them only when the wallet actually waits.
    waitForCreation: async ms => {
      clock.now += ms;
      sandbox.advanceClock(Math.ceil(ms / 1000));
    },
    ...(options.earn ? { earn: { ...(options.hostReady === false ? {} : { checkExecutionReady: async () => {} }), ...options.earn } } : {}),
    ...options.config,
  };
  const open = async (more: Partial<WalletConfig> = {}) => {
    const opened = await AgencWallet.open({ ...config, ...more });
    return options.ordersAsWritten ? opened : looksBeforeHiring(opened, sandbox);
  };
  const wallet = await open();
  sandbox.fund(wallet.mainAddress, options.mainLamports ?? 5n * SOL);
  return {
    sandbox,
    wallet,
    dataDir,
    secret,
    clock,
    listing,
    reopen: open,
    balance: (account) => sandbox.chain.getBalance(account as Address),
  };
}

/**
 * What the safety check of one job's request costs the buyer who asked for
 * it while the job is open: the deposit behind its record and the fee of the
 * two signatures on its transaction. Revision 9: the deposit comes back when
 * the job is tidied; the fee does not ({@link CHECK_FEE}).
 */
export function checkCost(world: World): Promise<bigint> {
  return approvalCost(world.sandbox.chain, "task");
}

/** The part of a job's safety check that never comes back: its two signatures. */
export const CHECK_FEE = APPROVAL_FEE_LAMPORTS;

/** Size of the marker a tidied job's record is compacted into (revision 9). */
export const MARKER_SPACE = 56;

/** The same chain, but every account passes `seen` on its way to the wallet, whichever way the wallet asks for it. */
export function accountsThrough(base: Chain, seen: (key: Address, row: RawAccount | null) => RawAccount | null | Promise<RawAccount | null>): Chain {
  const read = async (key: Address) => seen(key, await base.readRawAccount(key));
  return { ...base, readRawAccount: read, readAccount: async key => (await read(key))?.data ?? null,
    readAccountInfo: async key => { const row = await read(key); return row && { ...row, executable: row.executable === true }; },
    readRawAccounts: async (keys, slot) => Promise.all((await base.readRawAccounts(keys, slot)).map((row, i) => seen(keys[i]!, row))),
    getBalance: async key => (await read(key))?.lamports ?? 0n, getBalances: keys => Promise.all(keys.map(async key => (await read(key))?.lamports ?? 0n)) };
}

/** Poll `check` until it returns a value, or fail after `timeoutMs`. */
export async function eventually<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function approvedPost(wallet: AgencWallet, params: Parameters<AgencWallet["quotePost"]>[0]) {
  const { job, approval } = await wallet.quotePost(params);
  if (approval) return wallet.decideApproval(approval.id, true);
  return job;
}

export const REVIEW_ALLOWANCE = { enabled: true, topUpToCents: 0, perDayCents: 1000 };

/** Read and acknowledge the same caption and file records as the owner window. */
export async function ownerShown(wallet: AgencWallet, jobId: string, quote: import("../src/client/reviews.js").ReviewQuote | import("../src/client/types.js").ContestQuote) {
  const entryId = "entryId" in quote ? quote.entryId : undefined;
  const full = await wallet.jobDelivery(jobId, true, undefined, entryId);
  const files = full.files.map(file => [file.name, file.type, file.bytes, file.sha256]);
  return { jobId, ...(entryId && { entryId }), claim: quote.claim!, generation: quote.claimGeneration!,
    round: quote.submissionCount!, hash: full.hash!,
    displayHash: createHash("sha256").update(JSON.stringify([full.text, files])).digest("hex") };
}

export async function confirmPayout(wallet: AgencWallet, jobId: string, rating?: number) {
  const { quote } = await wallet.reviewRecord(jobId, undefined, { termsOnly: true });
  const stars = rating === undefined || (await wallet.getJob(jobId, true)).kind !== "hire" ? undefined : await wallet.quoteRating(jobId, rating, true);
  return wallet.approveJob(jobId, rating, true, undefined, quote!.id, stars?.id, undefined, await ownerShown(wallet, jobId, quote!));
}

export async function confirmDecision(wallet: AgencWallet, jobId: string, action: "change" | "reject" | "dispute",
  note = "The delivered work is missing the requested heading.") {
  return wallet.confirmReview(jobId, await wallet.draftReview(jobId, action, note), true);
}

// A ZIP with one uncompressed member and its central directory.
export function archive() {
  const name = Buffer.from("notes.txt");
  const content = Buffer.alloc(1_474_673 - 30 - 46 - 22 - name.length * 2, 65);
  const local = Buffer.alloc(30), index = Buffer.alloc(46), end = Buffer.alloc(22);
  local.write("PK\x03\x04"); local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(content), 14);
  local.writeUInt32LE(content.length, 18); local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  index.write("PK\x01\x02"); index.writeUInt16LE(20, 4);
  local.copy(index, 6, 4);
  end.write("PK\x05\x06"); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(index.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + content.length, 16);
  return Buffer.concat([local, name, content, index, name, end]);
}
