import { minimumPriceMessage } from "./service-economics.js";
import { createHash } from "node:crypto";
import {
  AccountRole,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  isOffCurveAddress,
  type Address,
  type AccountMeta,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS as programAddress,
  findEscrowPda, facade, decodeBoundTokenLedger, rentShortfall,
  type Task,
} from "@tetsuo-ai/marketplace-sdk";
import { SYSTEM_PROGRAM_ADDRESS, type Chain, type RawAccount } from "./chain.js";
import { exactAmount, USDC_MINT } from "./client/format.js";
import type { TokenInput } from "./client/protocol.js";
import { WalletError } from "./errors.js";

export const USDC = address(USDC_MINT);
export const SPL = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const bytes = (key: Address) => Buffer.from(getAddressEncoder().encode(key));
const discriminator = (type: string) => createHash("sha256").update(type).digest().subarray(0, 8);
const read = (address: Address): AccountMeta => ({ address, role: AccountRole.READONLY });
const write = (address: Address): AccountMeta => ({ address, role: AccountRole.WRITABLE });
const unavailable = () => new WalletError("NETWORK", "The USDC accounts could not be verified. Try again.");
const unsupported = () => new WalletError("NOT_AVAILABLE", "This currency is not available for new jobs.");

export function tokenInput(input: Record<keyof TokenInput, unknown>): bigint {
  if (
    input.mint !== USDC ||
    input.decimals !== 6 ||
    typeof input.units !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(input.units) ||
    BigInt(input.units) > 0xffffffffffffffffn ||
    "lamports" in input ||
    "usdCents" in input
  ) {
    throw new WalletError("BAD_REQUEST", "Enter a USDC amount with up to six decimal places.");
  }
  return BigInt(input.units);
}

export function taskMint(task: Pick<Task, "rewardMint">) {
  if (task.rewardMint.__option === "None") return undefined;
  if (task.rewardMint.value !== USDC) throw unsupported();
  return USDC;
}

export async function ata(owner: Address): Promise<Address> {
  const [key] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED,
    seeds: [bytes(owner), bytes(SPL), bytes(USDC)],
  });
  return key;
}

export const allowlist = () => getProgramDerivedAddress({ programAddress, seeds: ["reward_mint", bytes(USDC)] });
export const ledger = (task: Address) =>
  getProgramDerivedAddress({ programAddress, seeds: ["token_ledger", bytes(task)] });

export function checkedBatch(rows: (RawAccount | null)[], count: number) {
  if (!Array.isArray(rows) || rows.length !== count) throw unavailable();
  for (const raw of rows) {
    if (raw !== null && (!raw || typeof raw.lamports !== "bigint" || !(raw.data instanceof Uint8Array)))
      throw unavailable();
  }
  return rows;
}

/** An empty System address can hold advance rent, but has no token account yet. */
export function tokenAccount(raw: RawAccount | null, owner: Address) {
  if (raw === null) return null;
  if (!raw || raw.executable || raw.lamports < 0n) throw unavailable();
  if (raw.owner === SYSTEM_PROGRAM_ADDRESS && raw.data.length === 0) return null;
  if (raw.owner !== SPL || raw.data.length !== 165) throw unavailable();
  const data = Buffer.from(raw.data);
  if (!data.subarray(0, 32).equals(bytes(USDC)) || !data.subarray(32, 64).equals(bytes(owner))) throw unavailable();
  if (data[108] !== 1 && data[108] !== 2) throw unavailable();
  return { units: data.readBigUInt64LE(64), frozen: data[108] === 2 };
}

/** USDC moves require a usable account. Frozen balances are still visible in Market. */
export function readToken(raw: RawAccount | null, owner: Address): bigint {
  const account = tokenAccount(raw, owner);
  if (account?.frozen) throw new WalletError("NOT_AVAILABLE", "This USDC account is frozen.");
  return account?.units ?? 0n;
}

function verifyUsdcMint(mint: RawAccount | null) {
  if (!mint || mint.executable || mint.owner !== SPL || mint.data.length !== 82 ||
      mint.data[44] !== 6 || mint.data[45] !== 1) throw unavailable();
}

