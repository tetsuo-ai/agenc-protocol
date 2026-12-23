// How many network requests a person waits for after a yes, over the genuine connection code. AgenC's own connection gives a wallet
// one and a half requests a second, so a hire that asked 112 times took more than a minute. Each step takes one look at what it
// goes by. Right before each signature everything is read again, and that is held here, too.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  address, compileTransaction, decompileTransactionMessage, getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder,
  lamports, partiallySignTransaction, type Address,
} from "@solana/kit";
import {
  facade, findCreateTaskHumanlessAuthorityRateLimitPda, findCreatorStatsPda, findProtocolConfigPda, findTaskJobSpecPda,
  findTaskModerationPda, getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction, getTaskJobSpecDecoder, values,
} from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { RENT } from "../src/at-once.js";
import { createRpcChain, SYSTEM_PROGRAM_ADDRESS, type Chain } from "../src/chain.js";
import { parseUsdc } from "../src/client/format.js";
import { PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_ACCOUNT, PYTH_SOL_USD_FEED_ID, pythPrice } from "../src/pricing.js";
import type { MarketServices } from "../src/services.js";
import { allowlist, ata, tokenFunds, USDC } from "../src/token.js";
import { AgencWallet } from "../src/wallet.js";
import { startupHire } from "./startup-hire.js";
import { vmRpc } from "./startup-rpc.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

const CLOCK = "SysvarC1ock11111111111111111111111111111111";
type Asked = { method: string; keys: string[] };
type Row = Awaited<ReturnType<MarketServices["listServices"]>>[number];

