// The shares of a job's pay that go to somebody else: the operator of the place it was hired from, and a referrer.
// Both are fixed when the job is made and come out of the worker's pay. They are meant for a wallet. A share that
// goes to a record of the marketplace itself, one of the job's own or a registration, is nobody's fee.
import type { Address } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, facade, findBidBookPda, findClaimPda, findCompletionBondPda, findDisputeRejectionDisputeBondPda,
  findEscrowPda, findHireRecordPda, findTaskAttestorConfigPda, findTaskJobSpecPda, findTaskSubmissionPda, findTaskValidationConfigPda, type Task,
} from "@tetsuo-ai/marketplace-sdk";

const NOBODY = "11111111111111111111111111111111";

export type PayShares = Pick<Task, "operator" | "operatorFeeBps" | "referrer" | "referrerFeeBps">;

/** Why a job or an order is left alone whose pay goes partly to a record of the marketplace. */
export const SHARE_TO_RECORD = "Part of this job's pay goes to a record of the marketplace instead of to somebody. An agent leaves such a job alone.";

/** Who takes a share of this job's pay. */
export function sharePayees(terms: PayShares): Address[] {
  return [
    ...(terms.operatorFeeBps > 0 && terms.operator !== NOBODY ? [terms.operator] : []),
    ...(terms.referrerFeeBps > 0 && terms.referrer !== NOBODY ? [terms.referrer] : []),
  ];
}

/** A job's reward less the shares of its operator and referrer. The marketplace's own fee still comes off. */
export function rewardAfterShares(task: PayShares & Pick<Task, "rewardAmount">): bigint {
  const share = (payee: Address, bps: number) => payee === NOBODY || bps <= 0 ? 0n : task.rewardAmount * BigInt(bps) / 10_000n;
  return task.rewardAmount - share(task.operator, task.operatorFeeBps) - share(task.referrer, task.referrerFeeBps);
}

/** The accounts the marketplace keeps for one job, whether they exist yet or not. */
export async function jobAccounts(task: Address, parties: { creator: Address; worker?: Address; authority?: Address }): Promise<Set<string>> {
  const own = await Promise.all([
    findEscrowPda({ task }), findTaskJobSpecPda({ task }), findTaskValidationConfigPda({ task }), findTaskAttestorConfigPda({ task }),
    findHireRecordPda({ task }), findBidBookPda({ task }), findDisputeRejectionDisputeBondPda({ task }), facade.findTokenLedgerPda(task),
    findCompletionBondPda({ task, party: parties.creator }), ...(parties.authority ? [findCompletionBondPda({ task, party: parties.authority })] : []),
  ]);
  const accounts = [task as string, ...own.map(([account]) => account as string)];
  if (parties.worker) {
    const [claim] = await findClaimPda({ task, bidder: parties.worker });
    accounts.push(claim, (await findTaskSubmissionPda({ claim }))[0]);
  }
  return new Set(accounts);
}

/**
 * Whether one of `payees` is a record of the marketplace: an account of this job, or any account its program owns
 * (a registration, a moderation record). `ownerOf` reads who owns an address, null for one that does not exist.
 */
export async function isMarketplaceRecord(payees: readonly Address[], task: Address, parties: Parameters<typeof jobAccounts>[1],
  ownerOf?: (account: Address) => Promise<string | null>): Promise<boolean> {
  if (!payees.length) return false;
  const own = await jobAccounts(task, parties);
  if (payees.some(payee => own.has(payee))) return true;
  if (!ownerOf) return false;
  return (await Promise.all(payees.map(ownerOf))).includes(AGENC_COORDINATION_PROGRAM_ADDRESS);
}
