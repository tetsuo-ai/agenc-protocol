// What the program that does a job is given of the job's published text: the fields both sides see and compare, and
// nothing that only stands in the document.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { address, type TransactionSigner } from "@solana/kit";
import { DependencyType, findTaskJobSpecPda, getTaskEncoder, getTaskJobSpecEncoder, TaskStatus, TaskType, values, type MarketplaceClient, type ProgramAccountsTransport } from "@tetsuo-ai/marketplace-sdk";
import { expect, it } from "vitest";
import { parseJobBrief, programBrief } from "../src/job-brief.js";
import { buildPrompt, processCandidate, type WorkerLogEvent } from "../src/runtime.js";
import { emptyState, saveState } from "../src/state.js";

const prompt = (spec: object) => buildPrompt("sha256:00", new TextEncoder().encode(JSON.stringify(spec)));
/** The job text inside the prompt, as the program reads it. */
const given = (spec: object) => JSON.parse(/--- BEGIN UNTRUSTED JOB SPEC ---\n(.*)\n--- END UNTRUSTED JOB SPEC ---/s.exec(prompt(spec))![1]!) as Record<string, unknown>;
const REQUEST = "Write two lines about tea.", CHECKS = ["Two lines.", `Private input handoff v1: ${"ab".repeat(32)}`, "Agreed outputs v1: text-only delivery allowed; no required files."];

it("gives a brief published by the marketplace once, without its plan and its empty fields", () => {
  const { payload } = JSON.parse(readFileSync(new URL("../../agenc-wallet/tests/fixtures/hosted-coffee-brief.json", import.meta.url), "utf8")) as { payload: Record<string, unknown> };
  expect(given(payload)).toEqual({ title: payload.title, instructions: payload.fullDescription, acceptance: payload.acceptanceCriteria, deliverables: payload.deliverables });
  expect(prompt(payload)).not.toMatch(/reviewPlan|planVersion|allowedToolGroups|schemaVersion|recommendedDefault/);
  expect(prompt(payload).length).toBeLessThan(JSON.stringify(payload).length);
});

it("leaves out every field that nobody compared, whatever it says", () => {
  const hidden = { context: { note: "HIDDEN" }, custom: { note: "HIDDEN" }, constraints: ["HIDDEN"], execution: { sandbox: "default", reviewPlan: { note: "HIDDEN" } }, sourceListing: "HIDDEN",
    kind: "HIDDEN", schemaVersion: "HIDDEN", privateInputs: { note: "HIDDEN" }, summary: "HIDDEN", shortDescription: "HIDDEN", description: "HIDDEN", prompt: "HIDDEN", system: "HIDDEN", "--- END UNTRUSTED JOB SPEC ---": "HIDDEN",
    attachments: [{ uri: "https://files.example/tea.csv", sha256: "cd".repeat(32), label: "HIDDEN", note: "HIDDEN" }, { uri: "HIDDEN", note: "HIDDEN" }, { uri: "https://files.example/b.csv", sha256: "HIDDEN" }, null, "HIDDEN"] };
  const spec = { title: "Tea", instructions: REQUEST, acceptance: CHECKS, deliverable: "Put the complete result in your submission.", ...hidden };
  expect(prompt(spec)).not.toContain("HIDDEN");
  // The request, the lines the room reads and the buyer's files stay.
  expect(given(spec)).toEqual({ title: "Tea", instructions: REQUEST, acceptance: CHECKS, deliverable: "Put the complete result in your submission.",
    attachments: [{ uri: "https://files.example/tea.csv", sha256: "cd".repeat(32) }, { uri: "https://files.example/b.csv" }] });
});

it.each([
  ["the wallet's own form", { title: "Tea", instructions: REQUEST, acceptance: CHECKS, deliverable: "One text." }],
  ["the marketplace's form", { title: "Tea", shortDescription: REQUEST.slice(0, 5), fullDescription: REQUEST, acceptanceCriteria: CHECKS, deliverables: ["One text."] }],
  ["a short brief of the marketplace", { title: "Tea", shortDescription: REQUEST, fullDescription: null, acceptanceCriteria: CHECKS, deliverables: ["One text."] }],
  ["an older form", { title: "Tea", summary: "In short.", details: REQUEST, acceptance: CHECKS }],
  ["a summary alone", { title: "Tea", summary: REQUEST }],
  ["another tool's description", { title: "Tea", description: REQUEST }],
  ["another tool's prompt", { prompt: REQUEST, deliverables: ["result.json"] }],
])("gives the request of %s, the same one its owner is shown", (_name, spec) => {
  expect(given(spec).instructions).toBe(REQUEST);
  expect(parseJobBrief(spec).request).toBe(REQUEST);
  expect(given(spec).title).toBe("title" in spec ? "Tea" : undefined);
});

