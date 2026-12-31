// Long days of a bot under standing limits: jobs taken, handed in and given back, orders made, cancelled and paid, in SOL and
// in USDC, in an order that chance decides. In every third step the process ends: before it signed, signed and not handed
// over, or landed and not heard. A dead process says and sends nothing any more. After each step the counts must say what
// the chain says, and at the end the network cost that was counted is what left the wallet.
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadState } from "@tetsuo-ai/agenc-worker";
import type { Transport } from "@tetsuo-ai/marketplace-sdk";
import { parseUsdc } from "../src/client/format.js";
import type { Chain } from "../src/chain.js";
import type { AgencWallet } from "../src/wallet.js";
import { CENT, confirmPayout, eventually, SOL, type World } from "./harness.js";
import { executor, giveUsdc, limitsFor, openJob, readDelivery, usdcOf, workingWorld, type Currency } from "./standing-world.js";

type Cut = "unsigned" | "signed" | "landed";
let world: World | undefined, live: AgencWallet | undefined;
const trueNow = Date.now;
let shift = 0;
beforeEach(() => { shift = 0; Date.now = () => trueNow() + shift; });
afterEach(async () => { Date.now = trueNow; await live?.close(); live = world = undefined; });

const earn = { executor: { ...executor, byHand: true }, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 };
const DEPOSIT = { SOL: 50, USDC: 30 } as const, PRICE = { SOL: 20, USDC: 200 } as const;
const JOBS = 1000, RISK = 100_000, ORDERS = 1000, SPEND = 1_000_000, NETWORK = 900_000_000n;
const copyOf = (dir: string) => {
  const copy = mkdtempSync(path.join(tmpdir(), "long-day-"));
  cpSync(dir, copy, { recursive: true, filter: file => !/service-lock|service\.lock|\.active\.lock/.test(file) });
  return copy;
};
/** A process and its line to the chain. Once it is dead it hears nothing more, so it can neither send nor go on. */
interface Process { dead: boolean }
function lineOf(process: Process, chain: Chain): Chain {
  const line = <T extends object>(target: T): T => new Proxy(target, { get(_, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    return (...args: unknown[]) => process.dead ? new Promise(() => {}) : key === "clientFor" ? line(value.apply(target, args)) : value.apply(target, args);
  } });
  return line(chain);
}

