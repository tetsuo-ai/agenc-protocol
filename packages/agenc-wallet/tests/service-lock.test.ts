import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { acquireDirectoryLock, acquireServiceLock } from "../src/store.js";
import { KeyVault, writePrivateFileAtomic } from "../src/vault.js";
import { AgencWallet } from "../src/wallet.js";

vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawnSync: vi.fn(original.spawnSync) };
});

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


function legacyChild(file: string, program: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
    const file = process.argv[1];
    ${program}
  `, file], { stdio: ["pipe", "pipe", "inherit"] });
  const exit = once(child, "exit");
  const ready = once(child.stdout, "data");
  return { child, exit, ready };
}

it("recovers a plain PID left by an interrupted old wallet on its first launch", async () => {
  const dir = directory();
  const file = path.join(dir, "service.lock");
  const old = legacyChild(file, 'writeFileSync(file, String(process.pid), {flag: "wx"}); process.stdout.write("ready");');
  expect((await old.exit)[0]).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(String(old.child.pid));
  const release = acquireServiceLock(dir);
  try {
    expect(readFileSync(path.join(file, "pid"), "utf8")).toBe(String(process.pid));
    expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
  } finally { release(); }
  for (let i = 0; i < 4; i++) acquireServiceLock(dir)();
});

it("preserves the live old wallet's regular PID file", async () => {
  const dir = directory();
  const file = path.join(dir, "service.lock");
  const old = legacyChild(file, `
    writeFileSync(file, String(process.pid), {flag: "wx"});
    process.stdout.write("ready");
    process.stdin.resume();
    process.stdin.once("end", () => unlinkSync(file));
  `);
  try {
    await old.ready;
    const before = lstatSync(file, { bigint: true });
    expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
    expect(lstatSync(file, { bigint: true }).ino).toBe(before.ino);
    expect(readFileSync(file, "utf8")).toBe(String(old.child.pid));
  } finally { old.child.stdin.end(); await old.exit; }
  acquireServiceLock(dir)();
});

it("recovers a PID file older than the unrelated process now using that PID", async () => {
  const dir = directory();
  const file = path.join(dir, "service.lock");
  writeFileSync(file, "");
  const written = lstatSync(file).mtime;
  // ps reports whole seconds. Model reuse after the timestamp precision margin.
  await new Promise(resolve => setTimeout(resolve, 2200));
  const other = legacyChild(file, 'process.stdout.write("ready"); process.stdin.resume();');
  try {
    await other.ready;
    writeFileSync(file, String(other.child.pid));
    utimesSync(file, written, written);
    acquireServiceLock(dir)();
    expect(other.child.exitCode).toBeNull();
  } finally { other.child.stdin.end(); await other.exit; }
}, 30_000);

it("fences an old launcher paused between its stale read and unlink", async () => {
  const dir = directory();
  const file = path.join(dir, "service.lock");
  writeFileSync(file, "2147483647");
  const old = legacyChild(file, `
    if (readFileSync(file, "utf8") !== "2147483647") process.exit(1);
    process.stdout.write("stale");
    process.stdin.once("data", () => {
      // The shipped launcher ignores a failed unlink, then retries wx.
      try { unlinkSync(file); } catch {}
      try { writeFileSync(file, String(process.pid), { flag: "wx" }); process.exit(2); } catch {}
      process.exit(0);
    });
  `);
  let release: (() => void) | undefined;
  try {
    await old.ready;
    release = acquireServiceLock(dir);
    old.child.stdin.write("continue");
    expect((await old.exit)[0]).toBe(0);
    const pid = path.join(file, "pid");
    expect(readFileSync(pid, "utf8")).toBe(String(process.pid));
    // Release still identifies the published inode, even with identical contents.
    unlinkSync(pid);
    writeFileSync(pid, String(process.pid));
    release();
    expect(readFileSync(pid, "utf8")).toBe(String(process.pid));
  } finally { old.child.stdin.end(); release?.(); await old.exit; }
}, 30_000);

it.skipIf(process.platform === "win32")("keeps the fence after an exchange captured a still-live old starter", async () => {
  const dir = directory();
  const lock = path.join(dir, "service.lock");
  const captured = lock + ".migration";
  // A crash immediately after the atomic exchange leaves precisely these names.
  const old = legacyChild(captured, 'writeFileSync(file, String(process.pid)); process.stdout.write("ready"); process.stdin.resume();');
  try {
    await old.ready;
    mkdirSync(lock);
    expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
    expect(() => unlinkSync(lock)).toThrow();
    expect(existsSync(path.join(lock, "pid"))).toBe(false);
  } finally { old.child.stdin.end(); await old.exit; }
  acquireServiceLock(dir)();
  expect(existsSync(captured)).toBe(false);
});

it.skipIf(process.platform === "win32")("checks the displaced inode when an old starter wins wx before exchange", async () => {
  const dir = directory();
  const lock = path.join(dir, "service.lock");
  writeFileSync(lock, "2147483647");
  const original = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(spawnSync).mockImplementationOnce((command, args, options) => {
    // At the syscall boundary the old launcher has replaced the checked inode.
    unlinkSync(lock);
    writeFileSync(lock, String(process.pid), { flag: "wx" });
    return original.spawnSync(command, args, options);
  });
  expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
  expect(readFileSync(lock + ".migration", "utf8")).toBe(String(process.pid));
  expect(existsSync(path.join(lock, "pid"))).toBe(false);
  expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
});
