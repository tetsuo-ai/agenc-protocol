// The exact limit: one job allowed, the total risk equal to this deposit, the network cost equal to this claim's own cost.
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadState } from "@tetsuo-ai/agenc-worker";
import type { AgencWallet } from "../src/wallet.js";
import { eventually, type World } from "./harness.js";
import { CURRENCIES, limitsFor, openJob, workingWorld } from "./standing-world.js";

let world: World | undefined;
let live: AgencWallet | undefined;
afterEach(async () => { await live?.close(); live = world = undefined; });
const deposit = { SOL: 50, USDC: 30 } as const;
const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));

describe.each(CURRENCIES)("a job in %s at the exact limit", currency => {
  async function start() {
    const sent = { claims: 0 };
    const made = await workingWorld({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) { sent.claims++; return base.sendAndConfirm(tx, guard); } }) });
    world = made.world;
    live = made.wallet;
    return { ...made, sent };
  }
  it.each([
    ["one job", { work: { jobs: 1 } }],
    ["the deposit is the whole risk", { work: { perJobCents: deposit[currency], totalCents: deposit[currency] } }],
  ] as const)("%s: is taken", async (_name, patch) => {
    const { world, wallet, id, sent } = await start();
    await wallet.setLimits(id, await limitsFor(world, patch));
    const { task } = await openJob(world, wallet, id, currency);
    const card = await wallet.quoteWork(id, task, "claim", undefined, true);
    sent.claims = 0;
    const answer = await wallet.applyWork(id, card.id).catch((error: Error & { code?: string }) => ({ code: error.code, message: error.message }));
    expect(answer).toEqual({ approved: true });
    expect(sent.claims).toBe(1);
  }, 60_000);

  it("the network cost is exactly what the claim needs: is taken", async () => {
    const { world, wallet, id, sent } = await start();
    await wallet.setLimits(id, await limitsFor(world));
    const { task } = await openJob(world, wallet, id, currency);
    const card = await wallet.quoteWork(id, task, "claim", undefined, true);
    const need = BigInt(card.job.networkFee.lamports) + BigInt(card.job.recordRent.lamports) + 5_000n;
    await wallet.setLimits(id, await limitsFor(world, { networkLamports: need.toString() }));
    sent.claims = 0;
    const answer = await wallet.applyWork(id, card.id).catch((error: Error & { code?: string }) => ({ code: error.code, message: error.message }));
    expect(answer).toEqual({ approved: true });
  }, 60_000);

  // What ends the claim is never weighed, also when nothing at all is left for it.
  it.each(["submit", "release"] as const)("with every limit used up to the last lamport: a %s goes through once", async action => {
    const { world, wallet, id, sent } = await start();
    await wallet.setLimits(id, await limitsFor(world));
    const { task } = await openJob(world, wallet, id, currency);
    const card = await wallet.quoteWork(id, task, "claim", undefined, true);
    const need = BigInt(card.job.networkFee.lamports) + BigInt(card.job.recordRent.lamports) + 5_000n;
    await wallet.setLimits(id, await limitsFor(world, { networkLamports: need.toString(), work: { jobs: 1, perJobCents: deposit[currency], totalCents: deposit[currency] } }));
    await wallet.applyWork(id, card.id);
    expect((await wallet.limits(id)).left).toMatchObject({ jobs: 0, riskCents: 0, networkLamports: "0" });
    if (action === "submit") await eventually(async () => (await wallet.openWork(id)).held?.canSubmit);
    const step = await wallet.quoteWork(id, task, action, undefined, true);
    sent.claims = 0;
    expect(await wallet.applyWork(id, step.id)).toEqual({ approved: true });
    expect(sent.claims).toBe(1);
    expect((await wallet.limits(id)).left).toMatchObject({ jobs: 0, riskCents: deposit[currency] });
  }, 60_000);

  it("is taken although the owner switches the limits off between two copies of it", async () => {
    let meanwhile: (() => Promise<unknown>) | undefined;
    const made = await workingWorld({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      const receipt = await base.sendAndConfirm(tx, guard);
      await meanwhile?.();
      // The network has not answered yet, so the same transaction goes out once more.
      guard?.();
      return receipt;
    } }) });
    world = made.world;
    live = made.wallet;
    const { wallet, id } = made;
    await wallet.setLimits(id, await limitsFor(world, { work: { jobs: 1 } }));
    const { task } = await openJob(world, wallet, id, currency);
    const card = await wallet.quoteWork(id, task, "claim", undefined, true);
    meanwhile = async () => { meanwhile = undefined; await wallet.endLimits(id); };
    expect(await wallet.applyWork(id, card.id)).toEqual({ approved: true });
    expect(journal(id).openClaim).toMatchObject({ task, phase: "claimed" });
    expect(wallet.pendingWork()).toEqual([]);
  }, 60_000);
});
