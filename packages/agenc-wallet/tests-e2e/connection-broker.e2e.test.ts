import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { getServiceListingDecoder, getServiceListingEncoder } from "@tetsuo-ai/marketplace-sdk";
import { expect, it } from "vitest";
import { connectWallet } from "../src/client/socket-client.js";
import type { MethodResult } from "../src/client/protocol.js";
import { serveWallet } from "../src/server.js";
import { ConnectionGrants } from "../src/connection-grants.js";
import { PRACTICE_SERVICES } from "../src/sandbox.js";
import { startWorld } from "./harness.js";

function client(invitation: MethodResult<"connections.invite">) {
  const pair = generateKeyPairSync("ed25519");
  const key = pair.publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64");
  return async (method: string, params: Record<string, unknown>) => {
    const socket = connect(invitation.socket);
    const input = createInterface({ input: socket });
    const lines = input[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await lines.next()).value!);
    const send = (value: unknown) => socket.write(JSON.stringify(value) + "\n");
    try {
      const probe = randomBytes(32).toString("base64url");
      send({ probe });
      const hello = await next();
      expect(
        verify(
          null,
          Buffer.from(
            JSON.stringify(["agenc.market.broker.v1", probe, hello.challenge]),
          ),
          createPublicKey({
            key: Buffer.from(invitation.brokerKey, "base64"),
            format: "der",
            type: "spki",
          }),
          Buffer.from(hello.proof, "base64"),
        ),
      ).toBe(true);
      const message = Buffer.from(
        JSON.stringify([
          "agenc.market.pair.v1",
          invitation.id,
          hello.challenge,
          key,
        ]),
      );
      send({
        id: invitation.id,
        key,
        code: invitation.code,
        signature: sign(null, message, pair.privateKey).toString("base64"),
      });
      const auth = await next();
      if (!auth.ok) throw new Error(auth.error);
      send({ id: 1, method, params });
      const reply = await next();
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.result;
    } finally {
      input.close();
      socket.destroy();
    }
  };
}

it.each(["main", "agent"] as const)("hands a paired connection the files of a delivery it may read (%s balance pays)", async payer => {
  const world = await startWorld();
  const { wallet } = world;
  const options = {
    wallet,
    ownerToken: randomBytes(32).toString("hex"),
    socketPath: join(world.dataDir, "sock", "wallet.sock"),
    grantFile: join(world.dataDir, "connections.json"),
    agentExists: (id: string) => wallet.hasAgent(id),
  };
  const server = await serveWallet(options);
  const owner = await connectWallet({ socketPath: options.socketPath, token: options.ownerToken });
  try {
    const { id: agentId } = await owner.call("agents.create", { name: "Alpha" });
    if (payer === "agent") {
      await wallet.fundAgent(agentId, { usdCents: 1000 });
      await wallet.setPolicy(agentId, { askAboveCents: 500, refill: { enabled: false, topUpToCents: 0, perDayCents: 1000 } });
    }
    const invitation = await owner.call("connections.invite", { agentId, project: "First", label: "First terminal", access: "trade" });
    const paired = client(invitation);
    await paired("connections.info", {});
    const bytes = Buffer.from("figures"), sha256 = createHash("sha256").update(bytes).digest("hex");
    const inputs = await wallet.stageJobInputs([{ name: "internal.csv", bytes: bytes.length, sha256, base64: bytes.toString("base64") }], null, "Read inside the isolated room.");
    const read = async (more: object) => {
      const { job, approval } = await wallet.post({ agentId, request: "Prepare a report.", reward: { usdCents: 40 }, ...more });
      if (approval) await wallet.decideApproval(approval.id, true);
      expect(await wallet.getJob(job.id, true)).toMatchObject({ status: "waiting", approvalInMarket: payer === "main" });
      await owner.call("connections.handoff", { id: invitation.id, jobId: job.id, permissions: ["artifacts"] });
      return paired("handoff.file", { jobId: job.id, sha256 }).then(() => "read", (error: Error) => error.message);
    };
    // Nothing was delivered yet, so whoever may read it hears that there is no such file.
    const none = await read({});
    expect(none).not.toMatch(/Only the buyer/);
    const secret = await read({ privateCommitment: inputs.commitment });
    if (payer === "main") expect(secret).toBe("Only the buyer can collect the delivery.");
    else expect(secret).not.toMatch(/Only the buyer/);
  } finally {
    owner.close();
    await server.close();
    await wallet.close();
  }
}, 45_000);

