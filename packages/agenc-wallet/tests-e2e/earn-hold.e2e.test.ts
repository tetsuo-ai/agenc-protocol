import { ExecutorCapabilityError } from "@tetsuo-ai/agenc-worker";
import { expect, it, vi } from "vitest";
import { EarnHost } from "../src/earn.js";
import { PollPolicy } from "../src/poll-policy.js";
import { CENT, eventually, setEarnWithApproval, startWorld } from "./harness.js";

it.each(["refused", "deferred"])("keeps a %s job and its queued neighbour through a daily hold", async first => {
  let now = Date.now();
  const polls = new PollPolicy(() => now);
  const hold = 6 * 3_600_000;
  const tasks = new Set<string>();
  const reads: string[] = [];
  let attempts = 0;
  const { wallet, sandbox } = await startWorld({
    config: { polls },
    chain: base => {
      // A job is read alone, or in one batch with its order and its text.
      const see = (keys: readonly string[]) => { for (const key of keys) if (tasks.has(key)) reads.push(key); };
      return { ...base,
        readAccount: async key => { see([key]); return base.readAccount(key); },
        readRawAccounts: async (keys, slot) => { see(keys); return base.readRawAccounts(keys, slot); },
      };
    },
    earn: {
      executor: { argv: [process.execPath, "-e", "process.exit(1)", "{prompt}"],
        mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 },
      pollIntervalMs: 100, maxIdlePollIntervalMs: 100,
      checkExecutionReady: async ({ admission }) => {
        if (!admission) return;
        if (++attempts === 1) {
          // Both jobs came from the same sweep. Hold while the worker is handling the first.
          polls.noteRefusal(hold);
          if (first === "deferred") throw new Error("Try the job room later.");
        }
        throw new ExecutorCapabilityError("This room cannot do that job.");
      },
    },
  });
  using start = vi.spyOn(EarnHost.prototype, "start");
  using held = vi.spyOn(polls, "held");
  try {
    const seller = await wallet.createAgent("Seller");
    for (const title of ["One", "Two"]) {
      const post = await sandbox.postOpenJob({ title, instructions: "Write a sentence.", rewardLamports: 50n * CENT });
      tasks.add(post.task);
    }
    await setEarnWithApproval(wallet, seller.id, true, 10);
    await eventually(async () => attempts > 0);
    const host = start.mock.instances.find(instance => instance instanceof EarnHost)!;
    const lane = host.activeHeldLane(seller.id, false)!;
    // Let both the watcher and the deferred retry timer run while the hold is in force.
    held.mockClear();
    await eventually(async () => held.mock.results.filter(r => r.value === true).length >= 2);
    const snapshot = await lane(async ctx => ({
      scan: ctx.candidateScan ?? 0, open: ctx.candidateHashes?.size, refused: ctx.refusals?.size,
    }));
    expect.soft(snapshot).toMatchObject({ open: 2, refused: first === "refused" ? 1 : 0 });
    expect.soft(reads).toHaveLength(1);
    expect.soft(attempts).toBe(1);

    now += hold;
    const expected = first === "refused" ? 2 : 3;
    await eventually(async () => attempts >= expected && new Set(reads).size === 2);
    // Wait for a complete post-reset snapshot. A cached refusal must still suppress the repeated read.
    await eventually(async () => lane(async ctx => (ctx.candidateScan ?? 0) > snapshot.scan &&
      ctx.candidateHashes?.size === 2 && ctx.refusals?.size === 2));
    expect(reads).toHaveLength(expected);
    expect(attempts).toBe(expected);
  } finally { await wallet.close(); }
}, 60_000);
