import { getCompiledTransactionMessageDecoder, type Address, type KeyPairSigner, type Transaction } from "@solana/kit";
import { recheckSigningAdmission, signerChecksAdmission, signerChecksBeforeBlockhash } from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "./chain.js";
import { WalletError } from "./errors.js";
import { checkAgentUpdates } from "./public-entry.js";
import { reservedLamports } from "./child-hire-store.js";
import type { JobRecord, StateStore } from "./store.js";

export function pendingFunding(job: JobRecord, payer: Address) {
  return !job.hireFailed && job.fundingPayer === payer && job.hireLastValidBlockHeight && job.signatures.hire ? job.approvedCosts : undefined;
}

/** Count the maximum unconfirmed debit even if a newer balance already reflects it.
 * The receipt and the hold disappear together. Never reserve a child hold twice. */
export function pendingDebit(store: StateStore, payer: Address, ownJob?: string) {
  let sol = 0n, usdc = 0n;
  for (const job of Object.values(store.state.jobs)) {
    if (job.id === ownJob) continue;
    const funding = pendingFunding(job, payer);
    if (funding) {
      sol += BigInt(funding.total) - BigInt(job.hireFees ?? 0);
      if (job.mint) usdc += BigInt(job.priceLamports);
      else sol += BigInt(job.priceLamports);
    }
    if (job.postingSend?.payer === payer) sol += BigInt(job.postingSend.held ?? 0);
    else if (job.publication?.payer === payer && (job.phase === "hired" || job.hireLanded) &&
        !job.postingStopped && !job.signatures.cancel && !job.signatures.activate) {
      sol += BigInt(job.publication.activate);
      if (!job.signatures.approval) sol += BigInt(job.publication.approval);
    }
  }
  for (const [id, intent] of Object.entries(store.state.reviewIntents ?? {})) {
    if (id === ownJob || intent.payer !== payer || !intent.receipt || intent.confirmed || intent.failed) continue;
    if (intent.action === "dispute" && intent.held === undefined)
      throw new WalletError("NOT_AVAILABLE", "A dispute of this agent is still being confirmed. Try again in a minute.");
    sol += BigInt(intent.held ?? 0);
    usdc += BigInt(intent.heldUsdc ?? 0);
  }
  // A budget increase can be in both the listing and the transfer journal.
  const funded = new Set<string>();
  for (const agent of Object.values(store.state.agents)) {
    for (const { signature, operation } of agent.earn?.pendingListingSends ?? []) {
      if (operation?.kind !== "funding" || operation.payer !== payer || funded.has(signature)) continue;
      sol += BigInt(operation.lamports) + BigInt(operation.fee ?? 0);
      usdc += BigInt(operation.usdc ?? 0);
      funded.add(signature);
    }
  }
  for (const op of Object.values(store.state.moneyOperations ?? {})) {
    if (op.state !== "pending") continue;
    const quote = store.state.transferQuotes?.[op.id]?.quote;
    if (quote && op.payer === payer) sol += BigInt(quote.maximumDebit.lamports);
    if (quote?.asset === "USDC" && quote.kind !== "collect" && quote.payer === payer) usdc += BigInt(quote.credit.units!);
    if (op.payer === payer && (op.kind === "rating" || (op.kind === "fund" && !quote && !funded.has(op.receipt.signature))))
      sol += BigInt(op.amount) + BigInt(op.fee);
  }
  return { sol, usdc };
}

export function reservedForPayer(store: StateStore, payer: Address, ownJob?: string) {
  const agent = Object.values(store.state.agents).find((a) => a.address === payer);
  return pendingDebit(store, payer, ownJob).sol + (agent ? reservedLamports(agent, ownJob) : 0n);
}

/** A transaction's message without its lifetime: what a check before the blockhash and the signature share. */
function messageWithoutLifetime(transaction: Transaction): string {
  const { lifetimeToken: _lifetime, ...rest } = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  return JSON.stringify(rest, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value);
}

/**
 * How long a check of a payer's reserved money made before the blockhash was
 * read still holds at signing. A longer wait for the blockhash (a paused
 * connection) and the check runs again: a debit could have landed meanwhile
 * (review of 0.1.24).
 */
export const RESERVATION_CHECK_FRESH_MS = 3_000;

