// How many network requests a job done by hand costs, over the genuine connection code. AgenC's own connection gives a wallet
// about one and a half requests a second, so a claim of a hundred requests lasted more than a minute. What a quote and the
// step after it have read is shared. What decides about money is read again right before the signature, and that is held here.
import { afterEach, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { findProtocolConfigPda, findTaskValidationConfigPda, facade, getTaskValidationConfigDecoder, getTaskValidationConfigEncoder, SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET } from "@tetsuo-ai/marketplace-sdk";
import { networkClock } from "./button-network.js";
import { createRpcChain } from "../src/chain.js";
import { allowlist, USDC } from "../src/token.js";
import { eventually, type World } from "./harness.js";
import { limitsFor, openJob, workingWorld } from "./standing-world.js";
import { vmRpc } from "./startup-rpc.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const executor = { argv: [process.execPath, "-e", "", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, byHand: true, timeoutMs: 60_000, envAllowlist: [] };

/** A bot with limits and one open job in USDC, over a connection that writes down what it is asked. */
async function counted(net?: ReturnType<typeof networkClock>) {
  const made = await workingWorld({ earn: { executor, pollIntervalMs: 60_000 } });
  world = made.world;
  const { id, address } = made, { svm } = world.sandbox.market;
  await made.wallet.setLimits(id, await limitsFor(world));
  const { task } = await openJob(world, made.wallet, id, "USDC");
  await made.wallet.close();
  const change = (account: Address, edit: (data: Buffer) => Buffer) => {
    const row = svm.getAccount(account);
    if (!row.exists) throw new Error("There is no such account");
    const data = Uint8Array.from(edit(Buffer.from(row.data)));
    svm.setAccount({ ...row, data, space: BigInt(data.length) });
  };
  // Over a genuine connection the wallet signs only for the revision it was built for.
  change((await findProtocolConfigPda())[0], data => { data.writeUInt16LE(SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET); return data; });
  const rpc = vmRpc(svm);
  rpc.sends.push({ keys: [task as Address] } as never);
  const asked: { method: string; keys: string }[] = [];
  const context = () => ({ slot: Number(svm.getClock().slot) });
  const wallet = world.wallet = await world.reopen({ chain: createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const request = payload as Parameters<typeof rpc.respond>[0];
      await net?.request(request.method);
      asked.push({ method: request.method, keys: JSON.stringify(request.params?.[0] ?? null) });
      const result = request.method === "getEpochInfo" ? { blockHeight: 100, absoluteSlot: context().slot, epoch: 0, slotIndex: 0, slotsInEpoch: 432_000 }
        : request.method === "isBlockhashValid" ? { context: context(), value: true } : rpc.respond(request);
      net?.reply(request.method, request.params?.[0], result);
      return { jsonrpc: "2.0", id: request.id, result } as never;
    } }) });
  await eventually(async () => (await wallet.openWorkFacts(id).catch(() => null))?.open?.length === 1);
  await new Promise(resolve => setTimeout(resolve, 1_500));
  /** What one step asks for, in order. */
  const step = async <T>(work: () => Promise<T>) => { asked.length = 0; const value = await work(); return { value, asked: [...asked] }; };
  return { wallet, id, address, task, step, change, sent: () => rpc.sends.length };
}

it("costs little for the claim and for the delivery, and looks at everything again before it signs", async () => {
  const { wallet, id, address, task, step, sent } = await counted();
  const quote = await step(() => wallet.quoteWork(id, task, "claim", undefined, true));
  const claim = await step(() => wallet.applyWork(id, quote.value.id));
  expect(claim.value).toEqual({ approved: true });
  // 43 and 38 as measured, 100 and 66 before anything was shared. A pass of the worker beside the step adds a few.
  expect(quote.asked.length + claim.asked.length).toBeLessThanOrEqual(50);
  // Others want the same job, so what counts is the way until the claim is sent: what a look will ask for goes out as one request.
  const sentAt = claim.asked.findIndex(row => row.method === "sendTransaction");
  expect(sentAt).toBeGreaterThan(0);
  expect(quote.asked.length + sentAt).toBeLessThanOrEqual(40);
  await eventually(async () => (await wallet.openWork(id)).held?.task === task);
  const { hash } = await wallet.writeWork(id, task, "Salt is a mineral.", true);
  const ready = await step(() => wallet.quoteWork(id, task, "submit", hash, true));
  const delivery = await step(() => wallet.applyWork(id, ready.value.id));
  expect(delivery.value).toEqual({ approved: true });
  expect(ready.asked.length + delivery.asked.length).toBeLessThanOrEqual(46);
  expect(sent()).toBe(3);
  // Between the last look at the program's revision and the blockhash of the transaction.
  const [config] = await findProtocolConfigPda(), [entry] = await allowlist(), [ledger] = await facade.findTokenLedgerPda(task as Address), [validation] = await findTaskValidationConfigPda({ task: task as Address });
  for (const [{ asked }, ...more] of [[claim, entry], [delivery]] as const) {
    const from = asked.findIndex(row => row.method === "getAccountInfo" && row.keys === JSON.stringify(config));
    const last = asked.slice(from, asked.findIndex(row => row.method === "getLatestBlockhash")).map(row => row.keys).join();
    for (const account of [task, USDC, ledger, validation, address, "SysvarC1ock11111111111111111111111111111111", ...more]) expect(last).toContain(account);
  }
}, 90_000);

it("signs nothing when something it read for the quote has changed since", async () => {
  const { wallet, id, task, change, sent } = await counted();
  const quote = await wallet.quoteWork(id, task, "claim", undefined, true);
  const [validation] = await findTaskValidationConfigPda({ task: task as Address });
  // The first check of the claim still goes by what the quote read a moment ago, the last one before the signature does not.
  change(validation, data => {
    const terms = getTaskValidationConfigDecoder().decode(data);
    return Buffer.from(getTaskValidationConfigEncoder().encode({ ...terms, reviewWindowSecs: BigInt(terms.reviewWindowSecs) + 60n }));
  });
  await expect(wallet.applyWork(id, quote.id)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "The job or its quote changed. Review a new quote." });
  expect(sent()).toBe(1);
  await wallet.applyWork(id, (await wallet.quoteWork(id, task, "claim", undefined, true)).id);
  expect(sent()).toBe(2);
}, 90_000);

it.each(["release", "submit"] as const)("times taking a job and %s with 150 ms answers", async action => {
  const net = networkClock(), { wallet, id, task } = await counted(net);
  const claim = await wallet.quoteWork(id, task, "claim", undefined, true);
  expect(await net.press("Take", () => wallet.decideWork(claim.id, true))).toEqual({ approved: true });
  await eventually(async () => (await wallet.openWork(id)).held?.task === task);
  const hash = action === "submit" ? (await wallet.writeWork(id, task, "Salt is a mineral.", true)).hash : undefined;
  const ready = await wallet.quoteWork(id, task, action, hash, true);
  expect(await net.press(action, () => wallet.decideWork(ready.id, true))).toEqual({ approved: true });
}, 90_000);
