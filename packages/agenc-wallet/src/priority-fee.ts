import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  isWritableRole,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type AddressesByLookupTableAddress,
  type Blockhash,
  type GetRecentPrioritizationFeesApi,
  type Instruction,
  type Rpc,
  type SimulateTransactionApi,
  type Transaction,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  prepareRewardPacket, type Transport, type RewardLookupTable,
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from "@tetsuo-ai/marketplace-sdk";

import { currentApproval, fullAllowance } from "./approved-send.js";
import { WalletError } from "./errors.js";
import { isRefusal, RpcBusyError } from "./rpc-limit.js";
import { BASE_FEE_LAMPORTS } from "./network-fee.js";

export const COMPUTE_MARGIN_PERCENT = 20;
export const MAX_PRIORITY_FEE_LAMPORTS = 50_000n;
const MICRO_LAMPORTS = 1_000_000n;
const MIN_UNIT_PRICE = 1_000n;
const MAX_UNITS = 1_400_000;
const SIMULATION_LIFETIME = {
  blockhash: "11111111111111111111111111111111" as Blockhash,
  lastValidBlockHeight: 0n,
};

export interface ComputeBudget {
  computeUnitLimit: number;
  computeUnitPrice: bigint;
}

/** Roughly twice the larger observed SOL or USDC cost, including account
 * creation. See the signed LiteSVM measurements in yes-requests. */
export const STEP_UNITS = {
  hire: 350_000, request: 260_000, activate: 120_000, approve: 320_000,
  change: 160_000, reject: 210_000, dispute: 140_000, cancel: 180_000, rate: 200_000, service: 400_000,
} as const;
export type SigningStep = keyof typeof STEP_UNITS;
export const YES_UNIT_PRICE = 20_000n;

/** These quotes reserve a maximum fee. A full-size retry has the same cap. */
export function preflightBudget(price: bigint, step: SigningStep): ComputeBudget {
  const computeUnitLimit = fullAllowance() ? MAX_UNITS : STEP_UNITS[step];
  const cap = feeQuote.getStore()?.maximumPriorityFee ?? MAX_PRIORITY_FEE_LAMPORTS;
  const maxPrice = cap * MICRO_LAMPORTS / BigInt(computeUnitLimit);
  const bid = price < YES_UNIT_PRICE ? YES_UNIT_PRICE : price;
  return { computeUnitLimit, computeUnitPrice: bid < maxPrice ? bid : maxPrice };
}

export function priorityFee({
  computeUnitLimit,
  computeUnitPrice,
}: ComputeBudget) {
  return (
    (BigInt(computeUnitLimit) * computeUnitPrice + MICRO_LAMPORTS - 1n) /
    MICRO_LAMPORTS
  );
}

/** Read only the canonical pair the wallet puts before the business instructions. */
export function wireBudget(tx: Transaction): ComputeBudget | null {
  const message = getCompiledTransactionMessageDecoder().decode(
    tx.messageBytes,
  );
  if (message.version !== 0) return null;
  const [limit, price] = message.instructions;
  if (
    !limit ||
    !price ||
    message.staticAccounts[limit.programAddressIndex] !==
      COMPUTE_BUDGET_PROGRAM_ADDRESS ||
    message.staticAccounts[price.programAddressIndex] !==
      COMPUTE_BUDGET_PROGRAM_ADDRESS ||
    limit.accountIndices?.length ||
    price.accountIndices?.length ||
    limit.data?.length !== 5 ||
    limit.data[0] !== 2 ||
    price.data?.length !== 9 ||
    price.data[0] !== 3
  )
    return null;
  return {
    computeUnitLimit: Buffer.from(limit.data).readUInt32LE(1),
    computeUnitPrice: Buffer.from(price.data).readBigUInt64LE(1),
  };
}

