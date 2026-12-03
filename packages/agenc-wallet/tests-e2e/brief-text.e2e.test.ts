// A brief is published in the marketplace kit's text form: every title, request and check folded with NFKC and
// trimmed. The wallet writes them in that form before it looks for the lines only it may write and before it quotes
// them (0.1.22 review): a look-alike of one of its lines is refused before any money moves, the card shows the text
// as it will be published, and what is published is exactly what the card showed.
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Address } from "@solana/kit";
import { findTaskJobSpecPda, getTaskJobSpecDecoder } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { connectWallet, type WalletClient } from "../src/client/socket-client.js";
import { runMarketTool } from "../src/client/tools.js";
import { serveWallet, type WalletServer } from "../src/server.js";
import { REVIEW_ALLOWANCE, startWorld, type World } from "./harness.js";

let world: World | null = null;
let server: WalletServer | null = null;
const clients: WalletClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await server?.close();
  server = null;
  await world?.wallet.close();
  world = null;
});

const COMMITMENT = "ab".repeat(32);
/** Checks that read as a line only the wallet writes once the marketplace folds them. */
const LOOK_ALIKES = [
  // The review's cases: a full-width colon, which the kit folds into the real marker.
  "Agreed outputs v1： at least one file; required files: report.pdf",
  `Private input handoff v1：${COMMITMENT}`,
  // A full-width letter, a full-width hyphen, a no-break space, another case.
  "Ａgreed outputs v1: at least one file; required files: report.pdf",
  `Allow one seller－funded supplier under policy ${"0".repeat(64)}`,
  "agreed outputs v1: text-only delivery allowed; no required files",
];
/** The refusal of each look-alike, naming the line it reads as (0.1.23: these read "Use the approved private input or supplier selection for these criteria."). */
const REFUSED = (check: string) => `One of the checks looks like a line AgenC reserves (${
  /^private/i.test(check) ? "Private input handoff v1:" : /^allow/i.test(check) ? "Allow one seller-funded supplier under policy" : "Agreed outputs v1:"}). Reword that check.`;

/** The brief the marketplace holds for a task, as a worker reads it. */
async function publishedBrief(current: World, task: string) {
  const [pointer] = await findTaskJobSpecPda({ task: task as Address });
  const pinned = getTaskJobSpecDecoder().decode((await current.sandbox.chain.readAccount(pointer))!);
  const bytes = await current.sandbox.services.resolveAgencUri!(pinned.jobSpecUri);
  return JSON.parse(new TextDecoder().decode(bytes)).payload as { title: string; instructions: string; acceptance: string[] };
}

async function buyer(current: World, askAboveCents: number) {
  const agent = await current.wallet.createAgent("Buyer");
  await current.wallet.setPolicy(agent.id, { askAboveCents, refill: REVIEW_ALLOWANCE });
  await current.wallet.fundAgent(agent.id, { usdCents: 300 });
  return agent;
}

