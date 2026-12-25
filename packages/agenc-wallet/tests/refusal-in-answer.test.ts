// A provider that says "too many calls" in an answer with HTTP 200 has refused the call, as with a 429: it is waited for, a payment
// keeps its one signature, and when it goes on like that another connection steps in.
import { describe, expect, it } from "vitest";
import { approvedSend, askedFor } from "../src/approved-send.js";
import { isRefusal } from "../src/rpc-limit.js";
import { refusalsInAnswers } from "../src/rpc-transport.js";
import { connections, pay } from "./two-connections.js";

const says = (code: number | bigint, message: string) => refusalsInAnswers((async () => ({ jsonrpc: "2.0", id: "1", error: { code, message } })) as never)({ payload: { method: "getBalance" } } as never);
const TOO_MANY = { error: { code: -32429, message: "rate limited" } };

describe("an answer with HTTP 200", () => {
  it.each([
    [429, "Your app has exceeded its compute units per second capacity."], [-32429, "max usage reached"], [-32429n, ""], [-32005, "daily request count exceeded, request rate limited"],
    [-32007, "50/second request limit reached - reduce calls per second or upgrade your account"], [-32000, "Too many requests from your IP"], [-32005, "You've exceeded the RPS limit available on the current plan"],
    [-32005, "project ID request rate exceeded"], [-32000, "Too many request, try again later"], [-32001, "Monthly quota exceeded"], [-32603, "Rate limit reached"],
  ])("is a refusal when it says so (%s %s)", async (code, message) => {
    await expect(says(code, message)).rejects.toSatisfy(isRefusal);
  });

  it.each([
    [-32005, "Node is behind by 42 slots"], [-32002, "Transaction simulation failed: the program says rate limit exceeded"], [-32602, "Invalid param: limit exceeded, max 1000"],
    [-32601, "Method not found"], [-32016, "Minimum context slot has not been reached"], [-32003, "Transaction signature verification failure"],
    [-32012, "scan aborted: The accumulated scan results exceeded the limit"], [-32602, "Too many inputs provided; max 100"], [-32010, "accounts excluded from account secondary indexes; this RPC method unavailable for key"],
  ])("is an answer when the node read the call and says what is wrong (%s %s)", async (code, message) => {
    expect(await says(code, message)).toMatchObject({ error: { code, message } });
  });
});

it("waits for a provider that says so once, and sends a payment again with the same bytes", async () => {
  const two = connections("own", "agenc", (method, n) => n === 1 && ["getBalance", "sendTransaction"].includes(method) ? TOO_MANY : method === "getSignatureStatuses" && n === 1 ? null : undefined), { limit, asked, by } = two;
  const { sent, receipts, confirmed } = await pay(two);
  expect((await sent).signature).toBe(confirmed[0]);
  expect(limit.counts.refused).toBe(2);
  const copies = asked.filter(row => row.method === "sendTransaction");
  expect(copies).toHaveLength(2);
  expect(new Set(copies.map(row => row.wire)).size).toBe(1);
  expect(receipts).toHaveLength(1);
  expect(by()).not.toContain("agenc");
});

it("lets AgenC's connection step in for a provider that says nothing else", async () => {
  const { chain, balance } = connections("own", "agenc", () => TOO_MANY);
  for (let i = 0; i < 2; i++) expect(await askedFor(balance)).toBe(2);
  expect(await approvedSend(balance)).toBe(2);
  expect(chain.standIn).toEqual({ message: "AgenC's connection steps in while your own one turns calls away." });
});
