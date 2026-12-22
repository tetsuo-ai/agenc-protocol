// A backup put back behind the owner's lock (0.1.39).
//
// - The main key goes straight under the owner's passphrase. It is never on this disk under the machine's secret.
// - It goes into a folder without a wallet. Until its last file is there a mark says so, and the folder does not open.
// - It comes back without permission to spend. What may have been sent is looked up on the chain (job-money.ts,
//   business-backup.ts), never repeated.
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { restoreBackup, type BackupHeader } from "./backup.js";
import { WalletError } from "./errors.js";
import { searchOrders } from "./found-orders.js";
import { dropLimits } from "./standing-limits.js";
import { acquireServiceLock, type WalletState } from "./store.js";
import { syncFolder, writePrivateFileAtomic } from "./vault.js";

const UNFINISHED = "restoring";
/** The fewest random bits a backup made behind the lock may hang on: its file may go anywhere, also through a chat. */
const CODE_BITS = 128;

/** Refuse a code that is too short to hold that many, whatever it was made of. The owner's screen makes it. */
export function checkRecoveryCode(code: unknown): void {
  const text = typeof code === "string" ? code.replace(/[\s-]/g, "") : "";
  const kinds = /^[0-9]*$/.test(text) ? 10 : /^([0-9a-f]*|[0-9A-F]*)$/.test(text) ? 16 : /[a-z]/.test(text) && /[A-Z]/.test(text) ? 64 : 32;
  if (text.length * Math.log2(kinds) < CODE_BITS) throw new WalletError("BAD_REQUEST", "Lock the backup with the recovery code from the owner's screen.");
}

/** A stop in the middle of a restore leaves a wallet without some of its keys or records. It must not start as if it were whole. */
export function refuseUnfinishedRestore(dataDir: string): void {
  if (existsSync(path.join(dataDir, UNFINISHED)))
    throw new WalletError("NOT_AVAILABLE", "Bringing this wallet back from its backup was cut off. Please do it once more.");
}

/**
 * Nothing in these records may spend before the owner says yes again on this computer: no standing limits, no daily
 * budget, no work, and an order that was approved but never seen sent asks once more. Used by a restore, and when a
 * wallet gets its passphrase.
 */
export function withoutPermissions(state: WalletState): void {
  dropLimits(state);
  for (const agent of Object.values(state.agents ?? {})) {
    agent.policy = { askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } };
    if (agent.earn) agent.earn.enabled = false;
  }
  for (const job of Object.values(state.jobs ?? {})) {
    const approval = job.approvalId ? state.approvals?.[job.approvalId] : undefined;
    // Not sent as far as these records go. After a restore they may be behind: `fundingUnknown` has the chain asked first.
    if (!approval || job.hireAttemptAt != null || job.hiredAt != null || (job.phase !== "cleared" && job.phase !== "hiring")) continue;
    job.phase = "needs_approval";
    delete job.ownerApproved;
    delete job.hireRetryAt;
    approval.status = "pending";
  }
}

/**
 * Restore `text` into the wallet folder `dataDir`, which holds no wallet yet, and lock the wallet with `ownerSecret`.
 * Nothing is ever deleted: records that lie there without a wallet, and what a restore that was cut off left behind, go
 * into the folder `restoreBackup` puts earlier files in.
 */
export async function restoreForOwner(input: {
  dataDir: string; unlockSecret: Uint8Array; ownerSecret: Uint8Array; text: string; password: string; network: string; now: number;
}): Promise<{ header: BackupHeader; replaced: string | null }> {
  const { dataDir } = input;
  if (!path.isAbsolute(dataDir)) throw new WalletError("INTERNAL", "The wallet needs an absolute folder to keep its files in.");
  const mark = path.join(dataDir, UNFINISHED);
  const vault = path.join(dataDir, "vault.json");
  const release = acquireServiceLock(dataDir);
  let cutOff: boolean;
  try {
    cutOff = existsSync(mark);
    if (!cutOff && existsSync(vault))
      throw new WalletError("NOT_ALLOWED", "There is a wallet here already. Bring the backup back into an empty folder.");
    writePrivateFileAtomic(mark, "");
  } finally {
    release();
  }
  let restored: Awaited<ReturnType<typeof restoreBackup>>;
  try {
    restored = await restoreBackup(input);
  } catch (error) {
    // It has put back what was here. The mark goes only when that is no part of a wallet.
    if (!cutOff && !existsSync(vault)) rmSync(mark, { force: true });
    throw error;
  }
  const journal = path.join(dataDir, "state.json");
  const state = JSON.parse(readFileSync(journal, "utf8")) as WalletState;
  withoutPermissions(state);
  searchOrders(state, input.now);
  writePrivateFileAtomic(journal, JSON.stringify(state));
  // Whole from here on. Until then an error leaves the mark, and the wallet does not open.
  rmSync(mark);
  syncFolder(dataDir);
  return restored;
}
