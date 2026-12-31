// A signed money operation whose one broadcast is lost. While the signed bytes
// could still land, the payer stays held and nothing new is signed. Once the
// chain proves they can never land, the operation fails, what it reserved is
// given back, and the payer works again. A transaction that did land is only
// ever settled as done, and nothing is paid twice.
import { readFileSync } from "node:fs";
import path from "node:path";
import { generateKeyPairSigner, getSignatureFromTransaction, type Address } from "@solana/kit";
import { AgencError, getServiceListingEncoder, type SignedTransaction } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readListing } from "../src/market.js";
import { PollPolicy } from "../src/poll-policy.js";
import { giveUsdc, openUsdc, priceInUsdc, usdcOf } from "./standing-world.js";
import { USDC } from "../src/token.js";
import { pendingDebit } from "../src/child-reservations.js";
import { StateStore, type WalletState } from "../src/store.js";
import { confirmPayout, REVIEW_ALLOWANCE, SOL, startWorld, type World } from "./harness.js";

let w: World;
afterEach(async () => { await w?.wallet.close(); });

/**
 * A network that loses broadcasts. Like a real cluster, an unseen signature is
 * "pending" until the block height passes its last valid height. `expire()`
 * is that moment: the local chain replaces the blockhash, so the saved bytes
 * are refused for good, and its own proof of that becomes available.
 */
function lossyWorld(options: Parameters<typeof startWorld>[0] = {}) {
  const net = { feeLooks: 0, absentTask: "", drop: false, skip: 0, taskDown: "", failed: false, feeMissing: false, expired: false, rpcDown: false, sends: 0, lost: [] as SignedTransaction[], asked: [] as string[],
    deliver: async (_tx: SignedTransaction): Promise<unknown> => undefined, expire() {} };
  const start = async () => {
    const world = await startWorld({ ...options,
      transport: base => {
        net.deliver = tx => base.sendAndConfirm(tx);
        return { ...base, sendAndConfirm(tx) {
          if (net.drop && net.skip-- <= 0) { net.sends++; net.lost.push(tx); throw new Error("Connection lost before reply"); }
          return base.sendAndConfirm(tx);
        } };
      },
      chain: base => {
        const proven = async (receipt: Parameters<NonNullable<typeof base.sendNeverLands>>[0], task?: Address) => {
          if (net.rpcDown) throw new Error("fetch failed");
          if (task && !receipt.signedTransaction) return net.expired && task === net.absentTask;
          return net.expired && await base.sendNeverLands!(receipt);
        };
        return { ...base,
          readAccountInfo: key => key === net.taskDown ? Promise.reject(new Error("task unavailable")) : base.readAccountInfo(key),
          readRawAccount: key => key === net.taskDown ? Promise.reject(new Error("task unavailable")) : base.readRawAccount(key),
          workOutcome: async receipt => {
            net.asked.push(receipt.signature);
            return net.failed && net.lost.some(tx => getSignatureFromTransaction(tx) === receipt.signature) ? "failed" : base.workOutcome!(receipt);
          },
          operationBlockhashValid: async hash => !net.expired && base.operationBlockhashValid!(hash),
          accountChange: async (account, signature) => {
            if (net.failed && net.lost.some(tx => getSignatureFromTransaction(tx) === signature)) net.feeLooks++;
            if (net.failed && net.lost.some(tx => getSignatureFromTransaction(tx) === signature))
              return net.feeMissing ? null : { account, signature, delta: "-5000", payerFee: "5000", failed: true, at: 1, externalSender: null };
            return base.accountChange!(account, signature);
          },
          reviewDebit: async (signature, payer) => net.failed && net.lost.some(tx => getSignatureFromTransaction(tx) === signature)
            ? net.feeMissing ? null : { fee: 5000n, debit: 5000n } : base.reviewDebit!(signature, payer),
          reviewSendOutcome: async receipt => {
            if (net.failed && net.lost.some(tx => getSignatureFromTransaction(tx) === receipt.signature)) return "failed";
            const seen = await base.reviewSendOutcome!(receipt);
            return seen === "expired" && !net.expired ? "pending" : seen;
          },
          sendNeverLands: proven,
          // The real chain's rule for an approved funding decision.
          listingSendOutcome: async receipt => {
            const seen = await base.listingSendOutcome!(receipt);
            if (seen !== "failed" || !(receipt.operation?.kind === "funding" && receipt.operation.decision)) return seen;
            return await proven(receipt).catch(() => false) ? "failed" : "pending";
          } };
      },
    });
    net.expire = () => { net.expired = true; world.sandbox.market.expireBlockhash(); };
    return world;
  };
  return { net, start };
}

const state = () => JSON.parse(readFileSync(path.join(w.dataDir, "state.json"), "utf8")) as WalletState;
const withdrawal = (to: string) => ({ kind: "withdraw", asset: "SOL", to, amount: { lamports: String(SOL) } }) as const;

it("holds the payer while a dropped withdrawal could still land, then fails it on proof and lets a new one through", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const target = (await generateKeyPairSigner()).address;
  const before = await w.balance(w.wallet.mainAddress);
  const q = await w.wallet.quoteTransfer(withdrawal(target));
  net.drop = true;
  const pending = await w.wallet.confirmTransfer(q.id);
  expect(pending).toMatchObject({ state: "pending", canRetry: true });

  // Not expired yet: it stays pending, also when asked again, and blocks the payer.
  expect((await w.wallet.operationOutcome(q.id))?.state).toBe("pending");
  await expect(w.wallet.quoteTransfer(withdrawal(target))).rejects.toThrow(/awaiting confirmation/);
  expect((await w.wallet.confirmTransfer(q.id)).state).toBe("pending");
  // The retry sent the same signed bytes, never a new signature.
  expect(net.sends).toBe(2);
  expect(net.lost.map(tx => getSignatureFromTransaction(tx))).toEqual([pending.signature, pending.signature]);

  net.drop = false;
  net.expire();
  // The saved bytes really are dead: the chain refuses them, and nothing moved.
  await expect(net.deliver(net.lost[0]!)).rejects.toThrow();
  expect(await w.balance(target)).toBe(0n);
  expect(await w.balance(w.wallet.mainAddress)).toBe(before);

  await w.wallet.close();
  w.wallet = await w.reopen();
  const settled = await w.wallet.confirmTransfer(q.id);
  expect(settled).toMatchObject({ state: "failed", signature: pending.signature });
  expect(net.sends).toBe(2);
  expect(await w.wallet.pendingTransfers()).toEqual([]);
  // The failed operation is final: confirming it again signs nothing.
  expect((await w.wallet.confirmTransfer(q.id)).state).toBe("failed");
  expect(await w.balance(target)).toBe(0n);

  const again = await w.wallet.quoteTransfer(withdrawal(target));
  expect(again.id).not.toBe(q.id);
  const paid = await w.wallet.confirmTransfer(again.id);
  expect(paid.state).toBe("confirmed");
  expect(paid.signature).not.toBe(pending.signature);
  // Paid exactly once.
  expect(await w.balance(target)).toBe(SOL);
});

