import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Entry } from "@napi-rs/keyring";
import type { Bootstrap } from "./earn-bootstrap.js";
import { WalletError } from "./errors.js";
import { acquireDirectoryLock } from "./store.js";
import { readPrivateFile, writePrivateFileAtomic } from "./vault.js";

export function parseBootstrap(raw: string): Bootstrap {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new WalletError("BAD_REQUEST", "The start-up line is not valid JSON.");
  }
  const data = value as Bootstrap;
  if (
    typeof data !== "object" ||
    data === null ||
    typeof data.unlockSecret !== "string" ||
    typeof data.ownerToken !== "string" ||
    Buffer.from(data.unlockSecret, "base64").length < 32 ||
    data.ownerToken.length < 32
  ) {
    throw new WalletError(
      "BAD_REQUEST",
      "The start-up line needs an unlockSecret (32 or more random bytes, base64) and an ownerToken (32 or more characters).",
    );
  }
  return data;
}

type Settings = Omit<Bootstrap, "ownerToken">;
type OpenEntry = (profile: string) => Promise<Pick<Entry, "getPassword" | "setPassword">>;

const openEntry: OpenEntry = async (profile) => {
  // Desktop supplies its own credentials. Only the standalone CLI loads this native module.
  const requireNative = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
  const { Entry } = requireNative("@napi-rs/keyring") as typeof import("@napi-rs/keyring");
  return new Entry("agenc-wallet", profile, { linux: { store: "secret-service" } });
};

/** Keep only a public credential identifier in the wallet folder. */
export async function standaloneSettings(
  baseDir: string, initialize = false, credential: OpenEntry = openEntry,
): Promise<Settings> {
  const marker = path.join(baseDir, "standalone.id");
  const legacy = path.join(baseDir, "bootstrap.json");
  const release = acquireDirectoryLock(baseDir, "standalone-lock.sqlite");
  try {
    if (!existsSync(marker)) {
      if (!existsSync(legacy) && !initialize)
        throw new WalletError("NOT_FOUND", 'Run "agenc-wallet init" first.');
      writePrivateFileAtomic(marker, randomBytes(32).toString("hex"), "create");
    }
    const profile = readPrivateFile(marker, 64);
    if (!/^[a-f0-9]{64}$/.test(profile)) throw new WalletError("INTERNAL", "The wallet profile identifier is damaged.");
    let entry: Awaited<ReturnType<OpenEntry>>;
    let saved: string | null;
    try {
      entry = await credential(profile);
      saved = entry.getPassword();
    } catch {
      throw new WalletError("NOT_AVAILABLE", "Open the OS credential store and try again.");
    }
    let settings: Settings;
    if (existsSync(legacy)) {
      const { ownerToken: _discard, ...previous } = parseBootstrap(readPrivateFile(legacy, 64 * 1024));
      settings = previous;
      if (saved !== null && saved !== JSON.stringify(settings))
        throw new WalletError("NOT_ALLOWED", "The existing wallet and the OS credential store disagree.");
    } else if (saved !== null) {
      if (initialize) throw new WalletError("BAD_REQUEST", "This wallet is already set up.");
      try {
        const settings = JSON.parse(saved) as Settings;
        if (typeof settings?.unlockSecret !== "string" || Buffer.from(settings.unlockSecret, "base64").length < 32)
          throw new Error();
        return settings;
      } catch {
        throw new WalletError("INTERNAL", "The saved wallet credential is damaged.");
      }
    } else {
      if (!initialize) throw new WalletError("NOT_FOUND", "The wallet credential is missing from the OS credential store.");
      if (["mainnet", "devnet", "localnet", "practice"].some(network => existsSync(path.join(baseDir, network, "vault.json"))))
        throw new WalletError("NOT_ALLOWED", "A vault already exists here. Recover its original unlock secret.");
      settings = { unlockSecret: randomBytes(32).toString("base64") };
    }
    const encoded = JSON.stringify(settings);
    try {
      if (saved === null) entry.setPassword(encoded);
      if (entry.getPassword() !== encoded) throw new Error();
    } catch {
      throw new WalletError("NOT_AVAILABLE", "The OS credential store could not save and verify the wallet credential.");
    }
    if (existsSync(legacy)) unlinkSync(legacy);
    return settings;
  } finally {
    release();
  }
}

/** Status can still authenticate a running pre-migration service. */
export async function standaloneStatusToken(baseDir: string, socket: string): Promise<string> {
  const legacy = path.join(baseDir, "bootstrap.json");
  if (existsSync(legacy)) return parseBootstrap(readPrivateFile(legacy, 64 * 1024)).ownerToken;
  const settings = await standaloneSettings(baseDir);
  return standaloneSession(baseDir, socket, settings.unlockSecret).ownerToken;
}

/** A fresh startup nonce lets status derive this process's token without storing it. */
export function standaloneSession(baseDir: string, socket: string, secret: string, start = false) {
  const socketId = createHash("sha256").update(socket).digest("hex");
  const file = path.join(baseDir, "sessions", socketId);
  if (!start && !existsSync(file)) throw new WalletError("NOT_FOUND", "Start the standalone wallet to read its status.");
  const nonce = start ? randomBytes(32).toString("hex") : readPrivateFile(file, 64);
  if (!/^[a-f0-9]{64}$/.test(nonce)) throw new WalletError("BAD_REQUEST", "The wallet session is damaged.");
  const ownerToken = createHmac("sha256", Buffer.from(secret, "base64"))
    .update(`agenc-wallet standalone session v1\n${socketId}\n${nonce}`).digest("hex");
  return { ownerToken, publish: () => writePrivateFileAtomic(file, nonce) };
}
