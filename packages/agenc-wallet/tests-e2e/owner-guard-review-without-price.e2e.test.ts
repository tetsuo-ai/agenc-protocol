// The bot's wallet paid an order, a delivery is there, and for a while there is no dollar price. The review time runs on, and
// at its end the marketplace pays by itself. So neither the owner's decision nor sending back an empty delivery waits for one.
import { afterEach, describe, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { PRACTICE_SERVICES } from "../src/sandbox.js";
import { confirmDecision, confirmPayout, eventually, SOL } from "./harness.js";
import { GuardedWorld } from "./guarded-world.js";

let guarded: GuardedWorld | undefined;
afterEach(async () => { await guarded?.stop(); guarded = undefined; });

describe("a delivery to decide on without a dollar price", () => {
  it.each(["reject", "change", "pay"] as const)("%s goes through on the owner's yes", async action => {
    let price: number | null = 100;
    const it = guarded = await GuardedWorld.start({ config: { prices: { solUsd: async () => price } } });
    const { agent, bot } = await it.setUp();
    it.world.sandbox.fund(agent.address as Address, SOL);
    const { approval, job } = await bot.call("market.post", { agentId: agent.id, request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 } });
    if (approval) await it.run("approvals.decide", { approvalId: approval.id, approve: true });
    await it.world.sandbox.workOnce();
    await eventually(async () => (await it.wallet.getJob(job.id, true)).status === "delivered");
    price = null;
    const decided = await (action === "pay" ? confirmPayout(it.wallet, job.id) : confirmDecision(it.wallet, job.id, action));
    expect(decided.status).toBe({ pay: "paid", change: "changes_requested", reject: "in_review" }[action]);
  }, 60_000);

  it("goes back by itself when the file it names is missing", async () => {
    let price: number | null = 100;
    const it = guarded = await GuardedWorld.start({ config: { prices: { solUsd: async () => price } } });
    const listing = await it.world.sandbox.addService(PRACTICE_SERVICES.find(service => service.picture === true)!);
    const { agent, bot } = await it.setUp();
    it.world.sandbox.fund(agent.address as Address, SOL);
    const { job, approval } = await bot.call("market.hire", { agentId: agent.id, listing, request: "A postcard for my desk.", outputs: { requiredFiles: ["welcome.txt"], allowTextOnly: false } });
    if (approval) await it.run("approvals.decide", { approvalId: approval.id, approve: true });
    expect(await it.world.sandbox.workOnce()).toBe(1);
    price = null;
    for (let pass = 0; pass < 3; pass++) { await it.wallet.tick(); it.world.clock.now += 60_000; }
    expect((await it.wallet.getJob(job.id, true)).status).toBe("changes_requested");
  }, 60_000);
});
