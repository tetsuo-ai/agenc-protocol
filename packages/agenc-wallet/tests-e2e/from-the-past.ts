// What a node that is behind still says of a test VM: its accounts, its transactions and its clock as they were a moment ago. A
// transaction that is handed to it is checked against that, and lands on the network all the same.
import { getAddressLookupTableDecoder } from "@solana-program/address-lookup-table";
import { address, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder, lamports, type Address, type Transaction } from "@solana/kit";
import type { LiteSVM } from "litesvm";
import { transactionAccounts } from "../src/work-simulation.js";
import { vmRpc } from "./startup-rpc.js";

type Asked = { id: string; method: string; params: unknown[] };
type Held = ReturnType<LiteSVM["getAccount"]>;
const CLOCK = address("SysvarC1ock11111111111111111111111111111111"), SYSTEM = address("11111111111111111111111111111111");
/** What a node says in place of a result, with HTTP 200. */
export class Refusal extends Error { constructor(readonly error: object) { super(JSON.stringify(error)); } }

function accountsOf(svm: LiteSVM, tx: Transaction): Address[] {
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes), tables: Record<string, Address[]> = {};
  if (message.version === 0) for (const { lookupTableAddress: key } of message.addressTableLookups ?? []) {
    const table = svm.getAccount(key);
    if (table.exists) tables[key] = getAddressLookupTableDecoder().decode(table.data).addresses;
  }
  return transactionAccounts(tx, tables);
}

/** Remembers from now on what each account held before it changed, and when each transaction landed. */
export function pastOf(svm: LiteSVM) {
  const changes = new Map<Address, { at: number; before: Held }[]>(), landed = new Map<string, number>(), refused = new Map<string, { at: number; what: string }>();
  const execute = svm.sendTransaction.bind(svm);
  svm.sendTransaction = tx => {
    const keys = [...new Set(accountsOf(svm, tx))], before = keys.map(key => svm.getAccount(key)), outcome = execute(tx), at = Date.now();
    if ("err" in outcome) return outcome;
    landed.set(String(getSignatureFromTransaction(tx)), at);
    keys.forEach((key, i) => { if (!changes.get(key)?.push({ at, before: before[i]! })) changes.set(key, [{ at, before: before[i]! }]); });
    return outcome;
  };
  const put = (key: Address, held: Held) => svm.setAccount(held.exists ? held as Parameters<LiteSVM["setAccount"]>[0]
    : { address: key, data: new Uint8Array(), programAddress: SYSTEM, lamports: lamports(0n), executable: false, space: 0n });

  /** A node that is so many ms behind the `network`. `height` is that of the network's newest block. */
  function node(network: (request: Asked) => unknown, height: () => number, blockMs: number) {
    return (request: Asked, lateMs: number): unknown => {
      const now = Date.now(), at = now - lateMs, { method, params } = request;
      const held = (key: Address): Held => {
        const account = changes.get(key)?.find(change => change.at > at)?.before ?? svm.getAccount(key);
        if (key !== CLOCK || !account.exists) return account;
        const data = Buffer.from(account.data);
        data.writeBigInt64LE(data.readBigInt64LE(32) - BigInt(Math.round(lateMs / 1000)), 32);
        return { ...account, data: new Uint8Array(data) };
      };
      const view = vmRpc(new Proxy(svm, { get(vm, name) {
        if (name === "getAccount") return held;
        if (name === "getBalance") return (key: Address) => { const account = held(key); return account.exists ? account.lamports : null; };
        const value = Reflect.get(vm, name, vm) as unknown;
        return typeof value === "function" ? value.bind(vm) as unknown : value;
      } }));
      const simulated = (wire: unknown, options: object) => {
        const keys = [...new Set(accountsOf(svm, getTransactionDecoder().decode(Buffer.from(String(wire), "base64"))))].filter(key => key !== CLOCK);
        const present = keys.map(key => svm.getAccount(key));
        keys.forEach(key => put(key, held(key)));
        try { return view.respond({ id: request.id, method: "simulateTransaction", params: [wire, options] }); }
        finally { keys.forEach((key, i) => put(key, present[i]!)); }
      };
      const context = { slot: 0 }, late = Math.round(lateMs / blockMs);
      switch (method) {
        case "getProgramAccounts": view.sends.push({ keys: [...new Set([...changes.keys(), ...everything()])] } as never); return view.respond(request);
        case "getAccountInfo": case "getMultipleAccounts": case "getBalance": network({ ...request, method: "getEpochInfo", params: [] }); return view.respond(request);
        case "simulateTransaction": return simulated(params[0], params[1] as object);
        case "getSignatureStatuses": {
          const { value } = network(request) as { value: unknown[] };
          return { context, value: value.map((status, i) => (landed.get((params[0] as string[])[i]!) ?? refused.get((params[0] as string[])[i]!)?.at ?? 0) > at ? null : status) };
        }
        case "getTransaction": return (landed.get(String(params[0])) ?? 0) > at ? null : network(request);
        case "getSignaturesForAddress": {
          const { before, limit = 1_000 } = (params[1] ?? {}) as { before?: string; limit?: number };
          const all = (network({ ...request, params: [params[0], { limit: 1_000 }] }) as { signature: string }[]).filter(row => (landed.get(row.signature) ?? 0) <= at);
          const from = before === undefined ? 0 : all.findIndex(row => row.signature === before) + 1;
          return all.slice(from, from + Number(limit));
        }
        case "getEpochInfo": {
          const tip = network(request) as { absoluteSlot: number };
          return { ...tip, blockHeight: height() - late, absoluteSlot: tip.absoluteSlot - late };
        }
        case "sendTransaction": {
          if (!(params[1] as { skipPreflight?: boolean } | undefined)?.skipPreflight) {
            const answer = simulated(params[0], {}) as { value: { err: unknown; logs?: string[] } };
            if (answer.value.err) throw new Refusal({ code: -32002, message: "Transaction simulation failed", data: { err: answer.value.err, logs: answer.value.logs ?? [], accounts: null, unitsConsumed: 0, returnData: null } });
          }
          try { return network(request); }
          catch (error) {
            if (error instanceof Refusal) throw error;
            // It passed the check of a node that does not know better, and fails on the network.
            const signature = String(getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"))));
            refused.set(signature, { at: now, what: /^Program log: Instruction: (\w+)/m.exec(String((error as Error).message))?.[1] ?? "something else" });
            return signature;
          }
        }
        default: return network(request);
      }
    };
  }
  let everything: () => Address[] = () => [];
  return { node, landed,
    /** Transactions that landed and were refused there: what they wanted was done already, or not possible any more. */
    refused,
    /** All accounts that a scan can find. */
    scans(keys: () => Address[]) { everything = keys; } };
}
export type Past = ReturnType<typeof pastOf>;
