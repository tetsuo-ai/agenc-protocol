// The pace on a person's own provider while it turns calls away or another program uses it, too: what somebody waits for goes on,
// the wallet's own calls wait for it and go on by themselves.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  address, generateKeyPairSigner, getSignatureFromTransaction, getTransactionDecoder, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type RpcTransport,
} from "@solana/kit";
import { expect, it } from "vitest";
import { approvedSend, askedFor, currentApproval, currentStep } from "../src/approved-send.js";
import { createRpcChain, pollRead, readFor, transferInstruction } from "../src/chain.js";
import { connectWallet } from "../src/client/index.js";
import { RpcBusyError, RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { serveWallet } from "../src/server.js";
import type { AgencWallet } from "../src/wallet.js";

/** A clock that jumps to the next thing anybody waits for. */
function clock() {
  let now = 1_000_000;
  const timers: { at: number; wake: () => void }[] = [];
  const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((wake, stop) => {
    timers.push({ at: now + Math.max(1, ms), wake });
    signal?.addEventListener("abort", () => stop(signal.reason as Error), { once: true });
  });
  async function until<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    void work.then(() => { settled = true; }, () => { settled = true; });
    for (;;) {
      await new Promise(resolve => setImmediate(resolve));
      if (settled) return work;
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift()!;
      now = Math.max(now, next.at);
      next.wake();
    }
  }
  return { now: () => now, sleep, until };
}

type Wait = NonNullable<NonNullable<Parameters<RpcLimit["run"]>[1]>["wait"]>;
/** A provider of ten calls a second, and ten at once. `others`: what another program takes of them. The answer comes after 100 ms. */
function own(others = 0) {
  const time = clock(), limit = new RpcLimit({ ...rpcLimitFor("rpc.example"), now: time.now, sleep: time.sleep });
  const state = { others, refuse: false, retryAfter: undefined as string | undefined }, left: { at: number; wait: Wait }[] = [], refused: number[] = [];
  let room = 10, at = time.now();
  const answer = async () => {
    await time.sleep(50);
    const now = time.now();
    room = Math.min(10, room + (now - at) / 1000 * (10 - state.others));
    at = now;
    const no = state.refuse || room < 1;
    if (no) refused.push(now); else room -= 1;
    await time.sleep(50);
    if (no) throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too Many Requests", headers: new Headers(state.retryAfter ? { "retry-after": state.retryAfter } : {}) } as never);
    return time.now();
  };
  const ask = (wait: Wait = "bounded") => limit.run(() => { left.push({ at: time.now(), wait }); return answer(); }, { wait });
  /** So many calls one after the other, as a step makes them. A refused one is asked again a second later. */
  const step = async (calls: number, wait: Wait = "approved") => {
    const begun = time.now();
    for (let i = 0; i < calls; i++) await ask(wait).catch(async () => { await time.sleep(1_000); i -= 1; });
    return time.now() - begun;
  };
  /** One of the wallet's own checks is refused, and the provider has room again after that. */
  const refusal = async (retryAfter?: string) => {
    Object.assign(state, { refuse: true, retryAfter });
    await ask().catch(() => undefined);
    Object.assign(state, { refuse: false, retryAfter: undefined });
  };
  return { ...time, limit, state, left, refused, answer, ask, step, refusal };
}

it.each(["60", undefined])("pays and asks for a price within seconds, a few seconds after a refusal (Retry-After %s)", async retryAfter => {
  const { limit, until, sleep, step, refusal, refused, ask } = own();
  await until((async () => {
    await refusal(retryAfter);
    await sleep(retryAfter ? 20_000 : 3_000);
    expect(limit.paused).toBe(true);
    // The wallet's own checks still wait.
    await expect(ask("poll")).rejects.toBeInstanceOf(RpcBusyError);
    const price = await step(9, "asked");
    // Three answers, and the pause is over for everybody.
    expect(limit.paused).toBe(false);
    const payment = await step(16);
    // The first ones at the pace after a refusal, a third of a second each. Then as on every day: quickly at first, and three a
    // second when both together were many.
    expect(price).toBeLessThan(2_200);
    expect(payment).toBeLessThan(4_500);
  })());
  expect(refused).toHaveLength(1);
});

