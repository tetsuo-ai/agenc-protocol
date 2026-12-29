// Finished work is handed in while the store's upload route is away: its bytes go to the marketplace registry, are read back
// from there, and then the delivery is recorded on the chain, once. With both places away the work waits and is not lost.
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Address } from "@solana/kit";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda, findClaimPda, findTaskSubmissionPda, getTaskDecoder, getTaskSubmissionDecoder } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import type { MarketServices } from "../src/services.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";
import { cut, hanging, paused, REGISTRY, twoPlaces } from "./two-places.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = null; });

const TEXT = "The finished work.";
/** Writes the answer and notes when it was finished. */
const program = (runs: string) => [process.execPath, "-e", `require("node:fs").appendFileSync(${JSON.stringify(runs)}, Date.now() + "\\n"); process.stdout.write(${JSON.stringify(TEXT)})`, "{prompt}"];
const refused = (status: number) => () => new Response("{}", { status });

async function seller(chosen = false, registry = true, pace = { pollIntervalMs: 100, retryDelayMs: 300 }) {
  const time = { now: () => Date.now() };
  const { places, services } = twoPlaces(() => time.now());
  const runs = path.join(mkdtempSync(path.join(tmpdir(), "second-place-")), "runs");
  appendFileSync(runs, "");
  const hosted = services(registry ? {} : { artifactRegistryUrl: null });
  const sends = { submissions: 0 };
  world = await startWorld({
    services: (base): MarketServices => ({ ...base, resultUploader: hosted.resultUploader, fetchResult: hosted.fetchResult,
      probeDelivery: hosted.probeDelivery!, fetchFile: hosted.fetchFile, fileLinkPrefix: hosted.fileLinkPrefix }),
    chain: base => ({ ...base, clientFor(signer) {
      const client = base.clientFor(signer);
      return Object.create(client, { submitTaskResult: { value: async (...args: Parameters<typeof client.submitTaskResult>) => {
        sends.submissions += 1;
        return client.submitTaskResult(...args);
      } } }) as typeof client;
    } }),
    earn: { executor: { argv: program(runs), mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000, ...(chosen && { jobRoom: true, isolatedJobRoom: true }) },
      ...(chosen && { chosenRoomEnabled: () => true, checkExecutionReady: async () => {} }), maxIdlePollIntervalMs: pace.pollIntervalMs, ...pace },
  });
  const { task } = await world.sandbox.postOpenJob({ title: "Summary", instructions: "Write one line.", rewardLamports: 50n * CENT, deadlineSeconds: 7200 });
  const { wallet } = world, { id } = await wallet.createAgent("Seller");
  if (chosen) {
    wallet.chooseWork(id, true);
    await wallet.fundAgent(id, { usdCents: 2000 });
    await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  }
  await setEarnWithApproval(wallet, id, true, chosen ? undefined : 10);
  const folder = path.join(world.dataDir, "earn", id);
  const deadline = Number(getTaskDecoder().decode((await world.sandbox.chain.readAccount(task))!).deadline);
  /** The delivery as the chain holds it. */
  const landed = async () => {
    const { agentIdHex } = loadState(folder);
    if (agentIdHex === null) return null;
    const [bidder] = await findAgentPda({ agentId: hexToBytes(agentIdHex) });
    const [claim] = await findClaimPda({ task: task as Address, bidder });
    const data = await world!.sandbox.chain.readAccount((await findTaskSubmissionPda({ claim }))[0]);
    return data && getTaskSubmissionDecoder().decode(data);
  };
  /** What the wallet of a buyer reads from what the chain holds. */
  const read = async () => {
    const { proofHash, resultData } = (await landed())!;
    const found = await services().fetchResult({ proofHashHex: Buffer.from(proofHash).toString("hex"), resultData: Uint8Array.from(resultData) });
    return found?.bytes && { text: Buffer.from(found.bytes).toString(), at: found.uri!.slice(0, REGISTRY.length) };
  };
  return { wallet, id, task, deadline, folder, places, time, sends, landed, read, runs: () => readFileSync(runs, "utf8").trim().split("\n").filter(Boolean).map(Number) };
}

