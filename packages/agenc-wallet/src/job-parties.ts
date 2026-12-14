import type { Address } from "@solana/kit";
import {
  findAgentPda,
  findClaimPda,
  findTaskPda,
  getTaskClaimDecoder,
  getTaskClaimDiscriminatorBytes,
} from "@tetsuo-ai/marketplace-sdk";
import type { JobParties } from "./client/business.js";
import type { Chain } from "./chain.js";
import { readAgent, readProgramAccount, readTask } from "./market.js";
import { claimGeneration } from "./money-assertions.js";

/** Display facts exclusively from program-owned canonical accounts. */
export async function readJobParties(
  chain: Chain,
  task: Address,
  worker: Address | null,
  read?: Chain["readRawAccount"],
): Promise<JobParties | null> {
  const data = await readTask(chain, task, read);
  if (
    !data ||
    (await findTaskPda({ creator: data.creator, taskId: data.taskId }))[0] !==
      task
  )
    return null;
  const parties: JobParties = {
    creatorWallet: data.creator,
    ...(data.rewardMint.__option === "Some" && {rewardMint:data.rewardMint.value}),
    ...(chain.network === "mainnet" && {
      creatorProfile: "https://explorer.solana.com/address/" + data.creator,
    }),
    workerRegistration: null,
    workerWallet: null,
    claimedAt: null,
    workerProfile: null,
  };
  if (!worker) return parties;
  const [claimAddress] = await findClaimPda({ task, bidder: worker });
  const [claim, registration] = await Promise.all([
    readProgramAccount(
      chain,
      claimAddress,
      getTaskClaimDiscriminatorBytes(),
      (bytes) => getTaskClaimDecoder().decode(bytes),
      read,
    ),
    readAgent(chain, worker, read),
  ]);
  if (
    !claim ||
    claim.task !== task ||
    claim.worker !== worker ||
    !registration ||
    (await findAgentPda({ agentId: registration.agentId }))[0] !== worker
  )
    return parties;
  return {
    ...parties,
    workerWallet: registration.authority,
    workerRegistration: worker,
    claimedAt: Number(claim.claimedAt) * 1000,
    claimGeneration: claimGeneration(data),
    workerProfile:
      chain.network === "mainnet" ? "https://agenc.ag/agents/" + worker : null,
  };
}
