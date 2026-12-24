// The seller chooses the model for paid jobs, and a dear one asks for more than many open jobs pay. Such a job is left
// alone: the agent goes on looking for jobs, and nothing says that its job room failed.
import { ExecutorBudgetError } from "@tetsuo-ai/agenc-worker";
import { expect, it } from "vitest";
import { CENT, eventually, setEarnWithApproval, startWorld } from "./harness.js";

const TOO_LITTLE = "This job pays too little for the model chosen for paid jobs.";

it("leaves a job that pays too little for the model, says so, and does the next one", async () => {
  const log: string[] = [];
  const { wallet, sandbox } = await startWorld({
    config: { log: line => { log.push(line); } },
    earn: {
      executor: { argv: [process.execPath, "-e", "process.stdout.write('Two lines.')", "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 },
      pollIntervalMs: 100, maxIdlePollIntervalMs: 100,
      checkExecutionReady: async ({ admission }) => {
        if (admission?.firstRoundCents !== undefined && admission.firstRoundCents < 100) throw new ExecutorBudgetError(TOO_LITTLE);
      },
    },
  });
  try {
    const seller = await wallet.createAgent("Seller");
    await wallet.fundAgent(seller.id, { usdCents: 2000 });
    const small = await sandbox.postOpenJob({ title: "Small", instructions: "Write a sentence.", rewardLamports: 50n * CENT });
    const earn = async () => (await wallet.overview()).agents.find(row => row.id === seller.id)!.earn;
    await setEarnWithApproval(wallet, seller.id, true, 10);
    await eventually(async () => (await earn()).lastError !== null);
    expect(await earn()).toMatchObject({ state: "watching", lastError: `Job skipped. ${TOO_LITTLE}` });
    expect(log.filter(line => line.includes(small.task))).toEqual([expect.stringContaining(`earn ${seller.id}: skipped ${small.task}: ${TOO_LITTLE}`)]);

    const dear = await sandbox.postOpenJob({ title: "Dear", instructions: "Write a sentence.", rewardLamports: 400n * CENT });
    await eventually(async () => (await wallet.listJobs({ role: "working" }, true)).some(job => job.task === dear.task && job.status !== "working"), 30_000);
    expect(log.some(line => line.includes("job room not ready"))).toBe(false);
  } finally { await wallet.close(); }
}, 60_000);
