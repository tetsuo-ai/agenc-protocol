// The owner's lock: what the passphrase seals, how wrong ones are counted, and how one step is opened and locked again.
import { createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerGuarded, OwnerGuard, OWNER_RULES, ownerRoutes, takeSecret } from "../src/owner-guard.js";
import type { Chain } from "../src/chain.js";
import { reservationSigner } from "../src/child-reservations.js";
import { newOwnerSeal, ownerKey } from "../src/owner-seal.js";
import { KeyVault, seal } from "../src/vault.js";

/** Stops the process at the n-th step that reaches the disk: from there on nothing is written any more. */
const disk = vi.hoisted(() => ({ steps: 0, stopAt: Infinity }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const step = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => {
    disk.steps += 1;
    if (disk.steps >= disk.stopAt) throw new Error("stopped here");
    return run(...args);
  };
  return { ...fs,
    openSync: step(fs.openSync), writeFileSync: step(fs.writeFileSync), fsyncSync: step(fs.fsyncSync),
    renameSync: step(fs.renameSync), linkSync: step(fs.linkSync), unlinkSync: step(fs.unlinkSync),
  };
});

// Sealing with a passphrase takes its time on purpose, and longer on a busy computer.
vi.setConfig({ testTimeout: 60_000 });

const machine = randomBytes(32);
const first = () => Buffer.alloc(32, 7);
const second = () => Buffer.alloc(32, 9);
const wrong = () => randomBytes(32);
const START = 1_800_000_000_000;
let folder: string;
let now: number;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "agenc-wallet-owner-"));
  now = START;
});
afterEach(() => { disk.stopAt = Infinity; disk.steps = 0; });

const file = (dir = folder) => path.join(dir, "vault.json");
const vaultIn = (dir = folder) => KeyVault.open({ file: file(dir), secret: machine, ownerGuard: true });
const guardOf = (vault: KeyVault, dir = folder, runMs?: number) =>
  new OwnerGuard({ vault, dataDir: dir, now: () => now, ...(runMs !== undefined && { runMs }) });

async function enrolled() {
  const vault = vaultIn();
  const main = await vault.create("main");
  const agent = await vault.create("agent:one");
  const guard = guardOf(vault);
  await guard.enroll(first());
  return { vault, guard, main, agent };
}

/** Every wallet method, read from the types themselves. */
function walletMethods(): string[] {
  const source = fileURLToPath(new URL("../src/client/protocol.ts", import.meta.url));
  const program = ts.createProgram([source], { strict: true, skipLibCheck: true, noEmit: true, types: [],
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler });
  const checker = program.getTypeChecker();
  const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(source)!)!);
  const methods = checker.getDeclaredTypeOfSymbol(exported.find((symbol) => symbol.name === "WalletMethods")!);
  return checker.getPropertiesOfType(methods).map((method) => method.name);
}

