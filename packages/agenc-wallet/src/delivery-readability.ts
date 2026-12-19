/**
 * Whether a delivery on a job the person posted can be read (0.1.29).
 *
 * A worker may record only a fingerprint and publish nothing. The buyer then has nothing to read, and a delivery
 * nobody turns down is paid when its review time ends. This file decides, from what a read of the delivery
 * answered, whether it is readable, definitely not, or not known yet, and when to look again and when the wallet
 * may turn it down by itself. It holds no state and does no network work, so every rule is tested by itself.
 *
 * Only an explicit miss at every source proves absence. Bad content, an incomplete read, or an error
 * leaves the answer unknown. A verified copy at any source wins.
 */
import { createHash } from "node:crypto";

export type ReadState = "readable" | "unreadable" | "unknown";

/** One look at a delivery. */
export interface ReadCheck {
  /** Unix ms. */
  at: number;
  /** The chain's clock at the look, unix ms, when it could be read. */
  chainAt?: number;
  state: ReadState;
  /** The specific public omission this look established. */
  missing?: string[];
  /** Why, in a few plain words, for the local log. */
  reason: string;
}

/** What one place answered when asked for the delivery. */
export type ReadOutcome =
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "http"; status: number }
  | { kind: "error" };

/** The HTTP answers that say the thing is not there, and will not be by waiting. */
export const MISSING_STATUSES: readonly number[] = [404, 410];

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** What one answer says. `proofHashHex` is the delivery's fingerprint, or null when none was given. */
export function judgeOutcome(outcome: ReadOutcome, proofHashHex: string | null): Pick<ReadCheck, "state" | "reason"> {
  if (outcome.kind === "error") return { state: "unknown", reason: "the store could not be reached" };
  if (outcome.kind === "http") {
    return MISSING_STATUSES.includes(outcome.status)
      ? { state: "unreadable", reason: `the store answered ${outcome.status}` }
      : { state: "unknown", reason: `the store answered ${outcome.status}` };
  }
  if (outcome.bytes.length === 0) return { state: "unknown", reason: "the delivery is empty" };
  if (proofHashHex !== null && sha256Hex(outcome.bytes) !== proofHashHex) {
    return { state: "unknown", reason: "the delivery does not match its fingerprint" };
  }
  return { state: "readable", reason: "the delivery was read" };
}

/**
 * What every place together says: readable when any place gives it, unknown when one could not be asked and none
 * gave it, unreadable only when every place gave a definite no. Nothing to ask is unreadable only when `nothingToAsk`
 * says it is a definite no (the delivery names no place and the store has none), otherwise unknown.
 */
export function judgeAll(answers: readonly Pick<ReadCheck, "state" | "reason">[], nothingToAsk: Pick<ReadCheck, "state" | "reason">):
  Pick<ReadCheck, "state" | "reason"> {
  if (answers.length === 0) return nothingToAsk;
  const readable = answers.find(answer => answer.state === "readable");
  if (readable) return readable;
  const unknown = answers.find(answer => answer.state === "unknown");
  return unknown ?? answers[0]!;
}

/** Ask each place in turn, as the wallet reads a delivery, and judge the answers. */
export async function probeCandidates(
  candidates: readonly string[],
  proofHashHex: string | null,
  fetchBytes: (uri: string) => Promise<Uint8Array>,
  nothingToAsk: Pick<ReadCheck, "state" | "reason">,
  /** Only the store itself needs the control read below. */
  isOwnStore: (uri: string) => boolean = () => false,
  /**
   * Asked before the result "unreadable" is given on the store's "not found": does the store still hold an
   * object it must hold (one this wallet published or read from it before)? Anything but a definite yes (no
   * such object known, or it cannot be read) turns the result into unknown: a store that lost its files, or
   * a wrong address, must not count against a delivery.
   */
  storeControl?: () => Promise<boolean>,
): Promise<Pick<ReadCheck, "state" | "reason">> {
  const answers: Pick<ReadCheck, "state" | "reason">[] = [];
  let storeSaysNo = false;
  for (const uri of candidates) {
    let outcome: ReadOutcome;
    try {
      outcome = { kind: "bytes", bytes: await fetchBytes(uri) };
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      outcome = typeof status === "number" ? { kind: "http", status } : { kind: "error" };
    }
    const answer = judgeOutcome(outcome, proofHashHex);
    if (answer.state === "readable") return answer;
    if (isOwnStore(uri) && answer.state === "unreadable") storeSaysNo = true;
    answers.push(answer);
  }
  const result = judgeAll(answers, nothingToAsk);
  if (storeSaysNo && result.state === "unreadable" && storeControl !== undefined) {
    const holds = await storeControl().catch(() => false);
    if (!holds) return { state: "unknown", reason: "the store has nothing, but it could not be confirmed that it still holds other files" };
  }
  return result;
}

