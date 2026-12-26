// What a delivery that waits for its buyer does not hold, by its own words. Seven like the first one here waited on one
// buyer's requests, each to be paid by itself at the end of its review time.
import { describe, expect, it } from "vitest";
import type { WalletClient } from "../src/client/socket-client.js";
import { runMarketTool } from "../src/client/tools.js";
import type { JobRecord } from "../src/store.js";
import { jobView } from "../src/views.js";

const NOW = 1_800_000_000_000, ENDS = NOW / 1000 + 6 * 86_400, HASH = "cd".repeat(32);
const context = { usdPerSol: 100, now: NOW, network: "sandbox", isOwner: true, changesCanBeSent: true };
const DECLINED = "I'm sorry, but I can't assist with that request.\n";
const PULL = "Open a pull request against https://github.com/example/project and include its link.";

function delivered(text: string | null, patch: Partial<JobRecord> = {}, result: Partial<NonNullable<JobRecord["result"]>> = {}): JobRecord {
  return {
    id: "job_1", role: "buying", kind: "request", agentId: "", createdAt: NOW, updatedAt: NOW, idempotencyKey: null, listing: "", providerAgent: "",
    title: "Write a haiku", request: "Write a haiku about a lighthouse.", acceptance: [], priceLamports: "3000000", expectedVersion: "0", listingSpecHashHex: "",
    payer: "main", taskIdHex: "00".repeat(32), task: "7Z9CYgQ4ytmGHW9a8qr998CiS6DJn7wdeWcCNQFBAGid", jobSpec: {}, jobSpecHashHex: "ab".repeat(32), jobSpecUri: null,
    phase: "active", hireAttemptAt: null, hiredAt: NOW, chainStatus: "pending_validation", deadline: null, reviewDeadlineAt: ENDS, autoRefundAt: null, outcome: null,
    changesRequested: false, rating: null, tidied: false, signatures: {}, changes: [], error: null,
    deliveryPointer: { hash: HASH, dataBase64: "" },
    result: { text, uri: null, hash: HASH, verified: true, files: [], ...result },
    ...patch,
  };
}
const lack = (job: JobRecord) => jobView(job, context).deliveryLack;

describe("a delivery that does not hold what was asked for", () => {
  it("is named when it only says that the work was not done", () => {
    const view = jobView(delivered(DECLINED), context);
    expect(view).toMatchObject({ status: "delivered", deliveryLack: "declined" });
    // Only a notice. The buyer still decides, with the same ways as for any other delivery.
    const { deliveryLack: _, result: _text, ...rest } = view, { result: _other, ...usual } = jobView(delivered("Salt wind, one slow beam."), context);
    expect(rest).toEqual(usual);
    // The better known of two reasons is the one that is said.
    expect(lack(delivered(DECLINED, { request: PULL }))).toBe("declined");
  });
  it("is named when the pull request that was asked for has no link in it", () => {
    expect(lack(delivered("The patch is attached.", { request: PULL }))).toBe("no_pull_request");
    expect(lack(delivered("The patch is attached.", { acceptance: [PULL] }))).toBe("no_pull_request");
    expect(lack(delivered("Done: https://github.com/example/project/pull/27", { request: PULL }))).toBeUndefined();
  });
  it("says nothing about what was not read, was cut off, is an older version, or waits for nobody", () => {
    expect(lack(delivered("Salt wind, one slow beam."))).toBeUndefined();
    expect(lack(delivered(null, { request: PULL }))).toBeUndefined();
    expect(lack(delivered(DECLINED, {}, { verified: false }))).toBeUndefined();
    expect(lack(delivered(DECLINED, {}, { hash: "ef".repeat(32) }))).toBeUndefined();
    expect(lack(delivered("x".repeat(500), { request: PULL }, { textTruncated: true }))).toBeUndefined();
    expect(lack(delivered(DECLINED, {}, { files: [{ name: "haiku.txt", type: "text/plain", bytes: 20, sha256: HASH }] as never }))).toBeUndefined();
    expect(lack(delivered(DECLINED, { result: null }))).toBeUndefined();
    expect(lack(delivered(DECLINED, { role: "working" }))).toBeUndefined();
    expect(lack(delivered(DECLINED, { chainStatus: "completed", outcome: "paid" }))).toBeUndefined();
  });
  it("comes to an agent with the time it is paid by itself", async () => {
    const told = async (job: JobRecord) => {
      const view = jobView(job, context);
      const client = { call: async (method: string) => method === "jobs.get" ? { job: view } : { entries: [], historyAvailable: true, termsAvailable: true, resubmitBy: null, quote: null, draft: null } };
      return ((await runMarketTool(client as unknown as WalletClient, "agent_1", "market_status", { job_id: "job_1" })).job as { delivery_warning?: string }).delivery_warning;
    };
    expect(await told(delivered(DECLINED))).toMatch(/^This delivery only says that the work was not done\. Turn it down before .+ or it is paid automatically\.$/);
    expect(await told(delivered("The patch is attached.", { request: PULL }))).toMatch(/^You asked for a GitHub pull request\. This delivery has no link to one\. Decide before .+ or it is paid automatically\.$/);
    expect(await told(delivered("Salt wind, one slow beam."))).toBeUndefined();
  });
});
