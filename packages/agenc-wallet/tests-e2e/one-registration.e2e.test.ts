// A worker registers once in its life. Its folder can come back older than that, and a server that is behind can show no
// registration for minutes. What the wallet knows of itself weighs more than such an answer: nothing is paid for until the
// marketplace shows the registration again.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getAddressEncoder, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_HISTORY_NOT_AVAILABLE, SolanaError, type Address } from "@solana/kit";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { findAgentPda, getAgentRegistrationDiscriminatorBytes, resolveProgramAccountsTransport } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import { CENT, eventually, setEarnWithApproval, SOL, startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const kind = Uint8Array.from(getAgentRegistrationDiscriminatorBytes());

/**
 * `net.behind`: the server shows no registration, neither in a search nor by its address. `net.history`: what it answers for the
 * transactions of an address: all of them, none, a fault, or that it never has them.
 */
async function start(byHand: boolean) {
  const net: { behind: boolean; history: "all" | "none" | "fault" | "never"; sends: number } = { behind: false, history: "all", sends: 0 };
  const hidden = (data: Uint8Array | null | undefined) => net.behind && !!data && kind.every((byte, i) => data[i] === byte);
  world = await startWorld({
    earn: { executor: { argv: [process.execPath, "-e", "process.stdout.write('Salt is a mineral.')", "{prompt}"], mode: "sandboxed", jobRoom: true, isolatedJobRoom: true, ...(byHand && { byHand }), timeoutMs: 20_000, envAllowlist: [] },
      chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 },
    transport: base => ({ ...base, sendAndConfirm(tx, check) { net.sends++; return base.sendAndConfirm(tx, check); } }),
    chain: base => {
      const scan = resolveProgramAccountsTransport(base.gpa);
      return { ...base,
        gpa: { getProgramAccounts: async (query: Parameters<typeof scan.getProgramAccounts>[0]) => (await scan.getProgramAccounts(query)).filter(row => !hidden(row.data)) } as unknown as Chain["gpa"],
        readAccount: async account => { const data = await base.readAccount(account); return hidden(data) ? null : data; },
        readRawAccount: async account => { const found = await base.readRawAccount(account); return hidden(found?.data) ? null : found; },
        readRawAccounts: async accounts => (await base.readRawAccounts(accounts)).map(found => hidden(found?.data) ? null : found),
        readAccountInfo: async account => { const found = await base.readAccountInfo(account); return hidden(found?.data) ? null : found; },
        recentSignatures: async (...args) => {
          if (net.history === "fault") throw new Error("fetch failed");
          if (net.history === "never") throw new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_HISTORY_NOT_AVAILABLE);
          return net.history === "none" ? [] : base.recentSignatures!(...args);
        },
      };
    } });
  const { wallet, sandbox } = world, { id, address } = await wallet.createAgent("Worker");
  if (byHand) wallet.chooseWork(id, true);
  sandbox.fund(address as Address, SOL);
  const journal = () => loadState(path.join(world!.dataDir, "earn", id));
  /** What is on the chain, whatever the server says. */
  const registrations = async () => (await resolveProgramAccountsTransport(sandbox.chain.gpa).getProgramAccounts({ filters: [
    { memcmp: { offset: 0, bytes: kind } }, { memcmp: { offset: 40, bytes: Uint8Array.from(getAddressEncoder().encode(address as Address)) } }] })).map(row => row.address);
  /** The folder as it is now. The answer puts it back. */
  const keep = () => {
    const { dataDir } = world!, copy = path.join(mkdtempSync(path.join(tmpdir(), "older-")), "data"), put = (from: string, to: string) => execFileSync("cp", ["-a", from, to]);
    put(dataDir, copy);
    for (const name of readdirSync(copy, { recursive: true, encoding: "utf8" })) if (/lock/.test(path.basename(name))) rmSync(path.join(copy, name), { recursive: true, force: true });
    return async () => { await world!.wallet.close(); rmSync(dataDir, { recursive: true }); put(copy, dataDir); return world!.wallet = await world!.reopen(); };
  };
  const again = async () => { await world!.wallet.close(); return world!.wallet = await world!.reopen(); };
  /** The worker's journal is gone. The wallet's own records stay. */
  const lose = async () => { await world!.wallet.close(); rmSync(path.join(world!.dataDir, "earn"), { recursive: true }); };
  /** Its registration, once the worker knows it and the chain has it. */
  const registered = () => eventually(async () => {
    const { agentIdHex } = journal(), mine = agentIdHex !== null && (await findAgentPda({ agentId: hexToBytes(agentIdHex) }))[0];
    return mine && (await registrations()).includes(mine) && mine;
  });
  return { wallet, sandbox, net, id, address, journal, registrations, keep, registered, again, lose };
}

