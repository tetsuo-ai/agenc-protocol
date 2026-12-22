// The client reads one answer of at most MAX_FRAME_BYTES. A larger one is refused in words, and the connection stays.
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

import { MAX_FRAME_BYTES } from "../src/client/protocol.js";
import { connectWallet } from "../src/client/socket-client.js";
import { serveWallet } from "../src/server.js";
import type { AgencWallet } from "../src/wallet.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const OWNER = "o".repeat(64);

async function connected(wallet: Partial<Record<keyof AgencWallet, unknown>>) {
  const folder = mkdtempSync(path.join(tmpdir(), "agenc-answer-"));
  chmodSync(folder, 0o700);
  const socketPath = path.join(folder, "w.sock");
  const server = await serveWallet({ wallet: { on: () => () => undefined, ...wallet } as unknown as AgencWallet, socketPath, ownerToken: OWNER, agentExists: () => true });
  cleanups.push(() => server.close());
  const closed: string[] = [];
  const client = await connectWallet({ socketPath, token: OWNER, onClose: reason => closed.push(reason) });
  cleanups.push(() => client.close());
  return { client, closed };
}

it("refuses an answer larger than one message in words and keeps the connection and the other requests", async () => {
  let release!: () => void;
  const later = new Promise<void>(resolve => { release = resolve; });
  // A control character takes six bytes in an answer, so a delivery within its own limit can be larger than one message.
  const text = String.fromCharCode(1).repeat(256 * 1024);
  const { client, closed } = await connected({
    jobDelivery: async () => ({ text, textTruncated: false, uri: null, hash: "a".repeat(64), verified: true, files: [] }),
    overview: async () => { await later; return { fake: true }; },
  });
  const waiting = client.call("overview", {} as never);
  await expect(client.call("jobs.delivery", { jobId: "job_1" } as never)).rejects.toMatchObject({ code: "NOT_AVAILABLE", message: "This is too large to show here." });
  release();
  expect(await waiting).toEqual({ fake: true });
  expect(closed).toEqual([]);
});

it("hands over an answer that just fits", async () => {
  const room = MAX_FRAME_BYTES - 4096;
  const { client, closed } = await connected({ jobDelivery: async () => ({ text: "a".repeat(room), textTruncated: false, uri: null, hash: "a".repeat(64), verified: true, files: [] }) });
  const answer = await client.call("jobs.delivery", { jobId: "job_1" } as never) as { result: { text: string } };
  expect(answer.result.text).toHaveLength(room);
  expect(closed).toEqual([]);
});