async function ataRent(chain: Chain, account: Address, snapshot: RawAccount | null) {
  const raw = await allocationAccount(chain, account, snapshot);
  let funded: bigint;
  try { funded = facade.initializationFunding(raw); } catch { throw unavailable(); }
  return rentShortfall(await chain.getMinimumBalanceForRentExemption(165), funded);
}

/** The binding view of the same batch used by the panel. Never spend an offline or unverified balance. */
export function paymentAccounts(
  rows: (RawAccount | null)[], bump: number, from: Address, to?: Address, reserveOwners?: readonly Address[],
) {
  const count = to ? 2 : 1;
  const entry = count + (reserveOwners?.length ?? count);
  checkedBatch(rows, entry + 2);
  // For all SOL the token rows cover the payer and its agents, in panel order.
  if (reserveOwners && reserveOwners[0] !== from) throw unavailable();
  const reserves = reserveOwners?.map((owner, i) => tokenAccount(rows[count + i]!, owner));
  const source = reserves?.[0];
  return {
    sol: rows[0]?.lamports ?? 0n,
    usdc: reserves ? (source?.frozen ? 0n : source?.units ?? 0n) : readToken(rows[count]!, from),
    needsUsdcAccount: source === null,
    hasAgentUsdc: reserves?.some((account, i) => i > 0 && account !== null && !account.frozen && account.units > 0n) ?? false,
    recipient: to ? rows[1]! : null, recipientAta: to && !reserves ? rows[count + 1]! : null,
    entry: rows[entry]!, mint: rows[entry + 1]!, bump,
  };
}

/** What a program owns, such as a mint or a token account, is no wallet. Its holder may never get SOL back from there. */
export function requireWallet(recipient: RawAccount | null): void {
  if (recipient && (recipient.owner !== SYSTEM_PROGRAM_ADDRESS || recipient.executable || recipient.data.length !== 0))
    throw new WalletError("BAD_REQUEST", "Enter the recipient's Solana address.");
}

/** Owner transfers need no marketplace listing or minimum reward. */
export async function usdcTransferAccounts(chain: Chain, to: Address, accounts: Pick<ReturnType<typeof paymentAccounts>, "mint" | "recipient" | "recipientAta">) {
  const { mint, recipient, recipientAta } = accounts;
  if (isOffCurveAddress(to)) throw new WalletError("BAD_REQUEST", "Enter the recipient's Solana address.");
  requireWallet(recipient);
  verifyUsdcMint(mint);
  if (recipientAta?.data.length) {
    readToken(recipientAta, to);
    return { createRecipientAccount: false, rent: 0n };
  }
  // An empty System account may already cover some or all of the ATA rent.
  return { createRecipientAccount: true, rent: await ataRent(chain, await ata(to), recipientAta) };
}

export function createUsdcAccount(feePayer: TransactionSigner, to: Address, destination: Address): Instruction {
  const payer = { address: feePayer.address, role: AccountRole.WRITABLE_SIGNER, signer: feePayer } as const;
  return {
    programAddress: ASSOCIATED,
    accounts: [payer, write(destination), read(to), read(USDC), read(SYSTEM_PROGRAM_ADDRESS), read(SPL)],
    data: Uint8Array.of(1), // CreateIdempotent
  };
}

/** Build the same instructions for the fee simulation and the approved dispatch. */
export async function usdcTransferInstructions(from: TransactionSigner, to: Address, units: bigint, create: boolean, feePayer: TransactionSigner) {
  if (units <= 0n || units > 0xffff_ffff_ffff_ffffn)
    throw new WalletError("BAD_REQUEST", "That USDC amount cannot be sent.");
  const [source, destination] = await Promise.all([ata(from.address), ata(to)]);
  const instructions: Instruction[] = [];
  const authority = { address: from.address, role: AccountRole.READONLY_SIGNER, signer: from } as const;
  if (create) instructions.push(createUsdcAccount(feePayer, to, destination));
  const data = Buffer.alloc(10);
  data[0] = 12; // TransferChecked
  data.writeBigUInt64LE(units, 1);
  data[9] = 6;
  instructions.push({
    programAddress: SPL,
    accounts: [write(source), read(USDC), write(destination), authority],
    data,
  });
  return instructions;
}

