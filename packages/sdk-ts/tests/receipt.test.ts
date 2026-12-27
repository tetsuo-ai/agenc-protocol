import { describe, expect, it } from "vitest";
import { settlementReceiptUrl, settlementReceiptUrls } from "../src/receipt.js";

const SIGNATURE =
  "XB6kqfYbKb9agso1Xfi8jsE1PX5JjbcnV58urD5MfZaPsXBTFHhXRLxHj7B64ogYj6pAsVoKJassXf4safQzgUR";

describe("settlementReceiptUrl", () => {
  it("builds the canonical hosted receipt URL", () => {
    expect(settlementReceiptUrl(SIGNATURE)).toBe(
      `https://agenc.ag/receipt/${SIGNATURE}`,
    );
  });

  it("supports another node's receipt surface via baseUrl", () => {
    expect(
      settlementReceiptUrl(SIGNATURE, "https://example-node.dev/receipt/"),
    ).toBe(`https://example-node.dev/receipt/${SIGNATURE}`);
    expect(
      settlementReceiptUrl(
        SIGNATURE,
        `https://example-node.dev/receipt${"/".repeat(100_000)}`,
      ),
    ).toBe(`https://example-node.dev/receipt/${SIGNATURE}`);
  });

  it("rejects values that are not base58 transaction signatures", () => {
    expect(() => settlementReceiptUrl("not-a-signature!")).toThrow(
      /base58 transaction signature/,
    );
    expect(() => settlementReceiptUrl("")).toThrow(
      /base58 transaction signature/,
    );
  });
});

describe("settlementReceiptUrls", () => {
  const SECOND = SIGNATURE.replace("XB6", "XB7");
  const THIRD = SIGNATURE.replace("XB6", "xb6");

  it("keeps the first occurrence of each trimmed signature, in order", () => {
    const history = [
      SECOND,
      ` ${SIGNATURE}\n`,
      SIGNATURE,
      SECOND,
      `\t${THIRD}`,
    ];
    const before = [...history];
    expect(settlementReceiptUrls(history)).toEqual([
      settlementReceiptUrl(SECOND),
      settlementReceiptUrl(SIGNATURE),
      settlementReceiptUrl(THIRD),
    ]);
    expect(history).toEqual(before);
  });

  it("returns a new empty list for an empty history", () => {
    const none = settlementReceiptUrls([]);
    expect(none).toEqual([]);
    expect(settlementReceiptUrls([])).not.toBe(none);
  });

  it("builds every link on a custom base that ends in a slash", () => {
    expect(
      settlementReceiptUrls(
        [SIGNATURE, SECOND, SIGNATURE],
        "https://example-node.dev/receipt/",
      ),
    ).toEqual([
      `https://example-node.dev/receipt/${SIGNATURE}`,
      `https://example-node.dev/receipt/${SECOND}`,
    ]);
  });

  it("names the position of an invalid signature instead of skipping it", () => {
    const tooShort = SIGNATURE.slice(0, 63);
    for (const invalid of ["not-a-signature!", "", "  ", tooShort]) {
      expect(() =>
        settlementReceiptUrls([SIGNATURE, SIGNATURE, invalid, SECOND]),
      ).toThrow(/base58 transaction signature \(index 2\)$/);
    }
    expect(() => settlementReceiptUrls(new Array<string>(1))).toThrow(
      /\(index 0\)$/,
    );
  });

  it("is exported from the package root", async () => {
    const root = await import("../src/index.js");
    expect(typeof root.settlementReceiptUrls).toBe("function");
    expect(root.settlementReceiptUrls).toBe(settlementReceiptUrls);
  });
});
