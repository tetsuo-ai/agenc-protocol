// 0.1.31: the waits between the looks the wallet takes by itself for a delivery it could not read, and when they stop.
import { describe, expect, it } from "vitest";
import { DELIVERY_FIRST_WAIT_MS, DELIVERY_LONGEST_WAIT_MS, DELIVERY_MISSES_BEFORE_STOP, DeliveryLooks } from "../src/delivery-looks.js";

const HASH = "ab".repeat(32);
const OTHER = "cd".repeat(32);
const MIN = 60_000;

/** Misses `count` looks in a row, each at the first moment it may: the moment of the last one. */
function missInARow(looks: DeliveryLooks, hash: string, count: number, from: number, look: "missing" | "unreachable" = "missing"): number {
  let now = from;
  for (let i = 0; i < count; i++) {
    expect(looks.due(hash, now)).toBe(true);
    looks.note(hash, look, now);
    if (i < count - 1) now = looks.nextAt(hash) ?? now;
  }
  return now;
}

describe("delivery looks", () => {
  it("looks at once for a delivery it knows nothing about", () => {
    const looks = new DeliveryLooks();
    expect(looks.due(HASH, 0)).toBe(true);
    expect(looks.nextAt(HASH)).toBeUndefined();
    expect(looks.misses(HASH)).toBe(0);
    expect(looks.stopped(HASH)).toBe(false);
  });

  it("waits 30 s after a miss, twice as long after each one, never more than an hour", () => {
    const looks = new DeliveryLooks();
    let now = 1_800_000_000_000;
    const waits: number[] = [];
    for (let i = 0; i < DELIVERY_MISSES_BEFORE_STOP - 1; i++) {
      looks.note(HASH, "missing", now);
      const next = looks.nextAt(HASH)!;
      waits.push(next - now);
      // The negative cache: nothing is asked again before the wait is over.
      expect(looks.due(HASH, now)).toBe(false);
      expect(looks.due(HASH, next - 1)).toBe(false);
      expect(looks.due(HASH, next)).toBe(true);
      now = next;
    }
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000]);
    expect(waits[0]).toBe(DELIVERY_FIRST_WAIT_MS);
    expect(Math.max(...waits)).toBe(DELIVERY_LONGEST_WAIT_MS);
  });

  it("stops after 10 looks that found nothing, about three hours after the first", () => {
    const looks = new DeliveryLooks();
    const start = 1_800_000_000_000;
    const last = missInARow(looks, HASH, DELIVERY_MISSES_BEFORE_STOP, start);
    expect(looks.stopped(HASH)).toBe(true);
    expect(looks.nextAt(HASH)).toBeUndefined();
    expect(looks.misses(HASH)).toBe(DELIVERY_MISSES_BEFORE_STOP);
    expect(Math.round((last - start) / MIN)).toBe(184);
    // Not a day later, not a week later: only the person opening the job (or a new wallet) looks again.
    for (const later of [MIN, 24 * 60 * MIN, 7 * 24 * 60 * MIN]) expect(looks.due(HASH, last + later)).toBe(false);
  });

  it("a store that cannot be reached waits as long, but never stops the looks", () => {
    const looks = new DeliveryLooks();
    const last = missInARow(looks, HASH, 3 * DELIVERY_MISSES_BEFORE_STOP, 0, "unreachable");
    expect(looks.stopped(HASH)).toBe(false);
    expect(looks.nextAt(HASH)! - last).toBe(DELIVERY_LONGEST_WAIT_MS);
    // A mix counts only the misses that found nothing at all.
    const mixed = new DeliveryLooks();
    missInARow(mixed, OTHER, DELIVERY_MISSES_BEFORE_STOP - 1, 0);
    mixed.note(OTHER, "unreachable", mixed.nextAt(OTHER)!);
    expect(mixed.stopped(OTHER)).toBe(false);
    mixed.note(OTHER, "missing", mixed.nextAt(OTHER)!);
    expect(mixed.stopped(OTHER)).toBe(true);
  });

  it("a look that reads the delivery forgets it: a readable delivery is read as before", () => {
    const looks = new DeliveryLooks();
    const last = missInARow(looks, HASH, 4, 0);
    looks.note(HASH, "found", last + 1);
    expect(looks.due(HASH, last + 1)).toBe(true);
    expect(looks.misses(HASH)).toBe(0);
    expect(looks.size).toBe(0);
    // A stopped one too.
    missInARow(looks, HASH, DELIVERY_MISSES_BEFORE_STOP, 0);
    looks.note(HASH, "found", 1);
    expect(looks.due(HASH, 1)).toBe(true);
  });

  it("the person opening the job looks at once, every time, and the waits start again from 30 s", () => {
    const looks = new DeliveryLooks();
    const last = missInARow(looks, HASH, DELIVERY_MISSES_BEFORE_STOP, 0);
    expect(looks.stopped(HASH)).toBe(true);
    // Opened an hour later: a look now.
    const opened = last + 60 * MIN;
    looks.reopen(HASH, opened);
    expect(looks.stopped(HASH)).toBe(false);
    expect(looks.due(HASH, opened)).toBe(true);
    looks.note(HASH, "missing", opened);
    expect(looks.nextAt(HASH)! - opened).toBe(DELIVERY_FIRST_WAIT_MS);
    // Opened again 2 s after that look (Try again): a look at once again, as before 0.1.31.
    looks.reopen(HASH, opened + 2_000);
    expect(looks.due(HASH, opened + 2_000)).toBe(true);
    looks.note(HASH, "missing", opened + 2_000);
    expect(looks.nextAt(HASH)! - (opened + 2_000)).toBe(DELIVERY_FIRST_WAIT_MS);
    // Opening a job whose delivery it knows nothing about changes nothing.
    looks.reopen(OTHER, opened);
    expect(looks.size).toBe(1);
  });

  it("keeps every delivery apart", () => {
    const looks = new DeliveryLooks();
    missInARow(looks, HASH, DELIVERY_MISSES_BEFORE_STOP, 0);
    expect(looks.due(OTHER, 0)).toBe(true);
    looks.note(OTHER, "missing", 0);
    expect(looks.nextAt(OTHER)).toBe(DELIVERY_FIRST_WAIT_MS);
    expect(looks.stopped(HASH)).toBe(true);
    expect(looks.stopped(OTHER)).toBe(false);
  });

  it("remembers at most its limit, dropping the delivery looked at longest ago", () => {
    const looks = new DeliveryLooks({ maxRemembered: 3 });
    const hashes = ["01", "02", "03", "04"].map(byte => byte.repeat(32));
    hashes.forEach((hash, index) => looks.note(hash, "missing", index));
    expect(looks.size).toBe(3);
    expect(looks.due(hashes[0]!, 4)).toBe(true);
    expect(looks.due(hashes[3]!, 4)).toBe(false);
    // A new look moves a delivery to the back of the line.
    looks.note(hashes[1]!, "missing", 10);
    looks.note("05".repeat(32), "missing", 11);
    expect(looks.misses(hashes[1]!)).toBe(2);
    expect(looks.misses(hashes[2]!)).toBe(0);
  });
});
