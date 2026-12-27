import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { admitQuotedService, serviceEconomics } from "../src/service-economics.js";
import { reserveServiceRun, serviceUsage } from "../src/service-usage.js";

const terms = { usdPerSol: 100, minimumMarginCents: 2, marketFeeBps: 501, operatorFeeBps: 1234, modelCapCents: 3 };
describe("service fulfilment", () => {
  it("enforces the first spendable cent after both separately rounded fees and margin", () => {
    const floor = serviceEconomics({ ...terms, priceLamports: 1000000n }).minimumPriceLamports;
    expect(() => serviceEconomics({ ...terms, priceLamports: floor - 1n })).toThrow(/less than one cent/);
    expect(serviceEconomics({ ...terms, priceLamports: floor }).modelBudgetCents).toBe(1);
    expect(serviceEconomics({ ...terms, priceLamports: 1000000n }).modelBudgetCents).toBe(3);
    expect(() => serviceEconomics({ ...terms, priceLamports: floor, usdPerSol: null })).toThrow(/current dollar/);
  });
  it("shows the effective price and shortfall including the fee and both revisions", () => {
    const sale = { mint: "USDC", usdPerSol: 100, minimumModelCents: 3000, marketFeeBps: 500, operatorFeeBps: 0 };
    const minimum = serviceEconomics({ ...sale, priceLamports: 32_000_000n }).minimumPriceLamports;
    expect(minimum).toBe(31_578_947n);
    expect(() => serviceEconomics({ ...sale, priceLamports: 6_500_000n })).toThrow(/31\.578947 USDC.*25\.078947 USDC/);
    expect(() => serviceEconomics({ ...sale, priceLamports: minimum - 1n })).toThrow(/0\.000001 USDC/);
    expect(serviceEconomics({ ...sale, priceLamports: minimum }).modelBudgetCents).toBe(3000);
    expect(() => serviceEconomics({ ...sale, priceLamports: minimum, modelCapCents: 2999 })).toThrow(/limit.*30\.00/);
    const extras = { ...sale, operatorFeeBps: 800, minimumMarginCents: 73 };
    const raised = serviceEconomics({ ...extras, priceLamports: 50_000_000n }).minimumPriceLamports;
    expect(raised).toBeGreaterThan(minimum);
    expect(() => serviceEconomics({ ...extras, priceLamports: raised - 1n })).toThrow(/minimum/i);
    expect(serviceEconomics({ ...extras, priceLamports: raised }).modelBudgetCents).toBe(3000);
  });
  it("quotes the next spendable unit when two rounded fees increase at the same time", () => {
    const sale = { mint: "USDC", usdPerSol: 100, minimumModelCents: 361, marketFeeBps: 500, operatorFeeBps: 5 };
    expect(serviceEconomics({ ...sale, priceLamports: 3_801_999n }).modelBudgetCents).toBe(361);
    expect(() => serviceEconomics({ ...sale, priceLamports: 3_802_000n })).toThrow(/3\.802001 USDC.*0\.000001 USDC/);
    expect(serviceEconomics({ ...sale, priceLamports: 3_802_001n }).modelBudgetCents).toBe(361);
  });
  it("consumes the buyer's versioned C3 payout contract and refuses a changed split", () => {
    const quote = { listingVersion: "7", operator: "operator", operatorFeeBps: 123, marketplaceFeeBps: 500,
      price: { lamports: "3000999" }, operatorFee: { lamports: "36912" }, minimumSellerNet: { lamports: "2814038" } };
    expect(admitQuotedService(quote, 100).modelBudgetCents).toBe(28);
    expect(() => admitQuotedService({ ...quote, operatorFeeBps: 124 }, 100)).toThrow(/payout changed/);
  });
  it("preserves the reservation if one of two paid rounds has incomplete usage", () => {
    const root = mkdtempSync(path.join(tmpdir(), "usage-"));
    const first = reserveServiceRun(root, "task", 3);
    writeFileSync(first, JSON.stringify({ costUsd: 0.012 }));
    expect(serviceUsage(root, "task")).toEqual({ costUsd: 0.012, runs: 1, reservedCents: 3, unknownReservedCents: 0 });
    reserveServiceRun(root, "task", 2);
    expect(serviceUsage(root, "task")).toEqual({ costUsd: null, runs: 2, reservedCents: 5, unknownReservedCents: 2 });
  });
});
