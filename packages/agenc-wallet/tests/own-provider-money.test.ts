// The pace on a person's own provider decides when a call leaves. These hold what must not depend on that: a payment has one signature,
// it leaves only while its approval holds, what became of it is known by that signature, and finished work is not held up for long.
import { generateKeyPairSigner, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError } from "@solana/kit";
import { expect, it } from "vitest";
import { approvedSend } from "../src/approved-send.js";
import { transferInstruction } from "../src/chain.js";
import { RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { inTransportScope, type PendingListingSend } from "../src/transport-scope.js";
import { connections, no } from "./two-connections.js";

/** A payment that a person approved for `remaining` ms, with what its journal gets. `stop` ends the request it belongs to. */
async function payment({ chain }: Pick<ReturnType<typeof connections>, "chain">, remaining: () => number, stop = new AbortController()) {
  const signer = await generateKeyPairSigner(), receipts: PendingListingSend[] = [], confirmed: string[] = [];
  const sent = approvedSend(() => inTransportScope({ signal: stop.signal, sending: receipt => { receipts.push(receipt); }, confirmed: signature => { confirmed.push(signature); } },
    () => chain.clientFor(signer, { review: true }).send([transferInstruction(signer, signer.address, 1n)])), remaining);
  return { sent, receipts, confirmed };
}

it.each([["a minute", 60_000, 3], ["a moment", 1_500, 1]] as const)("hands the same signed bytes over again after a refusal, and only while the approval holds (%s)", async (_name, holds, copies) => {
  // The provider refuses the payment twice, and says to wait for two seconds. Until it takes one, nobody has seen it.
  const two: ReturnType<typeof connections<"own", "agenc">> = connections("own", "agenc", (method, n) => method === "sendTransaction" && n <= 2 ? no(429, { "retry-after": "2" }) : method === "getSignatureStatuses" && two.by("sendTransaction").length < 3 ? null
    : method === "getEpochInfo" && two.now() > 1_060_000 ? 151 : undefined);
  const { asked, now, chain } = two, until = now() + holds, { sent, receipts, confirmed } = await payment(two, () => until - now());
  if (copies === 3) expect((await sent).signature).toBe(confirmed[0]);
  else await expect(sent).rejects.toThrow();
  const wires = asked.filter(row => row.method === "sendTransaction").map(row => row.wire);
  expect(wires).toHaveLength(copies);
  expect(new Set(wires).size).toBe(1);
  expect(receipts).toHaveLength(1);
  // It counts as handed over from the first time on: only the network can say that it did not land.
  expect(chain.claimDispatched!(receipts[0]!.signature)).toBe(true);
});

it("keeps a payment that has left when its request ends in the second before the first look at it", async () => {
  const stop = new AbortController(), two = connections("own", "agenc", undefined, undefined, { sleeps: () => { if (two.by("sendTransaction").length > 0) stop.abort(new Error("The window is closed.")); } });
  const { chain, by } = two, { sent, receipts, confirmed } = await payment(two, () => Infinity, stop);
  await expect(sent).rejects.toThrow();
  expect([receipts.length, confirmed.length]).toEqual([1, 0]);
  expect(by("getSignatureStatuses")).toEqual([]);
  // Its receipt is there, and the signature tells whoever looks next that it landed. It is never "not sent".
  expect(chain.claimDispatched!(receipts[0]!.signature)).toBe(true);
  expect(await chain.sendNeverLands!(receipts[0]!).catch(() => false)).toBe(false);
  expect(await chain.reviewSendOutcome!(receipts[0]!)).toBe("landed");
  expect(by("sendTransaction")).toEqual(["own"]);
});

it("does not hand over a payment whose approval ends as it waits for its turn, and knows at once that it was never sent", async () => {
  const two = connections("own", "agenc"), { chain, limit, by } = two, run = limit.run.bind(limit);
  let left = 60_000;
  limit.run = (call, how) => { if (how?.method === "sendTransaction") left = 0; return run(call, how); };
  const { sent, receipts } = await payment(two, () => left);
  await expect(sent).rejects.toThrow();
  expect(by("sendTransaction")).toEqual([]);
  expect(receipts).toHaveLength(1);
  expect(chain.claimDispatched!(receipts[0]!.signature)).toBe(false);
  expect(await chain.sendNeverLands!(receipts[0]!)).toBe(true);
});

/** A clock that jumps to the next thing anybody waits for. */
function clock() {
  let now = 1_000_000;
  const timers: { at: number; wake: () => void }[] = [];
  return {
    now: () => now, sleep: (ms: number) => new Promise<void>(wake => { timers.push({ at: now + Math.max(1, ms), wake }); }),
    async until(work: Promise<unknown>) {
      let over = false;
      void work.finally(() => { over = true; }).catch(() => undefined);
      while (!over) {
        await new Promise(resolve => setImmediate(resolve));
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        if (next) { now = Math.max(now, next.at); next.wake(); }
      }
      await work;
    },
  };
}

it("sends nothing whose approval ran out while it stood in line", async () => {
  const { now, sleep, until } = clock(), limit = new RpcLimit({ ...rpcLimitFor("rpc.example"), now, sleep }), left: string[] = [], ends = now() + 2_000;
  const call = (name: string, remaining?: () => number) => limit.run(async () => { left.push(name); await sleep(100); }, { wait: "approved", ...(remaining && { remaining }) });
  // Its place is behind sixty calls of other approvals, which take longer than its own has left.
  const others = Array.from({ length: 60 }, () => call("another")), mine = call("mine", () => ends - now()).then(() => "sent", (error: Error) => error.name);
  await until(Promise.all([...others, mine]));
  expect(await mine).toBe("RpcBusyError");
  expect(left).toHaveLength(60);
  expect(left).not.toContain("mine");
});

it.each([[1e9, 0], [14_000, 2_600], [5_000, 2_400], [2_000, 1_000]])("hands in finished work within half a minute beside a person who presses all the time (%i ms on, %i ms off)", async (busy, pause) => {
  const { now, sleep, until } = clock(), limit = new RpcLimit({ ...rpcLimitFor("rpc.example"), now, sleep });
  let room = 10, at = now(), refused = 0, over = false, took = 0, longest = 0;
  const ask = (wait: "approved" | "bounded" | "always") => limit.run(async () => {
    await sleep(50);
    room = Math.min(10, room + (now() - at) / 100);
    at = now();
    const full = room < 1;
    if (full) refused += 1; else room -= 1;
    await sleep(50);
    if (full) throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "No", headers: new Headers() } as never);
  }, { wait });
  const person = (async () => {
    while (!over) {
      const from = now();
      while (!over && now() - from < busy) { await ask("approved"); await sleep(400); }
      await sleep(pause);
    }
  })();
  const work = (async () => {
    await sleep(3_000);
    const from = now();
    // A dozen reads one after the other, the send, and two looks at it.
    for (let i = 0; i < 15; i++) { const begun = now(); await ask(i < 12 ? "bounded" : "always"); longest = Math.max(longest, now() - begun); }
    took = now() - from;
    over = true;
  })();
  await until(Promise.all([person, work]));
  expect(took).toBeLessThan(30_000);
  expect(longest).toBeLessThan(5_500);
  expect(refused).toBe(0);
});