it("stays pending when the proof of expiry cannot be had, across a restart", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const target = (await generateKeyPairSigner()).address;
  const q = await w.wallet.quoteTransfer(withdrawal(target));
  net.drop = true;
  await w.wallet.confirmTransfer(q.id);
  net.drop = false;
  net.expire();
  net.rpcDown = true;
  expect((await w.wallet.confirmTransfer(q.id)).state).toBe("pending");
  await w.wallet.close();
  w.wallet = await w.reopen();
  expect((await w.wallet.operationOutcome(q.id))?.state).toBe("pending");
  await expect(w.wallet.quoteTransfer(withdrawal(target))).rejects.toThrow(/awaiting confirmation/);
  expect(net.sends).toBe(1);
  net.rpcDown = false;
  expect((await w.wallet.operationOutcome(q.id))?.state).toBe("failed");
  expect((await w.wallet.confirmTransfer((await w.wallet.quoteTransfer(withdrawal(target))).id)).state).toBe("confirmed");
  expect(await w.balance(target)).toBe(SOL);
});

it("does not fail an operation on a missing signature alone", async () => {
  // The height has passed and no status is found, but the chain cannot prove
  // the bytes are dead (a node without history, or one that lags).
  let lost = false;
  w = await startWorld({
    transport: base => ({ ...base, sendAndConfirm(tx) {
      if (lost) throw new Error("Connection lost before reply");
      return base.sendAndConfirm(tx);
    } }),
    chain: base => ({ ...base, operationBlockhashValid: async () => false, reviewSendOutcome: async () => "expired",
      sendNeverLands: async () => false }),
  });
  const target = (await generateKeyPairSigner()).address;
  const q = await w.wallet.quoteTransfer(withdrawal(target));
  lost = true;
  expect((await w.wallet.confirmTransfer(q.id)).state).toBe("pending");
  w.clock.now += 7 * 86_400_000;
  for (let n = 0; n < 3; n++) await w.wallet.tick();
  expect((await w.wallet.operationOutcome(q.id))?.state).toBe("pending");
  await expect(w.wallet.quoteTransfer(withdrawal(target))).rejects.toThrow(/awaiting confirmation/);
});

it("settles a transfer that landed late as done, never failed, and never pays it again", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const target = (await generateKeyPairSigner()).address;
  const q = await w.wallet.quoteTransfer(withdrawal(target));
  net.drop = true;
  const pending = await w.wallet.confirmTransfer(q.id);
  expect(pending.state).toBe("pending");
  net.drop = false;
  // The lost broadcast reaches the chain after all, just before its blockhash expires.
  await net.deliver(net.lost[0]!);
  expect(await w.balance(target)).toBe(SOL);
  net.expire();
  await w.wallet.close();
  w.wallet = await w.reopen();
  expect((await w.wallet.operationOutcome(q.id))?.state).toBe("confirmed");
  const settled = await w.wallet.confirmTransfer(q.id);
  expect(settled).toMatchObject({ state: "confirmed", signature: pending.signature });
  await w.wallet.confirmTransfer(q.id);
  expect(await w.balance(target)).toBe(SOL);
  expect(net.sends).toBe(1);
  expect((await w.wallet.listActivity()).filter(row => row.signature === pending.signature)).toHaveLength(1);
});

it("releases a dropped rating and its agent allowance, and rates the hire once with a new quote", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const { wallet, sandbox } = w;
  const agent = await wallet.createAgent("Reader");
  await wallet.setPolicy(agent.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(agent.id, { usdCents: 300 });
  const hire = await wallet.hire({ agentId: agent.id, listing: w.listing, request: "One poem." });
  expect(hire.approval).toBeNull();
  await sandbox.workOnce();
  await confirmPayout(wallet, hire.job.id);
  const spends = () => state().agents[agent.id]!.jobSpends ?? [];
  const stars = await wallet.quoteRating(hire.job.id, 5, true);
  const held = await w.balance(agent.address);
  net.drop = true;
  await expect(wallet.rateJob(hire.job.id, 5, true, undefined, stars.id)).rejects.toThrow(/pending/);
  // The rating's cost is reserved in the agent's day while it could still land.
  expect(spends().some(row => row.id === stars.id)).toBe(true);
  const reclaim = { kind: "reclaim", asset: "SOL", agentId: agent.id, amount: { lamports: "1000000" } } as const;
  await expect(wallet.quoteTransfer(reclaim)).rejects.toThrow(/awaiting confirmation/);

  net.drop = false;
  net.expire();
  w.clock.now += 10 * 60_000;
  // Any later operation of the payer settles the dead one first.
  const q = await wallet.quoteTransfer(reclaim);
  expect((await wallet.operationOutcome(stars.id))?.state).toBe("failed");
  expect(spends().some(row => row.id === stars.id)).toBe(false);
  expect((await wallet.confirmTransfer(q.id)).state).toBe("confirmed");
  // The dead quote cannot be used again; a new one rates the hire once.
  await expect(wallet.rateJob(hire.job.id, 5, true, undefined, stars.id)).rejects.toThrow();
  expect((await wallet.getJob(hire.job.id, true)).rating).toBeNull();
  const fresh = await wallet.quoteRating(hire.job.id, 4, true);
  expect((await wallet.rateJob(hire.job.id, 4, true, undefined, fresh.id)).rating).toBe(4);
  expect(spends().filter(row => row.id === fresh.id)).toHaveLength(1);
  expect(held - await w.balance(agent.address)).toBe(1_000_000n + BigInt(q.fee.lamports) + BigInt(fresh.maximumDebit.lamports));
  expect(net.sends).toBe(1);
});

