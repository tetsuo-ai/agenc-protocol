// 0.1.31 regression, from the second review: an automatic turn-down whose quote read gives up (after 3 s, and 3 s more
// for each read for the job that gave up in a row before it, at most 15 s) is weighed again at the job's next pass, and no
// change is asked meanwhile. On a busy computer or a slow connection that read can lose its race; before this, the change
// request then went in the same pass instead.
// The read keeps giving up here, in some cases until near the review end, and each decision still lands before its own
// deadline (2 minutes before the end): the turn-down at the first pass whose read answers, or the change request in the
// last passes that still have time for it. The wallet's own timers run on fake time, at the server's pace (a wake every
// 20 s), in a hold (the marketplace's daily limit: passes only for jobs that need one), at the built-in pace (60 s), at
// the slowest one (15 min), with the server slowing the pace down while a turn-down waits, and with reads that always
// take 4 s.
// DECISIONS_OUT=<file> appends each decision with the review time left at it.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findTaskJobSpecPda, getDisputeBondSize, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { inspectJob, readProtocolConfig } from "../src/market.js";
import { DEFAULT_POLL_SETTINGS, PollPolicy } from "../src/poll-policy.js";
import { startWorld, type World } from "./harness.js";

const realTimeout = setTimeout;
const MIN = 60;
const HOUR = 60 * MIN;
const REVIEW_SECS = 3.5 * HOUR;
/** The landing margin: an automatic decision is not handed over with less than this left. */
const MARGIN_SECS = 2 * MIN;
/** The longest the wallet waits for an automatic decision's quote read. */
const LONGEST_READ_MS = 15_000;
/** What the chain shows once a delivery waiting for review was decided. */
const DECISIONS: Record<string, string> = { reject_frozen: "turned down", in_progress: "changes asked" };
const PACES = {
  server: { walletTickSeconds: 20, historySeconds: 300, looking: false, visible: false, backgroundPolling: true },
  "built-in": { ...DEFAULT_POLL_SETTINGS },
  slowest: { walletTickSeconds: 900, historySeconds: 3_600, looking: false, visible: false, backgroundPolling: false },
};

let world: World | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await world?.wallet.close();
  world = undefined;
});

/**
 * Whether a quote read answers (true), never does (false), or answers after that many seconds: given the review time left
 * (s), how many times the wallet weighed the turn-down so far, which quote read since then it is (the turn-down's own is
 * the first, the change request's comes after it), and whether the server slowed the pace down (`slowedAt` in `play`).
 */
type Answers = (left: number, weighed: number, read: number, slowed: boolean) => boolean | number;

/**
 * A world whose quote reads follow `answers` once `on`. Only a quote reads the rent of a dispute bond (`disputeDeposit`).
 * `open` counts the wallet's chain calls under way, without the ones that never answer. `calledAt` is when the last began, or
 * for one that never answers, when the wallet gives up on it at the latest: until then its pass is still going.
 */
async function quotesThat(answers: Answers) {
  const quotes = { on: false, deadline: 0, weighed: 0, read: 0, open: 0, calledAt: 0, slowed: false };
  const w = await startWorld({
    config: { now: () => Date.now() },
    chain: chain => new Proxy(chain, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (quotes.on && key === "getMinimumBalanceForRentExemption" && args[0] === getDisputeBondSize()) {
          quotes.read += 1;
          const answer = answers((quotes.deadline * 1000 - Date.now()) / 1000, quotes.weighed, quotes.read, quotes.slowed);
          if (answer === false) {
            quotes.calledAt = Math.max(quotes.calledAt, Date.now() + LONGEST_READ_MS);
            return new Promise(() => undefined);
          }
          if (typeof answer === "number") {
            quotes.calledAt = Math.max(quotes.calledAt, Date.now() + answer * 1000);
            return new Promise(resolve => setTimeout(resolve, answer * 1000)).then(() => value.apply(target, args));
          }
        }
        const result = value.apply(target, args);
        if (!(result instanceof Promise)) return result;
        quotes.calledAt = Math.max(quotes.calledAt, Date.now());
        quotes.open += 1;
        return result.finally(() => { quotes.open -= 1; });
      };
    } }),
  });
  world = w;
  return { w, quotes };
}

