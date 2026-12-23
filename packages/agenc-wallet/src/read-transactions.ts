// The transactions this wallet has read, by the connection they came from. One that landed does not change, and the end of a job
// is looked for by several readers one after another: the worker, the pay in USDC, the receipt and its finality. Each of them
// asked the network for the same two or three again, and an answer in a chat waited for every one of them.

type Level = "confirmed" | "finalized";
/** The part of a JSON-RPC client that is needed here. */
export interface TransactionRpc {
  getTransaction(signature: string, config: { commitment: Level; encoding: "jsonParsed"; maxSupportedTransactionVersion: 0 }): { send(): Promise<unknown> };
}
export interface HistoryRowRead { signature?: unknown; err?: unknown; blockTime?: unknown }

/** A confirmed transaction can still be dropped in its first seconds. A final one stays for as long as there is room. */
const CONFIRMED_MS = 60_000;
/** The list of a job's transactions grows. Once its end stands in it, the same list does for the readers right behind. */
const ROWS_MS = 10_000;
const MOST = 40;

interface Kept { level: Level; at: number; value: Promise<unknown>; /** It has come and it is there. */ there?: true }
interface Memory {
  transactions: Map<string, Kept>;
  rows: Map<string, { level: Level; at: number; rows: readonly HistoryRowRead[] }>;
  /** Lists on their way. Two readers of one job share an answer that has not come yet. */
  reading: Map<string, Promise<readonly HistoryRowRead[]>>;
}
const memories = new WeakMap<object, Memory>();
function memoryOf(rpc: object): Memory {
  let memory = memories.get(rpc);
  if (!memory) memories.set(rpc, memory = { transactions: new Map(), rows: new Map(), reading: new Map() });
  return memory;
}
/** What was read of the final state is right for whoever asks for less, never the other way round. */
const serves = (kept: Level, wanted: Level): boolean => kept === "finalized" || wanted === "confirmed";
const within = (at: number, ms: number): boolean => Date.now() - at >= 0 && Date.now() - at < ms;
function keep<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MOST) map.delete(map.keys().next().value!);
}

/** A transaction in its parsed form, or null when the network does not have it. Nobody changes what this answers with. */
export function readTransaction(rpc: TransactionRpc, signature: string, level: Level): Promise<unknown> {
  const { transactions } = memoryOf(rpc), kept = transactions.get(signature);
  // One that is on its way from the final state is no answer for less yet: it can be confirmed and not final.
  if (kept && (kept.level === level || (kept.there && serves(kept.level, level))) && (kept.level === "finalized" || within(kept.at, CONFIRMED_MS))) return kept.value;
  const value = rpc.getTransaction(signature, { commitment: level, encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }).send();
  const entry: Kept = { level, at: Date.now(), value };
  keep(transactions, signature, entry);
  const forget = (): void => { if (transactions.get(signature) === entry) transactions.delete(signature); };
  value.then(answer => { if (answer == null) forget(); else entry.there = true; }, forget);
  return value;
}

/** The final transaction with this signature, when it was read already. Asks nobody. */
export async function finalTransaction(rpc: TransactionRpc, signature: string): Promise<unknown> {
  const kept = memoryOf(rpc).transactions.get(signature);
  return kept?.level === "finalized" ? await kept.value.catch(() => null) : null;
}

export interface Rows { rows: readonly HistoryRowRead[]; /** The end of the job stands in them: the readers right behind may have the same ones. */ keep(): void }
/** The newest rows of a job's history: those in which its end was found a moment ago, or what `read` answers. */
export async function newestRows(rpc: object, task: string, level: Level, read: () => Promise<readonly HistoryRowRead[]>): Promise<Rows> {
  const { rows: known, reading } = memoryOf(rpc), kept = known.get(task);
  if (kept && serves(kept.level, level) && within(kept.at, ROWS_MS)) return { rows: kept.rows, keep() {} };
  const key = `${task} ${level}`, at = Date.now();
  let answer = reading.get(key);
  if (!answer) {
    reading.set(key, answer = read());
    const done = (): void => { reading.delete(key); };
    answer.then(done, done);
  }
  const rows = await answer;
  return { rows, keep: () => keep(known, task, { level, at, rows }) };
}

/** The same connection for a reader in another package, so that what it reads is remembered here too. */
export function remembering<R extends TransactionRpc & object>(rpc: R): R {
  return new Proxy(rpc, { get: (target, name, receiver) => name === "getTransaction"
    ? (signature: string, config: { commitment: Level; encoding: string }) => config.encoding === "jsonParsed"
      ? { send: () => readTransaction(target, signature, config.commitment) }
      : target.getTransaction(signature, config as never)
    : Reflect.get(target, name, receiver) });
}
