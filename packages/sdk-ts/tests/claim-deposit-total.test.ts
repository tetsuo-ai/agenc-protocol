import { describe, expect, it } from "vitest";
import {
  claimDepositForTask,
  totalClaimDepositsForTasks,
  type ClaimDepositListItem,
  type WorkerShareTask,
} from "../src/values/index.js";

const SOL = 1_000_000_000n;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

describe("totalClaimDepositsForTasks", () => {
  it("totals an empty list as 0n", () => {
    expect(totalClaimDepositsForTasks([])).toBe(0n);
  });

  it("matches individual helper calls for a mixed list", () => {
    const exclusive: WorkerShareTask = { rewardAmount: 2n * SOL, taskType: 0, requiredCompletions: 1, rewardMint: null };
    const collaborative: WorkerShareTask = { rewardAmount: 9n * SOL, taskType: 1, requiredCompletions: 3, rewardMint: null };
    const token: WorkerShareTask = { rewardAmount: 5_000_000n, taskType: 0, requiredCompletions: 1, rewardMint: USDC };
    const contest: WorkerShareTask = { rewardAmount: 4n * SOL, taskType: 2, requiredCompletions: 1, rewardMint: null };
    const small: WorkerShareTask = { rewardAmount: 1n, taskType: 0, requiredCompletions: 1, rewardMint: { __option: "None" } };
    const items: ClaimDepositListItem[] = [
      { task: exclusive },
      { task: contest, contest: true },
      { task: collaborative },
      { task: token },
      { task: small, contest: false },
    ];
    const before = structuredClone(items);
    const expected = items.reduce(
      (sum, item) => sum + claimDepositForTask(item.task, { contest: item.contest === true }),
      0n,
    );
    const total = totalClaimDepositsForTasks(items);
    expect(typeof total).toBe("bigint");
    expect(total).toBe(expected);
    // Contest contributes 0; the others are positive.
    expect(claimDepositForTask(contest, { contest: true })).toBe(0n);
    expect(total).toBe(
      claimDepositForTask(exclusive) + claimDepositForTask(collaborative) + claimDepositForTask(token) + claimDepositForTask(small),
    );
    expect(items).toEqual(before);
  });
});