/** Looks kept per delivery: enough to show how it went, never dropping the fact that one was readable. */
export const MAX_KEPT_CHECKS = 24;

/** The first look is at arrival; then after 10 minutes, after an hour, then every hour. `done` looks have been made. */
export function nextCheckDelayMs(done: number): number {
  if (done <= 0) return 0;
  if (done === 1) return 10 * 60_000;
  return 60 * 60_000;
}

/** What the wallet keeps about the reads of one delivery (`key` names the delivery: its fingerprint and round). */
export interface ReadWatch {
  key: string;
  checks: ReadCheck[];
  /** Some look found the delivery readable. Kept even when old looks are dropped. */
  everReadable: boolean;
  /** Unix ms on the chain clock of the next look. */
  nextAt: number;
  /** When the person was told (unix ms), once for a delivery found unreadable. */
  warnedAt?: number;
  /** When the wallet last tried to turn the delivery down and could not send it (unix ms). */
  triedAt?: number;
  /** What the wallet decided by itself, and when. */
  decision?: { at: number; outcome: "turned_down" | "kept" | "needs_owner"; why: string };
}

export function newWatch(key: string): ReadWatch {
  return { key, checks: [], everReadable: false, nextAt: 0 };
}

/**
 * The watch after one more look. Over the cap the oldest look goes, but never the first of the run that ends now (0.1.31):
 * `autoTurnDownGate` measures the time since it, and a turn-down weighed at every pass would push it out within minutes.
 */
export function recordCheck(watch: ReadWatch, check: ReadCheck): ReadWatch {
  const checks = [...watch.checks, check];
  while (checks.length > MAX_KEPT_CHECKS) checks.splice(firstMiss(checks) === checks[0] ? 1 : 0, 1);
  return {
    ...watch,
    checks,
    everReadable: watch.everReadable || check.state === "readable",
    nextAt: (check.chainAt ?? check.at) + nextCheckDelayMs(watch.checks.length + 1),
  };
}

/** How long before its review time ends a delivery may be turned down by itself. */
export const AUTO_TURN_DOWN_WITHIN_MS = 3 * 60 * 60_000;
/** The 0.1.23 net asks for changes when this much or less of the review time is left. */
export const CHANGE_REQUEST_WITHIN_MS = 2 * 60 * 60_000;
/** The earliest the gate can open after the first look: looks at arrival, +10 min and +1 h, then a pass (about 71 min). */
export const AUTO_TURN_DOWN_EARLIEST_MS = 71 * 60_000;

/**
 * Whether the automatic turn-down can open before the 0.1.23 net asks for changes. With a review time of about
 * 3 h 15 min or less it cannot: the wallet asks for changes first (the delivery is still not paid). `firstLookAt` is
 * the first look at the delivery, unix ms.
 */
export function turnDownCanOpenFirst(firstLookAt: number, windowEndsAt: number): boolean {
  return windowEndsAt - firstLookAt > CHANGE_REQUEST_WITHIN_MS + AUTO_TURN_DOWN_EARLIEST_MS;
}

