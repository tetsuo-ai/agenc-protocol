// An agent works on a paid job while AgenC's server is away, over the genuine connection code. What it finished is handed in over Solana's
// public connection, in time and once, and a job that it cannot do is given back while its deposit still comes back.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { done, overAThird, twoServers, type TwoServers } from "./agenc-away.js";
import { CENT, setEarnWithApproval } from "./harness.js";
import { ownProviderWorld, type Opened } from "./own-provider.js";

const folder = mkdtempSync(join(tmpdir(), "agenc-away-agent-")), ready = join(folder, "ready"), failed = join(folder, "failed");
/** It works until the test says so. 78: the seller's own setup cannot run the job. */
const program = `const { existsSync } = require("node:fs"), look = setInterval(() => {
  if (existsSync(${JSON.stringify(failed)})) process.exit(78);
  if (existsSync(${JSON.stringify(ready)})) { clearInterval(look); process.stdout.write("The finished work."); }
}, 10);`;
let made: Awaited<ReturnType<typeof ownProviderWorld>>, opened: Opened | undefined, agentId: string | undefined;
beforeAll(async () => {
  made = await ownProviderWorld(0, { jobs: 6, earn: { executor: { argv: [process.execPath, "-e", program, "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 3_500_000 } } });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
}, 240_000);
afterEach(async () => { await opened?.close(); opened = undefined; for (const file of [ready, failed]) rmSync(file, { force: true }); });
afterAll(() => { vi.useRealTimers(); rmSync(folder, { recursive: true, force: true }); });

/** An agent that has just begun with a job, a moment before AgenC's server goes away. */
async function atWork(two: TwoServers, deadlineSeconds: number) {
  const w = opened = await made.open({ more: two.more, window: false });
  await w.later(5_000);
  if (!agentId) {
    agentId = (await w.timed(() => w.app.call("agents.create", { name: "Seller" })) as unknown as { value: { id: string } }).value.id;
    // Only the job of the test pays enough.
    expect(await w.timed(() => setEarnWithApproval(w.wallet, agentId!, true, 100))).not.toHaveProperty("error");
  }
  await w.later(60_000);
  const { address } = (await w.timed(() => w.app.call("overview", {})) as unknown as { value: { agents: { id: string; address: string }[] } }).value.agents.find(agent => agent.id === agentId)!;
  const balance = () => made.world.sandbox.market.svm.getBalance(address as never)!, before = balance();
  const job = await made.world.sandbox.postOpenJob({ title: "Write a line", instructions: "Write one friendly line.", rewardLamports: 200n * CENT, deadlineSeconds });
  const posted = Date.now(), sends = made.sentAt.size;
  const own = () => [...made.sentAt].slice(sends).map(([signature, at]) => ({ what: done(made, signature), after: (at - posted) / 1000 }));
  for (let i = 0; i < 40 && !own().some(({ what }) => what.includes("Claim")); i++) await w.later(10_000);
  expect(own().map(({ what }) => what), w.log.join("\n")).toEqual(["ClaimTaskWithJobSpec"]);
  two.agenc.away = "no answer";
  return { w, job, own, posted, balance, before, gone: Date.now() };
}

it("hands in finished work over the public connection minutes after it is done, once and before its deadline", async () => {
  const two = twoServers(made), { w, job, own, gone, posted } = await atWork(two, 1_800);
  // The work goes on for ten minutes without the server.
  await w.later(600_000);
  expect(await job.delivered()).toBe(false);
  writeFileSync(ready, "");
  const ready_ = Date.now();
  while (own().length < 2 && Date.now() < gone + 3_600_000) await w.later(5_000);
  expect(own().map(({ what }) => what)).toEqual(["ClaimTaskWithJobSpec", "SubmitTaskResult"]);
  expect(posted + own()[1]!.after * 1000 - ready_).toBeLessThan(200_000);
  expect(own()[1]!.after).toBeLessThan(1_800);
  expect(await job.delivered()).toBe(true);
  // The server comes back in the middle of its review. Nothing is handed in again.
  await w.later(120_000);
  two.agenc.away = undefined;
  await w.later(600_000);
  expect(own().map(({ what }) => what)).toEqual(["ClaimTaskWithJobSpec", "SubmitTaskResult"]);
  const sent = [...two.agenc.calls, ...two.free.calls].flatMap(call => call.signature ?? []);
  expect(new Set(sent).size).toBe(sent.length);
  expect([overAThird(two), two.free.refused, two.agenc.refused]).toEqual([[], 0, 0]);
}, 240_000);

it("gives a job back that it cannot do, while the deposit still comes back", async () => {
  const two = twoServers(made), { w, own, balance, before } = await atWork(two, 3 * 3_600);
  expect(before - balance()).toBeGreaterThan(1_000_000n);
  writeFileSync(failed, "");
  await w.later(20 * 60_000);
  expect(own().map(({ what }) => what)).toEqual(["ClaimTaskWithJobSpec", "ReleaseClaim"]);
  // Its deposit and the rent are back. Two transactions cost their fees.
  expect(before - balance()).toBeLessThan(200_000n);
  expect(two.free.calls.filter(call => call.signature)).toHaveLength(1);
  expect([overAThird(two), two.free.refused]).toEqual([[], 0]);
}, 240_000);
