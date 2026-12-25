// AgenC's connection steps in for a person's own provider that is away, over the genuine connection code: each step as a whole, nothing
// that nobody waits for, and only until the provider answers again.
import { expect, it } from "vitest";
import {
  address, generateKeyPairSigner, getSignatureFromTransaction, getTransactionDecoder, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type RpcTransport,
} from "@solana/kit";
import { approvedSend, askedFor, shownFor } from "../src/approved-send.js";
import { createRpcChain, pollRead, transferInstruction } from "../src/chain.js";
import { standInUrl } from "../src/earn-bootstrap.js";
import { RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { inTransportScope, type PendingListingSend } from "../src/transport-scope.js";

const me = address("11111111111111111111111111111111"), agencUrl = "https://marketplace.agenc.tech/api/rpc?client=fixture";
const no = (statusCode: number, headers: Record<string, string> = {}) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode, headers: new Headers(headers), message: "No" } as never);
type Say = (method: string, n: number) => unknown;

/** Both connections over one clock that jumps whenever somebody waits. `own` and `agenc` say what each call gets: nothing is a plain answer. */
function both(own: Say = () => undefined, agenc: Say = () => undefined) {
  let now = 1_000_000;
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms; } }, log: string[] = [];
  const asked: { by: "own" | "agenc"; method: string; at: number; wire: unknown }[] = [];
  const limit = new RpcLimit({ ...rpcLimitFor("rpc.example"), ...clock }), agencLimit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), ...clock });
  const transport = (by: "own" | "agenc", say: Say) => (async ({ payload }) => {
    const { method, id, params } = payload as { method: string; id: string; params: unknown[] };
    asked.push({ by, method, at: now - 1_000_000, wire: params[0] });
    // Each call takes its time.
    now += 40;
    const said = await say(method, asked.filter(row => row.by === by && row.method === method).length);
    if (said instanceof Error) throw said;
    const value = (value: unknown) => ({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } }), result = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "getBalance": return value(by === "own" ? 1 : 2);
      case "getAccountInfo": return value(null);
      case "getMultipleAccounts": return value((params[0] as string[]).map(() => null));
      case "simulateTransaction": return value({ err: null, unitsConsumed: 1_000 });
      case "getRecentPrioritizationFees": return result([]);
      case "getLatestBlockhash": return value({ blockhash: "1".repeat(32), lastValidBlockHeight: 150 });
      case "sendTransaction": return result(getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"))));
      case "getSignatureStatuses": return value([said === undefined ? { confirmationStatus: "confirmed", err: null } : said]);
      case "getEpochInfo": return result({ blockHeight: said ?? 100, absoluteSlot: 1 });
      default: throw new Error(method);
    }
  }) as RpcTransport;
  const chain = createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.example", limit, transport: transport("own", own),
    standIn: { rpcUrl: agencUrl, limit: agencLimit, transport: transport("agenc", agenc), log: line => log.push(line) } });
  const by = (method?: string) => asked.filter(row => !method || row.method === method).map(row => row.by);
  return { chain, limit, agencLimit, asked, by, log, wait: (ms: number) => { now += ms; }, balance: async () => Number(await chain.getBalance(me)) };
}

/** A payment as the wallet makes one: a read before it, the checks of its cost, one signature, and its confirmation. */
async function pay({ chain, balance }: ReturnType<typeof both>) {
  const signer = await generateKeyPairSigner(), receipts: PendingListingSend[] = [], confirmed: string[] = [];
  const sent = approvedSend(async () => {
    await balance();
    return inTransportScope({ signal: new AbortController().signal, sending: receipt => { receipts.push(receipt); }, confirmed: signature => { confirmed.push(signature); } },
      () => chain.clientFor(signer, { review: true }).send([transferInstruction(signer, signer.address, 1n)]));
  });
  return { sent, receipts, confirmed };
}

it.each([
  ["does not accept its key", () => no(401), "AgenC's connection steps in because your own one does not accept its key."],
  ["does not accept its key", () => no(403), "AgenC's connection steps in because your own one does not accept its key."],
  ["cannot be reached", () => Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ECONNREFUSED") }), "AgenC's connection steps in because your own one does not answer."],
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
  const { chain, balance, by, asked, log, wait } = both(() => away ? no(401) : undefined);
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
  // Without a check in between a step asks it again after a while by itself.
  away = true;
  for (let i = 0; i < 2; i++) expect(await askedFor(balance)).toBe(2);
  expect(chain.standIn).toBeDefined();
  away = false;
  wait(91_000);
  expect(await askedFor(balance)).toBe(1);
  expect(chain.standIn).toBeUndefined();
});

it("asks the provider first some seconds after a refusal, and stays with it when it answers", async () => {
  const { chain, limit, balance, by, wait } = both((_, n) => n === 1 ? no(429, { "retry-after": "60" }) : undefined);
  await expect(balance()).rejects.toMatchObject({ code: "NETWORK" });
  // A window has its figures in the pause, too.
  expect(await shownFor(balance)).toBe(2);
  expect(chain.standIn).toBeDefined();
  wait(20_000);
  expect(limit.paused).toBe(true);
  expect(await approvedSend(async () => [await balance(), await balance(), await balance()])).toEqual([1, 1, 1]);
  expect(limit.paused).toBe(false);
  expect(chain.standIn).toBeUndefined();
  expect(by()).toEqual(["own", "agenc", "own", "own", "own"]);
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

it("keeps a step on the provider once it has answered, and never makes a transaction again elsewhere", async () => {
  // Its answer to the payment is lost, and it is away from then on.
  let away = false;
  const both_ = both(method => { if (method === "sendTransaction") { away = true; return new Error("socket hang up"); } return away ? no(401) : undefined; });
  const { chain, balance, by } = both_, { sent, receipts, confirmed } = await pay(both_);
  await expect(sent).rejects.toMatchObject({ signature: expect.any(String) });
  expect(new Set(by())).toEqual(new Set(["own"]));
  expect(by("sendTransaction")).toEqual(["own"]);
  expect(receipts).toHaveLength(1);
  expect(confirmed).toEqual([]);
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
  away.agencLimit.observeReserve(new Headers({ "x-agenc-rpc-reserve-remaining": "2", "x-agenc-rpc-daily-reset": String(midnight) }));
  const { sent, receipts } = await pay(away);
  // The reserve no longer pays for a send there, so nothing is signed.
  await expect(sent).rejects.toThrow(/Payments and sends are paused/);
  expect(receipts).toEqual([]);
  expect(away.by("sendTransaction")).toEqual([]);
  expect(away.agencLimit.counts.sent).toBeGreaterThan(0);
  const chain = (rpcUrl: string, standInUrl = agencUrl) => createRpcChain({ network: "mainnet", rpcUrl, transport: (async () => { throw no(401); }) as RpcTransport, standIn: { rpcUrl: standInUrl } });
  // Somebody else's address never steps in, and on AgenC's own connection or a free one nothing does.
  expect(() => chain("https://rpc.example", "https://rpc.other/api/rpc")).toThrow("Only AgenC's connection can step in.");
  for (const url of [agencUrl, "https://api.mainnet-beta.solana.com"]) {
    const same = chain(url);
    await expect(shownFor(() => same.getBalance(me))).rejects.toMatchObject({ code: "NETWORK" });
    expect(same.standIn).toBeUndefined();
  }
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
