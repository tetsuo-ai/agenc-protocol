// What a failed send's error says about where it stopped, and the words the
// service log keeps of it (0.1.24).
import {
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
} from "@solana/kit";
import { logSafe } from "./log.js";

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

/** What a log line keeps of each cause's words, of each program log line, and how many of those lines. */
const MESSAGE_CHARS = 300;
const LOG_LINE_CHARS = 200;
const LOG_LINES = 30;

/** Web addresses (an RPC endpoint can carry its key in its path or query) and credentials written as text. */
const ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi;
const CREDENTIAL = /\b(api[-_]?key|access[-_]?token|token|secret|password|auth|key)=[^\s&"'<>]+/gi;
const SCHEME = /\b(bearer|basic)\s+[a-z0-9._~+/=-]+/gi;

/**
 * Text from outside the wallet (an RPC's error, a program's log) as a log line
 * may keep it: the person's own connection hidden (log.ts), any other web
 * address and anything written as a credential replaced, on one line, and
 * only then cut to `limit`, so a cut can never leave part of what is hidden.
 */
export function sanitizeLogText(text: string, limit: number): string {
  const safe = logSafe(text)
    .replace(ADDRESS, "[address]")
    .replace(CREDENTIAL, "$1=[hidden]")
    .replace(SCHEME, "$1 [hidden]")
    .replace(/\s+/g, " ")
    .trim();
  return safe.length > limit ? `${safe.slice(0, limit)}...` : safe;
}

/**
 * A failed send for the service log. On 2026-12-03 a first Submit's log said
 * only "Transaction simulation failed": not why, and none of what the program
 * printed. Only what this allows is kept: each cause's kind (its class name,
 * Kit's error code, AgenC's program error), its words cleaned by
 * {@link sanitizeLogText}, and the program's own log lines (those that start
 * with "Program "), cleaned too. A send's errors hold signatures, addresses
 * and program output, never keys.
 */
export function describeSendFailure(error: unknown): string {
  const words: string[] = [];
  let logs: string[] = [];
  for (const link of causes(error)) {
    if (!(link instanceof Error)) {
      words.push(sanitizeLogText(String(link), MESSAGE_CHARS));
      break;
    }
    const name = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(link.name) ? link.name : "Error";
    const kind: string[] = [name];
    try {
      const code = (link as { context?: { __code?: unknown } }).context?.__code;
      if (typeof code === "number" && Number.isSafeInteger(code)) kind.push(`#${code}`);
      const program = (link as { errorName?: unknown }).errorName;
      if (typeof program === "string" && /^[A-Z0-9_]{1,96}$/.test(program)) kind.push(program);
    } catch {
      // An error that cannot be read further keeps its name only.
    }
    const line = `${kind.join(" ")}: ${sanitizeLogText(link.message, MESSAGE_CHARS)}`;
    if (words.at(-1) !== line) words.push(line);
    if (logs.length > 0) continue;
    try {
      const own = (link as { logs?: unknown }).logs;
      const simulated = (link as { context?: { logs?: unknown } }).context?.logs;
      const found = Array.isArray(own) && own.length > 0 ? own : Array.isArray(simulated) ? simulated : [];
      logs = found.filter((entry): entry is string => typeof entry === "string" && entry.startsWith("Program "));
    } catch {
      // As above.
    }
  }
  const shown = logs.slice(-LOG_LINES).map(line => sanitizeLogText(line, LOG_LINE_CHARS));
  return words.join(" <- ") + (shown.length > 0 ? `; program logs: ${shown.join(" | ")}` : "");
}
