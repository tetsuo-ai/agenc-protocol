import type { Address } from "@solana/kit";
import type { AccountSnapshot } from "./account-reader.js";
import { monotonicMs } from "./boot-clock.js";
import type { WorkerContext } from "./runtime.js";

const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111";
/** What a quote read may start the step that follows it for so long. A sleep of the computer counts. */
const SEEN_MS = 60_000;

/** The accounts a look has read, and when. */
export type Seen = Map<Address, { at: number; row: Promise<AccountSnapshot | null> }>;

/**
 * One look at the marketplace: what it has read of an account it does not ask for again. The terms of a job in USDC ask
 * for the same mint and its entry five times in a row, and AgenC's own connection answers one and a half requests a second.
 *
 * Nothing is ever signed on what a look kept: right before its signature a step reads everything it depends on in a look of
 * its own. The clock is never kept. After `end` every read goes to the network again. `earlier` is what the quote of this
 * very step read a moment ago, `only` the accounts that may be taken from it. `ahead` reads what the look will ask for,
 * side by side: a connection that joins such reads sends one request for all of them, where they came one after another.
 * Only for work done by hand: the worker of a program reads as it always did.
 */
export function oneLook(ctx: WorkerContext, earlier?: Seen, only?: readonly Address[]): { ctx: WorkerContext; seen: Seen; ahead(accounts: readonly Address[]): void; end(): void } {
  const { readAccountInfo: info, getBalance: balance } = ctx, seen: Seen = new Map();
  if (!ctx.byHand || !info) return { ctx, seen, ahead() {}, end() {} };
  let open = true;
  const known = (account: Address) => {
    const before = !only || only.includes(account) ? earlier?.get(account) : undefined;
    return seen.get(account) ?? (before && monotonicMs() - before.at < SEEN_MS ? before : undefined);
  };
  const readAccountInfo = (account: Address): Promise<AccountSnapshot | null> => {
    if (!open || account === CLOCK_SYSVAR) return info(account);
    const kept = known(account);
    if (kept) return kept.row;
    const row = info(account);
    seen.set(account, { at: monotonicMs(), row });
    // A read that failed says nothing, so it is not kept.
    row.catch(() => seen.delete(account));
    return row;
  };
  return {
    seen, ahead(accounts) { for (const account of accounts) void readAccountInfo(account); }, end() { open = false; },
    ctx: { ...ctx, readAccountInfo, readAccount: async account => (await readAccountInfo(account))?.data ?? null,
      // An account that was read says its balance too. The payer's own is always asked for.
      ...(balance && { getBalance: async (account: Address) => {
        const row = open && account !== ctx.signer.address ? await known(account)?.row.catch(() => null) : undefined;
        return row?.lamports ?? balance(account);
      } }) },
  };
}

/** One step of a take. The caller keeps the original context for later
 * funding, signing, recovery and execution. Never use a quote as this batch. */
export async function claimLook(ctx: WorkerContext, accounts: readonly Address[]): Promise<WorkerContext> {
  if (!ctx.readClaimAccounts || !ctx.readAccountInfo || ctx.byHand) return ctx;
  const keys = [...new Set(accounts)];
  const rows = await ctx.readClaimAccounts(keys);
  if (rows.length !== keys.length || keys.some((_, i) => rows[i] === undefined))
    throw new Error("Incomplete claim account batch.");
  const kept = new Map(keys.map((key, i) => [key, rows[i]!]));
  return {
    ...ctx,
    readAccount: key => kept.has(key) ? Promise.resolve(kept.get(key)?.data ?? null) : ctx.readAccount(key),
    readAccountInfo: key => kept.has(key) ? Promise.resolve(kept.get(key)!) : ctx.readAccountInfo!(key),
  };
}
