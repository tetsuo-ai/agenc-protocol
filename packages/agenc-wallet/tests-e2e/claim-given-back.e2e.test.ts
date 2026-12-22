// A job the agent took by itself and then cannot start. The claim's deposit comes back only within its first hour, so the
// claim is given back before that hour ends, and the agent goes on with other jobs.
import path from "node:path";
import type { Address } from "@solana/kit";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda, findClaimPda, getTaskDecoder } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = null; });

it.each(["stays away", "comes back"])("gives a job back in its free first hour when its room %s after the claim, or does it in time", async room => {
  let folder = "", away = true;
  world = await startWorld({ earn: {
    executor: { argv: [process.execPath, "-e", "process.stdout.write('Two lines of text.')", "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 },
    // Ready for every job before its claim. For the first one it is not any more afterwards.
    checkExecutionReady: async () => { if (away && folder !== "" && loadState(folder).openClaim?.title === "First") throw new Error("The login has expired."); },
    pollIntervalMs: 100, maxIdlePollIntervalMs: 100, retryDelayMs: 200 } });
  const agent = await world.wallet.createAgent("Seller");
  folder = path.join(world.dataDir, "earn", agent.id);
  await setEarnWithApproval(world.wallet, agent.id, true, 10);
  const job = await world.sandbox.postOpenJob({ title: "First", instructions: "Write two lines.", rewardLamports: 1_000n * CENT, deadlineSeconds: 24 * 3_600 });
  const buyer = getTaskDecoder().decode((await world.sandbox.chain.readAccount(job.task))!).creator;
  await eventually(async () => loadState(folder).openClaim?.phase === "claimed", 30_000);
  const [bidder] = await findAgentPda({ agentId: hexToBytes(loadState(folder).agentIdHex!) });
  const [claim] = await findClaimPda({ task: job.task as Address, bidder });
  const open = () => world!.sandbox.market.svm.getAccount(claim).exists;
  const held = await world.balance(buyer);

  world.sandbox.advanceClock(45 * 60);
  await new Promise(resolve => setTimeout(resolve, 600));
  expect(open()).toBe(true);
  if (room === "comes back") {
    away = false;
    await eventually(() => job.delivered(), 30_000);
    return;
  }
  world.sandbox.advanceClock(7 * 60);
  await eventually(async () => loadState(folder).failedJobs.some(row => row.task === job.task && row.claimReleased), 30_000);
  expect(open()).toBe(false);
  expect((await world.wallet.listJobs({ role: "working" }, true)).find(row => row.task === job.task)).toMatchObject({ status: "failed",
    statusText: "Your agent could not do this job: its job room was not ready. It was given back and the deposit came back." });
  const next = await world.sandbox.postOpenJob({ title: "Next", instructions: "Write one line.", rewardLamports: 60n * CENT });
  await eventually(() => next.delivered(), 30_000);
  // Nothing of the deposit went to the buyer, not even long after.
  world.sandbox.advanceClock(26 * 3_600);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(await world.balance(buyer)).toBeLessThanOrEqual(held);
}, 120_000);
