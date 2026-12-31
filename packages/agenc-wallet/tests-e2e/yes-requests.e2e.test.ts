// How many network requests a person waits for after a yes, over the genuine connection code. AgenC's own connection gives a wallet
// one and a half requests a second, so a hire that asked 112 times took more than a minute. Each step takes one look at what it
// goes by. Right before each signature everything is read again, and that is held here, too.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  address, blockhash, compileTransaction, getBase58Decoder, getSignatureFromTransaction, decompileTransactionMessage, generateKeyPairSigner, getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder,
  lamports, partiallySignTransaction, type Address,
} from "@solana/kit";
import {
  AgencError, getAuthorityRateLimitEncoder, getProtocolConfigDecoder, getProtocolConfigEncoder,
  facade, findClaimPda, findCreateTaskHumanlessAuthorityRateLimitPda, findCreatorStatsPda, findProtocolConfigPda, findTaskJobSpecPda,
  findModerationConfigPda, findTaskModerationPda, findTaskSubmissionPda, findTaskValidationConfigPda, getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction, getTaskDiscriminatorBytes, getTaskModerationDiscriminatorBytes, getTaskJobSpecDecoder, values,
} from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { approvedSend, askedFor, shownFor, signedRpc } from "../src/approved-send.js";
import { reviewAccounts } from "../src/review.js";
import { creatorRecordCost, FEE_HEADROOM_LAMPORTS, sendDisputeTurnDown } from "../src/market.js";
import { priorityFee, wireBudget } from "../src/priority-fee.js";
import { signingLook, withSigningLook, RENT } from "../src/at-once.js";
import { WalletError } from "../src/errors.js";
import { createRpcChain, SYSTEM_PROGRAM_ADDRESS, type Chain } from "../src/chain.js";
import { parseUsdc } from "../src/client/format.js";
import type { WalletEvent } from "../src/client/protocol.js";
import { PYTH_SOL_USD_ACCOUNT, pythPrice } from "../src/pricing.js";
import type { MarketServices } from "../src/services.js";
import { allowlist, ata, tokenFunds, USDC } from "../src/token.js";
import { pendingDebit } from "../src/child-reservations.js";
import type { StateStore, WalletState } from "../src/store.js";
import { AgencWallet } from "../src/wallet.js";
import { confirmPayout, ownerShown, seedSolPrice } from "./harness.js";
import { startupHire } from "./startup-hire.js";
import { networkClock } from "./button-network.js";
import { vmRpc } from "./startup-rpc.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

const CLOCK = "SysvarC1ock11111111111111111111111111111111";
type Asked = { method: string; keys: string[]; commitment?: string; replace?: boolean };
type Row = Awaited<ReturnType<MarketServices["listServices"]>>[number];

// LiteSVM has just one live hash. Keep signature and program verification
// in the VM, but give each test block its own hash and enforce its lifetime at RPC.
function blocks(ms: number) {
  const start = Date.now(), heights = new Map<string, number>();
  const height = () => Math.floor((Date.now() - start) / ms) + 100;
  const left = (hash: string) => ((heights.get(hash) ?? -Infinity) - height()) * ms;
  const lives = new Map<string, number>();
  const latest = () => {
    const at = height(), hash = blockhash(getBase58Decoder().decode(createHash("sha256").update(String(at)).digest()));
    heights.set(hash, at + 149);
    return { blockhash: hash, lastValidBlockHeight: at + 149 };
  };
  return { latest, height, left, lives };
}

/** A person's wallet beside a marketplace with a service in USDC and one in SOL. It writes down what it is asked for. */
async function market(receipt?: { signature: string; final: boolean }, timing?: Pick<ReturnType<typeof networkClock>, "request" | "reply">, pace?: RpcLimit, chainClock?: ReturnType<typeof blocks>, checkWords?: MarketServices["checkWords"]) {
  const fixture = await startupHire(), { svm, sandbox, table, worker, providerAgent, setBalance } = fixture, { moderator } = sandbox.market;
  seedSolPrice(svm);
  const description = { name: "Salt poem", summary: "A short report." };
  const listingId = new Uint8Array(32).fill(6), specHash = checkWords
    ? (await values.canonicalJobSpecHash(description)).bytes : new Uint8Array(32).fill(7);
  await sandbox.market.clientFor(worker).createServiceListing({ authority: worker, providerAgent, listingId, name: "Salt poem", category: "writing", tags: [],
    specHash, specUri: "agenc://job-spec/sha256/".padEnd(64, "b"), price: 30_000_000n, priceMint: null, requiredCapabilities: 1n, defaultDeadlineSecs: 3600n, maxOpenJobs: 2, operator: SYSTEM_PROGRAM_ADDRESS, operatorFeeBps: 0 });
  const [poem] = await facade.findListingPda({ providerAgent, listingId });
  await moderator.attestListing(poem, specHash);
  const row = { providerAgent, listingVersion: "1", category: "research", summary: "A short report.", description: null, tags: [], inputs: [], outputs: [], terms: [],
    details: "ready" as const, rating: null, ratingCount: 0, jobsDone: 0, deliverySecs: 3600, maxOpenJobs: 2 };
  const services: Row[] = [
    { ...row, listing: fixture.listing, name: "Salt report", mint: USDC, priceLamports: 2_000_000n, operatorFeeBps: 100, operator: fixture.operator, specHashHex: values.bytesToHex(fixture.listingSpecHash) },
    { ...row, listing: poem, name: "Salt poem", priceLamports: 30_000_000n, operatorFeeBps: 0, operator: null, specHashHex: values.bytesToHex(specHash) }];
  if (chainClock) svm.withBlockhashCheck(false);
  const origin = Date.now(), initial = svm.getClock().unixTimestamp;
  const clock = { ahead: 0, now: () => Date.now(), waits: [] as number[], pause: async (ms: number) => {
    if (pace) await pace.sleep(ms);
    else clock.ahead += ms;
  } };
  const rpc = vmRpc(svm), asked: Asked[] = [], context = () => ({ slot: Number(svm.getClock().slot) });
  /** What others ask on this connection is not the wallet's. */
  let rejectUnits = 0, exhaust: boolean | undefined, said: { err: unknown; logs: string[] } | undefined;
  let disconnected = false, missed = 0;
  const limit = pace ?? new RpcLimit({ ratePerSecond: Infinity, burst: 8, now: () => Date.now() + missed });
  let quiet = 0, onRequest: ((request: Asked) => void | Promise<void>) | undefined;
  const aside = async <T>(work: () => Promise<T>) => { quiet++; try { return await work(); } finally { quiet--; } };
  const chain: Chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", limit, rewardLookupTable: { address: table, mint: USDC },
    transport: async ({ payload }) => {
      if (disconnected) { missed += 180_000; throw new Error("Offline"); }
      const request = payload as Parameters<typeof rpc.respond>[0], keys = request.params?.[0];
      const config = request.params?.[1] as { commitment?: string; replaceRecentBlockhash?: boolean } | undefined;
      let expired = false;
      if (chainClock && (request.method === "sendTransaction" || (request.method === "simulateTransaction" && !config?.replaceRecentBlockhash))) {
        const tx = getTransactionDecoder().decode(Buffer.from(String(keys), "base64"));
        const life = chainClock.left(getCompiledTransactionMessageDecoder().decode(tx.messageBytes).lifetimeToken);
        expired = life < 0;
        if (request.method === "sendTransaction") {
          const signature = getSignatureFromTransaction(tx);
          if (!chainClock.lives.has(signature)) chainClock.lives.set(signature, life);
        }
      }
      if (!quiet) {
        const entry = { method: request.method, keys: Array.isArray(keys) ? keys as string[] : [String(keys)],
          ...(request.method === "simulateTransaction" && { replace: config?.replaceRecentBlockhash === true }),
          ...(request.method === "getTransaction" && { commitment: config?.commitment ?? "finalized" }) };
        asked.push(entry);
        await onRequest?.(entry);
        await timing?.request(entry.method);
      }
      // This VM has no ticking clock. Follow the same elapsed time as the wallet and the wire.
      const current = svm.getClock();
      const elapsed = Math.floor((clock.now() + clock.ahead - origin) / 1000);
      if (current.unixTimestamp < initial + BigInt(elapsed)) {
        current.unixTimestamp = initial + BigInt(elapsed);
        svm.setClock(current);
      }
      if (request.method === "sendTransaction" && rpc.failures.size) {
        const signature = getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(String(keys), "base64")));
        if (rpc.failures.has(signature)) return { jsonrpc: "2.0", id: request.id, result: signature } as never;
      }
      if (expired && request.method === "sendTransaction")
        return { jsonrpc: "2.0", id: request.id, error: { code: -32002, message: "Blockhash not found", data: { err: "BlockhashNotFound", logs: [] } } } as never;
      if (request.method === "sendTransaction" && rejectUnits > 0) {
        rejectUnits--;
        return { jsonrpc: "2.0", id: request.id, error: { code: -32002, message: "Simulation failed",
          data: said ?? { err: { InstructionError: [2, exhaust === undefined ? "ComputationalBudgetExceeded" : "ProgramFailedToComplete"] },
            unitsConsumed: wireBudget(getTransactionDecoder().decode(Buffer.from(String(keys), "base64")))!.computeUnitLimit - (exhaust === false ? 1 : 0), logs: [] } } } as never;
      }
      const result = request.method === "getTransaction" && keys === receipt?.signature && !receipt?.final ? null
        : request.method === "getSignatureStatuses" && receipt?.final && Array.isArray(keys) && keys.length === 1 && keys[0] === receipt.signature
          ? { context: context(), value: [{ err: null, confirmationStatus: "finalized" }] }
        : expired ? { context: context(), value: { err: "BlockhashNotFound" } }
        : chainClock && request.method === "getLatestBlockhash" ? { context: context(), value: chainClock.latest() }
        : request.method === "getEpochInfo" ? { blockHeight: chainClock?.height() ?? 100, absoluteSlot: context().slot, epoch: 0, slotIndex: 0, slotsInEpoch: 432_000 }
        : request.method === "isBlockhashValid" ? { context: context(), value: !chainClock || chainClock.left(String(keys)) >= 0 } : rpc.respond(request);
      if (pace && request.method === "simulateTransaction" && config?.replaceRecentBlockhash) {
        Object.assign((result as { value: object }).value, { replacementBlockhash: chainClock?.latest() ?? { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 200 } });
      }
      if (!quiet) timing?.reply(request.method, keys, result);
      return { jsonrpc: "2.0", id: request.id, result } as never;
    } });
  // The moderator has its own connection. Its calls must neither consume a
  // wallet turn nor hide a concurrent wallet request from the counter.
  const moderatorChain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const request = payload as Parameters<typeof rpc.respond>[0];
      return { jsonrpc: "2.0", id: request.id, result: rpc.respond(request) } as never;
    } });
  const dataDir = mkdtempSync(join(tmpdir(), "yes-requests-"));
  const secret = randomBytes(32);
  const open = () => AgencWallet.open({ dataDir, unlockSecret: Buffer.from(secret), chain, prices: pythPrice(chain),
    waitForCreation: async ms => { clock.waits.push(ms); await clock.pause(ms); },
    now: () => clock.now() + clock.ahead, services: { ...sandbox.services,
    ...(checkWords && { checkWords, servicePayload: (hash: string) => hash === values.bytesToHex(specHash) ? description : undefined }),
    trustedModerators: async () => [moderator.address],
    async postChangeRequest(...args) {
      await timing?.request("postNote");
      await sandbox.services.postChangeRequest!(...args);
      await timing?.request("getNote");
    },
    async fetchResult(input) { await timing?.request("result"); return sandbox.services.fetchResult(input); },
    async fetchFile(...args) { await timing?.request("file"); return sandbox.services.fetchFile(...args); },
    async listServices(filters) {
      await timing?.request("listing");
      return services.filter(service => !filters?.listing || service.listing === filters.listing);
    },
    async publishJobSpec(input) { asked.push({ method: "publish", keys: [] }); await timing?.request("publish"); return sandbox.services.publishJobSpec(input); },
    // The approver sizes and prices its transaction by itself, as the genuine one does.
    async attestTask(input) {
      asked.push({ method: "attest", keys: [] });
      await timing?.request("attest");
      const payment = await sandbox.services.attestTask(input);
      if (!payment) return null;
      const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(payment.transaction).messageBytes);
      if (chainClock) Object.assign(message, { lifetimeToken: chainClock.latest().blockhash });
      const body = decompileTransactionMessage(message as Parameters<typeof decompileTransactionMessage>[0]), budget = await moderatorChain.computeBudgetFor!(input.payer, body.instructions);
      const priced = compileTransaction({ ...body, instructions: [getSetComputeUnitLimitInstruction(budget.computeUnitLimit), getSetComputeUnitPriceInstruction(budget.computeUnitPrice), ...body.instructions] } as Parameters<typeof compileTransaction>[0]);
      return { ...payment, transaction: Uint8Array.from(getTransactionEncoder().encode(await partiallySignTransaction([moderator.signer.keyPair], priced))) };
    } } });
  const wallet = await open();
  let current = wallet;
  const restart = async () => {
    await current.close();
    disconnected = false;
    return current = await open();
  };
  close = async () => { await current.close(); rmSync(dataDir, { recursive: true, force: true }); };
  const main = address(wallet.mainAddress);
  sandbox.fund(main, 5_000_000_000n);
  await setBalance(main, 10_000_000n);
  const { id: agentId } = await wallet.createAgent("Buyer");
  /** The requests of one yes, cut after each transaction that goes out. */
  const yes = async <T>(work: () => Promise<T>) => {
    asked.length = 0;
    const value = await work(), steps: Asked[][] = [[]];
    for (const entry of asked) { steps.at(-1)!.push(entry); if (entry.method === "sendTransaction") steps.push([]); }
    return { value, steps, counts: steps.map(step => step.filter(({ method }) => method !== "publish" && method !== "attest").length) };
  };
  const hire = async (currency: "USDC" | "SOL") => (await wallet.hire({ agentId, listing: currency === "USDC" ? fixture.listing : poem, request: "Write a short report on salt water.",
    ...(currency === "USDC" && { expectedMint: USDC, expectedPriceLamports: "2000000" }) }, true)).approval!;
  /** The hired agent hands its work in. */
  const deliver = async (task: Address, sol = false) => aside(async () => {
    const [pointer] = await findTaskJobSpecPda({ task }), spec = getTaskJobSpecDecoder().decode((await chain.readAccount(pointer))!);
    const body = Buffer.from("The report on salt water."), uploader = sandbox.services.resultUploader(worker)!;
    await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
    if (sol) {
      const client = chain.clientFor(worker), work = { task, worker: providerAgent, authority: worker };
      await client.send([await facade.claimTaskWithJobSpec({ ...work, jobSpecHash: Uint8Array.from(spec.jobSpecHash) })]);
      await client.send([await facade.submitTaskResult({ ...work, proofHash: createHash("sha256").update(body).digest(), resultData: new Uint8Array(64).fill(9) })]);
      return;
    }
    await fixture.submit(chain, task, Uint8Array.from(spec.jobSpecHash), createHash("sha256").update(body).digest());
  });
  const journal = () => JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8")) as WalletState;
  const held = () => pendingDebit({ state: journal() } as StateStore, main);
  return { ...fixture, failures: rpc.failures, held, journal, restart, disconnect: () => { disconnected = true; }, chain, sends: rpc.sends, refuse: (n: number, meter?: boolean, reply?: typeof said) => { rejectUnits = n; exhaust = meter; said = reply; }, wallet, main, agentId, asked, clock, yes, hire, deliver, sent: () => rpc.sends.length, on: (check?: typeof onRequest) => { onRequest = check; } };
}

