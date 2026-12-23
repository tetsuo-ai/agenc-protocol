// USDC that belongs to a bot's wallet and that its account did not take. In a chat nobody opens a page to look for it, and the
// main balance has nothing to pay the network with. So the bot's wallet says what is owed to it, and brings it in itself.
import { afterEach, describe, expect, it } from "vitest";
import { lamports, type Address } from "@solana/kit";
import { parseUsdc, USDC_MINT } from "../src/client/format.js";
import { SYSTEM_PROGRAM_ADDRESS } from "../src/chain.js";
import { ata } from "../src/token.js";
import { eventually, SOL } from "./harness.js";
import { GuardedWorld } from "./guarded-world.js";

// The local chain needs the program with USDC, as usdc.e2e.test.ts does.
const programPath = process.env.AGENC_USDC_PROGRAM;
let guarded: GuardedWorld | undefined;
afterEach(async () => { await guarded?.stop(); guarded = undefined; });

describe.skipIf(!programPath)("USDC that a bot's account did not take", () => {
  it("stands with its wallet, by the job's name, and comes in at the bot's own cost, once", async () => {
    const it = guarded = await GuardedWorld.start({ programPath: programPath! }), { agent, bot } = await it.setUp(), { sandbox } = it.world;
    await it.openUsdc();
    sandbox.fund(agent.address as Address, SOL);
    await it.fundUsdc(agent.address, 5_000_000n);
    const { job, approval } = await bot.call("market.post", { agentId: agent.id, request: "Write a short poem about the coast.", reward: parseUsdc("1.000001")! });
    const { task } = (await it.run("approvals.decide", { approvalId: approval!.id, approve: true })).job;
    const view = async () => (await it.owner.call("overview", { localOnly: true })).agents.find(({ id }) => id === agent.id)!;
    expect(await view()).not.toHaveProperty("usdcOwed");
    sandbox.market.svm.setAccount({ address: await ata(agent.address as Address), data: new Uint8Array(), programAddress: SYSTEM_PROGRAM_ADDRESS, lamports: lamports(0n), executable: false, space: 0n });
    await bot.call("jobs.refund", { jobId: job.id });
    await it.owner.call("wallet.moneyHistory", {});
    const credit = { mint: USDC_MINT, decimals: 6, units: "1000001", lamports: "1000001", usdCents: null };
    expect((await view()).usdcOwed).toEqual([{ task, credit, title: "Write a short poem about the coast" }]);

    // The main balance is empty, as with every bot that is looked after in a chat.
    const before = await it.world.balance(agent.address), main = await it.world.balance(it.wallet.mainAddress);
    const quote = await it.owner.call("wallet.creditQuote", { task: task!, recipient: agent.address, units: "1000001" });
    expect(quote).toMatchObject({ payer: agent.address, recipient: agent.address, createRecipientAccount: true, credit });
    expect(await it.run("wallet.confirmTransfer", { id: quote.id })).toMatchObject({ state: "confirmed" });
    expect(await it.usdc(agent.address)).toBe(1_000_001n);
    expect(await it.world.balance(it.wallet.mainAddress)).toBe(main);
    expect(before - await it.world.balance(agent.address)).toBeLessThanOrEqual(BigInt(quote.maximumDebit.lamports));
    await eventually(async () => { await it.owner.call("wallet.moneyHistory", {}); return (await view()).usdcOwed === undefined || null; });
    // After a stop the notes say the same.
    await it.restart();
    expect(await view()).not.toHaveProperty("usdcOwed");
  }, 60_000);
});