it("does not top an agent up twice while a dropped top-up could still land, and tops it up once after proof", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const { wallet } = w;
  const agent = await wallet.createAgent("Buyer");
  net.drop = true;
  // Setting a budget hands the allowance over at once; that one broadcast is lost.
  await wallet.setBudget(agent.id, 500);
  expect(net.sends).toBe(1);
  expect(state().agents[agent.id]!.refills).toHaveLength(1);
  net.drop = false;
  w.clock.now += 5 * 60_000;
  for (let n = 0; n < 3; n++) await wallet.tick();
  // Still pending: no second top-up was signed, and the owner's transfers wait.
  expect(await w.balance(agent.address)).toBe(0n);
  expect(state().agents[agent.id]!.refills).toHaveLength(1);
  const target = (await generateKeyPairSigner()).address;
  await expect(wallet.quoteTransfer(withdrawal(target))).rejects.toThrow(/awaiting confirmation/);

  net.expire();
  await wallet.close();
  w.wallet = await w.reopen();
  for (let n = 0; n < 3; n++) await w.wallet.tick();
  const topped = await w.balance(agent.address);
  expect(topped).toBeGreaterThan(0n);
  // One top-up, and one charge in the day: the dropped one's reservation is gone.
  const charges = state().agents[agent.id]!.refills;
  expect(charges).toHaveLength(1);
  expect(charges[0]!.signature).toBeDefined();
  expect(state().agents[agent.id]!.earn.pendingListingSends ?? []).toEqual([]);
  for (let n = 0; n < 3; n++) await w.wallet.tick();
  expect(await w.balance(agent.address)).toBe(topped);
  expect((await w.wallet.confirmTransfer((await w.wallet.quoteTransfer(withdrawal(target))).id)).state).toBe("confirmed");
  expect(net.sends).toBe(1);
});

it("counts a top-up that landed late once: no second top-up and its charge stays in the day", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const { wallet } = w;
  const agent = await wallet.createAgent("Buyer");
  net.drop = true;
  await wallet.setBudget(agent.id, 500);
  net.drop = false;
  const [send] = Object.values(state().moneyOperations!);
  expect(held().sol).toBe(BigInt(send!.amount) + BigInt(send!.fee));
  await net.deliver(net.lost[0]!);
  const topped = await w.balance(agent.address);
  expect(topped).toBeGreaterThan(0n);
  net.expire();
  for (let n = 0; n < 3; n++) await wallet.tick();
  expect(await w.balance(agent.address)).toBe(topped);
  expect(held().sol).toBe(0n);
  const charges = state().agents[agent.id]!.refills;
  expect(charges).toHaveLength(1);
  const target = (await generateKeyPairSigner()).address;
  expect((await wallet.confirmTransfer((await wallet.quoteTransfer(withdrawal(target))).id)).state).toBe("confirmed");
  expect(Object.values(state().moneyOperations ?? {}).filter(op => op.state !== "confirmed")).toEqual([]);
  expect(state().agents[agent.id]!.refills).toHaveLength(1);
  expect(state().agents[agent.id]!.earn.pendingListingSends ?? []).toEqual([]);
  for (let n = 0; n < 3; n++) await wallet.tick();
  expect(await w.balance(agent.address)).toBe(topped);
});

it("closes a dropped funding decision as not funded only on proof, and frees the main balance", async () => {
  const { net, start } = lossyWorld({
    earn: { executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"],
      mode: "sandboxed", envAllowlist: [], timeoutMs: 10000 } },
  });
  w = await start();
  const { wallet } = w;
  const seller = await wallet.createAgent("Seller");
  const offer = { name: "Index", summary: "Make an index", price: { usdCents: 15 }, setupId: "seller-index" };
  const quote = await wallet.quoteEarn(seller.id, offer);
  const main = await w.balance(wallet.mainAddress);
  net.drop = true;
  await expect(wallet.setOffer(seller.id, offer, undefined, quote.quoteId)).rejects.toThrow();
  net.drop = false;
  expect(wallet.sellerOperation(seller.id, quote.quoteId)?.state).toBe("pending");
  const target = (await generateKeyPairSigner()).address;
  await expect(wallet.quoteTransfer(withdrawal(target))).rejects.toThrow(/awaiting confirmation/);
  for (let n = 0; n < 3; n++) await wallet.tick();
  expect(wallet.sellerOperation(seller.id, quote.quoteId)?.state).toBe("pending");

  net.expire();
  await wallet.close();
  w.wallet = await w.reopen();
  expect((await w.wallet.confirmTransfer((await w.wallet.quoteTransfer(withdrawal(target))).id)).state).toBe("confirmed");
  expect(w.wallet.sellerOperation(seller.id, quote.quoteId)?.state).toBe("failed");
  expect(await w.balance(seller.address)).toBe(0n);
  expect(main - await w.balance(w.wallet.mainAddress)).toBe(SOL + 5_000n);
  const entry = state().agents[seller.id]!;
  expect(entry.earn.pendingListingSends ?? []).toEqual([]);
  expect(entry.refills.filter(row => row.signature === undefined)).toEqual([]);
  expect(Object.values(state().moneyOperations ?? {}).filter(op => op.state === "pending")).toEqual([]);
});

it("reconciles an expired transfer quote without sending its still-valid bytes",async()=>{
  const {net,start}=lossyWorld();
  w=await start();
  const q=await w.wallet.quoteTransfer(withdrawal((await generateKeyPairSigner()).address));
  net.drop=true;
  const first=await w.wallet.confirmTransfer(q.id);
  expect(first.state).toBe("pending");
  w.clock.now=q.expiresAt;
  await w.wallet.close();w.wallet=await w.reopen();
  expect((await w.wallet.confirmTransfer(q.id)).state).toBe("pending");
  expect(net.sends).toBe(1);
});