/** Check the signed message, including the limit-only form saved by 0.1.24b. */
export function allowsWirePriorityFee(tx: Pick<Transaction, "messageBytes">): boolean {
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (message.version !== 0 && message.version !== "legacy") return false;
  let units: number | undefined;
  let price: bigint | undefined;
  for (const ix of message.instructions) {
    const program = message.staticAccounts[ix.programAddressIndex];
    if (!program) return false;
    if (program !== COMPUTE_BUDGET_PROGRAM_ADDRESS) continue;
    const data = ix.data;
    if (ix.accountIndices?.length || !data) return false;
    if (data[0] === 2 && data.length === 5 && units === undefined)
      units = Buffer.from(data).readUInt32LE(1);
    else if (data[0] === 3 && data.length === 9 && price === undefined)
      price = Buffer.from(data).readBigUInt64LE(1);
    else return false;
  }
  if (!price) return true;
  return units !== undefined && priorityFee({ computeUnitLimit: units, computeUnitPrice: price }) <= MAX_PRIORITY_FEE_LAMPORTS;
}

export function operationFee(tx: Transaction) {
  const budget = wireBudget(tx);
  return (
    BASE_FEE_LAMPORTS * BigInt(Object.keys(tx.signatures).length) +
    (budget ? priorityFee(budget) : 0n)
  );
}

// A work quote can cover more than one action. Keep its local fees by write lock
// set through confirmation, while checking the job and its compute use afresh.
export const feeQuote = new AsyncLocalStorage<{
  prices: Map<string, bigint>;
  /** CU limits only, scoped to one work card. No balances or execution results. */
  workSizes?: Map<string, number>;
  /** Only addresses, so the final check can ask for them all at once. */
  workKeys?: Set<Address>;
  /** Only a transfer's measured limit. The current price and all amounts are checked anew. */
  transferSizes?: Map<string, number>;
  /** Exact messages that passed a priced check during this decision. */
  checked?: Set<string>;
  expectedFee?: bigint;
  maximumPriorityFee?: bigint;
}>();

export function priorityAllowance(maximumFee: bigint, baseFee: bigint) {
  const room = maximumFee - baseFee;
  if (room < 0n) throw new WalletError("PRICE_CHANGED", "The approved fee does not cover the signatures.");
  return room < MAX_PRIORITY_FEE_LAMPORTS ? room : MAX_PRIORITY_FEE_LAMPORTS;
}

export function withFeeLimit<T>(maximumFee: bigint, baseFee: bigint, work: () => T) {
  const previous = feeQuote.getStore();
  const allowance = priorityAllowance(maximumFee, baseFee);
  return feeQuote.run({
    prices: previous?.prices ?? new Map(), ...previous,
    maximumPriorityFee: previous?.maximumPriorityFee !== undefined && previous.maximumPriorityFee < allowance
      ? previous.maximumPriorityFee : allowance,
  }, work);
}

type FeeRpc = Rpc<GetRecentPrioritizationFeesApi & SimulateTransactionApi>;

export function writeLocks(payer: Address, instructions: readonly Instruction[]) {
  const writable = new Set([payer]);
  for (const ix of instructions) {
    for (const account of ix.accounts ?? [])
      if (isWritableRole(account.role)) writable.add(account.address);
  }
  return [...writable];
}

export async function localUnitPrice(
  rpc: FeeRpc,
  writable: readonly Address[],
  configuredFloor = 0n,
) {
  const floor =
    configuredFloor > MIN_UNIT_PRICE ? configuredFloor : MIN_UNIT_PRICE;
  const addresses = [...new Set(writable)].sort();
  const key = addresses.join(",");
  const quoted = feeQuote.getStore()?.prices;
  const saved = quoted?.get(key);
  if (saved !== undefined) return saved;
  // Nodes may return no history or lack the optional fee method. A zero slot is
  // a valid quiet slot. Pick the nearest-rank 75th percentile of the latest 20.
  const history: readonly { slot: bigint; prioritizationFee: bigint }[] =
    await rpc
      .getRecentPrioritizationFees(addresses)
      .send()
      .catch((error: unknown) => {
        if (error instanceof RpcBusyError || isRefusal(error)) throw error;
        return [];
      });
  const prices = (Array.isArray(history) ? history : [])
    .filter(
      (row) =>
        typeof row?.slot === "bigint" &&
        row.slot >= 0n &&
        typeof row.prioritizationFee === "bigint" &&
        row.prioritizationFee >= 0n,
    )
    .sort((a, b) => (a.slot < b.slot ? 1 : a.slot > b.slot ? -1 : 0))
    .slice(0, 20)
    .map((row) => row.prioritizationFee)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sample = prices[Math.ceil(prices.length * 0.75) - 1] ?? 0n;
  const price = sample > floor ? sample : floor;
  quoted?.set(key, price);
  return price;
}

