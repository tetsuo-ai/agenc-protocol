import { EventEmitter } from "node:events";
import https from "node:https";
import { PassThrough } from "node:stream";
import { emptyState, saveState } from "@tetsuo-ai/agenc-worker";
import { EarnHost } from "../src/earn.js";
import { connectWallet } from "../src/client/socket-client.js";
import { runMarketTool } from "../src/client/tools.js";
import { agentToken, serveWallet } from "../src/server.js";
// 0.1.29: a delivery on a job the person posted that cannot be read is warned about at once, looked at again, and,
// with the setting on, turned down by itself near the end of its review time, through the same send as the Market
// card's turn-down. The note of every turn-down is published so a reviewer can read it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WalletState } from "../src/store.js";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findClaimPda, findTaskSubmissionPda, getTaskSubmissionDecoder, getTaskSubmissionEncoder, findTaskJobSpecPda, getTaskJobSpecDecoder, getTaskJobSpecEncoder, values } from "@tetsuo-ai/marketplace-sdk";
import { AUTO_TURN_DOWN_NOTE } from "../src/delivery-readability.js";
import { readListing, readProtocolConfig } from "../src/market.js";
import { unreadableDeliveryWords } from "../src/client/types.js";
import { PRACTICE_SERVICES } from "../src/sandbox.js";
import { createHostedServices } from "../src/services.js";
import { archive, CENT, eventually, ownerShown, REVIEW_ALLOWANCE, SOL, startWorld, type World } from "./harness.js";
import { limitsFor } from "./standing-world.js";

let w: World | undefined;
afterEach(async () => {
  await w?.wallet.close();
  w = undefined;
});

const MIN = 60_000;

