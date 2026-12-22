import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAddressDecoder, type Address } from "@solana/kit";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import { WalletError } from "../src/errors.js";
import { purchaseDeposits, requestDeposits } from "../src/market.js";

const address = (fill: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(fill));
const unheard: unknown[] = [];
const hear = (error: unknown): void => { unheard.push(error); };
afterEach(() => { process.off("unhandledRejection", hear); unheard.length = 0; });

it.each([["a request", requestDeposits], ["a hire", purchaseDeposits]])("refuses the quote of %s when the connection is busy, and ends nothing else", async (_, deposits) => {
  process.on("unhandledRejection", hear);
  const busy = async (): Promise<never> => { throw new WalletError("NETWORK", "The network could not be reached. Try again in a moment."); };
  const chain = { readRawAccount: busy, readAccountInfo: busy, getMinimumBalanceForRentExemption: async () => 1n } as unknown as Chain;
  await expect(deposits(chain, address(1), undefined, address(2))).rejects.toMatchObject({ code: "NETWORK" });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(unheard).toEqual([]);
});

/** `Promise.all([read(a), read(await derive(b))])`: while b is derived nobody listens to the first read. */
function unheardReads(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const holds = (node: ts.Node, wanted: (inner: ts.Node) => boolean): boolean => {
    let found = false;
    const look = (inner: ts.Node): void => {
      if (found || ts.isFunctionLike(inner)) return;
      if (wanted(inner)) found = true; else ts.forEachChild(inner, look);
    };
    look(node);
    return found;
  };
  const places: string[] = [];
  const visit = (node: ts.Node): void => {
    const list = ts.isCallExpression(node) && /^Promise\.\w+$/.test(node.expression.getText()) ? node.arguments[0] : undefined;
    if (list && ts.isArrayLiteralExpression(list)) {
      let started = false;
      for (const entry of list.elements) {
        if (started && holds(entry, ts.isAwaitExpression)) places.push(`${path.basename(file)}:${source.getLineAndCharacterOfPosition(entry.getStart()).line + 1}`);
        started ||= holds(entry, ts.isCallExpression);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return places;
}

it("starts no read in the wallet or the worker before somebody listens to it", () => {
  const packages = fileURLToPath(new URL("../../", import.meta.url));
  const files = ["agenc-wallet/src", "agenc-worker/src"].flatMap(folder =>
    readdirSync(path.join(packages, folder), { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".ts")).map(name => path.join(packages, folder, name)));
  expect(files.length).toBeGreaterThan(50);
  expect(files.flatMap(unheardReads)).toEqual([]);
});
