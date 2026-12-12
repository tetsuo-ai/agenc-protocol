// 0.1.22 K (owner's real-money test, 2026-12-02): on the Mac the seller's "Yes, dispute it"
// published its evidence, then the send failed with "The dispute was not sent. The network could not
// be reached." Nothing went out, yet the job only said "The decision has not been confirmed." and the
// dispute could not be tried again. A decision known not sent (no transaction handed to the network,
// or one that can no longer land) now says so, keeps its note and files, and goes again once, with
// the evidence it already published. A decision whose outcome is unknown is still checked first.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getSignatureFromTransaction, type Address } from "@solana/kit";
import { getTaskSubmissionDiscriminatorBytes, lighthouse } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { WalletError } from "../src/errors.js";
import type { WalletState } from "../src/store.js";
import { confirmDecision, eventually, REVIEW_ALLOWANCE, setEarnWithApproval, startWorld, type World } from "./harness.js";

let w: World | null = null;
afterEach(async () => { await w?.wallet.close(); w = null; });
const state = () => JSON.parse(readFileSync(path.join(w!.dataDir, "state.json"), "utf8")) as WalletState;
const charges = (agentId: string) => state().agents[agentId]!.refills.filter(row => row.id?.startsWith("review:")).map(row => row.lamports);
const unreachable = () => new WalletError("NETWORK", "The network could not be reached. Try again in a moment.");
const EARN = { executor: { argv: [process.execPath, "-e", "process.stdout.write('Done work.')", "{prompt}"],
  mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30_000 }, pollIntervalMs: 150 };

