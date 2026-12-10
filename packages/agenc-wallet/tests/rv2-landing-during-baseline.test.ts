// rv2 B: a full read that lands while the next full read is still asking the index for its baseline.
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
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

it("rv2: a full read landing while the next one waits for the index does not leave a baseline that hides a pin", async () => {
  const chain = { open: [1, 2], pinned: [1, 2] };
  const pinHolds: Array<() => void> = [];
  let holdPins = false;
  let probeHold: (() => void) | null = null;
  let holdProbe = false;
  const source = { getProgramAccounts: async ({ filters }: { filters: readonly ScanFilter[] }) => {
    const kind = classifyScan(filters)!;
    if (kind === "pins") {
      const rows = chain.pinned.map(n => ({ address: `pin${n}`, data: pinData(n) }));
      if (holdPins) await new Promise<void>(resolve => { pinHolds.push(resolve); });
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
  const probe = { keys: async (kind: "open" | "pins") => {
    const answer = kind === "open" ? chain.open.map(addr) : chain.pinned.map(n => `pin${n}`);
    if (holdProbe && kind === "open") await new Promise<void>(resolve => { probeHold = resolve; });
    return answer;
  } };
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
  // The timed full read of agent A: its pins read is slow.
  t.now += 16 * 60_000; holdPins = true;
  const a = sweep();
  await tick();
  // Agent B sweeps 6 s later. The full read is still due, so B begins one too and asks the index, which is slow.
  t.now += 6_000; holdProbe = true;
  const b = sweep();
  await tick();
  // A's pins read lands while B waits for the index.
  pinHolds.shift()!();
  await a;
  holdProbe = false; probeHold!();
  await tick();   // B reads; its pins read is slow as well
  expect(pinHolds.length).toBe(1);
  // Job 3 is new. A's next sweep finds it through the index and adds it.
  t.now += 60_000; chain.open = [1, 2, 3]; chain.pinned = [1, 2, 3]; holdPins = false;
  expect(await sweep()).toContain("pin3");
  // B's slow pins read lands with the rows from before job 3.
  pinHolds.shift()!();
  await b;
  for (let minute = 1; minute <= 3; minute += 1) { t.now += 60_000; expect(await sweep()).toContain("pin3"); }
});
