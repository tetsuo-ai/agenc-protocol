// Under limits the agent's own steps together cost no more than the network cost the owner allowed. That holds for putting its
// services on and off offer too. Taking one off is always possible.
import { afterEach, expect, it } from "vitest";
import { eventually } from "./harness.js";
import { sellingWorld, stopSelling } from "./selling-world.js";
import { limitsFor } from "./standing-world.js";

afterEach(stopSelling);

it("puts a service back on offer only while the limits still cover its network cost", async () => {
  const { world, agent, bot, changes, later, onOffer, live, view } = await sellingWorld();
  const allow = async (networkLamports: string) => world.run("limits.set", { agentId: agent.id, limits: await limitsFor(world.world, { work: { kinds: ["service"] }, networkLamports }) });
  await allow("20000");
  const left = async () => Number((await bot.call("limits.mine", {}) as { left: { networkLamports: string } | null }).left?.networkLamports);
  const start = await world.world.balance(agent.address), first = changes();
  for (let n = 0; n < 10; n += 1) {
    const had = changes();
    later(5);
    (world.world.sandbox.market.svm as unknown as { expireBlockhash(): void }).expireBlockhash();
    await bot.call("earn.attend", { seconds: n % 2 === 1 ? 60 : 0 });
    // Off, on and off again go through. What follows has to stay as it is.
    if (changes() - first < 3) await eventually(async () => changes() > had, 15_000);
    else await world.wallet.tick();
  }
  expect(changes() - first).toBe(3);
  expect(start - await world.world.balance(agent.address)).toBe(15_000n);
  expect(await left()).toBe(5_000);
  await bot.call("earn.attend", { seconds: 60 });
  await world.wallet.tick();
  expect(await onOffer()).toBe(false);
  expect(await view()).toMatchObject({ status: "problem", statusText: "The network cost left in the limits does not cover putting this on offer, so the owner decides." });
  // The owner allows more.
  await allow("100000");
  await live();
  expect(await onOffer()).toBe(true);
}, 120_000);
