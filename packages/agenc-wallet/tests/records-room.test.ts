// The wallet's records are one file with a fixed largest size. Requests that wait and jobs that ended keep their texts in
// it, so both have a share of their own. What the wallet must be able to save, open money above all, always finds room.
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { admitWaitingRequest, MAX_STATE_BYTES, MAX_WAITING_BYTES, MAX_WAITING_REQUESTS, ROOMY_BYTES, StateStore,
  type ApprovalRecord, type JobRecord, type WalletState } from "../src/store.js";

const NOW = 1_800_000_000_000;
const TEXT = "一".repeat(4_000);
const CHECKS = Array.from({ length: 8 }, () => "一".repeat(300));

let dir: string | undefined;
let store: StateStore | undefined;
afterEach(() => {
  store?.close();
  store = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});
const file = () => path.join(dir ??= mkdtempSync(path.join(tmpdir(), "agenc-records-room-")), "state.json");

/** A request with the longest texts a call may carry, and its approval. */
function add(state: Pick<WalletState, "jobs" | "approvals">, index: number, phase: JobRecord["phase"], status: ApprovalRecord["status"], patch: Partial<JobRecord> = {}) {
  const id = `job_${index}`, approvalId = `ok_${index}`;
  state.jobs[id] = { id, role: "buying", kind: "request", agentId: "agent_a", createdAt: NOW + index, updatedAt: NOW + index, idempotencyKey: `key-${index}`,
    title: "Work", request: TEXT, acceptance: CHECKS, jobSpec: { instructions: TEXT, acceptance: CHECKS }, phase, hireAttemptAt: null, hiredAt: null,
    signatures: {}, changes: [], result: null, tidied: false, error: null, approvalId, ...patch } as unknown as JobRecord;
  state.approvals[approvalId] = { id: approvalId, jobId: id, agentId: "agent_a", status, request: TEXT, acceptance: CHECKS, createdAt: NOW + index,
    expiresAt: NOW + 1_800_000 } as unknown as ApprovalRecord;
}
const room = (state: Pick<WalletState, "jobs" | "approvals">, jobs: JobRecord[]) =>
  jobs.reduce((sum, job) => sum + Buffer.byteLength(JSON.stringify(job)) + Buffer.byteLength(JSON.stringify(state.approvals[job.approvalId!])), 0);

it("lets the oldest finished jobs fall off when their texts fill the records, and answers a repeated call about them", () => {
  store = StateStore.open(file(), NOW);
  for (let round = 0; round < 6; round += 1) store.update(draft => {
    for (let index = round * 80; index < (round + 1) * 80; index += 1) add(draft, index, "declined", "expired");
    // Money that is still out stays, whatever its age.
    add(draft, -1, "active", "approved", { hireAttemptAt: NOW });
  });
  const kept = Object.values(store.state.jobs).filter(job => job.phase === "declined");
  store.checkpoint();
  expect(statSync(file()).size).toBeLessThanOrEqual(ROOMY_BYTES);
  expect(kept.length).toBeGreaterThan(200);
  expect(kept.map(job => job.id)).toEqual(Array.from({ length: kept.length }, (_, index) => `job_${480 - kept.length + index}`));
  expect(store.state.jobs["job_-1"]?.phase).toBe("active");
  expect(Object.keys(store.state.approvals)).toHaveLength(kept.length + 1);
  expect(store.purchase(JSON.stringify(["agent_a", "request", "key-0"]))?.phase).toBe("declined");
});

it("keeps 500 finished jobs of an ordinary size, as before", () => {
  store = StateStore.open(file(), NOW);
  store.update(draft => {
    for (let index = 0; index < 510; index += 1)
      add(draft, index, "done", "approved", { request: "A logo.", acceptance: [], jobSpec: {}, tidied: true, hireAttemptAt: NOW });
    for (const approval of Object.values(draft.approvals)) { approval.request = "A logo."; approval.acceptance = []; }
  });
  store.update(() => {});
  expect(Object.keys(store.state.jobs)).toHaveLength(500);
  expect(store.state.jobs.job_9).toBeUndefined();
});

it("drops finished jobs earlier when open jobs need the room", () => {
  store = StateStore.open(file(), NOW);
  store.update(draft => { for (let index = 0; index < 270; index += 1) add(draft, index, "declined", "expired"); });
  store.update(() => {});
  const before = Object.values(store.state.jobs).length;
  // Every one of these holds money: they all stay, and they can all be saved.
  for (let round = 0; round < 6; round += 1) store.update(draft => {
    for (let index = 0; index < 60; index += 1) add(draft, 1_000 + round * 60 + index, "active", "approved", { hireAttemptAt: NOW });
  });
  const jobs = Object.values(store.state.jobs);
  expect(jobs.filter(job => job.phase === "active")).toHaveLength(360);
  expect(jobs.filter(job => job.phase === "declined").length).toBeLessThan(before - 60);
  expect(statSync(file()).size).toBeLessThanOrEqual(MAX_STATE_BYTES);
});

