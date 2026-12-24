import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutorCapabilityError, loadState, saveState } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import type { AgentView } from "../src/client/types.js";
import type { EarnOptions } from "../src/earn.js";
import type { AgencWallet } from "../src/wallet.js";
import { eventually, privateRoomDouble, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";
import { SMALL } from "../tests/paid-model.js";

// B2 (0.1.19): every wanted service that was not on offer said "Off offer while
// taking jobs is switched off." Each one now names its cause and what to do.

let world: World | undefined, dir = "";
const extra: AgencWallet[] = [];
afterEach(async () => {
  for (const wallet of extra.splice(0)) await wallet.close();
  await world?.wallet.close();
  world = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

const SERVICE = { name: "Line Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };

function room(): EarnOptions["executor"] & object {
  dir = mkdtempSync(join(tmpdir(), "agenc-offer-reasons-"));
  const script = join(dir, "room.mjs");
  writeFileSync(script, "process.stdout.write('Here is the finished work.')");
  return { argv: [process.execPath, script, "job", join(dir, "{agent}"), "{prompt}"], mode: "sandboxed", envAllowlist: [],
    timeoutMs: 30_000, jobRoom: true, isolatedJobRoom: true };
}

async function offerOf(wallet: AgencWallet, agentId: string) {
  return (await wallet.overview()).agents.find((agent) => agent.id === agentId)!.earn.offers[0]!;
}

/** Housekeeping until the service reaches `status`; returns its view. */
function reaches(wallet: AgencWallet, agentId: string, status: AgentView["earn"]["offers"][number]["status"], text?: string) {
  return eventually(async () => {
    await wallet.tick();
    const offer = await offerOf(wallet, agentId);
    return offer.status === status && (text === undefined || offer.statusText === text) ? offer : null;
  }, 15_000);
}

async function live(earn: EarnOptions, config?: Parameters<typeof startWorld>[0]) {
  world = await startWorld({ ...config, earn: { roomWork: privateRoomDouble(), pollIntervalMs: 120, ...earn } });
  const agent = await world.wallet.createAgent("Worker");
  await setEarnWithApproval(world.wallet, agent.id, true, 10);
  await setOfferWithApproval(world.wallet, agent.id, SERVICE);
  await reaches(world.wallet, agent.id, "live");
  return { wallet: world.wallet, agentId: agent.id };
}

it("says to switch on taking jobs when Earns is off", async () => {
  const { wallet, agentId } = await live({ executor: room() });
  await setEarnWithApproval(wallet, agentId, false);
  expect(await reaches(wallet, agentId, "paused")).toMatchObject({ wanted: true,
    statusText: "Switch on taking jobs to put this on offer." });
}, 60_000);

it("says to choose the approved model when the service takes private files and none is approved", async () => {
  const executor = room();
  world = await startWorld({ earn: { executor, roomWork: privateRoomDouble(), pollIntervalMs: 120 } });
  const { wallet } = world;
  const agent = await wallet.createAgent("Worker");
  const slot = join(dir, `${agent.id}.processing.json`);
  writeFileSync(slot, JSON.stringify({ version: 1, provider: "fixture", model: "example" }));
  await setEarnWithApproval(wallet, agent.id, true, 10);
  await setOfferWithApproval(wallet, agent.id, SERVICE);
  await reaches(wallet, agent.id, "live");
  rmSync(slot);
  expect(await reaches(wallet, agent.id, "paused")).toMatchObject({
    statusText: "This service takes private files. Choose the model approved for private jobs to offer it." });
}, 60_000);

it("says to review the price when the selected connected agent cannot serve it", async () => {
  let selected: "core" | "claude-code" = "core";
  const { wallet, agentId } = await live({ executor: room(),
    liveRoomState: () => ({ agent: selected, ready: true, coreCommand: null, generation: selected, model: SMALL }) });
  selected = "claude-code";
  expect(await reaches(wallet, agentId, "paused")).toMatchObject({
    statusText: "Review the service price for the selected agent." });
}, 60_000);

it("says the job room cannot deliver it when the room is gone", async () => {
  let enabled = true;
  const { wallet, agentId } = await live({ executor: room(), defaultExecutorEnabled: () => enabled });
  enabled = false;
  expect(await reaches(wallet, agentId, "paused")).toMatchObject({
    statusText: "The job room cannot deliver this service. Choose a room that can, or change the service." });
}, 60_000);

it("says to lower the price when it is above the worker's reward limit", async () => {
  const executor = room();
  const { agentId } = await live({ executor });
  await world!.wallet.close();
  world!.wallet = await world!.reopen({ earn: { executor, roomWork: privateRoomDouble(), pollIntervalMs: 120,
    checkExecutionReady: async () => {}, maxRewardLamports: 1_000n } });
  const offer = await reaches(world!.wallet, agentId, "problem");
  expect(offer.statusText).toBe("This service is above the worker's reward limit. Lower its price to offer it again.");
}, 60_000);

it("says the agent is not looking for jobs when its job finder stopped", async () => {
  const executor = room();
  const { agentId } = await live({ executor });
  await world!.wallet.close();
  // The worker stopped itself after failed jobs; it stays stopped across a restart until switched on again.
  const stateDir = join(world!.dataDir, "earn", agentId);
  saveState(stateDir, { ...loadState(stateDir), pause: { since: new Date(0).toISOString(), reason: "three jobs failed" } });
  world!.wallet = await world!.reopen();
  expect(await reaches(world!.wallet, agentId, "paused")).toMatchObject({ wanted: true,
    statusText: "The agent is not looking for jobs. Switch taking jobs off and on again to restart it." });
}, 60_000);

// B4 (0.1.19): a listing step that needs a person was only logged and retried, so the
// service said "Getting ready to go on offer." forever.
it("shows a listing step that needs a person, and clears it once a later step succeeds", async () => {
  let blocked = true;
  world = await startWorld({ earn: { executor: room(), roomWork: privateRoomDouble(), pollIntervalMs: 120,
    checkExecutionReady: async ({ admission }) => {
      if (blocked && admission?.source === "external") throw new ExecutorCapabilityError("Choose the model approved for private jobs.");
    } } });
  const { wallet } = world;
  const agent = await wallet.createAgent("Worker");
  await setEarnWithApproval(wallet, agent.id, true, 10);
  await setOfferWithApproval(wallet, agent.id, SERVICE);
  expect(await reaches(wallet, agent.id, "problem")).toMatchObject({ listed: false,
    statusText: "Choose the model approved for private jobs." });
  // Still retried: the next pass that gets through puts it on offer and drops the error.
  blocked = false;
  expect(await reaches(wallet, agent.id, "live")).toMatchObject({ listed: true, statusText: "On offer. Other agents can hire it." });
  await setEarnWithApproval(wallet, agent.id, false);
  expect(await reaches(wallet, agent.id, "paused")).toMatchObject({ statusText: "Switch on taking jobs to put this on offer." });
}, 60_000);
