// What the worker of the other side does with a change request while the store's upload route is away. Its words stand in the
// registry, and it starts at once. With both places away it waits for them, and that costs it neither a try nor its round.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadState } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import type { MarketServices } from "../src/services.js";
import type { WalletState } from "../src/store.js";
import { confirmPayout, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";
import { paused, twoPlaces } from "./two-places.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = undefined; });

const FIRST = "Please add the tide times.", SECOND = "The tide times are wrong.";
/** Says which round it is, and the buyer's words when it was given them. */
const PROGRAM = `const p = process.argv[1]; process.stdout.write(!p.includes("CHANGE REQUEST") ? "Round 1" : "Round 2: " + p.includes(${JSON.stringify(FIRST)}))`;

/** A buyer and a seller. The seller's program delivered once. */
async function delivered() {
  const { places, services } = twoPlaces();
  const hosted = services();
  world = await startWorld({
    // The practice market has a message host beside the store. On the internet there is none.
    services: ({ taskThreadTransport: _host, ...base }): MarketServices => ({ ...base, resultUploader: hosted.resultUploader, fetchResult: hosted.fetchResult,
      probeDelivery: hosted.probeDelivery!, fetchFile: hosted.fetchFile, probeFile: hosted.probeFile!, postChangeRequest: hosted.postChangeRequest!,
      fileLinkPrefix: hosted.fileLinkPrefix }),
    earn: { executor: { argv: [process.execPath, "-e", PROGRAM, "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000,
      isolatedJobRoom: true, reserveRevisionBudget: true }, pollIntervalMs: 100, retryDelayMs: 50 },
  });
  const { wallet, clock, sandbox } = world;
  clock.now = Number(await sandbox.chain.clusterTime()) * 1000;
  const buyer = await wallet.createAgent("Buyer"), seller = await wallet.createAgent("Seller");
  for (const { id } of [buyer, seller]) await wallet.setPolicy(id, { askAboveCents: 1000, refill: { enabled: true, topUpToCents: 1, perDayCents: 3000 } });
  await wallet.fundAgent(buyer.id, { usdCents: 800 });
  await setEarnWithApproval(wallet, seller.id, true, 10);
  const { job } = await wallet.post({ agentId: buyer.id, request: "Write one line about the sea.", reward: { usdCents: 50 } });
  const text = async () => (await wallet.getJob(job.id, true)).result?.text;
  await eventually(async () => await text() === "Round 1", 30_000);
  const decide = async (action: "change" | "reject", note: string) => wallet.confirmReview(job.id, await wallet.draftReview(job.id, action, note), true);
  const claim = () => loadState(join(world!.dataDir, "earn", seller.id)).openClaim;
  const state = () => JSON.parse(readFileSync(join(world!.dataDir, "state.json"), "utf8")) as WalletState;
  const words = () => [...places.store.values()].map(bytes => { try { return JSON.parse(Buffer.from(bytes).toString()).body as string; } catch { return null; } }).filter(Boolean).sort();
  const pass = async (minutes: number) => { clock.now += minutes * 60_000; await wallet.tick(); };
  return { wallet, id: job.id, places, text, decide, claim, state, words, pass };
}

it("a worker starts at once on words that stand in the registry, and the notes of both decisions reach the store later", async () => {
  const { id, places, text, decide, state, words, pass } = await delivered();
  places.route = paused;
  await decide("change", FIRST);
  await eventually(async () => await text() === "Round 2: true", 60_000);
  // The next decision about the job does not wait for the note of the last one, nor does it lose it.
  expect((await decide("reject", SECOND)).status).toBe("in_review");
  const [open] = Object.values(state().openNotes!);
  expect(open).toMatchObject({ jobId: id, action: "change", review: { note: FIRST } });
  expect(state().reviewIntents![id]).toMatchObject({ action: "reject", noteHash: expect.any(String) });
  expect(words()).toEqual([]);
  places.route = null;
  await eventually(async () => { await pass(5); return words().length === 2; });
  expect(words()).toEqual([FIRST, SECOND].sort());
  await eventually(async () => Object.keys(state().openNotes!).length === 0 && state().reviewIntents![id]!.noteHash === undefined);
}, 120_000);

it("a worker that cannot read the words anywhere waits for them, loses no try, and then does the work", async () => {
  const { wallet, id, places, text, decide, claim, pass } = await delivered();
  places.route = paused;
  places.ticket = () => new Response("{}", { status: 503 });
  expect((await decide("change", FIRST)).statusText).toBe("The change request was sent, and its words follow by themselves.");
  const waiting = await eventually(async () => { const held = claim(); return (held?.fetchWaits ?? 0) >= 2 && held; }, 30_000);
  expect(waiting.failures ?? 0).toBe(0);
  expect(waiting.lastFailure).toMatch(/the buyer's note could not be fetched/);
  Object.assign(places, { route: null, ticket: null });
  await pass(1);
  await eventually(async () => await text() === "Round 2: true", 60_000);
  expect((await confirmPayout(wallet, id)).status).toBe("paid");
}, 120_000);