describe("an order the marketplace did not take", () => {
  /** An agent whose daily amount covers one order with its deposits. `counted`: the cents its day holds. */
  async function oneOrderADay(world: World) {
    w = world;
    const agent = await w.wallet.createAgent("Buyer");
    w.sandbox.fund(agent.address as Address, SOL);
    await w.wallet.setPolicy(agent.id, { askAboveCents: 210, refill: { ...REVIEW_ALLOWANCE, perDayCents: 210 } });
    return {
      order: (request: string) => w.wallet.hire({ agentId: agent.id, listing: w.listing, request }),
      counted: () => ((JSON.parse(readFileSync(path.join(w.dataDir, "state.json"), "utf8")) as WalletState).agents[agent.id]!.jobSpends ?? [])
        .map(row => Number(row.microcents) / 1_000_000),
    };
  }
  /** The service gets new terms right before the order is signed. The chain then refuses it and keeps the fee: 0.05 cents. */
  function changedTerms(chain?: NonNullable<Parameters<typeof startWorld>[0]>["chain"]) {
    const terms = { change: false };
    return { terms, start: () => startWorld({ ...(chain && { chain }), transport: base => ({ ...base, async getLatestBlockhash() {
      if (terms.change) {
        terms.change = false;
        const { svm } = w.sandbox.market, raw = svm.getAccount(w.listing), row = (await readListing(w.sandbox.chain, w.listing))!;
        if (raw.exists) svm.setAccount({ ...raw, data: Uint8Array.from(getServiceListingEncoder().encode({ ...row, version: row.version + 1n })) });
      }
      return base.getLatestBlockhash();
    } }) }) };
  }

  it("leaves only the fee it paid in the agent's day", async () => {
    const { terms, start } = changedTerms();
    const { order, counted } = await oneOrderADay(await start());
    terms.change = true;
    const refused = await order("With terms that just changed.");
    expect(refused.job).toMatchObject({ status: "failed", error: expect.stringMatching(/terms changed/) });
    expect(counted()).toEqual([0.05]);
    expect((await order("With the new terms.")).approval).toBeNull();
    expect((await order("One more than the day allows.")).approval).not.toBeNull();
  }, 60_000);

  it("leaves nothing when it was refused before it was signed", async () => {
    let refuse = false;
    const { order, counted } = await oneOrderADay(await startWorld({ transport: base => ({ ...base, async getLatestBlockhash() {
      if (!refuse) return base.getLatestBlockhash();
      refuse = false;
      throw new AgencError("Refused.", { code: 6_001, errorName: null, signature: null });
    } }) }));
    refuse = true;
    expect((await order("Refused early.")).job.status).toBe("failed");
    expect(counted()).toEqual([]);
    expect((await order("The order of the day.")).approval).toBeNull();
  }, 60_000);

  it("stays counted in full until the network tells what it cost", async () => {
    let silent = true;
    const { terms, start } = changedTerms(base => ({ ...base, reviewDebit: async (...args) => silent ? null : base.reviewDebit!(...args) }));
    const { order, counted } = await oneOrderADay(await start());
    terms.change = true;
    expect((await order("With terms that just changed.")).job.status).toBe("failed");
    await w.wallet.tick();
    expect(counted()).toEqual([expect.closeTo(204.3, 0)]);
    expect(held(Object.values(state().agents)[0]!.address)).toEqual({ sol: 0n, usdc: 0n });
    expect((await order("While nobody knows.")).approval).not.toBeNull();
    silent = false;
    await w.wallet.close();
    w.wallet = await w.reopen();
    await w.wallet.tick();
    expect(counted()).toEqual([0.05]);
    expect((await order("Once it is known.")).approval).toBeNull();
  }, 60_000);

  it("leaves nothing once it is proven that it never landed, and everything until then", async () => {
    const { net, start } = lossyWorld();
    const { order, counted } = await oneOrderADay(await start());
    net.drop = true;
    const { job } = await order("Lost on its way.");
    net.drop = false;
    expect(job.status).toBe("starting");
    net.rpcDown = true;
    net.expire();
    // The answer about its signature says expired. The proof cannot be had yet.
    w.clock.now += 200_000;
    await w.wallet.tick();
    expect((await w.wallet.getJob(job.id, true)).status).toBe("failed");
    expect(counted()).toEqual([expect.closeTo(204.3, 0)]);
    net.rpcDown = false;
    await w.wallet.tick();
    expect(counted()).toEqual([]);
    expect((await order("The order of the day.")).approval).toBeNull();
  }, 60_000);
});

const held = (payer: string = w.wallet.mainAddress) => pendingDebit({ state: state() } as StateStore, payer as Address);

