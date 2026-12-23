// The figures of one question come from one look at the chain: one request instead of ten, and the same moment for all of them.
// Only for figures that are shown. A step that sends reads for itself.
import { address, type Address } from "@solana/kit";
import type { Chain, RawAccount } from "./chain.js";
import { WalletError } from "./errors.js";

const CLOCK = address("SysvarC1ock11111111111111111111111111111111"), RENT = address("SysvarRent111111111111111111111111111111111");

/** What an account of a size has to hold, by the network's own rule for it: (its bytes and 128) times lamports for a byte times years. Null when the answer had no such rule. */
function rentIn(row: RawAccount | null | undefined): ((space: number) => bigint) | null {
  if (!row || row.data.length < 16) return null;
  const data = Buffer.from(row.data), lamports = Number(data.readBigUInt64LE(0)), years = data.readDoubleLE(8);
  return lamports > 0 && years > 0 && Number.isFinite(years) ? space => BigInt(Math.floor((space + 128) * lamports * years)) : null;
}

/** The same chain, with these accounts, its clock and its rent read together now. Whatever else is asked of it is read as always. */
export async function atOnce(chain: Chain, accounts: readonly Address[]): Promise<Chain> {
  const keys = [...new Set([CLOCK, RENT, ...accounts])], rows = await chain.readRawAccounts(keys);
  if (rows.length !== keys.length || rows.some(row => row === undefined)) throw new WalletError("NETWORK", "The network returned an incomplete batch.");
  const seen = new Map<Address, RawAccount | null>(keys.map((key, i) => [key, rows[i]!])), clock = seen.get(CLOCK), rent = rentIn(seen.get(RENT));
  const own: Partial<Chain> = {
    readRawAccount: async key => seen.has(key) ? seen.get(key)! : chain.readRawAccount(key),
    readAccountInfo: async key => { const row = seen.get(key); return !seen.has(key) ? chain.readAccountInfo(key) : row ? { ...row, executable: row.executable === true } : null; },
    readAccount: async key => seen.has(key) ? seen.get(key)?.data ?? null : chain.readAccount(key),
    getMinimumBalanceForRentExemption: async space => rent ? rent(space) : chain.getMinimumBalanceForRentExemption(space),
    getBalance: async key => seen.has(key) ? seen.get(key)?.lamports ?? 0n : chain.getBalance(key),
    clusterTime: async options => clock && clock.data.length >= 40 ? Number(Buffer.from(clock.data).readBigInt64LE(32)) : chain.clusterTime(options),
  };
  return new Proxy(chain, { get: (target, name) => Object.hasOwn(own, name) ? own[name as keyof Chain] : Reflect.get(target, name) as unknown });
}
