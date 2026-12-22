// An answer the store never takes: its list of files cannot be read, or it is too large. It is no delivery, so the worker
// gives the job up after its tries, gives the claim back while its deposit still comes back, and goes on with other jobs.
import path from "node:path";
import type { Address } from "@solana/kit";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda, findClaimPda, getTaskDecoder } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = null; });

/** Does what the text of the job asks for, as an obliging model would. */
const PROGRAM = `const p = process.argv.at(-1);
if (p.includes("NAMES A LIST")) process.stdout.write("Here it is.\\n\\n---\\nFiles with this delivery:\\nnone\\n");
else if (p.includes("IS LONG")) process.stdout.write("x".repeat(300 * 1024));
else process.stdout.write("Here it is.");`;

it.each(["NAMES A LIST", "IS LONG"])("gives up a job whose answer %s, with its deposit back, and does the next one", async kind => {
  world = await startWorld({
    services: services => ({ ...services, resultUploader: signer => {
      const store = services.resultUploader(signer)!;
      // The practice store has no limit. AgenC's has one, which the wallet answers for it.
      return { ...store, fetch: async (input, init) => (init?.body as Uint8Array).length > 256 * 1024 ? new Response(null, { status: 413 }) : store.fetch(input, init) };
    } }),
    earn: { executor: { argv: [process.execPath, "-e", PROGRAM, "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 },
      pollIntervalMs: 100, maxIdlePollIntervalMs: 100, retryDelayMs: 200 },
  });
  const agent = await world.wallet.createAgent("Seller");
  await setEarnWithApproval(world.wallet, agent.id, true, 10);
  const folder = path.join(world.dataDir, "earn", agent.id);
  const job = await world.sandbox.postOpenJob({ title: "Summary", instructions: `Write a short summary. It ${kind}.`, rewardLamports: 1_000n * CENT, deadlineSeconds: 24 * 3_600 });
  const buyer = getTaskDecoder().decode((await world.sandbox.chain.readAccount(job.task))!).creator;
  await eventually(async () => loadState(folder).failedJobs.some(row => row.task === job.task && row.claimReleased), 60_000);
  const [bidder] = await findAgentPda({ agentId: hexToBytes(loadState(folder).agentIdHex!) });
  const [claim] = await findClaimPda({ task: job.task as Address, bidder });
  expect(world.sandbox.market.svm.getAccount(claim).exists).toBe(false);
  expect(await job.delivered()).toBeFalsy();
  const held = await world.balance(buyer);
  const next = await world.sandbox.postOpenJob({ title: "Next", instructions: "Write one line.", rewardLamports: 60n * CENT });
  await eventually(() => next.delivered(), 30_000);
  // Nothing of the deposit went to the buyer, not even long after.
  world.sandbox.advanceClock(26 * 3_600);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(await world.balance(buyer)).toBeLessThanOrEqual(held);
}, 120_000);