export function simulationTransaction(
  payer: Address,
  instructions: readonly Instruction[],
  budget: ComputeBudget,
  lookupTables?: AddressesByLookupTableAddress,
) {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(SIMULATION_LIFETIME, m),
    (m) =>
      appendTransactionMessageInstructions(
        [
          getSetComputeUnitLimitInstruction(budget.computeUnitLimit),
          getSetComputeUnitPriceInstruction(budget.computeUnitPrice),
          ...instructions,
        ],
        m,
      ),
  );
  return compileTransaction(
    lookupTables
      ? compressTransactionMessageUsingAddressLookupTables(msg, lookupTables)
      : msg,
  );
}

function limitFor(used: bigint) {
  return Math.min(MAX_UNITS, Number((used * BigInt(100 + COMPUTE_MARGIN_PERCENT) + 99n) / 100n));
}

async function probe(rpc: FeeRpc, tx: Transaction, replaceRecentBlockhash = true) {
  const { value } = await rpc.simulateTransaction(getBase64EncodedWireTransaction(tx), {
    encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash,
  }).send();
  return { tx, value };
}

/** Price the same packet used for dispatch, including all guards and signature slots. */
export async function previewBudget(
  rpc: FeeRpc, payer: Address, instructions: readonly Instruction[], transport: Transport,
  table?: RewardLookupTable, configuredFloor?: bigint, balances = false,
) {
  const packet = await prepareRewardPacket(payer, [
    getSetComputeUnitLimitInstruction(MAX_UNITS), getSetComputeUnitPriceInstruction(0n), ...instructions,
  ], transport, table);
  const tables = packet?.lookupTables;
  const { budget, fee, priced, key, reused } = await estimateBudget(rpc, payer, instructions, configuredFloor, tables, balances);
  if (!packet && !balances) return { budget, fee };
  const { tx, value } = priced ?? await probe(rpc, simulationTransaction(payer, instructions, budget, tables));
  if (value.err !== null || value.fee !== fee)
    throw new WalletError("PRICE_CHANGED", "The network fee or transaction changed. Review a new quote.");
  if (packet && (typeof value.unitsConsumed !== "bigint" || value.unitsConsumed <= 0n ||
      value.unitsConsumed * BigInt(100 + COMPUTE_MARGIN_PERCENT) > BigInt(budget.computeUnitLimit) * 100n))
    throw new WalletError("NOT_AVAILABLE", "The compute margin changed. Review a new quote.");
  if (key) {
    const used = value.unitsConsumed;
    const sameSize = typeof used === "bigint" && used > 0n && used <= BigInt(MAX_UNITS) && limitFor(used) === budget.computeUnitLimit;
    if (reused && !sameSize)
      throw new WalletError("PRICE_CHANGED", "The compute margin changed. Review a new quote.");
    if (sameSize) {
      feeQuote.getStore()?.workSizes?.set(key, budget.computeUnitLimit);
      feeQuote.getStore()?.checked?.add(key);
    }
  }
  return { budget, fee, preview: { tx, tables, value } };
}

