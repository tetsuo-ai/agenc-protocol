// Orders for an own service while the owner's limits are off, or do not name services: who takes them, and is the deposit counted?
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Address } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { USDC_MINT } from "../src/client/format.js";
import type { SellerOfferInput } from "../src/client/protocol.js";
import { USDC } from "../src/token.js";
import { GuardedWorld } from "./guarded-world.js";
import { eventually, SOL } from "./harness.js";
import { limitsFor } from "./standing-world.js";

const service = (name: string, units = "2000000"): SellerOfferInput => ({ name, summary: `${name} for you.`, price: { mint: USDC, decimals: 6, units },
  terms: { inputs: ["A word"], outputs: ["Two lines of text"], maxOpenJobs: 1, deliverySecs: 3_600 }, enableEarns: true, setupId: randomUUID() });
let guarded: GuardedWorld | undefined;
afterEach(async () => { await guarded?.stop(); guarded = undefined; });

it.each(["no limits were ever set", "the limits are switched off", "the limits allow text jobs only", "the limits allow a deposit of 10 cents"])("%s", async how => {
  const world = guarded = await GuardedWorld.start({ earn: { attended: true, checkExecutionReady: async () => {}, chosenRoomEnabled: () => true, pollIntervalMs: 100, executor: {
    argv: [process.execPath, "-e", "process.exit(3)", "{prompt}"], mode: "sandboxed", isolatedJobRoom: true, jobRoom: true, byHand: true, envAllowlist: [], timeoutMs: 20_000 } } });
  await world.openUsdc();
  const { agent, bot } = await world.setUp();
  const { sandbox } = world.world;
  sandbox.fund(agent.address as Address, SOL);
  await world.fundUsdc(agent.address, 5_000_000n);
  const input = service("Tea Lines");
  const quote = await world.owner.call("earn.quote", { agentId: agent.id, offer: input });
  await world.run("earn.offer", { agentId: agent.id, offer: input, fundingQuoteId: quote.quoteId });
  if (how !== "no limits were ever set") {
    await world.run("limits.set", { agentId: agent.id, limits: await limitsFor(world.world, { work: how.includes("10 cents")
      ? { kinds: ["service"], perJobCents: 10, totalCents: 10 } : { kinds: ["text"] } }) });
    if (how.includes("switched off")) await world.owner.call("limits.off", { agentId: agent.id });
  }
  const view = async () => (await world.owner.call("overview", { fresh: true })).agents.find(row => row.id === agent.id)!.earn.offers[0]!;
  await bot.call("earn.attend", { seconds: 90 });
  await eventually(async () => { await world.wallet.tick(); return (await view()).status === "live"; });
  // Another wallet orders it.
  const buyer = await world.run("agents.create", { name: "Buyer" });
  sandbox.fund(buyer.address as Address, SOL);
  await world.fundUsdc(buyer.address, 5_000_000n);
  const listing = (await view()).listing!;
  const { approval, job } = await (await world.connect(buyer.id)).call("market.hire", { agentId: buyer.id, listing, request: "Green.", expectedMint: USDC_MINT, expectedPriceLamports: "2000000" });
  await world.run("approvals.decide", { approvalId: approval!.id, approve: true });
  const before = await world.usdc(agent.address);
  const journal = () => loadState(path.join(world.world.dataDir, "earn", agent.id));
  let claimed = false;
  for (let i = 0; i < 80 && !claimed; i += 1) {
    await bot.call("earn.attend", { seconds: 90 });
    await new Promise(resolve => setTimeout(resolve, 100));
    claimed = await world.usdc(agent.address) < before || journal().openClaim !== null;
  }
  await new Promise(resolve => setTimeout(resolve, 3_000));
  expect(journal()).toMatchObject({ openClaim: null, failedJobs: [] });
  expect(claimed).toBe(false);
  expect((await world.owner.call("jobs.get", { jobId: job.id })).job.status).toBe("waiting");
}, 90_000);