it("saves again when an older version left the records full of waiting requests", () => {
  const state = { version: 1, createdAt: NOW, agents: {}, jobs: {}, approvals: {}, activity: [], lastSolUsd: null, lastMainLamports: null } as unknown as WalletState;
  add(state, -1, "active", "approved", { hireAttemptAt: NOW });
  add(state, -2, "needs_approval", "pending", { fundingUnknown: true });
  let index = 0;
  while (Buffer.byteLength(JSON.stringify(state)) < MAX_STATE_BYTES - 100_000) for (let n = 0; n < 5 && index < 600; n += 1) add(state, index++, "needs_approval", "pending");
  while (Buffer.byteLength(JSON.stringify(state)) > MAX_STATE_BYTES) { index -= 1; delete state.jobs[`job_${index}`]; delete state.approvals[`ok_${index}`]; }
  // The last bytes too: an older version could write exactly as much.
  state.activity.push({ id: "act", ts: NOW, kind: "note", text: "", lamports: null, agentId: null, jobId: null, signature: null });
  state.activity[0]!.text = "x".repeat(MAX_STATE_BYTES - Buffer.byteLength(JSON.stringify(state)));
  writeFileSync(file(), JSON.stringify(state), { mode: 0o600 });
  expect(statSync(file()).size).toBe(MAX_STATE_BYTES);

  store = StateStore.open(file(), NOW);
  store.update(draft => { draft.lastMainLamports = "5000000000"; });
  expect(store.state.lastMainLamports).toBe("5000000000");
  expect(statSync(file()).size).toBeLessThan(MAX_STATE_BYTES - 2 * 1024 * 1024);
  const waiting = Object.values(store.state.approvals).filter(approval => approval.status === "pending");
  // The newest still wait, with the restored one whose money the chain has to tell about first.
  expect(waiting.map(approval => approval.id)).toContain("ok_-2");
  expect(waiting.map(approval => approval.id)).toContain(`ok_${index - 1}`);
  expect(waiting.every(approval => store!.state.jobs[approval.jobId]?.phase === "needs_approval")).toBe(true);
  expect(store.state.jobs["job_-1"]?.phase).toBe("active");
  expect(Object.values(store.state.jobs).filter(job => job.phase === "declined").at(-1)?.error).toBe("Nobody approved this in time. Nothing was spent.");
});

it("lets so many requests of one agent wait, and so much text of all of them", () => {
  const state = { jobs: {}, approvals: {} } as unknown as WalletState;
  for (let index = 0; index < MAX_WAITING_REQUESTS; index += 1) {
    admitWaitingRequest(state, "agent_a", NOW);
    add(state, index, "needs_approval", "pending");
  }
  expect(() => admitWaitingRequest(state, "agent_a", NOW)).toThrow(/wait for the owner's answer/);
  // Another agent has its own number.
  admitWaitingRequest(state, "agent_b", NOW);
  // One that was answered, or ran out, no longer counts.
  state.approvals.ok_3!.status = "declined";
  admitWaitingRequest(state, "agent_a", NOW);
  state.approvals.ok_3!.status = "pending";
  admitWaitingRequest(state, "agent_a", NOW + 1_800_000);
  while (room(state, Object.values(state.jobs)) < MAX_WAITING_BYTES) add(state, Object.keys(state.jobs).length, "needs_approval", "pending");
  expect(() => admitWaitingRequest(state, "agent_b", NOW)).toThrow(/wait for the owner's answer/);
});

it("keeps signatures, holds and unsettled daily charges when trimming by bytes", () => {
  store = StateStore.open(file(), NOW);
  store.update(draft => {
    const receipt = { signature: "pending", lastValidBlockHeight: "250" };
    add(draft, -1, "failed", "approved", { signatures: { hire: "pending" }, hireLastValidBlockHeight: "250" });
    add(draft, -2, "failed", "approved", { hireFailed: true });
    add(draft, -3, "done", "approved", { tidied: true, postingSend: { step: "cancel", ...receipt } });
    add(draft, -4, "done", "approved", { tidied: true, contestPending: receipt });
    add(draft, -5, "done", "approved", { tidied: true });
    draft.reviewIntents = { "job_-5": { payer: "payer", agentId: null, rate: null, quoteId: "review", action: "approve",
      createdAt: NOW, hashes: [], confirmed: false, receipt } };
    add(draft, -6, "done", "approved", { tidied: true });
    draft.moneyOperations = { rating: { id: "rating", jobId: "job_-6", fingerprint: "key", kind: "rating", payer: "agent",
      recipient: "recipient", amount: "1", fee: "5000", state: "failed", receipt, allowance: { agentId: "agent_a", usdPerSol: 100 } } };
    for (let index = 0; index < 460; index++) add(draft, index, "declined", "expired");
  });
  expect(store.state.jobs.job_0).toBeUndefined();
  for (let index = 1; index <= 6; index++) expect(store.state.jobs["job_-" + index]).toBeDefined();
});