/** A request taken by an outside worker that records only its delivery's fingerprint (published later, or never). */
async function fingerprintOnly(world: World, reviewWindowSecs: number, seed = 79, buyerId?: string, pointerInfo?: { url: string; requiresFile: boolean; body?: Uint8Array }) {
  const { wallet, sandbox } = world;
  const request = { request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 }, reviewWindowSecs,
    ...(pointerInfo?.requiresFile && { outputs: { requiredFiles: ["poem.txt"], allowTextOnly: false } }) };
  const { job, approval } = buyerId ? await wallet.post({ ...request, agentId: buyerId }) : await wallet.quotePost(request);
  const posted = approval ? await wallet.decideApproval(approval.id, true) : job;
  const task = posted.task as Address;
  const worker = await sandbox.market.fundedSigner();
  const agentId = new Uint8Array(32).fill(seed);
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  const client = sandbox.chain.clientFor(worker);
  await client.send([await facade.registerAgent({ authority: worker, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [workerAgent] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.send([await facade.claimTaskWithJobSpec({ task, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  const couplet = pointerInfo?.body ?? new TextEncoder().encode("The moon leans close to hear the sea\nAnd hums along in silver key");
  const proof = createHash("sha256").update(couplet).digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(pointerInfo?.url ?? proof.toString("hex")));
  sandbox.advanceClock(60);
  const submit = async () => client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  await submit();
  const delivered = await eventually(async () => {
    await wallet.tick();
    const job = await wallet.getJob(posted.id, true);
    return job.status === "delivered" ? job : null;
  });
  const publish = async () => {
    const uploader = sandbox.services.resultUploader(worker)!;
    await uploader.fetch(uploader.url, { method: "POST", body: couplet });
  };
  return { delivered, publish, submit, couplet, balances: () => Promise.all([wallet.mainAddress, worker.address].map(world.balance)) };
}

/** Both clocks move: the wallet's own and the chain's. */
function pass(world: World, minutes: number) {
  world.clock.now += minutes * MIN;
  world.sandbox.advanceClock(minutes * 60);
}

const workerUrl = "https://worker.test/delivery";

it("refuses a cached non-text delivery at owner approval even when its hash matches", async () => {
  const body = Buffer.from([0xff, 0x80]);
  const fetchResult = vi.fn(async () => ({ bytes: body, uri: null }));
  w = await startWorld({
    chain: (base, sandbox) => ({ ...base, prepareSigning: async () =>
      ({ at: Date.now(), price: 0n, latest: await sandbox.market.transport.getLatestBlockhash() }) }),
    services: base => ({ ...base, fetchResult }),
  });
  const { wallet } = w;
  const { delivered, balances } = await fingerprintOnly(w, 3600, 79, undefined, { url: workerUrl, body, requiresFile: false });
  const quote = (await wallet.reviewRecord(delivered.id)).quote!;
  const shown = await ownerShown(wallet, delivered.id, quote);
  const before = await balances();
  fetchResult.mockClear();
  await expect(wallet.approveJob(delivered.id, undefined, true, undefined, quote.id, undefined, undefined, shown))
    .rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true });
  expect(fetchResult).not.toHaveBeenCalled();
  expect(await balances()).toEqual(before);
});

it("does not count bytes with a NUL as text for an agent's inspection", async () => {
  const body = Buffer.from("notes\0more");
  w = await startWorld({ services: base => ({ ...base, fetchResult: async () => ({ bytes: body, uri: null }) }) });
  const agent = await w.wallet.createAgent("Buyer");
  w.sandbox.fund(agent.address as Address, SOL);
  const { delivered } = await fingerprintOnly(w, 3600, 79, agent.id, { url: workerUrl, body, requiresFile: false });
  await expect(w.wallet.readDeliveryChunk(delivered.id, agent.id, "text", 0)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
});

it.each(["timeout", "503", "other page"].flatMap(failure => [false, true].map(late => ({ failure, late }))))(
  "never decides about an unopened worker file ($failure, required $late)", async ({ failure, late }) => {
  let reads = 0;
  let copy: Uint8Array | undefined;
  const hosted = createHostedServices({
    artifactBaseUrl: "https://store.test", artifactRegistryUrl: "https://registry.test",
    publicFetcher: async uri => {
      if (uri !== workerUrl) throw Object.assign(Error("absent"), { status: 404 });
      reads++;
      if (copy) return copy;
      if (failure === "other page") return Buffer.from("Please try again.");
      if (failure === "503") throw Object.assign(Error("busy"), { status: 503 });
      throw Error("request timed out");
    },
  });
  w = await startWorld({ services: base => ({ ...base, fetchResult: hosted.fetchResult, probeDelivery: hosted.probeDelivery! }) });
  const made = await fingerprintOnly(w, 3600, 79, undefined, { url: workerUrl, requiresFile: late });
  const id = made.delivered.id;
  for (const gap of [11, 12, 21]) {
    pass(w, gap);
    await w.wallet.tick();
    const view = await w.wallet.getJob(id, true);
    expect(view).toMatchObject({ status: "delivered", result: null, deliveryUnread: "external" });
    expect(view.deliveryRead?.autoTurnDown).not.toBe(true);
    expect(view.finalMissingFile).toBeUndefined();
  }
  expect(reads).toBe(0);
  const key = made.delivered.externalDelivery!;
  await expect(w.wallet.openJobSource(id, key)).rejects.toThrow(failure === "other page" ? /recorded/ : /read/);
  expect(reads).toBe(1);
  copy = made.couplet;
  expect((await w.wallet.openJobSource(id, key)).result?.verified).toBe(true);
  expect(reads).toBe(2);
}, 30_000);

it("a failed first clock sample still checks the delivery and tracks both jobs", async () => {
  let armed = false, fail = false, missed = 0, looks = 0;
  w = await startWorld({
    chain: base => ({ ...base, clusterTime: async options => {
      if (fail) { fail = false; missed++; throw Error("clock unavailable"); }
      return base.clusterTime(options);
    } }),
    services: base => ({ ...base, fetchResult: async input => {
      const result = await base.fetchResult(input);
      if (armed && !missed) fail = true;
      return result;
    }, probeDelivery: async input => {
      looks++;
      if (missed && looks === 1) return { state: "readable", reason: "verified even without a clock" };
      return base.probeDelivery!(input);
    } }),
  });
  const first = await fingerprintOnly(w, 4 * 3600);
  pass(w, 11); // Its next look is due in the same pass as the new delivery's first look.
  looks = 0;
  armed = true;
  const second = await fingerprintOnly(w, 3600, 80);
  expect(missed).toBe(1);
  expect(looks).toBe(2);
  const jobs = await w.wallet.listJobs({ role: "buying" }, true);
  for (const { delivered } of [first, second])
    expect(jobs.find(job => job.id === delivered.id)?.status).toBe("delivered");
  expect(jobs.filter(job => job.deliveryRead?.state === "readable")).toHaveLength(1);
});

it.each(["before", "after"] as const)("keeps the first timed miss when the clock fails %s the next look", async when => {
  let fail = false, armAfter = false;
  w = await startWorld({
    chain: base => ({ ...base, clusterTime: async options => {
      if (fail) { fail = false; throw Error("clock unavailable"); }
      return base.clusterTime(options);
    } }),
    services: base => ({ ...base, probeDelivery: async input => {
      const answer = await base.probeDelivery!(input);
      if (armAfter) { armAfter = false; fail = true; }
      return answer;
    } }),
  });
  const { delivered } = await fingerprintOnly(w, 3.5 * 3600);
  expect(delivered.deliveryRead?.state).toBe("unreadable");
  pass(w, 30);
  fail = when === "before";
  armAfter = when === "after";
  await w.wallet.tick();
  expect(fail || armAfter).toBe(false);
  expect(await w.wallet.getJob(delivered.id, true)).toMatchObject({ status: "delivered", deliveryRead: delivered.deliveryRead! });
  pass(w, 1);
  await w.wallet.tick();
  expect((await w.wallet.getJob(delivered.id, true)).status).toBe("in_review");
});

async function agentDelivery(world: World, seed: number) {
  const { wallet, sandbox } = world;
  const agent = await wallet.createAgent("Buyer");
  sandbox.fund(agent.address as Address, SOL);
  const limit = (perDayCents: number) => wallet.setPolicy(agent.id, {
    askAboveCents: 1000, refill: { ...REVIEW_ALLOWANCE, perDayCents },
  });
  await limit(REVIEW_ALLOWANCE.perDayCents);
  const { delivered } = await fingerprintOnly(world, 5 * 3600, seed, agent.id);
  const { quote } = await wallet.reviewRecord(delivered.id, undefined, { termsOnly: true });
  expect(quote?.payer).toBe(agent.address);
  const balance = () => world.balance(agent.address);
  const room = async () => BigInt((await wallet.quoteEarn(agent.id)).dailyRemaining.lamports);
  return { agent, jobId: delivered.id, limit, balance, room, total: BigInt(quote!.rejectionTotal.lamports) };
}

it("waits for the owner at a zero daily limit and accepts one explicit turn-down", async () => {
  w = await startWorld();
  const { wallet } = w;
  const { agent, jobId, balance, total } = await agentDelivery(w, 80);
  await wallet.setBudget(agent.id, 0);
  const before = await balance();
  pass(w, 131);
  await wallet.tick();
  expect(await balance()).toBe(before);
  expect(await wallet.getJob(jobId, true)).toMatchObject({
    status: "delivered", statusText: expect.stringMatching(/turn-down.*owner.*daily limit/i),
    deliveryRead: { waitingForOwner: true, autoTurnDown: false },
  });
  expect((await wallet.reviewRecord(jobId)).publication).toBeUndefined();
  const draft = await wallet.draftReview(jobId, "reject", "The delivery is unavailable.");
  const done = await wallet.confirmReview(jobId, draft, true);
  expect(done.status).toBe("in_review");
  expect(done.deliveryRead?.waitingForOwner).toBeUndefined();
  await wallet.tick();
  expect(before - await balance()).toBe(total);
});

it("turns one down by itself on a day whose whole amount was topped up", async () => {
  w = await startWorld();
  const { wallet } = w;
  const agent = await wallet.createAgent("Buyer");
  // The one spending setting: the wallet moves the day's whole amount to the agent at once.
  await wallet.setBudget(agent.id, 1000);
  const { delivered } = await fingerprintOnly(w, 5 * 3600, 85, agent.id);
  expect((await wallet.quoteEarn(agent.id)).dailyRemaining.lamports).toBe("0");
  const { quote } = await wallet.reviewRecord(delivered.id, undefined, { termsOnly: true });
  const before = await w.balance(agent.address);
  pass(w, 131);
  await wallet.tick();
  expect(await wallet.getJob(delivered.id, true)).toMatchObject({ status: "in_review", deliveryRead: { turnedDown: true } });
  expect(before - await w.balance(agent.address)).toBe(BigInt(quote!.rejectionTotal.lamports));
});

it.each(["on", "switched off"])("turns one down by itself for an agent under standing limits, which have no daily amount (%s)", async state => {
  w = await startWorld();
  const { wallet, sandbox } = w;
  const agent = await wallet.createAgent("Buyer");
  sandbox.fund(agent.address as Address, SOL);
  await wallet.setLimits(agent.id, await limitsFor(w, { work: null }));
  const { delivered } = await fingerprintOnly(w, 5 * 3600, 86, agent.id);
  if (state === "switched off") await wallet.endLimits(agent.id);
  const { quote } = await wallet.reviewRecord(delivered.id, undefined, { termsOnly: true });
  const before = await w.balance(agent.address);
  pass(w, 131);
  await wallet.tick();
  expect(await wallet.getJob(delivered.id, true)).toMatchObject({ status: "in_review", deliveryRead: { turnedDown: true } });
  expect(before - await w.balance(agent.address)).toBe(BigInt(quote!.rejectionTotal.lamports));
  // Turned down once, whatever comes after.
  await wallet.tick();
  expect(before - await w.balance(agent.address)).toBe(BigInt(quote!.rejectionTotal.lamports));
});

it("sends one without its file back by itself for an agent under standing limits", async () => {
  w = await startWorld();
  const { wallet, sandbox } = w;
  const listing = await sandbox.addService(PRACTICE_SERVICES.find(service => service.picture === true)!);
  const agent = await wallet.createAgent("Buyer");
  sandbox.fund(agent.address as Address, SOL);
  await wallet.setLimits(agent.id, await limitsFor(w, { work: null }));
  const { job, approval } = await wallet.hire({ agentId: agent.id, listing, request: "A postcard for my desk.",
    outputs: { requiredFiles: ["welcome.txt"], allowTextOnly: false } });
  expect(approval).toBeNull();
  expect(await sandbox.workOnce()).toBe(1);
  const before = await w.balance(agent.address);
  for (let looks = 0; looks < 3; looks++) { await wallet.tick(); pass(w, 1); }
  expect((await wallet.getJob(job.id, true)).status).toBe("changes_requested");
  expect(before - await w.balance(agent.address)).toBe(sandbox.chain.transferFeeLamports);
});

it("counts the automatic turn-down once and waits when only the fee fits the daily limit", async () => {
  w = await startWorld();
  const { wallet, sandbox } = w;
  const allowed = await agentDelivery(w, 81);
  const limited = await agentDelivery(w, 82);
  const fee = sandbox.chain.transferFeeLamports;
  const spent = BigInt(REVIEW_ALLOWANCE.perDayCents) * CENT - await limited.room();
  await limited.limit(Number((spent + fee + CENT - 1n) / CENT));
  expect(await limited.room()).toBeGreaterThanOrEqual(fee);
  expect(await limited.room()).toBeLessThan(limited.total);
  const before = await allowed.balance(), room = await allowed.room(), held = await limited.balance();
  pass(w, 131);
  await wallet.tick();
  pass(w, 60); // A change request would now fit both the deadline and the remaining allowance.
  await wallet.tick();
  expect((await wallet.getJob(allowed.jobId, true)).deliveryRead?.turnedDown).toBe(true);
  expect(before - await allowed.balance()).toBe(allowed.total);
  expect(room - await allowed.room()).toBe(allowed.total);
  expect(await limited.balance()).toBe(held);
  expect(await wallet.getJob(limited.jobId, true)).toMatchObject({ status: "delivered", deliveryRead: { waitingForOwner: true } });
  expect((await wallet.reviewRecord(limited.jobId)).entries).toEqual([]);
});

it("asks for changes by itself only inside the agent's daily amount, and outside it on the owner's yes", async () => {
  w = await startWorld();
  const { wallet, sandbox } = w;
  wallet.turnDownUnreadableSetting(false);
  const allowed = await agentDelivery(w, 83);
  const limited = await agentDelivery(w, 84);
  await wallet.setBudget(limited.agent.id, 0);
  const paid = await allowed.balance(), held = await limited.balance();
  pass(w, 200); // Inside the last two hours, where the wallet sends an unread delivery back.
  await wallet.tick();
  await wallet.tick();
  // The same pass sends the one and not the other: nothing the wallet decides by itself counts as the owner's yes.
  expect((await wallet.getJob(allowed.jobId, true)).status).toBe("changes_requested");
  expect(paid - await allowed.balance()).toBe(sandbox.chain.transferFeeLamports);
  expect((await wallet.getJob(limited.jobId, true)).status).toBe("delivered");
  expect(await limited.balance()).toBe(held);
  expect((await wallet.reviewRecord(limited.jobId)).entries).toEqual([]);
  const draft = await wallet.draftReview(limited.jobId, "change", "Please upload the couplet.");
  expect((await wallet.confirmReview(limited.jobId, draft, true)).status).toBe("changes_requested");
  expect(held - await limited.balance()).toBe(sandbox.chain.transferFeeLamports);
}, 60_000);

const WORDS = /^This delivery can't be read\. Turn it down before .+ or it is paid automatically\.$/;

it("warns at once when a delivery cannot be read, in the job, the activity and the inbox", async () => {
  w = await startWorld();
  const { wallet } = w;
  const { delivered } = await fingerprintOnly(w, 6 * 3600);
  await wallet.tick();
  const job = await wallet.getJob(delivered.id, true);
  expect(job.deliveryRead).toMatchObject({ state: "unreadable", autoTurnDown: true });
  const warnings = (await wallet.listActivity()).filter(item => WORDS.test(item.text));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]!.text).toBe(unreadableDeliveryWords(delivered.autoApproveAt!));
  const inbox = wallet.jobInbox();
  expect(inbox.actions.map(row => row.event).sort()).toEqual(["review", "unreadable"]);
  // Said once, however many passes look.
  await wallet.tick();
  expect((await wallet.listActivity()).filter(item => WORDS.test(item.text))).toHaveLength(1);
}, 90_000);

it("still asks for changes with automatic turn-down disabled", async () => {
  w = await startWorld();
  w.wallet.turnDownUnreadableSetting(false);
  const { delivered } = await fingerprintOnly(w, 3600);
  await w.wallet.tick();
  expect((await w.wallet.getJob(delivered.id, true)).deliveryRead).toMatchObject({ asksChanges: true, autoTurnDown: false });
  pass(w, 11);
  await w.wallet.tick();
  expect((await w.wallet.getJob(delivered.id, true)).status).toBe("changes_requested");
});

it("keeps a temporary store page retryable", async () => {
  const hosted = createHostedServices({ artifactBaseUrl: "https://store.test", publicFetcher: async () => Buffer.from("Busy") });
  w = await startWorld({ services: base => ({ ...base, fetchResult: hosted.fetchResult, probeDelivery: hosted.probeDelivery! }) });
  const { delivered } = await fingerprintOnly(w, 3600);
  await w.wallet.tick();
  expect(await w.wallet.getJob(delivered.id, true)).toMatchObject({ deliveryRead: { state: "unknown" }, deliveryUnread: "unreachable" });
});

it.each([true, false])("does not promise changes at the 120 second landing margin (turn-down %s)", async enabled => {
  w = await startWorld();
  w.wallet.turnDownUnreadableSetting(enabled);
  const { delivered } = await fingerprintOnly(w, 120, 79, undefined, { url: workerUrl, requiresFile: true });
  expect(delivered.deliveryRead).toMatchObject({ state: "unreadable", autoTurnDown: false });
  expect(delivered.deliveryRead?.asksChanges).toBeUndefined();
  expect(delivered.fileChangeAt).toBeUndefined();
  expect(delivered.autoApproveAt).toBeGreaterThan(0);
});

it("says autoTurnDown only when the turn-down can open before the change request; a short review time asks for changes", async () => {
  w = await startWorld();
  const { wallet } = w;
  const { delivered } = await fingerprintOnly(w, 3 * 3600);   // 3 h: the net asks for changes at 2 h, the gate opens after 71 min
  await wallet.tick();
  const job = await wallet.getJob(delivered.id, true);
  expect(job.deliveryRead).toMatchObject({ state: "unreadable", autoTurnDown: false, asksChanges: true });
  await wallet.close();
  w = await startWorld();
  const long = await fingerprintOnly(w, 4 * 3600);            // 4 h: more than 2 h + 71 min
  await w.wallet.tick();
  const view = await w.wallet.getJob(long.delivered.id, true);
  expect(view.deliveryRead).toMatchObject({ autoTurnDown: true });
  expect(view.deliveryRead?.asksChanges).toBeUndefined();
});

it("turns an unreadable delivery down by itself: two looks 30 minutes apart, the review time within three hours", async () => {
  const log: string[] = [];
  w = await startWorld({ config: { log: line => log.push(line) } });
  const { wallet, sandbox } = w;
  const { delivered, balances } = await fingerprintOnly(w, 5 * 3600);
  await wallet.tick();                 // look 1
  expect((await wallet.getJob(delivered.id, true)).deliveryRead?.state).toBe("unreadable");
  pass(w, 11); await wallet.tick();    // look 2, 11 minutes after: too close, and 5 hours are left
  pass(w, 60); await wallet.tick();    // look 3: far enough from look 1, but the review time ends in more than 3 hours (3 h 49 min)
  expect((await wallet.getJob(delivered.id, true)).status).toBe("delivered");
  const before = await balances();
  pass(w, 60); await wallet.tick();    // look 4: 2 hours 49 minutes left
  await wallet.tick();
  const job = await wallet.getJob(delivered.id, true);
  expect(job).toMatchObject({ status: "in_review", deliveryRead: { turnedDown: true } });
  expect(job.turnDown).toBeTruthy();
  expect(await balances()).not.toEqual(before);
  // The turn-down is the card's: the same record, with the note of its own, published where a reviewer reads it.
  const record = await wallet.reviewRecord(delivered.id);
  const turnDown = record.entries.find(entry => entry.action === "reject")!;
  expect(turnDown.note).toBe(AUTO_TURN_DOWN_NOTE);
  const published = await sandbox.services.fetchFile(turnDown.hash);
  expect(new TextDecoder().decode(published!)).toContain(AUTO_TURN_DOWN_NOTE);
  expect(createHash("sha256").update(published!).digest("hex")).toBe(turnDown.hash);
  expect(log.some(line => line.includes("turning it down"))).toBe(true);
  expect(log.filter(line => line.includes("delivery read check")).length).toBeGreaterThanOrEqual(4);
}, 120_000);

it("does not turn it down by itself with the setting off, and the setting is on until turned off", async () => {
  w = await startWorld();
  const { wallet } = w;
  expect(wallet.turnDownUnreadableSetting()).toEqual({ on: true });
  expect(wallet.turnDownUnreadableSetting(false)).toEqual({ on: false });
  const { delivered } = await fingerprintOnly(w, 4 * 3600);
  await wallet.tick();
  pass(w, 40); await wallet.tick();
  pass(w, 60); await wallet.tick();    // 2 hours 19 minutes left, two unreadable looks far apart: only the setting stops it
  const job = await wallet.getJob(delivered.id, true);
  expect(job).toMatchObject({ status: "delivered", deliveryRead: { state: "unreadable", autoTurnDown: false } });
}, 120_000);

it("never turns it down once any look found it readable, and an unknown look is never an unreadable one", async () => {
  let answer: "readable" | "unreadable" | "unknown" = "readable";
  w = await startWorld({ services: base => ({ ...base, probeDelivery: async () => ({ state: answer, reason: "test" }) }) });
  const { wallet } = w;
  const { delivered } = await fingerprintOnly(w, 5 * 3600);
  await wallet.tick();                                   // readable
  expect((await wallet.getJob(delivered.id, true)).deliveryRead?.state).toBe("readable");
  answer = "unreadable";
  pass(w, 11); await wallet.tick();
  pass(w, 60); await wallet.tick();
  pass(w, 60); await wallet.tick();                      // two unreadable looks far apart, 2 hours 48 minutes left
  expect((await wallet.getJob(delivered.id, true)).status).toBe("delivered");

  answer = "unknown";
  const second = await fingerprintOnly(w, 5 * 3600, 80);
  await wallet.tick();
  pass(w, 11); await wallet.tick();
  pass(w, 60); await wallet.tick();
  pass(w, 60); await wallet.tick();
  const job = await wallet.getJob(second.delivered.id, true);
  expect(job).toMatchObject({ status: "delivered", deliveryRead: { state: "unknown" } });
  // Only the first delivery was ever warned about (when it stopped being readable); the unknown one never was.
  expect((await wallet.listActivity()).filter(item => WORDS.test(item.text))).toHaveLength(1);
}, 150_000);

it("looks again after 10 minutes, an hour, then every hour", async () => {
  let looks = 0;
  w = await startWorld({ services: base => ({ ...base, probeDelivery: async () => { looks += 1; return { state: "unknown" as const, reason: "test" }; } }) });
  const { wallet } = w;
  await fingerprintOnly(w, 24 * 3600);
  await wallet.tick();
  const after = [looks];
  for (const minutes of [5, 6, 49, 10, 60, 60]) { pass(w, minutes); await wallet.tick(); after.push(looks); }
  // t=0 look 1; t=5 none; t=11 look 2; t=60 none (49 after look 2, an hour is due at 71); t=70 none; t=130 look 3; t=190 look 4
  expect(after).toEqual([1, 1, 2, 2, 2, 3, 4]);
}, 120_000);

// Item 8: the note of every turn-down is published, so a reviewer can read what the buyer said.
it("publishes the note of a turn-down the person makes, where its fingerprint reads back as the note", async () => {
  w = await startWorld();
  const { wallet, sandbox } = w;
  const { delivered } = await fingerprintOnly(w, 6 * 3600);
  const note = "It does not rhyme, and the moon is not in it.";
  await wallet.confirmReview(delivered.id, await wallet.draftReview(delivered.id, "reject", note), true);
  const record = await wallet.reviewRecord(delivered.id);
  const turnDown = record.entries.find(entry => entry.action === "reject")!;
  expect(turnDown.note).toBe(note);
  const published = await sandbox.services.fetchFile(turnDown.hash);
  expect(createHash("sha256").update(published!).digest("hex")).toBe(turnDown.hash);
  expect(JSON.parse(new TextDecoder().decode(published!))).toMatchObject({ role: "buyer", body: note });
}, 90_000);

/** Two unreadable looks 30+ minutes apart and the review time under 3 hours: the next pass turns it down. */
async function readyToTurnDown(world: World) {
  const made = await fingerprintOnly(world, 5 * 3600);
  await world.wallet.tick();
  pass(world, 11); await world.wallet.tick();
  pass(world, 60); await world.wallet.tick();
  expect((await world.wallet.getJob(made.delivered.id, true)).status).toBe("delivered");
  pass(world, 60);
  return made;
}

it("reads the delivery again at the send: one published while the send waited is not turned down", async () => {
  let publishNow: (() => Promise<void>) | null = null, sending = false;
  const log: string[] = [];
  w = await startWorld({ config: { log: line => { log.push(line); sending ||= line.includes("turning it down:"); } },
    chain: base => ({ ...base, clusterTime: async options => { if (sending) await publishNow?.(); return base.clusterTime(options); } }) });
  const made = await readyToTurnDown(w);
  const before = await made.balances();
  // The wallet has decided and reads the clock for its send: the worker publishes while it waits there.
  publishNow = made.publish;
  await w.wallet.tick();
  await w.wallet.tick();
  expect((await w.wallet.getJob(made.delivered.id, true)).status).toBe("delivered");
  expect(await made.balances()).toEqual(before);
  expect(log.some(line => line.includes("the turn-down was not sent") && line.includes("may be readable now"))).toBe(true);
}, 120_000);

it("does not send when the setting is turned off while the last look runs", async () => {
  let armed = false;
  w = await startWorld({ services: base => ({ ...base,
    probeDelivery: async input => {
      const answer = await base.probeDelivery!(input);
      if (armed) w!.wallet.turnDownUnreadableSetting(false);
      return answer;
    } }) });
  const made = await readyToTurnDown(w);
  const before = await made.balances();
  armed = true;
  await w.wallet.tick();
  await w.wallet.tick();
  expect((await w.wallet.getJob(made.delivered.id, true)).status).toBe("delivered");
  expect(await made.balances()).toEqual(before);
  expect(w.wallet.turnDownUnreadableSetting()).toEqual({ on: false });
}, 120_000);

it("keeps a successful probe from the earlier wallet across the upgrade", async () => {
  w = await startWorld({ services: base => ({ ...base, probeDelivery: async () => ({ state: "readable", reason: "verified" }) }) });
  const { delivered } = await fingerprintOnly(w, 4 * 3600);
  expect(delivered.result).toBeNull();
  expect(delivered.deliveryRead?.state).toBe("readable");
  await w.wallet.close();
  const file = join(w.dataDir, "state.json");
  const state: WalletState = JSON.parse(readFileSync(file, "utf8"));
  const job = state.jobs[delivered.id]!;
  job.deliveryRead!.key = job.deliveryPointer!.hash + ":1";
  delete job.deliveryPointer!.reviewKey;
  delete job.verifiedReads;
  writeFileSync(file, JSON.stringify(state));
  w.wallet = await w.reopen({ services: w.sandbox.services });
  for (const gap of [1, 10, 60]) { pass(w, gap); await w.wallet.tick(); }
  expect((await w.wallet.getJob(delivered.id, true)).status).toBe("delivered");
});

const zip = archive();
const file = { bytes: zip.length, kind: "zip" };
const url = workerUrl.padEnd(64, "x");
const hash = createHash("sha256").update(zip).digest("hex");
const changedFile = "The file at the provider's address changed or is gone. Nothing was paid.";
const checkFile = "Check the file in Market before you pay.";

it("requires a recorded file when a provider first returns a file at approval", async () => {
  const body = Buffer.from([0xff, 0x80]);
  const hosted = createHostedServices({ publicFetcher: async () => body });
  let asFile = false;
  w = await startWorld({ services: base => ({ ...base,
    fetchResult: async input => asFile ? hosted.fetchResult(input) : { bytes: body, uri: url },
  }) });
  const { wallet } = w;
  const { delivered, balances } = await fingerprintOnly(w, 3600, 79, undefined, { url, body, requiresFile: false });
  expect(delivered.result?.file).toBeUndefined();
  const quote = (await wallet.reviewRecord(delivered.id)).quote!;
  const shown = await ownerShown(wallet, delivered.id, quote);
  const before = await balances();
  asFile = true;
  await expect(wallet.approveJob(delivered.id, undefined, true, undefined, quote.id, undefined, undefined, shown, undefined, shown.hash))
    .rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  expect(await balances()).toEqual(before);
});

async function replaceSubmission(world: World, task: Address, bidder: Address,
  changes: { submissionCount: number } | { proofHash: Uint8Array; resultData: Uint8Array }) {
  const [claim] = await findClaimPda({ task, bidder });
  const [pda] = await findTaskSubmissionPda({ claim });
  const account = world.sandbox.market.svm.getAccount(pda);
  if (!account.exists) throw Error("missing submission");
  const previous = getTaskSubmissionDecoder().decode(account.data);
  world.sandbox.market.svm.setAccount({ ...account, data: getTaskSubmissionEncoder().encode({ ...previous, ...changes }) } as never);
}

it("pays for an outside file on a hired service that allows text alone", async () => {
  const hosted = createHostedServices({ publicFetcher: async uri => {
    if (uri === url) return zip;
    throw Object.assign(Error("absent"), { status: 404 });
  } });
  w = await startWorld({ services: base => ({ ...base, fetchResult: hosted.fetchResult, probeDelivery: hosted.probeDelivery! }) });
  const { wallet, sandbox, listing } = w;
  const agent = await wallet.createAgent("Buyer");
  await wallet.setPolicy(agent.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(agent.id, { usdCents: 300 });
  const { job } = await wallet.hire({ agentId: agent.id, listing, request: "A short poem.",
    outputs: { requiredFiles: [], allowTextOnly: true } });
  expect(await sandbox.workOnce()).toBe(1);
  await replaceSubmission(w, job.task as Address, (await readListing(sandbox.chain, listing))!.providerAgent,
    { proofHash: Buffer.from(hash, "hex"), resultData: Buffer.from(url) });
  await wallet.tick();
  const pending = await wallet.getJob(job.id, true);
  expect(pending.deliveryUnread).toBe("external");
  const view = await wallet.openJobSource(job.id, pending.externalDelivery!);
  expect(view).toMatchObject({ kind: "hire", canApprove: true, result: { hash, file, uri: url } });
  expect(view.deliveryLack).toBeUndefined();
  const quote = (await wallet.reviewRecord(job.id)).quote!;
  expect(quote.canPay).toBe(true);
  expect((await wallet.approveJob(job.id, undefined, true, undefined, quote.id, undefined, undefined,
    await ownerShown(wallet, job.id, quote), undefined, hash)).status).toBe("paid");
});

async function outsideJob(mode: "owner" | "named" | "agent" | "limits" | "old" = "owner") {
  let answer: Uint8Array | null = mode === "old" ? null : zip;
  const control = Buffer.from("known store object");
  const object = createHash("sha256").update(control).digest("hex");
  let reads = 0;
  const hosted = createHostedServices({
    artifactBaseUrl: "https://store.test", artifactRegistryUrl: "https://registry.test",
    fixedStoreObjects: { "https://store.test": [object] },
    publicFetcher: async uri => {
      if (uri.endsWith(object)) return control;
      if (uri === workerUrl + "/wrong") return Buffer.from("another file");
      if (uri === url) {
        reads++;
        if (answer) return answer;
        throw Error("delivery exceeds the old size cap");
      }
      throw Object.assign(Error("absent"), { status: 404 });
    },
  });
  const lines: string[] = [];
  w = await startWorld({ config: { log: line => lines.push(line) },
    services: base => ({ ...base, fetchResult: hosted.fetchResult, probeDelivery: hosted.probeDelivery! }) });
  const { wallet } = w;
  let buyer: string | undefined;
  if (mode === "agent" || mode === "limits") {
    const agent = await wallet.createAgent("Buyer");
    buyer = agent.id;
    w.sandbox.fund(agent.address as Address, SOL);
    if (mode === "limits") await wallet.setLimits(buyer, await limitsFor(w, { work: null }));
    else await wallet.setPolicy(buyer, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  }
  const made = await fingerprintOnly(w, 5 * 3600, 79, buyer, { url, body: zip, requiresFile: mode === "named" });
  expect(reads).toBe(0);
  expect(made.delivered.deliveryUnread).toBe("external");
  const delivered = mode === "old" ? made.delivered : await wallet.openJobSource(made.delivered.id, made.delivered.externalDelivery!);
  expect(reads).toBe(mode === "old" ? 0 : 1);
  return { ...made, delivered, id: made.delivered.id, buyer, world: w, lines, reads: () => reads,
    serve: (body: Uint8Array | null) => { answer = body; } };
}

it.each(["owner", "named"] as const)("checks an outside file for the person, from the socket to payment and after (%s)", async mode => {
  const { world, id, delivered, reads, lines } = await outsideJob(mode);
  const { wallet, dataDir } = world;
  expect(delivered).toMatchObject({ status: "delivered", canApprove: true, result: { hash, uri: url, verified: true, text: null, files: [], file } });
  expect(delivered.deliveryLack).toBeUndefined();
  if (mode === "named") {
    pass(world, 211);
    await wallet.tick();
    expect((await wallet.getJob(id, true)).requiredFileNotice).toContain("poem.txt");
  }
  const socketPath = join(dataDir, "wallet.sock");
  const token = "offline-delivery-person-0123456789abcdef";
  const server = await serveWallet({ wallet, socketPath, ownerToken: token, agentExists: a => wallet.hasAgent(a) });
  const owner = await connectWallet({ socketPath, token });
  try {
    const before = reads();
    const { quote } = await owner.call("jobs.reviewRecord", { jobId: id, termsOnly: true });
    expect(reads()).toBe(before);
    expect(quote?.canPay).toBe(true);
    if (mode === "named") expect(quote?.missingRequiredFiles).toEqual(["poem.txt"]);
    expect(quote?.fileChangeAt).toBeUndefined();
    const params = { jobId: id, quoteId: quote!.id, shown: await ownerShown(wallet, id, quote!) };
    for (const bad of [params, { ...params, checkedFile: "f".repeat(64) }])
      await expect(owner.call("jobs.approve", bad)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: checkFile });
    const paid = await owner.call("jobs.approve", { ...params, checkedFile: hash });
    expect(paid.job.status).toBe("paid");
    expect((await owner.call("jobs.delivery", { jobId: id })).result).toMatchObject({ hash, file, text: null });
    for (const text of [JSON.stringify(paid), readFileSync(join(dataDir, "state.json"), "utf8"), lines.join("")]) {
      expect(text.length).toBeLessThan(256 * 1024);
      expect(text).not.toContain("A".repeat(512));
    }
  } finally { owner.close(); await server.close(); }
});

it.each(["changed", "gone", "new round", "signing delay"])("does not pay after the owner checked an outside file (%s)", async change => {
  const { world, id, serve, delivered, balances } = await outsideJob();
  const { wallet, sandbox } = world;
  const quote = (await wallet.reviewRecord(id)).quote!;
  expect(delivered.result).toMatchObject({ file });
  const shown = await ownerShown(wallet, id, quote);
  const before = await balances();
  if (change === "new round") {
    await replaceSubmission(world, delivered.task as Address, delivered.provider as Address, { submissionCount: 2 });
  } else if (change === "signing delay") {
    const clientFor = sandbox.chain.clientFor;
    vi.spyOn(sandbox.chain, "clientFor").mockImplementation((payer, options) => {
      if (options?.review) { world.clock.now += 61_000; serve(null); }
      return clientFor(payer, options);
    });
  } else serve(change === "gone" ? null : Buffer.from("<html>sign in</html>"));
  pass(world, 2);
  await expect(wallet.approveJob(id, undefined, true, undefined, quote.id, undefined, undefined, shown, undefined, hash))
    .rejects.toThrow(change === "new round" ? /changed/ : changedFile);
  if (change !== "new round")
    expect((await wallet.reviewRecord(id)).quote).toMatchObject({ canPay: false, paymentBlockedReason: changedFile });
  expect(await balances()).toEqual(before);
});

it.each(["agent", "limits"] as const)("keeps an outside file out of chat approvals (%s)", async mode => {
  const { world, buyer, id, balances } = await outsideJob(mode);
  const { wallet, dataDir } = world;
  const quote = (await wallet.reviewRecord(id)).quote!;
  const before = await balances();
  const socketPath = join(dataDir, "wallet.sock");
  const token = "offline-delivery-agent-0123456789abcdef";
  const server = await serveWallet({ wallet, socketPath, ownerToken: token, agentExists: a => wallet.hasAgent(a) });
  const agent = await connectWallet({ socketPath, token: agentToken(token, buyer!), actAs: buyer! });
  try {
    const status = await runMarketTool(agent, buyer!, "market_status", { job_id: id });
    expect(status.job?.can).not.toContain("approve");
    expect(JSON.stringify(status)).toContain("Open the job in Market");
    expect(status.job?.delivery).toMatchObject({ file });
    await expect(agent.call("jobs.approve", { jobId: id, quoteId: quote.id, checkedFile: hash }))
      .rejects.toMatchObject({ code: "NOT_ALLOWED", message: checkFile });
    expect((await runMarketTool(agent, buyer!, "market_review", { job_id: id, action: "approve", quote_id: quote.id })).ok).toBe(false);
    expect(await balances()).toEqual(before);
  } finally { agent.close(); await server.close(); }
});

it.each([3, 2])("checks a 0.1.48 outside file miss on the first pass with under %i hours left", async hours => {
  const { world, id, serve, balances, reads } = await outsideJob("old");
  if (hours === 2) world.wallet.turnDownUnreadableSetting(false);
  const controls = [];
  for (const [seed, path] of [[80, "/wrong"], [81, "/absent"]] as const)
    controls.push((await fingerprintOnly(world, 5 * 3600, seed, undefined, { url: workerUrl + path, body: zip, requiresFile: false })).delivered.id);
  for (const gap of [41, 60, ...(hours === 2 ? [61] : [])]) { pass(world, gap); await world.wallet.tick(); }
  await world.wallet.close();
  const state: WalletState = JSON.parse(readFileSync(join(world.dataDir, "state.json"), "utf8"));
  const old = state.jobs[id]!;
  old.deliveryMiss = { hash, why: "unpublished", workerIssue: "unreachable" };
  if (old.deliveryRead) old.deliveryRead.warnedAt = world.clock.now;
  writeFileSync(join(world.dataDir, "state.json"), JSON.stringify(state));
  pass(world, hours === 3 ? 50 : 30);
  const now = await world.sandbox.chain.clusterTime();
  expect(Math.ceil((old.reviewDeadlineAt! - now) / 3600)).toBe(hours);

  serve(zip);
  const before = await balances();
  const wallet = world.wallet = await world.reopen();
  await wallet.tick();
  const first = (await wallet.listJobs({ role: "buying" }, true)).find(job => job.id === id)!;
  expect(first.status).toBe("delivered");
  expect(reads()).toBe(0);
  const pending = await wallet.getJob(id, true);
  expect(pending.deliveryUnread).toBe("external");
  expect(await wallet.openJobSource(id, pending.externalDelivery!)).toMatchObject({ result: { hash, uri: url, file } });
  expect(reads()).toBe(1);
  pass(world, 12); await wallet.tick();
  expect((await balances())[1]).toEqual(before[1]);
  for (const other of controls)
    expect((await wallet.getJob(other, true)).status).toBe("delivered");
  const quote = (await wallet.reviewRecord(id)).quote!;
  expect(quote.canPay).toBe(true);
  expect((await wallet.approveJob(id, undefined, true, undefined, quote.id, undefined, undefined,
    await ownerShown(wallet, id, quote), undefined, hash)).status).toBe("paid");
});

it.each([true, false])("shows an outside file in the provider's own view (request kept %s)", async kept => {
  const { world, delivered, reads } = await outsideJob();
  const { wallet } = world;
  const agent = await wallet.createAgent("Provider");
  const task = delivered.task!;
  const [pointer] = await findTaskJobSpecPda({ task: task as Address });
  const original = world.sandbox.chain.readAccount;
  const account = vi.spyOn(world.sandbox.chain, "readAccount").mockImplementation(async key =>
    key === pointer ? null : original(key));
  const work = vi.spyOn(EarnHost.prototype, "jobs").mockReturnValue([{ task, state: "delivered", request: kept ? "Archive" : "",
    acceptance: [], resultHashHex: hash, resultUri: url, createdAt: 1, at: 1, rewardLamports: CENT, earnedLamports: null,
    settlementSignature: null, title: null, listing: null, failure: null }]);
  try {
    const pending = await wallet.getJob("earn_" + agent.id + "_" + task, true);
    expect(pending.deliveryUnread).toBe("external");
    const before = reads();
    expect(await wallet.openJobSource(pending.id, pending.externalDelivery!)).toMatchObject({
      role: "working", canApprove: false, result: { file, hash, text: null, uri: url },
    });
    expect(reads()).toBe(before + 1);
  } finally { work.mockRestore(); account.mockRestore(); }
});

it("waits for the person, refuses a chat's press, then reads just this delivery once", async () => {
  const away = "https://worker.test/one";
  const body = Buffer.from("The poem the buyer asked for.");
  let knocks = 0;
  const hosted = createHostedServices({ publicFetcher: async uri => {
    if (uri !== away) throw Object.assign(Error(), { status: 404 });
    knocks++;
    return body;
  }, artifactBaseUrl: "https://store.test", artifactRegistryUrl: "https://registry.test" });
  w = await startWorld({ services: base => ({ ...base, fetchResult: hosted.fetchResult, probeDelivery: hosted.probeDelivery! }) });
  const { wallet, dataDir } = w;
  const agent = await wallet.createAgent("Buyer");
  w.sandbox.fund(agent.address as Address, SOL);
  await wallet.setPolicy(agent.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  const make = async (seed: number) => (await fingerprintOnly(w!, 3600, seed, agent.id, { url: away, body, requiresFile: false })).delivered;
  const first = await make(79);
  const second = await make(80);
  const socketPath = join(dataDir, "wallet.sock");
  const token = "offline-delivery-person-0123456789abcdef";
  const server = await serveWallet({ wallet, socketPath, ownerToken: token, agentExists: a => wallet.hasAgent(a) });
  const person = await connectWallet({ socketPath, token });
  const chat = await connectWallet({ socketPath, token: agentToken(token, agent.id), actAs: agent.id });
  try {
    const params = { jobId: first.id, openSource: first.externalDelivery! };
    const status = await runMarketTool(chat, agent.id, "market_status", { job_id: first.id });
    expect(knocks).toBe(0);
    expect(JSON.stringify(status)).toContain("The worker's server will see your internet address.");
    expect(params.openSource).toMatch(/^[a-f0-9]{64}$/);
    await expect(chat.call("jobs.get", params)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(chat.call("jobs.reviewRecord", { jobId: first.id, openEvidence: "a".repeat(64) })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(person.call("jobs.get", { ...params, jobId: second.id })).rejects.toThrow();
    expect(knocks).toBe(0);
    const opened = await person.call("jobs.get", params);
    expect(opened.job.result).toMatchObject({ text: body.toString(), verified: true });
    expect((await wallet.getJob(second.id, true)).deliveryUnread).toBe("external");
    const quote = (await wallet.reviewRecord(first.id)).quote!;
    const shown = await ownerShown(wallet, first.id, quote);
    expect((await person.call("jobs.approve", { jobId: first.id, quoteId: quote.id, shown })).job.status).toBe("paid");
    await wallet.tick();
    const draft = await wallet.draftReview(second.id, "reject", "I cannot read this here.");
    expect((await wallet.confirmReview(second.id, draft, true)).status).toBe("in_review");
    expect(knocks).toBe(1);
  } finally { person.close(); chat.close(); await server.close(); }
});

it("offers the buyer's text only on a held job and keeps the checked copy across restart", async () => {
  w = await startWorld();
  const { wallet, sandbox, dataDir } = w;
  const { delivered } = await fingerprintOnly(w, 3600);
  const agent = await wallet.createAgent("Seller");
  const task = delivered.task as Address;
  const [pointer] = await findTaskJobSpecPda({ task });
  const account = sandbox.market.svm.getAccount(pointer);
  if (!account.exists) throw Error("missing job text");
  const payload = { title: "Short verse", instructions: "Write a poem with two lines." };
  const hash = await values.canonicalJobSpecHash(payload);
  const original = getTaskJobSpecDecoder().decode(account.data);
  sandbox.market.svm.setAccount({ ...account, data: getTaskJobSpecEncoder().encode({ ...original,
    jobSpecHash: hash.bytes, jobSpecUri: "https://1.1.1.1/job" }) } as never);
  const stateDir = join(dataDir, "held");
  const state = emptyState();
  state.openClaim = { task, phase: "claimed", claimedAt: new Date().toISOString() };
  saveState(stateDir, state);
  const folder = vi.spyOn(EarnHost.prototype, "stateDir").mockReturnValue(stateDir);
  const stream = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
  const read = vi.spyOn(https, "get").mockImplementation(((_options: unknown, accept: (response: typeof stream) => void) => {
    accept(stream);
    stream.end(JSON.stringify({ payload, integrity: { algorithm: "sha256", canonicalization: "json-stable-v1", payloadHash: hash.hex } }));
    return new EventEmitter();
  }) as typeof https.get);
  try {
    const id = "earn_" + agent.id + "_" + task;
    const listed = (await wallet.listJobs({ role: "working", agentId: agent.id }, true))[0]!;
    expect(read).not.toHaveBeenCalled();
    expect(listed.externalRequest).toMatch(/^[a-f0-9]{64}$/);
    await expect(wallet.openJobSource(id, "a".repeat(64))).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect((await wallet.openJobSource(id, listed.externalRequest!)).request).toBe(payload.instructions);
    await wallet.close();
    w.wallet = await w.reopen();
    expect((await w.wallet.getJob(id, true)).request).toBe(payload.instructions);
    expect(read).toHaveBeenCalledTimes(1);
  } finally { read.mockRestore(); folder.mockRestore(); }
});

it("offers another press for a long outside text after its checked bytes have left memory", async () => {
  const away = "https://worker.test/long";
  const body = Buffer.from("a".repeat(22000) + "End.");
  let calls = 0;
  const hosted = createHostedServices({ publicFetcher: async uri => {
    if (uri !== away) throw Object.assign(Error(), { status: 404 });
    calls++;
    return body;
  } });
  w = await startWorld({ services: base => ({ ...base, fetchResult: hosted.fetchResult, probeDelivery: hosted.probeDelivery! }) });
  const { delivered } = await fingerprintOnly(w, 3600, 79, undefined, { url: away, body, requiresFile: false });
  expect(calls).toBe(0);
  const open = await w.wallet.openJobSource(delivered.id, delivered.externalDelivery!);
  expect(open.result?.textTruncated).toBe(true);
  expect((await w.wallet.jobDelivery(open.id, true)).text).toBe(String(body));
  await w.wallet.close();
  w.wallet = await w.reopen();
  const after = await w.wallet.getJob(open.id, true);
  expect(calls).toBe(1);
  expect(after.externalDelivery).toBe(delivered.externalDelivery);
  await w.wallet.openJobSource(open.id, after.externalDelivery!);
  expect((await w.wallet.jobDelivery(open.id, true)).text).toBe(String(body));
  expect(calls).toBe(2);
});
