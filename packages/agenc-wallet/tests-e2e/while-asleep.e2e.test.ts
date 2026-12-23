// The owner keeps one service on offer also while nobody is here, for a computer that sleeps. An order then waits until
// the bot looks. Everything else about services that follow who is here stays as it is.
import { TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { NEEDS_OWNER } from "./guarded-world.js";
import { eventually } from "./harness.js";
import { sellingWorld, service, stopSelling } from "./selling-world.js";

afterEach(stopSelling);
const HOUR = 3_600;
const TEA = service("Tea Lines", { deliverySecs: 2 * HOUR });
/** Long enough for the wallet to look several times who is here. */
const looks = () => new Promise(resolve => setTimeout(resolve, 5_000));

it("stays on offer when nobody is here, and its order waits until the bot looks", async () => {
  const { world, agent, bot, view, onOffer, order, status, later, claim, changes, waits } = await sellingWorld({ offer: TEA });
  const { id } = await view();
  const keep = { agentId: agent.id, offerId: id, on: true };
  await expect(world.owner.call("earn.keepOnOffer", keep)).rejects.toMatchObject(NEEDS_OWNER);
  await expect(bot.call("earn.keepOnOffer", keep)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  expect((await view()).whileAsleep).toBeUndefined();
  await world.run("earn.keepOnOffer", keep);
  expect(await view()).toMatchObject({ whileAsleep: true, status: "live" });

  const before = changes();
  waits(false);
  await bot.call("earn.attend", { seconds: 0 });
  await looks();
  later(40 * 60);
  await looks();
  expect(await onOffer()).toBe(true);
  // The order comes while nobody is here, and nobody takes it before the bot looks, 100 minutes later.
  const { task } = await order("Green tea.");
  later(100 * 60);
  await looks();
  expect(await status(task)).toBe(TaskStatus.Open);
  expect(changes()).toBe(before);
  waits(true);
  expect(await bot.call("work.apply", { id: (await claim(task)).id })).toEqual({ approved: true });
  expect(await status(task)).toBe(TaskStatus.InProgress);
}, 90_000);

it("stays on offer also while its wallet service starts again, and nothing is sent for that", async () => {
  const { world, agent, view, onOffer, changes, oneClock, vanish, waits } = await sellingWorld({ offer: TEA });
  // Until it has read the marketplace's clock the wallet goes by its own, and limits end by it.
  await oneClock();
  await world.run("earn.keepOnOffer", { agentId: agent.id, offerId: (await view()).id, on: true });
  waits(false);
  const before = changes();
  await vanish();
  await world.restart();
  // Its worker needs a moment before it can take an order. A buyer sees nothing of that.
  for (let i = 0; i < 30; i++) {
    await world.wallet.tick();
    expect(await onOffer()).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  expect(await view()).toMatchObject({ status: "live", whileAsleep: true });
  expect(changes()).toBe(before);
}, 90_000);

it("goes off at a start when the limits for its orders are over by then", async () => {
  const { world, agent, view, onOffer, oneClock, vanish, waits, later } = await sellingWorld({ offer: TEA });
  await oneClock();
  await world.run("earn.keepOnOffer", { agentId: agent.id, offerId: (await view()).id, on: true });
  waits(false);
  await vanish();
  later(32 * 24 * HOUR);
  expect(await onOffer()).toBe(true);
  await world.restart();
  await eventually(async () => { await world.wallet.tick(); return !await onOffer(); }, 12_000);
}, 90_000);

it("is not gone through a second time when the first housekeeping comes in the middle of a start", async () => {
  let slow: Promise<void> | null = null, answers = () => {}, priced = 0;
  const { world, agent, view, changes, oneClock, vanish, waits } = await sellingWorld({ offer: TEA, pollIntervalMs: 3_600_000, chain: base => new Proxy(base, { get: (target, name) => {
    const value = Reflect.get(target, name) as unknown;
    return typeof value === "function" && /^readAccount/.test(String(name)) ? async (...args: unknown[]) => { await slow; return (value as (...all: unknown[]) => unknown).apply(target, args); } : value;
  } }) }), { prices } = world.world.sandbox;
  await oneClock();
  const before = changes();
  await world.run("earn.keepOnOffer", { agentId: agent.id, offerId: (await view()).id, on: true });
  waits(false);
  await vanish();
  // A start reads the registration first, and then the price. The registration takes its time.
  slow = new Promise(resolve => { answers = resolve; });
  try {
    await world.restart({ prices: { ...prices, solUsd: options => { priced++; return prices.solUsd(options); } } });
    const pass = world.wallet.tick();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(priced).toBe(0);
    answers();
    await pass;
  } finally { answers(); }
  expect(priced).toBe(1);
  await eventually(async () => (await view()).status === "live");
  expect(changes()).toBe(before);
}, 90_000);

it("still goes off when the limits or the deposit do not cover an order, and is back when they do", async () => {
  const { world, agent, bot, limit, view, onOffer, waits } = await sellingWorld({ offer: TEA });
  await world.run("earn.keepOnOffer", { agentId: agent.id, offerId: (await view()).id, on: true });
  waits(false);
  await bot.call("earn.attend", { seconds: 0 });
  await looks();
  expect(await onOffer()).toBe(true);
  for (const [off, on] of [
    [() => world.owner.call("limits.off", { agentId: agent.id }), () => limit({ kinds: ["service"] })],
    [() => limit({ kinds: ["text"] }), () => limit({ kinds: ["text", "service"] })],
    [() => limit({ kinds: ["service"], perJobCents: 29, totalCents: 29 }), () => limit({ kinds: ["service"] })],
    [() => world.fundUsdc(agent.address, 299_999n), () => world.fundUsdc(agent.address, 300_000n)],
  ] as const) {
    await off();
    await eventually(async () => { await view(); return !await onOffer(); }, 12_000);
    await on();
    await eventually(async () => { await view(); return onOffer(); }, 12_000);
  }
}, 120_000);

it("ends when the service is taken off or its time to deliver gets too short, and is for one service only", async () => {
  const { world, agent, bot, offer, view, live, onOffer } = await sellingWorld({ offer: TEA });
  const { id } = await view();
  const keep = (offerId: string, on = true) => world.run("earn.keepOnOffer", { agentId: agent.id, offerId, on });
  await offer(service("Ink Lines"));
  await live("Ink Lines");
  await expect(keep((await view("Ink Lines")).id)).rejects.toMatchObject({ code: "BAD_REQUEST",
    message: "A service that stays on offer while the computer sleeps needs at least 2 hours to deliver." });
  await offer(service("Ink Lines", { deliverySecs: 3 * HOUR }), (await view("Ink Lines")).id);
  await keep(id);
  await expect(keep((await view("Ink Lines")).id)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: 'Only one service can stay on offer while the computer sleeps. "Tea Lines" does.' });

  // Another price changes nothing about it. An hour to deliver does.
  await offer({ ...service("Tea Lines", { deliverySecs: 2 * HOUR }), price: { ...TEA.price, units: "3000000" } as typeof TEA.price }, id);
  expect((await view()).whileAsleep).toBe(true);
  await offer(service("Tea Lines", { deliverySecs: HOUR }), id);
  expect((await view()).whileAsleep).toBeUndefined();
  await offer(service("Tea Lines", { deliverySecs: 2 * HOUR }), id);
  await keep(id);

  // Whoever takes it off ends it, and the owner's yes to put it back does not bring it back.
  await bot.call("earn.withdraw", { offerId: id });
  await eventually(async () => !await onOffer());
  await expect(keep(id)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "This service is off offer. Put it back on offer first." });
  await offer(service("Tea Lines", { deliverySecs: 2 * HOUR }), id);
  await live();
  expect((await view()).whileAsleep).toBeUndefined();
  await keep(id);
  // Switching it off widens nothing, so it needs no passphrase.
  await world.owner.call("earn.keepOnOffer", { agentId: agent.id, offerId: id, on: false });
  await bot.call("earn.attend", { seconds: 0 });
  await eventually(async () => !await onOffer(), 8_000);
}, 120_000);
