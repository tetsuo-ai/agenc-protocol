// A wallet that works by hand comes back from its backup. The owner's word that the old computer is gone counts at once:
// what was signed before is looked up as far as the network answers, and the passes of the wallet look up the rest.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { afterEach, describe, expect, it } from "vitest";
import { restoreBackup } from "../src/backup.js";
import type { Chain } from "../src/chain.js";
import type { WalletError } from "../src/errors.js";
import { RpcBusyError } from "../src/rpc-limit.js";
import type { WalletState } from "../src/store.js";
import type { AgencWallet } from "../src/wallet.js";
import { confirmPayout, eventually, type World } from "./harness.js";
import { openJob, workingWorld } from "./standing-world.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; rmSync(here, { force: true }); });

/** Answers whether somebody is there to work: only while this file is. */
const here = path.join(mkdtempSync(path.join(tmpdir(), "restored-")), "here");
const executor = (byHand: boolean) => ({ argv: [process.execPath, "-e", "", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, ...(byHand && { byHand }),
  readiness: { argv: [process.execPath, "-e", "process.exit(require('node:fs').existsSync(process.argv[1])?0:1)", here] }, timeoutMs: 60_000, envAllowlist: [] });
const READS = ["readAccount", "readRawAccount", "readRawAccounts", "readAccountInfo", "getBalance", "getBalances", "clusterTime", "workOutcome", "reviewSendOutcome",
  "listingSendOutcome", "reviewDebit", "sendNeverLands", "accountChange", "accountChanges", "recentSignatures"] as const;

/**
 * `net.away`: every call is turned away, as by a connection with too many callers. `net.silent`: no call gets an answer.
 * `net.last`: the next send lands, and nothing is heard after it. `net.outcome`: what the network says of every signature.
 * `net.sends`: how many went out. `net.but`: every read but this one fails, and `net.failed` has their names.
 */
async function start({ byHand = true }: { byHand?: boolean } = {}) {
  const net: { away: boolean; silent: boolean; last: boolean; sends: number; outcome?: "pending" | "landed"; but?: string | undefined; failed: string[] } = { away: false, silent: false, last: false, sends: 0, failed: [] }, log: string[] = [];
  const turned = (): Promise<never> | null => net.silent ? new Promise(() => {}) : net.away ? Promise.reject(new RpcBusyError(Date.now() + 60_000)) : null;
  const made = await workingWorld({
    earn: { executor: executor(byHand), pollIntervalMs: 100 },
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      net.sends++;
      const sent = await base.sendAndConfirm(tx, guard);
      if (net.last) { net.away = true; throw new Error("fetch failed"); }
      return sent;
    } }),
    chain: base => {
      const reads = Object.fromEntries(READS.flatMap(name => {
        const read = base[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
        return read ? [[name, (...args: unknown[]) => {
          if (net.but === undefined || net.but === name) return turned() ?? read(...args);
          net.failed.push(name);
          return Promise.reject(new Error("fetch failed"));
        }]] : [];
      })) as Partial<Chain>;
      const gpa = base.gpa as unknown as { getProgramAccounts(query: unknown): Promise<unknown> };
      return { ...base, network: "localnet", ...reads,
        workOutcome: receipt => turned() ?? (net.outcome ? Promise.resolve(net.outcome) : base.workOutcome!(receipt)),
        gpa: { ...gpa, getProgramAccounts: (query: unknown) => turned() ?? gpa.getProgramAccounts(query) } as unknown as Chain["gpa"] };
    },
    config: { log: line => { log.push(line); } },
  });
  world = made.world;
  /** The backup as it is now. The answer brings it back into a new folder, once the old wallet is closed. */
  const keep = async (change: (state: WalletState) => void = () => {}) => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "restored-")), "saved");
    await made.wallet.exportBackup("a backup of this test", file);
    const text = readFileSync(file, "utf8");
    return async (open = true) => {
      await world!.wallet.close();
      const dataDir = mkdtempSync(path.join(tmpdir(), "restored-")), unlockSecret = randomBytes(32);
      await restoreBackup({ dataDir, unlockSecret, text, password: "a backup of this test", network: "localnet", now: world!.clock.now });
      const at = path.join(dataDir, "state.json"), state = JSON.parse(readFileSync(at, "utf8")) as WalletState;
      change(state);
      writeFileSync(at, JSON.stringify(state));
      if (open) world!.wallet = await world!.reopen({ dataDir, unlockSecret, earn: { executor: executor(byHand), chosenRoomEnabled: () => true, pollIntervalMs: 100 } });
      return { dataDir, wallet: world!.wallet, restoredAt: state.businessRecovery!.restoredAt, journal: () => loadState(path.join(dataDir, "earn", made.id)) };
    };
  };
  return { ...made, net, log, keep };
}
const take = async (wallet: AgencWallet, id: string, task: string) => {
  const quote = await eventually(() => wallet.quoteWork(id, task, "claim", undefined, true).catch(() => null));
  await wallet.decideWork(quote.id, true);
};
const handIn = async (wallet: AgencWallet, id: string, task: string) => {
  const { hash } = await wallet.writeWork(id, task, "Salt is a mineral.", true);
  const quote = await eventually(() => wallet.quoteWork(id, task, "submit", hash, true).catch(() => null));
  return wallet.decideWork(quote.id, true);
};
/** What a wallet of this kind does next: its registration is switched on again, and it takes and hands in another job. */
async function worksOn(wallet: AgencWallet, id: string) {
  writeFileSync(here, "");
  // The books of the old job can move money between the quote and the yes to it. Then the owner gets a new one.
  await eventually(async () => wallet.startManualWork(id, (await wallet.quoteManualWork(id)).quoteId)
    .catch((error: WalletError) => { if (error.code === "PRICE_CHANGED") return null; throw error; }));
  const next = await openJob(world!, wallet, id, "SOL");
  await take(wallet, id, next.task);
  await handIn(wallet, id, next.task);
  expect((await wallet.getJob(`earn_${id}_${next.task}`, true)).status).toBe("delivered");
}

