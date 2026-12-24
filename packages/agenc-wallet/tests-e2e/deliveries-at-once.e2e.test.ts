// Market shows every delivery that waits for the person, with its figures and what was decided before. It asks for each of them by
// itself, twice. Ten of them were about 130 requests, one after another, each time somebody came back to Market.
import type { Address } from "@solana/kit";
import { findAgentPda, findClaimPda, findProtocolConfigPda, findTaskJobSpecPda, findTaskSubmissionPda, getTaskJobSpecDecoder, SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET, values } from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { createRpcChain } from "../src/chain.js";
import { RpcLimit } from "../src/rpc-limit.js";
import { sha256Hex } from "../src/services.js";
import { approvedPost, confirmDecision, confirmPayout, startWorld, type World } from "./harness.js";
import { nodeHistory } from "./node-history.js";
import { vmRpc } from "./startup-rpc.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

/** What happened before the delivery that waits: nothing, a change request, or one to a claim that was given back since. In one the text came without the file that was asked for. */
type Past = "nothing" | "no file" | "change" | "given back";
const NOTE = "Please add the heading.";

/** A wallet with these deliveries, over the genuine connection code. It writes down what it asks for and how it waits for its turn. */
async function deliveries(kinds: Past[]) {
  const w = world = await startWorld({ mainLamports: 10_000_000_000n }), { sandbox } = w, { svm } = sandbox.market, history = nodeHistory(svm), claims = new Map<string, Past>(), ours = new Set<string>();
  for (const [i, past] of kinds.entries()) {
    const job = await approvedPost(w.wallet, { request: `Write report number ${i}.`, reward: { usdCents: 50 }, reviewWindowSecs: 86_400,
      ...(past === "no file" && { outputs: { requiredFiles: ["report.txt"], allowTextOnly: false } }) }), task = job.task as Address;
    const spec = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount((await findTaskJobSpecPda({ task }))[0]))!), jobSpecHash = Uint8Array.from(spec.jobSpecHash);
    const authority = await sandbox.market.fundedSigner(), client = sandbox.chain.clientFor(authority), agentId = values.randomId32();
    await client.registerAgent({ authority, agentId, capabilities: 1n, endpoint: "https://worker.invalid", metadataUri: null, stakeAmount: 10_000_000n });
    const [worker] = await findAgentPda({ agentId }), [claim] = await findClaimPda({ task, bidder: worker });
    claims.set(claim, past);
    for (const key of [task, claim, (await findTaskSubmissionPda({ claim }))[0]]) ours.add(key);
    const deliver = async (text: string) => {
      const body = Buffer.from(text), uploader = sandbox.services.resultUploader(authority)!;
      await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
      await client.submitTaskResult({ task, worker, claim, authority, proofHash: Buffer.from(sha256Hex(body), "hex"), resultData: new Uint8Array(64).fill(1) });
    };
    await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash });
    await deliver(`Report ${i}.`);
    if (past === "nothing" || past === "no file") continue;
    await w.wallet.getJob(job.id, true);
    await confirmDecision(w.wallet, job.id, "change", NOTE);
    if (past === "given back") {
      await client.releaseClaim({ task, worker, creator: w.wallet.mainAddress as Address, authority });
      sandbox.advanceClock(60);
      await client.claimTaskWithJobSpec({ task, worker, authority, jobSpecHash });
    }
    await deliver(`Report ${i}, with a heading.`);
  }
  for (let pass = 0; pass < 2; pass++) await w.wallet.tick();
  await w.wallet.close();
  const config = svm.getAccount((await findProtocolConfigPda())[0]);
  if (!config.exists) throw new Error("no config");
  const stamped = Buffer.from(config.data); stamped.writeUInt16LE(SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET);
  svm.setAccount({ ...config, data: Uint8Array.from(stamped) });
  const rpc = vmRpc(svm), asked: { method: string; keys: string[]; wait: string }[] = [], limit = new RpcLimit({ ratePerSecond: Infinity, burst: 1 }), run = limit.run.bind(limit);
  rpc.sends.push({ keys: history.accounts() } as never);
  let wait = "";
  limit.run = (call, options) => run(() => { wait = options?.wait ?? ""; return call(); }, options);
  const wallet = w.wallet = await w.reopen({ now: () => Date.now(), chain: createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", limit, transport: async ({ payload }) => {
    const request = payload as Parameters<typeof rpc.respond>[0], keys = request.params[0];
    asked.push({ method: request.method, keys: Array.isArray(keys) ? keys as string[] : [String(keys)], wait });
    await new Promise(resolve => setTimeout(resolve, 20));
    return { jsonrpc: "2.0", id: request.id, result: history(request) ?? rpc.respond(request) } as never;
  } }) });
  // What a wallet reads by itself when it starts is not part of this.
  await wallet.overview({ fresh: true });
  await new Promise(resolve => setTimeout(resolve, 300));
  /** Market is opened: for each delivery its figures, and then the whole record. */
  const open = async () => {
    asked.length = 0;
    const rows = (await wallet.listJobs({ role: "buying" }, true)).filter(job => job.status === "delivered");
    return Promise.all(rows.map(async ({ id }) => ({ id, terms: await wallet.reviewRecord(id, undefined, { termsOnly: true }), page: await wallet.reviewRecord(id) })));
  };
  /** The requests about these deliveries: looks at their accounts, transactions, and for which claims it asked what was decided. */
  const costs = () => {
    const looks = asked.filter(({ keys }) => keys.some(key => ours.has(key))), lists = looks.filter(({ method }) => method === "getSignaturesForAddress");
    return { looks: looks.length - lists.length, transactions: asked.filter(({ method }) => method === "getTransaction").length,
      decidedBefore: lists.flatMap(({ keys }) => claims.get(keys[0]!) ?? []).sort(), waits: [...new Set(looks.map(({ wait }) => wait))] };
  };
  return { wallet, claims, open, costs };
}