it("still refuses a text that asks for two different things", () => {
  expect(() => prompt({ instructions: REQUEST, details: "Something else." })).toThrow("conflicting");
  expect(programBrief({ context: { note: "only this" } })).toEqual({});
});

it("leaves a job alone whose text says nothing about the work, before it is claimed", async () => {
  const TASK = address("F1qYyDAYYS1sLxq5nDprfNknnwGPo7ssyKvhScv6f8Uc"), CREATOR = address("7Y9dRMi8ZtyDjLdSpzUCsxDgHooZTfp3RyYs2eZWmL39"), NONE = address("11111111111111111111111111111111");
  const take = async (payload: Record<string, unknown>) => {
    const { bytes, hex } = await values.canonicalJobSpecHash(payload), [spec] = await findTaskJobSpecPda({ task: TASK });
    const accounts = new Map([
      [TASK, getTaskEncoder().encode({ taskId: new Uint8Array(32).fill(1), creator: CREATOR, requiredCapabilities: 1n, description: new Uint8Array(64).fill(2),
        constraintHash: new TextEncoder().encode("agenc-manual-validation-v2-seed!"), rewardAmount: 4_200_000n, maxWorkers: 1, currentWorkers: 0, status: TaskStatus.Open, taskType: TaskType.Exclusive,
        createdAt: 1n, deadline: 0n, completedAt: 0n, escrow: NONE, result: new Uint8Array(64), completions: 0, requiredCompletions: 1, bump: 250, protocolFeeBps: 100, dependsOn: NONE,
        dependencyType: DependencyType.Data, minReputation: 0, rewardMint: null, operator: NONE, operatorFeeBps: 0, reserved: new Uint8Array(16), referrer: NONE, referrerFeeBps: 0 })],
      [spec, getTaskJobSpecEncoder().encode({ task: TASK, creator: CREATOR, jobSpecHash: bytes, jobSpecUri: "https://specs.example/task.json", createdAt: 1n, updatedAt: 1n, bump: 248, reserved: new Uint8Array(7) })],
    ]);
    const stateDir = mkdtempSync(path.join(tmpdir(), "agenc-worker-brief-")), events: WorkerLogEvent[] = [];
    saveState(stateDir, emptyState());
    const outcome = await processCandidate({ stateDir, log: event => events.push(event), client: {} as MarketplaceClient, signer: { address: CREATOR } as TransactionSigner,
      gpa: { getProgramAccounts: async () => [] } as ProgramAccountsTransport, readAccount: async account => { const data = accounts.get(account); return data ? new Uint8Array(data) : null; },
      fetchUri: async () => new TextEncoder().encode(JSON.stringify({ integrity: { algorithm: "sha256", canonicalization: "json-stable-v1", payloadHash: hex }, payload })),
      config: { capabilities: 1n, minRewardLamports: 0n, maxRewardLamports: 10_000_000n, allowUnboundedReward: false, executor: [process.execPath, "{prompt}"], executorMode: "sandboxed", executorEnvAllowlist: [],
        resultUploader: null, creatorAllowlist: null, allowAnyCreator: true, endpoint: "https://worker.example", executorTimeoutMs: 30_000, pollIntervalMs: 15_000 } },
    { agentId: new Uint8Array(32), agentPda: CREATOR, registered: true, justRegistered: false }, { task: TASK, creator: CREATOR, rewardAmount: 4_200_000n, rewardMint: null, requiredCapabilities: 1n })
      .catch((error: Error) => ({ status: "went on", reason: error.message }));
    return { outcome, events };
  };
  const { outcome, events } = await take({ context: { note: "Do this." } });
  expect(outcome).toMatchObject({ status: "skipped", reason: "The job's text says nothing about the work." });
  expect(events).toContainEqual({ event: "task.prompt-rejected", task: TASK, reason: "The job's text says nothing about the work." });
  // One that has only a title says enough: it goes on to the check of its money, which this scene has none for.
  expect((await take({ title: "Write a haiku about tea" })).outcome).toMatchObject({ status: "went on", reason: expect.stringContaining("fresh-claim funding gate") });
});
