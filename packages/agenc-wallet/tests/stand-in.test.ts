// AgenC's connection steps in for a person's own provider that is away, over the genuine connection code: each step as a whole, and only
// until the provider answers again. The wallet's own work and the public connection are in stand-in-for-agenc.test.ts.
import { expect, it } from "vitest";
import { getAddressDecoder, type RpcTransport } from "@solana/kit";
import { approvedSend, askedFor, shownFor } from "../src/approved-send.js";
import { createRpcChain, pollRead } from "../src/chain.js";
import { standInUrl } from "../src/earn-bootstrap.js";
import { agencUrl, connections, me, no, pay, unreachable, type Say } from "./two-connections.js";

const both = (own?: Say, agenc?: Say) => connections("own", "agenc", own, agenc);

it.each([
  ["does not accept its key", () => no(401), "AgenC's connection steps in because your own one does not accept its key."],
  ["does not accept its key", () => no(403), "AgenC's connection steps in because your own one does not accept its key."],
  ["cannot be reached", unreachable, "AgenC's connection steps in because your own one does not answer."],
  ["turns every call away", () => no(429), "AgenC's connection steps in while your own one turns calls away."],
  ["asks for a minute", () => no(429, { "retry-after": "60" }), "AgenC's connection steps in while your own one turns calls away."],
] as const)("pays, asks for a price and shows a balance over AgenC's connection while the provider %s", async (_, away, words) => {
  const both_ = both(away), { chain, balance, by, asked, log } = both_;
  // The wallet's own check meets it first.
  await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
  expect(chain.standIn).toBeUndefined();
  asked.length = 0;
  const { sent, receipts, confirmed } = await pay(both_);
  expect((await sent).signature).toBe(confirmed[0]);
  expect(receipts).toHaveLength(1);
  // The first read asked the provider once at most. Then the whole payment is on one connection.
  expect(asked.findIndex(row => row.by === "agenc")).toBeLessThanOrEqual(1);
  expect(new Set(by().slice(by().indexOf("agenc")))).toEqual(new Set(["agenc"]));
  expect(by("sendTransaction")).toEqual(["agenc"]);
  expect(chain.standIn).toEqual({ message: words });
  expect(await askedFor(balance)).toBe(2);
  expect(await shownFor(balance)).toBe(2);
  expect(log).toEqual([`connection: ${words}`]);
});

it("leaves the wallet's own checks with the provider, and ends with its first answer", async () => {
  let away = true;
  const { chain, balance, by, asked, log, wait, settled } = both(() => away ? no(401) : undefined);
  expect(await shownFor(balance)).toBe(2);
  asked.length = 0;
  await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
  await expect(pollRead(balance)).rejects.toMatchObject({ code: "NETWORK" });
  expect(by()).toEqual(["own", "own"]);
  // Known to be away, it is not asked by the next step.
  expect(await askedFor(balance)).toBe(2);
  expect(by().slice(2)).toEqual(["agenc"]);
  away = false;
  expect(await pollRead(balance)).toBe(1);
  expect(chain.standIn).toBeUndefined();
  expect(await askedFor(balance)).toBe(1);
  expect(await shownFor(balance)).toBe(1);
  expect(log.at(-1)).toBe("connection: your own one answers again.");
  // Without a check in between it is asked again after a while, beside a step that goes on without waiting for that.
  away = true;
  for (let i = 0; i < 2; i++) expect(await askedFor(balance)).toBe(2);
  expect(chain.standIn).toBeDefined();
  away = false;
  wait(91_000);
  expect(await askedFor(balance)).toBe(2);
  await settled();
  expect(chain.standIn).toBeUndefined();
  expect(await askedFor(balance)).toBe(1);
});

