// The owner opened a job that nobody had taken while their Solana provider refused calls. One failed look took the way to
// cancel away, and the card said nothing about it. Now the job says that it could not be read, and the next good look
// brings the way back with its figures.
import { afterEach, expect, it } from "vitest";
import { approvedPost, startWorld, type World } from "./harness.js";
import { chainThrough, refusingConnection } from "./rpc-standin.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close(); world = null; });

it("a look that failed says so, offers no cancel, and the next good look brings it back", async () => {
  const connection = refusingConnection({ rate: 1_000, burst: 100_000 });
  world = await startWorld({ chain: chain => chainThrough(chain, () => connection.base) });
  const { wallet } = world;
  const { id } = await approvedPost(wallet, { request: "Write one haiku about a lighthouse.", reward: { usdCents: 30 } });
  const row = async () => (await wallet.listJobs({ role: "buying" }, true)).find(job => job.id === id)!;

  const free = await wallet.getJob(id, true);
  expect(free).toMatchObject({ status: "waiting", canRefund: true, refundQuote: expect.stringContaining("comes back to your main balance") });
  expect(free).not.toHaveProperty("refundUnread");

  connection.refuseAll = true;
  const unread = await wallet.getJob(id, true).catch(() => row());
  for (const view of [unread, await row()]) {
    expect(view).toMatchObject({ status: "waiting", canRefund: false, refundUnread: true });
    expect(view).not.toHaveProperty("refundQuote");
    expect(view).not.toHaveProperty("refund");
  }
  // Without a good look nothing is cancelled, and nothing is lost.
  await expect(wallet.refundJob(id, true)).rejects.toThrow();
  expect((await row()).status).toBe("waiting");

  connection.refuseAll = false;
  const back = await wallet.getJob(id, true);
  expect(back).toMatchObject({ status: "waiting", canRefund: true, refundQuote: free.refundQuote });
  expect(back).not.toHaveProperty("refundUnread");
  expect(await wallet.refundJob(id, true)).toMatchObject({ status: "refunded", canRefund: false });
  expect(await row()).not.toHaveProperty("refundUnread");
}, 60_000);

it("a job that somebody took and delivered has nothing to wait for", async () => {
  world = await startWorld();
  const { id } = await approvedPost(world.wallet, { request: "Write one haiku about a lighthouse.", reward: { usdCents: 30 } });
  expect(await world.sandbox.workOnce()).toBe(1);
  const view = await world.wallet.getJob(id, true);
  expect(view.status).toBe("delivered");
  expect(view).not.toHaveProperty("refundUnread");
});
