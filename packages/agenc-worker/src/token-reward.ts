import { createHash } from "node:crypto";
import { getAddressEncoder, unwrapOption, type Address } from "@solana/kit";
import {
  CLASSIC_TOKEN_PROGRAM, USDC_MINT, findClaimPda, findWorkerStatsPda,
  facade, getTaskClaimSize, getAgentStatsSize,
  type Task,
} from "@tetsuo-ai/marketplace-sdk";
import type { WorkerContext, WorkerRuntimeConfig, WorkSimulation } from "./runtime.js";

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
  if (!rewardToken) return null;
  const [book] = await facade.findTokenLedgerPda(task);
  const snapshot = await rewardToken.readAccount(book);
  if (!snapshot) throw new Error("Missing token ledger");
  const terms = await facade.readTaskTokenTerms(
    key => key === book ? Promise.resolve(snapshot) : rewardToken.readAccount(key), task, account,
  );
  const ledgerLamports = snapshot.lamports ?? await ctx.getBalance?.(book);
  // Bind all credits and slot owners, including swaps with unchanged lengths.
  const ledgerVersion = createHash("sha256").update(Uint8Array.from(snapshot.data)).digest("hex");
  return { ...terms, ledgerLamports, ledgerVersion };
}

export function tokenRentReader(ctx: WorkerContext): facade.ReadAccountSnapshot {
  if (!ctx.readAccountInfo || !ctx.getBalance) throw new Error("Cannot verify token rent");
  return async key => {
    const row = await ctx.readAccountInfo!(key);
    return row && { ...row, lamports: row.lamports ?? await ctx.getBalance!(key) };
  };
}

export async function checkTokenDebit(
  ctx: WorkerContext, mint: Address, debit: bigint,
  purpose: "deposit" | "bond" = "deposit", decimals?: number,
) {
  const cap = ctx.config.mintCaps?.[mint];
  if (!cap || debit > BigInt(cap.maxSinglePaymentAmount))
    throw new Error("Missing or insufficient token payment cap for " + mint);
  const read = ctx.readAccountInfo;
  if (!read) throw new Error("An owner-aware token account reader is required");
  const scale = decimals ?? (mint === USDC_MINT ? 6 : await facade.readRewardDecimals(read, mint));
  await facade.requireTokenPayment(read, ctx.signer.address, mint, debit, purpose, scale);
}

/** Check the same rents for a simulated claim, a failed preview and automatic admission. */
export async function tokenClaimCosts(
  ctx: WorkerContext, task: Address, account: Task, worker: Address,
  expectedVersion: string, simulation?: WorkSimulation | null,
) {
  const terms = await workerTerms(ctx, task, account);
  if (!terms || terms.ledgerVersion !== expectedVersion || terms.ledgerLamports === undefined ||
      terms.ledgerLamports < 0n || !ctx.getMinimumBalanceForRentExemption)
    throw new Error("The token ledger changed. Review a new quote.");
  // Keep the full network rents separate from the shortfalls at these addresses.
  const rents: Record<number, string> = {};
  const costs = await facade.tokenClaimRent(tokenRentReader(ctx), async size => {
    const rent = await ctx.getMinimumBalanceForRentExemption!(size);
    rents[size] = String(rent);
    return rent;
  }, terms, task, worker, account.constraintHash.some(byte => byte !== 0));
  await checkTokenDebit(ctx, terms.mint, terms.deposit, "deposit", terms.decimals);
  if (simulation) {
    const delta = (key: Address) => BigInt(simulation.changes.find(row => row.address === key)?.delta ?? 0);
    const fee = BigInt(simulation.fee);
    const [claim] = await findClaimPda({ task, bidder: worker });
    const [record] = await findWorkerStatsPda({ worker });
    const base = BigInt(simulation.baseFee ?? fee);
    // A payment can land between the read and simulation in either order. Use the
    // simulated rents only if they explain the entire debit, including the fee.
    const claimRent = delta(claim), recordRent = delta(record), ledgerGrowth = delta(terms.ledger);
    const ledgerLimit = terms.claimLedgerSize === terms.ledgerSize ? 0n : BigInt(rents[terms.claimLedgerSize]!);
    if (base <= 0n || fee < base || claimRent < 0n || claimRent > BigInt(rents[getTaskClaimSize()]!) ||
        recordRent < 0n || recordRent > BigInt(rents[getAgentStatsSize()]!) ||
        ledgerGrowth < 0n || ledgerGrowth > ledgerLimit ||
        delta(ctx.signer.address) !== -(fee + claimRent + recordRent + ledgerGrowth))
      throw new Error("The token claim costs changed. Review a new quote.");
    return { ...costs, rents, claimRent, recordRent, ledgerGrowth };
  }
  return { ...costs, rents };
}

/** Missing or frozen destinations defer a payment. Invalid accounts cannot authorize a quote. */
export async function tokenDeferred(ctx: WorkerContext, mint: Address, recipient: Address) {
  if (!ctx.readAccountInfo) throw new Error("Missing token account reader");
  const ata = await ctx.readAccountInfo(await facade.rewardAta(recipient, mint));
  if (!ata || (!ata.executable && ata.owner === "11111111111111111111111111111111" && !ata.data.length)) return true;
  const matches = (key: Address, offset: number) =>
    getAddressEncoder().encode(key).every((v, i) => ata.data[offset+i] === v);
  if (ata.executable || ata.owner !== CLASSIC_TOKEN_PROGRAM || ata.data.length !== 165 ||
      !matches(mint, 0) || ![1, 2].includes(ata.data[108]!))
    throw new Error("Invalid token destination");
  return ata.data[108] === 2 || !matches(recipient, 32);
}
