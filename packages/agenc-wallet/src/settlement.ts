// Who was paid for a finished job, read from the transaction that paid them.
//
// Once a paid job is tidied, its claim, its delivery and its link to the
// service it was hired from are closed on the chain, and the marketplace's
// list of finished jobs, which reads only what is still open on the chain,
// loses it too. Since revision 9 the job's own record is compacted as well:
// a small marker keeps only that it was finished. The transaction that paid
// the agent says it for good: it names the job and the agent, the program
// checked both before it paid, and the events the program logged in it say
// how much the job paid and what fee the marketplace took.
import { AccountRole, getBase58Encoder, type Address, type Signature } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  AgencCoordinationInstruction,
  findTaskPda, findAgentPda,
  parseAgencCoordinationEvents,
  parseAgencCoordinationInstruction,
} from "@tetsuo-ai/marketplace-sdk";
import { USDC_MINT } from "./client/format.js";
import type { UsdcMovement } from "./client/money-operations.js";
import { WalletError } from "./errors.js";
import { newestRows, readTransaction } from "./read-transactions.js";

/** One instruction of a transaction, as far as this file needs it. */
export interface SentInstruction {
  programAddress: Address;
  accounts: readonly Address[];
  data: Uint8Array;
}

/** A job and the agent its settlement paid. */
export interface Settlement {
  mint?: Address;
  workerAuthority?: Address;
  task: Address;
  creator: Address;
  worker: Address;
  operator?: Address;
}

export function parsedMarketInstruction(instruction: SentInstruction) {
  if (instruction.programAddress !== AGENC_COORDINATION_PROGRAM_ADDRESS) return null;
  try {
    return parseAgencCoordinationInstruction({
      programAddress: instruction.programAddress,
      accounts: instruction.accounts.map((address) => ({ address, role: AccountRole.READONLY })),
      data: instruction.data,
    });
  } catch {
    return null;
  }
}

/**
 * The job `instruction` settles and the agent it pays, or null when it
 * settles nothing. A job is settled by its buyer's approval, by the approval
 * that comes when the buyer's time to review runs out, or by the agent itself
 * on a job that needs no review. Only readers that also verify the program's
 * payment or completion event can opt into frozen exits. An expiry can refund.
 */
export function settlementOf(instruction: SentInstruction, includeFrozen = false): Settlement | null {
  return settlementDetailsOf(instruction, includeFrozen)?.settlement ?? null;
}

