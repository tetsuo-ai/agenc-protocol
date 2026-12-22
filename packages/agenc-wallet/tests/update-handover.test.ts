import { getBase58Decoder } from "@solana/kit";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import { ClaimAdmissionPaused, emptyState, loadState, saveState, type OpenClaim } from "@tetsuo-ai/agenc-worker";
import {
  PaidExecutions, assertNewClaimsOpen, savedClaimStatus, savedHeldStatus, savedPaymentStatus, waitForParentLoss, watchPaidClaims,
} from "../src/update-handover.js";

const at = "2026-12-01T10:00:00.000Z";
const task = "11111111111111111111111111111111";
const execution = { resultBytesBase64: "YQ==", resultHashHex: createHash("sha256").update("a").digest("hex"), rewardAmount: "1", executedAt: at };
const base = { task, claimedAt: at };
const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0).reverse()) close(); });
function profile() {
  const data = mkdtempSync(join(tmpdir(), "handover-"));
  clean.push(() => rmSync(data, { force: true, recursive: true }));
  writeFileSync(join(data, "service.lock"), String(process.pid), { mode: 0o600 });
  const dir = join(data, "update-handover");
  const journal = (agent: string) => join(data, "earn", agent);
  const mark = (claim: OpenClaim | null, agent = "worker") => {
    const state = loadState(journal(agent));
    state.openClaim = claim;
    saveState(journal(agent), state);
  };
  const hold = () => writeFileSync(join(dir, "hold-" + process.pid + "-test"), "");
  const words = () => readdirSync(join(dir, "jobs")).map(file => readFileSync(join(dir, "jobs", file), "utf8"));
  const start = () => clean.push(watchPaidClaims(data, ["worker"]));
  return { data, dir, journal, mark, hold, words, start };
}

it.each(["claiming", "claimed"] as const)("fences a new %s journal before it can commit, including a new seller", phase => {
  const f = profile();
  f.start();
  f.hold();
  for (const agent of ["worker", "new-worker"]) {
    expect(() => f.mark({ ...base, phase }, agent)).toThrow("update");
    expect(loadState(f.journal(agent)).openClaim).toBeNull();
  }
  expect(f.words()).toEqual([]);
  expect(() => assertNewClaimsOpen(f.data)).toThrow("update");
});

it("recovers a pre-upgrade claim and follows a correction, held output, Submit and its confirmation", () => {
  const f = profile();
  f.mark({ ...base, phase: "claiming", chosen: true });
  f.start();
  f.hold();
  expect(f.words()).toEqual(["working"]);
  f.mark({ ...base, phase: "claimed", chosen: true });
  f.mark({ ...base, phase: "executed", chosen: true, execution });
  expect(f.words()).toEqual(["decision"]);
  f.mark({ ...base, phase: "executed", chosen: true, execution, modelBudget: { totalCents: 2, remainingCents: 0 } });
  expect(f.words()).toEqual(["decision"]);
  f.mark({ ...base, phase: "executed", chosen: true, execution, chosenAttempt: { signature: "test", lastValidBlockHeight: "9" } });
  expect(f.words()).toEqual(["sending"]);
  f.mark(null);
  expect(f.words()).toEqual([]);
  expect(() => f.mark({ ...base, phase: "claimed", revisionSubmissionCount: 1 })).toThrow("update");
});

it("keeps an unreleased failed claim visible through refund preparation and reconciliation", () => {
  const f = profile();
  f.start();
  f.mark({ ...base, phase: "claimed" });
  f.hold();
  const state = emptyState();
  state.failedJobs.push({ ...base, failedAt: at, cause: "attempts", chosen: false, attempts: 2, reason: "test", claimReleased: false });
  saveState(f.journal("worker"), state);
  expect(f.words()).toEqual(["refund"]);
  state.failedJobs[0]!.claimReleased = true;
  saveState(f.journal("worker"), state);
  expect(f.words()).toEqual([]);
  expect(() => f.mark({ ...base, phase: "claiming" }, "second")).toThrow("update");
});

