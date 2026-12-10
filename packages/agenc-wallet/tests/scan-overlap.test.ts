// Overlapping full reads of the Earns scan.
import { TASK_DISCRIMINATOR, TASK_JOB_SPEC_DISCRIMINATOR, TASK_STATUS_OFFSET, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { expect, it } from "vitest";
import { SharedScan, base58, classifyScan, scanReaderFor, type ScanFilter, type ScanRow, type ScanStand } from "../src/earn-scan.js";

const task = (status: number): ScanFilter[] => [
  { memcmp: { offset: 0, bytes: Uint8Array.from(TASK_DISCRIMINATOR) } },
  { memcmp: { offset: 8, bytes: Uint8Array.of(status) } },
];
const pins: ScanFilter[] = [{ memcmp: { offset: 0, bytes: Uint8Array.from(TASK_JOB_SPEC_DISCRIMINATOR) } }];
const looking: ScanStand = { looking: () => true, automatic: () => true, urgent: () => false };
const taskBytes = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const addr = (n: number) => base58(taskBytes(n));
const pinData = (n: number): Uint8Array => { const data = new Uint8Array(40); data.set(TASK_JOB_SPEC_DISCRIMINATOR, 0); data.set(taskBytes(n), 8); return data; };
const openData = (): Uint8Array => { const data = new Uint8Array(TASK_STATUS_OFFSET + 8); data.set(TASK_DISCRIMINATOR, 0); data[TASK_STATUS_OFFSET] = TaskStatus.Open; return data; };


// j130-rpcfix: a full read that is slow must not put older rows over a newer one, nor store a baseline that hides a job.
it("a slow full read that lands after a newer full read of a later sweep does not drop the job the newer one found", async () => {
  const chain = { open: [1, 2], pinned: [1, 2] };
  let hold: (() => void) | null = null;
  let holdNext = false;
  const source = { getProgramAccounts: async ({ filters }: { filters: readonly ScanFilter[] }) => {
    const kind = classifyScan(filters)!;
    if (kind === "pins") {
      const rows = chain.pinned.map(n => ({ address: `pin${n}`, data: pinData(n) }));   // the answer of the moment the read began
      if (holdNext) { holdNext = false; await new Promise<void>(resolve => { hold = resolve; }); }
      return rows;
    }
    return kind === "open" ? chain.open.map(n => ({ address: addr(n), data: openData() })) : [];
  } };
  const readAccounts = async (keys: readonly string[]) => keys.map(key => {
    if (chain.open.some(m => addr(m) === key)) return { data: openData() };
    const pin = chain.pinned.find(m => `pin${m}` === key);
    return pin === undefined ? null : { data: pinData(pin) };
  });
  const t = { now: 1_000_000 };
  const probe = { keys: async (kind: "open" | "pins") => kind === "open" ? chain.open.map(addr) : chain.pinned.map(n => `pin${n}`) };
  const scan = new SharedScan({ now: () => t.now, reader: scanReaderFor(source as never, undefined, probe, readAccounts) });
  const read = scan.sourceFor(looking, source as never) as unknown as { getProgramAccounts(o: { filters: ScanFilter[] }): Promise<ScanRow[]> };
  const sweep = async () => {
    const open = await read.getProgramAccounts({ filters: task(TaskStatus.Open) });
    await read.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
    await read.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
    const pinRows = await read.getProgramAccounts({ filters: pins });
    return [...open.map(row => row.address), ...pinRows.map(row => row.address)];
  };
  await sweep();
  // Job 2 is taken: the index shows a change and a full read begins, its pins read is slow.
  chain.open = [1]; t.now += 60_000; holdNext = true;
  const slow = sweep();
  await new Promise(resolve => setTimeout(resolve, 20));
  // Six seconds later job 3 is new. The next sweep reads in full too, and lands first.
  t.now += 6_000; chain.open = [1, 3]; chain.pinned = [1, 2, 3];
  expect(await sweep()).toContain(addr(3));
  hold!();
  await slow;
  // The slow read had no job 3. The sweeps after it still show it.
  for (let minute = 1; minute <= 3; minute += 1) { t.now += 60_000; expect(await sweep()).toContain("pin3"); }
});
