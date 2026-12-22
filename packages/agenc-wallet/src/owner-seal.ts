// The part of the key vault that only the owner's passphrase opens (0.1.39).
//
// - Enrolling seals the main key a second way: under a key made from the passphrase secret instead of the machine's
//   unlock secret. The wallet folder and the machine key together then open the agents' wallets, never the main one.
// - The secret is there for one call at a time. What it opens is an `OwnerOpening` in that call's own async context:
//   another call, a timer, or work the call left behind finds the main key locked.
// - An opening ends with its call. Its key is overwritten then, and a signer it handed out signs nothing more.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { createKeyPairSignerFromPrivateKeyBytes, type KeyPairSigner } from "@solana/kit";
import { WalletError } from "./errors.js";
import { MAX_VAULT_BYTES, open, seal, type SealedValue, type VaultFile } from "./vault.js";

/** The keys the passphrase seals. The machine's secret opens every other one. */
const OWNER_KEYS: readonly string[] = ["main"];
const CHECK = "agenc-wallet-owner-v1";
const CHECK_AAD = "agenc-wallet:owner-check";
const SCRYPT = { N: 32_768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 } as const;

export interface OwnerSealed {
  kdf: VaultFile["kdf"];
  check: SealedValue;
  keys: VaultFile["keys"];
}

export const ownedByPassphrase = (id: string): boolean => OWNER_KEYS.includes(id);
const aad = (id: string, address: string) => `agenc-wallet:owner-key:${id}:${address}`;

function derive(secret: Uint8Array, kdf: OwnerSealed["kdf"]): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(secret, Buffer.from(kdf.salt, "base64"), 32,
    { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: SCRYPT.maxmem }, (error, key) => error ? reject(error) : resolve(key)));
}

const notThePassphrase = (cause?: unknown) =>
  new WalletError("NOT_ALLOWED", "That is not this wallet's passphrase.", { cause });

/** The key `secret` makes, once it opened the check value. */
export async function ownerKey(sealed: OwnerSealed, secret: Uint8Array): Promise<Buffer> {
  const key = await derive(secret, sealed.kdf);
  try {
    const check = open(key, sealed.check, CHECK_AAD);
    const expected = Buffer.from(CHECK, "utf8");
    if (check.length !== expected.length || !timingSafeEqual(check, expected)) throw notThePassphrase();
    return key;
  } catch (error) {
    key.fill(0);
    throw error instanceof WalletError ? error : notThePassphrase(error);
  }
}

/** A new, empty seal for `secret`, and the key that opens it. */
export async function newOwnerSeal(secret: Uint8Array): Promise<{ key: Buffer; sealed: OwnerSealed }> {
  const { maxmem: _maxmem, ...cost } = SCRYPT;
  const kdf: OwnerSealed["kdf"] = { name: "scrypt", ...cost, salt: randomBytes(32).toString("base64") };
  const key = await derive(secret, kdf);
  return { key, sealed: { kdf, check: seal(key, Buffer.from(CHECK, "utf8"), CHECK_AAD), keys: {} } };
}

/** `sealed` with one more key in it, opened once again before anybody relies on it. */
export function withOwnerKey(sealed: OwnerSealed, key: Buffer, id: string, address: string, seed: Uint8Array): OwnerSealed {
  const entry = { address, ...seal(key, seed, aad(id, address)) };
  const back = open(key, entry, aad(id, address));
  try {
    if (back.length !== seed.length || !timingSafeEqual(back, seed)) throw new WalletError("INTERNAL", "A wallet key could not be sealed.");
  } finally {
    back.fill(0);
  }
  return { ...sealed, keys: { ...sealed.keys, [id]: entry } };
}

/** What one call may do with the owner's keys. */
export class OwnerOpening {
  #key: Buffer | null;
  readonly #sealed: OwnerSealed;
  /** One signer per key and call: a transaction refuses two different ones for the same address. */
  readonly #signers = new Map<string, Promise<KeyPairSigner>>();

  constructor(sealed: OwnerSealed, key: Buffer) {
    this.#sealed = sealed;
    this.#key = key;
  }

  /** Throws once the call is over. */
  key(): Buffer {
    if (this.#key === null) throw new WalletError("NOT_ALLOWED", "The passphrase counted for one step, and that step is over.");
    return this.#key;
  }

  /** The caller overwrites it. */
  seed(id: string): Buffer {
    const entry = this.#sealed.keys[id];
    if (entry === undefined) throw new WalletError("NOT_FOUND", "That wallet does not exist.");
    const key = this.key();
    try {
      return open(key, entry, aad(id, entry.address));
    } catch (error) {
      throw new WalletError("INTERNAL", "A wallet key could not be read.", { cause: error });
    }
  }

  signer(id: string): Promise<KeyPairSigner> {
    this.key();
    let signer = this.#signers.get(id);
    if (signer === undefined) this.#signers.set(id, signer = this.#makeSigner(id));
    return signer;
  }

  async #makeSigner(id: string): Promise<KeyPairSigner> {
    const seed = this.seed(id);
    let signer: KeyPairSigner;
    try {
      signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
    } finally {
      seed.fill(0);
    }
    if (signer.address !== this.#sealed.keys[id]!.address)
      throw new WalletError("INTERNAL", "A wallet key does not match its address.");
    const check = () => { this.key(); };
    return {
      address: signer.address,
      get keyPair() { check(); return signer.keyPair; },
      signTransactions: async (...args) => { check(); return signer.signTransactions(...args); },
      signMessages: async (...args) => { check(); return signer.signMessages(...args); },
    };
  }

  /** Overwrite the key. Safe to repeat. */
  close(): void {
    this.#key?.fill(0);
    this.#key = null;
  }
}

const openings = new AsyncLocalStorage<OwnerOpening>();

/** Run `work` with the owner's keys open for it alone. */
export function withOpening<T>(opening: OwnerOpening, work: () => Promise<T>): Promise<T> {
  return openings.run(opening, work);
}

/** The opening of the call that runs now, or the refusal every other caller gets. */
export function ownerOpening(): OwnerOpening {
  const opening = openings.getStore();
  if (opening === undefined) throw new WalletError("NOT_ALLOWED", "Your balance is locked. This step needs the owner's passphrase.");
  return opening;
}

/** Whether the owner's keys are open for the code that asks. */
export function ownerIsHere(): boolean {
  try {
    openings.getStore()?.key();
    return openings.getStore() !== undefined;
  } catch {
    return false;
  }
}

/**
 * Whether a passphrase locks the wallet in `dataDir`. Needs no secret. A key file that cannot be read, or that others can
 * read, is no reason to refuse a restore: it moves the file aside. Only one that says it is locked is.
 */
export function lockedFolder(dataDir: string): boolean {
  const file = path.join(dataDir, "vault.json");
  try {
    return statSync(file).size <= MAX_VAULT_BYTES && (JSON.parse(readFileSync(file, "utf8")) as Partial<VaultFile>).owner !== undefined;
  } catch {
    return false;
  }
}

/** A stop between writing a vault and putting it in place leaves the written copy behind, sealed the earlier way. */
export function removeUnfinishedVaults(file: string): void {
  const folder = path.dirname(file);
  const unfinished = new RegExp(`^\\.${path.basename(file).replaceAll(".", "\\.")}\\.\\d+\\.[0-9a-f]+\\.tmp$`);
  for (const name of readdirSync(folder)) if (unfinished.test(name)) unlinkSync(path.join(folder, name));
}
