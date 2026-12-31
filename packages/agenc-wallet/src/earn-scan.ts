// The Earns task scan, made cheap.
//
// The worker's watcher sweeps the program every minute, backing off to five: one `getProgramAccounts`
// per task status that can be claimed (Open, InProgress, PendingValidation) and one for the job-spec
// pins. The marketplace's connection charges 5 units for each, so a sweep costs 20 units and an idle
// Earns agent costs about 5,800 to 9,600 units a day.
//
// This wraps the read source the watcher uses (and only that one) and keeps the answers of one sweep:
//
//  - On the wallet RPC, read just the status byte of every task. Fetch the live tasks and their pins
//    in one batch (7 units total). A healthy storefront index still skips unchanged sweeps.
//  - On other transports or a large market, ask the two key sets: the keys of the Open
//    tasks and the keys of the pins, each with `dataSlice` length 0, so no account data travels. When
//    both sets are the ones seen at the last full read, the sweep is answered from that read (0 more
//    calls): 10 units instead of 20. When either set changed, or the full read is older than
//    `fullEveryMs`, all four reads are made as before, so a new job is found as fast as before.
//  - While nobody looks (Market and Earns are not on screen) an agent that only takes jobs on its own
//    is probed at most every `idleProbeGapMs`, and read in full at most every `idleFullEveryMs` (30 minutes).
//    An agent that must be quick (it offers a service, is limited to its own jobs, or has unfinished
//    work) keeps the pace it had.
//  - An agent that lets its person choose jobs by hand, with nobody looking, makes no calls at all.
//    The person's own job list is read at the moment they open it, by another path.
//  - Agents asking in the same few seconds share one sweep.
//
// Reads that are not one of those two kinds go straight through.
import { address, type Base64EncodedBytes, type GetProgramAccountsApi, type Rpc } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, findTaskJobSpecPda, resolveProgramAccountsTransport, TASK_DISCRIMINATOR, TASK_JOB_SPEC_DISCRIMINATOR, TASK_JOB_SPEC_TASK_OFFSET, TASK_STATUS_OFFSET, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import type { ProgramAccountsSource } from "@tetsuo-ai/marketplace-sdk";
import { withClaimPriority } from "./rpc-limit.js";
import { TASK_DESCRIPTION_OFFSET } from "./records.js";

export type ScanFilter = { dataSize: number } | { memcmp: { offset: number; bytes: Uint8Array } };
export type ScanRow = { address: string; data: Uint8Array };

/** A direct look for a new hire can request another one, the last ("recheck") cannot. */
export type HirePickup = "recheck" | {
  listingHashes: ReadonlySet<string>;
  tasks?: Set<string>;
  missingPin(): void;
};

// HireFromListingHumanless writes the listing hash followed by the buyer's job hash.
// This match only schedules a read. The worker verifies the hire record and both specs.
function matchingHires(open: ScanRow[], listingHashes: ReadonlySet<string>): Set<string> {
  const tasks = new Set<string>();
  for (const { address, data } of open) {
    const description = data.subarray(TASK_DESCRIPTION_OFFSET, TASK_DESCRIPTION_OFFSET + 64);
    if (description.length === 64 && listingHashes.has(Buffer.from(description.subarray(0, 32)).toString("hex")) &&
        description.subarray(32).some(byte => byte !== 0)) tasks.add(address);
  }
  return tasks;
}

const pinnedTask = (data: Uint8Array) => base58(data.subarray(TASK_JOB_SPEC_TASK_OFFSET, TASK_JOB_SPEC_TASK_OFFSET + 32));