/** A person's wallet beside a marketplace with a service in USDC and one in SOL. It writes down what it is asked for. */
async function market() {
  const fixture = await startupHire(), { svm, sandbox, table, worker, providerAgent, setBalance } = fixture, { moderator } = sandbox.market;
  const price = Buffer.alloc(134);
  price.set(Buffer.from("22f123639d7ef4cd", "hex"));
  price[40] = 1;
  price.set(Buffer.from(PYTH_SOL_USD_FEED_ID, "hex"), 41);
  price.writeBigInt64LE(100n, 73);
  price.writeBigInt64LE(svm.getClock().unixTimestamp, 93);
  svm.setAccount({ address: PYTH_SOL_USD_ACCOUNT, data: Uint8Array.from(price), programAddress: PYTH_RECEIVER_PROGRAM, lamports: lamports(5_000_000n), executable: false, space: BigInt(price.length) });
  const listingId = new Uint8Array(32).fill(6), specHash = new Uint8Array(32).fill(7);
  await sandbox.market.clientFor(worker).createServiceListing({ authority: worker, providerAgent, listingId, name: "Salt poem", category: "writing", tags: [],
    specHash, specUri: "agenc://job-spec/sha256/".padEnd(64, "b"), price: 30_000_000n, priceMint: null, requiredCapabilities: 1n, defaultDeadlineSecs: 3600n, maxOpenJobs: 2, operator: SYSTEM_PROGRAM_ADDRESS, operatorFeeBps: 0 });
  const [poem] = await facade.findListingPda({ providerAgent, listingId });
  await moderator.attestListing(poem, specHash);
  const row = { providerAgent, listingVersion: "1", category: "research", summary: "A short report.", description: null, tags: [], inputs: [], outputs: [], terms: [],
    details: "ready" as const, rating: null, ratingCount: 0, jobsDone: 0, deliverySecs: 3600, maxOpenJobs: 2 };
  const services: Row[] = [
    { ...row, listing: fixture.listing, name: "Salt report", mint: USDC, priceLamports: 2_000_000n, operatorFeeBps: 100, operator: fixture.operator, specHashHex: values.bytesToHex(fixture.listingSpecHash) },
    { ...row, listing: poem, name: "Salt poem", priceLamports: 30_000_000n, operatorFeeBps: 0, operator: null, specHashHex: values.bytesToHex(specHash) }];
  const rpc = vmRpc(svm), asked: Asked[] = [], context = () => ({ slot: Number(svm.getClock().slot) });
  /** What others ask on this connection is not the wallet's. */
  let quiet = 0, onRequest: ((request: Asked) => void | Promise<void>) | undefined;
  const aside = async <T>(work: () => Promise<T>) => { quiet++; try { return await work(); } finally { quiet--; } };
  const chain: Chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0, rewardLookupTable: { address: table, mint: USDC },
    transport: async ({ payload }) => {
      const request = payload as Parameters<typeof rpc.respond>[0], keys = request.params?.[0];
      if (!quiet) {
        const entry = { method: request.method, keys: Array.isArray(keys) ? keys as string[] : [String(keys)] };
        asked.push(entry);
        await onRequest?.(entry);
      }
      const result = request.method === "getEpochInfo" ? { blockHeight: 100, absoluteSlot: context().slot, epoch: 0, slotIndex: 0, slotsInEpoch: 432_000 }
        : request.method === "isBlockhashValid" ? { context: context(), value: true } : rpc.respond(request);
      return { jsonrpc: "2.0", id: request.id, result } as never;
    } });
  const dataDir = mkdtempSync(join(tmpdir(), "yes-requests-"));
  const wallet = await AgencWallet.open({ dataDir, unlockSecret: randomBytes(32), chain, prices: pythPrice(chain), services: { ...sandbox.services,
    trustedModerators: async () => [moderator.address],
    listServices: async filters => services.filter(service => !filters?.listing || service.listing === filters.listing),
    async publishJobSpec(input) { asked.push({ method: "publish", keys: [] }); return sandbox.services.publishJobSpec(input); },
    // The approver sizes and prices its transaction by itself, as the genuine one does.
    attestTask: input => aside(async () => {
      asked.push({ method: "attest", keys: [] });
      const payment = await sandbox.services.attestTask(input);
      if (!payment) return null;
      const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(payment.transaction).messageBytes);
      const body = decompileTransactionMessage(message as Parameters<typeof decompileTransactionMessage>[0]), budget = await chain.computeBudgetFor!(input.payer, body.instructions);
      const priced = compileTransaction({ ...body, instructions: [getSetComputeUnitLimitInstruction(budget.computeUnitLimit), getSetComputeUnitPriceInstruction(budget.computeUnitPrice), ...body.instructions] } as Parameters<typeof compileTransaction>[0]);
      return { ...payment, transaction: Uint8Array.from(getTransactionEncoder().encode(await partiallySignTransaction([moderator.signer.keyPair], priced))) };
    }) } });
  close = async () => { await wallet.close(); rmSync(dataDir, { recursive: true, force: true }); };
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
  const deliver = async (task: Address) => aside(async () => {
    const [pointer] = await findTaskJobSpecPda({ task }), spec = getTaskJobSpecDecoder().decode((await chain.readAccount(pointer))!);
    const body = Buffer.from("The report on salt water."), uploader = sandbox.services.resultUploader(worker)!;
    await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
    await fixture.submit(chain, task, Uint8Array.from(spec.jobSpecHash), createHash("sha256").update(body).digest());
  });
  return { ...fixture, wallet, main, agentId, asked, yes, hire, deliver, sent: () => rpc.sends.length, on: (check?: typeof onRequest) => { onRequest = check; } };
}

/** Every account the wallet read right before a transaction's blockhash, with nothing else in between. */
const lastLook = (step: Asked[]) => {
  const methods = step.map(({ method }) => method), hash = methods.lastIndexOf("getLatestBlockhash");
  let from = hash;
  while (from > 0 && /^get(AccountInfo|MultipleAccounts)$/.test(methods[from - 1]!)) from--;
  return step.slice(from, hash).flatMap(({ keys }) => keys);
};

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
  const { wallet, yes, hire } = await market();
  const poem = await hire("SOL"), bought = await yes(() => wallet.decideApproval(poem.id, true));
  expect(bought.value.status).toBe("waiting");
  for (const [i, most] of [11, 8, 7, 5].entries()) expect(bought.counts[i]).toBeLessThanOrEqual(most);
  const { approval } = await wallet.quotePost({ request: "Write one line about salt.", reward: parseUsdc("1.00")! });
  const posted = await yes(() => wallet.decideApproval(approval!.id, true));
  expect(posted.value.status).toBe("waiting");
  for (const [i, most] of [16, 8, 7, 2].entries()) expect(posted.counts[i]).toBeLessThanOrEqual(most);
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
  expect((await wallet.decideApproval(approval.id, true)).status).toBe("starting");
  expect(sent()).toBe(0);
  expect(await balance(main)).toBe(what === "money" ? 1_000_000n : 10_000_000n);
}, 90_000);
