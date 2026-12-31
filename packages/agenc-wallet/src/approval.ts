// Paying for an approval.
//
// The marketplace lets a job be posted, or a service be hired, only once an
// approver has recorded that its words passed the safety check. Recording
// takes a deposit, which the approver does not pay. It signs the record and
// hands the transaction to whoever asked, who pays the deposit and the fee
// and sends it.
//
// For a job (revision 9) the one who asked pays the record's deposit itself,
// as the record's rent payer, and the record remembers that: when the
// finished job is tidied, the deposit comes back to that wallet. For a
// service the deposit is still a plain transfer to the approver and does not
// come back.
//
// That transaction was built somewhere else and is about to be signed with
// one of this wallet's keys, so nothing in it is taken on trust. It is read
// back byte for byte and compared with what this wallet asked for, and
// anything else is refused. What a key can lose by signing a transaction that
// passes is the record's deposit, two signature fees and the verified priority fee.
import {
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  getPublicKeyFromAddress,
  verifySignature,
  partiallySignTransaction,
  type Address,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  findListingModerationPda,
  findModerationAttestorPda,
  findModerationConfigPda,
  findTaskModerationPda,
  getListingModerationSize,
  getRecordListingModerationDiscriminatorBytes,
  getRecordListingModerationInstructionDataDecoder,
  getRecordTaskModerationDiscriminatorBytes,
  getRecordTaskModerationInstructionDataDecoder,
  getTaskModerationSize,
} from "@tetsuo-ai/marketplace-sdk";
import { COMPUTE_MARGIN_PERCENT, MAX_UNITS, MAX_PRIORITY_FEE_LAMPORTS, feeQuote, priorityAllowance, priorityFee, withFeeLimit, wireBudget } from "./priority-fee.js";
import { currentApproval } from "./approved-send.js";
import { APPROVAL_FEE_LAMPORTS } from "./network-fee.js";
import { SYSTEM_PROGRAM_ADDRESS, type Chain } from "./chain.js";
import { WalletError } from "./errors.js";
import type { ApprovalPayment, MarketServices, ModerationBudgetRequest } from "./services.js";

/** What an approval is for: a job's request, or a service's description. */
export type ApprovalTarget =
  | { kind: "task"; task: Address; hash: Uint8Array }
  | { kind: "listing"; listing: Address; hash: Uint8Array; renewAfter?: number };

/** The marketplace website stops accepting undated listing approvals at the end of its migration period. */
export const UNDATED_LISTING_END = Date.parse("2027-01-30T11:45:25Z") / 1000;

export function listingApprovalEnd(expiresAt: bigint): number {
  return expiresAt === 0n ? UNDATED_LISTING_END : Number(expiresAt);
}

function moderationRecord(target: ApprovalTarget, moderator: Address) {
  return target.kind === "task"
    ? findTaskModerationPda({ task: target.task, jobSpecHash: target.hash, moderator })
    : findListingModerationPda({ listing: target.listing, jobSpecHash: target.hash, moderator });
}

/** Pin the sample before the moderator builds and signs. The wallet verifies
 * its response against the same sample and its own simulation of the body. */
export async function quoteModerationBudget(chain: Chain, services: MarketServices, payer: Address, target: ApprovalTarget, maximumFee = approvalFeeLimit(chain)) {
  if (!chain.unitPriceFor) return undefined;
  const [moderator] = await services.trustedModerators();
  if (!moderator) return undefined;
  const [record] = await moderationRecord(target, moderator);
  const prices = new Map<string, bigint>();
  // A new task has no history. Reuse the payer's bid, then pin it to
  // exactly the writers the signed response must have.
  const writers = [payer, moderator, record];
  let price: bigint;
  if (target.kind === "task" && currentApproval()?.posting && chain.postPrice) {
    price = await chain.postPrice(payer);
    prices.set([...writers].sort().join(","), price);
  } else price = await feeQuote.run({ prices }, () => chain.unitPriceFor!(writers));
  // Even a single requested unit cannot spend more than the wallet cap.
  const largestBid = MAX_PRIORITY_FEE_LAMPORTS * 1_000_000n;
  const request: ModerationBudgetRequest = { computeUnitPriceMicroLamports: String(price < largestBid ? price : largestBid),
    marginPercent: COMPUTE_MARGIN_PERCENT, maxPriorityFeeLamports: String(priorityAllowance(maximumFee, APPROVAL_FEE_LAMPORTS)) };
  return { request, prices };
}

