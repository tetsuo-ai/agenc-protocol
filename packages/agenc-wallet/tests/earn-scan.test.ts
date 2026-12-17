import { TASK_DISCRIMINATOR, TASK_JOB_SPEC_DISCRIMINATOR, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { describe, expect, it } from "vitest";
import { SharedScan, classifyScan, type ScanFilter, type ScanReader, type ScanRow, type ScanStand } from "../src/earn-scan.js";

const task = (status: number): ScanFilter[] => [
  { memcmp: { offset: 0, bytes: Uint8Array.from(TASK_DISCRIMINATOR) } },
  { memcmp: { offset: 8, bytes: Uint8Array.of(status) } },
];
const pins: ScanFilter[] = [{ memcmp: { offset: 0, bytes: Uint8Array.from(TASK_JOB_SPEC_DISCRIMINATOR) } }];
const row = (address: string): ScanRow => ({ address, data: new Uint8Array([1]) });

/** A chain with Open tasks and pins that a test changes; counts every read and the units they cost. */
function fakeChain() {
  const state = { open: ["a", "b"], inProgress: [] as string[], pending: [] as string[], pins: ["a"] };
  const calls: string[] = [];
  const reader: ScanReader = {
    async rows(filters) {
      const kind = classifyScan(filters)!;
      calls.push(`rows:${kind}`);
      return state[kind === "pins" ? "pins" : kind].map(row);
    },
    async keys(filters) {
      const kind = classifyScan(filters)!;
      calls.push(`keys:${kind}`);
      return [...state[kind === "pins" ? "pins" : kind]];
    },
  };
  const units = () => calls.reduce((sum, call) => sum + 5, 0);
  return { state, calls, reader, units };
}

/** One sweep as the watcher makes it. */
async function sweep(source: { getProgramAccounts(o: { filters: ScanFilter[] }): Promise<ScanRow[]> }) {
  const open = await source.getProgramAccounts({ filters: task(TaskStatus.Open) });
  const progress = await source.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
  const pending = await source.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
  const pinned = await source.getProgramAccounts({ filters: pins });
  return { open: open.map(r => r.address), progress, pending, pinned: pinned.map(r => r.address) };
}

const stand = (over: Partial<Record<keyof ScanStand, boolean>> = {}): ScanStand => ({
  looking: () => over.looking ?? true, automatic: () => over.automatic ?? true, urgent: () => over.urgent ?? false,
});
const MIN = 60_000;

function setup(over: Partial<Record<keyof ScanStand, boolean>> = {}) {
  const chain = fakeChain();
  const clock = { now: 1_000_000 };
  const scan = new SharedScan({ reader: chain.reader, now: () => clock.now });
  const fallback = { getProgramAccounts: async () => { chain.calls.push("fallback"); return []; } } as never;
  const source = (s = stand(over), pickup = false) => scan.sourceFor(s, fallback, pickup) as unknown as Parameters<typeof sweep>[0];
  return { chain, clock, source };
}

describe("classifying sweep reads", () => {
  it("knows the four reads and nothing else", () => {
    expect(classifyScan(task(TaskStatus.Open))).toBe("open");
    expect(classifyScan(task(TaskStatus.InProgress))).toBe("inProgress");
    expect(classifyScan(task(TaskStatus.PendingValidation))).toBe("pending");
    expect(classifyScan(pins)).toBe("pins");
    expect(classifyScan([...task(TaskStatus.Open), { dataSize: 10 }])).toBeNull();
    expect(classifyScan(task(TaskStatus.Completed))).toBeNull();
    expect(classifyScan([{ dataSize: 10 }])).toBeNull();
  });
});

describe("the shared scan", () => {
  it("suspends discovery during a daily hold, including cached candidates, while other reads still work", async () => {
    const { chain, clock, source } = setup();
    let held = true;
    const worker = { ...stand({ urgent: true }), held: () => held };
    const s = source(worker);
    await expect(sweep(s)).rejects.toThrow("Discovery paused");
    expect(chain.calls).toEqual([]);
    held = false;
    expect((await sweep(s)).open).toEqual(["a", "b"]);
    chain.calls.length = 0;
    held = true;
    clock.now += MIN;
    await expect(sweep(s)).rejects.toThrow("Discovery paused");
    clock.now += 60 * MIN;
    await expect(sweep(s)).rejects.toThrow("Discovery paused");
    expect(chain.calls).toEqual([]);
    await s.getProgramAccounts({ filters: [{ dataSize: 10 }] });
    expect(chain.calls).toEqual(["fallback"]);
    held = false;
    chain.state.open.push("c");
    expect((await sweep(s)).open).toEqual(["a", "b", "c"]);
  });

  it("does not publish an empty snapshot when the hold begins during a sweep", async () => {
    const { chain, source } = setup();
    const s = source({ ...stand(), held: () => chain.calls.includes("rows:pins") });
    await expect(sweep(s)).rejects.toThrow("Discovery paused");
    expect(chain.calls.at(-1)).toBe("rows:pins");
  });

  it("reads everything the first time, then asks only two key sets while nothing changed", async () => {
    const { chain, clock, source } = setup();
    const s = source();
    const first = await sweep(s);
    expect(first.open).toEqual(["a", "b"]);
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
    chain.calls.length = 0;
    clock.now += MIN;
    const second = await sweep(s);
    expect(second).toEqual(first);
    expect(chain.calls).toEqual(["keys:open", "keys:pins"]);
  });

  it("a new open task or a new pin brings the full read at once", async () => {
    const { chain, clock, source } = setup();
    const s = source();
    await sweep(s);
    chain.calls.length = 0;
    chain.state.open.push("c");
    clock.now += MIN;
    expect((await sweep(s)).open).toEqual(["a", "b", "c"]);
    expect(chain.calls).toEqual(["keys:open", "rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
    chain.calls.length = 0;
    chain.state.pins.push("b");
    clock.now += MIN;
    expect((await sweep(s)).pinned).toEqual(["a", "b"]);
    expect(chain.calls).toEqual(["keys:open", "keys:pins", "rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
  });

  it("reads in full at least every fifteen minutes while somebody looks", async () => {
    const { chain, clock, source } = setup();
    const s = source();
    await sweep(s);
    chain.calls.length = 0;
    for (let minute = 5; minute < 15; minute += 5) { clock.now += 5 * MIN; await sweep(s); }
    expect(chain.calls.every(call => call.startsWith("keys:"))).toBe(true);
    chain.calls.length = 0;
    clock.now += 5 * MIN;
    await sweep(s);
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
  });

  it("with nobody looking, an automatic agent is probed every ten minutes and read in full every thirty", async () => {
    const { chain, clock, source } = setup({ looking: false });
    const s = source();
    await sweep(s);
    chain.calls.length = 0;
    for (let minute = 1; minute <= 9; minute++) { clock.now += MIN; await sweep(s); }
    expect(chain.calls).toEqual([]);
    clock.now += MIN;
    await sweep(s);
    expect(chain.calls).toEqual(["keys:open", "keys:pins"]);
    chain.calls.length = 0;
    clock.now += 10 * MIN; await sweep(s);
    chain.calls.length = 0;
    clock.now += 10 * MIN;
    await sweep(s);
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
  });

  it("an urgent agent keeps the pace it had while nobody looks", async () => {
    const { chain, clock, source } = setup({ looking: false, urgent: true });
    const s = source();
    await sweep(s);
    chain.calls.length = 0;
    clock.now += MIN;
    await sweep(s);
    expect(chain.calls).toEqual(["keys:open", "keys:pins"]);
  });

  it("an agent that lets the person choose makes no calls while nobody looks, and reads when they do", async () => {
    const { chain, clock, source } = setup({ looking: false, automatic: false });
    const hidden = source();
    const nothing = await sweep(hidden);
    expect(nothing.open).toEqual([]);
    expect(chain.calls).toEqual([]);
    clock.now += 60 * MIN;
    await sweep(hidden);
    expect(chain.calls).toEqual([]);
    clock.now += MIN;
    const shown = source(stand({ looking: true, automatic: false }));
    expect((await sweep(shown)).open).toEqual(["a", "b"]);
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
  });

  it("agents asking together share one sweep", async () => {
    const { chain, source } = setup();
    const [one, two] = [source(), source()];
    const [a, b] = await Promise.all([sweep(one), sweep(two)]);
    expect(a).toEqual(b);
    expect(chain.calls.filter(call => call === "rows:open")).toHaveLength(1);
  });

  it("reads a hire past an overlapping sweep once, then shares again", async () => {
    const { chain, source } = setup();
    const other = source();
    await other.getProgramAccounts({ filters: task(TaskStatus.Open) });
    chain.state.open.push("new");
    chain.state.pins.push("new");
    const seller = source(stand({ urgent: true }), true);
    chain.calls.length = 0;
    expect(await sweep(seller)).toMatchObject({ open: ["a", "b", "new"], pinned: ["a", "new"] });
    expect(chain.calls).toEqual(["rows:open", "rows:inProgress", "rows:pending", "rows:pins"]);
    // The overlap still owns its original Open snapshot.
    expect((await sweep(other)).open).toEqual(["a", "b"]);
    await sweep(other);
    chain.calls.length = 0;
    expect((await sweep(seller)).open).toEqual(["a", "b", "new"]);
    expect(chain.calls).toEqual(["keys:open", "keys:pins"]);
  });

  it("a failed read is asked again, not kept", async () => {
    const { chain, source } = setup();
    let fail = true;
    const real = chain.reader.rows;
    chain.reader.rows = async filters => { if (fail && classifyScan(filters) === "open") { fail = false; throw new Error("429"); } return real(filters); };
    const s = source();
    await expect(sweep(s)).rejects.toThrow("429");
    expect((await sweep(s)).open).toEqual(["a", "b"]);
  });

  it("other reads go straight through", async () => {
    const { chain, source } = setup();
    await source().getProgramAccounts({ filters: [{ dataSize: 5 }] });
    expect(chain.calls).toEqual(["fallback"]);
  });

  it("returns copies, so a caller cannot change the cache", async () => {
    const { clock, source } = setup();
    const s = source();
    const first = await s.getProgramAccounts({ filters: task(TaskStatus.Open) });
    first.length = 0;
    await s.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
    await s.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
    await s.getProgramAccounts({ filters: pins });
    clock.now += MIN;
    expect((await s.getProgramAccounts({ filters: task(TaskStatus.Open) })).map(r => r.address)).toEqual(["a", "b"]);
  });
});
