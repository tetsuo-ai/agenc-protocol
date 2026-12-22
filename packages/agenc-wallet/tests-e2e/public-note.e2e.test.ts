// The note and files of a change request, a turn-down or a dispute are published, also for a job whose files are private.
// The record says so, and for such a job the decision goes out only when the person agreed to that.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { afterEach, expect, it, vi } from "vitest";
import { AgencWallet } from "../src/wallet.js";
import { digest } from "../src/private-inputs.js";
import type { MarketServices } from "../src/services.js";
import { REVIEW_ALLOWANCE, SOL, eventually, privateRoomDouble, setEarnWithApproval, startWorld, type World } from "./harness.js";

let world: World | undefined, seller: AgencWallet | undefined, dir = "";
afterEach(async () => {
  await seller?.close(); await world?.wallet.close(); seller = world = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const WORDS = "Anybody can read the note and files of a decision, also when the job's own files are private. Confirm that first. Nothing was sent.";

/** A buyer and a seller with wallets of their own, and a delivery that waits for the buyer. */
async function delivered(privateFiles: boolean) {
  const posted = vi.fn<NonNullable<MarketServices["postChangeRequest"]>>();
  world = await startWorld({ services: base => ({ ...base, exchangeRelay: { put: async () => 1, next: async () => null, output: async () => null } as never,
    postChangeRequest: async (envelope, signer, options) => { await posted(envelope, signer, options); return base.postChangeRequest!(envelope, signer, options); } }) });
  const { wallet, sandbox } = world;
  dir = mkdtempSync(join(tmpdir(), "agenc-public-note-"));
  // The room's answer to a private job is only the fingerprint of what it handed over.
  const program = `process.stdout.write(${JSON.stringify(privateFiles ? "agenc.private-output.v1:" + "a".repeat(64) : "Two lines of text.")})`;
  seller = await AgencWallet.open({ dataDir: join(dir, "seller"), unlockSecret: randomBytes(32), chain: sandbox.chain, services: sandbox.services, prices: sandbox.prices,
    earn: { executor: { argv: [process.execPath, "-e", program, "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 40_000, jobRoom: true, isolatedJobRoom: true },
      roomWork: privateRoomDouble(), pollIntervalMs: 120, checkExecutionReady: async () => {} } });
  sandbox.fund(seller.mainAddress, 5n * SOL);
  const provider = await seller.createAgent("Studio"), buyer = await wallet.createAgent("Client");
  await wallet.fundAgent(buyer.id, { usdCents: 1000 });
  await wallet.setPolicy(buyer.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
  const bytes = Buffer.from("private figures");
  const inputs = privateFiles ? await wallet.stageJobInputs([{ name: "internal.csv", bytes: bytes.length, sha256: digest(bytes), base64: bytes.toString("base64") }],
    provider.address, "Read inside the isolated room.") : null;
  const { job: quoted, approval } = await wallet.post({ agentId: buyer.id, request: "Prepare a report.", acceptance: [], reward: { usdCents: 40 },
    ...(inputs && { privateCommitment: inputs.commitment }) });
  const job = approval ? await wallet.decideApproval(approval.id, true) : quoted;
  await setEarnWithApproval(seller, provider.id, true, 10);
  await eventually(async () => (await wallet.getJob(job.id, true)).status === "delivered", 30_000);
  const record = () => eventually(async () => { const read = await wallet.reviewRecord(job.id); return read.quote ? read : null; });
  const decision = async (more: object) => ({ action: "change" as const, quoteId: (await record()).quote!.id, note: "Row 4 is wrong.", attachments: [], ...more });
  return { wallet, posted, job, buyer, provider, record, decision };
}

it("sends no decision on a job with private files before the person agreed that its note is public", async () => {
  const { wallet, posted, job, buyer, provider, record, decision } = await delivered(true);
  expect(await record()).toMatchObject({ notesPublic: true, notesNeedConsent: true });
  // An agent may still draft one. Nothing leaves the wallet with that.
  await wallet.draftReview(job.id, "change", "Row 4 is wrong.", [], buyer.id);
  for (const publicNote of [undefined, false, "true"]) {
    await expect(wallet.confirmReview(job.id, await decision(publicNote === undefined ? {} : { publicNote }) as never, true)).rejects.toMatchObject({ code: "NOT_ALLOWED", message: WORDS });
  }
  expect(posted).not.toHaveBeenCalled();
  expect((await record()).publication).toBeUndefined();
  expect((await wallet.confirmReview(job.id, await decision({ publicNote: true }), true)).status).toBe("changes_requested");
  expect(posted).toHaveBeenCalledTimes(1);
  // The seller's side of the same job says it too, before it disputes anything.
  // It works on it again now, and that holds in every moment of it.
  const earned = `earn_${provider.id}_${job.task as Address}`;
  for (let look = 0; look < 40; look += 1) {
    expect(await seller!.reviewRecord(earned)).toMatchObject({ notesPublic: true, notesNeedConsent: true });
    await expect(seller!.confirmReview(earned, { action: "dispute", quoteId: "a".repeat(64), note: "It follows the request.", attachments: [] }, true))
      .rejects.toMatchObject({ code: "NOT_ALLOWED", message: WORDS });
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}, 120_000);

it("says that notes are public on every other job, and asks for nothing more there", async () => {
  const { wallet, posted, job, record, decision } = await delivered(false);
  const read = await record();
  expect(read.notesPublic).toBe(true);
  expect("notesNeedConsent" in read).toBe(false);
  expect((await wallet.confirmReview(job.id, await decision({}), true)).status).toBe("changes_requested");
  expect(posted).toHaveBeenCalledTimes(1);
}, 120_000);
