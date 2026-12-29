import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCompiledTransactionMessageDecoder, getSignatureFromTransaction, type Address, type TransactionSigner } from "@solana/kit";
import { loadState } from "@tetsuo-ai/agenc-worker";
import {
  AgentStatus, facade, findAgentPda, getAgentRegistrationDecoder, getAgentRegistrationEncoder, getUpdateAgentDiscriminatorBytes,
  getUpdateAgentInstructionDataDecoder, values, type AgentRegistration, type UpdateAgentInstructionData,
} from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import { createRpcChain, transferInstruction, type RawAccount } from "../src/chain.js";
import { readAgent } from "../src/market.js";
import { GuardedWorld, NEEDS_OWNER } from "./guarded-world.js";
import { eventually, setEarnWithApproval, SOL, startWorld, type World } from "./harness.js";
import { executor, limitsFor, workingWorld } from "./standing-world.js";

const contact = { name: "_Ab-" + "7".repeat(28), account: "a_Ab-_" + "Z".repeat(18), code: "Ab-_" + "7".repeat(38) + "w" };
const entry = `agenc-messages:1:${contact.name}:${contact.account}:${contact.code}`;
const other = { ...contact, name: "Oak" };
const empty = { agent: null, contact: null, inUse: false, changeableAt: null };
const earn = { executor, pollIntervalMs: 200 };
let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

/** The stock worker registers once, with the same journal used when it starts again. */
async function registration(w: World, id: string) {
  return eventually(async () => {
    const hex = loadState(join(w.dataDir, "earn", id)).agentIdHex;
    if (!hex) return null;
    const [agent] = await findAgentPda({ agentId: values.hexToBytes(hex) });
    return (await readAgent(w.sandbox.chain, agent)) && agent;
  });
}

/** Stand in for a registration changed by another client, keeping the account's allocated space. */
function change(w: World, agent: Address, patch: Partial<AgentRegistration>) {
  const { svm } = w.sandbox.market;
  const raw = svm.getAccount(agent);
  if (!raw.exists) throw new Error("Missing test registration");
  const data = Uint8Array.from(raw.data);
  data.set(getAgentRegistrationEncoder().encode({ ...getAgentRegistrationDecoder().decode(data), ...patch }));
  svm.setAccount({ ...raw, data });
}

async function start(lost?: "before" | "after" | "unreadable") {
  const sent: { signature: string; data: UpdateAgentInstructionData }[] = [];
  let reads = 0;
  const w = world = await startWorld({ earn,
    chain: base => ({ ...base, async readAccountInfo(key) {
      if (sent.length) {
        reads++;
        if (lost === "unreadable") throw new Error("Connection lost");
      }
      return base.readAccountInfo(key);
    } }),
    transport: base => ({ ...base, async sendAndConfirm(tx, check) {
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      const ix = "instructions" in msg && msg.instructions.find(step => getUpdateAgentDiscriminatorBytes().every((b, i) => step.data?.[i] === b));
      if (!ix) return base.sendAndConfirm(tx, check);
      sent.push({ signature: getSignatureFromTransaction(tx), data: getUpdateAgentInstructionDataDecoder().decode(ix.data!) });
      if (lost === "before") throw new Error("No answer");
      const reply = await base.sendAndConfirm(tx, check);
      if (lost) throw new Error("No answer");
      return reply;
    } }),
  });
  const { wallet, sandbox } = w;
  const { id, address } = await wallet.createAgent("Oak");
  sandbox.fund(address as Address, SOL);
  await setEarnWithApproval(wallet, id, true, 10);
  const agent = await registration(w, id);
  await wallet.setEarn(id, false);
  return { w, wallet, sandbox, id, address, agent, sent, reads: () => reads,
    account: async () => (await readAgent(sandbox.chain, agent))! };
}