/** The blockhash, fee and final account batches now start together. Never
 * count accounts from before publication or a simulation as the last look. */
const lastLook = (step: Asked[]) => {
  const methods = step.map(({ method }) => method);
  const from = Math.max(methods.lastIndexOf("publish"), methods.lastIndexOf("simulateTransaction"));
  expect(methods.lastIndexOf("getLatestBlockhash")).toBeGreaterThan(from);
  return step.slice(from + 1).filter(({ method }) => /^get(AccountInfo|MultipleAccounts)$/.test(method)).flatMap(({ keys }) => keys);
};

it.each(["post", "hire"])("overlaps the 300 ms word check with the first reads of a %s", async kind => {
  const events: string[] = [];
  const { wallet, hire, yes, on } = await market(undefined, undefined, undefined, undefined, async input => {
    events.push(input.kind);
    await new Promise(resolve => setTimeout(resolve, 300));
    events.push("answer");
    return { specHash: (await values.canonicalJobSpecHash(input.spec)).hex, verdict: "clean" };
  });
  const quote = kind === "post" ? (await wallet.quotePost({ request: "Write one line about salt.", reward: { usdCents: 50 } })).approval! : await hire("SOL");
  expect(events).toEqual([]);
  on(() => { events.push("rpc"); });
  const start = performance.now();
  const { value, steps, counts } = await yes(() => wallet.decideApproval(quote.id, true));
  const requests = steps.flat().filter(c => ["attest", "publish"].includes(c.method)).map(c => c.method);
  const words = events.filter(e => e === "job" || e === "service");
  console.log(kind, "ms", Math.round(performance.now() - start), "Solana", counts.reduce((a,b) => a+b),
    "marketplace", [...words, ...requests].join(" "));
  expect(value.status, value.error ?? "").toBe("waiting");
  expect(words.sort()).toEqual(kind === "post" ? ["job"] : ["job", "service"]);
  expect(events.indexOf("rpc")).toBeLessThan(events.indexOf("answer"));
  expect(events.lastIndexOf("service")).toBeLessThan(events.indexOf("answer"));
  expect(requests).toEqual(["publish", "attest"]);
});

it("a hire in USDC asks little of the network, and looks at everything again before each signature", async () => {
  const { wallet, main, listing, listingSpecHash, sandbox, yes, hire } = await market(), approval = await hire("USDC");
  const { value: job, steps, counts } = await yes(() => wallet.decideApproval(approval.id, true));
  expect(job.status).toBe("waiting");
  // Until the price is in escrow, until the check of the words is paid, until the job is open, and what is left to say so.
  // It was 72, 17, 11 and 12.
  expect(steps).toHaveLength(4);
  for (const [i, most] of [17, 8, 7, 2].entries()) expect(counts[i], `step ${i + 1}: ${steps[i]!.map(entry => entry.method).join(" ")}`).toBeLessThanOrEqual(most);
  // The words are published after the yes was checked and before any money moves.
  const published = steps[0]!.findIndex(({ method }) => method === "publish");
  expect(published).toBeGreaterThan(0);
  expect(published).toBeLessThanOrEqual(6);
  const task = job.task as Address, { book, escrow, vault } = await tokenFunds(task), hash = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount((await findTaskJobSpecPda({ task }))[0]))!).jobSpecHash;
  const own = await Promise.all([ata(main), allowlist().then(([key]) => key), findCreatorStatsPda({ authority: main }).then(([key]) => key), findCreateTaskHumanlessAuthorityRateLimitPda({ creator: main }).then(([key]) => key)]);
  const [config] = await findProtocolConfigPda(), [approved] = await findTaskModerationPda({ task, jobSpecHash: Uint8Array.from(hash), moderator: sandbox.market.moderator.address });
  expect(lastLook(steps[0]!)).toEqual(expect.arrayContaining([main, ...own, USDC, task, escrow, book, vault, RENT, config]));
  // The service, its terms and its approval are read after the words were published. The program holds the hire to them.
  const checked = steps[0]!.slice(published).flatMap(({ keys }) => keys);
  expect(checked).toEqual(expect.arrayContaining([listing, PYTH_SOL_USD_ACCOUNT, CLOCK]));
  expect(listingSpecHash).toHaveLength(32);
  const posting = steps[2]!.slice(0, steps[2]!.findIndex(({ method }) => method === "simulateTransaction")).flatMap(({ keys }) => keys);
  expect(posting).toEqual(expect.arrayContaining([task, approved, RENT, config]));
}, 90_000);

it("a hire in SOL and a posted job ask as little", async () => {
  const { wallet, yes, hire, on } = await market();
  const poem = await hire("SOL");
  let receipts = 0, atHire: number | undefined;
  const off = wallet.on(event => {
    if (event.type === "job" && event.jobId === poem.jobId && event.confirmed?.job.publicationVerified)
      atHire ??= receipts;
  });
  on(({ method }) => { if (method === "getTransaction") receipts++; });
  const bought = await yes(() => wallet.decideApproval(poem.id, true));
  off();
  on();
  expect(atHire).toBe(0);
  expect(receipts).toBeGreaterThan(0);
  expect((await wallet.listActivity()).find(line => line.jobId === poem.jobId && line.kind === "hired")?.amount).toBeTruthy();
  expect(bought.value.status).toBe("waiting");
  for (const [i, most] of [11, 8, 7, 5].entries()) expect(bought.counts[i]).toBeLessThanOrEqual(most);
  const { approval } = await wallet.quotePost({ request: "Write one line about salt.", reward: parseUsdc("1.00")! });
  const posted = await yes(() => wallet.decideApproval(approval!.id, true));
  expect(posted.value.status).toBe("waiting");
  for (const [i, most] of [16, 8, 7, 2].entries()) expect(posted.counts[i]).toBeLessThanOrEqual(most);
}, 90_000);

it("shows what a hire or a posted job costs after few requests, too", async () => {
  const { wallet, yes, hire } = await market();
  // The first time in a run of the wallet two sizes of rent are asked for as well. It was 34.
  const first = await yes(() => hire("USDC")), again = await yes(() => hire("USDC")), sol = await yes(() => hire("SOL"));
  expect([first.counts[0]! <= 9, again.counts[0]! <= 4, sol.counts[0]! <= 5], `${first.counts} ${again.counts} ${sol.counts}`).toEqual([true, true, true]);
  expect(again.value).toMatchObject({ price: { units: "2000000" }, total: first.value.total, fromMain: first.value.fromMain });
  const post = await yes(() => wallet.quotePost({ request: "Write one line about salt.", reward: parseUsdc("1.00")! }));
  expect(post.counts[0]).toBeLessThanOrEqual(3);
}, 90_000);

it.each(["slow", "missing until final"] as const)("reports payment at confirmation with the transaction body %s", async body => {
  const receipt = { signature: "", final: false };
  const { wallet, yes, hire, deliver, on, sent, journal, sends } = await market(receipt);
  const job = await wallet.decideApproval((await hire("USDC")).id, true);
  await deliver(job.task as Address);
  await wallet.getJob(job.id, true);
  const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  const shown = await ownerShown(wallet, job.id, quote!);
  const pay = () => wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, shown);
  const before = sent();
  let time = 0, confirmedAt = -1;
  const answers: { at: number; change: NonNullable<Extract<WalletEvent, { type: "job" }>["confirmed"]> }[] = [];
  const returns: WalletEvent[] = [];
  const off = wallet.on(event => {
    if (event.type === "activity" && event.entry?.jobId === job.id) returns.push(event);
    if (event.type === "job" && event.jobId === job.id && event.confirmed) answers.push({ at: time, change: event.confirmed });
  });
  // The VM confirms at 1.8 s. The node either hangs for 25 s or returns null until finality 13 s later.
  on(({ method, keys }) => {
    if (method === "getSignatureStatuses" && sent() > before && confirmedAt < 0) {
      confirmedAt = time += 1_800;
      receipt.signature = keys[0]!;
    }
    if (method === "getTransaction" && keys[0] === receipt.signature && body === "slow") {
      time += 25_000;
      receipt.final = true;
    }
  });
  const { value, steps } = await yes(pay);
  const replyAt = time;
  on();
  const after = steps[1]!.map(step => step.method);
  expect(value.status).toBe("paid");
  expect(confirmedAt).toBe(1_800);
  const transactions = steps[1]!.filter(step => step.method === "getTransaction" && step.keys[0] === receipt.signature);
  expect(transactions.length).toBeGreaterThan(0);
  expect(transactions.map(step => step.commitment)).toEqual(transactions.map(() => "confirmed"));
  if (body === "slow") {
    expect(replyAt - confirmedAt, after.join(" ")).toBe(25_000);
    expect(after).toEqual(["getSignatureStatuses", "getTransaction", "getSignaturesForAddress"]);
  } else {
    // Missing data is a prompt null. Do not poll for it or wait for finality in approveJob.
    expect(replyAt).toBe(confirmedAt);
    expect(value.operatorPayment).toBeUndefined();
    expect((await wallet.finality([receipt.signature])).rows[0]?.state).toBe("pending");
    time += 13_000;
    receipt.final = true;
    expect((await wallet.finality([receipt.signature])).rows[0]?.state).toBe("finalized");
    const later = await wallet.getJob(job.id, true);
    expect(later.status).toBe("paid");
    expect(later.operatorPayment).toBeDefined();
  }
  expect(answers[0]?.at, after.join(" ")).toBe(confirmedAt);
  expect(answers[0]?.change).toMatchObject({
    job: { id: job.id, status: "paid", canApprove: false, price: { units: "2000000" } },
    buyer: { usdcHeld: { units: "0" }, usdcSpent: { units: "2000000" } },
    activity: { kind: "paid", jobId: job.id, amount: { units: "2000000" } },
  });
  const activity = (await wallet.listActivity()).filter(a => a.jobId === job.id);
  off();
  expect(activity.filter(a => a.kind === "paid")).toHaveLength(1);
  expect(activity.filter(a => a.kind === "tidied" && a.signature === receipt.signature)).toHaveLength(1);
  expect(returns).toMatchObject([{ entry: { kind: "tidied", signature: receipt.signature } }]);
  // A USDC hire also closes after payment. A replay sends neither instruction again.
  await wallet.tick();
  const signatures = journal().jobs[job.id]!.signatures;
  expect(signatures.accept).toBe(receipt.signature);
  expect(signatures.close).toBeTruthy();
  expect(sends.slice(before).map(send => send.signature)).toEqual([receipt.signature, signatures.close]);
  expect((await pay()).status).toBe("paid");
  expect(sent() - before).toBe(2);
});

