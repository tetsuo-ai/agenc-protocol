// j130-rv proof: a full read that fails after the index baseline was taken hides a new open job.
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

function world(useAccounts: boolean) {
  const chain = { open: [1, 2], inProgress: [] as number[], pending: [] as number[], pinned: [1, 2] };
  const fail = { open: false, pins: false };
  let fullReads = 0;
  const source = { getProgramAccounts: async ({ filters }: { filters: readonly ScanFilter[] }) => {
    const kind = classifyScan(filters)!;
    if ((kind === "open" && fail.open) || (kind === "pins" && fail.pins)) throw new Error("429 Too Many Requests");
    if (kind === "pins") { fullReads += 1; return chain.pinned.map(n => ({ address: `pin${n}`, data: pinData(n) })); }
    return chain[kind].map(n => ({ address: addr(n), data: openData() }));
  } };
  const readAccounts = async (keys: readonly string[]) => keys.map(key => {
    const n = chain.open.find(m => addr(m) === key);
    if (n !== undefined) return { data: openData() };
    const pin = chain.pinned.find(m => `pin${m}` === key);
    return pin === undefined ? null : { data: pinData(pin) };
  });
  const t = { now: 1_000_000 };
  const live = () => new Set([...chain.open, ...chain.inProgress, ...chain.pending]);
  const probe = { keys: async (kind: "open" | "pins") => kind === "open" ? chain.open.map(addr) : chain.pinned.filter(n => live().has(n)).map(n => `pin${n}`) };
  const scan = new SharedScan({ now: () => t.now, reader: scanReaderFor(source as never, undefined, probe, useAccounts ? readAccounts : undefined) });
  const read = scan.sourceFor(looking, source as never) as unknown as { getProgramAccounts(o: { filters: ScanFilter[] }): Promise<ScanRow[]> };
  const sweep = async () => {
    const open = await read.getProgramAccounts({ filters: task(TaskStatus.Open) });
    await read.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
    await read.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
    const pinRows = await read.getProgramAccounts({ filters: pins });
    return { open: open.map(row => row.address), pins: pinRows.map(row => row.address) };
  };
  return { chain, fail, t, sweep, fullReads: () => fullReads };
}

for (const which of ["open", "pins"] as const) {
  it(`rv: the ${which} read of a full read fails once, after a job left and a new one came: the new job is seen at the next sweep`, async () => {
    const w = world(true);
    await w.sweep();
    // Within five minutes: job 2 is taken by another worker and job 3 is posted. The index (truthful) shows both changes.
    w.chain.open = [1, 3]; w.chain.inProgress = [2]; w.chain.pinned = [1, 2, 3];
    w.t.now += 60_000;
    w.fail[which] = true;
    await w.sweep().catch(() => undefined);
    w.fail[which] = false;
    const seenAfter: number[] = [];
    // Sweeps every 60 s for 13 minutes (under the 15 min full read).
    for (let minute = 2; minute <= 14; minute += 1) {
      w.t.now += 60_000;
      const got = await w.sweep();
      if (got.open.includes(addr(3)) && got.pins.includes("pin3")) { seenAfter.push(minute); break; }
    }
    expect(seenAfter).toEqual([2]);
  });
}