it.each([1, 2, 3, 4])("chance %i", async seed => {
  let state = seed * 2654435761 >>> 0;
  const chance = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 2 ** 32; };
  const pick = <T>(list: readonly T[]) => list[Math.floor(chance() * list.length)]!;
  const cut = { at: null as Cut | null, died: (_copy: string) => {}, bury: () => {} };
  let running: Process = { dead: false };
  const end = () => {
    cut.at = null;
    running.dead = true;
    cut.died(copyOf(world!.dataDir));
    return new Promise<never>((_, reject) => { cut.bury = () => reject(new Error("This process is dead.")); });
  };
  const made = await workingWorld({ earn, chain: chain => lineOf(running, chain), transport: (base: Transport): Transport => ({ ...base,
    getLatestBlockhash: () => cut.at === "unsigned" ? end() : base.getLatestBlockhash(),
    async sendAndConfirm(tx, guard) {
      if (cut.at === "signed") return end();
      const result = await base.sendAndConfirm(tx, guard);
      return cut.at === "landed" ? end() : result;
    } }) });
  world = made.world; live = made.wallet;
  const { id, address } = made;
  world.sandbox.fund(address, 5n * SOL);
  await giveUsdc(world, address, 100_000_000n);
  // The first job in the list says that the worker is registered. The owner approved that with its own quote.
  await openJob(world, live, id, "SOL");
  await live.setLimits(id, await limitsFor(world, { until: await world.sandbox.chain.clusterTime() * 1000 + 20 * 86_400_000, networkLamports: NETWORK.toString(),
    work: { jobs: JOBS, perJobCents: 100, totalCents: RISK }, buy: { orders: ORDERS, perOrderCents: 500, totalCents: SPEND } }));
  const sol = await world.balance(address), usdc = await usdcOf(world, address);

  const journal = () => loadState(path.join(world!.dataDir, "earn", id));
  const open = async (dataDir: string) => {
    running = { dead: false };
    world!.dataDir = dataDir;
    live = world!.wallet = await world!.reopen({ dataDir, earn, chain: lineOf(running, world!.sandbox.chain) });
  };
  /** Time goes by, and nothing signed before can land any more. */
  const later = async (passes = 3) => { for (let i = 0; i < passes; i++) { world!.sandbox.market.svm.expireBlockhash(); world!.sandbox.advanceClock(100); world!.clock.now += 100_000; shift += 100_000; await live!.tick(); } };
  const story: string[] = [];
  const step = async (what: string, work: () => Promise<unknown>) => {
    const at = chance() < 1 / 3 ? pick<Cut>(["unsigned", "signed", "landed"]) : null;
    const died = new Promise<string>(resolve => { cut.died = resolve; });
    cut.at = at;
    const end = await Promise.race([work().then(() => "done", error => `no: ${(error as Error).message.slice(0, 90)}`), died.then(copy => ({ copy }))]);
    cut.at = null;
    story.push(`${what}${at ? ` (${at}${typeof end === "string" ? ", not reached" : ""})` : ""}: ${typeof end === "string" ? end : "the process ended"}`);
    if (typeof end === "string") return;
    void live!.close().catch(() => {});
    cut.bury();
    await open(end.copy);
    await later();
    // The worker settles what was under way in its own time.
    await eventually(async () => { const claim = journal().openClaim; return claim?.phase !== "claiming" && !claim?.chosenAttempt; })
      .catch(() => { throw new Error(`The worker settles nothing: ${JSON.stringify(journal().openClaim)}\n${story.join("\n")}`); });
    await live!.tick();
  };

  let hand: { task: string; jobId: string; currency: Currency } | null = null;
  const taken = new Set<string>();
  let earnedSol = 0n, earnedUsdc = 0n;
  const orders = new Map<string, { currency: Currency; status: string }>();
  /** What became of the job in hand and of the orders, from the chain and the journals. */
  const look = async () => {
    if (hand && journal().openClaim?.task === hand.task) taken.add(hand.task);
    else if (hand) {
      if (journal().submissions.some(row => row.task === hand!.task)) {
        if ((await live!.getJob(hand.jobId, true)).status !== "paid") await confirmPayout(live!, hand.jobId);
        if (hand.currency === "SOL") earnedSol += 50n * CENT * 95n / 100n; else earnedUsdc += 950_000n;
      }
      hand = null;
    }
    for (const job of await live!.listJobs({ role: "buying" }, true)) if (orders.has(job.id)) orders.get(job.id)!.status = job.status;
  };
  const check = async (where: string) => {
    const left = (await live!.limits(id)).left!;
    const counted = [...orders.values()].filter(row => row.status !== "failed");
    expect({ jobs: left.jobs, riskCents: left.riskCents, orders: left.orders, spendCents: left.spendCents }, `${where}\n${story.join("\n")}`).toEqual({
      jobs: JOBS - taken.size, riskCents: RISK - (hand ? DEPOSIT[hand.currency] : 0), orders: ORDERS - counted.length,
      spendCents: SPEND - counted.filter(row => row.status !== "refunded").reduce((sum, row) => sum + PRICE[row.currency], 0) });
  };
  const finish = async (action: "submit" | "release") => {
    const { task } = hand!;
    const hash = action === "submit" ? (await live!.writeWork(id, task, "Salt is quiet snow.", true)).hash : undefined;
    const card = await live!.quoteWork(id, task, action, hash, true);
    await step(action === "submit" ? "hand in" : "give back", () => live!.applyWork(id, card.id));
  };
  const pay = async (jobId: string) => {
    await readDelivery(live!, jobId, id);
    const { quote } = await live!.reviewRecord(jobId, id, { termsOnly: true });
    await step("pay", () => live!.approveJob(jobId, undefined, false, id, quote!.id));
  };
  const of = (...statuses: string[]) => [...orders].filter(([, row]) => statuses.includes(row.status)).map(([jobId]) => jobId);

  for (let n = 0; n < 20; n++) {
    const waiting = of("waiting"), ready = of("delivered", "in_review");
    const move = pick(["order", "order", "rest", "restart", "deliver", ...(hand ? ["submit", "submit", "release"] : ["take", "take", "take"]), ...(waiting.length ? ["cancel"] : []), ...(ready.length ? ["pay", "pay"] : [])]);
    if (move === "take") {
      const currency = pick<Currency>(["SOL", "USDC"]), { task, jobId } = await openJob(world, live, id, currency);
      hand = { task, jobId, currency };
      const card = await live.quoteWork(id, task, "claim", undefined, true);
      await step(`take ${currency}`, () => live!.applyWork(id, card.id));
    } else if (move === "submit" || move === "release") await finish(move);
    else if (move === "order") {
      const currency = pick<Currency>(["SOL", "USDC"]), hire = pick([true, false]) && currency === "SOL", key = `order-${n}`;
      const before = new Set((await live.listJobs({ role: "buying" }, true)).map(job => job.id));
      await step(`${hire ? "hire" : "post"} ${currency}`, () => hire ? live!.hire({ agentId: id, listing: world!.listing, request: "A haiku about salt.", idempotencyKey: key })
        : live!.post({ agentId: id, request: "Write one line about salt.", idempotencyKey: key, reward: currency === "SOL" ? { lamports: (20n * CENT).toString() } : parseUsdc("2")! }));
      for (const job of await live.listJobs({ role: "buying" }, true)) if (!before.has(job.id)) orders.set(job.id, { currency, status: job.status });
    } else if (move === "cancel") { const jobId = pick(waiting); await step("cancel", () => live!.refundJob(jobId, false, id)); }
    else if (move === "deliver") { await world.sandbox.workOnce(); story.push("the seller works"); }
    else if (move === "pay") await pay(pick(ready));
    else if (move === "restart") { await live.close(); await open(world.dataDir); story.push("restart"); }
    else { await later(); story.push("time goes by"); }
    await live.tick();
    await look();
    await check(`after step ${n + 1}`);
  }
  // The day ends: what is in hand is given back, what was delivered is paid, the rest is cancelled.
  for (let round = 0; round < 8; round++) {
    if (hand) await finish("release");
    for (const jobId of of("delivered", "in_review")) await pay(jobId).catch(error => { story.push(`no pay: ${(error as Error).message}`); });
    for (const jobId of of("waiting")) await live.refundJob(jobId, false, id).catch(error => { story.push(`no cancel: ${(error as Error).message}`); });
    await later();
    await look();
  }
  for (let i = 0; i < 4; i++) { world.sandbox.advanceClock(3600); world.clock.now += 3_600_000; shift += 3_600_000; await live.tick(); }
  await check("at the end");
  const rest = await Promise.all([...orders].filter(([, row]) => !["paid", "refunded", "failed"].includes(row.status)).map(async ([jobId]) => { const job = await live!.getJob(jobId, true); return `${job.kind} ${job.status}: ${job.statusText} ${job.error ?? ""}`; }));
  expect({ hand, rest }, story.join("\n")).toEqual({ hand: null, rest: [] });
  expect(await usdcOf(world, address)).toBe(usdc + earnedUsdc - 2_000_000n * BigInt(of("paid").filter(jobId => orders.get(jobId)!.currency === "USDC").length));
  const paid = 20n * CENT * BigInt(of("paid").filter(jobId => orders.get(jobId)!.currency === "SOL").length);
  const gone = sol - await world.balance(address) + earnedSol - paid;
  expect(NETWORK - BigInt((await live.limits(id)).left!.networkLamports), story.join("\n")).toBe(gone);
}, 300_000);
