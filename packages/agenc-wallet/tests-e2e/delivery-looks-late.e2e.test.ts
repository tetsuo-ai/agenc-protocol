// 0.1.31 regression, from the review of the first 0.1.31 build: a delivery recorded with nothing published, published
// later, before the change-request window opens. Its looks may wait (or have gone daily), so near the window every pass
// looks again, and the look right before an automatic change request is fresh: a delivery published since is read and
// never sent back, no public note is published, and no unsent decision keeps the wallet at the busy pace afterwards.
// Passes every 20 s with both clocks moved together; nobody opens the job. Then 30 minutes of the wallet's own timers
// at the server's pace (20 s with work open, 300 s idle), Market closed.
// DECISIONS_OUT=<file> appends every status change with its time, to compare with the 0.1.30 source.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findTaskJobSpecPda, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { PollPolicy } from "../src/poll-policy.js";
import { readProtocolConfig } from "../src/market.js";
import { startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { vi.useRealTimers(); await world?.wallet.close(); world = undefined; });
const realTimeout = setTimeout;

// The second: the turn-down setting off, so the change request 2 h before the end is the decision (with it on, a
// 24 h review is turned down 3 h before the end, before the delivery is published).
it.each([
  ["late-3h", "3 h review, published 40 min after it was recorded", 3 * 3600, 40, 70, true],
  ["late-24h", "24 h review, turn-down off, published 5 min before the change-request window, after its looks went daily", 24 * 3600, 22 * 60 - 5, 22 * 60 + 25, false],
] as const)("%s: %s", async (scenario, _words, windowSecs, publishAt, until, turnDown) => {
  const logs: string[] = [];
  let batches = 0;
  world = await startWorld({ config: { log: (line: string) => logs.push(line) }, chain: chain => new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === "readRawAccounts" && typeof value === "function") return (...args: unknown[]) => { batches += 1; return (value as (...a: unknown[]) => unknown).apply(target, args); };
    return value;
  } }) });
  const w = world;
  const { wallet, sandbox } = w;
  w.clock.now = Number(await sandbox.chain.clusterTime()) * 1000;
  if (!turnDown) wallet.turnDownUnreadableSetting(false, true);
  const { approval } = await wallet.quotePost({ request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 }, reviewWindowSecs: windowSecs });
  const posted = await wallet.decideApproval(approval!.id, true);
  const task = posted.task as Address;
  const worker = await sandbox.market.fundedSigner();
  const agentId = values.randomId32();
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  const client = sandbox.chain.clientFor(worker);
  await client.send([await facade.registerAgent({ authority: worker, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [workerAgent] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.send([await facade.claimTaskWithJobSpec({ task, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  const couplet = new TextEncoder().encode(`The moon leans close to hear the sea, late (${scenario})`);
  const proof = createHash("sha256").update(couplet).digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  const deliveredAt = w.clock.now;
  const lines: string[] = [];
  let status: string | undefined;
  let read = false;
  const check = async () => {
    const row = (await wallet.listJobs({ role: "buying" }, true)).find(job => job.id === posted.id)!;
    const at = `${Math.round((w.clock.now - deliveredAt) / 1000)}s`;
    if (row.status !== status) { status = row.status; lines.push(`DECISION ${scenario} job ${at} ${row.status}`); }
    if (!read && row.result) { read = true; lines.push(`READ ${scenario} job ${at}`); }
  };
  const step = async (minutes: number) => {
    for (let i = 0; i < minutes * 3; i++) { await wallet.tick(); await check(); w.clock.now += 20_000; sandbox.advanceClock(20); }
  };
  await step(publishAt);
  const uploader = sandbox.services.resultUploader(worker)!;
  await uploader.fetch(uploader.url, { method: "POST", body: couplet });
  await step(until - publishAt);
  const record = await wallet.reviewRecord(posted.id);
  lines.push(`RESULT ${scenario} publication ${record.publication ? record.publication.action ?? "some" : "none"}`);
  // Then 30 minutes of the wallet's own timers, the server's pace, Market closed: no decision left unsent keeps it busy.
  await wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  vi.setSystemTime(w.clock.now);
  const policy = new PollPolicy(() => Date.now());
  policy.set({ walletTickSeconds: 20, historySeconds: 300, looking: false, visible: false, backgroundPolling: true });
  w.wallet = await w.reopen({ polls: policy, now: () => Date.now() });
  w.wallet.start();
  await vi.advanceTimersByTimeAsync(60_000);
  await new Promise<void>(resolve => realTimeout(resolve, 50));
  batches = 0;
  // One second at a time with a real pause after each, so a read bounded by a 3 s timer (`reviewRead`) can finish.
  for (let i = 0; i < 1800; i++) { sandbox.advanceClock(1); await vi.advanceTimersByTimeAsync(1_000); await new Promise<void>(resolve => realTimeout(resolve, 5)); }
  lines.push(`RESULT ${scenario} batch reads in the 30 min after: ${batches}`);
  console.log(lines.join("\n"));
  console.log(`LOGS ${scenario}`, JSON.stringify(logs.filter(line => /change request|readab/.test(line)).slice(-6)));
  if (process.env.DECISIONS_OUT) appendFileSync(process.env.DECISIONS_OUT, lines.join("\n") + "\n");
  expect(record.publication).toBeUndefined();
  expect(read).toBe(true);
  expect(status).toBe("delivered");
  // The server's pace for a job waiting for review: a pass every 5 minutes, and the window's moments. 90 when an
  // unsent change request kept the wallet busy.
  expect(batches).toBeLessThanOrEqual(20);
}, 600_000);
