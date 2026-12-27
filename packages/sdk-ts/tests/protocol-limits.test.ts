import { describe, expect, it } from "vitest";
import {
  DISPUTE_SAFE_MAX_WORKERS,
  MAX_REVIEW_WINDOW_SECS,
  creatorReviewWindowParts,
} from "../src/values/index.js";

describe("protocol limits", () => {
  it("exports the revision-5 dispute-safe worker cap", () => {
    expect(DISPUTE_SAFE_MAX_WORKERS).toBe(4);
  });
});

describe("creatorReviewWindowParts", () => {
  it.each([
    [1, { days: 0, hours: 0, minutes: 0, seconds: 1 }],
    [59, { days: 0, hours: 0, minutes: 0, seconds: 59 }],
    [3_600, { days: 0, hours: 1, minutes: 0, seconds: 0 }],
    [86_399, { days: 0, hours: 23, minutes: 59, seconds: 59 }],
    [90_061, { days: 1, hours: 1, minutes: 1, seconds: 1 }],
    [604_800, { days: 7, hours: 0, minutes: 0, seconds: 0 }],
  ])("splits %i seconds, given as a number or a bigint", (secs, parts) => {
    expect(creatorReviewWindowParts(secs)).toEqual(parts);
    expect(creatorReviewWindowParts(BigInt(secs))).toEqual(parts);
  });

  it.each([0, -1, 604_801, 0n, MAX_REVIEW_WINDOW_SECS + 1n])(
    "throws a RangeError for %s seconds",
    (secs) => {
      expect(() => creatorReviewWindowParts(secs)).toThrow(RangeError);
      expect(() => creatorReviewWindowParts(secs)).toThrow(
        "creatorReviewWindowParts: reviewWindowSecs must be 1 to 604800 seconds",
      );
    },
  );

  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "throws a RangeError for %s, which is not a whole number",
    (secs) => {
      expect(() => creatorReviewWindowParts(secs)).toThrow(RangeError);
    },
  );
});
