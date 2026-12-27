import { describe, expect, it } from "vitest";
import {
  LISTING_TAGS_BYTES,
  encodeListingTags,
  previewListingTagsSpace,
} from "../src/values/index.js";

describe("previewListingTagsSpace", () => {
  it("reports zero bytes for zero tags", () => {
    expect(previewListingTagsSpace([])).toEqual({
      bytes: 0,
      capacity: LISTING_TAGS_BYTES,
      fits: true,
      remainingBytes: 64,
    });
  });

  it("counts the comma separator for a pair exactly at capacity", () => {
    const tags = ["a".repeat(32), "b".repeat(31)];
    expect(tags.join(",").length).toBe(64);
    expect(previewListingTagsSpace(tags)).toEqual({
      bytes: 64,
      capacity: 64,
      fits: true,
      remainingBytes: 0,
    });
    // Agrees with the encoder, which accepts exactly 64 bytes.
    expect(encodeListingTags(tags).length).toBe(LISTING_TAGS_BYTES);
  });

  it("reports a pair one byte over capacity as not fitting", () => {
    const tags = ["a".repeat(32), "b".repeat(32)];
    expect(previewListingTagsSpace(tags)).toEqual({
      bytes: 65,
      capacity: 64,
      fits: false,
      remainingBytes: -1,
    });
    expect(() => encodeListingTags(tags)).toThrow(RangeError);
  });

  it("measures UTF-8 bytes, not characters, and leaves validation alone", () => {
    // "é" is two UTF-8 bytes; uppercase is not kebab but is still measured.
    expect(previewListingTagsSpace(["é", "B"]).bytes).toBe(4);
    const tags = ["Not Kebab", ""];
    const copy = [...tags];
    expect(previewListingTagsSpace(tags).bytes).toBe(new TextEncoder().encode("Not Kebab,").length);
    expect(tags).toEqual(copy);
  });
});