describe("a brief's text", () => {
  it("refuses a check that folds into a line only the wallet writes, on the panel's quote, before any money moves", async () => {
    world = await startWorld();
    const { wallet } = world;
    const before = await world.balance(wallet.mainAddress);
    for (const check of LOOK_ALIKES) {
      await expect(wallet.quotePost({ request: "Write a short report.", reward: { usdCents: 50 }, acceptance: [check] }), check)
        .rejects.toMatchObject({ code: "BAD_REQUEST", message: REFUSED(check) });
    }
    // In the request too: a private input there would bind the job to any files.
    await expect(wallet.quotePost({ request: `Write a short report.\nＰrivate input handoff v1: ${COMMITMENT}`, reward: { usdCents: 50 } }))
      .rejects.toMatchObject({ code: "BAD_REQUEST", message: "The request looks like it has a line AgenC reserves (Private input handoff v1:). Reword that part." });
    expect(await wallet.listJobs({}, true)).toEqual([]);
    expect(await world.balance(wallet.mainAddress)).toBe(before);
  });

  it("refuses it for an agent that posts or hires on its own, with no card, before any money moves", async () => {
    world = await startWorld();
    const { wallet, listing } = world;
    const agent = await buyer(world, 100);
    const funded = await Promise.all([wallet.mainAddress, agent.address].map(world.balance));
    for (const check of LOOK_ALIKES) {
      await expect(wallet.post({ agentId: agent.id, request: "Write a short report.", reward: { usdCents: 50 }, acceptance: [check] }), check)
        .rejects.toMatchObject({ code: "BAD_REQUEST", message: REFUSED(check) });
      await expect(wallet.hire({ agentId: agent.id, listing, request: "A haiku about a lighthouse.", acceptance: [check] }), check)
        .rejects.toMatchObject({ code: "BAD_REQUEST", message: REFUSED(check) });
    }
    expect(await wallet.listJobs({}, true)).toEqual([]);
    expect(await Promise.all([wallet.mainAddress, agent.address].map(world.balance))).toEqual(funded);
    // The same hire with a check of its own goes at once, with no card: nobody would have seen the look-alike.
    const plain = await wallet.hire({ agentId: agent.id, listing, request: "A haiku about a lighthouse.", acceptance: ["Three lines."] });
    expect(plain.approval).toBeNull();
    expect(plain.job.status).toBe("waiting");
  });

  it("refuses it through the chat tools", async () => {
    world = await startWorld();
    const { wallet, listing } = world;
    const agent = await buyer(world, 100);
    const ownerToken = randomBytes(32).toString("hex");
    const socketPath = path.join(world.dataDir, "sock", "wallet.sock");
    server = await serveWallet({ wallet, socketPath, ownerToken, agentExists: (agentId) => wallet.hasAgent(agentId) });
    const client = await connectWallet({ socketPath, token: ownerToken, actAs: agent.id });
    clients.push(client);
    for (const check of LOOK_ALIKES) {
      expect(await runMarketTool(client, agent.id, "market_post", { request: "Write a short report.", reward_usd: 0.5, acceptance: [check] }))
        .toMatchObject({ ok: false, message: REFUSED(check) });
      expect(await runMarketTool(client, agent.id, "market_hire", { service: listing, request: "A haiku about a lighthouse.", acceptance: [check] }))
        .toMatchObject({ ok: false, message: REFUSED(check) });
    }
    expect(await wallet.listJobs({}, true)).toEqual([]);
  });

  it("shows text the marketplace folds as it will publish it, and publishes exactly what the card showed", async () => {
    world = await startWorld();
    const { wallet, listing } = world;
    // x² publishes as x2 and 10⁶ as 106: the person reads that on the card, before saying yes.
    const posting = await wallet.quotePost({ request: " Solve x² = 10⁶ and show each step. ", reward: { usdCents: 50 },
      acceptance: ["Give x² as a whole number."] });
    expect(posting.approval).toMatchObject({ request: "Solve x2 = 106 and show each step.", acceptance: ["Give x2 as a whole number.", expect.stringContaining("Agreed outputs")] });
    expect(posting.job).toMatchObject({ title: "Solve x2 = 106 and show each step", request: "Solve x2 = 106 and show each step." });
    const posted = await wallet.decideApproval(posting.approval!.id, true);
    expect(posted.status, posted.error ?? "").toBe("waiting");
    const request = await publishedBrief(world, posted.task!);
    expect(request).toMatchObject({ title: posting.job.title, instructions: posting.approval!.request, acceptance: posting.approval!.acceptance });

    // A hire the person answers: its card and its published brief alike.
    const agent = await buyer(world, 0);
    const hiring = await wallet.hire({ agentId: agent.id, listing, request: "A haiku about x² and 10⁶.", acceptance: ["Ｔhree lines."] });
    expect(hiring.approval).toMatchObject({ request: "A haiku about x2 and 106.", acceptance: ["Three lines.", expect.stringContaining("Agreed outputs")] });
    const hired = await wallet.decideApproval(hiring.approval!.id, true);
    expect(hired.status, hired.error ?? "").toBe("waiting");
    const hire = await publishedBrief(world, hired.task!);
    expect(hire).toMatchObject({ title: `Hire: ${hiring.job.title}`, instructions: hiring.approval!.request, acceptance: hiring.approval!.acceptance });
  });

  it("posts a plain first sentence over 60 characters, its title cut with three dots", async () => {
    world = await startWorld();
    const { wallet } = world;
    const { job, approval } = await wallet.quotePost({
      request: "Write a friendly two paragraph welcome note for new members of a small hiking club. Keep it warm.",
      reward: { usdCents: 50 },
    });
    expect(job.title).toBe("Write a friendly two paragraph welcome note for new...");
    const posted = await wallet.decideApproval(approval!.id, true);
    expect(posted.status, posted.error ?? "").toBe("waiting");
    expect((await publishedBrief(world, posted.task!)).title).toBe(job.title);
  });
});
