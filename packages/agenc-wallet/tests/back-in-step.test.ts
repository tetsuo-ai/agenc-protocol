// The chosen connection is there again and shows what was: it is so many slots behind the one that stepped in. It is taken back when it is
// in step, and nothing that it says counts when it is from before what the other one has already said.
import { expect, it } from "vitest";
import { approvedSend, askedFor, shownFor } from "../src/approved-send.js";
import { connections, me, pay, signedBefore, unreachable, type Say } from "./two-connections.js";

const KINDS = [["agenc", "public", "Solana's public connection steps in because AgenC's own one is behind."],
  ["own", "agenc", "AgenC's connection steps in because your own one is behind."]] as const;

/** The chosen one has been away for a minute and more, and the other one is in use. `behind`: how many slots it is behind from now on. */
async function away(chosen: "agenc" | "own", other: "public" | "agenc", says: Say = () => undefined) {
  let gone = true, behind = 0, otherGone = false;
  const two = connections(chosen, other, () => gone ? unreachable() : undefined, (...call) => otherGone ? unreachable() : says(...call), { behind: () => behind, random: () => 0 });
  for (let i = 0; i < 2; i++) await expect(two.balance()).rejects.toMatchObject({ code: "NETWORK" });
  two.wait(61_000);
  expect([await two.balance(), await shownFor(two.balance)]).toEqual([2, 2]);
  await two.settled();
  return { ...two, is(slots: number) { gone = false; behind = slots; }, nobodyElse() { otherGone = true; },
    /** Its next question is due. */
    async asks() { two.wait(31_000); await two.balance(); await two.settled(); } };
}

it.each(KINDS)("does not take a connection back (%s) while it is a hundred slots behind, whatever it answers", async (chosen, other, words) => {
  const { chain, balance, by, asked, wait, settled, is, asks, log } = await away(chosen, other);
  is(100);
  await asks();
  expect(chain.standIn).toEqual({ message: words });
  asked.length = 0;
  for (let i = 0; i < 12; i++) { expect([await balance(), await shownFor(balance), await askedFor(balance)]).toEqual([2, 2, 2]); await settled(); wait(10_000); }
  expect(new Set(by("getBalance"))).toEqual(new Set([other]));
  is(3);
  await asks();
  expect(chain.standIn).toBeUndefined();
  expect(log.at(-1)).toMatch(/answers again/);
  wait(2_000);
  expect([await balance(), await shownFor(balance)]).toEqual([1, 1]);
});

it.each(KINDS)("asks the other one instead (%s) when an answer is from before what that one has said, and stays where a step has begun", async (chosen, other) => {
  const { chain, balance, by, asked, wait, is, asks } = await away(chosen, other);
  is(5);
  await asks();
  expect(chain.standIn).toBeUndefined();
  // In step, and two seconds behind: what it says is older than the last answer of the other one.
  asked.length = 0;
  expect(await shownFor(balance)).toBe(2);
  expect(await balance()).toBe(2);
  expect(by("getBalance")).toEqual([chosen, other, chosen, other]);
  wait(3_000);
  asked.length = 0;
  // A step that has begun there goes on there.
  expect(await approvedSend(async () => { const first = await balance(); is(9); return [first, await balance(), await balance()]; })).toEqual([1, 1, 1]);
  expect(new Set(by())).toEqual(new Set([chosen]));
});

it.each(KINDS)("takes a connection (%s) that falls behind right after it was taken back for away again", async (chosen, other, words) => {
  const { chain, balance, wait, is, asks } = await away(chosen, other);
  is(0);
  await asks();
  wait(1_000);
  expect(await balance()).toBe(1);
  expect(chain.standIn).toBeUndefined();
  is(100);
  // No look sees the state from before, and no minute goes by until the wallet's own work goes over.
  expect(await balance()).toBe(2);
  expect(await shownFor(balance)).toBe(2);
  expect(chain.standIn).toEqual({ message: words });
});

it("does not trust an answer that does not say how old it is, until another one has shown that the connection is in step", async () => {
  const { chain, balance, by, asked, wait, is, asks } = await away("agenc", "public");
  const lists = () => (chain.gpa as unknown as { getProgramAccounts(program: string): { send(): Promise<unknown> } }).getProgramAccounts(me).send();
  is(5);
  await asks();
  asked.length = 0;
  await lists();
  expect(by("getProgramAccounts")).toEqual(["agenc", "public"]);
  wait(3_000);
  expect(await balance()).toBe(1);
  asked.length = 0;
  await lists();
  expect(by("getProgramAccounts")).toEqual(["agenc"]);
});

it("hands a transaction to one of them only, though the answer to it says nothing of its age", async () => {
  const two = await away("agenc", "public"), { by, asked, is, asks } = two;
  const { transport, signed } = await signedBefore(two);
  is(5);
  await asks();
  asked.length = 0;
  await transport.sendAndConfirm(signed);
  expect(by("sendTransaction")).toEqual(["agenc"]);
  // Where it was sent it is confirmed, too.
  expect(new Set(by())).toEqual(new Set(["agenc"]));
});

it("reads what belongs together from one of them, when the first answer is an old one, too", async () => {
  // Nobody knows the transaction yet. AgenC's server is in step again between the look for it and that at the height.
  const two: Awaited<ReturnType<typeof away>> = await away("agenc", "public", method => { if (method === "getSignatureStatuses") { two.wait(5_000); return null; } return undefined; }), { chain, asked, is, asks } = two;
  is(5);
  await asks();
  asked.length = 0;
  expect(await chain.reviewSendOutcome!({ signature: "1".repeat(64), lastValidBlockHeight: "150" })).toBe("pending");
  expect(asked.map(row => [row.by, row.method])).toEqual([["agenc", "getSignatureStatuses"], ["public", "getSignatureStatuses"], ["public", "getEpochInfo"]]);
});

it("goes on with the only connection there is, though it is behind", async () => {
  const { chain, balance, is, nobodyElse, wait, settled } = await away("agenc", "public");
  nobodyElse();
  is(100);
  for (let i = 0; i < 3; i++) { await shownFor(balance).catch(() => undefined); await settled(); wait(1_000); }
  expect([await balance(), await shownFor(balance), await askedFor(balance)]).toEqual([1, 1, 1]);
  expect(chain.standIn).toBeUndefined();
});

it("finds what the wallet did over the other one: a payment is never looked for where it is not known yet", async () => {
  const two = await away("agenc", "public"), { chain, balance, by, asked, wait, is, settled } = two;
  const { sent, receipts } = await pay(two);
  await sent;
  is(100);
  asked.length = 0;
  for (let i = 0; i < 12; i++) { expect(await chain.reviewSendOutcome!(receipts[0]!)).toBe("landed"); expect(await balance()).toBe(2); await settled(); wait(10_000); }
  expect(by("getSignatureStatuses")).not.toContain("agenc");
});