/** The treasury belongs to the receipt, not the identity of the worker. */
export function settlementDetailsOf(instruction: SentInstruction, includeFrozen = false, parsed = parsedMarketInstruction(instruction), includeShares = false) {
  if (!parsed) return null;
  switch (parsed.instructionType) {
    case AgencCoordinationInstruction.DistributeGhostShare:
      if (!includeShares) return null;
      break;
    case AgencCoordinationInstruction.AcceptTaskResult:
    case AgencCoordinationInstruction.AutoAcceptTaskResult:
    case AgencCoordinationInstruction.CompleteTask:
      break;
    case AgencCoordinationInstruction.ResolveRejectFrozen:
      if (!includeFrozen || !parsed.data.approveCompletion) return null;
      break;
    case AgencCoordinationInstruction.ExpireRejectFrozen:
      if (!includeFrozen) return null;
      break;
    default:
      return null;
  }
  const { task, creator, worker, operator } = parsed.accounts;
  const mint = "rewardMint" in parsed.accounts ? parsed.accounts.rewardMint?.address
    : instruction.accounts.length >= 27 ? instruction.accounts[22] : undefined;
  const authority = "workerAuthority" in parsed.accounts ? parsed.accounts.workerAuthority : parsed.accounts.authority;
  const settlement: Settlement = {
    task: task.address, creator: creator.address, worker: worker.address,
    ...(mint && mint !== AGENC_COORDINATION_PROGRAM_ADDRESS && { mint, workerAuthority: authority.address }),
    ...(operator && { operator: operator.address }),
  };
  return { settlement, treasury: parsed.accounts.treasury.address };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** An instruction as JSON-RPC sends one it cannot read itself: addresses and base58 bytes. */
export function sentInstruction(value: unknown): SentInstruction | null {
  const entry = record(value);
  if (entry === null || typeof entry.programId !== "string" || typeof entry.data !== "string") return null;
  const accounts = entry.accounts;
  if (!Array.isArray(accounts) || !accounts.every((account) => typeof account === "string")) return null;
  let data: Uint8Array;
  try {
    data = Uint8Array.from(getBase58Encoder().encode(entry.data));
  } catch {
    return null;
  }
  return { programAddress: entry.programId as Address, accounts: accounts as Address[], data };
}

/**
 * The agent a transaction paid for `task`, from a JSON-RPC `getTransaction`
 * answer in "jsonParsed" form; null when the transaction failed, is not the
 * one asked for, or does not settle that job. Instructions another program
 * called count as well: the program checked them the same way.
 */
export function settlementIn(value: unknown, task: Address, signature: string, includeFrozen: boolean): Settlement | null {
  return settlementDetailsIn(value, task, signature, includeFrozen)?.settlement ?? null;
}

function successfulInstructions(value: unknown, signature: string) {
  const answer = record(value);
  const meta = record(answer?.meta);
  if (meta === null || meta.err !== null) return null;
  const transaction = record(answer?.transaction);
  const signatures = transaction?.signatures;
  if (!Array.isArray(signatures) || signatures[0] !== signature) return null;
  const message = record(transaction?.message);
  const outer = Array.isArray(message?.instructions) ? message.instructions : [];
  const inner = Array.isArray(meta.innerInstructions)
    ? meta.innerInstructions.flatMap((group) => {
        const list = record(group)?.instructions;
        return Array.isArray(list) ? list : [];
      })
    : [];
  return [...outer, ...inner];
}

function settlementDetailsIn(value: unknown, task: Address, signature: string, includeFrozen: boolean, worker?: Address) {
  for (const raw of successfulInstructions(value, signature) ?? []) {
    const instruction = sentInstruction(raw);
    if (instruction === null) continue;
    const settled = settlementDetailsOf(instruction, includeFrozen, undefined, !!worker);
    if (settled?.settlement.task === task && (!worker || settled.settlement.worker === worker)) return settled;
  }
  return null;
}

export function settlementWorkerIn(value: unknown, task: Address, signature: string, includeFrozen = false): Address | null {
  return settlementIn(value, task, signature, includeFrozen)?.worker ?? null;
}

/** What the transactions of a finished job say about it. */
export interface SettlementFacts {
  mint?: Address;
  sellerUnits?: bigint;
  sellerCredited?: bigint;
  usdcMovements?: UsdcMovement[];
  /** A settlement can record a reward before its recipient can collect it. */
  deferredWallets?: Address[];
  reputation?: { before: number; after: number; signature?: string };
  /** The agent it paid. */
  worker: Address;
  /** What the job paid in all: the agent's share, the fee and any operator or referrer share. */
  priceLamports: bigint;
  /** The marketplace's fee taken out of it. */
  feeLamports: bigint;
  /** An operator account named by the settlement, with no paid or forfeited fee event in its complete logs. */
  unpaidOperator?: { address: Address; sellerNet: bigint };
  operatorPayment?: { address: Address; paid: bigint; credited?: bigint; forfeited: bigint; sellerNet: bigint; sellerCredited?: bigint };
  /**
   * The service it was hired from, as the program's own hire event names it
   * (for the same job, buyer and agent), or null when no such event was read.
   */
  listing: Address | null;
}

function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * The agent a transaction paid for `task` and what the job paid, from a
 * JSON-RPC `getTransaction` answer in "jsonParsed" form; null unless the
 * transaction settles that job and its log holds the program's own record
 * of the payment. An event counts only when the marketplace program itself
 * logged it (any program can print look-alike bytes), and only when its job
 * id and `creator` give the address of `task`.
 */
export async function settlementFactsIn(
  value: unknown,
  task: Address,
  signature: string,
  creator: Address,
  includeFrozen = false,
  worker?: Address,
): Promise<SettlementFacts | null> {
  const details = settlementDetailsIn(value, task, signature, includeFrozen, worker);
  if (!details || (worker && details.settlement.creator !== creator)) return null;
  const { settlement, treasury } = details;
  const logs = record(record(value)?.meta)?.logMessages;
  if (!Array.isArray(logs) || !logs.every((line) => typeof line === "string")) return null;
  return settlementFactsFromLogs(logs as string[], task, settlement.worker, creator, settlement.operator, signature,
    settlement.mint, settlement.workerAuthority, { treasury });
}

export function usdcMovement(signature: string, task: Address, kind: UsdcMovement["kind"], recipient: Address,
  value: bigint, deferred = false): UsdcMovement {
  const units = value.toString();
  return { signature, task, kind, recipient, deferred, amount: { mint: USDC_MINT, decimals: 6, units, lamports: units, usdCents: null } };
}

export function completeLogs(logs: readonly string[]) {
  return !logs.includes("Log truncated") && /^Program [1-9A-HJ-NP-Za-km-z]+ success$/u.test(logs.at(-1) ?? "");
}

/** Attribute each credit to its task, mint and wallet once. Several legs can
 * pay the same wallet, even for the same amount. Match each event at most once. */
export function receiptEvents(logs: readonly string[]) {
  const events = parseAgencCoordinationEvents(logs);
  const credits = events.flatMap(e => (e.eventName === "TokenCreditDeferred" || e.eventName === "TokenCreditWithdrawn") && e.data.amount
    ? [{ ...e.data, kind: e.eventName === "TokenCreditDeferred" ? "credited" as const : "collected" as const }] : []);
  return { events, credits };
}

export function taskCredits(receipts: ReturnType<typeof receiptEvents>, task: Address, mint?: Address) {
  const remaining = receipts.credits.filter(c => c.kind === "credited" && c.mint === mint && c.task === task);
  const wallets = remaining.map(c => c.wallet);
  return {
    wallets,
    take(wallet: Address, amount: bigint) {
      const index = remaining.findIndex(c => c.wallet === wallet && c.amount === amount);
      if (index < 0) return false;
      remaining.splice(index, 1);
      return true;
    },
    amountFor: (wallet: Address) => remaining.find(c => c.wallet === wallet)?.amount,
  };
}

/**
 * What a settlement of `task` that paid `worker` logged: the job's whole
 * price and the fee, from the events the marketplace program itself logged
 * (see {@link settlementFactsIn}). Null when the log holds no such record.
 */
export async function settlementFactsFromLogs(
  logs: readonly string[],
  task: Address,
  worker: Address,
  creator: Address,
  operator?: Address,
  signature?: string,
  mint?: Address,
  workerAuthority?: Address,
  context?: {
    treasury: Address;
    receipts?: ReturnType<typeof receiptEvents>;
    credits?: ReturnType<typeof taskCredits>;
  },
): Promise<SettlementFacts | null> {
  // The program logs the split before it attempts the transfers. Later events can turn any leg into a credit.
  if (mint && !completeLogs(logs)) return null;
  const receipts = context?.receipts ?? receiptEvents(logs);
  const credits = context?.credits ?? taskCredits(receipts, task, mint);
  const { events } = receipts;
  for (const event of events) {
    if (event.eventName !== "RewardDistributed" || event.data.recipient !== worker) continue;
    const [paid] = await findTaskPda({ creator, taskId: event.data.taskId });
    if (paid !== task) continue;
    let shares = 0n;
    const deferredWallets = credits.wallets;
    const movements: UsdcMovement[] = [];
    const leg = (kind: UsdcMovement["kind"], recipient: Address, amount: bigint) => {
      const deferred = credits.take(recipient, amount);
      if (mint === USDC_MINT && signature && amount > 0n)
        movements.push(usdcMovement(signature, task, kind, recipient, amount, deferred));
      return deferred;
    };
    const sellerCredited = workerAuthority && leg("reward", workerAuthority, event.data.amount);
    if (context) leg("marketplace fee", context.treasury, event.data.protocolFee);
    let operatorPayment: SettlementFacts["operatorPayment"];
    for (const other of events) {
      if (other.eventName === "OperatorFeePaid" && sameBytes(other.data.taskId, event.data.taskId)) {
        const { operator: address, amount } = other.data;
        const credit = leg("operator fee", address, amount);
        operatorPayment = { address, paid: credit ? 0n : amount, ...(credit && { credited: amount }), forfeited: 0n, sellerNet: event.data.amount };
      }
      if (other.eventName === "ReferrerFeePaid" && sameBytes(other.data.taskId, event.data.taskId))
        leg("referrer fee", other.data.referrer, other.data.amount);
      if (!mint && other.eventName === "MarketplaceFeeForfeited" && other.data.role === 0 && sameBytes(other.data.taskId, event.data.taskId))
        operatorPayment = { address: other.data.payee, paid: 0n, forfeited: other.data.amount, sellerNet: event.data.amount };
      if (
        (other.eventName === "OperatorFeePaid" || other.eventName === "ReferrerFeePaid") &&
        sameBytes(other.data.taskId, event.data.taskId)
      ) {
        shares += other.data.amount;
      }
    }
    const priceLamports = event.data.amount + event.data.protocolFee + shares;
    if (operatorPayment && sellerCredited) operatorPayment.sellerCredited = event.data.amount;
    // At one basis point or more, only a price below 10,000 can round to zero.
    // A shortened log could omit a later fee event. It cannot prove a zero leg.
    const unpaid = !operatorPayment && operator && priceLamports < 10_000n && completeLogs(logs);
    const updates = events.filter(e => e.eventName === "ReputationChanged" && e.data.reason === 0);
    let reputation: SettlementFacts["reputation"];
    // A transaction may settle multiple tasks for the same worker. Attribute
    // a change only when both the paid task and the reputation event are unique.
    if (!logs.includes("Log truncated") && events.filter(e => e.eventName === "RewardDistributed" && e.data.recipient === worker).length === 1) {
      const matches = [];
      for (const update of updates) {
        if (update.eventName === "ReputationChanged" && (await findAgentPda({ agentId: Uint8Array.from(update.data.agentId) }))[0] === worker)
          matches.push({ before: update.data.oldReputation, after: update.data.newReputation });
      }
      if (matches.length === 1) reputation = { ...matches[0]!, ...(signature && { signature }) };
    }
    return {
      worker,
      ...(mint && { mint, sellerUnits: event.data.amount }),
      ...(sellerCredited && { sellerCredited: event.data.amount }),
      ...(movements.length && { usdcMovements: movements }),
      ...(deferredWallets.length > 0 && { deferredWallets }),
      ...(reputation && { reputation }),
      ...(unpaid && { unpaidOperator: { address: operator, sellerNet: event.data.amount } }),
      ...(operatorPayment && { operatorPayment }),
      priceLamports,
      feeLamports: event.data.protocolFee,
      listing: null,
    };
  }
  return null;
}

/**
 * The service `task` was hired from, from the program's own hire event in a
 * transaction's log: only when it names this job, its buyer `creator` and
 * the agent `worker`. Null when the log holds no such event.
 */
export function hiredListingFromLogs(
  logs: readonly string[],
  task: Address,
  creator: Address,
  worker: Address,
): Address | null {
  return hiredListing(parseAgencCoordinationEvents(logs), task, creator, worker);
}

type Events = ReturnType<typeof parseAgencCoordinationEvents>;

function hiredListing(events: Events, task: Address, creator: Address, worker: Address): Address | null {
  for (const event of events) {
    if (event.eventName !== "ServiceListingHired") continue;
    const hire = event.data;
    if (hire.task === task && hire.buyer === creator && hire.providerAgent === worker) return hire.listing;
  }
  return null;
}

// A close leaves a marker at this address, so there is only one creation.
// Hires also emit TaskCreated. Check the entire log for the hire first.
async function createdHere(value: unknown, signature: string, events: Events, task: Address, creator: Address) {
  const instructions = successfulInstructions(value, signature);
  if (!instructions) return false;
  for (const event of events) {
    if ((event.eventName === "TaskCreated" || event.eventName === "DependentTaskCreated") &&
        event.data.creator === creator && (await findTaskPda(event.data))[0] === task) return true;
  }
  // The log can end before either event. The instruction proves creation,
  // but only the hire event above can name the listing.
  for (const raw of instructions) {
    const ix = sentInstruction(raw);
    const parsed = ix && parsedMarketInstruction(ix);
    switch (parsed?.instructionType) {
      case AgencCoordinationInstruction.CreateTask:
      case AgencCoordinationInstruction.CreateTaskHumanless:
      case AgencCoordinationInstruction.CreateDependentTask:
      case AgencCoordinationInstruction.HireFromListing:
      case AgencCoordinationInstruction.HireFromListingHumanless:
        if (parsed.accounts.task.address === task && parsed.accounts.creator.address === creator) return true;
    }
  }
  return false;
}

function logsOf(value: unknown): string[] | null {
  const answer = record(value);
  const meta = record(answer?.meta);
  if (meta === null || meta.err !== null) return null;
  const logs = meta.logMessages;
  return Array.isArray(logs) && logs.every((line) => typeof line === "string") ? (logs as string[]) : null;
}

/** How many of a job's transactions one look for its end reads. */
export const SETTLEMENT_HISTORY_LIMIT = 20;

/** The parts of a JSON-RPC client the history read needs. */
export interface SettlementHistoryRpc {
  getSignaturesForAddress(
    address: Address,
    config: { limit: number; commitment: "confirmed" | "finalized"; before?: Signature },
  ): { send(): Promise<readonly { signature?: unknown; err?: unknown; blockTime?: unknown }[]> };
  getTransaction(
    signature: string,
    config: { commitment: "confirmed" | "finalized"; encoding: "jsonParsed"; maxSupportedTransactionVersion: 0 },
  ): { send(): Promise<unknown> };
}

/** One look through a job's history. `before` is where it starts, and afterwards where the next one goes on. */
export interface HistoryLook {
  before?: Signature;
  /** Unix seconds by which the job had ended, or null when that is not known. Asked for only when the history is long. */
  endedBy?: () => Promise<number | null>;
  /** A transaction that was read already. */
  known?: string;
}

/** A job's history goes on where one look stopped: what it looked for is not known yet, which is not "never". */
export class HistoryGoesOn extends WalletError {
  constructor() {
    super("NETWORK", "The history of this job is long and is read in parts. Try again in a moment.", { retryable: true });
  }
}

const HISTORY_ROWS = 100;
const HISTORY_PAGES = 10;
/** A block's own time and the time a program writes are the same clock. This much is left for rounding. */
const ENDED_MARGIN_SECS = 60;

/**
 * Look for one transaction of a job, newest first: the first of which `read` makes something. Anybody can name a job's
 * address in a transaction, so what is looked for can lie deep. Rows from after the job's end are passed over unread, one
 * look reads `most` transactions at most, and `look` keeps the place for the next one. Null when this look did not find
 * it. The whole history is read when `look.before` is gone then.
 * Only a complete range that fits in one look can switch to its oldest unread row.
 */
export async function lookThrough<T>(
  rpc: SettlementHistoryRpc,
  task: Address,
  most: number,
  read: (transaction: unknown, signature: string, fromOldest: boolean) => Promise<T | null> | T | null,
  look: HistoryLook = {},
  commitment: "confirmed" | "finalized" = "confirmed",
  oldestFirst?: () => boolean,
): Promise<T | null> {
  let reads = 0;
  let ended: number | null | undefined;
  for (let page = 0; page < HISTORY_PAGES; page += 1) {
    const { before } = look;
    const list = () => rpc.getSignaturesForAddress(task, { limit: HISTORY_ROWS, commitment, ...(before && { before }) }).send();
    const { rows, keep } = before ? { rows: await list(), keep() {} } : await newestRows(rpc, task, commitment, list);
    if (ended === undefined && rows.length > most) ended = await look.endedBy?.() ?? null;
    // A verified payment can start a fresh read of just the rows before it.
    const whole = page === 0 && before === look.known && rows.length < HISTORY_ROWS && rows.length <= most;
    for (let newest = 0, oldest = rows.length - 1; newest <= oldest;) {
      const fromOldest = whole && oldestFirst?.() === true;
      const { signature, err, blockTime } = rows[fromOldest ? oldest-- : newest++]!;
      if (typeof signature !== "string") continue;
      const later = ended != null && blockTime != null && Number(blockTime) > ended + ENDED_MARGIN_SECS;
      if (err === null && !later && signature !== look.known) {
        if (reads === most) return null;
        reads += 1;
        const found = await read(await readTransaction(rpc, signature, commitment), signature, fromOldest);
        if (found !== null) {
          keep();
          delete look.before;
          return found;
        }
      }
      look.before = signature as Signature;
    }
    if (rows.length < HISTORY_ROWS) {
      delete look.before;
      return null;
    }
  }
  return null;
}

/**
 * What the transaction that paid for finishing `task` says (see
 * {@link settlementFactsIn}), from the job's own recent history on the
 * chain, newest first. `creator` is the job's buyer, as its record or its
 * marker names it. Null when none of it settles the job. Throws when the
 * history cannot be read.
 */
export async function readSettlementFacts(
  rpc: SettlementHistoryRpc,
  task: Address,
  creator: Address,
  options: { listing?: boolean; limit?: number; includeFrozen?: boolean; signature?: string; worker?: Address } = {},
  look?: HistoryLook,
): Promise<SettlementFacts | null> {
  // A signature is a shortcut, never evidence on its own. A contest may
  // have several payouts in the same history, even in one transaction.
  let facts: SettlementFacts | null = null;
  const hinted = options.signature;
  if (hinted && !look?.before) {
    const tx = await readTransaction(rpc, hinted, "confirmed").catch(() => null);
    if (tx) {
      const paid = await settlementFactsIn(tx, task, hinted, creator, options.includeFrozen, options.worker);
      look ??= {};
      look.known = hinted;
      if (paid) {
        const listing = hiredListingFromLogs(logsOf(tx) ?? [], task, creator, paid.worker);
        if (listing) return { ...paid, listing };
        if (!options.listing) return paid;
        // The payment proves the worker. Only the earlier hire names the service.
        facts = paid;
        look.before = hinted as Signature;
      }
    }
  }
  const whole = await lookThrough(rpc, task, options.limit ?? SETTLEMENT_HISTORY_LIMIT, async (transaction, signature, fromOldest) => {
    if (facts === null) {
      facts = await settlementFactsIn(transaction, task, signature, creator, options.includeFrozen, options.worker);
      // Newest first: what was read before the settlement came after it.
      return options.listing === true ? null : facts;
    }
    // The hire came before the settlement: its event names the service.
    const events = parseAgencCoordinationEvents(logsOf(transaction) ?? []);
    const listing = hiredListing(events, task, creator, facts.worker);
    if (listing !== null) return { ...facts, listing };
    if (fromOldest && await createdHere(transaction, signature, events, task, creator)) return facts;
    return null;
  }, look, "confirmed", () => facts !== null);
  return whole ?? facts;
}

/**
 * The agent that was paid for finishing `task`, from the job's own recent
 * history on the chain, newest first. Null when none of it settles the job.
 * Throws when the history cannot be read.
 */
export async function readSettlementWorker(
  rpc: SettlementHistoryRpc,
  task: Address,
  limit: number = SETTLEMENT_HISTORY_LIMIT,
  look?: HistoryLook,
): Promise<Address | null> {
  return lookThrough(rpc, task, limit, (transaction, signature) => settlementWorkerIn(transaction, task, signature), look);
}
