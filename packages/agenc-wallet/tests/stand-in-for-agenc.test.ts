// Solana's public connection steps in while AgenC's own one is away, and what the wallet does by itself goes on over whichever steps in,
// over the genuine connection code. Every step has one connection, no transaction goes to both, and AgenC's own one comes back slowly.
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvedSend, askedFor, shownFor } from "../src/approved-send.js";
import { createRpcChain, pollRead } from "../src/chain.js";
import { PollPolicy } from "../src/poll-policy.js";
import { agencUrl, connections, me, no, pay, signedBefore, unreachable, type Say } from "./two-connections.js";

const DAY = 86_400_000, MIDNIGHT = (Math.floor(1_000_000 / DAY) + 1) * DAY;
type Two = ReturnType<typeof connections>;
const agenc = (says?: Say, free?: Say, options?: Parameters<typeof connections>[4]) => connections("agenc", "public", says, free, options);
/** The refusal of AgenC's server when the day's calls are used up. */
const usedUp = () => no(429, { "retry-after": String((MIDNIGHT - 1_000_000) / 1000), "x-agenc-rpc-daily-remaining": "0", "x-agenc-rpc-daily-reset": String(MIDNIGHT / 1000), date: new Date(1_000_000).toUTCString() });
afterEach(() => { vi.unstubAllGlobals(); });
const SILENT = "Solana's public connection steps in because AgenC's own one does not answer.", REFUSES = "Solana's public connection steps in while AgenC's own one turns calls away.";

