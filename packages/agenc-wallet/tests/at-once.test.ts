// Figures that are shown together come from one request. What was not asked for with it is read as always, and nothing is made up.
import { expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { atOnce } from "../src/at-once.js";
import type { Chain, RawAccount } from "../src/chain.js";

const [A, B, C] = ["A", "B", "C"].map(letter => letter.repeat(43)) as [Address, Address, Address], CLOCK = "SysvarC1ock11111111111111111111111111111111", RENT = "SysvarRent111111111111111111111111111111111";
const row = (lamports: bigint, data = new Uint8Array()): RawAccount => ({ data, owner: C, lamports });
const clock = (seconds: bigint) => { const data = Buffer.alloc(40); data.writeBigInt64LE(seconds, 32); return row(1n, data); };
const rent = (lamports: bigint, years: number) => { const data = Buffer.alloc(17); data.writeBigUInt64LE(lamports, 0); data.writeDoubleLE(years, 8); return row(1n, data); };

function network(rows: Record<string, RawAccount | null | undefined>) {
  const asked: string[] = [], read = (how: string) => async (key: Address) => { asked.push(`${how} ${key[0]}`); return rows[key] ?? null; };
  const chain = { network: "localnet", transferFeeLamports: 5_000n, readRawAccount: read("raw"), readAccountInfo: read("info"), readAccount: async (key: Address) => (await read("data")(key))?.data ?? null,
    getBalance: async (key: Address) => (await read("balance")(key))?.lamports ?? 0n, clusterTime: async () => { asked.push("clock"); return 5; }, getMinimumBalanceForRentExemption: async (space: number) => { asked.push(`rent ${space}`); return 6n; },
    readRawAccounts: async (keys: readonly Address[]) => { asked.push(`${keys.length} at once`); return keys.map(key => rows[key]); } } as unknown as Chain;
  return { chain, asked };
}

it("answers every kind of read from one request, and asks for what was not in it", async () => {
  const { chain, asked } = network({ [CLOCK]: clock(1_800_000_000n), [RENT]: rent(3_480n, 2), [A]: row(7n, Uint8Array.of(1)), [B]: null, [C]: row(9n) }), one = await atOnce(chain, [A, B, A]);
  expect(asked).toEqual(["4 at once"]);
  expect([await one.readRawAccount(A), await one.readAccountInfo(A), await one.readAccount(A), await one.getBalance(A)]).toEqual([row(7n, Uint8Array.of(1)), { ...row(7n, Uint8Array.of(1)), executable: false }, Uint8Array.of(1), 7n]);
  // Nothing is there, and that is known, too.
  expect([await one.readRawAccount(B), await one.readAccountInfo(B), await one.readAccount(B), await one.getBalance(B)]).toEqual([null, null, null, 0n]);
  expect(await one.clusterTime({ fresh: true })).toBe(1_800_000_000);
  // What the network itself answers for an empty wallet and for a token account.
  expect([await one.getMinimumBalanceForRentExemption(0), await one.getMinimumBalanceForRentExemption(165)]).toEqual([890_880n, 2_039_280n]);
  expect([one.network, one.transferFeeLamports]).toEqual(["localnet", 5_000n]);
  expect(asked).toEqual(["4 at once"]);
  expect([await one.getBalance(C), await one.readRawAccount(C)]).toEqual([9n, row(9n)]);
  expect(asked).toEqual(["4 at once", "balance C", "raw C"]);
  // The next question has a look of its own.
  await atOnce(chain, [A]);
  expect(asked.at(-1)).toBe("3 at once");
});

it("asks the network for the time and the rent when the answer had none, and takes no answer that lacks a row", async () => {
  const { chain, asked } = network({ [CLOCK]: null, [RENT]: rent(0n, 2), [A]: row(7n), [B]: undefined }), one = await atOnce(chain, [A]);
  expect([await one.clusterTime(), await one.getMinimumBalanceForRentExemption(0)]).toEqual([5, 6n]);
  expect(asked).toEqual(["3 at once", "clock", "rent 0"]);
  await expect(atOnce(chain, [A, B])).rejects.toMatchObject({ code: "NETWORK" });
});
