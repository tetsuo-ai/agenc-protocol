import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JobSpecError, JobSpecUnreachableError } from "@tetsuo-ai/agenc-worker";
import {
  AUTO_TURN_DOWN_MIN_GAP_MS, autoTurnDownGate, judgeOutcome, MAX_KEPT_CHECKS, newWatch, nextCheckDelayMs, probeCandidates,
  recordCheck, type ReadCheck, type ReadOutcome, type ReadWatch,
} from "../src/delivery-readability.js";

const bytes = new TextEncoder().encode("a finished delivery");
const hash = createHash("sha256").update(bytes).digest("hex");
const MIN = 60_000;
const HOUR = 60 * MIN;

describe("what the worker’s own address says", () => {
  const cases: [string, ReadOutcome, string | null, "readable" | "unreadable" | "unknown"][] = [
    ["content that matches its fingerprint", { kind: "bytes", bytes }, hash, "readable"],
    ["content with no fingerprint to check", { kind: "bytes", bytes }, null, "readable"],
    ["content that is not its fingerprint", { kind: "bytes", bytes }, "0".repeat(64), "unreadable"],
    ["an empty body", { kind: "bytes", bytes: new Uint8Array() }, hash, "unreadable"],
    ["an empty body with no fingerprint", { kind: "bytes", bytes: new Uint8Array() }, null, "unreadable"],
    ["404", { kind: "http", status: 404 }, hash, "unreadable"],
    ["410", { kind: "http", status: 410 }, hash, "unreadable"],
    ["403", { kind: "http", status: 403 }, hash, "unknown"],
    ["401", { kind: "http", status: 401 }, hash, "unknown"],
    ["408", { kind: "http", status: 408 }, hash, "unknown"],
    ["429", { kind: "http", status: 429 }, hash, "unknown"],
    ["500", { kind: "http", status: 500 }, hash, "unknown"],
    ["502", { kind: "http", status: 502 }, hash, "unknown"],
    ["503", { kind: "http", status: 503 }, hash, "unknown"],
    ["504", { kind: "http", status: 504 }, hash, "unknown"],
    ["a network error or timeout", { kind: "error" }, hash, "unknown"],
  ];
  it.each(cases)("%s", (_name, outcome, proof, state) => {
    expect(judgeOutcome(outcome, proof).state).toBe(state);
  });
});

