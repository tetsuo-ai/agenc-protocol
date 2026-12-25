// The service's sentences reach people who never heard of a wallet: on their screen it is their balance, an agent's own
// money, or Market. This reads every text of the sources and names the ones that have the word.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const src = path.resolve(import.meta.dirname, "../src");
/** On its own, not a part of a name such as `wallet.quoteHire`, `agenc-wallet` or `wallet:<id>`. */
const WORD = /(?<![\w-])wallets?(?![\w:-]|\.\w)/i;
/** Read by whoever runs a command, by another program, in the log, or by the owner of a bot, never on a screen of Market. */
const OTHER_READERS = ["cli.ts", "client/unlock.ts", "owner-restore.ts", "owner-seal.ts", "socket-path.ts", "standalone.ts", "unlock-server.ts", "vault.ts"];

function texts(file: string): string[] {
  const found: string[] = [];
  const say = (text: string) => { const words = text.replace(/\s+/g, " ").trim(); if (WORD.test(words) && words.includes(" ")) found.push(words); };
  (function look(node: ts.Node): void {
    if (ts.isStringLiteralLike(node)) say(node.text);
    else if (ts.isTemplateExpression(node)) say(node.head.text + node.templateSpans.map(span => `…${span.literal.text}`).join(""));
    ts.forEachChild(node, look);
  })(ts.createSourceFile(file, readFileSync(path.join(src, file), "utf8"), ts.ScriptTarget.Latest));
  return found;
}

it("no sentence for a person in Market speaks of a wallet", () => {
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).map(file => file.replaceAll("\\", "/"))
    .filter(file => file.endsWith(".ts") && !OTHER_READERS.includes(file)).sort();
  const said = files.flatMap(file => texts(file).map(text => `${file}: ${text}`));
  // Another one is added here on purpose.
  expect(said).toEqual([
    "backup.ts: The wallet needs an absolute folder to keep its files in.",
    "backup.ts: Missing wallet receipt archive",
    // For a model.
    expect.stringMatching(/^client\/tools\.ts: Review time in seconds\./),
    expect.stringMatching(/^client\/tools\.ts: Look a service up with market_find/),
    // What a wallet of an earlier version says.
    "client/tools.ts: The wallet could not verify the USDC payout. Open this job again to check.",
    "found-orders.ts: looking for orders this wallet does not know: …",
    // To the owner of a bot.
    "owner-guard.ts: This wallet already has a passphrase.",
    "room-work.ts: The room needs the wallet's verified job scope.",
    "rpc-limit.ts: The wallet's other calls held the Solana connection. This background check was left out.",
    "sandbox.ts: the sandbox thread is written by the wallet directly",
    "server.ts: The wallet's socket needs an absolute path.",
    "server.ts: The wallet's socket path is too long for this system. Use a shorter folder.",
    "server.ts: The wallet's socket folder must be private to you. Fix its permissions first.",
    "server.ts: The wallet's owner credential is too short.",
    "standing-limits.ts: The wallet's records could not be compared with the network yet. Try again in a moment.",
    // The app compares this one, word for word.
    "store.ts: The wallet is already open in another program on this computer.",
    "store.ts: The wallet's records are damaged.",
    "store.ts: The wallet's records are from a version this build cannot read.",
    "wallet.ts: The wallet needs an absolute folder to keep its files in.",
    // Only a bot sends money out of its own wallet, asks for changes there and serves by itself.
    "wallet.ts: Sent money out of …'s wallet.",
    "wallet.ts: The wallet asks for changes as soon as the agent's wallet has a little more SOL for the network fee.",
    // In the log.
    "wallet.ts: this wallet has lost it",
    "wallet.ts: This wallet keeps its services on offer by itself.",
    "wallet.ts: This wallet keeps its services on offer by itself.",
    "wallet.ts: Wallet closing",
  ]);
});
