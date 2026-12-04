// Offline replay for the operator CLI. Unknown URLs and calls fail the test.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(new URL("../../tests-integration/package.json", import.meta.url));
const bs58 = require("bs58");
export const fixture = JSON.parse(readFileSync(new URL("./dispute-brief.json", import.meta.url)));

export function readers(f = structuredClone(fixture)) {
  return {
    async rpc(method, args = []) {
      const [address, options] = args;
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
    const { method, params } = JSON.parse(init.body);
    return Response.json({ result: await io.rpc(method, params) });
  }
  if (init.method === "GET") return new Response(await io.get(url));
  throw new Error("Unexpected network request");
};