it("holds an owner decision regardless of delivery, expiry or refund times and keeps Give Back available", () => {
  const f = profile();
  f.start();
  f.mark({ ...base, phase: "claimed", chosen: true, ownerDecision: true });
  f.hold();
  expect(f.words()).toEqual(["decision"]);
  f.mark({ ...base, phase: "claimed", chosen: true, releaseRequestedAt: at });
  expect(f.words()).toEqual(["sending"]);
  f.mark(null);
  expect(f.words()).toEqual([]);
});

it("publishes an unreadable journal as unknown before identifying the current wallet", () => {
  const f = profile();
  mkdirSync(f.journal("worker"), { recursive: true, mode: 0o700 });
  writeFileSync(join(f.journal("worker"), "state.json"), "?", { mode: 0o600 });
  f.start();
  expect(f.words()).toEqual(["unknown"]);
  expect(statSync(join(f.data, "service.lock")).ino).toBe(statSync(join(f.dir, "owner")).ino);
});

it("ignores an abandoned Desktop hold and honors a live one without renewal", () => {
  const f = profile();
  f.start();
  writeFileSync(join(f.dir, "hold-2147483647-test"), "");
  expect(() => f.mark({ ...base, phase: "claiming" })).not.toThrow();
  f.mark(null);
  f.hold();
  expect(() => f.mark({ ...base, phase: "claiming" })).toThrow(ClaimAdmissionPaused);
  rmSync(join(f.dir, "hold-" + process.pid + "-test"));
  expect(() => f.mark({ ...base, phase: "claiming" })).not.toThrow();
});

it("waits for the owner's Give Back on an exhausted chosen job", () => {
  const f = profile();
  const state = emptyState();
  state.failedJobs.push({ ...base, chosen: true, failedAt: at, cause: "attempts", attempts: 2, reason: "test", claimReleased: false });
  saveState(f.journal("agent_orphan"), state);
  expect(savedClaimStatus(f.data)).toBe("decision");
  f.start();
  f.hold();
  expect(f.words()).toEqual(["decision"]);
  state.failedJobs[0]!.claimReleased = true;
  saveState(f.journal("agent_orphan"), state);
  expect(savedClaimStatus(f.data)).toBe("idle");
  expect(f.words()).toEqual([]);
});

it("ignores 201 submitted jobs, fences a revision, and tracks separate agents reclaiming the same task", () => {
  const f = profile();
  const state = emptyState();
  state.submissions = Array.from({ length: 201 }, (_, i) => ({
    task: getBase58Decoder().decode(Uint8Array.from({ length: 32 }, (_, index) => index === 31 ? i + 1 : 0)),
    submissionSignature: "test" + i, resultUri: "agenc://test", resultHashHex: "ab".repeat(32),
    rewardAmount: "1", submittedAt: at, settled: false,
  }));
  saveState(f.journal("worker"), state);
  f.start();
  expect(f.words()).toEqual([]);
  f.mark({ ...base, phase: "claimed", revisionSubmissionCount: 1 });
  f.mark({ ...base, phase: "claimed", chosen: true, ownerDecision: true }, "second");
  f.hold();
  f.mark(null);
  expect(f.words()).toEqual(["decision"]);
  f.mark(null, "second");
  expect(f.words()).toEqual([]);
  expect(() => f.mark({ ...base, phase: "claimed", revisionSubmissionCount: 2 })).toThrow("update");
});

it("retains a dispatched stop after the updater exits and admits work in the next wallet generation", () => {
  const f = profile();
  const stop = watchPaidClaims(f.data, []);
  const owner = join(f.dir, "owner");
  const lock = join(f.data, "service.lock");
  const stat = statSync(owner, { bigint: true });
  linkSync(owner, join(f.dir, `retiring-${stat.dev}-${stat.ino}`));
  expect(() => f.mark({ ...base, phase: "claiming" })).toThrow("update");
  stop();
  rmSync(lock);
  writeFileSync(lock, String(process.pid));
  f.start();
  expect(() => f.mark({ ...base, phase: "claiming" })).not.toThrow();
});

