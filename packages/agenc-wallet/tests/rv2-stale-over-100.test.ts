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
// rv2 A: more keys than one by-key batch that the index lists and the chain does not return.
it("rv2: 101 index keys that are not open tasks on the chain do not force a full read at every sweep", async () => {
  const extra = { on: false };
  const stale = Array.from({ length: 101 }, (_, i) => addr(100 + i));
  const w = world(({ pinned }) => ({ open: [...pinned.map(addr), ...(extra.on ? stale : [])], pins: pinned.map(n => `pin${n}`) }));
  await w.sweep();
  extra.on = true;
  for (let i = 0; i < 5; i += 1) { w.t.now += 60_000; await w.sweep(); }
  // One full read at the start, at most one more when the keys first show.
  expect(w.fullReads()).toBeLessThanOrEqual(2);
});
