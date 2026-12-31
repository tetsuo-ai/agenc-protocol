// Expose only the test VM on a transient loopback port. The CLI uses its
// normal HTTP client, including the contextual table and protocol read.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  getBase58Decoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder,
  getSignatureFromTransaction, getTransactionDecoder, type Address, type Transaction,
} from "@solana/kit";
import { getAddressLookupTableDecoder } from "@solana-program/address-lookup-table";
import { AGENC_COORDINATION_PROGRAM_ADDRESS } from "@tetsuo-ai/marketplace-sdk";
import type { LiteSVM } from "litesvm";
import { transactionAccounts } from "../src/work-simulation.js";

interface Request {
  id: string;
  method: string;
  params: unknown[];
}

interface Trace {
  tx: Transaction;
  units: number;
  fee: number;
  preBalances: number[];
  postBalances: number[];
}

/** The same RPC fixture can run in process, without a loopback socket. */
export function vmRpc(svm: LiteSVM) {
  function account(key: Address) {
    const a = svm.getAccount(key);
    return a.exists ? {
      owner: a.programAddress, executable: a.executable, space: Number(a.space),
      lamports: Number(a.lamports), data: [Buffer.from(a.data).toString("base64"), "base64"], rentEpoch: 0,
    } : null;
  }

  const reads: Address[][] = [];
  let attempts = 0;
  let requests = 0;
  let reserveUnits = 0;
  let beforeSend: ((signature: string, wire: string) => void) | undefined;
  let fault: "fee" | "compute" | undefined;
  const probes: (Trace & { replace: boolean; reserve: boolean })[] = [];
  const sends: (Trace & { signedUnits: number; bytes: number; sha256: string; keys: Address[]; signature: string })[] = [];
  const failures = new Map<string, unknown>();
  const receipts = new Map<string, unknown>();
  const errors: unknown[] = [];
  function respond({ method, params }: Request) {
    requests++;
    const options = params[1] as { accounts?: unknown; searchTransactionHistory?: boolean } | undefined;
    if (method === "sendTransaction" || (method === "simulateTransaction" && !options?.accounts)) reserveUnits += 3;
    if (method === "getSignatureStatuses" && !options?.searchTransactionHistory) reserveUnits++;
    const context = { slot: Number(svm.getClock().slot) };
    if (method === "getBalance") return { context, value: Number(svm.getBalance(params[0] as Address) ?? 0n) };
    if (method === "getMinimumBalanceForRentExemption")
      return Number(svm.minimumBalanceForRentExemption(BigInt(params[0] as number)));
    if (method === "getAccountInfo") return { context, value: account(params[0] as Address) };
    if (method === "getProgramAccounts") {
      type Filter = { dataSize: number } | { memcmp: { encoding: string; bytes: string; offset: number } };
      const { filters, encoding, dataSlice, withContext } = params[1] as {
        filters: Filter[]; encoding: string; dataSlice?: { offset: number; length: number }; withContext?: boolean;
      };
      if (params[0] !== AGENC_COORDINATION_PROGRAM_ADDRESS || encoding !== "base64" || !filters.length)
        throw Error("Unexpected program scan");
      // The buyer's jobs and claims were created by the recorded transactions.
      const keys = new Set(sends.flatMap(row => row.keys));
      const value = [...keys].flatMap(pubkey => {
        const a = svm.getAccount(pubkey);
        if (!a.exists || a.programAddress !== params[0]) return [];
        const match = filters.every(filter => {
          if ("dataSize" in filter) return a.data.length === filter.dataSize;
          const { encoding, bytes, offset } = filter.memcmp;
          if (encoding !== "base64") throw Error("Unexpected scan encoding");
          const value = Buffer.from(bytes, "base64");
          return value.equals(Buffer.from(a.data.slice(offset, offset + value.length)));
        });
        if (!match) return [];
        const item = account(pubkey)!;
        if (dataSlice) item.data[0] = Buffer.from(a.data.slice(Number(dataSlice.offset), Number(dataSlice.offset) + Number(dataSlice.length))).toString("base64");
        return [{ pubkey, account: item }];
      });
      return withContext ? { context, value } : value;
    }
    if (method === "getMultipleAccounts") {
      const keys = params[0] as Address[];
      reads.push(keys);
      return { context, value: keys.map(account) };
    }
    if (method === "getRecentPrioritizationFees") return [];
    if (method === "getLatestBlockhash")
      return { context, value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 200 } };
    if (method === "getSignatureStatuses")
      return { context, value: (params[0] as string[]).map(sig =>
        receipts.has(sig) ? { err: failures.get(sig) ?? null, confirmationStatus: "confirmed" } : null) };
    if (method === "getSignaturesForAddress")
      return sends.filter(s => s.keys.includes(params[0] as Address)).reverse().map(({ signature }) => ({ signature, err: null }));
    if (method === "getTransaction") return receipts.get(String(params[0])) ?? null;
    if (method !== "simulateTransaction" && method !== "sendTransaction") throw Error(method);

    if (method === "sendTransaction") attempts++;
    const wire = Buffer.from(String(params[0]), "base64");
    const tx = getTransactionDecoder().decode(wire);
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (msg.version !== 0) throw Error("Expected a v0 message");
    const tables: Record<string, Address[]> = {};
    for (const { lookupTableAddress: key } of msg.addressTableLookups ?? []) {
      const table = svm.getAccount(key);
      if (!table.exists) throw Error("Missing table");
      tables[key] = getAddressLookupTableDecoder().decode(table.data).addresses;
    }
    const keys = transactionAccounts(tx, tables);
    const balance = (key: Address) => Number(svm.getBalance(key) ?? 0n);
    const preBalances = keys.map(balance);
    const feePaid = (post: number[]) => post.reduce((fee, amount, i) => fee + (preBalances[i]! - amount), 0);
    if (method === "simulateTransaction") {
      const options = params[1] as { replaceRecentBlockhash?: boolean; accounts?: { addresses: Address[] } };
      const replace = options.replaceRecentBlockhash === true;
      const probe = replace ? { ...tx, messageBytes: getCompiledTransactionMessageEncoder().encode({
        ...msg, lifetimeToken: svm.latestBlockhash(),
      }) } as Transaction : tx;
      svm.withSigverify(false);
      try {
        const sim = svm.simulateTransaction(probe);
        if (!("postAccounts" in sim)) {
          const error = sim.err();
          if (typeof error !== "number" && "index" in error && "err" in error) {
            const kind = error.err();
            if (typeof kind !== "number" && "code" in kind) {
              return { context, value: {
                err: { InstructionError: [error.index, { Custom: kind.code }] },
                logs: sim.meta().logs(), unitsConsumed: Number(sim.meta().computeUnitsConsumed()),
              } };
            }
          }
          throw Error(sim.meta().logs().join("\n"));
        }
        const post = new Map(sim.postAccounts().map(a => [a.address, Number(a.lamports)]));
        const postBalances = keys.map((key, i) => post.get(key) ?? preBalances[i]!);
        const fee = feePaid(postBalances);
        const unitsConsumed = Number(sim.meta().computeUnitsConsumed());
        probes.push({ tx, units: unitsConsumed, fee, replace, reserve: !!options.accounts, preBalances, postBalances });
        const accounts = options.accounts?.addresses.map(key => ({ ...account(key), lamports: postBalances[keys.indexOf(key)] }));
        // Change just the final response, after pricing and reservation checks.
        const value = { err: null, unitsConsumed, fee, preBalances, postBalances, accounts };
        if (!replace && fault === "fee") value.fee++;
        if (!replace && fault === "compute") value.unitsConsumed++;
        return { context, value };
      } finally {
        svm.withSigverify(true);
      }
    }

    beforeSend?.(getSignatureFromTransaction(tx), wire.toString("base64"));
    // Independent check of the signed wire, including setup operations for
    // which the client only performs a provisional compute estimate.
    const signed = svm.simulateTransaction(tx);
    // A race can pass preflight and fail on chain. Keep its actual signature, fee and program error.
    if (!("postAccounts" in signed) && !signed.meta().logs().some(line => line.includes("CooldownNotElapsed")))
      throw Error(signed.meta().logs().join("\n"));
    const signedUnits = Number(signed.meta().computeUnitsConsumed());
    const outcome = svm.sendTransaction(tx);
    const signature = getSignatureFromTransaction(tx);
    if ("err" in outcome) {
      const problem = outcome.err();
      if (typeof problem === "number" || !("index" in problem) || !("err" in problem)) throw Error("Unexpected VM failure");
      const kind = problem.err();
      if (typeof kind === "number" || !("code" in kind) || kind.code !== 6152) throw Error(outcome.meta().logs().join("\n"));
      failures.set(signature, { InstructionError: [problem.index, { Custom: kind.code }] });
      svm.expireBlockhash();
    }
    const meta = "err" in outcome ? outcome.meta() : outcome;
    const postBalances = keys.map(balance);
    const fee = feePaid(postBalances);
    const instructions = msg.instructions.map(ix => ({
      programId: keys[ix.programAddressIndex], accounts: (ix.accountIndices ?? []).map(i => keys[i]),
      data: getBase58Decoder().decode(ix.data ?? new Uint8Array()),
    }));
    receipts.set(signature, {
      transaction: { signatures: [signature], message: { accountKeys: keys.map(pubkey => ({ pubkey })), instructions } },
      meta: { err: failures.get(signature) ?? null, fee, preBalances, postBalances, logMessages: meta.logs() },
    });
    sends.push({
      tx, signedUnits, bytes: wire.length, sha256: createHash("sha256").update(wire).digest("hex"),
      units: Number(meta.computeUnitsConsumed()), fee, keys, signature, preBalances, postBalances,
    });
    return signature;
  }

  return {
    respond, probes, sends, reads, errors, failures,
    get attempts() { return attempts; },
    get requests() { return requests; },
    get reserveUnits() { return reserveUnits; },
    onSend(check?: typeof beforeSend) { beforeSend = check; },
    setFault(value?: typeof fault) { fault = value; },
  };
}

export async function startupRpc(svm: LiteSVM) {
  const rpc = vmRpc(svm);
  const { respond, errors } = rpc;
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const request: Request = JSON.parse(body);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: respond(request) }));
    } catch (error) {
      errors.push(error);
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected loopback");
  return {
    rpcUrl: `http://127.0.0.1:${address.port}`, probes: rpc.probes, sends: rpc.sends, reads: rpc.reads,
    get attempts() { return rpc.attempts; },
    get requests() { return rpc.requests; },
    get reserveUnits() { return rpc.reserveUnits; },
    onSend: rpc.onSend, setFault: rpc.setFault,
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (errors.length) throw new AggregateError(errors, "Unexpected VM RPC call");
    },
  };
}
