// What one step needs of the chain comes from one look at it: a few requests instead of twenty, and the same moment for all of it.
// For figures that are shown, and for the checks of a step. Right before a signature a step takes a new look.
import { address, type Address } from "@solana/kit";
import type { Chain, RawAccount } from "./chain.js";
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
  const [seconds, ...rows] = await Promise.all([chain.clusterTime({ fresh: true }), ...keys.map(key => chain.readRawAccount(key))]);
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
  return new Proxy(chain, { get: (target, name) => Object.hasOwn(own, name) ? own[name as keyof Chain] : Reflect.get(target, name) as unknown });
}
