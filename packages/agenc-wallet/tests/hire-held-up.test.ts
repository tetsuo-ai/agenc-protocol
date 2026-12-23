// A hire that is held up (owner real test 3, bug 7): the provider gave it
// back, or it is still working, and a service at its limit of open jobs.
// Each says what happened and when the price comes back. No chain here.
import { describe, expect, it } from "vitest";
import type { JobRecord } from "../src/store.js";
import { jobView } from "../src/views.js";
import { busyServiceText, hireRefundAt } from "../src/hire-wait-words.js";

const NOW = 1_800_000_000_000;
const NOW_SECS = NOW / 1000;
const context = { usdPerSol: 100, now: NOW, network: "sandbox", isOwner: true, changesCanBeSent: false };

function hire(patch: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "job_1",
    role: "buying",
    kind: "hire",
    agentId: "agt_1",
    createdAt: NOW,
    updatedAt: NOW,
    idempotencyKey: null,
    listing: "7Z9CYgQ4ytmGHW9a8qr998CiS6DJn7wdeWcCNQFBAGid",
    providerAgent: "HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK",
    title: "Haiku Writer",
    request: "A haiku.",
    acceptance: [],
    priceLamports: "2000000",
    expectedVersion: "1",
    listingSpecHashHex: "cd".repeat(32),
    payer: "agent",
    taskIdHex: "00".repeat(32),
    task: "7Z9CYgQ4ytmGHW9a8qr998CiS6DJn7wdeWcCNQFBAGid",
    jobSpec: {},
    jobSpecHashHex: "ab".repeat(32),
    jobSpecUri: null,
    phase: "active",
    hireAttemptAt: null,
    hiredAt: NOW,
    chainStatus: "open",
    deadline: null,
    reviewDeadlineAt: null,
    autoRefundAt: null,
    outcome: null,
    changesRequested: false,
    result: null,
    rating: null,
    tidied: false,
    signatures: {},
    changes: [],
    error: null,
    ...patch,
  };
}

describe("a held-up hire, for the buyer", () => {
  it("says the provider gave it back and when the price comes back", () => {
    const returned = hire({ providerGaveBack: true, autoRefundAt: NOW + 45 * 60_000, deadline: NOW_SECS + 45 * 60 });
    const quoted = { ...context, firstRecordCostLamports: 0n, refundFeeLamports: 5_000n };
    expect(jobView(returned, quoted).canRefund).toBe(false);
    const view = jobView({ ...returned, unclaimed: true }, quoted);
    expect(view.status).toBe("waiting");
    expect(view.statusText).toBe(
      "The provider took this job and gave it back without doing it. The price comes back in 45 minutes, when the job is cancelled. You can cancel it now in Jobs to get it back sooner.",
    );
    expect(view.statusText).not.toMatch(/Waiting for the provider to start/);
    expect(view.canRefund).toBe(true);
    expect(view.refundQuote).toContain("0.002 SOL");
    expect(view.refund).toMatchObject({ back: { lamports: "2000000" }, fees: { lamports: "10000" } });
    expect(view.refund).not.toHaveProperty("record");
  });

  it("says a cancel in figures as in words: what comes back to whom, and what does not", () => {
    const quoted = { ...context, firstRecordCostLamports: 1_300_000n, refundFeeLamports: 5_000n };
    const open = hire({ autoRefundAt: NOW + 45 * 60_000, unclaimed: true });
    for (const [payer, to, words] of [["main", "main", "your main balance"], ["agent", "agent", "the paying agent"]] as const) {
      const view = jobView({ ...open, payer }, quoted);
      expect(view.refund).toMatchObject({ back: { lamports: "2000000" }, to, fees: { lamports: "10000" }, record: { lamports: "1300000" } });
      expect(view.refundQuote).toBe(`The full price of 0.002 SOL comes back to ${words}. What was put down for the job comes back when it is closed. ` +
        "Cancelling and closing cost up to 0.000005 SOL each in network fees. The first cancel also starts a marketplace record for 0.0013 SOL, once. The fees and the record do not come back.");
    }
    // Taken by somebody: there is nothing to cancel, in words or in figures.
    const taken = jobView({ ...open, unclaimed: false }, quoted);
    expect([taken.canRefund, taken.refund, taken.refundQuote]).toEqual([false, undefined, undefined]);
  });

  it("says how often changes were asked for, so that a new version can be told from the first", () => {
    const change = { note: "Shorter, please.", hashHex: "ee".repeat(32), ts: NOW };
    expect(jobView(hire(), context)).not.toHaveProperty("round");
    expect(jobView(hire({ changes: [change] }), context).round).toBe(1);
    expect(jobView(hire({ changes: [change, change] }), context).round).toBe(2);
  });

  it("still says waiting to start for a hire nobody took", () => {
    const view = jobView(hire({ autoRefundAt: NOW + 45 * 60_000 }), context);
    expect(view.statusText).toBe(
      "Waiting for the provider to start. If nobody does, the job is cancelled and the price comes back in 45 minutes.",
    );
  });

  it("says when the price comes back for a started hire that delivers nothing", () => {
    const view = jobView(hire({ chainStatus: "in_progress", deadline: NOW_SECS + 58 * 60 }), context);
    expect(view.status).toBe("working");
    expect(view.statusText).toBe(
      "The provider is working on it. If nothing is delivered in time, the job is cancelled and the price comes back in about an hour.",
    );
  });

  it("refunds a started hire at its deadline plus the wallet's grace, and an open one at its start window", () => {
    expect(hireRefundAt({ chainStatus: "in_progress", deadline: NOW_SECS, autoRefundAt: null })).toBe(NOW + 120_000);
    expect(hireRefundAt({ chainStatus: "open", deadline: NOW_SECS, autoRefundAt: NOW + 1 })).toBe(NOW + 1);
    expect(hireRefundAt({ chainStatus: "pending_validation", deadline: NOW_SECS, autoRefundAt: null })).toBeNull();
  });
});

describe("a service at its limit of open jobs", () => {
  it("names the buyer's own unfinished hire of it and when it is free at the latest", () => {
    expect(busyServiceText(1, { title: "Sea haiku", refundAt: NOW + 2 * 3_600_000, canCancel: true }, NOW)).toBe(
      "That service takes one job at a time, and your earlier hire of it (Sea haiku) is not finished. It is busy until that job is paid or cancelled, in 2 hours at the latest if nobody delivers. You can cancel that job in Jobs.",
    );
    expect(busyServiceText(1, { title: "Sea haiku", refundAt: null, canCancel: false }, NOW)).toBe(
      "That service takes one job at a time, and your earlier hire of it (Sea haiku) is not finished. It is busy until that job is paid or cancelled.",
    );
  });

  it("says why it is busy when the jobs are other buyers'", () => {
    expect(busyServiceText(3, null, NOW)).toBe(
      "That service takes 3 jobs at a time and is doing that many now. It takes new jobs again when one is paid or cancelled. Try again later.",
    );
  });
});
