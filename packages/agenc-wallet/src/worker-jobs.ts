import { address } from "@solana/kit";
import { roomBlocker, chosenReleaseWindow, type HeldWork, type OpenWork } from "@tetsuo-ai/agenc-worker";
import type { WorkerJobView, WorkAction } from "./client/types.js";
import { WalletError } from "./errors.js";
import { BASE_FEE_LAMPORTS } from "./network-fee.js";
import { money } from "./views.js";
import { USDC_MINT } from "./client/format.js";

/** Pre-upgrade journals and chosen-work records have no rewardMint. */
export function workerMint(row: unknown): string | undefined {
  if (!row || typeof row !== "object") return undefined;
  const { rewardValue, reward, rewardMint } = row as {
    rewardValue?: { mint:string; decimals:number }; reward?: unknown; rewardMint?: string | null;
  };
  const value = rewardValue ?? (reward && typeof reward === "object" && "mint" in reward ? reward : undefined);
  const mint = value?.mint ?? rewardMint;
  if (!mint || mint === "SOL") return undefined;
  if (mint !== USDC_MINT || (value && (!("decimals" in value) || value.decimals !== 6)))
    throw new WalletError("NOT_AVAILABLE","This job uses an unsupported currency.");
  return mint;
}

export function workAddress(task: string) {
  try { return address(task); }
  catch { throw new WalletError("BAD_REQUEST", "Select a job from the list."); }
}

function releaseWindowView(job: HeldWork) {
  const window = job.releaseWindow;
  if (!window || job.releaseBy === null) return null;
  const late = window.lateRecipient === job.worker ? "worker" : "buyer";
  let notice: string;
  if (job.deposit === "0") notice = "This claim holds no deposit to pay out.";
  else if (window.phase === "early") {
    const end = new Date(job.releaseBy * 1000).toISOString();
    notice = `If the release lands at or before ${end}, the worker (${job.worker}) gets the deposit. After that, this release fails. A fresh late release pays the ${late} (${window.lateRecipient}).`;
  } else notice = `The return window has ended. The ${late} (${window.lateRecipient}) gets the deposit.`;
  if (job.releaseDeferred && job.deposit !== "0")
    notice = "The deposit will stay in escrow as a credit until the recipient can collect it.";
  notice += " A release after the window counts as an expired claim.";
  return { ...window, notice };
}

/** Read the chain clock again after quoting and immediately before broadcast. */
export function releaseQuoteLifetime(job: WorkerJobView, now: number) {
  // A claim on a job that has ended is closed before its own end too. Its deposit can go another way from that second on.
  if (job.cleanup && job.expiresAt !== null && Number.isSafeInteger(now)) return now > job.expiresAt ? Infinity : (job.expiresAt - now + 1) * 1000;
  if (!job.releaseWindow || job.releaseBy === null) throw new WalletError("NOT_ALLOWED", "This claim cannot be released.");
  const current = chosenReleaseWindow(job.releaseBy, now);
  if (current.phase !== job.releaseWindow.phase) throw new WalletError("NOT_ALLOWED", "The return window changed. Review a new release quote.");
  return current.phase === "early" ? (current.resumeAt - now) * 1000 : Infinity;
}

export function workerJob(job: OpenWork | HeldWork, rate: number, defaultFee: bigint, action?: WorkAction): WorkerJobView {
  const mint = workerMint(job);
  const open = "specHash" in job;
  const simulation = open ? job.simulation : action === "submit" ? job.submit : job.release ?? job.submit;
  const fee = simulation ? BigInt(simulation.fee) : defaultFee;
  const releaseWindow = open ? null : releaseWindowView(job);
  const reservation = BigInt(job.ledgerReservation ?? 0);
  const ledgerDelta = BigInt(simulation?.changes.find(row => row.address === job.ledgerAddress)?.delta ?? 0);
  const returned = ledgerDelta < 0n && -ledgerDelta >= reservation ? reservation : 0n;
  return {
    ...(!open && job.ownerDecision && { ownerDecision: true }),
    ...(!open && job.cleanup && { cleanup: true, cleanupRecipient: job.cleanupRecipient }),
    task: job.task, title: job.title, ...(job.listing !== undefined && { listing: job.listing }), reward: money(job.reward, rate, mint), payout: money(job.payout, rate, mint),
    deposit: money(job.deposit, rate, mint), deadline: job.deadline, reviewSeconds: job.reviewSeconds,
    ...(open && { offlineBlocker: typeof job.request === "string" && Array.isArray(job.criteria) &&
        job.criteria.every(line => typeof line === "string")
      ? roomBlocker({request:job.request,acceptance:job.criteria}, job.room)
      : "The room could not verify this job’s requirements." }),
    request: open ? job.request : "", criteria: open ? job.criteria : [], brief: open ? job.brief : "",
    buyer: job.buyer, treasury: job.treasury, worker: job.worker, selectionDeadline: job.selectionDeadline, direct: job.direct,
    rent: money(open ? job.rent : 0n, rate), recordRent: money(open ? job.recordRent : 0n, rate),
    futureRent: money(open ? job.futureRent : 0n, rate),
    ...(mint && (open ? { ledgerGrowth: money(job.ledgerGrowth ?? 0n, rate) } : {
      ledgerRentReturned: money(returned, rate),
      ledgerRentDeferred: money(BigInt(job.creditRent ?? 0) + (simulation ? reservation - returned : 0n), rate),
      depositDeferred: !!(action === "submit" ? job.submitDeferred : job.releaseDeferred),
    })),
    feeReserve: money(open && BigInt(job.feeReserve) > fee ? job.feeReserve : fee, rate),
    modelBudgetCents: open ? job.modelBudgetCents : null, networkFee: money(fee, rate),
    contest: job.contest, ...(job.race && { race: true }), depositReturns: !open && releaseWindow && job.deposit !== "0" ? job.depositReturns : null,
    releaseWindow,
    releaseBy: open ? null : job.releaseBy, expiresAt: open ? null : job.expiresAt,
    resultHash: open ? null : job.resultHash, resultBytes: open ? null : job.resultBytes,
    preview: open ? null : job.preview, canSubmit: !open && job.canSubmit, canRelease: !open && job.canRelease,
    ...(!open && { correctionEndsAt: job.correctionEndsAt }),
  };
}

