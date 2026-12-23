// What one step needs of the chain comes from one look at it: a few requests instead of twenty, and the same moment for all of it.
// For figures that are shown, and for the checks of a step. Right before a signature a step takes a new look.
import { address, type Address } from "@solana/kit";
import { pollRead, type Chain, type RawAccount } from "./chain.js";
import type { SpendingChain } from "./child-reservations.js";
import { WalletError } from "./errors.js";
import { assertSigningRevision } from "./revision.js";

/** The network's rule for what an account has to hold. In a look it answers for every size. */
export const RENT = address("SysvarRent111111111111111111111111111111111");

/** What an account of a size has to hold, by the network's own rule for it: (its bytes and 128) times lamports for a byte times years. Null when the answer had no such rule. */
function rentIn(row: RawAccount | null | undefined): ((space: number) => bigint) | null {
  if (!row || row.data.length < 16) return null;
  const data = Buffer.from(row.data), lamports = Number(data.readBigUInt64LE(0)), years = data.readDoubleLE(8);
  return lamports > 0 && years > 0 && Number.isFinite(years) ? space => BigInt(Math.floor((space + 128) * lamports * years)) : null;
}

/** The same chain, with these accounts and its clock read together now. Whatever else is asked of it is read as always. */
export async function atOnce(chain: Chain, accounts: readonly Address[]): Promise<Chain> {
  const keys = [...new Set(accounts)];
  // Asked for in the same moment: the connection sends such reads together, with the price if somebody asks for it now.
  const [seconds, ...rows] = await Promise.all([chain.clusterTime({ fresh: true }), ...keys.map(async key => chain.readRawAccount(key))]);
  if (rows.some(row => row === undefined)) throw new WalletError("NETWORK", "The network returned an incomplete batch.");
  const seen = new Map<Address, RawAccount | null>(keys.map((key, i) => [key, rows[i]!])), rent = rentIn(seen.get(RENT));
  const read = async (key: Address) => seen.has(key) ? seen.get(key)! : chain.readRawAccount(key);
  const own: Partial<Chain> = {
    readRawAccount: read,
    readRawAccounts: async (keys, slot) => slot === undefined && keys.every(key => seen.has(key)) ? keys.map(key => seen.get(key)!) : chain.readRawAccounts(keys, slot),
    readAccountInfo: async key => { const row = seen.get(key); return !seen.has(key) ? chain.readAccountInfo(key) : row ? { ...row, executable: row.executable === true } : null; },
    readAccount: async key => seen.has(key) ? seen.get(key)?.data ?? null : chain.readAccount(key),
    getMinimumBalanceForRentExemption: async space => rent ? rent(space) : chain.getMinimumBalanceForRentExemption(space),
    // SOL that is held for other jobs is not in a balance here either.
    getBalance: async key => {
      if (!seen.has(key)) return chain.getBalance(key);
      const all = seen.get(key)?.lamports ?? 0n;
      return (chain as Partial<SpendingChain>).spendable?.(key, all) ?? all;
    },
    clusterTime: async () => seconds,
    ...(chain.assertSigningRevision && { assertSigningRevision: () => assertSigningRevision(read) }),
  };
  return withOwn(chain, own);
}

const withOwn = (chain: Chain, own: Partial<Chain>): Chain =>
  new Proxy(chain, { get: (target, name) => Object.hasOwn(own, name) ? own[name as keyof Chain] : Reflect.get(target, name) as unknown });

/** The wallet's own calls held every turn of the connection, so this one was not sent. The connection itself turned nothing away. */
function leftOut(chain: Chain, error: unknown): boolean {
  if (chain.rpcPaused) return false;
  for (let cause = error, depth = 0; cause instanceof Error && depth < 6; cause = cause.cause, depth += 1) {
    if (cause.name === "RpcBusyError") return true;
  }
  return false;
}

/**
 * What the wallet reads by itself takes a turn that is free, so nobody waits because of it. While the wallet's other calls hold
 * them all it waits in line with them: a check that is left out would leave every job of its batch unread.
 */
export const freeTurn = <T>(chain: Chain, read: () => Promise<T>): Promise<T> =>
  pollRead(read).catch(error => { if (leftOut(chain, error)) return read(); throw error; });

/** The same chain, for the checks of a pass: each of its reads waits like that. */
export const inPassing = (chain: Chain): Chain => withOwn(chain, {
  readRawAccount: key => freeTurn(chain, () => chain.readRawAccount(key)),
  readRawAccounts: (keys, slot) => freeTurn(chain, () => chain.readRawAccounts(keys, slot)),
  clusterTime: options => freeTurn(chain, () => chain.clusterTime(options)),
});