it.each([false, true])("reports a signed Take waiting for its receipt (chosen %s)", chosen => {
  const f = profile();
  f.mark({ ...base, ...(chosen && { chosen: true }), phase: "claiming", claimTransactionSignature: "receipt", claimLastValidBlockHeight: "11" }, "agent_1");
  f.start();
  expect(f.words()).toEqual(["sending"]);
  expect(savedClaimStatus(f.data)).toBe("sending");
});

it("reports an expired chosen submission as an owner decision after its receipt clears", () => {
  const f = profile();
  const submission = { resultUri: "https://example.test/result", resultHashHex: execution.resultHashHex, rewardAmount: "1", preparedAt: at };
  f.mark({ ...base, chosen: true, phase: "submitting", submission, ownerDecision: true }, "agent_1");
  f.start();
  expect(f.words()).toEqual(["decision"]);
  expect(savedClaimStatus(f.data)).toBe("decision");
});

it("closes admissions on parent loss and joins every active execution checkpoint", async () => {
  const gate = new PaidExecutions();
  const first = gate.begin(), second = gate.begin();
  let closed = false;
  const pipe = new PassThrough();
  const closing = waitForParentLoss(pipe, gate).then(() => { closed = true; });
  const end = once(pipe, "end");
  pipe.end();
  await end;
  expect(() => gate.assertOpen()).toThrow("closing");
  expect(() => gate.begin()).toThrow("closing");
  first();
  await Promise.resolve();
  expect(closed).toBe(false);
  second();
  await closing;
  expect(closed).toBe(true);
});

