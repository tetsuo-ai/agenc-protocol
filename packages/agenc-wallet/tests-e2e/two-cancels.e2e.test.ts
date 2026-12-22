// With its first cancel a wallet pays for one record of its own. A second cancel in the same moment only costs less then.
import { afterEach, expect, it } from "vitest";
import type { AgencWallet } from "../src/wallet.js";
import { CENT } from "./harness.js";
import { buyingWorld, limitsFor } from "./standing-world.js";

let live: AgencWallet | undefined;
afterEach(async () => { await live?.close(); live = undefined; });

it("takes two orders back at once, also when the first cancel makes the wallet's record while the second one reads its fee", async () => {
  let cancelling = false, asked = 0, bothAsk = () => {}, landed = () => {};
  const both = new Promise<void>(resolve => { bothAsk = resolve; }), first = new Promise<void>(resolve => { landed = resolve; });
  const { world, wallet, id } = await buyingWorld({ chain: chain => ({ ...chain, quoteFee: async () => {
    // Both have read what the record costs. The second one hears its fee when the first one stands on the chain.
    if (cancelling) {
      const turn = asked++;
      if (turn === 0) await both;
      if (turn === 1) { bothAsk(); await first; }
    }
    return chain.transferFeeLamports;
  } }) });
  live = wallet;
  await wallet.setLimits(id, await limitsFor(world));
  const jobs: string[] = [];
  for (const about of ["salt", "sand"])
    jobs.push((await wallet.post({ agentId: id, request: `Write one line about ${about}.`, reward: { lamports: (20n * CENT).toString() } })).job.id);
  cancelling = true;
  const back = await Promise.all(jobs.map(job => wallet.refundJob(job, false, id).finally(landed)));
  expect(back.map(job => job.status)).toEqual(["refunded", "refunded"]);
}, 60_000);