describe("a read through the places a delivery may be", () => {
  const asked: string[] = [];
  const reply = (table: Record<string, Uint8Array | Error>) => async (uri: string) => {
    asked.push(uri);
    const answer = table[uri];
    if (answer === undefined) throw Object.assign(new JobSpecError("refused"), { status: 404 });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const none = { state: "unknown" as const, reason: "nothing to ask" };
  const http = (status: number) => Object.assign(status >= 500 ? new JobSpecUnreachableError("busy") : new JobSpecError("refused"), { status });

  it("is readable when any place gives it", async () => {
    expect((await probeCandidates(["https://a/x", "https://b/x"], hash, reply({ "https://a/x": http(404), "https://b/x": bytes }), none)).state).toBe("readable");
  });
  it("is unreadable only when every place gave a definite no", async () => {
    expect((await probeCandidates(["https://a/x", "https://b/x"], hash, reply({ "https://a/x": http(404), "https://b/x": http(410) }), none)).state).toBe("unreadable");
    expect((await probeCandidates(["https://a/x"], hash, reply({ "https://a/x": new Uint8Array() }), none)).state).toBe("unreadable");
    expect((await probeCandidates(["https://a/x"], hash, reply({ "https://a/x": new TextEncoder().encode("another") }), none)).state).toBe("unreadable");
  });
  it("is unknown when a place could not be asked and none gave it", async () => {
    expect((await probeCandidates(["https://a/x", "https://b/x"], hash, reply({ "https://a/x": http(404), "https://b/x": http(503) }), none)).state).toBe("unknown");
    expect((await probeCandidates(["https://a/x"], hash, reply({ "https://a/x": new Error("socket hang up") }), none)).state).toBe("unknown");
    expect((await probeCandidates(["https://a/x"], hash, reply({ "https://a/x": http(403) }), none)).state).toBe("unknown");
  });
  it("says what the caller says when there is no place to ask", async () => {
    expect(await probeCandidates([], hash, reply({}), { state: "unreadable", reason: "none" })).toEqual({ state: "unreadable", reason: "none" });
    expect((await probeCandidates([], hash, reply({}), none)).state).toBe("unknown");
  });
});

describe("when to look again", () => {
  it("looks at once, after 10 minutes, after an hour, then every hour", () => {
    expect([0, 1, 2, 3, 4, 50].map(nextCheckDelayMs)).toEqual([0, 10 * MIN, HOUR, HOUR, HOUR, HOUR]);
  });
  it("sets the next look from each look", () => {
    let watch = newWatch("k");
    const times: number[] = [];
    let at = 1_000_000;
    for (let i = 0; i < 5; i += 1) {
      watch = recordCheck(watch, { at, state: "unreadable", reason: "r" });
      times.push(watch.nextAt - at);
      at = watch.nextAt;
    }
    expect(times).toEqual([10 * MIN, HOUR, HOUR, HOUR, HOUR]);
  });
  it("keeps the fact that a look found it readable when old looks are dropped", () => {
    let watch = recordCheck(newWatch("k"), { at: 1, state: "readable", reason: "r" });
    for (let i = 2; i < MAX_KEPT_CHECKS + 10; i += 1) watch = recordCheck(watch, { at: i, state: "unreadable", reason: "r" });
    expect(watch.checks).toHaveLength(MAX_KEPT_CHECKS);
    expect(watch.checks.some(check => check.state === "readable")).toBe(false);
    expect(watch.everReadable).toBe(true);
  });
});

describe("the gate for turning it down by itself", () => {
  const now = 10 * HOUR;
  const look = (at: number, state: ReadCheck["state"]): ReadCheck => ({ at, chainAt: at, state, reason: "r" });
  const watchOf = (...checks: ReadCheck[]): ReadWatch => checks.reduce(recordCheck, newWatch("k"));
  const base = (over: Partial<Parameters<typeof autoTurnDownGate>[0]> = {}) => ({
    watch: watchOf(look(now - 70 * MIN, "unreadable"), look(now - 10 * MIN, "unreadable")), enabled: true, windowEndsAt: now + 2 * HOUR, now, marginMs: 2 * MIN, ...over,
  });

  it("opens when two unreadable looks are 30 minutes apart and the review time ends within 3 hours", () => {
    expect(autoTurnDownGate(base()).ok).toBe(true);
    expect(autoTurnDownGate(base({ windowEndsAt: now + 3 * HOUR })).ok).toBe(true);
    expect(autoTurnDownGate(base({ watch: watchOf(look(now - 40 * MIN, "unreadable"), look(now - 10 * MIN, "unreadable")) })).ok).toBe(true);
  });
  it("stays shut with the setting off", () => {
    expect(autoTurnDownGate(base({ enabled: false }))).toMatchObject({ ok: false, why: "the setting is off" });
  });
  it("stays shut when the review time ends in more than 3 hours, or has too little time left", () => {
    expect(autoTurnDownGate(base({ windowEndsAt: now + 3 * HOUR + 1 })).ok).toBe(false);
    expect(autoTurnDownGate(base({ windowEndsAt: now + 2 * MIN })).ok).toBe(false);
    expect(autoTurnDownGate(base({ windowEndsAt: now - MIN })).ok).toBe(false);
  });
  it("stays shut with fewer than two unreadable looks in a row, or looks less than 30 minutes apart", () => {
    expect(autoTurnDownGate(base({ watch: watchOf(look(now - 10 * MIN, "unreadable")) })).ok).toBe(false);
    expect(autoTurnDownGate(base({ watch: watchOf(look(now - 40 * MIN, "unknown"), look(now - 10 * MIN, "unreadable")) })).ok).toBe(false);
    expect(autoTurnDownGate(base({ watch: watchOf(look(now - 20 * MIN, "unreadable"), look(now - 10 * MIN, "unreadable")) })).ok).toBe(false);
    expect(AUTO_TURN_DOWN_MIN_GAP_MS).toBe(30 * MIN);
  });
  it("stays shut when any look found it readable, even long ago", () => {
    expect(autoTurnDownGate(base({ watch: watchOf(look(now - 3 * HOUR, "readable"), look(now - 70 * MIN, "unreadable"), look(now - 10 * MIN, "unreadable")) })).ok).toBe(false);
  });
  it("stays shut when the latest look was not a definite no", () => {
    expect(autoTurnDownGate(base({ watch: watchOf(look(now - 70 * MIN, "unreadable"), look(now - 40 * MIN, "unreadable"), look(now - 10 * MIN, "unknown")) })).ok).toBe(false);
  });
  it("is broken by an unknown look between two unreadable ones", () => {
    expect(autoTurnDownGate(base({ watch: watchOf(look(now - 80 * MIN, "unreadable"), look(now - 40 * MIN, "unknown"), look(now - 10 * MIN, "unreadable")) })).ok).toBe(false);
    // The run after the unknown look counts by itself.
    expect(autoTurnDownGate(base({ watch: watchOf(look(now - 200 * MIN, "unreadable"), look(now - 100 * MIN, "unknown"), look(now - 70 * MIN, "unreadable"), look(now - 10 * MIN, "unreadable")) })).ok).toBe(true);
  });
  it("never lets two looks seconds apart pass, however long ago the first unreadable look was", () => {
    expect(autoTurnDownGate(base({ watch: watchOf(look(now - 3 * HOUR, "unreadable"), look(now - 2 * HOUR, "unknown"), look(now - 20_000, "unreadable"), look(now - 10_000, "unreadable")) })).ok).toBe(false);
  });
  it("stays open when it is weighed at every pass: the first look of the run is kept when older ones are dropped", () => {
    // 60 looks, 20 s apart (the server's pace), after one 100 minutes ago: more than a watch keeps.
    const often = Array.from({ length: 60 }, (_, i) => look(now - 20 * MIN + i * 20_000, "unreadable"));
    const watch = watchOf(look(now - 3 * HOUR, "unknown"), look(now - 100 * MIN, "unreadable"), look(now - 90 * MIN, "unreadable"), ...often);
    expect(watch.checks).toHaveLength(MAX_KEPT_CHECKS);
    expect(watch.checks[0]!.at).toBe(now - 100 * MIN);
    expect(watch.checks.slice(1).map(check => check.at)).toEqual(often.slice(1 - MAX_KEPT_CHECKS).map(check => check.at));
    expect(autoTurnDownGate(base({ watch })).ok).toBe(true);
    // A run that an unknown look broke stays out: the gate counts from the first look after it.
    const broken = watchOf(look(now - 100 * MIN, "unreadable"), look(now - 25 * MIN, "unknown"), ...often);
    expect(broken.checks).toHaveLength(MAX_KEPT_CHECKS);
    expect(broken.checks[0]!.at).toBe(often[0]!.at);
    expect(autoTurnDownGate(base({ watch: broken }))).toMatchObject({ ok: false, why: "the looks are less than 30 minutes apart" });
  });
  it("requires two timed misses of every file still named at the send", () => {
    const earlier = { ...look(now - 40 * MIN, "unreadable"), missing: ["A.txt", "B.txt"] };
    const again = (name: string) => ({ ...look(now, "unreadable"), missing: [name] });
    expect(autoTurnDownGate(base({ watch: watchOf(earlier, again("B.txt")) })).ok).toBe(true);
    expect(autoTurnDownGate(base({ watch: watchOf(earlier, again("C.txt")) })).ok).toBe(false);
  });
  it("measures the gap only on the chain clock", () => {
    const at = (wall: number, chain: number | undefined): ReadCheck => ({ at: now - wall, ...(chain !== undefined && { chainAt: now - chain }), state: "unreadable", reason: "r" });
    // The wallet's clock jumped, the chain's did not.
    expect(autoTurnDownGate(base({ watch: watchOf(at(70 * MIN, 12 * MIN), at(10 * MIN, 10 * MIN)) })).ok).toBe(false);
    expect(autoTurnDownGate(base({ watch: watchOf(at(70 * MIN, 70 * MIN), at(10 * MIN, 10 * MIN)) })).ok).toBe(true);
    expect(autoTurnDownGate(base({ watch: watchOf(at(10 * MIN, 70 * MIN), at(70 * MIN, 10 * MIN)) })).ok).toBe(true);
    // Missing chain time cannot establish the gap.
    expect(autoTurnDownGate(base({ watch: watchOf(at(70 * MIN, undefined), at(10 * MIN, 10 * MIN)) })).ok).toBe(false);
  });
});

import { turnDownCanOpenFirst } from "../src/delivery-readability.js";
describe("turnDownCanOpenFirst", () => {
  it("is true only when the review time is longer than 2 h plus the 71 minutes the gate needs", () => {
    const H = 3_600_000;
    expect(turnDownCanOpenFirst(0, 1.5 * H)).toBe(false);
    expect(turnDownCanOpenFirst(0, 3 * H)).toBe(false);
    expect(turnDownCanOpenFirst(0, 3 * H + 10 * 60_000)).toBe(false);
    expect(turnDownCanOpenFirst(0, 3 * H + 20 * 60_000)).toBe(true);
    expect(turnDownCanOpenFirst(0, 24 * H)).toBe(true);
  });
});
