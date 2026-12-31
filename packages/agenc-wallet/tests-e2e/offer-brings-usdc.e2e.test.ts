// A service priced in USDC needs its claim deposit in USDC with the agent. The question that moves the SOL for the service
// brings it along: one line of its own, one yes, one transaction.
import { getCompiledTransactionMessageDecoder, lamports, type Address } from "@solana/kit";
import { afterEach, beforeEach, expect, it } from "vitest";
import { formatMoney, parseUsdc } from "../src/client/format.js";
import type { EarnFundingQuote } from "../src/client/types.js";
import { ata, USDC } from "../src/token.js";
import { confirmPayout, eventually, startWorld, type World } from "./harness.js";
import { enableUsdc, setUsdc, usdcOf } from "./usdc-seed.js";

let world: World;
/** What the main balance signed, and what the network does with it. */
let paid: { signers: number; instructions: number }[] = [], answer: "answers" | "lands and says nothing" | "refuses" = "answers";
beforeEach(() => { paid = []; answer = "answers"; });
afterEach(async () => { await world?.wallet.close(); });

const offer = { name: "Salt report", summary: "One page on salt water.", price: parseUsdc("1.000001")!, enableEarns: true as const, setupId: "usdc-service" };
async function seller(mainUnits: bigint, agentUnits?: bigint) {
  world = await startWorld({
    earn: { executor: { argv: [process.execPath, "-e", "require('node:fs').writeSync(1, 'A short report about salt water.')", "{prompt}"], mode: "sandboxed", envAllowlist: [],
      timeoutMs: 30_000, isolatedJobRoom: true }, chosenRoomEnabled: () => true, pollIntervalMs: 150 },
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (message.staticAccounts[0] !== world?.wallet.mainAddress) return base.sendAndConfirm(tx, guard);
      if (answer === "refuses") throw new Error("connect ECONNREFUSED rpc.example");
      if (!("instructions" in message)) throw new Error("Unknown message.");
      paid.push({ signers: message.header.numSignerAccounts,
        instructions: message.instructions.filter(ix => message.staticAccounts[ix.programAddressIndex] !== "ComputeBudget111111111111111111111111111111").length });
      const sent = await base.sendAndConfirm(tx, guard);
      if (answer === "lands and says nothing") throw new Error("socket hang up");
      return sent;
    } }),
  });
  await enableUsdc(world.sandbox);
  await setUsdc(world.sandbox, world.wallet.mainAddress, mainUnits);
  const agent = await world.wallet.createAgent("Writer");
  if (agentUnits !== undefined) await setUsdc(world.sandbox, agent.address, agentUnits);
  const ask = () => world.wallet.quoteEarn(agent.id, offer, undefined, undefined, true);
  return { wallet: world.wallet, agent, ask, main: world.wallet.mainAddress };
}
const say = (quote: EarnFundingQuote) => {
  const rows = quote.sellerFunding!, text = (money: Parameters<typeof formatMoney>[0] | undefined) => money && formatMoney(money);
  return { needs: text(rows.usdcDeposits), has: text(rows.usdcAvailable), moves: text(rows.usdcFromMain), lacks: text(rows.usdcShortfall) };
};

it("shows the missing deposit, and one yes moves exactly what it showed, in one transaction", async () => {
  const { wallet, agent, ask, main } = await seller(1_000_000n);
  const quote = await ask();
  expect(say(quote)).toEqual({ needs: "0.30 USDC", has: "0.00 USDC", moves: "0.30 USDC", lacks: undefined });
  const [sol, needed] = [await world.balance(main), BigInt(quote.totalFromMain.lamports)];
  expect(needed).toBe(BigInt(quote.fromMain.lamports) + BigInt(quote.transferFee.lamports));
  // The agent's own signature is for the rent of its new USDC account.
  expect(quote.transferFee.lamports).toBe("10000");
  await wallet.setOffer(agent.id, offer, undefined, quote.quoteId);
  expect(paid).toEqual([{ signers: 2, instructions: 3 }]);
  expect(await usdcOf(world.sandbox, main)).toBe(700_000n);
  expect(await usdcOf(world.sandbox, agent.address)).toBe(300_000n);
  expect(sol - await world.balance(main)).toBe(needed);
  expect((await world.sandbox.chain.readRawAccount(await ata(agent.address as Address)))!.lamports).toBe(BigInt(quote.sellerFunding!.usdcAccountRent!.lamports));
  // The same yes again changes nothing.
  await wallet.setOffer(agent.id, offer, undefined, quote.quoteId);
  expect(paid).toHaveLength(1);
  const notes = (await wallet.listActivity()).filter(row => row.kind === "allowance");
  expect(notes.map(row => row.amount && formatMoney(row.amount)).filter(text => text?.includes("USDC"))).toEqual(["0.30 USDC"]);

  // The service takes an order now, with nothing sent by hand.
  const listing = await eventually(async () => {
    await wallet.tick();
    const row = (await wallet.overview()).agents.find(entry => entry.id === agent.id)!.earn.offer;
    return row?.status === "live" && row.listing;
  });
  const buyer = await wallet.createAgent("Buyer");
  await setUsdc(world.sandbox, main, 2_000_000n);
  const { approval } = await wallet.hire({ agentId: buyer.id, listing, request: "Write a short report on salt water.", expectedMint: USDC, expectedPriceLamports: "1000001" }, true);
  const job = await wallet.decideApproval(approval!.id, true);
  await eventually(async () => (await wallet.getJob(job.id, true)).status === "delivered", 30_000);
  expect((await confirmPayout(wallet, job.id)).status).toBe("paid");
}, 90_000);

