import { getCompiledTransactionMessageDecoder, type Address, type KeyPairSigner, type Transaction } from "@solana/kit";
import { recheckSigningAdmission, signerChecksAdmission, signerChecksBeforeBlockhash } from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "./chain.js";
import { WalletError } from "./errors.js";
import { reservedLamports } from "./child-hire-store.js";
import type { StateStore } from "./store.js";

export function reservedForPayer(store: StateStore, payer: Address, ownJob?: string) {
  const agent = Object.values(store.state.agents).find((a) => a.address === payer);
  return agent ? reservedLamports(agent, ownJob) : 0n;
}

/** A transaction's message without its lifetime: what a check before the blockhash and the signature share. */
function messageWithoutLifetime(transaction: Transaction): string {
  const { lifetimeToken: _lifetime, ...rest } = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  return JSON.stringify(rest, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value);
}

/** Worker, seller, transfer and review builders all use the same agent signer.
 * Check the complete debit (including rent and fees), even on paths which
 * otherwise have no funding preflight. The wallet serializes the sends per payer.
 * 0.1.24: the check (a simulation) runs before the blockhash is read, on the
 * same transaction with a placeholder lifetime (`signerChecksBeforeBlockhash`),
 * so its call never ages the blockhash; signing then checks only that the
 * message and the reserved amount did not change, and simulates again if they
 * did, or if no such check ran. */
export function reservationSigner(signer: KeyPairSigner, chain: Chain, held: () => bigint):
  KeyPairSigner & { [signerChecksAdmission]: true; [signerChecksBeforeBlockhash](transaction: Transaction): Promise<void> } {
  const check = async (transaction: Transaction) => {
    const after = await chain.balanceAfter?.(transaction, signer.address);
    if (after == null || after < held())
      throw new WalletError(
        "NOT_ENOUGH_MONEY",
        "This transaction would use SOL reserved for another job.",
      );
  };
  /** The message checked before the blockhash and the amount reserved then. */
  let checked: { message: string; held: bigint } | undefined;
  return {
    ...signer,
    [signerChecksAdmission]:true,
    async [signerChecksBeforeBlockhash](transaction) {
      checked = undefined;
      const reserved = held();
      if (reserved <= 0n) return;
      await check(transaction);
      checked = { message: messageWithoutLifetime(transaction), held: reserved };
    },
    async signTransactions(transactions, options) {
      const before = checked;
      checked = undefined;
      const reserved = held();
      if (reserved > 0n) {
        if (transactions.length !== 1)
          throw new WalletError("NOT_ALLOWED", "Review one transaction while this payer has reserved funds.");
        if (!(before && reserved <= before.held && before.message === messageWithoutLifetime(transactions[0]!)))
          await check(transactions[0]!);
      }
      recheckSigningAdmission(options);
      return signer.signTransactions(transactions, options);
    },
  };
}

export function spendingChain(
  chain: Chain,
  store: StateStore,
  ownJob: () => string | undefined,
  lock: <T>(payer: Address, run: () => Promise<T>) => Promise<T>,
): Chain {
  const balance = async (payer: Address) => {
    const raw = await chain.getBalance(payer);
    const held = reservedForPayer(store, payer, ownJob());
    return raw > held ? raw - held : 0n;
  };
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
    clientFor: { value: clientFor },
    sendSigned: { value: sendSigned },
  }) as Chain;
}
