// One hour of an idle Earns agent with Market on screen, counted in the marketplace connection's units
// (getProgramAccounts 5, getAccountInfo 1, getMinimumBalanceForRentExemption 1), with and without the
// storefront's shared reads. The chain and the storefront are stand-ins; the scan, the shared reads,
// the price source and the rent wrapper are the real ones.
import { getAddressDecoder } from "@solana/kit";
import { TASK_DISCRIMINATOR, TASK_JOB_SPEC_DISCRIMINATOR, TaskStatus, findTaskJobSpecPda } from "@tetsuo-ai/marketplace-sdk";
import { expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import { SharedScan, scanReaderFor, type ScanFilter } from "../src/earn-scan.js";
import { pythPrice, PYTH_RECEIVER_PROGRAM } from "../src/pricing.js";
import { rentFormula, SharedReads, sharedPrice, withSharedRent } from "../src/shared-reads.js";

const address = (seed: number) => getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const task = (status: number): ScanFilter[] => [
  { memcmp: { offset: 0, bytes: Uint8Array.from(TASK_DISCRIMINATOR) } }, { memcmp: { offset: 8, bytes: Uint8Array.of(status) } },
];
const pins: ScanFilter[] = [{ memcmp: { offset: 0, bytes: Uint8Array.from(TASK_JOB_SPEC_DISCRIMINATOR) } }];
const HOUR = 3_600_000;

async function hour(shared: boolean, changesPerHour: number) {
  const clock = { now: 0 };
  let units = 0;
  const open = [address(1), address(2)];
  const pinKeys = async () => (await Promise.all(open.map(async t => (await findTaskJobSpecPda({ task: t }))[0]))).sort();
  const gpa = {
    getProgramAccounts: async ({ filters }: { filters: ScanFilter[] }) => {
      units += 5;
      const second = filters[1] && "memcmp" in filters[1] ? filters[1].memcmp.bytes[0] : undefined;
      if (filters.length === 1) return (await pinKeys()).map(a => ({ address: a, data: new Uint8Array([1]) }));
      return second === TaskStatus.Open ? open.map(a => ({ address: a, data: new Uint8Array([1]) })) : [];
    },
  };
  // The storefront stand-in: the open list, with an ETag that moves when the list does.
  let revision = 1;
  let requests = 0;
  const fetchImpl = (async (url: string, init: { headers?: Record<string, string> }) => {
    requests += 1;
    const etag = `W/"r${revision}"`;
    if (init.headers?.["if-none-match"] === etag) return new Response(null, { status: 304 });
    const body = String(url).includes("/api/price/")
      ? { solUsd: 150 }
      : String(url).includes("/api/chain/constants")
        ? { programId: (await import("../src/shared-reads.js")).PINNED_PROGRAM_ID, treasury: (await import("../src/shared-reads.js")).PINNED_TREASURY, rent: { "100": String(rentFormula(100)) } }
        : { total: open.length, tasks: open.map(taskPda => ({ taskPda })) };
    return new Response(JSON.stringify(body), { status: 200, headers: { etag } });
  }) as unknown as typeof fetch;
  const reads = new SharedReads({ fetch: fetchImpl, now: () => clock.now, random: () => 0.5, enabled: shared });
  const scan = new SharedScan({
    reader: scanReaderFor(gpa as never, undefined, { keys: kind => reads.enabled ? reads.probe().keys(kind) : Promise.resolve(null) }),
    now: () => clock.now,
  });
  const source = scan.sourceFor({ looking: () => true, automatic: () => true, urgent: () => false }, gpa as never) as unknown as typeof gpa;
  const chainPrice = pythPrice({ readRawAccount: async () => { units += 1; return { owner: PYTH_RECEIVER_PROGRAM, data: new Uint8Array(0), lamports: 1n } as never; } } as never, { now: () => clock.now });
  const price = sharedPrice(reads, chainPrice);
  const chain = withSharedRent({ getMinimumBalanceForRentExemption: async () => { units += 1; return rentFormula(100); } } as unknown as Chain, reads);
  const changeAt = new Set(Array.from({ length: changesPerHour }, (_, i) => Math.floor(((i + 1) * 3600) / (changesPerHour + 1) / 60) * 60));
  for (let t = 0; t < 3600; t += 60) {
    clock.now = t * 1000;
    if (changeAt.has(t)) { open.push(address(100 + t / 60)); revision += 1; }
    await source.getProgramAccounts({ filters: task(TaskStatus.Open) });
    await source.getProgramAccounts({ filters: task(TaskStatus.InProgress) });
    await source.getProgramAccounts({ filters: task(TaskStatus.PendingValidation) });
    await source.getProgramAccounts({ filters: pins });
    // three callers show the price in the same minute (an overview, a job list, an activity list)
    await Promise.all([price.solUsd({ display: true }), price.solUsd({ display: true }), price.solUsd({ display: true })]);
    await chain.getMinimumBalanceForRentExemption(100);
  }
  return { units, requests };
}

it("one idle hour: the shared reads cut the connection's units a great deal and never add a chain read", async () => {
  const before = await hour(false, 6);
  const after = await hour(true, 6);
  // eslint-disable-next-line no-console
  console.log(`idle hour, Earns on, Market on screen, 6 new jobs: before ${before.units} units, after ${after.units} units, storefront requests ${after.requests}`);
  expect(after.units).toBeLessThan(before.units / 2);
  expect(after.requests).toBeGreaterThan(0);
  expect(before.requests).toBe(0);
  // with no change at all the scan reads the chain only at its 15 minute full reads
  const quiet = await hour(true, 0);
  expect(quiet.units).toBeLessThanOrEqual(4 * 20 + 4);
});
