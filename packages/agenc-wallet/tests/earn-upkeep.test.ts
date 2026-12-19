import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { emptyState, loadState, saveState } from "@tetsuo-ai/agenc-worker";
import { getAddressDecoder, type KeyPairSigner } from "@solana/kit";
import { withFiles } from "../src/client/delivery-files.js";
import type { Chain } from "../src/chain.js";
import type { MarketServices } from "../src/services.js";
import { EarnHost } from "../src/earn.js";

const calls = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock("@tetsuo-ai/agenc-worker", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tetsuo-ai/agenc-worker")>(),
  checkSettlements: vi.fn(async () => { calls.order.push("reconcile"); return []; }),
  runUpkeep: vi.fn(async () => { calls.order.push("collect overdue reviews"); }),
  runUp: vi.fn(async () => { throw new Error("must not look for work"); }),
}));
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  calls.order.length = 0;
});

it.each(["executed", "uploading", "single newline", "signed", "submitted hash", "changed file"])(
  "restores only unfinished paired uploads across two starts (%s)", mode => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "earn-restart-"));
    folders.push(dataDir);
    const prefix = "agenc://artifact/sha256/";
    const dir = path.join(dataDir, "agent");
    const restart = () => new EarnHost({
      dataDir, chain: {} as Chain, services: { fileLinkPrefix: prefix } as MarketServices,
      options: { executor: null }, log: vi.fn(), notify: vi.fn(),
    }).cleanOutbox("agent", true);
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const content = "A report";
    const file = { name: "report.txt", type: "text/plain", bytes: content.length, sha256: sha(content) };
    const correct = withFiles("Report attached.", [file], prefix);
    const original = mode === "single newline" ? correct : correct + "\n";
    const now = new Date().toISOString();
    const task = getAddressDecoder().decode(new Uint8Array(32).fill(1));
    const execution = (body: string) => ({ executedAt: now, rewardAmount: "100",
      resultBytesBase64: Buffer.from(body).toString("base64"), resultHashHex: sha(body) });
    const state = emptyState();
    state.openClaim = { task, claimedAt: now, phase: mode === "executed" ? "executed" : "uploading", execution: execution(original) };
    if (mode === "signed") {
      state.openClaim.chosen = true;
      state.openClaim.phase = "executed";
      state.openClaim.chosenAttempt = {
        signature: "a".repeat(88), lastValidBlockHeight: "100", signedTransaction: Buffer.from("signed").toString("base64"),
        delivery: { resultHashHex: sha(original), rewardAmount: "100", resultUri: prefix + sha(original), preparedAt: now },
      };
    }
    if (mode === "submitted hash") state.submissions.push({
      task: getAddressDecoder().decode(new Uint8Array(32).fill(2)), submittedAt: now, submissionSignature: null,
      resultUri: prefix + sha(original), resultHashHex: sha(original), rewardAmount: "100", settled: false,
    });
    saveState(dir, state);
    const staged = path.join(dir, "outbox", file.sha256);
    mkdirSync(path.dirname(staged));
    const bytes = mode === "changed file" ? "B report" : content;
    writeFileSync(staged, bytes);
    const expected = mode === "executed" || mode === "uploading" ? correct : original;
    for (let start = 0; start < 2; start++) {
      restart();
      expect(loadState(dir)).toEqual({ ...state, openClaim: { ...state.openClaim, execution: execution(expected) } });
      expect(readFileSync(staged, "utf8")).toBe(bytes);
    }
  },
);

it("reconciles before and after overdue-review collection with no executor or earning loop", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "earn-upkeep-"));
  folders.push(dataDir);
  const state = emptyState();
  state.agentIdHex = "ab".repeat(32);
  saveState(path.join(dataDir, "agent"), state);
  const host = new EarnHost({
    dataDir, chain: { clientFor: () => ({}) } as unknown as Chain,
    services: {} as MarketServices, options: { executor: null }, log: vi.fn(), notify: vi.fn(),
  });
  await host.tidyUp({ agentId: "agent", signer: {} as KeyPairSigner, minRewardLamports: 0n });
  expect(calls.order).toEqual(["reconcile", "collect overdue reviews", "reconcile"]);
  expect(host.state("agent").state).toBe("off");
});