it.each([["pay", 13, 3], ["change", 11, 2], ["reject", 11, 4]] as const)("a decision about a delivery (%s) asks little, too, and looks at the delivery again before its signature", async (action, most, after) => {
  const { wallet, providerAgent, yes, hire, deliver } = await market();
  const job = await wallet.decideApproval((await hire("USDC")).id, true), task = job.task as Address;
  await deliver(task);
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  // The figures under the delivery come with one request.
  const { value: { quote }, counts: [asked] } = await yes(() => wallet.reviewRecord(job.id, undefined, { termsOnly: true }));
  expect(asked).toBe(1);
  const seen = await ownerShown(wallet, job.id, quote!), review = action === "pay" ? undefined : await wallet.draftReview(job.id, action, "The heading is missing.");
  const events: WalletEvent[] = [];
  const off = wallet.on(event => { if (event.type === "job" && event.confirmed) events.push(event); });
  const { value, steps, counts } = await yes(() => review ? wallet.confirmReview(job.id, review, true) : wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, seen));
  off();
  expect(value.status).toBe({ pay: "paid", change: "changes_requested", reject: "in_review" }[action]);
  expect(events[0]).toMatchObject({ jobId: job.id, confirmed: { job: { status: value.status, canApprove: false } } });
  expect(counts).toHaveLength(2);
  expect(counts[0], steps[0]!.map(entry => entry.method).join(" ")).toBeLessThanOrEqual(most);
  expect(counts[1], steps[1]!.map(entry => entry.method).join(" ")).toBeLessThanOrEqual(after);
  // After the last upload, and before the fee is asked for.
  const [claim] = await findClaimPda({ task, bidder: providerAgent }), [submission] = await findTaskSubmissionPda({ claim }), [config] = await findProtocolConfigPda();
  const before = steps[0]!.slice(0, steps[0]!.findIndex(({ method }) => method === "simulateTransaction")).slice(-3).flatMap(({ keys }) => keys);
  expect(before).toEqual(expect.arrayContaining([task, submission, config]));
}, 90_000);

// Hold all calls that left together until the next answer. Count dependencies, not milliseconds.
async function transferMarket() {
  const now = Date.now;
  let elapsed = 0;
  const time = vi.spyOn(Date, "now").mockImplementation(() => now() + elapsed);
  onTestFinished(() => { time.mockRestore(); });
  const f = await market(undefined, undefined, new RpcLimit({ ratePerSecond: 1000, burst: 8, adaptive: true }));
  const agent = address(f.journal().agents[f.agentId]!.address);
  f.sandbox.fund(agent, 2_000_000_000n);
  await f.setBalance(agent, 4_000_000n);
  elapsed = 61_000; // Let the clock and the price read at agent creation expire.
  const rounds: string[][] = [];
  let reply: Promise<void> | undefined;
  f.asked.length = 0;
  f.on(({ method }) => {
    if (!reply) {
      rounds.push([]);
      reply = new Promise(resolve => setTimeout(() => { reply = undefined; resolve(); }, 10));
    }
    rounds.at(-1)!.push(method);
    return reply;
  });
  return { ...f, rounds, agent, outside: address("11111111111111111111111111111113") };
}

it.each((["fund", "reclaim", "withdraw", "agent withdrawal"] as const).flatMap(kind =>
  (["fixed", "all", "USDC"] as const).map(asset => ({ kind, asset }))))("quotes $kind ($asset) in two rounds with the same amounts", async ({ kind, asset }) => {
  const { main, agent, agentId, outside, rounds, wallet, asked } = await transferMarket();
  const target = kind === "agent withdrawal" ? { kind: "withdraw" as const, to: outside, agentId }
    : kind === "withdraw" ? { kind, to: outside } : { kind, agentId };
  const from = kind === "fund" || kind === "withdraw" ? main : agent;
  const to = kind === "fund" ? agent : kind === "reclaim" ? main : outside;
  const q = await wallet.quoteTransfer(asset === "USDC"
    ? { ...target, asset, amount: { units: "1000000" } }
    : { ...target, asset: "SOL", amount: asset === "all" ? "all" : { usdCents: 5000 } });
  const sol = from === main ? 5_000_000_000 : 2_000_000_000;
  expect(q).toMatchObject({ payer: from, recipient: to });
  if (asset === "USDC") {
    const rent = to === outside ? 2_039_280 : 0;
    const fee = kind === "reclaim" ? 10026 : rent ? 5044 : 5026;
    const payer = kind === "reclaim" ? main : from;
    expect(q).toMatchObject({ feePayer: payer, createRecipientAccount: !!rent, rent: { lamports: String(rent) },
      fee: { lamports: String(fee) }, credit: { units: "1000000" }, retained: { units: from === main ? "9000000" : "3000000" },
      maximumDebit: { lamports: String(fee + rent) }, retainedSol: { lamports: String((payer === main ? 5_000_000_000 : sol) - fee - rent) } });
    expect(asked.find(a => a.method === "getRecentPrioritizationFees")?.keys.sort()).toEqual([payer, await ata(from), await ata(to)].sort());
  } else {
    const credit = asset === "fixed" ? 500_000_000 : sol - 5026 - (kind === "reclaim" ? 0 : 2_985_160);
    expect(q).toMatchObject({ fee: { lamports: "5026" }, credit: { lamports: String(credit) },
      retained: { lamports: String(sol - credit - 5026) }, maximumDebit: { lamports: String(credit + 5026) } });
    expect(asked.find(a => a.method === "getRecentPrioritizationFees")?.keys.sort()).toEqual([from, to].sort());
  }
  expect(rounds.map(row => row.sort())).toEqual([["getMultipleAccounts", "getRecentPrioritizationFees"], ["simulateTransaction"]]);
  expect(asked.find(a => a.method === "getMultipleAccounts")?.keys).toEqual(expect.arrayContaining([from, to, CLOCK, RENT, PYTH_SOL_USD_ACCOUNT]));
});

