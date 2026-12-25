// AgenC's server goes away and comes back, with a wallet of 54 jobs over the genuine connection code and the app beside it. What the
// person does goes on over Solana's public connection, no transaction goes out twice, no payment is lost, and what one address may ask
// of the public connection is never used beyond a third.
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { done, overAThird, twoServers, type Away, type TwoServers } from "./agenc-away.js";
import { ownProviderWorld, STEPS, type Opened, type Step } from "./own-provider.js";

let made: Awaited<ReturnType<typeof ownProviderWorld>>, opened: Opened | undefined;
beforeAll(async () => {
  made = await ownProviderWorld(12, { jobs: 54 });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
}, 240_000);
afterEach(async () => { await opened?.close(); opened = undefined; });
afterAll(() => { vi.useRealTimers(); });

const HIRE = ["HireFromListingHumanless", "RecordTaskModeration", "SetTaskJobSpec"];
const MAKES: Record<Step, string[]> = { "sending money": ["a transfer"], "paying for a delivery": ["AcceptTaskResult"], "a hire": HIRE };
type Overview = { value: { offline: boolean; standIn?: { message: string } } };
const overview = async (w: Opened) => (await w.timed(() => w.app.call("overview", { fresh: true })) as unknown as Overview).value;
/** What the network took since then, besides what the wallet tidies up behind an ended job. */
const madeSince = (before: number) => [...made.sentAt.keys()].slice(before).map(signature => done(made, signature)).filter(what => what !== "CloseTask");
let hires = 0;
/** Each transaction was handed over once, and to one connection. The public one had no more than its share. */
function nothingTwice(two: TwoServers) {
  const sent = [...two.agenc.calls, ...two.free.calls].flatMap(call => call.signature ?? []);
  expect(new Set(sent).size).toBe(sent.length);
  expect(overAThird(two)).toEqual([]);
  expect([two.free.refused, two.agenc.refused]).toEqual([0, 0]);
}

const ROWS: [Step, Away, string][] = [
  ["sending money", "no answer", "does not answer"], ["paying for a delivery", "502", "does not answer"], ["a hire", "silent", "does not answer"],
  ["sending money", "shut out", "turns calls away"], ["paying for a delivery", "the day is used up", "today's calls"], ["a hire", "403", "turns calls away"],
];
it.each(ROWS)("%s goes through within seconds while AgenC's server is away (%s)", async (name, away, why) => {
  const two = twoServers(made), w = opened = await made.open({ more: two.more });
  await w.later(70_000);
  expect(two.free.calls).toEqual([]);
  const step = STEPS[name](w), before = made.sentAt.size;
  two.agenc.away = away;
  const price = await w.timed(step.price) as { value?: string; seconds: number };
  expect(price).not.toHaveProperty("error");
  // A silent server is waited for once or twice, three seconds each time.
  expect(price.seconds).toBeLessThan(away === "silent" ? 8 : 2);
  const yes = await w.timed(() => step.yes(price.value!));
  expect(yes, w.log.join("\n")).toMatchObject({ value: step.done });
  expect(yes.seconds).toBeLessThan(name === "a hire" ? 13 : 7);
  expect(madeSince(before)).toEqual(MAKES[name]);
  if (name === "a hire") hires += 1;
  expect(two.agenc.calls.filter(call => call.signature)).toEqual([]);
  expect(await overview(w)).toMatchObject({ offline: false, standIn: { message: expect.stringContaining(why) } });
  nothingTwice(two);
}, 120_000);

it("sends money like every other yes on AgenC's connection: before the wallet's own calls, and through a refusal", async () => {
  const two = twoServers(made), w = opened = await made.open({ more: two.more });
  await w.later(70_000);
  const step = STEPS["sending money"](w), price = await w.timed(step.price) as { value?: string }, before = made.sentAt.size, from = two.agenc.calls.length;
  // The transaction is turned away once. The same one goes again as soon as the server said.
  two.agenc.turnsAwayOnce.add("sendTransaction");
  const yes = await w.timed(() => step.yes(price.value!));
  expect(yes, w.log.join("\n")).toMatchObject({ value: "confirmed" });
  expect(yes.seconds).toBeLessThan(12);
  expect(madeSince(before)).toEqual(["a transfer"]);
  const waits = (method: string) => two.agenc.calls.slice(from).filter(call => call.method === method).map(call => call.wait);
  expect(waits("sendTransaction")).toEqual(["approved", "approved"]);
  expect(waits("getLatestBlockhash")).toEqual(["approved"]);
  expect(two.free.calls).toEqual([]);
}, 120_000);

