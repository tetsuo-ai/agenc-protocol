// A backup put back behind the owner's lock: locked with a passphrase from its first byte on the disk, whole or not
// usable, and without any permission to spend.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackup, restoreBackup } from "../src/backup.js";
import { OwnerGuard } from "../src/owner-guard.js";
import { checkRecoveryCode, refuseUnfinishedRestore, restoreForOwner, withoutPermissions } from "../src/owner-restore.js";
import type { WalletState } from "../src/store.js";
import { KeyVault } from "../src/vault.js";

/** Stops the process at the n-th step that reaches the disk, and keeps every key file that was ever put in place. */
const disk = vi.hoisted(() => ({ steps: 0, stopAt: Infinity, vaults: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const step = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => {
    disk.steps += 1;
    if (disk.steps >= disk.stopAt) throw new Error("stopped here");
    return run(...args);
  };
  const moved = <A extends [from: unknown, to: unknown]>(run: (...args: A) => void) => step((...args: A) => {
    if (String(args[1]).endsWith("vault.json")) disk.vaults.push(fs.readFileSync(String(args[0]), "utf8"));
    run(...args);
  });
  return { ...fs,
    openSync: step(fs.openSync), writeFileSync: step(fs.writeFileSync), unlinkSync: step(fs.unlinkSync), rmSync: step(fs.rmSync),
    mkdirSync: step(fs.mkdirSync), chmodSync: step(fs.chmodSync), renameSync: moved(fs.renameSync), linkSync: moved(fs.linkSync),
  };
});
afterEach(() => { disk.stopAt = Infinity; disk.steps = 0; disk.vaults.length = 0; });

// Sealing with a passphrase takes its time on purpose, and longer on a busy computer.
vi.setConfig({ testTimeout: 60_000 });

const NOW = 1_800_000_000_000;
const CODE = "K7QF-2M9X-0ABC-DEFG-HJKM-NPQR-STVW";
const passphrase = (letter: number) => Buffer.alloc(32, letter);
const newFolder = () => mkdtempSync(path.join(tmpdir(), "agenc-wallet-owner-restore-"));
const read = (...parts: string[]) => JSON.parse(readFileSync(path.join(...parts), "utf8"));

/** Records of an earlier wallet that lie in a folder without its keys. They belong to somebody. */
const EARLIER = `{"version":1,"agents":{},"note":"${"earlier ".repeat(20)}"}`;
const withEarlierRecords = () => {
  const dataDir = newFolder();
  writeFileSync(path.join(dataDir, "state.json"), EARLIER, { mode: 0o600 });
  return dataDir;
};
/** Where the earlier records are now: below the folder, in their place or put aside. */
function earlierRecords(folder: string): string[] {
  return readdirSync(folder, { recursive: true }).map(String).filter((name) => path.basename(name) === "state.json")
    .filter((name) => readFileSync(path.join(folder, name), "utf8") === EARLIER);
}

/** A locked wallet with one agent that may spend, and a work ledger. */
async function lockedWallet() {
  const dataDir = newFolder();
  const machine = randomBytes(32);
  const vault = KeyVault.open({ file: path.join(dataDir, "vault.json"), secret: machine, ownerGuard: true });
  const main = await vault.create("main");
  const agent = await vault.create("agent:a1");
  const guard = new OwnerGuard({ vault, dataDir });
  await guard.enroll(passphrase(1));
  writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ version: 1, agents: { a1: { id: "a1",
    policy: { askAboveCents: 500, refill: { enabled: true, topUpToCents: 500, perDayCents: 500 } }, refills: [],
    earn: { enabled: true, minPayCents: 0, jobsDone: 0, lastError: null, offers: [] } } } }), { mode: 0o600 });
  mkdirSync(path.join(dataDir, "earn", "a1"), { recursive: true });
  writeFileSync(path.join(dataDir, "earn", "a1", "state.json"), "{}");
  const backup = async () => (await guard.run(passphrase(1), undefined, () =>
    createBackup({ dataDir, vault, password: CODE, network: "mainnet", agents: 1, now: NOW }))).text;
  return { dataDir, machine, main, agent, backup };
}
let clock = NOW;
const restoreInto = (dataDir: string, text: string, unlockSecret: Buffer, password = CODE) =>
  restoreForOwner({ dataDir, unlockSecret, ownerSecret: passphrase(2), text, password, network: "mainnet", now: clock += 1000 });