/** Itemize transfers and check that they explain every simulated account delta. */
export function quoteTransfers(job: OpenWork | HeldWork, action: WorkAction, rate: number, ledgerAddress?: string) {
  const mint = workerMint(job);
  const sim = "simulation" in job ? job.simulation : action === "submit" ? job.submit : job.release;
  if (!sim) throw new WalletError("NOT_AVAILABLE", "The network could not verify the transaction.");
  const flows: { label: string; from: string; to: string; amount: ReturnType<typeof money> }[] = [];
  const changes = new Map<string, bigint>(sim.changes.map(row => [row.address, BigInt(row.delta)]));
  const change = (addr: string) => changes.get(addr) ?? 0n;
  const transfer = (label: string, from: string, to: string, amount: bigint) => {
    if (amount <= 0n) return;
    const row = { label, from, to, amount: money(amount, rate) };
    flows.push(row);
    changes.set(from, change(from) + amount);
    changes.set(to, change(to) - amount);
  };
  const fee = BigInt(sim.fee);
  const base = mint && sim.baseFee !== undefined ? BigInt(sim.baseFee) : BASE_FEE_LAMPORTS;
  if (mint && (base <= 0n || base > fee)) throw new WalletError("NOT_AVAILABLE", "The network fee could not be verified.");
  const priority = fee > base ? fee - base : 0n;
  transfer("Network fee", job.worker, "Network", fee - priority);
  transfer("Priority fee", job.worker, "Network", priority);
  if (action === "claim") {
    if (mint && ledgerAddress) transfer("Token ledger rent", job.worker, ledgerAddress, change(ledgerAddress));
    if (mint) flows.push({label:"Claim deposit",from:job.worker,to:job.escrowAccount,amount:money(job.deposit,null,mint)});
    else transfer("Claim deposit", job.worker, job.claimAccount, BigInt(job.deposit));
    transfer("Claim rent", job.worker, job.claimAccount, change(job.claimAccount));
  } else {
    if (mint && ledgerAddress) {
      const refund = -change(ledgerAddress);
      const reservation = job.ledgerReservation === undefined ? refund : BigInt(job.ledgerReservation);
      if (refund > 0n) transfer("Token ledger rent returned", ledgerAddress, job.worker, reservation);
      if (job.direct && action === "submit") {
        transfer("Ledger balance returned", ledgerAddress, job.buyer, -change(ledgerAddress));
        if (job.vaultAddress) transfer("Vault rent returned", job.vaultAddress, job.buyer, -change(job.vaultAddress));
      }
    }
    const recipient = action === "release" && "depositReturns" in job
      ? job.cleanupRecipient ?? (job.depositReturns ? job.worker : job.buyer) : job.worker;
    if (!mint && action === "release" && "cleanup" in job && job.cleanup)
      transfer("Cleanup reward", job.escrowAccount, job.worker, -change(job.escrowAccount));
    const leaving = -change(job.claimAccount);
    const deposit = leaving < BigInt(job.deposit) ? leaving : BigInt(job.deposit);
    if (mint) {
      const deferred = "release" in job && (action === "release" ? job.releaseDeferred : job.submitDeferred);
      if (BigInt(job.deposit) > 0n) flows.push({
        label: deferred ? "Claim deposit deferred" : "Claim deposit returned or paid",
        from:job.escrowAccount,to:recipient,amount:money(job.deposit,null,mint),
      });
    } else transfer("Claim deposit returned or paid", job.claimAccount, recipient, deposit);
    transfer("Claim rent and remaining balance returned", job.claimAccount, job.worker, -change(job.claimAccount));
  }
  transfer("Worker record rent", job.worker, job.recordAccount, change(job.recordAccount));
  transfer("Submission rent", job.worker, job.submissionAccount, change(job.submissionAccount));
  transfer("Submission rent returned", job.submissionAccount, job.worker, -change(job.submissionAccount));
  if (job.direct && action === "submit") {
    if (mint) flows.push({label:"submitDeferred" in job && job.submitDeferred ? "Worker payout deferred" : "Worker payout",from:job.escrowAccount,to:job.worker,amount:money(job.payout,null,mint)});
    for (const [recipient, amount] of changes) {
      if (amount > 0n) transfer(recipient === job.worker ? "Worker payout" : "Escrow payment", job.escrowAccount, recipient, amount);
    }
  }
  if ([...changes].some(([account, amount]) => account !== "Network" && amount !== 0n))
    throw new WalletError("NOT_AVAILABLE", "Market could not account for every payment of this step.");
  const charge = flows.filter(row => !row.amount.mint && row.from === job.worker).reduce((sum, row) => sum + BigInt(row.amount.lamports), 0n);
  return { flows, balances: sim.changes.map(row => ({ account: row.address, net: money(row.delta, rate) })), charge: money(charge, rate) };
}