describe.each(["Post", "Hire"] as const)("main balance %s", kind => {
  it.each(["SOL", "USDC"].flatMap(currency => ["now", "task unavailable", "after an outage", "restart before expiry", "restart after failure", "late landing"]
    .map(mode => ({ currency, mode }))))("settles $currency without opening the job ($mode)", async ({ currency, mode }) => {
    const { net, start } = lossyWorld();
    w = await start();
    const main = w.wallet.mainAddress, token = currency === "USDC";
    if (token) {
      await openUsdc(w);
      await giveUsdc(w, main, mode === "late landing" ? 5_000_000n : 2_000_000n);
      if (kind === "Hire") priceInUsdc(w);
    }
    const agent = await w.wallet.createAgent("Buyer");
    const quote = async (request: string) => kind === "Post"
      ? (await w.wallet.quotePost({ request, reward: token
        ? { mint: USDC, decimals: 6, units: "2000000" } : { usdCents: 20 } })).approval!
      : (await w.wallet.hire({ agentId: agent.id, listing: w.listing, request,
        ...(token && { expectedMint: USDC, expectedPriceLamports: "2000000" }) }, true)).approval!;
    const to = (await generateKeyPairSigner()).address;
    const available = async () => (await w.wallet.quoteTransfer({ kind: "withdraw", to, asset: "SOL", amount: "all" })).credit.lamports;
    const before = await available();
    const offer = await quote("Write a poem about salt.");
    net.drop = true;
    const job = await w.wallet.decideApproval(offer.id, true);
    net.drop = false;
    expect(job.status).toBe("starting");
    expect(state().jobs[job.id]?.fundingPayer).toBe(main);
    expect(state().jobs[job.id]?.hireAttemptAt).not.toBeNull();
    expect(held().sol).toBeGreaterThan(0n);
    expect(held().usdc).toBe(token ? 2_000_000n : 0n);
    const restart = async () => { await w.wallet.close(); w.wallet = await w.reopen(); };
    if (mode === "restart before expiry") await restart();
    if (mode !== "late landing") net.expire();
    if (mode === "task unavailable") net.taskDown = job.task!;
    net.rpcDown = mode !== "now" && mode !== "task unavailable";
    w.clock.now += mode === "now" ? 35_000 : 200_000;
    await w.wallet.tick();
    net.taskDown = "";
    expect(state().jobs[job.id]?.phase).toBe("failed");
    if (net.rpcDown) {
      expect(held().sol).toBeGreaterThan(0n);
      expect.soft(state().jobs[job.id]?.hireTransaction).toBeTruthy();
      if (mode === "restart after failure" || mode === "late landing") await restart();
      net.rpcDown = false;
      if (mode === "late landing") {
        await net.deliver(net.lost[0]!);
        // Home sees the debit before the receipt settles. Signing still counts the hold.
        const { main: panel } = await w.wallet.overview({ fresh: true });
        expect(panel.balance.lamports).toBe(String(await w.balance(main)));
        if (token) expect(panel.usdcBalance?.units).toBe("3000000");
        expect(held().sol).toBeGreaterThan(0n);
        await w.wallet.tick();
        expect(held()).toEqual({ sol: 0n, usdc: 0n });
        expect(state().jobs[job.id]?.phase).toBe("active");
        expect(state().jobs[job.id]?.signatures.hire).toBe(getSignatureFromTransaction(net.lost[0]!));
        return;
      }
      await w.wallet.tick();
    }
    expect.soft(held()).toEqual({ sol: 0n, usdc: 0n });
    expect.soft(await available()).toBe(before);
    if (token) expect(await usdcOf(w, main)).toBe(2_000_000n);
    const next = await quote("Write a poem about water.");
    expect((await w.wallet.decideApproval(next.id, true)).status).toBe("waiting");
    expect(net.sends).toBe(1);
  });
});

it.each(["review", "rating"])("ends a failed %s hold before its fee arrives, then settles the day after restart", async kind => {
  const { net, start } = lossyWorld();
  w = await start();
  const agent = await w.wallet.createAgent("Reader");
  await w.wallet.setPolicy(agent.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });
  await w.wallet.fundAgent(agent.id, { usdCents: 300 });
  const { job } = await w.wallet.hire({ agentId: agent.id, listing: w.listing, request: "One poem." });
  await w.sandbox.workOnce();
  if (kind === "rating") await confirmPayout(w.wallet, job.id);
  net.drop = true;
  if (kind === "review") await confirmPayout(w.wallet, job.id).catch(() => undefined);
  else {
    const stars = await w.wallet.quoteRating(job.id, 5, true);
    await expect(w.wallet.rateJob(job.id, 5, true, undefined, stars.id)).rejects.toThrow(/pending/);
  }
  expect(held(agent.address).sol).toBeGreaterThan(0n);
  net.drop = false;
  net.failed = net.feeMissing = true;
  w.clock.now += 120_000;
  await w.wallet.tick();
  expect.soft(held(agent.address)).toEqual({ sol: 0n, usdc: 0n });
  const signature = getSignatureFromTransaction(net.lost[0]!);
  const op = () => Object.values(state().moneyOperations ?? {}).find(row => row.receipt.signature === signature);
  const id = op()?.id;
  if (kind === "rating") expect(op()?.allowance).toBeDefined();
  else expect(state().reviewIntents?.[job.id]?.receipt?.signature).toBe(signature);
  await w.wallet.close();
  w.wallet = await w.reopen();
  net.feeMissing = false;
  w.clock.now += 3_600_000;
  await w.wallet.tick();
  expect(held(agent.address)).toEqual({ sol: 0n, usdc: 0n });
  if (kind === "rating") {
    expect(op()?.allowance).toBeUndefined();
    expect(state().agents[agent.id]!.jobSpends?.find(row => row.id === id)?.microcents).toBe("50000");
  } else expect(state().reviewIntents?.[job.id]?.receipt).toBeUndefined();
});

it.each((["approval", "activate", "cancel"] as const).flatMap(step => ["confirmed", "failed", "expired"].map(end => ({ step, end }))))(
  "settles the $step hold when $end despite a delayed task read after restart", async ({ step, end }) => {
    const { net, start } = lossyWorld();
    w = await start();
    const { approval } = await w.wallet.quotePost({ request: "Write a poem about salt.", reward: { usdCents: 20 } });
    net.skip = step === "approval" ? 1 : step === "activate" ? 2 : 3;
    net.drop = true;
    const job = await w.wallet.decideApproval(approval!.id, true);
    if (step === "cancel") await expect(w.wallet.refundJob(job.id, true)).rejects.toThrow(/cancellation/);
    const pending = () => state().jobs[job.id]!.postingSend;
    const signature = getSignatureFromTransaction(net.lost[0]!);
    expect(pending()).toMatchObject({ step, signature });
    expect(held().sol).toBeGreaterThan(0n);
    await w.wallet.close();
    w.wallet = await w.reopen();
    net.drop = false;
    net.rpcDown = true;
    if (end === "expired") net.expire();
    await w.wallet.tick();
    expect(pending()?.signature).toBe(signature);
    expect(held().sol).toBeGreaterThan(0n);
    net.rpcDown = false;
    if (end === "confirmed") await net.deliver(net.lost[0]!);
    net.failed = end === "failed";
    net.taskDown = job.task!;
    await w.wallet.tick();
    const parts = state().jobs[job.id]!.publication!;
    const owesActivation = end !== "failed" && (step === "approval" || (step === "activate" && end === "expired"));
    const rest = owesActivation ? BigInt(parts.activate) + (step === "approval" && end === "expired" ? BigInt(parts.approval) : 0n) : 0n;
    expect(held()).toEqual({ sol: rest, usdc: 0n });
    net.taskDown = "";
    await w.wallet.tick();
    expect(pending()).toBeUndefined();
    if (end === "confirmed") expect(state().jobs[job.id]?.signatures[step]).toBe(signature);
    if (end === "failed") expect(state().jobs[job.id]?.postingStopped).toBe(step);
    expect(held().sol).toBe(0n);
    expect(net.sends).toBe(1);
  });

