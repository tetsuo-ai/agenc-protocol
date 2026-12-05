import { lstatSync } from "node:fs";
import { join } from "node:path";

/** The shipped wallet wrote a decimal PID directly to service.lock. */
export function servicePidFile(dataDir: string): string {
  const lock = join(dataDir, "service.lock");
  return lstatSync(lock, { throwIfNoEntry: false })?.isDirectory() ? join(lock, "pid") : lock;
}
