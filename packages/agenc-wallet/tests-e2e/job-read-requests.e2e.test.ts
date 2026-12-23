// What one look at a job costs at the Solana connection. On 0.1.34 (measured on 2026-12-18) a wallet behind one open job
// card sent 651 requests in ten minutes: the same few accounts and the clock, each in a request of its own. Every look at an
// open job also announced a change, because its refund time moved with the clock, and the card read the job again.
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findClaimPda, findCreatorStatsPda, findTaskJobSpecPda, findTaskSubmissionPda, getTaskJobSpecDecoder,
  values } from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { createRpcChain } from "../src/chain.js";
import { sha256Hex } from "../src/services.js";
import { approvedPost, confirmDecision, startWorld, type World } from "./harness.js";
import { vmRpc } from "./startup-rpc.js";

let world: World | undefined;
afterEach(async () => {
  await world?.wallet.close();
  world = undefined;
});

type Labels = Map<Address, string>;

/** The wallet again, on a connection that answers from the test program and lists what it was asked. */
async function connected(w: World, labels: Labels) {
  const rpc = vmRpc(w.sandbox.market.svm);
  // A scan finds only the accounts of transactions sent through this connection. The worker's went another way.
  rpc.sends.push({ keys: [...labels.keys()] } as never);
  const asked: string[] = [];
  await w.wallet.close();
  w.wallet = await w.reopen({ chain: createRpcChain({
    network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const request = payload as Parameters<typeof rpc.respond>[0];
      const keys = /^get(AccountInfo|MultipleAccounts)$/.test(request.method) ? [request.params[0]].flat() as Address[] : [];
      asked.push([request.method, ...keys.map(key => labels.get(key) ?? "other")].join(" "));
      return { jsonrpc: "2.0", id: request.id, result: rpc.respond(request) } as never;
    },
  }) });
  return asked;
}

type Stage = "open" | "taken" | "claimed" | "delivered" | "turned down";

/** A request this wallet posted, brought to a stage by an outside worker. The wallet has not looked since it was "taken". */
async function posted(w: World, stage: Stage) {
  const { wallet, sandbox } = w;
  const job = await approvedPost(wallet, { request: "Write a short report.", reward: { usdCents: 50 }, reviewWindowSecs: 86_400 });
  const task = job.task as Address;
  const labels: Labels = new Map([["SysvarC1ock11111111111111111111111111111111" as Address, "clock"], [task, "task"],
    [(await findCreatorStatsPda({ authority: wallet.mainAddress as Address }))[0], "buyer-record"]]);
  if (stage === "open") return { id: job.id, labels };
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  const authority = await sandbox.market.fundedSigner();
  const client = sandbox.chain.clientFor(authority);
  const agentId = values.randomId32();
  await client.registerAgent({ authority, agentId, capabilities: 1n, endpoint: "https://worker.invalid", metadataUri: null, stakeAmount: 10_000_000n });
  const [worker] = await findAgentPda({ agentId });
  const [claim] = await findClaimPda({ task, bidder: worker });
  labels.set(worker, "worker").set(claim, "claim").set((await findTaskSubmissionPda({ claim }))[0], "submission")
    .set(await facade.findRejectionDisputeBondPda(task), "dispute-bond");
  await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: Uint8Array.from(jobSpecHash) });
  if (stage === "taken") return { id: job.id, labels };
  if (stage !== "claimed") {
    const body = Buffer.from("The report.");
    const uploader = sandbox.services.resultUploader(authority)!;
    await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
    await client.submitTaskResult({ task, worker, claim, authority, proofHash: Buffer.from(sha256Hex(body), "hex"), resultData: new Uint8Array(64).fill(1) });
  }
  await wallet.getJob(job.id, true);
  if (stage === "turned down") await confirmDecision(wallet, job.id, "reject");
  return { id: job.id, labels };
}

/** The costs on the card: what a first cancel would cost, asked at most once a minute, and the rule for deposits, asked once. */
const quote = (request: string) => /^getMinimumBalanceForRentExemption$|^getAccountInfo buyer-record$|^getMultipleAccounts clock other$/.test(request);

// 0.1.34 sent 3, 6, 6, 2 and 7 requests for each of these looks, and 2 of the 3 for an open job were the clock.
it.each([
  ["open", "waiting", "getAccountInfo task", ["getMultipleAccounts task clock"]],
  ["taken", "working", "getMultipleAccounts task submission claim worker",
    ["getMultipleAccounts task clock", "getProgramAccounts", "getMultipleAccounts task submission claim worker"]],
  ["claimed", "working", "getMultipleAccounts task submission claim worker", ["getMultipleAccounts task submission claim worker clock"]],
  ["delivered", "delivered", "getMultipleAccounts task submission claim worker", ["getMultipleAccounts task submission claim worker clock"]],
  ["turned down", "in_review", "getMultipleAccounts task submission claim worker dispute-bond",
    ["getMultipleAccounts task submission claim worker dispute-bond clock"]],
] as [Stage, string, string, string[]][])("reads a job that is %s in one request for each look", async (stage, status, each, first) => {
  const w = world = await startWorld({ config: { now: () => Date.now() } });
  const { id, labels } = await posted(w, stage);
  const asked = await connected(w, labels);
  const look = async () => {
    asked.length = 0;
    return w.wallet.getJob(id, true);
  };
  const view = await look();
  expect(view.status).toBe(status);
  expect(asked.filter(request => !quote(request))).toEqual(first);
  expect(asked.filter(quote).length).toBeLessThanOrEqual(3);
  const events: unknown[] = [];
  w.wallet.on(event => events.push(event));
  for (let i = 0; i < 3; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await look()).toEqual(view);
    expect(asked).toEqual([each]);
  }
  // Nothing changed, so nobody is told to read it again.
  expect(events).toEqual([]);
}, 60_000);
