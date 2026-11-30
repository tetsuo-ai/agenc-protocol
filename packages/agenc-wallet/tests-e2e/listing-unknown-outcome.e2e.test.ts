// W2 (0.1.20): a listing send whose outcome is unknown is not sent again on top of itself.
//
// On mainnet (2026-11-30) listing sends ended with "Listing transport timed out; the
// transport supplied no SDK retry-safe pre-broadcast proof; the submission outcome for
// local wire signature ... is unknown". One such signature was finalized, two never
// landed, and the wallet sent listings for the same agent again on later passes.
//
// The sandbox knows at once whether a send landed; the live connection does not until
// the blockhash has expired. Here the chain answers as the live one does: "pending"
// until the test says the blockhash has expired.
import { getCompiledTransactionMessageDecoder, getSignatureFromTransaction, type Address } from "@solana/kit";
import { getCreateServiceListingDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { readListing } from "../src/market.js";
import { abortableTransport, transportSignal } from "../src/transport-scope.js";
import { eventually, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

const EARN = {
  executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"], mode: "sandboxed" as const,
    envAllowlist: [], timeoutMs: 10_000 },
  pollIntervalMs: 600_000,
};
const CREATE = getCreateServiceListingDiscriminatorBytes();

let world: World | undefined;
afterEach(async () => {
  await world?.wallet.close();
  world = undefined;
});

function createsListing(messageBytes: Parameters<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>[0]): boolean {
  const message = getCompiledTransactionMessageDecoder().decode(messageBytes);
  return ("instructions" in message ? message.instructions : []).some((ix) => {
    const data = ix.data ?? new Uint8Array();
    return CREATE.every((byte, i) => data[i] === byte);
  });
}

/**
 * A world whose first listing create times out: `after` the transaction reached the
 * chain (it lands), or `before` it did (it never lands).
 */
async function timingOut(when: "after" | "before") {
  const seen = { creates: [] as string[], landed: new Set<string>(), expired: false, outcomeChecks: 0, stall: false, armed: false };
  world = await startWorld({
    earn: EARN,
    config: { listingTimeoutMs: 500, ...(process.env.W2_LOG && { log: (line: string) => console.log("LOG", line) }) },
    transport: (base) => ({ ...base, async sendAndConfirm(transaction, beforeSend) {
      if (!seen.armed || !createsListing(transaction.messageBytes)) return base.sendAndConfirm(transaction, beforeSend);
      const signature = getSignatureFromTransaction(transaction);
      seen.creates.push(signature);
      if (!seen.stall) {
        const result = await base.sendAndConfirm(transaction, beforeSend);
        seen.landed.add(result.signature);
        return result;
      }
      seen.stall = false;
      if (when === "after") {
        const result = await base.sendAndConfirm(transaction, beforeSend);
        seen.landed.add(result.signature);
      }
      // The response never comes: the listing transport gives up.
      await abortableTransport(transportSignal(), () => new Promise<never>(() => {}));
      throw new Error("unreachable");
    } }),
    chain: (base) => ({ ...base,
      async listingSendOutcome(receipt) {
        seen.outcomeChecks += 1;
        // The status view does not show the stalled send even where it landed (a node
        // without its history, a refused read): pending until its blockhash has
        // expired, as on the live network, then taken for one that never landed.
        if (seen.landed.has(receipt.signature) && receipt.signature !== seen.creates[0]) return "landed";
        return seen.expired ? "failed" : "pending";
      },
    }),
  });
  const { wallet } = world;
  // The house's own listing is made; from here the wallet's first listing create stalls.
  seen.stall = true;
  seen.armed = true;
  const agent = await wallet.createAgent("Writer");
  await setEarnWithApproval(wallet, agent.id, true, 10);
  await setOfferWithApproval(wallet, agent.id, { name: "Line Writer", summary: "One friendly line.", price: { usdCents: 30 } });
  return { wallet, agentId: agent.id, seen };
}

const offer = async (wallet: World["wallet"], agentId: string) =>
  (await wallet.overview()).agents.find((agent) => agent.id === agentId)!.earn.offers[0]!;

it("settles a listing create that timed out after it was sent from the chain, without sending it again", async () => {
  const { wallet, agentId, seen } = await timingOut("after");
  await eventually(async () => { await wallet.tick(); return seen.creates.length >= 1; });
  for (let i = 0; i < 5; i++) await wallet.tick();
  expect(seen.creates).toHaveLength(1);
  // Its blockhash expired and no status view shows it; the listing is on the chain.
  seen.expired = true;
  await eventually(async () => { await wallet.tick(); return ["being_checked", "live"].includes((await offer(wallet, agentId)).status); });
  expect(seen.creates).toHaveLength(1);
  const listing = (await offer(wallet, agentId)).listing as Address;
  expect(await readListing(world!.sandbox.chain, listing)).not.toBeNull();
}, 60_000);

it("sends a listing create that timed out before it was sent once more, only after it is known not to have landed", async () => {
  const { wallet, agentId, seen } = await timingOut("before");
  await eventually(async () => { await wallet.tick(); return seen.creates.length >= 1; });
  // Unknown: several passes, and nothing more is sent for this agent.
  for (let i = 0; i < 5; i++) await wallet.tick();
  expect(seen.creates).toHaveLength(1);
  expect(seen.outcomeChecks).toBeGreaterThan(0);
  expect((await offer(wallet, agentId)).status).not.toBe("live");
  // Its blockhash expired and it is not on the chain: sent again, once.
  seen.expired = true;
  await eventually(async () => { await wallet.tick(); return ["being_checked", "live"].includes((await offer(wallet, agentId)).status); });
  for (let i = 0; i < 3; i++) await wallet.tick();
  // (The sandbox keeps one blockhash, so the new send may carry the same signature.)
  expect(seen.creates).toHaveLength(2);
}, 60_000);
