// A job the agent took by itself waits after its claim: the job room is not ready any more, or the buyer's private files do
// not come. While giving it back is free it waits, and in the last minutes of that hour it goes back with its deposit.
import path from "node:path";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda, findClaimPda, getTaskDecoder } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { eventually, setEarnWithApproval, SOL, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = null; });

const RELAY = { async put() { return 1; }, async next() { return null; }, async output() { return null; } };
const PRIVATE = { instructions: "Summarise the attached file.", acceptance: ["Private input handoff v1: " + "a".repeat(64)] };

it.each([
  ["its job room is not ready", false, /its job room was not ready/],
  ["the buyer's private files do not come", true, /the buyer did not send the private files it needs/],
] as const)("gives a claim back in the last minutes of its free hour when %s", async (_why, files, words) => {
  let claimed = false, ready = true;
  world = await startWorld({
    services: base => ({ ...base, exchangeRelay: RELAY as never }),
    earn: { executor: { argv: [process.execPath, "-e", "process.stdout.write('Done.')", "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000, ...(files && { jobRoom: true, isolatedJobRoom: true }) },
      pollIntervalMs: 100, maxIdlePollIntervalMs: 100, checkExecutionReady: async () => { if (!ready) throw new Error("The room could not start."); } },
    chain: base => ({ ...base, clientFor: signer => new Proxy(base.clientFor(signer), { get(target, key) {
      if (key !== "claimTaskWithJobSpec") return Reflect.get(target, key);
      return async (...args: Parameters<typeof target.claimTaskWithJobSpec>) => {
        const receipt = await target.claimTaskWithJobSpec(...args);
        if (!claimed) ready = files;
        claimed = true;
        return receipt;
      };
    } }) }),
  });
  const { wallet, sandbox } = world;
  const agent = await wallet.createAgent("Seller");
  await wallet.fundAgent(agent.id, { lamports: String(SOL) });
  await setEarnWithApproval(wallet, agent.id, true, 10);
  const job = await sandbox.postOpenJob({ title: "First", instructions: "Write one line.", rewardLamports: SOL / 2n, deadlineSeconds: 24 * 3_600, ...(files && { brief: PRIVATE }) });
  await eventually(async () => claimed, 30_000);
  const folder = path.join(world.dataDir, "earn", agent.id);
  const buyer = getTaskDecoder().decode((await sandbox.chain.readAccount(job.task))!).creator;
  const [bidder] = await findAgentPda({ agentId: hexToBytes(loadState(folder).agentIdHex!) }), [claim] = await findClaimPda({ task: job.task, bidder });
  const held = await world.balance(buyer), open = () => sandbox.market.svm.getAccount(claim).exists;
  // It waits as long as that costs nothing.
  sandbox.advanceClock(45 * 60);
  await new Promise(resolve => setTimeout(resolve, 2_000));
  expect({ open: open(), claimed: loadState(folder).openClaim?.phase }).toEqual({ open: true, claimed: "claimed" });
  sandbox.advanceClock(7 * 60);
  await eventually(async () => !open(), 30_000);
  expect(loadState(folder)).toMatchObject({ openClaim: null, failedJobs: [{ task: job.task, claimReleased: true }] });
  expect(await world.balance(buyer)).toBe(held);
  const told = (await wallet.listActivity(50)).find(row => row.text.includes("could not do"));
  expect(told?.text).toMatch(words);
  // It is free for the next job.
  ready = true;
  const next = await sandbox.postOpenJob({ title: "Next", instructions: "Write one line.", rewardLamports: SOL / 2n, deadlineSeconds: 24 * 3_600 });
  await eventually(() => next.delivered(), 30_000);
}, 120_000);