it("reads twelve deliveries together, and what was decided before only where there is something, and once", async () => {
  const { claims, open, costs } = await deliveries([...Array.from({ length: 9 }, () => "nothing" as const), "no file", "change", "given back"]);
  const first = await open();
  expect(first).toHaveLength(12);
  for (const { terms, page } of first) {
    const past = claims.get(terms.quote!.claim!)!;
    expect(terms).toMatchObject({ termsAvailable: true, entries: [], quote: { canPay: true, claimGeneration: past === "given back" ? "2" : "1", submissionCount: past === "change" ? 2 : 1,
      ...(past === "no file" && { textAsFile: true, missingRequiredFiles: ["report.txt"] }) } });
    // The whole record says the same, with the decisions before this delivery.
    expect(page).toMatchObject({ termsAvailable: true, historyAvailable: true, quote: terms.quote });
    expect(page.entries.map(({ action, note }) => ({ action, note }))).toEqual(past === "change" || past === "given back" ? [{ action: "change", note: NOTE }] : []);
  }
  // It was one look for the figures of each delivery, and ten requests more for each whole record. Nobody waits for one of them, so all
  // of it stands behind what somebody asks for.
  expect(costs()).toMatchObject({ decidedBefore: ["change", "given back"], waits: ["display"] });
  expect(costs().looks).toBeLessThanOrEqual(6);

  // Market is opened again. A receipt stays as it is.
  expect(await open()).toEqual(first);
  expect(costs()).toMatchObject({ transactions: 0, decidedBefore: ["change", "given back"], waits: ["display"] });
  expect(costs().looks).toBeLessThanOrEqual(6);
}, 120_000);

it("shows a decision in the next look, also the one before a new delivery", async () => {
  const { wallet, open } = await deliveries(["nothing", "nothing"]), [one, other] = await open();
  await confirmDecision(wallet, one!.id, "change", NOTE);
  expect(await wallet.reviewRecord(one!.id)).toMatchObject({ quote: null, historyAvailable: true, entries: [{ action: "change", note: NOTE }] });
  await confirmPayout(wallet, other!.id);
  expect(await wallet.reviewRecord(other!.id)).toMatchObject({ quote: null, historyAvailable: true, entries: [{ action: "approve" }] });
}, 60_000);
