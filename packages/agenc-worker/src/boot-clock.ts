import { readFileSync } from "node:fs";
import { uptime } from "node:os";

// Taken once, at load, so this stays the system's clock where a test replaces the process timers.
const sinceBoot = process.hrtime.bigint;

// Use the same suspend-inclusive boot clock in the wallet and its room program.
export function monotonicMs(): number {
  let ms: number;
  if (process.platform === "linux") {
    ms = Number(readFileSync("/proc/uptime", "ascii").split(" ")[0]) * 1000;
  } else if (process.platform === "darwin") {
    // Node reads mach_continuous_time here: one clock for every process, and it includes sleep. Never ask another
    // program for it: perl took over a second on a busy Mac, and that ended the wallet with a paid job running.
    ms = Number(sinceBoot() / 1_000_000n);
  } else if (process.platform === "win32") ms = uptime() * 1000;
  else throw new Error("The suspend-inclusive claim clock is unavailable.");
  if (!Number.isFinite(ms) || ms <= 0)
    throw new Error("The claim clock is unavailable.");
  return Math.floor(ms);
}