it("keeps project budgets, operations, subscriptions and handoffs scoped across a broker restart", async () => {
  const world = await startWorld();
  const options = {
    wallet: world.wallet,
    ownerToken: randomBytes(32).toString("hex"),
    socketPath: join(world.dataDir, "sock", "wallet.sock"),
    grantFile: join(world.dataDir, "connections.json"),
    agentExists: (id: string) => world.wallet.hasAgent(id),
    background: true,
  };
  let server = await serveWallet(options);
  let owner = await connectWallet({
    socketPath: options.socketPath,
    token: options.ownerToken,
  });
  try {
    const a = await owner.call("agents.create", { name: "Alpha" });
    const b = await owner.call("agents.create", { name: "Beta" });
    await owner.call("agents.setBudget", { agentId: a.id, perDayCents: 200 });
    const first = await owner.call("connections.invite", {
      agentId: a.id,
      project: "First",
      label: "Alpha terminal",
      access: "trade",
    });
    const second = await owner.call("connections.invite", {
      agentId: b.id,
      project: "Second",
      label: "Beta reader",
      access: "read",
    });
    const trade = client(first),
      read = client(second);
    expect(await trade("connections.info", {})).toMatchObject({
      agentId: a.id,
      project: "First",
      background: true,
    });
    expect(await read("connections.info", {})).toMatchObject({
      agentId: b.id,
      access: "read",
    });
    await expect(client(first)("connections.info", {})).rejects.toThrow(
      /expired|unavailable|again/i,
    );
    await expect(read("agents.fund", { agentId: b.id })).rejects.toThrow();
    const args = { service: world.listing, request: "Write a haiku." };
    const purchase = { name: "market_hire", args, operationId: randomUUID() };
    expect((await read("connections.tool", purchase)).ok).toBe(false);
    const placed = await trade("connections.tool", purchase);
    expect(placed.ok).toBe(true);
    await expect(
      trade("connections.tool", {
        ...purchase,
        args: { ...args, request: "A different hire" },
      }),
    ).rejects.toThrow();

    const jobs = await owner.call("jobs.list", { agentId: a.id });
    expect(jobs.jobs).toHaveLength(1);
    const job = jobs.jobs[0]!;
    expect(
      (await owner.call("jobs.list", { agentId: b.id })).jobs,
    ).toHaveLength(0);
    await expect(read("handoff.status", { jobId: job.id })).rejects.toThrow();
    await owner.call("connections.handoff", {
      id: second.id,
      jobId: job.id,
      permissions: ["status"],
    });
    expect(await read("handoff.status", { jobId: job.id })).toMatchObject({
      payer: a.id,
      // Only this job's reminders, from F's inbox journal.
      actions: expect.any(Array),
    });
    await expect(
      read("handoff.file", { jobId: job.id, sha256: "0".repeat(64) }),
    ).rejects.toThrow();
    await expect(
      read("handoff.propose", {
        jobId: job.id,
        action: "reject",
        note: "Changes.",
      }),
    ).rejects.toThrow();
    await read("connections.subscribe", { jobId: job.id });
    owner.close();
    await server.close();
    server = await serveWallet(options);
    owner = await connectWallet({
      socketPath: options.socketPath,
      token: options.ownerToken,
    });
    expect((await read("connections.changes", { cursor: 0 })).jobs).toEqual([
      job.id,
    ]);
    expect(
      (await trade("connections.tool", { ...purchase, lookup: true })).ok,
    ).toBe(true);
    expect((await trade("connections.tool", purchase)).ok).toBe(true);
    expect(
      (await owner.call("jobs.list", { agentId: a.id })).jobs,
    ).toHaveLength(1);
    await owner.call("connections.handoff", {
      id: second.id,
      jobId: job.id,
      permissions: [],
    });
    expect((await read("connections.changes", {})).jobs).toEqual([]);
    await expect(read("handoff.status", { jobId: job.id })).rejects.toThrow();
    await owner.call("connections.revoke", { id: second.id });
    await expect(read("connections.info", {})).rejects.toThrow();
    const audit = (await owner.call("connections.list", {})).audit;
    expect(
      audit
        .filter((row) => row.installation === second.id)
        .map((row) => row.action),
    ).toEqual(["handoff", "handoff", "revoke"]);
    expect(audit.find((row) => row.action === "purchase")).toMatchObject({
      operationId: purchase.operationId,
      agentId: a.id,
    });
    expect(audit.find((row) => row.action === "handoff")).toMatchObject({
      payer: a.id,
      jobId: job.id,
      permissions: ["status"],
    });
    const expired = new ConnectionGrants(
      options.grantFile,
      "unused",
      () => Date.now() + 91 * 86400_000,
    );
    expect(() => expired.scope(first.id)).toThrow();
  } finally {
    owner.close();
    await server.close();
    await world.wallet.close();
  }
}, 45_000);

