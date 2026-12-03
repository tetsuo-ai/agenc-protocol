// What a failed send's error says about where it stopped, and the words the
// service log keeps of it (0.1.24).
import {
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
} from "@solana/kit";

const MAX_DEPTH = 12;

function causes(error: unknown): unknown[] {
  const out: unknown[] = [];
  let current = error;
  for (let depth = 0; depth < MAX_DEPTH && current != null; depth += 1) {
    out.push(current);
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      break;
    }
  }
  return out;
}

/**
 * The connection's answer when it refused a signed transaction in its
 * preflight: it simulated the transaction, the simulation failed, and so it
 * never passed it on (a JSON-RPC -32002 answer). "blockhash" when the node
 * did not know the transaction's blockhash: too old, or newer than what that
 * node has seen. Null for anything else, an unknown outcome included.
 */
export function preflightRefusal(error: unknown): "blockhash" | "refused" | null {
  const chain = causes(error);
  const at = chain.findIndex(link =>
    isSolanaError(link, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE));
  if (at < 0) return null;
  return chain.slice(at + 1).some(link => isSolanaError(link, SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND))
    ? "blockhash" : "refused";
}

/** Program log lines kept for one failed send, and the longest line kept whole. */
const LOG_LINES = 30;
const LOG_LINE_CHARS = 240;

/**
 * A failed send for the service log: each cause's words, outermost first,
 * and the program logs the node's simulation returned. On 2026-12-03 a first
 * Submit's log said only "Transaction simulation failed": not why, and none of
 * what the program printed. A send's errors hold signatures, addresses and
 * program output, never keys, and the service log hides the person's own
 * Solana connection (log.ts).
 */
export function describeSendFailure(error: unknown): string {
  const words: string[] = [];
  let logs: string[] = [];
  for (const link of causes(error)) {
    if (!(link instanceof Error)) {
      words.push(String(link));
      break;
    }
    const line = `${link.name}: ${link.message}`;
    if (words.at(-1) !== line) words.push(line);
    if (logs.length > 0) continue;
    try {
      const own = (link as { logs?: unknown }).logs;
      const simulated = (link as { context?: { logs?: unknown } }).context?.logs;
      const found = Array.isArray(own) && own.length > 0 ? own : Array.isArray(simulated) ? simulated : [];
      if (found.every(entry => typeof entry === "string")) logs = found as string[];
    } catch {
      // An error that cannot be read further keeps its words only.
    }
  }
  const shown = logs.slice(-LOG_LINES).map(line => line.length > LOG_LINE_CHARS ? `${line.slice(0, LOG_LINE_CHARS)}...` : line);
  return words.join(" <- ") + (shown.length > 0 ? `; program logs: ${shown.join(" | ")}` : "");
}