export async function estimateBudget(
  rpc: FeeRpc,
  payer: Address,
  instructions: readonly Instruction[],
  configuredFloor = 0n,
  lookupTables?: AddressesByLookupTableAddress,
  workPreview = false,
  payment?: { transaction: Transaction; waitForNode: () => Promise<void> },
) {
  const transaction = simulationTransaction(payer, instructions, { computeUnitLimit: MAX_UNITS, computeUnitPrice: 0n }, lookupTables);
  const terms = feeQuote.getStore();
  const cap = terms?.maximumPriorityFee ?? MAX_PRIORITY_FEE_LAMPORTS;
  const key = (terms?.workSizes || terms?.transferSizes) && createHash("sha256").update(Buffer.from(transaction.messageBytes))
    .update(JSON.stringify([lookupTables, String(configuredFloor), String(cap)])).digest("hex");
  const sample = () => localUnitPrice(rpc, writeLocks(payer, instructions), configuredFloor);
  let sampled: bigint | undefined;
  const priceFor = async (computeUnitLimit: number) => {
    const price = sampled ?? await sample();
    const maxPrice = cap * MICRO_LAMPORTS / BigInt(computeUnitLimit);
    const budget = { computeUnitLimit, computeUnitPrice: price < maxPrice ? price : maxPrice };
    const baseFee = BASE_FEE_LAMPORTS * BigInt(Object.keys(transaction.signatures).length);
    return { budget, fee: baseFee + priorityFee(budget) };
  };
  // An approval checks the priced packet again (including CU consumption,
  // fee and transfers). The SDK may take that size only after this check,
  // and still runs its final simulation with the dispatch blockhash.
  const measured = key && terms?.transferSizes?.get(key);
  if (measured) return { ...await priceFor(measured), key, reused: true };
  const size = key && terms?.workSizes?.get(key);
  if (key && workPreview) terms?.checked?.delete(key);
  if (key && size && (workPreview || terms?.checked?.has(key))) {
    return { ...await priceFor(size), key, reused: true };
  }
  const sizePayment = async () => {
    if (!payment) return probe(rpc, transaction);
    // The moderator and this node can be a couple of slots apart. Try its
    // exact packet twice. Replacement affects simulation only, never signing.
    const exact = () => probe(rpc, payment.transaction, false);
    const first = await exact();
    if (first.value.err !== "BlockhashNotFound") return first;
    await payment.waitForNode();
    const second = await exact();
    return second.value.err === "BlockhashNotFound" ? probe(rpc, payment.transaction) : second;
  };
  const [sizing, price] = await Promise.all([sizePayment(), currentApproval() ? sample() : undefined]);
  sampled = price;
  const { value } = sizing;
  if (payment && (value.err !== null || value.fee !== operationFee(payment.transaction)))
    throw new WalletError("PRICE_CHANGED", "The moderator payment or network fee changed. Review a new payment.");
  // A transfer of the entire balance leaves just its priority fee in the
  // zero-price probe. Rent is checked after execution, so its CU count is complete.
  const payerRent =
    value.err &&
    typeof value.err === "object" &&
    "InsufficientFundsForRent" in value.err &&
    [0, 0n].includes(value.err.InsufficientFundsForRent?.account_index);
  const used = value.unitsConsumed;
  if (
    (value.err !== null && !payerRent) ||
    typeof used !== "bigint" ||
    used <= 0n ||
    used > BigInt(MAX_UNITS)
  )
    throw new WalletError(
      "NOT_AVAILABLE",
      "The network could not size this transaction. Review it again.",
      {
        cause: Object.assign(new Error("Compute simulation failed"), {
          logs: value.logs ?? [],
          context: { err: value.err },
        }),
      },
    );
  const { budget, fee } = await priceFor(limitFor(used));
  // At the limit with a zero price the first packet is already the final one.
  // Only the final price can distinguish an empty account from one left below rent.
  const priced = budget.computeUnitLimit === MAX_UNITS && budget.computeUnitPrice === 0n
    ? sizing
    : payerRent ? await probe(rpc, simulationTransaction(payer, instructions, budget, lookupTables)) : undefined;
  if (payerRent && priced?.value.err !== null)
    throw new WalletError("NOT_AVAILABLE", "The transaction cannot pay the quoted network fee.");
  if (key && terms?.transferSizes) {
    const sizes = terms.transferSizes;
    if (sizes.size >= 128) sizes.delete(sizes.keys().next().value!);
    sizes.set(key, budget.computeUnitLimit);
  }
  return { budget, fee, priced, key, reused: false };
}
