// The owner brings SOL back from the bot's wallet while the bot has a job in hand (page Money). What handing the job in
// costs stays there. Without that SOL no step can be tried on the network, and the bot is told so, not that the job is over.
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lamports, type Address } from "@solana/kit";
import { parseUsdc } from "../src/client/format.js";
import type { TransferQuote } from "../src/client/money-operations.js";
import { AgencWallet } from "../src/wallet.js";
import { approvedPost, CENT, eventually, SOL } from "./harness.js";
import { GuardedWorld } from "./guarded-world.js";
import { CURRENCIES, limitsFor, type Currency } from "./standing-world.js";

type SolQuote = Extract<TransferQuote, { asset?: "SOL" }>;
let guarded: GuardedWorld | undefined, buyer: AgencWallet | undefined;
afterEach(async () => { await buyer?.close(); await guarded?.stop(); guarded = buyer = undefined; });

/** A bot behind the lock that works by hand. */
async function working() {
  const world = guarded = await GuardedWorld.start({ earn: { checkExecutionReady: async () => {}, chosenRoomEnabled: () => true, pollIntervalMs: 100, executor: {
    argv: [process.execPath, "-e", "process.exit(3)", "{prompt}"], mode: "sandboxed", isolatedJobRoom: true, jobRoom: true, byHand: true, envAllowlist: [], timeoutMs: 20_000 } } });
  await world.openUsdc();
  const { agent, bot } = await world.setUp();
  const { sandbox } = world.world, address = agent.address as Address;
  sandbox.fund(address, SOL);
  await world.fundUsdc(address, 5_000_000n);
  await world.run("work.choose", { agentId: agent.id, manual: true });
  const setup = await world.owner.call("earn.quote", { agentId: agent.id, minPayCents: 1 });
  await world.run("earn.set", { agentId: agent.id, enabled: true, minPayCents: 1, fundingQuoteId: setup.quoteId });
  await world.run("limits.set", { agentId: agent.id, limits: await limitsFor(world.world) });
  const reclaim = (amount: "all" | { lamports: string }) => world.owner.call("wallet.transferQuote", { kind: "reclaim", agentId: agent.id, asset: "SOL", amount }) as Promise<SolQuote>;
  const send = (quote: TransferQuote) => world.run("wallet.confirmTransfer", { id: quote.id });
  /** The wallet holds exactly this. */
  const holds = (units: bigint) => { const row = sandbox.market.svm.getAccount(address); if (row.exists) sandbox.market.svm.setAccount({ ...row, lamports: lamports(units) }); };
  /** Somebody's job, taken by the bot, with its text written. */
  const take = async (currency: Currency) => {
    let task: string;
    if (currency === "SOL") task = (await sandbox.postOpenJob({ title: "Name a cafe", instructions: "One name.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 })).task;
    else {
      buyer = await AgencWallet.open({ dataDir: mkdtempSync(path.join(tmpdir(), "buyer-")), unlockSecret: randomBytes(32), chain: sandbox.chain, services: sandbox.services, prices: sandbox.prices, now: () => world.world.clock.now });
      sandbox.fund(buyer.mainAddress, 5n * SOL);
      await world.fundUsdc(buyer.mainAddress, 5_000_000n);
      task = (await approvedPost(buyer, { request: "Name a cafe. One name.", reward: parseUsdc("1.00")! })).task!;
    }
    await eventually(async () => (await bot.call("work.list", { agentId: agent.id }).catch(() => null))?.jobs.some(job => job.task === task));
    await bot.call("work.apply", { id: (await bot.call("work.quote", { agentId: agent.id, task, action: "claim" })).id });
    const { hash } = await eventually(() => bot.call("work.write", { agentId: agent.id, task, text: "Harbor" }).catch(() => null));
    return {
      handIn: async () => bot.call("work.apply", { id: (await bot.call("work.quote", { agentId: agent.id, task, action: "submit", expectedResultHash: hash })).id }),
      giveBack: async () => bot.call("work.apply", { id: (await bot.call("work.quote", { agentId: agent.id, task, action: "release" })).id }),
    };
  };
  return { reclaim, send, holds, take, balance: () => world.world.balance(address), minimum: await sandbox.chain.getMinimumBalanceForRentExemption(0) };
}

describe.each(CURRENCIES)("SOL brought back while a job in %s is in hand", currency => {
  it("leaves what handing the job in costs, when all of it is asked for", async () => {
    const { reclaim, send, take, balance, minimum } = await working(), { handIn } = await take(currency);
    const quote = await reclaim("all");
    expect(quote.reserveNote).toMatch(/^Keeps \S+ SOL so the job in hand can still be handed in or given back\.$/);
    expect(BigInt(quote.jobInHand!.lamports)).toBeGreaterThan(0n);
    await send(quote);
    expect(await balance()).toBe(minimum + BigInt(quote.jobInHand!.lamports));
    expect(await handIn()).toEqual({ approved: true });
  }, 60_000);

  it("is refused above that with the most that can go, and that much still leaves enough", async () => {
    const { reclaim, send, take } = await working(), { handIn } = await take(currency);
    const refused = await reclaim({ lamports: SOL.toString() }).then(() => null, (error: Error & { code: string }) => error);
    expect(refused).toMatchObject({ code: "NOT_ENOUGH_MONEY", message: expect.stringMatching(/^Bot has a job in hand and needs \S+ SOL to hand it in\. At most \S+ SOL can go now, the rest when the job is over\.$/) });
    const [, whole, part = ""] = /At most (\d+)\.?(\d*) SOL/.exec(refused!.message)!, most = BigInt(whole! + part.padEnd(9, "0"));
    await expect(reclaim({ lamports: (most + 1n).toString() })).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
    const quote = await reclaim({ lamports: most.toString() });
    expect(quote.jobInHand).toBeDefined();
    await send(quote);
    expect(await handIn()).toEqual({ approved: true });
  }, 60_000);
});

it("goes out in full when no job is in hand, before one and after it", async () => {
  const { reclaim, send, take, balance, minimum } = await working();
  const before = await reclaim("all");
  expect(before).not.toHaveProperty("jobInHand");
  expect(BigInt(before.retained.lamports)).toBe(minimum);
  const { giveBack } = await take("SOL");
  expect(await giveBack()).toEqual({ approved: true });
  const after = await reclaim("all");
  expect(after).not.toHaveProperty("jobInHand");
  await send(after);
  expect(await balance()).toBe(minimum);
}, 60_000);

it("a wallet that ran dry says how much SOL is missing for each step, and goes on once it is there", async () => {
  const { holds, take, minimum } = await working(), { handIn, giveBack } = await take("SOL");
  const missing = { code: "NOT_ENOUGH_MONEY", message: expect.stringMatching(/^Bot has too little SOL for the network\. Add \S+ SOL, then try again\.$/) };
  holds(minimum + 4_000n);
  await expect(handIn()).rejects.toMatchObject(missing);
  await expect(giveBack()).rejects.toMatchObject(missing);
  // Enough to give it back, and not for the record of a delivery.
  holds(minimum + 12_000n);
  await expect(handIn()).rejects.toMatchObject(missing);
  expect(await giveBack()).toEqual({ approved: true });
}, 60_000);
