import { describe, expect, it } from "vitest";
import { t, type StringCatalog, type StringVars } from "../src/index.js";

describe("string catalog own-key resolution", () => {
  it("ignores catalog keys inherited through the prototype chain", () => {
    const catalog = Object.create({
      "test.inheritedCatalogKey": "inherited catalog value",
    }) as StringCatalog;

    expect(t("test.inheritedCatalogKey", undefined, { catalog })).toBe(
      "test.inheritedCatalogKey",
    );
  });

  it("does not treat Object.prototype constructor as a catalog entry", () => {
    expect(t("constructor", undefined, { catalog: {} })).toBe("constructor");
  });

  it("uses an own constructor key when the catalog provides one", () => {
    expect(
      t("constructor", undefined, {
        catalog: { constructor: "own constructor catalog value" },
      }),
    ).toBe("own constructor catalog value");
  });

  it("ignores variables inherited through the prototype chain", () => {
    const vars = Object.create({ wallet: "inherited wallet" }) as StringVars;

    expect(
      t("test.inheritedVar", vars, {
        catalog: { "test.inheritedVar": "wallet={wallet}" },
      }),
    ).toBe("wallet={wallet}");
  });

  it("does not use the inherited constructor variable", () => {
    expect(
      t("test.inheritedConstructorVar", {}, {
        catalog: {
          "test.inheritedConstructorVar": "constructor={constructor}",
        },
      }),
    ).toBe("constructor={constructor}");
  });

  it("uses an own constructor variable", () => {
    expect(
      t("test.ownConstructorVar", { constructor: "own variable" }, {
        catalog: { "test.ownConstructorVar": "constructor={constructor}" },
      }),
    ).toBe("constructor=own variable");
  });

  it("interpolates zero and empty values", () => {
    expect(
      t(
        "test.emptyValues",
        { zero: 0, empty: "", bigintZero: 0n },
        {
          catalog: {
            "test.emptyValues": "zero={zero};empty={empty};bigintZero={bigintZero}",
          },
        },
      ),
    ).toBe("zero=0;empty=;bigintZero=0");
  });

  it("keeps missing ids and unfilled placeholders literal", () => {
    expect(t("test.missingId")).toBe("test.missingId");
    expect(
      t("test.partialVars", { present: "yes" }, {
        catalog: { "test.partialVars": "{present}:{missing}" },
      }),
    ).toBe("yes:{missing}");
  });
});