it("asks for a price in a pause only on a person's own provider", async () => {
  for (const host of ["marketplace.agenc.tech", "api.mainnet-beta.solana.com", "rpc.example"]) {
    let now = 0, sent = 0;
    const limit = new RpcLimit({ ...rpcLimitFor(host), now: () => now, sleep: async ms => { now += ms; } });
    expect(limit.personal).toBe(host === "rpc.example");
    await expect(limit.run(async () => { throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "No", headers: new Headers({ "retry-after": "60" }) } as never); })).rejects.toThrow();
    const price = limit.run(async () => { sent += 1; }, { wait: "asked" });
    if (host === "rpc.example") await price; else await expect(price).rejects.toBeInstanceOf(RpcBusyError);
    expect(sent).toBe(host === "rpc.example" ? 1 : 0);
  }
});

it("lets the wallet's own calls wait while somebody waits, and they go on by themselves", async () => {
  const { until, sleep, step, ask, left, now, refused } = own();
  let from = 0, over = 0;
  await until((async () => {
    // The reads of a full pass, and its checks.
    const rest = [...Array.from({ length: 60 }, () => ask()), ...Array.from({ length: 5 }, () => ask("poll").catch(() => ask()))];
    await sleep(1_000);
    from = now();
    // Its calls have something else to do in between, as every step does.
    for (let i = 0; i < 4; i++) { await step(4); await sleep(400); }
    over = now();
    await Promise.all(rest);
  })());
  expect(over - from).toBeLessThan(5_500);
  const during = left.filter(({ at, wait }) => at > from && at <= over && wait !== "approved");
  expect(during.length).toBeLessThanOrEqual(1);
  expect(left).toHaveLength(60 + 5 + 16);
  // Two and a half seconds after the last call that somebody waited for.
  expect(left.find(({ at, wait }) => at > over && wait !== "approved")!.at - over).toBeLessThan(3_000);
  expect(refused).toEqual([]);
});

it("gives them a turn now and then while a payment takes long to be confirmed, and after a while all of them", async () => {
  const { until, sleep, ask, left, now } = own(), begun = now();
  let done = false;
  await until((async () => {
    const rest = (async () => { while (!done) await ask(); })();
    // The look at a payment every two seconds, for 40 seconds.
    for (let i = 0; i < 20; i++) { await ask("approved"); await sleep(1_900); }
    done = true;
    await rest;
  })());
  const own_ = left.filter(({ wait }) => wait === "bounded").map(({ at }) => at - begun);
  expect(own_.filter(at => at > 200 && at < 15_000).length).toBeGreaterThanOrEqual(2);
  expect(own_.filter(at => at > 200 && at < 15_000).length).toBeLessThanOrEqual(4);
  expect(own_.filter(at => at > 17_000 && at < 27_000).length).toBeGreaterThan(30);
});

it("does not let a payment of the wallet's own wait out a pause while somebody waits for the same money", async () => {
  const { limit, until, sleep, answer, refusal, now } = own();
  let somebody = false, over = 0;
  await until((async () => {
    await refusal("60");
    const begun = now(), look = () => limit.run(answer, { wait: "always", urgent: () => somebody });
    // Its confirmation is looked at, as long as the pause lasts.
    const held = look().then(() => { over = now(); });
    await sleep(20_000);
    expect(over).toBe(0);
    somebody = true;
    await held;
    expect(over - begun).toBeLessThan(20_500);
    somebody = false;
    expect(limit.paused).toBe(true);
    await look();
    expect(now() - begun).toBeGreaterThanOrEqual(60_000);
  })());
});

it("finds its pace beside another program that takes seven of the ten calls", async () => {
  const { until, sleep, step, refused } = own(7);
  let payment = 0, hire = 0;
  await until((async () => {
    payment = await step(16);
    await sleep(20_000);
    hire = await step(40);
  })());
  expect(payment).toBeLessThan(3_500);
  // Ten calls are there at once and three a second after them: 40 of them take ten seconds at the least.
  expect(hire).toBeLessThan(12_000);
  expect(refused).toEqual([]);
});

