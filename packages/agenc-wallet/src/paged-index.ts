import { WalletError } from "./errors.js";
import { record, type JsonResponse } from "./hosted-http.js";

export type ReadJson = (path: string, timeout: number) => Promise<JsonResponse>;

class IndexChanged extends WalletError {
  constructor() { super("NETWORK", "The marketplace list changed while loading. Try again."); }
}

/** Publish once every row that the list counts is there, or a page brings no new one. A timeout leaves the next page to resume. */
export function createPagedIndex<T>(options: {
  now: () => number;
  ttl: number;
  budget: number;
  read: (page: number, timeout: number) => ReturnType<ReadJson>;
  parse: (item: Record<string, unknown>) => T | null;
}) {
  function start() {
    return { ids: new Set<string>(), rows: [] as T[], page: 1 };
  }
  let progress = start();
  let published: { at: number; rows: T[] } | null = null;
  let running: Promise<T[]> | null = null;
  const cached = () => published && options.now() - published.at < options.ttl ? published.rows : null;

  async function scan(deadline: number) {
    const p = progress;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining < 1) throw new WalletError("NETWORK", "The marketplace list is still loading. Try again to continue.");
      const { status, body } = await options.read(p.page, remaining);
      const data = record(body);
      if (status !== 200 || !Array.isArray(data?.items)) {
        throw new WalletError("NETWORK", "The marketplace list could not be loaded. Try again in a moment.");
      }
      const total = data.total;
      const generation = data.generation ?? data.slot;
      if (generation !== undefined && typeof generation !== "string" && !Number.isSafeInteger(generation)) throw new IndexChanged();
      if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) throw new IndexChanged();
      // Counts and slots move while paging. A repeated address contributes only its first row.
      const before = p.ids.size;
      for (const raw of data.items) {
        const item = record(raw);
        if (!item || typeof item.pda !== "string" || p.ids.has(item.pda)) continue;
        p.ids.add(item.pda);
        const row = options.parse(item);
        if (row !== null) p.rows.push(row);
      }
      // Some indexes return their last page again past the end.
      if (p.ids.size === before) return p.rows;
      if (data.page !== undefined && data.page !== p.page) throw new IndexChanged();
      if (p.ids.size >= total) return p.rows;
      p.page++;
    }
  }

  async function load() {
    const deadline = Date.now() + options.budget;
    for (let attempt = 0; ; attempt++) {
      try {
        const rows = await scan(deadline);
        published = { rows, at: options.now() };
        progress = start();
        return rows;
      } catch (error) {
        if (!(error instanceof IndexChanged)) throw error;
        progress = start();
        if (attempt >= 1) throw error;
      }
    }
  }
  return { cached, load: () => cached() ?? (running ??= load().finally(() => { running = null; })) };
}
