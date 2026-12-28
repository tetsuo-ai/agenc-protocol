import type { Address, GetSignaturesForAddressApi, GetTransactionApi, Rpc, Signature } from "@solana/kit";
import type { Chain } from "./chain.js";
import type { JobRecord, StateStore, WalletState } from "./store.js";
import { instructionKind, sentKind } from "./sent-records.js";

import { readTransaction, type TransactionRpc } from "./read-transactions.js";
import { sentInstruction } from "./settlement.js";
import { accountReceipts, usdcReceipts } from "./usdc-receipts.js";
import { ASSOCIATED, ata, SPL, USDC } from "./token.js";
import { money } from "./views.js";
import type { AccountChange, HistoryRow } from "./client/money-operations.js";
export type { AccountChange, HistoryRow } from "./client/money-operations.js";
interface Backfill { before: string; until?: string; gap?: string }
interface Cursor { owner?: string; backfill?: Backfill[]; head?: string; before?: string; target?: string; gap?: string; missingCheckpoint?: string }
declare module "./store.js" {
  interface WalletState { moneyCursors?: Record<string, Cursor>; moneyRows?: Record<string, HistoryRow> }
}
export interface ChangePage { rows: AccountChange[]; end: boolean; gap?: string }

/** Worker sends can be keyed by task before the job exists. A buyer and
 * worker on the same device each see only their own SOL and token changes. */
