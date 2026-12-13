// j130-rv proof 2: a key the index lists at the baseline that the full read does not return yet is never fetched.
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

it("rv: the index lists a new job a moment before the wallet's RPC node has it: the job is seen at the next sweep", async () => {
  // What the wallet's RPC node answers (it is a few slots behind the index's node at the first read).
  const node = { open: [1], inProgress: [] as number[], pending: [] as number[], pinned: [1] };
  const index = { open: [1, 2], pinned: [1, 2] };
  const source = { getProgramAccounts: async ({ filters }: { filters: readonly ScanFilter[] }) => {
    const kind = classifyScan(filters)!;
    if (kind === "pins") return node.pinned.map(n => ({ address: `pin${n}`, data: pinData(n) }));
    return node[kind].map(n => ({ address: addr(n), data: openData() }));
  } };
  const readAccounts = async (keys: readonly string[]) => keys.map(key => {
    if (node.open.some(m => addr(m) === key)) return { data: openData() };
    const pin = node.pinned.find(m => `pin${m}` === key);
    return pin === undefined ? null : { data: pinData(pin) };
  });
  const t = { now: 1_000_000 };
  const probe = { keys: async (kind: "open" | "pins") => kind === "open" ? index.open.map(addr) : index.pinned.map(n => `pin${n}`) };
  const scan = new SharedScan({ now: () => t.now, reader: scanReaderFor(source as never, undefined, probe, readAccounts) });
  const read = scan.sourceFor(looking, source as never) as unknown as { getProgramAccounts(o: { filters: ScanFilter[] }): Promise<ScanRow[]> };
  const sweep = async () => {
    const open = await read.getProgramAccounts({ filters: task(TaskStatus.Open) });
    await read.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
    await read.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
    await read.getProgramAccounts({ filters: pins });
    return open.map(row => row.address);
  };
  await sweep();
  // One second later the node has job 2 as well.
  node.open = [1, 2]; node.pinned = [1, 2];
  let seenAt = 0;
  for (let minute = 1; minute <= 40 && seenAt === 0; minute += 1) {
    t.now += 60_000;
    if ((await sweep()).includes(addr(2))) seenAt = minute;
  }
  expect(seenAt).toBe(1);
});
