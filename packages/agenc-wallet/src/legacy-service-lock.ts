import windowsMigration from "./native/retire-legacy-pid.json";
// Called only by the owner of service-lock.sqlite. The 0.1.25 wx/unlink
// protocol ignores that lock, including after it has decided a PID is stale.
import { spawnSync } from "node:child_process";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { WalletError } from "./errors.js";

function busy(): never {
  throw new WalletError("BUSY", "The wallet is already open in another program on this computer.");
}

function ownerGone(pid: number, written: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  // Old records have no start token. Only accept PID reuse when the observed
  // process started after the PID was written. An inaccessible start is busy.
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="],
    { encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" }, timeout: 2000 });
  if (result.status !== 0) return false;
  const start = Date.parse(result.stdout.trim() + " GMT");
  return Number.isFinite(start) && start > written + 1000;
}

function openAbandoned(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return busy();
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = fstatSync(fd, { bigint: true });
    if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino) return busy();
    // The old publisher wrote decimal digits in a single write. Never treat
    // an empty file between open(wx) and write, or malformed input, as stale.
    const bytes = Buffer.alloc(11);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    const value = bytes.toString("latin1", 0, length);
    const pid = Number(value);
    if (!/^[1-9][0-9]{0,9}$/u.test(value) || pid > 0x7fffffff || String(pid) !== value ||
        !ownerGone(pid, Math.max(Number(actual.mtimeMs), Number(actual.birthtimeMs)))) return busy();
    return { fd, stat: actual };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// Node does not expose Windows file disposition by handle. Ship the small
// kernel32-only helper inside the pinned bundle. Each invocation gets its
// own private directory and never reuses a helper from a previous launch.
function retireWindowsPid(lock: string): void {
  const stage = mkdtempSync(path.join(path.dirname(lock), ".legacy-pid-"));
  const helper = path.resolve(stage, "retire.exe");
  try {
    writeFileSync(helper, Buffer.from(windowsMigration, "base64"), { flag: "wx", mode: 0o700 });
    try {
      const result = spawnSync(helper, [], {
        env: { SystemRoot: process.env.SystemRoot, AGENC_LEGACY_LOCK: path.toNamespacedPath(path.resolve(lock)) },
        timeout: 5000, windowsHide: true,
      });
      if (result.status !== 0) return busy();
    } finally { unlinkSync(helper); }
  } finally { rmdirSync(stage); }
}

// These system calls exchange the two directory entries in one operation.
// A rename or unlink followed by mkdir could displace a newly live owner.
function exchange(lock: string, captured: string): void {
  let result;
  const options = { timeout: 5000, env: { LC_ALL: "C" } };
  if (process.platform === "darwin") {
    const script = `ObjC.bindFunction('renamex_np', ['int', ['string', 'string', 'int']]);
      function run(paths) { if ($.renamex_np(paths[0], paths[1], 2) !== 0) throw Error('swap failed'); }`;
    result = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, path.resolve(lock), path.resolve(captured)], options);
  } else if (process.platform === "linux") {
    const script = "import ctypes, os, sys\nr = ctypes.CDLL(None).renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2)\nsys.exit(r != 0)";
    result = existsSync("/usr/bin/python3")
      ? spawnSync("/usr/bin/python3", ["-IS", "-c", script, lock, captured], options)
      : spawnSync("/usr/bin/mv", ["--exchange", "--no-copy", "-T", "--", lock, captured], options);
  }
  if (result?.status !== 0) throw new WalletError("BUSY", "Could not safely upgrade the wallet lock.");
}

/** Create the legacy-proof directory, or recover an interrupted exchange. */
export function prepareServiceLock(lock: string): void {
  const captured = lock + ".migration";
  const prior = lstatSync(captured, { bigint: true, throwIfNoEntry: false });
  if (prior && !prior.isDirectory()) {
    // The exchange landed. The old launcher may have won wx just before it.
    // Leave the fence up until the captured owner is positively gone.
    if (!lstatSync(lock, { throwIfNoEntry: false })?.isDirectory()) return busy();
    const previous = openAbandoned(captured);
    try { unlinkSync(captured); } finally { closeSync(previous.fd); }
  }
  try {
    mkdirSync(lock, { mode: 0o700 });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (lstatSync(lock, { throwIfNoEntry: false })?.isDirectory()) return;
  if (process.platform === "win32") {
    retireWindowsPid(lock);
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return busy();
      throw error;
    }
    return;
  }
  const old = openAbandoned(lock);
  try {
    if (!prior) mkdirSync(captured, { mode: 0o700 });
    else if (readdirSync(captured).length !== 0) return busy();
    exchange(lock, captured);
    const displaced = lstatSync(captured, { bigint: true });
    if (displaced.dev !== old.stat.dev || displaced.ino !== old.stat.ino) return busy();
    unlinkSync(captured);
  } finally { closeSync(old.fd); }
}