describe("the list of owner methods", () => {
  let guard: OwnerGuard;
  beforeEach(async () => { ({ guard } = await enrolled()); });
  const free = (method: string, params: Record<string, unknown> = {}, untaken = false) =>
    guard.admit(method, params, { role: "owner" }, () => untaken).then(() => true, () => false);

  it("says for every wallet method whether it needs the passphrase", () => {
    const methods = walletMethods();
    expect(methods.length).toBeGreaterThan(100);
    expect(methods.filter((method) => !Object.hasOwn(OWNER_RULES, method))).toEqual([]);
  });

  it("refuses a method that is in no list", async () => {
    expect(await free("wallet.somethingNew")).toBe(false);
    expect(await free("constructor")).toBe(false);
  });

  it("lets reading, quotes, a no and switching off through, and nothing that spends or widens", async () => {
    for (const method of ["overview", "jobs.list", "work.quote", "wallet.transferQuote", "wallet.quoteHire", "earn.quote",
      "approvals.list", "polls.set", "shared.set", "limits.get", "limits.off", "owner.state", "chain.finality", "backup.check"])
      expect([method, await free(method)]).toEqual([method, true]);
    for (const method of ["approvals.decide", "work.decide", "child.decide", "jobs.decideContest"]) {
      expect(await free(method, { approve: false })).toBe(true);
      for (const approve of [true, undefined, null, 0, "false"]) expect([method, approve, await free(method, { approve })]).toEqual([method, approve, false]);
    }
    expect(await free("earn.set", { enabled: false })).toBe(true);
    expect(await free("earn.set", { enabled: true })).toBe(false);
    expect(await free("earn.set", {})).toBe(false);
    expect(await free("jobs.refund", { jobId: "job_1" }, true)).toBe(true);
    expect(await free("jobs.refund", { jobId: "job_1" }, false)).toBe(false);
    expect(await free("jobs.unreadableSetting", {})).toBe(true);
    expect(await free("jobs.unreadableSetting", { on: true })).toBe(false);
    for (const method of ["wallet.confirmTransfer", "wallet.withdraw", "agents.create", "agents.fund", "agents.reclaim", "agents.setBudget",
      "agents.setPolicy", "limits.set", "earn.offer", "earn.approveFunding", "backup.export", "jobs.approve", "jobs.confirmReview",
      "jobs.dispute", "jobs.acceptTurnDown", "connections.invite", "business.resume", "work.write"])
      expect([method, await free(method)]).toEqual([method, false]);
  });

  it("lets the exchange of an order be read, and nothing of it be sent", async () => {
    for (const action of ["status", "history", "grantPreview"]) expect([action, await free("jobs.exchange", { request: { action } })]).toEqual([action, true]);
    for (const request of [{ action: "grant" }, { action: "collect" }, {}, undefined]) expect([request, await free("jobs.exchange", { request })]).toEqual([request, false]);
  });

  it("answers no agent's connection with the lock's own methods, whatever the server lets through", async () => {
    const routes = ownerRoutes(guard, async () => "ran");
    const secret = first().toString("base64");
    for (const [method, route] of Object.entries(routes))
      await expect((route as (params: object, caller: object) => Promise<unknown>)({ secret, next: secret, method: "overview", params: {} }, { role: "agent" }), method)
        .rejects.toMatchObject({ code: "NOT_ALLOWED", message: "Only the person who owns this wallet can do that." });
  });

  it("only reads before a passphrase is set, for the owner and for an agent", async () => {
    const fresh = mkdtempSync(path.join(tmpdir(), "agenc-wallet-owner-new-"));
    const vault = vaultIn(fresh);
    await vault.create("main");
    const unset = guardOf(vault, fresh);
    for (const role of ["owner", "agent"] as const) {
      const allowed = (method: string, params = {}) => unset.admit(method, params, { role }, () => true).then(() => true, () => false);
      expect(await allowed("overview")).toBe(true);
      expect(await allowed("market.hire")).toBe(false);
      expect(await allowed("earn.set", { enabled: false })).toBe(false);
      expect(await allowed("approvals.decide", { approve: false })).toBe(false);
    }
    await expect(unset.run(first(), undefined, async () => 1)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  });
});

describe("the start-up line", () => {
  it("switches the lock on, and never guesses", () => {
    expect(ownerGuarded({})).toBe(false);
    expect(ownerGuarded({ owner: { guard: true } })).toBe(true);
    expect(ownerGuarded({ owner: { guard: false } })).toBe(false);
    for (const owner of [null, {}, true, { guard: "true" }, { guard: 1 }]) expect(() => ownerGuarded({ owner })).toThrow(/owner setting/);
  });
});

describe("the seal", () => {
  it("opens the agents' wallets with the machine's secret, never the main one", async () => {
    const { main, agent } = await enrolled();
    const vault = vaultIn();
    expect(vault.enrolled).toBe(true);
    expect(vault.address("main")).toBe(main);
    expect(vault.ids()).toEqual(["main", "agent:one"]);
    expect((await vault.signer("agent:one")).address).toBe(agent);
    await expect(vault.signer("main")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(vault.exportSecretKey("main")).rejects.toMatchObject({ code: "NOT_ALLOWED" });

    // The file itself: no entry for the main key opens with the machine's key.
    const saved = JSON.parse(readFileSync(file(), "utf8"));
    expect(Object.keys(saved.keys)).toEqual(["agent:one"]);
    const key = scryptSync(machine, Buffer.from(saved.kdf.salt, "base64"), 32, { N: saved.kdf.N, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
    const { nonce, sealed } = saved.owner.keys.main;
    const bytes = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "base64"));
    decipher.setAAD(Buffer.from(`agenc-wallet:owner-key:main:${main}`));
    decipher.setAuthTag(bytes.subarray(-16));
    decipher.update(bytes.subarray(0, -16));
    expect(() => decipher.final()).toThrow();
  });

  it("opens with the passphrase, for the same address", async () => {
    const { main } = await enrolled();
    const vault = vaultIn();
    const signer = await guardOf(vault).run(first(), undefined, () => vault.signer("main"));
    expect(signer.address).toBe(main);
  });

  it("is set once, and changes only with the old passphrase", async () => {
    const { guard, vault, main } = await enrolled();
    await expect(guard.enroll(second())).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(guard.change(wrong(), second())).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(await guard.change(first(), second())).toEqual({ ok: true });
    for (const current of [guard, guardOf(vaultIn())]) {
      await expect(current.check(first())).rejects.toMatchObject({ code: "NOT_ALLOWED" });
      expect(await current.check(second())).toEqual({ ok: true });
    }
    expect(vault.address("main")).toBe(main);
    expect((await vault.signer("agent:one")).address).toBe(vault.address("agent:one"));
  });

  it("is set once: a second one is refused before anything is taken away", async () => {
    const vault = vaultIn();
    await vault.create("main");
    let taken = 0;
    const guard = new OwnerGuard({ vault, dataDir: folder, now: () => now, beforeEnroll: () => { taken += 1; } });
    await guard.enroll(first());
    await expect(guard.enroll(second())).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(taken).toBe(1);
  });

  it("changed twice at the same time, opens with the one that was confirmed", async () => {
    const { guard } = await enrolled();
    const third = Buffer.alloc(32, 11);
    const answers = await Promise.allSettled([guard.change(first(), second()), guard.change(first(), third)]);
    expect(answers.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    const again = guardOf(vaultIn());
    expect(await again.check(second())).toEqual({ ok: true });
    await expect(again.check(third)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  });

  it("takes a file whose check says something else for no passphrase at all", async () => {
    const { key, sealed } = await newOwnerSeal(first());
    const check = seal(key, Buffer.from("something else"), "agenc-wallet:owner-check");
    await expect(ownerKey({ ...sealed, check }, first())).rejects.toMatchObject({ code: "NOT_ALLOWED", message: "That is not this wallet's passphrase." });
    expect((await ownerKey(sealed, first())).equals(key)).toBe(true);
  });

  it("does not open without the lock, and says so in a plain sentence", async () => {
    await enrolled();
    expect(() => KeyVault.open({ file: file(), secret: machine })).toThrow("This wallet is locked with its owner's passphrase. It opens only in AgenC Market for Grok Bot.");
  });

  it("keeps the file's version for builds without the lock until a passphrase is set", async () => {
    const vault = vaultIn();
    await vault.create("main");
    expect(JSON.parse(readFileSync(file(), "utf8")).version).toBe(1);
    expect(KeyVault.open({ file: file(), secret: machine }).address("main")).toBe(vault.address("main"));
    await guardOf(vault).enroll(first());
    // A build that does not know the lock reads version 1 only. It must stop here, never make a new main key.
    expect(JSON.parse(readFileSync(file(), "utf8")).version).toBe(2);
  });

  it.each(["enrolling", "changing"] as const)("stopped at any point of %s, opens with the old or the new secret", async (what) => {
    const vault = vaultIn();
    const main = await vault.create("main");
    await vault.create("agent:one");
    if (what === "changing") await guardOf(vault).enroll(first());
    let finished = false;
    const seen = new Set<string>();
    for (let stopAt = 1; !finished; stopAt += 1) {
      const copy = mkdtempSync(path.join(tmpdir(), "agenc-wallet-owner-stop-"));
      cpSync(folder, copy, { recursive: true });
      const guard = guardOf(vaultIn(copy), copy);
      disk.steps = 0;
      disk.stopAt = stopAt;
      await (what === "changing" ? guard.change(first(), second()) : guard.enroll(second())).then(() => { finished = true; }, () => undefined);
      disk.stopAt = Infinity;

      // The next start.
      now += 60 * 60_000;
      const again = vaultIn(copy);
      expect(again.address("main")).toBe(main);
      expect((await again.signer("agent:one")).address).toBe(again.address("agent:one"));
      const opens = async (secret: Buffer) => guardOf(again, copy).run(secret, undefined, () => again.signer("main")).then((signer) => signer.address === main, () => false);
      const answers = again.enrolled ? { old: await opens(first()), next: await opens(second()) }
        : { old: (await again.signer("main")).address === main, next: false };
      expect([stopAt, Number(answers.old) + Number(answers.next)]).toEqual([stopAt, 1]);
      seen.add(answers.old ? "old" : "new");
      // Nothing sealed the earlier way is left beside an enrolled vault.
      if (again.enrolled) expect(readdirSync(copy).filter((name) => name.startsWith(".vault.json"))).toEqual([]);
      expect(stopAt).toBeLessThan(60);
    }
    expect([...seen].sort()).toEqual(["new", "old"]);
  }, 60_000);
});

describe("wrong passphrases", () => {
  const refuse = (guard: OwnerGuard, secret = wrong()) => guard.check(secret).then(() => "right", (error: Error) => error.message);

  it("wait after five, twice as long after each further one, at most 15 minutes, across restarts", async () => {
    let { guard } = await enrolled();
    for (let tries = 1; tries <= 5; tries += 1) {
      expect(guard.state().waitUntil).toBeNull();
      expect(await refuse(guard)).toBe("That is not this wallet's passphrase.");
      guard = guardOf(vaultIn());
    }
    for (const seconds of [30, 60, 120, 240, 480, 900, 900]) {
      expect(guard.state()).toEqual({ enrolled: true, waitUntil: now + seconds * 1000 });
      // The right one waits as well, and is not looked at.
      expect(await refuse(guard, first())).toMatch(/^Too many wrong passphrases\. Try again in \d+ (seconds|minutes)\.$/);
      now += seconds * 1000 - 1;
      expect(await refuse(guard, first())).toBe("Too many wrong passphrases. Try again in 1 second.");
      now += 1;
      expect(guard.state().waitUntil).toBeNull();
      expect(await refuse(guard)).toBe("That is not this wallet's passphrase.");
      guard = guardOf(vaultIn());
    }
    now += 900_000;
    expect(await refuse(guard, first())).toBe("right");
    // The count starts again after a right one.
    for (let tries = 1; tries <= 4; tries += 1) await refuse(guard);
    expect(guardOf(vaultIn()).state().waitUntil).toBeNull();
  });

  it("are counted before they are looked at, so a stop gives no free try", async () => {
    const { vault, guard } = await enrolled();
    const look = vi.spyOn(vault, "openForOwner").mockImplementation(() => new Promise(() => {}));
    void guard.check(wrong());
    await vi.waitFor(() => expect(look).toHaveBeenCalled());
    expect(JSON.parse(readFileSync(path.join(folder, "owner-tries.json"), "utf8")).wrong).toBe(1);
  });

  it("cannot overtake the count when many come at once", async () => {
    const { guard } = await enrolled();
    const answers = await Promise.all(Array.from({ length: 12 }, () => refuse(guard)));
    expect(answers.filter((answer) => answer === "That is not this wallet's passphrase.")).toHaveLength(5);
    expect(answers.filter((answer) => answer.startsWith("Too many wrong"))).toHaveLength(7);
  });

  it("wait no longer when the clock goes back, and an unreadable count waits once", async () => {
    let { guard } = await enrolled();
    for (let tries = 0; tries < 5; tries += 1) await refuse(guard);
    now -= 10 * 24 * 60 * 60_000;
    expect(guard.state().waitUntil).toBe(now + 30_000);
    now += 30_000;
    expect(await refuse(guard, first())).toBe("right");
    writeFileSync(path.join(folder, "owner-tries.json"), "{", { mode: 0o600 });
    guard = guardOf(vaultIn());
    expect(guard.state().waitUntil).toBe(now + 30_000);
    now += 30_000;
    expect(await refuse(guard, first())).toBe("right");
  });

  it("do not count a fault that says nothing about the passphrase", async () => {
    const { vault, guard } = await enrolled();
    for (let tries = 0; tries < 8; tries += 1) {
      vi.spyOn(vault, "openForOwner").mockRejectedValueOnce(new Error("the memory is full"));
      await expect(guard.check(first())).rejects.toThrow("the memory is full");
    }
    expect(guard.state().waitUntil).toBeNull();
    expect(guardOf(vaultIn()).state().waitUntil).toBeNull();
    expect(await guard.check(first())).toEqual({ ok: true });
  });

  it("do not count a request that is no passphrase at all", async () => {
    const { guard } = await enrolled();
    const routes = ownerRoutes(guard, async () => undefined);
    for (const secret of [undefined, 5, "", "hunter2", randomBytes(16).toString("base64"), randomBytes(32).toString("hex")])
      await expect(routes["owner.check"]({ secret }, { role: "owner" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const secret = first().toString("base64");
    for (const method of [undefined, "owner.run", "owner.change", "wallet.unknown", "constructor"])
      await expect(routes["owner.run"]({ secret, method, params: {} }, { role: "owner" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(existsSync(path.join(folder, "owner-tries.json"))).toBe(false);
  });
});

describe("one step", () => {
  const locked = { code: "NOT_ALLOWED" };

  it("opens the main key for itself alone, while another call at the same time stays locked", async () => {
    const { vault, guard, main } = await enrolled();
    let inside!: () => void;
    const started = new Promise<void>((resolve) => { inside = resolve; });
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const step = guard.run(first(), undefined, async () => {
      const signer = await vault.signer("main");
      inside();
      await held;
      return signer.address;
    });
    await started;
    await expect(vault.signer("main")).rejects.toMatchObject(locked);
    // A second one with a wrong passphrase gets nothing from the first either.
    await expect(guard.run(wrong(), undefined, () => vault.signer("main"))).rejects.toMatchObject(locked);
    finish();
    expect(await step).toBe(main);
    await expect(vault.signer("main")).rejects.toMatchObject(locked);
  });

  it("locks again when the step throws, and hands on its error", async () => {
    const { vault, guard } = await enrolled();
    let left: Awaited<ReturnType<KeyVault["signer"]>> | undefined;
    await expect(guard.run(first(), undefined, async () => {
      left = await vault.signer("main");
      throw new Error("no money");
    })).rejects.toThrow("no money");
    await expect(vault.signer("main")).rejects.toMatchObject(locked);
    await expect(left!.signTransactions([])).rejects.toMatchObject(locked);
    await expect(left!.signMessages([])).rejects.toMatchObject(locked);
    expect(() => left!.keyPair).toThrow();
  });

  it("leaves nothing open for work that goes on after it", async () => {
    const { vault, guard } = await enrolled();
    let later!: () => void;
    let work!: Promise<unknown>;
    await guard.run(first(), undefined, async () => {
      work = new Promise<void>((resolve) => { later = resolve; }).then(() => vault.signer("main"));
      work.catch(() => undefined);
    });
    later();
    await expect(work).rejects.toMatchObject(locked);
  });

  it("locks after its time, while a step that takes longer still gives its answer", async () => {
    const { vault } = await enrolled();
    const guard = guardOf(vault, folder, 20);
    const answer = await guard.run(first(), undefined, async () => {
      const signer = await vault.signer("main");
      await signer.signMessages([]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await expect(signer.signMessages([])).rejects.toMatchObject(locked);
      await expect(vault.signer("main")).rejects.toMatchObject(locked);
      return "done";
    });
    expect(answer).toBe("done");
  });

  it("locks when the connection ends, and does not begin after that", async () => {
    const { vault, guard } = await enrolled();
    const gone = new AbortController();
    await guard.run(first(), gone.signal, async () => {
      const signer = await vault.signer("main");
      gone.abort();
      await expect(signer.signMessages([])).rejects.toMatchObject(locked);
      await expect(vault.signer("main")).rejects.toMatchObject(locked);
    });
    const work = vi.fn(async () => 1);
    await expect(guard.run(first(), gone.signal, work)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    expect(work).not.toHaveBeenCalled();
  });

  it("keeps a step open that began before the passphrase changed", async () => {
    const { vault, guard, main } = await enrolled();
    await guard.run(first(), undefined, async () => {
      await guard.change(first(), second());
      expect((await vault.signer("main")).address).toBe(main);
    });
  });
});

it("a step that is over leaves zeros where its key was", async () => {
  const { vault } = await enrolled();
  const opening = await vault.openForOwner(first());
  const key = opening.key();
  expect(key.some((byte) => byte !== 0)).toBe(true);
  opening.close();
  expect(key.every((byte) => byte === 0)).toBe(true);
});

it("a signer wrapped for reserved money hands the key out only while the step runs", async () => {
  const { vault, main } = await enrolled();
  const opening = await vault.openForOwner(first());
  const wrapped = reservationSigner(await opening.signer("main"), {} as Chain, () => 0n);
  expect(wrapped.address).toBe(main);
  expect(wrapped.keyPair.privateKey.type).toBe("private");
  opening.close();
  expect(() => wrapped.keyPair).toThrow(/that step is over/);
  await expect((async () => wrapped.signMessages([]))()).rejects.toThrow(/that step is over/);
});

describe("the secret", () => {
  it("is taken out of the request, overwritten after use, and in no file", async () => {
    const { guard } = await enrolled();
    const used: Buffer[] = [];
    const inspect = <M extends "enroll" | "check" | "change" | "run">(method: M) => {
      const original = guard[method].bind(guard) as (...args: unknown[]) => unknown;
      vi.spyOn(guard, method).mockImplementation(((...args: unknown[]) => {
        used.push(...args.filter((arg): arg is Buffer => Buffer.isBuffer(arg)));
        return original(...args);
      }) as never);
    };
    (["enroll", "check", "change", "run"] as const).forEach(inspect);
    const text = [first(), second()].map((secret) => secret.toString("base64"));
    const requests = {
      "owner.check": { secret: text[0] },
      "owner.change": { secret: text[0], next: text[1] },
      "owner.run": { secret: text[1], method: "overview", params: {} },
      "owner.enroll": { secret: text[1] },
    };
    let seen: unknown;
    const routes = ownerRoutes(guard, async (_method, params) => { seen = params; return 1; });
    for (const [name, params] of Object.entries(requests)) {
      await routes[name as keyof typeof requests](params as never, { role: "owner" }).catch(() => undefined);
      expect(JSON.stringify(params)).not.toMatch(/secret|next|=/);
    }
    expect(seen).toEqual({});
    expect(used).toHaveLength(5);
    for (const secret of used) expect(secret.equals(Buffer.alloc(32))).toBe(true);
    for (const name of readdirSync(folder)) {
      const body = readFileSync(path.join(folder, name));
      for (const secret of [first(), second()])
        for (const form of [secret, Buffer.from(secret.toString("base64")), Buffer.from(secret.toString("hex"))])
          expect([name, body.includes(form)]).toEqual([name, false]);
    }
  });

  it("stands in no error", () => {
    const secret = randomBytes(31).toString("base64");
    let message = "";
    try { takeSecret({ secret }, "secret"); } catch (error) { message = String(error); }
    expect(message).toMatch(/32 bytes in base64/);
    expect(message).not.toContain(secret);
  });
});
