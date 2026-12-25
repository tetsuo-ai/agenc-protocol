// A picked job whose room is done waits for its owner's Submit. Its provider can say meanwhile that the account does not have
// the model chosen for paid jobs. That stops the next job, and says nothing about one that is finished.
import path from "node:path";
import { loadState, saveState } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { outputAgreementCriterion } from "../src/client/job-exchange.js";
import type { EarnOptions } from "../src/earn.js";
import type { RoomSelection } from "../src/room-selection.js";
import { SMALL } from "../tests/paid-model.js";
import { CENT, eventually, privateRoomDouble, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

/** As the host's file and its notes say it (`liveRoomSelection`). */
const room = { entitled: true, works: true };
const live = (): RoomSelection => ({ agent: "acp", identity: "acp:grok:" + "a".repeat(64), coreCommand: null, ready: room.works && room.entitled, heldReady: room.works,
  generation: JSON.stringify(room), heldGeneration: JSON.stringify(room.works),
  model: { ...SMALL, entry: JSON.stringify({ agent: "grok", model: { id: "stand-in" }, first: SMALL.firstCall, ms: SMALL.jobMs }) } });
const earn: EarnOptions = {
  executor: { argv: [process.execPath, "-e", "process.stdout.write('Two lines.')", "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000,
    isolatedJobRoom: true, reserveRevisionBudget: true },
  roomWork: privateRoomDouble(), checkExecutionReady: async () => {}, chosenRoomEnabled: () => true, liveRoomState: live,
  defaultExecutorEnabled: held => held ? live().heldReady === true : live().ready, defaultExecutorGeneration: () => live().generation,
  pollIntervalMs: 100, maxIdlePollIntervalMs: 100, retryDelayMs: 100 };

async function finished() {
  Object.assign(room, { entitled: true, works: true });
  world = await startWorld({ earn });
  const { wallet, sandbox } = world;
  const { id } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  const post = (title: string) => sandbox.postOpenJob({ title, instructions: "", rewardLamports: 1_000n * CENT, deadlineSeconds: 7200,
    brief: { instructions: "Write two lines.", acceptance: [outputAgreementCriterion({ requiredFiles: [], allowTextOnly: true })] } });
  const { task } = await post("First"), { task: next } = await post("Second");
  await wallet.fundAgent(id, { usdCents: 3000 });
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 1000 } });
  await setEarnWithApproval(wallet, id, true);
  const claim = await eventually(async () => wallet.quoteWork(id, task, "claim").catch(() => null));
  await wallet.decideWork(claim.id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  return { id, task, next, folder: path.join(world.dataDir, "earn", id) };
}
const ready = async (id: string, task: string) => {
  const held = (await world!.wallet.openWork(id)).held;
  const row = (await world!.wallet.listJobs({ role: "working" }, true)).find(job => job.task === task);
  return { canSubmit: held?.canSubmit, resultReady: row?.resultReady };
};
async function handIn(id: string, task: string) {
  const quote = await world!.wallet.quoteWork(id, task, "submit");
  expect(await world!.wallet.decideWork(quote.id, true)).toEqual({ approved: true });
  expect(world!.sandbox.deliveries.size).toBe(1);
  expect(loadState(path.join(world!.dataDir, "earn", id)).submissions).toMatchObject([{ task }]);
}

it("hands a finished job in while the account does not have the chosen model, and takes no other one", async () => {
  const { id, task, next } = await finished();
  room.entitled = false;
  expect(await ready(id, task)).toEqual({ canSubmit: true, resultReady: true });
  await handIn(id, task);
  await expect(world!.wallet.quoteWork(id, next, "claim")).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  room.entitled = true;
  expect((await eventually(async () => world!.wallet.quoteWork(id, next, "claim").catch(() => null))).job.task).toBe(next);
}, 60_000);

it("hands it in after a restart as well", async () => {
  const { id, task, next } = await finished();
  room.entitled = false;
  await world!.wallet.close();
  world!.wallet = await world!.reopen();
  await eventually(async () => (await ready(id, task).catch(() => null))?.canSubmit);
  await handIn(id, task);
  await expect(world!.wallet.quoteWork(id, next, "claim")).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
}, 60_000);

it("hands it in while the agent takes no new jobs after several failed", async () => {
  const { id, task, folder } = await finished();
  await world!.wallet.close();
  saveState(folder, { ...loadState(folder), consecutiveFailures: 3, pause: { since: new Date(0).toISOString(), reason: "three jobs failed" } });
  world!.wallet = await world!.reopen();
  await eventually(async () => (await ready(id, task).catch(() => null))?.canSubmit);
  await handIn(id, task);
}, 60_000);

it("waits for the room itself as before", async () => {
  const { id, task } = await finished();
  // A login that its provider refused.
  room.works = false;
  expect(await ready(id, task)).toEqual({ canSubmit: false, resultReady: undefined });
  await expect(world!.wallet.quoteWork(id, task, "submit")).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  expect(world!.sandbox.deliveries.size).toBe(0);
  room.works = true;
  await handIn(id, task);
}, 60_000);