it.each([["paying for a delivery", true], ["paying for a delivery", false], ["a hire", true]] as const)("finishes %s when the server goes away right after it took the transaction (its answer is lost: %s)", async (name, lost) => {
  const two = twoServers(made), w = opened = await made.open({ more: two.more });
  await w.later(70_000);
  const step = STEPS[name](w), price = await w.timed(step.price) as { value?: string }, before = made.sentAt.size;
  two.agenc.passedOn = () => {
    Object.assign(two.agenc, { passedOn: undefined, away: "no answer" });
    if (lost) throw new Error("socket hang up");
  };
  const yes = await w.timed(() => step.yes(price.value!)) as { value?: string; seconds: number };
  // Its own signature tells over the other connection that it landed.
  expect(yes.value, w.log.join("\n")).toBe(name === "a hire" ? "starting" : "paid");
  expect(yes.seconds).toBeLessThan(7);
  // The rest of a hire is the wallet's own work, which goes on after a minute.
  await w.later(80_000);
  expect(madeSince(before)).toEqual(MAKES[name]);
  if (name === "a hire") hires += 1;
  nothingTwice(two);
}, 120_000);

it("has AgenC's server back at once on a computer that does not reach the public one", async () => {
  const two = twoServers(made, { random: () => 0.99 }), w = opened = await made.open({ more: two.more });
  two.free.away = true;
  await w.later(70_000);
  two.agenc.away = "no answer";
  await w.later(150_000);
  // Nobody steps in, and nothing says so.
  expect(await overview(w)).toMatchObject({ offline: true });
  expect((await overview(w)).standIn).toBeUndefined();
  two.agenc.away = undefined;
  const back = Date.now(), before = made.sentAt.size;
  expect(await overview(w)).toMatchObject({ offline: false });
  const step = STEPS["sending money"](w), price = await w.timed(step.price) as { value?: string };
  expect(await w.timed(() => step.yes(price.value!)), w.log.join("\n")).toMatchObject({ value: "confirmed" });
  expect(Date.now() - back).toBeLessThan(6_000);
  expect(madeSince(before)).toEqual(["a transfer"]);
  // The wallet's own checks go on at their pace, and all of it on AgenC's server.
  const asked = two.free.calls.length;
  await w.later(120_000);
  expect(two.agenc.calls.filter(call => call.at > back && call.wait === "poll").length).toBeGreaterThan(0);
  expect(two.free.calls.length).toBe(asked);
  nothingTwice(two);
}, 120_000);

it("sees within a minute what happens to 54 jobs in an hour without AgenC's server, and has all of it back within three minutes", async () => {
  const two = twoServers(made), w = opened = await made.open({ more: two.more });
  await w.later(120_000);
  two.agenc.away = "no answer";
  const gone = Date.now(), before = made.sentAt.size;
  await w.later(20 * 60_000);
  // Meanwhile somebody delivers. The app shows it a minute later, and it can be paid for as always.
  // All jobs were made at the same moment, so their ids decide which 50 stand on the first page. This asks for all of them.
  const { jobId, deliver } = made.working[0]!, status = async () => (await w.timed(() => w.app.call("jobs.list", { role: "buying", limit: 200 })) as unknown as { value: { jobs: { id: string; status: string }[] } }).value.jobs.find(job => job.id === jobId)!.status;
  expect(await status()).toBe("working");
  await w.timed(deliver);
  await w.later(65_000);
  expect(await status()).toBe("delivered");
  const step = STEPS["paying for a delivery"](w), price = await w.timed(step.price) as { value?: string };
  expect(await w.timed(() => step.yes(price.value!))).toMatchObject({ value: "paid" });
  await w.later(37 * 60_000);
  // The money for the hires of the tests before, which nobody took, came back in time, too.
  expect(madeSince(before).sort()).toEqual(["AcceptTaskResult", ...Array<string>(hires).fill("CancelTask")]);
  // The wallet's own checks waited one minute and then went on at their pace: about eight calls a minute with the window's.
  const own = two.free.calls.filter(call => call.wait === "poll");
  expect(own[0]!.at - gone).toBeGreaterThanOrEqual(60_000);
  expect(own[0]!.at - gone).toBeLessThan(66_000);
  expect(two.free.calls.length).toBeLessThan(58 * 12);
  expect(two.agenc.calls.filter(call => call.at > gone + 70_000).every(call => call.method === "getLatestBlockhash")).toBe(true);
  expect(two.agenc.calls.filter(call => call.at > gone + 70_000).length).toBeLessThanOrEqual(2 * 58);
  expect((await overview(w)).offline).toBe(false);
  nothingTwice(two);
  // It is back: the wallet's own work goes first, then what the window asks.
  two.agenc.away = undefined;
  const back = Date.now();
  await w.later(200_000);
  const first = (wait: string) => two.agenc.calls.find(call => call.at > back && call.wait === wait && call.method !== "getLatestBlockhash")!.at - back;
  expect(first("poll")).toBeLessThan(170_000);
  expect(Math.max(...two.free.calls.map(call => call.at)) - back).toBeLessThan(180_000);
  expect(await overview(w)).toMatchObject({ offline: false });
  expect((await overview(w)).standIn).toBeUndefined();
  nothingTwice(two);
}, 600_000);