/** What a sweep needs from the chain: the full rows, or only the keys (a slice of length 0). */
export interface ScanReader {
  rows(filters: readonly ScanFilter[]): Promise<ScanRow[]>;
  /** All four live sets at once. Null if they no longer fit one batch. */
  snapshot?(stand: ScanStand): Promise<Record<Kind, ScanRow[]> | null>;
  /**
   * The keys of the accounts the filters match. `liveOnly` marks a pin answer from the storefront's index: it lists
   * the pins of open, in-progress and pending tasks only, while the chain keeps the pin of a finished task too
   * (live data: 295 of 299 pin accounts belong to finished tasks). It is compared with the live part of the cache.
   */
  keys(filters: readonly ScanFilter[]): Promise<string[] & { liveOnly?: true }>;
  /**
   * Only the storefront index's answer for the same two key sets (the Open tasks, the pins of live tasks), or null when it
   * cannot answer. No chain read is made. The index lists fewer tasks than the chain (an open task without a job-spec pin
   * is not in it), so its answer is never compared with the chain's: only with its own previous answer.
   */
  indexKeys?(filters: readonly ScanFilter[]): Promise<string[] | null>;
  /** The accounts at these keys, in order (null for one that is not there), by one batch read. Used for the keys that are new. */
  accounts?(keys: readonly string[]): Promise<Array<ScanRow | null>>;
}

/** How one agent stands: decides how fast its sweeps may run. */
export interface ScanStand {
  /** The person has Market or Earns on screen. */
  looking(): boolean;
  /** The wallet is waiting for its daily RPC allowance. */
  held?(): boolean;
  /** The agent takes jobs by itself. False: the person chooses by hand, so nothing is read unless they look. */
  automatic(): boolean;
  /** The agent must find work quickly whoever looks: it offers a service, or has unfinished work. */
  urgent(): boolean;
}

export interface SharedScanOptions {
  reader: ScanReader;
  now?: () => number;
  /** A full read at least this often while somebody looks or the agent is urgent. Default 15 minutes. A new open task or a new pin is seen by the key probe of every sweep; the full read only refreshes tasks already known (a second worker, a deadline). */
  fullEveryMs?: number;
  /** The same, with nobody looking. Default 30 minutes. */
  idleFullEveryMs?: number;
  /** With nobody looking, ask the two key sets at most this often. Default 10 minutes. */
  idleProbeGapMs?: number;
  /** A sweep that begins while another is under way, within this time of it, shares its answers. Default 5 seconds. */
  shareMs?: number;
  /** For tests: count what was asked. */
  onCall?: (event: { kind: "rows" | "keys"; what: string }) => void;
}

export const SCAN_FULL_EVERY_MS = 15 * 60_000;
export const SCAN_IDLE_FULL_EVERY_MS = 30 * 60_000;
export const SCAN_IDLE_PROBE_GAP_MS = 10 * 60_000;
export const SCAN_SHARE_MS = 5_000;

type Kind = "open" | "inProgress" | "pending" | "pins";

const same = (left: Uint8Array, right: ArrayLike<number>): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

const OPEN_FILTERS: readonly ScanFilter[] = [
  { memcmp: { offset: 0, bytes: Uint8Array.from(TASK_DISCRIMINATOR) } },
  { memcmp: { offset: TASK_STATUS_OFFSET, bytes: Uint8Array.of(TaskStatus.Open) } },
];
const PIN_FILTERS: readonly ScanFilter[] = [{ memcmp: { offset: 0, bytes: Uint8Array.from(TASK_JOB_SPEC_DISCRIMINATOR) } }];

/** An account that is a task in the Open status, as the Open filter reads it. */
const isOpenTask = (data: Uint8Array): boolean =>
  data.length > TASK_STATUS_OFFSET && same(data.subarray(0, TASK_DISCRIMINATOR.length), TASK_DISCRIMINATOR) && data[TASK_STATUS_OFFSET] === TaskStatus.Open;

/** The keys of `now` that `before` lacks, and whether `before` has keys `now` lacks (both sorted). */
const added = (now: readonly string[], before: readonly string[]): string[] => { const had = new Set(before); return now.filter(key => !had.has(key)); };
const removed = (now: readonly string[], before: readonly string[]): boolean => { const has = new Set(now); return before.some(key => !has.has(key)); };

