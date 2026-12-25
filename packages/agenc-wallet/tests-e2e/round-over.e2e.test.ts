// A job whose round is over: the program of a connected agent starts every round anew, so a round that failed or was cut off
// has nothing to go on with. Its claim was kept for most of an hour all the same, with one refusal a minute in the log.
import path from "node:path";
import type { Address } from "@solana/kit";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda, findClaimPda, getTaskDecoder, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { outputAgreementCriterion } from "../src/client/job-exchange.js";
import type { EarnOptions } from "../src/earn.js";
import { SMALL } from "../tests/paid-model.js";
import { CENT, eventually, privateRoomDouble, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = null; });

const TEXT_ONLY = outputAgreementCriterion({ requiredFiles: [], allowTextOnly: true });
/** As the host writes it down: the claim keeps this entry for its rounds. */
const MODEL = { ...SMALL, entry: JSON.stringify({ agent: "claude-code", model: { id: "stand-in" }, first: SMALL.firstCall, ms: SMALL.jobMs }) };

async function seller(script: string) {
  const lines: string[] = [];
  const earn: EarnOptions = {
    executor: { argv: [process.execPath, "-e", script, "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000, isolatedJobRoom: true, reserveRevisionBudget: true },
    roomWork: privateRoomDouble(), checkExecutionReady: async () => {},
    liveRoomState: () => ({ agent: "claude-code", ready: true, coreCommand: null, generation: "one", model: MODEL }),
    pollIntervalMs: 100, maxIdlePollIntervalMs: 100, retryDelayMs: 100 };
  world = await startWorld({ earn, config: { log: line => { lines.push(line); } } });
  const agent = await world.wallet.createAgent("Seller");
  const folder = path.join(world.dataDir, "earn", agent.id);
  await setEarnWithApproval(world.wallet, agent.id, true, 10);
  const post = (title: string) => world!.sandbox.postOpenJob({ title, instructions: "", rewardLamports: 1_000n * CENT, deadlineSeconds: 24 * 3_600,
    brief: { instructions: "Write two lines.", acceptance: [TEXT_ONLY] } });
  const status = async (task: string) => getTaskDecoder().decode((await world!.sandbox.chain.readAccount(task as Address))!).status;
  const claimOf = async (task: string) => {
    const [bidder] = await findAgentPda({ agentId: hexToBytes(loadState(folder).agentIdHex!) });
    return (await findClaimPda({ task: task as Address, bidder }))[0];
  };
  const row = async (task: string) => (await world!.wallet.listJobs({ role: "working" }, true)).find(job => job.task === task);
  return { agentId: agent.id, folder, lines, earn, post, status, claimOf, row };
}

it("gives a job back at once when a connected agent's work failed: the job is open again, the deposit is back, and nothing is said twice", async () => {
  const { folder, lines, post, status, claimOf, row } = await seller(`process.stderr.write("the agent stopped"); process.exit(1)`);
  const before = await post("First");
  await eventually(async () => loadState(folder).failedJobs.some(job => job.task === before.task), 30_000);
  // No clock was moved: this is the first minute of the claim.
  expect(loadState(folder)).toMatchObject({ openClaim: null, failedJobs: [{ task: before.task, attempts: 1, claimReleased: true }] });
  expect(world!.sandbox.market.svm.getAccount(await claimOf(before.task)).exists).toBe(false);
  expect(await status(before.task)).toBe(TaskStatus.Open);
  expect(await row(before.task)).toMatchObject({ status: "failed",
    statusText: "Your agent could not do this job: the program that does the work kept failing. It was given back and the deposit came back." });
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(lines.filter(line => line.includes(before.task) && line.includes("gave up"))).toHaveLength(1);
  expect(lines.filter(line => line.includes("verified model allowance"))).toEqual([]);
  expect(await status(before.task)).toBe(TaskStatus.Open);
}, 60_000);

it("gives a job back with the next start when the wallet ended while a connected agent worked on it", async () => {
  const { folder, lines, post, status, row } = await seller(`setInterval(() => {}, 1000)`);
  const job = await post("Long");
  await eventually(async () => loadState(folder).openClaim?.modelBudget?.remainingCents === 0, 30_000);
  await world!.wallet.close();
  expect(loadState(folder)).toMatchObject({ openClaim: { task: job.task, phase: "claimed" }, failedJobs: [] });
  world!.wallet = await world!.reopen();
  await eventually(async () => loadState(folder).failedJobs.some(entry => entry.task === job.task), 30_000);
  expect(loadState(folder)).toMatchObject({ openClaim: null, consecutiveFailures: 0, failedJobs: [{ task: job.task, claimReleased: true }] });
  expect(await status(job.task)).toBe(TaskStatus.Open);
  expect((await row(job.task))?.statusText).toBe("Your agent could not do this job: the work was cut off before it was finished. It was given back and the deposit came back.");
  expect(lines.filter(line => line.includes("verified model allowance"))).toEqual([]);
}, 60_000);
