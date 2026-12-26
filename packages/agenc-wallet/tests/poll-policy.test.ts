import { describe, expect, it } from "vitest";
import { PollPolicy, DEFAULT_POLL_SETTINGS, BACKOFF_FIRST_MS, BACKOFF_MAX_MS, HOLD_AFTER_MS, HOLD_MAX_MS } from "../src/poll-policy.js";
import { RpcLimit } from "../src/rpc-limit.js";
import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError } from "@solana/kit";

const refused = (retryAfter?: string) =>
  new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    message: "Too Many Requests", statusCode: 429,
    headers: new Headers(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
  } as never);

describe("poll policy", () => {
  it("starts at the 0.1.28 pace", () => {
    const polls = new PollPolicy();
    expect(polls.settings).toEqual(DEFAULT_POLL_SETTINGS);
    expect(polls.busyTickMs()).toBe(60_000);
    expect(polls.idleTickMs()).toBe(300_000);
    expect(polls.historyRecheckMs()).toBe(30 * 60_000);
    expect(polls.idlePassAllowed()).toBe(true);
    expect(polls.backingOff()).toBe(false);
  });

  it("takes the server's pace and holds it to the safe range", () => {
    const polls = new PollPolicy();
    polls.set({ walletTickSeconds: 200, historySeconds: 600 });
    expect(polls.busyTickMs()).toBe(200_000);
    expect(polls.idleTickMs()).toBe(600_000);
    expect(polls.historyRecheckMs()).toBe(3_600_000);
    polls.set({ walletTickSeconds: 1, historySeconds: 1_000_000 });
    expect(polls.busyTickMs()).toBe(20_000);
    expect(polls.idleTickMs()).toBe(3_600_000);
  });

  it("looks at what somebody waits for as often as the server allows, and every 20 seconds where no server says", () => {
    const polls = new PollPolicy();
    expect(polls.promptTickMs()).toBe(20_000);
    // What the person sees names no pace.
    polls.set({ visible: true, looking: false });
    expect(polls.promptTickMs()).toBe(20_000);
    polls.set({ walletTickSeconds: 20 });
    expect(polls.promptTickMs()).toBe(20_000);
    // More computers share the connection now. The steps fall together with the looks once a minute.
    polls.set({ walletTickSeconds: 90 });
    expect(polls.promptTickMs()).toBe(100_000);
    polls.observeRpcHeaders(new Headers({ "x-agenc-poll-wallet-tick-seconds": "45" }));
    expect(polls.promptTickMs()).toBe(60_000);
    polls.set({ walletTickSeconds: 1 });
    expect(polls.promptTickMs()).toBe(20_000);
  });

  it("spends no more than a share of the day's reads on looking at what somebody waits for", () => {
    const midnight = Date.parse("2026-12-27T00:00:00Z"), hour = 3_600_000;
    let now = midnight - 24 * hour;
    const polls = new PollPolicy(() => now);
    const answer = (left: string, resetAt = midnight / 1_000) => polls.observeRpcHeaders(new Headers({ "x-agenc-poll-wallet-tick-seconds": "20",
      "x-agenc-rpc-daily-remaining": left, "x-agenc-rpc-daily-reset": String(resetAt) }));
    // One computer, or a few: the server's own pace.
    answer("100000");
    expect(polls.promptTickMs()).toBe(20_000);
    // Two dozen computers share the connection. 1,440 looks of two reads take less than three of the ten thousand.
    answer("10000");
    expect(polls.promptTickMs()).toBe(60_000);
    // Little of it was used by noon.
    now += 12 * hour;
    answer("9000");
    expect(polls.promptTickMs()).toBe(40_000);
    // Nothing is left: the looks stop until the day ends, and then what was said about it no longer counts.
    answer("0");
    expect(polls.promptTickMs()).toBeGreaterThan(24 * hour);
    now = midnight;
    expect(polls.promptTickMs()).toBe(20_000);
    // A damaged answer says nothing.
    answer("-5");
    answer("lots");
    answer("1", Number.NaN);
    expect(polls.promptTickMs()).toBe(20_000);
  });

  it("a damaged value goes back to the built-in one; a missing field keeps its value", () => {
    const polls = new PollPolicy();
    polls.set({ walletTickSeconds: 120, backgroundPolling: false });
    polls.set({ historySeconds: 900 });
    expect(polls.settings).toMatchObject({ walletTickSeconds: 120, historySeconds: 900, backgroundPolling: false });
    polls.set({ walletTickSeconds: "soon", historySeconds: NaN, backgroundPolling: "no", visible: 3 });
    expect(polls.settings).toEqual(DEFAULT_POLL_SETTINGS);
  });

  it("idle passes stop only when the server wants no background polling and nobody looks", () => {
    const polls = new PollPolicy();
    polls.set({ backgroundPolling: false, visible: true });
    expect(polls.idlePassAllowed()).toBe(true);
    polls.set({ visible: false });
    expect(polls.idlePassAllowed()).toBe(false);
    polls.set({ backgroundPolling: true });
    expect(polls.idlePassAllowed()).toBe(true);
  });

  it("tells listeners only about a real change", () => {
    const polls = new PollPolicy();
    let calls = 0;
    polls.onChange(() => { calls++; });
    polls.set({ visible: true });
    expect(calls).toBe(0);
    polls.set({ visible: false });
    expect(calls).toBe(1);
  });

  it("waits out Retry-After, doubles without an answer, resets on an answer, never more than an hour", () => {
    let now = 1_000_000;
    const polls = new PollPolicy(() => now);
    polls.noteRefusal(null);
    expect(polls.backoffUntil - now).toBe(BACKOFF_FIRST_MS);
    // A burst of refusals while quiet is one refusal.
    polls.noteRefusal(null);
    polls.noteRefusal(null);
    expect(polls.backoffUntil - now).toBe(BACKOFF_FIRST_MS);
    now += BACKOFF_FIRST_MS + 1;
    expect(polls.backingOff()).toBe(false);
    polls.noteRefusal(null);
    expect(polls.backoffUntil - now).toBe(2 * BACKOFF_FIRST_MS);
    now = polls.backoffUntil + 1;
    polls.noteAnswer();
    polls.noteRefusal(300_000);
    expect(polls.backoffUntil - now).toBe(300_000);
    now = polls.backoffUntil + 1;
    polls.noteRefusal(20 * 3_600_000);
    expect(polls.backoffUntil - now).toBe(BACKOFF_MAX_MS);
  });

  it("learns of refusals and answers through the connection's limit", async () => {
    let now = 5_000_000;
    const polls = new PollPolicy(() => now);
    const limit = new RpcLimit({
      ratePerSecond: Infinity, burst: 1, now: () => now, sleep: async () => {},
      onRefusal: ms => polls.noteRefusal(ms), onAnswer: sentAt => polls.noteAnswer(sentAt),
    });
    await expect(limit.run(async () => { throw refused("120"); }, { wait: "always" })).rejects.toBeTruthy();
    expect(polls.backoffUntil - now).toBe(120_000);
    now += 200_000;
    await expect(limit.run(async () => "ok", { wait: "always" })).resolves.toBe("ok");
    await expect(limit.run(async () => { throw refused(); }, { wait: "always" })).rejects.toBeTruthy();
    expect(polls.backoffUntil - now).toBe(BACKOFF_FIRST_MS);
  });

  it("ends the quiet time when a call sent after the refusal is answered, and not for a call sent before it", async () => {
    let now = 8_000_000;
    const polls = new PollPolicy(() => now);
    const limit = new RpcLimit({
      ratePerSecond: Infinity, burst: 4, now: () => now, sleep: async () => {},
      onRefusal: ms => polls.noteRefusal(ms), onAnswer: sentAt => polls.noteAnswer(sentAt),
    });
    // Two calls are out together; one is refused, then the other answers: still one refusal, still quiet.
    let finishOther!: () => void;
    const other = limit.run(() => new Promise<string>(resolve => { finishOther = () => resolve("ok"); }), { wait: "always" });
    await new Promise(resolve => setImmediate(resolve));
    now += 1_000;
    // A wait shorter than a hold (HOLD_AFTER_MS): a quiet time an answer can end.
    await expect(limit.run(async () => { throw refused("300"); }, { wait: "always" })).rejects.toBeTruthy();
    expect(polls.backingOff()).toBe(true);
    finishOther();
    await other;
    expect(polls.backingOff()).toBe(true);
    // A call sent after the refusal and answered ends the quiet time at once.
    now += 200_000;
    await expect(limit.run(async () => "ok", { wait: "always" })).resolves.toBe("ok");
    expect(polls.backingOff()).toBe(false);
    // The next refusal starts from the first quiet time again.
    await expect(limit.run(async () => { throw refused(); }, { wait: "always" })).rejects.toBeTruthy();
    expect(polls.backoffUntil - now).toBe(BACKOFF_FIRST_MS);
  });

  // 0.1.31: the daily limit names the time left until 00:00 UTC. Until then a few calls are answered from the install's
  // small reserve for its own actions; such an answer must not start the passes again (they would spend that reserve).
  it("holds until the long wait a refusal named, and no answer ends the hold", async () => {
    let now = 9_000_000;
    const polls = new PollPolicy(() => now);
    const limit = new RpcLimit({
      ratePerSecond: Infinity, burst: 4, now: () => now, sleep: async () => {},
      onRefusal: ms => polls.noteRefusal(ms), onAnswer: sentAt => polls.noteAnswer(sentAt),
    });
    await expect(limit.run(async () => { throw refused(String(7 * 3600)); }, { wait: "always" })).rejects.toBeTruthy();
    expect(polls.held()).toBe(true);
    expect(polls.heldUntil - now).toBe(7 * 3_600_000);
    // The quiet time after refusals keeps its hour; the hold is what lasts.
    expect(polls.backoffUntil - now).toBe(BACKOFF_MAX_MS);
    // A call sent after the refusal is answered (a person's turn-down on the reserve): still held.
    now += 200_000;
    await expect(limit.run(async () => "ok", { wait: "always" })).resolves.toBe("ok");
    expect(polls.held()).toBe(true);
    expect(polls.backingOff()).toBe(true);
    // Another refusal of the same limit names a shorter wait (nearer 00:00 UTC): the hold keeps its end.
    now += 60_000;
    await expect(limit.run(async () => { throw refused(String(6 * 3600)); }, { wait: "always" })).rejects.toBeTruthy();
    expect(polls.heldUntil).toBe(9_000_000 + 7 * 3_600_000);
    // At the time it named, it is over, and nothing else holds the passes.
    now = polls.heldUntil;
    expect(polls.held()).toBe(false);
    expect(polls.backingOff()).toBe(false);
  });

  it("a short wait is no hold, and no hold lasts more than a day", () => {
    const now = 1_000_000;
    const polls = new PollPolicy(() => now);
    polls.noteRefusal(HOLD_AFTER_MS - 1);
    expect(polls.held()).toBe(false);
    expect(polls.backingOff()).toBe(true);
    polls.noteRefusal(3 * HOLD_MAX_MS);
    expect(polls.held()).toBe(true);
    expect(polls.heldUntil - now).toBe(HOLD_MAX_MS);
  });

  it("a clock set back by more than a day does not stretch a hold", () => {
    let now = 50 * HOLD_MAX_MS;
    const polls = new PollPolicy(() => now);
    polls.noteRefusal(6 * 3_600_000);
    expect(polls.held()).toBe(true);
    now -= 2 * HOLD_MAX_MS;
    expect(polls.held()).toBe(false);
    // The next refusal of the limit holds again, from the clock as it is now.
    polls.noteRefusal(6 * 3_600_000);
    expect(polls.held()).toBe(true);
    expect(polls.heldUntil - now).toBe(6 * 3_600_000);
    now += 6 * 3_600_000;
    expect(polls.held()).toBe(false);
  });

  it("discards an invalid hold and bounds quiet time after a clock correction without another refusal", () => {
    let now = 50 * HOLD_MAX_MS;
    const polls = new PollPolicy(() => now);
    polls.noteRefusal(6 * 3_600_000);
    now -= 2 * HOLD_MAX_MS;
    expect(polls.held()).toBe(false);
    now += BACKOFF_MAX_MS;
    expect.soft(polls.backingOff()).toBe(false);
    // The old end is now within a day again.
    now += 29 * 3_600_000;
    expect.soft(polls.held()).toBe(false);
    expect(polls.backingOff()).toBe(false);
  });

  it("does not revive an expired hold when the clock crosses its end again", () => {
    let now = 50 * HOLD_MAX_MS;
    const polls = new PollPolicy(() => now);
    polls.noteRefusal(6 * 3_600_000);
    now += 6 * 3_600_000;
    expect(polls.backingOff()).toBe(false);
    now -= 3_600_000;
    expect(polls.held()).toBe(false);
  });

  it("accepts an answer sent after the clock correction to end the rebased quiet time", () => {
    let now = 50 * HOLD_MAX_MS;
    const polls = new PollPolicy(() => now);
    polls.noteRefusal(6 * 3_600_000);
    now -= 2 * HOLD_MAX_MS;
    expect(polls.backingOff()).toBe(true);
    now += 1_000;
    polls.noteAnswer(now);
    expect(polls.backingOff()).toBe(false);
  });
});

