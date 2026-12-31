// The public payment list supplies candidates. Only records.ts decides which
// ones count. A contest can pay several agents for one task.
import { isSignature, type Address } from "@solana/kit";
import { record, safeAddress, safeBigInt } from "./hosted-http.js";
import type { ReadJson } from "./paged-index.js";
import { retryDelay } from "./rpc-limit.js";
import { USDC_MINT } from "./client/format.js";

export interface Payment {
  task: Address;
  buyer: Address;
  worker: Address | null;
  price: bigint | null;
  fee: bigint | null;
  mint?: Address;
  listing?: Address | null;
  at: number;
  signature?: string;
}

function amount(value: unknown) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return null;
  const n = safeBigInt(value);
  return n !== null && n < 1n << 64n ? n : null;
}

function payment(raw: unknown): Payment | null {
  const item = record(raw);
  if (!item) return null;
  const task = safeAddress(item.pda), buyer = safeAddress(item.creator);
  const worker = safeAddress(item.worker);
  if (!task || !buyer || (!worker && item.worker !== null)) return null;
  const mint = safeAddress(item.rewardMint);
  const price = item.rewardMint == null || mint === USDC_MINT ? amount(item.lamports) : null;
  const listing = safeAddress(item.listing);
  const signature = item.settleSignature;
  const seconds = amount(item.settledAtUnix);
  return {
    task, buyer, worker, price, fee: item.feeLamports == null ? null : amount(item.feeLamports) ?? 0n,
    ...(mint && { mint }), ...(listing || item.listing === null ? { listing } : {}),
    at: seconds !== null && seconds <= Number.MAX_SAFE_INTEGER ? Number(seconds) : 0,
    ...(typeof signature === "string" && isSignature(signature) && { signature }),
  };
}

const TTL = 10 * 60_000;
export type ReadPayments = (worker?: Address) => Promise<Payment[] | null>;

/** One global page, or all pages of one worker. Null means the old site. */
export function hostedPayments(read: ReadJson, now: () => number): ReadPayments {
  let unsupportedUntil = 0, retryAt = 0;
  return async worker => {
    if (worker && now() < unsupportedUntil) return null;
    const prefix = "/api/settlements?" + (worker ? `worker=${worker}&` : "") + "limit=500";
    const rows = new Map<string, Payment>();
    const seen = new Set<string>();
    const deadline = Date.now() + 30_000;
    let before = "";
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || now() < retryAt) throw new Error("Payment list unavailable.");
      const { status, body, headers } = await read(prefix + before, Math.min(remaining, 5000));
      if (worker && status === 400) {
        unsupportedUntil = now() + TTL;
        return null;
      }
      if (status === 429) retryAt = now() + (retryDelay(headers, now()) ?? 60_000);
      const data = record(body);
      if (status !== 200 || !Array.isArray(data?.items) || data.items.length > 500) throw new Error("Invalid payment list.");
      const previous = rows.size;
      for (const raw of data.items) {
        const row = payment(raw);
        if (!row || (worker && row.worker !== worker)) continue;
        const key = row.task + ":" + row.worker;
        if (!rows.has(key)) rows.set(key, row);
      }
      if (!worker) return [...rows.values()];
      // The count can grow while paging. Never stop on page length alone.
      if (data.nextCursor == null) {
        if (typeof data.total === "number" && data.total > rows.size) throw new Error("Incomplete payment list.");
        return [...rows.values()];
      }
      const cursor = Number.isSafeInteger(data.nextCursor) ? String(data.nextCursor) : data.nextCursor;
      if (typeof cursor !== "string" || !cursor || cursor.length > 1024 || seen.has(cursor) || rows.size === previous)
        throw new Error("Incomplete payment list.");
      seen.add(cursor);
      before = "&before=" + encodeURIComponent(cursor);
    }
  };
}

type Counts = ReadonlyMap<string, number>;
/** A keeper runs one pass at a time. Never append a partial worker scan to the shared page. */
export function settlementIndex(read: ReadPayments, now: () => number) {
  let cached: { at: number; rows: Payment[] } | undefined;
  const observed = new Map<string, number>();
  const extra = new Map<string, Payment[]>();
  return async (counts: Counts) => {
    const grew = [...counts].some(([agent, n]) => n > (observed.get(agent) ?? n));
    if (!cached || grew || now() - cached.at >= TTL) {
      const rows = await read();
      if (!rows) throw new Error("No payment list.");
      cached = { at: now(), rows };
      observed.clear();
      extra.clear();
    }
    const byAgent = new Map<string, Map<string, Payment>>();
    const unnamed = new Map<string, Payment>();
    for (const row of cached.rows) {
      if (!row.worker) { unnamed.set(row.task, row); continue; }
      if (!counts.has(row.worker)) continue;
      const jobs = byAgent.get(row.worker) ?? new Map<string, Payment>();
      if (!jobs.has(row.task)) jobs.set(row.task, row);
      byAgent.set(row.worker, jobs);
    }
    for (const [agent, count] of counts) {
      observed.set(agent, count);
      const jobs = byAgent.get(agent) ?? new Map<string, Payment>();
      if (jobs.size >= count) continue;
      // Serial reads let one 400 or 429 stop the rest of the pass.
      let rows = extra.get(agent);
      if (!rows) {
        rows = await read(agent as Address).catch(() => null) ?? undefined;
        if (rows) extra.set(agent, rows);
      }
      for (const row of rows ?? []) jobs.set(row.task, row);
      byAgent.set(agent, jobs);
    }
    return { byAgent, unnamed };
  };
}