it("recognizes a prior journal's proven unsent marker, never missing bytes alone", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const post = async (request: string) => {
    const { approval } = await w.wallet.quotePost({ request, reward: { usdCents: 20 } });
    return w.wallet.decideApproval(approval!.id, true);
  };
  net.drop = true;
  const first = await post("Write about snow.");
  const one = held();
  const second = await post("Write about rain.");
  net.drop = false;
  await w.wallet.close();
  // Both old records lost their bytes. Only the proven unsent path reset the attempt.
  const store = StateStore.open(path.join(w.dataDir, "state.json"));
  store.update(draft => {
    for (const { id } of [first, second]) {
      const job = draft.jobs[id]!;
      job.phase = "failed";
      delete job.hireTransaction;
    }
    draft.jobs[first.id]!.hireAttemptAt = null;
  });
  store.close();
  net.expire();
  w.wallet = await w.reopen();
  await w.wallet.tick();
  expect(held()).toEqual(one);
  expect(state().jobs[first.id]!.fundingPayer).toBeUndefined();
  expect(state().jobs[second.id]!.fundingPayer).toBe(w.wallet.mainAddress);
});

it("asks for current and 0.1.45 lost purchases after longer and longer waits", async () => {
  const { net, start } = lossyWorld({ config: { now: () => Date.now() } });
  w = await start();
  const post = async (request: string) => {
    const { approval } = await w.wallet.quotePost({ request, reward: { usdCents: 20 } });
    return w.wallet.decideApproval(approval!.id, true);
  };
  net.drop = true;
  const waiting = await post("Write about snow."), older = await post("Write about rain.");
  net.drop = false;
  await w.wallet.close();
  const store = StateStore.open(path.join(w.dataDir, "state.json"));
  store.update(draft => {
    for (const { id } of [waiting, older]) Object.assign(draft.jobs[id]!, { phase: "failed", hireTransaction: undefined });
    // What 0.1.45 left of a failed purchase from the main balance.
    delete draft.jobs[older.id]!.fundingPayer;
  });
  store.close();
  net.expire();
  const delay = setTimeout;
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  try {
    const polls = new PollPolicy(() => Date.now());
    polls.set({ walletTickSeconds: 20, historySeconds: 300, visible: true, looking: true, backgroundPolling: true });
    w.wallet = await w.reopen({ polls });
    net.asked.length = 0;
    w.wallet.start();
    for (let i = 0; i < 720; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      await new Promise(resolve => delay(resolve, 2));
    }
    const signature = (id: string) => state().jobs[id]!.signatures.hire!;
    const times = (id: string) => net.asked.filter(asked => asked === signature(id)).length;
    expect(times(waiting.id)).toBeGreaterThan(3);
    expect(times(waiting.id)).toBeLessThan(20);
    const prior = times(older.id);
    expect(prior).toBeGreaterThan(3);
    expect(prior).toBeLessThan(20);
    for (const { id } of [waiting, older]) expect(state().jobs[id]!.fundingPayer).toBe(w.wallet.mainAddress);
    // Somebody who opens it still gets a look at the marketplace.
    await w.wallet.getJob(older.id, true);
    expect(times(older.id)).toBeGreaterThan(prior);
  } finally { vi.useRealTimers(); }
}, 60_000);

it("adopts a failed purchase automatically when its signature appears a pass before its task", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const { approval } = await w.wallet.quotePost({ request: "Write about rain.", reward: { usdCents: 20 } });
  net.drop = true;
  const job = await w.wallet.decideApproval(approval!.id, true);
  net.drop = false;
  w.clock.now += 160_000;
  await w.wallet.tick();
  expect(state().jobs[job.id]!.phase).toBe("failed");
  net.taskDown = job.task!;
  await net.deliver(net.lost[0]!);
  await w.wallet.tick();
  expect(state().jobs[job.id]!.fundingPayer).toBeUndefined();
  await w.wallet.close();
  w.wallet = await w.reopen();
  net.taskDown = "";
  w.clock.now += 60_000;
  await w.wallet.tick();
  expect(state().jobs[job.id]!.phase).toBe("active");
  expect(held().sol).toBe(0n);
  expect(net.sends).toBe(1);
});

it("retains a failed purchase with a live signature when trimming 500 finished jobs", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const { approval } = await w.wallet.quotePost({ request: "Write about rain.", reward: { usdCents: 20 } });
  net.drop = true;
  const job = await w.wallet.decideApproval(approval!.id, true);
  w.clock.now += 160_000;
  await w.wallet.tick();
  const before = held();
  expect(before.sol).toBeGreaterThan(0n);
  await w.wallet.close();
  const store = StateStore.open(path.join(w.dataDir, "state.json"));
  store.update(draft => {
    const row = draft.jobs[job.id]!;
    expect(row.phase).toBe("failed");
    for (let i = 0; i < 500; i++) {
      const id = "closed" + i;
      const copy = draft.jobs[id] = { ...row, id, phase: "declined", updatedAt: row.updatedAt + i + 1, signatures: {}, hireAttemptAt: null };
      delete copy.hireTransaction;
      delete copy.hireLastValidBlockHeight;
      delete copy.fundingPayer;
      delete copy.approvalId;
      copy.idempotencyKey = null;
    }
  });
  store.close();
  expect(held()).toEqual(before);
  w.wallet = await w.reopen();
  net.expire();
  await w.wallet.tick();
  expect(held().sol).toBe(0n);
});

