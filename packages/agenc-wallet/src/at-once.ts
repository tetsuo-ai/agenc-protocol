// What one step needs of the chain comes from one look at it: a few requests instead of twenty, and the same moment for all of it.
// For figures that are shown, and for the checks of a step. Right before a signature a step takes a new look.
import { findProtocolConfigPda } from "@tetsuo-ai/marketplace-sdk";
import { address, type Address } from "@solana/kit";
import type { SigningStep } from "./priority-fee.js";
import { currentApproval } from "./approved-send.js";
import { pollRead, readFor, signingRound, type SigningInputs, type Chain, type RawAccount } from "./chain.js";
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

// Key by the freshly assembled snapshot itself. A displayed quote has no
// entry. Only the step that took the look can consume it, once.
const inputs = new WeakMap<Chain, SigningInputs>();
export async function signingLook(chain: Chain, accounts: readonly Address[], payer: Address, task?: Address, kind?: "tokenPayment" | "moderation" | "transfer", prepared?: SigningInputs) {
  if (!chain.prepareSigning || !currentApproval()) return atOnce(chain, accounts);
  const protocol = kind === "tokenPayment" ? (await findProtocolConfigPda())[0] : undefined;
  const [ready, look] = await Promise.all([
    prepared ?? chain.prepareSigning(payer, task, kind, protocol), atOnce(chain, protocol ? [protocol, ...accounts] : accounts),
  ]);
  inputs.set(look, ready);
  return look;
}

export function withSigningLook<T>(look: Chain | undefined, step: SigningStep | "moderation" | "transfer", send: () => Promise<T>): Promise<T> {
  const ready = look && inputs.get(look);
  if (!look || !ready || !currentApproval()) return send();
  inputs.delete(look);
  if (Math.abs(Date.now() - ready.at) > 2_000) return send();
  return signingRound.run({ ...ready, look, step }, send);
}

/** The same chain for a job that nobody has made yet. Its accounts have addresses from a random number of a moment ago, so nothing is there. */
export function beforeItIsMade(chain: Chain, accounts: readonly Address[]): Chain {
  const none = new Set(accounts);
  return withOwn(chain, { readRawAccount: async key => none.has(key) ? null : chain.readRawAccount(key) });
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

/** What a window shows stands behind what somebody waits for, on a personal connection for a turn that is free. When none comes, it waits in line. */
const shown = <T>(chain: Chain, read: () => Promise<T>): Promise<T> =>
  readFor("display", read).catch(error => { if (leftOut(chain, error)) return read(); throw error; });

/**
 * One look for everything a window shows at a time. It asks for each delivery by itself, and whatever it asks for while a look is under
 * way comes with the next one: about twelve deliveries in one request.
 */
export function lookForWindow(chain: Chain): (accounts: readonly Address[]) => Promise<Chain> {
  let next: { keys: Set<Address>; look: Promise<Chain> } | undefined, last: Promise<unknown> = Promise.resolve();
  return accounts => {
    // A request holds 100 accounts, and one of them is the clock.
    if (!next || new Set([...next.keys, ...accounts]).size > 99) {
      const keys = new Set<Address>();
      const mine = { keys, look: last.then(() => { if (next === mine) next = undefined; return shown(chain, () => atOnce(chain, [...keys])); }) };
      next = mine;
      last = mine.look.catch(() => undefined);
    }
    for (const key of accounts) next.keys.add(key);
    return next.look;
  };
}

/** The same chain, for the checks of a pass: each of its reads waits like that. */
export const inPassing = (chain: Chain): Chain => withOwn(chain, {
  readRawAccount: key => freeTurn(chain, () => chain.readRawAccount(key)),
  readRawAccounts: (keys, slot) => freeTurn(chain, () => chain.readRawAccounts(keys, slot)),
  clusterTime: options => freeTurn(chain, () => chain.clusterTime(options)),
});

/**
 * The same chain for the many jobs of a pass. One request is under way at a time, and what the jobs ask for meanwhile goes out
 * together in the next one: 100 accounts at most, and what one of them asks for at once stays together.
 */
export function gathering(chain: Chain): Chain {
  type Ask = { keys: readonly Address[]; done(rows: (RawAccount | null)[]): void; failed(error: unknown): void };
  const asks: Ask[] = [];
  let running = false;
  const run = async () => {
    running = true;
    // Whoever asks in the same moment goes along.
    await undefined;
    while (asks.length > 0) {
      const batch: Ask[] = [], together = new Set<Address>();
      while (asks.length > 0 && (batch.length === 0 || new Set([...together, ...asks[0]!.keys]).size <= 100)) {
        batch.push(asks.shift()!);
        for (const key of batch.at(-1)!.keys) together.add(key);
      }
      const keys = [...together];
      try {
        const rows = await freeTurn(chain, async () => keys.length === 1 ? [await chain.readRawAccount(keys[0]!)] : chain.readRawAccounts(keys));
        if (rows.length !== keys.length || rows.some(row => row === undefined)) throw new WalletError("NETWORK", "The network returned an incomplete batch.");
        const seen = new Map(keys.map((key, i) => [key, rows[i]!]));
        for (const ask of batch) ask.done(ask.keys.map(key => seen.get(key)!));
      } catch (error) { for (const ask of batch) ask.failed(error); }
    }
    running = false;
  };
  const read = (keys: readonly Address[]) => new Promise<(RawAccount | null)[]>((done, failed) => {
    asks.push({ keys, done, failed });
    if (!running) void run();
  });
  return withOwn(chain, {
    readRawAccount: async key => (await read([key]))[0]!,
    readRawAccounts: (keys, slot) => slot === undefined && keys.length <= 100 ? read(keys) : chain.readRawAccounts(keys, slot),
  });
}