/** The buyer turns down the seller agent's delivery; both agents are this wallet's. */
async function turnedDown() {
  const { wallet } = w!;
  const buyer = await wallet.createAgent("Buyer");
  const seller = await wallet.createAgent("My assistant");
  await wallet.setPolicy(buyer.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
  await wallet.setPolicy(seller.id, { askAboveCents: 1000, refill: { enabled: true, topUpToCents: 1, perDayCents: 3000 } });
  await wallet.fundAgent(buyer.id, { usdCents: 500 });
  await setEarnWithApproval(wallet, seller.id, true, 10);
  const { job } = await wallet.post({ agentId: buyer.id, request: "Write one line.", reward: { usdCents: 50 } });
  await eventually(async () => (await wallet.getJob(job.id, true)).result?.text === "Done work.", 60_000);
  await confirmDecision(wallet, job.id, "reject", "The line is missing a rhyme.");
  const sellerJob = (await wallet.listJobs({ role: "working", agentId: seller.id }, true))[0]!;
  await wallet.fundAgent(seller.id, { usdCents: 200 });
  return { seller, sellerJob };
}

it("sends a dispute that failed after its evidence was published again, once, with the same evidence", async () => {
  const net = { seller: "", down: false, posts: 0 };
  w = await startWorld({
    earn: EARN,
    // The send reads the seller's balance last, right before it signs: the network is gone by then.
    chain: base => ({ ...base, async getBalance(account: Address) {
      if (net.down && account === net.seller) throw unreachable();
      return base.getBalance(account);
    } }),
    services: services => ({ ...services, async postChangeRequest(envelope, signer) {
      await services.postChangeRequest!(envelope, signer);
      if (envelope.role === "worker") net.down = ++net.posts === 1;
    } }),
  });
  const { seller, sellerJob } = await turnedDown();
  net.seller = seller.address;
  const held = (await w.wallet.reviewRecord(sellerJob.id)).quote!;
  expect(held.actions).toEqual(["dispute"]);
  const note = "The brief asked for no rhyme.";
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", note, [], seller.id);
  const before = await w.balance(seller.address);
  const failed = await w.wallet.confirmReview(sellerJob.id, draft, true).then(() => null, (cause: unknown) => cause as WalletError);
  net.down = false;
  expect(failed).toMatchObject({ code: "NETWORK" });
  expect(failed!.message).toMatch(/^The verified evidence is public\..* The dispute was not sent\. The network could not be reached\./);
  expect(await w.balance(seller.address)).toBe(before);
  const evidence = state().reviewIntents![sellerJob.id]!.published!;
  expect(evidence).toHaveLength(1);
  expect(state().reviewIntents![sellerJob.id]!.receipt).toBeUndefined();

  // Market and the wallet start again, as on the owner's Mac: the job says the dispute was not sent,
  // still offers it, and has the words that were published.
  await w.wallet.close();
  w.wallet = await w.reopen();
  // Time passed and its terms changed meanwhile (here the agent's daily amount): the evidence is still the one published.
  w.clock.now += 3_600_000;
  await w.wallet.setPolicy(seller.id, { askAboveCents: 1000, refill: { enabled: true, topUpToCents: 1, perDayCents: 2900 } });
  const record = await w.wallet.reviewRecord(sellerJob.id);
  expect(record.publication).toMatchObject({ action: "dispute", confirmed: false, notSent: true, hashes: evidence, published: evidence,
    review: { note, attachments: [] } });
  expect(record.publication!.signature).toBeUndefined();
  expect(record.quote!.actions).toEqual(["dispute"]);
  expect(record.quote!.id).not.toBe(held.id);
  expect((await w.wallet.getJob(sellerJob.id, true)).canDispute).toBe(true);
  // The words are kept with the decision, so they come back after a restart without the network.
  expect(state().reviewIntents![sellerJob.id]!.review).toEqual({ note, attachments: [] });

  // The person tries again from Market with those words and the terms read now: it goes out once.
  await w.wallet.confirmReview(sellerJob.id, { action: "dispute", quoteId: record.quote!.id,
    note: record.publication!.review!.note, attachments: record.publication!.review!.attachments }, true);
  // The words go up again with the new send (the store takes the same bytes without a write); one send goes on-chain.
  expect(net.posts).toBe(2);
  expect(before - await w.balance(seller.address)).toBe(BigInt(held.disputeTotal.lamports));
  expect(charges(seller.id)).toEqual([held.disputeTotal.lamports]);
  const after = await w.wallet.reviewRecord(sellerJob.id);
  expect(after.entries.filter(entry => entry.action === "dispute")).toEqual([expect.objectContaining({ hash: evidence[0], note })]);
  expect(after.publication).toMatchObject({ action: "dispute", confirmed: true });
  expect(after.publication!.notSent).toBeUndefined();
  expect(after.publication!.review).toBeUndefined();

  // Never a second dispute: no terms offer one, and the same yes moves nothing.
  expect(after.quote?.actions.includes("dispute") ?? false).toBe(false);
  await expect(w.wallet.confirmReview(sellerJob.id, { ...draft, quoteId: record.quote!.id }, true)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  expect(charges(seller.id)).toHaveLength(1);
  expect(before - await w.balance(seller.address)).toBe(BigInt(held.disputeTotal.lamports));
}, 120_000);

it("reads the words of a dispute saved before they were kept back from its public evidence", async () => {
  const net = { seller: "", down: false };
  w = await startWorld({
    earn: EARN,
    chain: base => ({ ...base, async getBalance(account: Address) {
      if (net.down && account === net.seller) throw unreachable();
      return base.getBalance(account);
    } }),
    services: services => ({ ...services, async postChangeRequest(envelope, signer) {
      await services.postChangeRequest!(envelope, signer);
      if (envelope.role === "worker") net.down = true;
    } }),
  });
  const { seller, sellerJob } = await turnedDown();
  net.seller = seller.address;
  const note = "The brief asked for no rhyme.";
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", note, [], seller.id);
  await expect(w.wallet.confirmReview(sellerJob.id, draft, true)).rejects.toMatchObject({ code: "NETWORK" });
  net.down = false;
  // As a 0.1.22 wallet saved it: the fingerprints only.
  await w.wallet.close();
  const file = path.join(w.dataDir, "state.json");
  const saved = JSON.parse(readFileSync(file, "utf8")) as WalletState;
  delete saved.reviewIntents![sellerJob.id]!.review;
  (await import("node:fs")).writeFileSync(file, JSON.stringify(saved));
  w.wallet = await w.reopen();
  const terms = await w.wallet.reviewRecord(sellerJob.id, undefined, { termsOnly: true });
  expect(terms.publication).toMatchObject({ notSent: true });
  expect(terms.publication!.review).toBeUndefined();
  const record = await w.wallet.reviewRecord(sellerJob.id);
  expect(record.publication).toMatchObject({ action: "dispute", notSent: true, review: { note, attachments: [] } });
}, 120_000);

it("checks a dispute whose outcome is unknown before anything else, and sends it at most once", async () => {
  const hold = new Set<string>();
  const net = { drop: false, sends: 0 };
  w = await startWorld({
    earn: EARN,
    // The status of a dispute whose acknowledgement never came stays unknown until the hold ends.
    chain: base => ({ ...base, reviewSendOutcome: async receipt => hold.has(receipt.signature) ? "pending" : base.reviewSendOutcome!(receipt) }),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      if (net.drop) {
        net.drop = false;
        hold.add(getSignatureFromTransaction(tx));
        throw new Error("fetch failed");
      }
      net.sends += 1;
      return base.sendAndConfirm(tx, guard);
    } }),
  });
  const { seller, sellerJob } = await turnedDown();
  const held = (await w.wallet.reviewRecord(sellerJob.id)).quote!;
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", "The brief asked for no rhyme.", [], seller.id);
  const before = await w.balance(seller.address);
  const sends = net.sends;
  net.drop = true;
  await expect(w.wallet.confirmReview(sellerJob.id, draft, true)).rejects.toThrow(/Check the review transaction in the job record/);
  const signature = [...hold][0]!;
  const unknown = await w.wallet.reviewRecord(sellerJob.id);
  expect(unknown.publication).toMatchObject({ action: "dispute", confirmed: false, signature });
  expect(unknown.publication!.notSent).toBeUndefined();
  expect(unknown.publication!.review).toBeUndefined();
  // Tried again while it may still land: refused before anything is sent.
  await expect(w.wallet.confirmReview(sellerJob.id, draft, true)).rejects.toMatchObject({ code: "NETWORK" });
  expect(net.sends).toBe(sends);
  expect(await w.balance(seller.address)).toBe(before);
  // An absent status alone cannot release the charge while the blockhash is still valid.
  hold.clear();
  expect((await w.wallet.reviewRecord(sellerJob.id)).publication?.signature).toBe(signature);
  w.sandbox.market.expireBlockhash();
  const record = await w.wallet.reviewRecord(sellerJob.id);
  expect(record.publication).toMatchObject({ action: "dispute", confirmed: false, notSent: true });
  expect(record.publication!.signature).toBeUndefined();
  expect(charges(seller.id)).toEqual([]);
  await w.wallet.confirmReview(sellerJob.id, { ...draft, quoteId: record.quote!.id }, true);
  expect(net.sends).toBe(sends + 1);
  expect(before - await w.balance(seller.address)).toBe(BigInt(held.disputeTotal.lamports));
  expect(charges(seller.id)).toEqual([held.disputeTotal.lamports]);
  expect((await w.wallet.reviewRecord(sellerJob.id)).entries.filter(entry => entry.action === "dispute")).toHaveLength(1);
}, 120_000);