export { APPROVAL_FEE_LAMPORTS } from "./network-fee.js";

export function approvalFeeLimit(chain: Chain): bigint {
  return APPROVAL_FEE_LAMPORTS + (chain.computeBudgetFor ? MAX_PRIORITY_FEE_LAMPORTS : 0n);
}

/** The largest transaction the network carries. */
const MAX_TRANSACTION_BYTES = 1232;
/** The only verdict worth paying for. */
const STATUS_CLEAN = 0;
/** A record that runs out has to be paid for again, so it lasts at least a week. Zero never runs out. */
const MIN_RECORD_SECS = 7n * 24n * 60n * 60n;
const SYSTEM_TRANSFER = 2;

/**
 * The deposit behind the record one approval creates. A job's comes back to
 * the buyer when the job is tidied (revision 9); a service's does not.
 */
export function approvalDeposit(chain: Chain, kind: ApprovalTarget["kind"]): Promise<bigint> {
  return chain.getMinimumBalanceForRentExemption(
    kind === "task" ? getTaskModerationSize() : getListingModerationSize(),
  );
}

/** Everything one approval costs the wallet that asks for it. */
export async function approvalCost(chain: Chain, kind: ApprovalTarget["kind"]): Promise<bigint> {
  return (await approvalDeposit(chain, kind)) + approvalFeeLimit(chain);
}

function refuse(why: string): never {
  throw new WalletError(
    "NETWORK",
    "The marketplace's safety check sent back something that cannot be trusted. Nothing was paid.",
    { cause: new Error(`approval transaction refused: ${why}`), retryable: false },
  );
}

function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

export interface CheckedApproval {
  /** The transaction, decoded. Signed by the approver, not yet by the payer. */
  transaction: Transaction;
  /**
   * What it moves from the payer to the approver. Zero when the record
   * exists, and always zero for a job: there the payer funds the record
   * itself and gets the deposit back when the job is tidied.
   */
  depositLamports: bigint;
  feeLamports: bigint;
}

/**
 * Read an approver's transaction back and refuse it unless it is exactly:
 *
 *  - paid for by `payer` and signed by `payer` and `moderator`, nobody else;
 *  - with no account that is not written out in it (no lookup tables);
 *  - for a service: at most a plain transfer from `payer` to `moderator` of
 *    no more than `maxDepositLamports`, and then one "record this approval"
 *    instruction of the marketplace program, for this target and this hash,
 *    as passed and for a week or longer, in which `payer` takes no part;
 *  - for a job (revision 9): only the "record this approval" instruction,
 *    for this target and this hash, in which `payer` is named once, as the
 *    record's rent payer.
 *
 * On RPC chains the moderator must prefix the exact compute limit and price
 * the wallet verifies before adding its signature. No other steps are admitted.
 */
