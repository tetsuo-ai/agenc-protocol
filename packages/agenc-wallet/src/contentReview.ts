import type { CatalogRow } from "./services.js";
import { WalletError } from "./errors.js";
import { scanPayload } from "./marketScan.js";

/**
 * The same deterministic review as the issuer, run locally on the actual
 * public payload. No upload, key access or wallet request. This never grants
 * approval. The issuer's check and the protocol's gate remain mandatory.
 */
export function reviewBeforeFunding(spec: Record<string, unknown>, listing = false): void {
  const { verdict, truncated } = scanPayload(spec, listing);
  if (verdict === "clean" && !truncated) return;
  const subject = listing ? "service" : "request";
  const reason = truncated
    ? "is too large to check. Shorten it and try again."
    : verdict === "suspicious"
      ? "needs review under the marketplace rules."
      : "does not meet the marketplace rules. Check the wording before trying again.";
  throw new WalletError("NOT_ALLOWED", `This ${subject} ${reason} Nothing was spent.`);
}

/** Screen the public seller copy as well as the buyer's brief. The caller
 * resolves the row against the current listing, provider and spec digest.
 * Never feed account, pricing or private delivery data to text rules. */
export function reviewSellerCopy(name: string, row?: Pick<CatalogRow,
  "name" | "summary" | "description" | "tags" | "inputs" | "outputs" | "terms" | "details">): void {
  const copy = row?.details === "ready" ? {
    title: row.name, summary: row.summary, description: row.description,
    tags: row.tags, inputs: row.inputs, outputs: row.outputs, terms: row.terms,
  } : {};
  reviewBeforeFunding({ name, ...copy }, true);
}
