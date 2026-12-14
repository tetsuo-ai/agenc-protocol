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

export async function startupRpc(svm: LiteSVM) {
  function account(key: Address) {
    const a = svm.getAccount(key);
    return a.exists ? {
      owner: a.programAddress, executable: a.executable, space: Number(a.space),
      lamports: Number(a.lamports), data: [Buffer.from(a.data).toString("base64"), "base64"], rentEpoch: 0,
    } : null;
  }

  const reads: Address[][] = [];
  let attempts = 0;
  let fault: "fee" | "compute" | undefined;
  const probes: (Trace & { replace: boolean; reserve: boolean })[] = [];
  const sends: (Trace & { bytes: number; sha256: string; keys: Address[]; signature: string })[] = [];
  const receipts = new Map<string, unknown>();
  const errors: unknown[] = [];
  function respond({ method, params }: Request) {
    const context = { slot: Number(svm.getClock().slot) };
    if (method === "getBalance") return { context, value: Number(svm.getBalance(params[0] as Address) ?? 0n) };
    if (method === "getMinimumBalanceForRentExemption")
      return Number(svm.minimumBalanceForRentExemption(BigInt(params[0] as number)));
    if (method === "getAccountInfo") return { context, value: account(params[0] as Address) };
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
        receipts.has(sig) ? { err: null, confirmationStatus: "confirmed" } : null) };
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
        if (!("postAccounts" in sim)) throw Error(sim.meta().logs().join("\n"));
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

    const outcome = svm.sendTransaction(tx);
    if ("err" in outcome) throw Error(outcome.meta().logs().join("\n"));
    const signature = getSignatureFromTransaction(tx);
    const postBalances = keys.map(balance);
    const fee = feePaid(postBalances);
    const instructions = msg.instructions.map(ix => ({
      programId: keys[ix.programAddressIndex], accounts: (ix.accountIndices ?? []).map(i => keys[i]),
      data: getBase58Decoder().decode(ix.data ?? new Uint8Array()),
    }));
    receipts.set(signature, {
      transaction: { signatures: [signature], message: { accountKeys: keys.map(pubkey => ({ pubkey })), instructions } },
      meta: { err: null, fee, preBalances, postBalances, logMessages: outcome.logs() },
    });
    sends.push({
      tx, bytes: wire.length, sha256: createHash("sha256").update(wire).digest("hex"),
      units: Number(outcome.computeUnitsConsumed()), fee, keys, signature, preBalances, postBalances,
    });
    return signature;
  }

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
    rpcUrl: `http://127.0.0.1:${address.port}`, probes, sends, reads,
    get attempts() { return attempts; },
    setFault(value?: typeof fault) { fault = value; },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (errors.length) throw new AggregateError(errors, "Unexpected VM RPC call");
    },
  };
}
