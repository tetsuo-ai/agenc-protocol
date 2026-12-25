// The chosen connection is away for a moment and the one that would step in cannot be reached at all, as on a computer that only reaches
// listed sites. Then everything goes as without a second one: the first answer of the chosen one ends it.
import { expect, it } from "vitest";
import { approvedSend, askedFor, shownFor } from "../src/approved-send.js";
import { connections, me, no, pay, signedBefore, unreachable, type Say } from "./two-connections.js";

const KINDS = [["agenc", "public"], ["own", "agenc"]] as const;
const NOBODY: [string, Say][] = [["cannot be reached", unreachable], ["is turned away on the way there", () => no(403)], ["is shut out for the day", () => no(429, { "retry-after": "40000" })]];
const rows = KINDS.flatMap(kind => NOBODY.map(nobody => [...kind, ...nobody] as const));

it.each(rows)("has the chosen one (%s) back with its first answer when the other one (%s) %s", async (chosen, other, _name, nobody) => {
  let away = true;
  const { chain, balance, by, wait, settled } = connections(chosen, other, () => away ? unreachable() : undefined, nobody, { random: () => 0.9 });
  // Longer than a minute, so the wallet's own work would go over, too.
  for (let i = 0; i < 12; i++) {
    await expect(shownFor(balance)).rejects.toMatchObject({ code: "NETWORK" });
    await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
    await settled();
    wait(10_000);
  }
  // The wallet's own work does not go there any more. Only what a person does tries it.
  expect(by("getBalance").filter(name => name === other).length).toBeLessThanOrEqual(13);
  // Nobody steps in, so nobody says so.
  expect(chain.standIn).toBeUndefined();
  away = false;
  expect(await shownFor(balance)).toBe(1);
  expect(await balance()).toBe(1);
  for (let i = 0; i < 20; i++) { expect([await askedFor(balance), await balance()]).toEqual([1, 1]); wait(5_000); await settled(); }
});

it("lets a step without an answer try both before it fails, and never a transaction", async () => {
  // AgenC's one is known to be away. It is there again, and nobody has noticed yet. The public one is gone meanwhile.
  let away = true, gone = false;
  const { balance, by, asked } = connections("agenc", "public", () => away ? unreachable() : undefined, () => gone ? unreachable() : undefined, { random: () => 0.9 });
  for (let i = 0; i < 2; i++) expect(await shownFor(balance)).toBe(2);
  away = false;
  gone = true;
  asked.length = 0;
  expect(await askedFor(balance)).toBe(1);
  expect(by("getBalance")).toEqual(["public", "agenc"]);
  // A payment that has begun on the public one stays there. Its send is lost and goes nowhere else: only its signature tells.
  const two = connections("agenc", "public", () => away ? unreachable() : undefined, method => gone && method === "sendTransaction" ? new Error("socket hang up") : undefined, { random: () => 0.9 });
  gone = false;
  away = true;
  for (let i = 0; i < 2; i++) expect(await shownFor(two.balance)).toBe(2);
  gone = true;
  const { sent, receipts } = await pay(two);
  await sent.catch(() => undefined);
  expect(two.by("sendTransaction")).toEqual(["public"]);
  expect(receipts).toHaveLength(1);
});

it("does not go back in the middle of a step, and hands a transaction to one of them only", async () => {
  let gone = "";
  const slow = () => new Promise(resolve => { setTimeout(() => resolve(undefined), 20); });
  const two = connections("agenc", "public", unreachable, method => method === gone ? unreachable() : gone === "sendTransaction" && method === "getBalance" ? slow() : undefined), { chain, balance, by, asked } = two;
  for (let i = 0; i < 2; i++) expect(await shownFor(balance)).toBe(2);
  asked.length = 0;
  // The public one has answered once and is gone then: the step ends there, whatever the other one would say.
  await expect(askedFor(async () => { await balance(); gone = "getAccountInfo"; return chain.readRawAccount(me); })).rejects.toMatchObject({ code: "NETWORK" });
  expect(by("getAccountInfo")).toEqual(["public"]);
  // The answer to a send is lost while the first read of the same step is still on its way.
  gone = "";
  const { transport, signed } = await signedBefore(two);
  gone = "sendTransaction";
  await approvedSend(() => Promise.allSettled([balance(), transport.sendAndConfirm(signed)]));
  expect(new Set(by("sendTransaction"))).toEqual(new Set(["public"]));
});

