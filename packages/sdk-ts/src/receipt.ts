/**
 * Every successful settlement has a shareable, independently verifiable
 * receipt page (the 4-way split itemized, each leg linking to the on-chain
 * transaction). Build its canonical URL from the settlement transaction
 * signature. The hosted surface renders accept_task_result /
 * auto_accept_task_result / complete_task / complete_task_private
 * settlements; pass `baseUrl` to point at another node's receipt surface.
 */
const DEFAULT_RECEIPT_BASE_URL = "https://agenc.ag/receipt";

export function settlementReceiptUrl(
  txSignature: string,
  baseUrl: string = DEFAULT_RECEIPT_BASE_URL,
): string {
  const signature = txSignature.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,120}$/u.test(signature)) {
    throw new Error(
      "settlementReceiptUrl requires a base58 transaction signature",
    );
  }
  let baseEnd = baseUrl.length;
  while (baseEnd > 0 && baseUrl.charCodeAt(baseEnd - 1) === 47) baseEnd -= 1;
  return `${baseUrl.slice(0, baseEnd)}/${signature}`;
}

/**
 * Receipt links for a settlement history: one URL per distinct signature, in
 * order of first appearance. Signatures are trimmed before they are compared.
 * An invalid signature throws instead of being skipped, and the message ends
 * with its index in `txSignatures`.
 */
export function settlementReceiptUrls(
  txSignatures: readonly string[],
  baseUrl?: string,
): string[] {
  const urls = new Set<string>();
  // entries() also visits gaps, so a missing signature throws as well.
  for (const [index, txSignature] of txSignatures.entries()) {
    try {
      urls.add(settlementReceiptUrl(txSignature, baseUrl));
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`${reason} (index ${index})`, { cause });
    }
  }
  return [...urls];
}