describe("a restored wallet whose old job is over", () => {
  /** What became of the job after the backup was made. The wallet that comes back knows nothing of it. */
  const ENDS = ["handed in, and paid later", "handed in, and paid without its hand-in being noted", "taken, and its price went back"] as const;

  it.each(ENDS)("works again at once on a busy network, books that job and does the next one: %s", async how => {
    const { wallet, id, net, log, keep } = await start();
    const { task, jobId } = await openJob(world!, wallet, id, "SOL");
    await take(wallet, id, task);
    if (how === ENDS[1]) {
      // It lands, and the computer hears nothing any more.
      net.last = true;
      await handIn(wallet, id, task).catch(() => {});
      expect(loadState(path.join(world!.dataDir, "earn", id)).openClaim).toMatchObject({ task });
    } else if (how === ENDS[0]) await handIn(wallet, id, task);
    const back = await keep();
    net.last = net.away = false;
    if (how === ENDS[2]) {
      world!.sandbox.advanceClock(9 * 86_400);
      world!.clock.now += 9 * 86_400_000;
      await wallet.tick();
      expect((await wallet.getJob(jobId, true)).status).toBe("refunded");
    } else expect((await confirmPayout(wallet, jobId)).status).toBe("paid");

    const { wallet: again, restoredAt, journal } = await back();
    expect((await again.businessStatus())!.obligations).toEqual(expect.arrayContaining([expect.objectContaining({ role: "working", task })]));
    net.away = true;
    expect(await again.confirmRestoredDevice(restoredAt)).toMatchObject({ requiresConsent: false, obligations: expect.arrayContaining([expect.objectContaining({ role: "working", task })]) });
    expect(log.join("\n")).toContain("RpcBusyError");
    net.away = false;
    await worksOn(again, id);
    if (how === ENDS[2]) expect(journal()).toMatchObject({ openClaim: null, failedJobs: [{ task, cause: "cancelled" }] });
    else {
      expect(journal()).toMatchObject({ openClaim: null, submissions: [{ task, outcome: "accepted" }, {}] });
      expect((await again.getJob(`earn_${id}_${task}`, true)).status).toBe("paid");
    }
  }, 90_000);
});

