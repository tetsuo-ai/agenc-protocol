import { lstatSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { WalletError } from "./errors.js";

/** A legacy listener has no SQLite lock. Only ECONNREFUSED identifies a stale socket. */
export async function clearStoppedSocket(file: string): Promise<void> {
  const stat = () => lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const before = stat();
  if (!before) return;
  if (!before.isSocket()) throw new WalletError("INTERNAL", "Something else is in the way of the wallet socket.");
  const busy = () => new WalletError("BUSY", "Another program is using the wallet socket.");
  const refused = await new Promise<boolean>((resolve, reject) => {
    const probe = connect(file);
    probe.once("connect", () => { probe.destroy(); reject(busy()); });
    probe.setTimeout(1_000, () => { probe.destroy(); reject(busy()); });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve(true);
      else if (error.code === "ENOENT") resolve(false);
      else reject(error);
    });
  });
  if (!refused) return;
  const current = stat();
  if (!current) return;
  if (current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs) throw busy();
  unlinkSync(file);
}