/** A request, taken and delivered by an outside worker with a fingerprint and nothing published. */
async function hashOnly(w: World) {
  const { wallet, sandbox } = w;
  const { approval } = await wallet.quotePost({ request: "Write a rhyming couplet about the moon.", reward: { usdCents: 45 }, reviewWindowSecs: REVIEW_SECS });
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
  const proof = createHash("sha256").update(`nothing published ${Math.random()}`).digest();
  const resultData = new Uint8Array(64);
  resultData.set(new TextEncoder().encode(proof.toString("hex")));
  await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  return { task, deadline: Number(await sandbox.chain.clusterTime()) + REVIEW_SECS };
}

/**
 * Runs the job to its decision, or to a minute before the review end: what the chain shows, and the review time left then.
 * `slowedAt`: from this much review time left (s), the server slows the pace down to its slowest between two passes.
 */
async function play(scenario: string, pace: keyof typeof PACES, held: boolean, answers: Answers, slowedAt = 0) {
  const { w, quotes } = await quotesThat(answers);
  const { task, deadline } = await hashOnly(w);
  const logs: string[] = [];
  await w.wallet.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(Number(await w.sandbox.chain.clusterTime()) * 1000);
  const policy = new PollPolicy(() => Date.now());
  policy.set(PACES[pace]);
  w.wallet = await w.reopen({ polls: policy, log: line => {
    logs.push(line);
    // The look right before the turn-down's quote read.
    if (line.includes("before turning down")) { quotes.weighed += 1; quotes.read = 0; }
  } });
  w.wallet.start();
  if (held) policy.noteRefusal(6 * HOUR * 1000);
  Object.assign(quotes, { on: true, deadline });
  let decided: string | undefined;
  const left = async () => deadline - Number(await w.sandbox.chain.clusterTime());
  // Both clocks move together: 10 s at a time while the wallet is quiet (its wakes are on that grid), 1 s at a time during
  // a pass and 10 s after its last chain call. They move on only once the calls of the step before are over (three quiet
  // looks in a row), so only the reads chosen above give up, on a busy computer too.
  for (let now = await left(); now > MIN && decided === undefined; now = await left()) {
    const quietFor = Date.now() - quotes.calledAt;
    if (now <= slowedAt && quietFor >= 2_000 && !quotes.slowed) {
      quotes.slowed = true;
      policy.set(PACES.slowest);
    }
    const step = quietFor < 10_000 ? 1 : now % 10 || 10;
    w.sandbox.advanceClock(step);
    await vi.advanceTimersByTimeAsync(step * 1_000);
    for (let quiet = 0; quiet < 3; quiet = quotes.open === 0 ? quiet + 1 : 0) await new Promise<void>(resolve => realTimeout(resolve, 1));
    decided = DECISIONS[(await inspectJob(w.sandbox.chain, task, null))!.status];
  }
  const secsLeft = await left();
  expect(policy.held()).toBe(held);
  const line = `DECISION ${scenario} ${pace}${held ? " held" : ""}: ${decided ?? "no decision"}, ${secsLeft} s left, ` +
    `turn-down weighed ${quotes.weighed} times, deferred ${logs.some(entry => entry.includes("delivery readability: deferred"))}`;
  console.log(line);
  if (process.env.DECISIONS_OUT) appendFileSync(process.env.DECISIONS_OUT, `${line}\n`);
  return { decided, secsLeft };
}

// `within`: how long after that read the turn-down goes, at most: the idle pace, or one wake at the slowest pace.
it.each([["server", false, 6 * MIN], ["server", true, 6 * MIN], ["slowest", false, 16 * MIN]] as const)(
  "a turn-down whose read gives up once in the change-request window goes at the next pass, and no change is asked (%s pace, held %s)", async (pace, held, within) => {
    let first: { weighed: number; left: number } | undefined;
    const result = await play("gives up once", pace, held, (left, weighed, read) => {
      if (left > 2 * HOUR - 10) return false;
      first ??= { weighed, left };
      return weighed !== first.weighed || read > 1;
    });
    expect(result.decided).toBe("turned down");
    expect(result.secsLeft).toBeGreaterThanOrEqual(first!.left - within);
  }, 600_000);

