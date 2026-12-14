import { type Address } from "@solana/kit";
import {
  findClaimPda, findEscrowPda, findTaskSubmissionPda,
  getTaskClaimSize, getTaskSubmissionSize,
} from "../generated/index.js";
import {
  rentShortfall, tokenLedgerGrowth, TOKEN_LEDGER_BASE_SIZE,
} from "../rewardCurrency.js";
import { findTokenLedgerPda, readTaskTokenTerms, rewardAta, rewardAccountBalance } from "./reward-token.js";
import { missingRecordCost, type ProgramAccountSnapshot, type ReadAccountSnapshot } from "./turn-downs.js";

type Minimum = (size: number) => Promise<bigint>;
const system = "11111111111111111111111111111111";

/** Empty System accounts still need allocation, even with full funding. */
export function initializationFunding(account: ProgramAccountSnapshot | null): bigint {
  if (account === null) return 0n;
  if (account.executable || account.owner !== system || account.data.length ||
      typeof account.lamports !== "bigint" || account.lamports < 0n)
    throw new Error("Invalid account for initialization");
  return account.lamports;
}

export async function initializationRent(
  account: ProgramAccountSnapshot | null, size: number, minimum: Minimum,
) {
  return rentShortfall(await minimum(size), initializationFunding(account));
}

export async function rewardAtaRent(
  read: ReadAccountSnapshot, minimum: Minimum, owner: Address, mint: Address,
) {
  const account = await read(await rewardAta(owner, mint));
  if (account === null || account.owner === system)
    return initializationRent(account, 165, minimum);
  rewardAccountBalance(account, owner, mint);
  return 0n;
}

/** Additional SOL for a token create or hire. Principal is already in the buyer ATA. */
export async function tokenCustodyRent(
  read: ReadAccountSnapshot, minimum: Minimum, task: Address, mint: Address,
) {
  const [[ledger], [escrow]] = await Promise.all([findTokenLedgerPda(task), findEscrowPda({ task })]);
  const [book, vault] = await Promise.all([
    read(ledger).then(account => initializationRent(account, TOKEN_LEDGER_BASE_SIZE, minimum)),
    rewardAtaRent(read, minimum, escrow, mint),
  ]);
  return { ledger: book, vault };
}

export async function workerRecordRent(
  read: ReadAccountSnapshot, minimum: Minimum, worker: Address,
) {
  const cost = await missingRecordCost(read, minimum, { workerAgent: worker, verifyRecords: true });
  return cost.lamports;
}

/** Quote only rent. The caller budgets fees separately and pays the deposit in tokens. */
export async function tokenClaimRent(
  read: ReadAccountSnapshot, minimum: Minimum,
  terms: Awaited<ReturnType<typeof readTaskTokenTerms>>,
  task: Address, worker: Address, reviewed: boolean,
) {
  if (terms.sealed || terms.ledger !== (await findTokenLedgerPda(task))[0])
    throw new Error("Invalid ledger for a new claim");
  const [claim] = await findClaimPda({ task, bidder: worker });
  const [submission] = await findTaskSubmissionPda({ claim });
  const [claimRent, submissionRent, recordRent, ledgerGrowth] = await Promise.all([
    read(claim).then(row => initializationRent(row, getTaskClaimSize(), minimum)),
    reviewed ? read(submission).then(row => initializationRent(row, getTaskSubmissionSize(), minimum)) : 0n,
    workerRecordRent(read, minimum, worker),
    tokenLedgerGrowth(terms, minimum),
  ]);
  return { claimRent, submissionRent, recordRent, ledgerGrowth };
}