it("checks a new recipient, insufficient funds and a change after the transfer quote", async () => {
  const { main, wallet, outside, sandbox, sent, rounds } = await transferMarket();
  const request = { kind: "withdraw", to: outside, asset: "SOL" } as const;
  await expect(wallet.quoteTransfer({ ...request, amount: { lamports: "1" } })).rejects.toThrow(/first payment/);
  await expect(wallet.quoteTransfer({ ...request, amount: { usdCents: 60000 } })).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  expect(rounds.flat()).not.toContain("simulateTransaction");
  rounds.length = 0;
  const quote = await wallet.quoteTransfer({ ...request, amount: { lamports: "10000000" } });
  expect.soft(rounds).toHaveLength(2);
  const account = sandbox.market.svm.getAccount(main);
  if (!account.exists) throw Error("Missing payer");
  sandbox.market.svm.setAccount({ ...account, lamports: lamports(account.lamports - 1n) });
  await expect(wallet.confirmTransfer(quote.id)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(sent()).toBe(0);
  sandbox.fund(main, 2n);
  expect((await wallet.confirmTransfer(quote.id)).state).toBe("confirmed");
  expect(sandbox.market.svm.getBalance(outside)).toBe(10_000_000n);
  expect(sent()).toBe(1);
});

it("refuses a dollar transfer without a price in the first round", async () => {
  const { wallet, outside, svm, rounds } = await transferMarket();
  const price = svm.getAccount(PYTH_SOL_USD_ACCOUNT);
  if (!price.exists) throw Error("Price account missing");
  svm.setAccount({ ...price, data: new Uint8Array(price.data.length) });
  await expect(wallet.quoteTransfer({ kind: "withdraw", to: outside, amount: { usdCents: 5000 } }))
    .rejects.toMatchObject({ code: "NETWORK", message: "Dollar prices are not available right now. Try again in a moment." });
  expect(rounds).toHaveLength(1);
});

it("money sent out and a cancel ask little, too", async () => {
  const { wallet, main, yes, hire } = await market(), { address: to } = await generateKeyPairSigner();
  for (const amount of [{ asset: "USDC", amount: { units: "1000000" } }, { asset: "SOL", amount: { lamports: "20000000" } }] as const) {
    const quote = await wallet.quoteTransfer({ kind: "withdraw", to, ...amount }), out = await yes(() => wallet.confirmTransfer(quote.id));
    expect(out.value.state).toBe("confirmed");
    for (const [i, most] of [amount.asset === "SOL" ? 8 : 7, 1].entries()) expect(out.counts[i]).toBeLessThanOrEqual(most);
  }
  const changes: WalletEvent[] = [];
  const off = wallet.on(event => { if (event.type === "job" && event.confirmed) changes.push(event); });
  const job = await wallet.decideApproval((await hire("USDC")).id, true);
  await wallet.getJob(job.id, true);
  const cancelled = await yes(() => wallet.refundJob(job.id, true));
  off();
  expect(changes).toMatchObject([
    { jobId: job.id, confirmed: { job: { status: "waiting", publicationVerified: true }, buyer: { usdcHeld: { units: "2000000" } } } },
    { jobId: job.id, confirmed: { job: { status: "refunded", canRefund: false }, buyer: { usdcHeld: { units: "0" } } } },
  ]);
  expect(cancelled.value.status).toBe("refunded");
  for (const [i, most] of [10, 2].entries()) expect(cancelled.counts[i]).toBeLessThanOrEqual(most);
  // Everything that decides about the refund is read again after its fee was asked for.
  expect(lastLook(cancelled.steps[0]!)).toEqual(expect.arrayContaining([main, RENT, (await findCreatorStatsPda({ authority: main }))[0], (await findProtocolConfigPda())[0]]));
}, 90_000);

it("goes before what only refreshes the window, which then shows what is left after it", async () => {
  const { wallet, yes, hire, on } = await market(), approval = await hire("USDC"), alone = 34;
  const seen: Promise<string | undefined>[] = [];
  // Each time a transaction goes out the window asks for its figures again.
  on(({ method }) => { if (method === "sendTransaction") seen.push(wallet.overview({ fresh: true }).then(({ main }) => main.usdcBalance?.units)); });
  const { value, counts } = await yes(() => wallet.decideApproval(approval.id, true));
  expect(value.status).toBe("waiting");
  expect(counts.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(alone);
  expect(seen).toHaveLength(3);
  expect(await Promise.all(seen)).toEqual(["8000000", "8000000", "8000000"]);
}, 90_000);

it.each(["money", "rent"])("signs nothing when the %s changed after the checks", async what => {
  const { wallet, svm, main, setBalance, balance, hire, on, sent } = await market();
  const change = async () => {
    if (what === "money") return setBalance(main, 1_000_000n);
    const rent = svm.getRent();
    rent.lamportsPerByteYear += 1n;
    svm.setRent(rent);
  };
  const approval = await hire("USDC");
  // The fee is asked for after every check has passed. What changes then, only the last look can see.
  on(async ({ method }) => { if (method === "getRecentPrioritizationFees") { on(); await change(); } });
  // A changed rent now fails the quote check before the write-ahead send marker.
  expect((await wallet.decideApproval(approval.id, true)).status).toBe(what === "rent" ? "failed" : "starting");
  expect(sent()).toBe(0);
  expect(await balance(main)).toBe(what === "money" ? 1_000_000n : 10_000_000n);
}, 90_000);

it("the prices of a list share one look at the network, and take one more after the first post", async () => {
  const { wallet, asked, clock } = await market();
  const row = (i: number) => ({ request: `Request number ${i}.`, reward: i % 2 ? parseUsdc("1")! : { usdCents: 50 }, reviewWindowSecs: 86_400 });
  /** As the app asks for them: one after the other, each with a key of its own. */
  const prices = async (from: number, pass: string) => {
    asked.length = 0;
    const quotes = [];
    for (let i = from; i < 12; i++) quotes.push((await wallet.quotePost({ ...row(i), idempotencyKey: `${pass}-${i}` })).approval!);
    // It was 5 for each price, and 3 in USDC.
    expect(asked.length, asked.map(entry => entry.method).join(" ")).toBeLessThanOrEqual(4);
    return quotes;
  };
  const first = await prices(0, "before"), record = BigInt(first[0]!.firstRecordRent!.lamports);
  expect(record).toBeGreaterThan(0n);
  // The same key gives the same price, without a look.
  asked.length = 0;
  expect((await wallet.quotePost({ ...row(3), idempotencyKey: "before-3" })).approval!.id).toBe(first[3]!.id);
  expect(asked).toEqual([]);
  // Ten seconds later a price goes by a new look.
  clock.ahead = 10_000;
  await wallet.quotePost(row(0));
  expect(asked.length).toBeGreaterThan(0);
  expect((await wallet.decideApproval(first[0]!.id, true)).status).toBe("waiting");
  // The first request made the person's record on the marketplace. The others cost exactly that much less.
  const second = await prices(1, "after");
  for (const [i, quote] of second.entries()) {
    expect(quote.firstRecordRent).toBeUndefined();
    expect(BigInt(quote.total!.lamports)).toBe(BigInt(first[i + 1]!.total!.lamports) - record);
    expect(quote.price).toEqual(first[i + 1]!.price);
  }
  for (const quote of second.slice(0, 2)) expect((await wallet.decideApproval(quote.id, true)).status).toBe("waiting");
});

it("a price never misses money that came in since the last one", async () => {
  const { wallet, main, sandbox, setBalance } = await market();
  const price = (request: string, reward: Parameters<typeof wallet.quotePost>[0]["reward"]) => wallet.quotePost({ request, reward, reviewWindowSecs: 86_400 });
  await price("A small one.", { usdCents: 50 });
  // 100 dollars at 100 dollars for a SOL, and 5 SOL are there.
  sandbox.fund(main, 200_000_000_000n);
  expect((await price("A dear one.", { usdCents: 100_000 })).approval).not.toBeNull();
  await setBalance(main, 50_000_000n);
  expect((await price("One in USDC.", parseUsdc("40")!)).approval).not.toBeNull();
  await expect(price("Too dear.", parseUsdc("60")!)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
});

it("sends a post, cancellation, hire and payment promptly with 150 ms answers", async () => {
  const net = networkClock();
  const { wallet, hire, deliver } = await market(undefined, net);
  const post = (await wallet.quotePost({ request: "Write a short report on salt water.", reward: { usdCents: 50 } })).approval!;
  const posted = await net.press("Post", () => wallet.decideApproval(post.id, true));
  expect(posted.status).toBe("waiting");
  await wallet.getJob(posted.id, true);
  expect((await net.press("Cancel", () => wallet.refundJob(posted.id, true))).status).toBe("refunded");
  const order = await hire("USDC");
  const job = await net.press("Hire", () => wallet.decideApproval(order.id, true));
  expect(job.status).toBe("waiting");
  await deliver(job.task as Address);
  await wallet.getJob(job.id, true);
  const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  const shown = await ownerShown(wallet, job.id, quote!);
  const paid = await net.press("Pay", () => wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, shown));
  expect(paid.status).toBe("paid");
}, 90_000);

it.each((["SOL", "USDC"] as const).flatMap(currency =>
  (["approve", "change", "reject"] as const).map(action => ({ currency, action }))))(
  "keeps room for unlucky account bumps on approved $currency steps including $action", async ({ currency, action }) => {
    const { wallet, hire, deliver, sends, worker, chain, providerAgent } = await market();
    const sol = currency === "SOL";
    function check(name: string, offset = 1) {
      const { tx, units } = sends.at(-offset)!;
      const budget = wireBudget(tx)!;
      console.log("units", currency, name, units, budget.computeUnitLimit, Number(budget.computeUnitPrice));
      expect.soft(units, name).toBeLessThanOrEqual(budget.computeUnitLimit * 0.7);
      expect.soft(budget.computeUnitLimit, name).toBeLessThan(1_400_000);
      expect.soft(budget.computeUnitPrice, name).toBeGreaterThanOrEqual(20_000n);
      expect.soft(priorityFee(budget), name).toBeLessThanOrEqual(50_000n);
    }
    if (action === "approve") {
      const q = (await wallet.quotePost({ request: "A report on the sea.", reward: sol ? { usdCents: 50 } : parseUsdc("1")! })).approval!;
      const post = await wallet.decideApproval(q.id, true);
      expect(post.status).toBe("waiting");
      check("request", 3);
      check("activate");
      await wallet.getJob(post.id, true);
      expect((await wallet.refundJob(post.id, true)).status).toBe("refunded");
      check("cancel");
    }
    const job = await wallet.decideApproval((await hire(currency)).id, true);
    expect(job.status).toBe("waiting");
    check("hire", 3);
    const task = job.task as Address;
    await deliver(task, sol);
    await wallet.getJob(job.id, true);
    const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
    if (action === "approve") await wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, await ownerShown(wallet, job.id, quote!));
    else await wallet.confirmReview(job.id, await wallet.draftReview(job.id, action, "It needs a heading."), true);
    check(action);
    if (action === "reject") await approvedSend(async () => {
      const look = await signingLook(chain, [...await reviewAccounts(task, providerAgent, worker.address),
        (await findProtocolConfigPda())[0], providerAgent, await ata(worker.address)], worker.address, task);
      await withSigningLook(look, "dispute", () => sendDisputeTurnDown(look, worker, task, providerAgent));
      check("dispute");
    });
  }, 60_000);

it.each([undefined, true])("takes a fresh look and signs once more only on a compute preflight refusal (loader %s)", async meter => {
  const { wallet, hire, refuse, sends, yes } = await market();
  const approval = await hire("USDC");
  refuse(1, meter);
  const { value, steps } = await yes(() => wallet.decideApproval(approval.id, true));
  expect(value.status).toBe("waiting");
  expect(steps).toHaveLength(5);
  expect(steps[1]!.map(row => row.method)).toEqual(expect.arrayContaining(["getLatestBlockhash", "getMultipleAccounts", "getRecentPrioritizationFees"]));
  expect(sends).toHaveLength(3);
  expect(wireBudget(sends[0]!.tx)?.computeUnitLimit).toBe(1_400_000);
});

it("checks the same delivery again when the node refused the payment for units", async () => {
  const { wallet, hire, deliver, refuse, sends, yes } = await market();
  const job = await wallet.decideApproval((await hire("USDC")).id, true);
  await deliver(job.task as Address);
  await wallet.getJob(job.id, true);
  const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  const shown = await ownerShown(wallet, job.id, quote!);
  const before = sends.length;
  refuse(1);
  const { value, steps } = await yes(() => wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, shown));
  expect(steps).toHaveLength(3);
  expect(steps[1]!.flatMap(call => call.keys)).toContain(job.task);
  expect(value.status).toBe("paid");
  expect(sends.length - before).toBe(1);
  expect(wireBudget(sends.at(-1)!.tx)?.computeUnitLimit).toBe(1_400_000);
});
it("answers each funding signature once and waits for the first confirmation before the second creation", async () => {
  const { wallet, on, sent, journal, clock } = await market();
  const post = async (request: string) => (await wallet.quotePost({ request, reward: { usdCents: 50 } })).approval!;
  // Pay for the shared posting record once.
  await wallet.decideApproval((await post("A short poem about the hills.")).id, true);
  const a = await post("Write about the sea."), b = await post("Write about the moon.");
  const now = Date.now();
  clock.now = () => now;
  const submissions: string[] = [];
  wallet.on(e => { if (e.type === "job" && e.submitted) submissions.push(e.submitted.id); });
  let unblock!: () => void, polling!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const firstLook = new Promise<void>(resolve => { polling = resolve; });
  const before = sent();
  on(async ({ method }) => { if (method === "getSignatureStatuses") { polling(); await blocked; } });
  const first = wallet.decideApproval(a.id, true);
  await firstLook;
  const second = wallet.decideApproval(b.id, true);
  try {
    await expect.poll(() => journal().jobs[b.jobId]?.phase).toBe("hiring");
    expect(sent() - before).toBe(1);
    expect(submissions).toEqual([a.id]);
  } finally {
    unblock();
    await Promise.allSettled([first, second]);
  }
  expect((await first).status).toBe("waiting");
  expect((await second).status).toBe("waiting");
  expect(submissions).toEqual([a.id, b.id]);
  expect(clock.waits.at(-1)).toBe(2_000);
});

it.each([[1, false, 1], [2, true, 2]] as const)("limits a loader refusal to one extra attempt only at the ceiling (%i)", async (count, meter, attempts) => {
  const { wallet, hire, refuse, sends, yes, held, restart } = await market();
  const approval = await hire("USDC");
  refuse(count, meter);
  const { steps } = await yes(() => wallet.decideApproval(approval.id, true));
  expect(steps.length - 1).toBe(attempts);
  expect(sends).toHaveLength(0);
  await restart();
  expect(held()).toEqual({ sol: 0n, usdc: 0n });
});

it.each([
  ["The marketplace did not accept the order. Nothing was spent.", { err: { InstructionError: [2, { Custom: 6054 }] }, logs: ["Program log: refused"] }],
  ["There was not enough money for the order. Nothing was spent.", { err: { InstructionError: [2, { Custom: 1 }] }, logs: ["Transfer: insufficient lamports 1000, need 9000"] }],
  ["There was not enough money for the order. Nothing was spent.", { err: "InsufficientFundsForFee", logs: [] }],
  ["The order did not reach the marketplace. Nothing was spent.", { err: "BlockhashNotFound", logs: [] }],
])("a refused order says why: %s", async (words, reply) => {
  const { wallet, hire, refuse, sends, held } = await market();
  const approval = await hire("USDC");
  refuse(1, false, reply);
  await wallet.decideApproval(approval.id, true).catch(() => undefined);
  expect((await wallet.listJobs({ role: "buying" }, true))[0]).toMatchObject({ status: "failed", statusText: words });
  expect(sends).toHaveLength(0);
  expect(held()).toEqual({ sol: 0n, usdc: 0n });
});