it.each([true, false])("restores Main's 0.1.45 hold before spending and proves absence with bytes %s", async bytes => {
  const { net, start } = lossyWorld();
  w = await start();
  const { approval } = await w.wallet.quotePost({ request: "Write about rain.", reward: { usdCents: 20 } });
  net.drop = true;
  const job = await w.wallet.decideApproval(approval!.id, true);
  const original = held();
  expect(original.sol).toBeGreaterThan(0n);
  await w.wallet.close();
  const store = StateStore.open(path.join(w.dataDir, "state.json"));
  store.update(draft => {
    const row = draft.jobs[job.id]!;
    delete row.fundingPayer;
    delete row.publication;
    if (!bytes) {
      row.phase = "failed";
      delete row.hireTransaction;
    }
  });
  store.close();
  w.wallet = await w.reopen();
  expect(held()).toEqual(original);
  net.drop = false;
  net.expire();
  if (!bytes) {
    await w.wallet.tick();
    expect(held()).toEqual(original);
    net.absentTask = job.task!;
  }
  await w.wallet.tick();
  expect(held().sol).toBe(0n);
  expect(net.sends).toBe(1);
});

it("holds nothing for a 0.1.45 failure that was proven never to have left", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const { approval } = await w.wallet.quotePost({ request: "Write about rain.", reward: { usdCents: 20 } });
  net.drop = true;
  const job = await w.wallet.decideApproval(approval!.id, true);
  await w.wallet.close();
  const store = StateStore.open(path.join(w.dataDir, "state.json"));
  store.update(draft => {
    const row = draft.jobs[job.id]!;
    // That version cleared the attempt time with the proof and kept the signature.
    row.phase = "failed";
    row.hireAttemptAt = null;
    delete row.fundingPayer;
    delete row.publication;
    delete row.hireTransaction;
  });
  store.close();
  w.wallet = await w.reopen();
  expect(held().sol).toBe(0n);
  expect(state().jobs[job.id]!.fundingPayer).toBeUndefined();
  await w.wallet.tick();
  expect(held().sol).toBe(0n);
  expect(net.sends).toBe(1);
});

it("holds signed contest funding including registration and settles it after restart", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const { approval } = await w.wallet.quotePost({ request: "Write a haiku.", reward: { usdCents: 100 }, contestEntries: 2 });
  net.drop = true;
  const job = await w.wallet.decideApproval(approval!.id, true);
  const row = state().jobs[job.id]!;
  expect(row.hireTransaction).toBeTruthy();
  expect(row.contestRegistration).toBeTruthy();
  const amount = BigInt(row.priceLamports) + BigInt(row.approvedCosts!.total);
  expect(held().sol).toBe(amount);
  await w.wallet.close();
  w.wallet = await w.reopen();
  expect(held().sol).toBe(amount);
  net.expire();
  await w.wallet.tick();
  expect(held().sol).toBe(0n);
  expect(net.sends).toBe(1);
});

it("rechecks a lost purchase promptly after the clock moves back", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const { approval } = await w.wallet.quotePost({ request: "Write about rain.", reward: { usdCents: 20 } });
  net.drop = true;
  const job = await w.wallet.decideApproval(approval!.id, true);
  net.drop = false;
  w.clock.now += 160_000;
  await w.wallet.tick();
  await w.wallet.tick();
  expect(state().jobs[job.id]!.phase).toBe("failed");
  expect(held().sol).toBeGreaterThan(0n);
  net.expire();
  w.clock.now -= 3_600_000;
  net.asked.length = 0;
  w.wallet.start(50);
  await vi.waitFor(() => expect(held().sol).toBe(0n), { timeout: 1_000 });
  expect(net.asked).toContain(state().jobs[job.id]!.signatures.hire);
});

it("looks for one failed rating fee per pass with growing waits", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const agent = await w.wallet.createAgent("Reader");
  await w.wallet.setPolicy(agent.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });
  await w.wallet.fundAgent(agent.id, { usdCents: 300 });
  const { job } = await w.wallet.hire({ agentId: agent.id, listing: w.listing, request: "One poem." });
  await w.sandbox.workOnce();
  await confirmPayout(w.wallet, job.id);
  const rating = await w.wallet.quoteRating(job.id, 5, true);
  net.drop = true;
  await expect(w.wallet.rateJob(job.id, 5, true, undefined, rating.id)).rejects.toThrow(/pending/);
  net.drop = false;
  net.failed = net.feeMissing = true;
  const counts = [];
  for (const delay of [0, 0, 60_000, 60_000, 60_000]) {
    net.feeLooks = 0;
    w.clock.now += delay;
    await w.wallet.tick();
    counts.push(net.feeLooks);
  }
  expect(counts).toEqual([1, 0, 1, 0, 1]);
  net.feeMissing = false;
  w.clock.now += 4 * 60_000;
  await w.wallet.tick();
  expect(state().agents[agent.id]!.jobSpends?.find(row => row.id === rating.id)?.microcents).toBe("50000");
});

