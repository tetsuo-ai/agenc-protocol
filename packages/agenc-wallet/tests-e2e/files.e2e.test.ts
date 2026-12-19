import { confirmPayout, REVIEW_ALLOWANCE, setEarnWithApproval } from "./harness.js";
// Files with a delivery, end to end against the real program: a provider
// leaves a picture in its outbox, the delivery lists it, and the buyer's
// wallet reads the list, fetches the file by its fingerprint and checks it.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { splitDelivery } from "../src/client/delivery-files.js";
import { PRACTICE_SERVICES } from "../src/sandbox.js";
import type { MarketServices } from "../src/services.js";
import { CENT, eventually, HAIKU, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => {
  await world?.wallet.close();
  world = null;
});

const POSTCARD = PRACTICE_SERVICES.find((service) => service.picture === true)!;

async function hirePostcard(started: World, requiredFile?: string): Promise<string> {
  const { wallet, sandbox } = started;
  const listing = await sandbox.addService(POSTCARD);
  const agent = await wallet.createAgent("My assistant");
  await wallet.setPolicy(agent.id, {
    askAboveCents: 500,
    refill: REVIEW_ALLOWANCE,
  });
  await wallet.fundAgent(agent.id, { usdCents: 400 });
  const { job, approval } = await wallet.hire({ agentId: agent.id, listing, request: "A postcard for my desk.",
    ...(requiredFile && { outputs: { requiredFiles: [requiredFile], allowTextOnly: false } }) });
  if (approval) await wallet.decideApproval(approval.id, true);
  // The house provider does the job: the picture and the delivery that lists it.
  expect(await sandbox.workOnce()).toBe(1);
  expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
  return job.id;
}

