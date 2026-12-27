// Market charges both basis-point shares on the gross reward, rounding each down.
import { WalletError } from "./errors.js";
import { exactAmount, USDC_MINT } from "./client/format.js";

/** Express the gap in the seller's currency, down to one spendable unit. */
export function minimumPriceMessage(price: bigint, minimum: bigint, token: boolean): string {
  const amount = (n: bigint) => exactAmount({ lamports: String(n), usdCents: null,
    ...(token && { mint: USDC_MINT, decimals: 6 }) });
  return "The minimum service price is " + amount(minimum) + ". Raise the price by " + amount(minimum - price) + ".";
}

export interface ServiceEconomicsInput {
  mint?: string | undefined;
  priceLamports: bigint;
  marketFeeBps: number | null;
  operatorFeeBps: number;
  referrerFeeBps?: number;
  usdPerSol: number | null;
  minimumMarginCents?: number;
  minimumModelCents?: number;
  modelCapCents?: number;
}

export function serviceEconomics(input: ServiceEconomicsInput) {
  const { usdPerSol, marketFeeBps, operatorFeeBps, priceLamports } = input;
  if (usdPerSol === null || !Number.isFinite(usdPerSol) || usdPerSol <= 0 || marketFeeBps === null)
    throw new WalletError("NETWORK", "A current dollar price and marketplace fee are needed before funding this service.");
  const referrer = input.referrerFeeBps ?? 0;
  const margin = input.minimumMarginCents ?? 0;
  const cap = input.modelCapCents ?? Number.MAX_SAFE_INTEGER;
  if (![margin, cap, marketFeeBps, operatorFeeBps, referrer].every(Number.isSafeInteger) ||
      margin < 0 || cap < 1 || margin >= Number.MAX_SAFE_INTEGER || priceLamports <= 0n ||
      marketFeeBps < 0 || operatorFeeBps < 0 || referrer < 0 || marketFeeBps + operatorFeeBps + referrer >= 10000)
    throw new WalletError("BAD_REQUEST", "Invalid service price, fees or model budget.");

  // Use the feed's decimal value without float arithmetic at a cent boundary.
  const [digits, exponent = "0"] = String(usdPerSol).split("e");
  const [whole, fraction = ""] = digits!.split(".");
  const places = fraction.length - Number(exponent);
  const rate = input.mint ? 1n : BigInt(whole + fraction) * 10n ** BigInt(Math.max(-places, 0));
  const divisor = input.mint ? 10_000n : 10_000_000n * 10n ** BigInt(Math.max(places, 0));
  const minimum = input.minimumModelCents ?? 1;
  if (!Number.isSafeInteger(minimum) || minimum < 1) throw new WalletError("BAD_REQUEST", "Invalid model minimum.");
  if (minimum > cap) throw new WalletError("NOT_AVAILABLE",
    "The model spending limit must be at least $" + (minimum / 100).toFixed(2) + " per job. Changing the price alone cannot cover this.");
  const target = ((BigInt(margin) + BigInt(minimum)) * divisor + rate - 1n) / rate;
  const fees = BigInt(marketFeeBps + operatorFeeBps + referrer);
  const net = (price: bigint) => price - price * BigInt(marketFeeBps) / 10000n - price * BigInt(operatorFeeBps) / 10000n - price * BigInt(referrer) / 10000n;
  // The two independent rounding points can coincide and drop net by a lamport.
  // Find the first acceptable price near the exact continuous bound, then
  // always check the actual net of the price offered.
  let minimumPriceLamports = target > 3n ? (target - 3n) * 10000n / (10000n - fees) : 1n;
  while (net(minimumPriceLamports) < target) minimumPriceLamports++;
  const sellerNetLamports = net(priceLamports);
  // Coincident fee steps can make a higher price pay less than the first
  // acceptable one. In that case quote the next usable amount above this offer.
  if (sellerNetLamports < target && priceLamports >= minimumPriceLamports) {
    minimumPriceLamports = priceLamports + 1n;
    while (net(minimumPriceLamports) < target) minimumPriceLamports++;
  }
  if (minimum > 1 && sellerNetLamports < target) throw new WalletError("NOT_AVAILABLE",
    minimumPriceMessage(priceLamports, minimumPriceLamports, !!input.mint) + " This covers the required model calls, fees and margin.");
  if (sellerNetLamports < target)
    throw Object.assign(new WalletError("BAD_REQUEST", input.mint ? "Raise the USDC price to cover fees and the model budget." : `This price leaves less than one cent for the job after fees and margin. The minimum is ${minimumPriceLamports} lamports at the current rate.`), { name: "ExecutorBudgetError" });
  const available = sellerNetLamports * rate / divisor - BigInt(margin);
  return { minimumPriceLamports, sellerNetLamports, modelBudgetCents: Number(available < BigInt(cap) ? available : BigInt(cap)) };
}

/** Accept the C3 quote as returned by the wallet. The existing quote guard
 * binds version and recipient. Here an inconsistent split cannot fund a job. */
export function admitQuotedService(quote: {
  listingVersion: string; operator: string | null; operatorFeeBps: number; marketplaceFeeBps: number;
  price: { lamports: string; mint?:string | null }; minimumSellerNet: { lamports: string; mint?:string | null }; operatorFee: { lamports: string; mint?:string | null };
}, usdPerSol: number | null, limits: { minimumMarginCents?: number; modelCapCents?: number } = {}) {
  const price = BigInt(quote.price.lamports);
  const result = serviceEconomics({ ...limits, mint:quote.price.mint ?? undefined, usdPerSol, priceLamports: price,
    marketFeeBps: quote.marketplaceFeeBps, operatorFeeBps: quote.operatorFeeBps });
  if (!quote.listingVersion || (quote.operatorFeeBps > 0 && !quote.operator) ||
      (quote.minimumSellerNet.mint ?? null) !== (quote.price.mint ?? null) ||
      (quote.operatorFee.mint ?? null) !== (quote.price.mint ?? null) ||
      BigInt(quote.operatorFee.lamports) !== price * BigInt(quote.operatorFeeBps) / 10000n ||
      BigInt(quote.minimumSellerNet.lamports) !== result.sellerNetLamports)
    throw new WalletError("PRICE_CHANGED", "The listing payout changed. Review a fresh quote.");
  return result;
}