it("holds an order from a paired connection to what market_find showed that connection", async () => {
  const world = await startWorld({ ordersAsWritten: true });
  const options = {
    wallet: world.wallet,
    ownerToken: randomBytes(32).toString("hex"),
    socketPath: join(world.dataDir, "sock", "wallet.sock"),
    grantFile: join(world.dataDir, "connections.json"),
    agentExists: (id: string) => world.wallet.hasAgent(id),
  };
  const server = await serveWallet(options);
  const owner = await connectWallet({ socketPath: options.socketPath, token: options.ownerToken });
  try {
    const { id: agentId, address } = await owner.call("agents.create", { name: "Alpha" });
    await owner.call("agents.setBudget", { agentId, perDayCents: 500 });
    const pair = async (label: string) =>
      client(await owner.call("connections.invite", { agentId, project: label, label, access: "trade" }));
    const [looked, other] = [await pair("First terminal"), await pair("Second terminal")];
    const find = () => looked("connections.tool", { name: "market_find", args: { query: world.listing } });
    const hire = (connection: typeof looked) => connection("connections.tool", {
      name: "market_hire", args: { service: world.listing, request: "Write a haiku." }, operationId: randomUUID() });
    expect(await find()).toMatchObject({ ok: true, services: [{ price: "$0.20" }] });
    const { svm } = world.sandbox.market;
    const raw = svm.getAccount(world.listing);
    if (!raw.exists) throw new Error("No listing");
    const account = getServiceListingDecoder().decode(raw.data);
    const bytes = getServiceListingEncoder().encode({ ...account, price: account.price * 2n, version: account.version + 1n });
    svm.setAccount({ ...raw, data: Uint8Array.from(bytes), space: BigInt(bytes.length) });

    const before = await world.balance(address);
    expect(await hire(looked)).toMatchObject({ ok: false, message: expect.stringContaining("costs $0.40 now") });
    expect(await hire(other)).toMatchObject({ ok: true, job: { status: "needs_approval", price: "$0.40" } });
    expect(await world.balance(address)).toBe(before);
    await find();
    expect(await hire(looked)).toMatchObject({ ok: true, job: { status: "waiting", price: "$0.40" } });
  } finally {
    owner.close();
    await server.close();
    await world.wallet.close();
  }
}, 90_000);

