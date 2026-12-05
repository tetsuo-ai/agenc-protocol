import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { acquireDirectoryLock, acquireServiceLock } from "../src/store.js";
import { KeyVault, writePrivateFileAtomic } from "../src/vault.js";
import { AgencWallet } from "../src/wallet.js";

const directory = () => mkdtempSync(path.join(tmpdir(), "wallet-lock-"));

it("takes the OS lock before first creation and before checking an existing secret", async () => {
  const dataDir = directory();
  const file = path.join(dataDir, "vault.json");
  const secret = Buffer.alloc(32, 1);
  const release = acquireServiceLock(dataDir);
  const prepare = vi.fn((): never => { throw new Error("unexpected wallet setup"); });
  try {
    await expect(AgencWallet.openConfigured({ dataDir, unlockSecret: secret }, prepare)).rejects.toMatchObject({ code: "BUSY" });
    expect(existsSync(file)).toBe(false);
    const vault = KeyVault.open({ file, secret });
    const main = await vault.create("main");
    expect(() => writePrivateFileAtomic(file, "second creation", "create")).toThrowError(expect.objectContaining({ code: "EEXIST" }));
    await expect(AgencWallet.openConfigured({ dataDir, unlockSecret: Buffer.alloc(32, 2) }, prepare))
      .rejects.toMatchObject({ code: "BUSY" });
    expect(KeyVault.open({ file, secret, create: false }).address("main")).toBe(main);
    expect(prepare).not.toHaveBeenCalled();
  } finally { release(); }
});

it("leaves an incomplete legacy PID in place", () => {
  const dir = directory();
  const pid = path.join(dir, "service.lock");
  writeFileSync(pid, "");
  expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
  expect(readFileSync(pid, "utf8")).toBe("");
});

it("recovers a new owner after a crash without removing a legacy PID file", async () => {
  const dir = directory();
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { acquireServiceLock } from "./src/store.ts";
    const release = acquireServiceLock(process.argv[1]);
    process.stdout.write("ready");
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
  `, dir], { stdio: ["pipe", "pipe", "inherit"] });
  const gone = once(child, "exit");
  try {
    await Promise.race([once(child.stdout, "data"), gone.then(() => { throw new Error("lock holder exited early"); })]);
    expect(() => acquireDirectoryLock(dir, "service-lock.sqlite")).toThrowError(expect.objectContaining({ code: "BUSY" }));
  } finally {
    child.stdin.end();
    await gone;
  }
  acquireServiceLock(dir)();
});


it("leaves stale-PID cleanup to the 0.1.24b starter that already read the file", async () => {
  const dir = directory();
  const file = path.join(dir, "service.lock");
  writeFileSync(file, "2147483647");
  // The shipped two-attempt wx protocol pauses here after deciding the PID is stale.
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
    const file = process.argv[1];
    if (readFileSync(file, "utf8") !== "2147483647") process.exit(1);
    process.stdout.write("read");
    process.stdin.once("data", () => {
      unlinkSync(file);
      writeFileSync(file, String(process.pid), { flag: "wx" });
      process.stdout.write("owned");
      process.stdin.once("end", () => unlinkSync(file));
    });
  `, file], { stdio: ["pipe", "pipe", "inherit"] });
  const gone = once(child, "exit");
  const next = () => Promise.race([once(child.stdout, "data"), gone.then(() => { throw Error("legacy starter exited early"); })]);
  try {
    await next();
    expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
    expect(readFileSync(file, "utf8")).toBe("2147483647");
    const owns = next();
    child.stdin.write("continue");
    await owns;
    expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
    expect(readFileSync(file, "utf8")).toBe(String(child.pid));
  } finally { child.stdin.end(); await gone; }
  const release = acquireServiceLock(dir);
  // A legacy starter resuming a delayed stale-lock cleanup cannot remove this generation.
  expect(() => unlinkSync(file)).toThrow();
  expect(() => writeFileSync(file, "1", { flag: "wx" })).toThrow();
  const pid = path.join(file, "pid");
  // A replaced PID can even have the same value. Its inode belongs to another start.
  unlinkSync(pid);
  writeFileSync(pid, String(process.pid));
  release();
  expect(readFileSync(pid, "utf8")).toBe(String(process.pid));
});
