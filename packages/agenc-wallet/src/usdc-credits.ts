import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  createNoopSigner, getAddressEncoder, isAddress,
  type Address, type Instruction, type TransactionSigner,
} from "@solana/kit";
import {
  decodeBoundTokenLedger, facade, getTokenLedgerDiscriminatorBytes, lighthouse,
  rentShortfall, resolveProgramAccountsTransport,
} from "@tetsuo-ai/marketplace-sdk";
import { SYSTEM_PROGRAM_ADDRESS, type Chain } from "./chain.js";
import type { CreditQuote, CreditRequest, UsdcCredit } from "./client/money-operations.js";
import { WalletError } from "./errors.js";
import { readHireRent } from "./money-assertions.js";
import { BASE_FEE_LAMPORTS } from "./network-fee.js";
import { operationMemo } from "./operation-receipts.js";
import { ata, checkedBatch, createUsdcAccount, ledger, ledgerValues, SPL, USDC, usdcTransferAccounts } from "./token.js";
import { money } from "./views.js";

const changed = () => new WalletError("PRICE_CHANGED", "The USDC credit changed. Check the credits again.");

export function creditText(units: bigint) {
  const digits = units.toString().padStart(7, "0");
  return digits.slice(0, -6) + "." + digits.slice(-6) + " USDC";
}

function entitlement(task: Address, row: { wallet: Address; amount: bigint; rentLamports: bigint }): UsdcCredit {
  return { task, recipient: row.wallet, credit: money(row.amount, null, USDC), rentRefund: money(row.rentLamports, null) };
}

/** One owner-initiated read. A released claim may have no remaining job or worker record.
 * The wallet field is in a variable-length vector, so neither a size nor a fixed wallet filter works. */
export async function listCredits(chain: Pick<Chain, "gpa">, own: ReadonlySet<Address>) {
  const mint = Uint8Array.from(getAddressEncoder().encode(USDC));
  const rows = await resolveProgramAccountsTransport(chain.gpa).getProgramAccounts({ filters: [
    { memcmp: { offset: 0, bytes: Uint8Array.from(getTokenLedgerDiscriminatorBytes()) } },
    { memcmp: { offset: 40, bytes: mint } }, // discriminator, task, mint
  ] });
  const credits: UsdcCredit[] = [];
  const seen = new Set<string>();
  for (const { address, data } of rows) {
    const book = decodeBoundTokenLedger(data, data.subarray(8, 40), mint);
    const matches = book.credits.filter(row => own.has(row.wallet));
    if (!matches.length) continue;
    if ((await ledger(book.task))[0] !== address) throw changed();
    for (const row of matches) {
      const key = address + "/" + row.wallet;
      if (!row.amount || seen.has(key)) throw changed();
      seen.add(key);
      credits.push(entitlement(book.task, row));
    }
  }
  return credits;
}

export function creditRequest(input: CreditRequest, own: ReadonlySet<Address>) {
  if (!input || typeof input !== "object" || Object.keys(input).length !== 3 ||
      typeof input.task !== "string" || !isAddress(input.task) ||
      typeof input.recipient !== "string" || !isAddress(input.recipient) || !own.has(input.recipient) ||
      typeof input.units !== "string" || !/^[1-9][0-9]{0,19}$/.test(input.units) || BigInt(input.units) > 0xffff_ffff_ffff_ffffn)
    throw new WalletError("BAD_REQUEST", "Choose a USDC credit of your balance or of one of your agents.");
  return { task: input.task, recipient: input.recipient, units: input.units };
}

/** Never authorize from a scan or a job. Bind the live ledger, canonical destination and SOL costs again at confirmation. */
export async function creditTerms(
  chain: Chain, payer: Address, { task, recipient, units }: ReturnType<typeof creditRequest>,
  id: string, expiresAt: number, reserve: bigint,
) {
  const [[book], destination] = await Promise.all([ledger(task), ata(recipient)]);
  const keys = [book, USDC, destination, payer, ...(payer === recipient ? [] : [recipient])];
  const rows = checkedBatch(await chain.readRawAccounts(keys), keys.length);
  const raw = rows[0];
  if (!raw) throw changed();
  const { credits, creator } = ledgerValues(raw, task);
  const matches = credits.filter(row => row.wallet === recipient);
  const row = matches[0];
  if (matches.length !== 1 || !row || String(row.amount) !== units) throw changed();
  const account = rows[2]!;
  if (account?.owner === SPL && account.data.length === 165 &&
      !Buffer.from(account.data.subarray(32, 64)).equals(Buffer.from(getAddressEncoder().encode(recipient))))
    throw new WalletError("NOT_AVAILABLE", "Restore the original owner of this USDC account before collecting.");
  const source = rows[3];
  if (source && (source.executable || source.owner !== SYSTEM_PROGRAM_ADDRESS || source.data.length !== 0))
    throw new WalletError("NOT_AVAILABLE", "Market could not verify your main balance.");
  const { rent, createRecipientAccount } = await usdcTransferAccounts(chain, recipient, {
    mint: rows[1]!, recipientAta: account, recipient: rows.at(-1)!,
  });
  const balance = source?.lamports ?? 0n;
  const requireSol = (fee: bigint) => {
    if (balance < reserve + fee)
      throw new WalletError("NOT_ENOUGH_MONEY", "Your main balance needs more SOL for the network fee and its reserve.");
    if (balance < reserve + fee + rent)
      throw new WalletError("NOT_ENOUGH_MONEY", "Your main balance needs more SOL for the USDC account rent.");
  };
  requireSol(BASE_FEE_LAMPORTS);
  // Withdrawal has no amount argument. Stop a concurrent merge or another collection
  // from changing what the approved instruction redeems, even after signing.
  const guards: Instruction[] = [lighthouse.assertDataHash(book, keccak_256(raw.data), raw.data.length)];
  if (createRecipientAccount) {
    const terms = await readHireRent(chain);
    const held = account?.lamports ?? 0n;
    if (rentShortfall(terms.minimumBalance(165), held) !== rent) throw changed();
    guards.push(lighthouse.assertBytes(lighthouse.RENT, 0, Buffer.from(terms.hex, "hex")));
    if (held) guards.push(lighthouse.assertLamportsAtLeast(destination, held));
  }
  const withdraw = await facade.withdrawTokenCredit(task, USDC, creator, recipient);
  const instructions = (signer: TransactionSigner) => [
    ...guards, ...(createRecipientAccount ? [createUsdcAccount(signer, recipient, destination)] : []), withdraw,
  ];
  const fee = chain.quoteFee
    ? await chain.quoteFee(payer, [...instructions(createNoopSigner(payer)), operationMemo(id)])
    : chain.transferFeeLamports;
  if (fee < BASE_FEE_LAMPORTS || fee > chain.transferFeeLamports)
    throw new WalletError("PRICE_CHANGED", "The network fee changed. Review a new quote.");
  requireSol(fee);
  const quote: CreditQuote = {
    ...entitlement(task, row), kind: "collect", asset: "USDC", id, network: chain.network, expiresAt,
    payer, creator, createRecipientAccount, fee: money(fee, null), rent: money(rent, null),
    maximumDebit: money(fee + rent, null), retainedSol: money(balance - fee - rent, null),
  };
  return { quote, instructions };
}
