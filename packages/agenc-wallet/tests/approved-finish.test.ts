import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import * as worker from "@tetsuo-ai/agenc-worker";
import { AgencWallet } from "../src/wallet.js";
import { EarnHost } from "../src/earn.js";
import { KeyVault } from "../src/vault.js";
import { PaidExecutions } from "../src/update-handover.js";
import { fixedPrice } from "../src/pricing.js";
import * as market from "../src/market.js";
import type { Chain } from "../src/chain.js";
import type { MarketServices } from "../src/services.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

const address = "11111111111111111111111111111111";
afterEach(() => vi.restoreAllMocks());

it.each(["submit", "release"] as const)("drains an approved %s after the quote is consumed and before a receipt exists", async action => {
  const dir = mkdtempSync(join(tmpdir(), "paid-finish-"));
  const gate = new PaidExecutions();
  const now = Math.floor(Date.now() / 1000);
  const chain = { network: "mainnet", transferFeeLamports: 0n, clusterTime: async () => now,
    getBalances: async (keys: unknown[]) => keys.map(() => 0n), getBalance: async () => 10000000000n, getMinimumBalanceForRentExemption: async () => 0n,
    readAccount: async () => null, readAccountInfo: async () => null } as unknown as Chain;
  vi.spyOn(KeyVault, "open").mockReturnValue({ has: () => true, address: () => address,
    create: async () => address, ids: () => [], signer: async () => ({ address }) } as unknown as KeyVault);
  const wallet = await AgencWallet.open({ dataDir: dir, unlockSecret: Buffer.alloc(32), chain, prices: fixedPrice(100),
    services: {} as MarketServices, parentExecutions: gate });
  try {
    const { id } = await wallet.createAgent("Worker");
    // Open the normal picker without starting an executor or dispatching a transaction.
    const ctx = { stateDir: join(dir, "earn", id) } as worker.WorkerContext;
    const dispatch: worker.WorkerDispatch = operation => operation(ctx, {} as worker.WorkerAgent, new AbortController().signal);
    vi.spyOn(EarnHost.prototype, "workerLane").mockReturnValue(dispatch);
    vi.spyOn(EarnHost.prototype, "activeHeldLane").mockReturnValue(dispatch);
    const state = worker.emptyState();
    state.agentIdHex = "a".repeat(64);
    state.openClaim = { task: address, chosen: true, phase: "executed", claimedAt: new Date().toISOString(),
      execution: { executedAt: new Date().toISOString(), rewardAmount: "1", resultBytesBase64: "YQ==", resultHashHex: createHash("sha256").update("a").digest("hex") } };
    worker.saveState(ctx.stateDir, state);
    worker.recordRoomResult(ctx.stateDir, state.openClaim);
    const sim = { fee: "0", changes: [] };
    vi.spyOn(worker, "heldWork").mockResolvedValue({ task: address, claimAccount: address, claimedAt: now, taskGeneration: null,
      title: "Test", worker: address, reward: "1", deposit: "0", payout: "1", deadline: now + 600, expiresAt: now + 600,
      canSubmit: true, canRelease: true, releaseBy: now + 300, releaseWindow: worker.chosenReleaseWindow(now + 300, now),
      resultHash: state.openClaim.execution!.resultHashHex, submit: sim, release: sim } as unknown as worker.HeldWork);
    vi.spyOn(market, "readTask").mockResolvedValue({ status: TaskStatus.InProgress } as Awaited<ReturnType<typeof market.readTask>>);
    vi.spyOn(market, "readProgramAccount").mockResolvedValue({ claimedAt: now, isCompleted: false });
    // The test wallet's only state change is choosing the agent's earning setting.
    vi.spyOn(EarnHost.prototype, "executorFor").mockReturnValue({ argv: ["fixture"], mode: "sandboxed", envAllowlist: [], timeoutMs: 1 });
    vi.spyOn(EarnHost.prototype, "startupRequirement").mockResolvedValue(0n);
    vi.spyOn(EarnHost.prototype, "jobReserve").mockResolvedValue(0n);
    vi.spyOn(EarnHost.prototype, "jobDeposits").mockResolvedValue(0n);
    vi.spyOn(EarnHost.prototype, "start").mockImplementation(async () => {});
    await wallet.setEarn(id, true);
    // A reconciled preference can leave this paid job on its recovery lane
    // until the owner finishes it. New claims still have no worker lane.
    vi.spyOn(EarnHost.prototype, "isRecovering").mockReturnValue(true);
    vi.spyOn(EarnHost.prototype, "chosenRoomFor").mockReturnValue(true);
    vi.mocked(EarnHost.prototype.workerLane).mockImplementation(() => { throw new Error("New claims are gated."); });
    const marker = join(dir, "update-handover", "jobs", createHash("sha256").update(id).digest("hex"));
    const status = () => readFileSync(marker, "ascii");
    expect(status()).toBe("decision");
    const correction = barrier(), correcting = barrier();
    vi.spyOn(worker, "correctChosenWork").mockImplementation(async () => {
      correcting.resolve();
      await correction.promise;
      return { hash: "corrected" };
    });
    const correctingWork = wallet.correctWork(id, address, state.openClaim.execution!.resultHashHex, "Change the heading.");
    try {
      await Promise.race([correcting.promise, correctingWork.then(() => { throw new Error("Missing correction"); })]);
      expect(status()).toBe("correcting");
    } finally { correction.resolve(); }
    await correctingWork;
    expect(status()).toBe("decision");
    const quote = await wallet.quoteWork(id, address, action);
    const finishing = barrier();
    const entered = barrier();
    vi.spyOn(worker, "finishChosenWork").mockImplementation(async () => {
      entered.resolve();
      await finishing.promise;
      const saved = worker.loadState(ctx.stateDir);
      saved.openClaim!.chosenAttempt = { signature: "fixture-receipt", lastValidBlockHeight: "42" };
      worker.saveState(ctx.stateDir, saved);
    });
    // A stalled account read still belongs to the approval. A validation
    // failure returns the decision to the owner without consuming the quote.
    const read = vi.spyOn(chain, "clusterTime");
    const refused = barrier();
    read.mockImplementationOnce(async () => { await refused.promise; throw new Error("offline"); });
    const first = wallet.decideWork(quote.id, true);
    expect(status()).toBe(action === "submit" ? "submitting" : "releasing");
    refused.resolve();
    await expect(first).rejects.toThrow();
    expect(status()).toBe("decision");
    const approved = wallet.decideWork(quote.id, true);
    await Promise.race([entered.promise, approved.then(() => { throw new Error("Missing finish"); })]);
    const closing = gate.drain();
    try {
      expect(wallet.pendingWork()).toEqual([]);
      expect(status()).toBe(action === "submit" ? "submitting" : "releasing");
      const waiting = await Promise.race([closing.then(() => false), new Promise<boolean>(resolve => setImmediate(() => resolve(true)))]);
      expect(waiting).toBe(true);
      expect(() => gate.begin()).toThrow("closing");
    } finally { finishing.resolve(); }
    await closing;
    expect(worker.loadState(ctx.stateDir).openClaim?.chosenAttempt?.signature).toBe("fixture-receipt");
    expect(await approved).toEqual({ approved: true });
  } finally { await wallet.close(); rmSync(dir, { recursive: true, force: true }); }
});
