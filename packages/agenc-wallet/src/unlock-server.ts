// The service side of `client/unlock.ts`: a wallet service started by the
// person's service manager waits here, locked, until its host hands it the
// start-up line; afterwards a host proves it holds the unlock secret to be
// told the owner credential. One JSON line each way.
import { listenLocal } from "./client/windows-pipe.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import { MAX_UNLOCK_LINE_BYTES, unlockOpenProof, unlockProof, unlockServerProof } from "./client/unlock.js";
import { acquireDirectoryLock } from "./store.js";
import { WalletError } from "./errors.js";

const MAX_UNLOCK_CONNECTIONS = 16;
const MAX_REQUESTS_PER_CONNECTION = 2;
const MAX_PENDING_REQUESTS = MAX_UNLOCK_CONNECTIONS * MAX_REQUESTS_PER_CONNECTION;
const UNLOCK_DEADLINE_MS = 30_000;

/** What an open service tells a host that proved it holds the secret. */
export interface OpenWallet {
  unlockSecret: Uint8Array;
  ownerToken: string;
  socket: string;
}

export interface UnlockServer {
  readonly socketPath: string;
  close(): Promise<void>;
}

/** Refuse a socket folder anyone else could reach into. */
function preparePrivateSocket(socketPath: string): () => void {
  if (!path.isAbsolute(socketPath)) {
    throw new WalletError("INTERNAL", "The unlock socket needs an absolute path.");
  }
  const directory = path.dirname(socketPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  const getuid = process.getuid;
  if (
    !info.isDirectory() ||
    (typeof getuid === "function" && info.uid !== getuid.call(process)) ||
    (info.mode & 0o077) !== 0
  ) {
    throw new WalletError(
      "INTERNAL",
      "The unlock socket's folder must be private to you. Fix its permissions first.",
    );
  }
  // Keep another locked service from unlinking a listener that is still in use.
  const release = acquireDirectoryLock(directory, path.basename(socketPath) + ".lock.sqlite");
  try {
    if (existsSync(socketPath)) {
      if (!lstatSync(socketPath).isSocket()) {
        throw new WalletError("INTERNAL", "Something else is in the way of the unlock socket.");
      }
      unlinkSync(socketPath);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * The key this service proves it holds before a host sends it anything
 * (`client/unlock.ts`): 32 random bytes in the wallet's own folder, made once,
 * readable by this user only. On Windows that folder sits in the user's
 * profile, which only the user can read.
 */
export function loadUnlockServerKey(file: string): Buffer {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(file, "wx", 0o600);
    try {
      writeSync(fd, randomBytes(32));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const fd = openSync(file, "r");
  try {
    const info = fstatSync(fd);
    const getuid = process.getuid;
    if (!info.isFile() || info.size !== 32 || (process.platform !== "win32" &&
        ((info.mode & 0o077) !== 0 || (typeof getuid === "function" && info.uid !== getuid.call(process))))) {
      throw new WalletError("INTERNAL", "The unlock key file must be private to you. Remove it and start again.");
    }
  } finally {
    closeSync(fd);
  }
  return readFileSync(file);
}

function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Listen on `socketPath` for a host. `unlock` opens the wallet from a
 * start-up line (it throws when the line does not open it) and is never run
 * twice at once; `opened` says what runs once it has.
 */
export async function listenForUnlock(options: {
  socketPath: string;
  unlock: (startup: unknown) => Promise<void>;
  opened: () => OpenWallet | null;
  log: (line: string) => void;
  /** Prove this key file (`loadUnlockServerKey`) to every host that asks. Needed on Windows. */
  serverKeyFile?: string;
}): Promise<UnlockServer> {
  let serverKey: Buffer | null = null;
  let unlocking: Promise<void> | null = null;
  const sockets = new Set<Socket>();
  let pending = 0;
  let closing = false;

  const serveConnection = (socket: Socket): void => {
    sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), UNLOCK_DEADLINE_MS);
    socket.on("close", () => {
      clearTimeout(deadline);
      sockets.delete(socket);
    });
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    // One value per connection, and it answers one proof only.
    let nonce: string | null = null;
    let clientNonce: string | null = null;
    let buffered = "";
    let received = 0;
    let finished = false;
    const reply = (message: unknown): void => {
      socket.write(`${JSON.stringify(message)}\n`);
    };
    const refuse = (error: string): void => {
      finished = true;
      reply({ ok: false, error });
      socket.end();
    };
    const onLine = async (line: string): Promise<void> => {
      if (finished || closing || socket.destroyed) return;
      let message: { type?: unknown; startup?: unknown; mac?: unknown; nonce?: unknown };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        refuse("That is not a request this wallet understands.");
        return;
      }
      if (message.type === "hello") {
        const open = options.opened();
        clientNonce = typeof message.nonce === "string" && /^[a-f0-9]{64}$/.test(message.nonce) ? message.nonce : null;
        const proof = (state: string, asked: string | null) =>
          serverKey !== null && clientNonce !== null ? { proof: unlockServerProof(serverKey, state, clientNonce, asked) } : {};
        if (open === null) {
          reply({ state: "locked", ...proof("locked", null) });
        } else {
          nonce = randomBytes(32).toString("hex");
          reply({ state: "open", nonce, ...proof("open", nonce) });
        }
        return;
      }
      finished = true;
      if (message.type === "unlock") {
        if (options.opened() !== null) {
          refuse("This wallet is already open. Prove the secret instead.");
          return;
        }
        // Several hosts can be waiting here: each looks again after every
        // attempt it waited for, so only one of them goes next.
        while (unlocking !== null) {
          await unlocking.catch(() => undefined);
          if (closing || socket.destroyed) return;
        }
        if (options.opened() !== null) {
          refuse("This wallet is already open. Prove the secret instead.");
          return;
        }
        const attempt = options.unlock(message.startup);
        unlocking = attempt;
        try {
          await attempt;
        } catch (error) {
          // Never echo the start-up line or its parts back, or into the log.
          options.log("unlock refused");
          refuse(error instanceof WalletError ? error.message : "That does not open this wallet.");
          return;
        } finally {
          unlocking = null;
        }
        const open = options.opened();
        if (open === null) {
          refuse("That does not open this wallet.");
          return;
        }
        reply({ ok: true, socket: open.socket });
        socket.end();
        return;
      }
      if (message.type === "prove") {
        const open = options.opened();
        const asked = nonce;
        nonce = null;
        if (open === null || asked === null || typeof message.mac !== "string") {
          refuse("Say hello first.");
          return;
        }
        if (!sameHex(message.mac, unlockProof(open.unlockSecret, asked))) {
          options.log("unlock proof refused");
          refuse("That is not this wallet's secret.");
          return;
        }
        reply({
          ok: true,
          socket: open.socket,
          ownerToken: open.ownerToken,
          ...(clientNonce !== null
            ? { proof: unlockOpenProof(open.unlockSecret, clientNonce, asked, open.socket, open.ownerToken) }
            : {}),
        });
        socket.end();
        return;
      }
      refuse("That is not a request this wallet understands.");
    };
    let queue: Promise<void> = Promise.resolve();
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      if (Buffer.byteLength(buffered) > MAX_UNLOCK_LINE_BYTES) {
        socket.destroy();
        return;
      }
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        // One hello and one terminal request. Count work until it settles,
        // including requests from callers that have already disconnected.
        received += 1;
        if (received > MAX_REQUESTS_PER_CONNECTION || pending >= MAX_PENDING_REQUESTS) {
          socket.destroy();
          return;
        }
        pending += 1;
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        queue = queue
          .then(() => onLine(line))
          .catch(() => {
            socket.destroy();
          })
          .finally(() => { pending -= 1; });
        newline = buffered.indexOf("\n");
      }
    });
  };

  // On Windows this is Node's own named pipe (`client/windows-pipe.ts`).
  const server = createServer(serveConnection);
  server.maxConnections = MAX_UNLOCK_CONNECTIONS;
  const release = process.platform === "win32" ? undefined : preparePrivateSocket(options.socketPath);
  try {
    if (options.serverKeyFile !== undefined) serverKey = loadUnlockServerKey(options.serverKeyFile);
    await listenLocal(server, options.socketPath);
  } catch (error) {
    release?.();
    throw error;
  }
  let stopped: Promise<void> | undefined;
  const stop = async () => {
    closing = true;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
    await unlocking?.catch(() => undefined);
    serverKey?.fill(0);
    release?.();
  };
  return { socketPath: options.socketPath, close: () => (stopped ??= stop()) };
}
