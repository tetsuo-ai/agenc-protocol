// What a claim holds the price to (0.1.35). On 2026-12-18 "Take job" on a 1 USDC job was refused because the SOL price had
// moved during the take. The offer is the budget the price gives, in cents, never the price.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { none, some, type KeyPairSigner } from "@solana/kit";
import type { Task } from "@tetsuo-ai/marketplace-sdk";
import type { WorkerContext } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it, vi } from "vitest";
import type { Chain } from "../src/chain.js";
import { EarnHost, type EarnAgent } from "../src/earn.js";
import type { MarketServices } from "../src/services.js";
import { USDC } from "../src/token.js";

const seen = vi.hoisted(() => ({ contexts: [] as unknown[] }));
vi.mock("@tetsuo-ai/agenc-worker", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tetsuo-ai/agenc-worker")>(),
  checkSettlements: vi.fn(async () => []),
  runUpkeep: vi.fn(async () => undefined),
  runUp: vi.fn(async (ctx: unknown) => { seen.contexts.push(ctx); throw new Error("stop after one look"); }),
}));

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  seen.contexts.length = 0;
});

/** What the host offers for a job at the last price it saw. */
async function offers(sol: { usd: number | null }, specialistTerms?: EarnAgent["specialistTerms"]) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "claim-offer-"));
  const earn = new EarnHost({ dataDir, chain: { clusterTime: async () => 1000, clientFor: () => ({}), network: "sandbox" } as unknown as Chain,
    services: { resultUploader: () => null, fileLinkPrefix: null } as unknown as MarketServices,
    options: { executor: { argv: ["/room", "job", "{prompt}"], mode: "safe", envAllowlist: [], timeoutMs: 60_000 } }, log: vi.fn(), notify: vi.fn() });
  stops.push(async () => { await earn.stopAll(); rmSync(dataDir, { recursive: true, force: true }); });
  void earn.start({ agentId: "seller", signer: { address: "fake" } as unknown as KeyPairSigner, minRewardLamports: 0n,
    solUsd: async () => sol.usd, lastSolUsd: () => sol.usd, ...(specialistTerms && { specialistTerms }) });
  await vi.waitFor(() => expect(seen.contexts).toHaveLength(1));
  const ctx = seen.contexts[0] as WorkerContext;
  return { ctx, at: (usd: number | null, task: Task, limit?: number) => { sol.usd = usd; return ctx.allowanceGeneration!(task, null, limit); } };
}
const job = (rewardAmount: bigint, mint?: typeof USDC) => ({ rewardAmount, rewardMint: mint ? some(mint) : none(), requiredCapabilities: 1n,
  protocolFeeBps: 500, operatorFeeBps: 0, referrerFeeBps: 0, creator: "buyer" }) as unknown as Task;

it("offers the same for a USDC job at every SOL price", async () => {
  const { at } = await offers({ usd: 150 });
  const usdc = job(1_000_000n, USDC);
  expect(new Set([150, 150.4, 151, 90, null].map(usd => at(usd, usdc)))).toEqual(new Set([at(150, usdc)]));
});

it("changes the offer of a SOL job only when the price gives it another budget in cents", async () => {
  const sol = { usd: 150 };
  const { ctx, at } = await offers(sol);
  const task = job(30_000_000n); // 450 cents at 150 dollars
  const offer = at(150, task);
  expect(at(150.3, task)).toBe(offer); // 450.9
  expect(at(150.4, task)).not.toBe(offer); // 451.2
  expect(at(149.9, task)).not.toBe(offer); // 449.7
  // The same calculation as the budget the claim is priced at.
  for (const usd of [150, 150.4, 149.9, 90]) {
    expect(JSON.parse(at(usd, task)).at(-1)).toBe(await ctx.modelBudgetForTask!(task, "task" as never, null));
  }
  // A take gets no more than the person saw, so a price that rose changes nothing for it.
  expect(at(170, task, 450)).toBe(at(150, task, 450));
  expect(at(149.9, task, 450)).not.toBe(at(150, task, 450));
  // A pay below one cent stays refused until the price lifts it.
  const tiny = job(60_000n);
  expect(at(160, tiny)).toBe(at(150, tiny));
  expect(at(170, tiny)).not.toBe(at(150, tiny));
});

it("changes the offer with the agent's cap and its minimum margin", async () => {
  const terms = { modelCapCents: 100, minimumMarginCents: 10 };
  const { at } = await offers({ usd: 150 }, () => ({ ...terms }));
  const task = job(30_000_000n);
  const offer = at(150, task);
  expect(at(120, task)).toBe(offer); // The cap still holds the budget at 100 cents.
  terms.modelCapCents = 90;
  expect(at(150, task)).not.toBe(offer);
  terms.modelCapCents = 100;
  terms.minimumMarginCents = 20;
  expect(at(150, task)).not.toBe(offer);
  terms.minimumMarginCents = 10;
  expect(at(150, task)).toBe(offer);
});
