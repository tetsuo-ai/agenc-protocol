// The lock of a worker's folder on a Mac. A computer that lost its power leaves it behind, and after the next start another
// program can have the number that stands in it. The start of the process tells them apart. Two workers never run on one folder.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** What `ps` says of each process: when it started, or that it gives no answer. */
const ps = vi.hoisted(() => ({ starts: new Map<number, number | "silent">(), asked: 0 }));
vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  return { ...real, execFileSync: (file: string, args: string[], options: object) => {
    if (file !== "/bin/ps") return real.execFileSync(file, args, options);
    ps.asked += 1;
    const start = ps.starts.get(Number(args.at(-1)));
    if (start === "silent") throw new Error("spawnSync /bin/ps ETIMEDOUT");
    if (start === undefined) throw new Error("Command failed: /bin/ps");
    // As `ps -o lstart=` writes it with LC_ALL=C and TZ=UTC.
    const at = new Date(start * 1_000).toUTCString().replace(",", "").split(" ");
    return `${at[0]} ${at[2]} ${at[1]!.padStart(2)} ${at[4]} ${at[3]}    \n`;
  } };
});

const platform = process.platform, START = 1_793_000_000;
let other: ChildProcess;
beforeEach(() => {
  vi.resetModules();
  Object.defineProperty(process, "platform", { value: "darwin" });
  other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  ps.starts.clear();
  ps.starts.set(process.pid, START);
  ps.asked = 0;
});
afterEach(() => { other.kill("SIGKILL"); Object.defineProperty(process, "platform", { value: platform }); });
/** A worker's folder and its lock file. Each worker is a program of its own. */
async function folder() {
  const dir = mkdtempSync(path.join(tmpdir(), "mac-lock-")), file = path.join(dir, ".active.lock");
  const { acquireStateLock } = await import("../src/state.js");
  return { dir, file, take: () => acquireStateLock(dir), left: (change: object) => {
    // Written by a worker, and never taken away.
    acquireStateLock(dir);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")) as object, ...change }));
  } };
}
const ACTIVE = /already active in another process/;

it("is taken over after a restart of the computer, although another program has its number now", async () => {
  const { file, take, left } = await folder();
  left({ pid: other.pid });
  ps.starts.set(other.pid!, START + 600);
  const release = take();
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pid: process.pid, processStartTime: String(START) });
  release();
  expect(existsSync(file)).toBe(false);
});

it.each([["in the same second", 0], ["rounded another way", 1]])("stays with a worker that runs, its start told %s", async (_what, off) => {
  const { take, left } = await folder();
  left({ pid: other.pid });
  ps.starts.set(other.pid!, START + off);
  expect(take).toThrow(ACTIVE);
});

it("stays when `ps` does not answer, when an older version wrote it, and when it was not written on a Mac", async () => {
  const { file, take, left } = await folder();
  left({ pid: other.pid });
  ps.starts.set(other.pid!, "silent");
  expect(take).toThrow(ACTIVE);
  ps.starts.set(other.pid!, START + 600);
  const { bootId: _boot, processStartTime: _start, ...older } = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify(older));
  expect(take).toThrow(ACTIVE);
  writeFileSync(file, JSON.stringify({ ...older, bootId: "3f1c5b0e-6f1f-4a52-9a53-2f0f3f7a1c11", processStartTime: "812345" }));
  expect(take).toThrow(ACTIVE);
});

it("is held once in one program, and asks `ps` for its own start once", async () => {
  const { take } = await folder(), release = take();
  expect(take).toThrow(ACTIVE);
  release();
  ps.asked = 0;
  for (let i = 0; i < 5; i++) take()();
  expect(ps.asked).toBe(0);
});

it("is still taken and given back when `ps` never answers", async () => {
  ps.starts.set(process.pid, "silent");
  const { file, take } = await folder(), release = take();
  expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("processStartTime");
  expect(take).toThrow(ACTIVE);
  release();
  expect(existsSync(file)).toBe(false);
});

it("goes to one of several workers that find it at the same time, and to the next only after that", async () => {
  const { dir, left } = await folder();
  left({ pid: other.pid, processStartTime: String(START - 86_400) });
  // Programs of their own, which ask the `ps` of this computer.
  const log = path.join(dir, "log"), WORKER = `
    import { appendFileSync } from "node:fs";
    Object.defineProperty(process, "platform", { value: "darwin" });
    const { acquireStateLock } = await import("./src/state.ts");
    const [dir, log] = process.argv.slice(1), wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (const end = Date.now() + 20_000;;) {
      let release;
      try { release = acquireStateLock(dir); } catch (error) { if (Date.now() > end || !/active in another|reclaimed by another|could not acquire/.test(error.message)) throw error; await wait(5); continue; }
      appendFileSync(log, "in ");
      await wait(60);
      appendFileSync(log, "out ");
      release();
      break;
    }`;
  const workers = Array.from({ length: 6 }, () => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", WORKER, dir, log], { stdio: ["ignore", "ignore", "pipe"] }));
  const codes = await Promise.all(workers.map(worker => new Promise<string>(resolve => {
    let said = "";
    worker.stderr!.on("data", part => { said += String(part); });
    worker.on("exit", code => resolve(code === 0 ? "ok" : said));
  })));
  expect(codes).toEqual(Array(6).fill("ok"));
  expect(readFileSync(log, "utf8")).toBe("in out ".repeat(6));
}, 60_000);

it.runIf(platform === "darwin")("reads the start that `ps` of a Mac gives", async () => {
  const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const said = real.execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" } });
  expect(Math.abs(Date.parse(`${said.trim()} UTC`) - (Date.now() - process.uptime() * 1_000))).toBeLessThan(5_000);
  void execFileSync;
});