const me = address("11111111111111111111111111111111");
/** The genuine connection on a person's own provider that says `reply` to each call. */
function connection(reply: (n: number) => Error | undefined) {
  const time = clock(), asked: { at: number; method: string; keys: number }[] = [], limit = new RpcLimit({ ...rpcLimitFor("rpc.example"), now: time.now, sleep: time.sleep });
  const transport = (async ({ payload }) => {
    const { method, id, params } = payload as { method: string; id: string; params: unknown[] };
    asked.push({ at: time.now() - 1_000_000, method, keys: Array.isArray(params[0]) ? params[0].length : 1 });
    const no = reply(asked.length);
    if (no) throw no;
    const value = Array.isArray(params[0]) ? params[0].map(() => null) : method === "getBalance" ? 42 : null;
    return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } };
  }) as RpcTransport;
  return { ...time, limit, asked, chain: createRpcChain({ network: "localnet", rpcUrl: "https://rpc.example", transport, limit }) };
}
const no = (headers: Record<string, string> = {}, statusCode = 429) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode, headers: new Headers(headers), message: "No" } as never);

it("asks for a price again after a refusal, twice at most, and never waits for a time that is far off", async () => {
  const once = connection(n => n === 1 ? no() : undefined);
  expect(await once.until(askedFor(() => once.chain.getBalance(me)))).toBe(42n);
  expect(once.asked.map(({ at }) => at)).toEqual([0, 1_000]);
  const never = connection(() => no());
  await expect(never.until(askedFor(() => never.chain.getBalance(me)))).rejects.toMatchObject({ code: "NETWORK" });
  expect(never.asked).toHaveLength(3);
  const minute = connection(() => no({ "retry-after": "60" }));
  await expect(minute.until(askedFor(() => minute.chain.getBalance(me)))).rejects.toMatchObject({ code: "NETWORK" });
  expect(minute.asked).toHaveLength(1);
  // Without somebody who waits it is one try, as before.
  const own = connection(() => no());
  await expect(own.until(own.chain.getBalance(me))).rejects.toMatchObject({ code: "NETWORK" });
  expect(own.asked).toHaveLength(1);
});

it("approves nothing by asking for a price, and keeps its reads apart from the wallet's own", async () => {
  const { chain, asked, until } = connection(() => undefined);
  await askedFor(async () => {
    expect(currentStep()).toMatchObject({ asked: true });
    expect(currentApproval()).toBeUndefined();
    // Whoever asks inside an approval asks for the approval.
    await approvedSend(() => askedFor(async () => { expect(currentApproval()).toBeDefined(); }));
    expect(currentApproval()).toBeUndefined();
  });
  let left: ReturnType<typeof currentStep>;
  await askedFor(async () => { queueMicrotask(() => setImmediate(() => { left = currentStep(); })); });
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
  expect(left).toBeUndefined();
  const keys = [1, 2, 3].map(n => address(String(n).padStart(32, "1").replace(/0/g, "1")));
  await until(Promise.all([chain.readRawAccount(keys[0]!), askedFor(() => Promise.all([chain.readRawAccount(keys[1]!), chain.readRawAccount(keys[2]!)])),
    pollRead(() => chain.readRawAccount(keys[0]!)), askedFor(() => readFor("display", () => chain.readRawAccount(keys[1]!)))]));
  expect(asked.map(row => row.keys).sort()).toEqual([1, 1, 1, 2]);
});

