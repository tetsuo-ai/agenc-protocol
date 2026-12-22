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

it.each([
  ["dead PID", "2147483647"],
  ["empty file", ""],
  ["whitespace", "  \n"],
  ["malformed PID", "unfinished"],
  ["unheld PID of this process", String(process.pid)],
])("retires a legacy %s only under the SQLite lock", (_state, contents) => {
  const dir = directory();
  const lock = path.join(dir, "service.lock");
  writeFileSync(lock, contents);
  const unlock = acquireDirectoryLock(dir, "service-lock.sqlite");
  try {
    expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
    expect(readFileSync(lock, "utf8")).toBe(contents);
  } finally { unlock(); }
  const release = acquireServiceLock(dir);
  try { expect(readFileSync(path.join(lock, "pid"), "utf8")).toBe(String(process.pid)); }
  finally { release(); }
  expect(existsSync(lock)).toBe(false);
});

it.each(["live", "permission denied"])("preserves a %s legacy PID and returns the shipped refusal", state => {
  const dir = directory();
  const lock = path.join(dir, "service.lock");
  const contents = ` ${process.ppid}\n`;
  writeFileSync(lock, contents);
  const kill = vi.spyOn(process, "kill");
  if (state === "permission denied") kill.mockImplementation(() => { throw Object.assign(new Error(), {code: "EPERM"}); });
  try {
    expect(() => acquireServiceLock(dir)).toThrowError(expect.objectContaining({
      code: "BUSY", message: "The wallet is already open in another program on this computer.",
    }));
    expect(kill).toHaveBeenCalledWith(process.ppid, 0);
    expect(readFileSync(lock, "utf8")).toBe(contents);
  } finally { kill.mockRestore(); }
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

it("gives the wallet to one of two first starts at the same moment", async () => {
  const dirs = Array.from({ length: 12 }, directory);
  const starts = [0, 1].map(() => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { acquireDirectoryLock } from "./src/store.ts";
    process.stdin.once("data", async from => {
      const won = [];
      // Every round has its own directory. Keep each lock until both
      // processes have reported. A delayed second start cannot win in series.
      const held = [];
      for (const [round, dir] of process.argv.slice(1).entries()) {
        const at = Number(from) + round * 150;
        await new Promise(done => setTimeout(done, at - Date.now() - 20));
        while (Date.now() < at) { /* both begin in the same millisecond */ }
        let release;
        try { release = acquireDirectoryLock(dir, "service-lock.sqlite"); } catch { /* the other one won */ }
        won.push(release ? 1 : 0);
        if (release) held.push(release);
      }
      process.stdout.write(JSON.stringify(won));
      process.stdin.once("end", () => { for (const release of held) release(); });
      process.stdin.resume();
    });
    process.stdout.write("ready");
  `, ...dirs], { stdio: ["pipe", "pipe", "inherit"] }));
  const exits = starts.map(start => once(start, "exit"));
  const [first, second] = await (async () => {
    try {
      await Promise.all(starts.map(start => once(start.stdout, "data")));
      const results = starts.map(start => once(start.stdout, "data"));
      const from = String(Date.now() + 100);
      for (const start of starts) start.stdin.write(from);
      return (await Promise.all(results)).map(([won]) => JSON.parse(String(won)) as number[]);
    } finally {
      for (const start of starts) start.stdin.end();
      await Promise.all(exits);
    }
  })();
  const winners = first!.map((won, round) => won + second![round]!);
  expect(Math.max(...winners)).toBe(1);
  // Without the wait both give up in most rounds. One slow round of a busy computer may still end that way.
  expect(winners.filter(won => won === 1).length).toBeGreaterThanOrEqual(11);
}, 20_000);

it("fences a delayed legacy stale-file cleanup and preserves a replacement directory PID", () => {
  const dir = directory();
  const file = path.join(dir, "service.lock");
  writeFileSync(file, "2147483647");
  // A legacy starter has read the stale PID and will attempt unlink followed by wx.
  const release = acquireServiceLock(dir);
  try {
    expect(() => unlinkSync(file)).toThrow();
    expect(() => writeFileSync(file, "1", { flag: "wx" })).toThrow();
    const pid = path.join(file, "pid");
    unlinkSync(pid);
    writeFileSync(pid, String(process.pid));
  } finally { release(); }
  expect(readFileSync(path.join(file, "pid"), "utf8")).toBe(String(process.pid));
});
