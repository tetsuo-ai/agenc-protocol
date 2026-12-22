import { describe, expect, it, vi } from "vitest";
import {
  addPrice,
  centsToLamports,
  decodePythPrice,
  type HourPrices,
  incomingPrice,
  lamportsToCents,
  outgoingPrice,
  pricesOfDay,
  pythPrice,
  PYTH_RECEIVER_PROGRAM,
  PYTH_SOL_USD_FEED_ID,
} from "../src/pricing.js";

// The SOL/USD price account, read from mainnet on 2026-11-14 (publish time
// 1794684239, price 71.64297517).
const ACCOUNT = Buffer.from(
  "IvEjY51+9M1gMUcENA3t3zcf1CRyFI8kjp0abRpesqw6zYt/1dayQwHvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1bS2BBqsBAAAAYaU9AAAAAAD4////T7X4agAAAABOtfhqAAAAAJBN1a8BAAAAp4YeAAAAAADRJPsbAAAAAAA=",
  "base64",
);
const PUBLISHED = 1_794_684_239;

describe("the on-chain price", () => {
  it("decodes a real price account", () => {
    const price = decodePythPrice(ACCOUNT, {
      feedIdHex: PYTH_SOL_USD_FEED_ID,
      nowSecs: PUBLISHED + 30,
    });
    expect(price).toBeCloseTo(71.64297517, 6);
  });

  it("bypasses the display cache when a quote needs a fresh price", async () => {
    const account = { owner: PYTH_RECEIVER_PROGRAM, data: ACCOUNT, lamports: 1n };
    let raw: typeof account | null = account;
    const source = pythPrice({ readRawAccount: async () => raw }, { now: () => PUBLISHED * 1000 });
    expect(await source.solUsd()).toBeGreaterThan(0);
    raw = null;
    expect(await source.solUsd()).toBeGreaterThan(0);
    expect(await source.solUsd({ fresh: true })).toBeNull();
    raw = account;
    expect(await source.solUsd({ fresh: true })).toBeGreaterThan(0);
  });

  it("is as old as the chain's clock says, not as a computer's that stood still", async () => {
    const price = (chainSecs: number | null, computerSecs: number) => {
      vi.setSystemTime(computerSecs * 1000);
      return pythPrice({
        readRawAccount: async () => ({ owner: PYTH_RECEIVER_PROGRAM, data: ACCOUNT, lamports: 1n }),
        clusterTime: async () => { if (chainSecs === null) throw new Error("no answer"); return chainSecs; },
      }).solUsd({ fresh: true });
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // The computer slept for three hours, and its clock with it.
      expect(await price(PUBLISHED + 5, PUBLISHED - 3 * 3600)).toBeCloseTo(71.64297517, 6);
      // Such a clock does not make an old price a current one either.
      expect(await price(PUBLISHED + 16 * 60, PUBLISHED + 5)).toBeNull();
      // Without an answer from the chain this computer's clock counts, as before.
      expect(await price(null, PUBLISHED + 5)).toBeCloseTo(71.64297517, 6);
      expect(await price(null, PUBLISHED - 3 * 3600)).toBeNull();
      expect(await price(null, PUBLISHED + 16 * 60)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("refuses a stale price", () => {
    expect(
      decodePythPrice(ACCOUNT, { feedIdHex: PYTH_SOL_USD_FEED_ID, nowSecs: PUBLISHED + 16 * 60 }),
    ).toBeNull();
  });

  it("refuses another feed, another account type and truncated data", () => {
    expect(
      decodePythPrice(ACCOUNT, { feedIdHex: "00".repeat(32), nowSecs: PUBLISHED }),
    ).toBeNull();
    const wrongType = Buffer.from(ACCOUNT);
    wrongType[0] = wrongType[0]! ^ 0xff;
    expect(
      decodePythPrice(wrongType, { feedIdHex: PYTH_SOL_USD_FEED_ID, nowSecs: PUBLISHED }),
    ).toBeNull();
    expect(
      decodePythPrice(ACCOUNT.subarray(0, 60), { feedIdHex: PYTH_SOL_USD_FEED_ID, nowSecs: PUBLISHED }),
    ).toBeNull();
  });

  it("converts both ways and rounds a cap up", () => {
    expect(lamportsToCents(1_000_000_000n, 100)).toBe(10_000);
    expect(lamportsToCents(1_000_000_000n, null)).toBeNull();
    expect(centsToLamports(20, 100)).toBe(2_000_000n);
    expect(centsToLamports(1, 71.64297517)).toBe(139_582n);
    expect(centsToLamports(-5, 100)).toBe(0n);
  });
});

describe("the prices of the last day", () => {
  const NOW = 1_800_000_000_000, HOUR = 3_600_000;
  /** Both clocks, `hours` later. */
  const at = (hours: number) => [NOW + hours * HOUR, NOW + hours * HOUR] as const;
  /** One price an hour. */
  const read = (...prices: number[]) => prices.reduce<HourPrices[]>((rows, price, hour) => addPrice(rows, price, ...at(hour)) ?? rows, []);

  it("weigh what leaves at 80 % of the highest at least, and what comes in at 125 % of the lowest at most", () => {
    const rows = read(100, 96, 104);
    // Usual moves change nothing.
    expect([outgoingPrice(90, rows), incomingPrice(110, rows)]).toEqual([90, 110]);
    expect(outgoingPrice(1.05, rows)).toBeCloseTo(83.2, 6);
    expect(incomingPrice(1.05, rows)).toBe(1.05);
    expect(outgoingPrice(9_000, rows)).toBe(9_000);
    expect(incomingPrice(9_000, rows)).toBe(120);
    // Without any to compare with, the price is what it is.
    expect([outgoingPrice(70, []), incomingPrice(70, [])]).toEqual([70, 70]);
  });

  it("are kept by the hour and forgotten after a day", () => {
    const rows = read(...Array.from({ length: 30 }, (_, hour) => 100 + hour));
    expect(rows.map(row => row.high)).toEqual(Array.from({ length: 24 }, (_, i) => 106 + i));
    // Within the hour only a new highest or lowest is worth storing.
    expect(addPrice(rows, 129.1, ...at(29.5))).toBeNull();
    expect(addPrice(rows, 140, ...at(29.5))!.at(-1)).toMatchObject({ high: 140, low: 129 });
    expect(addPrice(rows, 90, ...at(29.5))!.at(-1)).toMatchObject({ high: 129, low: 90 });
    expect(pricesOfDay(rows, ...at(29 + 24))).toEqual([]);
  });

  it.each([["this computer's clock", 900, 0], ["the chain's clock", 0, 900]])("are not forgotten when only %s moves", (_which, computer, chain) => {
    const clocks = [NOW + computer * HOUR, NOW + chain * HOUR] as const;
    expect(pricesOfDay(read(100), ...clocks)).toHaveLength(1);
    // Nor does it begin another hour.
    expect(addPrice(read(100), 1.05, ...clocks)).toMatchObject([{ high: 100, low: 1.05 }]);
  });

  it("follow this computer's clock while nobody has read the chain's", () => {
    const rows = addPrice([], 100, NOW, null)!;
    expect(rows).toEqual([{ at: NOW, chainAt: 0, high: 100, low: 100 }]);
    expect(addPrice(rows, 90, NOW + HOUR, null)).toHaveLength(2);
    // Read meanwhile, the chain's clock has no say about a price from before.
    expect(pricesOfDay(rows, NOW + 23 * HOUR, NOW)).toHaveLength(1);
    expect(pricesOfDay(rows, NOW + 24 * HOUR, NOW)).toEqual([]);
    // One it does know is weighed without it, and keeps its date.
    expect(pricesOfDay(read(100), NOW + HOUR, null)).toEqual(read(100));
  });

  it("go after a day too when their clock was ahead", () => {
    const rows = addPrice([{ at: NOW + 900 * HOUR, chainAt: NOW, high: 100, low: 100 }], 100, ...at(0.5))!;
    expect(rows).toEqual([{ at: NOW + 0.5 * HOUR, chainAt: NOW, high: 100, low: 100 }]);
    expect(addPrice(rows, 100, ...at(0.6))).toBeNull();
    expect(pricesOfDay(rows, ...at(24))).toHaveLength(1);
    expect(pricesOfDay(rows, ...at(24.5))).toEqual([]);
  });
});
