/**
 * Text as the marketplace kit publishes it in a hosted brief: its `normalizeString` (agenc-ag's vendored
 * marketplace-job-spec) folds every title, description, check and deliverable with NFKC, then trims it. The wallet
 * writes a title, a request and every check in this form before it looks for the lines only it may write and before
 * it quotes them, so the card shows exactly what is published, and the published brief must then equal it. Never
 * compare two texts folded: a full-width colon or letter folds into a marker the wallet writes ("Agreed outputs v1："
 * reads "Agreed outputs v1:" once published), and folding can change what a text says (x² reads x2, 10⁶ reads 106).
 */
export function normalizeJobSpecText(text: string): string {
  return text.normalize("NFKC").trim();
}

/** Whether text is already in the form the kit publishes it, so the kit publishes it unchanged. */
export function isJobSpecText(text: string): boolean {
  return normalizeJobSpecText(text) === text;
}