describe("what a person does and looks at", () => {
  it.each([
    ["cannot be reached", unreachable, SILENT],
    ["has a broken server behind it", () => no(502), SILENT],
    ["is overloaded", () => no(503), SILENT],
    ["answers with a page instead", () => new SyntaxError("Unexpected token '<'"), SILENT],
    ["turns this address away", () => no(403), REFUSES],
    ["is not found at its front", () => no(421), REFUSES],
    ["shuts it out for more than a minute", () => no(429, { "retry-after": "61" }), REFUSES],
    ["has used up the day", () => usedUp(), "Solana's public connection steps in because today's calls on AgenC's own one are used up."],
  ] as const)("goes on over the public one while AgenC's connection %s", async (_, away, words) => {
    const two = agenc(away), { chain, balance, by, asked, log } = two;
    // The wallet's own check meets it first, and waits.
    await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
    asked.length = 0;
    const { sent, receipts, confirmed } = await pay(two);
    expect((await sent).signature).toBe(confirmed[0]);
    expect(receipts).toHaveLength(1);
    // The first read asked AgenC's connection once at most. Then the whole payment is on one connection.
    expect(asked.findIndex(row => row.by === "public")).toBeLessThanOrEqual(1);
    expect(new Set(by().slice(by().indexOf("public")))).toEqual(new Set(["public"]));
    expect(by("sendTransaction")).toEqual(["public"]);
    expect(chain.claimDispatched!(receipts[0]!.signature)).toBe(true);
    // One failure can be a lost answer. The next step makes it certain.
    expect(await askedFor(balance)).toBe(2);
    expect(await shownFor(balance)).toBe(2);
    expect(chain.standIn).toEqual({ message: words });
    expect(log).toEqual([`connection: ${words}`]);
    expect(await shownFor(async () => { await balance(); return [chain.rpcPaused, chain.sendPause, chain.savingReserve]; })).toEqual([false, undefined, false]);
  });

  it.each([undefined, "1", "15", "60"])("waits as always when AgenC's server had too many calls in this minute (Retry-After %s)", async wait => {
    const two = agenc((method, n) => method === "getBalance" && n <= 2 ? no(429, wait === undefined ? {} : { "retry-after": wait }) : undefined), { chain, balance, by } = two;
    const { sent, confirmed } = await pay(two);
    // Nobody who said yes waits longer than a minute.
    if (wait === "60") await expect(sent).rejects.toMatchObject({ code: "NETWORK" });
    else expect((await sent).signature).toBe(confirmed[0]);
    await shownFor(balance).catch(() => undefined);
    expect(by()).not.toContain("public");
    expect(chain.standIn).toBeUndefined();
  });

  it("takes only the one step along when one answer is lost", async () => {
    const { chain, balance, by } = agenc((method, n) => method === "getBalance" && n === 1 ? unreachable() : undefined);
    expect(await askedFor(async () => [await balance(), await balance()])).toEqual([2, 2]);
    expect(chain.standIn).toBeUndefined();
    expect(await askedFor(balance)).toBe(1);
    expect(by()).toEqual(["agenc", "public", "public", "agenc"]);
  });

  it("does not leave AgenC's connection in the middle, and sends nothing twice", async () => {
    // It is gone before the send: nothing is sent at all, and nothing went to the public one.
    const before = agenc((method, n) => method === "getLatestBlockhash" || (method === "getBalance" && n > 1) ? unreachable() : undefined), first = await pay(before);
    await expect(first.sent).rejects.toThrow();
    expect(first.receipts).toEqual([]);
    expect(before.by()).not.toContain("public");
    // It is gone right after it: the payment is found by its signature, and not sent there.
    let away = false;
    const after = agenc(method => { if (method === "sendTransaction") { away = true; return new Error("socket hang up"); } return away ? unreachable() : undefined; }), second = await pay(after);
    expect((await second.sent).signature).toBe(second.receipts[0]!.signature);
    expect(after.by("sendTransaction")).toEqual(["agenc"]);
    expect(new Set(after.asked.filter(row => row.by === "public").map(row => row.method))).toEqual(new Set(["getSignatureStatuses"]));
  });

  it("does not leave it either when somebody else finds it away meanwhile, and no send steps over by itself", async () => {
    let away = false, begun!: () => void, goOn!: () => void;
    const two = agenc(() => away ? unreachable() : undefined), { chain, balance, by } = two;
    const hasBegun = new Promise<void>(resolve => { begun = resolve; }), others = new Promise<void>(resolve => { goOn = resolve; });
    const step = approvedSend(async () => { await balance(); begun(); await others; return balance(); });
    await hasBegun;
    away = true;
    for (let i = 0; i < 2; i++) expect(await shownFor(balance)).toBe(2);
    expect(chain.standIn).toBeDefined();
    goOn();
    await expect(step).rejects.toMatchObject({ code: "NETWORK" });
    expect(by("getBalance")).toEqual(["agenc", "agenc", "public", "agenc", "public", "agenc"]);
    // Signed in one step and sent in the next one, whose first call it is.
    away = false;
    const { transport, signed } = await signedBefore(two);
    away = true;
    await expect(approvedSend(() => transport.sendAndConfirm(signed))).resolves.toBeDefined();
    expect(by("sendTransaction")).toEqual(["agenc"]);
  });

  it("goes over before a send could end in the middle of a day's last ones, until the day is over", async () => {
    const polls = new PollPolicy((): number => two.now()), two: Two = agenc(undefined, undefined, { polls, random: () => 0.5 }), { chain, limit, balance, by, wait, settled } = two;
    const left = (units: number) => limit.observeReserve(new Headers({ "x-agenc-rpc-reserve-remaining": String(units), "x-agenc-rpc-daily-reset": String(MIDNIGHT / 1000), date: new Date(two.now()).toUTCString() }));
    left(61);
    expect(await shownFor(balance)).toBe(1);
    left(60);
    const { sent } = await pay(two);
    await sent;
    expect(by("sendTransaction")).toEqual(["public"]);
    expect(await shownFor(async () => { await balance(); return [chain.savingReserve, chain.savingNotice, chain.sendPause]; })).toEqual([false, undefined, undefined]);
    // It still answers. That does not mean that the day is over, and nobody asks before.
    expect(await balance()).toBe(1);
    expect(chain.standIn?.message).toContain("today's calls");
    wait(3 * 3_600_000);
    expect(await balance()).toBe(2);
    await settled();
    expect(by("getLatestBlockhash")).toEqual(["public"]);
    wait(MIDNIGHT - two.now() + 10_000);
    expect(await shownFor(balance)).toBe(2);
    await settled();
    expect(by("getLatestBlockhash")).toEqual(["public"]);
    wait(30_000);
    expect(await shownFor(balance)).toBe(2);
    await settled();
    expect(by("getLatestBlockhash")).toEqual(["public", "agenc"]);
    expect(chain.standIn).toBeUndefined();
  });

  it("fails as always when both are away, or when the public one does not offer a method, and the rest goes on", async () => {
    let refuses: Say = unreachable;
    const { chain, balance, by } = agenc(unreachable, (...call) => refuses(...call));
    await expect(shownFor(balance)).rejects.toMatchObject({ code: "NETWORK" });
    await expect(shownFor(balance)).rejects.toMatchObject({ code: "NETWORK" });
    refuses = method => method === "getProgramAccounts" ? no(403) : undefined;
    expect(await shownFor(balance)).toBe(2);
    const lists = () => (chain.gpa as unknown as { getProgramAccounts(program: string): { send(): Promise<unknown> } }).getProgramAccounts(me).send();
    await expect(shownFor(lists)).rejects.toThrow();
    expect(await shownFor(async () => [await balance(), await lists().catch(() => "no"), await balance()])).toEqual([2, "no", 2]);
    expect(by("getProgramAccounts")).toEqual(["public", "public"]);
    expect(chain.rpcPaused).toBe(false);
  });

  it("does not wait long for a connection that stays silent, and gives an answer that has begun its time", async () => {
    const { chain, balance, by } = agenc(() => new Promise(() => {})), begun = Date.now();
    expect(await askedFor(balance)).toBe(2);
    expect(await askedFor(balance)).toBe(2);
    expect(Date.now() - begun).toBeGreaterThan(5_900);
    expect(Date.now() - begun).toBeLessThan(7_500);
    expect(await askedFor(balance)).toBe(2);
    expect(by()).toEqual(["agenc", "public", "agenc", "public", "public"]);
    expect(chain.standIn).toEqual({ message: SILENT });
    // A slow line: the answer begins at once and takes four seconds.
    vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":"1",'));
      setTimeout(() => { controller.enqueue(new TextEncoder().encode('"result":{"context":{"slot":1},"value":7}}')); controller.close(); }, 4_000);
    } })));
    const slow = createRpcChain({ network: "mainnet", rpcUrl: agencUrl });
    expect(await shownFor(() => slow.getBalance(me))).toBe(7n);
    expect(slow.standIn).toBeUndefined();
  }, 20_000);

  it("steps in for AgenC's connection on mainnet only, and takes no address for that", async () => {
    const devnet = agenc(unreachable, undefined, { network: "devnet" });
    for (let i = 0; i < 3; i++) await expect(shownFor(devnet.balance)).rejects.toMatchObject({ code: "NETWORK" });
    expect(devnet.by()).not.toContain("public");
    // By itself it asks nobody but these two.
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => { urls.push(String(url)); throw unreachable(); });
    const chain = createRpcChain({ network: "mainnet", rpcUrl: agencUrl });
    await expect(shownFor(() => chain.getBalance(me))).rejects.toMatchObject({ code: "NETWORK" });
    expect(urls).toEqual([agencUrl, "https://api.mainnet-beta.solana.com"]);
    urls.length = 0;
    for (const [network, rpcUrl] of [["devnet", agencUrl], ["mainnet", "https://api.mainnet-beta.solana.com"], ["mainnet", "https://rpc.example"]] as const)
      await expect(shownFor(() => createRpcChain({ network, rpcUrl }).getBalance(me))).rejects.toMatchObject({ code: "NETWORK" });
    expect(urls).toEqual([agencUrl, "https://api.mainnet-beta.solana.com", "https://rpc.example"]);
  });
});