it.each(["reject", "change"] as const)("sends a %s that failed after its evidence was published again, once, with the same evidence", async action => {
  const net = { down: false, posts: 0, failures: 0 };
  w = await startWorld({
    services: services => ({ ...services, async postChangeRequest(envelope, signer) {
      await services.postChangeRequest!(envelope, signer);
      if (envelope.role === "buyer") net.down = ++net.posts === 1;
    } }),
    transport: base => ({ ...base, async getLatestBlockhash() {
      if (net.down) { net.down = false; net.failures += 1; throw unreachable(); }
      return base.getLatestBlockhash();
    } }),
  });
  const agent = await w.wallet.createAgent("Buyer");
  await w.wallet.setPolicy(agent.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  await w.wallet.fundAgent(agent.id, { usdCents: 500 });
  const { job } = await w.wallet.hire({ agentId: agent.id, listing: w.listing, request: "Write a haiku." });
  await w.sandbox.workOnce();
  await w.wallet.getJob(job.id, true);
  const quote = (await w.wallet.reviewRecord(job.id)).quote!;
  const note = "The second line is missing.";
  const draft = await w.wallet.draftReview(job.id, action, note);
  const before = await w.balance(agent.address);
  const failed = await w.wallet.confirmReview(job.id, draft, true).then(() => null, (cause: unknown) => cause as WalletError);
  expect(net.failures).toBe(1);
  const name = action === "reject" ? "rejection" : "change request";
  expect(failed).toMatchObject({ code: "NETWORK" });
  expect(failed!.message).toContain(`The ${name} was not sent.`);
  expect(await w.balance(agent.address)).toBe(before);
  expect((await w.wallet.getJob(job.id, true)).status).toBe("delivered");
  const record = await w.wallet.reviewRecord(job.id);
  const evidence = record.publication!.published!;
  expect(evidence).toHaveLength(1);
  expect(record.publication).toMatchObject({ action, confirmed: false, notSent: true, review: { note, attachments: [] },
    intendedDelivery: { submissionCount: quote.submissionCount, deliveryHash: quote.deliveryHash } });
  expect(record.quote!.actions).toContain(action);
  await w.wallet.confirmReview(job.id, { action, quoteId: record.quote!.id, note: record.publication!.review!.note,
    attachments: record.publication!.review!.attachments }, true);
  expect(net.posts).toBe(2);
  expect((await w.wallet.getJob(job.id, true)).status).toBe(action === "reject" ? "in_review" : "changes_requested");
  const cost = action === "reject" ? quote.rejectionTotal.lamports : quote.fee.lamports;
  expect(charges(agent.id)).toEqual([cost]);
  if (action === "reject") expect(before - await w.balance(agent.address)).toBe(BigInt(cost));
  const after = await w.wallet.reviewRecord(job.id);
  expect(after.entries.filter(entry => entry.action === action)).toEqual([expect.objectContaining({ hash: evidence[0], note })]);
  expect(after.publication!.notSent).toBeUndefined();
  await expect(w.wallet.confirmReview(job.id, { ...draft, quoteId: record.quote!.id }, true)).rejects.toThrow();
  expect(charges(agent.id)).toHaveLength(1);
}, 60_000);

it("refuses a dispute that would now cost more than the person approved, and sends nothing", async () => {
  // Review of 0.1.24 (P2): the bond account's deposit was read again at send time and checked only against the
  // balance. It is now priced from the Rent the transaction asserts, and bounded by the approved total.
  let raise = false;
  w = await startWorld({
    earn: EARN,
    chain: base => ({ ...base, async readRawAccount(account: Address) {
      const raw = await base.readRawAccount(account);
      if (!raise || account !== lighthouse.RENT || raw === null) return raw;
      // The rent per byte doubles between the quote and the send.
      const data = Buffer.from(raw.data);
      data.writeBigUInt64LE(data.readBigUInt64LE(0) * 2n, 0);
      return { ...raw, data: new Uint8Array(data) };
    } }),
  });
  const { seller, sellerJob } = await turnedDown();
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", "The brief asked for no rhyme.", [], seller.id);
  const before = await w.balance(seller.address);
  raise = true;
  const failed = await w.wallet.confirmReview(sellerJob.id, draft, true).then(() => null, (cause: unknown) => cause as WalletError);
  expect(failed).toMatchObject({ code: "PRICE_CHANGED" });
  expect(failed!.message).toContain("This now costs more than you approved.");
  expect(await w.balance(seller.address)).toBe(before);
  expect(state().reviewIntents![sellerJob.id]!.receipt).toBeUndefined();
  // At the approved Rent it goes, and the transaction asserts that Rent.
  raise = false;
  const record = await w.wallet.reviewRecord(sellerJob.id);
  await w.wallet.confirmReview(sellerJob.id, { action: "dispute", quoteId: record.quote!.id,
    note: record.publication!.review!.note, attachments: record.publication!.review!.attachments }, true);
  expect(before - await w.balance(seller.address)).toBe(BigInt(record.quote!.disputeTotal.lamports));
}, 120_000);

it("reads the delivery for a turn-down before the decision's blockhash, never between the blockhash and the send", async () => {
  // Review of 0.1.24 (P2): the buyer's signer read the task and the submission after the blockhash was read, and a
  // paused connection there aged it (a turn-down on mainnet, 2026-12-03, never landed).
  const events: string[] = [];
  let watching = false;
  const isSubmission = (data: Uint8Array) => getTaskSubmissionDiscriminatorBytes().every((byte, i) => data[i] === byte);
  w = await startWorld({
    earn: EARN,
    chain: base => ({ ...base, async readAccountInfo(account: Address) {
      const info = await base.readAccountInfo(account);
      if (watching && info !== null && isSubmission(info.data)) events.push("delivery");
      return info;
    } }),
    transport: base => ({ ...base,
      async getLatestBlockhash() {
        if (watching) events.push("blockhash");
        return base.getLatestBlockhash();
      },
      async sendAndConfirm(tx, guard) {
        if (watching) events.push("send");
        return base.sendAndConfirm(tx, guard);
      } }),
  });
  const { wallet } = w;
  const buyer = await wallet.createAgent("Buyer");
  const seller = await wallet.createAgent("My assistant");
  await wallet.setPolicy(buyer.id, { askAboveCents: 1000, refill: REVIEW_ALLOWANCE });
  await wallet.setPolicy(seller.id, { askAboveCents: 1000, refill: { enabled: true, topUpToCents: 1, perDayCents: 3000 } });
  await wallet.fundAgent(buyer.id, { usdCents: 500 });
  await setEarnWithApproval(wallet, seller.id, true, 10);
  const { job } = await wallet.post({ agentId: buyer.id, request: "Write one line.", reward: { usdCents: 50 } });
  await eventually(async () => (await wallet.getJob(job.id, true)).result?.text === "Done work.", 60_000);
  const draft = await wallet.draftReview(job.id, "reject", "The line is missing a rhyme.");
  watching = true;
  await wallet.confirmReview(job.id, draft, true);
  watching = false;
  const send = events.lastIndexOf("send");
  const blockhash = events.lastIndexOf("blockhash", send);
  expect(send).toBeGreaterThan(0);
  expect(blockhash).toBeGreaterThan(0);
  expect(events.slice(0, blockhash)).toContain("delivery");
  expect(events.slice(blockhash + 1, send)).not.toContain("delivery");
}, 120_000);

it("uploads the note and each file before any read of their public address, and sends once", async () => {
  const seen: string[] = [];
  w = await startWorld({
    earn: EARN,
    services: services => ({
      ...services,
      async fetchFile(hash) { seen.push(`get ${hash}`); return services.fetchFile(hash); },
      resultUploader(signer) {
        const uploader = services.resultUploader(signer);
        if (!uploader) return uploader;
        return { ...uploader, fetch: async (input, init) => {
          seen.push(`post ${createHash("sha256").update(init!.body as Uint8Array).digest("hex")}`);
          return uploader.fetch(input, init);
        } };
      },
      async postChangeRequest(envelope, signer, options) {
        const before = seen.length;
        await services.postChangeRequest!(envelope, signer, options);
        if (envelope.role === "worker") seen.push(`note-upload ${seen.length - before}`);
      },
    }),
  });
  const { seller, sellerJob } = await turnedDown();
  const contents = Buffer.from("receipt text").toString("base64");
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", "The brief asked for no rhyme.", [], seller.id);
  seen.length = 0;
  await w.wallet.confirmReview(sellerJob.id, { ...draft, files: [{ name: "receipt.txt", base64: contents }] }, true);
  const hashes = new Set(seen.filter(line => line.startsWith("get ")).map(line => line.slice(4)));
  expect(hashes.size).toBeGreaterThan(0);
  for (const hash of hashes) {
    const first = seen.findIndex(line => line.endsWith(" " + hash));
    expect(seen[first]).toBe(`post ${hash}`);
  }
  expect(seen.some(line => line.startsWith("post "))).toBe(true);
  expect(seen.filter(line => line.startsWith("post ")).length).toBe(new Set(seen.filter(line => line.startsWith("post "))).size);
  expect((await w.wallet.reviewRecord(sellerJob.id)).publication).toMatchObject({ action: "dispute", confirmed: true });
}, 120_000);

it("sends once on a resend with a kept file whose public address still answers a cached 404", async () => {
  const contents = Buffer.from("receipt text").toString("base64");
  const fileHash = createHash("sha256").update(Buffer.from(contents, "base64")).digest("hex");
  const net = { seller: "", down: false, sent: false };
  const reads: string[] = [];
  w = await startWorld({
    earn: EARN,
    chain: base => ({ ...base, async getBalance(account: Address) {
      if (net.down && account === net.seller) throw unreachable();
      return base.getBalance(account);
    } }),
    services: services => ({
      ...services,
      // The edge keeps a 404 for the file; the route confirms every upload.
      async fetchFile(hash) { if (hash === fileHash) { reads.push(hash); return null; } return services.fetchFile(hash); },
      async postChangeRequest(envelope, signer, options) {
        await services.postChangeRequest!(envelope, signer, options);
        if (envelope.role === "worker" && !net.sent) net.down = net.sent = true;
      },
      async probeFile(hash, timeoutMs) {
        if (hash === fileHash) return { state: "missing" as const };
        const bytes = await services.fetchFile(hash);
        return bytes ? { state: "found" as const, bytes } : { state: "missing" as const };
      },
      resultUploader(signer) {
        const uploader = services.resultUploader(signer);
        if (!uploader) return uploader;
        return { ...uploader, fetch: async (input, init) => {
          const response = await uploader.fetch(input, init);
          if (createHash("sha256").update(init!.body as Uint8Array).digest("hex") !== fileHash) return response;
          return new Response(await response.text(), { status: response.status, headers: { "x-agenc-store-confirmed": "1" } });
        } };
      },
    }),
  });
  const { seller, sellerJob } = await turnedDown();
  net.seller = seller.address;
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", "The brief asked for no rhyme.", [], seller.id);
  const failed = await w.wallet.confirmReview(sellerJob.id, { ...draft, files: [{ name: "receipt.txt", base64: contents }] }, true)
    .then(() => null, (cause: unknown) => cause as WalletError);
  net.down = false;
  expect(failed).toMatchObject({ code: "NETWORK" });
  // The store confirmed the file without a read: the words must not say the evidence is verified.
  expect(failed!.message).not.toMatch(/verified evidence/);
  expect(failed!.message).toMatch(/may already be public/);
  const record = await w.wallet.reviewRecord(sellerJob.id);
  expect(record.publication).toMatchObject({ notSent: true });
  const kept = record.publication!.review!;
  expect(kept.attachments).toHaveLength(1);
  reads.length = 0;
  const before = await w.balance(seller.address);
  await w.wallet.confirmReview(sellerJob.id, { action: "dispute", quoteId: record.quote!.id, note: kept.note, attachments: kept.attachments }, true);
  expect(reads).toEqual([]);
  const after = await w.wallet.reviewRecord(sellerJob.id);
  expect(after.publication).toMatchObject({ action: "dispute", confirmed: true });
  expect(after.entries.filter(entry => entry.action === "dispute")).toHaveLength(1);
  expect(before - await w.balance(seller.address)).toBe(BigInt(record.quote!.disputeTotal.lamports));
}, 120_000);

it("a decision whose evidence takes longer than the 60 s scope is not sent, keeps its words and files, and goes once on a resend", async () => {
  const contents = Buffer.from("receipt text").toString("base64");
  const slow = { first: true };
  w = await startWorld({
    earn: EARN,
    services: services => ({ ...services, async postChangeRequest(envelope, signer, options) {
      await services.postChangeRequest!(envelope, signer, options);
      if (envelope.role === "worker" && slow.first) { slow.first = false; await new Promise(resolve => setTimeout(resolve, 61_000)); }
    } }),
  });
  const { seller, sellerJob } = await turnedDown();
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", "The brief asked for no rhyme.", [], seller.id);
  const before = await w.balance(seller.address);
  const failed = await w.wallet.confirmReview(sellerJob.id, { ...draft, files: [{ name: "receipt.txt", base64: contents }] }, true)
    .then(() => null, (cause: unknown) => cause as WalletError);
  expect(failed).not.toBeNull();
  expect(await w.balance(seller.address)).toBe(before);
  const record = await w.wallet.reviewRecord(sellerJob.id);
  expect(record.publication).toMatchObject({ action: "dispute", confirmed: false, notSent: true });
  expect(record.publication!.signature).toBeUndefined();
  expect(record.publication!.review!.note).toBe("The brief asked for no rhyme.");
  expect(record.publication!.review!.attachments).toHaveLength(1);
  const kept = record.publication!.review!;
  await w.wallet.confirmReview(sellerJob.id, { action: "dispute", quoteId: record.quote!.id, note: kept.note, attachments: kept.attachments }, true);
  const after = await w.wallet.reviewRecord(sellerJob.id);
  expect(after.entries.filter(entry => entry.action === "dispute")).toHaveLength(1);
  expect(before - await w.balance(seller.address)).toBe(BigInt(record.quote!.disputeTotal.lamports));
}, 180_000);
