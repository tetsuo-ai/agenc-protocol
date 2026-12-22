// A computer was replaced, and the wallet's folder came back some minutes older than the chain. A service that went on offer
// in these minutes stays on offer for everybody, nobody does its orders, and only this wallet can take it off.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Address } from "@solana/kit";
import { ListingState, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { searchOrders } from "../src/found-orders.js";
import { readListing } from "../src/market.js";
import type { WalletState } from "../src/store.js";
import type { GuardedWorld } from "./guarded-world.js";
import { eventually } from "./harness.js";
import { sellingWorld, service, stopSelling } from "./selling-world.js";

afterEach(stopSelling);

/** The folder as it is now, without the locks of the wallet that runs. Five minutes pass before anything else happens. */
async function keep({ world, wallet }: GuardedWorld): Promise<string> {
  await wallet.tick();
  const copy = mkdtempSync(path.join(tmpdir(), "older-"));
  cpSync(world.dataDir, copy, { recursive: true, filter: file => !/lock/.test(path.basename(file)) });
  world.clock.now += 300_000;
  world.sandbox.advanceClock(300);
  return copy;
}
const NOTE = 'The service "Tea Lines" was missing here. It was found on the marketplace and taken off offer.';

it.each(["the service", "the registration and the service"])("takes a service off offer when the folder is older than %s, and leaves the one it knows", async what => {
  let older = "";
  const { world, agent, buyer, listing, offer, live, order, status, vanish } = await sellingWorld({ before: async it => { older = await keep(it); } });
  if (what === "the service") {
    // "Tea Lines" is known to the older folder, and a second one goes on offer after it.
    older = await keep(world);
    await offer(service("Ink Lines"));
    await live("Ink Lines");
  }
  const { sandbox } = world.world;
  const names = what === "the service" ? "Ink Lines" : "Tea Lines";
  const forgotten = what === "the service" ? (await world.owner.call("overview", { fresh: true })).agents[0]!.earn.offers.find(row => row.name === names)!.listing! : listing;
  const state = async (address: string) => (await readListing(sandbox.chain, address as Address))!.state;
  expect(await state(forgotten)).toBe(ListingState.Active);
  const waiting = what === "the service" ? null : await order("Green tea, please.");

  await vanish();
  expect(await state(forgotten)).toBe(ListingState.Active);
  await world.restart({ dataDir: older });
  expect((await world.owner.call("overview", { fresh: true })).agents[0]!.earn.offers.map(row => row.name)).toEqual(what === "the service" ? ["Tea Lines"] : []);
  await eventually(async () => { await world.wallet.tick(); return await state(forgotten) === ListingState.Paused; });
  const notes = async () => (await world.owner.call("activity.list", {})).activity.map(row => row.text).filter(text => /was missing here/.test(text));
  await eventually(async () => (await notes()).length > 0);
  expect(await notes()).toEqual([NOTE.replace("Tea Lines", names)]);

  if (what === "the service") {
    // The one it knows goes back on offer as soon as somebody waits, and the other one stays off.
    await (await world.connect(agent.id)).call("earn.attend", { seconds: 90 });
    await eventually(async () => { await world.wallet.tick(); return await state(listing) === ListingState.Active; });
    expect(await state(forgotten)).toBe(ListingState.Paused);
  } else {
    // Its order was not taken. The buyer has the price back at once by cancelling.
    expect(await status(waiting!.task)).toBe(TaskStatus.Open);
    expect((await buyer.refundJob(waiting!.id, true)).status).toBe("refunded");
  }
}, 90_000);

it("waits with it after a restore until the owner says that the old computer is gone", async () => {
  let older = "";
  const { world, listing, vanish } = await sellingWorld({ before: async it => { older = await keep(it); } });
  const { sandbox, clock } = world.world;
  const state = async () => (await readListing(sandbox.chain, listing as Address))!.state;
  await vanish();
  // As a restore leaves it (owner-restore.ts).
  const file = path.join(older, "state.json"), records = JSON.parse(readFileSync(file, "utf8")) as WalletState, restoredAt = clock.now;
  records.businessRecovery = { restoredAt, requiresConsent: true };
  searchOrders(records, clock.now);
  writeFileSync(file, JSON.stringify(records), { mode: 0o600 });
  await world.restart({ dataDir: older });
  for (const seconds of [0, 200, 200]) {
    clock.now += seconds * 1000;
    sandbox.advanceClock(seconds);
    await world.wallet.tick();
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  // The look for orders is over, and the service is still on offer.
  expect((await world.owner.call("overview", { fresh: true })).restoredOrders).toMatchObject({ state: "done" });
  expect(await state()).toBe(ListingState.Active);
  await world.run("business.resume", { restoredAt });
  await eventually(async () => { await world.wallet.tick(); return await state() === ListingState.Paused; });
}, 90_000);
