// Orders for a service whose work is done in the wallet's isolated room. That room cannot open a pull request, so an order
// that asks for one is left to its buyer before a deposit and before the job program runs. Every other order is done.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Address } from "@solana/kit";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { AgencWallet } from "../src/wallet.js";
import { eventually, SOL, startWorld, type World } from "./harness.js";

let world: World | undefined, seller: AgencWallet | undefined;
afterEach(async () => { await seller?.close(); await world?.wallet.close(); seller = world = undefined; });

const SERVICE = { name: "Tea Lines", summary: "Two friendly lines about the tea you name.", price: { lamports: "50000000" },
  terms: { inputs: ["The tea"], outputs: ["Two lines of text"], maxOpenJobs: 5, deliverySecs: 24 * 3_600 }, enableEarns: true as const, setupId: "tea" };

it("leaves orders for a pull request alone, goes on with the others and does not stop taking jobs", async () => {
  world = await startWorld();
  const { sandbox, wallet: buyer } = world, folder = (name: string) => mkdtempSync(path.join(tmpdir(), name));
  const dataDir = folder("agenc-offline-room-"), runs = folder("agenc-offline-runs-"), lines: string[] = [];
  seller = await AgencWallet.open({ dataDir, unlockSecret: randomBytes(32), chain: sandbox.chain, services: sandbox.services, prices: sandbox.prices, log: line => lines.push(line),
    earn: { checkExecutionReady: async () => {}, pollIntervalMs: 100, executor: { argv: [process.execPath, "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(runs)} + "/" + Date.now() + Math.random(), ""); process.stdout.write("Two lines about tea.")`, "{prompt}"],
      mode: "sandboxed", isolatedJobRoom: true, jobRoom: true, envAllowlist: [], timeoutMs: 20_000 } } });
  sandbox.fund(seller.mainAddress, 5n * SOL);
  const agent = await seller.createAgent("Tea agent");
  await seller.fundAgent(agent.id, { usdCents: 5_000 });
  await seller.setOffer(agent.id, SERVICE, undefined, (await seller.quoteEarn(agent.id, SERVICE)).quoteId);
  const listing = await eventually(async () => {
    await seller!.tick();
    const offer = (await seller!.overview()).agents[0]!.earn.offers[0]!;
    return offer.status === "live" && offer.listing as Address;
  });
  const journal = path.join(dataDir, "earn", agent.id), payer = await buyer.createAgent("Buyer");
  const order = async (request: string) => {
    const quote = await buyer.hire({ agentId: payer.id, listing, request }, true);
    return buyer.decideApproval(quote.approval!.id, true);
  };
  const left: string[] = [];
  for (const tea of ["Green", "White", "Mint"]) {
    const job = await order(`${tea} tea. When done, open a pull request with the two lines.`);
    left.push(job.task!);
    await eventually(async () => lines.some(line => line.includes(job.task!) && line.includes("cannot publish a GitHub pull request")), 20_000);
  }
  for (const request of ["Black tea.", "Black tea, and three PR angles for it."]) {
    const job = await order(request);
    await eventually(async () => loadState(journal).submissions.some(row => row.task === job.task), 20_000);
  }
  const state = loadState(journal);
  expect(readdirSync(runs)).toHaveLength(2);
  expect(state).toMatchObject({ openClaim: null, failedJobs: [], pause: null });
  expect(state.submissions.some(row => left.includes(row.task))).toBe(false);
}, 120_000);
