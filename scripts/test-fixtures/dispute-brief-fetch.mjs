// Offline replay for the operator CLI. Unknown URLs and calls fail the test.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(new URL("../../tests-integration/package.json", import.meta.url));
const bs58 = require("bs58");
export const fixture = JSON.parse(readFileSync(new URL("./dispute-brief.json", import.meta.url)));

// On CLI replays, fail the process even if an optional evidence read catches
// the exception. Only the public-key and decoding APIs are needed.
if (process.argv[1]?.endsWith("/agenc-dispute-brief")) {
  const web3 = require("@solana/web3.js");
  const forbidden = () => {
    process.exitCode = 1;
    throw new Error("Unexpected transaction or signer API");
  };
  for (const name of [
    "Keypair",
    "Transaction",
    "VersionedTransaction",
    "TransactionMessage",
    "Message",
    "MessageV0",
    "TransactionInstruction",
    "Connection",
  ]) {
    web3[name] = new Proxy(web3[name], {
      construct: forbidden,
      get: (target, key) => (typeof target[key] === "function" ? forbidden : target[key]),
    });
  }
}

export function readers(f = structuredClone(fixture)) {
  return {
    async rpc(method, args = []) {
      const [address, options] = args;
      if (method !== "getGenesisHash" && options?.commitment !== "finalized")
        throw new Error("Expected a finalized RPC read");
      switch (method) {
        case "getGenesisHash":
          return f.mainnet;
        case "getAccountInfo":
          return { value: f.accounts[address] ?? null };
        case "getProgramAccounts":
          return Object.entries(f.accounts)
            .filter(([, account]) => {
              const bytes = Buffer.from(account.data[0], "base64");
              return (
                account.owner === address &&
                options.filters.every(({ memcmp: { offset, bytes: expected } }) => {
                  const filter = bs58.decode(expected);
                  return bytes.subarray(offset, offset + filter.length).equals(filter);
                })
              );
            })
            .map(([pubkey, account]) => ({ pubkey, account }));
        case "getSignaturesForAddress":
          return f.signatures[address] ?? [];
        case "getTransaction":
          return f.transactions[address] ?? null;
        default:
          throw new Error("Unexpected RPC method " + method);
      }
    },
    async get(url) {
      if (!Object.hasOwn(f.content, url)) throw new Error("HTTP 404");
      return Buffer.from(f.content[url]);
    },
  };
}

const io = readers();
globalThis.fetch = async (url, init) => {
  if (url === "https://rpc.fixture.invalid" && init.method === "POST") {
    const { id, method, params } = JSON.parse(init.body);
    return Response.json({ jsonrpc: "2.0", id, result: await io.rpc(method, params) });
  }
  if (init.method === "GET") return new Response(await io.get(url));
  throw new Error("Unexpected network request");
};