describe.each([["own", "agenc"], ["agenc", "public"]] as const)("the wallet's own work, on %s with %s beside it", (chosen, other) => {
  it("waits a minute, goes on elsewhere, and is confirmed where it was sent", async () => {
    let away = false;
    const polls = new PollPolicy((): number => two.now()), two: Two = connections(chosen, other, () => away ? unreachable() : undefined, undefined, { polls }), { chain, balance, by, asked, wait, log } = two;
    expect(await balance()).toBe(1);
    away = true;
    for (let i = 0; i < 6; i++) { await expect(pollRead(balance)).rejects.toMatchObject({ code: "NETWORK" }); wait(9_000); }
    expect(by()).not.toContain(other);
    expect(polls.isElsewhere).toBe(false);
    wait(10_000);
    asked.length = 0;
    expect(await pollRead(balance)).toBe(2);
    const { sent, receipts, confirmed } = await pay(two, false);
    expect((await sent).signature).toBe(confirmed[0]);
    expect(receipts).toHaveLength(1);
    expect(by().filter(side => side === other)).toHaveLength(asked.filter(row => row.method !== "getLatestBlockhash" || row.by === other).length);
    expect(by("sendTransaction")).toEqual([other]);
    expect([polls.isElsewhere, log.length]).toEqual([true, 1]);
  });

  it("is not held up by what the connection that is away asked for", async () => {
    const polls = new PollPolicy((): number => two.now()), two: Two = connections(chosen, other, () => no(429, { "retry-after": "3600" }), undefined, { polls }), { chain, limit, balance, wait } = two;
    await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
    expect([polls.held(), polls.backingOff(), chain.rpcPaused]).toEqual([true, true, true]);
    // A person's step goes over at once and sees nothing of that.
    expect(await shownFor(async () => { await balance(); return [polls.held(), polls.backingOff(), chain.rpcPaused]; })).toEqual([false, false, false]);
    expect(polls.held()).toBe(true);
    wait(61_000);
    expect(limit.paused).toBe(true);
    expect([polls.held(), polls.backingOff(), chain.rpcPaused]).toEqual([false, false, false]);
    expect(await balance()).toBe(2);
    // A refusal of the other one is a refusal, too.
    polls.elsewhere.noteRefusal(30_000);
    expect([polls.held(), polls.backingOff()]).toEqual([false, true]);
  });

  it("looks up what became of a transaction on one connection only", async () => {
    // The transaction is known nowhere yet, and by its height the time of it is over on both. In the middle of it the chosen
    // connection is there again.
    let away = true;
    const two: Two = connections(chosen, other, method => away ? unreachable() : method === "getSignatureStatuses" ? null : method === "getEpochInfo" ? 200 : undefined,
      (method, n) => {
        if (method === "getSignatureStatuses" && n === 1) return two.settled().then(() => { away = false; two.wait(200_000); return null; });
        return method === "getEpochInfo" ? two.settled().then(() => 200) : method === "getSignatureStatuses" ? null : undefined;
      }, { random: () => 0 }), { chain, balance, asked, wait } = two;
    for (let i = 0; i < 2; i++) await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
    wait(60_000);
    asked.length = 0;
    expect(await chain.reviewSendOutcome!({ signature: "1".repeat(64), lastValidBlockHeight: "150" })).toBe("expired");
    expect(chain.standIn).toBeUndefined();
    expect(asked.filter(row => row.method !== "getLatestBlockhash").map(row => [row.by, row.method]))
      .toEqual([[other, "getSignatureStatuses"], [other, "getEpochInfo"], [other, "getSignatureStatuses"]]);
    expect(await balance()).toBe(1);
  });

  it.each([true, false])("stays where a transaction was sent until it is confirmed (a person approved it: %s)", async yes => {
    let away = true;
    const two: Two = connections(chosen, other, () => away ? unreachable() : undefined, (method, n) => {
      if (method === "sendTransaction" && n === 1) { away = false; two.wait(200_000); }
      // A late confirmation exercises height and the identical copy as well.
      return method === "getSignatureStatuses" && n <= (yes ? 14 : 1) ? null : undefined;
    }, { random: () => 0 }), { balance, by, wait, chain } = two;
    for (let i = 0; i < 2; i++) await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
    wait(60_000);
    const { sent, receipts } = await pay(two, yes);
    expect((await sent).signature).toBe(receipts[0]!.signature);
    expect(chain.standIn).toBeUndefined();
    for (const method of ["sendTransaction", "getSignatureStatuses", "getEpochInfo"]) expect(new Set(by(method)), method).toEqual(new Set([other]));
    expect(by("getSignatureStatuses")).toHaveLength(yes ? 15 : 2);
    // Copies only use idle turns. A shared connection can decline the extra one.
    const packets = two.asked.filter(row => row.method === "sendTransaction");
    expect(packets.length).toBeGreaterThan(0);
    expect(new Set(packets.map(row => row.wire)).size).toBe(1);
  }, 10_000);
});

