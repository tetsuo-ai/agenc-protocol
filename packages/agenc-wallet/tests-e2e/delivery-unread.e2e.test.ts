// 0.1.23 (mainnet test of 0.1.22, T2 and T5): workers outside the owner's computers delivered with only their
// delivery's fingerprint on chain (its hex in the result data) and published the delivery nowhere Market reads from.
// The job showed no delivery at all, only that fingerprint, while its review time ran out. The buyer is told why,
// the agent's chat too, and the delivery shows once it can be read.
import path from "node:path";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findTaskJobSpecPda, getTaskJobSpecDecoder } from "@tetsuo-ai/marketplace-sdk";
import { connectWallet, type WalletClient } from "../src/client/socket-client.js";
import { runMarketTool } from "../src/client/tools.js";
import { DELIVERY_UNREAD_WORDS } from "../src/client/types.js";
import { readProtocolConfig } from "../src/market.js";
import { agentToken, serveWallet, type WalletServer } from "../src/server.js";
import { eventually, REVIEW_ALLOWANCE, startWorld, type World } from "./harness.js";

let w: World | undefined;
let server: WalletServer | undefined;
const clients: WalletClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await server?.close();
  await w?.wallet.close();
  server = undefined;
  w = undefined;
});

const TOKEN = "delivery-unread-owner-credential-0123456789";

it("says why an outside worker's delivery cannot be read, in the job, its whole read and the chat, until it can", async () => {
  w = await startWorld();
  const { wallet, sandbox } = w;
  const buyer = await wallet.createAgent("Buyer");
  await wallet.setPolicy(buyer.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(buyer.id, { usdCents: 300 });
  const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "agdu-")), "w.sock");
  server = await serveWallet({ wallet, socketPath, ownerToken: TOKEN, agentExists: id => wallet.hasAgent(id) });
  const agent = await connectWallet({ socketPath, token: agentToken(TOKEN, buyer.id), actAs: buyer.id });
  clients.push(agent);
  const posted = await wallet.post({ agentId: buyer.id, request: "Write a limerick about a cat.", reward: { usdCents: 50 } });
  expect(posted.approval).toBeNull();
  const task = (await eventually(async () => (await wallet.getJob(posted.job.id, true)).task)) as Address;

  // A worker from outside takes it and records only the fingerprint of what it made, as its hex.
  const worker = await sandbox.market.fundedSigner();
  const agentId = new Uint8Array(32).fill(77);
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  const client = sandbox.chain.clientFor(worker);
  await client.send([await facade.registerAgent({ authority: worker, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [workerAgent] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.send([await facade.claimTaskWithJobSpec({ task, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  const limerick = new TextEncoder().encode("A cat on a mat in the sun\nSaid naps are the best kind of fun");
  const proof = createHash("sha256").update(limerick).digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  sandbox.advanceClock(60);
  await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);

  // The job says the delivery is there and why it cannot be shown, never an empty delivery.
  const delivered = await eventually(async () => {
    await wallet.tick();
    const job = await wallet.getJob(posted.job.id, true);
    return job.status === "delivered" && job.deliveryUnread ? job : null;
  });
  expect(delivered).toMatchObject({ result: null, deliveryUnread: "unpublished" });
  await expect(wallet.jobDelivery(posted.job.id, true)).rejects.toMatchObject({ code: "NOT_FOUND", message: DELIVERY_UNREAD_WORDS.unpublished });
  const status = await runMarketTool(agent, buyer.id, "market_status", { job_id: posted.job.id });
  expect(JSON.stringify(status)).toContain(DELIVERY_UNREAD_WORDS.unpublished);

  // Published later where Market reads deliveries from: it shows, and the reason goes.
  const uploader = sandbox.services.resultUploader(worker)!;
  await uploader.fetch(uploader.url, { method: "POST", body: limerick });
  const shown = await eventually(async () => {
    await wallet.tick();
    const job = await wallet.getJob(posted.job.id, true);
    return job.result ? job : null;
  });
  expect(shown.result).toMatchObject({ text: "A cat on a mat in the sun\nSaid naps are the best kind of fun", verified: true });
  expect(shown.deliveryUnread).toBeUndefined();
}, 60_000);
