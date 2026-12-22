// A computer was replaced, and the wallet's folder came back some minutes older than the chain. A job that was taken in
// those minutes is unknown here: nobody hands it in, and its deposit goes to the buyer. By hand it is taken over again.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findAgentPda, findClaimPda, getAgentRegistrationDiscriminatorBytes, resolveProgramAccountsTransport } from "@tetsuo-ai/marketplace-sdk";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { getAddressEncoder, type Address } from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgencWallet } from "../src/wallet.js";
import { confirmPayout, eventually, startWorld, type World } from "./harness.js";
import { CURRENCIES, giveUsdc, openJob, openUsdc, usdcOf, workingWorld } from "./standing-world.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const executor = (byHand: boolean) => ({ argv: [process.execPath, "-e", "", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, ...(byHand && { byHand }), timeoutMs: 60_000, envAllowlist: [] });
const start = async (byHand = true) => {
  const made = await workingWorld({ earn: { executor: executor(byHand), pollIntervalMs: 100 } });
  world = made.world;
  return made;
};
/** The folder as it is now. The answer puts it back, as a new computer gets an earlier copy. */
function keep(): () => Promise<AgencWallet> {
  const { dataDir } = world!, copy = path.join(mkdtempSync(path.join(tmpdir(), "older-")), "data");
  // With the rights of every file, and without the locks of the wallet that runs.
  const put = (from: string, to: string) => execFileSync("cp", ["-a", from, to]);
  put(dataDir, copy);
  for (const name of readdirSync(copy, { recursive: true, encoding: "utf8" })) if (/lock/.test(path.basename(name))) rmSync(path.join(copy, name), { recursive: true, force: true });
  return async () => {
    await world!.wallet.close();
    rmSync(dataDir, { recursive: true });
    put(copy, dataDir);
    return world!.wallet = await world!.reopen();
  };
}
const take = async (wallet: AgencWallet, id: string, task: string) => {
  const quote = await eventually(() => wallet.quoteWork(id, task, "claim", undefined, true).catch(() => null));
  await wallet.decideWork(quote.id, true);
};
const handIn = async (wallet: AgencWallet, id: string, task: string, text: string) => {
  const { hash } = await wallet.writeWork(id, task, text, true);
  const quote = await eventually(() => wallet.quoteWork(id, task, "submit", hash, true).catch(() => null));
  await wallet.decideWork(quote.id, true);
};
const status = async (wallet: AgencWallet, id: string, task: string) => (await wallet.getJob(`earn_${id}_${task}`, true).catch(() => null))?.status;
const journal = (id: string) => loadState(path.join(world!.dataDir, "earn", id));