it.each(["expired", "failed"])("settles %s funding after its agent was removed", async outcome => {
  const { net, start } = lossyWorld();
  w = await start();
  const agent = await w.wallet.createAgent("Buyer");
  w.sandbox.fund(agent.address as Address, SOL);
  await w.wallet.setPolicy(agent.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  net.drop = true;
  const { job } = await w.wallet.hire({ agentId: agent.id, listing: w.listing, request: "One poem." });
  net.drop = false;
  const original = held(agent.address).sol;
  expect(original).toBeGreaterThan(0n);
  await w.wallet.close();
  const store = StateStore.open(path.join(w.dataDir, "state.json"));
  store.update(draft => { delete draft.agents[agent.id]; });
  store.close();
  w.wallet = await w.reopen();
  net.rpcDown = true;
  net.expire();
  await w.wallet.tick();
  expect(held(agent.address).sol).toBe(original);
  net.rpcDown = false;
  net.failed = outcome === "failed";
  net.feeMissing = true;
  w.clock.now += 3_600_000;
  await w.wallet.tick();
  expect(held(agent.address).sol).toBe(0n);
  expect(state().jobs[job.id]!.hireLastValidBlockHeight).toBeUndefined();
  expect(net.sends).toBe(1);
});

it.each(["funding", "approval", "activate", "review"])("restores an agent's 0.1.45 hold at its %s, so taking everything back leaves it", async step => {
  const { net, start } = lossyWorld();
  w = await start();
  const agent = await w.wallet.createAgent("Buyer");
  w.sandbox.fund(agent.address as Address, SOL);
  await w.wallet.setPolicy(agent.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  net.skip = ["funding", "approval", "activate"].indexOf(step);
  net.drop = step !== "review";
  const { job } = await w.wallet.hire({ agentId: agent.id, listing: w.listing, request: "One poem." });
  if (step === "review") {
    await w.sandbox.workOnce();
    net.drop = true;
    net.skip = 0;
    await confirmPayout(w.wallet, job.id).catch(() => undefined);
  }
  net.drop = false;
  const original = held(agent.address).sol;
  expect(original).toBeGreaterThan(0n);
  expect(net.sends).toBe(1);
  await w.wallet.close();
  const store = StateStore.open(path.join(w.dataDir, "state.json"));
  store.update(draft => {
    const row = draft.jobs[job.id]!;
    expect(row.payer).toBe("agent");
    delete row.fundingPayer;
    delete row.publication;
    if (row.postingSend) { delete row.postingSend.payer; delete row.postingSend.held; }
    if (step === "review") delete draft.reviewIntents![job.id]!.held;
  });
  store.close();
  w.wallet = await w.reopen();
  expect(held(agent.address).sol).toBe(original);
  const back = await w.wallet.quoteTransfer({ kind: "reclaim", asset: "SOL", amount: "all", agentId: agent.id });
  expect((await w.wallet.confirmTransfer(back.id)).state).toBe("confirmed");
  expect(await w.balance(agent.address)).toBeGreaterThanOrEqual(original);
  // What was on its way still finds its money.
  await net.deliver(net.lost[0]!);
});

it.each(["approval", "activate", "cancel", "review"])("reserves Main's open 0.1.45 %s receipt before the first pass", async step => {
  const { net, start } = lossyWorld();
  w = await start();
  const agent = await w.wallet.createAgent("Buyer");
  const { approval } = await w.wallet.hire({ agentId: agent.id, listing: w.listing, request: "One poem." });
  net.skip = step === "approval" ? 1 : step === "activate" ? 2 : 3;
  net.drop = true;
  const job = await w.wallet.decideApproval(approval!.id, true);
  if (step === "review") {
    net.drop = false;
    await w.sandbox.workOnce();
    net.drop = true;
    net.skip = 0;
    await confirmPayout(w.wallet, job.id).catch(() => undefined);
  } else if (step === "cancel") await expect(w.wallet.refundJob(job.id, true)).rejects.toThrow(/cancellation/);
  const original = held().sol;
  expect(original).toBeGreaterThan(0n);
  expect(state().jobs[job.id]!.payer).toBe("main");
  await w.wallet.close();
  const store = StateStore.open(path.join(w.dataDir, "state.json"));
  store.update(draft => {
    const row = draft.jobs[job.id]!;
    if (step === "review") {
      const intent = draft.reviewIntents![job.id]!;
      expect(intent.receipt?.signature).toBe(getSignatureFromTransaction(net.lost[0]!));
      delete intent.held;
    } else {
      expect(row.postingSend?.step).toBe(step);
      delete row.postingSend!.held;
      delete row.postingSend!.payer;
    }
    delete row.publication;
  });
  store.close();
  net.drop = false;
  w.wallet = await w.reopen();
  expect(held().sol).toBe(original);
  net.failed = true;
  await w.wallet.tick();
  expect(held().sol).toBe(0n);
  expect(net.sends).toBe(1);
});

it("restores a 0.1.45 post's publication reserve when funding is confirmed before its task appears", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const { approval } = await w.wallet.quotePost({ request: "Write about the wind.", reward: { usdCents: 20 } });
  net.drop = true;
  const job = await w.wallet.decideApproval(approval!.id, true);
  net.drop = false;
  await w.wallet.close();
  const store = StateStore.open(path.join(w.dataDir, "state.json"));
  store.update(draft => {
    const row = draft.jobs[job.id]!;
    delete row.fundingPayer;
    delete row.publication;
  });
  store.close();
  w.wallet = await w.reopen();
  await net.deliver(net.lost[0]!);
  net.taskDown = job.task!;
  await w.wallet.tick();
  const reserve = held().sol;
  expect(reserve).toBeGreaterThan(0n);
  expect(reserve).toBeLessThan(BigInt(state().jobs[job.id]!.approvedCosts!.total));
  net.taskDown = "";
  await w.wallet.tick();
  expect(state().jobs[job.id]!.phase).toBe("active");
  expect(held().sol).toBe(0n);
});

it("releases a failed funding hold while waiting for the fee after a lost reply", async () => {
  const { net, start } = lossyWorld();
  w = await start();
  const agent = await w.wallet.createAgent("Buyer");
  w.sandbox.fund(agent.address as Address, SOL);
  await w.wallet.setPolicy(agent.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  net.drop = true;
  const { job } = await w.wallet.hire({ agentId: agent.id, listing: w.listing, request: "One poem." });
  const charge = () => state().agents[agent.id]!.jobSpends!.find(row => row.id === job.id)?.microcents;
  const reserved = charge();
  expect(held(agent.address).sol).toBeGreaterThan(0n);
  net.drop = false;
  net.failed = net.feeMissing = true;
  await w.wallet.tick();
  expect(held(agent.address).sol).toBe(0n);
  expect(charge()).toBe(reserved);
  await w.wallet.close();
  w.wallet = await w.reopen();
  expect(held(agent.address).sol).toBe(0n);
  net.feeMissing = false;
  await w.wallet.tick();
  expect(charge()).toBe("50000");
  expect(net.sends).toBe(1);
});
