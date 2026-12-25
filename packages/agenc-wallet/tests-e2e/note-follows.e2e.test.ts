// A decision about a delivery does not wait for its note. A turn-down is sent with the fingerprint of its note, and the note
// follows by itself until the store has it. A change request sends its note first, to the registry while the store's route is
// away, and with both away it goes out all the same. The program is the compiled one, the two places are stand-ins.
import { chmodSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { getSignatureFromTransaction } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import type { ReviewAction } from "../src/client/reviews.js";
import { WalletError } from "../src/errors.js";
import { sendFrozenExpiry } from "../src/market.js";
import type { MarketServices } from "../src/services.js";
import type { WalletState } from "../src/store.js";
import type { AgencWallet, WalletConfig } from "../src/wallet.js";
import { confirmPayout, eventually, REVIEW_ALLOWANCE, startWorld, type World } from "./harness.js";
import { cut, hanging, paused, sha, STORE, twoPlaces } from "./two-places.js";

let world: World | undefined;
const opened: AgencWallet[] = [];
afterEach(async () => {
  for (const wallet of [...opened.splice(0), world?.wallet]) await wallet?.close().catch(() => {});
  world = undefined;
});

const NOTE = "It does not rhyme, and the moon is not in it.";
const FOLLOWS = { reject: "The turn-down was sent, and its words follow by themselves.", change: "The change request was sent, and its words follow by themselves." };
const refused = (status: number) => () => new Response("{}", { status });
const MIN = 60_000;

/** A delivery that waits for its buyer. `sends`: what was handed to the network since. `lose`: its answers never come back. */
async function delivered(options: { reviewWindowSecs?: number; main?: boolean; registry?: boolean; unreadable?: boolean; file?: string; config?: Partial<WalletConfig> } = {}) {
  const { places, services } = twoPlaces();
  const hosted = services(options.registry === false ? { artifactRegistryUrl: null } : {});
  const net = { sends: [] as { signature: string; at: number }[], lose: false as boolean | "before", down: false, onSent: () => {} };
  /** Every look for the delivery takes this long and finds no answer, once it is set. `probeMs`: how long the one before a turn-down takes. */
  const looks = { silentMs: 0, probeMs: 0 };
  const log: string[] = [];
  world = await startWorld({
    config: { log: line => log.push(line), ...options.config },
    services: (base): MarketServices => ({ ...base, resultUploader: hosted.resultUploader, postChangeRequest: hosted.postChangeRequest!,
      fetchFile: hosted.fetchFile, probeFile: hosted.probeFile!, fileLinkPrefix: hosted.fileLinkPrefix,
      fetchResult: input => looks.silentMs ? new Promise(resolve => setTimeout(() => { input.onMiss?.("unreachable"); resolve(null); }, looks.silentMs)) : base.fetchResult(input),
      ...(options.unreadable && { probeDelivery: async () => {
        await new Promise(resolve => setTimeout(resolve, looks.probeMs));
        return { state: "unreadable" as const, reason: "nothing was published for this delivery" };
      },
        fetchResult: async ({ onMiss }) => { onMiss?.("unpublished"); return null; } }) }),
    transport: base => ({ ...base, async getLatestBlockhash() {
      if (net.down) throw new WalletError("NETWORK", "The network could not be reached. Try again in a moment.");
      return base.getLatestBlockhash();
    }, async sendAndConfirm(tx, guard) {
      net.sends.push({ signature: getSignatureFromTransaction(tx), at: Date.now() });
      if (net.lose === "before") throw new Error("fetch failed");
      const result = await base.sendAndConfirm(tx, guard);
      net.onSent();
      if (net.lose) throw new Error("fetch failed");
      return result;
    } }),
  });
  const { wallet, sandbox, clock } = world;
  clock.now = Number(await sandbox.chain.clusterTime()) * 1000;
  const agent = await wallet.createAgent("Buyer");
  await wallet.setPolicy(agent.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  await wallet.fundAgent(agent.id, { usdCents: 800 });
  const order = { request: "Write a rhyming couplet about the moon.", reward: { usdCents: 50 }, reviewWindowSecs: options.reviewWindowSecs ?? 3600,
    ...(options.file && { outputs: { requiredFiles: [options.file], allowTextOnly: false } }) };
  const { job, approval } = options.main ? await wallet.quotePost(order) : await wallet.post({ ...order, agentId: agent.id });
  const { id } = approval ? await wallet.decideApproval(approval.id, true) : job;
  await sandbox.workOnce();
  expect((await wallet.getJob(id, true)).status).toBe("delivered");
  net.sends.length = 0;
  places.asked.length = 0;
  const state = (dir = world!.dataDir): WalletState => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  /** The wallet's clock and the chain's. */
  const pass = (minutes: number) => { clock.now += minutes * MIN; sandbox.advanceClock(minutes * 60); };
  /** What the wallet says of the job, and the last decision in its record. */
  const seen = async (by = world!.wallet) => {
    const { entries, publication } = await by.reviewRecord(id);
    const { status, statusText } = await by.getJob(id, true);
    return { status, statusText, entry: entries.at(-1), publication };
  };
  const decide = async (action: ReviewAction, more: object = {}, by = world!.wallet) =>
    by.confirmReview(id, { ...await by.draftReview(id, action, NOTE), ...more }, true);
  /** The fingerprint that the chain holds. */
  const committed = async () => (await seen()).entry!.hash;
  const words = (bytes: Uint8Array | undefined) => bytes && JSON.parse(Buffer.from(bytes).toString()).body as string;
  return { wallet, sandbox, id, agent, places, services, net, looks, log, pass, state, seen, decide, committed, words };
}

const files = () => {
  const bytes = Buffer.from("The couplet, with its faults marked.");
  return { hash: sha(bytes), files: [{ name: "marked.txt", base64: bytes.toString("base64") }] };
};

/** A copy of everything the wallet keeps, as another computer or a wallet after a crash finds it. */
function copyOf(dataDir: string): string {
  const dir = mkdtempSync(join(tmpdir(), "note-follows-"));
  cpSync(dataDir, dir, { recursive: true, filter: file => !["service.lock", "service-lock.sqlite"].includes(basename(file)) });
  return dir;
}

it.each([["paused", paused], ["cut", cut], ["silent", hanging]] as const)(
  "a turn-down counts while both places are away for the whole review time and longer (%s)", async (_how, route) => {
  const { wallet, sandbox, id, places, net, pass, seen, decide, words, committed } = await delivered();
  places.route = route;
  places.ticket = route === hanging ? () => hanging() : refused(503);
  places.storeReads = false;
  const clicked = Date.now();
  const answer = await decide("reject");
  expect(net.sends).toHaveLength(1);
  expect(net.sends[0]!.at - clicked).toBeLessThan(5_000);
  expect(answer).toMatchObject({ status: "in_review", statusText: expect.stringMatching(/^You turned this down\..*comes back.*its words follow by themselves\.$/) });
  // The buyer reads its own words, and nobody asks it to try anything again.
  expect(await seen()).toMatchObject({ entry: { action: "reject", note: NOTE }, publication: { action: "reject", confirmed: true, published: [] } });
  expect(answer.statusText).not.toMatch(/again/i);
  await expect(decide("reject")).rejects.toThrow();
  expect((await wallet.listActivity()).filter(row => row.text.startsWith("You turned down"))).toHaveLength(1);

  // The review time ends. The seller asks for its pay, and the program does not give it.
  pass(61);
  await sandbox.workOnce();
  await wallet.tick();
  expect((await seen()).status).toBe("in_review");
  expect(net.sends).toHaveLength(1);

  // The places come back. The words stand in the store by themselves, once.
  Object.assign(places, { route: null, ticket: null, storeReads: true });
  await eventually(async () => { pass(5); await wallet.tick(); return places.store.size > 0; }, 60_000);
  await eventually(async () => !(await seen()).statusText.includes("follow by themselves"));
  expect(words(places.store.get(await committed()))).toBe(NOTE);
  expect(places.store.size).toBe(1);
  expect((await seen()).publication).toMatchObject({ confirmed: true, hashes: [await committed()], published: [await committed()] });
  const asked = places.asked.length;
  for (let i = 0; i < 5; i += 1) { pass(10); await wallet.tick(); }
  expect(places.asked.length).toBe(asked);
  expect(net.sends).toHaveLength(1);

  // Nobody disputed it, so the price comes back.
  pass(73 * 60);
  const job = await wallet.getJob(id, true);
  if (job.status === "in_review") await sendFrozenExpiry(sandbox.chain, sandbox.market.moderator.signer, job.task as never, job.provider as never);
  await wallet.tick();
  expect((await wallet.getJob(id, true)).status).toBe("refunded");
}, 120_000);

it("while only the store is away the other side reads a turn-down's words and file from the registry, and the store gets them later", async () => {
  const { wallet, places, services, net, pass, seen, decide, committed, words, state, id } = await delivered();
  const { hash: file, files: given } = files();
  places.route = paused;
  expect((await decide("reject", { files: given })).statusText).not.toContain("follow");
  const hash = await committed();
  // The seller's wallet, of any version since the registry is read, looks there after the store.
  expect(words((await services().fetchFile(hash)) ?? undefined)).toBe(NOTE);
  expect([places.store.size, places.registry.size]).toEqual([0, 2]);
  expect(state().reviewIntents![id]).toMatchObject({ noteHash: hash, elsewhere: [file, hash], published: [file, hash] });
  expect((await seen()).entry).toMatchObject({ note: NOTE, attachments: [{ hash: file }] });

  // Still away: only the store is asked, a few minutes apart, and the registry gets nothing twice.
  const puts = () => places.asked.filter(line => line === "PUT registry").length;
  places.asked.length = 0;
  for (let i = 0; i < 6; i += 1) { pass(1); await wallet.tick(); await new Promise(resolve => setTimeout(resolve, 30)); }
  expect(places.asked.filter(line => line === "POST site").length).toBeLessThanOrEqual(3);
  expect(puts()).toBe(0);
  places.route = null;
  await eventually(async () => { pass(5); await wallet.tick(); return places.store.has(hash); });
  await eventually(async () => state().reviewIntents![id]!.noteHash === undefined);
  expect(places.store.has(file)).toBe(true);
  expect(state().reviewIntents![id]!.elsewhere).toBeUndefined();
  expect(net.sends).toHaveLength(1);
}, 60_000);

it.each([false, true])("a wallet that is closed between the turn-down and its note publishes it when it is opened again (main balance pays: %s)", async main => {
  const { places, net, decide, state, id, words, committed, wallet } = await delivered({ main });
  places.route = hanging;
  places.ticket = () => hanging();
  const answer = await decide("reject", files());
  expect(answer.status).toBe("in_review");
  const closing = Date.now();
  await wallet.close();
  // A silent store does not hold up the end of the program either.
  expect(Date.now() - closing).toBeLessThan(5_000);
  const hash = state().reviewIntents![id]!.noteHash!;
  expect(state().reviewIntents![id]).toMatchObject({ confirmed: true });
  expect(places.store.size + places.registry.size).toBe(0);
  Object.assign(places, { route: null, ticket: null });
  world!.wallet = await world!.reopen();
  await world!.wallet.tick();
  await eventually(async () => state().reviewIntents![id]!.noteHash === undefined);
  expect(await committed()).toBe(hash);
  expect(words(places.store.get(hash))).toBe(NOTE);
  expect(places.store.size).toBe(2);
  expect(net.sends).toHaveLength(1);
  // Nothing of it stays behind in the folder.
  const kept = join(world!.dataDir, "job-exchange");
  expect(readdirSync(kept).flatMap(name => readdirSync(join(kept, name)))).toEqual([]);
}, 60_000);

it("a turn-down whose answer was lost is looked up before anything else, sent once, and its note published once", async () => {
  const { places, net, decide, wallet, seen, state, id, words, committed, pass } = await delivered();
  net.lose = true;
  const said = await decide("reject").then(() => "", error => error.message as string);
  expect(said).toBe("The turn-down was handed to the network. Market looks up by itself whether it arrived, and tells you if it did not. Its transaction is in the job record.");
  // Nothing is public of a turn-down that may not count.
  expect(places.asked).toEqual([]);
  expect(state().reviewIntents![id]).toMatchObject({ confirmed: false, receipt: { signature: net.sends[0]!.signature } });
  await wallet.close();
  net.lose = false;
  world!.wallet = await world!.reopen();
  pass(1);
  await world!.wallet.tick();
  await eventually(async () => places.store.size === 1);
  expect(words(places.store.get(await committed()))).toBe(NOTE);
  expect(await seen()).toMatchObject({ status: "in_review", publication: { confirmed: true, signature: net.sends[0]!.signature } });
  await expect(decide("reject")).rejects.toThrow();
  expect(net.sends).toHaveLength(1);
}, 60_000);

it("a wallet that stopped the moment its turn-down was out finds it on the chain and publishes its note", async () => {
  const { places, net, decide, words, wallet } = await delivered();
  let dir = "";
  net.onSent = () => { dir ||= copyOf(world!.dataDir); };
  places.route = paused;
  places.ticket = refused(503);
  await decide("reject");
  await wallet.close();
  Object.assign(places, { route: null, ticket: null });
  const after = await world!.reopen({ dataDir: dir });
  opened.push(after);
  await after.tick();
  const [note] = await eventually(async () => places.store.size === 1 && [...places.store.values()]);
  expect(words(note)).toBe(NOTE);
  expect(net.sends).toHaveLength(1);
}, 60_000);

it("a turn-down that is not sent publishes nothing, and goes out once with the same words and file when it is sent again", async () => {
  const { places, net, decide, seen, committed, words, wallet, state, id } = await delivered();
  const { files: given, hash: file } = files();
  net.down = true;
  const said = await decide("reject", { files: given }).then(() => "", error => error.message as string);
  expect(said).toBe("The rejection was not sent.");
  expect([places.asked, net.sends]).toEqual([[], []]);
  const { status, publication } = await seen();
  expect(status).toBe("delivered");
  expect(publication).toMatchObject({ action: "reject", notSent: true, hashes: [], published: [], review: { note: NOTE, attachments: [{ hash: file }] } });
  const hash = state().reviewIntents![id]!.noteHash;
  net.down = false;
  // As the window offers it again: the words and the file as they were kept, without picking the file anew.
  const { quote } = await wallet.reviewRecord(id);
  expect((await wallet.confirmReview(id, { action: "reject", quoteId: quote!.id, ...publication!.review! }, true)).status).toBe("in_review");
  expect(net.sends).toHaveLength(1);
  expect(await committed()).toBe(hash);
  expect(words(places.store.get(hash!))).toBe(NOTE);
  expect(places.store.has(file)).toBe(true);
}, 60_000);

it("with less than ten minutes left and nothing that answers, a turn-down is on the chain within seconds", async () => {
  const { places, net, pass, decide, seen, sandbox, wallet } = await delivered();
  const reads = { hung: 0 };
  Object.assign(places, { route: hanging, ticket: () => hanging(), read: () => { reads.hung += 1; return new Promise<Uint8Array>(() => {}); } });
  pass(54);
  const clicked = Date.now();
  await decide("reject");
  expect(net.sends).toHaveLength(1);
  expect(net.sends[0]!.at - clicked).toBeLessThan(5_000);
  expect(Date.now() - clicked).toBeLessThan(12_000);
  pass(10);
  await sandbox.workOnce();
  await wallet.tick();
  expect((await seen()).status).toBe("in_review");
}, 60_000);

it("a turn-down does not wait behind the wallet's own looks for a delivery at a store that says nothing", async () => {
  const { places, net, pass, decide, wallet, looks, state, id } = await delivered();
  // Nobody has read the delivery yet, and near the end of the review time every pass looks for it.
  await wallet.close();
  const saved = state();
  saved.jobs[id]!.result = null;
  writeFileSync(join(world!.dataDir, "state.json"), JSON.stringify(saved));
  Object.assign(places, { route: hanging, ticket: () => hanging() });
  looks.silentMs = 4_000;
  const again = world!.wallet = await world!.reopen();
  pass(58);
  // A pass looks, and the person opens the job twice.
  const waiting = [again.tick(), again.getJob(id, true), again.getJob(id, true)];
  await new Promise(resolve => setTimeout(resolve, 500));
  const clicked = Date.now();
  expect((await decide("reject")).status).toBe("in_review");
  expect(net.sends).toHaveLength(1);
  expect(net.sends[0]!.at - clicked).toBeLessThan(3_000);
  // The answer comes with the short wait for the note, and with no look behind it.
  expect(Date.now() - clicked).toBeLessThan(9_000);
  await Promise.all(waiting);
}, 60_000);

it.each([413, 422])("a note that the store refuses for good (%s) ends with one sentence and is not asked for again", async status => {
  const { places, net, pass, decide, seen, wallet, state, id } = await delivered({ registry: false });
  places.route = refused(status);
  const answer = await decide("reject");
  expect(net.sends).toHaveLength(1);
  expect(answer.statusText).toMatch(/The turn-down counts, but its words could not be published on agenc\.ag\.$/);
  expect((await wallet.listActivity()).filter(row => row.text.includes("could not be published"))).toEqual([
    expect.objectContaining({ jobId: id, text: expect.stringMatching(/^Your turn-down of .* counts, but its words could not be published on agenc\.ag\.$/) })]);
  const asked = places.asked.length;
  for (let i = 0; i < 6; i += 1) { pass(20); await wallet.tick(); }
  expect(places.asked.length).toBe(asked);
  expect((await wallet.listActivity()).filter(row => row.text.includes("could not be published"))).toHaveLength(1);
  // The person still reads what they wrote.
  expect((await seen()).entry).toMatchObject({ action: "reject", note: NOTE });
  expect(state().reviewIntents![id]).toMatchObject({ noteEnded: true });
}, 60_000);

it("a refusal that can pass, such as a wrong clock, is tried for a day before it counts as the last word", async () => {
  const { places, pass, decide, seen, wallet } = await delivered({ registry: false });
  places.route = refused(400);
  await decide("reject");
  const start = places.asked.filter(line => line === "POST site").length;
  for (let hours = 0; hours < 23; hours += 1) { pass(61); await wallet.tick(); await new Promise(resolve => setTimeout(resolve, 20)); }
  expect(places.asked.filter(line => line === "POST site").length - start).toBeGreaterThan(20);
  expect((await seen()).statusText).toContain(FOLLOWS.reject);
  for (let hours = 0; hours < 3; hours += 1) { pass(61); await wallet.tick(); await new Promise(resolve => setTimeout(resolve, 20)); }
  expect((await seen()).statusText).toContain("could not be published on agenc.ag.");
  const asked = places.asked.length;
  places.route = null;
  for (let hours = 0; hours < 3; hours += 1) { pass(61); await wallet.tick(); }
  expect(places.asked.length).toBe(asked);
}, 60_000);

it.each(["is gone", "is damaged", "is not the one that was signed"])("a note that %s ends with the same sentence, and nothing else is published in its place", async how => {
  const { places, decide, wallet, seen, state, id } = await delivered({ registry: false });
  places.route = paused;
  await decide("reject");
  await wallet.close();
  const kept = join(world!.dataDir, "job-exchange"), [payer] = readdirSync(kept), [note] = readdirSync(join(kept, payer!));
  if (how === "is gone") rmSync(kept, { recursive: true });
  else if (how === "is damaged") writeFileSync(join(kept, payer!, note!), "no note");
  else {
    const saved = state();
    saved.reviewIntents![id]!.noteHash = sha("another note");
    writeFileSync(join(world!.dataDir, "state.json"), JSON.stringify(saved));
  }
  places.route = null;
  places.asked.length = 0;
  world!.wallet = await world!.reopen();
  world!.clock.now += 10 * MIN;
  await world!.wallet.tick();
  await eventually(async () => (await seen()).statusText.includes("could not be published on agenc.ag."));
  expect(places.asked.filter(line => line === "POST site")).toEqual([]);
  expect(places.store.size).toBe(0);
}, 60_000);

it("a change request goes out when its words stand in the registry, and the store gets them later", async () => {
  const { places, services, net, decide, committed, words, wallet, pass, state, id } = await delivered();
  const { hash: file, files: given } = files();
  places.route = paused;
  let there = 0;
  net.onSent = () => { there = places.registry.size; };
  const answer = await decide("change", { files: given });
  expect(answer).toMatchObject({ status: "changes_requested", statusText: "Changes were asked for. They are being made." });
  // Both were there before the request was.
  expect(there).toBe(2);
  expect(net.sends).toHaveLength(1);
  const hash = await committed();
  expect(words((await services().fetchFile(hash)) ?? undefined)).toBe(NOTE);
  places.route = null;
  await eventually(async () => { pass(5); await wallet.tick(); return places.store.has(hash) && places.store.has(file); });
  await eventually(async () => state().reviewIntents![id]!.noteHash === undefined);
}, 60_000);

it.each([["paused", paused], ["silent", hanging]] as const)("with both places away a change request still goes out, and its words follow (%s)", async (_how, route) => {
  const { places, net, decide, committed, words, wallet, pass, seen } = await delivered();
  places.route = route;
  places.ticket = route === hanging ? () => hanging() : refused(503);
  if (route === hanging) pass(57);
  const clicked = Date.now();
  const answer = await decide("change");
  expect(answer).toMatchObject({ status: "changes_requested", statusText: FOLLOWS.change });
  expect(net.sends).toHaveLength(1);
  // Three minutes were left. Two of them are for the send, and the note gets a quarter of the rest.
  expect(net.sends[0]!.at - clicked).toBeLessThan(route === hanging ? 19_000 : 5_000);
  expect((await seen()).entry).toMatchObject({ action: "change", note: NOTE });
  Object.assign(places, { route: null, ticket: null });
  await eventually(async () => { pass(5); await wallet.tick(); return places.store.size === 1; });
  expect(words(places.store.get(await committed()))).toBe(NOTE);
  await eventually(async () => (await seen()).statusText === "Changes were asked for. They are being made.");
  expect(net.sends).toHaveLength(1);
}, 90_000);

it.each([400, 413, 429])("a change request whose words the store refuses is not sent, and one that it is only too busy for is (%s)", async status => {
  const { places, net, decide, seen } = await delivered({ registry: false });
  places.route = refused(status);
  const said = await decide("change").then(() => "sent", error => error.message as string);
  if (status === 429) {
    expect(said).toBe("sent");
    expect((await seen()).status).toBe("changes_requested");
    return;
  }
  expect(said).toContain("The change request was not sent.");
  expect(net.sends).toEqual([]);
  expect((await seen()).status).toBe("delivered");
  expect((await seen()).publication).toMatchObject({ action: "change", notSent: true, review: { note: NOTE } });
  places.route = null;
  expect((await decide("change")).status).toBe("changes_requested");
  expect(net.sends).toHaveLength(1);
}, 60_000);

it("a decision of the wallet's own goes out and its note follows: a file is missing", async () => {
  const { places, net, committed, words, wallet, pass, seen } = await delivered({ file: "postcard.png" });
  places.route = paused;
  places.ticket = refused(503);
  await eventually(async () => { await wallet.tick(); return (await seen()).status === "changes_requested"; });
  const said = "Asked for changes: postcard.png is missing.";
  expect((await seen()).statusText).toBe(`${said} ${FOLLOWS.change}`);
  expect((await wallet.listActivity()).filter(row => row.text === said)).toHaveLength(1);
  Object.assign(places, { route: null, ticket: null });
  await eventually(async () => { pass(1); await wallet.tick(); return places.store.size === 1; });
  expect(words(places.store.get(await committed()))).toContain("postcard.png");
  await eventually(async () => (await seen()).statusText === said);
  expect(net.sends).toHaveLength(1);
}, 60_000);

it("a decision of the wallet's own goes out and its note follows: a delivery that nobody can read", async () => {
  const { places, net, committed, words, wallet, pass, seen } = await delivered({ unreadable: true, reviewWindowSecs: 5 * 3600 });
  places.route = paused;
  places.ticket = refused(503);
  await wallet.tick();
  for (const minutes of [11, 60, 60]) { pass(minutes); await wallet.tick(); }
  const now = await seen();
  expect(now).toMatchObject({ status: "in_review", statusText: expect.stringContaining(FOLLOWS.reject), entry: { action: "reject", note: expect.stringMatching(/could not be|upload|publish/i) } });
  Object.assign(places, { route: null, ticket: null });
  await eventually(async () => { pass(1); await wallet.tick(); return places.store.size === 1; });
  expect(words(places.store.get(await committed()))).toBe(now.entry!.note);
  expect(net.sends).toHaveLength(1);
}, 60_000);

it("a note on its way to a silent store holds up no payment of the same wallet, and not its end", async () => {
  const { places, wallet, sandbox, agent, decide, net } = await delivered();
  const { job } = await wallet.post({ agentId: agent.id, request: "Write a line about the sea.", reward: { usdCents: 50 }, reviewWindowSecs: 3600 });
  await sandbox.workOnce();
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  Object.assign(places, { route: hanging, ticket: () => hanging() });
  net.sends.length = 0;
  await decide("reject");
  const asked = places.asked.length;
  const clicked = Date.now();
  expect((await confirmPayout(wallet, job.id)).status).toBe("paid");
  expect(net.sends).toHaveLength(2);
  expect(net.sends[1]!.at - clicked).toBeLessThan(3_000);
  // The same upload still waits for its answer.
  expect(places.asked.filter(line => line === "POST site")).toHaveLength(1);
  expect(places.asked.length - asked).toBeLessThanOrEqual(2);
  const closing = Date.now();
  await wallet.close();
  expect(Date.now() - closing).toBeLessThan(5_000);
}, 60_000);

it.each(["silent", "gone"])("a turn-down that names a file in the store does not wait for a store that says nothing (%s)", async store => {
  const { places, net, wallet, id, seen } = await delivered();
  const hash = sha("a brief"), reference = { uri: `${STORE}/artifacts/${hash}#brief.txt`, hash };
  if (store === "silent") Object.assign(places, { storeReads: "silent", route: hanging, ticket: () => hanging(), read: () => new Promise<Uint8Array>(() => {}) });
  const draft = await wallet.draftReview(id, "reject", NOTE, [reference]);
  const clicked = Date.now();
  const said = await wallet.confirmReview(id, draft, true).then(job => job.status, error => error.message as string);
  if (store === "gone") {
    // An answer that the file is not there still stands.
    expect(said).toContain("The referenced input file could not be verified.");
    expect(net.sends).toEqual([]);
    return;
  }
  expect(said).toBe("in_review");
  expect(net.sends[0]!.at - clicked).toBeLessThan(9_000);
  expect((await seen()).entry).toMatchObject({ note: NOTE, attachments: [reference] });
}, 60_000);

it("behind the owner's lock the note follows without the passphrase", async () => {
  const { places, net, decide, wallet, words, committed, pass } = await delivered({ config: { ownerGuard: true } });
  await wallet.ownerGuard!.enroll(new Uint8Array(32).fill(7));
  Object.assign(places, { route: paused, ticket: refused(503) });
  expect((await decide("reject")).statusText).toContain(FOLLOWS.reject);
  await wallet.close();
  Object.assign(places, { route: null, ticket: null });
  world!.wallet = await world!.reopen();
  await eventually(async () => { pass(1); await world!.wallet.tick(); return places.store.size === 1; });
  expect(words(places.store.get(await committed()))).toBe(NOTE);
  expect(net.sends).toHaveLength(1);
}, 60_000);

it("a restored wallet publishes nothing before its owner said that this is the computer", async () => {
  const { places, decide, wallet, state, words, committed, pass } = await delivered();
  Object.assign(places, { route: paused, ticket: refused(503) });
  await decide("reject");
  await wallet.close();
  const saved = state(), restoredAt = world!.clock.now;
  writeFileSync(join(world!.dataDir, "state.json"), JSON.stringify({ ...saved, businessRecovery: { restoredAt, requiresConsent: true, sellers: [] } }));
  Object.assign(places, { route: null, ticket: null });
  places.asked.length = 0;
  world!.wallet = await world!.reopen();
  for (let i = 0; i < 4; i += 1) { pass(5); await world!.wallet.tick(); }
  expect(places.asked.filter(line => line === "POST site")).toEqual([]);
  await world!.wallet.confirmRestoredDevice(restoredAt);
  await eventually(async () => { pass(1); await world!.wallet.tick(); return places.store.size === 1; });
  expect(words(places.store.get(await committed()))).toBe(NOTE);
}, 60_000);

it.each(["reject", "change"] as const)("says that a %s whose answer was lost never went through, until the person decides again", async action => {
  const { places, sandbox, net, pass, decide, seen, wallet } = await delivered({ registry: false });
  if (action === "change") places.route = paused;
  net.lose = "before";
  await expect(decide(action)).rejects.toThrow(/tells you if it did not/);
  net.lose = false;
  sandbox.market.expireBlockhash();
  pass(2);
  await wallet.tick();
  const words = action === "reject" ? "turn-down" : "change request";
  await eventually(async () => (await seen()).statusText.startsWith(`Your ${words} did not go through. Decide again before the review time ends. Delivered.`));
  const told = async () => (await wallet.listActivity()).filter(row => row.text.includes("did not go through"));
  expect((await told()).map(row => row.text)).toEqual([expect.stringMatching(new RegExp(`^Your ${words} (of|for) .+ did not go through\\. Decide again before the review time ends\\.$`))]);
  // Nothing of it was published by itself.
  for (let i = 0; i < 3; i += 1) { pass(2); await wallet.tick(); }
  expect(places.store.size).toBe(0);
  expect(await told()).toHaveLength(1);
  places.route = null;
  const answer = await decide(action);
  expect(answer.status).toBe(action === "reject" ? "in_review" : "changes_requested");
  expect(answer.statusText).not.toContain("did not go through");
  expect(net.sends).toHaveLength(2);
}, 60_000);

it("what is decided on a restored wallet is published at once, also before its owner confirmed the computer", async () => {
  const { places, decide, wallet, state, words, committed } = await delivered();
  await wallet.close();
  writeFileSync(join(world!.dataDir, "state.json"), JSON.stringify({ ...state(), businessRecovery: { restoredAt: world!.clock.now, requiresConsent: true, sellers: [] } }));
  world!.wallet = await world!.reopen();
  world!.clock.now += MIN;
  expect((await decide("reject")).statusText).not.toContain("follow");
  expect(words(places.store.get(await committed()))).toBe(NOTE);
}, 60_000);

it("behind the owner's lock the note of an order that the main balance paid follows, too", async () => {
  const { places, net, decide, wallet, words, committed, pass } = await delivered({ main: true });
  // As after a restore on a computer with a bot: the order is older than the lock.
  await wallet.close();
  const locked = world!.wallet = await world!.reopen({ ownerGuard: true });
  const secret = () => new Uint8Array(32).fill(7);
  await locked.ownerGuard!.enroll(secret());
  Object.assign(places, { route: paused, ticket: refused(503) });
  expect((await locked.ownerGuard!.run(secret(), undefined, () => decide("reject"))).statusText).toContain(FOLLOWS.reject);
  Object.assign(places, { route: null, ticket: null });
  await eventually(async () => { pass(1); await locked.tick(); return places.store.size === 1; });
  expect(words(places.store.get(await committed()))).toBe(NOTE);
  expect(net.sends).toHaveLength(1);
}, 60_000);

it("a decision that fails to go out does not take back what the wallet knows of a delivery that nobody can read", async () => {
  const { net, looks, decide, wallet, pass, seen } = await delivered({ unreadable: true, reviewWindowSecs: 5 * 3600 });
  await wallet.tick();
  for (const minutes of [11, 60]) { pass(minutes); await wallet.tick(); }
  pass(60);
  // This pass would turn it down. The person decides while it looks, and that decision does not get out.
  looks.probeMs = 700;
  const passing = wallet.tick();
  await new Promise(resolve => setTimeout(resolve, 200));
  net.down = true;
  await expect(decide("change")).rejects.toThrow("The change request was not sent.");
  await passing;
  Object.assign(looks, { probeMs: 0 });
  net.down = false;
  expect((await seen()).status).toBe("delivered");
  pass(1);
  await wallet.tick();
  expect((await seen()).status).toBe("in_review");
}, 60_000);

it("a kept note that cannot be read for a moment is not given up", async () => {
  const { places, decide, wallet, state, id, words, committed, pass, seen } = await delivered({ registry: false });
  places.route = paused;
  await decide("reject");
  places.route = null;
  const kept = join(world!.dataDir, "job-exchange"), [payer] = readdirSync(kept), [note] = readdirSync(join(kept, payer!));
  chmodSync(join(kept, payer!, note!), 0o000);
  pass(2);
  await wallet.tick();
  await eventually(async () => state().reviewIntents![id]!.noteRetry!.tries === 2);
  expect((await seen()).statusText).toContain(FOLLOWS.reject);
  chmodSync(join(kept, payer!, note!), 0o600);
  await eventually(async () => { pass(5); await wallet.tick(); return places.store.size === 1; });
  expect(words(places.store.get(await committed()))).toBe(NOTE);
}, 60_000);
