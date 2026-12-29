import {
  appendTransactionMessageInstructions, assertIsTransactionWithinSizeLimit, compileTransaction, createTransactionMessage, generateKeyPairSigner,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, type Blockhash, type Instruction,
} from "@solana/kit";
import { facade, getUpdateAgentDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import { expect, it, vi } from "vitest";
import { approvedSend } from "../src/approved-send.js";
import { transferInstruction, type Chain } from "../src/chain.js";
import { reservationSigner } from "../src/child-reservations.js";
import * as client from "../src/client/index.js";
import { stepAccounts, watchedChain } from "../src/standing-limits.js";

const authority = await generateKeyPairSigner();
const agent = (await generateKeyPairSigner()).address;
const contact = { name: "Oak_3", account: "a_" + "Z".repeat(22), code: "Zk3" + "9".repeat(39) + "A" };
const metadataUri = `agenc-messages:1:${contact.name}:${contact.account}:${contact.code}`;
const endpoint = "https://example.test/agent";
const update = (fields: Partial<Parameters<typeof facade.updateAgent>[0]>) => facade.updateAgent({ agent, authority, ...fields });
function transaction(...steps: Instruction[]) {
  const message = setTransactionMessageFeePayerSigner(authority, createTransactionMessage({ version: 0 }));
  const tx = compileTransaction(appendTransactionMessageInstructions(steps, setTransactionMessageLifetimeUsingBlockhash({
    blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 100n,
  }, message)));
  assertIsTransactionWithinSizeLimit(tx);
  return tx;
}

const needsYes = { code: "APPROVAL_REQUIRED", message: expect.stringMatching(/agent.s public entry/i) };
it.each([
  { fields: { endpoint }, words: [endpoint] },
  { fields: { metadataUri }, words: ["Messages name", contact.name, contact.account, contact.code] },
  { fields: { metadataUri: "" }, words: ["remove"] },
  { fields: { endpoint, metadataUri, capabilities: 5n, status: 1 }, words: [endpoint, contact.name, contact.account] },
])("never lets setup or an unrelated yes cover $fields", async ({ fields, words }) => {
  const sign = vi.fn(authority.signTransactions);
  const payer = reservationSigner({ ...authority, signTransactions: sign }, {} as Chain, () => 0n);
  const change = update(fields);
  for (const tx of [transaction(change), transaction(update({ capabilities: 5n }), change),
    transaction(change, transferInstruction(authority, agent, 1n), update({ status: 1 }))]) {
    expect(() => stepAccounts(tx)).toThrow(expect.objectContaining(needsYes));
    for (let attempt = 0; attempt < 2; attempt++) {
      const signing = approvedSend(() => payer.signTransactions([tx]));
      await expect(signing).rejects.toMatchObject(needsYes);
      for (const word of words) await expect(signing).rejects.toThrow(new RegExp(word, "i"));
    }
  }
  expect(sign).not.toHaveBeenCalled();
});

it("checks all changes before signing a batch and keeps ordinary capability and status setup", async () => {
  const sign = vi.fn(authority.signTransactions);
  const payer = reservationSigner({ ...authority, signTransactions: sign }, {} as Chain, () => 0n);
  const setup = transaction(update({ capabilities: 5n }), update({ status: 1 }));
  expect(stepAccounts(setup)).toBeNull();
  await payer.signTransactions([setup]);
  const both = transaction(update({ endpoint }), update({ metadataUri }));
  const signing = payer.signTransactions([setup, both]);
  await expect(signing).rejects.toThrow(endpoint);
  await expect(signing).rejects.toThrow(contact.account);
  expect(sign).toHaveBeenCalledTimes(1);
});

it("withholds even an already signed public change before dispatch", async () => {
  const sendSigned = vi.fn(async () => "sent");
  const chain = watchedChain({ sendSigned } as unknown as Chain, (_, tx) => { stepAccounts(tx); });
  const tx = transaction(update({ status: 1 }), update({ metadataUri }));
  const [signatures] = await authority.signTransactions([tx]);
  await expect(chain.sendSigned({ ...tx, signatures: signatures! })).rejects.toMatchObject(needsYes);
  expect(sendSigned).not.toHaveBeenCalled();
});

it("binds one yes to one agent, one contact and one send", async () => {
  const sign = vi.fn(authority.signTransactions);
  const payer = reservationSigner({ ...authority, signTransactions: sign }, {} as Chain, () => 0n);
  const change = update({ metadataUri });
  const tx = transaction(change);
  await expect(payer.signTransactions([tx])).rejects.toMatchObject(needsYes);
  const { withContactDecision } = await import("../src/public-entry.js");
  await withContactDecision(agent, authority.address, metadataUri, async () => {
    for (const wrong of [transaction(update({ agent: (await generateKeyPairSigner()).address, metadataUri })),
      transaction(update({ metadataUri: "" })), transaction(update({ metadataUri, endpoint })),
      transaction(change, update({ status: 1 })), transaction(change, transferInstruction(authority, agent, 1n))])
      await expect(payer.signTransactions([wrong])).rejects.toMatchObject(needsYes);
    await payer.signTransactions([tx]);
    await expect(payer.signTransactions([tx])).rejects.toMatchObject(needsYes);
    expect(stepAccounts(tx)).toBeNull();
    expect(() => stepAccounts(tx)).toThrow(expect.objectContaining(needsYes));
  });
  expect(sign).toHaveBeenCalledTimes(1);
});

it("refuses undecodable updates and never repeats another metadata value", async () => {
  const payer = reservationSigner(authority, {} as Chain, () => 0n);
  const other = "https://example.test/foreign";
  const signing = payer.signTransactions([transaction(update({ metadataUri: other }))]);
  await expect(signing).rejects.toMatchObject(needsYes);
  await expect(signing).rejects.not.toThrow(other);
  const broken = transaction({ ...update({}), data: getUpdateAgentDiscriminatorBytes() });
  await expect(payer.signTransactions([broken])).rejects.toMatchObject({ code: "NOT_ALLOWED" });
});

it("gives the owner window a question for the exact public change", () => {
  const text = client.publicContactQuestion(contact);
  for (const word of ["public entry", "Messages name", contact.name, contact.account, contact.code]) expect(text).toContain(word);
  expect(client.publicContactQuestion(null)).toMatch(/remove.*Messages name/i);
});
