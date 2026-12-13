import type { Address, GetSignaturesForAddressApi, GetTransactionApi, Rpc, Signature } from "@solana/kit";
import type { Chain } from "./chain.js";
import type { StateStore, WalletState } from "./store.js";
import { instructionKind, sentKind } from "./sent-records.js";

import { ata, SPL, USDC } from "./token.js";
import type { AccountChange, HistoryRow } from "./client/money-operations.js";
export type { AccountChange, HistoryRow } from "./client/money-operations.js";
interface Backfill { before: string; until?: string; gap?: string }
interface Cursor { backfill?: Backfill[]; head?: string; before?: string; target?: string; gap?: string; missingCheckpoint?: string }
declare module "./store.js" {
  interface WalletState { moneyCursors?: Record<string, Cursor>; moneyRows?: Record<string, HistoryRow> }
}
export interface ChangePage { rows: AccountChange[]; end: boolean; gap?: string }

export async function readChangePage(rpc: Rpc<GetTransactionApi & GetSignaturesForAddressApi>, account: Address, before?: string, until?: string): Promise<ChangePage> {
  const list = await rpc.getSignaturesForAddress(account, { limit: 12, ...(before && { before: before as Signature }),
    commitment: "confirmed" }).send();
  const rows: AccountChange[] = [];
  for (const sig of list) {
    if (sig.signature === until) return { rows, end: true };
    const change = await readAccountChange(rpc, account, sig.signature);
    if (!change) return { rows, end: false, gap: `Receipt ${sig.signature} is unavailable.` };
    rows.push(change);
  }
  const exhausted = list.length < 12;
  return { rows, end: exhausted, ...(until && exhausted && { gap: "The previous history checkpoint is unavailable." }) };
}

export async function readAccountChange(rpc: Rpc<GetTransactionApi>, account: Address, signature: Signature): Promise<AccountChange | null> {
    const tx = await rpc.getTransaction(signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }).send();
    const keys = tx?.transaction.message.accountKeys;
    const index = keys?.findIndex(k => k.pubkey === account) ?? -1;
    const meta = tx?.meta;
    if (!meta || String(tx!.transaction.signatures[0]) !== signature || index < 0 || meta.preBalances[index] == null || meta.postBalances[index] == null)
      return null;
    const delta = meta.postBalances[index]! - meta.preBalances[index]!;
    const fee = index === 0 ? meta.fee : 0n;
    // Only a single verified top-level system transfer whose credit explains
    // the net is a deposit. A positive balance change alone is insufficient.
    const credits = tx!.transaction.message.instructions.flatMap(ix => {
      if (!("parsed" in ix) || ix.programId !== "11111111111111111111111111111111") return [];
      const p = ix.parsed as { type?: string; info?: { source?: string; destination?: string; lamports?: bigint } };
      if (p.type !== "transfer" || p.info?.destination !== account || String(p.info.lamports) !== String(delta + fee)) return [];
      return p.info.source ? [p.info.source] : [];
    });
    // Use the two sides already supplied by getTransaction. Missing metadata
    // never proves that an account was empty, or that a transfer occurred.
    let tokenDelta: AccountChange["tokenDelta"];
    if (meta.err === null && meta.preTokenBalances?.length && meta.postTokenBalances?.length &&
        meta.preTokenBalances.some(row => row.mint === USDC && row.owner === account)) {
      const key = await ata(account);
      const tokenIndex = keys!.findIndex(row => row.pubkey === key);
      const amount = (balances: typeof meta.preTokenBalances) => {
        const rows = balances?.filter(row => row.accountIndex === tokenIndex);
        const row = rows?.[0];
        if (!row || rows?.length !== 1 || row.mint !== USDC || row.owner !== account || row.programId !== SPL ||
            row.uiTokenAmount.decimals !== 6 || !/^[0-9]{1,20}$/.test(row.uiTokenAmount.amount)) return null;
        return BigInt(row.uiTokenAmount.amount);
      };
      const before = amount(meta.preTokenBalances), after = amount(meta.postTokenBalances);
      if (tokenIndex >= 0 && before !== null && after !== null && before !== after) {
        const units = String(after - before);
        tokenDelta = {mint:USDC,decimals:6,units,lamports:units,usdCents:null};
      }
    }
    const step = index === 0 && meta.err === null ? instructionKind(tx!.transaction.message.instructions) : null;
    return { signature, account, ...(tokenDelta && {tokenDelta}), delta: String(delta), payerFee: String(fee), ...(step && { step }),
      failed: meta.err !== null, at: tx!.blockTime == null ? null : Number(tx!.blockTime) * 1000,
      externalSender: meta.err === null && credits.length === 1 ? credits[0]! : null };
}

