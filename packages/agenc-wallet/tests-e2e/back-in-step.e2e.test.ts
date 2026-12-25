// AgenC's server is there again and shows the network as it was a hundred slots ago, for two minutes, or it falls behind right after it was
// taken back. A lot happened over the public connection just before. No card, no balance and no record goes back to what was, nothing is
// sent a second time, and money that is held does not count as free.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, KeyPairSigner } from "@solana/kit";
import { findTaskJobSpecPda, getTaskJobSpecDecoder } from "@tetsuo-ai/marketplace-sdk";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { twoServers } from "./agenc-away.js";
import { CENT, confirmDecision, setEarnWithApproval } from "./harness.js";
import { ownProviderWorld, STEPS, type Opened, type Step } from "./own-provider.js";
import { executor, limitsFor } from "./standing-world.js";

let made: Awaited<ReturnType<typeof ownProviderWorld>>, opened: Opened | undefined, slow: { listing: Address; signer: KeyPairSigner }, agentId: string | undefined;
beforeAll(async () => {
  made = await ownProviderWorld(6, { jobs: 14, earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {} } });
  // A service whose provider the test holds the key of.
  const { market } = made.world.sandbox, funded = market.fundedSigner.bind(market);
  let signer!: KeyPairSigner;
  Object.assign(market, { fundedSigner: async (amount?: bigint) => signer = await funded(amount) });
  const listing = await made.world.sandbox.addService({ name: "Slow Haiku", summary: "Takes its time.", category: "writing", priceLamports: 95n * CENT, replyPrefix: "x" });
  Object.assign(market, { fundedSigner: funded });
  slow = { listing, signer };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
}, 240_000);
afterEach(async () => { await opened?.close(); opened = undefined; });
afterAll(() => { vi.useRealTimers(); });

type Job = { id: string; task: string; status: string; statusText: string };
const records = () => (JSON.parse(readFileSync(join(made.world.dataDir, "state.json"), "utf8")) as { jobs: Record<string, { providerGaveBack?: boolean; changesRequested?: boolean; chainStatus: string; providerAgent: string }> }).jobs;