export async function checkApprovalTransaction(
  wire: Uint8Array,
  expected: {
    payer: Address;
    moderator: Address;
    target: ApprovalTarget;
    maxDepositLamports: bigint;
    /** The chain's clock. It is asked only about a record that runs out. */
    clusterTime?: () => Promise<number>;
    maximumFee?: bigint;
    computeBudgetFor?: NonNullable<Chain["computeBudgetFor"]>;
  },
): Promise<CheckedApproval> {
  if (wire.length === 0 || wire.length > MAX_TRANSACTION_BYTES) refuse("not the size of a transaction");
  if (expected.payer === expected.moderator) refuse("the payer is the approver");

  let transaction: Transaction;
  let message: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>;
  try {
    transaction = getTransactionDecoder().decode(wire);
    message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  } catch {
    refuse("it does not decode");
  }
  if (message.version !== 0) refuse("not a version 0 message");
  // What gets signed is the message's own bytes. They must say exactly what
  // was just read from them and nothing more.
  if (
    !sameBytes(
      getCompiledTransactionMessageEncoder().encode(message),
      transaction.messageBytes,
    )
  ) {
    refuse("the message holds more than was read");
  }
  if ("addressTableLookups" in message && (message.addressTableLookups?.length ?? 0) > 0) {
    refuse("it uses lookup tables");
  }

  const accounts: readonly Address[] = message.staticAccounts;
  if (new Set(accounts).size !== accounts.length) refuse("an account is named twice");
  if (message.header.numSignerAccounts !== 2 || message.header.numReadonlySignerAccounts !== 0) {
    refuse("the wrong number of signers");
  }
  if (accounts[0] !== expected.payer) refuse("somebody else pays the fee");
  if (accounts[1] !== expected.moderator) refuse("somebody else signs the approval");
  const signers = Object.keys(transaction.signatures);
  const moderatorSignature = transaction.signatures[expected.moderator];
  if (
    signers.length !== 2 ||
    transaction.signatures[expected.payer] !== null ||
    moderatorSignature == null
  ) {
    refuse("the approver has not signed it");
  }

  const moderatorKey = await getPublicKeyFromAddress(expected.moderator);
  if (!(await verifySignature(moderatorKey, moderatorSignature!, transaction.messageBytes))) {
    refuse("the approver signature is invalid");
  }

  const budget = expected.computeBudgetFor ? wireBudget(transaction) : null;
  if (expected.computeBudgetFor && !budget)
    throw new WalletError("NOT_AVAILABLE", "The moderator must include a compute limit and priority fee in its payment.");
  if (budget && (!budget.computeUnitLimit || budget.computeUnitLimit > MAX_UNITS || priorityFee(budget) > MAX_PRIORITY_FEE_LAMPORTS))
    refuse("the compute budget exceeds the approved terms");
  const instructions = budget ? message.instructions.slice(2) : message.instructions;
  if (instructions.length !== 1 && instructions.length !== 2) refuse("the wrong number of steps");
  // A job's record is paid by its rent payer, never by a transfer.
  if (expected.target.kind === "task" && instructions.length !== 1) {
    refuse("a job's approval pays its deposit by a transfer");
  }

  let depositLamports = 0n;
  if (instructions.length === 2) {
    const transfer = instructions[0]!;
    const indices = transfer.accountIndices ?? [];
    const data = transfer.data ?? new Uint8Array();
    if (accounts[transfer.programAddressIndex] !== SYSTEM_PROGRAM_ADDRESS) {
      refuse("the first step is not a transfer");
    }
    if (indices.length !== 2 || indices[0] !== 0 || indices[1] !== 1) {
      refuse("the transfer is not from the payer to the approver");
    }
    if (data.length !== 12) refuse("the transfer is malformed");
    const view = new DataView(Uint8Array.from(data).buffer);
    if (view.getUint32(0, true) !== SYSTEM_TRANSFER) refuse("the first step is not a plain transfer");
    depositLamports = view.getBigUint64(4, true);
    if (depositLamports === 0n || depositLamports > expected.maxDepositLamports) {
      refuse(`the transfer is ${depositLamports}, above the deposit of ${expected.maxDepositLamports}`);
    }
  }

  const approval = instructions[instructions.length - 1]!;
  if (accounts[approval.programAddressIndex] !== AGENC_COORDINATION_PROGRAM_ADDRESS) {
    refuse("the approval is not the marketplace's");
  }
  const { target, moderator } = expected;
  const [config] = await findModerationConfigPda();
  const [roster] = await findModerationAttestorPda({ attestor: moderator });
  const [record] = await moderationRecord(target, moderator);
  const subject = target.kind === "task" ? target.task : target.listing;
  const named = (approval.accountIndices ?? []).map((index) => accounts[index]);
  // The fifth place holds the approver's roster entry, or the program's own
  // address when the approver is the marketplace's authority and has none. A
  // job's approval (revision 9) names its rent payer last: the payer itself.
  if (
    named.length !== (target.kind === "task" ? 7 : 6) ||
    named[0] !== config ||
    named[1] !== subject ||
    named[2] !== moderator ||
    named[3] !== record ||
    (named[4] !== roster && named[4] !== AGENC_COORDINATION_PROGRAM_ADDRESS) ||
    named[5] !== SYSTEM_PROGRAM_ADDRESS ||
    (target.kind === "task" && named[6] !== expected.payer)
  ) {
    refuse("the approval is for something else");
  }
  const payerPlaces = named.filter((account) => account === expected.payer).length;
  if (payerPlaces !== (target.kind === "task" ? 1 : 0)) {
    refuse("the payer takes part in the approval");
  }

  const decoder =
    target.kind === "task"
      ? getRecordTaskModerationInstructionDataDecoder()
      : getRecordListingModerationInstructionDataDecoder();
  const discriminator =
    target.kind === "task"
      ? getRecordTaskModerationDiscriminatorBytes()
      : getRecordListingModerationDiscriminatorBytes();
  const data = approval.data ?? new Uint8Array();
  if (data.length !== decoder.fixedSize) refuse("the approval is malformed");
  const fields = decoder.decode(data);
  if (!sameBytes(fields.discriminator, discriminator)) refuse("the second step is not an approval");
  if (!sameBytes(fields.jobSpecHash, target.hash)) refuse("the approval is for other words");
  if (fields.status !== STATUS_CLEAN) refuse("the approval does not pass the words");
  if (target.kind === "listing" && target.renewAfter !== undefined && listingApprovalEnd(fields.expiresAt) <= target.renewAfter)
    refuse("the approval would not extend this service");
  if (fields.expiresAt !== 0n) {
    const now = await expected.clusterTime?.();
    if (now === undefined || fields.expiresAt < BigInt(now) + MIN_RECORD_SECS) refuse("the approval runs out too soon");
  }

  if (expected.computeBudgetFor && budget) {
    // The sample requested before signing covered just the payer, moderator and record.
    const writableEnd = accounts.length - message.header.numReadonlyNonSignerAccounts;
    if (writableEnd !== 3 || accounts[2] !== record)
      refuse("the payment has different writable accounts from the fee quote");
    const body = decompileTransactionMessage(message, { lastValidBlockHeight: 0n }).instructions.slice(2);
    const maximumFee = expected.maximumFee ?? APPROVAL_FEE_LAMPORTS + MAX_PRIORITY_FEE_LAMPORTS;
    if (APPROVAL_FEE_LAMPORTS + priorityFee(budget) > maximumFee)
      throw new WalletError("PRICE_CHANGED", "The moderator payment exceeds the approved fee.");
    const wanted = await withFeeLimit(maximumFee, APPROVAL_FEE_LAMPORTS, () => currentApproval()?.posting
      ? expected.computeBudgetFor!(expected.payer, body, transaction)
      : expected.computeBudgetFor!(expected.payer, body));
    // The signed payment already has a fee ceiling. Its spare units can cover a different execution path.
    const used = wanted.unitsConsumed ?? BigInt(wanted.computeUnitLimit);
    if (used <= 0n || used > BigInt(budget.computeUnitLimit))
      throw new WalletError("PRICE_CHANGED", "The moderator payment exceeds its compute limit. Request a fresh payment.");
  }
  return { transaction, depositLamports, feeLamports: APPROVAL_FEE_LAMPORTS + (budget ? priorityFee(budget) : 0n) };
}

