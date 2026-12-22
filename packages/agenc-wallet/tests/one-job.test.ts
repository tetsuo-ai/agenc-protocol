import { selectedJobReader } from "../src/earn.js";
import { USDC_MINT } from "@tetsuo-ai/marketplace-sdk";
import { describe, expect, it } from "vitest";
import { earnOptions } from "../src/earn-bootstrap.js";

describe("local one-job restriction", () => {
  const oneJob = { worker: "A".repeat(43), task: "B".repeat(43), buyer: "C".repeat(43),
    rewardLamports: "100000", generation: "0", specHash: "f".repeat(64), expiresAt: Date.now() + 60_000 };
  const boot = (job: unknown) => earnOptions({ ownerToken: "mock", unlockSecret: "mock",
    earn: { executor: null, oneJob: job as typeof oneJob } });

  it("uses only the selected public spec from a bounded, isolated, local copy", async () => {
    const bytes = new Uint8Array([5,6]);
    const url = "https://hppmdbethfb8gze5.public.blob.vercel-storage.com/job-specs/" + oneJob.specHash + ".json";
    const read = selectedJobReader(boot(oneJob).oneJob, bytes);
    bytes.fill(0);
    (await read(url)).fill(1);
    expect([...await read(url)]).toEqual([5,6]);
    for (const uri of [url + "?a=1", url.replace(oneJob.specHash, "0".repeat(64)), "http://localhost", url.replace("https:", "http:")]) {
      await expect(read(uri)).rejects.toThrow("different job");
    }
    await expect(read(url, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(() => selectedJobReader(undefined, bytes)).toThrow();
    for (const size of [0, 262145]) expect(() => selectedJobReader(boot(oneJob).oneJob, new Uint8Array(size))).toThrow();
  });

  it("only narrows the existing executor, with an immutable selection", () => {
    const input = { ...oneJob };
    const result = boot(input);
    input.task = "D".repeat(43);
    expect(result.oneJob).toEqual(oneJob);
    expect(Object.isFrozen(result.oneJob)).toBe(true);
    expect(result.executor).toBeNull();
    expect(earnOptions({ownerToken:"mock",unlockSecret:"mock"}).oneJob).toBeUndefined();
  });

  it("accepts only the exact USDC mint and positive base units for reward and deposit", () => {
    const { rewardLamports: _, ...common } = oneJob;
    const usdc = { ...common, rewardMint: USDC_MINT, rewardUnits: "1000000", depositUnits: "300000" };
    expect(boot(usdc).oneJob).toEqual(usdc);
    for (const patch of [{ rewardMint: oneJob.buyer }, { rewardUnits: "01" }, { rewardUnits: "1.00" },
        { depositUnits: "0" }, { depositUnits: "18446744073709551616" }, { depositUnits: undefined },
        { rewardLamports: "1000000" }, { rewardMint: null }, { rewardUnits: 1 }]) {
      expect(() => boot({ ...usdc, ...patch })).toThrow("Invalid single-job limit.");
    }
  });

  it.each([null, {}, { ...oneJob, task: "bad" }, { ...oneJob, worker: 1 }, { ...oneJob, specHash: "bad" },
    { ...oneJob, buyer: "0".repeat(43) }, { ...oneJob, rewardLamports: "0" },
    { ...oneJob, rewardLamports: "18446744073709551616" }, { ...oneJob, generation: "-1" },
    { ...oneJob, expiresAt: null }, { ...oneJob, other: "unknown" }])("rejects malformed restrictions %j", bad => {
    expect(() => boot(bad)).toThrow("Invalid single-job limit.");
  });
});
