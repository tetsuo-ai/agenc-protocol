import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, expect, it } from "vitest";
import { limitedTransport } from "../src/chain.js";
import { RpcLimit } from "../src/rpc-limit.js";
import { approvedPost, confirmDecision, confirmPayout, setEarnWithApproval, startWorld, type World } from "./harness.js";
import { ask, refusingConnection } from "./rpc-standin.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

// Refuse only the first blockhash of this action. Background work and
// sandbox setup on the same connection must not consume the refusal.
async function setup(options: Pick<NonNullable<Parameters<typeof startWorld>[0]>, "services"> = {}) {
  const action = new AsyncLocalStorage<boolean>();
  const node = refusingConnection();
  let now = 0;
  const connection = limitedTransport(node.base, new RpcLimit({
    now: () => now, ratePerSecond: Infinity, burst: 1,
    sleep: async ms => { now += ms; node.refuseAll = false; },
  }));
  world = await startWorld({
    ...options,
    earn: { executor: { argv: [process.execPath, "-e", "process.exit(0)", "{prompt}"],
      mode: "sandboxed", envAllowlist: [], timeoutMs: 3000 }, pollIntervalMs: 600_000 },
    transport: base => ({ ...base, getLatestBlockhash: () => action.getStore()
      ? ask(connection, "getLatestBlockhash", () => base.getLatestBlockhash()) : base.getLatestBlockhash() }),
  });
  const refuseOnce = async <T>(work: () => Promise<T>) => {
    const before = now;
    node.refuseAll = true;
    const result = await action.run(true, work);
    expect(now - before).toBe(1_000);
    return result;
  };
  return { ...world, refuseOnce };
}

it("keeps the person's post and cancellation moving through a refused blockhash read", async () => {
  const { wallet, refuseOnce } = await setup();
  const posted = await refuseOnce(() => approvedPost(wallet, { request: "Write a haiku about rain.", reward: { usdCents: 30 } }));
  expect(posted.status).toBe("waiting");
  expect((await refuseOnce(() => wallet.refundJob(posted.id, true))).status).toBe("refunded");
});

it("retries a refused blockhash when an approved post resumes after a moderation outage", async () => {
  let checks = 0;
  const { wallet, clock, refuseOnce } = await setup({
    services: base => ({ ...base, async attestTask(input) {
      if (++checks === 1) throw new Error("Moderator offline");
      return base.attestTask(input);
    } }),
  });
  const posted = await approvedPost(wallet, { request: "Write a haiku about rain.", reward: { usdCents: 30 } });
  expect(posted.status).toBe("starting");
  clock.now += 60_000;
  await refuseOnce(() => wallet.tick());
  expect(await wallet.getJob(posted.id, true)).toMatchObject({ status: "waiting", publicationVerified: true });
  expect(checks).toBe(2);
  expect((await wallet.listActivity()).filter(entry => entry.kind === "hired")).toHaveLength(1);
});

it.each(["approve", "reject"])("keeps the person's hire and %s moving through a refused blockhash read", async decision => {
  const { wallet, sandbox, listing, refuseOnce } = await setup();
  const agent = await wallet.createAgent("Buyer");
  const hire = await wallet.hire({ agentId: agent.id, listing, request: "A haiku." });
  const posted = await refuseOnce(() => wallet.decideApproval(hire.approval!.id, true));
  expect(posted.status).toBe("waiting");
  expect(await sandbox.workOnce()).toBe(1);
  expect((await wallet.getJob(posted.id, true)).status).toBe("delivered");
  if (decision === "approve")
    expect((await refuseOnce(() => confirmPayout(wallet, posted.id))).status).toBe("paid");
  else expect((await refuseOnce(() => confirmDecision(wallet, posted.id, "reject"))).status).not.toBe("delivered");
});

it("allows a seller's approved listing change during a refusal pause", async () => {
  const { wallet, refuseOnce } = await setup();
  const agent = await wallet.createAgent("Writer");
  await setEarnWithApproval(wallet, agent.id, true, 10);
  const offer = { name: "Line Writer", summary: "One friendly line.", price: { usdCents: 30 } };
  const quote = await wallet.quoteEarn(agent.id, offer);
  if (quote.requiresApproval) await refuseOnce(() => wallet.approveEarnFunding(quote.quoteId));
  const view = await refuseOnce(() => wallet.setOffer(agent.id, offer));
  expect(view.earn.offers[0]?.listing).toBeTruthy();
});