/** Which sweep read these filters are, or null when they are anything else. */
export function classifyScan(filters: readonly ScanFilter[]): Kind | null {
  const first = filters[0];
  if (first === undefined || !("memcmp" in first) || first.memcmp.offset !== 0) return null;
  if (filters.length === 1 && same(first.memcmp.bytes, TASK_JOB_SPEC_DISCRIMINATOR)) return "pins";
  if (filters.length !== 2 || !same(first.memcmp.bytes, TASK_DISCRIMINATOR)) return null;
  const second = filters[1]!;
  if (!("memcmp" in second) || second.memcmp.bytes.length !== 1) return null;
  return liveStatus(second.memcmp.bytes[0]);
}

interface Epoch {
  at: number;
  snapshot?: Record<Kind, ScanRow[]>;
  mode: "fresh" | "cached";
  reads: Map<Kind, Promise<ScanRow[]>>;
  /** Fresh epochs: the index's answers taken before the chain was read. Kept here until the Open and the pins read have both landed. */
  baseline?: { open: string[]; pins: string[] } | null;
  /** Fresh epochs: which of the Open and pins reads have landed, with the keys each returned. */
  landed?: Map<"open" | "pins", Set<string>>;
  /** Fresh epochs: its number among the fresh epochs, and how many index additions had been made when it began. */
  id?: number;
  addedSeq?: number;
}

export class SharedScan {
  readonly #reader: ScanReader;
  #compact = true;
  #snapshotFailures = 0;
  readonly #now: () => number;
  readonly #fullEvery: number;
  readonly #idleFullEvery: number;
  readonly #idleProbeGap: number;
  readonly #share: number;
  readonly #onCall: SharedScanOptions["onCall"];
  readonly #cache = new Map<Kind, ScanRow[]>();
  #openKeys: string[] | null = null;
  #pinKeys: string[] | null = null;
  /** The cached pins that belong to a task the cache lists as open, in progress or pending. */
  #livePinKeys: string[] = [];
  /** The index's own last answers (sorted), taken just before the last full read. null: the index did not answer then. */
  #indexOpen: string[] | null = null;
  #indexPins: string[] | null = null;
  /** Counts the fresh epochs, and the rows added from the index. A full read that lands out of order does not store its baseline. */
  #freshSeq = 0;
  #addedSeq = 0;
  readonly #landedId = new Map<Kind, number>();
  #fullAt = Number.NEGATIVE_INFINITY;
  #probedAt = Number.NEGATIVE_INFINITY;
  #openFilters: readonly ScanFilter[] | null = null;
  #pinFilters: readonly ScanFilter[] | null = null;
  #epoch: Epoch | null = null;
  #deciding: Promise<Epoch> | null = null;

  constructor(options: SharedScanOptions) {
    this.#reader = options.reader;
    this.#now = options.now ?? Date.now;
    this.#fullEvery = options.fullEveryMs ?? SCAN_FULL_EVERY_MS;
    this.#idleFullEvery = options.idleFullEveryMs ?? SCAN_IDLE_FULL_EVERY_MS;
    this.#idleProbeGap = options.idleProbeGapMs ?? SCAN_IDLE_PROBE_GAP_MS;
    this.#share = options.shareMs ?? SCAN_SHARE_MS;
    this.#onCall = options.onCall;
  }

