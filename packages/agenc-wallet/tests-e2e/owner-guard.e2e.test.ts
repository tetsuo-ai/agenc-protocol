// The owner's lock on the local chain, through the service's own socket: set, refused, paid with the passphrase, locked
// again, restarted, paid again.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WalletMethod } from "../src/client/protocol.js";
import { OWNER_RULES } from "../src/owner-guard.js";
import { SOL, type World } from "./harness.js";
import { GuardedWorld, NEEDS_OWNER, OTHER_SECRET, SECRET } from "./guarded-world.js";

let guarded: GuardedWorld | undefined;
afterEach(async () => {
  await guarded?.stop();
  guarded = undefined;
});
const start = async (options: Parameters<typeof GuardedWorld.start>[0] = {}) => guarded = await GuardedWorld.start(options);
const LOCKED = { enrolled: true, waitUntil: null };
const quote = (world: GuardedWorld, agentId: string, lamports: bigint) =>
  world.owner.call("wallet.transferQuote", { kind: "fund", asset: "SOL", agentId, amount: { lamports: lamports.toString() } });

function filesBelow(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const file = path.join(folder, name);
    return statSync(file).isDirectory() ? filesBelow(file) : [file];
  });
}

describe("the owner's lock", () => {
  it("is set once, refuses, pays with the passphrase, locks again, and does the same after a restart", async () => {
    const it = await start();
    const balance = (address: string) => it.world.balance(address);
    // Not set up: reading and choosing a passphrase, nothing else.
    expect(await it.owner.call("owner.state", {})).toEqual({ enrolled: false, waitUntil: null });
    expect((await it.owner.call("overview", {})).capabilities).toEqual(expect.arrayContaining(["owner-guard-v1", "finality-v1"]));
    const early = { code: "NOT_ALLOWED", message: "Choose the owner's passphrase first." };
    await expect(it.run("agents.create", { name: "Bot" })).rejects.toMatchObject(early);
    await expect(it.owner.call("agents.create", { name: "Bot" })).rejects.toMatchObject(early);

    expect(await it.owner.call("owner.enroll", { secret: SECRET })).toEqual(LOCKED);
    await expect(it.owner.call("owner.enroll", { secret: OTHER_SECRET }))
      .rejects.toMatchObject({ code: "NOT_ALLOWED", message: "This wallet already has a passphrase." });
    await expect(it.owner.call("agents.create", { name: "Bot" })).rejects.toMatchObject(NEEDS_OWNER);
    const agent = await it.run("agents.create", { name: "Bot" });

    const pay = async (lamports: bigint) => {
      const before = await balance(agent.address);
      const { id } = await quote(it, agent.id, lamports);
      await expect(it.owner.call("wallet.confirmTransfer", { id })).rejects.toMatchObject(NEEDS_OWNER);
      await expect(it.run("wallet.confirmTransfer", { id }, OTHER_SECRET))
        .rejects.toMatchObject({ code: "NOT_ALLOWED", message: "That is not this wallet's passphrase." });
      expect(await balance(agent.address)).toBe(before);
      expect(await it.run("wallet.confirmTransfer", { id })).toMatchObject({ state: "confirmed" });
      expect(await balance(agent.address)).toBe(before + lamports);
      // Locked again: the next step needs it again, and the wallet itself cannot reach the key.
      await expect(it.owner.call("wallet.confirmTransfer", { id: (await quote(it, agent.id, lamports)).id })).rejects.toMatchObject(NEEDS_OWNER);
      await expect(it.wallet.confirmTransfer((await quote(it, agent.id, lamports)).id)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
      expect(await balance(agent.address)).toBe(before + lamports);
    };
    await pay(SOL / 10n);

    const main = it.wallet.mainAddress;
    await it.restart();
    expect(it.wallet.mainAddress).toBe(main);
    expect(await it.owner.call("owner.state", {})).toEqual(LOCKED);
    await pay(SOL / 20n);

    for (const file of filesBelow(it.world.dataDir)) for (const key of [SECRET, OTHER_SECRET]) {
      const body = readFileSync(file);
      expect([file, body.includes(key), body.includes(Buffer.from(key, "base64"))]).toEqual([file, false, false]);
    }
    for (const key of [SECRET, OTHER_SECRET]) expect(it.log.join("\n")).not.toContain(key);
  }, 60_000);

  it("never opens an enrolled folder without the lock, and changes nothing in it", async () => {
    const it = await start();
    await it.setUp();
    await it.stop();
    const file = path.join(it.world.dataDir, "vault.json");
    const before = readFileSync(file, "utf8");
    await expect(it.world.reopen({ ownerGuard: false }))
      .rejects.toThrow("This wallet is locked with its owner's passphrase. It opens only in AgenC Market for Grok Bot.");
    expect(readFileSync(file, "utf8")).toBe(before);
    await it.restart();
    expect(await it.owner.call("owner.state", {})).toEqual(LOCKED);
  }, 60_000);

  it("refuses every owner method that is not on the free list, before it does anything", async () => {
    const it = await start();
    await it.setUp();
    const locked = Object.entries(OWNER_RULES).filter(([method, rule]) => rule === "secret" && !method.startsWith("limits.") && method !== "work.apply");
    expect(locked.length).toBeGreaterThan(40);
    for (const [method] of locked) await expect(it.owner.call(method as WalletMethod, {} as never), method).rejects.toMatchObject(NEEDS_OWNER);
  }, 60_000);

  it("keeps the lock's methods unknown without the lock", async () => {
    const it = await start({ config: { ownerGuard: false } });
    for (const method of ["owner.state", "owner.enroll", "owner.check", "owner.change", "owner.run", "chain.finality"] as const)
      await expect(it.owner.call(method, { secret: SECRET } as never), method)
        .rejects.toMatchObject({ code: "BAD_REQUEST", message: "The wallet does not know that request." });
    const { capabilities } = await it.owner.call("overview", {});
    expect(capabilities).not.toContain("owner-guard-v1");
    expect(capabilities).not.toContain("finality-v1");
    expect((await it.owner.call("agents.create", { name: "Bot" })).name).toBe("Bot");
    expect(readdirSync(it.world.dataDir)).not.toContain("owner-tries.json");
    expect(Object.keys(JSON.parse(readFileSync(path.join(it.world.dataDir, "vault.json"), "utf8")).keys)).toHaveLength(2);
  }, 60_000);

  it("is the owner's alone: the bot's connection cannot use it", async () => {
    const it = await start();
    const { bot } = await it.setUp();
    for (const method of ["owner.state", "owner.check", "owner.change", "owner.run"] as const)
      await expect(bot.call(method, { secret: SECRET, next: OTHER_SECRET, method: "overview", params: {} } as never), method)
        .rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(await it.owner.call("owner.check", { secret: SECRET })).toEqual({ ok: true });
  }, 60_000);

  it("counts wrong passphrases across a restart of the service", async () => {
    const it = await start();
    await it.setUp();
    const { clock } = it.world;
    for (let tries = 0; tries < 3; tries += 1) await expect(it.run("agents.create", { name: "Two" }, OTHER_SECRET)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await it.restart();
    for (let tries = 0; tries < 2; tries += 1) await expect(it.owner.call("owner.check", { secret: OTHER_SECRET })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(await it.owner.call("owner.state", {})).toEqual({ enrolled: true, waitUntil: clock.now + 30_000 });
    await expect(it.owner.call("owner.check", { secret: SECRET }))
      .rejects.toMatchObject({ code: "NOT_ALLOWED", message: "Too many wrong passphrases. Try again in 30 seconds." });
    clock.now += 30_000;
    expect(await it.owner.call("owner.check", { secret: SECRET })).toEqual({ ok: true });
    expect((await it.owner.call("overview", {})).agents).toHaveLength(1);
  }, 60_000);

  it("takes a new passphrase for the next step, and no longer the old one", async () => {
    const it = await start();
    const { agent } = await it.setUp();
    expect(await it.owner.call("owner.change", { secret: SECRET, next: OTHER_SECRET })).toEqual({ ok: true });
    await it.restart();
    const { id } = await quote(it, agent.id, SOL / 10n);
    await expect(it.run("wallet.confirmTransfer", { id })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(await it.run("wallet.confirmTransfer", { id }, OTHER_SECRET)).toMatchObject({ state: "confirmed" });
  }, 60_000);
});

describe("the finality of a payment", () => {
  it("is read by the owner connection, for one that landed, one that failed and one nobody knows", async () => {
    const it = await start();
    const { agent } = await it.setUp();
    const { signature } = await it.run("wallet.confirmTransfer", { id: (await quote(it, agent.id, SOL / 10n)).id });
    const unknown = "5".repeat(88);
    const { slot, unixTimestamp } = it.world.sandbox.market.svm.getClock();
    expect(await it.owner.call("chain.finality", { signatures: [unknown, signature] })).toEqual({ rows: [
      { signature: unknown, state: "unknown" },
      { signature, state: "finalized", slot: Number(slot), at: Number(unixTimestamp) * 1000 },
    ] });
    await expect(it.owner.call("chain.finality", { signatures: [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect((await it.connect(agent.id)).call("chain.finality", { signatures: [signature] })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  }, 60_000);
});

describe("a step in progress", () => {
  /** A chain whose next clock read waits: the step is open, and nothing is signed yet. */
  function held() {
    let release: (() => void) | undefined;
    let arrive: (() => void) | undefined;
    let hold = false;
    const arrived = new Promise<void>((resolve) => { arrive = resolve; });
    const chain = (base: World["sandbox"]["chain"]) => ({ ...base, clusterTime: async (options?: { fresh?: boolean }) => {
      if (hold && options?.fresh) {
        hold = false;
        arrive!();
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return base.clusterTime(options);
    } });
    return { chain, next: () => { hold = true; return arrived; }, release: () => release!() };
  }

  it("opens nothing for another connection or for the wallet's own work", async () => {
    const gate = held();
    const it = await start({ chain: gate.chain });
    const { agent } = await it.setUp();
    const [first, second] = [await quote(it, agent.id, SOL / 10n), await quote(it, agent.id, SOL / 20n)];
    const waiting = gate.next();
    const step = it.run("wallet.confirmTransfer", { id: first.id });
    await waiting;
    const other = await it.connect();
    await expect(other.call("wallet.confirmTransfer", { id: second.id })).rejects.toMatchObject(NEEDS_OWNER);
    // The wallet's own work, started while the step is open.
    const inside = it.wallet.confirmTransfer(second.id).then(() => "sent", () => "refused");
    gate.release();
    expect(await step).toMatchObject({ state: "confirmed" });
    expect(await inside).toBe("refused");
    expect(await it.world.balance(agent.address)).toBe(SOL / 10n);
  }, 60_000);

  it("signs nothing more once its connection is gone, and the same quote still works after", async () => {
    const gate = held();
    const it = await start({ chain: gate.chain });
    const { agent } = await it.setUp();
    const { id } = await quote(it, agent.id, SOL / 10n);
    const screen = await it.connect();
    const waiting = gate.next();
    const step = screen.call("owner.run", { secret: SECRET, method: "wallet.confirmTransfer", params: { id } }).then(() => "sent", () => "gone");
    await waiting;
    screen.close();
    expect(await step).toBe("gone");
    // The service notices the end of the connection a moment later.
    await new Promise((resolve) => setTimeout(resolve, 200));
    gate.release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await it.owner.call("wallet.operationOutcome", { id })).toBeNull();
    expect(await it.world.balance(agent.address)).toBe(0n);
    expect(await it.run("wallet.confirmTransfer", { id })).toMatchObject({ state: "confirmed" });
    expect(await it.world.balance(agent.address)).toBe(SOL / 10n);
  }, 60_000);

  it("locks after a step that fails, and says why it failed", async () => {
    const it = await start();
    const { agent } = await it.setUp();
    const { id } = await quote(it, agent.id, SOL / 10n);
    it.world.clock.now += 10 * 60_000;
    await expect(it.run("wallet.confirmTransfer", { id })).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    await expect(it.wallet.confirmTransfer((await quote(it, agent.id, SOL / 10n)).id)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  }, 60_000);
});
