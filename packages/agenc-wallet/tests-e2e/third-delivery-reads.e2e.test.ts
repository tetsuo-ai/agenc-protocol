// 0.1.31 follow-up: a third delivery takes no change request (the program's MAX_REVISION_ROUNDS). When it still lacks
// a required file the wallet warns, as before, but no longer reads a review quote for it at every pass: 0.1.30 read one
// such job's task, claim and validation terms every 10 s until the person looked at it.
import { createHash } from "node:crypto";
import type { Address } from "@solana/kit";
import { findAgentPda, findClaimPda, findTaskJobSpecPda, findTaskValidationConfigPda, getTaskJobSpecDecoder, values } from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import { MAX_REVISION_ROUNDS } from "../src/review.js";
import { confirmDecision, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => {
  await world?.wallet.close();
  world = undefined;
});

const outputs = { requiredFiles: ["welcome.txt"], allowTextOnly: false };

/**
 * Counts the chain calls that name one account. A task's validation terms are read by a full review quote (and by the
 * close of a finished task), so reads of that account while a job waits for review are quote reads.
 */
function accountReads() {
  let watched: string | null = null;
  let reads = 0;
  const names = (args: unknown[]) => JSON.stringify(args, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value instanceof Uint8Array ? undefined : value) ?? "";
  return {
    chain: (base: Chain): Chain => new Proxy(base, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (watched !== null && names(args).includes(watched)) reads += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }),
    watch(address: string) {
      watched = address;
      reads = 0;
    },
    count: () => reads,
  };
}

it("warns about a third delivery that still lacks a required file without a review quote at every pass", async () => {
  expect(MAX_REVISION_ROUNDS).toBe(3);
  const reads = accountReads();
  world = await startWorld({ chain: chain => reads.chain(chain) });
  const { wallet, sandbox } = world;
  const { approval } = await wallet.quotePost({
    request: "Send a welcome note as welcome.txt.", reward: { usdCents: 50 }, reviewWindowSecs: 3600, outputs,
  });
  const job = await wallet.decideApproval(approval!.id, true);
  const task = job.task as Address;
  const [pointer] = await findTaskJobSpecPda({ task });
  const specHash = Uint8Array.from(getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!).jobSpecHash);
  const authority = await sandbox.market.fundedSigner();
  const client = sandbox.chain.clientFor(authority);
  const agentId = values.randomId32();
  await client.registerAgent({ authority, agentId, capabilities: 1n, endpoint: "https://third.invalid", metadataUri: null, stakeAmount: 10000000n });
  const [worker] = await findAgentPda({ agentId });
  await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash: specHash });
  const [claim] = await findClaimPda({ task, bidder: worker });
  const uploader = sandbox.services.resultUploader(sandbox.market.moderator.signer)!;
  // Each delivery is a published note without the required file.
  const deliver = async (round: number) => {
    const note = `Welcome aboard! Round ${round}.`;
    await uploadResult({ uploaderUrl: uploader.url, body: Buffer.from(note), fetchImpl: uploader.fetch! });
    await client.submitTaskResult({ task, worker, claim, authority, proofHash: createHash("sha256").update(note).digest(), resultData: new Uint8Array(64).fill(1) });
    return wallet.getJob(job.id, true);
  };
  for (const round of [1, 2]) {
    expect((await deliver(round)).status).toBe("delivered");
    expect((await confirmDecision(wallet, job.id, "change", "welcome.txt is missing.")).status).toBe("changes_requested");
  }
  const third = await deliver(3);
  expect(third).toMatchObject({ status: "delivered", canApprove: true });
  // The program takes no third change request: the quote offers accept and turn down only.
  const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  expect(quote?.submissionCount).toBe(3);
  expect(quote?.actions).not.toContain("change");
  // Its text may be the one file the job names, so the person can still pay after reading it (0.1.37).
  expect(quote).toMatchObject({ missingRequiredFiles: ["welcome.txt"], textAsFile: true, canPay: true });

  const [validation] = await findTaskValidationConfigPda({ task });
  const buyerBefore = await world.balance(wallet.mainAddress);
  const workerBefore = await world.balance(authority.address);
  reads.watch(validation);
  sandbox.advanceClock(20);
  for (let pass = 0; pass < 4; pass++) await wallet.tick();
  expect(reads.count()).toBe(0);

  const watched = await wallet.getJob(job.id, true);
  expect(watched.status).toBe("delivered");
  expect(watched.canApprove).toBe(true);
  expect(watched.requiredFileNotice).toMatch(/Missing required file: welcome\.txt\. The wallet cannot ask for changes on this delivery\./);
  expect(watched.requiredFileNotice).toContain("Its text may be that file. Read it in Market. Payment may be collected from");
  // Nothing was sent: no third change request, no payment.
  expect(await world.balance(wallet.mainAddress)).toBe(buyerBefore);
  expect(await world.balance(authority.address)).toBe(workerBefore);
  const record = await wallet.reviewRecord(job.id);
  expect(record.entries.filter(entry => entry.action === "change")).toHaveLength(2);
}, 120_000);
