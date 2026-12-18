import { describe, expect, it } from "vitest";
import {
  exactAmount,
  formatDuration,
  formatMoney,
  formatSol,
  formatUsd,
  formatWait,
  trimTrailingZeros,
  USDC_MINT,
} from "../src/client/format.js";
import { createLineReader } from "../src/client/socket-client.js";

describe("money and time in plain words", () => {
  it("keeps every significant SOL and USDC digit, including the sign and whole zeros, and at least two USDC decimals", () => {
    for (const [raw, sol, usdc] of [
      ["0", "0", "0.00"],
      ["-0", "-0", "-0.00"],
      ["000000000000", "000", "000000.00"],
      ["1", "0.000000001", "0.000001"],
      ["47500", "0.0000475", "0.0475"],
      ["950000", "0.00095", "0.95"],
      ["1000000", "0.001", "1.00"],
      ["1200000", "0.0012", "1.20"],
      ["30210791", "0.030210791", "30.210791"],
      ["1000000000", "1", "1000.00"],
      ["-1234005000", "-1.234005", "-1234.005"],
      ["1000000100", "1.0000001", "1000.0001"],
      ["18446744073709551615", "18446744073.709551615", "18446744073709.551615"],
    ] as const) {
      expect(exactAmount({ lamports: raw, usdCents: null })).toBe(sol + " SOL");
      expect(exactAmount({ units: raw, mint: USDC_MINT, decimals: 6, lamports: "0", usdCents: null })).toBe(usdc + " USDC");
    }
  });

  it("formats a run of 100,000 zeros promptly, also when a significant digit follows", () => {
    const zeros = "0".repeat(100_000);
    const start = performance.now();
    for (const tail of ["", "1"]) {
      const lamports = zeros + tail;
      const amount = { lamports, usdCents: null };
      expect(exactAmount(amount)).toBe(lamports.slice(0, -9) + (tail ? ".000000001 SOL" : " SOL"));
      expect(exactAmount({ ...amount, mint: USDC_MINT, decimals: 6 })).toBe(
        lamports.slice(0, -6) + (tail ? ".000001 USDC" : ".00 USDC"),
      );
    }
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("scans 100,000 zeros even when the fraction ends in a nonzero digit", () => {
    const zeros = "0".repeat(100_000);
    const start = performance.now();
    expect(trimTrailingZeros(zeros)).toBe("");
    expect(trimTrailingZeros("1" + zeros)).toBe("1");
    expect(trimTrailingZeros(zeros + "1")).toBe(zeros + "1");
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("writes dollars", () => {
    expect(formatUsd(142)).toBe("$1.42");
    expect(formatUsd(5)).toBe("$0.05");
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.4)).toBe("less than $0.01");
    expect(formatUsd(199.6)).toBe("$2.00");
    expect(formatUsd(123_456_789)).toBe("$1,234,567.89");
    expect(formatUsd(10_000_000)).toBe("$100,000.00");
    expect(formatUsd(Number.MAX_VALUE)).toBe("$1.7,976,931,348,623,156e+306.00");
    expect(formatUsd(-250)).toBe("-$2.50");
  });

  it("writes SOL without trailing zeros", () => {
    expect(formatSol(5_000_000n)).toBe("0.005 SOL");
    expect(formatSol("1000000000")).toBe("1 SOL");
    expect(formatSol(1_234_567_891n)).toBe("1.234568 SOL");
    expect(formatSol(999_999_999n)).toBe("1 SOL");
    expect(formatSol("not a number")).toBe("0 SOL");
  });

  it("prefers dollars and falls back to SOL", () => {
    expect(formatMoney({ lamports: "2000000", usdCents: 20 })).toBe("$0.20");
    expect(formatMoney({ lamports: "2000000", usdCents: null })).toBe("0.002 SOL");
  });

  it("writes waits and durations", () => {
    expect(formatWait(10_000, 0)).toBe("any moment now");
    expect(formatWait(8 * 60_000, 0)).toBe("in 8 minutes");
    expect(formatWait(3 * 3_600_000, 0)).toBe("in 3 hours");
    expect(formatDuration(3_600)).toBe("an hour");
    expect(formatDuration(86_400)).toBe("24 hours");
    expect(formatDuration(3 * 86_400)).toBe("3 days");
  });
});

describe("the line reader", () => {
  it("joins lines split across chunks and keeps several in one chunk apart", () => {
    const lines: string[] = [];
    const read = createLineReader((line) => lines.push(line), () => lines.push("OVERFLOW"));
    read(Buffer.from('{"a":'));
    read(Buffer.from('1}\n{"b":2}\n{"c"'));
    read(Buffer.from(":3}\n"));
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it("refuses a frame that never ends", () => {
    let overflowed = false;
    const read = createLineReader(() => {}, () => {
      overflowed = true;
    });
    read(Buffer.alloc(1024 * 1024 + 1, 0x61));
    expect(overflowed).toBe(true);
  });
});
