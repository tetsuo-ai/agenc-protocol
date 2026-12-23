// Who took a posted job is found with a scan, the dearest call there is. Many jobs share one.
import { address, getAddressDecoder, getAddressEncoder, type Address } from "@solana/kit";
import { findClaimPda, getTaskClaimEncoder } from "@tetsuo-ai/marketplace-sdk";
import { expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import { requestWorkers } from "../src/market.js";

const key = (n: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const claim = (task: Address, worker: Address) => Uint8Array.from(getTaskClaimEncoder().encode({ task, worker, claimedAt: 1, expiresAt: 2, completedAt: 0, proofHash: new Uint8Array(32),
  resultData: new Uint8Array(64), isCompleted: false, isValidated: false, rewardPaid: 0, bump: 1 }));

/** A connection with these claims. `wide`: whether it answers a scan of all of them. */
async function network(held: [Address, Address][], { wide = true, sliced = true, forged = [] as { pubkey: Address; data: Uint8Array }[] } = {}) {
  const rows = [...forged, ...await Promise.all(held.map(async ([task, worker]) => ({ pubkey: (await findClaimPda({ task, bidder: worker }))[0], data: claim(task, worker) })))];
  const scans: string[] = [];
  const gpa = { ...(sliced && { getAccountInfo() {} }), getProgramAccounts: (_program: Address, { filters, dataSlice }: { filters: { memcmp: { bytes: string; offset: bigint } }[]; dataSlice?: { offset: number; length: number } }) => ({ send: async () => {
    scans.push(filters.length === 1 ? "all" : "one");
    if (filters.length === 1 && !wide) throw new Error("This scan is too large.");
    const fits = rows.filter(({ data }) => filters.every(({ memcmp }) => { const bytes = Buffer.from(memcmp.bytes, "base64"), at = Number(memcmp.offset); return bytes.equals(Buffer.from(data.subarray(at, at + bytes.length))); }));
    return fits.map(({ pubkey, data }) => ({ pubkey, account: { data: [Buffer.from(dataSlice ? data.subarray(dataSlice.offset, dataSlice.offset + dataSlice.length) : data).toString("base64"), "base64"] } }));
  } }) };
  return { chain: { gpa } as unknown as Chain, scans };
}
const jobs = [1, 2, 3, 4].map(key), workers = [11, 12, 13].map(key);
const held = jobs.slice(0, 3).map((task, i): [Address, Address] => [task, workers[i]!]);

it("finds the workers of many jobs with one scan, and that nobody holds the last one", async () => {
  // Somebody else's account that only names a job and a worker is no claim: its address does not follow from them.
  const { chain, scans } = await network(held, { forged: [{ pubkey: address("So11111111111111111111111111111111111111112"), data: claim(jobs[3]!, key(66)) }] });
  const worker = requestWorkers(chain, jobs);
  expect(await Promise.all(jobs.map(worker))).toEqual([...workers, null]);
  expect(scans).toEqual(["all"]);
  // A job that is not among them has a scan of its own.
  expect(await worker(key(9))).toBeNull();
  expect(scans).toEqual(["all", "one"]);
  expect(getAddressEncoder().encode(jobs[0]!)).toHaveLength(32);
});

it("asks for one after the other when there are few, or when a connection has no such scan", async () => {
  const few = await network(held);
  expect(await Promise.all(jobs.slice(1, 3).map(requestWorkers(few.chain, jobs.slice(1, 3))))).toEqual(workers.slice(1));
  expect(few.scans).toEqual(["one", "one"]);
  const refused = await network(held, { wide: false });
  expect(await Promise.all(jobs.map(requestWorkers(refused.chain, jobs)))).toEqual([...workers, null]);
  expect(refused.scans).toEqual(["all", "one", "one", "one", "one"]);
});
