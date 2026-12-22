// What the service log keeps of a failed send (0.1.24).
import {
  SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED,
  SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
} from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, AgencCoordinationInstruction, getAgencErrorName, lighthouse } from "@tetsuo-ai/marketplace-sdk";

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

/** How many program log lines a log line keeps, the last ones. */
const LOG_LINES = 30;

/** Kit's codes a failed send most often carries, by name. Any other is kept by its number only. */
const KIT_NAMES = new Map<number, string>([
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, "preflight refused"],
  [SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND, "blockhash not found"],
  [SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED, "blockhash ran out"],
  [SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, "HTTP error"],
  [SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, "program error"],
  [SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED, "compute budget exceeded"],
]);

/** The facts a Kit error carries that are kept, each only when it is a number. */
const KIT_FACTS = ["statusCode", "index", "code", "unitsConsumed", "currentBlockHeight", "lastValidBlockHeight"] as const;

/** The programs this wallet's sends call, by name. Any other is "a program". */
const PROGRAMS = new Map<string, string>([
  ["11111111111111111111111111111111", "System"],
  ["ComputeBudget111111111111111111111111111111", "ComputeBudget"],
  ["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "Memo"],
  [AGENC_COORDINATION_PROGRAM_ADDRESS, "AgenC"],
  [lighthouse.LIGHTHOUSE, "Lighthouse"],
]);
const program = (id: string) => PROGRAMS.get(id) ?? "a program";
const ID = "([1-9A-HJ-NP-Za-km-z]{32,44})";
const NAME = "([A-Za-z][A-Za-z0-9_]{0,63})";
/**
 * Names a program log line gives are kept only when they are AgenC's own, from
 * its IDL as the SDK generates it: an instruction name, or an error whose name
 * and number match (review of 0.1.24: a log line is RPC text). Any other is
 * "unknown".
 */
const instruction = (name: string) =>
  typeof (AgencCoordinationInstruction as unknown as Record<string, unknown>)[name] === "number" ? name : "unknown";
const programError = (name: string, number: string) => {
  const known = getAgencErrorName(Number(number));
  const plain = (text: string) => text.replace(/_/g, "").toLowerCase();
  return known !== null && plain(known.replace(/^AGENC_COORDINATION_ERROR__/, "")) === plain(name) ? `${known} (${number})` : "unknown";
};

/** The program log lines a log line keeps, each rewritten from its known form. Any other line is only counted. */
const LOG_FORMS: ReadonlyArray<readonly [RegExp, (found: RegExpMatchArray) => string]> = [
  [new RegExp(`^Program ${ID} invoke \\[(\\d{1,2})\\]$`), found => `${program(found[1]!)} invoke [${found[2]}]`],
  [new RegExp(`^Program ${ID} success$`), found => `${program(found[1]!)} success`],
  [new RegExp(`^Program ${ID} consumed (\\d{1,10}) of (\\d{1,10}) compute units$`),
    found => `${program(found[1]!)} consumed ${found[2]} of ${found[3]} compute units`],
  [new RegExp(`^Program ${ID} failed: custom program error: (0x[0-9a-fA-F]{1,8})$`),
    found => `${program(found[1]!)} failed: custom program error: ${found[2]}`],
  [new RegExp(`^Program ${ID} failed: `), found => `${program(found[1]!)} failed`],
  [new RegExp(`^Program log: Instruction: ${NAME}$`), found => `Instruction: ${instruction(found[1]!)}`],
  [new RegExp(`^Program log: AnchorError .*Error Code: ${NAME}\\. Error Number: (\\d{1,6})\\.`),
    found => `AnchorError ${programError(found[1]!, found[2]!)}`],
];

function logLine(line: unknown): string | null {
  if (typeof line !== "string" || line.length > 1_000) return null;
  for (const [form, write] of LOG_FORMS) {
    const found = line.match(form);
    if (found) return write(found);
  }
  return null;
}

/** One cause: its class name, its codes and Kit's numeric facts. Never its message. */
function describeLink(link: unknown): string {
  if (!(link instanceof Error)) return link === null ? "null" : typeof link;
  const kind = [/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(link.name) ? link.name : "Error"];
  try {
    const context = (link as { context?: Record<string, unknown> }).context;
    const kit = context?.__code;
    if (typeof kit === "number" && Number.isSafeInteger(kit)) {
      kind.push(`#${kit}`);
      const named = KIT_NAMES.get(kit);
      if (named) kind.push(`(${named})`);
      for (const fact of KIT_FACTS) {
        const value = context![fact];
        if ((typeof value === "number" && Number.isSafeInteger(value)) || typeof value === "bigint") kind.push(`${fact} ${value}`);
      }
    }
    // AgenC's program error number (the SDK's), a wallet's or the system's error code.
    const code = (link as { code?: unknown }).code;
    if (typeof code === "number" && Number.isSafeInteger(code)) kind.push(`#${code}`);
    else if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,47}$/.test(code)) kind.push(code);
    const named = (link as { errorName?: unknown }).errorName;
    if (typeof named === "string" && /^[A-Z0-9_]{1,96}$/.test(named)) kind.push(named);
  } catch {
    // An error that cannot be read further keeps its name only.
  }
  return kind.join(" ");
}

/**
 * A failed send for the service log. On 2026-12-03 a first Submit's log said
 * only "Transaction simulation failed": not why, and none of what the program
 * printed. Kept here: each cause's class name, its codes (Kit's, with a name
 * for the usual ones, and its numeric facts; AgenC's program error; a wallet's
 * or the system's code) and the program's log lines in their known forms
 * (programs by name). Never the words of an error or a program, which an RPC
 * writes: they can carry a credential (review of 0.1.24: `X-API-Key: ...` or a
 * JSON `access_token` passed the filters this replaced).
 */
export function describeSendFailure(error: unknown): string {
  const words: string[] = [];
  let logs: unknown[] = [];
  for (const link of causes(error)) {
    const line = describeLink(link);
    if (words.at(-1) !== line) words.push(line);
    if (!(link instanceof Error)) break;
    if (logs.length > 0) continue;
    try {
      const own = (link as { logs?: unknown }).logs;
      const simulated = (link as { context?: { logs?: unknown } }).context?.logs;
      logs = Array.isArray(own) && own.length > 0 ? own : Array.isArray(simulated) ? simulated : [];
    } catch {
      // As above.
    }
  }
  const kept = logs.slice(-LOG_LINES).map(logLine);
  const shown = kept.filter((line): line is string => line !== null);
  const others = logs.length - shown.length;
  if (logs.length === 0) return words.join(" <- ");
  const rest = others === 0 ? "" : `${shown.length > 0 ? " " : ""}(and ${others} other line${others === 1 ? "" : "s"})`;
  return `${words.join(" <- ")}; program logs: ${shown.join(" | ")}${rest}`;
}

/** How many calls a log line names, the nearest first. */
const FRAMES = 8;
const FRAME = /^\s+at (?:(?:async |new )*([\w$.#<>[\] ]{1,80}) \()?[^()\n]*?([\w.-]{1,60}:\d+:\d+)\)?$/gm;

/** Where an error was thrown, for the service log: the functions and lines of this program. Never the error's words. */
export function thrownAt(error: unknown): string {
  if (!(error instanceof Error) || typeof error.stack !== "string") return "";
  const words = error.stack.indexOf(error.message);
  if (words < 0) return "";
  const calls = [...error.stack.slice(words + error.message.length).matchAll(FRAME)].slice(0, FRAMES).map(([, name, line]) => name ? `${name} ${line}` : line);
  return calls.length > 0 ? ` at ${calls.join(" < ")}` : "";
}
