/**
 * 0.1.24: before an update stops the wallet, its host closes admissions (`admissions.close`): no new job program
 * starts for any agent, whatever its Earns say, and `admissions.status` says, with no chain read, which programs
 * still run. Desktop 0.1.22 had only Earns Off for this, one agent at a time, read back through the paced overview,
 * and an Earns On waiting on its funding, a service put on offer or a chosen take could still start a job after its
 * last look (review of fix/0.1.24-update-wait, P1).
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { connectWallet, type WalletClient } from "../src/client/socket-client.js";
import { ADMISSIONS_CAPABILITY } from "../src/client/types.js";
import type { EarnOptions } from "../src/earn.js";
import { serveWallet, type WalletServer } from "../src/server.js";
import { CENT, eventually, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
let server: WalletServer | null = null;
let client: WalletClient | null = null;
const folders: string[] = [];
afterEach(async () => {
  client?.close();
  client = null;
  await server?.close();
  server = null;
  await world?.wallet.close();
  world = null;
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A job program that runs until its agent's file says to finish. */
function execution() {
  const dir = mkdtempSync(path.join(tmpdir(), "wallet-admissions-"));
  folders.push(dir);
  const script = [
    'const fs=require("node:fs"),path=require("node:path");',
    'const prefix=path.join(process.argv[1],process.argv[2]);',
    'fs.writeFileSync(prefix+".started","");',
    'const timer=setInterval(()=>{if(fs.existsSync(prefix+".release")){',
    'clearInterval(timer);process.stdout.write("The finished work.");}},20);',
  ].join("");
  const earn: EarnOptions = {
    executor: {
      argv: [process.execPath, "-e", script, dir, "{agent}", "{prompt}"],
      mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000,
    },
    pollIntervalMs: 100,
  };
  return {
    earn,
    started: (id: string) => eventually(async () => existsSync(path.join(dir, `${id}.started`))),
    ran: (id: string) => existsSync(path.join(dir, `${id}.started`)),
    release: (id: string) => writeFileSync(path.join(dir, `${id}.release`), ""),
  };
}

async function post(title: string) {
  return world!.sandbox.postOpenJob({ title, instructions: "Write a friendly line.", rewardLamports: 50n * CENT });
}

async function claimed(task: string): Promise<boolean> {
  return (await world!.wallet.listJobs({ role: "working" }, true)).some((job) => job.task === task);
}

