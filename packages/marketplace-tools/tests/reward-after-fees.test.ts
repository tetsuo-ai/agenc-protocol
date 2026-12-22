// What get_task and list_open_tasks say about the shares that come off a reward.
import { expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { getTool, type MarketplaceToolContext } from "../src/index.js";
import { A_AUTHORITY, A_CREATOR, A_TASK_PDA, encodeTask, fakeRpc, fakeTransport } from "./fixtures.js";

const NOBODY = "11111111111111111111111111111111" as Address;

async function views(options: Parameters<typeof encodeTask>[0]) {
  const task = encodeTask(options);
  const ctx: MarketplaceToolContext = { read: fakeTransport([task]), rpc: fakeRpc([task]) as never };
  const one = (await getTool("get_task")!.handler({ pda: A_TASK_PDA }, ctx)) as { task: Record<string, unknown> };
  const all = (await getTool("list_open_tasks")!.handler({}, ctx)) as { tasks: Array<Record<string, unknown>> };
  return [one.task, all.tasks[0]!];
}

it("names who takes a share of the reward, and what is left for the worker", async () => {
  for (const view of await views({ reward: 4_000_000n, operator: A_AUTHORITY, operatorFeeBps: 500, referrer: A_CREATOR, referrerFeeBps: 2_000 })) {
    expect(view).toMatchObject({
      rewardAmount: "4000000",
      fees: { marketplaceBps: 250, operatorBps: 500, operator: A_AUTHORITY, referrerBps: 2_000, referrer: A_CREATOR },
      rewardAfterFees: { mint: "SOL", amount: "2900000" },
    });
  }
});

it("rounds each share down on its own, as the program does, and counts no share of nobody", async () => {
  for (const view of await views({ reward: 999n, operator: NOBODY, operatorFeeBps: 500, referrer: A_CREATOR, referrerFeeBps: 0 })) {
    expect(view).toMatchObject({
      fees: { marketplaceBps: 250, operatorBps: 0, operator: null, referrerBps: 0, referrer: null },
      rewardAfterFees: { amount: "975" },
    });
  }
});
