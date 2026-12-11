// 0.1.31: the waits between the looks the wallet takes by itself for a delivery it could not read, per job and delivery.
import { describe, expect, it } from "vitest";
import {
  DELIVERY_DAILY_WAIT_MS, DELIVERY_FIRST_WAIT_MS, DELIVERY_LONGEST_WAIT_MS, DELIVERY_MISSES_BEFORE_DAILY,
  DELIVERY_UNREACHABLE_LONGEST_WAIT_MS, DELIVERY_UNREACHABLE_SOON_LOOKS, DeliveryLooks,
} from "../src/delivery-looks.js";

const HASH = "ab".repeat(32);
// The wallet's keys: the job and its delivery pointer, never the fingerprint alone.
const JOB_A = `job_a:${HASH}:cG9pbnRlcg==`;
const JOB_B = `job_b:${HASH}:cG9pbnRlcg==`;
const MIN = 60_000;
const START = 1_800_000_000_000;

/** Notes `count` looks in a row, each at the first moment it may: the moment of the last one. */
function inARow(looks: DeliveryLooks, key: string, count: number, from: number, look: "missing" | "unreachable" = "missing"): number {
  let now = from;
  for (let i = 0; i < count; i++) {
    expect(looks.due(key, now)).toBe(true);
    looks.note(key, look, now);
    if (i < count - 1) now = looks.dueAt(key, now)!;
  }
  return now;
}

