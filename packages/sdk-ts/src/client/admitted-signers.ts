import {
  isTransactionModifyingSigner,
  isTransactionPartialSigner,
  type Transaction,
  type TransactionModifyingSigner,
  type TransactionPartialSigner,
  type TransactionSigner,
} from "@solana/kit";

/** A signer that awaits its own preflight must recheck just before signing. */
export const signerChecksAdmission = Symbol.for("@tetsuo-ai/marketplace-sdk/signer-checks-admission");

/**
 * A signer that checks a transaction against the chain (a simulation, a read)
 * before it signs can do it before the transaction's blockhash is read: the
 * client first hands it the same transaction with a placeholder lifetime,
 * never signed or sent, then reads the blockhash, so those calls never age it.
 * The signer still gets the transaction to sign as before, and may skip what
 * the earlier check already covered.
 */
export const signerChecksBeforeBlockhash = Symbol.for("@tetsuo-ai/marketplace-sdk/signer-checks-before-blockhash");

/** A signer with checks of its own to run before the blockhash is read. */
export interface BlockhashFreeChecks {
  [signerChecksBeforeBlockhash](transaction: Transaction): Promise<void>;
}
const admission = Symbol.for("@tetsuo-ai/marketplace-sdk/signing-admission");
export function recheckSigningAdmission(options: unknown): void {
  (options as { [admission]?: () => void } | undefined)?.[admission]?.();
}

// Kit may await another signer before invoking this one. Check at the call to the capability.
export function admittedSigners(
  signers: readonly TransactionSigner[],
  check: () => void,
  checkMessage?: (tx: Transaction) => void,
) {
  const guarded: (TransactionPartialSigner | TransactionModifyingSigner)[] = [];
  for (const signer of signers) {
    function atSigning<A extends unknown[], R>(sign: (...args: A) => R, deferred = false) {
      return (...args: A) => {
        // A preceding modifying signer may have returned a different transaction.
        if (checkMessage) for (const tx of args[0] as readonly Transaction[]) checkMessage(tx);
        if (!deferred) check();
        const guarded = [...args];
        guarded[1] = { ...((args[1] ?? {}) as object), [admission]: check };
        return sign.apply(signer, guarded as A);
      };
    }
    const modifier = isTransactionModifyingSigner(signer)
      ? { address: signer.address, modifyAndSignTransactions: atSigning(signer.modifyAndSignTransactions) }
      : undefined;
    if (isTransactionPartialSigner(signer)) {
      guarded.push({ ...modifier, address: signer.address, signTransactions: atSigning(signer.signTransactions, (signer as {[signerChecksAdmission]?:boolean})[signerChecksAdmission] === true) });
    } else if (modifier) guarded.push(modifier);
  }
  return guarded;
}