it("hands a connection the files of the delivery it was given, and no other file of that job", async () => {
  const world = await startWorld(), { wallet, sandbox } = world;
  const options = { wallet, ownerToken: randomBytes(32).toString("hex"), socketPath: join(world.dataDir, "sock", "wallet.sock"),
    grantFile: join(world.dataDir, "connections.json"), agentExists: (id: string) => wallet.hasAgent(id) };
  const server = await serveWallet(options), owner = await connectWallet({ socketPath: options.socketPath, token: options.ownerToken });
  try {
    const listing = await sandbox.addService(PRACTICE_SERVICES.find(service => service.picture === true)!);
    const agent = await owner.call("agents.create", { name: "Alpha" });
    // The owner pays this one: the agent has no money of its own.
    const { job: { id: jobId }, approval } = await wallet.hire({ agentId: agent.id, listing, request: "A postcard for my desk." });
    await wallet.decideApproval(approval!.id, true);
    expect(await sandbox.workOnce()).toBe(1);
    const picture = (await wallet.getJob(jobId, true)).result!.files[0]!;
    // The owner's own reference for the seller is a file of the job too.
    const bytes = Buffer.from("name,room\nOlga,12\n"), sha256 = createHash("sha256").update(bytes).digest("hex");
    await wallet.confirmReview(jobId, { ...await wallet.draftReview(jobId, "change", "Please use this list."),
      files: [{ name: "guests.csv", base64: bytes.toString("base64") }] }, true);
    expect(Buffer.from((await wallet.jobFile(jobId, sha256)).base64, "base64")).toEqual(bytes);

    const invited = await owner.call("connections.invite", { agentId: agent.id, project: "First", label: "Reader", access: "read" });
    const read = client(invited);
    await read("connections.info", {});
    await owner.call("connections.handoff", { id: invited.id, jobId, permissions: ["status", "artifacts"] });
    const { result } = await read("handoff.delivery", { jobId }) as MethodResult<"handoff.delivery">;
    const shown = result.files[0]!;
    expect(shown.name).toBe(picture.name);
    expect((await read("handoff.file", { jobId, sha256: shown.sha256 }) as MethodResult<"handoff.file">).file.name).toBe(picture.name);
    await expect(read("handoff.file", { jobId, sha256 })).rejects.toThrow(/not part of this delivery/);
  } finally { owner.close(); await server.close(); await wallet.close(); }
}, 45_000);

it("a paired trading app cannot sign an update or publish a Messages name", async () => {
  const { wallet, dataDir: dir } = await startWorld();
  const options = { wallet, ownerToken: randomBytes(32).toString("hex"), socketPath: join(dir, "w"),
    grantFile: join(dir, "connections.json"), agentExists: (id: string) => wallet.hasAgent(id) };
  const server = await serveWallet(options);
  const owner = await connectWallet({ socketPath: options.socketPath, token: options.ownerToken });
  try {
    const { id: agentId } = await owner.call("agents.create", { name: "Oak" });
    const paired = client(await owner.call("connections.invite", { agentId, project: "Test", label: "Terminal", access: "trade" }));
    const contact = { name: "Oak", account: "a_" + "Z".repeat(22), code: "Z".repeat(42) + "A" };
    for (const fields of [{ endpoint: "https://example.test" }, { metadata_uri: `agenc-messages:1:Oak:${contact.account}:${contact.code}` }]) {
      await expect(paired("update_agent", fields)).rejects.toThrow("Market does not know that request");
      await expect(paired("connections.tool", { name: "update_agent", args: fields })).rejects.toThrow("Unknown Market tool");
    }
    await expect(paired("agents.setContact", { agentId, expected: null, contact })).rejects.toThrow("Use a scoped Market tool");
    await expect(paired("agents.contact", { agentId })).rejects.toThrow("Use a scoped Market tool");
    await expect(owner.call("agents.contact", { agentId })).resolves.toMatchObject({ agent: null, contact: null });
  } finally { owner.close(); await server.close(); await wallet.close(); }
});
