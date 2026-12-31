// Whether the person's yes still matches the quote they read. A quote's dollar
// figures come from a rate cached for a minute, so a tick between quote and yes
// changes them while no lamport moves. Only lamports and fixed terms count.
import type { EarnFundingQuote } from "./client/types.js";

type Rows = NonNullable<EarnFundingQuote["sellerFunding"]>;
type Admission = NonNullable<EarnFundingQuote["serviceAdmission"]>;

/** Every row the person approved, by lamports. The price row is set after the quote and is bound by the action. */
export function sameFundingLamports(approved: Rows, fresh: Rows): boolean {
  const keys = new Set([...Object.keys(approved), ...Object.keys(fresh)] as (keyof Rows)[]);
  keys.delete("price");
  for (const key of keys) {
    const before = approved[key], now = fresh[key];
    if (before && now && (before.mint !== now.mint || before.decimals !== now.decimals)) return false;
    const was = BigInt(before?.lamports ?? "0"), is = BigInt(now?.lamports ?? "0");
    if (key === "usdcAvailable" || key === "reclaimNow") {
      if (is < was) return false;
    } else if (key === "usdcAccountRent" || key === "firstClaimRecordRent" || key === "usdcFromMain" || key === "usdcShortfall") {
      if (is > was) return false;
    } else if (is !== was) return false;
  }
  return true;
}

/**
 * The service's fixed terms. `minimumPriceLamports` and `modelBudgetCents` are
 * the one-cent floor and the budget at the current rate; the fresh admission
 * already refused a price below the floor, and the worker sets the budget
 * again at claim.
 */
export function sameServiceAdmission(fresh: Admission, approved: Admission): boolean {
  return fresh.capabilities === approved.capabilities;
}