/**
 * Check an approver's transaction and add the payer's signature. Throws
 * before signing when anything about it is off. Sends nothing.
 */
export async function signApproval(
  chain: Chain,
  payer: KeyPairSigner,
  payment: ApprovalPayment,
  target: ApprovalTarget,
  maximumFee = approvalFeeLimit(chain),
): Promise<CheckedApproval> {
  // A service's record that is there already has its deposit. Renewing it costs the network fee only.
  const [record] = await moderationRecord(target, payment.moderator);
  const recorded = target.kind === "listing" &&
    (await chain.readRawAccount(record))?.owner === AGENC_COORDINATION_PROGRAM_ADDRESS;
  const checked = await checkApprovalTransaction(payment.transaction, {
    payer: payer.address,
    moderator: payment.moderator,
    target,
    maxDepositLamports: recorded ? 0n : await approvalDeposit(chain, target.kind),
    clusterTime: () => chain.clusterTime({ fresh: true }),
    maximumFee,
    ...(chain.computeBudgetFor && { computeBudgetFor: chain.computeBudgetFor }),
  });
  if (checked.feeLamports > maximumFee)
    throw new WalletError("PRICE_CHANGED", "The moderator payment exceeds the approved fee.");
  // The record is a marketplace call: never sign one for another revision.
  await chain.assertSigningRevision?.();
  const transaction = await partiallySignTransaction([payer.keyPair], checked.transaction);
  if (Object.values(transaction.signatures).some((signature) => signature == null)) {
    refuse("it is not fully signed");
  }
  return { ...checked, transaction };
}
