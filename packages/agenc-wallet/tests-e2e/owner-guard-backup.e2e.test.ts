// The computer is gone. The backup file and the recovery code bring the wallet back on a new one, behind a new
// passphrase: the same money, nothing sent twice, and no permission to spend.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getCompiledTransactionMessageDecoder } from "@solana/kit";
import { getCreateTaskDiscriminatorBytes, getCreateTaskHumanlessDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { restoreBackup } from "../src/backup.js";
import type { Chain } from "../src/chain.js";
import { restoreForOwner } from "../src/owner-restore.js";
import { SOL } from "./harness.js";
import { GuardedWorld, NEEDS_OWNER, OTHER_SECRET, SECRET } from "./guarded-world.js";

const CODE = "K7QF-2M9X-0ABC-DEFG-HJKM-NPQR-STVW";
/** What the owner allowed the bot to do alone. The chain's clock says until when. */
const limitsUntil = (chainSeconds: number) => ({ until: (chainSeconds + 86_400) * 1000, networkLamports: "100000000", work: null,
  buy: { orders: 5, perOrderCents: 100, totalCents: 500, payAlone: true } });
/** The practice chain, presented as a network whose money is worth backing up. */
const asLocalnet = (chain: Chain): Chain => Object.create(chain, { network: { value: "localnet", enumerable: true } }) as Chain;

let guarded: GuardedWorld | undefined;
afterEach(async () => {
  await guarded?.stop();
  guarded = undefined;
});

describe("a backup behind the owner's lock", () => {
  it.each(["with the passphrase in the restore", "with the passphrase set afterwards, as the owner's screen does"])("comes back on a new computer (%s)", async (how) => {
    // Every transaction that puts money into a new order.
    let orders = 0;
    const creates = [getCreateTaskDiscriminatorBytes(), getCreateTaskHumanlessDiscriminatorBytes()].map((bytes) => Buffer.from(bytes));
    const it = guarded = await GuardedWorld.start({ chain: asLocalnet, transport: (base) => ({ ...base, async sendAndConfirm(tx, guard) {
      const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if ("instructions" in message && message.instructions.some((ix) => creates.some((id) => Buffer.from(ix.data ?? []).subarray(0, 8).equals(id)))) orders += 1;
      return base.sendAndConfirm(tx, guard);
    } }) });
    const { agent, bot } = await it.setUp();
    it.world.sandbox.fund(agent.address as never, SOL);
    await it.run("agents.setBudget", { agentId: agent.id, perDayCents: 500 });
    const order = (client: typeof bot, request: string) => client.call("market.post", { agentId: agent.id, request, reward: { usdCents: 900 } });
    const placed = await order(bot, "Write a line about rain.");
    await it.run("approvals.decide", { approvalId: placed.approval!.id, approve: true });
    const unsent = await order(bot, "Write a line about snow.");
    expect(orders).toBe(1);

    const limits = { agentId: agent.id };
    await it.run("limits.set", { ...limits, limits: limitsUntil(await it.world.sandbox.chain.clusterTime()) });
    expect(await it.owner.call("limits.get", limits)).toMatchObject({ state: "on" });

    // The service was killed right after the second yes, before anything of it was sent.
    await it.stop();
    const journal = path.join(it.world.dataDir, "state.json");
    const state = JSON.parse(readFileSync(journal, "utf8"));
    Object.assign(state.jobs[unsent.job.id], { phase: "cleared", ownerApproved: true });
    state.approvals[unsent.approval!.id].status = "approved";
    writeFileSync(journal, JSON.stringify(state));
    await it.restart();

    const file = path.join(mkdtempSync(path.join(tmpdir(), "guard-backup-")), "wallet.agencbackup");
    await expect(it.owner.call("backup.export", { password: CODE, file })).rejects.toMatchObject(NEEDS_OWNER);
    await expect(it.run("backup.export", { password: "a long enough password", file })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const made = await it.run("backup.export", { password: CODE, file });
    expect(await it.owner.call("backup.check", { password: CODE, file })).toEqual(made);
    const before = await it.owner.call("overview", { fresh: true });
    expect(before.backup).toEqual({ at: made.createdAt, upToDate: true });
    await it.stop();

    // A new computer: an empty folder, another machine key, another passphrase.
    const dataDir = mkdtempSync(path.join(tmpdir(), "guard-new-computer-"));
    const unlockSecret = randomBytes(32);
    const restore = { dataDir, unlockSecret, text: readFileSync(file, "utf8"), password: CODE, network: "localnet", now: it.world.clock.now };
    if (how.startsWith("with the passphrase in")) await restoreForOwner({ ...restore, ownerSecret: Buffer.from(OTHER_SECRET, "base64") });
    else {
      await restoreBackup(restore);
      await it.restart({ dataDir, unlockSecret });
      expect(await it.owner.call("owner.state", {})).toEqual({ enrolled: false, waitUntil: null });
      await it.owner.call("owner.enroll", { secret: OTHER_SECRET });
    }
    await it.restart({ dataDir, unlockSecret });
    expect(await it.owner.call("owner.state", {})).toEqual({ enrolled: true, waitUntil: null });
    await expect(it.owner.call("owner.check", { secret: SECRET })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(it.world.reopen({ dataDir, unlockSecret, ownerGuard: false })).rejects.toThrow();

    const after = await it.owner.call("overview", { fresh: true });
    expect(after.main).toMatchObject({ address: before.main.address, balance: before.main.balance });
    expect(after.agents.map(({ id, address, balance }) => ({ id, address, balance }))).toEqual(before.agents.map(({ id, address, balance }) => ({ id, address, balance })));
    // The owner's screen finds the bot's wallet by this name. Without it the bot would get a new, empty one.
    expect(after.agents.find((row) => row.scope === "grok-bot")).toMatchObject({ id: agent.id, address: agent.address });
    expect(before.agents[0]!.budgetCents).toBe(500);
    expect(after.agents[0]!.budgetCents).toBe(0);
    expect(after.backup.upToDate).toBe(true);
    expect(await it.owner.call("limits.get", limits)).toMatchObject({ limits: null, state: "off" });

    for (let pass = 0; pass < 4; pass += 1) {
      await it.wallet.tick();
      it.world.clock.now += 60_000;
      it.world.sandbox.advanceClock(60);
    }
    expect(orders).toBe(1);
    expect((await it.owner.call("jobs.get", { jobId: placed.job.id })).job.status).toBe("waiting");
    expect((await it.owner.call("jobs.get", { jobId: unsent.job.id })).job.status).toBe("needs_approval");
    // A new order asks as well, also one the limits and the budget would have covered.
    const small = { agentId: agent.id, request: "Write a line about fog.", reward: { usdCents: 50 } };
    expect((await (await it.connect(agent.id)).call("market.post", small)).job.status).toBe("needs_approval");
    expect(orders).toBe(1);

    // The earlier yes does not count here. A new one does, once.
    const yes = { approvalId: unsent.approval!.id, approve: true };
    await expect(it.owner.call("approvals.decide", yes)).rejects.toMatchObject(NEEDS_OWNER);
    expect((await it.run("approvals.decide", yes, OTHER_SECRET)).job.status).toBe("waiting");
    await it.run("approvals.decide", yes, OTHER_SECRET);
    await it.wallet.tick();
    expect(orders).toBe(2);
  }, 120_000);

  it("takes the limits and budgets away when a wallet gets its passphrase", async () => {
    const it = guarded = await GuardedWorld.start({ config: { ownerGuard: false } });
    const { id } = await it.owner.call("agents.create", { name: "Bot", scope: "grok-bot" });
    await it.owner.call("agents.setBudget", { agentId: id, perDayCents: 500 });
    await it.owner.call("limits.set", { agentId: id, limits: limitsUntil(await it.world.sandbox.chain.clusterTime()) });
    await it.restart({ ownerGuard: true });
    // Nothing spends before the passphrase is set, and nothing has permission to after.
    expect(await it.owner.call("limits.get", { agentId: id })).toMatchObject({ state: "on" });
    await it.owner.call("owner.enroll", { secret: SECRET });
    expect(await it.owner.call("limits.get", { agentId: id })).toMatchObject({ limits: null, state: "off" });
    expect((await it.owner.call("overview", {})).agents[0]).toMatchObject({ id, scope: "grok-bot", budgetCents: 0 });
    await it.restart({ ownerGuard: true });
    expect(await it.owner.call("limits.get", { agentId: id })).toMatchObject({ limits: null, state: "off" });
  }, 60_000);
});

it("a wallet whose restore was cut off does not open, and says what to do", async () => {
  const it = guarded = await GuardedWorld.start();
  await it.setUp();
  writeFileSync(path.join(it.world.dataDir, "restoring"), "");
  await expect(it.restart()).rejects.toMatchObject({ code: "NOT_AVAILABLE", message: "Bringing this wallet back from its backup was cut off. Please do it once more." });
}, 60_000);
