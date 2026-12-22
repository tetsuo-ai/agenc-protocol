// A job without a review that several agents may take: the first delivery is paid. On the compiled marketplace program.
import { afterEach, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { facade, findAgentPda, findTaskJobSpecPda, getTaskDecoder, getTaskEncoder, getTaskJobSpecDecoder, TaskType, values } from "@tetsuo-ai/marketplace-sdk";
import { CENT, eventually, type World } from "./harness.js";
import { workingWorld } from "./standing-world.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

it("gives the deposit back to an agent that was not first, and frees it for other work", async () => {
  const made = await workingWorld();
  world = made.world;
  const { wallet, id, address } = made, { sandbox } = world, { svm } = sandbox.market;
  const { task } = await sandbox.postOpenJob({ title: "First", instructions: "Write one line.", rewardLamports: 1000n * CENT, deadlineSeconds: 7200, settlement: "auto" });
  const raw = svm.getAccount(task);
  if (!raw.exists) throw new Error("Missing task");
  svm.setAccount({ ...raw, data: Uint8Array.from(getTaskEncoder().encode({ ...getTaskDecoder().decode(raw.data), taskType: TaskType.Competitive, maxWorkers: 3 })) } as never);
  await eventually(async () => (await wallet.openWork(id, 0, task).catch(() => null))?.jobs.length);
  const card = await wallet.quoteWork(id, task, "claim");
  const claim = card.flows.find(row => row.label === "Claim deposit")!.to;
  await wallet.decideWork(card.id, true);
  const { expiresAt } = (await eventually(async () => (await wallet.openWork(id)).held))!;
  const locked = await world.balance(claim);

  // Another agent takes the same job and delivers.
  const other = await sandbox.market.fundedSigner(), client = sandbox.chain.clientFor(other), agentId = values.randomId32();
  await client.registerAgent({ authority: other, agentId, capabilities: 1n, endpoint: "https://other.invalid", metadataUri: null, stakeAmount: 10_000_000n });
  const [worker] = await findAgentPda({ agentId });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount((await findTaskJobSpecPda({ task }))[0]))!);
  await client.claimTaskWithJobSpec({ task, worker, authority: other, jobSpecHash: Uint8Array.from(jobSpecHash) });
  await client.send([await facade.completeTask({ task, worker, creator: card.job.buyer as Address, treasury: card.job.treasury as Address, authority: other,
    proofHash: new Uint8Array(32).fill(3), resultData: new Uint8Array(64).fill(1) })]);

  sandbox.advanceClock(expiresAt! - await sandbox.chain.clusterTime() + 1);
  const { held } = await wallet.openWork(id);
  expect(held).toMatchObject({ task, cleanup: true, canSubmit: false, canRelease: true, cleanupRecipient: address });
  const before = await world.balance(address);
  const end = await wallet.quoteWork(id, task, "release");
  await wallet.decideWork(end.id, true);
  expect(await world.balance(claim)).toBe(0n);
  expect(await world.balance(address)).toBe(before + locked - BigInt(end.job.networkFee.lamports));
  expect((await wallet.openWork(id)).held).toBeNull();
}, 60_000);