describe("admissions closed before an update (0.1.24)", () => {
  it("starts no new job program for any agent, counts the one under way, leaves the Earns on, and opens again", async () => {
    const work = execution();
    world = await startWorld({ earn: work.earn });
    const { wallet } = world;
    expect((await wallet.overview()).capabilities).toContain(ADMISSIONS_CAPABILITY);
    const busy = await wallet.createAgent("Busy");
    const idle = await wallet.createAgent("Idle");
    const off = await wallet.createAgent("Off");
    await setEarnWithApproval(wallet, busy.id, true, 10);
    const first = await post("First job");
    await work.started(busy.id);
    await setEarnWithApproval(wallet, idle.id, true, 10);
    expect(wallet.admissions()).toEqual({ closedUntil: null, held: [], running: [expect.objectContaining({ agentId: busy.id, agentName: "Busy", task: first.task })] });

    const until = Date.now() + 60_000;
    const closed = wallet.closeAdmissions(until);
    expect(closed.closedUntil).toBe(until);
    expect(closed.running).toEqual([expect.objectContaining({ agentId: busy.id, task: first.task })]);

    // A job posted now is taken by nobody, though Idle's Earns are on and it waits for work.
    const second = await post("Must wait for the next start");
    for (let tick = 0; tick < 5; tick += 1) await wallet.tick();
    await delay(1_500);
    expect(await claimed(second.task)).toBe(false);
    expect(work.ran(idle.id)).toBe(false);
    // Nobody's Earns go on meanwhile.
    await expect(setEarnWithApproval(wallet, off.id, true, 10)).rejects.toThrow(/finishing an update/u);

    // The run under way goes on, and once it is over nothing runs: the wallet may be stopped.
    work.release(busy.id);
    await eventually(async () => wallet.admissions().running.length === 0);
    // The Earns stay as the person left them, so the next wallet takes jobs at once.
    const agents = (await wallet.overview()).agents;
    expect(agents.find((agent) => agent.id === busy.id)!.earn.enabled).toBe(true);
    expect(agents.find((agent) => agent.id === idle.id)!.earn.enabled).toBe(true);
    expect(agents.find((agent) => agent.id === off.id)!.earn.enabled).toBe(false);

    // An update called off: the job waiting for a start is taken.
    expect(wallet.openAdmissions().closedUntil).toBeNull();
    await eventually(async () => await claimed(second.task), 20_000);
  }, 90_000);

  it.each(["funding check", "signature"])("stops a claim admitted before the close at its %s, so it commits no deposit, and takes it once open", async (where) => {
    const work = execution();
    let hold = false;
    let reach!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const wait = async () => { hold = false; reach(); await released; };
    world = await startWorld({
      // Hold the claim after its admission: in its fresh funding check, or on its way to the signature.
      earn: { ...work.earn, checkExecutionReady: async () => { hold = true; } },
      chain: (base) => ({
        ...base,
        getBalance: async (account) => {
          if (hold && where === "funding check") await wait();
          return base.getBalance(account);
        },
        clientFor(signer) {
          const original = base.clientFor(signer);
          return Object.create(original, {
            claimTaskWithJobSpec: { value: async (...args: Parameters<typeof original.claimTaskWithJobSpec>) => {
              if (hold && where === "signature") await wait();
              return original.claimTaskWithJobSpec(...args);
            } },
          }) as typeof original;
        },
      }),
    });
    const agent = await world.wallet.createAgent("Worker");
    await setEarnWithApproval(world.wallet, agent.id, true, 10);
    const job = await post("Admitted before the close");
    await reached;
    world.wallet.closeAdmissions(Date.now() + 60_000);
    release();
    await delay(1_500);
    expect(await claimed(job.task)).toBe(false);
    expect(work.ran(agent.id)).toBe(false);
    world.wallet.openAdmissions();
    await eventually(async () => await claimed(job.task), 20_000);
  }, 60_000);

  it("still puts a service on offer, whose hire would be a claim held at the gate, and marks no service a problem", async () => {
    world = await startWorld({ earn: execution().earn });
    const { wallet } = world;
    const agent = await wallet.createAgent("Seller");
    await setEarnWithApproval(wallet, agent.id, true, 10);
    wallet.closeAdmissions(Date.now() + 120_000);
    await setOfferWithApproval(wallet, agent.id, { name: "Line Writer", summary: "Write a friendly line.", price: { usdCents: 50 } });
    await eventually(async () => {
      await wallet.tick();
      return (await wallet.overview()).agents.find((entry) => entry.id === agent.id)!.earn.offer?.status === "live";
    }, 20_000);
    const earn = (await wallet.overview()).agents.find((entry) => entry.id === agent.id)!.earn;
    expect(earn.offer?.status).toBe("live");
    expect(earn.state).not.toBe("error");
    expect(earn.lastError).toBeNull();
    expect(wallet.admissions().closedUntil).not.toBeNull();
  }, 60_000);

  it("holds a slot for admissions while every other request slot is busy, so a renewal is never refused as busy", async () => {
    world = await startWorld({});
    const { wallet } = world;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // Overviews that do not answer until released fill every ordinary slot of the connection.
    const busy = new Proxy(wallet, {
      get(target, key) {
        if (key === "overview") return async () => { await held; return target.overview(); };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const socketPath = path.join(world.dataDir, "wallet.sock");
    const ownerToken = "admissions-test-owner-credential-32-chars";
    server = await serveWallet({ wallet: busy, socketPath, ownerToken, agentExists: (id) => wallet.hasAgent(id) });
    client = await connectWallet({ socketPath, token: ownerToken });
    const reads = Array.from({ length: 16 }, () => client!.call("overview", {}));
    await delay(200);
    await expect(client.call("overview", {})).rejects.toMatchObject({ code: "BUSY" });
    expect((await client.call("admissions.close", { untilMs: Date.now() + 60_000 })).closedUntil).not.toBeNull();
    expect((await client.call("admissions.open", {})).closedUntil).toBeNull();
    release();
    await Promise.all(reads);
  }, 60_000);

  it("opens by itself at the time it was closed until", async () => {
    const work = execution();
    world = await startWorld({ earn: work.earn });
    const agent = await world.wallet.createAgent("Worker");
    await setEarnWithApproval(world.wallet, agent.id, true, 10);
    world.wallet.closeAdmissions(Date.now() + 1_500);
    const job = await post("Taken once the time is up");
    await delay(500);
    await world.wallet.tick();
    expect(await claimed(job.task)).toBe(false);
    await eventually(async () => await claimed(job.task), 20_000);
    expect(world.wallet.admissions().closedUntil).toBeNull();
  }, 60_000);

  it("is the owner's alone, and refuses a time that is past or more than two hours ahead", async () => {
    world = await startWorld({ earn: execution().earn });
    const agent = await world.wallet.createAgent("Worker");
    expect(() => world!.wallet.closeAdmissions(Date.now() - 1)).toThrow(/within the next two hours/u);
    expect(() => world!.wallet.closeAdmissions(Date.now() + 3 * 60 * 60_000)).toThrow(/within the next two hours/u);
    expect(() => world!.wallet.closeAdmissions("soon")).toThrow(/within the next two hours/u);
    const socketPath = path.join(world.dataDir, "wallet.sock");
    const ownerToken = "admissions-test-owner-credential-32-chars";
    const { wallet } = world;
    server = await serveWallet({ wallet, socketPath, ownerToken, agentExists: (id) => wallet.hasAgent(id) });
    // An agent's own connection can neither hold every agent back nor read what runs.
    client = await connectWallet({ socketPath, token: ownerToken, actAs: agent.id });
    await expect(client.call("admissions.close", { untilMs: Date.now() + 60_000 })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(client.call("admissions.status", {})).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    client.close();
    client = await connectWallet({ socketPath, token: ownerToken });
    const status = await client.call("admissions.close", { untilMs: Date.now() + 60_000 });
    expect(status).toMatchObject({ running: [], held: [] });
    expect((await client.call("admissions.status", {})).closedUntil).toBe(status.closedUntil);
    expect((await client.call("admissions.open", {})).closedUntil).toBeNull();
  }, 60_000);
});
