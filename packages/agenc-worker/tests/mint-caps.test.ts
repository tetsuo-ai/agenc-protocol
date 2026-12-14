import { describe, expect, it } from "vitest";
import { address } from "@solana/kit";
import {
  USDC_MINT,
  CLASSIC_TOKEN_PROGRAM,
  facade,
} from "@tetsuo-ai/marketplace-sdk";
import { validateMintCaps } from "../src/config.js";
import { checkTokenDebit, rewardLimits } from "../src/token-reward.js";
import type { WorkerContext } from "../src/runtime.js";

const mint = address(USDC_MINT);
const caps = {
  minRewardAmount: "1000000",
  maxRewardAmount: "9000000",
  maxSinglePaymentAmount: "300000",
};
const config = {
  mintCaps: { [mint]: caps },
  minRewardLamports: 10n,
  maxRewardLamports: 20n,
};
describe("worker currency limits", () => {
  it("never applies a SOL cap to a token, even in unbounded mode", () => {
    expect(rewardLimits(config, null)).toEqual({ min: 10n, max: 20n });
    expect(rewardLimits(config, mint)).toEqual({
      min: 1000000n,
      max: 9000000n,
    });
    expect(
      rewardLimits({ ...config, maxRewardLamports: null, mintCaps: {} }, mint),
    ).toBeNull();
  });
  it("rejects malformed, crossed and missing caps", () => {
    expect(validateMintCaps(config.mintCaps)).toEqual(config.mintCaps);
    for (const bad of [
      null,
      { SOL: caps },
      { [mint]: { ...caps, maxRewardAmount: "1" } },
      { [mint]: { ...caps, maxSinglePaymentAmount: 2 } },
      { [mint]: {} },
    ]) {
      expect(() => validateMintCaps(bad)).toThrow(/mintCaps/);
    }
  });
  it("checks the bond or deposit against both the token cap and the classic ATA balance", async () => {
    const signer = { address: address("11111111111111111111111111111111") };
    const ata = await facade.rewardAta(signer.address, mint);
    const data = Buffer.alloc(165);
    const { getAddressEncoder } = await import("@solana/kit");
    data.set(getAddressEncoder().encode(mint));
    data[108] = 1;
    data.writeBigUInt64LE(300000n, 64);
    const ctx = {
      config,
      signer,
      readAccountInfo: async (key: string) =>
        key === ata ? { owner: address(CLASSIC_TOKEN_PROGRAM), data } : null,
    } as unknown as WorkerContext;
    await expect(checkTokenDebit(ctx, mint, 300000n)).resolves.toBeUndefined();
    await expect(checkTokenDebit(ctx, mint, 300001n)).rejects.toThrow(/cap/);
    data[108] = 2;
    await expect(checkTokenDebit(ctx, mint, 1n)).rejects.toThrow(/account/);
    data[108] = 1;
    data.writeBigUInt64LE(299999n, 64);
    await expect(checkTokenDebit(ctx, mint, 300000n)).rejects.toThrow(/deposit.*0.3 USDC.*SOL/i);
    data.writeBigUInt64LE(1n, 64);
    await expect(checkTokenDebit(ctx, mint, 2n)).rejects.toThrow(/balance/);
  });
});