it.each([["is a hundred slots behind when it is back", false], ["falls behind right after it was taken back", true]])("shows nothing of what was while AgenC's server %s", async (_name, later) => {
  const two = twoServers(made, { random: () => 0 }), w = opened = await made.open({ more: two.more }), { app, wallet } = w;
  const get = async <T>(work: () => Promise<unknown>) => { const answer = await w.timed(work) as { value?: T; error?: Error }; expect(answer.error, w.log.slice(-8).join("\n")).toBeUndefined(); return answer.value!; };
  const cards = async () => (await get<{ jobs: Job[] }>(() => app.call("jobs.list", { role: "buying", limit: 200 }))).jobs;
  await w.later(40_000);
  // An agent that takes jobs by itself, under limits, and a job for it.
  if (!agentId) {
    agentId = (await get<{ id: string }>(() => wallet.createAgent("Seller"))).id;
    wallet.chooseWork(agentId, true);
    await get(() => wallet.fundAgent(agentId!, { usdCents: 4000 }));
    await get(() => setEarnWithApproval(wallet, agentId!, true));
    await get(async () => wallet.setLimits(agentId!, await limitsFor(made.world, { work: { jobs: 9, totalCents: 900 } })));
  }
  const journal = () => loadState(join(made.world.dataDir, "earn", agentId!)), works = async (task: string, action: "claim" | "submit") => {
    const quote = await get<{ id: string }>(() => wallet.quoteWork(agentId!, task, action, undefined, true));
    await get(() => wallet.applyWork(agentId!, quote.id));
  };
  const { task } = await get<{ task: string }>(() => made.world.sandbox.postOpenJob({ title: "Write a line", instructions: "Write one friendly line.", rewardLamports: 100n * CENT, deadlineSeconds: 7_200 }));
  // A hire that its provider has not started yet.
  const known = new Set((await cards()).map(job => job.id)), quote = await get<{ approval: { id: string } }>(() => app.call("wallet.quoteHire", { agentId: w.agentId, listing: slow.listing, request: "Write a slow haiku." }));
  await get(() => app.call("approvals.decide", { approvalId: quote.approval.id, approve: true }));
  const hired = (await cards()).find(job => !known.has(job.id))!;

  two.agenc.away = "no answer";
  await w.later(75_000);
  // Everything happens between two questions whether the server is there again, half a minute apart.
  const asked = () => two.agenc.calls.filter(call => call.method === "getLatestBlockhash").length, before = asked();
  while (asked() === before) await w.later(500);
  const person = async (name: Step) => { const step = STEPS[name](w), id = await get<string>(step.price); expect(await get(() => step.yes(id))).toBe(step.done); };
  await person("sending money");
  await works(task, "claim");
  await person("paying for a delivery");
  const turned = w.delivery().jobId, changed = w.delivery().jobId, delivers = made.working.shift()!;
  await get(() => confirmDecision(wallet, turned, "reject"));
  await get(() => confirmDecision(wallet, changed, "change"));
  const { sandbox } = made.world, spec = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount((await findTaskJobSpecPda({ task: hired.task as Address }))[0]))!);
  await get(() => sandbox.chain.clientFor(slow.signer).claimTaskWithJobSpec({ task: hired.task as Address, worker: records()[hired.id]!.providerAgent as Address, authority: slow.signer, jobSpecHash: Uint8Array.from(spec.jobSpecHash) }));
  await get(delivers.deliver);
  for (const jobId of [hired.id, delivers.jobId]) await get(() => app.call("jobs.get", { jobId }));

  /** What everybody is told. */
  const told = async () => {
    const over = await get<{ offline: boolean; main: { balance: { lamports: string }; usdcBalance: { units: string } } }>(() => app.call("overview", { fresh: true }));
    for (const jobId of [turned, changed, hired.id, delivers.jobId]) await get(() => app.call("jobs.get", { jobId }));
    const { left } = await get<{ left: { jobs: number; riskCents: number; networkLamports: string } }>(() => wallet.limits(agentId!)), { openClaim, submissions, failedJobs } = journal();
    return { offline: over.offline, sol: over.main.balance.lamports, usdc: over.main.usdcBalance.units, cards: Object.fromEntries((await cards()).map(job => [job.id, job.status])),
      limits: [left.jobs, left.riskCents, left.networkLamports], holds: (await get<{ held: { task: string } | null }>(() => wallet.openWork(agentId!))).held?.task,
      journal: [openClaim?.task, submissions.length, failedJobs.length], gaps: (await get<{ gaps: unknown[] }>(() => app.call("wallet.moneyHistory", { limit: 3 }))).gaps };
  };
  await w.later(1_000);
  const now = await told(), sent = made.sentAt.size;
  expect(now).toMatchObject({ offline: false, cards: { [turned]: "in_review", [changed]: "changes_requested", [hired.id]: "working", [delivers.jobId]: "delivered" }, holds: task, gaps: [] });
  const receipts = two.free.calls.flatMap(call => call.signature ? [{ signature: call.signature, signedTransaction: call.wire!, lastValidBlockHeight: String(two.height() + 140) }] : []).slice(-3);

  const from = two.agenc.calls.length, inUse = () => two.agenc.calls.slice(from).some(call => call.ok && call.method !== "getLatestBlockhash");
  two.agenc.away = undefined;
  if (later) two.agenc.onCall = () => { if (two.agenc.calls.slice(from).some(call => call.method !== "getLatestBlockhash")) Object.assign(two.agenc, { onCall: undefined, behind: 100 }); };
  else two.agenc.behind = 100;
  for (const until = Date.now() + 120_000; Date.now() < until; await w.later(4_000)) {
    expect(await told(), w.log.slice(-6).join("\n")).toEqual(now);
    for (const receipt of receipts) {
      expect(await get(() => w.chain.reviewSendOutcome!(receipt))).toBe("landed");
      expect(await get(() => w.chain.sendNeverLands!(receipt).catch(() => false))).toBe(false);
    }
  }
  expect(inUse()).toBe(later);
  // It has caught up, and is in use again soon after that.
  two.agenc.behind = 0;
  const caught = two.agenc.calls.length;
  await w.later(100_000);
  expect(two.agenc.calls.slice(caught).filter(call => call.ok && call.method !== "getLatestBlockhash").length).toBeGreaterThan(5);
  expect(await told()).toEqual(now);
  expect(records()[hired.id]!.providerGaveBack).toBeUndefined();
  expect(records()[changed]!.changesRequested).toBe(true);
  expect(made.sentAt.size).toBe(sent);
  expect(made.past.refused.size).toBe(0);
  const handed = [...two.agenc.calls, ...two.free.calls].flatMap(call => call.signature ?? []);
  expect(new Set(handed).size).toBe(handed.length);
  // The agent is free for the next one.
  await works(task, "submit");
}, 240_000);
