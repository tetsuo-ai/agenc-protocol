// j130-rpcfix finding 3: with more than one job batch, the clock is handed on when the call that carried it answers.
import { findAgentPda } from "@tetsuo-ai/marketplace-sdk";
import type { Address } from "@solana/kit";
import { expect, it } from "vitest";
import { observeJobs } from "../src/market.js";
import { WalletError } from "../src/errors.js";
import { RpcBusyError } from "../src/rpc-limit.js";

it("the clock sample is stamped when the first batch call answers, not when a slow second call does", async () => {
  const jobs: Array<{ task: Address; provider: Address | null }> = [];
  // 19 jobs of five accounts and three of one fill the first call to 98 keys; the next job (five) starts a second call.
  for (let i = 1; i <= 24; i += 1) {
    const [task] = await findAgentPda({ agentId: new Uint8Array(32).fill(i) });
    const [provider] = await findAgentPda({ agentId: new Uint8Array(32).fill(100 + i) });
    jobs.push({ task, provider: i > 19 && i <= 22 ? null : provider });
  }
  const t = { now: 0 };
  const log: string[] = [];
  const clockData = new Uint8Array(40); new DataView(clockData.buffer).setBigInt64(32, 1_700_000_000n, true);
  let call = 0;
  const chain = {
    readRawAccounts: async (keys: readonly string[]) => {
      const mine = (call += 1);
      log.push(`call${mine}:${keys.length}:${keys.includes("SysvarC1ock11111111111111111111111111111111")}`);
      if (mine === 2) { await new Promise(resolve => setTimeout(resolve, 20)); t.now += 8_000; }   // the second call waits 8 s in the limiter queue
      return keys.map(key => ({ address: key, data: key.startsWith("SysvarC1ock") ? clockData : new Uint8Array(1) }));
    },
    readRawAccount: async () => null,
  };
  let stamped = -1;
  let seconds = 0;
  const reader = await observeJobs(chain as never, jobs, s => { stamped = t.now; seconds = s; });
  expect(reader).toBeDefined();
  expect(log.length).toBe(2);
  expect(seconds).toBe(1_700_000_000);
  expect(stamped).toBe(0);   // the first call answered at 0; the 8 s the second took are not in the sample
});

it("the clock has its place in the first call when the jobs would fill that call alone", async () => {
  // Five accounts each: 20 jobs are 100 keys.
  const jobs = await Promise.all(Array.from({ length: 30 }, async (_, i) => ({
    task: (await findAgentPda({ agentId: new Uint8Array(32).fill(i + 1) }))[0],
    provider: (await findAgentPda({ agentId: new Uint8Array(32).fill(i + 101) }))[0],
  })));
  const clock = "SysvarC1ock11111111111111111111111111111111", data = new Uint8Array(40), calls: Address[][] = [], single: Address[] = [];
  new DataView(data.buffer).setBigInt64(32, 1_700_000_000n, true);
  const chain = {
    readRawAccounts: async (keys: Address[]) => { calls.push(keys); return keys.map(key => key === clock ? { data } : null); },
    readRawAccount: async (key: Address) => { single.push(key); return null; },
  };
  let seconds = 0;
  await observeJobs(chain as never, jobs, read => { seconds = read; });
  expect(seconds).toBe(1_700_000_000);
  expect(calls.map(keys => keys.length)).toEqual([96, 55]);
  expect(calls[0]).toContain(clock);
  expect(single).toEqual([]);
  for (const { task, provider } of jobs) expect(calls.find(keys => keys.includes(task))).toContain(provider);
});

it("propagates a failed observation batch without retrying every task separately", async () => {
  const keys = await Promise.all([1, 2, 3].map(async n => (await findAgentPda({ agentId: new Uint8Array(32).fill(n) }))[0]));
  let single = 0;
  for (const error of [new Error("503"), new Error("timeout"), new Error("unreachable"),
    Object.assign(new Error("busy"), { status: 429 }), new RpcBusyError(Date.now() + 10_000), new WalletError("NETWORK", "Paused")]) {
    const chain = {
      readRawAccounts: async () => { throw error; },
      readRawAccount: async () => { single++; return null; },
    };
    const reader = await observeJobs(chain as never, keys.map(task => ({ task, provider: null })));
    for (const key of keys) await expect((reader ?? chain.readRawAccount)(key)).rejects.toBe(error);
  }
  expect(single).toBe(0);
});

it("rejects a hole in a batch instead of treating an inconclusive task as absent", async () => {
  const keys = await Promise.all([1, 2].map(async n => (await findAgentPda({ agentId: new Uint8Array(32).fill(n) }))[0]));
  const chain = { readRawAccounts: async () => new Array(2), readRawAccount: async () => null };
  const reader = await observeJobs(chain as never, keys.map(task => ({ task, provider: null })));
  await expect(reader!(keys[0]!)).rejects.toMatchObject({ code: "NETWORK" });
});

it("keeps a job intact across the 100-key boundary and skips unrelated bonds", async () => {
  const jobs = await Promise.all(Array.from({ length: 26 }, async (_, i) => ({
    task: (await findAgentPda({ agentId: new Uint8Array(32).fill(i + 1) }))[0],
    provider: (await findAgentPda({ agentId: new Uint8Array(32).fill(i + 101) }))[0],
    frozen: false,
  })));
  const calls: Address[][] = [];
  const chain = { readRawAccounts: async (keys: Address[]) => {
    calls.push(keys);
    return keys.map(() => null);
  } };
  await observeJobs(chain as never, jobs);
  expect(calls.map(keys => keys.length)).toEqual([100, 4]);
  for (const { task, provider } of jobs) expect(calls.find(keys => keys.includes(task))).toContain(provider);
});

it("a confirmed null worker registration stays in the observation cache", async () => {
  const [task] = await findAgentPda({ agentId: new Uint8Array(32).fill(1) });
  const [provider] = await findAgentPda({ agentId: new Uint8Array(32).fill(2) });
  const reads: Address[] = [];
  const chain = {
    readRawAccounts: async (keys: Address[]) => {
      reads.push(...keys);
      return keys.map(() => null);
    },
    readRawAccount: async (key: Address) => { reads.push(key); return null; },
  };
  const reader = await observeJobs(chain as never, [{ task, provider }], undefined, new Map([[provider, null]]));
  expect(await reader!(provider)).toBeNull();
  expect(reads).not.toContain(provider);
});