describe.each(CURRENCIES)("a job in %s that was taken after the copy was made", currency => {
  it("is in hand again, with its text, and is handed in for its deposit", async () => {
    const { wallet, id, address } = await start();
    const { task } = await openJob(world!, wallet, id, currency, { request: "Write one line about salt." });
    const back = keep(), before = await usdcOf(world!, address);
    await take(wallet, id, task);
    const again = await back();
    const job = await eventually(async () => { const seen = await again.getJob(`earn_${id}_${task}`, true).catch(() => null); return seen?.status === "working" && seen; });
    expect(job).toMatchObject({ round: 0, request: "Write one line about salt." });
    expect(journal(id).openClaim).toMatchObject({ task, phase: "claimed", chosen: true });
    await handIn(again, id, task, "Salt is a mineral.");
    expect(await status(again, id, task)).toBe("delivered");
    expect(await usdcOf(world!, address)).toBe(before);
    expect(journal(id)).toMatchObject({ openClaim: null, submissions: [{ task }] });
  }, 60_000);

  it("is told as paid when it was in hand in the copy, and was handed in and paid after that", async () => {
    const { wallet, id } = await start();
    const { task, jobId } = await openJob(world!, wallet, id, currency);
    await take(wallet, id, task);
    const back = keep();
    await handIn(wallet, id, task, "Salt is a mineral.");
    expect((await confirmPayout(wallet, jobId)).status).toBe("paid");
    // Nothing of the claim is left on the chain.
    const [claim] = await findClaimPda({ task: task as Address, bidder: (await findAgentPda({ agentId: hexToBytes(journal(id).agentIdHex!) }))[0] });
    await eventually(async () => await world!.sandbox.chain.readAccount(claim) === null);
    const again = await back();
    await eventually(async () => await status(again, id, task) === "paid");
    expect(journal(id)).toMatchObject({ openClaim: null, submissions: [{ task, outcome: "accepted" }] });
    expect(journal(id).failedJobs).toEqual([]);
  }, 60_000);

  it("is booked as delivered when it was handed in too, and the one after it is in hand", async () => {
    const { wallet, id } = await start();
    const first = await openJob(world!, wallet, id, currency), second = await openJob(world!, wallet, id, currency);
    const back = keep();
    await take(wallet, id, first.task);
    await handIn(wallet, id, first.task, "Salt is a mineral.");
    await take(wallet, id, second.task);
    const again = await back();
    await eventually(async () => await status(again, id, second.task) === "working");
    expect(await status(again, id, first.task)).toBe("delivered");
    expect(journal(id)).toMatchObject({ openClaim: { task: second.task }, submissions: [{ task: first.task }] });
    // Nothing of the first job is sent a second time.
    await handIn(again, id, second.task, "Salt dissolves.");
    expect(journal(id).submissions.map(row => row.task)).toEqual([first.task, second.task]);
  }, 90_000);
});

it.each(CURRENCIES)("keeps the registration of its wallet, and the job in hand, when the copy was made before both, in %s", async currency => {
  world = await startWorld({ earn: { executor: executor(true), chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100 } });
  await openUsdc(world);
  const { wallet } = world, { id, address } = await wallet.createAgent("Worker");
  wallet.chooseWork(id, true);
  await wallet.fundAgent(id, { usdCents: 4000 });
  await giveUsdc(world, address as Address, 20_000_000n);
  // As most people do it: the copy first, then the registration and the first job.
  const back = keep();
  const first = await wallet.quoteManualWork(id);
  expect(BigInt(first.registration.lamports)).toBeGreaterThan(10_000_000n);
  await wallet.startManualWork(id, first.quoteId);
  const { task } = await openJob(world, wallet, id, currency);
  await take(wallet, id, task);
  const again = await back(), scan = resolveProgramAccountsTransport(world.sandbox.chain.gpa);
  const registrations = async () => (await scan.getProgramAccounts({ filters: [
    { memcmp: { offset: 0, bytes: Uint8Array.from(getAgentRegistrationDiscriminatorBytes()) } }, { memcmp: { offset: 40, bytes: Uint8Array.from(getAddressEncoder().encode(address as Address)) } }] })).length;
  expect(await registrations()).toBe(1);
  // Without an answer of the marketplace nothing is quoted: it could name the price of a second one.
  const refused = vi.spyOn(scan, "getProgramAccounts").mockRejectedValue(new Error("fetch failed"));
  await expect(again.quoteManualWork(id)).rejects.toMatchObject({ code: "NETWORK", message: "The marketplace could not be read. Try again in a moment." });
  refused.mockRestore();
  expect(journal(id).agentIdHex).toBeNull();
  const second = await again.quoteManualWork(id);
  expect(second.registration.lamports).toBe("0");
  await again.startManualWork(id, second.quoteId);
  await eventually(async () => await status(again, id, task) === "working");
  expect(await registrations()).toBe(1);
  await handIn(again, id, task, "Salt is a mineral.");
  expect(await status(again, id, task)).toBe("delivered");
}, 90_000);

it("changes nothing for a wallet whose work a program does", async () => {
  const { wallet, id } = await start(false);
  const { task } = await openJob(world!, wallet, id, "SOL");
  const back = keep();
  await take(wallet, id, task);
  const again = await back();
  await new Promise(resolve => setTimeout(resolve, 2_000));
  expect(await status(again, id, task)).toBeUndefined();
  expect(journal(id).openClaim).toBeNull();
}, 60_000);
