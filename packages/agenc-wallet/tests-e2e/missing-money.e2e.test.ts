// Behind the owner's lock a waiting quote says what the bot's wallet lacks for it, counted anew each time it is read.
import { afterEach, describe, expect, it } from "vitest";
import { lamports, type Address } from "@solana/kit";
import type { Chain } from "../src/chain.js";
import { parseUsdc, USDC_MINT } from "../src/client/format.js";
import { eventually, ownerShown, SOL, startWorld } from "./harness.js";
import { GuardedWorld } from "./guarded-world.js";
import { CURRENCIES, type Currency } from "./standing-world.js";

const EARN = { pollIntervalMs: 150, executor: { argv: [process.execPath, "-e", "process.stdout.write('Here is the finished work.')", "{prompt}"],
  mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30_000 } };
const OFFER = { name: "Line Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };

let guarded: GuardedWorld | undefined;
afterEach(async () => { await guarded?.stop(); guarded = undefined; });

async function start(options: Parameters<typeof GuardedWorld.start>[0] = {}) {
  const world = guarded = await GuardedWorld.start(options);
  await world.openUsdc();
  const { agent, bot } = await world.setUp();
  const order = (kind: "hire" | "post", currency: Currency = "SOL", idempotencyKey = `order-${Math.random()}`) => kind === "post"
    ? bot.call("market.post", { agentId: agent.id, idempotencyKey, request: `A line about rain, ${idempotencyKey}.`, reward: currency === "SOL" ? { usdCents: 30 } : parseUsdc("2")! })
    : bot.call("market.hire", { agentId: agent.id, idempotencyKey, request: `A haiku, ${idempotencyKey}.`, listing: world.world.listing,
      ...(currency === "USDC" && { expectedMint: USDC_MINT, expectedPriceLamports: "2000000" }) });
  return { world, agent, bot, order, add: (lamports: bigint) => world.world.sandbox.fund(agent.address as Address, lamports),
    yes: (approvalId: string) => world.run("approvals.decide", { approvalId, approve: true }) };
}

/** A chain that notes each request. `answer` stands in for the balance. */
function watched() {
  const seen: { asked: string[]; answer?: () => Promise<bigint> } = { asked: [] };
  return Object.assign(seen, { chain: (chain: Chain) => new Proxy(chain, { get: (base, key) => {
    const value: unknown = Reflect.get(base, key, base);
    return typeof value !== "function" ? value : (...args: unknown[]) => {
      seen.asked.push(String(key));
      return key === "getBalance" && seen.answer ? seen.answer() : Reflect.apply(value, base, args);
    };
  } }) });
}

describe.each(CURRENCIES)("a quote in %s", currency => {
  it.each(["hire", "post"] as const)("says for a %s to the last unit what the bot's wallet lacks", async kind => {
    const { world, agent, bot, order, add, yes } = await start();
    if (currency === "USDC") await world.priceServiceInUsdc(2_000_000n);
    const key = "the-one-order-of-this-test";
    const approval = (await order(kind, currency, key)).approval!;
    /** The same in every way the quote can be read. */
    const missing = async () => {
      const [listed] = (await world.owner.call("approvals.list", {})).approvals;
      expect((await world.owner.call("approvals.get", { approvalId: approval.id })).approval.missing).toEqual(listed!.missing);
      expect((await bot.call("jobs.callOutcome", { agentId: agent.id, kind: kind === "hire" ? "hire" : "request", key })).approval!.missing).toEqual(listed!.missing);
      return listed!.missing!;
    };
    const all = await missing();
    expect(approval.missing).toEqual(all);
    expect(all.usdc?.units).toBe(currency === "USDC" ? "2000000" : undefined);
    add(BigInt(all.sol!.lamports) - 1n);
    if (currency === "USDC") await world.fundUsdc(agent.address, 1_999_999n);
    expect(await missing()).toMatchObject({ sol: { lamports: "1" }, ...(currency === "USDC" && { usdc: { units: "1" } }) });
    await expect(yes(approval.id)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
    if (currency === "USDC") {
      await world.fundUsdc(agent.address, 2_000_000n);
      expect(Object.keys(await missing())).toEqual(["sol"]);
      await expect(yes(approval.id)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
    }
    add(1n);
    expect(await missing()).toEqual({});
    expect((await yes(approval.id)).job.status).toBe("waiting");
  }, 60_000);
});

it.each(["approve", "change", "reject"] as const)("says for a delivery to the last lamport what the decision to %s it lacks", async action => {
  const { world, agent, order, add, yes } = await start();
  add(SOL);
  const { job, approval } = await order("hire");
  await yes(approval!.id);
  await eventually(async () => {
    await world.world.sandbox.workOnce();
    await world.wallet.tick();
    return (await world.owner.call("jobs.get", { jobId: job.id })).job.status === "delivered" || null;
  });
  const quote = async () => (await world.owner.call("jobs.reviewRecord", { jobId: job.id, termsOnly: true })).quote!;
  const { svm } = world.world.sandbox.market;
  const holds = (balance: bigint) => {
    const account = svm.getAccount(agent.address as Address);
    if (!account.exists) throw new Error("no account");
    svm.setAccount({ ...account, lamports: lamports(balance) });
  };
  const decide = async () => {
    const terms = await quote();
    return action === "approve" ? world.run("jobs.approve", { jobId: job.id, quoteId: terms.id, shown: await ownerShown(world.wallet, job.id, terms) })
      : world.run("jobs.confirmReview", { jobId: job.id, review: { action, quoteId: terms.id, note: "It is about another coast.", attachments: [] } });
  };
  const { missing, ...terms } = await quote();
  expect(missing).toEqual({});
  holds(1n);
  const enough = BigInt((await quote()).missing![action]!.lamports) + 1n;
  // The last lamport may go too. But the network does not let a wallet keep less than its minimum.
  const cost = BigInt((action === "reject" ? terms.rejectionTotal : terms.fee).lamports);
  holds(cost);
  expect((await quote()).missing![action]).toBeUndefined();
  holds(cost + 1n);
  expect((await quote()).missing![action]).toMatchObject({ lamports: String(enough - cost - 1n) });
  await expect(decide()).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  holds(enough - 1n);
  expect((await quote()).missing![action]).toMatchObject({ lamports: "1" });
  await expect(decide()).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  holds(enough);
  expect((await quote()).missing![action]).toBeUndefined();
  await decide();
}, 60_000);

it("counts what a service on offer keeps aside", async () => {
  const { world, agent, bot, add, yes } = await start({ earn: EARN });
  const setup = await world.owner.call("earn.quote", { agentId: agent.id, offer: OFFER });
  await world.run("earn.offer", { agentId: agent.id, offer: OFFER, fundingQuoteId: setup.quoteId });
  const enable = await world.owner.call("earn.quote", { agentId: agent.id, minPayCents: 10 });
  await world.run("earn.set", { agentId: agent.id, enabled: true, minPayCents: 10, fundingQuoteId: enable.quoteId });
  await eventually(async () => {
    await world.wallet.tick();
    return (await world.owner.call("overview", {})).agents.find(row => row.id === agent.id)!.earn.offer?.status === "live" || null;
  }, 30_000);
  // More than the service was given to start with.
  const approval = (await bot.call("market.post", { agentId: agent.id, request: "A line about rain.", reward: { lamports: String(SOL) } })).approval!;
  add(BigInt(approval.missing!.sol!.lamports) - 1n);
  await expect(yes(approval.id)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY", message: expect.stringMatching(/service/) });
  add(1n);
  expect((await yes(approval.id)).job.status).toBe("waiting");
}, 60_000);

it("looks once for all quotes of a list, and gives them without it when the network does not answer", async () => {
  const network = watched();
  const { world, order } = await start(network);
  for (let count = 0; count < 3; count += 1) await order("post");
  const list = async () => {
    network.asked.length = 0;
    const { approvals } = await world.owner.call("approvals.list", {});
    expect(approvals).toHaveLength(3);
    // The chain keeps the network's minimum.
    expect(network.asked.filter(name => name !== "getMinimumBalanceForRentExemption")).toEqual(["getBalance"]);
    return approvals.map(row => row.missing);
  };
  expect(await list()).toEqual(Array(3).fill({ sol: expect.anything() }));
  network.answer = () => Promise.reject(new Error("no connection"));
  expect(await list()).toEqual([undefined, undefined, undefined]);
  network.answer = () => new Promise(() => {});
  expect(await list()).toEqual([undefined, undefined, undefined]);
}, 60_000);

it("says declined of a quote that got its no while the balance was being read", async () => {
  const network = watched();
  const { world, order } = await start(network);
  const approvalId = (await order("post")).approval!.id;
  let balance!: (lamports: bigint) => void;
  const looks = new Promise<void>(looked => { network.answer = () => new Promise(resolve => { balance = resolve; looked(); }); });
  const read = world.owner.call("approvals.get", { approvalId });
  await looks;
  await world.run("approvals.decide", { approvalId, approve: false });
  balance(0n);
  expect((await read).status).toBe("declined");
}, 60_000);

it("says nothing of it without the owner's lock", async () => {
  const world = await startWorld();
  try {
    const agent = await world.wallet.createAgent("Buyer");
    await world.wallet.fundAgent(agent.id, { usdCents: 4000 });
    const { job, approval } = await world.wallet.post({ agentId: agent.id, request: "A line about rain.", reward: { lamports: String(SOL / 100n) }, askOwner: true });
    expect(job.status).toBe("needs_approval");
    expect(approval!.fromMain.lamports).toBe("0");
    expect(approval!.missing).toBeUndefined();
    expect((await world.wallet.approvalListPage()).approvals[0]!.missing).toBeUndefined();
  } finally { await world.wallet.close(); }
}, 60_000);
