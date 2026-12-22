// A job that was paid while its delivery could not be downloaded: its deposits wait for the delivery for a week, and the wallet
// can still download it afterwards.
import type { Address } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import { CENT, MARKER_SPACE, SOL, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close(); world = null; });
const DAY = 24 * 60 * 60;

it("gives the deposits back after a week, and still downloads the delivery when it is there", async () => {
  let there = false;
  world = await startWorld({ services: base => ({ ...base, fetchResult: async (...args: Parameters<typeof base.fetchResult>) => there ? base.fetchResult(...args) : null }) });
  const { wallet, sandbox, clock } = world;
  wallet.turnDownUnreadableSetting(false);
  const agent = await wallet.createAgent("Buyer");
  await wallet.setPolicy(agent.id, { askAboveCents: 1_000, refill: { enabled: false, topUpToCents: 0, perDayCents: 1_000 } });
  sandbox.fund(agent.address as Address, SOL);
  const { job } = await wallet.post({ request: "Write a haiku about a lighthouse, three lines.", deadlineDays: 1, agentId: agent.id, reward: { lamports: (100n * CENT).toString() }, reviewWindowSecs: 3_600 });
  await sandbox.workOnce();
  const pass = async (seconds: number) => { clock.now += seconds * 1000; sandbox.advanceClock(seconds); await wallet.tick(); };
  await pass(3_700);
  await sandbox.workOnce();
  await pass(60);
  const seen = () => wallet.getJob(job.id, true);
  expect((await seen()).status).toBe("paid");
  const task = (await seen()).task as Address, space = async () => (await sandbox.chain.readAccount(task))!.length;
  const collected = async () => (await wallet.listActivity(50)).filter(row => row.jobId === job.id && row.kind === "tidied").length;
  // The job had a day, so the week starts there.
  for (let days = 0; days < 7; days += 1) await pass(DAY);
  expect([await space() > MARKER_SPACE, await collected()]).toEqual([true, 0]);
  const before = await world.balance(agent.address);
  for (let days = 0; days < 3; days += 1) await pass(DAY);
  expect([await space(), await collected()]).toEqual([MARKER_SPACE, 1]);
  expect(await world.balance(agent.address)).toBeGreaterThan(before);
  expect((await seen()).result?.verified ?? false).toBe(false);
  there = true;
  expect(await wallet.jobDelivery(job.id, true)).toMatchObject({ verified: true });
  expect(await seen()).toMatchObject({ status: "paid", result: { verified: true } });
}, 60_000);
