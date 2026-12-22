import { address, type Address } from "@solana/kit";
import type { AccountReader } from "./job-spec.js";

/** Immutable metadata needed to distinguish a real program account from dust. */
export type AccountSnapshot = Readonly<{
  data: Uint8Array;
  owner: Address;
  executable: boolean;
  lamports?: bigint;
}>;

/** Read account bytes together with their security-relevant RPC metadata. */
export type AccountInfoReader = (
  account: Address,
) => Promise<AccountSnapshot | null>;

/** The two compatible readers built over one Solana `getAccountInfo` adapter. */
export type SolanaAccountReaders = Readonly<{
  /** Backward-compatible raw-byte reader used by existing worker consumers. */
  readAccount: AccountReader;
  /** Ownership/executable-aware reader used at account-classification boundaries. */
  readAccountInfo: AccountInfoReader;
}>;

/** What the program leaves of an account it closed, until the end of that transaction: eight bytes of 255 in front. */
const CLOSED_MARK_BYTES = 8;

/**
 * What the program keeps at one of its addresses, or null when there is no record. Anybody can send money to an address
 * the program has not used yet or has closed. The network then shows an account without data, or, for money that comes in
 * the closing transaction itself, the old bytes behind the mark of a closed account. Neither is a record.
 */
export function recordBytes(data: Uint8Array | null): Uint8Array | null {
  if (data === null || data.byteLength === 0) return null;
  return data.byteLength >= CLOSED_MARK_BYTES && data.subarray(0, CLOSED_MARK_BYTES).every((byte) => byte === 255) ? null : data;
}

/** Minimal injectable seam around `getAccountInfo(..., { encoding: "base64" })`. */
export type Base64AccountInfoFetcher = (account: Address) => Promise<unknown>;

function decodeCanonicalBase64(value: string): Uint8Array {
  if (
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
      value,
    )
  ) {
    throw new Error("RPC account data is not canonical base64");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new Error("RPC account data is not canonical base64");
  }
  return new Uint8Array(bytes);
}

function decodeBase64AccountInfo(value: unknown): AccountSnapshot | null {
  if (value === null) return null;
  if (typeof value !== "object") {
    throw new Error("RPC account info is malformed");
  }
  let encoded: unknown;
  let owner: unknown;
  let executable: unknown;
  let lamports: unknown;
  try {
    const candidate = value as Record<string, unknown>;
    encoded = candidate.data;
    owner = candidate.owner;
    executable = candidate.executable;
    lamports = candidate.lamports;
  } catch {
    throw new Error("RPC account info is malformed");
  }
  let encodedData: unknown;
  let encoding: unknown;
  let encodedLength: unknown;
  try {
    if (Array.isArray(encoded)) {
      encodedLength = encoded.length;
      encodedData = encoded[0];
      encoding = encoded[1];
    }
  } catch {
    throw new Error("RPC account info is malformed");
  }
  if (
    !Array.isArray(encoded) ||
    encodedLength !== 2 ||
    typeof encodedData !== "string" ||
    encoding !== "base64" ||
    typeof owner !== "string" ||
    (lamports !== undefined && (typeof lamports !== "bigint" || lamports < 0n)) ||
    typeof executable !== "boolean"
  ) {
    throw new Error("RPC account info is malformed");
  }
  return Object.freeze({
    data: decodeCanonicalBase64(encodedData),
    owner: address(owner),
    ...(lamports !== undefined && { lamports }),
    executable,
  });
}

/**
 * Adapt Solana RPC account values into both the historical bytes-only reader
 * and a metadata-preserving reader. The fetcher must return the `value` field
 * from a base64 `getAccountInfo` response, not the outer RPC response.
 */
export function createSolanaAccountReaders(
  fetchAccountInfo: Base64AccountInfoFetcher,
): SolanaAccountReaders {
  const readAccountInfo: AccountInfoReader = async (account) =>
    decodeBase64AccountInfo(await fetchAccountInfo(account));
  const readAccount: AccountReader = async (account) => {
    const snapshot = await readAccountInfo(account);
    return snapshot === null ? null : snapshot.data;
  };
  return Object.freeze({ readAccount, readAccountInfo });
}
