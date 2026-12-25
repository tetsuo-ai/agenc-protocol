// What a listing's seller and buyers read of each other's signed messages: each one counts by itself.
import { generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { expect, it, vi } from "vitest";
import { describeService } from "../src/client/discovery-tool.js";
import { listingMessageText, sellerOnline, verifiedExchange, type ListingExchangeView, type ListingMessage } from "../src/client/listing-exchange.js";
import type { ServiceView } from "../src/client/types.js";

const NOW = 1_800_000_000_000;
const [listing, seller, buyer, other] = await Promise.all([1, 2, 3, 4].map(() => generateKeyPairSigner())) as [KeyPairSigner, KeyPairSigner, KeyPairSigner, KeyPairSigner];
const identity = { listing: listing.address, version: "3", provider: seller.address };
const base = { ...identity, issued: NOW - 5_000, expires: NOW + 60_000 };

async function sign<T extends ListingMessage>(signer: KeyPairSigner, message: T) {
  const [result] = await signer.signMessages([{ content: new TextEncoder().encode(listingMessageText(message)), signatures: {} }]);
  return { message, signature: Buffer.from(result![signer.address]!).toString("base64") };
}
const ask = (text: string, more = {}, signer = buyer) => sign(signer, { ...base, kind: "question" as const, buyer: signer.address, question: text, ...more });
const answer = (question: { signature: string }, more = {}, signer = seller) =>
  sign(signer, { ...base, kind: "reply" as const, buyer: buyer.address, questionSignature: question.signature, reply: "Yes.", terms: ["Two rounds of changes."], ...more });
const view = (threads: unknown[], heartbeat: unknown = null) => ({ identity, heartbeat, threads }) as unknown as ListingExchangeView;

it("keeps every question that verifies when another one ran out, comes from the future, is not its buyer's or is damaged", async () => {
  const good = [await ask("Can you do it by Friday?"), await ask("Which format?", {}, other)];
  const bad = [await ask("Hello?", { expires: NOW - 1 }), await ask("Hello?", { issued: NOW + 60_000, expires: NOW + 120_000 }),
    await sign(other, { ...base, kind: "question" as const, buyer: buyer.address, question: "Hello?" }), { ...good[0]!, signature: "damaged" },
    await ask("Hello?", { version: "2" }), { message: null, signature: good[0]!.signature }, undefined];
  const read = await verifiedExchange(view([{ question: good[0] }, ...bad.map(question => ({ question })), null, { question: good[1] }]), identity, NOW);
  expect(read.threads.map(({ question }) => question.message.question)).toEqual(["Can you do it by Friday?", "Which format?"]);
});

it("shows a question without a reply that does not belong to it or was not signed by the seller", async () => {
  const question = await ask("Can you do it by Friday?"), second = await ask("Which format?");
  const reply = await answer(question);
  const replies = [reply, await answer(second), await answer(question, {}, other), await answer(question, { buyer: other.address }), await answer(question, { issued: NOW - 9_000 })];
  const read = await verifiedExchange(view(replies.map(entry => ({ question, reply: entry }))), identity, NOW);
  expect(read.threads.map(thread => thread.reply?.message.reply)).toEqual(["Yes.", undefined, undefined, undefined, undefined]);
  expect(read.threads.every(thread => thread.question.message.question === "Can you do it by Friday?")).toBe(true);
});

it("takes a seller's sign of life only when it verifies, and the questions either way", async () => {
  const signal = { ...base, kind: "availability" as const, roomChecked: NOW - 6_000, startSeconds: 60, inquiries: true, expires: NOW + 30_000 };
  const question = await ask("Which format?");
  const [own, foreign] = [await sign(seller, signal), await sign(other, signal)];
  expect(await verifiedExchange(view([{ question }], own), identity, NOW)).toMatchObject({ heartbeat: own, threads: [{ question }] });
  expect(await verifiedExchange(view([{ question }], foreign), identity, NOW)).toMatchObject({ heartbeat: null, threads: [{ question }] });
  await expect(verifiedExchange(view(Array(33).fill({ question })), identity, NOW)).rejects.toThrow("The inquiry list is invalid.");
});

it("counts a seller as online for five minutes after the last report", () => {
  expect([NOW, NOW - 299_000, NOW - 300_000, NOW - 86_400_000, null, undefined].map(seen => sellerOnline(seen, NOW)))
    .toEqual([true, true, false, false, false, false]);
});

it("tells an agent when a seller was last seen, and says nothing of what was not asked", () => {
  vi.useFakeTimers({ now: NOW });
  try {
    const money = { lamports: "100", usd: 1 };
    const service = (more: object) => describeService({ listing: listing.address, name: "Report", price: money, paid: money, tags: [], inputs: [],
      outputs: [], terms: [], buyers: 0, jobsDone: 0, rating: null, ratingCount: 0, offeredBy: null, ...more } as unknown as ServiceView) as Record<string, unknown>;
    expect(service({ lastReport: NOW - 40_000 })).toMatchObject({ seller: "online now" });
    expect(service({ lastReport: NOW - 18 * 3_600_000 })).toMatchObject({ seller: "last seen online 18 hours ago" });
    expect(service({ lastReport: null })).toMatchObject({ seller: "no online report in the last 7 days" });
    const silent = service({});
    expect("seller" in silent || "availability" in silent).toBe(false);
    // A look at one service reads the seller's signed report itself: that one counts.
    const heartbeat = { ...base, kind: "availability" as const, roomChecked: NOW - 6_000, startSeconds: 60, inquiries: true, expires: NOW + 30_000 };
    expect(service({ lastReport: NOW - 18 * 3_600_000, availability: { identity, heartbeat } }))
      .toMatchObject({ seller: "online now", availability: { status: "available", inquiries: true } });
    expect(service({ lastReport: null, availability: { identity, heartbeat: null } }))
      .toMatchObject({ seller: "no online report in the last 7 days", availability: { status: "unknown" } });
  } finally {
    vi.useRealTimers();
  }
});
