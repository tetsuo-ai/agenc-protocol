// Asking for a price or looking at something is no yes: an agent's limits hold inside such a request as they do without one.
import { afterEach, expect, it } from "vitest";
import { approvedSend, askedFor, shownFor } from "../src/approved-send.js";
import { eventually } from "./harness.js";
import { sellingWorld, stopSelling } from "./selling-world.js";
import { limitsFor } from "./standing-world.js";

afterEach(stopSelling);

it("keeps an agent's limits for what begins while somebody asks or looks, and only a yes of the owner goes beyond them", async () => {
  const { world, agent, bot, changes, later, onOffer } = await sellingWorld(), { wallet } = world;
  const next = () => { later(5); (world.world.sandbox.market.svm as unknown as { expireBlockhash(): void }).expireBlockhash(); };
  // The network cost that is left takes the service off offer, and does not cover putting it back.
  await world.run("limits.set", { agentId: agent.id, limits: await limitsFor(world.world, { work: { kinds: ["service"] }, networkLamports: "10000" }) });
  const from = changes();
  next();
  await bot.call("earn.attend", { seconds: 0 });
  await eventually(async () => changes() > from, 15_000);
  next();
  await bot.call("earn.attend", { seconds: 60 });
  for (const inside of [askedFor, shownFor]) {
    for (let i = 0; i < 3; i++) await inside(() => wallet.tick());
    expect(await onOffer()).toBe(false);
  }
  expect(changes() - from).toBe(1);
  await eventually(async () => { await approvedSend(() => wallet.tick()); return onOffer(); }, 15_000);
  expect(changes() - from).toBe(2);
}, 120_000);
