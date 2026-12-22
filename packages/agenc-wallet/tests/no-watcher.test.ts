import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { earnOptions } from "../src/earn-bootstrap.js";

vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(),
  watch: () => { throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" }); } }));

it("takes a job also where the computer has no file watcher left, and still sees the setting go off", () => {
  const dir = mkdtempSync(join(tmpdir(), "no-watcher-")), setting = join(dir, "take-jobs.json");
  try {
    writeFileSync(setting, '{"takeJobsFromOthers":true}\n');
    const options = earnOptions({ unlockSecret: "s", ownerToken: "t", earn: { executor: null, chosenRoomSetting: setting } } as Parameters<typeof earnOptions>[0]);
    const revoked = vi.fn(), unwatch = options.watchChosenRoom!(revoked);
    expect(options.chosenRoomEnabled!()).toBe(true);
    // A take reads it every 25 ms beside the watcher (earn.ts, `withChosenRoom`).
    writeFileSync(setting, '{"takeJobsFromOthers":false}\n');
    expect(options.chosenRoomEnabled!()).toBe(false);
    unwatch();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
