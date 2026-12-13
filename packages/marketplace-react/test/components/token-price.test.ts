import { expect, it } from "vitest";
import { address, none, some } from "@solana/kit";
import { USDC_MINT } from "@tetsuo-ai/marketplace-sdk";
import { formatListingPrice } from "../../src/components/format.js";

it("keeps price and denomination together in checkout", () => {
  const local = address("11111111111111111111111111111111");
  expect(
    formatListingPrice({
      price: 2500000n,
      priceMint: some(address(USDC_MINT)),
    }),
  ).toBe("2.5 USDC");
  expect(formatListingPrice({ price: 2500000000n, priceMint: none() })).toBe(
    "2.5 SOL",
  );
  expect(formatListingPrice({ price: 2500000n, priceMint: some(local) })).toBe(
    "2500000 base units (" + local + ")",
  );
  expect(
    formatListingPrice({
      price: 2500000n,
      priceMint: some(local),
      priceValue: { decimals: 4, mint: local },
    }),
  ).toBe("250 " + local);
});
