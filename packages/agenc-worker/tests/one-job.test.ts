import { USDC_MINT } from "@tetsuo-ai/marketplace-sdk";
import { describe, expect, it } from "vitest";
import { matchesJob, type OneJob } from "../src/one-job.js";

const job = { worker: "worker", task: "task", buyer: "buyer", specHash: "aa", generation: "1" };
const sol = { ...job, mint: null, amount: "1000000" };
const usdc = { ...job, mint: USDC_MINT as string, amount: "1000000" };
const soon = () => ({ ...job, expiresAt: Date.now() + 60_000 });
const forSol = (): OneJob => ({ ...soon(), rewardLamports: "1000000" });
const forUsdc = (): OneJob => ({ ...soon(), rewardMint: USDC_MINT, rewardUnits: "1000000", depositUnits: "300000" });

// The worker compares some of these before it reads the job, so only a direct call shows that this rule stands on its own.
describe("the rule for one job", () => {
  it.each([{ worker: "other" }, { task: "other" }, { buyer: "other" }, { specHash: "bb" }, { generation: "2" }, { amount: "1000001" }])(
    "refuses a job that differs in %j", other => {
      expect(matchesJob(forSol(), sol)).toBe(true);
      expect(matchesJob(forUsdc(), usdc)).toBe(true);
      expect(matchesJob(forSol(), { ...sol, ...other })).toBe(false);
      expect(matchesJob(forUsdc(), { ...usdc, ...other })).toBe(false);
    });

  it("keeps the same number of lamports and USDC units apart", () => {
    expect(matchesJob(forSol(), usdc)).toBe(false);
    expect(matchesJob(forUsdc(), sol)).toBe(false);
    expect(matchesJob(forUsdc(), { ...usdc, mint: "another token" })).toBe(false);
  });

  it.each([0, Number.NaN, Number.POSITIVE_INFINITY, Date.now() - 1])("refuses a selection that ends at %s", expiresAt => {
    expect(matchesJob({ ...forSol(), expiresAt }, sol)).toBe(false);
    expect(matchesJob({ ...forUsdc(), expiresAt }, usdc)).toBe(false);
  });
});
