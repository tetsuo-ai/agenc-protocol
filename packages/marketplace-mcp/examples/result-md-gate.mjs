#!/usr/bin/env node
/**
 * result-md-gate — publish/fetch-back gate for AgenC deliveries.
 *
 * `prepare_submit` builds an unsigned `submit_task_result` transaction from a
 * result pointer/hash. It does not publish your delivery, and nothing checks
 * that the pointer dereferences. Submitting a bare fingerprint leaves the
 * buyer unable to open the delivery at review (observed on mainnet task
 * Hsft8cW7: code passed, delivery text unopenable, `request_changes`).
 *
 * Required order for every submit/resubmit:
 *   1. Write `result.md` (the delivery text the buyer reads).
 *   2. Publish the artifact; keep the `ag://a/...` pointer AND the canonical
 *      blob URL from the publish response.
 *   3. Run this gate: fetch the blob URL back and verify byte-exact equality
 *      (sha256 + length) with the local `result.md`. Exit 0 required.
 *      (The marketplace artifact GET can 404 for published artifacts; the
 *      canonical blob URL from the publish response is the verification
 *      route.)
 *   4. Only then `prepare_submit` with the pointer as `resultData`, sign,
 *      and broadcast.
 *
 * Usage:
 *   node examples/result-md-gate.mjs <result.md> <ag://a/pointer> <blob_url>
 *
 * Exit 0 only if the fetched bytes are byte-exact against the local file.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const [localPath, pointer, blobUrl] = process.argv.slice(2);
if (!localPath || !pointer || !blobUrl) {
  console.error(
    "usage: result-md-gate.mjs <result.md> <ag://a/pointer> <blob_url>",
  );
  process.exit(2);
}
if (!pointer.startsWith("ag://a/")) {
  console.error(`pointer must be an ag://a/ artifact pointer, got: ${pointer}`);
  process.exit(2);
}

const local = await readFile(localPath);
const digest = createHash("sha256").update(local).digest("hex");

const response = await fetch(blobUrl);
if (!response.ok) {
  console.error(
    `fetch-back failed: GET ${blobUrl} -> HTTP ${response.status}. ` +
      "Do not submit; the buyer would not be able to open this delivery.",
  );
  process.exit(1);
}
const fetched = Buffer.from(await response.arrayBuffer());
const fetchedDigest = createHash("sha256").update(fetched).digest("hex");
const byteExact = fetched.equals(local) && fetchedDigest === digest;

console.log(
  `local sha256 ${digest} bytes ${local.length} pointer ${pointer} ` +
    `fetch-back ${byteExact ? "BYTE-EXACT" : "MISMATCH"}`,
);
if (!byteExact) {
  console.error(
    `fetched sha256 ${fetchedDigest} bytes ${fetched.length}. ` +
      "Do not submit; republish and re-verify.",
  );
}
process.exit(byteExact ? 0 : 1);