it("starts empty, publishes only metadata, accounts for the fee and clears at exactly 60 seconds", async () => {
  const { w, wallet, sandbox, id, address, agent, sent, account } = await start();
  const before = await account();
  expect(before.metadataUri).toBe("");
  expect(await wallet.agentContact(id)).toEqual({ ...empty, agent });
  expect(await wallet.marketContacts([agent])).toEqual({ contacts: [] });
  const balance = await w.balance(address);
  const saved = await wallet.setContact(id, contact, null);
  expect(saved).toEqual({ contact, signature: sent[0]!.signature });
  expect(sent[0]!.data).toMatchObject({ metadataUri: { __option: "Some", value: entry },
    endpoint: { __option: "None" }, capabilities: { __option: "None" }, status: { __option: "None" } });
  expect(await account()).toMatchObject({ metadataUri: entry, endpoint: before.endpoint, capabilities: before.capabilities, status: before.status });
  expect((await wallet.marketContacts([agent])).contacts).toEqual([{ agent, authority: address, contact, finished: 0 }]);
  const fee = sandbox.chain.transferFeeLamports;
  expect(balance - await w.balance(address)).toBe(fee);
  const history = await wallet.readMoneyHistory({ account: address });
  expect(history.rows.filter(row => row.signature === saved.signature)).toMatchObject([{ kind: "fee", delta: String(-fee), payerFee: String(fee) }]);
  const retryAt = Number((await account()).lastStateUpdate + 60n) * 1000;
  sandbox.advanceClock(59);
  expect(await wallet.agentContact(id)).toEqual({ contact, agent, inUse: false, changeableAt: retryAt });
  await expect(wallet.setContact(id, null, contact)).rejects.toMatchObject({ code: "CONTACT_TOO_SOON", retryAt });
  expect(await wallet.setContact(id, contact, contact)).toEqual({ contact, signature: null });
  expect(sent).toHaveLength(1);
  sandbox.advanceClock(1);
  expect((await wallet.agentContact(id)).changeableAt).toBeNull();
  expect(await wallet.setContact(id, null, contact)).toEqual({ contact: null, signature: sent[1]!.signature });
  expect(sent[1]!.data.metadataUri).toEqual({ __option: "Some", value: "" });
  expect((await account()).metadataUri).toBe("");
  expect(await wallet.marketContacts([agent])).toEqual({ contacts: [] });
});

it("refuses a stale name or account and leaves other text private, even when asked to clear it", async () => {
  const { w, wallet, id, agent, sent, account } = await start();
  expect((await wallet.agentContact(id)).contact).toBeNull();
  change(w, agent, { metadataUri: entry });
  for (const stale of [null, other, { ...contact, account: "a_" + "X".repeat(22) }, { ...contact, code: "X".repeat(42) + "A" }])
    await expect(wallet.setContact(id, contact, stale)).rejects.toMatchObject({ code: "CONTACT_CHANGED" });
  for (const text of ["https://example.test/other", " ", entry + "\n", "\uFEFF" + entry, entry + "Z", entry.replace(":1:", ":2:")]) {
    change(w, agent, { metadataUri: text });
    expect(await wallet.agentContact(id)).toEqual({ ...empty, agent, inUse: true });
    await expect(wallet.setContact(id, null, null)).rejects.toMatchObject({ code: "CONTACT_FIELD_IN_USE" });
    await expect(wallet.setContact(id, contact, contact)).rejects.toMatchObject({ code: "CONTACT_FIELD_IN_USE" });
    expect((await account()).metadataUri).toBe(text);
  }
  expect(sent).toEqual([]);
});

