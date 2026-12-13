// What a worker that is looking can miss when the Earns scan's key probes come from the
// storefront index.
import { TASK_DISCRIMINATOR, TASK_JOB_SPEC_DISCRIMINATOR, TASK_STATUS_OFFSET, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { expect, it } from "vitest";
import { SharedScan, base58, classifyScan, scanReaderFor, type ScanFilter, type ScanRow, type ScanStand } from "../src/earn-scan.js";

const task = (status: number): ScanFilter[] => [
  { memcmp: { offset: 0, bytes: Uint8Array.from(TASK_DISCRIMINATOR) } },
  { memcmp: { offset: 8, bytes: Uint8Array.of(status) } },
];
const pins: ScanFilter[] = [{ memcmp: { offset: 0, bytes: Uint8Array.from(TASK_JOB_SPEC_DISCRIMINATOR) } }];
const looking: ScanStand = { looking: () => true, automatic: () => true, urgent: () => false };

/** A task address, and the pin account of that task: the pin's data holds the task address after its 8 byte discriminator. */
const taskBytes = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const pinData = (n: number): Uint8Array => { const data = new Uint8Array(40); data.set(TASK_JOB_SPEC_DISCRIMINATOR, 0); data.set(taskBytes(n), 8); return data; };
const openData = (): Uint8Array => { const data = new Uint8Array(TASK_STATUS_OFFSET + 8); data.set(TASK_DISCRIMINATOR, 0); data[TASK_STATUS_OFFSET] = TaskStatus.Open; return data; };

/** `chain`: open task numbers and the numbers of all tasks that have a pin (finished tasks keep theirs). */
function world(index: ((chain: { open: number[]; pinned: number[] }) => { open: string[]; pins: string[] }) | null) {
  const chain = { open: [1], inProgress: [] as number[], pending: [] as number[], pinned: [1] };
  let fullReads = 0;
  let probes = 0;
  const source = { getProgramAccounts: async ({ filters }: { filters: readonly ScanFilter[] }) => {
    const kind = classifyScan(filters)!;
    if (kind === "pins") { fullReads += 1; return chain.pinned.map(n => ({ address: `pin${n}`, data: pinData(n) })); }
    return chain[kind].map(n => ({ address: base58(taskBytes(n)), data: openData() }));
  } };
  let fetched = 0;
  const readAccounts = async (keys: readonly string[]) => {
    fetched += keys.length;
    return keys.map(key => {
      const n = [...chain.open, ...chain.inProgress, ...chain.pending].find(m => base58(taskBytes(m)) === key);
      if (n !== undefined && chain.open.includes(n)) return { data: openData() };
      const pin = chain.pinned.find(m => `pin${m}` === key);
      return pin === undefined ? null : { data: pinData(pin) };
    });
  };
  const t = { now: 1_000_000 };
  const live = () => new Set([...chain.open, ...chain.inProgress, ...chain.pending]);
  const probe = index ? { keys: async (kind: "open" | "pins") => {
    probes += 1;
    const shown = index({ open: [...chain.open], pinned: chain.pinned.filter(n => live().has(n)) });
    return [...shown[kind]];
  } } : undefined;
  const scan = new SharedScan({ now: () => t.now, reader: scanReaderFor(source as never, undefined, probe, readAccounts) });
  const read = scan.sourceFor(looking, source as never) as unknown as { getProgramAccounts(o: { filters: ScanFilter[] }): Promise<ScanRow[]> };
  const sweep = async () => {
    const open = await read.getProgramAccounts({ filters: task(TaskStatus.Open) });
    await read.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
    await read.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
    await read.getProgramAccounts({ filters: pins });
    return open.map(row => row.address);
  };
  return { chain, t, sweep, fullReads: () => fullReads, probes: () => probes, fetched: () => fetched };
}

const addr = (n: number) => base58(taskBytes(n));

it("chain probes: a new open job is seen at the next sweep", async () => {
  const w = world(null);
  await w.sweep();
  w.chain.open.push(2); w.chain.pinned.push(2);
  w.t.now += 60_000;
  expect(await w.sweep()).toContain(addr(2));
});

it("an index that lags: a looking worker misses a new open job for 15 sweeps, until the full read", async () => {
  const stale = { open: [addr(1)], pins: ["pin1"] };
  const w = world(() => stale);
  await w.sweep();
  w.chain.open.push(2); w.chain.pinned.push(2);   // on chain now; the index still shows the old sets
  let missed = 0;
  for (;;) {
    w.t.now += 60_000;
    if ((await w.sweep()).includes(addr(2))) break;
    missed += 1;
  }
  expect(missed).toBe(14);   // seen at the 15th sweep, by the 15 minute full read
});

it("an honest index: pins of finished tasks on the chain do not force a full read at every sweep", async () => {
  // The chain keeps the pin of a finished task (live data: 295 of 299 pins); the index lists the pins of live tasks only.
  const w = world(({ open, pinned }) => ({ open: open.map(addr), pins: pinned.map(n => `pin${n}`) }));
  w.chain.pinned.push(7, 8, 9);   // finished tasks
  for (let i = 0; i < 10; i += 1) { await w.sweep(); w.t.now += 60_000; }
  expect(w.fullReads()).toBe(1);   // the first sweep only; the other nine cost the two probes
});

it("an honest index still sees a new job at the next sweep, and a task that finished", async () => {
  const w = world(({ open, pinned }) => ({ open: open.map(addr), pins: pinned.map(n => `pin${n}`) }));
  w.chain.pinned.push(7);
  await w.sweep();
  w.chain.open.push(2); w.chain.pinned.push(2);
  w.t.now += 60_000;
  expect(await w.sweep()).toContain(addr(2));
  expect(w.fullReads()).toBe(1);   // the new task and its pin came by key (0.1.30), not by a full group
  expect(w.fetched()).toBe(2);
  w.chain.open.splice(w.chain.open.indexOf(1), 1);   // task 1 finishes: its pin stays on chain
  w.t.now += 60_000;
  expect(await w.sweep()).not.toContain(addr(1));
  expect(w.fullReads()).toBe(2);
  w.t.now += 60_000;
  await w.sweep();
  expect(w.fullReads()).toBe(2);   // consistent again
});

// Cut 1 of the 0.1.30 rpc cuts: the cause of the full group every sweep, and the fix.
// The index lists open tasks that have a pin (`hasJobSpec=true`, shared-reads.ts taskKeys); the chain lists all of them.
const indexOf = ({ pinned }: { open: number[]; pinned: number[] }) => ({ open: pinned.map(addr), pins: pinned.map(n => `pin${n}`) });

it("an open task the index never lists (no job spec yet) no longer makes every sweep a full group", async () => {
  // Cause, measured on 0.1.29 (this test returned 10 full reads for 10 sweeps there): the open key set of the index
  // never equals the chain's, so the sweep decided "changed" every time.
  const w = world(indexOf);
  w.chain.open.push(2);   // open on chain, no pin: hidden from the index for good
  for (let i = 0; i < 10; i += 1) { await w.sweep(); w.t.now += 60_000; }
  expect(w.fullReads()).toBe(1);
  expect(w.fetched()).toBe(0);
});

it("a job the index lists later is read at the sweep after it appears, by its key alone", async () => {
  const w = world(indexOf);
  w.chain.open.push(2);
  await w.sweep();
  w.t.now += 60_000;
  await w.sweep();
  w.chain.open.push(3); w.chain.pinned.push(3);
  w.t.now += 60_000;
  expect(await w.sweep()).toEqual(expect.arrayContaining([addr(1), addr(2), addr(3)]));
  expect(w.fullReads()).toBe(1);   // no full group: the two new keys (task and pin) came as one batch read
  expect(w.fetched()).toBe(2);
  w.t.now += 60_000;
  await w.sweep();
  expect(w.fetched()).toBe(2);   // and the next sweep costs nothing
});

it("a task that leaves the index's list, or a key that is not the account the index says, reads everything", async () => {
  const w = world(indexOf);
  await w.sweep();
  w.chain.open.splice(0, 1);   // task 1 is taken: it leaves the open list (its pin stays on the chain)
  w.t.now += 60_000;
  expect(await w.sweep()).toEqual([]);
  expect(w.fullReads()).toBe(2);
});

it("a key the index lists that is not an open task on the chain is looked at once and does not force a full read at every sweep", async () => {
  const extra = { on: false };
  const w = world(({ pinned }) => ({ open: [...pinned.map(addr), ...(extra.on ? [addr(9)] : [])], pins: pinned.map(n => `pin${n}`) }));
  await w.sweep();
  extra.on = true;   // task 9 is listed by the index, but the chain has no such open task
  for (let i = 0; i < 5; i += 1) { w.t.now += 60_000; expect(await w.sweep()).toEqual([addr(1)]); }
  expect(w.fullReads()).toBe(1);
  expect(w.fetched()).toBe(1);
});

it("a full read every 15 minutes still refreshes the rows, whatever the index says", async () => {
  const w = world(indexOf);
  for (let i = 0; i < 16; i += 1) { await w.sweep(); w.t.now += 60_000; }
  expect(w.fullReads()).toBe(2);
});
