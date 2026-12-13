import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { acquireServiceLock } from "../src/store.js";
import { standaloneSession, standaloneSettings, standaloneStatusTokens } from "../src/standalone.js";

function profile() {
  const dir = mkdtempSync(path.join(tmpdir(), "wallet-settings-"));
  let value: string | null = null;
  const entry = {
    getPassword: vi.fn(() => value),
    setPassword: vi.fn((password: string) => { value = password; }),
  };
  return { dir, entry, settings: (init = false) => standaloneSettings(dir, init, async () => entry) };
}

describe("standalone wallet credentials", () => {
  it("keeps the unlock secret in the credential store and rotates the owner token on start", async () => {
    const { dir, settings } = profile();
    const saved = await settings(true);
    expect(Buffer.from(saved.unlockSecret, "base64")).toHaveLength(32);
    expect(await settings()).toEqual(saved);
    await expect(settings(true)).rejects.toThrow(/already set up/);
    const socket = path.join(dir, "wallet.sock");
    const start = () => standaloneSession(dir, socket, saved.unlockSecret, true);
    const first = start();
    first.publish(path.join(dir, "mainnet"));
    const second = start();
    expect(second.ownerToken).not.toEqual(first.ownerToken);
    second.publish(path.join(dir, "mainnet"));
    expect(standaloneSession(dir, socket, saved.unlockSecret).ownerToken).toEqual(second.ownerToken);
    expect(existsSync(path.join(dir, "bootstrap.json"))).toBe(false);
    for (const name of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!name.isFile()) continue;
      const body = readFileSync(path.join(name.parentPath, name.name));
      for (const secret of [saved.unlockSecret, first.ownerToken, second.ownerToken]) {
        expect(body.includes(secret)).toBe(false);
      }
    }
  });

  it("migrates the same unlock secret and settings, retaining the old token until the replacement session is published", async () => {
    const { dir, entry, settings } = profile();
    const file = path.join(dir, "bootstrap.json");
    const previous = { unlockSecret: Buffer.alloc(32, 7).toString("base64"), rpcUrl: "https://example.test" };
    writeFileSync(file, JSON.stringify({ ...previous, ownerToken: "x".repeat(64) }), { mode: 0o600 });
    expect(await standaloneStatusTokens(dir, path.join(dir, "wallet.sock"))).toEqual(["x".repeat(64)]);
    entry.getPassword.mockReturnValueOnce(null).mockReturnValueOnce(null);
    await expect(settings()).rejects.toThrow(/save and verify/);
    expect(existsSync(file)).toBe(true);
    entry.getPassword.mockReturnValueOnce("different entry");
    await expect(settings()).rejects.toThrow(/disagree/);
    expect(existsSync(file)).toBe(true);
    expect(await settings()).toEqual(previous);
    expect(entry.setPassword).toHaveBeenCalledTimes(1);
    expect(existsSync(file)).toBe(true);
    const socket = path.join(dir, "wallet.sock");
    const dataDir = path.join(dir, "mainnet");
    const other = path.join(dir, "devnet");
    mkdirSync(dataDir);
    mkdirSync(other);
    // Both shipped services hold plain decimal PID files and share one bootstrap.
    const mainLock = path.join(dataDir, "service.lock");
    const otherLock = path.join(other, "service.lock");
    writeFileSync(mainLock, String(process.ppid));
    writeFileSync(otherLock, String(process.ppid));
    const session = standaloneSession(dir, socket, previous.unlockSecret, true);
    expect(() => acquireServiceLock(dataDir)).toThrowError(expect.objectContaining({ code: "BUSY" }));
    expect(await standaloneStatusTokens(dir, socket)).toEqual(["x".repeat(64)]);
    unlinkSync(mainLock);
    const stop = acquireServiceLock(dataDir);
    try {
      session.publish(dataDir);
      expect(await standaloneStatusTokens(dir, socket)).toEqual([session.ownerToken, "x".repeat(64)]);
      expect(await standaloneStatusTokens(dir, socket + ".dev")).toEqual(["x".repeat(64)]);
      unlinkSync(otherLock);
      const stopOther = acquireServiceLock(other);
      try { session.publish(dataDir); } finally { stopOther(); }
    } finally { stop(); }
    expect(existsSync(file)).toBe(false);
    expect(await settings()).toEqual(previous);
  });

  it("fails closed when the credential store is unavailable", async () => {
    const { dir, entry, settings } = profile();
    entry.getPassword.mockImplementation(() => { throw new Error("unavailable"); });
    await expect(settings(true)).rejects.toThrow(/OS credential store/);
    expect(existsSync(path.join(dir, "bootstrap.json"))).toBe(false);
    expect(entry.setPassword).not.toHaveBeenCalled();
  });
});
