// Money and time, written the way a person says them.
import type { Money, TokenInput } from "./types.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export function parseUsdc(text: string): TokenInput | null {
  const match = /^(0|[1-9]\d{0,13})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!match) return null;
  const amount = BigInt(match[1]! + (match[2] ?? "").padEnd(6, "0"));
  if (amount === 0n || amount > 0xffffffffffffffffn) return null;
  return { mint: USDC_MINT, decimals: 6, units: amount.toString() };
}

export function trimTrailingZeros(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end--;
  return digits.slice(0, end);
}

/** Never rounded, trailing zeros dropped: "0.0475 SOL", "1 SOL". USDC keeps two decimals: "1.00 USDC", "0.0475 USDC". */
export function exactAmount(amount: Money): string {
  const token = amount.mint != null;
  if (token && (amount.mint !== USDC_MINT || amount.decimals !== 6)) return "Unsupported token";
  const places = token ? 6 : 9;
  const raw = amount.units ?? amount.lamports;
  const digits = raw.replace(/^-/, "").padStart(places + 1, "0");
  const fraction = trimTrailingZeros(digits.slice(-places)).padEnd(token ? 2 : 0, "0");
  return (raw.startsWith("-") ? "-" : "") + digits.slice(0, -places) +
    (fraction ? "." + fraction : "") + (token ? " USDC" : " SOL");
}

const LAMPORTS_PER_SOL = 1_000_000_000n;

/** "$1.42", "$0.05", "less than $0.01". */
export function formatUsd(cents: number): string {
  if (!Number.isFinite(cents)) return "$0.00";
  const negative = cents < 0;
  const absolute = Math.abs(cents);
  if (absolute > 0 && absolute < 1) return negative ? "-less than $0.01" : "less than $0.01";
  const whole = Math.floor(absolute / 100);
  const part = Math.round(absolute - whole * 100);
  const carried = part === 100 ? whole + 1 : whole;
  const fraction = part === 100 ? 0 : part;
  const grouped = String(carried).replace(/\d{4,}/g, digits => {
    const first = digits.length % 3 || 3;
    let result = digits.slice(0, first);
    for (let i = first; i < digits.length; i += 3) result += "," + digits.slice(i, i + 3);
    return result;
  });
  return `${negative ? "-" : ""}$${grouped}.${String(fraction).padStart(2, "0")}`;
}

/** "0.005 SOL": up to six decimals, trailing zeros dropped. */
export function formatSol(lamports: string | bigint): string {
  let value: bigint;
  try {
    value = typeof lamports === "bigint" ? lamports : BigInt(lamports);
  } catch {
    return "0 SOL";
  }
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / LAMPORTS_PER_SOL;
  // Round to six decimals (1000 lamports).
  const micro = (absolute % LAMPORTS_PER_SOL + 500n) / 1000n;
  const carriedWhole = micro === 1_000_000n ? whole + 1n : whole;
  const fraction = micro === 1_000_000n ? 0n : micro;
  const digits = trimTrailingZeros(fraction.toString().padStart(6, "0"));
  const body = digits.length > 0 ? `${carriedWhole}.${digits}` : `${carriedWhole}`;
  return `${negative ? "-" : ""}${body} SOL`;
}

/** Keep exact quote fields for clients and label each amount for agents. */
export function toolAmounts<T>(value: T): T {
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(toolAmounts) as T;
  const amount = value as Partial<Money>;
  if (typeof amount.lamports === "string" && "usdCents" in amount)
    return { ...value, display: exactAmount(amount as Money) };
  return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, toolAmounts(part)])) as T;
}

/** Dollars when a price is known, SOL otherwise. */
export function formatMoney(money: Money): string {
  if (money.mint != null) return exactAmount(money);
  return money.usdCents === null ? formatSol(money.lamports) : formatUsd(money.usdCents);
}

/** "in 4 minutes", "in 2 hours", "any moment now". */
export function formatWait(untilMs: number, nowMs: number): string {
  const seconds = Math.round((untilMs - nowMs) / 1000);
  if (seconds <= 20) return "any moment now";
  if (seconds < 90) return "in about a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `in ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours === 1 ? "in about an hour" : `in ${hours} hours`;
  const days = Math.round(hours / 24);
  return `in ${days} days`;
}

/** "5 minutes", "2 hours", "3 days" for a delivery promise. */
export function formatDuration(seconds: number): string {
  if (seconds < 90) return "a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours === 1 ? "an hour" : `${hours} hours`;
  const days = Math.round(hours / 24);
  return `${days} days`;
}