it.each([
  ["approval", 2, false], ["activate", 3, false], ["cancel", 4, false], ["review", 4, false], ["rating", 5, false],
  ["activate", 3, true], ["cancel", 4, true], ["review", 4, true],
] as const)("releases a direct preflight refusal of %s through restart (send %i, retry %s)", async (step, at, retry) => {
  const { wallet, hire, deliver, refuse, held, restart, on } = await market();
  const offer = await hire(step === "rating" ? "SOL" : "USDC");
  let sent = 0;
  on(request => {
    if (request.method !== "sendTransaction" || ++sent < at) return;
    expect.soft(held().sol).toBeGreaterThan(0n);
    if (sent === at) refuse(retry ? 2 : 1, retry);
  });
  const job = await wallet.decideApproval(offer.id, true);
  if (step === "cancel") await wallet.refundJob(job.id, true).catch(() => undefined);
  if (step === "review" || step === "rating") {
    await deliver(job.task as Address, step === "rating");
    await wallet.getJob(job.id, true);
    const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
    const shown = await ownerShown(wallet, job.id, quote!);
    await wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, shown).catch(() => undefined);
    if (step === "rating") {
      await wallet.getJob(job.id, true);
      const rating = await wallet.quoteRating(job.id, 4, true);
      await expect(wallet.rateJob(job.id, 4, true, undefined, rating.id)).rejects.toThrow();
    }
  }
  expect(sent).toBe(at + Number(retry));
  await restart();
  expect(held()).toEqual({ sol: 0n, usdc: 0n });
});

it("releases the first preflight refusal of a withdrawal through restart", async () => {
  const { wallet, refuse, held, restart, on } = await market();
  const to = (await generateKeyPairSigner()).address;
  const quote = await wallet.quoteTransfer({ kind: "withdraw", asset: "USDC", to, amount: { units: "1000000" } });
  refuse(1, false);
  const outcome = await wallet.confirmTransfer(quote.id);
  const reopened = await restart();
  expect(held()).toEqual({ sol: 0n, usdc: 0n });
  expect(outcome.state).toBe("failed");

  // A refusal of a saved copy proves nothing about its first dispatch.
  const next = await reopened.quoteTransfer({ kind: "withdraw", asset: "USDC", to, amount: { units: "1000000" } });
  let sends = 0;
  on(request => {
    if (request.method === "sendTransaction" && ++sends === 1) throw new Error("Missing answer");
  });
  const pending = await reopened.confirmTransfer(next.id);
  expect(pending.state).toBe("pending");
  const again = await restart();
  refuse(1, false);
  expect(await again.confirmTransfer(next.id)).toMatchObject({ state: "pending", signature: pending.signature });
  expect(sends).toBe(2);
  expect(held().usdc).toBe(1_000_000n);
});

it("after opening the form, prices a hire and post in one round", async () => {
  const net = networkClock();
  const { wallet, hire, listing, providerAgent } = await market(undefined, net);
  await wallet.prepareHire(listing, "1", providerAgent);
  await net.quiet();
  expect((await net.quote("Hire quote", () => hire("USDC"))).price.units).toBe("2000000");
  expect((await net.quote("Post quote", () => wallet.quotePost({ request: "Salt report", reward: parseUsdc("1")! }))).approval).toBeTruthy();
});

it("recovers a post closed at the send without a second payment", async () => {
  const { wallet, restart, disconnect, sent } = await market();
  const post = (await wallet.quotePost({ request: "Write about the sea.", reward: { usdCents: 50 } })).approval!;
  let closing: Promise<void> | undefined;
  wallet.on(event => {
    if (event.type !== "job" || event.submitted?.id !== post.id) return;
    disconnect();
    closing = wallet.close();
  });
  await wallet.decideApproval(post.id, true).catch(() => undefined);
  expect(closing).toBeDefined();
  await closing;
  expect(sent()).toBe(1);
  const reopened = await restart();
  await reopened.tick();
  expect((await reopened.getJob(post.jobId, true)).status).toBe("waiting");
  expect(sent()).toBe(3);
});

it("counts a submitted USDC debit when the second yes sees the balance before it", async () => {
  const { wallet, on, sent, main, setBalance } = await market();
  const setup = await wallet.quotePost({ request: "Write about the wind.", reward: { usdCents: 50 } });
  await wallet.decideApproval(setup.approval!.id, true);
  const before = sent();
  await setBalance(main, 2_500_000n);
  const post = async (request: string) => (await wallet.quotePost({ request, reward: { mint: USDC, decimals: 6, units: "2000000" } })).approval!;
  const a = await post("Write about the sea."), b = await post("Write about the moon.");
  let release!: () => void, polling!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), checking = new Promise<void>(resolve => { polling = resolve; });
  on(async ({ method }) => { if (method === "getSignatureStatuses") { polling(); await gate; } });
  const first = wallet.decideApproval(a.id, true);
  await checking;
  try {
    await setBalance(main, 2_500_000n);
    let answered = false;
    const second = wallet.decideApproval(b.id, true).catch(() => undefined).finally(() => { answered = true; });
    await expect.poll(() => answered || sent() > before + 1, { timeout: 1500 }).toBe(true);
    expect(sent() - before).toBe(1);
    expect((await second)?.status).not.toBe("waiting");
  } finally {
    release();
    await first;
  }
});

it.each(["change", "reject", "rate"] as const)("times %s with 150 ms answers", async action => {
  const net = networkClock();
  const { wallet, hire, deliver, chain, worker, providerAgent } = await market(undefined, net);
  const sol = action === "rate";
  const job = await wallet.decideApproval((await hire(sol ? "SOL" : "USDC")).id, true), task = job.task as Address;
  await deliver(task, sol);
  await wallet.getJob(job.id, true);
  const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  const seen = await ownerShown(wallet, job.id, quote!);
  if (action === "rate") {
    await wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, seen);
    await wallet.getJob(job.id, true);
    const rating = await wallet.quoteRating(job.id, 4, true);
    expect((await net.press("Rate", () => wallet.rateJob(job.id, 4, true, undefined, rating.id))).rating).toBe(4);
    return;
  }
  const review = await wallet.draftReview(job.id, action, "It needs a heading.");
  const answer = await net.press(action, () => wallet.confirmReview(job.id, review, true));
  expect(answer.status).toBe(action === "change" ? "changes_requested" : "in_review");
  if (action === "reject") await net.press("Dispute", () => approvedSend(async () => {
    if (!chain.prepareSigning) {
      await sendDisputeTurnDown(chain, worker, task, providerAgent);
      return;
    }
    const accounts = [...await reviewAccounts(task, providerAgent, worker.address),
      (await findProtocolConfigPda())[0], providerAgent, await ata(worker.address)];
    const look = await signingLook(chain, accounts, worker.address, task);
    await withSigningLook(look, "dispute", () => sendDisputeTurnDown(look, worker, task, providerAgent));
  }));
});

it("times sending money out with 150 ms answers", async () => {
  const net = networkClock(), { wallet } = await market(undefined, net), { address: to } = await generateKeyPairSigner();
  for (const amount of [{ asset: "USDC", amount: { units: "1000000" } }, { asset: "SOL", amount: { lamports: "20000000" } }] as const) {
    const quote = await wallet.quoteTransfer({ kind: "withdraw", to, ...amount });
    const result = await net.press("Send " + amount.asset, () => wallet.confirmTransfer(quote.id));
    expect(result.state).toBe("confirmed");
  }
});

it("keeps the first signed withdrawal pending when its 503 retry gets BlockhashNotFound", async () => {
  const { SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } = await import("@solana/kit");
  const timing = networkClock();
  let hide = false;
  timing.reply = (method, _, result) => {
    if (method === "sendTransaction" && !hide) {
      hide = true;
      throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
        { statusCode: 503, message: "No answer", headers: new Headers() } as never);
    }
    if (hide && method === "getSignatureStatuses") (result as { value: unknown[] }).value.fill(null);
  };
  const f = await market(undefined, timing);
  const to = (await generateKeyPairSigner()).address;
  const quote = await f.wallet.quoteTransfer({ kind: "withdraw", asset: "SOL", to, amount: { lamports: "20000000" } });
  const wires: string[] = [];
  f.on(({ method, keys }) => {
    if (method !== "sendTransaction") return;
    wires.push(keys[0]!);
    if (wires.length === 2) f.refuse(1, false, { err: "BlockhashNotFound", logs: [] });
  });
  const sent = await f.wallet.confirmTransfer(quote.id);
  expect(wires).toEqual([wires[0], wires[0]]);
  expect(f.svm.getBalance(to)).toBe(20_000_000n);
  expect.soft(sent.state).toBe("pending");
  expect.soft(f.held().sol).toBe(BigInt(quote.maximumDebit.lamports));
  hide = false;
  const wallet = await f.restart();
  expect(await wallet.operationOutcome(quote.id)).toMatchObject({ state: "confirmed", signature: sent.signature });
  expect(f.held().sol).toBe(0n);
});

it("retry signed transfer cannot sign a replacement quote", async () => {
  const { moneyHandlers } = await import("../src/money-handlers.js");
  const f = await market();
  const to = (await generateKeyPairSigner()).address;
  const request = { kind: "withdraw", asset: "SOL", to, amount: { lamports: "20000000" } } as const;
  const confirm = moneyHandlers(f.wallet)["wallet.confirmTransfer"];
  const owner = { role: "owner", agentId: null } as const;
  const first = await f.wallet.quoteTransfer(request);
  const sent = await confirm({ id: first.id }, owner);
  const next = await f.wallet.quoteTransfer(request);
  await expect(confirm({ id: next.id, retry: true }, owner)).rejects.toThrow("This transfer was never sent. Review a new quote.");
  await expect(confirm({ id: "absent", retry: true }, owner)).rejects.toThrow("This transfer was never sent. Review a new quote.");
  expect((await confirm({ id: first.id, retry: true }, owner)).signature).toBe(sent.signature);
  expect(f.svm.getBalance(to)).toBe(20_000_000n);
  expect(f.sent()).toBe(1);
});

it.each(["Post", "Hire"])("keeps the approved publication costs of a funded %s through each remaining signature", async kind => {
  const { getTaskModerationSize } = await import("@tetsuo-ai/marketplace-sdk");
  const { TASK_JOB_SPEC_SPACE } = await import("../src/market.js");
  const { approvalFeeLimit } = await import("../src/approval.js");
  const timing = networkClock();
  let start!: () => void, finish!: () => void;
  const reached = new Promise<void>(resolve => { start = resolve; }), gate = new Promise<void>(resolve => { finish = resolve; });
  timing.request = async method => { if (method === "attest") { start(); await gate; } };
  const f = await market(undefined, timing);
  const quote = kind === "Post"
    ? (await f.wallet.quotePost({ request: "Write about the sea.", reward: parseUsdc("2")! })).approval!
    : await f.hire("USDC");
  const activate = f.svm.minimumBalanceForRentExemption(BigInt(TASK_JOB_SPEC_SPACE)) + f.chain.transferFeeLamports;
  const both = activate + f.svm.minimumBalanceForRentExemption(BigInt(getTaskModerationSize())) + approvalFeeLimit(f.chain);
  const holds: bigint[] = [];
  f.on(({ method }) => { if (method === "sendTransaction") holds.push(f.held().sol); });
  const first = f.wallet.decideApproval(quote.id, true);
  try {
    await Promise.race([reached, first.then(() => { throw Error("No moderation request"); })]);
    expect.soft(f.held()).toEqual({ sol: both, usdc: 0n });
    const to = (await generateKeyPairSigner()).address;
    const amount = f.svm.getBalance(f.main)! - f.svm.minimumBalanceForRentExemption(0n) - 25_000n;
    await expect(f.wallet.quoteTransfer({ kind: "withdraw", asset: "SOL", to, amount: { lamports: String(amount) } }))
      .rejects.toThrow();
  } finally { finish(); await first; }
  expect((await first).status).toBe("waiting");
  expect(holds.slice(1)).toEqual([both, activate]);
  expect(f.held()).toEqual({ sol: 0n, usdc: 0n });
});

it("counts a pending agent top-up once across both journals and restart", async () => {
  const f = await market();
  const account = f.svm.getAccount(f.main);
  if (!account.exists) throw Error("Main account missing");
  f.svm.setAccount({ ...account, address: f.main, lamports: lamports(65_000_000n) });
  f.on(({ method }) => { if (method === "sendTransaction") throw Error("Missing answer"); });
  await f.wallet.setBudget(f.agentId, 500);
  f.on();
  const state = f.journal(), op = Object.values(state.moneyOperations!)[0]!;
  expect(op).toMatchObject({ kind: "fund", payer: f.main, state: "pending" });
  expect(state.agents[f.agentId]!.earn.pendingListingSends?.[0]?.signature).toBe(op.receipt.signature);
  const spend = { sol: BigInt(op.amount) + BigInt(op.fee), usdc: 0n };
  expect.soft(f.held()).toEqual(spend);
  expect(pendingDebit({ state } as StateStore, address(op.recipient)).sol).toBe(0n);
  const next = await f.restart();
  expect.soft(f.held()).toEqual(spend);
  await expect(next.quotePost({ request: "A new request.", reward: { usdCents: 100 } })).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  expect(f.sent()).toBe(0);
});

