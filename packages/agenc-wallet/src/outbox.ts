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
import { createHash } from "node:crypto";
import path from "node:path";
import { deliveryFileProblem, splitDelivery } from "./client/delivery-files.js";

const SHA256_NAME = /^[0-9a-f]{64}$/;

/** Make the outbox, private to this user. */
export function prepareOutbox(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid outbox.");
}

/** One worker holds at most one execution, including an upload to retry. Keep precisely its files. */
export function pruneOutbox(dir: string, resultBytesBase64?: string): void {
  const files = resultBytesBase64 ? splitDelivery(Buffer.from(resultBytesBase64, "base64").toString()).files : [];
  const keep = new Set(files.map(file => file.sha256));
  try {
    if (!lstatSync(dir).isDirectory()) return;
    for (const name of readdirSync(dir)) {
      if (!SHA256_NAME.test(name) || keep.has(name)) continue;
      try { rmSync(path.join(dir, name), { force: true }); } catch { /* Leave a folder alone. */ }
    }
  } catch {
    // Cleanup cannot undo a save or a submission. Try again on the next start.
  }
}

function refuse(status: number): Response {
  return new Response(null, { status });
}

/**
 * An upload that also publishes the outbox. `upload` is the store's own
 * upload (it takes the bytes as the request body and answers 2xx when they
 * are kept); the result is used in its place for publishing a delivery.
 */
export function publishingOutbox(upload: typeof fetch, outboxDir: string | null, retainForRetry = false): typeof fetch {
  return async (input, init) => {
    const body = init?.body;
    if (!(body instanceof Uint8Array)) return upload(input, init);

    // Check the whole list before sending anything. Keep the checked bytes across the awaits.
    const { files } = splitDelivery(Buffer.from(body).toString());
    if (outboxDir === null) return files.length ? refuse(422) : upload(input, init);
    const listed = new Map<string, Uint8Array>();
    if (new Set(files.map(f => f.name.toLowerCase())).size !== files.length) return refuse(422);
    try {
      if (files.length && !lstatSync(outboxDir).isDirectory()) return refuse(422);
      for (const { name, bytes, sha256 } of files) {
        const file = path.join(outboxDir, sha256);
        const info = lstatSync(file);
        if (!info.isFile() || info.size !== bytes) return refuse(422);
        const content = listed.get(sha256) ?? readFileSync(file);
        if (content.length !== bytes || deliveryFileProblem(name, content) ||
            createHash("sha256").update(content).digest("hex") !== sha256) return refuse(422);
        listed.set(sha256, content);
      }
    } catch { return refuse(422); }

    for (const hash of [...listed.keys()].sort()) {
      const kept = await upload(input, { method: "POST", redirect: "manual", ...(init?.signal && { signal: init.signal }),
        body: listed.get(hash) as NonNullable<RequestInit["body"]> });
      if (!kept.ok) return refuse(kept.status >= 400 ? kept.status : 502);
    }
    const answer = await upload(input, init);
    if (answer.ok && !retainForRetry) pruneOutbox(outboxDir);
    return answer;
  };
}