/** The two looks that count must be at least this far apart. */
export const AUTO_TURN_DOWN_MIN_GAP_MS = 30 * 60_000;
/** A different missing file, an uncertain answer or a missing chain time starts a new interval. */
function firstMiss(checks: readonly ReadCheck[]): ReadCheck | undefined {
  const last = checks.at(-1);
  if (last?.state !== "unreadable" || last.chainAt === undefined) return;
  let index = checks.length - 1;
  while (index > 0) {
    const earlier = checks[index - 1]!;
    if (earlier.state !== "unreadable" || earlier.chainAt === undefined) break;
    // A recovered file drops out. Every remaining name must have been absent throughout the interval.
    if (last.missing ? !last.missing.every(name => earlier.missing?.includes(name)) : earlier.missing) break;
    index--;
  }
  return checks[index];
}

/** Leave room for two fresh answers after uncertainty, including at the send. Keep the ordinary hourly pace
 * for earlier rounds, where a short window gets a change request first. */
export function nextReviewLook(watch: ReadWatch, deadline: number, lastRound: boolean, margin: number): number {
  const last = watch.checks.at(-1);
  if (!last || watch.everReadable || last.chainAt === undefined) return watch.nextAt;
  const left = deadline - last.chainAt;
  if (last.state === "unknown" && left <= CHANGE_REQUEST_WITHIN_MS && left > margin + (lastRound ? AUTO_TURN_DOWN_MIN_GAP_MS : 0))
    return Math.min(watch.nextAt, last.chainAt + 30_000);
  // Keep the ordinary hourly look unless the last round would run out of time.
  if (!lastRound || (!last.missing && watch.nextAt + margin < deadline)) return watch.nextAt;
  const first = firstMiss(watch.checks)?.chainAt;
  if (first !== undefined && first + AUTO_TURN_DOWN_MIN_GAP_MS > last.chainAt)
    return Math.min(watch.nextAt, first + AUTO_TURN_DOWN_MIN_GAP_MS);
  return watch.nextAt;
}

/** The words of an automatic turn-down. */
export const AUTO_TURN_DOWN_NOTE = "The delivery could not be read.";
export const TURN_DOWN_NEEDS_OWNER = "The turn-down needs the owner's approval in Market. It would exceed the agent's daily limit.";

export interface AutoGateInput {
  watch: ReadWatch;
  /** Whether Settings > Market lets the wallet turn down deliveries that cannot be read. */
  enabled: boolean;
  /** When the review time ends, unix ms. */
  windowEndsAt: number;
  now: number;
  /** The least time that must be left for the turn-down to land, ms. */
  marginMs: number;
}

/**
 * Whether the wallet may turn this delivery down now, and if not, why. Every condition must hold: the setting is
 * on, no look ever found the delivery readable, at least two looks found it definitely unreadable and they are 30
 * minutes or more apart, the latest look is one of them, the review time ends within three hours and has not ended
 * (with room to send).
 */
export function autoTurnDownGate(input: AutoGateInput): { ok: boolean; why: string } {
  const { watch, now } = input;
  if (!input.enabled) return { ok: false, why: "the setting is off" };
  if (watch.everReadable) return { ok: false, why: "the delivery was readable once" };
  const last = watch.checks.at(-1);
  if (last === undefined || last.state !== "unreadable") return { ok: false, why: "the latest look did not find it unreadable" };
  const first = firstMiss(watch.checks);
  if (!first || first === last) return { ok: false, why: "fewer than two timed misses in a row" };
  if (last.chainAt! - first.chainAt! < AUTO_TURN_DOWN_MIN_GAP_MS) return { ok: false, why: "the looks are less than 30 minutes apart" };
  const left = input.windowEndsAt - now;
  if (left <= input.marginMs) return { ok: false, why: "too little time is left to send it" };
  if (left > AUTO_TURN_DOWN_WITHIN_MS) return { ok: false, why: "the review time ends in more than 3 hours" };
  return { ok: true, why: "unreadable on two looks 30 minutes or more apart and the review time ends within 3 hours" };
}