describe("a delivery with a picture", () => {
  it.each(["welcome.txt", "postcard.png"])("enforces the required file %s on a hire", async requiredFile => {
    world = await startWorld();
    const { wallet } = world;
    const jobId = await hirePostcard(world, requiredFile);
    const present = requiredFile === "postcard.png";
    const { quote } = await wallet.reviewRecord(jobId, undefined, { termsOnly: true });
    expect.soft(quote).toMatchObject({ missingRequiredFiles: present ? [] : [requiredFile], canPay: present });
    if (present) expect((await confirmPayout(wallet, jobId)).status).toBe("paid");
    else {
      await expect(confirmPayout(wallet, jobId)).rejects.toThrow("This delivery is missing welcome.txt. Ask for changes or turn it down.");
      expect((await wallet.getJob(jobId, true)).status).toBe("delivered");
      // The delivery lists another file, so this one was forgotten: the wallet asks for it at once.
      expect(quote).not.toHaveProperty("textAsFile");
      await wallet.tick();
      expect(await wallet.getJob(jobId, true)).toMatchObject({ status: "changes_requested", requiredFileNotice: "Asked for changes: welcome.txt is missing." });
    }
  }, 30000);

  // 0.1.37: the marketplace's command line hands in the one text file a job names as the delivery itself.
  it("lets the person pay for a plain text in place of the one text file, never an agent", async () => {
    world = await startWorld();
    const { wallet, sandbox } = world;
    const listing = await sandbox.addService(PRACTICE_SERVICES.find((service) => service.picture !== true)!);
    const agent = await wallet.createAgent("My assistant");
    await wallet.setPolicy(agent.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
    await wallet.fundAgent(agent.id, { usdCents: 400 });
    const { job, approval } = await wallet.hire({ agentId: agent.id, listing, request: "Three lines about a lighthouse.",
      outputs: { requiredFiles: ["result.md"], allowTextOnly: false } });
    if (approval) await wallet.decideApproval(approval.id, true);
    expect(await sandbox.workOnce()).toBe(1);

    // The wallet leaves it to the person first: no change request by itself yet.
    await wallet.tick();
    const waiting = await wallet.getJob(job.id, true);
    expect(waiting).toMatchObject({ status: "delivered", canApprove: true });
    expect(waiting.result?.files).toEqual([]);
    expect(waiting.requiredFileNotice).toMatch(/^Missing required file: result\.md\. The text of the delivery may be that file\. Read it in Market, then pay or ask for changes\. Without an answer, the wallet asks for changes from .+\. Payment may be collected from .+\.$/);

    const terms = async (agentId?: string) => (await wallet.reviewRecord(job.id, agentId, { termsOnly: true })).quote!;
    expect(await terms(agent.id)).toMatchObject({ missingRequiredFiles: ["result.md"], textAsFile: true, canPay: false });
    const quote = await terms();
    expect(quote).toMatchObject({ missingRequiredFiles: ["result.md"], textAsFile: true, canPay: true });
    await expect(wallet.approveJob(job.id, undefined, false, agent.id, quote.id)).rejects
      .toThrow("This delivery is missing result.md. Its text may be that file. Only the owner can decide that and pay, in Market.");
    expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
    expect((await confirmPayout(wallet, job.id)).status).toBe("paid");
  }, 30000);

  it("shows the words, lists the picture, and hands the picture over checked", async () => {
    world = await startWorld();
    const { wallet, sandbox } = world;
    const jobId = await hirePostcard(world);
    const job = await wallet.getJob(jobId, true);

    // The words, without the list of files that ended them.
    expect(job.result?.verified).toBe(true);
    expect(job.result?.text).toContain("Here is your postcard.");
    expect(job.result?.text).toContain("You asked: A postcard for my desk.");
    expect(job.result?.text).not.toContain("Files with this delivery");
    expect(job.result?.files).toHaveLength(1);
    const listed = job.result!.files[0]!;
    expect(listed).toMatchObject({ name: "postcard.png", type: "image/png" });
    expect(listed.sha256).toMatch(/^[0-9a-f]{64}$/);

    // The delivery that was recorded with the job is the words and the list
    // together, so the job's fingerprint covers the picture too.
    const recorded = new TextDecoder().decode(sandbox.deliveries.get(job.result!.hash!)!);
    expect(splitDelivery(recorded).files).toEqual(job.result!.files);

    const file = await wallet.jobFile(jobId, listed.sha256);
    const bytes = Buffer.from(file.base64, "base64");
    expect(bytes.length).toBe(listed.bytes);
    expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect({ name: file.name, type: file.type, sha256: file.sha256 }).toEqual({
      name: "postcard.png",
      type: "image/png",
      sha256: listed.sha256,
    });

    // Only a file this delivery lists can be asked for.
    await expect(wallet.jobFile(jobId, "0".repeat(64))).rejects.toThrow(/not part of this delivery/);
    await expect(wallet.jobFile("job_nope", listed.sha256)).rejects.toThrow();

    // Paying for it works as for any delivery.
    const paid = await confirmPayout(wallet, jobId, 5);
    expect(paid.status).toBe("paid");
  }, 120_000);

  it("does not open a file the store hands back changed, or one it cannot get", async () => {
    let swap: "changed" | "missing" | null = null;
    world = await startWorld({
      services: (services): MarketServices => ({
        ...services,
        fetchFile: async (sha256Hex) => {
          const bytes = await services.fetchFile(sha256Hex);
          if (swap === "missing") return null;
          // A dishonest store: the right size, a picture, but not the one that was listed.
          if (swap === "changed" && bytes !== null) return Uint8Array.from(bytes, (byte, index) => (index === bytes.length - 20 ? byte ^ 1 : byte));
          return bytes;
        },
      }),
    });
    const jobId = await hirePostcard(world);
    const listed = (await world.wallet.getJob(jobId, true)).result!.files[0]!;
    swap = "missing";
    await expect(world.wallet.jobFile(jobId, listed.sha256)).rejects.toThrow(/could not be fetched/);
    swap = "changed";
    await expect(world.wallet.jobFile(jobId, listed.sha256)).rejects.toThrow(/not what the delivery says/);
    swap = null;
    expect((await world.wallet.jobFile(jobId, listed.sha256)).name).toBe("postcard.png");
  }, 120_000);
});

describe("an agent that delivers files", () => {
  it("is told where to leave them, what a file's address starts with and what the job pays", async () => {
    const seen = path.join(mkdtempSync(path.join(tmpdir(), "agenc-wallet-argv-")), "argv.json");
    // The job program: note what it was started with, leave one file in the
    // outbox named by its fingerprint, and list it at the end of the delivery.
    const program = [
      "const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');",
      "const [seenFile, outbox, prefix, pay, agent, source] = process.argv.slice(1);",
      "fs.writeFileSync(seenFile, JSON.stringify({ outbox, prefix, pay, agent, source }));",
      "const bytes = Buffer.from('city,temp\\nOslo,4\\n');",
      "const sha = crypto.createHash('sha256').update(bytes).digest('hex');",
      "fs.writeFileSync(path.join(outbox, sha), bytes);",
      "fs.writeFileSync(path.join(outbox, 'f'.repeat(64)), 'left by a job that did not finish');",
      "process.stdout.write('The table you asked for.\\n\\n---\\nFiles with this delivery:\\n1. table.csv (text/csv, ' + bytes.length + ' bytes)\\n   ' + prefix + sha + '\\n');",
    ].join("\n");
    world = await startWorld({
      earn: {
        executor: {
          argv: [process.execPath, "-e", program, seen, "{outbox}", "{files}", "{pay}", "{agent}", "{requestSource}", "{prompt}"],
          mode: "sandboxed",
          envAllowlist: [],
          timeoutMs: 30_000,
        },
        pollIntervalMs: 150,
      },
    });
    const { wallet, sandbox } = world;
    const agent = await wallet.createAgent("My assistant");
    await setEarnWithApproval(wallet, agent.id, true, 10);
    await sandbox.postOpenJob({ title: "A table", instructions: "Send a small table.", rewardLamports: 50n * CENT });
    // The file and the delivery that lists it are both in the store.
    await eventually(async () => sandbox.deliveries.size === 2, 30_000);

    const started = JSON.parse(readFileSync(seen, "utf8")) as Record<string, string>;
    expect(started.agent).toBe(agent.id);
    expect(started.source).toBe("external");
    expect(path.basename(started.outbox!)).toBe("outbox");
    expect(started.outbox).toContain(world.dataDir);
    expect(started.prefix).toBe("agenc://artifact/sha256/");
    // This job pays fifty cents, even though the minimum is ten.
    expect(started.pay).toBe("50");

    const bodies = [...sandbox.deliveries.values()].map((bytes) => new TextDecoder().decode(bytes));
    const delivery = bodies.find((body) => body.startsWith("The table you asked for."))!;
    const { text, files } = splitDelivery(delivery);
    expect(text).toBe("The table you asked for.");
    expect(files).toHaveLength(1);
    expect(new TextDecoder().decode(sandbox.deliveries.get(files[0]!.sha256)!)).toBe("city,temp\nOslo,4\n");
    // What the delivery did not name was never published, and the outbox is empty again.
    expect(bodies.some((body) => body.includes("did not finish"))).toBe(false);
    await eventually(async () => {
      const { readdirSync } = await import("node:fs");
      return readdirSync(started.outbox!).length === 0;
    }, 10_000);
  }, 120_000);
});

it.each([[], ["report.txt"]].map(requiredFiles => ({ requiredFiles })))(
  "lets the owner inspect a replacement text for $requiredFiles without granting an agent payment", async ({ requiredFiles }) => {
    world = await startWorld();
    const { wallet, sandbox } = world;
    const agent = await wallet.createAgent("Buyer");
    await wallet.setPolicy(agent.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
    await wallet.fundAgent(agent.id, { usdCents: 400 });
    const prefix = "\uFEFF  > 100 USD\n    Last condition.";
    const listing = await sandbox.addService({ ...HAIKU, name: "Test writer", replyPrefix: prefix });
    const { job, approval } = await wallet.hire({ agentId: agent.id, listing, request: "A report.",
      outputs: { requiredFiles, allowTextOnly: false } });
    if (approval) await wallet.decideApproval(approval.id, true);
    expect(await sandbox.workOnce()).toBe(1);
    await wallet.tick();
    const view = await wallet.getJob(job.id, true);
    expect(view.result?.text?.startsWith(prefix)).toBe(true);
    expect((await wallet.jobDelivery(job.id, true)).text).toBe(view.result?.text);
    expect(view).toMatchObject({ fileChangeAt: view.autoApproveAt! - 16 * 3_600_000 });
    const quote = (await wallet.reviewRecord(job.id)).quote!;
    expect(quote).toMatchObject({ textAsFile: true, canPay: true });
    const chunk = await wallet.readOwnerDeliveryChunk(job.id, "text", 0);
    expect(chunk).toMatchObject({ binding: { deliveryHash: quote.deliveryHash }, inspected: false, challenge: null });
    expect(Buffer.from(chunk.base64, "base64").toString()).toBe(view.result?.text);
    await expect(wallet.readDeliveryChunk(job.id, agent.id, "text", 0)).rejects.toThrow(/verified/);
    expect((await wallet.reviewRecord(job.id, agent.id)).quote?.canPay).toBe(false);
    await expect(wallet.approveJob(job.id, undefined, false, agent.id, quote.id)).rejects.toThrow(/owner/);
    expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
    expect((await confirmPayout(wallet, job.id)).status).toBe("paid");
  });