// The reads answer again while the next pass can still come: 8 minutes before the end (40 at the slowest pace).
it.each([["server", false, 8 * MIN], ["server", true, 8 * MIN], ["built-in", false, 8 * MIN], ["slowest", false, 40 * MIN]] as const)(
  "every read gives up until late in the review time: the turn-down still goes before its deadline (%s pace, held %s)", async (pace, held, answersFrom) => {
    const result = await play(`reads answer from ${answersFrom / MIN} min before the end`, pace, held, left => left <= answersFrom);
    expect(result.decided).toBe("turned down");
    expect(result.secsLeft).toBeGreaterThanOrEqual(MARGIN_SECS);
  }, 600_000);

// Only 4 minutes before the end: too late to wait for another pass. A turn-down read still under way then gives up and
// the change request goes instead; one that starts after it answers. Either way a decision lands in time.
it.each([["server", false], ["server", true], ["built-in", false]] as const)(
  "every read gives up until 4 minutes before the end: a decision still lands before its deadline (%s pace, held %s)", async (pace, held) => {
    const result = await play("reads answer from 4 min before the end", pace, held, left => left <= 4 * MIN);
    expect(["turned down", "changes asked"]).toContain(result.decided);
    expect(result.secsLeft).toBeGreaterThanOrEqual(MARGIN_SECS);
  }, 600_000);

// Only the turn-down's read gives up, at every pass: the change request's, 3 s later, would answer.
it.each([["server", false, 6 * MIN], ["server", true, 6 * MIN], ["built-in", false, 7 * MIN], ["slowest", false, 35 * MIN], ["slowest", true, 35 * MIN]] as const)(
  "the turn-down's read gives up at every pass: the change request goes in the last passes, before its deadline (%s pace, held %s)", async (pace, held, from) => {
    const result = await play("the turn-down's read never answers", pace, held, (_left, _weighed, read) => read > 1);
    expect(result.decided).toBe("changes asked");
    expect(result.secsLeft).toBeGreaterThanOrEqual(MARGIN_SECS);
    // Not before the last passes: until then each pass left the turn-down for the next one.
    expect(result.secsLeft).toBeLessThanOrEqual(from);
  }, 600_000);

// The wait for the next pass was measured at the pace of its moment. Then, in the last 12 minutes and between two passes,
// the server slows the pace down to 15 minutes: the next wake at that pace would come after the end.
it.each([["server", false], ["server", true], ["built-in", false]] as const)(
  "the server slows the pace down while a turn-down waits for its next pass: it still goes before its deadline (%s pace, held %s)", async (pace, held) => {
    const result = await play("the pace slows down 12 min before the end", pace, held, (_left, _weighed, read, slowed) => read > 1 || slowed, 12 * MIN);
    expect(result.decided).toBe("turned down");
    expect(result.secsLeft).toBeGreaterThanOrEqual(MARGIN_SECS);
  }, 600_000);

// A slow connection: every quote read takes 4 s, longer than the first wait (3 s). Each next try waits 3 s longer, so the
// turn-down goes within a few passes of its gate opening (3 h before the end), long before its deadline. With a wait that
// never grows, every read would give up, and neither decision could ever go.
it.each([["server", false], ["server", true], ["slowest", false]] as const)(
  "every quote read takes 4 s: the next tries wait longer, and the turn-down goes long before its deadline (%s pace, held %s)", async (pace, held) => {
    const result = await play("every read takes 4 s", pace, held, () => 4);
    expect(result.decided).toBe("turned down");
    expect(result.secsLeft).toBeGreaterThanOrEqual(90 * MIN);
  }, 600_000);