export function jobReceipts(store: StateStore, job: JobRecord, account: string): HistoryRow[] {
  if (!job.task || job.mint !== USDC) return [];
  const ids = new Set([job.id, job.task]);
  const localBuyer = job.role === "working" && Object.values(store.state.jobs).find(row => row.task === job.task);
  if (localBuyer) ids.add(localBuyer.id);
  const signatures = Object.values(job.signatures).filter((sig): sig is string => !!sig);
  const rows = new Map<string, HistoryRow>();
  const collect = (row: HistoryRow) => {
    if (row.account !== account) return;
    const legs = row.usdcMovements?.filter(m => m.task === job.task);
    const credits = row.usdcCredits?.filter(c => c.task === job.task);
    if (legs?.length || credits?.length) rows.set(row.signature, { ...row,
      ...(legs && { usdcMovements: legs }), ...(credits && { usdcCredits: credits }) });
    else if (!row.usdcMovements && !row.usdcCredits && (signatures.includes(row.signature) || (row.jobId && ids.has(row.jobId))))
      rows.set(row.signature, row);
  };
  for (const jobId of ids) store.archive.page({ account, jobId, limit: 100 }, signatures).rows.forEach(collect);
  Object.values(store.state.moneyRows ?? {}).forEach(collect);
  return [...rows.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

const parsed = (rpc: Rpc<GetTransactionApi>, signature: Signature) =>
  rpc.getTransaction(signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }).send();
function transaction(rpc: Rpc<GetTransactionApi>, signature: Signature) {
  return readTransaction(rpc as unknown as TransactionRpc, signature, "confirmed") as ReturnType<typeof parsed>;
}
// One cache per history pass. A transfer may be listed by two wallets and two ATAs.
export type HistoryReads = Map<string, {
  tx: Awaited<ReturnType<typeof transaction>>;
  receipts: Awaited<ReturnType<typeof usdcReceipts>> | null;
}>;

export async function readChangePage(rpc: Rpc<GetTransactionApi & GetSignaturesForAddressApi>, account: Address,
  before?: string, until?: string, owner = account, reads?: HistoryReads): Promise<ChangePage> {
  const list = await rpc.getSignaturesForAddress(account, { limit: 12, ...(before && { before: before as Signature }),
    commitment: "confirmed" }).send();
  const rows: AccountChange[] = [];
  for (const sig of list) {
    if (sig.signature === until) return { rows, end: true };
    // What was read before a call that went wrong is kept. The next pass goes on from there.
    const change = await readAccountChange(rpc, owner, sig.signature, reads).catch(error => { if (!rows.length) throw error; return null; });
    if (!change) return { rows, end: false, gap: `Receipt ${sig.signature} is unavailable.` };
    rows.push(change);
  }
  const exhausted = list.length < 12;
  return { rows, end: exhausted, ...(until && exhausted && { gap: "The previous history checkpoint is unavailable." }) };
}

export async function readAccountChange(rpc: Rpc<GetTransactionApi>, account: Address, signature: Signature, reads?: HistoryReads): Promise<AccountChange | null> {
    const cached = reads?.get(signature);
    const tx = cached?.tx ?? await transaction(rpc, signature);
    if (!tx?.meta || tx.transaction.signatures[0] !== String(signature)) return null;
    const { meta } = tx;
    const keys = tx.transaction.message.accountKeys;
    const index = keys.findIndex(k => k.pubkey === account);
    if (index >= 0 && (meta.preBalances[index] == null || meta.postBalances[index] == null)) return null;
    const delta = index < 0 ? 0n : meta.postBalances[index]! - meta.preBalances[index]!;
    const fee = index === 0 ? meta.fee : 0n;
    // Only a single verified top-level system transfer whose credit explains
    // the net is a deposit. A positive balance change alone is insufficient.
    const credits = tx.transaction.message.instructions.flatMap(ix => {
      if (!("parsed" in ix) || ix.programId !== "11111111111111111111111111111111") return [];
      const p = ix.parsed as { type?: string; info?: { source?: string; destination?: string; lamports?: bigint } };
      if (p.type !== "transfer" || p.info?.destination !== account || String(p.info.lamports) !== String(delta + fee)) return [];
      return p.info.source ? [p.info.source] : [];
    });
    const all = [...tx.transaction.message.instructions, ...(meta.innerInstructions ?? []).flatMap(g => g.instructions)];
    const tokenKey = await ata(account);
    const tokenIndex = keys.findIndex(k => k.pubkey === tokenKey);
    if (index < 0 && tokenIndex < 0) return null;
    let tokenDelta: AccountChange["tokenDelta"];
    if (tokenIndex >= 0 && meta.err === null && meta.preTokenBalances && meta.postTokenBalances) {
      const amount = (balances: NonNullable<typeof meta.preTokenBalances>) => {
        const rows = balances.filter(row => row.accountIndex === tokenIndex);
        const row = rows[0];
        if (!row) return undefined;
        if (rows.length !== 1 || row.mint !== USDC || row.owner !== account || row.programId !== SPL ||
            row.uiTokenAmount?.decimals !== 6 || !/^[0-9]{1,20}$/.test(row.uiTokenAmount.amount)) return null;
        const units = BigInt(row.uiTokenAmount.amount);
        return units <= 0xffff_ffff_ffff_ffffn ? units : null;
      };
      let before = amount(meta.preTokenBalances), after = amount(meta.postTokenBalances);
      // A new ATA has no pre-token row. A prefunded System address also
      // needs proof of initialization. Never substitute zero for a bad row.
      if (before === undefined && after != null && (meta.preBalances[tokenIndex] === 0n || all.some(ix => {
        if (!("parsed" in ix)) return false;
        const p = ix.parsed as { type?: string; info?: Record<string, unknown> };
        if (p.info?.account !== tokenKey || p.info.mint !== USDC) return false;
        return ix.programId === ASSOCIATED && p.type === "create" &&
          p.info.wallet === account && p.info.tokenProgram === SPL ||
          ix.programId === SPL && /^initializeAccount[23]?$/.test(p.type ?? "") && p.info.owner === account;
      }))) before = 0n;
      if (after === undefined && before != null && meta.postBalances[tokenIndex] === 0n) after = 0n;
      if (before != null && after != null && before !== after) {
        const units = String(after - before);
        tokenDelta = { mint: USDC, decimals: 6, units, lamports: units, usdCents: null };
      }
    }
    const receipts = cached ? cached.receipts : meta.err === null && meta.logMessages
      ? await usdcReceipts(signature, meta.logMessages, keys.some(k => k.pubkey === USDC) ? all.flatMap(raw => sentInstruction(raw) ?? []) : [],
        (_task, vault, destination, skipBond) => {
          const transfers = (meta.innerInstructions ?? []).flatMap(group => group.instructions.flatMap(ix => {
            if (ix.programId !== SPL || !("parsed" in ix)) return [];
            const p = ix.parsed as { type?: string; info?: { source?: string; destination?: string; amount?: string; tokenAmount?: { amount: string } } };
            if (p.info?.source !== vault || p.info.destination !== destination) return [];
            const amount = p.type === "transfer" ? p.info.amount : p.type === "transferChecked" ? p.info.tokenAmount?.amount : undefined;
            return amount && /^[0-9]{1,20}$/.test(amount) ? [BigInt(amount)] : [];
          }));
          return transfers[skipBond ? 1 : 0];
        }) : null;
    reads?.set(signature, { tx, receipts });
    const step = index === 0 && meta.err === null ? instructionKind(tx.transaction.message.instructions) : null;
    return { signature, account, ...(tokenDelta && {tokenDelta}), ...(receipts && accountReceipts(receipts, account)),
      ...(tokenIndex >= 0 && meta.err !== null && { usdcTransfer: true }), delta: String(delta), payerFee: String(fee), ...(step && { step }),
      failed: meta.err !== null, at: tx.blockTime == null ? null : Number(tx.blockTime) * 1000,
      externalSender: meta.err === null && credits.length === 1 ? credits[0]! : null };
}

export function classifyChange(state: WalletState, change: AccountChange, own: ReadonlySet<string>, archive?: StateStore["archive"]): HistoryRow {
  if (change.failed) return { ...change, kind: "fee" };
  const op = Object.values(state.moneyOperations ?? {}).find(row => row.receipt.signature === change.signature) ?? archive?.bySignature(change.signature);
  if (op?.kind === "collect") {
    const row: HistoryRow = { ...change, ...(op.jobId && { jobId: op.jobId }), kind: "collection" };
    // Logs can be truncated. A confirmed local withdrawal guarded the entire
    // ledger. Only its recipient, never a separate SOL sponsor, got that amount.
    if (!row.usdcCredits?.length && op.state === "confirmed" && op.asset === "USDC" && op.recipient === change.account) {
      const { quote } = state.transferQuotes?.[op.id] ?? archive?.operation(op.id)?.quotes.transfer ?? {};
      if (quote?.kind === "collect" && quote.recipient === change.account && quote.credit.units === op.amount)
        row.usdcCredits = [{ kind: "collected", task: quote.task, amount: money(op.amount, null, USDC) }];
    }
    return row;
  }
  if (op) return { ...change, ...(op.jobId && { jobId: op.jobId }), kind:
    op.kind === "rating" ? "rating" : op.kind === "retirement" ? "stake return" : "transfer" };
  if (change.usdcCredits?.length) {
    const task = change.usdcCredits[0]!.task;
    const jobId = Object.values(state.jobs).find(job => Object.values(job.signatures).includes(change.signature))?.id
      ?? sentKind(state, change.signature)?.jobId
      ?? Object.values(state.jobs).find(job => job.task === task && job.mint === USDC)?.id ?? task;
    return { ...change, ...(jobId && { jobId }), kind: change.usdcCredits.some(c => c.kind === "collected") ? "collection" : "credit" };
  }
  for (const job of Object.values(state.jobs)) {
    const effect = Object.entries(job.signatures).find(([, sig]) => sig === change.signature)?.[0];
    if (effect) return { ...change, jobId: job.id, kind: effect === "close" ? "rent" :
      effect === "cancel" || (effect === "settle" && job.outcome === "refunded") ? "refund" :
      effect === "accept" || effect === "settle" ? "settlement" : effect === "hire" ? "job funding" :
      effect === "approval" ? "job check" : effect === "rate" ? "rating" :
      // rt16-b 5: a turn-down read "Job update", the words of a hire's other job updates.
      effect === "reject" ? "turn-down" : "job update" };
    // A contest takes many steps, and only the last ones are in its signatures.
    const step = job.contestSettlements?.find(row => row.signature === change.signature)?.action;
    if (step) return { ...change, jobId: job.id, kind: step === "reject" ? "turn-down" : step === "release" ? "settlement" : "job update" };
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
  if (change.usdcMovements?.length) {
    const legs = change.usdcMovements;
    const task = legs[0]!.task;
    const job = Object.values(state.jobs).find(row => row.task === task && row.mint === USDC);
    const has = (kind: typeof legs[number]["kind"]) => legs.some(leg => leg.kind === kind);
    return { ...change, jobId: job?.id ?? task, kind: has("refund") ? "refund" : has("reward") ? "settlement" :
      has("funding") ? "job funding" : has("deposit posted") ? "job claim" : has("bond posted") ? "dispute" :
      change.step ?? "job update" };
  }
  if (change.step) return { ...change, kind: change.step };
  if (change.externalSender && !own.has(change.externalSender)) return { ...change, kind: "deposit" };
  if (change.externalSender)
    return { ...change, kind: "transfer" };
  if (change.tokenDelta) return { ...change, kind: "transfer" };
  return { ...change, kind: BigInt(change.delta) === -BigInt(change.payerFee) && BigInt(change.payerFee) > 0n ? "fee" : "other" };
}

/** History can see a cancellation before the task catches up. Use the same
 * proof whether the receipt or the refund activity arrives first. */
export function usdcRefundActivity(store: StateStore, s: WalletState, job: JobRecord, main: Address, receipt?: HistoryRow) {
  const signature = job.signatures.cancel;
  if (job.mint !== USDC || job.outcome !== "refunded" || !signature || !job.payer) return;
  const payer = job.payer === "main" ? main : s.agents[job.agentId]?.address;
  if (!payer) return;
  const row = receipt ?? s.moneyRows?.[signature + "/" + payer] ?? store.archive.change(payer, signature);
  if (!row || row.failed !== false || row.account !== payer || row.signature !== signature) return;
  const destination = job.payer === "main" ? "your main balance" : `${s.agents[job.agentId]?.name ?? "the agent"}'s balance`;
  // The same cancellation can award other amounts. A deferred refund takes precedence.
  if (row.usdcCredits?.some(e => e.task === job.task && e.kind === "credited" && e.amount.units === job.priceLamports))
    return { kind: "note" as const, text: `Refund credited to ${destination} for ${job.title}.` };
  if (row.tokenDelta?.mint === USDC && row.tokenDelta.units === job.priceLamports)
    return { kind: "refunded" as const, text: `Refund transferred to ${destination} for ${job.title}.` };
}

/** The history pass and the verified activity can arrive in either order.
 * Only show the actual net debit, once every posting receipt is here. */
export function fillPostDebit(store: StateStore, state: WalletState, job: JobRecord, payer: Address) {
  if (job.mint || job.kind !== "request" || job.payer !== "main") return;
  const { hire, approval, activate } = job.signatures;
  if (!hire || !approval || !activate) return;
  const line = state.activity.find(a => a.kind === "hired" && a.jobId === job.id && a.signature === hire);
  if (!line || line.lamports !== null) return;
  let debit = 0n;
  for (const signature of new Set([hire, approval, activate])) {
    const row = state.moneyRows?.[signature + "/" + payer] ?? store.archive.change(payer, signature);
    if (!row || row.failed !== false || row.signature !== signature || row.account !== payer) return;
    debit -= BigInt(row.delta);
  }
  if (debit > 0n) line.lamports = String(debit);
}

/** A direct receipt read and either address stream can reach the same
 * signature. Enrich it once without repeating the activity. */
export function indexChange(store: StateStore, s: WalletState, change: AccountChange, main: Address, own: ReadonlySet<string>,
  onDeposit?: (draft: WalletState, row: HistoryRow) => void, onMovement?: (draft: WalletState, row: HistoryRow) => void) {
  const key = change.signature + "/" + change.account;
  const previous = s.moneyRows?.[key] ?? store.archive.change(change.account, change.signature);
  // ATA backfill also repairs old owner rows which recorded only SOL.
  const row = classifyChange(s, previous ? { ...previous, ...change } : change, own, store.archive);
  if (!row.tokenDelta && !row.usdcMovements && !row.usdcCredits && row.delta === "0" && row.payerFee === "0") return;
  const enriches = previous && ((!previous.tokenDelta && row.tokenDelta) || (!previous.usdcMovements && row.usdcMovements)
    || (!previous.usdcCredits && row.usdcCredits) || (!previous.usdcTransfer && row.usdcTransfer));
  if (previous && !enriches) return;
  (s.moneyRows ??= {})[key] = row;
  const job = row.jobId && s.jobs[row.jobId];
  if (job && row.account === main) fillPostDebit(store, s, job, main);
  const refund = job && usdcRefundActivity(store, s, job, main, row);
  if (refund) {
    const note = s.activity.find(a => a.jobId === row.jobId && a.signature === row.signature && a.mint === USDC);
    if (note) Object.assign(note, refund);
  }
  if (!previous && row.kind === "deposit") onDeposit?.(s, row);
  if (!previous?.usdcMovements && change.usdcMovements) onMovement?.(s, row);
}

export function historyUnfinished(cursor?: Cursor): boolean {
  return Boolean(cursor?.backfill?.length || cursor?.before || cursor?.gap || cursor?.missingCheckpoint);
}

export async function indexAccountChanges(chain: Chain, store: StateStore, account: Address, main: Address, own: ReadonlySet<string>,
  onDeposit: (draft: WalletState, row: HistoryRow) => void, reads: HistoryReads = new Map(),
  onMovement?: (draft: WalletState, row: HistoryRow) => void, options?: { token: boolean; unfinishedOnly: boolean }) {
  const index = (address: Address) => indexAddress(chain, store, address, account, main, own, onDeposit, reads, onMovement);
  const foundToken = (!options?.unfinishedOnly || historyUnfinished(store.state.moneyCursors?.[account])) && await index(account);
  // An owner receipt can prove the ATA existed before a balance panel ever saw it.
  if (options && !options.token && !foundToken) return;
  const token = await ata(account);
  const cursor = store.state.moneyCursors?.[token];
  if (!options?.unfinishedOnly || !cursor || historyUnfinished(cursor)) await index(token);
}

async function indexAddress(chain: Chain, store: StateStore, address: Address, account: Address, main: Address, own: ReadonlySet<string>,
  onDeposit: (draft: WalletState, row: HistoryRow) => void, reads: HistoryReads,
  onMovement?: (draft: WalletState, row: HistoryRow) => void) {
  const cursor = store.state.moneyCursors?.[address] ?? {};
  const read = async (before?: string, until?: string): Promise<ChangePage> => {
    try {
      if (chain.accountChanges) {
        const page = await chain.accountChanges(address, before, until, account, reads);
        // Never advance either checkpoint past a row we cannot attribute or record.
        if (page.rows.every(row => row.account === account && row.signature &&
            /^-?\d+$/.test(row.delta) && /^\d+$/.test(row.payerFee))) return page;
      }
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
  // Keep the owner of a verified ATA even if its first page is empty.
  if (!live.rows.length && !range && !gap && !cursor.gap && !missingCheckpoint && (address === account || cursor.owner)) return false;
  const changes = [...live.rows, ...(back?.rows ?? [])];
  store.update(s => {
    for (const change of changes) indexChange(store, s, change, main, own, onDeposit, onMovement);
    const newest = live.rows[0]?.signature ?? head;
    (s.moneyCursors ??= {})[address] = { ...(address !== account && { owner: account }), ...(newest && { head: newest }), ...(ranges.length && { backfill: ranges }),
      ...(gap && { gap }), ...(missingCheckpoint && { missingCheckpoint }) };
  });
  return changes.some(change => change.tokenDelta?.mint === USDC);
}
