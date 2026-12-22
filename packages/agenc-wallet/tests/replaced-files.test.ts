// The wallet replaces its records by a rename. Until the folder is flushed as
// well, a power cut can bring the old file back, for example without a new key.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateKeyPairSigner } from "@solana/kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssignedRooms } from "../src/assigned-room.js";
import { createBackup, restoreBackup, writeBackupFile } from "../src/backup.js";
import type { JobView } from "../src/client/types.js";
import { ConnectionGrants } from "../src/connection-grants.js";
import { ExchangeJournal } from "../src/private-inputs.js";
import { StateStore } from "../src/store.js";
import { loadUnlockServerKey } from "../src/unlock-server.js";
import { KeyVault } from "../src/vault.js";

/** Every rename and every flush, in the order the disk sees them. */
const disk = vi.hoisted(() => ({ steps: [] as string[], names: new Map<number, string>(), failFolder: "" }));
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
      disk.steps.push(`rename ${to}`);
    },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      fs.writeFileSync(...args);
      if ((args[2] as { flush?: boolean } | undefined)?.flush) disk.steps.push(`flush ${String(args[0])}`);
    },
    fsyncSync: (fd: number) => {
      const name = disk.names.get(fd)!;
      if (name === disk.failFolder) throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
      fs.fsyncSync(fd);
      disk.steps.push(`flush ${name}`);
    },
  };
});

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "agenc-wallet-replaced-"));
  disk.steps.length = 0;
});
afterEach(() => { disk.failFolder = ""; });

/** The last file renamed into place, and what reached the disk after it. */
function lastRename(): { file: string; after: string[] } {
  const at = disk.steps.map((step) => step.startsWith("rename ")).lastIndexOf(true);
  return { file: disk.steps[at]!.slice("rename ".length), after: disk.steps.slice(at + 1) };
}

const REPLACED: [string, () => Promise<string>][] = [
  ["the key file with a new key", async () => {
    const file = path.join(folder, "vault.json");
    const vault = KeyVault.open({ file, secret: randomBytes(32) });
    await vault.create("agent:one");
    return file;
  }],
  ["the journal", async () => {
    const file = path.join(folder, "state.json");
    StateStore.open(file).update((draft) => { draft.lastMainLamports = "1"; });
    return file;
  }],
  ["the connected programs", async () => {
    const file = path.join(folder, "connection-grants.json");
    new ConnectionGrants(file, "/tmp/broker.sock").invite({ label: "Editor", project: "Notes", agentId: "agent_1", access: "read" });
    return file;
  }],
  ["a private exchange record", async () => {
    const journal = await ExchangeJournal.open(folder, await generateKeyPairSigner());
    journal.write("key", { secret: "invented" });
    return lastRename().file;
  }],
  ["the room of a job", async () => {
    const job = { task: "T".repeat(32), parties: { workerRegistration: "W".repeat(32), claimedAt: 5 } } as unknown as JobView;
    new AssignedRooms(folder, undefined).bind(job, "c".repeat(64));
    return lastRename().file;
  }],
  ["a backup", async () => {
    const file = path.join(folder, "wallet.agencbackup");
    writeBackupFile(file, "sealed");
    return file;
  }],
];

it.skipIf(process.platform === "win32").each(REPLACED)("flushes the folder once after replacing %s", async (_what, replace) => {
  const file = await replace();
  expect(lastRename()).toEqual({ file, after: [`flush ${path.dirname(file)}`] });
});

it.skipIf(process.platform === "win32")("still saves a backup on a drive that cannot flush a folder", () => {
  disk.failFolder = folder;
  const file = path.join(folder, "wallet.agencbackup");
  expect(() => writeBackupFile(file, "sealed")).not.toThrow();
  expect(lastRename()).toEqual({ file, after: [] });
});

it.skipIf(process.platform === "win32")("flushes the journals a restore puts in place, and their folders", async () => {
  const [source, target] = [path.join(folder, "source"), path.join(folder, "target")];
  const [secret, password] = [randomBytes(32), "correct horse battery"];
  const vault = KeyVault.open({ file: path.join(source, "vault.json"), secret });
  await vault.create("main");
  const journals = ["state.json", "earn/a1/state.json"];
  mkdirSync(path.join(source, "earn", "a1"), { recursive: true });
  for (const name of journals) writeFileSync(path.join(source, name), JSON.stringify({ version: 1, agents: {} }));
  const { text } = await createBackup({ dataDir: source, vault, password, network: "mainnet", agents: 0, now: 1 });
  disk.steps.length = 0;
  await restoreBackup({ dataDir: target, unlockSecret: secret, text, password, network: "mainnet", now: 2 });
  for (const file of journals.map((name) => path.join(target, name))) {
    expect(disk.steps).toContain(`flush ${file}`);
    expect(disk.steps.slice(disk.steps.indexOf(`flush ${file}`))).toContain(`flush ${path.dirname(file)}`);
  }
});

it("flushes a new unlock key before anything relies on it", () => {
  const file = path.join(folder, "unlock.key");
  expect(loadUnlockServerKey(file)).toHaveLength(32);
  expect(disk.steps).toEqual([`flush ${file}`]);
});
