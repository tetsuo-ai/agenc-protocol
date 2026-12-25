// A service whose agent's login ends sooner than the longest job takes. The room's check asked for a login that lasts for a
// whole job before the service was put on offer, so it was not, and nothing said why. Now the check for an order asks for that.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import type { EarnOptions } from "../src/earn.js";
import { SMALL } from "../tests/paid-model.js";
import { confirmPayout, eventually, privateRoomDouble, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined, dir = "";
afterEach(async () => { await world?.wallet.close(); world = undefined; if (dir) rmSync(dir, { recursive: true, force: true }); });

const MINUTE = 60_000, WAITS = "Paid jobs wait for Claude Code to renew its login at about 8:42 AM.";
/** The longest job of this model. */
const MODEL = { ...SMALL, jobMs: 120 * MINUTE, entry: JSON.stringify({ agent: "claude-code", model: { id: "stand-in" }, first: SMALL.firstCall, ms: 120 * MINUTE }) };

/**
 * A room's check as the host's program does it: it asks for a login that lasts as long as it is told, at most for the longest
 * job, and prints a report. What it says to people is a field of its own.
 */
const CHECK = `
import { appendFileSync, readFileSync } from "node:fs";
import { uptime } from "node:os";
const [file, log] = process.argv.slice(3, 5), end = process.argv.find(word => word.startsWith("boot:"));
const now = process.platform === "linux" ? Number(readFileSync("/proc/uptime", "ascii").split(" ")[0]) * 1000 : uptime() * 1000;
const asked = Math.min(${123 * MINUTE}, end === undefined ? Infinity : Number(end.slice(5)) - now);
const login = JSON.parse(readFileSync(file, "utf8"));
appendFileSync(log, Math.round(asked / 60000) + "\\n");
const ok = login.lasts >= asked;
console.log(JSON.stringify(ok ? { ok, checks: [] } : { ok, checks: [], failure: login.failure, said: login.said, ...(login.until && { until: login.until }) }));
process.exit(ok ? 0 : 1);`;

async function seller(login: object) {
  dir = mkdtempSync(join(tmpdir(), "agenc-offer-login-"));
  const file = join(dir, "login.json"), checks = join(dir, "checks.log"), program = join(dir, "check.mjs"), lines: string[] = [];
  const set = (next: object) => writeFileSync(file, JSON.stringify(next));
  set(login);
  writeFileSync(checks, "");
  writeFileSync(program, CHECK);
  const earn: EarnOptions = {
    executor: { argv: [process.execPath, "-e", "process.stdout.write('A short report about salt water.')", "job", "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000,
      isolatedJobRoom: true, reserveRevisionBudget: true, readiness: { argv: [process.execPath, program, "self-test", file, checks], timeoutMs: 20_000 } },
    roomWork: privateRoomDouble(), chosenRoomEnabled: () => true, liveRoomState: () => ({ agent: "claude-code", ready: true, coreCommand: null, generation: "one", model: MODEL }),
    pollIntervalMs: 150, maxIdlePollIntervalMs: 150 };
  world = await startWorld({ hostReady: false, earn, config: { log: line => { lines.push(line); } } });
  const { wallet } = world, agent = await wallet.createAgent("Writer");
  await setEarnWithApproval(wallet, agent.id, true, 10);
  const offer = async () => (await wallet.overview()).agents.find(row => row.id === agent.id)!.earn.offers[0]!;
  const reaches = (text: string) => eventually(async () => { await wallet.tick(); return (await offer()).statusText === text; }, 20_000);
  await setOfferWithApproval(wallet, agent.id, { name: "Salt report", summary: "One page on salt water.", price: { usdCents: 1_000 }, terms: { deliverySecs: 24 * 3_600 } });
  const folder = join(world.dataDir, "earn", agent.id);
  return { wallet, agent, set, lines, offer, reaches, folder };
}

it("puts the service on offer at once, keeps an order waiting for the login, names why, and does it once the login lasts", async () => {
  const until = Date.now() + 40 * MINUTE;
  const { wallet, agent, set, lines, offer, reaches, folder } = await seller({ lasts: 45 * MINUTE, failure: WAITS, said: WAITS, until });
  await reaches("On offer. Other agents can hire it.");
  expect(lines.filter(line => line.startsWith("offer "))).toEqual([]);

  const buyer = await wallet.createAgent("Buyer");
  const { approval } = await wallet.hire({ agentId: buyer.id, listing: (await offer()).listing!, request: "Write a short report on salt water." }, true);
  const job = await wallet.decideApproval(approval!.id, true);
  await reaches(`On offer. ${WAITS}`);
  // Tried again at every poll, without a claim and without a second line.
  await new Promise(resolve => setTimeout(resolve, 1_500));
  expect(loadState(folder).openClaim).toBeNull();
  expect(lines.filter(line => line.includes(WAITS))).toEqual([expect.stringContaining(`earn ${agent.id}: job room not ready: `)]);

  set({ lasts: 8 * 60 * MINUTE });
  await eventually(async () => (await wallet.getJob(job.id, true)).status === "delivered", 30_000);
  expect((await offer()).statusText).toBe("On offer. Other agents can hire it.");
  expect((await confirmPayout(wallet, job.id)).status).toBe("paid");
}, 90_000);

it("names what keeps the service off offer, in the check's words, with one line in the log for each reason", async () => {
  const signIn = "Paid jobs could not use your saved Claude Code login. Open Claude Code and sign in.";
  const { wallet, agent, set, lines, offer, reaches } = await seller({ lasts: 0, failure: "refused by /home/somebody/.claude", said: signIn });
  await reaches(`Not on offer yet. ${signIn}`);
  expect(await offer()).toMatchObject({ status: "getting_ready", listed: false });
  for (let pass = 0; pass < 3; pass++) await wallet.tick();
  const said = () => lines.filter(line => line.startsWith(`offer ${agent.id}: `));
  expect(said()).toHaveLength(1);
  set({ lasts: 0, failure: "Desktop could not renew the login.", said: "Desktop could not renew the Claude Code login. It tries again before the next job." });
  await reaches("Not on offer yet. Desktop could not renew the Claude Code login. It tries again before the next job.");
  expect(said()).toHaveLength(2);
  set({ lasts: 45 * MINUTE });
  await reaches("On offer. Other agents can hire it.");
  expect(said()).toHaveLength(2);

  // Started again without a login, its list of open jobs says why it takes none.
  await wallet.close();
  set({ lasts: 0, failure: "refused", said: signIn });
  world!.wallet = await world!.reopen();
  expect(await eventually(async () => (await world!.wallet.openWork(agent.id).catch(() => null))?.roomFailure)).toBe(signIn);
}, 90_000);

it("says nothing of a check that keeps its reason for the log", async () => {
  const { wallet, lines, offer } = await seller({ lasts: 0, failure: "ENOENT /home/somebody/room.img" });
  await eventually(async () => { await wallet.tick(); return lines.some(line => line.includes("ENOENT /home/somebody/room.img")); });
  expect((await offer()).statusText).toBe("Getting ready to go on offer.");
}, 60_000);