describe("the way back", () => {
  it("asks AgenC's connection from time to time beside everything else, and takes the wallet's own work back before the rest", async () => {
    let away = true;
    const { chain, balance, by, asked, log, wait, settled } = agenc(() => away ? unreachable() : undefined, undefined, { random: () => 0.5 });
    for (let i = 0; i < 2; i++) await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
    asked.length = 0;
    for (let i = 0; i < 60; i++) { expect(await shownFor(balance)).toBe(2); await settled(); wait(10_000); }
    // After 10, 20 and 40 seconds and then once a minute, in ten minutes.
    const questions = asked.filter(row => row.by === "agenc");
    expect(new Set(questions.map(row => row.method))).toEqual(new Set(["getLatestBlockhash"]));
    expect(questions.length).toBeGreaterThanOrEqual(10);
    expect(questions.length).toBeLessThanOrEqual(12);
    expect(chain.standIn).toBeDefined();
    away = false;
    while (chain.standIn) { expect(await balance()).toBe(2); await settled(); wait(5_000); }
    expect(log.at(-1)).toBe("connection: AgenC's own one answers again.");
    const back = { own: 0, steps: 0 };
    for (let at = 5; at <= 125 && !(back.own && back.steps); at += 5) {
      if (!back.own && await balance() === 1) back.own = at;
      if (!back.steps && await shownFor(balance) === 1) back.steps = at;
      wait(5_000);
    }
    expect(back.own).toBeGreaterThan(5);
    expect(back.steps).toBeGreaterThan(back.own);
    expect(back.steps).toBeLessThanOrEqual(65);
    expect(by("getBalance").at(-1)).toBe("agenc");
  });

  it("does not take it back while it is behind, or before an answer", async () => {
    let away = true, behind = 0;
    const { chain, balance, wait, settled } = agenc(() => away ? unreachable() : undefined, undefined, { behind: () => behind, random: () => 0 });
    for (let i = 0; i < 2; i++) await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
    expect(await shownFor(balance)).toBe(2);
    away = false;
    behind = 400;
    for (let i = 0; i < 4; i++) { wait(90_000); expect(await shownFor(balance)).toBe(2); await settled(); }
    expect(chain.standIn).toEqual({ message: "Solana's public connection steps in because AgenC's own one is behind." });
    behind = 5;
    wait(90_000);
    expect(await shownFor(balance)).toBe(2);
    await settled();
    expect(chain.standIn).toBeUndefined();
    // What it says is from before the last answer of the public one, so that one is asked once more. A moment later it is not.
    expect(await shownFor(balance)).toBe(2);
    wait(5_000);
    expect(await shownFor(balance)).toBe(1);
  });

  it("counts a connection that goes away again before everything was back as still away", async () => {
    let away = true;
    const { balance, by, asked, wait, settled } = agenc(() => away ? unreachable() : undefined, undefined, { random: () => 0.9 });
    const fails = async () => { for (let i = 0; i < 2; i++) await expect(balance()).rejects.toMatchObject({ code: "NETWORK" }); };
    await fails();
    wait(60_000);
    away = false;
    while (await balance() === 2) { await settled(); wait(5_000); }
    // The wallet's own work is back, a person's steps are not. It is gone again: nobody waits another minute.
    away = true;
    await fails();
    asked.length = 0;
    expect(await balance()).toBe(2);
    expect(by("getBalance")).toEqual(["public"]);
    // Once all of it was back it is a new time away.
    away = false;
    for (let i = 0; i < 30; i++) { await balance(); await settled(); wait(10_000); }
    expect(await balance()).toBe(1);
    away = true;
    await fails();
    await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
  });
});