it("a bot by hand is not quoted a second registration while the server shows none", async () => {
  const { wallet, net, id, address, journal, registrations, keep, registered } = await start(true);
  await wallet.setPolicy(id, { askAboveCents: 100, refill: { enabled: true, topUpToCents: 20_000, perDayCents: 20_000 } });
  await eventually(async () => { await wallet.tick(); return (await wallet.overview()).agents[0]!.balance.usdCents! >= 20_000; });
  const back = keep();
  await setEarnWithApproval(wallet, id, true, 10);
  const first = await registered();
  const again = await back(), before = await world!.balance(address), sends = net.sends;
  net.behind = true;
  for (let minute = 0; minute < 6; minute++) {
    await expect(again.quoteManualWork(id)).rejects.toMatchObject({ code: "NETWORK", message: "The marketplace could not be read. Try again in a moment." });
    world!.clock.now += 60_000;
    world!.sandbox.advanceClock(60);
  }
  expect(journal().agentIdHex).toBeNull();
  // An own history that cannot be read, or that lacks what the wallet saw land in it, says nothing.
  for (const history of ["fault", "none"] as const) {
    net.history = history;
    await expect(again.quoteManualWork(id), history).rejects.toMatchObject({ code: "NETWORK" });
  }
  net.history = "all";
  net.behind = false;
  const quote = await again.quoteManualWork(id);
  expect(quote.registration.lamports).toBe("0");
  await again.startManualWork(id, quote.quoteId);
  expect(await registered()).toBe(first);
  expect(await registrations()).toEqual([first]);
  expect(await world!.balance(address)).toBeGreaterThanOrEqual(before);
  expect(net.sends).toBe(sends);
}, 60_000);

it.each([["by hand", true], ["with a program", false]] as const)("a worker %s that lost its number pays for no second registration, and goes on with its own", async (_how, byHand) => {
  const { wallet, sandbox, net, id, registrations, registered, lose, again } = await start(byHand);
  await setEarnWithApproval(wallet, id, true, 10);
  const first = await registered();
  // As when the computer was set back to the moment between the switch and the registration.
  await lose();
  net.behind = true;
  const sends = net.sends;
  await again();
  await wait(1_500);
  expect(net.sends).toBe(sends);
  expect(await registrations()).toEqual([first]);
  net.behind = false;
  await again();
  expect(await registered()).toBe(first);
  // It takes a job with it.
  const { task } = await sandbox.postOpenJob({ title: "First", instructions: "Write one line about salt.", rewardLamports: 50n * CENT });
  if (byHand) await eventually(async () => (await world!.wallet.openWork(id, 0, task).catch(() => null))?.jobs.length);
  else await eventually(async () => sandbox.deliveries.size === 1);
  expect(await registrations()).toEqual([first]);
}, 60_000);

it("a worker that knows its number does not register again while the server shows its account as empty", async () => {
  const { wallet, net, id, registrations, registered, again } = await start(true);
  await setEarnWithApproval(wallet, id, true, 10);
  const first = await registered();
  net.behind = true;
  const sends = net.sends;
  await again();
  await wait(1_500);
  expect(net.sends).toBe(sends);
  net.behind = false;
  await again();
  await eventually(async () => await world!.wallet.openWork(id).then(() => true, () => false));
  expect(await registrations()).toEqual([first]);
  expect(net.sends).toBe(sends);
}, 60_000);

it("a contest that a bot by hand posts uses the registration it has", async () => {
  const { wallet, net, id, registrations, registered, lose } = await start(true);
  await setEarnWithApproval(wallet, id, true, 10);
  const first = await registered();
  await wallet.setEarn(id, false);
  await lose();
  const again = world!.wallet = await world!.reopen();
  await again.setBudget(id, 1);
  const post = (key: string) => again.post({ agentId: id, request: "Enter a poem about rain.", acceptance: ["Use three lines."], reward: { usdCents: 200 }, contestEntries: 3, reviewWindowSecs: 60, idempotencyKey: key });
  net.behind = true;
  await expect(post("behind")).rejects.toMatchObject({ code: "NETWORK" });
  net.behind = false;
  expect((await post("later")).approval!.contestCosts).toMatchObject({ registrationRent: { lamports: "0" }, registrationStake: { lamports: "0" } });
  expect(await registrations()).toEqual([first]);
}, 60_000);

it("a worker registers on a node that never shows what an address did", async () => {
  const { wallet, net, id, registrations, registered } = await start(false);
  net.history = "never";
  await setEarnWithApproval(wallet, id, true, 10);
  await registered();
  expect(await registrations()).toHaveLength(1);
}, 60_000);

it("a worker that never registered does so once, whatever its wallet did before", async () => {
  const { wallet, sandbox, net, id, address, registrations, registered } = await start(true);
  // It bought something first.
  await wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: false, topUpToCents: 0, perDayCents: 500 } });
  await wallet.hire({ agentId: id, listing: world!.listing, request: "A haiku about salt." });
  await eventually(async () => (await sandbox.chain.recentSignatures!(address as Address, 10)).length > 1);
  net.sends = 0;
  await setEarnWithApproval(wallet, id, true, 10);
  await registered();
  expect(await registrations()).toHaveLength(1);
}, 60_000);
