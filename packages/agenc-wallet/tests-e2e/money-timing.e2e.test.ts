// The automatic turn-down of an unreadable delivery under the server's slowest pace and
// under the quiet time after refusals. The wallet's own timer runs (start()), on fake timers; the wallet clock and
// the chain clock move with it.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findTaskJobSpecPda, getTaskJobSpecDecoder } from "@tetsuo-ai/marketplace-sdk";
import { readProtocolConfig } from "../src/market.js";
import { PollPolicy } from "../src/poll-policy.js";
import { eventually, startWorld, type World } from "./harness.js";

const realTimeout = setTimeout;
/** What happened, for the reviewer (console output is held back under fake timers). */
const say = (text: string) => { if (process.env.TIMING_OUT) appendFileSync(process.env.TIMING_OUT, `${text}\n\n`); };
let w: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await w?.wallet.close();
  w = undefined;
});

const MIN = 60_000;
/** The slowest pace the server can set: walletTick at its cap, the window hidden, no background polling. */
const SLOWEST = { walletTickSeconds: 4 * 900, historySeconds: 3_600, backgroundPolling: false, visible: false, looking: false };

/** Post a job, let an outside worker claim it, and return a function that records a fingerprint-only delivery. */
async function claimed(world: World, reviewWindowSecs: number) {
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({ request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 }, reviewWindowSecs });
  const posted = await wallet.decideApproval(approval!.id, true);
  const task = posted.task as Address;
  const worker = await sandbox.market.fundedSigner();
  const agentId = new Uint8Array(32).fill(79);
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  const client = sandbox.chain.clientFor(worker);
  await client.send([await facade.registerAgent({ authority: worker, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [workerAgent] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.send([await facade.claimTaskWithJobSpec({ task, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  await eventually(async () => {
    await wallet.tick();
    return (await wallet.getJob(posted.id, true)).status === "delivered" ? null : true;
  });
  const couplet = new TextEncoder().encode("The moon leans close to hear the sea\nAnd hums along in silver key");
  const proof = createHash("sha256").update(couplet).digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  const instruction = await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData });
  return { id: posted.id, deliver: () => client.send([instruction]), balances: () => Promise.all([wallet.mainAddress, worker.address].map(world.balance)) };
}

/** Reopen the wallet with its own timer running on fake timers. */
async function underTimer(world: World, polls: PollPolicy, log: string[], overrides: Parameters<World["reopen"]>[0] = {}) {
  await world.wallet.close();
  vi.useFakeTimers();
  world.wallet = await world.reopen({ polls, log: line => log.push(`${Math.round((world.clock.now - T0) / MIN)}m ${line}`), ...overrides });
  world.wallet.start();
}
let T0 = 0;

/** Wallet clock, chain clock and timers move together. */
async function advance(world: World, minutes: number, stepMs = 1_000) {
  for (let left = minutes * MIN; left > 0; left -= stepMs) {
    const step = Math.min(stepMs, left);
    world.clock.now += step;
    world.sandbox.advanceClock(step / 1000);
    await vi.advanceTimersByTimeAsync(step);
    await new Promise<void>(resolve => realTimeout(resolve, 2));
  }
}

async function slowestPace(windowHours: number, deliverAfterMin: number) {
  const log: string[] = [];
  w = await startWorld();
  const job = await claimed(w, windowHours * 3600);
  const polls = new PollPolicy(() => Date.now());
  polls.set(SLOWEST);
  expect(polls.busyTickMs()).toBe(900_000);
  await underTimer(w, polls, log);
  await advance(w, 2);                  // the first pass
  await advance(w, deliverAfterMin);    // where in the 15 minute pace the delivery lands
  T0 = w.clock.now;
  await job.deliver();
  const before = await job.balances();
  // Up to the landing margin (2 minutes) before the review time ends.
  if (windowHours > 6) await advance(w, windowHours * 60 - 200, 15_000);   // the long wait, in coarse steps
  await advance(w, Math.min(windowHours * 60, 200) - 3);
  const view = await w.wallet.getJob(job.id, true);
  return { log, view, moved: String(await job.balances()) !== String(before) };
}

it("24 h review window at the slowest pace: the delivery is turned down before the review time ends", async () => {
  const { log, view } = await slowestPace(24, 1);
  say(log.filter(line => /delivery read|readability|change request/.test(line)).join("\n"));
  expect(view.status).toBe("in_review");
  expect(view.deliveryRead?.turnedDown).toBe(true);
}, 600_000);

it.each([[1, "just after a pass"], [14, "just before a pass"]])(
  "1.5 h review window at the slowest pace, delivered %i min into the pace (%s): what the wallet does", async (offset) => {
    const { log, view } = await slowestPace(1.5, offset);
    say(`offset ${offset}: status ${view.status}, deliveryRead ${JSON.stringify(view.deliveryRead)}\n` +
      log.filter(line => /delivery read|readability|change request|Asked for changes/.test(line)).join("\n"));
    // The delivery must not still be waiting to be paid when its review time is over.
    expect(view.status).not.toBe("delivered");
  }, 300_000);

it("1.5 h review window at the built-in pace (60 s): what the wallet does", async () => {
  const log: string[] = [];
  w = await startWorld();
  const job = await claimed(w, 1.5 * 3600);
  await underTimer(w, new PollPolicy(() => Date.now()), log);
  await advance(w, 2);
  T0 = w.clock.now;
  await job.deliver();
  await advance(w, 87);
  const view = await w.wallet.getJob(job.id, true);
  say(`built-in pace: status ${view.status}, deliveryRead ${JSON.stringify(view.deliveryRead)}\n` +
    log.filter(line => /delivery read|readability|change request|Asked for changes/.test(line)).join("\n"));
  expect(view.status).not.toBe("delivered");
}, 300_000);

// Item 2. The day allowance is used up: every read is refused with Retry-After until 00:00 UTC (PollPolicy caps
// the quiet time at 1 h and starts a new hour at each refused pass; open work keeps its pace meanwhile). At the reset the connection answers again.
async function afterReset(refusedMinutes: number) {
  const log: string[] = [];
  const polls = new PollPolicy(() => Date.now());
  let refusing = false;
  let refused = 0;
  w = await startWorld({ chain: chain => new Proxy(chain, { get(target, key) {
    const value = Reflect.get(target, key);
    if (typeof value !== "function") return value;
    if (!refusing || key === "clientFor" || key === "sendSigned") return value.bind(target);
    return async () => {
      refused += 1;
      polls.noteRefusal(52_885_000);
      throw new Error("HTTP 429: MARKETPLACE_RPC_DAILY_LIMIT_REACHED");
    };
  } }) });
  const job = await claimed(w, 6 * 3600);
  await underTimer(w, polls, log);
  await advance(w, 2);
  T0 = w.clock.now;
  await job.deliver();
  await advance(w, 80);                        // looks 1, 2 and 3: unreadable, far enough apart; 4 h 40 min left
  expect((await w.wallet.getJob(job.id, true)).deliveryRead?.state).toBe("unreadable");
  refusing = true;                             // the allowance is used up
  await advance(w, refusedMinutes, 15_000);    // the gate opens meanwhile (3 h left) but nothing can be read
  expect(refused).toBeGreaterThan(0);
  refusing = false;                            // 00:00 UTC: the connection answers again
  const left = 360 - 80 - refusedMinutes;
  const quietFor = Math.round((polls.backoffUntil - Date.now()) / MIN);
  await advance(w, left - 3);                  // up to 3 minutes before the review time ends
  const view = await w.wallet.getJob(job.id, true);
  say(`reset ${left} min before the review end: still quiet for ${quietFor} min after it, status ${view.status}\n` +
    log.filter(line => /delivery read|readability/.test(line)).join("\n"));
  return view;
}

it("allowance reset 70 minutes before the review end: the turn-down still lands (31 quiet minutes after the reset)", async () => {
  expect((await afterReset(210)).status).toBe("in_review");
}, 600_000);

// The connection answers again 25 minutes before the review end: open work kept its pace in the quiet time, so the
// turn-down lands.
it("allowance reset 25 minutes before the review end: the turn-down still lands", async () => {
  expect((await afterReset(255)).status).toBe("in_review");
}, 600_000);
