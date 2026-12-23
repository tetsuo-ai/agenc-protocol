// The history is read behind every other call, so a page of it can end in the middle. What was read stays.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { address } from "@solana/kit";
import { expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import { indexAccountChanges, readChangePage } from "../src/money-history.js";
import { StateStore } from "../src/store.js";

it("keeps the rows of a page that were read before a call went wrong, and goes on from there", async () => {
  const main = address("So11111111111111111111111111111111111111112"), all = ["d", "c", "b", "a"], read: string[] = [];
  let wrong: string | undefined = "b";
  const rpc = {
    getSignaturesForAddress: (key: string, { before }: { before?: string }) => ({ send: async () =>
      (key === main ? all.slice(before ? all.indexOf(before) + 1 : 0) : []).map(signature => ({ signature })) }),
    getTransaction: (signature: string) => ({ send: async () => {
      read.push(signature);
      if (signature === wrong) throw new Error("The connection is busy.");
      return { blockTime: 1n, transaction: { signatures: [signature], message: { accountKeys: [{ pubkey: main }], instructions: [] } },
        meta: { err: null, fee: 5_000n, preBalances: [90_000n], postBalances: [80_000n] } };
    } }),
  };
  const chain = { accountChanges: (...args: Parameters<NonNullable<Chain["accountChanges"]>>) => readChangePage(rpc as never, ...args) } as Chain;
  const dir = mkdtempSync(join(tmpdir(), "history-page-")), store = StateStore.open(join(dir, "state.json"));
  const pass = (unfinishedOnly: boolean) => indexAccountChanges(chain, store, main, main, new Set([main]), () => {}, undefined, undefined, { token: false, unfinishedOnly });
  const rows = () => { store.checkpoint(); return store.archive.page({ account: main }, []).rows.map(row => row.signature).sort(); };
  try {
    await pass(false);
    expect(rows()).toEqual(["c", "d"]);
    wrong = undefined;
    await pass(true);
    expect(rows()).toEqual(["a", "b", "c", "d"]);
    // Each of them once, and the one that went wrong again.
    expect(read).toEqual(["d", "c", "b", "b", "a"]);
    expect(store.state.moneyCursors?.[main]).toEqual({ head: "d" });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
