import { describe, it, expect } from "vitest";
import {
  randomId32,
  sha256,
  descriptionHash,
  LISTING_NAME_BYTES,
  LISTING_CATEGORY_BYTES,
  LISTING_TAGS_BYTES,
  encodeListingName,
  decodeListingName,
  listingNameByteBudget,
  encodeListingCategory,
  decodeListingCategory,
  encodeListingTags,
  decodeListingTags,
  canonicalJobSpecJson,
  canonicalJobSpecHash,
  assertCanonicalHash32,
} from "../src/values/index.js";
import jobSpecVectors from "./fixtures/job-spec-vectors.json";

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("randomId32", () => {
  it("returns 32 bytes", () => {
    const id = randomId32();
    expect(id).toBeInstanceOf(Uint8Array);
    expect(id.length).toBe(32);
  });

  it("returns fresh CSPRNG output on every call", () => {
    // Two 32-byte CSPRNG draws colliding (or coming back all-zero) has
    // probability ~2^-256 — a failure here means the RNG is not being used.
    const a = randomId32();
    const b = randomId32();
    expect(toHex(a)).not.toBe(toHex(b));
    expect(a.some((byte) => byte !== 0)).toBe(true);
  });
});

describe("sha256", () => {
  // FIPS 180-4 / NIST reference vectors.
  it("matches the known digest of the empty string", async () => {
    expect(toHex(await sha256(""))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(toHex(await sha256(new Uint8Array(0)))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it('matches the known digest of "abc"', async () => {
    expect(toHex(await sha256("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("UTF-8 encodes string input (string and byte forms agree)", async () => {
    const text = "héllo wörld";
    const viaString = await sha256(text);
    const viaBytes = await sha256(new TextEncoder().encode(text));
    expect(viaString.length).toBe(32);
    expect(toHex(viaString)).toBe(toHex(viaBytes));
  });

  it("does NOT Unicode-normalize string input", async () => {
    const composed = "café"; // café, NFC
    const decomposed = "café"; // cafe + combining acute, NFD
    expect(toHex(await sha256(composed))).not.toBe(toHex(await sha256(decomposed)));
  });
});

describe("assertCanonicalHash32", () => {
  it("accepts only an exact nonzero 32-byte commitment", () => {
    expect(() => assertCanonicalHash32(new Uint8Array(32).fill(1))).not.toThrow();
    expect(() => assertCanonicalHash32(new Uint8Array(31))).toThrow(
      /exactly 32 bytes/,
    );
    expect(() => assertCanonicalHash32(new Uint8Array(33))).toThrow(
      /exactly 32 bytes/,
    );
    expect(() => assertCanonicalHash32(new Uint8Array(32))).toThrow(
      /all zeroes/,
    );
  });
});

describe("descriptionHash", () => {
  it("hashes composed and decomposed accents identically (NFC rule)", async () => {
    const composed = "café résumé";
    const decomposed = "café résumé";
    // Sanity: NFC genuinely changes the bytes of the decomposed form.
    expect(decomposed).not.toBe(composed);
    expect(decomposed.normalize("NFC")).toBe(composed);
    const a = await descriptionHash(composed);
    const b = await descriptionHash(decomposed);
    expect(a.length).toBe(32);
    expect(toHex(a)).toBe(toHex(b));
  });

  it("equals sha256(utf8(nfc(text))) exactly", async () => {
    const decomposed = "Angélique"; // NFD input
    expect(toHex(await descriptionHash(decomposed))).toBe(
      toHex(await sha256("Angélique")),
    );
    // ...and differs from hashing the un-normalized bytes directly.
    expect(toHex(await descriptionHash(decomposed))).not.toBe(
      toHex(await sha256(decomposed)),
    );
  });

  it("treats URIs as plain strings under the same convention", async () => {
    const uri = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    expect(toHex(await descriptionHash(uri))).toBe(toHex(await sha256(uri)));
  });
});

describe("listing name codec", () => {
  it("round-trips and NUL-pads to exactly 32 bytes", () => {
    const encoded = encodeListingName("translation-service");
    expect(encoded.length).toBe(LISTING_NAME_BYTES);
    expect(encoded[18]).not.toBe(0); // last content byte
    expect(encoded.subarray(19).every((b) => b === 0)).toBe(true); // padding
    expect(decodeListingName(encoded)).toBe("translation-service");
  });

  it("encodes the empty string as all-NUL and decodes it back", () => {
    const encoded = encodeListingName("");
    expect(encoded.every((b) => b === 0)).toBe(true);
    expect(decodeListingName(encoded)).toBe("");
  });

  it("accepts exactly 32 UTF-8 bytes and rejects 33", () => {
    expect(decodeListingName(encodeListingName("a".repeat(32)))).toBe("a".repeat(32));
    expect(() => encodeListingName("a".repeat(33))).toThrow(RangeError);
  });

  it("counts multibyte characters by UTF-8 bytes, not code points", () => {
    const sixteenEAcute = "é".repeat(16); // 2 bytes each = 32 bytes
    expect(decodeListingName(encodeListingName(sixteenEAcute))).toBe(sixteenEAcute);
    expect(() => encodeListingName("é".repeat(17))).toThrow(RangeError); // 34 bytes
  });

  it("rejects embedded NUL characters", () => {
    expect(() => encodeListingName("bad\u0000name")).toThrow(TypeError);
  });

  it("decoder rejects wrong-length input", () => {
    expect(() => decodeListingName(new Uint8Array(31))).toThrow(RangeError);
    expect(() => decodeListingName(new Uint8Array(33))).toThrow(RangeError);
  });

  it("decoder rejects malformed UTF-8", () => {
    const bytes = new Uint8Array(LISTING_NAME_BYTES);
    bytes[0] = 0xff; // never valid in UTF-8
    expect(() => decodeListingName(bytes)).toThrow(TypeError);
  });
});

describe("listingNameByteBudget", () => {
  const encodes = (name: string) => {
    try {
      return encodeListingName(name).length === LISTING_NAME_BYTES;
    } catch {
      return false;
    }
  };

  it("counts an empty and a short name", () => {
    expect(listingNameByteBudget("")).toEqual({ used: 0, remaining: 32 });
    expect(listingNameByteBudget("translation")).toEqual({ used: 11, remaining: 21 });
  });

  it("leaves nothing at 32 ASCII bytes and is one over at 33", () => {
    expect(listingNameByteBudget("x".repeat(32))).toEqual({ used: 32, remaining: 0 });
    expect(listingNameByteBudget("x".repeat(33))).toEqual({ used: 33, remaining: -1 });
  });

  it("counts an emoji that ends at the boundary, crosses it or stands beyond it", () => {
    // U+1F600 is one character, two UTF-16 units and four UTF-8 bytes.
    expect(listingNameByteBudget("x".repeat(28) + "\u{1F600}")).toEqual({ used: 32, remaining: 0 });
    expect(listingNameByteBudget("x".repeat(28) + "\u{1F600}x")).toEqual({ used: 33, remaining: -1 });
    expect(listingNameByteBudget("x".repeat(29) + "\u{1F600}")).toEqual({ used: 33, remaining: -1 });
    expect(listingNameByteBudget("x".repeat(32) + "\u{1F600}")).toEqual({ used: 36, remaining: -4 });
  });

  it("has room left exactly for the names that the encoder accepts", () => {
    for (const unit of ["x", "\u00e9", "\u20ac", "\u{1F600}"]) {
      for (let count = 0; count <= 40; count += 1) {
        const name = unit.repeat(count);
        expect(listingNameByteBudget(name).remaining >= 0, `${count} x ${unit}`).toBe(encodes(name));
      }
    }
  });
});

describe("listing category codec", () => {
  it("round-trips lowercase-kebab categories", () => {
    for (const category of ["code-generation", "translation", "nlp", "web3"]) {
      const encoded = encodeListingCategory(category);
      expect(encoded.length).toBe(LISTING_CATEGORY_BYTES);
      expect(decodeListingCategory(encoded)).toBe(category);
    }
  });

  it("rejects non-kebab categories with TypeError", () => {
    for (const bad of ["NLP", "two--dashes", "-leading", "trailing-", "", "with space", "café"]) {
      expect(() => encodeListingCategory(bad), bad).toThrow(TypeError);
    }
  });

  it("rejects oversize kebab categories with RangeError", () => {
    expect(() => encodeListingCategory("a".repeat(33))).toThrow(RangeError);
  });

  it("decodes all-NUL (unset) as the empty string", () => {
    expect(decodeListingCategory(new Uint8Array(LISTING_CATEGORY_BYTES))).toBe("");
  });

  it("decoder rejects non-kebab on-chain values", () => {
    const bytes = new Uint8Array(LISTING_CATEGORY_BYTES);
    bytes.set(new TextEncoder().encode("Not-Kebab"));
    expect(() => decodeListingCategory(bytes)).toThrow(TypeError);
    expect(() => decodeListingCategory(new Uint8Array(16))).toThrow(RangeError);
  });
});

describe("listing tags codec", () => {
  it("round-trips a tag list, comma-joined and padded to 64 bytes", () => {
    const tags = ["english-to-french", "docs", "v2"];
    const encoded = encodeListingTags(tags);
    expect(encoded.length).toBe(LISTING_TAGS_BYTES);
    const joined = "english-to-french,docs,v2";
    expect(new TextDecoder().decode(encoded.subarray(0, joined.length))).toBe(joined);
    expect(encoded.subarray(joined.length).every((b) => b === 0)).toBe(true);
    expect(decodeListingTags(encoded)).toEqual(tags);
  });

  it("encodes [] as all-NUL and decodes all-NUL as []", () => {
    const encoded = encodeListingTags([]);
    expect(encoded.every((b) => b === 0)).toBe(true);
    expect(decodeListingTags(new Uint8Array(LISTING_TAGS_BYTES))).toEqual([]);
  });

  it("accepts a joined encoding of exactly 64 bytes and rejects 65", () => {
    const exact = ["a".repeat(31), "b".repeat(32)]; // 31 + 1 + 32 = 64
    expect(decodeListingTags(encodeListingTags(exact))).toEqual(exact);
    expect(() => encodeListingTags(["a".repeat(32), "b".repeat(32)])).toThrow(RangeError);
  });

  it("rejects invalid tags with TypeError", () => {
    for (const bad of [["UPPER"], ["ok", "not ok"], [""], ["double--dash"], ["comma,inside"]]) {
      expect(() => encodeListingTags(bad), JSON.stringify(bad)).toThrow(TypeError);
    }
  });

  it("decoder rejects wrong length and non-kebab tokens", () => {
    expect(() => decodeListingTags(new Uint8Array(32))).toThrow(RangeError);
    const bytes = new Uint8Array(LISTING_TAGS_BYTES);
    bytes.set(new TextEncoder().encode("good,BAD"));
    expect(() => decodeListingTags(bytes)).toThrow(TypeError);
  });
});

describe("canonicalJobSpecJson (json-stable-v1 canonicalization)", () => {
  it("sorts object keys: {b:2,a:1} serializes to {\"a\":1,\"b\":2}", () => {
    expect(canonicalJobSpecJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });

  it("orders the key set {z, I, U+0130} as I, z, U+0130 (plain JS string comparison)", () => {
    // UTF-16 code units: "I" = 0x49 < "z" = 0x7a < "İ" (İ) = 0x130.
    // A locale-aware or case-insensitive sort would order these differently.
    expect(canonicalJobSpecJson({ z: 1, I: 2, "İ": 3 })).toBe(
      '{"I":2,"z":1,"İ":3}',
    );
  });

  it("sorts keys recursively while arrays keep order", () => {
    expect(canonicalJobSpecJson({ b: [{ y: 2, x: 1 }, 3, 1], a: { d: 4, c: 3 } })).toBe(
      '{"a":{"c":3,"d":4},"b":[{"x":1,"y":2},3,1]}',
    );
  });

  it("preserves prototype-shaped JSON keys without mutating object prototypes", () => {
    const hostile = JSON.parse(
      '{"prototype":"tail","__proto__":{"polluted":true},"constructor":"middle"}',
    ) as Record<string, unknown>;
    expect(canonicalJobSpecJson(hostile)).toBe(
      '{"__proto__":{"polluted":true},"constructor":"middle","prototype":"tail"}',
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("drops object properties whose value is undefined", () => {
    expect(canonicalJobSpecJson({ a: 1, b: undefined, c: null })).toBe('{"a":1,"c":null}');
  });

  it("serializes undefined array elements as null (JSON.stringify parity)", () => {
    expect(canonicalJobSpecJson([1, undefined, 2])).toBe("[1,null,2]");
  });

  it("passes null, booleans, strings, and finite numbers through unchanged", () => {
    expect(canonicalJobSpecJson([null, true, false, "s", 0, -1.5, 1e21])).toBe(
      '[null,true,false,"s",0,-1.5,1e+21]',
    );
  });

  it("does NOT Unicode-normalize strings", () => {
    expect(canonicalJobSpecJson({ a: "café" })).toBe('{"a":"café"}');
    expect(canonicalJobSpecJson({ a: "café" })).not.toBe(
      canonicalJobSpecJson({ a: "café" }),
    );
  });

  it("rejects non-finite numbers anywhere in the tree with TypeError", () => {
    expect(() => canonicalJobSpecJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJobSpecJson({ a: [1, Number.POSITIVE_INFINITY] })).toThrow(TypeError);
    expect(() => canonicalJobSpecJson({ a: { b: Number.NEGATIVE_INFINITY } })).toThrow(TypeError);
  });

  it("rejects non-JSON values (bigint, function, root undefined) with TypeError", () => {
    expect(() => canonicalJobSpecJson({ a: 1n })).toThrow(TypeError);
    expect(() => canonicalJobSpecJson({ a: () => 1 })).toThrow(TypeError);
    expect(() => canonicalJobSpecJson(undefined)).toThrow(TypeError);
  });
});

describe("canonicalJobSpecHash", () => {
  it("returns matching 32-byte digest and lowercase hex", async () => {
    const { bytes, hex } = await canonicalJobSpecHash({ b: 2, a: 1 });
    expect(bytes.length).toBe(32);
    expect(hex).toBe(toHex(bytes));
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
    // Hash of the canonical serialization, independently computed.
    expect(hex).toBe(toHex(await sha256('{"a":1,"b":2}')));
  });

  it("is key-order independent but value-sensitive", async () => {
    const a = await canonicalJobSpecHash({ x: 1, y: [true, null] });
    const b = await canonicalJobSpecHash({ y: [true, null], x: 1 });
    const c = await canonicalJobSpecHash({ y: [null, true], x: 1 });
    expect(a.hex).toBe(b.hex);
    expect(a.hex).not.toBe(c.hex);
  });

  describe("cross-implementation vectors from the kit CLI (agenc-marketplace job-spec create)", () => {
    for (const vector of jobSpecVectors.vectors) {
      it(`${vector.name}: hash matches envelope.integrity.payloadHash`, async () => {
        const { hex } = await canonicalJobSpecHash(vector.payload as unknown);
        expect(hex).toBe(vector.expectedHex);
      });
    }

    it("covers all four required vector categories", () => {
      expect(jobSpecVectors.vectors.map((v) => v.name)).toEqual([
        "simple-ascii-description",
        "key-order-scrambled",
        "non-ascii-accented-description",
        "optional-fields-present",
      ]);
    });
  });
});