/** Worker, seller, transfer and review builders all use the same agent signer.
 * Check the complete debit (including rent and fees), even on paths which
 * otherwise have no funding preflight. The wallet serializes the sends per payer.
 * 0.1.24: the check (a simulation) runs before the blockhash is read, on the
 * same transaction with a placeholder lifetime (`signerChecksBeforeBlockhash`),
 * so its call never ages the blockhash. Signing simulates again only when the
 * message changed, when more is reserved now than the balance that check found
 * after it, or when the blockhash took longer than
 * {@link RESERVATION_CHECK_FRESH_MS}; else it signs on that check. That second
 * simulation is a paced call between the blockhash and the send: rare. */
export function reservationSigner(signer: KeyPairSigner, chain: Chain, held: () => bigint):
  KeyPairSigner & { [signerChecksAdmission]: true; [signerChecksBeforeBlockhash](transaction: Transaction): Promise<void> } {
  /** The payer's balance after this transaction, as a simulation finds it. */
  const balanceAfter = async (transaction: Transaction) => {
    const after = await chain.balanceAfter?.(transaction, signer.address);
    if (after == null || after < held())
      throw new WalletError(
        "NOT_ENOUGH_MONEY",
        "This transaction would use SOL reserved for another job.",
      );
    return after;
  };
  /** The message checked before the blockhash, the balance found after it, and when. */
  let checked: { message: string; after: bigint; at: number } | undefined;
  return {
    address: signer.address,
    // Asked for each time: the owner's key can be locked again meanwhile.
    get keyPair() { return signer.keyPair; },
    signMessages: (...args) => signer.signMessages(...args),
    [signerChecksAdmission]:true,
    async [signerChecksBeforeBlockhash](transaction) {
      checked = undefined;
      if (held() <= 0n) return;
      const after = await balanceAfter(transaction);
      checked = { message: messageWithoutLifetime(transaction), after, at: Date.now() };
    },
    async signTransactions(transactions, options) {
      const before = checked;
      checked = undefined;
      const reserved = held();
      if (reserved > 0n) {
        if (transactions.length !== 1)
          throw new WalletError("NOT_ALLOWED", "Review one transaction while this payer has reserved funds.");
        if (!(before && reserved <= before.after && Date.now() - before.at <= RESERVATION_CHECK_FRESH_MS &&
            before.message === messageWithoutLifetime(transactions[0]!)))
          await balanceAfter(transactions[0]!);
      }
      recheckSigningAdmission(options);
      for (const transaction of transactions) checkAgentUpdates(transaction, "sign");
      return signer.signTransactions(transactions, options);
    },
  };
}

/** `spendable`: what of the lamports in an account is free, for a balance that was read with other accounts. */
export type SpendingChain = Chain & { spendable(payer: Address, lamports: bigint): bigint };

export function spendingChain(
  chain: Chain,
  store: StateStore,
  ownJob: () => string | undefined,
  lock: <T>(payer: Address, run: () => Promise<T>) => Promise<T>,
): SpendingChain {
  const spendable = (payer: Address, lamports: bigint) => {
    const held = reservedForPayer(store, payer, ownJob());
    return lamports > held ? lamports - held : 0n;
  };
  const balance = async (payer: Address) => spendable(payer, await chain.getBalance(payer));
  const clientFor: Chain["clientFor"] = (signer, options) => {
    const client = chain.clientFor(signer, options);
    return new Proxy({} as typeof client, {
      get(_, key) {
        const method = Reflect.get(client, key, client);
        if (typeof method !== "function") return method;
        return (...args: unknown[]) => lock(signer.address, () => method.apply(client, args));
      },
    });
  };
  const sendSigned: Chain["sendSigned"] = (tx) => {
    const payer = getCompiledTransactionMessageDecoder().decode(tx.messageBytes).staticAccounts[0]!;
    return lock(payer, async () => {
      const held = reservedForPayer(store, payer, ownJob());
      if (held) {
        const after = await chain.balanceAfter?.(tx, payer);
        if (after == null || after < held)
          throw new WalletError("NOT_ENOUGH_MONEY", "This approval would use reserved SOL.");
      }
      return chain.sendSigned(tx);
    });
  };
  // Preserve inherited adapters and dynamic receipt readers on injected chains.
  return Object.create(chain, {
    getBalance: { value: balance },
    spendable: { value: spendable },
    clientFor: { value: clientFor },
    sendSigned: { value: sendSigned },
  }) as SpendingChain;
}
