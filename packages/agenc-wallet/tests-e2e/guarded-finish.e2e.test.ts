// Work in hand is finished by the agent alone behind the owner's lock, also when no limits were ever set: the owner said
// yes to the job, and handing it in or giving it back risks nothing new.
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadState } from "@tetsuo-ai/agenc-worker";
import type { AgencWallet } from "../src/wallet.js";
import { CENT, eventually } from "./harness.js";
import { workingWorld } from "./standing-world.js";

let live: AgencWallet | undefined;
afterEach(async () => { await live?.close(); live = undefined; });

async function taken(ownerGuard: boolean) {
  const { world, wallet, id } = await workingWorld({ config: { ownerGuard } });
  live = wallet;
  // Somebody else's job: behind the lock the owner's balance posts nothing.
  const { task } = await world.sandbox.postOpenJob({ title: "One line about salt", instructions: "Write one line about salt.", rewardLamports: 50n * CENT });
  await eventually(async () => (await wallet.openWork(id, 0, task).catch(() => null))?.jobs.some(job => job.task === task));
  const quote = (action: "claim" | "submit" | "release") => wallet.quoteWork(id, task, action, undefined, true);
  const card = await quote("claim");
  await expect(wallet.applyWork(id, card.id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/No limits/) });
  await wallet.decideWork(card.id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
  return { wallet, id, task, quote, journal: () => loadState(path.join(world.dataDir, "earn", id)) };
}

it.each(["submit", "release"] as const)("%s: once, with no second yes", async action => {
  const { wallet, id, task, quote, journal } = await taken(true);
  const step = await quote(action);
  const both = await Promise.allSettled([wallet.applyWork(id, step.id), wallet.applyWork(id, step.id)]);
  expect(both.map(row => row.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(journal().openClaim).toBeNull();
  expect(journal().submissions.map(row => row.task)).toEqual(action === "submit" ? [task] : []);
}, 60_000);

it("without the lock the owner still decides", async () => {
  const { wallet, id, quote, journal } = await taken(false);
  await expect(wallet.applyWork(id, (await quote("submit")).id)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: "The owner decides this step." });
  expect(journal().openClaim).not.toBeNull();
}, 60_000);