const openWith = (dataDir: string, machine: Buffer, secret: Buffer) => {
  const vault = KeyVault.open({ file: path.join(dataDir, "vault.json"), secret: machine, ownerGuard: true });
  return new OwnerGuard({ vault, dataDir }).run(secret, undefined, async () => (await vault.signer("main")).address).catch(() => null);
};

describe("a backup put back behind the owner's lock", () => {
  it("opens with the new passphrase only, and its main key was never on the disk without one", async () => {
    const old = await lockedWallet();
    const text = await old.backup();
    const dataDir = path.join(newFolder(), "mainnet");
    const machine = randomBytes(32);
    disk.vaults.length = 0;
    expect(await restoreInto(dataDir, text, machine)).toMatchObject({ header: { main: old.main, agents: 1 }, replaced: null });
    expect(disk.vaults.length).toBeGreaterThan(2);
    for (const body of disk.vaults) expect(Object.keys(JSON.parse(body).keys)).not.toContain("main");

    const vault = KeyVault.open({ file: path.join(dataDir, "vault.json"), secret: machine, ownerGuard: true });
    expect(vault.enrolled).toBe(true);
    expect((await vault.signer("agent:a1")).address).toBe(old.agent);
    await expect(vault.signer("main")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(await openWith(dataDir, machine, passphrase(1))).toBeNull();
    expect(await openWith(dataDir, machine, passphrase(2))).toBe(old.main);
    expect(() => KeyVault.open({ file: path.join(dataDir, "vault.json"), secret: machine })).toThrow(/owner's passphrase/);
    expect(() => refuseUnfinishedRestore(dataDir)).not.toThrow();
  });

  it("brings no budget, no work and no unanswered yes back", async () => {
    const old = await lockedWallet();
    const dataDir = newFolder();
    await restoreInto(dataDir, await old.backup(), randomBytes(32));
    const { a1 } = read(dataDir, "state.json").agents;
    expect(a1.policy).toEqual({ askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } });
    expect(a1.earn.enabled).toBe(false);

    const job = (phase: string, more = {}) => ({ role: "buying", phase, approvalId: "ok_1", ownerApproved: true, fundingUnknown: true, hireAttemptAt: null, ...more });
    const jobs = { cleared: job("cleared"), hiring: job("hiring", { hireRetryAt: 5 }),
      // These may have been sent, or were. The chain knows, and nothing is asked twice.
      sent: job("hiring", { fundingUnknown: undefined, hireAttemptAt: 5 }), funded: job("hired", { fundingUnknown: undefined, hiredAt: 5 }),
      active: job("active", { fundingUnknown: undefined, hiredAt: 5 }) };
    for (const [name, record] of Object.entries(jobs)) {
      const state = { agents: {}, jobs: { [name]: structuredClone(record) }, approvals: { ok_1: { status: "approved" } } } as unknown as WalletState;
      withoutPermissions(state);
      const asksAgain = name === "cleared" || name === "hiring";
      expect([name, state.jobs[name]!.phase, state.approvals.ok_1!.status, state.jobs[name]!.ownerApproved]).toEqual(
        asksAgain ? [name, "needs_approval", "pending", undefined] : [name, record.phase, "approved", true]);
    }
  });

  it("stopped at any point, does not start as if it were whole, and can be done once more", async () => {
    const old = await lockedWallet();
    const text = await old.backup();
    const machine = randomBytes(32);
    const seen = { empty: 0, refused: 0, opens: 0 };
    for (let stopAt = 1, finished = false; !finished; stopAt += 1) {
      const dataDir = withEarlierRecords();
      disk.steps = 0;
      disk.stopAt = stopAt;
      await restoreInto(dataDir, text, machine).then(() => { finished = true; }, () => undefined);
      disk.stopAt = Infinity;
      expect([stopAt, earlierRecords(dataDir)]).toEqual([stopAt, [expect.any(String)]]);
      let start: keyof typeof seen = existsSync(path.join(dataDir, "vault.json")) ? "opens" : "empty";
      try { refuseUnfinishedRestore(dataDir); } catch (error) {
        start = "refused";
        expect(error).toMatchObject({ code: "NOT_AVAILABLE", message: "Bringing this wallet back from its backup was cut off. Please do it once more." });
      }
      // Each restore derives four keys on purpose slowly, so doing it once more is tried at every twelfth of these stops.
      const again = start === "refused" && seen.refused % 12 === 0;
      if (again) {
        // A slip in the code changes nothing: still cut off, still nothing lost.
        await expect(restoreInto(dataDir, text, machine, "K7QF-2M9X-0ABC-DEFG-HJKM-NPQR-STVX")).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(() => refuseUnfinishedRestore(dataDir)).toThrow();
        await restoreInto(dataDir, text, machine);
        expect([stopAt, earlierRecords(dataDir)]).toEqual([stopAt, [expect.stringMatching(/^replaced-/)]]);
      }
      if (start === "opens" || again) {
        // Whole: every key, the records without permissions, the ledger.
        expect([stopAt, await openWith(dataDir, machine, passphrase(2))]).toEqual([stopAt, old.main]);
        expect(read(dataDir, "state.json").agents.a1.policy.askAboveCents).toBe(0);
        expect(existsSync(path.join(dataDir, "earn", "a1", "state.json"))).toBe(true);
      }
      seen[start] += 1;
      expect(stopAt).toBeLessThan(150);
    }
    expect(seen.empty).toBeGreaterThan(0);
    expect(seen.refused).toBeGreaterThan(24);
    expect(seen.opens).toBeGreaterThan(0);
  }, 240_000);

  it("leaves an empty folder after a wrong code, and never replaces a wallet", async () => {
    const old = await lockedWallet();
    const text = await old.backup();
    const dataDir = newFolder();
    await expect(restoreInto(dataDir, text, randomBytes(32), "K7QF-2M9X-0ABC-DEFG-HJKM-NPQR-STVX"))
      .rejects.toMatchObject({ code: "BAD_REQUEST", message: "That password does not open this backup." });
    expect(readdirSync(dataDir).filter((name) => name !== "service-lock.sqlite")).toEqual([]);
    // Records without a wallet stay as they are, byte for byte, and only move aside for a restore that works.
    const records = withEarlierRecords();
    await expect(restoreInto(records, text, randomBytes(32), "K7QF-2M9X-0ABC-DEFG-HJKM-NPQR-STVX")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(earlierRecords(records)).toEqual(["state.json"]);
    expect(() => refuseUnfinishedRestore(records)).not.toThrow();
    expect(path.basename((await restoreInto(records, text, randomBytes(32))).replaced!)).toMatch(/^replaced-/);
    expect(earlierRecords(records)).toEqual([expect.stringMatching(/^replaced-/)]);
    const before = readFileSync(path.join(old.dataDir, "vault.json"), "utf8");
    await expect(restoreInto(old.dataDir, text, old.machine))
      .rejects.toMatchObject({ code: "NOT_ALLOWED", message: "There is a wallet here already. Bring the backup back into an empty folder." });
    // Without the lock a locked wallet gives way to nothing either.
    const plain = { unlockSecret: old.machine, text, password: CODE, network: "mainnet", now: NOW };
    await expect(restoreBackup({ ...plain, dataDir: old.dataDir })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(readFileSync(path.join(old.dataDir, "vault.json"), "utf8")).toBe(before);
    // In a folder of its own AgenC Desktop opens the same backup as before.
    await restoreBackup({ ...plain, dataDir });
    expect(KeyVault.open({ file: path.join(dataDir, "vault.json"), secret: old.machine }).address("main")).toBe(old.main);
  });

  it.each(["restoreForOwner", "restoreBackup"] as const)("keeps a wallet made for one job to that job, also with the mark of an older build (%s)", async (how) => {
    const old = await lockedWallet();
    const into = async () => {
      const [dataDir, text] = [newFolder(), await old.backup()];
      if (how === "restoreForOwner") await restoreInto(dataDir, text, old.machine);
      else await restoreBackup({ dataDir, unlockSecret: old.machine, text, password: CODE, network: "mainnet", now: NOW });
      return existsSync(path.join(dataDir, "earn", ".selected-work-only"));
    };
    // An ordinary wallet gets no mark.
    expect(await into()).toBe(false);
    mkdirSync(path.join(old.dataDir, "earn", ".selected-work-only"));
    expect(await into()).toBe(true);
    writeFileSync(path.join(old.dataDir, "earn", ".selected-work-only", "keep"), "");
    expect(await into()).toBe(true);
  });
});

it("a wallet that gets its passphrase works for nobody before its owner says so again", () => {
  const state = { agents: { a1: { id: "a1", earn: { enabled: true }, policy: { askAboveCents: 500, refill: { enabled: true, topUpToCents: 500, perDayCents: 500 } } } }, jobs: {} } as unknown as WalletState;
  withoutPermissions(state);
  expect(state.agents.a1).toMatchObject({ earn: { enabled: false }, policy: { askAboveCents: 0, refill: { enabled: false, perDayCents: 0 } } });
});

describe("a restore in AgenC Desktop, over a wallet that is there", () => {
  const over = (dataDir: string, text: string, password: string) =>
    restoreBackup({ dataDir, unlockSecret: randomBytes(32), text, password, network: "mainnet", now: clock += 1000 });

  it.each([0o600, 0o644, 0o666])("puts it aside, also when others can read its key file (mode %o)", async (mode) => {
    const dataDir = newFolder(), password = "a password of the desktop app";
    const vault = KeyVault.open({ file: path.join(dataDir, "vault.json"), secret: randomBytes(32) });
    await vault.create("main");
    writeFileSync(path.join(dataDir, "state.json"), EARLIER, { mode: 0o600 });
    const { text } = await createBackup({ dataDir, vault, password, network: "mainnet", agents: 0, now: NOW });
    const before = readFileSync(path.join(dataDir, "vault.json"), "utf8");
    chmodSync(path.join(dataDir, "vault.json"), mode);
    const { replaced } = await over(dataDir, text, password);
    expect(readFileSync(path.join(replaced!, "vault.json"), "utf8")).toBe(before);
  });

  it.each([0o600, 0o644])("refuses when a passphrase locks it (mode %o)", async (mode) => {
    const old = await lockedWallet();
    const text = await old.backup();
    const files = readdirSync(old.dataDir).sort(), before = readFileSync(path.join(old.dataDir, "vault.json"), "utf8");
    chmodSync(path.join(old.dataDir, "vault.json"), mode);
    await expect(over(old.dataDir, text, CODE)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(readdirSync(old.dataDir).sort()).toEqual(files);
    expect(readFileSync(path.join(old.dataDir, "vault.json"), "utf8")).toBe(before);
  });
});

it("refuses a backup password that is no recovery code", () => {
  for (const weak of [undefined, "", "a long enough password", "0123456789012345678901234567890123", "deadbeefdeadbeefdeadbeefdeadbee", "Tr0ub4dor&3"])
    expect(() => checkRecoveryCode(weak), String(weak)).toThrowError(expect.objectContaining({ code: "BAD_REQUEST" }));
  for (const strong of [CODE, CODE.toLowerCase(), "0123456789abcdef0123456789abcdef", Buffer.alloc(16, 200).toString("base64")])
    expect(() => checkRecoveryCode(strong), strong).not.toThrow();
});
