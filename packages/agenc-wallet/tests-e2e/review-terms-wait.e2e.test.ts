// 0.1.22 K, second part: a decision's costs come from about 13 Solana calls, and AgenC's connection
// takes about 1.5 a second, so the 3 s a terms read (`jobs.reviewRecord` with `termsOnly`) waited for
// them never finished on mainnet: no dispute, turn-down, change request or payment could be confirmed
// from Market. A terms read now waits as long as the connection needs (REVIEW_TERMS_MS, 40 s), still
// bounded; the record with its history keeps its short bound.
import type { Address } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import { confirmDecision, eventually, REVIEW_ALLOWANCE, setEarnWithApproval, startWorld, type World } from "./harness.js";

let w: World | null = null;
afterEach(async () => { await w?.wallet.close(); w = null; });

/** A connection whose every clock read takes `slow.ms`, as reads behind AgenC's limit do. */
function slowClock(slow: { ms: number }) {
  return <T extends { clusterTime(): Promise<number> }>(base: T): T => ({ ...base, async clusterTime() {
    if (slow.ms > 0) await new Promise(resolve => setTimeout(resolve, slow.ms));
    return base.clusterTime();
  } });
}

async function deliveredHire() {
  const agent = await w!.wallet.createAgent("Buyer");
  await w!.wallet.setPolicy(agent.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  await w!.wallet.fundAgent(agent.id, { usdCents: 500 });
  const { job } = await w!.wallet.hire({ agentId: agent.id, listing: w!.listing, request: "Write a haiku." });
  await w!.sandbox.workOnce();
  await w!.wallet.getJob(job.id, true);
  return job;
}

it("waits for a payment's, turn-down's and change request's costs longer than the old 3 s", async () => {
  const slow = { ms: 0 };
  w = await startWorld({ chain: slowClock(slow) });
  const job = await deliveredHire();
  slow.ms = 4_000;
  const started = Date.now();
  const terms = await w.wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  expect(Date.now() - started).toBeGreaterThanOrEqual(4_000);
  expect(terms).toMatchObject({ termsAvailable: true, quote: { canPay: true, actions: expect.arrayContaining(["reject", "change"]) } });
  // The record with its history keeps its short bound, so a slow read never holds the history up.
  const whole = await w.wallet.reviewRecord(job.id);
  expect(whole).toMatchObject({ termsAvailable: false, quote: null });
  slow.ms = 0;
  // Those costs are the ones a decision is confirmed with.
  const draft = await w.wallet.draftReview(job.id, "reject", "The second line is missing.");
  expect(draft.quoteId).toBe(terms.quote!.id);
}, 60_000);

it("waits for a dispute's costs longer than the old 3 s, so the yes can be sent", async () => {
  const slow = { ms: 0 };
  w = await startWorld({ chain: slowClock(slow), earn: { executor: { argv: [process.execPath, "-e", "process.stdout.write('Done work.')", "{prompt}"],
    mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 }, pollIntervalMs: 150 } });
  const { wallet } = w;
  const buyer = await wallet.createAgent("Buyer");
  const seller = await wallet.createAgent("My assistant");
  await wallet.setPolicy(buyer.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
  await wallet.setPolicy(seller.id, { askAboveCents: 1000, refill: { enabled: true, topUpToCents: 1, perDayCents: 3000 } });
  await wallet.fundAgent(buyer.id, { usdCents: 500 });
  await setEarnWithApproval(wallet, seller.id, true, 10);
  const { job } = await wallet.post({ agentId: buyer.id, request: "Write one line.", reward: { usdCents: 50 } });
  await eventually(async () => (await wallet.getJob(job.id, true)).result?.text === "Done work.", 60_000);
  await confirmDecision(wallet, job.id, "reject", "The line is missing a rhyme.");
  const sellerJob = (await wallet.listJobs({ role: "working", agentId: seller.id }, true))[0]!;
  await wallet.fundAgent(seller.id, { usdCents: 200 });
  slow.ms = 4_000;
  const terms = await wallet.reviewRecord(sellerJob.id, undefined, { termsOnly: true });
  expect(terms).toMatchObject({ termsAvailable: true, quote: { actions: ["dispute"] } });
  slow.ms = 0;
  const before = await w.balance(seller.address as Address);
  await wallet.confirmReview(sellerJob.id, { action: "dispute", quoteId: terms.quote!.id, note: "The brief asked for no rhyme.", attachments: [] }, true);
  expect(before - await w.balance(seller.address as Address)).toBe(BigInt(terms.quote!.disputeTotal.lamports));
}, 120_000);

it("still bounds a terms read", async () => {
  const slow = { ms: 0 };
  w = await startWorld({ chain: slowClock(slow), config: { reviewTermsMs: 1_500 } });
  const job = await deliveredHire();
  slow.ms = 4_000;
  const started = Date.now();
  const terms = await w.wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  expect(Date.now() - started).toBeLessThan(3_500);
  expect(terms).toMatchObject({ termsAvailable: false, quote: null });
  slow.ms = 0;
}, 60_000);
