import { deliveryFileProblem, deliveryFileType, MAX_DELIVERY_FILES, splitDelivery, withFiles, type DeliveryFile } from "./client/delivery-files.js";
import { outputAgreementFromSpec } from "./client/job-exchange.js";
import { WalletError } from "./errors.js";
import { sha256Hex } from "./services.js";

/** The most an owner's own delivery may hold, in UTF-8 bytes. */
export const MAX_OWN_DELIVERY_BYTES = 100_000;

type OwnFile = DeliveryFile & { content: Buffer };

/** The words of an own delivery, checked: something a buyer can read, and no list of files of its own. */
function ownText(text: string, acceptance: readonly string[]): Buffer {
  if (!text.trim()) throw new WalletError("BAD_REQUEST", "Write the delivery first.");
  const content = Buffer.from(text);
  if (content.length > MAX_OWN_DELIVERY_BYTES) throw new WalletError("BAD_REQUEST", "This delivery is too long. Keep it to 100,000 bytes or less.");
  if (content.toString() !== text || deliveryFileProblem("delivery.txt", content) !== null) throw new WalletError("BAD_REQUEST", "A delivery can hold plain text only.");
  if (`\n${text}\n`.includes("\n---\nFiles with this delivery:\n"))
    throw new WalletError("BAD_REQUEST", "Leave out the list of files. Market adds it when the job asks for one.");
  if (acceptance.some(line => line.startsWith("Private input handoff v1: ")))
    throw new WalletError("NOT_ALLOWED", "This job has private files. Only its job room can deliver it.");
  return content;
}

/**
 * What the owner wrote for a job they took, as the delivery the job asks for (0.1.37): the plain text, or, when the job
 * names one text file such as result.md, that text as the file, listed the way a room lists its files. So every buyer's
 * wallet finds the file it asked for.
 */
export function ownDelivery(text: string, acceptance: readonly string[], linkPrefix: string | null): { body: Buffer; file?: OwnFile } {
  const content = ownText(text, acceptance);
  const outputs = outputAgreementFromSpec({ acceptance: [...acceptance] });
  const required = outputs?.requiredFiles ?? [];
  const name = required[0] ?? (outputs && !outputs.allowTextOnly ? "delivery.md" : undefined);
  if (name === undefined) return { body: content };
  if (required.length > 1 || deliveryFileProblem(name, content) !== null)
    throw new WalletError("NOT_ALLOWED", `This job asks for ${required.join(", ")}. Only its job room can deliver that.`);
  if (linkPrefix === null) throw new WalletError("NOT_AVAILABLE", "Market cannot send files with a delivery here.");
  const file: DeliveryFile = { name, type: deliveryFileType(name)!, bytes: content.length, sha256: sha256Hex(content) };
  // withFiles trims the end of its first argument. Append just the list to the exact text.
  return { body: Buffer.from(text + withFiles("", [file], linkPrefix)), file: { ...file, content } };
}

/** The files of a `work.write` call as they came. `ownDeliveryWithFiles` checks them against the job. */
export function givenFiles(input: unknown): { name: string; content: Buffer }[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_DELIVERY_FILES) throw new WalletError("BAD_REQUEST", `A delivery holds at most ${MAX_DELIVERY_FILES} files.`);
  return input.map((file: unknown) => {
    const { name, base64 } = (file ?? {}) as { name?: unknown; base64?: unknown };
    const content = typeof base64 === "string" ? Buffer.from(base64, "base64") : null;
    if (typeof name !== "string" || content === null || content.toString("base64") !== base64)
      throw new WalletError("BAD_REQUEST", "A file of this delivery is not readable.");
    return { name, content };
  });
}

/** An own delivery with files beside its text: every file the job names, each one a file a delivery can carry. */
export function ownDeliveryWithFiles(text: string, acceptance: readonly string[], given: readonly { name: string; content: Buffer }[],
  linkPrefix: string | null): { body: Buffer; files: OwnFile[] } {
  ownText(text, acceptance);
  if (new Set(given.map(file => file.name.toLowerCase())).size !== given.length)
    throw new WalletError("BAD_REQUEST", "Choose a different name for each file.");
  const files = given.map(({ name, content }): OwnFile => {
    const type = deliveryFileType(name);
    const problem = deliveryFileProblem(name, content);
    // A name no delivery can carry can hold anything, so it is not said back.
    if (type === null || problem) throw new WalletError("BAD_REQUEST", `${type === null ? "A file" : name} cannot be sent: ${problem}.`);
    return { name, type, bytes: content.length, sha256: sha256Hex(content), content };
  });
  const missing = (outputAgreementFromSpec({ acceptance: [...acceptance] })?.requiredFiles ?? []).filter(name => !files.some(file => file.name === name));
  if (missing.length > 0) throw new WalletError("NOT_ALLOWED", `This job asks for ${missing.join(", ")}. Hand it in with the others.`);
  if (linkPrefix === null) throw new WalletError("NOT_AVAILABLE", "Market cannot send files with a delivery here.");
  return { body: Buffer.from(text + withFiles("", files, linkPrefix)), files };
}

/** One editable copy. For an owner's file the byte count includes any final whitespace that splitDelivery trims. */
export function deliveryText(body: Buffer): Buffer {
  const { text, files } = splitDelivery(body.toString());
  if (!files.length) return body;
  const file = files[0]!;
  const prefix = body.subarray(0, file.bytes);
  if (files.length === 1 && sha256Hex(prefix) === file.sha256 && prefix.toString().trimEnd() === text) return prefix;
  return Buffer.from(text);
}
