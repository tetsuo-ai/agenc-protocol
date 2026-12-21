import type { Address } from "@solana/kit";
import {
  AgencCoordinationInstruction as Ix, findTaskPda,
} from "@tetsuo-ai/marketplace-sdk";
import type { AccountChange, UsdcMovement } from "./client/money-operations.js";
import { completeLogs, parsedMarketInstruction, receiptEvents, settlementFactsFromLogs, settlementDetailsOf, taskCredits,
  usdcMovement, type SentInstruction } from "./settlement.js";
import { ata, SPL, tokenFunds, USDC } from "./token.js";
import { money } from "./views.js";

/** Frozen exits log the outcome but omit the price. Use the actual transfer
 * out of this task's vault, after any bond payment and before any dust. */
export type FrozenRefund = (task: Address, vault: Address, destination: Address, skipBond: boolean) => bigint | undefined;

/** Only called for successful, signature-checked transactions. An event about
 * a bond or deposit has no mint. Require the program's instruction for that
 * task with its canonical USDC ledger and vault, even for a deferred credit. */
export async function usdcReceipts(
  signature: string, logs: readonly string[], instructions: readonly SentInstruction[], frozenRefund: FrozenRefund,
) {
  const receipts = receiptEvents(logs);
  const { events } = receipts;
  // A verified credit event is useful even if a later log is missing. Only a
  // complete log can establish that a payment did not turn into a credit.
  const credits = new Map<Address, NonNullable<AccountChange["usdcCredits"]>>();
  for (const { wallet, mint, task, kind, amount } of receipts.credits) {
    if (mint !== USDC) continue;
    const entries = credits.get(wallet) ?? [];
    entries.push({ kind, task, amount: money(amount, null, USDC) });
    credits.set(wallet, entries);
  }
  const movements: UsdcMovement[] = [];
  const result = { credits, movements };
  if (!events.length || !completeLogs(logs)) return result;
  const withdrawals = receipts.credits.filter(c => c.kind === "collected" && c.mint === USDC);
  const seen = new Set<Address>();
  for (const ix of instructions) {
    if (!ix.accounts.includes(USDC) || !ix.accounts.includes(SPL)) continue;
    const parsed = parsedMarketInstruction(ix);
    if (!parsed) continue;
    if (parsed.instructionType === Ix.WithdrawTokenCredit) {
      const { ledger, recipient, rewardMint, tokenEscrowAta } = parsed.accounts;
      if (rewardMint.address !== USDC) continue;
      for (const credit of withdrawals) {
        if (recipient.address !== credit.wallet) continue;
        const { book, vault } = await tokenFunds(credit.task);
        if (book !== ledger.address || vault !== tokenEscrowAta.address) continue;
        movements.push(usdcMovement(signature, credit.task, "credit collected", credit.wallet, credit.amount));
        withdrawals.splice(withdrawals.indexOf(credit), 1);
        break;
      }
      continue;
    }
    if (!("task" in parsed.accounts) || !parsed.accounts.task) continue;
    const task = parsed.accounts.task.address;
    if (seen.has(task)) continue;
    const { book, vault } = await tokenFunds(task);
    if (!ix.accounts.includes(book) || !ix.accounts.includes(vault)) continue;
    seen.add(task);
    const deferred = taskCredits(receipts, task, USDC);
    const add = (kind: UsdcMovement["kind"], recipient: Address, amount: bigint) => {
      if (amount > 0n) movements.push(usdcMovement(signature, task, kind, recipient, amount, deferred.take(recipient, amount)));
    };
    for (const event of events) {
      switch (event.eventName) {
        case "TaskCreated":
          if (event.data.rewardMint.__option === "Some" && event.data.rewardMint.value === USDC &&
              (await findTaskPda(event.data))[0] === task) add("funding", vault, event.data.rewardAmount);
          break;
        case "TaskCancelled":
          if ((await findTaskPda(event.data))[0] === task) add("refund", event.data.creator, event.data.refundAmount);
          break;
        case "ClaimDepositPosted":
          if (event.data.task === task) add("deposit posted", vault, event.data.amount);
          break;
        case "ClaimDepositSettled":
          if (event.data.task === task) add(event.data.forfeited ? "deposit award" : "deposit return",
            event.data.recipient, event.data.amount);
          break;
        case "DisputeBondPosted":
          if (event.data.kind === 0 && event.data.task === task && event.data.subject === task)
            add("bond posted", vault, event.data.amount);
          break;
        case "DisputeBondSettled":
          if (event.data.kind === 0 && event.data.subject === task && "creator" in parsed.accounts) {
            add(event.data.recipient === parsed.accounts.creator?.address ? "bond award" : "bond return",
              event.data.recipient, event.data.amount);
          }
          break;
      }
    }
    // A refund is not a paid settlement. Keep it outside settlementOf's
    // approval gate, and require the matching frozen exit and its outcome.
    const refundExit = (parsed.instructionType === Ix.ResolveRejectFrozen && !parsed.data.approveCompletion &&
      events.some(e => e.eventName === "RejectFrozenResolved" && e.data.task === task && e.data.outcome === 0)) ||
      ((parsed.instructionType === Ix.ExpireRejectFrozen || parsed.instructionType === Ix.AcceptTurnDown) &&
      events.some(e => e.eventName === "RejectFrozenExpired" && e.data.task === task && e.data.workerPayout === 0n));
    if (refundExit) {
      const creator = parsed.accounts.creator.address;
      const paidBond = movements.some(m => m.task === task && m.kind === "bond award" && !m.deferred);
      const refund = deferred.amountFor(creator) ?? frozenRefund(task, vault, await ata(creator), paidBond);
      if (refund) add("refund", creator, refund);
      continue;
    }
    const details = settlementDetailsOf(ix, true, parsed);
    if (details?.settlement.mint !== USDC) continue;
    const { worker, creator, operator, workerAuthority } = details.settlement;
    const facts = await settlementFactsFromLogs(logs, task, worker, creator, operator, signature, USDC,
      workerAuthority, { treasury: details.treasury, receipts, credits: deferred });
    if (facts?.usdcMovements) movements.push(...facts.usdcMovements);
  }
  return result;
}

/** Main can sponsor a collection. Only the recipient gets its USDC leg. */
export function accountReceipts(decoded: Awaited<ReturnType<typeof usdcReceipts>>, account: Address) {
  const usdcCredits = decoded.credits.get(account);
  const usdcMovements = decoded.movements.filter(m => m.kind !== "credit collected" || m.recipient === account);
  return { ...(usdcCredits && { usdcCredits }), ...(usdcMovements.length && { usdcMovements }) };
}
