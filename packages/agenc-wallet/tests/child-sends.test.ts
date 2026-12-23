// The fees of a supplier hire: a send is over only with the proof that it can never land, not with an answer that lacks it.
import { expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import { childHolds } from "../src/child-hire-store.js";
import { reconcilePurchaseSends } from "../src/child-publication.js";
import { reconcileChildSettlement } from "../src/child-settlement.js";
import type { JobRecord, StateStore, WalletState } from "../src/store.js";

const SEND = { signature: "sent", lastValidBlockHeight: "250", signedTransaction: "AQ==" };
/** One supplier hire whose publication, or whose cancel, has gone out. */
function hire(more: object) {
  const state = {
    jobs: { job: { id: "job", agentId: "a", task: "task", idempotencyKey: "child/parent/1" } },
    childHires: { parent: { view: { payer: "11111111111111111111111111111111", child: { jobId: "job" }, quote: { networkFees: { lamports: "25000" }, moderationFee: { lamports: "5000" } } }, ...more } },
    agents: { a: { refills: [], childHolds: { job: { funded: true, purchase: "0", review: "15000", futurePurchase: "5000", rate: 100, pending: { sent: "5000" } } } } },
  } as unknown as WalletState;
  return { state, store: { state, update: (change: (draft: WalletState) => void) => change(state) } as unknown as StateStore, job: state.jobs.job as JobRecord };
}
/** `says`: what the server answers for the signature. `proven`: whether it can prove that it never lands. */
const network = (net: { says: "expired" | "landed" | "pending"; proven: boolean }) => ({
  reviewSendOutcome: async () => net.says,
  sendNeverLands: async () => net.proven,
  reviewDebit: async () => net.says === "landed" ? { fee: 5_000n, debit: 5_000n } : null,
}) as unknown as Chain;

it("counts the fee of a publication that a server behind the chain did not show", async () => {
  const { state, store, job } = hire({ purchaseSends: [{ ...SEND, step: "activate" }] }), net = { says: "expired" as "expired" | "landed", proven: false };
  const sends = () => Object.values(state.childHires!)[0]!.purchaseSends;
  await reconcilePurchaseSends(store, network(net), job);
  expect(sends()).toEqual([{ ...SEND, step: "activate" }]);
  net.says = "landed";
  await reconcilePurchaseSends(store, network(net), job);
  expect(sends()).toMatchObject([{ outcome: "landed", fee: "5000" }]);
  expect(childHolds(state.agents.a!).childHolds!.job!.futurePurchase).toBe("0");
});

it("counts the fee of a settlement that a server behind the chain did not show", async () => {
  const { state, store, job } = hire({ settlementAttempts: [{ ...SEND, maximum: "5000", action: "cancel" }] }), net = { says: "expired" as "expired" | "landed", proven: false };
  await expect(reconcileChildSettlement(store, network(net), job, 1)).rejects.toMatchObject({ code: "NETWORK" });
  expect(childHolds(state.agents.a!).childHolds!.job!.pending).toEqual({ sent: "5000" });
  net.says = "landed";
  await reconcileChildSettlement(store, network(net), job, 1);
  expect(state.agents.a).toMatchObject({ refills: [{ signature: "sent", lamports: "5000" }], childHolds: { job: { pending: {}, review: "15000" } } });
});

it("frees the fee once the network proves that the send can never land, and for a record that has nothing to prove it with", async () => {
  for (const [send, proven] of [[SEND, true], [{ ...SEND, signedTransaction: undefined }, false]] as const) {
    const { state, store, job } = hire({ settlementAttempts: [{ ...send, maximum: "5000", action: "cancel" }] });
    await reconcileChildSettlement(store, network({ says: "expired", proven }), job, 1);
    expect(state.agents.a).toMatchObject({ refills: [], childHolds: { job: { pending: {}, review: "20000" } } });
  }
});