it("asks the provider again some seconds after a refusal, beside a step, and the next one has it back", async () => {
  const { chain, balance, by, wait, settled } = both((method, n) => method === "getBalance" && n === 1 ? no(429, { "retry-after": "60" }) : undefined);
  await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
  // A window has its figures in the pause, too.
  expect(await shownFor(balance)).toBe(2);
  expect(chain.standIn).toBeDefined();
  wait(20_000);
  expect(await approvedSend(async () => [await balance(), await balance()])).toEqual([2, 2]);
  await settled();
  expect(chain.standIn).toBeUndefined();
  expect(by("getLatestBlockhash")).toEqual(["own"]);
  expect(await approvedSend(async () => [await balance(), await balance(), await balance()])).toEqual([1, 1, 1]);
  expect(by("getBalance")).toEqual(["own", "agenc", "agenc", "agenc", "own", "own", "own"]);
});

it("takes a step along that begins with a method the provider does not offer, and says nothing of the provider for that", async () => {
  const { chain, balance, by, asked } = both(method => method === "getAccountInfo" ? no(403) : undefined), account = () => chain.readRawAccount(me);
  for (let i = 0; i < 3; i++) {
    expect(await askedFor(async () => [await account(), await balance()])).toEqual([null, 2]);
    expect(chain.standIn).toBeUndefined();
    expect(await askedFor(balance)).toBe(1);
  }
  expect(by("getBalance")).toEqual(["agenc", "own", "agenc", "own", "agenc", "own"]);
  // One that has begun with the provider stays there, and says what it could not read.
  asked.length = 0;
  await expect(askedFor(async () => [await balance(), await account()])).rejects.toMatchObject({ code: "NETWORK" });
  expect(new Set(by())).toEqual(new Set(["own"]));
});

it("keeps a step on the provider once it has answered, finds a payment by its signature over the other one, and never sends it there", async () => {
  // Its answer to the payment is lost, and it is away from then on.
  let away = false;
  const both_ = both(method => { if (method === "sendTransaction") { away = true; return new Error("socket hang up"); } return away ? no(401) : undefined; });
  const { chain, balance, by, asked } = both_, { sent, receipts, confirmed } = await pay(both_);
  // Nobody waits two minutes for a provider that is gone.
  expect((await sent).signature).toBe(receipts[0]!.signature);
  expect(new Set(asked.filter(row => row.by === "agenc").map(row => row.method))).toEqual(new Set(["getSignatureStatuses"]));
  expect(by("sendTransaction")).toEqual(["own"]);
  expect(receipts).toHaveLength(1);
  expect(confirmed).toEqual([receipts[0]!.signature]);
  // What became of it, the next request asks over AgenC's connection, by its signature.
  expect(await shownFor(() => chain.reviewSendOutcome!(receipts[0]!))).toBe("landed");
  expect(by("sendTransaction")).toEqual(["own"]);
  expect(await shownFor(balance)).toBe(2);
});

it("uses no answer of the provider beside those of AgenC's connection in one step", async () => {
  // Two reads of one step leave together. One is turned away at once, the answer to the other comes after that.
  let late!: () => void, asked!: () => void;
  const other = new Promise<void>(resolve => { asked = resolve; });
  const { chain, by } = both(method => method === "getBalance" ? other.then(() => no(401)) : new Promise(resolve => { late = () => resolve(undefined); asked(); }));
  const step = askedFor(() => Promise.all([chain.getBalance(me), chain.readRawAccount(me)]));
  await new Promise(resolve => setTimeout(resolve, 5));
  late();
  expect(await step).toEqual([2n, null]);
  expect(by("getBalance")).toEqual(["own", "agenc"]);
  expect(by("getAccountInfo")).toEqual(["own", "agenc"]);
});

