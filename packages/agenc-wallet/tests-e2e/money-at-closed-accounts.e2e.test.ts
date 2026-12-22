// The marketplace closes a claim and a delivery when a job ends, and their addresses follow from public data. Anybody may
// send money there, before they are used or after they are closed. A worker reads such an address as what it is, no record,
// and goes on with its next job.
import path from "node:path";
import { lamports, type Address } from "@solana/kit";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda, findClaimPda, findTaskSubmissionPda } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import type { AgencWallet } from "../src/wallet.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null, again: AgencWallet | null = null;
afterEach(async () => { await again?.close().catch(() => {}); await world?.wallet.close().catch(() => {}); again = world = null; });

/** The least the network lets an address without data hold. */
const LEAST = lamports(890_880n);
/** Fails the job that asks for it, and does any other. */
const PROGRAM = "if (process.argv.some(part => part.includes('Fail this'))) setTimeout(() => process.exit(3), 600); else process.stdout.write('Finished work.')";
const start = () => startWorld({ earn: { executor: { argv: [process.execPath, "-e", PROGRAM, "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 },
  pollIntervalMs: 100, maxIdlePollIntervalMs: 100, retryDelayMs: 300 } });

async function seller() {
  const agent = await world!.wallet.createAgent("Seller");
  await setEarnWithApproval(world!.wallet, agent.id, true, 10);
  const folder = path.join(world!.dataDir, "earn", agent.id);
  const addresses = async (task: Address) => {
    const [bidder] = await findAgentPda({ agentId: hexToBytes(loadState(folder).agentIdHex!) });
    const [claim] = await findClaimPda({ task, bidder });
    return { claim, submission: (await findTaskSubmissionPda({ claim }))[0] };
  };
  return { folder, addresses };
}
const job = (title: string, instructions: string) => world!.sandbox.postOpenJob({ title, instructions, rewardLamports: 60n * CENT });

it("books a payment and takes the next job when the closed claim's address holds money", async () => {
  world = await start();
  const { folder, addresses } = await seller();
  const { svm } = world.sandbox.market;
  const first = await job("First", "Write a line.");
  await eventually(() => first.delivered(), 30_000);
  const { claim, submission } = await addresses(first.task);
  await world.wallet.close();
  await first.approve();
  for (const closed of [claim, submission]) { expect(svm.getAccount(closed).exists).toBe(false); svm.airdrop(closed, LEAST); }
  again = await world.reopen();
  const second = await job("Second", "Write another line.");
  await eventually(() => second.delivered(), 30_000);
  expect(loadState(folder).submissions.find(row => row.task === first.task)).toMatchObject({ settled: true, outcome: "accepted" });
}, 120_000);

it("gives up a failing job and takes the next one when the address of its delivery holds money", async () => {
  world = await start();
  const { folder, addresses } = await seller();
  const { svm } = world.sandbox.market;
  const first = await job("First", "Fail this one.");
  const { claim, submission } = await eventually(async () => {
    const keys = await addresses(first.task).catch(() => null);
    return keys && svm.getAccount(keys.claim).exists ? keys : null;
  }, 30_000);
  svm.airdrop(submission, LEAST);
  await eventually(async () => loadState(folder).failedJobs.some(row => row.task === first.task && row.claimReleased), 30_000);
  expect(svm.getAccount(claim).exists).toBe(false);
  const second = await job("Second", "Write another line.");
  await eventually(() => second.delivered(), 30_000);
}, 120_000);