  /** The source one agent's watcher reads through. Anything but a sweep read goes to `fallback`. */
  sourceFor(stand: ScanStand, fallback: ProgramAccountsSource, pickup?: HirePickup): ProgramAccountsSource {
    const direct = resolveProgramAccountsTransport(fallback);
    let waiting: Set<string> | undefined;
    let directSnapshot: Record<Kind, ScanRow[]> | undefined;
    // An empty sweep tells the watcher to forget every job. An interrupted sweep keeps the last snapshot
    // and uses the watcher's existing retry backoff. Claims and settlements use the direct source.
    return {
      getProgramAccounts: async ({ filters }: { filters: readonly ScanFilter[] }) => {
        const kind = classifyScan(filters);
        if (kind === null) return direct.getProgramAccounts({ filters: filters as never });
        checkDiscovery(stand);
        // A listing advanced on chain. An overlapping sweep or the index may still predate
        // the hire. Read this watcher's first sweep directly, then resume sharing.
        if (pickup) {
          this.#onCall?.({ kind: "rows", what: kind });
          const rows = await withClaimPriority(async () => {
            if (kind === "open") {
              // No cached answers. Where supported, get all four live sets
              // from one status scan and a batch at least as new as the scan.
              directSnapshot = undefined;
              if (this.#compact && this.#reader.snapshot) {
                try { directSnapshot = await this.#reader.snapshot(stand) ?? undefined; }
                catch (error) {
                  if (error instanceof DiscoveryPaused) throw error;
                  checkDiscovery(stand);
                }
              }
            }
            return directSnapshot?.[kind] ?? this.#reader.rows(filters);
          });
          checkDiscovery(stand);
          if (kind === "open" && pickup !== "recheck") {
            waiting = matchingHires(rows, pickup.listingHashes);
            for (const task of waiting) pickup.tasks?.add(task);
            // Change only the order of this sweep. Keep even an unpinned
            // candidate in the snapshot so the watcher remembers it.
            if (waiting.size) {
              const first = waiting;
              return [...rows].sort((a, b) => Number(first.has(b.address)) - Number(first.has(a.address)));
            }
          }
          if (kind === "pins") {
            if (pickup !== "recheck" && waiting?.size) {
              for (const { data } of rows) {
                waiting.delete(pinnedTask(data));
                if (!waiting.size) break;
              }
              if (waiting.size) pickup.missingPin();
            }
            waiting = undefined;
            directSnapshot = undefined;
            pickup = undefined;
          }
          return rows;
        }
        // The sweep begins with the Open read; the others follow the same decision.
        const epoch = kind === "open" ? await this.#begin(stand) : this.#epoch ?? (await this.#begin(stand));
        checkDiscovery(stand);
        const rows = await this.#read(epoch, kind, filters);
        checkDiscovery(stand);
        return rows;
      },
    } as never;
  }

  #begin(stand: ScanStand): Promise<Epoch> {
    if (this.#deciding !== null) return this.#deciding;
    const current = this.#epoch;
    // Agents whose sweeps overlap share one; a sweep that finished (all four reads asked) is never reused.
    if (current !== null && current.reads.size < 4 && this.#now() - current.at < this.#share) return Promise.resolve(current);
    this.#deciding = this.#decide(stand).then(epoch => { this.#epoch = epoch; return epoch; })
      .finally(() => { this.#deciding = null; });
    return this.#deciding;
  }

  async #decide(stand: ScanStand): Promise<Epoch> {
    const now = this.#now();
    const quick = stand.looking() || stand.urgent();
    const cached: Epoch = { at: now, mode: "cached", reads: new Map() };
    const fresh = async (probeOnFailure?: () => Promise<boolean>): Promise<Epoch> => {
      // The index is asked before the chain is read, so a task it lists after this is a change to its own answer.
      // The epoch is numbered before the wait: a full read of an earlier epoch that lands during it stores nothing.
      const id = ++this.#freshSeq;
      const baseline = await this.#takeIndexBaseline();
      const epoch: Epoch = { at: now, mode: "fresh", reads: new Map(), baseline, landed: new Map(), id, addedSeq: this.#addedSeq };
      if (!this.#compact || !this.#reader.snapshot) return epoch;
      try {
        const snapshot = await this.#reader.snapshot(stand);
        // Do not pay for an extra probe on every sweep of a large market.
        if (snapshot === null) this.#compact = false;
        else {
          this.#snapshotFailures = 0;
          epoch.snapshot = snapshot;
        }
      } catch (error) {
        if (error instanceof DiscoveryPaused) throw error;
        checkDiscovery(stand);
        if (++this.#snapshotFailures >= 2) this.#compact = false;
        // Only a sweep that could have used the cache can fall back to key probes.
        if (probeOnFailure && await probeOnFailure()) return cached;
      }
      return epoch;
    };
    // The person chooses jobs by hand and nobody looks: nothing is read.
    if (!quick && !stand.automatic()) return cached;
    if (this.#cache.size === 0 || this.#openKeys === null || this.#pinKeys === null || this.#openFilters === null || this.#pinFilters === null) return fresh();
    if (now - this.#fullAt >= (quick ? this.#fullEvery : this.#idleFullEvery)) return fresh();
    if (!quick && now - this.#probedAt < this.#idleProbeGap) return cached;
    this.#probedAt = now;
    // Both were seen in the full read that filled the cache.
    const open = this.#openFilters!;
    const pins = this.#pinFilters!;
    if (this.#reader.indexKeys !== undefined && this.#indexOpen !== null && this.#indexPins !== null) {
      const verdict = await this.#decideFromIndex(open, pins, stand);
      if (stand.held?.()) return cached;
      if (verdict === "same") return cached;
      if (verdict === "changed") return fresh();
      // The index did not answer: the chain's own key sets decide, as without an index.
    }
    const keysUnchanged = async () => {
      this.#onCall?.({ kind: "keys", what: "open" });
      const openKeys = await this.#reader.keys(open);
      checkDiscovery(stand);
      if (!sameKeys(openKeys, this.#openKeys)) return false;
      this.#onCall?.({ kind: "keys", what: "pins" });
      const pinKeys = await this.#reader.keys(pins);
      return sameKeys(pinKeys, pinKeys.liveOnly === true ? this.#livePinKeys : this.#pinKeys);
    };
    // At 5 + 2 units a fresh snapshot costs less than two key probes (10).
    if (this.#compact && this.#reader.snapshot) return fresh(keysUnchanged);
    return await keysUnchanged() ? cached : fresh();
  }

  /**
   * The index's answers now. They are not stored here: the epoch keeps them until its full read has landed (`#landed`), so
   * a full read that fails leaves no baseline, and the next sweep compares with the chain again and reads again.
   */
  async #takeIndexBaseline(): Promise<{ open: string[]; pins: string[] } | null> {
    this.#indexOpen = this.#indexPins = null;
    if (this.#reader.indexKeys === undefined) return null;
    const open = this.#openFilters ?? OPEN_FILTERS;
    const pins = this.#pinFilters ?? PIN_FILTERS;
    const [openAnswer, pinAnswer] = await Promise.all([this.#reader.indexKeys(open).catch(() => null), this.#reader.indexKeys(pins).catch(() => null)]);
    if (openAnswer === null || pinAnswer === null) return null;
    return { open: [...openAnswer].sort(), pins: [...pinAnswer].sort() };
  }

  /**
   * A read of a fresh epoch landed. When the Open and the pins read of the epoch both have, the baseline is stored, with
   * only the keys the full read returned: a key it did not return (its node is behind the index, or the index is stale)
   * counts as new at the next sweep and is fetched by key. A full read that is not the newest one, or that landed after
   * rows were added from the index, stores nothing: the next sweep compares with the chain and reads again.
   */
  #landed(epoch: Epoch, kind: "open" | "pins", rows: readonly ScanRow[]): void {
    epoch.landed!.set(kind, new Set(rows.map(row => row.address)));
    if (epoch.landed!.size < 2 || epoch.baseline === null || epoch.baseline === undefined) return;
    if (epoch.id !== this.#freshSeq) return;
    if (epoch.addedSeq !== this.#addedSeq) { this.#indexOpen = this.#indexPins = null; return; }
    const openKeys = epoch.landed!.get("open")!;
    const pinKeys = epoch.landed!.get("pins")!;
    const openLeft = epoch.baseline.open.filter(key => !openKeys.has(key));
    const pinLeft = epoch.baseline.pins.filter(key => !pinKeys.has(key));
    // Leftover keys are dropped only when the next sweep can fetch them by key; else the whole baseline is kept, so they
    // do not force a full read at every sweep.
    if (this.#reader.accounts !== undefined && openLeft.length + pinLeft.length <= 100) {
      this.#indexOpen = epoch.baseline.open.filter(key => openKeys.has(key));
      this.#indexPins = epoch.baseline.pins.filter(key => pinKeys.has(key));
    } else {
      this.#indexOpen = epoch.baseline.open;
      this.#indexPins = epoch.baseline.pins;
    }
  }

  /**
   * The index against its own previous answer. "same": nothing new, answer from the cache. "changed": a task left its
   * lists, or a key that is new cannot be read as what the index says: read everything. "unknown": the index did not answer.
   * A key that is new is fetched alone (one batch read) and added to the cached rows, so a new job is seen at this sweep.
   */
  async #decideFromIndex(open: readonly ScanFilter[], pins: readonly ScanFilter[], stand: ScanStand): Promise<"same" | "changed" | "unknown"> {
    this.#onCall?.({ kind: "keys", what: "index-open" });
    const openNow = await this.#reader.indexKeys!(open).catch(() => null);
    if (openNow === null || stand.held?.()) return "unknown";
    this.#onCall?.({ kind: "keys", what: "index-pins" });
    const pinsNow = await this.#reader.indexKeys!(pins).catch(() => null);
    if (pinsNow === null || stand.held?.()) return "unknown";
    const openSorted = [...openNow].sort();
    const pinsSorted = [...pinsNow].sort();
    const newOpen = added(openSorted, this.#indexOpen!);
    const newPins = added(pinsSorted, this.#indexPins!);
    if (removed(openSorted, this.#indexOpen!) || removed(pinsSorted, this.#indexPins!)) return "changed";
    if (newOpen.length === 0 && newPins.length === 0) return "same";
    const have = new Set(this.#cache.get("open")?.map(row => row.address));
    const havePins = new Set(this.#cache.get("pins")?.map(row => row.address));
    const wantOpen = newOpen.filter(key => !have.has(key));
    const wantPins = newPins.filter(key => !havePins.has(key));
    if (wantOpen.length + wantPins.length > 0) {
      if (this.#reader.accounts === undefined || wantOpen.length + wantPins.length > 100) return "changed";
      this.#onCall?.({ kind: "rows", what: "new-keys" });
      const keys = [...wantOpen, ...wantPins];
      const found = await this.#reader.accounts(keys).catch(() => null);
      if (found === null || found.length !== keys.length) return "changed";
      const openRows: ScanRow[] = [];
      const pinRows: ScanRow[] = [];
      // A key that is not an Open task now (taken since, or its node is behind) or not a pin is skipped, and stays in the
      // baseline below: it was looked at once and does not force a full read at every sweep.
      for (const [index, key] of keys.entries()) {
        const account = found[index];
        // A key the index lists that is not the account it says (gone, moved on, other kind): read everything.
        if (account === null || account === undefined) continue;
        if (index < wantOpen.length) {
          if (isOpenTask(account.data)) openRows.push({ address: key, data: account.data });
        } else if (same(account.data.subarray(0, TASK_JOB_SPEC_DISCRIMINATOR.length), TASK_JOB_SPEC_DISCRIMINATOR)) {
          pinRows.push({ address: key, data: account.data });
        }
      }
      this.#cache.set("open", [...(this.#cache.get("open") ?? []), ...openRows]);
      this.#cache.set("pins", [...(this.#cache.get("pins") ?? []), ...pinRows]);
      this.#openKeys = this.#cache.get("open")!.map(row => row.address).sort();
      this.#pinKeys = this.#cache.get("pins")!.map(row => row.address).sort();
      this.#livePinKeys = this.#livePins(this.#cache.get("pins")!);
      this.#addedSeq += 1;
    }
    this.#indexOpen = openSorted;
    this.#indexPins = pinsSorted;
    return "same";
  }

  /** Pins whose task is in the cache as open, in progress or pending. A pin that names no readable task counts as live. */
  #livePins(rows: readonly ScanRow[]): string[] {
    const live = new Set<string>();
    for (const kind of ["open", "inProgress", "pending"] as const) for (const row of this.#cache.get(kind) ?? []) live.add(row.address);
    return rows.filter(row => row.data.length < TASK_JOB_SPEC_TASK_OFFSET + 32 || live.has(pinnedTask(row.data))).map(row => row.address).sort();
  }

  #read(epoch: Epoch, kind: Kind, filters: readonly ScanFilter[]): Promise<ScanRow[]> {
    const known = epoch.reads.get(kind);
    if (known !== undefined) return known.then(rows => rows.slice());
    const read = (async (): Promise<ScanRow[]> => {
      if (epoch.mode === "cached") return this.#cache.get(kind) ?? [];
      this.#onCall?.({ kind: "rows", what: kind });
      const rows = epoch.snapshot?.[kind] ?? await this.#reader.rows(filters);
      // A read of an older epoch that lands after a newer epoch's read of the same kind is older data: it answers its own
      // caller and changes nothing kept.
      if (epoch.id !== undefined) {
        if (epoch.id < (this.#landedId.get(kind) ?? 0)) return rows;
        this.#landedId.set(kind, epoch.id);
      }
      this.#cache.set(kind, rows);
      if (kind === "open") { this.#openKeys = rows.map(row => row.address).sort(); this.#openFilters = filters; }
      if (kind === "pins") {
        this.#pinFilters = filters;
        this.#pinKeys = rows.map(row => row.address).sort();
        this.#livePinKeys = this.#livePins(rows);
        this.#fullAt = this.#now();
        this.#probedAt = this.#fullAt;
      }
      if (kind === "open" || kind === "pins") this.#landed(epoch, kind, rows);
      return rows;
    })();
    epoch.reads.set(kind, read);
    // A failed read is not kept: the next sweep asks again.
    read.catch(() => { if (epoch.reads.get(kind) === read) epoch.reads.delete(kind); });
    return read.then(rows => rows.slice());
  }
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const byte of bytes) n = n * 256n + BigInt(byte);
  let out = "";
  while (n > 0n) { out = BASE58_ALPHABET[Number(n % 58n)]! + out; n /= 58n; }
  for (const byte of bytes) { if (byte === 0) out = "1" + out; else break; }
  return out;
}

function sameKeys(left: readonly string[], right: readonly string[] | null): boolean {
  if (right === null || left.length !== right.length) return false;
  const sorted = [...left].sort();
  return sorted.every((key, index) => key === right[index]);
}

const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

type ScanBatch = (keys: readonly string[], minContextSlot?: number) =>
  Promise<Array<{ data: Uint8Array; owner?: string } | null>>;

class DiscoveryPaused extends Error {}

function checkDiscovery(stand: ScanStand) {
  if (stand.held?.()) throw new DiscoveryPaused("Discovery paused until the daily RPC reset.");
}

function liveStatus(status: number | undefined) {
  if (status === TaskStatus.Open) return "open";
  if (status === TaskStatus.InProgress) return "inProgress";
  if (status === TaskStatus.PendingValidation) return "pending";
  return null;
}

/** One status byte per task, then a confirmed batch no older than that scan.
 * Job specs have canonical addresses, so no search over historical pins is needed. */
async function liveTasks(rpc: Rpc<GetProgramAccountsApi>, readAccounts: ScanBatch, stand: ScanStand) {
  const program = AGENC_COORDINATION_PROGRAM_ADDRESS;
  checkDiscovery(stand);
  const response = await rpc.getProgramAccounts(program, {
    commitment: "confirmed", encoding: "base64", withContext: true,
    dataSlice: { offset: TASK_STATUS_OFFSET, length: 1 },
    filters: [{ memcmp: { offset: 0n, encoding: "base64", bytes: toBase64(Uint8Array.from(TASK_DISCRIMINATOR)) as Base64EncodedBytes } }],
  }).send();
  checkDiscovery(stand);
  // Providers that ignore withContext cannot give a minimum slot for the
  // second read. Keep using their original filtered scans instead.
  if (Array.isArray(response)) return null;
  const { context, value } = response;
  const slot = Number(context.slot);
  if (!Number.isSafeInteger(slot) || slot < 0) throw new Error("Missing task scan slot.");
  const live = value.filter(({ account }) => {
    const bytes = Buffer.from(account.data[0], "base64");
    if (bytes.length !== 1) throw new Error("Incomplete task status.");
    return liveStatus(bytes[0]) !== null;
  }).map(row => address(row.pubkey));
  if (live.length > 50) return null;
  const result: Record<Kind, ScanRow[]> = { open: [], inProgress: [], pending: [], pins: [] };
  if (!live.length) return result;
  const pins = await Promise.all(live.map(async task => (await findTaskJobSpecPda({ task }))[0]));
  checkDiscovery(stand);
  const rows = await readAccounts([...live, ...pins], slot);
  if (rows.length !== 2 * live.length) throw new Error("Incomplete task batch.");
  // The task may have moved on. Classify the batch's current bytes,
  // never the earlier slice. Ignore dust at a not-yet-pinned PDA.
  for (const [i, task] of live.entries()) {
    const row = rows[i];
    if (!row) continue;
    if (row.owner !== program || row.data.length <= TASK_STATUS_OFFSET || !same(row.data.subarray(0, TASK_DISCRIMINATOR.length), TASK_DISCRIMINATOR))
      throw new Error("Invalid task account.");
    const group = liveStatus(row.data[TASK_STATUS_OFFSET]);
    if (!group) continue;
    result[group].push({ address: task, data: row.data });
    const pin = rows[i + live.length];
    if (pin?.owner === program && same(pin.data.subarray(0, TASK_JOB_SPEC_DISCRIMINATOR.length), TASK_JOB_SPEC_DISCRIMINATOR) &&
        base58(pin.data.subarray(8, 40)) === task) result.pins.push({ address: pins[i]!, data: pin.data });
  }
  return result;
}

/**
 * The reader over the chain's program-account source. A kit RPC answers the key sets with
 * `dataSlice` length 0 (no account data travels); a plain transport (the practice chain) has no
 * slice, so its keys come from a full read.
 */
export function scanReaderFor(
  source: ProgramAccountsSource,
  program: string = AGENC_COORDINATION_PROGRAM_ADDRESS,
  /** The storefront's index of open tasks and pins. It answers the two key probes when it can; any other read, and any probe it cannot answer, goes to the chain. */
  probe?: { keys(kind: "open" | "pins"): Promise<string[] | null> },
  /** One batch read of accounts by key (at most 100 at a time is split here). Lets a sweep fetch only the keys that are new. */
  readAccounts?: ScanBatch,
): ScanReader {
  const transport = resolveProgramAccountsTransport(source);
  const rpc = source as unknown as {
    getAccountInfo?: unknown;
    getProgramAccounts?: (program: string, config: unknown) => { send(): Promise<Array<{ pubkey: string }>> };
  };
  const sliced = typeof rpc.getAccountInfo === "function" && typeof rpc.getProgramAccounts === "function";
  return {
    ...(sliced && readAccounts && program === AGENC_COORDINATION_PROGRAM_ADDRESS && {
      snapshot: (stand: ScanStand) => liveTasks(source as Rpc<GetProgramAccountsApi>, readAccounts, stand),
    }),
    ...(probe && {
      indexKeys: async (filters: readonly ScanFilter[]) => {
        const kind = classifyScan(filters);
        return kind === "open" || kind === "pins" ? probe.keys(kind) : null;
      },
    }),
    ...(readAccounts && {
      accounts: async (keys: readonly string[]) => (await readAccounts(keys)).map((account, index) => account === null ? null : { address: keys[index]!, data: account.data }),
    }),
    rows: async filters => (await transport.getProgramAccounts({ filters: filters as never })) as ScanRow[],
    keys: async filters => {
      const kind = probe ? classifyScan(filters) : null;
      if (probe && (kind === "open" || kind === "pins")) {
        const shared = await probe.keys(kind).catch(() => null);
        if (shared !== null) return kind === "pins" ? Object.assign([...shared], { liveOnly: true as const }) : shared;
      }
      if (!sliced) return (await transport.getProgramAccounts({ filters: filters as never })).map(row => String(row.address));
      const found = await rpc.getProgramAccounts!(program, {
        commitment: "confirmed",
        encoding: "base64",
        dataSlice: { offset: 0, length: 0 },
        filters: filters.map(filter => "dataSize" in filter
          ? { dataSize: BigInt(filter.dataSize) }
          : { memcmp: { bytes: toBase64(filter.memcmp.bytes), encoding: "base64", offset: BigInt(filter.memcmp.offset) } }),
      }).send();
      return found.map(item => String(item.pubkey));
    },
  };
}
