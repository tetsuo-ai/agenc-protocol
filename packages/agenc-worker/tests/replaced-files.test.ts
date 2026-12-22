// The worker replaces its saved results by a rename. Until the folder is
// flushed as well, a power cut can bring the old file back.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { address } from "@solana/kit";
import { beforeEach, expect, it, vi } from "vitest";
import { keepOwnResult, recordRoomResult, recordTakeCard } from "../src/chosen-own.js";
import { sha256Hex } from "../src/result.js";
import { emptyState, saveState, type OpenClaim } from "../src/state.js";

/** Every rename and every flush, in the order the disk sees them. */
const disk = vi.hoisted(() => ({ steps: [] as string[], names: new Map<number, string>() }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      disk.names.set(fd, String(args[0]));
      return fd;
    },
    renameSync: (from: string, to: string) => {
      fs.renameSync(from, to);
      disk.steps.push("rename");
    },
    fsyncSync: (fd: number) => {
      fs.fsyncSync(fd);
      disk.steps.push(`flush ${disk.names.get(fd)}`);
    },
  };
});

const TASK = address("F1qYyDAYYS1sLxq5nDprfNknnwGPo7ssyKvhScv6f8Uc");
const result = Buffer.from("The room's text.");
const claim: OpenClaim = {
  task: TASK,
  claimedAt: "2026-07-18T00:00:00.000Z",
  phase: "executed",
  chosen: true,
  claimTransactionSignature: "claim-signature",
  execution: {
    resultBytesBase64: result.toString("base64"),
    resultHashHex: sha256Hex(result),
    rewardAmount: "1",
    executedAt: "2026-07-18T00:01:00.000Z",
  },
};

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "agenc-worker-replaced-"));
  saveState(folder, { ...emptyState(), agentIdHex: "ab".repeat(32), openClaim: claim });
  disk.steps.length = 0;
});

it.skipIf(process.platform === "win32").each<[string, () => void]>([
  ["the journal", () => saveState(folder, { ...emptyState(), openClaim: claim })],
  ["the link to a Take card", () => recordTakeCard(folder, claim, "work_1")],
  ["the proof of a room's result", () => recordRoomResult(folder, claim)],
  ["a proposed text", () => { keepOwnResult(folder, TASK, Buffer.from("My text."), "1", undefined, true); }],
  ["the owner's text", () => { keepOwnResult(folder, TASK, Buffer.from("My text."), "1"); }],
])("flushes the folder once after replacing %s", (_what, replace) => {
  replace();
  expect(disk.steps.slice(disk.steps.lastIndexOf("rename") + 1)).toEqual([`flush ${folder}`]);
});