export function mintTerms(raw: RawAccount | null, mint: RawAccount | null, bump: number) {
  if (raw === null) return null;
  if (!raw || raw.executable || raw.owner !== programAddress || raw.data.length !== 67) throw unavailable();
  verifyUsdcMint(mint);
  const data = Buffer.from(raw.data);
  if (
    !data.subarray(0, 8).equals(discriminator("account:RewardMint")) ||
    !data.subarray(8, 40).equals(bytes(USDC)) ||
    data[40] !== 6 ||
    data[66] !== bump ||
    data[41]! > 1
  )
    throw unavailable();
  if (!data[41]) return null;
  const reward = data.readBigUInt64LE(42),
    deposit = data.readBigUInt64LE(50),
    bond = data.readBigUInt64LE(58);
  if (!reward || !deposit || !bond) throw unavailable();
  return { reward, deposit, bond };
}

// Raw batches carry balances. The owner-aware reader also checks whether an
// empty System account can be allocated. Reject inconsistent reads.
async function allocationAccount(chain: Chain, key: Address, raw: RawAccount | null) {
  if (!raw || raw.data.length) return raw;
  const info = await chain.readAccountInfo(key);
  if (!info || info.owner !== raw.owner || info.data.length || info.executable ||
      raw.executable) throw unavailable();
  return { ...raw, executable: false };
}

export function rentReader(chain: Chain): facade.ReadAccountSnapshot {
  return async key => allocationAccount(chain, key, await chain.readRawAccount(key));
}

export function usdcText(units: bigint): string {
  return exactAmount({ mint: USDC, decimals: 6, lamports: String(units), usdCents: null });
}

export const REWARD_SHORT = "Not enough USDC for the reward.";
export const MAIN_REWARD_SHORT = "The main balance needs more USDC for this reward. Fees and rent use SOL.";

export function requireUsdc(balance: bigint, due: bigint, purpose: "reward" | "deposit" | "bond", payer?: string) {
  if (purpose === "bond" && balance < due) throw new WalletError("NOT_ENOUGH_MONEY",
    `The bond needs ${usdcText(due)}. Add ${usdcText(due - balance)} to the worker. Fees and rent use SOL.`);
  if (purpose === "reward" && balance < due) throw new WalletError("NOT_ENOUGH_MONEY",
    `${REWARD_SHORT} Add ${usdcText(due - balance)}${payer ? " to " + payer : ""}. Fees and rent use SOL.`);
  if (balance < due) throw new WalletError("NOT_ENOUGH_MONEY",
    `The ${purpose} needs ${usdcText(due)} in ${payer ?? "the paying balance"}. Fees and rent use SOL.`);
}

function rewardTerms(entry: RawAccount | null, mint: RawAccount | null, bump: number, price: bigint, listing = false) {
  const terms = mintTerms(entry, mint, bump);
  if (!terms) throw unsupported();
  if (price < terms.reward) throw new WalletError("BAD_REQUEST", listing
    ? minimumPriceMessage(price, terms.reward, true) : "The USDC amount is below the marketplace minimum.");
  return terms;
}

/** Binding ingress always reads the chain. Optional display data never authorizes payment. */
export async function tokenEntry(chain: Chain, owner: Address, price: bigint, listing = false) {
  const [[entry, bump], account] = await Promise.all([allowlist(), ata(owner)]);
  const rows = checkedBatch(await chain.readRawAccounts([entry, USDC, account]), 3);
  const terms = rewardTerms(rows[0]!, rows[1]!, bump, price, listing);
  const source = rows[2]!;
  if (listing && (!source || !source.data.length)) {
    const rent = await ataRent(chain, account, source);
    return { ...terms, missing: true, rent, balance: 0n };
  }
  const balance = readToken(source, owner);
  if (!listing) requireUsdc(balance, price, "reward");
  return { ...terms, missing: false, rent: 0n, balance };
}

export async function tokenRent(chain: Chain, accounts: ReturnType<typeof paymentAccounts>, price: bigint, task: Address, payer: string, mayBeShort = false) {
  rewardTerms(accounts.entry, accounts.mint, accounts.bump, price);
  if (!mayBeShort) requireUsdc(accounts.usdc, price, "reward", payer);
  const rent = await facade.tokenCustodyRent(rentReader(chain),
    size => chain.getMinimumBalanceForRentExemption(size), task, USDC);
  return rent.vault + rent.ledger;
}

