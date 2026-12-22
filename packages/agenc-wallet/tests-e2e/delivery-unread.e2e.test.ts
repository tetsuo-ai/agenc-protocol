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
import { facade, findAgentPda, findTaskJobSpecPda, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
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

// 0.1.23: the review deadline of such a delivery would pay its worker for nothing. Near the end of its review time,
// while the wallet runs, it is sent back once with a plain public note, for one network fee; never one that can be
// read, nor one only unreachable for now (it may be read in time), nor twice.
const UNREAD_NOTE = "Nothing was uploaded for this delivery, only its fingerprint. Upload it to be paid.";
const UNREAD_NOTICE = "Asked for changes by itself: nothing was uploaded for this delivery, only its fingerprint, and it was about to be paid.";

/** A request posted from the main balance, taken by a worker from outside that records only its delivery's fingerprint. */
async function fingerprintOnly(world: World, reviewWindowSecs: number, published: boolean) {
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({ request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 }, reviewWindowSecs });
  const posted = await wallet.decideApproval(approval!.id, true);
  const task = posted.task as Address;
  const worker = await sandbox.market.fundedSigner();
  const agentId = new Uint8Array(32).fill(78);
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  const client = sandbox.chain.clientFor(worker);
  await client.send([await facade.registerAgent({ authority: worker, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [workerAgent] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.send([await facade.claimTaskWithJobSpec({ task, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  const couplet = new TextEncoder().encode("The moon leans close to hear the sea\nAnd hums along in silver key");
  const proof = createHash("sha256").update(couplet).digest();
  const publish = async () => {
    const uploader = sandbox.services.resultUploader(worker)!;
    await uploader.fetch(uploader.url, { method: "POST", body: couplet });
  };
  if (published) await publish();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  sandbox.advanceClock(60);
  await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  const delivered = await eventually(async () => {
    await wallet.tick();
    const job = await wallet.getJob(posted.id, true);
    return job.status === "delivered" && (job.result || job.deliveryUnread) ? job : null;
  });
  return { delivered, publish, balances: () => Promise.all([wallet.mainAddress, worker.address].map(world.balance)) };
}

// Review of 0.1.24: with 121 s left, a change request handed to the network in its last second lost its confirmation
// when that second ran out. Only the hand-over has to be in time; once out, it is confirmed as any other send.
it("keeps confirming a change request handed to the network just before its landing time ran out", async () => {
  let slow = 0;
  const log: string[] = [];
  w = await startWorld({ config: { log: line => log.push(line) }, transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
    const result = await base.sendAndConfirm(tx, guard);
    if (slow > 0) await new Promise(resolve => setTimeout(resolve, slow));
    return result;
  } }) });
  const { wallet, sandbox } = w;
  const { delivered, balances } = await fingerprintOnly(w, 3 * 3600, false);
  const before = await balances();
  sandbox.advanceClock(delivered.autoApproveAt! / 1000 - await sandbox.chain.clusterTime() - 121);
  slow = 2_500;
  await wallet.tick();
  slow = 0;
  expect(log.filter(line => line.includes("automatic change request"))).toEqual([]);
  expect(await wallet.getJob(delivered.id, true)).toMatchObject({ status: "changes_requested", requiredFileNotice: UNREAD_NOTICE });
  expect(await balances()).toEqual([before[0]! - sandbox.chain.transferFeeLamports, before[1]]);
}, 90_000);

// Review of 0.1.24: a change request's last check read the delivery, then the clock, so a delivery published while
// the clock was read was still sent back. The clock comes first now, then the delivery, then the blockhash.
it("reads the clock before the delivery in a change request's last check, right before its blockhash", async () => {
  const events: string[] = [];
  let posted = false;
  w = await startWorld({
    chain: base => ({ ...base, clusterTime: async () => {
      if (posted) events.push("clock");
      return base.clusterTime();
    } }),
    services: base => ({ ...base,
      postChangeRequest: async (...args) => {
        await base.postChangeRequest!(...args);
        posted = true;
      },
      fetchResult: input => {
        if (posted) events.push("delivery");
        return base.fetchResult(input);
      } }),
    transport: base => ({ ...base, getLatestBlockhash: () => {
      if (posted) events.push("blockhash");
      return base.getLatestBlockhash();
    } }),
  });
  const { wallet, sandbox } = w;
  const { delivered } = await fingerprintOnly(w, 3 * 3600, false);
  sandbox.advanceClock(delivered.autoApproveAt! / 1000 - await sandbox.chain.clusterTime() - (2 * 3600 - 60));
  await wallet.tick();
  expect(await wallet.getJob(delivered.id, true)).toMatchObject({ status: "changes_requested", requiredFileNotice: UNREAD_NOTICE });
  const at = events.indexOf("blockhash");
  expect(events.slice(at - 2, at + 1)).toEqual(["clock", "delivery", "blockhash"]);
}, 90_000);

it.each(["unpublished", "readable", "unreachable"] as const)("asks for changes by itself once, near the end of its review time, only for a delivery nothing can be read for (%s)", async kind => {
  w = await startWorld(kind !== "unreachable" ? {} : { services: base => ({ ...base,
    fetchResult(input) {
      input.onMiss?.("unreachable");
      return Promise.resolve(null);
    } }) });
  const { wallet, sandbox } = w;
  const { delivered, balances } = await fingerprintOnly(w, 3 * 3600, kind === "readable");
  expect(delivered.deliveryUnread).toBe(kind === "readable" ? undefined : kind);
  const before = await balances();

  // Hours before its end, nothing is sent: the provider may still publish it, and the person may still decide.
  await wallet.tick();
  expect((await wallet.getJob(delivered.id, true)).status).toBe("delivered");
  expect(await balances()).toEqual(before);

  // Less than two hours left.
  sandbox.advanceClock(delivered.autoApproveAt! / 1000 - await sandbox.chain.clusterTime() - (2 * 3600 - 60));
  await wallet.tick();
  await wallet.tick();
  const watched = await wallet.getJob(delivered.id, true);
  if (kind !== "unpublished") {
    expect(watched.status).toBe("delivered");
    expect(watched.requiredFileNotice).toBeUndefined();
    expect(await balances()).toEqual(before);
    return;
  }
  expect(watched).toMatchObject({ status: "changes_requested", requiredFileNotice: UNREAD_NOTICE, autoApproveAt: null });
  const record = await wallet.reviewRecord(delivered.id);
  expect(record.entries.filter(entry => entry.action === "change")).toEqual([expect.objectContaining({ note: UNREAD_NOTE })]);
  expect(await balances()).toEqual([before[0]! - sandbox.chain.transferFeeLamports, before[1]]);
  expect((await wallet.listActivity()).filter(item => item.text === UNREAD_NOTICE)).toHaveLength(1);

  // Once: past the deadline it would have paid by, nothing more is sent and nothing is paid.
  sandbox.advanceClock(2 * 3600);
  await wallet.tick();
  await wallet.tick();
  expect((await wallet.getJob(delivered.id, true)).status).toBe("changes_requested");
  expect(await balances()).toEqual([before[0]! - sandbox.chain.transferFeeLamports, before[1]]);
  expect((await wallet.listActivity()).filter(item => item.text === UNREAD_NOTICE)).toHaveLength(1);
}, 90_000);

// Only the checks of the quote say that an order has private files. A published text that names some changes nothing: the
// delivery is read, and one nobody can read is sent back, as for any public order.
it.each([false, true])("handles a public order as one when its published text names private files (delivery published: %s)", async published => {
  w = await startWorld({ services: base => ({ ...base, async publishJobSpec(input) {
    const { spec } = await base.publishJobSpec(input);
    const named = { ...spec, privateInputs: { version: 1, required: true, commitment: "ab".repeat(32) } };
    const hashHex = (await values.canonicalJobSpecHash(named)).hex;
    // The practice store keeps any text under its fingerprint.
    return { spec: named, hashHex, uri: (await base.publishListing({ spec: named, specHashHex: hashHex, signer: input.signer }))! };
  } }) });
  const { wallet, sandbox } = w;
  const { delivered } = await fingerprintOnly(w, 3 * 3600, published);
  if (published) {
    expect(delivered.result).toMatchObject({ verified: true, text: expect.stringContaining("The moon leans close") });
    expect((await wallet.jobDelivery(delivered.id, true)).text).toContain("The moon leans close");
    expect((await wallet.reviewRecord(delivered.id)).quote).toMatchObject({ canPay: true });
    return;
  }
  expect(delivered.deliveryUnread).toBe("unpublished");
  sandbox.advanceClock(delivered.autoApproveAt! / 1000 - await sandbox.chain.clusterTime() - (2 * 3600 - 60));
  await wallet.tick();
  await wallet.tick();
  expect(await wallet.getJob(delivered.id, true)).toMatchObject({ status: "changes_requested", requiredFileNotice: UNREAD_NOTICE });
}, 90_000);

// A review time shorter than the margin: a delivery recorded a moment ago may still be on its way, so it is sent back
// only once it stayed unreadable a while.
it("gives a delivery recorded a moment ago a while to be published before asking for changes by itself", async () => {
  w = await startWorld();
  const { wallet, sandbox } = w;
  const { delivered, balances } = await fingerprintOnly(w, 30 * 60, false);
  const before = await balances();
  await wallet.tick();
  await wallet.tick();
  expect((await wallet.getJob(delivered.id, true)).status).toBe("delivered");
  expect(await balances()).toEqual(before);
  sandbox.advanceClock(11 * 60);
  await wallet.tick();
  await wallet.tick();
  expect(await wallet.getJob(delivered.id, true)).toMatchObject({ status: "changes_requested", requiredFileNotice: UNREAD_NOTICE });
  expect(await balances()).toEqual([before[0]! - sandbox.chain.transferFeeLamports, before[1]]);
}, 90_000);