it("checks sponsored USDC returns against Main's open debits at quote and signature", async () => {
  const f = await market();
  await f.setBalance(address(f.journal().agents[f.agentId]!.address), 2_000_000n);
  const post = () => f.wallet.quotePost({ request: "Write about rain.", reward: { usdCents: 50 } });
  const held = BigInt((await post()).approval!.fromMain!.lamports) + 200_000n;
  const balance = held + f.svm.minimumBalanceForRentExemption(0n);
  const account = f.svm.getAccount(f.main);
  if (!account.exists) throw Error("Main account missing");
  f.svm.setAccount({ ...account, address: f.main, lamports: lamports(balance) });
  const quote = () => f.wallet.quoteTransfer({ kind: "reclaim", asset: "USDC", agentId: f.agentId, amount: { units: "1000000" } });
  const earlier = await quote();
  const approval = (await post()).approval!;
  f.on(({ method }) => { if (method === "sendTransaction") throw Error("Missing answer"); });
  await f.wallet.decideApproval(approval.id, true);
  f.on();
  expect(f.held().sol).toBe(held);
  await expect.soft(quote()).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  await expect(f.wallet.confirmTransfer(earlier.id)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  expect(f.sent()).toBe(0);
});

// Advance the limiter and the wire on the same clock. Give local signing
// and address derivation time to run between network answers.
async function postingList(size: number, own: boolean, delay = false, blockMs = 220, token = false) {
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const timers = new Map<() => void, number>();
  const sleep = (ms: number) => new Promise<void>(resolve => timers.set(resolve, now + Math.ceil(ms)));
  const tick = setInterval(() => {
    if (timers.size) now = Math.min(now + 25, ...timers.values());
    for (const [done, at] of timers) if (at <= now) { timers.delete(done); done(); }
  }, 1);
  try {
    const chainClock = blocks(blockMs);
    const delayed = new Map<string, string>();
    class Queue extends RpcLimit {
      override run<T>(call: () => Promise<T>, options?: Parameters<RpcLimit["run"]>[1]) {
        return super.run(async () => {
          if (delay && options?.method === "sendTransaction" && delayed.size < 3) {
            const signature = signedRpc.getStore()?.original;
            const job = signature && Object.values(f.journal().jobs).find(j => j.signatures.hire === signature || j.postingSend?.signature === signature);
            // Stall a different job at each step, after its signature is durable.
            const step = job && (job.postingSend?.step ?? "hire");
            if (job && step && !delayed.has(job.id) && step === ["hire", "approval", "activate"][delayed.size] && f.sent() >= 3 + 9 * delayed.size) {
              delayed.set(job.id, step);
              await sleep(30_000);
            }
          }
          return call();
        }, options);
      }
    }
    const limit = new Queue({ ...(size === 5 ? {ratePerSecond: Infinity, burst: 8} : rpcLimitFor(own ? "rpc.invalid" : "marketplace.agenc.tech")), now: () => now, sleep });
    const sent = new Map<string, number>();
    // Five quick replies can put two creations in the same second.
    const latency = size === 5 ? 25 : 150;
    const f: Awaited<ReturnType<typeof market>> = await market(undefined, {
      async request() { await sleep(latency); },
      reply(method, keys, result) {
        if (method === "sendTransaction") sent.set(String(result), now - latency);
        if (method === "getSignatureStatuses") {
          const { value } = result as { value: unknown[] };
          for (const [i, key] of (keys as string[]).entries()) if (now - (sent.get(key) ?? 0) < (size === 5 ? 50 : 1300)) value[i] = null;
        }
      },
    }, limit, chainClock);
    const { wallet } = f;
    const start = now, before = f.svm.getBalance(f.main)!;
    f.asked.length = 0;
    const open: number[] = [];
    const release = new Map<string, () => void>();
    wallet.on(event => {
      if (event.type !== "job") return;
      if (event.submitted) release.get(event.submitted.id)?.();
      if (event.confirmed?.job.publicationVerified) open.push(now - start);
    });
    const prices = async (from: number) => {
      const list = [];
      for (let i = from; i < size; i++) list.push((await askedFor(() => wallet.quotePost({
        request: `Write a poem about island ${i}.`, reward: token ? parseUsdc("1.00")! : { usdCents: 50 }, idempotencyKey: `list-${from}-${i}`,
      }))).approval!);
      await shownFor(() => wallet.overview({ fresh: true }));
      return list;
    };
    const [first, ...others] = await prices(0);
    expect(first!.firstRecordRent).toBeTruthy();
    if (token) await f.setBalance(f.main, 10_000_001n);
    else if (size === 1) f.sandbox.fund(f.main, 1n);
    expect((await wallet.decideApproval(first!.id, true)).publicationVerified).toBe(true);
    // The panel reprices the remaining rows once. Each group can start as
    // soon as all the funding sends in the preceding group are acknowledged.
    const pending = others.length ? await prices(1) : [];
    const quotes = [first!, ...pending];
    const answers: ReturnType<typeof wallet.decideApproval>[] = [];
    while (pending.length) {
      const group = pending.splice(0, pending[0]!.parallelPosts ?? 1);
      const submitted = group.map(q => {
        expect(q.firstRecordRent).toBeUndefined();
        const signal = new Promise<void>(resolve => release.set(q.id, resolve));
        const answer = wallet.decideApproval(q.id, true);
        answers.push(answer);
        return Promise.race([signal, answer]);
      });
      const replies = await Promise.all(submitted);
      if (replies.some(job => job && !job.publicationVerified)) break;
    }
    const jobs = await Promise.all(answers);
    const counts: Record<string, number> = {};
    for (const { method } of f.asked) if (method !== "publish" && method !== "attest") counts[method] = (counts[method] ?? 0) + 1;
    const calls = Object.values(counts).reduce((a, b) => a + b, 0);
    const lives = [...chainClock.lives.values()].sort((a, b) => a - b);
    const median = (lives[Math.floor(lives.length / 2)]! + lives[Math.floor((lives.length - 1) / 2)]!) / 2;
    process.stdout.write(JSON.stringify({ size, own, blockMs, delayed: [...delayed.values()], verified: open.length, min: lives[0], median, left: String(f.svm.getBalance(f.main)), counts, calls, first: open[0], second: open[1], last: open.at(-1), done: now - start }, null, 2) + "\n");
    if (token) {
      expect(await f.balance(f.main)).toBe(9_000_001n);
      expect.soft(calls).toBeLessThanOrEqual(18);
      const task = f.journal().jobs[first!.jobId]!.task as Address;
      const { book, escrow, vault } = await tokenFunds(task);
      const seen = lastLook(f.asked.slice(0, f.asked.findIndex(q => q.method === "sendTransaction")));
      expect(seen).toEqual(expect.arrayContaining([task, f.main, await ata(f.main), USDC, (await allowlist())[0], RENT, book, escrow, vault,
        CLOCK, PYTH_SOL_USD_ACCOUNT, (await findProtocolConfigPda())[0], (await findModerationConfigPda())[0],
        (await findCreateTaskHumanlessAuthorityRateLimitPda({ creator: f.main }))[0], (await findCreatorStatsPda({ authority: f.main }))[0],
        (await findTaskJobSpecPda({ task }))[0], (await findTaskValidationConfigPda({ task }))[0]]));
    }
    expect(lives[0]).toBeGreaterThanOrEqual(15_000);
    expect(lives).toHaveLength(3 * size);
    expect(jobs.map(j => j.status)).toEqual(Array(size - 1).fill("waiting"));
    expect(open).toHaveLength(size);
    expect(f.sent()).toBe(3 * size);
    const accounts = [...new Set(f.sends.flatMap(send => send.keys))].map(key => f.svm.getAccount(key));
    for (const tag of [getTaskDiscriminatorBytes(), getTaskModerationDiscriminatorBytes()])
      expect(accounts.filter(account => account.exists && tag.every((byte, i) => byte === account.data[i]))).toHaveLength(size);
    const deposits = quotes.reduce((sum, q) => sum + BigInt(q.total!.lamports) - BigInt(q.networkFees!.lamports) - BigInt(q.cancellationRent!.lamports), 0n);
    const received = size === 1 && !token ? 1n : 0n;
    expect(f.svm.getBalance(f.main)).toBe(before + received - deposits - f.sends.reduce((sum, send) => sum + BigInt(send.fee), 0n));
    expect(f.held()).toEqual({ sol: 0n, usdc: 0n });
    if (delay) expect([...delayed.values()]).toEqual(["hire", "approval", "activate"]);
    else {
      // Only a stale signing look needs a separate revision check on the paced connection.
      // No post needs a separate read for the cooldown.
      const [protocol] = await findProtocolConfigPda();
      const separate = f.asked.filter(q => q.keys.length === 1 && q.keys[0] === protocol);
      expect(separate.length).toBeLessThanOrEqual(own ? 0 : size / 2);
      // A pair no longer shares a funding poll. With only eight accounts per call the
      // next steps also miss batched reads. Keep the ordinary personal RPC budget.
      const perPost = own && size !== 5 ? 14 : 16;
      expect(calls).toBeLessThanOrEqual(size === 1 ? 20 : perPost * size + separate.length);
    }
    expect(counts.getTransaction ?? 0).toBe(0);
    if (!own) expect(f.asked.filter(q => q.method === "getMultipleAccounts").every(q => q.keys.length <= (token ? 17 : 8))).toBe(true);
  } finally { clearInterval(tick); clock.mockRestore(); }
}

it.each([[1, true], [5, true], [12, true], [12, false], [54, true], [54, false]] as const)(
  "counts the Solana calls for %i requests (own %s)", (size, own) => postingList(size, own));
it("posts one USDC request in at most eighteen calls including the panel quote", () => postingList(1, false, false, 220, true));
it("posts all twelve when three signed sends age in the queue", () => postingList(12, false, true));
it("posts 54 over AgenC with a block every 200 ms", () => postingList(54, false, false, 200));

it.each(["lost reply", "refused send", "stale blockhash", "quit"])("settles a list once after a %s", async fault => {
  let now = Date.now(), attempts = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 8, now: () => now, sleep: async ms => { now += ms; } });
    const f = await market(undefined, {
      async request() {},
      reply(method) {
        if (method === "sendTransaction" && ++attempts === 5 && fault === "lost reply") throw new Error("socket hang up");
      },
    }, limit);
    const { wallet, main, svm } = f;
    const before = svm.getBalance(main)!;
    const quote = async (request: string) => (await wallet.quotePost({ request, reward: { usdCents: 50 } })).approval!;
    const first = await quote("Write about the sea.");
    const initial = await quote("Write about the hills.");
    f.asked.length = 0;
    expect((await wallet.decideApproval(first.id, true)).publicationVerified).toBe(true);
    const reads = f.asked.map(q => q.method);
    const second = await quote(initial.request);
    expect(BigInt(second.total!.lamports)).toBe(BigInt(initial.total!.lamports) - BigInt(first.firstRecordRent!.lamports));
    let closing: Promise<void> | undefined;
    if (fault === "quit") wallet.on(event => {
      if (event.type === "job" && event.submitted?.id === second.id) {
        f.disconnect();
        closing = wallet.close();
      }
    });
    if (fault === "refused send") f.refuse(1, false, { err: "BlockhashNotFound", logs: [] });
    if (fault === "stale blockhash") {
      const was = svm.latestBlockhash();
      svm.expireBlockhash();
      expect(svm.latestBlockhash()).not.toBe(was);
      now += 30_000;
    }
    const result = await wallet.decideApproval(second.id, true).catch(error => {
      if (fault !== "quit") throw error;
    });
    if (fault === "quit") {
      expect(closing).toBeDefined();
      await closing;
      expect(f.sent()).toBe(4);
    } else expect(result?.status).toBe(fault === "refused send" ? "failed" : "waiting");
    const reopened = await f.restart();
    await reopened.tick();
    const replay = await reopened.decideApproval(second.id, true);
    const paid = fault === "refused send" ? [first] : [first, second];
    expect(replay.status).toBe(paid.length === 2 ? "waiting" : "failed");
    const keys = new Set(f.sends.flatMap(send => send.keys));
    const tasks = [...keys].filter(key => {
      const account = svm.getAccount(key);
      return account.exists && getTaskDiscriminatorBytes().every((byte, i) => byte === account.data[i]);
    });
    const deposits = paid.reduce((sum, q) => sum + BigInt(q.total!.lamports) - BigInt(q.networkFees!.lamports) - BigInt(q.cancellationRent!.lamports), 0n);
    const fees = f.sends.reduce((sum, send) => sum + BigInt(send.fee), 0n);
    process.stdout.write(JSON.stringify({ fault, tasks: tasks.length, left: String(svm.getBalance(main)), fees: String(fees) }) + "\n");
    expect(tasks).toHaveLength(paid.length);
    expect(f.sent()).toBe(paid.length * 3);
    expect(svm.getBalance(main)).toBe(before - deposits - fees);
    expect(f.held()).toEqual({ sol: 0n, usdc: 0n });
    await reopened.readMoneyHistory();
    const line = (await reopened.listActivity()).find(a => a.jobId === first.jobId && a.kind === "hired");
    expect(line?.amount?.lamports).toBe(String(before - BigInt(f.sends[2]!.postBalances[0]!)));
    expect(reads).not.toContain("getTransaction");
    expect(reads.filter(m => m === "getLatestBlockhash")).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

it("keeps a signed post off the wire when its turn arrives too late", async () => {
  let now = Date.now(), delayed = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  class Delayed extends RpcLimit {
    override run<T>(call: () => Promise<T>, options?: Parameters<RpcLimit["run"]>[1]) {
      return super.run(() => {
        if (options?.method === "sendTransaction") {
          delayed++;
          now += 30_000;
        }
        return call();
      }, options);
    }
  }
  try {
    const limit = new Delayed({ ratePerSecond: Infinity, burst: 8, now: () => now, sleep: async ms => { now += ms; } });
    const f = await market(undefined, undefined, limit);
    const before = f.svm.getBalance(f.main);
    const post = (await f.wallet.quotePost({ request: "Write about the wind.", reward: { usdCents: 50 } })).approval!;
    const result = await f.wallet.decideApproval(post.id, true);
    expect(delayed).toBe(3);
    expect(f.asked.filter(q => q.method === "sendTransaction")).toHaveLength(0);
    expect(f.sent()).toBe(0);
    expect(f.svm.getBalance(f.main)).toBe(before);
    expect(result.publicationVerified).not.toBe(true);
  } finally { clock.mockRestore(); }
});

it.each(["caught up", "still behind", "fee rose", "other error"])("checks the moderator hash when the node is %s", async fault => {
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const limit = new RpcLimit({ ratePerSecond: Infinity, burst: 8, now: () => now, sleep: async ms => { now += ms; } });
    const probes: number[] = [];
    const f = await market(undefined, {
      async request() {},
      reply(method, _keys, result) {
        if (method !== "simulateTransaction") return;
        probes.push(now);
        const { value } = result as { value: { err: unknown; fee: number } };
        if (fault === "other error") value.err = "AccountNotFound";
        else if (probes.length <= (fault === "caught up" ? 1 : 2)) value.err = "BlockhashNotFound";
        else if (fault === "fee rose") value.fee++;
      },
    }, limit);
    const q = (await f.wallet.quotePost({ request: "Write about the wind.", reward: { usdCents: 50 } })).approval!;
    const result = await f.wallet.decideApproval(q.id, true);
    const sims = f.asked.filter(q => q.method === "simulateTransaction");
    expect(sims.map(q => q.replace)).toEqual(fault === "other error" ? [false] : fault === "caught up" ? [false, false] : [false, false, true]);
    if (probes.length > 1) expect(probes[1]! - probes[0]!).toBe(500);
    expect(new Set(sims.map(q => q.keys[0])).size).toBe(1);
    const paid = fault === "caught up" || fault === "still behind";
    expect(!!result.publicationVerified).toBe(paid);
    expect(f.sent()).toBe(paid ? 3 : 1);
  } finally { clock.mockRestore(); }
});