it("moves only what the agent lacks, also when no SOL has to move with it", async () => {
  const { wallet, agent, ask, main } = await seller(1_000_000n, 100_000n);
  world.sandbox.fund(agent.address as Address, 1_000_000_000n);
  const quote = await ask();
  expect(say(quote)).toEqual({ needs: "0.30 USDC", has: "0.10 USDC", moves: "0.20 USDC", lacks: undefined });
  expect(quote.fromMain.lamports).toBe("0");
  const sol = await world.balance(main);
  await wallet.setOffer(agent.id, offer, undefined, quote.quoteId);
  // Its account is there, so the main balance signs alone. It paid no more than the question showed.
  expect(paid).toEqual([{ signers: 1, instructions: 1 }]);
  expect([await usdcOf(world.sandbox, main), await usdcOf(world.sandbox, agent.address)]).toEqual([800_000n, 300_000n]);
  expect(sol - await world.balance(main)).toBeLessThanOrEqual(BigInt(quote.totalFromMain.lamports));
  expect(sol - await world.balance(main)).toBe(5_000n);
}, 60_000);

it("says before the yes what the main balance lacks, and then moves no USDC", async () => {
  const { wallet, agent, ask, main } = await seller(100_000n);
  const quote = await ask();
  expect(say(quote)).toEqual({ needs: "0.30 USDC", has: "0.00 USDC", moves: undefined, lacks: "0.20 USDC" });
  expect(quote.transferFee.lamports).toBe("5000");
  await wallet.setOffer(agent.id, offer, undefined, quote.quoteId);
  expect(paid).toEqual([{ signers: 1, instructions: 1 }]);
  expect(await usdcOf(world.sandbox, main)).toBe(100_000n);
}, 60_000);

it("leaves the question and the yes of a caller that does not show the line as they were", async () => {
  const { wallet, agent, main } = await seller(1_000_000n);
  const quote = await wallet.quoteEarn(agent.id, offer);
  expect(say(quote)).toEqual({ needs: "0.30 USDC", has: "0.00 USDC", moves: undefined, lacks: undefined });
  await wallet.setOffer(agent.id, offer, undefined, quote.quoteId);
  expect(paid).toEqual([{ signers: 1, instructions: 1 }]);
  expect([await usdcOf(world.sandbox, main), await usdcOf(world.sandbox, agent.address)]).toEqual([1_000_000n, 0n]);
}, 60_000);

it.each([1n, 300_000n])("brings only the missing deposit after the agent receives %s units", async received => {
  const { wallet, agent, ask, main } = await seller(1_000_000n);
  const quote = await ask();
  const sol = await world.balance(main);
  await setUsdc(world.sandbox, agent.address, received);
  const fresh = await ask();
  await wallet.setOffer(agent.id, offer, undefined, quote.quoteId);
  expect(await usdcOf(world.sandbox, agent.address)).toBe(300_000n);
  expect(await usdcOf(world.sandbox, main)).toBe(700_000n + received);
  expect(sol - await world.balance(main)).toBe(BigInt(fresh.fromMain.lamports) + 5_000n);
  expect(paid).toEqual([{ signers: 1, instructions: received === 300_000n ? 1 : 2 }]);
});

