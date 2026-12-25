/**
 * The outbox: where the program that does a job leaves files to go with its
 * delivery.
 *
 * The program cannot publish anything itself: publishing is signed with the
 * agent's key, which only the wallet holds. So it leaves each file in the
 * agent's outbox, named by the file's sha-256, and lists the files at the
 * end of the delivery text (`client/delivery-files.ts`). When the delivery
 * is published, the files it lists are published first. A file that cannot
 * be published stops the delivery: a job is never handed in with a file
 * missing.
 *
 * Only files the delivery text names are published. Anything else found in
 * the outbox is from a job that did not finish, and is thrown away.
 */

import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import path from "node:path";
import type { UploadFetch } from "@tetsuo-ai/agenc-worker";
import { deliveryFileProblem, splitDelivery, withFiles } from "./client/delivery-files.js";

const SHA256_NAME = /^[0-9a-f]{64}$/;

/** Make the outbox, private to this user. */
export function prepareOutbox(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid outbox.");
}

/** An unreadable list tells us nothing about which of this unfinished job's files are safe to remove. */
export function pruneOutbox(dir: string, resultBytesBase64?: string): void {
  const files = resultBytesBase64 ? splitDelivery(Buffer.from(resultBytesBase64, "base64").toString()).files : [];
  try {
    if (!lstatSync(dir).isDirectory()) return;
    if (resultBytesBase64 !== undefined) {
      if (!files.length) return;
      readListed(dir, files);
    }
    const keep = new Set(files.map(file => file.sha256));
    for (const name of readdirSync(dir)) {
      if (!SHA256_NAME.test(name) || keep.has(name)) continue;
      try { rmSync(path.join(dir, name), { force: true }); } catch { /* Leave a folder alone. */ }
    }
  } catch {
    // Cleanup cannot undo a save or a submission. Try again on the next start.
  }
}

/** 0.1.36 paired rooms appended a newline to withFiles. Accept only that exact encoding, checked locally. */
export function pairedResult(dir: string, encoded: string, prefix: string | null): Buffer | undefined {
  if (prefix === null) return;
  try {
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(encoded, "base64"));
    if (!raw.endsWith("\n\n")) return;
    const corrected = raw.slice(0, -1);
    const { text, files } = splitDelivery(corrected);
    if (!files.length || (withFiles(text, files, prefix) !== corrected &&
        withFiles(text, files, "agenc://file/") !== corrected)) return;
    readListed(dir, files);
    return Buffer.from(corrected);
  } catch { return; }
}

/** The approved delivery alone chooses the outbox for this send, even across concurrent workers. */
export const draftOutbox = new AsyncLocalStorage<string>();

function readListed(outboxDir: string, files: ReturnType<typeof splitDelivery>["files"]) {
  const listed = new Map<string, Uint8Array>();
  if (new Set(files.map(f => f.name.toLowerCase())).size !== files.length) throw new Error("Invalid delivery file.");
  if (files.length && !lstatSync(outboxDir).isDirectory()) throw new Error("Invalid delivery file.");
  for (const { name, bytes, sha256 } of files) {
    const file = path.join(outboxDir, sha256);
    const info = lstatSync(file);
    if (!info.isFile() || info.size !== bytes) throw new Error("Invalid delivery file.");
    const content = listed.get(sha256) ?? readFileSync(file);
    if (content.length !== bytes || deliveryFileProblem(name, content) ||
        createHash("sha256").update(content).digest("hex") !== sha256) throw new Error("Invalid delivery file.");
    listed.set(sha256, content);
  }
  return listed;
}

function refuse(status: number): Response {
  return new Response(null, { status });
}

/**
 * An upload that also publishes the outbox. `upload` is the store's own
 * upload (it takes the bytes as the request body and answers 2xx when they
 * are kept); the result is used in its place for publishing a delivery.
 */
export function publishingOutbox(upload: UploadFetch, roomDir: string | null, retainForRetry = false): UploadFetch {
  return async (input, init, deliverBy) => {
    const outboxDir = roomDir && (draftOutbox.getStore() ?? roomDir);
    const body = init?.body;
    if (!(body instanceof Uint8Array)) return upload(input, init, deliverBy);

    // Check the whole list before sending anything. Keep the checked bytes across the awaits.
    const text = Buffer.from(body).toString();
    const { files } = splitDelivery(text);
    if (!files.length && text.includes("\n---\nFiles with this delivery:")) return refuse(422);
    if (outboxDir === null) return files.length ? refuse(422) : upload(input, init, deliverBy);
    let listed: Map<string, Uint8Array>;
    try { listed = readListed(outboxDir, files); } catch { return refuse(422); }

    for (const hash of [...listed.keys()].sort()) {
      const kept = await upload(input, { method: "POST", redirect: "manual", ...(init?.signal && { signal: init.signal }),
        body: listed.get(hash) as NonNullable<RequestInit["body"]> }, deliverBy);
      if (!kept.ok) return refuse(kept.status >= 400 ? kept.status : 502);
    }
    const answer = await upload(input, init, deliverBy);
    if (answer.ok && !retainForRetry) pruneOutbox(outboxDir);
    return answer;
  };
}