it("does not take a method that is not offered for a connection that is away", async () => {
  const { chain, balance } = connections("agenc", "public", unreachable, method => method === "getAccountInfo" ? no(403) : undefined);
  for (let i = 0; i < 2; i++) expect(await shownFor(balance)).toBe(2);
  for (let i = 0; i < 4; i++) await expect(shownFor(() => chain.readRawAccount(me))).rejects.toMatchObject({ code: "NETWORK" });
  expect(chain.standIn).toBeDefined();
  expect(await shownFor(balance)).toBe(2);
});

it("uses no answer of the other one beside those of the chosen one in a step that went back", async () => {
  let away = true, asks = 0, late!: () => void;
  const { balance, chain, by } = connections("agenc", "public", () => away ? unreachable() : undefined, method => asks === 0 ? undefined
    : method === "getBalance" ? new Promise(resolve => { late = () => resolve(undefined); }) : unreachable());
  for (let i = 0; i < 2; i++) expect(await shownFor(balance)).toBe(2);
  asks = 1;
  away = false;
  const step = askedFor(() => Promise.all([balance(), chain.readRawAccount(me)]));
  await new Promise(resolve => setTimeout(resolve, 5));
  late();
  expect(await step).toEqual([1, null]);
  expect(by("getBalance").slice(-2)).toEqual(["public", "agenc"]);
});

it("steps in after all when it answers again while the chosen one is away, for the wallet's own work, too", async () => {
  let gone = true;
  const { chain, balance, by, wait, settled, log } = connections("agenc", "public", unreachable, () => gone ? unreachable() : undefined);
  for (let i = 0; i < 12; i++) { await expect(balance()).rejects.toMatchObject({ code: "NETWORK" }); await settled(); wait(10_000); }
  // Asked beside the wallet's work, and no more often than twice a minute.
  expect(by("getBalance").filter(name => name === "public").length).toBeLessThanOrEqual(2);
  expect(by("getLatestBlockhash").filter(name => name === "public").length).toBeLessThanOrEqual(3);
  gone = false;
  for (let i = 0; i < 4; i++) { await balance().catch(() => undefined); await settled(); wait(10_000); }
  expect(await balance()).toBe(2);
  expect(await shownFor(balance)).toBe(2);
  expect(chain.standIn).toEqual({ message: "Solana's public connection steps in because AgenC's own one does not answer." });
  expect(log).toEqual(["connection: Solana's public connection steps in because AgenC's own one does not answer.", "connection: Solana's public one does not answer either."]);
});

it("does not wait long for one that was silent before", async () => {
  const { balance } = connections("agenc", "public", unreachable, (_method, n) => n < 3 ? unreachable() : new Promise(() => {}));
  for (let i = 0; i < 2; i++) await expect(shownFor(balance)).rejects.toMatchObject({ code: "NETWORK" });
  const begun = Date.now();
  await expect(shownFor(balance)).rejects.toMatchObject({ code: "NETWORK" });
  expect(Date.now() - begun).toBeLessThan(4_500);
}, 15_000);

it("gives the only connection there is the time it needs, and a slow answer counts", async () => {
  // It takes four seconds for each answer. With another one beside it nobody would wait for that.
  const slow = () => new Promise(resolve => { setTimeout(() => resolve(undefined), 4_000); });
  const { chain, balance } = connections("agenc", "public", slow, unreachable);
  for (let i = 0; i < 2; i++) await expect(shownFor(balance)).rejects.toMatchObject({ code: "NETWORK" });
  expect(await shownFor(balance)).toBe(1);
  expect(chain.standIn).toBeUndefined();
}, 30_000);

it("waits for a provider that turns calls away as without another one, also when a yes is the first to find out", async () => {
  const two: ReturnType<typeof connections<"own", "agenc">> = connections("own", "agenc", () => two.now() < 1_030_000 ? no(429, { "retry-after": "5" }) : undefined, unreachable), { by, now, chain } = two;
  const { sent, receipts, confirmed } = await pay(two);
  expect((await sent).signature).toBe(confirmed[0]);
  expect(receipts).toHaveLength(1);
  expect(now()).toBeGreaterThanOrEqual(1_030_000);
  expect(by("sendTransaction")).toEqual(["own"]);
  expect(chain.standIn).toBeUndefined();
});
