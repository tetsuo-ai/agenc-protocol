import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

it("holds an OS lock across processes and recovers after the holder exits without cleanup", async () => {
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