it("checks a yes every 300 ms on either connection and keeps background confirmations at two seconds", async () => {
  const signer = await generateKeyPairSigner();
  /** How long a transfer takes that the network shows after eight tenths of a second, and how many looks. */
  async function took(host: string, approved: boolean) {
    let looks = 0, sentAt = 0;
    const chain = createRpcChain({ network: "localnet", rpcUrl: `https://${host}`, transport: (async ({ payload }) => {
      const { method, id, params } = payload as { method: string; id: string; params: unknown[] };
      const value = (value: unknown) => ({ context: { slot: 1 }, value });
      const result = method === "simulateTransaction" ? value({ err: null, unitsConsumed: 1_000 }) : method === "getRecentPrioritizationFees" ? []
        : method === "getLatestBlockhash" ? value({ blockhash: "1".repeat(32), lastValidBlockHeight: 150 }) : method === "getEpochInfo" ? { blockHeight: 100 }
        : method === "sendTransaction" ? (sentAt = Date.now(), getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"))))
        : (looks += 1, value([Date.now() - sentAt < 800 ? null : { confirmationStatus: "confirmed", err: null }]));
      return { jsonrpc: "2.0", id, result };
    }) as RpcTransport });
    const send = () => chain.clientFor(signer).send([transferInstruction(signer, signer.address, 1n)]), begun = Date.now();
    await (approved ? approvedSend(send) : send());
    return { ms: Date.now() - begun, looks };
  }
  const [yes, itself, agenc] = await Promise.all([took("rpc.example", true), took("rpc.example", false), took("marketplace.agenc.tech", true)]);
  for (const press of [yes, agenc]) {
    expect(press.looks).toBe(3);
    expect(press.ms).toBeLessThan(1_950);
  }
  expect(itself.looks).toBe(2);
  expect(itself.ms).toBeGreaterThanOrEqual(1_990);
}, 15_000);

it("takes a request of the app for a price or with a yes as something that somebody waits for, and nothing else", async () => {
  const seen: string[] = [], note = (name: string) => async () => { seen.push(`${name} ${currentStep()?.asked === true}`); return {} as never; };
  const folder = mkdtempSync(join(tmpdir(), "prices-")), socketPath = join(folder, "w.sock"), token = "t".repeat(48);
  const wallet = { on: () => () => undefined, quoteTransfer: note("price"), confirmTransfer: note("yes"), overview: note("figures"), reviewRecord: note("terms"), workWatchRetryAt: () => undefined, quoteWork: note("work") };
  const server = await serveWallet({ wallet: wallet as unknown as AgencWallet, socketPath, ownerToken: token, agentExists: () => true });
  const owner = await connectWallet({ socketPath, token }), agent = await connectWallet({ socketPath, token, actAs: "agent_1" });
  try {
    await owner.call("wallet.transferQuote", { kind: "withdraw", asset: "SOL", to: me, amount: { lamports: "1" } });
    await owner.call("wallet.confirmTransfer", { id: "transfer_1" });
    await owner.call("overview", {});
    await owner.call("jobs.reviewRecord", { jobId: "job_1", termsOnly: true });
    await owner.call("work.quote", { agentId: "agent_1", task: me, action: "claim", workWatch: true } as never);
    await agent.call("jobs.reviewRecord", { jobId: "job_1", termsOnly: true });
    expect(seen).toEqual(["price true", "yes true", "figures false", "terms true", "work false", "terms false"]);
  } finally { owner.close(); agent.close(); await server.close(); rmSync(folder, { recursive: true, force: true }); }
});

it.each(["rpc.example", "marketplace.agenc.tech"])("a signed post has the next paced turn ahead of approved reads on %s", async host => {
  const time = clock(), limit = new RpcLimit({ ...rpcLimitFor(host), now: time.now, sleep: time.sleep });
  const calls: string[] = [];
  const ask = (method: string) => limit.run(async () => { calls.push(method); }, { wait: "approved", method });
  // Drain the burst and leave enough reads to wait on both connections.
  const reads = Array.from({ length: 16 }, () => ask("getMultipleAccounts"));
  await new Promise(resolve => setImmediate(resolve));
  const before = calls.length;
  expect(before).toBeLessThan(reads.length);
  await time.until(Promise.all([...reads, ask("sendTransaction")]));
  expect(calls[before]).toBe("sendTransaction");
  expect(calls).toHaveLength(17);
});
