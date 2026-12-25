// The chosen connection and the one that steps in, over the genuine connection code and over one clock that jumps whenever somebody waits.
import {
  address, generateKeyPairSigner, getSignatureFromTransaction, getTransactionDecoder, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type RpcTransport,
} from "@solana/kit";
import { createMarketplaceClient, type SignedTransaction } from "@tetsuo-ai/marketplace-sdk";
import { approvedSend } from "../src/approved-send.js";
import { createRpcChain, transferInstruction } from "../src/chain.js";
import type { PollPolicy } from "../src/poll-policy.js";
import { PUBLIC_STAND_IN, RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { inTransportScope, type PendingListingSend } from "../src/transport-scope.js";

export const me = address("11111111111111111111111111111111"), agencUrl = "https://marketplace.agenc.tech/api/rpc?client=fixture";
export const no = (statusCode: number, headers: Record<string, string> = {}) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode, headers: new Headers(headers), message: "No" } as never);
export const unreachable = () => Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ECONNREFUSED") });
/** What a call gets, by its method and as the how manieth of them. Nothing is a plain answer, and `{ error }` an answer that is one. */
export type Say = (method: string, n: number) => unknown;
type Side = "own" | "agenc" | "public";
const HOSTS = { own: ["https://rpc.example", rpcLimitFor("rpc.example")], agenc: [agencUrl, rpcLimitFor("marketplace.agenc.tech")], public: ["https://api.mainnet-beta.solana.com", PUBLIC_STAND_IN] } as const;

/** Both of them. The chosen one answers with a balance of 1 and the other one with 2. The slot of an answer goes with the clock. */
export function connections<Chosen extends Side, Other extends Side>(chosen: Chosen, other: Other, say: Say = () => undefined, otherSays: Say = () => undefined,
  options: { polls?: PollPolicy; random?: () => number; behind?: () => number; network?: "mainnet" | "devnet"; now?: number; /** Called when somebody begins to wait. */ sleeps?: () => void } = {}) {
  const begun = options.now ?? 1_000_000;
  let now = begun;
  const clock = { now: () => now, sleep: async (ms: number, signal?: AbortSignal) => { options.sleeps?.(); signal?.throwIfAborted(); now += ms; } }, log: string[] = [];
  const asked: { by: Chosen | Other; method: string; at: number; wire: unknown }[] = [];
  const told = (polls: PollPolicy | undefined) => polls && { onRefusal: (ms: number | null, reset?: number) => polls.noteRefusal(ms, reset), onAnswer: (at: number) => polls.noteAnswer(at) };
  const limit = new RpcLimit({ ...HOSTS[chosen][1], ...clock, ...told(options.polls) }), otherLimit = new RpcLimit({ ...HOSTS[other][1], ...clock, ...told(options.polls?.elsewhere) });
  const transport = (by: Chosen | Other, say: Say) => (async ({ payload }) => {
    const { method, id, params } = payload as { method: string; id: string; params: unknown[] };
    asked.push({ by, method, at: now - begun, wire: params[0] });
    // Each call takes its time.
    now += 40;
    const said = await say(method, asked.filter(row => row.by === by && row.method === method).length);
    if (said instanceof Error) throw said;
    if (said && typeof said === "object" && "error" in said) return { jsonrpc: "2.0", id, ...said };
    const slot = 1_000 + Math.floor((now - begun) / 400) - (by === chosen ? options.behind?.() ?? 0 : 0);
    const value = (value: unknown) => ({ jsonrpc: "2.0", id, result: { context: { slot }, value } }), result = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "getBalance": return value(by === chosen ? 1 : 2);
      case "getAccountInfo": return value(null);
      case "getMultipleAccounts": return value((params[0] as string[]).map(() => null));
      case "getProgramAccounts": return result([]);
      case "simulateTransaction": return value({ err: null, unitsConsumed: 1_000 });
      case "getRecentPrioritizationFees": return result([]);
      case "getLatestBlockhash": return value({ blockhash: "1".repeat(32), lastValidBlockHeight: 150 });
      case "sendTransaction": return result(getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"))));
      case "getSignatureStatuses": return value([said === undefined ? { confirmationStatus: "confirmed", err: null } : said]);
      case "getEpochInfo": return result({ blockHeight: said ?? 100, absoluteSlot: slot });
      default: throw new Error(method);
    }
  }) as RpcTransport;
  const chain = createRpcChain({ network: options.network ?? "mainnet", rpcUrl: HOSTS[chosen][0], limit, transport: transport(chosen, say), ...(options.polls && { polls: options.polls }),
    standIn: { ...(other === "agenc" && { rpcUrl: agencUrl }), limit: otherLimit, transport: transport(other, otherSays), log: line => log.push(line), ...(options.random && { random: options.random }) } });
  const by = (method?: string) => asked.filter(row => !method || row.method === method).map(row => row.by);
  return { chain, limit, otherLimit, asked, by, log, now: () => now, wait: (ms: number) => { now += ms; }, balance: async () => Number(await chain.getBalance(me)),
    /** What is asked beside the caller has its answer after this. */
    settled: () => new Promise<void>(resolve => { setTimeout(resolve, 5); }) };
}

/** A payment that was signed in a step before the one that sends it. */
export async function signedBefore({ chain, balance }: Pick<ReturnType<typeof connections>, "chain" | "balance">) {
  const signer = await generateKeyPairSigner(), { transport } = chain.clientFor(signer, { review: true });
  let signed: SignedTransaction | undefined;
  await approvedSend(async () => {
    await balance();
    return createMarketplaceClient({ signer, transport: { ...transport, sendAndConfirm: async tx => { signed = tx; return { signature: getSignatureFromTransaction(tx), logs: [] }; } } })
      .send([transferInstruction(signer, signer.address, 1n)]);
  });
  return { transport, signed: signed! };
}

/** A payment as the wallet makes one: a read before it, the checks of its cost, one signature, and its confirmation. `yes`: a person approved it. */
export async function pay({ chain, balance }: Pick<ReturnType<typeof connections>, "chain" | "balance">, yes = true) {
  const signer = await generateKeyPairSigner(), receipts: PendingListingSend[] = [], confirmed: string[] = [];
  const step = async () => {
    await balance();
    return inTransportScope({ signal: new AbortController().signal, sending: receipt => { receipts.push(receipt); }, confirmed: signature => { confirmed.push(signature); } },
      () => chain.clientFor(signer, { review: true }).send([transferInstruction(signer, signer.address, 1n)]));
  };
  return { sent: yes ? approvedSend(step) : step(), receipts, confirmed };
}