it.each([1, 2, 3])("retries a NETWORK error before first dispatch at step %i", async step => {
  let now = Date.now(), attempts = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  let missed: string | undefined;
  class Offline extends RpcLimit {
    override run<T>(call: () => Promise<T>, options?: Parameters<RpcLimit["run"]>[1]) {
      return super.run(() => {
        if (options?.method === "sendTransaction" && ++attempts === step) {
          missed = signedRpc.getStore()?.original;
          throw new WalletError("NETWORK", "Offline");
        }
        return call();
      }, options);
    }
  }
  try {
    const limit = new Offline({ ratePerSecond: Infinity, burst: 8, now: () => now, sleep: async ms => { now += ms; } });
    const f = await market(undefined, undefined, limit, blocks(220));
    const q = (await f.wallet.quotePost({ request: "Write about the wind.", reward: { usdCents: 50 } })).approval!;
    const result = await f.wallet.decideApproval(q.id, true);
    expect(result.publicationVerified).toBe(true);
    expect(attempts).toBe(4);
    expect(missed).toBeTruthy();
    expect(f.sends.map(tx => tx.signature)).not.toContain(missed);
    expect(f.sent()).toBe(3);
    expect(f.held()).toEqual({ sol: 0n, usdc: 0n });
  } finally { clock.mockRestore(); }
});

it("keeps a funding signature when NETWORK comes from the connection after handoff", async () => {
  const f = await market();
  const q = (await f.wallet.quotePost({ request: "Write about the wind.", reward: { usdCents: 50 } })).approval!;
  f.on(({ method }) => {
    if (method === "sendTransaction") throw new WalletError("NETWORK", "No answer");
  });
  const result = await f.wallet.decideApproval(q.id, true);
  expect(result.publicationVerified).not.toBe(true);
  const handed = f.asked.filter(q => q.method === "sendTransaction");
  expect(handed).toHaveLength(1);
  const job = f.journal().jobs[q.jobId]!;
  expect(job.hireTransaction).toBe(handed[0]!.keys[0]);
  expect(f.held().sol).toBeGreaterThan(0n);
});

async function creationWorld() {
  const f = await market();
  const start = Date.now();
  f.clock.now = () => start;
  return f;
}

type CreationWorld = Awaited<ReturnType<typeof market>>;
async function poem(f: CreationWorld, word: string, token = false) {
  return (await f.wallet.quotePost({ request: `Write a poem about ${word}.`, reward: token ? parseUsdc("1.00")! : { usdCents: 50 } })).approval!;
}

// The same wallet just created a different task on another device. Only the authority record is shared.
async function otherDevice(f: CreationWorld, every = false, payer = f.main) {
  const [key, bump] = await findCreateTaskHumanlessAuthorityRateLimitPda({ creator: payer });
  const put = () => {
    const data = getAuthorityRateLimitEncoder().encode({ authority: payer, bump, lastTaskCreated: f.svm.getClock().unixTimestamp,
      lastDisputeInitiated: 0n, taskCount24h: 1, disputeCount24h: 0, rateLimitWindowStart: 0n });
    const space = BigInt(data.length);
    f.svm.setAccount({ address: key, data, space, programAddress: f.sandbox.market.programAddress,
      executable: false, lamports: lamports(f.svm.minimumBalanceForRentExemption(space)) });
  };
  put();
  if (every) f.on(({ method }) => { if (method === "sendTransaction") put(); });
}

function taskCount(f: CreationWorld) {
  const addresses = new Set(f.sends.flatMap(s => s.keys));
  return [...addresses].filter(key => {
    const row = f.svm.getAccount(key);
    return row.exists && getTaskDiscriminatorBytes().every((byte, i) => byte === row.data[i]);
  }).length;
}

it.each(["SOL", "USDC", "hire", "contest"])("spaces two main balance creations approved together (%s)", async kind => {
  const f = await creationWorld();
  const a = await poem(f, "wind", kind === "USDC" || kind === "hire");
  const b = kind === "hire" ? await f.hire("SOL")
    : kind === "contest" ? (await f.wallet.quotePost({ request: "Enter a poem about rain.", reward: { lamports: "90000001" },
        deadline: Number(f.svm.getClock().unixTimestamp) + 900, contestEntries: 3, reviewWindowSecs: 60 })).approval!
    : await poem(f, "rain", kind === "USDC");
  const jobs = await Promise.all([a, b].map(q => f.wallet.decideApproval(q.id, true)));
  expect(jobs.map(j => j.status), jobs.map(j => j.statusText).join(" ")).toEqual(["waiting", "waiting"]);
  expect(f.clock.waits).toEqual([2_000]);
  expect(f.failures.size).toBe(0);
  expect(taskCount(f)).toBe(2);
  expect(f.sends).toHaveLength(6);
});

it.each(["chain", "sizing", "preflight"])("recovers a creation cooldown during %s and spends only the quoted fees", async where => {
  const f = await creationWorld();
  if (where === "sizing") delete f.chain.prepareSigning;
  if (where === "preflight") f.refuse(1, false, { err: { InstructionError: [2, { Custom: 6152 }] }, logs: [] });
  else await otherDevice(f);
  const q = await poem(f, "salt", true), before = f.svm.getBalance(f.main)!;
  const job = await f.wallet.decideApproval(q.id, true);
  expect(job.status, job.statusText).toBe("waiting");
  expect(f.clock.waits).toHaveLength(1);
  expect(f.failures.size).toBe(where === "chain" ? 1 : 0);
  expect(f.sends).toHaveLength(where === "chain" ? 4 : 3);
  expect(f.sends.filter(s => f.failures.has(s.signature)).map(s => s.fee)).toEqual(where === "chain" ? [10_200] : []);
  expect(taskCount(f)).toBe(1);
  const fees = f.sends.reduce((n, s) => n + BigInt(s.fee), 0n);
  expect(fees).toBeLessThanOrEqual(BigInt(q.networkFees!.lamports));
  const deposits = BigInt(q.total!.lamports) - BigInt(q.networkFees!.lamports) - BigInt(q.cancellationRent!.lamports);
  expect(before - f.svm.getBalance(f.main)!).toBe(fees + deposits);
  expect(await f.balance(f.main)).toBe(9_000_000n);
  expect(f.sends.every(s => s.keys.includes(address(job.task!)))).toBe(true);
  expect(new Set(f.sends.map(s => s.signature)).size).toBe(f.sends.length);
  expect(f.held()).toEqual({ sol: 0n, usdc: 0n });
  expect((await f.wallet.decideApproval(q.id, true)).task).toBe(job.task);
});

it("recovers a failed creation receipt across a restart and waits for a successful absence check", async () => {
  const f = await creationWorld();
  await otherDevice(f);
  const q = await poem(f, "fall", true);
  const debit = f.chain.reviewDebit!;
  f.chain.reviewDebit = async () => null;
  await f.wallet.decideApproval(q.id, true);
  expect(f.failures.size).toBe(1);
  const task = f.journal().jobs[q.jobId]!.task!;
  f.chain.reviewDebit = debit;
  const wallet = await f.restart();
  f.on(({ method, keys }) => { if (keys.includes(task) && method.startsWith("get")) throw Error("Account unavailable"); });
  await wallet.tick();
  expect(f.sends).toHaveLength(1);
  f.on();
  f.clock.ahead += 5_000;
  await wallet.tick();
  expect((await wallet.getJob(q.jobId, true)).status).toBe("waiting");
  expect(f.sends).toHaveLength(4);
  expect(f.sends.every(s => s.keys.includes(address(task)))).toBe(true);
  expect(f.journal().jobs[q.jobId]?.hireFees).toBe("10200");
  expect(taskCount(f)).toBe(1);
});

it("keeps the creation fee for two attempts inside the original quote", async () => {
  const f = await creationWorld();
  await otherDevice(f);
  Object.defineProperty(f.chain, "transferFeeLamports", { value: 17_000n });
  const q = await poem(f, "sea", true);
  expect((await f.wallet.decideApproval(q.id, true)).status).toBe("waiting");
  expect(f.sends[0]!.fee).toBe(10_200);
  expect(f.sends[1]!.fee).toBeLessThanOrEqual(6_800);
  expect(f.sends).toHaveLength(4);
  expect(taskCount(f)).toBe(1);
});

