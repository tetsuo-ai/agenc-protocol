// A step of a job that is asked for while the worker starts waits for it, and a worker that looks afresh lets a step finish.
import { afterEach, beforeEach, expect, it } from "vitest";
import path from "node:path";
import { loadState } from "@tetsuo-ai/agenc-worker";
import type { Transport } from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "../src/chain.js";
import { PollPolicy } from "../src/poll-policy.js";
import type { AgencWallet } from "../src/wallet.js";
import { eventually, SOL, type World } from "./harness.js";
import { executor, limitsFor, openJob, workingWorld } from "./standing-world.js";

let room = "one";
const earn = { executor: { ...executor, byHand: true }, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100, serviceRefreshMs: 250,
  defaultExecutorGeneration: () => room };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let world: World | undefined, live: AgencWallet | undefined, polls: PollPolicy, address = "";
/** Runs before each read of the chain. */
let onRead: (() => Promise<unknown>) | null = null;
/** Runs once, when a signed transaction is about to be handed over. */
let onSend: (() => Promise<unknown>) | null = null;
beforeEach(() => { onRead = onSend = null; room = "one"; });
const readsWait = (base: Chain) => new Proxy(base, { get(target, key) {
  const value = Reflect.get(target, key, target) as unknown;
  return typeof value === "function" && String(key).startsWith("read")
    ? async (...args: unknown[]) => { await onRead?.(); return value.apply(target, args) as unknown; } : value;
} }) as Chain;
afterEach(async () => { await live?.close(); live = world = undefined; });

async function start() {
  polls = new PollPolicy();
  const made = await workingWorld({ earn, config: { polls }, chain: readsWait, transport: (base: Transport): Transport => ({ ...base,
    async sendAndConfirm(tx, check) { const first = onSend; onSend = null; await first?.(); return base.sendAndConfirm(tx, check); } }) });
  world = made.world; live = made.wallet;
  world.sandbox.fund(made.address, 5n * SOL);
  // The first job in the list says that the worker is registered.
  await openJob(world, live, made.id, "SOL");
  await live.setLimits(made.id, await limitsFor(world));
  address = made.address;
  return made.id;
}
const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));
/** The wallet opens again, and its first reads take a while, as they do on a network. */
async function openAgain(slowMs = 1_500) {
  await live!.close();
  const until = Date.now() + slowMs;
  onRead = () => wait(Math.max(0, until - Date.now()));
  live = world!.wallet = await world!.reopen();
}

it("lists jobs, quotes a take and writes a result right after a start", async () => {
  const id = await start();
  const { task } = await openJob(world!, live!, id, "SOL");
  await openAgain();
  expect((await live!.openWork(id, 0, task)).jobs.map(job => job.task)).toContain(task);
  await openAgain();
  const card = await live!.quoteWork(id, task, "claim", undefined, true);
  await openAgain();
  // The card went with the restart. The next one is quoted and taken at once.
  expect(card.job.task).toBe(task);
  await live!.applyWork(id, (await live!.quoteWork(id, task, "claim", undefined, true)).id);
  expect(journal(id).openClaim?.task).toBe(task);
  await openAgain();
  const { hash } = await live!.writeWork(id, task, "Salt is quiet snow.", true);
  await openAgain();
  await live!.applyWork(id, (await live!.quoteWork(id, task, "submit", hash, true)).id);
  expect(world!.sandbox.deliveries.size).toBe(1);
}, 60_000);

it("finishes a take that is under way when the worker is about to look afresh", async () => {
  const id = await start();
  const { task } = await openJob(world!, live!, id, "SOL");
  polls.set({ looking: false });
  await wait(600);
  const card = await live!.quoteWork(id, task, "claim", undefined, true);
  // Somebody opens Market in the middle of it, which makes the worker look afresh.
  const applied = live!.applyWork(id, card.id);
  polls.set({ looking: true });
  onRead = () => wait(400);
  await applied;
  onRead = null;
  expect(journal(id).openClaim).toMatchObject({ task, phase: "claimed" });
  expect((await live!.limits(id)).left).toMatchObject({ jobs: 2 });
  await eventually(async () => (await live!.openWork(id)).held?.canRelease);
}, 60_000);

it("counts nothing for a take that was stopped before it left", async () => {
  const id = await start();
  const { task } = await openJob(world!, live!, id, "SOL");
  const { left } = await live!.limits(id), before = await world!.balance(address);
  const card = await live!.quoteWork(id, task, "claim", undefined, true);
  // The owner picks another room between the signature and the network.
  onSend = async () => { room = "another"; };
  await expect(live!.applyWork(id, card.id)).rejects.toMatchObject({ message: expect.stringMatching(/did not reach the network. Nothing was sent and nothing was spent/) });
  expect(journal(id).openClaim).toBeNull();
  expect(await world!.balance(address)).toBe(before);
  expect((await live!.limits(id)).left).toEqual(left);
}, 60_000);
