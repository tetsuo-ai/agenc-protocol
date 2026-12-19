import { describe, expect, it } from "vitest";
import { MAX_OWN_DELIVERY_BYTES, ownDelivery } from "../src/own-delivery.js";
import { splitDelivery } from "../src/client/delivery-files.js";
import { outputAgreementCriterion } from "../src/client/job-exchange.js";
import { sha256Hex } from "../src/services.js";

const LINK = "https://store.test/artifacts/";
const asks = (requiredFiles: string[], allowTextOnly = requiredFiles.length === 0) => [
  "The PR link opens.", outputAgreementCriterion({ requiredFiles, allowTextOnly }),
];

describe("an owner's own delivery (0.1.37)", () => {
  it.each([["no agreement about files", ["The PR link opens."]], ["text only allowed", asks([])]])("stays the plain text: %s", (_, acceptance) => {
    const { body, file } = ownDelivery("  The pull request: https://example.com/pull/27  \n\n", acceptance, LINK);
    expect(body.toString()).toBe("  The pull request: https://example.com/pull/27  \n\n");
    expect(file).toBeUndefined();
  });

  it.each([["the one file the job names", asks(["result.md"]), "result.md", "text/markdown"],
    ["a text file of another kind", asks(["notes.txt"]), "notes.txt", "text/plain"],
    ["a job that wants a file without a name", asks([], false), "delivery.md", "text/markdown"]] as const)("becomes %s", (_, acceptance, name, type) => {
    const { body, file } = ownDelivery("Done. https://example.com/pull/27", acceptance, LINK);
    const content = Buffer.from("Done. https://example.com/pull/27");
    expect(file).toEqual({ name, type, bytes: content.length, sha256: sha256Hex(content), content });
    // Exactly what a room writes, so every released buyer's wallet finds the file.
    expect(body.toString()).toBe(
      `Done. https://example.com/pull/27\n\n---\nFiles with this delivery:\n1. ${name} (${type}, ${content.length} bytes)\n   ${LINK}${file!.sha256}\n`);
    expect(splitDelivery(body.toString()).files).toEqual([expect.objectContaining({ name, sha256: file!.sha256, bytes: content.length })]);
  });

  it.each([
    ["nothing", "  \n ", asks([]), "BAD_REQUEST", /Write the delivery first/],
    ["a zero byte", "a\0b", asks([]), "BAD_REQUEST", /plain text only/],
    ["too much", "é".repeat(MAX_OWN_DELIVERY_BYTES / 2) + " ", asks([]), "BAD_REQUEST", /100,000 bytes/],
    ["its own list of files", "Done.\n\n---\nFiles with this delivery:\n1. a.md (text/markdown, 1 bytes)\n   https://x.test/a", asks(["a.md"]), "BAD_REQUEST", /Leave out the list/],
    ["only the heading of a list", "Done.\n\n---\nFiles with this delivery:", asks(["a.md"]), "BAD_REQUEST", /Leave out the list/],
    ["two files", "Done.", asks(["a.md", "b.md"]), "NOT_ALLOWED", /asks for a\.md, b\.md/],
    ["a picture", "Done.", asks(["shot.png"]), "NOT_ALLOWED", /asks for shot\.png/],
    ["private files", "Done.", ["Private input handoff v1: abc"], "NOT_ALLOWED", /private files/],
  ])("refuses %s", (_, text, acceptance, code, words) => {
    expect(() => ownDelivery(text, acceptance, LINK)).toThrow(expect.objectContaining({ code, message: expect.stringMatching(words) }));
  });

  it("keeps all UTF-8 bytes through the limit, including whitespace, with or without a file", () => {
    const text = "  " + "é".repeat((MAX_OWN_DELIVERY_BYTES - 6) / 2) + "\r\n \t";
    expect(Buffer.byteLength(text)).toBe(MAX_OWN_DELIVERY_BYTES);
    expect(ownDelivery(text, asks([]), LINK).body).toEqual(Buffer.from(text));
    const { file, body } = ownDelivery(text, asks(["fixed.txt"]), LINK);
    expect(file!.content).toEqual(Buffer.from(text));
    expect(body.toString().startsWith(text)).toBe(true);
    expect(() => ownDelivery(text + " ", asks(["fixed.txt"]), LINK)).toThrow(/100,000 bytes/);
  });

  it("refuses a broken surrogate instead of substituting a different character", () => {
    expect(() => ownDelivery("a\ud800", asks(["index.txt"]), LINK)).toThrow(/plain text/);
  });

  it("cannot list a file without a store, and needs none for a plain text", () => {
    expect(() => ownDelivery("Done.", asks(["result.md"]), null)).toThrow(expect.objectContaining({ code: "NOT_AVAILABLE" }));
    expect(ownDelivery("Done.", asks([]), null).body.toString()).toBe("Done.");
  });
});