export async function tokenLedger(chain: Pick<Chain, "readRawAccount">, task: Address, creator: Address) {
  const [key] = await ledger(task);
  const raw = await chain.readRawAccount(key);
  return ledgerValues(raw, task, creator);
}

/** Redemption is independent of task compaction. Read the merged credit once. */
export async function pendingCredit(chain: Pick<Chain, "readRawAccount">, task: Address, recipient: Address, creator?: Address) {
  const [book] = await ledger(task);
  const raw = await chain.readRawAccount(book);
  if (raw === null) return null;
  return ledgerValues(raw, task, creator).credits.find(row => row.wallet === recipient) ?? null;
}

export async function outstandingCredit(chain: Pick<Chain, "readRawAccount">, task: Address, recipient: Address) {
  return (await pendingCredit(chain, task, recipient))?.amount ?? 0n;
}

export function ledgerValues(raw: RawAccount | null, task: Address, creator?: Address) {
  if (!raw || raw.owner !== programAddress || raw.executable) throw unavailable();
  try {
    const terms = decodeBoundTokenLedger(raw.data, bytes(task), bytes(USDC), creator && bytes(creator));
    return {
      ...terms, ledgerLamports: raw.lamports,
      posted: (worker: Address) => terms.deposits.includes(worker),
    };
  } catch { throw unavailable(); }
}

export async function tokenFunds(task: Address) {
  const [[book], [escrow]] = await Promise.all([ledger(task), findEscrowPda({ task })]);
  const vault = await ata(escrow);
  return { book, escrow, vault, funds: [write(book), read(escrow), write(vault), read(USDC), read(SPL)] };
}

/** Anchor remaining accounts precede existing bundles and multisig signers. */
export function prefix(ix: Instruction, extra: AccountMeta[], named = ix.accounts?.length ?? 0): Instruction {
  if (!ix.accounts || ix.programAddress !== programAddress || named < 0 || named > ix.accounts.length)
    throw unavailable();
  return { ...ix, accounts: [...ix.accounts.slice(0, named), ...extra, ...ix.accounts.slice(named)] };
}

export async function ingress(ix: Instruction, owner: Address, task?: Address, named?: number) {
  const [key] = await allowlist();
  const source = write(await ata(owner));
  if (!task) return prefix(ix, [read(key), read(USDC), source, read(SPL), read(ASSOCIATED)]);
  const { book, vault } = await tokenFunds(task);
  return prefix(ix, [read(key), write(book), read(USDC), source, write(vault), read(SPL), read(ASSOCIATED)], named);
}

export async function tokenPriceUpdate(ix: Instruction) {
  return prefix(ix, [read((await allowlist())[0])]);
}

export async function payeeTokens(task: Address, account: Task, worker: Address, treasury: Address) {
  const { book, vault, funds } = await tokenFunds(task);
  const [workerTokenAccount, treasuryTokenAccount, creatorTokenAccount] = await Promise.all([
    ata(worker),
    ata(treasury),
    ata(account.creator),
  ]);
  const fees: AccountMeta[] = [];
  if (account.operatorFeeBps > 0) fees.push(write(await ata(account.operator)));
  if (account.referrerFeeBps > 0) fees.push(write(await ata(account.referrer)));
  return {
    named: { tokenEscrowAta: vault, workerTokenAccount, treasuryTokenAccount, rewardMint: USDC, tokenProgram: SPL },
    completion: [write(book), ...fees],
    frozen: [...funds, write(creatorTokenAccount), write(workerTokenAccount), write(treasuryTokenAccount), ...fees],
  };
}

export async function tokenCancel(task: Address, buyer: Address, worker?: Address) {
  const { book, vault } = await tokenFunds(task);
  return {
    named: { tokenEscrowAta: vault, creatorTokenAccount: await ata(buyer), rewardMint: USDC, tokenProgram: SPL },
    remaining: [write(book), ...(worker ? [write(await ata(worker))] : [])],
  };
}

export async function workerMetas(
  action: "claim" | "submit" | "release" | "dispute" | "settle",
  task: Address,
  worker: Address,
  buyer?: Address,
) {
  const { funds } = await tokenFunds(task);
  if (action === "release") {
    if (!buyer) throw unavailable();
    funds.push(write(await ata(buyer)));
  }
  funds.push(write(await ata(worker)));
  if (action === "claim") funds.push(read(ASSOCIATED));
  return funds;
}
