import { expect, it } from "vitest";
import { Attendance } from "../src/attendance.js";

function clocks() {
  const clock = { now: 1_800_000_000_000, boot: 50_000 };
  return { clock, here: new Attendance(() => clock.now, () => clock.boot), pass: (ms: number) => { clock.now += ms; clock.boot += ms; } };
}

it("holds for as long as it was given, for that agent only, and ends at once when it is taken back", () => {
  const { here, clock, pass } = clocks();
  expect(here.until("a")).toBeNull();
  here.say("a", 30);
  expect(here.until("a")).toBe(clock.now + 30_000);
  expect(here.until("b")).toBeNull();
  pass(29_999);
  expect(here.until("a")).not.toBeNull();
  here.say("a", 30);
  pass(29_999);
  expect(here.until("a")).not.toBeNull();
  pass(1);
  expect(here.until("a")).toBeNull();
  here.say("a", 30);
  here.say("a", 0);
  expect(here.until("a")).toBeNull();
});

it("holds for the services it names, or for all, and says in one word who is here", () => {
  const { here, pass } = clocks();
  expect([here.word("a"), here.covers("a", "tea")]).toEqual(["", false]);
  here.say("a", 30);
  expect([here.word("a"), here.covers("a", "tea")]).toEqual(["*", true]);
  here.say("a", 30, ["tea", "ink"]);
  expect([here.word("a"), here.covers("a", "tea"), here.covers("a", "salt")]).toEqual(["ink tea", true, false]);
  pass(20_000);
  here.say("a", 30, ["ink", "tea"]);
  expect(here.word("a")).toBe("ink tea");
  pass(30_000);
  expect([here.word("a"), here.covers("a", "tea")]).toEqual(["", false]);
  here.say("a", 30, []);
  expect(here.until("a")).toBeNull();
});

it.each([
  ["the computer's clock went on while its programs stood still", { now: 3 * 3_600_000, boot: 5 }],
  ["only the clock since its start went on", { now: 5, boot: 3 * 3_600_000 }],
  ["somebody set the clock back", { now: -3_600_000, boot: 5 }],
])("ends when %s, and does not come back", (_, by) => {
  const { here, clock, pass } = clocks();
  here.say("a", 90);
  const before = { ...clock };
  clock.now += by.now;
  clock.boot += by.boot;
  expect(here.until("a")).toBeNull();
  Object.assign(clock, before);
  pass(10);
  expect(here.until("a")).toBeNull();
});
