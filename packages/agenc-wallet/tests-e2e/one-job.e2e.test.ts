import path from "node:path";
import { expect, it } from "vitest";
import { loadState, saveState } from "@tetsuo-ai/agenc-worker";
import { getTaskDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { CENT, eventually, setEarnWithApproval, startWorld } from "./harness.js";
import { earnOptions } from "../src/earn-bootstrap.js";

it("pays only for the selected public task, even with identical competing briefs and no refill", async () => {
  const world = await startWorld();
  let wallet = world.wallet;
  const { sandbox } = world;
  try {
    const agent = await wallet.createAgent("Local pilot");
    await wallet.fundAgent(agent.id, { usdCents: 2000 });
    await wallet.setPolicy(agent.id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 0, perDayCents: 500 } });
    const brief = {title: "Write a greeting", instructions: "Write one friendly line."};
    const rewardLamports = 50n * CENT;
    const other = await sandbox.postOpenJob({ ...brief, rewardLamports });
    const selected = await sandbox.postOpenJob({ ...brief, rewardLamports });
    const task = getTaskDecoder().decode((await sandbox.chain.readAccount(selected.task))!);
    const oneJob = {
      task: selected.task, worker: agent.address, buyer: task.creator, rewardLamports: rewardLamports.toString(),
      specHash: (await values.canonicalJobSpecHash(brief)).hex, generation: Buffer.from(task.reserved).readBigUInt64LE(3).toString(),
      expiresAt: Date.now() + 60_000,
    };
    const earn = {
      ...earnOptions({ ownerToken: "unused", unlockSecret: "unused", earn: {
        oneJob, executor: { mode: "sandboxed", argv: [process.execPath, "-e", "process.stdout.write('Welcome to our street!')", "{prompt}"],
          readiness: { argv: [process.execPath, "-e", "process.exit(0)"] }, timeoutMs: 10000 },
      } }),
      pollIntervalMs: 150,
    };
    await wallet.close();
    wallet = await world.reopen({ earn });
    await setEarnWithApproval(wallet, agent.id, true, 1);
    await eventually(() => selected.delivered(), 20000);
    await selected.approve();
    await eventually(async () => (await wallet.overview()).agents[0]?.earn.jobsDone === 1, 20000);
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(await other.delivered()).toBeFalsy();
    const jobs = await wallet.listJobs({role:"working"}, true);
    expect(jobs.map(j => [j.task, j.status])).toEqual([[selected.task, "paid"]]);
    expect((await wallet.overview()).agents[0]?.earned.lamports).toBe(String(rewardLamports * 95n / 100n));
    // Starting the same wallet without its selection must not opt it into other offers.
    await wallet.close();
    const { oneJob: _selection, ...unrestricted } = earn;
    wallet = await world.reopen({ earn: unrestricted });
    await new Promise(resolve => setTimeout(resolve, 1400));
    expect((await wallet.overview()).agents[0]?.earn.enabled).toBe(true);
    expect(await other.delivered()).toBeFalsy();
    expect((await wallet.listJobs({role:"working"}, true)).map(j => j.task)).toEqual([selected.task]);
  } finally { await wallet.close(); }
}, 50000);

it("goes on with the delivered job after a restart without its selection when the buyer asks for changes", async () => {
  const world = await startWorld();
  let wallet = world.wallet;
  const { sandbox } = world;
  try {
    const agent = await wallet.createAgent("Local pilot");
    await wallet.fundAgent(agent.id, { usdCents: 2000 });
    const brief = {title: "Write a greeting", instructions: "Write one friendly line."};
    const selected = await sandbox.postOpenJob({ ...brief, rewardLamports: 50n * CENT });
    const task = getTaskDecoder().decode((await sandbox.chain.readAccount(selected.task))!);
    const earn = {
      executor: { mode: "sandboxed" as const, argv: [process.execPath, "-e", "process.stdout.write('Welcome to our street!')", "{prompt}"],
        envAllowlist: [], timeoutMs: 10000 },
      checkExecutionReady: async () => {}, pollIntervalMs: 150,
    };
    await wallet.close();
    wallet = await world.reopen({ earn: { ...earn, oneJob: {
      task: selected.task, worker: agent.address, buyer: task.creator, rewardLamports: String(50n * CENT),
      specHash: (await values.canonicalJobSpecHash(brief)).hex, generation: "0", expiresAt: Date.now() + 60_000,
    } } });
    await setEarnWithApproval(wallet, agent.id, true, 1);
    await eventually(() => selected.delivered(), 20000);
    // The marketplace shows a delivery a moment before the worker's journal does.
    const dir = path.join(world.dataDir, "earn", agent.id);
    await eventually(async () => loadState(dir).submissions.length === 1);
    await wallet.close();
    // A worker that runs takes the changes up at once. One that starts reads them two minutes after it delivered.
    await selected.requestChanges();
    const journal = loadState(dir);
    journal.submissions[0]!.submittedAt = new Date(Date.now() - 300_000).toISOString();
    saveState(dir, journal);
    const other = await sandbox.postOpenJob({ ...brief, rewardLamports: 50n * CENT });
    wallet = await world.reopen({ earn });
    await eventually(async () => loadState(dir).openClaim?.revisionSubmissionCount === 1, 10000);
    expect(loadState(dir).openClaim).toMatchObject({ task: selected.task });
    expect(await other.delivered()).toBeFalsy();
  } finally { await wallet.close(); }
}, 50000);