it("keeps the reserve and the pace of AgenC's connection, and is not there without it", async () => {
  const away = both(() => no(401)), midnight = (Math.floor(1_000_000 / 86_400_000) + 1) * 86_400;
  away.otherLimit.observeReserve(new Headers({ "x-agenc-rpc-reserve-remaining": "2", "x-agenc-rpc-daily-reset": String(midnight) }));
  const { sent, receipts } = await pay(away);
  // The reserve no longer pays for a send there, so nothing is signed.
  await expect(sent).rejects.toThrow(/Payments and sends are paused/);
  expect(receipts).toEqual([]);
  expect(away.by("sendTransaction")).toEqual([]);
  expect(away.otherLimit.counts.sent).toBeGreaterThan(0);
  const chain = (rpcUrl: string, standInUrl = agencUrl) => createRpcChain({ network: "mainnet", rpcUrl, transport: (async () => { throw no(401); }) as RpcTransport, standIn: { rpcUrl: standInUrl } });
  // Somebody else's address never steps in, and AgenC's connection neither does for itself nor for a free one.
  expect(() => chain("https://rpc.example", "https://rpc.other/api/rpc")).toThrow("Only AgenC's connection can step in.");
  for (const url of [agencUrl, "https://api.mainnet-beta.solana.com"]) {
    const same = chain(url);
    await expect(shownFor(() => same.getBalance(me))).rejects.toMatchObject({ code: "NETWORK" });
    expect(same.standIn).toBeUndefined();
  }
});

// A hire looks at twenty accounts right before its signature. In three calls they held back everything behind them.
it("asks the provider for a whole look in one call, and AgenC's connection for eight accounts at a time", async () => {
  let away = false;
  const { chain, asked } = both(() => away ? unreachable() : undefined);
  const keys = Array.from({ length: 20 }, (_, i) => getAddressDecoder().decode(new Uint8Array(32).fill(i + 1)));
  const sizes = () => asked.filter(row => row.method === "getMultipleAccounts").map(row => [row.by, (row.wire as string[]).length]);
  const looks = [() => Promise.all(keys.map(key => chain.readRawAccount(key))), () => chain.readRawAccounts(keys)];
  for (const look of looks) for (const step of [approvedSend, askedFor]) expect(await step<unknown[]>(look)).toHaveLength(20);
  expect(sizes()).toEqual([1, 2, 3, 4].map(() => ["own", 20]));
  // The call that finds it away goes to the other one as it is. The next ones of the step are small enough for the reserve of AgenC's server.
  away = true;
  asked.length = 0;
  expect(await approvedSend(async () => [...await looks[0]!(), ...await looks[1]!()])).toHaveLength(40);
  expect(sizes()).toEqual([["own", 20], ["agenc", 20], ...[8, 8, 4].map(size => ["agenc", size])]);
});

it("does not wait long for a provider that stays silent", async () => {
  const { chain, balance, by } = both(() => new Promise(() => {})), begun = Date.now();
  // Its first read has three seconds. The clock of this one is the computer's.
  expect(await askedFor(balance)).toBe(2);
  expect(Date.now() - begun).toBeLessThan(4_500);
  expect(await askedFor(balance)).toBe(2);
  expect(chain.standIn).toEqual({ message: "AgenC's connection steps in because your own one does not answer." });
  // The third one does not wait for it any more.
  const third = Date.now();
  expect(await askedFor(balance)).toBe(2);
  expect(Date.now() - third).toBeLessThan(500);
  expect(by()).toEqual(["own", "agenc", "own", "agenc", "agenc"]);
}, 15_000);

it("takes only AgenC's own address from the host, and only on mainnet", () => {
  expect(standInUrl("mainnet", { standInUrl: agencUrl })).toBe(agencUrl);
  expect(standInUrl("devnet", { standInUrl: agencUrl })).toBeUndefined();
  for (const other of [undefined, "", "marketplace.agenc.tech", "http://marketplace.agenc.tech/api/rpc", "https://marketplace.agenc.tech.example/api/rpc", "https://rpc.example/marketplace.agenc.tech", 7])
    expect(standInUrl("mainnet", { standInUrl: other } as { standInUrl: string })).toBeUndefined();
});
