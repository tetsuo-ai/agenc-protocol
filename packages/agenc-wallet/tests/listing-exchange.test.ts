// What a listing's seller and buyers read of each other's signed messages: each one counts by itself.
import { generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { expect, it } from "vitest";
import { listingMessageText, verifiedExchange, type ListingExchangeView, type ListingMessage } from "../src/client/listing-exchange.js";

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