describe("a restored wallet that waits for its owner's word", () => {
  it("reads what became of its deliveries, sends nothing, and starts as it should after the word", async () => {
    const { wallet, id, net, keep } = await start();
    const paid = await openJob(world!, wallet, id, "SOL");
    await take(wallet, id, paid.task);
    await handIn(wallet, id, paid.task);
    const waiting = await openJob(world!, wallet, id, "SOL");
    await take(wallet, id, waiting.task);
    await handIn(wallet, id, waiting.task);
    const back = await keep();
    expect((await confirmPayout(wallet, paid.jobId)).status).toBe("paid");
    const { wallet: again, restoredAt } = await back(), before = net.sends;
    const mine = async (task: string) => (await again.getJob(`earn_${id}_${task}`, true)).status;
    // No answer changes nothing, and the next look finds it.
    net.away = true;
    expect(await mine(paid.task)).toBe("delivered");
    net.away = false;
    world!.clock.now += 61_000;
    world!.sandbox.advanceClock(61);
    expect([await mine(paid.task), await mine(waiting.task)]).toEqual(["paid", "delivered"]);
    expect(await again.businessStatus()).toMatchObject({ requiresConsent: true });
    expect(net.sends).toBe(before);
    await again.confirmRestoredDevice(restoredAt);
    await worksOn(again, id);
  }, 90_000);

  it("looks twice at most when the job went on and its look gets no answer", async () => {
    const { wallet, id, net, keep } = await start(), { task, jobId } = await openJob(world!, wallet, id, "SOL");
    await take(wallet, id, task);
    await handIn(wallet, id, task);
    const back = await keep();
    expect((await confirmPayout(wallet, jobId)).status).toBe("paid");
    const { wallet: again } = await back(), mine = () => again.getJob(`earn_${id}_${task}`, true);
    // The account of the job says that it does not wait any more, and what became of it cannot be read.
    net.but = "readRawAccount";
    expect(await mine()).toMatchObject({ status: "delivered", behind: true });
    expect(net.failed.filter(name => name === "readRawAccounts")).toHaveLength(2);
    net.but = undefined;
    expect(await mine()).toMatchObject({ status: "paid" });
  }, 90_000);
});

describe("a step that was signed before the backup", () => {
  const STEP = { signature: "signed-before", lastValidBlockHeight: "20", fee: "5000", rate: 100 };
  const withStep = (id: string, now: () => number) => (state: WalletState) => {
    state.agents[id]!.refills.push({ ts: now(), id: "signed-before", signature: STEP.signature, lamports: "5000", work: { lastValidBlockHeight: STEP.lastValidBlockHeight, fee: STEP.fee, rate: STEP.rate } });
  };

  it("is waited for as long as the network says that it can still land", async () => {
    const { id, net, keep } = await start();
    const { wallet, restoredAt } = await (await keep(withStep(id, () => world!.clock.now)))();
    net.outcome = "pending";
    await expect(wallet.confirmRestoredDevice(restoredAt)).rejects.toMatchObject({ code: "NOT_AVAILABLE", message: expect.stringContaining("still pending"), retryable: true });
    expect((await wallet.businessStatus())!.requiresConsent).toBe(true);
    net.outcome = "landed";
    expect(await wallet.confirmRestoredDevice(restoredAt)).toMatchObject({ requiresConsent: false, pendingSignatures: [] });
  }, 60_000);

  it.each(["turns every call away", "never answers"])("is looked up later when the network %s", async how => {
    const { id, net, log, keep } = await start();
    const { wallet, restoredAt } = await (await keep(withStep(id, () => world!.clock.now)))();
    if (how === "never answers") net.silent = true; else net.away = true;
    const began = performance.now();
    // Its amount stays reserved until then.
    expect(await wallet.confirmRestoredDevice(restoredAt)).toMatchObject({ requiresConsent: false, pendingSignatures: [STEP.signature] });
    expect(performance.now() - began).toBeLessThan(40_000);
    // The log names the fault and the place in the program, never what the network said.
    if (how !== "never answers") expect(log.join("\n")).toMatch(/ is looked up later: RpcBusyError at .*wallet\.ts:\d+/);
    net.silent = net.away = false;
    net.outcome = "landed";
    await wallet.tick();
    expect((await wallet.businessStatus())!.pendingSignatures).toEqual([]);
  }, 90_000);
});

it("a backup does not carry what a worker holds while it runs", async () => {
  const { wallet, id, keep } = await start();
  await eventually(async () => existsSync(path.join(world!.dataDir, "earn", id, ".active.lock")));
  const back = await keep();
  void wallet;
  const { dataDir } = await back(false);
  expect(existsSync(path.join(dataDir, "earn", id, "state.json"))).toBe(true);
  expect(existsSync(path.join(dataDir, "earn", id, ".active.lock"))).toBe(false);
}, 60_000);

it("a wallet whose jobs a program does says that its room is not ready", async () => {
  const { keep } = await start({ byHand: false });
  const { wallet, restoredAt } = await (await keep())();
  await expect(wallet.confirmRestoredDevice(restoredAt)).rejects.toMatchObject({ code: "NOT_AVAILABLE", retryable: true, message: "The job room is not ready on this device. Try again in a minute." });
  writeFileSync(here, "");
  expect(await wallet.confirmRestoredDevice(restoredAt)).toMatchObject({ requiresConsent: false });
}, 60_000);
