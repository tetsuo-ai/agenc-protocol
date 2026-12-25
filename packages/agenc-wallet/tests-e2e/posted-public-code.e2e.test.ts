// A posted job about the code of one public repository. The host's job program puts that code into its closed room, for an
// order and for a posted job alike, so the job needs no network. A job that needs more than the code is left alone.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { outputAgreementCriterion } from "../src/client/job-exchange.js";
import { CENT, eventually, privateRoomDouble, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = null; });

const TEXT_ONLY = outputAgreementCriterion({ requiredFiles: [], allowTextOnly: true });
const CODE = "https://github.com/octo/hello", OFFLINE = "This job requires internet access. The room is offline.";

/** A seller whose job program is started as the host starts its own (`job`), or is another one. It keeps what it was asked. */
async function seller(kind: "job" | "other", { picks = false, work = `process.stdout.write("Three problems in the parser.");` } = {}) {
  const lines: string[] = [], dir = mkdtempSync(path.join(tmpdir(), "agenc-posted-code-")), runs = mkdtempSync(path.join(tmpdir(), "agenc-posted-runs-"));
  const program = path.join(dir, "room.mjs");
  writeFileSync(program, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(runs)} + "/" + Date.now(), process.argv.at(-1)); ${work}`);
  world = await startWorld({ config: { log: line => { lines.push(line); } }, earn: {
    executor: { argv: [process.execPath, program, kind, path.join(dir, "{agent}"), "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000, isolatedJobRoom: true, jobRoom: true },
    roomWork: privateRoomDouble(), checkExecutionReady: async () => {}, chosenRoomEnabled: () => picks, pollIntervalMs: 100, maxIdlePollIntervalMs: 100, retryDelayMs: 100 } });
  const agent = await world.wallet.createAgent("Seller"), folder = path.join(world.dataDir, "earn", agent.id);
  if (picks) world.wallet.chooseWork(agent.id, true);
  await setEarnWithApproval(world.wallet, agent.id, true, 10);
  return {
    agentId: agent.id,
    post: (instructions: string) => world!.sandbox.postOpenJob({ title: "Code review", instructions: "", rewardLamports: 1_000n * CENT, deadlineSeconds: 24 * 3_600, brief: { instructions, acceptance: [TEXT_ONLY] } }),
    leftAlone: (task: string) => eventually(async () => lines.some(line => line.includes(task) && line.includes(OFFLINE)), 30_000),
    delivered: (task: string) => eventually(async () => loadState(folder).submissions.some(row => row.task === task), 30_000),
    asked: () => readdirSync(runs).map(name => readFileSync(path.join(runs, name), "utf8")),
    state: () => loadState(folder),
  };
}

it("takes and delivers a posted review of public code, and leaves one alone that needs the internet for anything else", async () => {
  const { post, leftAlone, delivered, asked, state } = await seller("job");
  const others = [await post(`Review ${CODE} and compare it with https://github.com/octo/other.`), await post(`Review ${CODE}. Run npm install and then its tests.`)];
  for (const job of others) await leftAlone(job.task);
  const review = await post(`Review the repository ${CODE} and list the three worst problems.`);
  await delivered(review.task);
  expect(asked()).toHaveLength(1);
  // The program gets the link in the buyer's own words, which is where it looks for the code.
  expect(asked()[0]).toContain(`Review the repository ${CODE} and list the three worst problems.`);
  expect(state()).toMatchObject({ openClaim: null, failedJobs: [] });
  expect(state().submissions.map(row => row.task)).toEqual([review.task]);
}, 90_000);

it("gives the job back with its deposit when the code cannot be had: too large, gone or not public", async () => {
  // How the host's job program ends then (`ORDER_INPUT_EXIT`), before it asks a model.
  const { post, asked, state } = await seller("job", { work: "process.exitCode = 66;" });
  const { task } = await post(`Review the repository ${CODE} and list the three worst problems.`);
  await eventually(async () => state().failedJobs.some(job => job.task === task), 30_000);
  expect(asked()).toHaveLength(1);
  expect(state()).toMatchObject({ openClaim: null, submissions: [], consecutiveFailures: 0, failedJobs: [{ task, attempts: 1, claimReleased: true }] });
  expect((await world!.wallet.listJobs({ role: "working" }, true)).find(job => job.task === task)?.statusText)
    .toBe("Your agent could not do this job: something that the order names could not be read. It was given back and the deposit came back.");
}, 90_000);

it("leaves such a job alone where the job program is not the host's own", async () => {
  const { post, leftAlone, asked, state } = await seller("other");
  await leftAlone((await post(`Review the repository ${CODE} and list the three worst problems.`)).task);
  expect(asked()).toEqual([]);
  expect(state()).toMatchObject({ openClaim: null, submissions: [], failedJobs: [] });
}, 90_000);

it("says the same in the list that a person picks from", async () => {
  const { agentId, post } = await seller("job", { picks: true });
  const review = await post(`Review the repository ${CODE} and list the three worst problems.`), more = await post(`Review ${CODE} and fix its issue #12.`);
  await world!.wallet.fundAgent(agentId, { usdCents: 3_000 });
  const listed = await eventually(async () => {
    const { jobs } = await world!.wallet.openWork(agentId);
    return jobs.length === 2 && jobs;
  }, 30_000);
  expect(Object.fromEntries(listed.map(job => [job.task, job.offlineBlocker]))).toEqual({ [review.task]: null, [more.task]: OFFLINE });
}, 90_000);
