// A computer was replaced or set back, and the wallet's folder came back some minutes older than the chain. A job that was
// taken in those minutes is unknown here: nobody hands it in or collects its pay, and its deposit goes to the buyer. It is
// found on the marketplace and taken over, whoever does the work.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findAgentPda, findClaimPda, findTaskSubmissionPda, getAgentRegistrationDecoder, getAgentRegistrationDiscriminatorBytes, getTaskSubmissionDecoder, resolveProgramAccountsTransport, TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { hexToBytes, loadState } from "@tetsuo-ai/agenc-worker";
import { getAddressEncoder, type Address } from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseUsdc } from "../src/client/format.js";
import type { SellerOfferInput } from "../src/client/protocol.js";
import { readTask } from "../src/market.js";
import { AgencWallet } from "../src/wallet.js";
import { CENT, confirmPayout, eventually, setEarnWithApproval, SOL, startWorld, type World } from "./harness.js";
import { USDC } from "../src/token.js";
import { CURRENCIES, type Currency, giveUsdc, openJob, openUsdc, usdcOf, workingWorld } from "./standing-world.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const executor = (byHand: boolean) => ({ argv: [process.execPath, "-e", "", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, ...(byHand && { byHand }), timeoutMs: 60_000, envAllowlist: [] });
const start = async (byHand = true) => {
  const made = await workingWorld({ earn: { executor: executor(byHand), pollIntervalMs: 100 } });
  world = made.world;
  return made;
};
/** The folder as it is now. The answer puts it back, as a new computer gets an earlier copy, or only this part of it. */
function keep(part = ""): () => Promise<AgencWallet> {
  const { dataDir } = world!, copy = path.join(mkdtempSync(path.join(tmpdir(), "older-")), "data");
  // With the rights of every file, and without the locks of the wallet that runs.
  const put = (from: string, to: string) => execFileSync("cp", ["-a", from, to]);
  put(dataDir, copy);
  for (const name of readdirSync(copy, { recursive: true, encoding: "utf8" })) if (/lock/.test(path.basename(name))) rmSync(path.join(copy, name), { recursive: true, force: true });
  return async () => {
    await world!.wallet.close();
    rmSync(path.join(dataDir, part), { recursive: true });
    put(path.join(copy, part), path.join(dataDir, part));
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

it("an entry to a contest is in hand again and is handed in by hand", async () => {
  const { wallet, id } = await start();
  const { task } = await world!.sandbox.postOpenJob({ title: "Contest", instructions: "Write one line about salt.", rewardLamports: 50n * CENT, deadlineSeconds: 7_200, settlement: "contest" });
  const back = keep();
  await take(wallet, id, task);
  const again = await back();
  await eventually(async () => await status(again, id, task) === "working");
  await handIn(again, id, task, "Salt is a mineral.");
  expect(journal(id)).toMatchObject({ openClaim: null, submissions: [{ task }] });
}, 60_000);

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

describe("a job whose work a program does", () => {
  // It works until the test lets it finish, and every run of it is counted.
  const PROGRAM = "const fs=require('node:fs'),go=process.argv[1];fs.appendFileSync(go+'.runs','x');setInterval(()=>{if(fs.existsSync(go))process.stdout.write('Salt is a mineral.',()=>process.exit())},30)";
  let buyer: AgencWallet | undefined;
  afterEach(async () => { await buyer?.close(); buyer = undefined; });
  /** The buyer is somebody else, so nothing of the buyer goes back with the folder. */
  async function sells({ service, chooses = false }: { service?: Currency; chooses?: boolean } = {}) {
    const go = path.join(mkdtempSync(path.join(tmpdir(), "program-")), "go"), text = { gone: false };
    const { wallet, sandbox } = world = await startWorld({
      earn: { executor: { argv: [process.execPath, "-e", PROGRAM, go, "{prompt}"], mode: "sandboxed", jobRoom: true, isolatedJobRoom: true, timeoutMs: 60_000, envAllowlist: [] },
        chosenRoomEnabled: () => true, pollIntervalMs: 100, retryDelayMs: 200 },
      services: base => ({ ...base, resolveAgencUri: (...args) => text.gone ? Promise.reject(new Error("fetch failed")) : base.resolveAgencUri!(...args) }) });
    const { id, address } = await wallet.createAgent("Worker"), inUsdc = service === "USDC";
    if (inUsdc) await openUsdc(world);
    if (inUsdc) await giveUsdc(world, address as Address, 5_000_000n);
    if (chooses) wallet.chooseWork(id, true);
    await setEarnWithApproval(wallet, id, true, 10);
    if (service) {
      const offer: SellerOfferInput = { name: "Tea Lines", summary: "One line about tea.", price: inUsdc ? parseUsdc("2")! : { usdCents: 50 }, enableEarns: true };
      await wallet.setOffer(id, offer, undefined, (await wallet.quoteEarn(id, offer)).quoteId);
    }
    const listing = service && await eventually(async () => { await wallet.tick(); const offer = (await wallet.overview()).agents[0]!.earn.offer; return offer?.status === "live" && offer.listing as Address; }, 30_000);
    const worker = await eventually(async () => { const { agentIdHex } = journal(id); if (agentIdHex === null) return null;
      const [found] = await findAgentPda({ agentId: hexToBytes(agentIdHex) }); return await sandbox.chain.readAccount(found) && found; });
    const post = async (title: string, settlement?: "contest") => (await sandbox.postOpenJob({ title, instructions: "Write one line about salt.", rewardLamports: 50n * CENT, deadlineSeconds: 4 * 3_600, ...(settlement && { settlement }) })).task as Address;
    const order = async () => {
      if (!listing) throw new Error("Nothing is on offer.");
      buyer = await AgencWallet.open({ dataDir: mkdtempSync(path.join(tmpdir(), "buyer-")), unlockSecret: randomBytes(32), chain: sandbox.chain, services: sandbox.services, prices: sandbox.prices, now: () => world!.clock.now });
      sandbox.fund(buyer.mainAddress, 5n * SOL);
      if (inUsdc) await giveUsdc(world!, buyer.mainAddress, 5_000_000n);
      const { approval } = await buyer.hire({ agentId: (await buyer.createAgent("Buyer")).id, listing, request: "A line about salt.", ...(inUsdc && { expectedMint: USDC, expectedPriceLamports: "2000000" }) }, true);
      return (await buyer.decideApproval(approval!.id, true)).task as Address;
    };
    return { wallet, sandbox, id, address, text, post, order, finish: () => writeFileSync(go, ""), hold: () => rmSync(go), runs: () => existsSync(go + ".runs") ? readFileSync(go + ".runs", "utf8").length : 0,
      active: async () => getAgentRegistrationDecoder().decode((await sandbox.chain.readAccount(worker))!).activeTasks,
      statusOf: async (task: Address) => (await readTask(sandbox.chain, task))?.status,
      /** How often a delivery reached the marketplace. */
      deliveries: async (task: Address) => { const data = await sandbox.chain.readAccount((await findTaskSubmissionPda({ claim: (await findClaimPda({ task, bidder: worker }))[0] }))[0]);
        return data ? getTaskSubmissionDecoder().decode(data).submissionCount : 0; },
      later: async (seconds: number) => { world!.clock.now += seconds * 1000; sandbox.advanceClock(seconds); await wait(400); await world!.wallet.tick(); } };
  }
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const found = async () => (await world!.wallet.listActivity()).filter(row => /was missing here/.test(row.text)).map(row => row.text);

  it.each([["an open job"], ["a contest"], ["an order for its own service in SOL", "SOL"], ["an order for its own service in USDC", "USDC"]] as [string, Currency?][])("is done and handed in once when it was taken after the copy: %s", async (what, service) => {
    const { id, address, post, order, finish, runs, active, statusOf, deliveries } = await sells(service && { service });
    const back = keep(), task = service ? await order() : await post("First", what === "a contest" ? "contest" : undefined);
    await eventually(async () => runs() === 1 && journal(id).openClaim?.phase === "claimed");
    // The computer is set back while the program works.
    await back();
    expect(journal(id).openClaim).toBeNull();
    await eventually(async () => journal(id).openClaim?.task === task && runs() === 2);
    expect(await active()).toBe(1);
    finish();
    await eventually(async () => await statusOf(task) === TaskStatus.PendingValidation);
    await eventually(async () => journal(id).openClaim === null);
    expect(journal(id).submissions.map(row => row.task)).toEqual([task]);
    expect(await deliveries(task)).toBe(1);
    expect(await found()).toEqual([`The job "${service ? "Tea Lines" : "First"}" was missing here. It was found on the marketplace.`]);
    // One deposit was paid, and in USDC it is back already.
    if (service === "USDC") expect(await usdcOf(world!, address)).toBe(5_000_000n);
    // Another start finds nothing new.
    await world!.wallet.close();
    world!.wallet = await world!.reopen();
    await wait(1_000);
    expect([runs(), await deliveries(task), (await found()).length]).toEqual([2, 1, 1]);
  }, 90_000);

  it("is booked when it was handed in after the copy too, and its pay is collected when the buyer never looks", async () => {
    const { id, address, post, finish, runs, statusOf, later } = await sells();
    const back = keep();
    finish();
    const task = await post("First");
    await eventually(async () => journal(id).submissions.length === 1);
    const again = await back();
    await eventually(async () => await status(again, id, task) === "delivered");
    const before = await world!.balance(address);
    await later(3_700);
    await eventually(async () => await statusOf(task) === TaskStatus.Completed);
    await eventually(async () => await status(again, id, task) === "paid");
    expect(await world!.balance(address)).toBeGreaterThan(before);
    expect(runs()).toBe(1);
  }, 90_000);

  it("is told as paid when the copy knows only that it was taken", async () => {
    const { id, sandbox, finish, runs } = await sells();
    const job = await sandbox.postOpenJob({ title: "First", instructions: "Write one line about salt.", rewardLamports: 50n * CENT });
    await eventually(async () => runs() === 1 && journal(id).openClaim?.phase === "claimed");
    const back = keep();
    finish();
    await eventually(() => job.delivered());
    await job.approve();
    const again = await back();
    await eventually(async () => await status(again, id, job.task) === "paid");
    expect(journal(id)).toMatchObject({ openClaim: null, failedJobs: [], submissions: [{ task: job.task, outcome: "accepted" }] });
    expect(runs()).toBe(1);
  }, 90_000);

  it("waits for its owner's yes again when its owner chose it", async () => {
    const { wallet, id, post, finish, runs, deliveries } = await sells({ chooses: true });
    const back = keep(), task = await post("First");
    await take(wallet, id, task);
    await eventually(async () => runs() === 1);
    const again = await back();
    finish();
    const held = await eventually(async () => { const { held } = await again.openWork(id); return held?.canSubmit && held; });
    expect(held).toMatchObject({ task, preview: "Salt is a mineral.", canRelease: true });
    expect(journal(id).openClaim).toMatchObject({ task, chosen: true, phase: "executed" });
    expect([runs(), await deliveries(task)]).toEqual([2, 0]);
    await again.decideWork((await again.quoteWork(id, task, "submit")).id, true);
    expect(await deliveries(task)).toBe(1);
  }, 90_000);

  it("comes back one after the other when there were two, also when the worker was switched off in the copy", async () => {
    const { wallet, id, address, post, finish, hold, runs, statusOf } = await sells();
    world!.sandbox.fund(address as Address, SOL);
    await wallet.setEarn(id, false);
    const back = keep();
    await setEarnWithApproval(wallet, id, true, 10);
    finish();
    const first = await post("First");
    await eventually(async () => journal(id).submissions.length === 1);
    hold();
    const second = await post("Second");
    await eventually(async () => runs() === 2 && journal(id).openClaim?.phase === "claimed");
    const again = await back();
    finish();
    await eventually(async () => journal(id).submissions.length === 2, 30_000);
    expect(journal(id).submissions.map(row => row.task)).toEqual([first, second]);
    expect(await statusOf(second)).toBe(TaskStatus.PendingValidation);
    expect((await again.overview()).agents[0]!.earn.enabled).toBe(false);
    // The first one was not done again.
    expect(runs()).toBe(3);
  }, 90_000);

  it("is given back and not done again when the record of what its model spent is still there", async () => {
    const { id, address, post, finish, runs, active } = await sells();
    const back = keep("earn"), before = await world!.balance(address), task = await post("First");
    await eventually(async () => runs() === 1);
    const again = await back();
    finish();
    await eventually(async () => journal(id).failedJobs.some(job => job.task === task && job.claimReleased));
    expect([runs(), await active()]).toEqual([1, 0]);
    expect(before - await world!.balance(address)).toBeLessThan(2_000_000n);
    expect(await status(again, id, task)).toBe("failed");
  }, 90_000);

  it("is given back within its free first hour when its text is gone, and the person hears it", async () => {
    const { id, address, text, post, runs, active, later } = await sells();
    const back = keep(), before = await world!.balance(address), task = await post("First");
    await eventually(async () => runs() === 1);
    text.gone = true;
    const again = await back();
    await eventually(async () => journal(id).openClaim?.task === task);
    expect(await found()).toEqual(["A job was missing here. It was found on the marketplace."]);
    await later(45 * 60);
    expect(await active()).toBe(1);
    await later(7 * 60);
    await eventually(async () => await active() === 0, 30_000);
    // The deposit is back. What is gone are network fees and the worker's first record.
    expect(before - await world!.balance(address)).toBeLessThan(2_000_000n);
    expect((await again.getJob(`earn_${id}_${task}`, true)).statusText).toBe("Your agent could not do this job: the job's description could not be read. It was given back and the deposit came back.");
    expect(runs()).toBe(1);
  }, 90_000);
});