/**
 * What a yes to a work quote holds the wallet to: the job as the chain and the
 * spec say it, never a figure that only follows the dollar price. A take's
 * model allowance is the reward in cents at the current price, so it moves
 * with every price read; the reward itself stays in the terms (0.1.21: one
 * price read between the quote and the yes refused every yes). Neither does it
 * hold it to the balances of the job's accounts, where anybody can send money:
 * `transfersAsShown` weighs what they change. A ledger's version follows its
 * balance and every other worker too. This worker's part of it is in the terms.
 */
export function workAuthorizationTerms(job: OpenWork | HeldWork, action: WorkAction): string {
  if ("specHash" in job) {
    const { modelBudgetCents, ledgerVersion, simulation, rent, recordRent, futureRent, ledgerGrowth, ...takeTerms } = job;
    return JSON.stringify(takeTerms);
  }
  const { ledgerVersion, release, submit, releaseState, ...held } = job;
  const terms = { ...held, releaseState: releaseState && { ...releaseState, claimLamports: undefined } };
  if (action === "release") {
    // Whether a separate delivery is possible has no bearing on a refund, and
    // neither has what the room did meanwhile: a result that landed, the
    // worker handing the decision to the owner after its last try, or the
    // time a correction would have had (practice 12-01: the room's third try
    // landed between the card and the yes, and the yes was refused).
    const { submitDeferred, canSubmit, resultHash, resultBytes, preview, ownerDecision, correctionEndsAt, ...releaseTerms } = terms;
    return JSON.stringify(releaseTerms);
  }
  // Whether the buyer could receive a deposit that is given up has no bearing on a delivery.
  const { releaseDeferred, ...submitTerms } = terms;
  return JSON.stringify(submitTerms);
}

type Transfers = readonly { label: string; from: string; to: string; amount: { lamports: string; mint?: string | null } }[];
const NEW_RENT = new Set(["Token ledger rent", "Claim rent", "Worker record rent", "Submission rent"]);
const RETURNED = new Set(["Token ledger rent returned", "Ledger balance returned", "Vault rent returned", "Claim rent and remaining balance returned",
  "Submission rent returned", "Escrow payment"]);

/**
 * Whether a step still moves what its quote showed: what, from whom, to whom, the currency and how many base units. What came
 * to the job's accounts since then lowers the rent of a new one or goes back with the rest, so the rent that was shown is the
 * most that is paid, and what was shown to come back is the least. The dollar figures follow the price, which is read again
 * for the yes, so they are left out.
 */
export function transfersAsShown(now: Transfers, shown: Transfers): boolean {
  const rows = (flows: Transfers) => {
    const sums = new Map<string, { label: string; sum: bigint }>();
    for (const { label, from, to, amount } of flows) {
      const key = JSON.stringify([label, from, to, amount.mint ?? null]);
      sums.set(key, { label, sum: (sums.get(key)?.sum ?? 0n) + BigInt(amount.lamports) });
    }
    return sums;
  };
  const next = rows(now), before = rows(shown);
  return [...new Map([...before, ...next])].every(([key, { label }]) => {
    const is = next.get(key)?.sum ?? 0n, was = before.get(key)?.sum ?? 0n;
    return NEW_RENT.has(label) ? is <= was : RETURNED.has(label) ? is >= was : is === was;
  });
}