it.each([["paused", paused], ["a cut connection", cut], ["no answer, 20 seconds before the end of the job", hanging]] as const)(
  "the worker hands in finished work while the store's route is away: %s", async (_name, route) => {
  const { places, deadline, time, landed, read, runs, sends } = await seller();
  places.route = route;
  if (route === hanging) time.now = () => deadline * 1000 - 20_000;
  const delivery = (await eventually(landed, 30_000))!;
  // From the end of the work to the chain.
  expect(Date.now() - runs()[0]!).toBeLessThan(20_000);
  expect({ round: delivery.submissionCount, sends: sends.submissions, runs: runs().length }).toEqual({ round: 1, sends: 1, runs: 1 });
  expect(places.store.size).toBe(0);
  expect(await read()).toEqual({ text: TEXT, at: REGISTRY });
}, 60_000);

it.each(["the registry", "the store"])("work waits while both are away and is handed in once when %s is back", async back => {
  const { places, folder, landed, read, runs, sends } = await seller();
  places.route = paused;
  places.ticket = refused(429);
  await eventually(async () => (loadState(folder).openClaim?.failures ?? 0) >= 2, 30_000);
  expect(loadState(folder).openClaim).toMatchObject({ phase: "uploading", lastFailure: "upload failed: result uploader answered 503" });
  expect(await landed()).toBeNull();
  if (back === "the registry") places.ticket = null; else places.route = null;
  const delivery = (await eventually(landed, 30_000))!;
  expect({ round: delivery.submissionCount, sends: sends.submissions, runs: runs().length }).toEqual({ round: 1, sends: 1, runs: 1 });
  expect(loadState(folder)).toMatchObject({ failedJobs: [] });
  expect(await read()).toMatchObject({ text: TEXT });
  expect([places.registry.size, places.store.size]).toEqual(back === "the registry" ? [1, 0] : [0, 1]);
}, 60_000);

it.each(["on", "off, and the wallet was opened again"])("waiting work is handed in when its turn comes and not at the next look, a minute later (agent %s)", async agent => {
  const { wallet, id, places, folder, landed, sends } = await seller(false, true, { pollIntervalMs: 60_000, retryDelayMs: 3_000 });
  places.route = paused;
  places.ticket = refused(429);
  await eventually(async () => loadState(folder).openClaim?.failures === 1, 30_000);
  if (agent !== "on") {
    await wallet.setEarn(id, false);
    await wallet.close();
    world!.wallet = await world!.reopen();
  }
  places.ticket = null;
  expect((await eventually(landed, 30_000))!.submissionCount).toBe(1);
  expect(sends.submissions).toBe(1);
}, 90_000);

/** A job that a person picked, with its result ready to be handed in. */
async function picked(registry = true) {
  const all = await seller(true, registry), { wallet, id, task } = all;
  await eventually(async () => (await wallet.openWork(id, 0, task).catch(() => null))?.jobs.some(job => job.task === task));
  await wallet.decideWork((await wallet.quoteWork(id, task, "claim")).id, true);
  await eventually(async () => (await wallet.openWork(id)).held?.resultHash);
  const submit = async () => wallet.decideWork((await wallet.quoteWork(id, task, "submit")).id, true);
  return { ...all, submit };
}

it("a person's yes to a delivery goes through while the store's route is paused", async () => {
  const { places, submit, landed, read } = await picked();
  places.route = paused;
  expect(await submit()).toEqual({ approved: true });
  expect((await landed())!.submissionCount).toBe(1);
  expect(await read()).toEqual({ text: TEXT, at: REGISTRY });
}, 60_000);

it("with both places away a person reads what they read without a second place, and can say yes again", async () => {
  const said: string[] = [];
  for (const registry of [false, true]) {
    const { places, submit, landed } = await picked(registry);
    places.route = paused;
    places.ticket = refused(403);
    said.push(await submit().then(() => "handed in", error => error.message as string));
    expect(await landed()).toBeNull();
    places.route = null;
    if (registry) {
      expect(await submit()).toEqual({ approved: true });
      expect((await landed())!.submissionCount).toBe(1);
    }
    await world!.wallet.close();
  }
  expect(said[1]).toBe(said[0]);
  expect(said[0]).not.toBe("handed in");
}, 90_000);