it.each(["the agent has less now", "the main balance has less now", "the main balance has enough now"])("asks again when %s after the question", async change => {
  const late = change === "the main balance has enough now";
  const { wallet, agent, ask, main } = await seller(late ? 100_000n : 1_000_000n, 1n);
  const quote = await ask();
  if (change === "the agent has less now") await setUsdc(world.sandbox, agent.address, 0n);
  else await setUsdc(world.sandbox, main, late ? 1_000_000n : 200_000n);
  const before = [await usdcOf(world.sandbox, main), await usdcOf(world.sandbox, agent.address), await world.balance(main)];
  await expect(wallet.setOffer(agent.id, offer, undefined, quote.quoteId)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(paid).toEqual([]);
  expect([await usdcOf(world.sandbox, main), await usdcOf(world.sandbox, agent.address), await world.balance(main)]).toEqual(before);
  expect((await wallet.overview()).agents[0]!.earn.offers).toEqual([]);
}, 60_000);

it("pays once when the network took the transfer and gave no answer", async () => {
  const { wallet, agent, ask, main } = await seller(1_000_000n);
  const quote = await ask();
  answer = "lands and says nothing";
  await wallet.setOffer(agent.id, offer, undefined, quote.quoteId).catch(() => undefined);
  answer = "answers";
  await eventually(async () => { await wallet.tick(); return (await wallet.overview()).agents[0]!.earn.offers.length === 1; });
  await wallet.setOffer(agent.id, offer, undefined, quote.quoteId).catch(() => undefined);
  expect(paid).toHaveLength(1);
  expect([await usdcOf(world.sandbox, main), await usdcOf(world.sandbox, agent.address)]).toEqual([700_000n, 300_000n]);
}, 60_000);

it("moves neither the SOL nor the USDC when the transfer does not go out", async () => {
  const { wallet, agent, ask, main } = await seller(1_000_000n);
  const quote = await ask(), sol = await world.balance(main);
  answer = "refuses";
  await expect(wallet.setOffer(agent.id, offer, undefined, quote.quoteId)).rejects.toThrow();
  answer = "answers";
  expect([await usdcOf(world.sandbox, main), await usdcOf(world.sandbox, agent.address), await world.balance(main)]).toEqual([1_000_000n, 0n, sol]);
}, 60_000);

it.each(["SOL", "USDC"])("checks the quoted %s balance even when only the transfer is approved", async currency => {
  const { wallet, agent, main } = await seller(1_000_000n, 1n);
  const { setupId: _, ...plain } = offer;
  const token = currency === "USDC";
  const service = token ? plain : { ...plain, price: { lamports: "10000000" } };
  const ask = () => wallet.quoteEarn(agent.id, service, undefined, undefined, token);
  const address = agent.address as Address, { svm } = world.sandbox.market;
  world.sandbox.fund(address, 2_000_000n);
  const row = svm.getAccount(address);
  if (!row.exists) throw Error("Agent missing");
  const change = async (delta: bigint) => {
    if (token) await setUsdc(world.sandbox, address, 1n + delta);
    else svm.setAccount({ ...row, lamports: lamports(row.lamports + delta) });
  };
  const before = await world.balance(main);
  const first = await ask();
  await change(-1n);
  await expect(wallet.approveEarnFunding(first.quoteId)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(paid).toHaveLength(0);
  expect(await world.balance(main)).toBe(before);
  expect(await usdcOf(world.sandbox, main)).toBe(1_000_000n);
  await change(0n);
  const second = await ask();
  await change(1n);
  await wallet.approveEarnFunding(second.quoteId);
  expect(paid).toHaveLength(1);
  expect(await world.balance(address)).toBe(BigInt(second.requiredBalance.lamports));
  expect(before - await world.balance(main)).toBeLessThanOrEqual(BigInt(second.totalFromMain.lamports));
  if (token) expect(await usdcOf(world.sandbox, main)).toBe(700_002n);
});

it("moves no more than what is still missing when only the transfer is approved", async () => {
  const { wallet, agent, main } = await seller(1_000_000n);
  // A saved setup is confirmed with its service only. This one is no setup.
  const { setupId: _, ...plain } = offer;
  const quote = await wallet.quoteEarn(agent.id, plain, undefined, undefined, true);
  await setUsdc(world.sandbox, agent.address, 250_000n);
  await wallet.approveEarnFunding(quote.quoteId);
  expect([await usdcOf(world.sandbox, main), await usdcOf(world.sandbox, agent.address)]).toEqual([950_000n, 300_000n]);
  await expect(wallet.approveEarnFunding(quote.quoteId)).rejects.toThrow(/already used/);
  expect(paid).toHaveLength(1);
}, 60_000);

it("brings the deposit along when Earns is switched on for a service that is there already", async () => {
  const { wallet, agent, main } = await seller(100_000n);
  // Offered while there was no USDC for it, by a caller that shows no such line.
  await wallet.setOffer(agent.id, offer, undefined, (await wallet.quoteEarn(agent.id, offer)).quoteId);
  await eventually(async () => { await wallet.tick(); return (await wallet.overview()).agents[0]!.earn.offers[0]?.listed; });
  await wallet.setEarn(agent.id, false);
  await setUsdc(world.sandbox, main, 1_000_000n);
  paid = [];
  const quote = await wallet.quoteEarn(agent.id, undefined, undefined, 10, true);
  expect(say(quote)).toEqual({ needs: "0.30 USDC", has: "0.00 USDC", moves: "0.30 USDC", lacks: undefined });
  await wallet.setEarn(agent.id, true, 10, quote.quoteId);
  expect(paid).toHaveLength(1);
  expect([await usdcOf(world.sandbox, main), await usdcOf(world.sandbox, agent.address)]).toEqual([700_000n, 300_000n]);
}, 60_000);
