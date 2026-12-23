// The reviewers rule for the bot. Its pay and its bond come back in one transaction. Both are told, whichever of them the wallet
// reads first: its own history of the money, or what became of the job.
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Address } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import { parseUsdc } from "../src/client/format.js";
import { AgencWallet } from "../src/wallet.js";
import { GuardedWorld } from "./guarded-world.js";
import { approvedPost, confirmDecision, eventually, SOL } from "./harness.js";
import { limitsFor } from "./standing-world.js";

let guarded: GuardedWorld | undefined, buyer: AgencWallet | undefined;
afterEach(async () => { await buyer?.close(); await guarded?.stop(); guarded = buyer = undefined; });

it.each(["the money", "the job"])("tells the pay and the bond of a dispute that was won, when it reads %s first", async first => {
  // The worker looks by itself only where it is to be the first.
  const world = guarded = await GuardedWorld.start({ earn: { checkExecutionReady: async () => {}, chosenRoomEnabled: () => true, pollIntervalMs: first === "the job" ? 100 : 3_600_000, executor: {
    argv: [process.execPath, "-e", "process.exit(3)", "{prompt}"], mode: "sandboxed", isolatedJobRoom: true, jobRoom: true, byHand: true, envAllowlist: [], timeoutMs: 20_000 } } });
  await world.openUsdc();
  const { agent, bot } = await world.setUp(), { sandbox, clock } = world.world;
  sandbox.fund(agent.address as Address, SOL);
  await world.fundUsdc(agent.address, 5_000_000n);
  await world.run("work.choose", { agentId: agent.id, manual: true });
  const setup = await world.owner.call("earn.quote", { agentId: agent.id, minPayCents: 1 });
  await world.run("earn.set", { agentId: agent.id, enabled: true, minPayCents: 1, fundingQuoteId: setup.quoteId });
  await world.run("limits.set", { agentId: agent.id, limits: await limitsFor(world.world) });
  buyer = await AgencWallet.open({ dataDir: mkdtempSync(path.join(tmpdir(), "buyer-")), unlockSecret: randomBytes(32), chain: sandbox.chain, services: sandbox.services, prices: sandbox.prices, now: () => clock.now });
  sandbox.fund(buyer.mainAddress, 5n * SOL);
  await world.fundUsdc(buyer.mainAddress, 5_000_000n);
  const posted = await approvedPost(buyer, { request: "Name a cafe. One name.", reward: parseUsdc("1.00")! }), task = posted.task!, jobId = `earn_${agent.id}_${task}`;
  await eventually(async () => (await bot.call("work.list", { agentId: agent.id }).catch(() => null))?.jobs.some(job => job.task === task));
  await bot.call("work.apply", { id: (await bot.call("work.quote", { agentId: agent.id, task, action: "claim" })).id });
  const { hash } = await eventually(() => bot.call("work.write", { agentId: agent.id, task, text: "Harbor" }).catch(() => null));
  await bot.call("work.apply", { id: (await bot.call("work.quote", { agentId: agent.id, task, action: "submit", expectedResultHash: hash })).id });
  await eventually(async () => { await buyer!.tick(); return (await buyer!.getJob(posted.id, true)).status === "delivered" || null; });
  await confirmDecision(buyer, posted.id, "reject", "No cafe has this name.");
  await world.wallet.tick();
  const { quote } = await world.owner.call("jobs.reviewRecord", { jobId, termsOnly: true });
  await world.run("jobs.confirmReview", { jobId, review: { action: "dispute", quoteId: quote!.id, note: "One name was asked for.", attachments: [], publicNote: true } });
  await sandbox.ruleOnTurnedDown({ task: task as Address, payProvider: true });

  clock.now += 16 * 60_000;
  const paid = () => eventually(async () => (await world.owner.call("jobs.get", { jobId })).job.status === "paid" || null);
  if (first === "the job") await paid();
  await world.wallet.tick();
  await paid();
  const lines = async () => (await world.owner.call("activity.list", { limit: 100 })).activity.filter(row => row.jobId === jobId && (row.kind === "earned" || row.text === "Bond return."));
  await eventually(async () => (await lines()).length === 2 || null);
  const [one, two] = await lines();
  expect(one!.signature).toBe(two!.signature);
  expect((await lines()).map(row => [row.kind, row.amount!.units]).sort()).toEqual([["earned", "950000"], ["note", "600000"]]);
}, 60_000);
