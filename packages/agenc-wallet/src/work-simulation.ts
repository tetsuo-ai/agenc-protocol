import {
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getCompiledTransactionMessageDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type AddressesByLookupTableAddress,
  type Transaction,
} from "@solana/kit";
import {
  DEFAULT_COMPUTE_UNIT_LIMIT,
  getSetComputeUnitLimitInstruction,
  prepareRewardPacket,
  type Transport,
  type RewardLookupTable,
} from "@tetsuo-ai/marketplace-sdk";

/** Solana balance arrays follow static keys, all writable lookups, then all readonly lookups. */
export function transactionAccounts(tx: Transaction, tables?: AddressesByLookupTableAddress) {
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const keys = [...message.staticAccounts];
  if (message.version === 0) {
    for (const kind of ["writableIndexes", "readonlyIndexes"] as const) {
      for (const lookup of message.addressTableLookups ?? []) {
        for (const index of lookup[kind]) {
          const key = tables?.[lookup.lookupTableAddress]?.[index];
          if (!key) throw new Error("Missing lookup account in transaction preview.");
          keys.push(key);
        }
      }
    }
  }
  return keys;
}

export async function workSimulationMessage(
  payer: Address,
  ix: Instruction,
  blockhash: Blockhash,
  transport: Transport,
  table?: RewardLookupTable,
  guards: readonly Instruction[] = [],
) {
  const instructions = [getSetComputeUnitLimitInstruction(DEFAULT_COMPUTE_UNIT_LIMIT), ...guards, ix];
  const packet = await prepareRewardPacket(payer, instructions, transport, table);
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (msg) => setTransactionMessageFeePayer(payer, msg),
    (msg) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: 0n }, msg),
    (msg) => appendTransactionMessageInstructions(instructions, msg),
  );
  const tx = compileTransaction(
    packet?.lookupTables ? compressTransactionMessageUsingAddressLookupTables(msg, packet.lookupTables) : msg,
  );
  return { tx, accounts: transactionAccounts(tx, packet?.lookupTables) };
}

export function balanceChanges(
  accounts: readonly Address[],
  before: readonly bigint[],
  after: readonly bigint[],
  fee: bigint,
) {
  if (accounts.length !== before.length || before.length !== after.length)
    throw new Error("Incomplete transaction preview.");
  const changes = accounts.flatMap((address, i) =>
    before[i] === after[i] ? [] : [{ address, delta: (after[i]! - before[i]!).toString() }],
  );
  if (changes.reduce((sum, row) => sum + BigInt(row.delta), fee) !== 0n)
    throw new Error("The transaction preview does not balance.");
  return { changes, fee: fee.toString() };
}