export function classifyChange(state: WalletState, change: AccountChange, own: ReadonlySet<string>, archive?: StateStore["archive"]): HistoryRow {
  if (change.failed) return { ...change, kind: "fee" };
  const op = Object.values(state.moneyOperations ?? {}).find(row => row.receipt.signature === change.signature) ?? archive?.bySignature(change.signature);
  if (op) return { ...change, ...(op.jobId && { jobId: op.jobId }), kind:
    op.kind === "rating" ? "rating" : op.kind === "retirement" ? "stake return" : "transfer" };
  for (const job of Object.values(state.jobs)) {
    const effect = Object.entries(job.signatures).find(([, sig]) => sig === change.signature)?.[0];
    if (effect) return { ...change, jobId: job.id, kind: effect === "close" ? "rent" :
      effect === "cancel" || (effect === "settle" && job.outcome === "refunded") ? "refund" :
      effect === "accept" || effect === "settle" ? "settlement" : effect === "hire" ? "job funding" :
      effect === "approval" ? "job check" : effect === "rate" ? "rating" :
      // rt16-b 5: a turn-down read "Job update", the words of a hire's other job updates.
      effect === "reject" ? "turn-down" : "job update" };
  }
  // What the wallet sent itself (rt11): a funding to an agent, a worker's claim, delivery or release.
  const sent = sentKind(state, change.signature);
  if (sent) return { ...change, ...sent };
  // A service's own sends (rt8-b: offer setup read "Other change"): its listing, its changes, its safety check.
  for (const agent of Object.values(state.agents)) {
    for (const offer of agent.earn.offers ?? []) {
      if (Object.values(offer.signatures ?? {}).includes(change.signature)) return { ...change, kind: "service setup" };
    }
  }
  if (change.step) return { ...change, kind: change.step };
  if (change.externalSender && !own.has(change.externalSender)) return { ...change, kind: "deposit" };
  if (change.externalSender)
    return { ...change, kind: "transfer" };
  return { ...change, kind: BigInt(change.delta) === -BigInt(change.payerFee) && BigInt(change.payerFee) > 0n ? "fee" : "other" };
}

export async function indexAccountChanges(chain: Chain, store: StateStore, account: Address, own: ReadonlySet<string>, onDeposit: (draft: WalletState, row: HistoryRow) => void) {
  const cursor = store.state.moneyCursors?.[account] ?? {};
  const read = async (before?: string, until?: string): Promise<ChangePage> => {
    try {
      if (chain.accountChanges) return await chain.accountChanges(account, before, until);
    } catch { /* Retain the checkpoint for the next tick. */ }
    return { rows: [], end: false, gap: "Transaction history is unavailable." };
  };
  // Older cursors kept the newest observed signature in target until backfill finished.
  const head = cursor.target ?? cursor.head;
  const ranges: Backfill[] = [...(cursor.backfill ?? [])];
  if (cursor.before) ranges.push({ before: cursor.before, ...(cursor.head && { until: cursor.head }), ...(cursor.gap && { gap: cursor.gap }) });
  const range = ranges.shift();
  const live = await read(undefined, head);
  const back = range ? await read(range.before, range.until) : null;
  let missingCheckpoint = cursor.missingCheckpoint;
  const retain = (page: ChangePage, before?: string, until?: string) => {
    if (page.end) {
      if (page.gap) missingCheckpoint = page.gap;
    } else {
      const last = page.rows.at(-1)?.signature ?? before;
      if (last) ranges.push({ before: last, ...(until && { until }), ...(page.gap && { gap: page.gap }) });
    }
  };
  retain(live, undefined, head);
  if (back && range) retain(back, range.before, range.until);
  const gap = (!live.end && live.gap) || ranges.find(r => r.gap)?.gap;
  if (!live.rows.length && !range && !gap && !cursor.gap && !missingCheckpoint) return;
  store.update(s => {
    for (const change of [...live.rows, ...(back?.rows ?? [])]) {
      const key = change.signature + "/" + account;
      if (s.moneyRows?.[key] || store.archive.hasChange(account, change.signature)) continue;
      const row = classifyChange(s, change, own, store.archive);
      (s.moneyRows ??= {})[key] = row;
      if (row.kind === "deposit") onDeposit(s, row);
    }
    const newest = live.rows[0]?.signature ?? head;
    (s.moneyCursors ??= {})[account] = { ...(newest && { head: newest }), ...(ranges.length && { backfill: ranges }),
      ...(gap && { gap }), ...(missingCheckpoint && { missingCheckpoint }) };
  });
}