describe("delivery looks", () => {
  it("looks at once for a delivery it knows nothing about", () => {
    const looks = new DeliveryLooks();
    expect(looks.due(JOB_A, START)).toBe(true);
    expect(looks.dueAt(JOB_A, START)).toBeUndefined();
    expect(looks.known(JOB_A)).toBe(false);
    expect(looks.misses(JOB_A)).toBe(0);
    expect(looks.daily(JOB_A)).toBe(false);
  });

  it("waits 30 s after a miss, twice as long after each one, never more than an hour, and asks nothing before", () => {
    const looks = new DeliveryLooks();
    let now = START;
    const waits: number[] = [];
    for (let i = 0; i < DELIVERY_MISSES_BEFORE_DAILY - 1; i++) {
      looks.note(JOB_A, "missing", now);
      const next = looks.dueAt(JOB_A, now)!;
      waits.push(next - now);
      // The negative cache: nothing is asked again before the wait is over.
      expect(looks.due(JOB_A, now)).toBe(false);
      expect(looks.due(JOB_A, next - 1)).toBe(false);
      expect(looks.due(JOB_A, next)).toBe(true);
      expect(looks.lookedAt(JOB_A)).toBe(now);
      now = next;
    }
    expect(waits).toEqual([0.5, 1, 2, 4, 8, 16, 32, 60, 60].map(minutes => minutes * MIN));
    expect(Math.max(...waits)).toBe(DELIVERY_LONGEST_WAIT_MS);
    expect(waits[0]).toBe(DELIVERY_FIRST_WAIT_MS);
    expect(looks.misses(JOB_A)).toBe(9);
    expect(looks.daily(JOB_A)).toBe(false);
  });

  it("after 10 looks that found nothing, looks once a day (a delivery published late is still read)", () => {
    const looks = new DeliveryLooks();
    const last = inARow(looks, JOB_A, DELIVERY_MISSES_BEFORE_DAILY, START);
    // The ten looks take about three hours: 0.5 + 1 + 2 + 4 + 8 + 16 + 32 + 60 + 60 minutes of waits.
    expect(last - START).toBe(183.5 * MIN);
    expect(looks.daily(JOB_A)).toBe(true);
    expect(looks.due(JOB_A, last + 60 * MIN)).toBe(false);
    expect(looks.due(JOB_A, last + DELIVERY_DAILY_WAIT_MS - 1)).toBe(false);
    expect(looks.dueAt(JOB_A, last)).toBe(last + DELIVERY_DAILY_WAIT_MS);
    expect(looks.due(JOB_A, last + DELIVERY_DAILY_WAIT_MS)).toBe(true);
    // Still missing a day later: the next look is a day after that.
    looks.note(JOB_A, "missing", last + DELIVERY_DAILY_WAIT_MS);
    expect(looks.dueAt(JOB_A, last + DELIVERY_DAILY_WAIT_MS)).toBe(last + 2 * DELIVERY_DAILY_WAIT_MS);
    // Published meanwhile: the daily look reads it and the delivery is forgotten.
    looks.note(JOB_A, "found", last + 2 * DELIVERY_DAILY_WAIT_MS);
    expect(looks.known(JOB_A)).toBe(false);
  });

  it("asks a place that could not answer again soon, without lengthening the wait for a missing delivery", () => {
    const looks = new DeliveryLooks();
    // Seven misses: the next wait for a missing delivery would be 32 minutes.
    let now = inARow(looks, JOB_A, 7, START);
    expect(looks.dueAt(JOB_A, now)! - now).toBe(32 * MIN);
    // A store error late in a review: asked again after 30 s, then 1, 2, 4 and at most 5 minutes, never an hour.
    now = looks.dueAt(JOB_A, now)!;
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      looks.note(JOB_A, "unreachable", now);
      const next = looks.dueAt(JOB_A, now)!;
      waits.push(next - now);
      now = next;
    }
    expect(waits).toEqual([0.5, 1, 2, 4, 5, 5, 5].map(minutes => minutes * MIN));
    expect(Math.max(...waits)).toBe(DELIVERY_UNREACHABLE_LONGEST_WAIT_MS);
    // It neither adds to the row of misses nor breaks it: the next miss is the eighth.
    expect(looks.misses(JOB_A)).toBe(7);
    looks.note(JOB_A, "missing", now);
    expect(looks.misses(JOB_A)).toBe(8);
    expect(looks.dueAt(JOB_A, now)! - now).toBe(60 * MIN);
  });

  it("a host that never answers is asked every 5 minutes for 12 looks, then less often, then daily", () => {
    const looks = new DeliveryLooks();
    const waits: number[] = [];
    let now = START;
    // 12 looks at most 5 minutes apart, then 9 on the miss ladder (never under 5 minutes), then daily.
    const until = DELIVERY_UNREACHABLE_SOON_LOOKS + DELIVERY_MISSES_BEFORE_DAILY;
    for (let i = 1; i <= until + 1; i++) {
      expect(looks.due(JOB_A, now)).toBe(true);
      looks.note(JOB_A, "unreachable", now);
      expect(looks.daily(JOB_A)).toBe(i >= until);
      const next = looks.dueAt(JOB_A, now)!;
      waits.push(next - now);
      now = next;
    }
    expect(waits).toEqual([0.5, 1, 2, 4, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 8, 16, 32, 60, 60, 24 * 60, 24 * 60].map(minutes => minutes * MIN));
    // The first day: 22 looks in about 4 hours, instead of one every 5 minutes for good (288 a day).
    expect(waits.slice(0, until - 1).reduce((sum, wait) => sum + wait, 0)).toBe(243.5 * MIN);
    // No miss was counted, and an answer starts the waits again from 30 s: the delivery is missing, its first miss.
    expect(looks.misses(JOB_A)).toBe(0);
    looks.note(JOB_A, "missing", now);
    expect(looks.daily(JOB_A)).toBe(false);
    expect(looks.misses(JOB_A)).toBe(1);
    expect(looks.dueAt(JOB_A, now)! - now).toBe(DELIVERY_FIRST_WAIT_MS);
    // A store error after that: asked again after 30 s, the run of errors starts over.
    looks.note(JOB_A, "unreachable", looks.dueAt(JOB_A, now)!);
    expect(looks.daily(JOB_A)).toBe(false);
  });

  it("forgets a delivery that was read, daily looks included", () => {
    const looks = new DeliveryLooks();
    const last = inARow(looks, JOB_A, DELIVERY_MISSES_BEFORE_DAILY, START);
    expect(looks.daily(JOB_A)).toBe(true);
    looks.note(JOB_A, "found", last);
    expect(looks.known(JOB_A)).toBe(false);
    expect(looks.due(JOB_A, last)).toBe(true);
    expect(looks.size).toBe(0);
  });

  it("the person opening the job looks at once, every time, and the waits start again from 30 s", () => {
    const looks = new DeliveryLooks();
    const last = inARow(looks, JOB_A, DELIVERY_MISSES_BEFORE_DAILY, START);
    const opened = last + 5 * MIN;
    looks.reopen(JOB_A, opened);
    expect(looks.due(JOB_A, opened)).toBe(true);
    expect(looks.daily(JOB_A)).toBe(false);
    looks.note(JOB_A, "missing", opened);
    expect(looks.dueAt(JOB_A, opened)).toBe(opened + DELIVERY_FIRST_WAIT_MS);
    // Opened again two seconds later: it looks again at once.
    looks.reopen(JOB_A, opened + 2_000);
    expect(looks.due(JOB_A, opened + 2_000)).toBe(true);
  });

  it("keeps two jobs delivered with one fingerprint apart, and a new submission starts from nothing", () => {
    const looks = new DeliveryLooks();
    const last = inARow(looks, JOB_A, DELIVERY_MISSES_BEFORE_DAILY, START);
    expect(looks.daily(JOB_A)).toBe(true);
    // Another job with the same fingerprint (on purpose or not) is looked for at once, and on its own waits.
    expect(looks.due(JOB_B, last)).toBe(true);
    looks.note(JOB_B, "missing", last);
    expect(looks.dueAt(JOB_B, last)).toBe(last + DELIVERY_FIRST_WAIT_MS);
    expect(looks.daily(JOB_A)).toBe(true);
    // The same job's next submission: the wallet forgets the looks of the one before.
    looks.forget(JOB_A);
    expect(looks.due(JOB_A, last)).toBe(true);
    expect(looks.known(JOB_A)).toBe(false);
  });

  it("a clock set back does not stretch a wait", () => {
    const looks = new DeliveryLooks();
    const last = inARow(looks, JOB_A, DELIVERY_MISSES_BEFORE_DAILY, START);
    // Set back by an hour: before the last look, so it looks now instead of waiting a day and an hour.
    const back = last - 60 * MIN;
    expect(looks.due(JOB_A, back)).toBe(true);
    expect(looks.dueAt(JOB_A, back)).toBe(back);
    looks.note(JOB_A, "missing", back);
    expect(looks.dueAt(JOB_A, back)).toBe(back + DELIVERY_DAILY_WAIT_MS);
  });

  it("remembers at most 1,000 deliveries, the one looked at longest ago going first", () => {
    const looks = new DeliveryLooks({ maxRemembered: 3 });
    looks.note("job_1:h:d", "missing", START);
    looks.note("job_2:h:d", "missing", START + 1);
    looks.note("job_3:h:d", "missing", START + 2);
    looks.note("job_1:h:d", "missing", START + 3);
    looks.note("job_4:h:d", "missing", START + 4);
    expect(looks.size).toBe(3);
    expect(looks.known("job_2:h:d")).toBe(false);
    expect(looks.known("job_1:h:d")).toBe(true);
    expect(new DeliveryLooks().size).toBe(0);
  });
});