describe("while another connection steps in", () => {
  it("counts the refusals of the one that the caller's calls go over, and gives each its own back", () => {
    let now = 1_000_000, elsewhere = false;
    const polls = new PollPolicy(() => now);
    polls.noteRefusal(3_600_000);
    expect([polls.held(), polls.backingOff(), polls.heldUntil]).toEqual([true, true, now + 3_600_000]);
    polls.follow(() => elsewhere);
    expect([polls.isElsewhere, polls.held()]).toEqual([false, true]);
    elsewhere = true;
    expect([polls.isElsewhere, polls.held(), polls.backingOff(), polls.heldUntil, polls.backoffUntil]).toEqual([true, false, false, -Infinity, -Infinity]);
    polls.elsewhere.noteRefusal(null);
    expect([polls.held(), polls.backingOff(), polls.backoffUntil]).toEqual([false, true, now + 60_000]);
    // An answer of the one says nothing about the other.
    now += 1;
    polls.noteAnswer(now);
    expect(polls.backingOff()).toBe(true);
    polls.elsewhere.noteAnswer(now);
    expect(polls.backingOff()).toBe(false);
    elsewhere = false;
    expect(polls.held()).toBe(true);
    // The pace that the app sets is one for both.
    polls.set({ walletTickSeconds: 30 });
    elsewhere = true;
    expect(polls.busyTickMs()).toBe(30_000);
  });
});
