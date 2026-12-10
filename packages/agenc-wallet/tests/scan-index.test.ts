// What a worker that is looking can miss when the Earns scan's key probes come from the
// storefront index.
import { TASK_DISCRIMINATOR, TASK_JOB_SPEC_DISCRIMINATOR, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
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
const pinData = (n: number): Uint8Array => { const data = new Uint8Array(40); data.set(taskBytes(n), 8); return data; };

/** `chain`: open task numbers and the numbers of all tasks that have a pin (finished tasks keep theirs). */
function world(index: ((chain: { open: number[]; pinned: number[] }) => { open: string[]; pins: string[] }) | null) {
  const chain = { open: [1], inProgress: [] as number[], pending: [] as number[], pinned: [1] };
  let fullReads = 0;
  let probes = 0;
  const source = { getProgramAccounts: async ({ filters }: { filters: readonly ScanFilter[] }) => {
    const kind = classifyScan(filters)!;
    if (kind === "pins") { fullReads += 1; return chain.pinned.map(n => ({ address: `pin${n}`, data: pinData(n) })); }
    return chain[kind].map(n => ({ address: base58(taskBytes(n)), data: new Uint8Array([1]) }));
  } };
  const t = { now: 1_000_000 };
  const live = () => new Set([...chain.open, ...chain.inProgress, ...chain.pending]);
  const probe = index ? { keys: async (kind: "open" | "pins") => {
    probes += 1;
    const shown = index({ open: [...chain.open], pinned: chain.pinned.filter(n => live().has(n)) });
    return [...shown[kind]];
  } } : undefined;
  const scan = new SharedScan({ now: () => t.now, reader: scanReaderFor(source as never, undefined, probe) });
  const read = scan.sourceFor(looking, source as never) as unknown as { getProgramAccounts(o: { filters: ScanFilter[] }): Promise<ScanRow[]> };
  const sweep = async () => {
    const open = await read.getProgramAccounts({ filters: task(TaskStatus.Open) });
    await read.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
    await read.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
    await read.getProgramAccounts({ filters: pins });
    return open.map(row => row.address);
  };
  return { chain, t, sweep, fullReads: () => fullReads, probes: () => probes };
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
  expect(w.fullReads()).toBe(2);
  w.chain.open.splice(w.chain.open.indexOf(1), 1);   // task 1 finishes: its pin stays on chain
  w.t.now += 60_000;
  expect(await w.sweep()).not.toContain(addr(1));
  expect(w.fullReads()).toBe(3);
  w.t.now += 60_000;
  await w.sweep();
  expect(w.fullReads()).toBe(3);   // consistent again
});
