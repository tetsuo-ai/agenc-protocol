// What the safety check of one service may cost: its record's deposit once, and only so many payments in a day,
// whatever the marketplace's answers are.
import type { Address } from "@solana/kit";
import { getListingModerationDiscriminatorBytes, getListingModerationSize } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import type { RawAccount } from "../src/chain.js";
import type { EarnOptions } from "../src/earn.js";
import { eventually, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => {
  await world?.wallet.close();
  world = null;
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const earn: EarnOptions = {
  executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 },
  pollIntervalMs: 150,
};
const LINES = { name: "Line Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };

const isRecord = (row: Pick<RawAccount, "data"> | null) =>
  !!row && Array.from(getListingModerationDiscriminatorBytes()).every((byte, index) => row.data[index] === byte);

/** A seller whose wallet does not find the safety record it paid for, as if the network did not show it. */
async function sellerWithoutRecord() {
  let hidden = true;
  world = await startWorld({
    earn,
    chain: base => ({
      ...base,
      readAccountInfo: async (account: Address) => {
        const row = await base.readAccountInfo(account);
        return hidden && isRecord(row) ? null : row;
      },
      readRawAccount: async (account: Address) => {
        const row = await base.readRawAccount(account);
        return hidden && isRecord(row) ? null : row;
      },
    }),
  });
  const { wallet, sandbox, clock } = world;
  const agent = await wallet.createAgent("Seller");
  await wallet.fundAgent(agent.id, { lamports: "900000000" });
  await setEarnWithApproval(wallet, agent.id, true, 10);
  await setOfferWithApproval(wallet, agent.id, LINES);
  const paid: { at: number; lamports: bigint }[] = [];
  let before = 0n;
  const started = clock.now;
  /** One housekeeping pass, and what the seller's wallet paid in it. */
  const pass = async (ms: number) => {
    clock.now += ms;
    sandbox.advanceClock(Math.round(ms / 1000));
    await wallet.tick();
    const now = await world!.balance(agent.address);
    if (now < before) paid.push({ at: clock.now - started, lamports: before - now });
    before = now;
  };
  const offer = async () => (await wallet.overview()).agents.find(entry => entry.id === agent.id)!.earn.offers[0]!;
  await eventually(async () => {
    before = await world!.balance(agent.address);
    await wallet.tick();
    return (await offer()).status === "being_checked";
  }, 30_000);
  return { agent, wallet, paid, pass, offer, show: () => { hidden = false; }, forget: () => { paid.length = 0; } };
}

it("pays again for the same words only after longer and longer waits, and a few times in a day", async () => {
  const seller = await sellerWithoutRecord();
  for (let minutes = 0; minutes < 4 * 60; minutes += 3) await seller.pass(3 * MINUTE);
  const gaps = seller.paid.slice(1).map((row, index) => (row.at - seller.paid[index]!.at) / MINUTE);
  expect(gaps.length).toBeGreaterThan(3);
  expect(gaps.length).toBeLessThan(10);
  expect(gaps).toEqual([...gaps].sort((a, b) => a - b));
  expect(gaps.at(-1)).toBeGreaterThanOrEqual(60);
  for (let hours = 4; hours < 23; hours += 1) await seller.pass(60 * MINUTE);
  // The first payment went out while the service was being set up.
  expect(seller.paid.length).toBeLessThanOrEqual(12);
  expect(await seller.offer()).toMatchObject({ status: "problem", statusText: expect.stringMatching(/tries again tomorrow/) });
  // The record is found: the service goes on offer, whatever was paid.
  seller.show();
  await seller.pass(MINUTE);
  expect(await seller.offer()).toMatchObject({ status: "live" });
}, 120_000);

it("asks again the next day", async () => {
  const seller = await sellerWithoutRecord();
  for (let hours = 0; hours < 23; hours += 1) await seller.pass(61 * MINUTE);
  expect((await seller.offer()).status).toBe("problem");
  seller.forget();
  await seller.pass(DAY);
  await seller.pass(3 * MINUTE);
  expect(seller.paid.length).toBeGreaterThan(0);
}, 120_000);

it("pays the deposit of a service's record once", async () => {
  world = await startWorld({ earn });
  const { wallet, sandbox } = world;
  const approver = sandbox.market.moderator.signer.address;
  const agent = await wallet.createAgent("Seller");
  await wallet.fundAgent(agent.id, { lamports: "900000000" });
  await setEarnWithApproval(wallet, agent.id, true, 10);
  await setOfferWithApproval(wallet, agent.id, LINES);
  const offer = async () => (await wallet.overview()).agents.find(entry => entry.id === agent.id)!.earn.offers[0]!;
  await eventually(async () => { await wallet.tick(); return (await offer()).status === "live"; }, 30_000);
  const held = await world.balance(approver);
  for (let hours = 0; hours < 24; hours += 1) {
    world.clock.now += 60 * MINUTE;
    sandbox.advanceClock(3600);
    await wallet.tick();
  }
  expect(await world.balance(approver)).toBe(held);
  expect(await offer()).toMatchObject({ status: "live" });
  // New words are new work for the approver: one more deposit, at once.
  await setOfferWithApproval(wallet, agent.id, { ...LINES, summary: "One short line about anything you name." }, (await offer()).id);
  await eventually(async () => { await wallet.tick(); return (await offer()).status === "live"; }, 30_000);
  expect(await world.balance(approver) - held).toBeLessThanOrEqual(await sandbox.chain.getMinimumBalanceForRentExemption(getListingModerationSize()));
}, 120_000);
