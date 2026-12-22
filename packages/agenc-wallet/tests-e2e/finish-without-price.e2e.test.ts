// A job is in hand and for a while there is no dollar price. Handing it in or giving it back must not wait for one: the
// time to do it, and the hour in which the deposit comes back, go on. A new job and a new order still wait.
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadState } from "@tetsuo-ai/agenc-worker";
import type { AgencWallet } from "../src/wallet.js";
import { CENT, eventually, type World } from "./harness.js";
import { CURRENCIES, executor, limitsFor, openJob, workingWorld } from "./standing-world.js";

let world: World | undefined;
let live: AgencWallet | undefined;
afterEach(async () => { await live?.close(); live = world = undefined; });

let price: number | null;
const prices = { solUsd: async () => price };
const NO_PRICE = { code: "NETWORK", message: "A current dollar price is needed for this job." };

async function worker() {
  price = 100;
  const made = await workingWorld({ config: { prices } });
  world = made.world; live = made.wallet;
  return made;
}
const inHand = (id: string) => loadState(path.join(world!.dataDir, "earn", id)).openClaim;

describe.each(CURRENCIES)("a job in hand, paid in %s, without a dollar price", currency => {
  it.each(["submit", "release"] as const)("%s goes through on the owner's yes", async action => {
    const { wallet, id } = await worker();
    const { task } = await openJob(world!, wallet, id, currency);
    await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    price = null;
    expect((await wallet.openWork(id)).held?.task).toBe(task);
    await wallet.decideWork((await wallet.quoteWork(id, task, action)).id, true);
    expect(inHand(id)).toBeNull();
  }, 60_000);

  it.each(["submit", "release"] as const)("%s goes through by the agent alone, also after a restart", async action => {
    const { wallet, id } = await worker();
    await wallet.setLimits(id, await limitsFor(world!));
    const { task } = await openJob(world!, wallet, id, currency);
    await wallet.applyWork(id, (await wallet.quoteWork(id, task, "claim", undefined, true)).id);
    await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    await wallet.close();
    price = null;
    const again = live = await world!.reopen({ prices, earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 } });
    await eventually(async () => (await again.openWork(id).catch(() => null))?.held?.canSubmit);
    await again.applyWork(id, (await again.quoteWork(id, task, action, undefined, true)).id);
    expect(inHand(id)).toBeNull();
  }, 60_000);
});

it("a new job and a new order wait for a price, also inside the limits", async () => {
  const { wallet, id, address } = await worker();
  await wallet.setLimits(id, await limitsFor(world!));
  const { task } = await openJob(world!, wallet, id, "SOL");
  const before = await world!.balance(address);
  price = null;
  await expect(wallet.openWork(id)).rejects.toMatchObject(NO_PRICE);
  await expect(wallet.quoteWork(id, task, "claim", undefined, true)).rejects.toMatchObject(NO_PRICE);
  const order = await wallet.post({ agentId: id, request: "One line about pepper.", reward: { lamports: (50n * CENT).toString() } });
  expect(order.approval).not.toBeNull();
  expect(inHand(id)).toBeNull();
  expect(await world!.balance(address)).toBe(before);
}, 60_000);
