// A host that shows the owner a quote must be able to get one without sending anything, also when the agent's own
// allowance covers the purchase.
import { afterEach, describe, expect, it } from "vitest";
import { CENT, startWorld, type World } from "./harness.js";
import { enableUsdc, setUsdc } from "./usdc-seed.js";

let world: World | null = null;
afterEach(async () => {
  await world?.wallet.close();
  world = null;
});

const HAIKU = { request: "Write a haiku about a lighthouse, three lines.", deadlineDays: 1 };

async function buyer(cents = 1_000) {
  world = await startWorld();
  const agent = await world.wallet.createAgent("Buyer");
  await world.wallet.setPolicy(agent.id, { askAboveCents: cents, refill: { enabled: false, topUpToCents: 0, perDayCents: cents } });
  await world.wallet.fundAgent(agent.id, { usdCents: 2_000 });
  return { ...world, agent };
}

describe("a purchase the owner wants to see first", () => {
  it.each(["SOL", "USDC"] as const)("keeps a %s post as a quote inside the allowance and sends it once on the owner's yes", async asset => {
    const { wallet, sandbox, agent } = await buyer();
    if (asset === "USDC") {
      await enableUsdc(sandbox);
      await setUsdc(sandbox, agent.address, 5_000_000n);
    }
    const reward = asset === "SOL" ? { lamports: (100n * CENT).toString() }
      : { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, units: "1000000" };
    // The same post without the wish goes out at once: the allowance covers it.
    expect(await wallet.post({ ...HAIKU, agentId: agent.id, reward })).toMatchObject({ approval: null, job: { status: "waiting" } });

    const before = await sandbox.chain.getBalance(agent.address as never);
    const asked = await wallet.post({ ...HAIKU, agentId: agent.id, reward, askOwner: true, idempotencyKey: "seen-first" });
    expect(asked.job).toMatchObject({ status: "needs_approval", task: null, approvalInMarket: false });
    expect(asked.approval!.fromMain.lamports).toBe("0");
    await wallet.tick();
    expect(await sandbox.chain.getBalance(agent.address as never)).toBe(before);

    // Asked again under its key, with or without the wish, it is the same waiting quote.
    expect((await wallet.post({ ...HAIKU, agentId: agent.id, reward, idempotencyKey: "seen-first" })).approval!.id).toBe(asked.approval!.id);
    const sent = await wallet.decideApproval(asked.approval!.id, true);
    expect(sent).toMatchObject({ id: asked.job.id, status: "waiting" });
    expect((await wallet.listJobs({ agentId: agent.id }, true)).filter(job => job.status === "waiting")).toHaveLength(2);
  });

  it("keeps a hire as a quote inside the allowance", async () => {
    const { wallet, agent, listing } = await buyer();
    const asked = await wallet.hire({ agentId: agent.id, listing, request: "A haiku about a lighthouse.", askOwner: true });
    expect(asked).toMatchObject({ job: { status: "needs_approval", task: null, approvalInMarket: false }, approval: { kind: "hire" } });
    expect(await wallet.hire({ agentId: agent.id, listing, request: "A haiku about a lighthouse." })).toMatchObject({ approval: null, job: { status: "waiting" } });
  });
});
