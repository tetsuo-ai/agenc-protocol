// Once after each start a wallet behind the owner's lock compares its records with the chain. Here nothing came back older: a
// step of the wallet itself is signed and lands while the network still thinks about the question.
import { afterEach, expect, it } from "vitest";
import type { AgencWallet } from "../src/wallet.js";
import { buyingWorld, limitsFor } from "./standing-world.js";

let live: AgencWallet | undefined;
afterEach(async () => { await live?.close(); live = undefined; });

it("keeps the limits on when a step of its own lands while its records are compared with the chain", async () => {
  const { world, wallet, id } = await buyingWorld({ config: { ownerGuard: true } });
  await wallet.tick();
  await wallet.setLimits(id, await limitsFor(world, { buy: { perOrderCents: 100 } }));
  const outside = await wallet.post({ agentId: id, request: "Write a line about rain.", idempotencyKey: "one", reward: { usdCents: 300 } });
  expect(outside.approval).toMatchObject({ outsideLimits: expect.stringMatching(/The limits allow/) });
  world.sandbox.advanceClock(300);
  await wallet.close();
  let asked!: () => void, answer!: () => void;
  const isAsked = new Promise<void>(resolve => { asked = resolve; }), mayAnswer = new Promise<void>(resolve => { answer = resolve; });
  const chain = new Proxy(world.sandbox.chain, { get: (target, key) => {
    const value = Reflect.get(target, key, target) as unknown;
    if (key === "recentSignatures") return async (...args: unknown[]) => { asked(); await mayAnswer; return (value as (...args: unknown[]) => unknown).apply(target, args); };
    return typeof value === "function" ? value.bind(target) : value;
  } });
  live = await world.reopen({ chain });
  const pass = live.tick();
  await isAsked;
  // The owner's yes from before the start goes out now.
  expect((await live.decideApproval(outside.approval!.id, true)).status).toBe("waiting");
  answer();
  await pass;
  await live.tick();
  expect(await live.limits(id)).toMatchObject({ state: "on" });
}, 60_000);
