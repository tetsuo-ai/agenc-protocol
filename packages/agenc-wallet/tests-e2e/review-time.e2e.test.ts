// When the time to look at a delivery ends, the provider is paid by itself. An agent that leaves less than an hour for it
// needs the owner's yes, whatever its allowance or its limits cover.
import { afterEach, describe, expect, it } from "vitest";
import { parseUsdc } from "../src/client/format.js";
import { CENT, type World } from "./harness.js";
import { buyingWorld, limitsFor } from "./standing-world.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

/** An agent with money in both currencies that may buy alone, by its daily amount or by its owner's limits. */
async function buyer(under: "allowance" | "limits") {
  const made = await buyingWorld();
  world = made.world;
  if (under === "limits") await made.wallet.setLimits(made.id, await limitsFor(world, { work: null }));
  else await made.wallet.setPolicy(made.id, { askAboveCents: 500, refill: { enabled: false, topUpToCents: 0, perDayCents: 1_000 } });
  return made;
}

describe.each(["allowance", "limits"] as const)("an order inside the %s", under => {
  it.each(["hire", "post in SOL", "post in USDC"])("(%s) waits for the owner when it leaves less than an hour to look at the delivery", async kind => {
    const { world, wallet, id } = await buyer(under);
    const order = (reviewWindowSecs?: number) => {
      const shared = { agentId: id, request: `One line about salt, number ${Math.random()}.`, ...(reviewWindowSecs !== undefined && { reviewWindowSecs }) };
      return kind === "hire" ? wallet.hire({ ...shared, listing: world.listing })
        : wallet.post({ ...shared, reward: kind === "post in SOL" ? { lamports: (20n * CENT).toString() } : parseUsdc("1")! });
    };
    for (const secs of [1, 3_599]) {
      const { job, approval } = await order(secs);
      expect(job.status).toBe("needs_approval");
      expect(approval).toMatchObject({ terms: { reviewWindowSecs: secs }, fromMain: { lamports: "0" } });
    }
    for (const secs of [3_600, undefined]) expect(await order(secs)).toMatchObject({ approval: null, job: { status: "waiting" } });
    // The owner's yes places it with the time that was shown.
    const { approval } = await order(60);
    expect(await wallet.decideApproval(approval!.id, true)).toMatchObject({ status: "waiting", terms: { reviewWindowSecs: 60 } });
  }, 40_000);
});
