// How many requests of one agent wait for the owner at once, and what still works when no more fit.
import { afterEach, expect, it } from "vitest";
import { MAX_WAITING_REQUESTS } from "../src/store.js";
import { CENT, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => {
  await world?.wallet.close();
  world = null;
});

it("asks the owner about a number of requests at once, and goes on when they are answered", async () => {
  world = await startWorld();
  const { wallet, clock } = world;
  const agent = await wallet.createAgent("Asker");
  const other = await wallet.createAgent("Other");
  const post = (index: number, agentId = agent.id) => wallet.post({ agentId, request: `Write line number ${index}.`,
    reward: { lamports: (20n * CENT).toString() }, idempotencyKey: `call-${index}` });
  const first = await post(0);
  for (let index = 1; index < MAX_WAITING_REQUESTS; index += 1) expect((await post(index)).approval).not.toBeNull();
  await expect(post(MAX_WAITING_REQUESTS)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringMatching(/wait for the owner's answer/) });
  // A repeated call is answered as before, and another agent has its own number.
  expect((await post(0)).job.id).toBe(first.job.id);
  expect((await post(0, other.id)).approval).not.toBeNull();
  // The owner sees every one, and answering one makes room.
  expect((await wallet.overview()).pendingApprovals).toBe(MAX_WAITING_REQUESTS + 1);
  await wallet.decideApproval(first.approval!.id, false);
  expect((await post(MAX_WAITING_REQUESTS)).approval).not.toBeNull();
  await expect(post(MAX_WAITING_REQUESTS + 1)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  // What the agent may spend on its own needs no answer.
  await wallet.fundAgent(agent.id, { usdCents: 500 });
  await wallet.setPolicy(agent.id, { askAboveCents: 100, refill: { enabled: false, topUpToCents: 0, perDayCents: 10_000 } });
  const own = await post(MAX_WAITING_REQUESTS + 2);
  expect(own.approval).toBeNull();
  expect(own.job.status).toBe("waiting");
  // Requests nobody answers make room by themselves.
  clock.now += 31 * 60_000;
  await wallet.setPolicy(agent.id, { askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } });
  expect((await post(MAX_WAITING_REQUESTS + 3)).approval).not.toBeNull();
}, 60_000);
