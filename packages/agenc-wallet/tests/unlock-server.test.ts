// A wallet waiting to be unlocked opens for one start-up line at a time, even
// when several hosts send theirs together and the first one is refused.
import { mkdtempSync, renameSync, statSync } from "node:fs";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WalletError } from "../src/errors.js";
import { listenForUnlock, type OpenWallet, type UnlockServer } from "../src/unlock-server.js";

const servers: UnlockServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

/** Send one line and read the one answer. */
function ask(socketPath: string, message: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffered = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(message)}\n`));
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      const newline = buffered.indexOf("\n");
      if (newline === -1) return;
      resolve(JSON.parse(buffered.slice(0, newline)) as Record<string, unknown>);
      socket.destroy();
    });
    socket.on("error", reject);
  });
}

describe.skipIf(process.platform === "win32")("a wallet waiting to be unlocked", () => {
  it("preserves the first listener when a second service starts on its path", async () => {
    const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "unlock-owner-")), "u.sock");
    const options = { socketPath, unlock: async () => {}, opened: () => null, log: () => {} };
    servers.push(await listenForUnlock(options));
    await expect(listenForUnlock(options)).rejects.toMatchObject({ code: "BUSY" });
    await expect(ask(socketPath, { type: "hello" })).resolves.toEqual({ state: "locked" });
  });

  it("preserves a 0.1.24b Unix listener without a SQLite lock and reclaims its stopped socket", async () => {
    const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "legacy-unlock-")), "u.sock");
    const legacy = createServer(socket => socket.on("data", () => socket.end('{"state":"locked"}\n')));
    legacy.listen(socketPath);
    await once(legacy, "listening");
    const inode = statSync(socketPath).ino;
    const options = { socketPath, unlock: async () => {}, opened: () => null, log: () => {} };
    try {
      await expect(listenForUnlock(options)).rejects.toMatchObject({ code: "BUSY" });
      expect(statSync(socketPath).ino).toBe(inode);
      await expect(ask(socketPath, { type: "hello" })).resolves.toEqual({ state: "locked" });
      renameSync(socketPath, socketPath + ".stale");
    } finally { await new Promise<void>(resolve => legacy.close(() => resolve())); }
    renameSync(socketPath + ".stale", socketPath);
    servers.push(await listenForUnlock(options));
    await expect(ask(socketPath, { type: "hello" })).resolves.toEqual({ state: "locked" });
  });

  it("bounds admitted connections and closes idle clients at the handshake deadline", async () => {
    const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "unlock-limit-")), "u.sock");
    const server = await listenForUnlock({ socketPath, unlock: async () => {}, opened: () => null, log: () => {} });
    servers.push(server);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const admitted = [];
    try {
      for (let i = 0; i < 16; i++) {
        const socket = connect(socketPath);
        admitted.push(socket);
        await once(socket, "connect");
      }
      const extra = connect(socketPath);
      await once(extra, "close");
      const closed = Promise.all(admitted.map(socket => once(socket, "close")));
      await vi.advanceTimersByTimeAsync(30_000);
      await closed;
    } finally {
      vi.useRealTimers();
      for (const socket of admitted) socket.destroy();
    }
    await expect(ask(socketPath, { type: "hello" })).resolves.toEqual({ state: "locked" });
  });

  it("discards excess complete requests before scheduling more work", async () => {
    const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "unlock-queue-")), "u.sock");
    const unlock = vi.fn(async () => {});
    servers.push(await listenForUnlock({ socketPath, unlock, opened: () => null, log: () => {} }));
    const socket = connect(socketPath);
    const closed = once(socket, "close");
    socket.end('{"type":"unlock"}\n'.repeat(3));
    await closed;
    expect(unlock).not.toHaveBeenCalled();
    await expect(ask(socketPath, { type: "hello" })).resolves.toEqual({ state: "locked" });
  });

  it("never unlocks twice at once, even after a refused first try", async () => {
    const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "agenc-unlock-server-")), "unlock.sock");
    let open: OpenWallet | null = null;
    let calls = 0;
    let running = 0;
    let most = 0;
    const server = await listenForUnlock({
      socketPath,
      unlock: async () => {
        calls += 1;
        const call = calls;
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, call === 1 ? 300 : 50));
        running -= 1;
        // The first start-up line does not open this wallet; the next one does.
        if (call === 1) throw new WalletError("INTERNAL", "That does not open this wallet.");
        open ??= { unlockSecret: new Uint8Array(32).fill(1), ownerToken: "o".repeat(64), socket: "/wallet.sock" };
      },
      opened: () => open,
      log: () => {},
    });
    servers.push(server);

    // Four hosts send their start-up line at about the same time.
    const answers = await Promise.all(
      [0, 1, 2, 3].map(async (index) => {
        await new Promise((resolve) => setTimeout(resolve, index * 20));
        return ask(socketPath, { type: "unlock", startup: { ownerToken: String(index) } });
      }),
    );
    expect(most).toBe(1);
    expect(calls).toBe(2);
    expect(answers.filter((answer) => answer.ok === true)).toHaveLength(1);
    expect(answers.filter((answer) => answer.ok === false)).toHaveLength(3);
  });
});
