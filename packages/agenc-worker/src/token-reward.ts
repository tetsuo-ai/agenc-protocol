import { getAddressEncoder, unwrapOption, type Address } from "@solana/kit";
import {
  CLASSIC_TOKEN_PROGRAM,
  facade,
  type Task,
} from "@tetsuo-ai/marketplace-sdk";
import type { WorkerContext, WorkerRuntimeConfig } from "./runtime.js";

type Limits = Pick<
  WorkerRuntimeConfig,
  "mintCaps" | "minRewardLamports" | "maxRewardLamports"
>;
export function rewardLimits(config: Limits, mint: Address | null) {
  if (!mint)
    return { min: config.minRewardLamports, max: config.maxRewardLamports };
  const cap = config.mintCaps?.[mint];
  return cap
    ? { min: BigInt(cap.minRewardAmount), max: BigInt(cap.maxRewardAmount) }
    : null;
}

export function tokenInput(
  ctx: WorkerContext,
  mint: Address | null,
): Pick<Parameters<typeof facade.claimTaskWithJobSpec>[0], "rewardToken"> {
  if (!mint) return {};
  if (!ctx.config.mintCaps?.[mint])
    throw new Error("Missing token cap for " + mint);
  const readAccount = ctx.readAccountInfo;
  if (!readAccount)
    throw new Error("An owner-aware token account reader is required");
  return { rewardToken: { mint, readAccount } };
}

export async function workerTerms(
  ctx: WorkerContext,
  task: Address,
  account: Task,
) {
  const { rewardToken } = tokenInput(ctx, unwrapOption(account.rewardMint));
  return rewardToken
    ? facade.readTaskTokenTerms(rewardToken.readAccount, task, account)
    : null;
}

export async function checkTokenDebit(
  ctx: WorkerContext,
  mint: Address,
  debit: bigint,
) {
  const cap = ctx.config.mintCaps?.[mint];
  if (!cap || debit > BigInt(cap.maxSinglePaymentAmount)) {
    throw new Error("Missing or insufficient token payment cap for " + mint);
  }
  const wallet = ctx.signer.address;
  const ata = await ctx.readAccountInfo?.(await facade.rewardAta(wallet, mint));
  const matches = (key: Address, offset: number) =>
    getAddressEncoder()
      .encode(key)
      .every((byte, i) => byte === ata?.data[offset + i]);
  if (
    ata?.owner !== CLASSIC_TOKEN_PROGRAM ||
    ata.data.length !== 165 ||
    ata.data[108] !== 1 ||
    !matches(mint, 0) ||
    !matches(wallet, 32)
  ) {
    throw new Error("Missing, invalid or frozen token account for " + mint);
  }
  if (
    new DataView(Uint8Array.from(ata.data).buffer).getBigUint64(64, true) <
    debit
  ) {
    throw new Error("Insufficient token balance for " + mint);
  }
}