it("returns a creation to the owner when the lost fee used its whole allowance", async () => {
  const f = await creationWorld();
  await otherDevice(f);
  Object.defineProperty(f.chain, "transferFeeLamports", { value: 10_200n });
  const q = await poem(f, "sand", true);
  const job = await f.wallet.decideApproval(q.id, true);
  expect(job.status).toBe("needs_approval");
  expect(f.journal().approvals[q.id]?.status).toBe("pending");
  expect(f.failures.size).toBe(1);
  expect(f.sends).toHaveLength(1);
  expect(f.held()).toEqual({ sol: 0n, usdc: 0n });
  expect(taskCount(f)).toBe(0);
  expect((await f.wallet.decideApproval(q.id, true)).status).toBe("waiting");
  expect(taskCount(f)).toBe(1);
});

it.each([true, false])("stops a creation after three cooldowns and reports the cost (sent %s)", async sent => {
  const f = await creationWorld();
  if (sent) await otherDevice(f, true);
  else {
    f.clock.pause = async ms => { f.svm.expireBlockhash(); f.clock.ahead += ms; };
    f.refuse(4, false, { err: { InstructionError: [2, { Custom: 6152 }] }, logs: [] });
  }
  const q = await poem(f, "earth", true);
  const job = await f.wallet.decideApproval(q.id, true);
  expect(f.asked.filter(a => a.method === "sendTransaction")).toHaveLength(3);
  expect(job.status).toBe("failed");
  expect(job.statusText).toContain(sent ? "0.0000306 SOL" : "Nothing was spent.");
  expect(f.sends).toHaveLength(sent ? 3 : 0);
  expect(taskCount(f)).toBe(0);
});

it("keeps a creation pause out of Approve and pay and another payer's post", async () => {
  const f = await creationWorld(), { wallet, agentId } = f;
  const job = await wallet.decideApproval((await f.hire("SOL")).id, true);
  expect(f.journal().jobs[job.id]!.payer).toBe("main");
  const agent = address(f.journal().agents[agentId]!.address);
  f.sandbox.fund(agent, 2_000_000_000n);
  await wallet.setPolicy(agentId, { askAboveCents: 500, refill: { enabled: false, topUpToCents: 0, perDayCents: 2000 } });
  await f.deliver(job.task as Address, true);
  await wallet.getJob(job.id, true);
  const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
  const shown = await ownerShown(wallet, job.id, quote!);
  const q = await poem(f, "cliffs");
  let waiting!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { waiting = resolve; }), gate = new Promise<void>(resolve => { resume = resolve; });
  const pause = f.clock.pause;
  f.clock.pause = async ms => { waiting(); await gate; await pause(ms); };
  const pending = wallet.decideApproval(q.id, true);
  try {
    await Promise.race([started, pending.then(() => { throw Error("No pause"); })]);
    expect((await wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, shown)).status).toBe("paid");
    expect((await wallet.post({ agentId, request: "Write about the shore.", reward: { usdCents: 50 } })).job.status).toBe("waiting");
    expect(f.clock.waits).toHaveLength(1);
  } finally { resume(); await pending; }
  expect((await pending).status).toBe("waiting");
});

it("uses the remaining configured creation pause and schedules long waits across restart", async () => {
  const f = await creationWorld();
  const [pda] = await findProtocolConfigPda();
  const account = f.svm.getAccount(pda);
  if (!account.exists) throw Error("Missing settings");
  const settings = getProtocolConfigDecoder().decode(account.data);
  expect(settings.taskCreationCooldown).toBe(1n);
  const change = (seconds: bigint) => f.svm.setAccount({ ...account, address: pda,
    data: getProtocolConfigEncoder().encode({ ...settings, taskCreationCooldown: seconds }) });
  change(4n);
  await f.wallet.decideApproval((await poem(f, "snow")).id, true);
  f.clock.ahead += 1_500;
  const b = await poem(f, "ice");
  expect((await f.wallet.decideApproval(b.id, true)).status).toBe("waiting");
  expect(f.clock.waits[0]).toBeGreaterThan(2_500);
  expect(f.clock.waits[0]).toBeLessThanOrEqual(3_500);
  change(61n);
  const c = await poem(f, "mist");
  expect((await f.wallet.decideApproval(c.id, true)).status).toBe("starting");
  expect(f.clock.waits).toHaveLength(1);
  expect(f.journal().jobs[c.jobId]!.hireRetryAt).toBeGreaterThan(f.clock.now() + f.clock.ahead + 60_000);
  f.clock.ahead += 63_000;
  const reopened = await f.restart();
  await reopened.tick();
  expect((await reopened.getJob(c.jobId, true)).status).toBe("waiting");
});

it("checks a creation quote again after the pause", async () => {
  const f = await creationWorld();
  await otherDevice(f);
  const q = await poem(f, "thunder", true);
  f.clock.pause = async () => { f.clock.ahead = 1_800_001; };
  const job = await f.wallet.decideApproval(q.id, true);
  expect(job.statusText).toMatch(/expired/);
  expect(job.statusText).not.toContain("Nothing was spent.");
  expect(f.sends).toHaveLength(1);
});

it("checks the agent's daily limit again after a creation cooldown", async () => {
  const f = await creationWorld(), { agentId, wallet } = f;
  const agent = address(f.journal().agents[agentId]!.address);
  f.sandbox.fund(agent, 2_000_000_000n);
  await otherDevice(f, false, agent);
  const policy = (perDayCents: number) => wallet.setPolicy(agentId, { askAboveCents: 500, refill: { enabled: false, topUpToCents: 0, perDayCents } });
  await policy(2000);
  f.clock.pause = async ms => { f.clock.ahead += ms; await policy(1); };
  const { job } = await wallet.post({ agentId, request: "Write about the wind.", reward: { usdCents: 50 } });
  expect(job.status).toBe("needs_approval");
  expect(f.sends).toHaveLength(0);
});

it("says a USDC request never arrived when sizing stops without a signature", async () => {
  const f = await creationWorld();
  delete f.chain.prepareSigning;
  f.chain.quoteFee = async () => { throw new AgencError("No reply"); };
  const q = await poem(f, "clouds", true);
  const job = await f.wallet.decideApproval(q.id, true);
  expect(job.statusText).toBe("The request did not reach the marketplace. Nothing was spent.");
  expect(f.sends).toHaveLength(0);
});

it("charges an agent once for a lost creation and reserves only the rest for the job", async () => {
  const f = await creationWorld(), { agentId, wallet } = f;
  const agent = address(f.journal().agents[agentId]!.address);
  f.sandbox.fund(agent, 2_000_000_000n);
  await otherDevice(f, false, agent);
  const { approval } = await wallet.post({ agentId, request: "Write about the waves.", reward: { usdCents: 50 }, askOwner: true });
  const result = await wallet.decideApproval(approval!.id, true);
  expect(result.status).toBe("waiting");
  const spend = f.journal().agents[agentId]!.jobSpends!;
  const { microcents } = await import("../src/job-money.js");
  const firstFee = BigInt(f.sends[0]!.fee);
  const rate = f.journal().approvals[approval!.id]!.quoteRate!;
  expect(firstFee).toBe(10_200n);
  expect(spend.find(row => row.id === f.sends[0]!.signature)?.microcents).toBe(String(microcents(firstFee, rate)));
  expect(spend.find(row => row.id === result.id)?.microcents).toBe(String(microcents(BigInt(approval!.total!.lamports) - firstFee, rate)));
  expect(taskCount(f)).toBe(1);
});

it("retries a free cooldown in the balance simulation while an earlier post still holds funds", async () => {
  let resume!: () => void, ready!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const held = new Promise<void>(resolve => { ready = resolve; });
  const timing = networkClock();
  timing.request = async method => { if (method === "attest") { ready(); await gate; } };
  const f = await market(undefined, timing);
  const now = Date.now();
  f.clock.now = () => now;
  const first = f.wallet.decideApproval((await poem(f, "valleys")).id, true);
  try {
    await Promise.race([held, first.then(() => { throw Error("No funds held"); })]);
    expect(f.held().sol).toBeGreaterThan(0n);
    // The local pause has passed, but another device just created a different task.
    f.clock.ahead += 3_000;
    f.sandbox.advanceClock(3);
    await otherDevice(f);
    const second = await poem(f, "peaks");
    f.clock.pause = async ms => {
      f.clock.ahead += ms;
      f.sandbox.advanceClock(ms / 1000);
      resume();
    };
    const job = await f.wallet.decideApproval(second.id, true);
    expect(job.status).toBe("waiting");
    expect(f.clock.waits).toEqual([2_000]);
    expect(f.failures.size).toBe(0);
  } finally { resume(); await first; }
  expect(taskCount(f)).toBe(2);
  expect(f.sent()).toBe(6);
});

it("charges a repeated signature once on a stale node", async () => {
  const f = await creationWorld();
  await otherDevice(f, true);
  const old = vi.spyOn(f.svm, "expireBlockhash").mockImplementation(() => {});
  try {
    const before = f.svm.getBalance(f.main)!;
    const job = await f.wallet.decideApproval((await poem(f, "sun", true)).id, true);
    expect(f.asked.filter(q => q.method === "sendTransaction")).toHaveLength(3);
    expect(f.failures.size).toBe(1);
    expect(job.status).toBe("failed");
    expect(job.statusText).toContain("0.0000102 SOL");
    expect(before - f.svm.getBalance(f.main)!).toBe(10_200n);
    expect(taskCount(f)).toBe(0);
  } finally { old.mockRestore(); }
});

it.each(["SOL", "USDC"] as const)("refuses a short %s payment before hiring or posting", async currency => {
  const f = await market();
  const token = currency === "USDC";
  const hire = await f.hire(currency);
  const post = await poem(f, "salt", token);
  const payer = f.svm.getAccount(f.main);
  if (!payer.exists) throw Error("No buyer");
  for (const quote of [hire, post]) {
    const short = BigInt(quote.price.units!) - 1n;
    if (token) await f.setBalance(f.main, short);
    else f.svm.setAccount({ ...payer, lamports: lamports(short) });
    await expect(f.wallet.decideApproval(quote.id, true)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
    expect(f.sent()).toBe(0);
  }
});

it.each(["USDC", "SOL"] as const)("only waits for eligible stars before collecting a paid %s hire", async currency => {
  const { wallet, hire, deliver, journal, svm, main, chain } = await market();
  const order = await hire(currency);
  const payer = svm.getAccount(main);
  if (!payer.exists) throw Error("No buyer");
  svm.setAccount({ ...payer, lamports: lamports(payer.lamports + 1n) });
  const job = await wallet.decideApproval(order.id, true);
  expect(job.status).toBe("waiting");
  const task = job.task as Address;
  await deliver(task, currency === "SOL");
  await wallet.getJob(job.id, true);
  const to = (await generateKeyPairSigner()).address;
  const retained = async () => BigInt((await wallet.quoteTransfer({ kind: "withdraw", asset: "SOL", amount: "all", to })).retained.lamports);
  const kept = await retained();
  const paid = await confirmPayout(wallet, job.id);
  expect(paid.status).toBe("paid");
  const afterPayment = svm.getBalance(main)!;
  await wallet.tick();
  const after = await retained();
  // "All" still covers a USDC transfer. Only the open job's fee room and first cancellation record fall away.
  const forTokens = svm.minimumBalanceForRentExemption(0n) + svm.minimumBalanceForRentExemption(165n) + chain.transferFeeLamports;
  expect(kept).toBe(forTokens + FEE_HEADROOM_LAMPORTS + await creatorRecordCost(chain, main));
  expect(after).toBe(currency === "USDC" ? forTokens : kept);
  expect(svm.getBalance(main)! > afterPayment).toBe(currency === "USDC");
  const saved = journal().jobs[job.id]!;
  expect(saved.tidied).toBe(currency === "USDC");
  const read = await facade.readTask(key => chain.readAccountInfo(key), task);
  if (currency === "USDC") expect(read.kind).toBe("closed");
  else expect(read.kind === "task" && facade.isHireRatingFeeQualified(read.task)).toBe(true);
});