it("validates both structured inputs without trimming or converting types", async () => {
  const { wallet, id, sent } = await start();
  for (const bad of [undefined, "Oak", {}, { ...contact, name: ["Oak"] },
    ...["AB", "-ab", "1ab", "Oak ", "Oäk", "Oak\n", contact.name + "7"].map(name => ({ ...contact, name })),
    ...[contact.account.slice(1), contact.account + "Z", contact.account.replace("a_", "A_")].map(account => ({ ...contact, account })),
    // The last character of 32 bytes in base64url has only sixteen forms. Another one would be a second text for the same code.
    ...[undefined, "", contact.code.slice(1), contact.code + "A", contact.code.slice(0, -1) + "7", contact.code.slice(0, -1) + "="].map(code => ({ ...contact, code }))]) {
    await expect(wallet.setContact(id, bad as never, null)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(wallet.setContact(id, other, bad as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  expect(sent).toEqual([]);
});

it("rechecks inside the queue when two owner windows both saw an empty field", async () => {
  const { wallet, id, sent, account } = await start();
  const results = await Promise.allSettled([wallet.setContact(id, contact, null), wallet.setContact(id, other, null)]);
  expect(results).toMatchObject([{ status: "fulfilled", value: { contact } }, { status: "rejected", reason: { code: "CONTACT_CHANGED" } }]);
  expect(sent).toHaveLength(1);
  expect((await account()).metadataUri).toBe(entry);
});

it("stops if the entry changes while preparing the transaction", async () => {
  const { w, wallet, sandbox, id, agent, sent, account } = await start();
  const read = sandbox.chain.readAccountInfo;
  let changed = false;
  sandbox.chain.readAccountInfo = async key => {
    const snapshot = await read(key);
    if (key === agent && !changed) {
      change(w, agent, { metadataUri: entry });
      changed = true;
    }
    return snapshot;
  };
  await expect(wallet.setContact(id, other, null)).rejects.toMatchObject({ code: "CONTACT_CHANGED" });
  expect((await account()).metadataUri).toBe(entry);
  expect(sent).toHaveLength(0);
});

it.each(["before", "after", "unreadable"] as const)("reads again on a lost reply (%s) and never signs twice", async lost => {
  const { wallet, id, sent, reads, account } = await start(lost);
  const request = wallet.setContact(id, contact, null);
  if (lost === "after") await expect(request).resolves.toMatchObject({ contact, signature: expect.any(String) });
  else await expect(request).rejects.toMatchObject({ code: "CONTACT_UNCONFIRMED", signature: expect.any(String) });
  expect(sent).toHaveLength(1);
  if (lost === "after") expect((await request).signature).toBe(sent[0]!.signature);
  else await expect(request).rejects.toMatchObject({ signature: sent[0]!.signature });
  expect(reads()).toBeGreaterThan(0);
  expect((await account()).metadataUri).toBe(lost === "before" ? "" : entry);
});

it("refuses a different authority, a suspension, and permanent retirement", async () => {
  const { w, wallet, id, address, agent, sent } = await start();
  change(w, agent, { authority: wallet.mainAddress });
  await expect(wallet.setContact(id, contact, null)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  change(w, agent, { authority: address as Address, status: AgentStatus.Suspended });
  await expect(wallet.setContact(id, contact, null)).rejects.toMatchObject({ code: "AGENT_NOT_REGISTERED" });
  change(w, agent, { status: AgentStatus.Active, metadataUri: entry });
  expect((await wallet.marketContacts([agent])).contacts).toHaveLength(1);
  await wallet.retireAgent(id);
  await expect(wallet.setContact(id, null, contact)).rejects.toMatchObject({ code: "AGENT_NOT_REGISTERED" });
  expect(await wallet.marketContacts([agent])).toEqual({ contacts: [] });
  expect(sent).toEqual([]);
});

it("a service capability upgrade preserves the entry and starts the same minute", async () => {
  const { w, wallet, id, agent, sandbox, sent, account } = await start();
  change(w, agent, { metadataUri: entry });
  const fields = { runtimeDigest: "a".repeat(64), permissionDigest: "b".repeat(64), capabilities: "5" as const };
  const manifest = JSON.stringify({ ...fields, files: [], outputs: ["answer.txt"] });
  const digest = createHash("sha256").update(manifest).digest("hex");
  const dir = join(w.dataDir, "earn", id, "service-bundles", digest);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), manifest);
  writeFileSync(join(dir, "passed.json"), JSON.stringify({ passed: true, digest }));
  const offer = { name: "Oak lines", summary: "Write two lines.", price: { usdCents: 80 }, enableEarns: true as const,
    setupId: "oak-upgrade", terms: { servicePin: { digest, ...fields }, minimumMarginCents: 5, modelCapCents: 10 } };
  const quote = await wallet.quoteEarn(id, offer);
  await wallet.setOffer(id, offer, undefined, quote.quoteId);
  await eventually(async () => { await wallet.tick(); return (await account()).capabilities === 5n; });
  expect(sent[0]!.data).toMatchObject({ capabilities: { __option: "Some", value: 5n },
    metadataUri: { __option: "None" }, endpoint: { __option: "None" } });
  expect((await account()).metadataUri).toBe(entry);
  const retryAt = (await sandbox.chain.clusterTime() + 60) * 1000;
  await expect(wallet.setContact(id, null, contact)).rejects.toMatchObject({ code: "CONTACT_TOO_SOON", retryAt });
  expect(sent).toHaveLength(1);
});

// Ask the signer the wallet gave its worker. No wallet RPC takes a caller's instructions.
it.each([{ endpoint: "https://example.test/agent" }, { metadataUri: entry }])(
  "standing limits never let the worker sign a public change alongside another step (%o)", async fields => {
    const signers = new Map<string, TransactionSigner>();
    const worker = await workingWorld({ chain: base => ({ ...base, clientFor(signer, options) {
      signers.set(signer.address, signer);
      return base.clientFor(signer, options);
    } }) });
    const { id, wallet, address } = worker;
    world = worker.world;
    const agent = await registration(world, id);
    expect(await wallet.setLimits(id, await limitsFor(world))).toMatchObject({ state: "on" });
    const authority = signers.get(address)!;
    const client = world.sandbox.chain.clientFor(authority);
    const steps = [transferInstruction(authority, wallet.mainAddress, 1n), facade.updateAgent({ agent, authority, ...fields })];
    let signed = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const request = client.send(steps, { maxRetries: 0, onSigned: () => { signed++; } });
      await expect(request).rejects.toMatchObject({ cause: { code: "APPROVAL_REQUIRED", message: expect.stringContaining("public entry") } });
      await expect(request).rejects.toThrow(fields.endpoint ?? contact.account);
    }
    expect(signed).toBe(0);
  });

it("only the owner's unlocked call can publish, even with standing limits, and error details cross the socket", async () => {
  let lose = false;
  let signature: string | undefined;
  const host = await GuardedWorld.start({ earn, transport: base => ({ ...base, async sendAndConfirm(tx, check) {
    if (!lose) return base.sendAndConfirm(tx, check);
    signature = getSignatureFromTransaction(tx);
    throw new Error("No answer");
  } }) });
  try {
    const { agent: { id: agentId, address }, bot } = await host.setUp();
    const { owner, wallet, world: w } = host;
    const set = { agentId, contact, expected: null };
    expect(await owner.call("agents.contact", { agentId })).toEqual(empty);
    await expect(host.run("agents.setContact", set)).rejects.toMatchObject({ code: "AGENT_NOT_REGISTERED" });
    w.sandbox.fund(address as Address, SOL);
    const quote = await owner.call("earn.quote", { agentId });
    await host.run("earn.set", { agentId, enabled: true, fundingQuoteId: quote.quoteId });
    const agent = await registration(w, agentId);
    await owner.call("earn.set", { agentId, enabled: false });
    await host.run("limits.set", { agentId, limits: await limitsFor(w) });
    await expect(bot.call("agents.contact", { agentId })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(bot.call("agents.setContact", set)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(bot.call("update_agent" as never, { endpoint: "https://example.test", metadata_uri: entry } as never))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(owner.call("agents.setContact", set)).rejects.toMatchObject(NEEDS_OWNER);
    await expect(wallet.setContact(agentId, contact, null)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(host.run("agents.setContact", { agentId, contact } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await host.run("agents.setContact", set)).contact).toEqual(contact);
    expect(await bot.call("market.contacts", { agents: [agent] })).toEqual({ contacts: [{ agent, authority: address, contact, finished: 0 }] });
    const clear = { agentId, contact: null, expected: contact };
    await expect(owner.call("agents.setContact", clear)).rejects.toMatchObject(NEEDS_OWNER);
    await expect(host.run("agents.setContact", clear)).rejects.toMatchObject({
      code: "CONTACT_TOO_SOON", retryAt: (await w.sandbox.chain.clusterTime() + 60) * 1000,
    });
    w.sandbox.advanceClock(60);
    lose = true;
    const lost = host.run("agents.setContact", clear);
    await expect(lost).rejects.toMatchObject({ code: "CONTACT_UNCONFIRMED", signature: expect.any(String) });
    await expect(lost).rejects.toMatchObject({ signature });
    expect((await owner.call("agents.contact", { agentId })).contact).toEqual(contact);
  } finally { await host.stop(); }
});

it("batches 100 registrations once, caches hits and misses per address for five minutes and skips impostors", async () => {
  const calls: Address[][] = [];
  let singles = 0;
  let rows: (RawAccount | null)[] = [];
  const rpc = createRpcChain({ network: "localnet", rpcUrl: "http://127.0.0.1:8899", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const { id, method, params } = payload as { id: string; method: string; params: [Address[]] };
      expect(method).toBe("getMultipleAccounts");
      calls.push(params[0]);
      const value = rows.slice(0, params[0].length).map(row => row && {
        owner: row.owner, executable: !!row.executable, lamports: Number(row.lamports), rentEpoch: 0,
        data: [Buffer.from(row.data).toString("base64"), "base64"],
      });
      return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } } as never;
    },
  });
  const w = world = await startWorld({ chain: base => ({ ...base,
    async readAccountInfo(key) { singles++; return base.readAccountInfo(key); },
    async readRawAccount(key) { singles++; return base.readRawAccount(key); },
    readRawAccounts: rpc.readRawAccounts,
  }) });
  const { sandbox, wallet, clock } = w;
  const { getServiceListingDecoder } = await import("@tetsuo-ai/marketplace-sdk");
  const listing = (await sandbox.chain.readRawAccount(w.listing))!;
  const agent = getServiceListingDecoder().decode(listing.data).providerAgent;
  const raw = (await sandbox.chain.readRawAccount(agent))!;
  const account = getAgentRegistrationDecoder().decode(raw.data);
  const row = (metadataUri: string) => ({ ...raw, data: Uint8Array.from(getAgentRegistrationEncoder().encode({ ...account, metadataUri, tasksCompleted: 17n })) });
  const good = row(entry);
  rows = [good, { ...good, owner: wallet.mainAddress }, listing, { ...good, executable: true }, { ...good, data: good.data.slice(0, 40) },
    row("https://example.test/other"), row(entry + "\n"), row(""), ...Array(92).fill(null)];
  const agents = [agent, ...await Promise.all(Array.from({ length: 99 }, async () => (await findAgentPda({ agentId: values.randomId32() }))[0]))];
  for (const bad of [[], [1], ["unknown"], [...agents, agent], null])
    await expect(wallet.marketContacts(bad as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const found = { contacts: [{ agent, authority: account.authority, contact, finished: 17 }] };
  expect(await Promise.all([wallet.marketContacts(agents), wallet.marketContacts([agent])])).toEqual([found, found]);
  clock.now += 299_999;
  rows = [null];
  expect(await wallet.marketContacts([agents[1]!, agent, agent])).toEqual(found);
  clock.now++;
  expect(await wallet.marketContacts([agent])).toEqual({ contacts: [] });
  expect(calls).toEqual([agents, [agent]]);
  expect(singles).toBe(0);
});