it.each(["absent", "submitted", "refunded"])("keeps an ambiguous automatic dispatch alive until %s", async outcome => {
  const f = profile();
  const gate = new PaidExecutions();
  clean.push(watchPaidClaims(f.data, ["worker"], gate));
  const dispatch = gate.begin();
  f.mark({ ...base, phase: "claiming", claimTransactionSignature: "delayed", claimLastValidBlockHeight: "11" });
  let closed = false;
  const drain = gate.drain().then(() => { closed = true; });
  dispatch(); // The first account read missed the claim and the tick returned.
  await new Promise(resolve => setImmediate(resolve));
  expect(closed).toBe(false);
  expect(() => f.mark({ ...base, phase: "claiming" }, "other")).toThrow(ClaimAdmissionPaused);
  if (outcome !== "absent") {
    f.mark({ ...base, phase: "claimed" });
    const finish = gate.beginWorker("worker", task);
    expect(() => gate.beginWorker("other", task)).toThrow(ClaimAdmissionPaused);
    finish();
  }
  if (outcome === "refunded") {
    const state = emptyState();
    state.failedJobs.push({ ...base, chosen: false, failedAt: at, cause: "attempts", attempts: 2, reason: "test", claimReleased: false });
    saveState(f.journal("worker"), state);
    await new Promise(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    state.failedJobs[0]!.claimReleased = true;
    saveState(f.journal("worker"), state);
  } else f.mark(null);
  await drain;
  expect(closed).toBe(true);
});

it("closes admissions when the parent pipe was already destroyed during startup", async () => {
  const pipe = new PassThrough();
  pipe.destroy();
  const gate = new PaidExecutions();
  const stopped = waitForParentLoss(pipe, gate);
  expect(() => gate.begin()).toThrow("closing");
  await stopped;
});

it.each(["submitting", "releasing", "correcting"] as const)("shows %s until the active owner action reaches its next checkpoint", phase => {
  const f = profile();
  f.mark({ ...base, chosen: true, phase: "executed", execution });
  const watch = watchPaidClaims(f.data, ["worker"]);
  clean.push(watch);
  const done = watch.activity("worker", phase);
  expect(f.words()).toEqual([phase]);
  // A journal write inside the upload or correction cannot restore the old prompt.
  f.mark({ ...base, chosen: true, phase: "executed", execution });
  expect(f.words()).toEqual([phase]);
  done();
  expect(f.words()).toEqual(["decision"]);
});

it("continues a chosen claim after parent loss between its Take and the next room poll", async () => {
  const f = profile();
  const gate = new PaidExecutions();
  clean.push(watchPaidClaims(f.data, ["worker"], gate));
  f.mark({ ...base, phase: "claiming", chosen: true });
  f.mark({ ...base, phase: "claimed", chosen: true });
  const drained = gate.drain();
  expect(() => gate.begin()).toThrow(ClaimAdmissionPaused);
  const finish = gate.beginWorker("worker", task);
  f.mark({ ...base, phase: "executed", chosen: true, execution });
  finish();
  await drained;
  expect(f.words()).toEqual(["decision"]);
  expect(() => gate.beginWorker("worker", task)).toThrow(ClaimAdmissionPaused);
});

it.each([true, false])("lets a stop wait for a claim on its way, and for the job in hand only where a room works on it (by hand: %s)", async byHand => {
  const f = profile();
  const gate = new PaidExecutions(byHand);
  clean.push(watchPaidClaims(f.data, ["worker"], gate));
  f.mark({ ...base, phase: "claiming", chosen: true, claimTransactionSignature: "sent", claimLastValidBlockHeight: "11" });
  let stopped = false;
  const drained = gate.drain().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(stopped).toBe(false);
  f.mark({ ...base, phase: "claimed", chosen: true });
  await new Promise(resolve => setImmediate(resolve));
  expect(stopped).toBe(byHand);
  // The job stays in hand for the next start. A room hands its result over first.
  expect(loadState(f.journal("worker")).openClaim).toMatchObject({ phase: "claimed" });
  if (!byHand) f.mark({ ...base, phase: "executed", chosen: true, execution });
  await drained;
  expect(stopped).toBe(true);
});

it.each([false, true])("reports a restored claim and takes its checkpoint only after consent (%s)", async consent => {
  const f = profile();
  f.mark({ ...base, phase: "claimed" }, "agent_restored");
  writeFileSync(join(f.data, "state.json"), JSON.stringify({ businessRecovery: { requiresConsent: true } }), { mode: 0o600 });
  const gate = new PaidExecutions();
  const watch = watchPaidClaims(f.data, [], gate, true);
  clean.push(watch);
  expect(f.words()).toEqual(["restoreConsent"]);
  expect(savedClaimStatus(f.data)).toBe("restoreConsent");
  if (consent) watch.consentGranted();
  const drained = gate.drain();
  if (consent) {
    expect(f.words()).toEqual(["working"]);
    const done = gate.beginWorker("agent_restored", task);
    f.mark(null, "agent_restored");
    done();
  }
  await drained;
  if (!consent) expect(loadState(f.journal("agent_restored")).openClaim?.task).toBe(task);
});


it("knows offline whether a signed payment can still land, and takes a held price for none", () => {
  const f = profile();
  const receipt = { signature: "invented", lastValidBlockHeight: "9" };
  const agent = { earn: {}, refills: [] };
  const save = (state: object) => writeFileSync(join(f.data, "state.json"), JSON.stringify({ jobs: {}, agents: { a: agent }, ...state }), { mode: 0o600 });
  expect(savedPaymentStatus(f.data)).toBe("idle");
  for (const settled of [
    {}, { jobs: { j: { phase: "active" }, k: { phase: "done" } } }, { moneyOperations: { m: { state: "confirmed", receipt } } },
    { reviewIntents: { j: { receipt, reconciled: true }, k: { confirmed: false } } }, { agents: { a: { earn: { pendingListingSends: [] }, refills: [{ ts: 1, signature: "s" }] } } },
  ]) { save(settled); expect(savedPaymentStatus(f.data), JSON.stringify(settled)).toBe("idle"); }
  for (const open of [
    { jobs: { j: { phase: "hiring" } } }, { jobs: { j: { phase: "hired", postingSend: { ...receipt, step: "activate" } } } }, { jobs: { j: { phase: "active", contestPending: receipt } } },
    { moneyOperations: { m: { state: "pending", receipt } } }, { reviewIntents: { j: { receipt, confirmed: true } } },
    { childHires: { c: { view: { phase: "dispatching" } } } }, { agents: { a: { earn: { pendingListingSends: [receipt] }, refills: [] } } },
    { agents: { a: { earn: {}, refills: [{ ts: 1, signature: "s", work: { lastValidBlockHeight: "9", fee: "1", rate: 1 } }] } } },
  ]) { save(open); expect(savedPaymentStatus(f.data), JSON.stringify(open)).toBe("paying"); }
  writeFileSync(join(f.data, "state.json"), "?", { mode: 0o600 });
  expect(savedPaymentStatus(f.data)).toBe("unknown");
});

it("knows offline what needs this wallet later: a held price, and a delivery that is not paid yet", () => {
  const f = profile();
  const order = { role: "buying", phase: "active", outcome: null };
  const save = (jobs: object) => writeFileSync(join(f.data, "state.json"), JSON.stringify({ jobs, agents: {} }), { mode: 0o600 });
  const delivered = (settled: boolean) => {
    const state = loadState(f.journal("agent_worker"));
    state.submissions = [{ task, submissionSignature: null, resultUri: "agenc://result", resultHashHex: execution.resultHashHex, rewardAmount: "1", submittedAt: at,
      settled, ...(settled && { outcome: "accepted" as const, settledAt: at, earnedLamports: null, settlementSignature: null }) }];
    saveState(f.journal("agent_worker"), state);
  };
  expect(savedHeldStatus(f.data)).toBe("idle");
  save({ a: { ...order, phase: "done", outcome: "paid" }, b: { ...order, phase: "failed" }, c: { ...order, phase: "needs_approval" }, d: { ...order, role: "working" } });
  expect(savedHeldStatus(f.data)).toBe("idle");
  for (const phase of ["hired", "active"]) { save({ a: { ...order, phase } }); expect(savedHeldStatus(f.data), phase).toBe("ordered"); }
  // The price is held, nothing is under way: an update may go on.
  expect(savedPaymentStatus(f.data)).toBe("idle");
  delivered(false);
  expect(savedHeldStatus(f.data)).toBe("unpaid");
  delivered(true);
  expect(savedHeldStatus(f.data)).toBe("ordered");
  writeFileSync(join(f.data, "state.json"), "?", { mode: 0o600 });
  expect(savedHeldStatus(f.data)).toBe("unknown");
});

it("hands over the 0.1.24b signature-only journal and fences its recovery during the update", async () => {
  const f = profile();
  const agent = "agent_legacy";
  const dir = f.journal(agent);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "state.json");
  writeFileSync(file, readFileSync(new URL("../../agenc-worker/tests/fixtures/automatic-claim-0.1.24b.json", import.meta.url)), { mode: 0o600 });
  const original = readFileSync(file, "utf8");
  for (let generation = 0; generation < 2; generation++) {
    const gate = new PaidExecutions();
    const unwatch = watchPaidClaims(f.data, [agent], gate);
    try {
      expect(f.words()).toEqual([]);
      expect(savedClaimStatus(f.data)).toBe("idle");
      await gate.drain();
      expect(() => f.mark({ ...loadState(dir).openClaim!, phase: "claimed" }, agent)).toThrow(ClaimAdmissionPaused);
      expect(readFileSync(file, "utf8")).toBe(original);
    } finally { unwatch(); }
  }
});
