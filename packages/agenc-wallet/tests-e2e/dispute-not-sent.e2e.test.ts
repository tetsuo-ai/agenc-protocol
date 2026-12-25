// Only a confirmed dispute can publish evidence. A lost reply keeps the original
// receipt and the local files together, including through a restart.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getSignatureFromTransaction, type Address } from "@solana/kit";
import { getTaskSubmissionDiscriminatorBytes, lighthouse, taskThread } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { toWalletErrorShape, WalletError } from "../src/errors.js";
import type { WalletState } from "../src/store.js";
import { accountsThrough, confirmDecision, eventually, REVIEW_ALLOWANCE, setEarnWithApproval, startWorld, type World } from "./harness.js";

let w: World | null = null;
afterEach(async () => { await w?.wallet.close(); w = null; });
const state = () => JSON.parse(readFileSync(path.join(w!.dataDir, "state.json"), "utf8")) as WalletState;
const charges = (agentId: string) => state().agents[agentId]!.refills.filter(row => row.id?.startsWith("review:")).map(row => row.lamports);
const unreachable = () => new WalletError("NETWORK", "The network could not be reached. Try again in a moment.");
const EARN = { executor: { argv: [process.execPath, "-e", "require('node:fs').writeSync(1, 'Done work.')", "{prompt}"],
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

it("keeps an unsent dispute local and files it once after restart with fresh terms", async () => {
  let fail = false;
  let posts = 0;
  w = await startWorld({
    earn: EARN,
    transport: base => ({ ...base, async getLatestBlockhash() {
      if (fail) throw unreachable();
      return base.getLatestBlockhash();
    } }),
    services: base => ({ ...base, async postChangeRequest(envelope, signer) {
      if (envelope.role === "worker") posts++;
      await base.postChangeRequest!(envelope, signer);
    } }),
  });
  const { seller, sellerJob } = await turnedDown();
  // Why the first delivery was turned down stands beside the question whether to dispute it.
  expect(await w.wallet.reviewRecord(sellerJob.id)).toMatchObject({ quote: { actions: ["dispute"], submissionCount: 1 }, historyAvailable: true,
    entries: [{ action: "reject", note: "The line is missing a rhyme." }] });
  const note = "The brief asked for no rhyme.";
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", note, [], seller.id);
  const bytes = Buffer.from("The brief");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const before = await w.balance(seller.address);
  fail = true;
  await expect(w.wallet.confirmReview(sellerJob.id, { ...draft, files: [{ name: "brief.txt", base64: bytes.toString("base64") }] }, true))
    .rejects.toMatchObject({ code: "NETWORK" });
  fail = false;
  expect(posts).toBe(0);
  expect(await w.sandbox.services.fetchFile(hash)).toBeNull();
  expect(await w.balance(seller.address)).toBe(before);
  expect(state().reviewIntents![sellerJob.id]!.receipt).toBeUndefined();

  await w.wallet.close();
  w.wallet = await w.reopen();
  w.clock.now += 3_600_000;
  await w.wallet.setPolicy(seller.id, { askAboveCents: 1000, refill: { enabled: true, topUpToCents: 1, perDayCents: 2900 } });
  const record = await w.wallet.reviewRecord(sellerJob.id);
  expect(record.publication).toMatchObject({ action: "dispute", confirmed: false, notSent: true, hashes: [], published: [],
    review: { note, attachments: [{ hash }] } });
  expect(record.quote!.actions).toEqual(["dispute"]);
  expect(record.quote!.id).not.toBe(draft.quoteId);
  const resend = { action: "dispute" as const, quoteId: record.quote!.id, ...record.publication!.review! };
  await w.wallet.confirmReview(sellerJob.id, resend, true);
  expect(posts).toBe(1);
  expect(Buffer.from((await w.sandbox.services.fetchFile(hash))!)).toEqual(bytes);
  const after = await w.wallet.reviewRecord(sellerJob.id);
  expect(after.entries.filter(entry => entry.action === "dispute")).toEqual([expect.objectContaining({ note })]);
  expect(after.publication).toMatchObject({ action: "dispute", confirmed: true, published: [hash, after.entries.find(e => e.action === "dispute")!.hash] });
  expect(after.publication!.review).toBeUndefined();
  await expect(w.wallet.confirmReview(sellerJob.id, resend, true)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  expect(charges(seller.id)).toEqual([record.quote!.disputeTotal.lamports]);
  expect(before - await w.balance(seller.address)).toBe(BigInt(record.quote!.disputeTotal.lamports));
}, 120_000);

it("reads legacy dispute words from a public fingerprint when the note was not saved", async () => {
  w = await startWorld({ earn: EARN });
  const { seller, sellerJob } = await turnedDown();
  const note = "The brief asked for no rhyme.";
  const envelope = { v: 1 as const, taskPda: sellerJob.task!, role: "worker" as const, parentHash: null,
    ts: Math.floor(w.clock.now / 1000), body: note, attachments: [] };
  const { hex } = await taskThread.envelopeHash(envelope);
  await w.sandbox.services.postChangeRequest!(envelope, await w.sandbox.market.fundedSigner());
  await w.wallet.close();
  const file = path.join(w.dataDir, "state.json");
  const saved = state();
  (saved.reviewIntents ??= {})[sellerJob.id] = { action: "dispute", payer: seller.address, agentId: seller.id, rate: 100,
    createdAt: w.clock.now, quoteId: "old", hashes: [hex], published: [hex], confirmed: false };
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
  expect(unknown.publication).toMatchObject({ action: "dispute", confirmed: false, signature, hashes: [], published: [] });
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

it.each(["reject", "change"] as const)("sends a %s that failed again, once, with the same evidence", async action => {
  // A change request publishes its note first. The note of a turn-down goes out once the turn-down counts.
  const notePublic = action === "change";
  const net = { down: false, posts: 0, failures: 0 };
  w = await startWorld({
    services: services => ({ ...services, async postChangeRequest(envelope, signer) {
      await services.postChangeRequest!(envelope, signer);
      if (envelope.role === "buyer") net.down = ++net.posts === 1 && notePublic;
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
  net.down = !notePublic;
  const failed = await w.wallet.confirmReview(job.id, draft, true).then(() => null, (cause: unknown) => cause as WalletError);
  expect(net.failures).toBe(1);
  const name = action === "reject" ? "rejection" : "change request";
  expect(failed).toMatchObject({ code: "NETWORK" });
  expect(failed!.message).toContain(`The ${name} was not sent.`);
  expect(await w.balance(agent.address)).toBe(before);
  expect((await w.wallet.getJob(job.id, true)).status).toBe("delivered");
  const record = await w.wallet.reviewRecord(job.id);
  const evidence = record.publication!.published!;
  expect(evidence).toHaveLength(notePublic ? 1 : 0);
  expect(record.publication).toMatchObject({ action, confirmed: false, notSent: true, review: { note, attachments: [] },
    intendedDelivery: { submissionCount: quote.submissionCount, deliveryHash: quote.deliveryHash } });
  expect(record.quote!.actions).toContain(action);
  await w.wallet.confirmReview(job.id, { action, quoteId: record.quote!.id, note: record.publication!.review!.note,
    attachments: record.publication!.review!.attachments }, true);
  expect(net.posts).toBe(notePublic ? 2 : 1);
  expect((await w.wallet.getJob(job.id, true)).status).toBe(action === "reject" ? "in_review" : "changes_requested");
  const cost = action === "reject" ? quote.rejectionTotal.lamports : quote.fee.lamports;
  expect(charges(agent.id)).toEqual([cost]);
  if (action === "reject") expect(before - await w.balance(agent.address)).toBe(BigInt(cost));
  const after = await w.wallet.reviewRecord(job.id);
  expect(after.entries.filter(entry => entry.action === action)).toEqual([expect.objectContaining({ hash: after.publication!.published![0], note })]);
  if (notePublic) expect(after.publication!.published).toEqual(evidence);
  expect(after.publication!.notSent).toBeUndefined();
  await expect(w.wallet.confirmReview(job.id, { ...draft, quoteId: record.quote!.id }, true)).rejects.toThrow();
  expect(charges(agent.id)).toHaveLength(1);
}, 60_000);

it("refuses a dispute that would now cost more than the person approved, and sends nothing", async () => {
  // Review of 0.1.24 (P2): the bond account's deposit was read again at send time and checked only against the
  // balance. It is now priced from the Rent the transaction asserts, and bounded by the approved total.
  let raise = false, looks = 0;
  w = await startWorld({
    earn: EARN,
    chain: base => accountsThrough(base, (account, raw) => {
      if (!raise || account !== lighthouse.RENT || raw === null || ++looks <= 2) return raw;
      // The quote is checked before and after the evidence is prepared. The rent per byte doubles after that.
      const data = Buffer.from(raw.data);
      data.writeBigUInt64LE(data.readBigUInt64LE(0) * 2n, 0);
      return { ...raw, data: new Uint8Array(data) };
    }),
  });
  const { seller, sellerJob } = await turnedDown();
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", "The brief asked for no rhyme.", [], seller.id);
  const before = await w.balance(seller.address);
  // Raised from the start, the first check already finds other costs than the ones that were shown.
  raise = true;
  looks = 2;
  await expect(w.wallet.confirmReview(sellerJob.id, draft, true)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringContaining("costs changed") });
  looks = 0;
  const failed = await w.wallet.confirmReview(sellerJob.id, draft, true).then(() => null, (cause: unknown) => cause as WalletError);
  expect(failed).toMatchObject({ code: "PRICE_CHANGED" });
  expect(failed!.message).toContain("This now costs more than you approved.");
  expect(await w.balance(seller.address)).toBe(before);
  expect(state().reviewIntents![sellerJob.id]!.receipt).toBeUndefined();
  expect(state().reviewIntents![sellerJob.id]!.hashes).toEqual([]);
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
    chain: base => accountsThrough(base, (_account, info) => {
      if (watching && info !== null && isSubmission(info.data)) events.push("delivery");
      return info;
    }),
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

it("retries only the note when a filed dispute has a file confirmed by the store behind a cached 404", async () => {
  const contents = Buffer.from("receipt text").toString("base64");
  const fileHash = createHash("sha256").update(Buffer.from(contents, "base64")).digest("hex");
  let uploads = 0;
  let notes = 0;
  const reads: string[] = [];
  w = await startWorld({
    earn: EARN,
    services: services => ({
      ...services,
      // The edge keeps a 404 for the file; the route confirms every upload.
      async fetchFile(hash) { if (hash === fileHash) { reads.push(hash); return null; } return services.fetchFile(hash); },
      async postChangeRequest(envelope, signer, options) {
        if (envelope.role === "worker" && ++notes === 1) throw unreachable();
        await services.postChangeRequest!(envelope, signer, options);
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
          uploads++;
          return new Response(await response.text(), { status: response.status, headers: { "x-agenc-store-confirmed": "1" } });
        } };
      },
    }),
  });
  const { seller, sellerJob } = await turnedDown();
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", "The brief asked for no rhyme.", [], seller.id);
  const before = await w.balance(seller.address);
  const terms = (await w.wallet.reviewRecord(sellerJob.id)).quote!;
  await expect(w.wallet.confirmReview(sellerJob.id, { ...draft, files: [{ name: "receipt.txt", base64: contents }] }, true))
    .rejects.toThrow(/dispute was filed.*upload/i);
  const intent = state().reviewIntents![sellerJob.id]!;
  expect(intent).toMatchObject({ confirmed: true, reconciled: true, published: [fileHash], unread: [fileHash] });
  expect((await w.wallet.reviewRecord(sellerJob.id)).publication?.evidencePending).toBe(true);
  expect(before - await w.balance(seller.address)).toBe(BigInt(terms.disputeTotal.lamports));
  await w.wallet.close();
  w.wallet = await w.reopen();
  w.clock.now += 61_000;
  await w.wallet.tick();
  expect(uploads).toBe(1);
  expect(notes).toBe(2);
  expect(reads).toEqual([]);
  const after = await w.wallet.reviewRecord(sellerJob.id);
  expect(after.publication).toMatchObject({ action: "dispute", confirmed: true, signature: intent.receipt!.signature });
  expect(after.publication?.evidencePending).toBeUndefined();
  expect(after.entries.filter(entry => entry.action === "dispute")).toEqual([expect.objectContaining({ note: draft.note })]);
  expect(charges(seller.id)).toHaveLength(1);
}, 120_000);

it("recovers a failed file upload after restart without a second bond or an early public read", async () => {
  const bytes = Buffer.from("A receipt for the work.");
  const hash = createHash("sha256").update(bytes).digest("hex");
  let blocked = true;
  let uploads = 0;
  let posts = 0;
  w = await startWorld({
    earn: EARN,
    services: base => ({ ...base, resultUploader(signer) {
      const uploader = base.resultUploader(signer);
      return uploader && { ...uploader, fetch: async (url, init) => {
        if (createHash("sha256").update(init!.body as Uint8Array).digest("hex") === hash) {
          uploads++;
          if (blocked) throw unreachable();
        }
        return uploader.fetch(url, init);
      } };
    }, async postChangeRequest(envelope, signer, options) {
      if (envelope.role === "worker") posts++;
      await base.postChangeRequest!(envelope, signer, options);
    } }),
  });
  const { seller, sellerJob } = await turnedDown();
  const id = sellerJob.id;
  const draft = await w.wallet.draftReview(id, "dispute", "Here is the receipt.", [], seller.id);
  const review = { ...draft, files: [{ name: "proof.txt", base64: bytes.toString("base64") }] };
  await expect(w.wallet.confirmReview(id, review, true)).rejects.toThrow(/dispute was filed/i);
  const receipt = (await w.wallet.reviewRecord(id)).publication!;
  expect(receipt).toMatchObject({ confirmed: true, evidencePending: true, hashes: [hash], published: [] });
  expect(receipt.signature).toBeTruthy();
  expect(posts).toBe(0);
  expect(await w.sandbox.services.fetchFile(hash)).toBeNull();
  const after = await w.balance(seller.address);
  await w.wallet.close();
  w.wallet = await w.reopen();
  await w.wallet.tick();
  const failedAttempts = uploads;
  await w.wallet.tick();
  expect(uploads).toBe(failedAttempts);
  blocked = false;
  w.clock.now += 61_000;
  await w.wallet.tick();
  expect(uploads).toBe(failedAttempts + 1);
  expect(posts).toBe(1);
  expect(await w.balance(seller.address)).toBe(after);
  expect(charges(seller.id)).toHaveLength(1);
  const record = await w.wallet.reviewRecord(id);
  expect(record.publication?.signature).toBe(receipt.signature);
  expect(record.publication?.evidencePending).toBeUndefined();
  expect(Buffer.from((await w.sandbox.services.fetchFile(hash))!)).toEqual(bytes);
}, 120_000);

it("refuses an acceptance whose quote is a minute old, whose fee changed or whose time runs out on the way", async () => {
  let fee: string | null = null, late = false;
  w = await startWorld({ earn: EARN, chain: base => ({ ...base, simulateWork: async (...args) => {
    const sim = await base.simulateWork!(...args);
    if (late) w!.clock.now += 60_000;
    return sim && fee ? { ...sim, fee } : sim;
  } }) });
  const { wallet } = w;
  const { seller, sellerJob: { id } } = await turnedDown();
  w.clock.now = Number(await w.sandbox.chain.clusterTime()) * 1000;
  const before = await w.balance(seller.address);
  const refused = (quote: { id: string } | null) => expect(wallet.acceptTurnDown(id, quote!.id, true, true)).rejects.toThrow(/changed/);
  const old = await wallet.turnDownQuote(id, true);
  w.clock.now += 60_000;
  await refused(old);
  const cheaper = await wallet.turnDownQuote(id, true);
  fee = String(BigInt(cheaper!.feeLamports) - 1n);
  await refused(cheaper);
  fee = null;
  const slow = await wallet.turnDownQuote(id, true);
  late = true;
  await refused(slow);
  late = false;
  // Nothing went out, and the job can still be disputed or accepted.
  expect(await w.balance(seller.address)).toBe(before);
  expect(await wallet.getJob(id, true)).toMatchObject({ status: "in_review", canDispute: true });
  const now = await wallet.turnDownQuote(id, true);
  expect((await wallet.acceptTurnDown(id, now!.id, true, true)).signature).toBeTruthy();
}, 90_000);

it("waits for the original signature after a lost reply and publishes only the confirmed dispute", async () => {
  let waiting = false;
  let sends = 0;
  let notes = 0;
  w = await startWorld({
    earn: EARN,
    chain: base => ({ ...base, reviewSendOutcome: receipt => waiting ? Promise.resolve("pending") : base.reviewSendOutcome!(receipt) }),
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const result = await base.sendAndConfirm(tx, guard);
      if (waiting) { sends++; throw unreachable(); }
      return result;
    } }),
    services: base => ({ ...base, async postChangeRequest(envelope, signer, options) {
      if (envelope.role === "worker") notes++;
      await base.postChangeRequest!(envelope, signer, options);
    } }),
  });
  const { seller, sellerJob } = await turnedDown();
  const draft = await w.wallet.draftReview(sellerJob.id, "dispute", "The brief asked for no rhyme.", [], seller.id);
  const before = await w.balance(seller.address);
  const terms = (await w.wallet.reviewRecord(sellerJob.id)).quote!;
  waiting = true;
  await expect(w.wallet.confirmReview(sellerJob.id, draft, true)).rejects.toThrow(/Check the review transaction/);
  const pending = (await w.wallet.reviewRecord(sellerJob.id)).publication!;
  expect(pending.signature).toBeTruthy();
  expect(pending.hashes).toEqual([]);
  expect(pending.notSent).toBeUndefined();
  expect(notes).toBe(0);
  await expect(w.wallet.confirmReview(sellerJob.id, draft, true)).rejects.toThrow(/awaiting confirmation/);
  await w.wallet.close();
  w.wallet = await w.reopen();
  waiting = false;
  w.clock.now += 61_000;
  await w.wallet.tick();
  await w.wallet.tick();
  expect(sends).toBe(1);
  expect(notes).toBe(1);
  const after = await w.wallet.reviewRecord(sellerJob.id);
  expect(after.publication).toMatchObject({ confirmed: true, signature: pending.signature });
  expect(after.entries.find(entry => entry.action === "dispute")?.note).toBe(draft.note);
  expect(before - await w.balance(seller.address)).toBe(BigInt(terms.disputeTotal.lamports));
  expect(charges(seller.id)).toHaveLength(1);
}, 120_000);

it.each([true,false])("says that an acceptance without an answer is not confirmed, landed: %s",async landed=>{
  let losing=false;
  w=await startWorld({earn:EARN,transport:base=>({...base,async sendAndConfirm(tx,guard) {
    if (!losing) return base.sendAndConfirm(tx,guard);
    losing=false;
    if (landed) await base.sendAndConfirm(tx,guard);
    throw new Error("fetch failed");
  }})});
  const {wallet}=w;
  const {sellerJob:{id}}=await turnedDown();
  w.clock.now=Number(await w.sandbox.chain.clusterTime())*1000;
  const quote=await wallet.turnDownQuote(id,true);
  losing=true;
  // What the wallet's service answers. It said "Nothing was changed by this request", also when the buyer had the refund.
  expect(await wallet.acceptTurnDown(id,quote!.id,true,true).catch(toWalletErrorShape))
    .toEqual({code:"NETWORK",message:"The network has not confirmed the acceptance. Check the job before you try again."});
  const again=await wallet.turnDownQuote(id,true);
  if (landed) expect(again).toBeNull();
  else expect((await wallet.acceptTurnDown(id,again!.id,true,true)).signature).toBeTruthy();
},90_000);

it("only the owner can confirm a simulated worker waiver, once, with a current quote",async()=>{
  let supported=false;
  w=await startWorld({earn:EARN,chain:base=>({...base,simulateWork:(...args)=>supported?base.simulateWork!(...args):Promise.resolve(null)})});
  // Use normal supported execution for the initial claim and delivery.
  supported=true;
  const {seller,sellerJob}=await turnedDown();
  const {wallet}=w;
  const id=sellerJob.id;
  w.clock.now=Number(await w.sandbox.chain.clusterTime())*1000;
  await expect(wallet.turnDownQuote(id,false)).rejects.toThrow(/owner/);
  supported=false;
  expect(await wallet.turnDownQuote(id,true)).toBeNull();
  supported=true;
  const quote=await wallet.turnDownQuote(id,true);
  expect(quote).toMatchObject({worker:seller.address,task:sellerJob.task,jobId:id});
  await expect(wallet.acceptTurnDown(id,quote!.id,true,false)).rejects.toThrow(/explicitly/);
  await expect(wallet.acceptTurnDown(id,quote!.id,false,true)).rejects.toThrow(/owner/);
  await expect(wallet.acceptTurnDown(id,"stale",true,true)).rejects.toThrow(/changed/);
  const attempts=await Promise.allSettled([wallet.acceptTurnDown(id,quote!.id,true,true),wallet.acceptTurnDown(id,quote!.id,true,true)]);
  expect(attempts.filter(r=>r.status==="fulfilled")).toHaveLength(1);
  expect(await wallet.turnDownQuote(id,true).catch(()=>null)).toBeNull();
},90_000);

it.each([false,true])("shows an accepted turn-down as over at once, with its reply lost: %s",async lost=>{
  let losing=false;
  w=await startWorld({earn:EARN,transport:base=>({...base,async sendAndConfirm(tx,guard) {
    const result=await base.sendAndConfirm(tx,guard);
    if (losing) throw unreachable();
    return result;
  }})});
  const {seller,sellerJob:{id}}=await turnedDown();
  // From here only the acceptance itself can refresh the job: no housekeeping, and the worker looks every ten minutes.
  await w.wallet.close();
  const wallet=w.wallet=await w.reopen({earn:{...EARN,pollIntervalMs:600_000}});
  await eventually(async()=>(await wallet.overview()).agents.find(a=>a.id===seller.id)?.earn.state==="watching");
  w.clock.now=Number(await w.sandbox.chain.clusterTime())*1000;
  expect(await wallet.getJob(id,true)).toMatchObject({canDispute:true});
  const quote=await wallet.turnDownQuote(id,true);
  losing=lost;
  const accepted=wallet.acceptTurnDown(id,quote!.id,true,true);
  if (lost) await expect(accepted).rejects.toThrow();
  else expect((await accepted).signature).toBeTruthy();
  expect(await wallet.getJob(id,true)).toMatchObject({canDispute:false,turnDown:null});
  await eventually(async()=>(await wallet.getJob(id,true)).status==="refunded",5_000);
},90_000);
