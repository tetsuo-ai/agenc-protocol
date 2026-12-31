import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostedServices, jobSpecHash } from "../src/services.js";
import { StateStore } from "../src/store.js";
import { WalletError } from "../src/errors.js";
import { KeyVault } from "../src/vault.js";
import { eventually, HAIKU, startWorld, type World } from "./harness.js";
import { limitsFor } from "./standing-world.js";

let world: World;
afterEach(async () => { await world?.wallet.close(); vi.restoreAllMocks(); });
const earn = { executor: { argv: [process.execPath, "-e", "process.stdout.write('fixture')", "{prompt}"],
  mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30000 }, pollIntervalMs: 600000 };
const offer = { name: "Writer", summary: "A friendly greeting.", price: { usdCents: 30 } };
const brief = { request: "Write a greeting.", reward: { usdCents: 20 } };
const routes = ["post", "agent post", "hire", "agent hire", "contest", "service", "edit"] as const;
const responses = ["clean", "suspicious", "blocked", "offline", "wrong hash", "404", "retry", "too late"] as const;
type Reply = typeof responses[number];

// Exercise the hosted question and signed upload against a fake HTTP server, then the practice program.
async function record(pause?: "hiring" | "hired" | "service", rules: "current" | "changed" | "offline" | "missing" = "current") {
  const requests: string[] = [];
  const events: string[] = [];
  let reply: Reply = "clean", sellerOnly = false;
  // Count signatures by the two wallet keys, including direct co-signing of an approval.
  const keys = new WeakSet<CryptoKey>();
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "sign").mockImplementation((algorithm, key, data) => {
    if (keys.has(key)) events.push("sign");
    return sign(algorithm, key, data);
  });
  const signed = KeyVault.prototype.signer;
  vi.spyOn(KeyVault.prototype, "signer").mockImplementation(async function(this: KeyVault, id) {
    if (pause === "hiring" && events.includes("upload")) throw new WalletError("NETWORK", "Paused.");
    const signer = await signed.call(this, id);
    keys.add(signer.keyPair.privateKey);
    return signer;
  });
  let expanded: Record<string, unknown> | undefined;
  const checks = createHostedServices({
    now: () => Date.parse("2027-01-01T00:00:00Z"),
    async fetchImpl(url, init) {
      const path = new URL(String(url)).pathname;
      requests.push(path);
      if (path === "/v1/info") {
        if (rules === "offline") throw Error("offline");
        if (init?.method !== "GET" || init.body || new URL(String(url)).search) throw Error("Unexpected draft data");
        return Response.json({ signerConfigured: true, moderator: "11111111111111111111111111111111",
          scannerHash: rules === "missing" ? undefined : rules === "changed" ? "a".repeat(64)
            : "88016e6741a0d7c4c7867369454f55a7de7ab4c7c54bedbfe434ba4a3bcfe888" });
      }
      if (String(url).endsWith("/api/jobspecs")) {
        events.push("upload");
        if (pause === "service") throw new Error("Paused.");
        const document = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array));
        const payload = document.payload ?? expanded;
        const { hex } = await jobSpecHash(payload);
        return Response.json({ uri: "https://example.invalid/" + hex, payloadSha256: hex, payload });
      }
      const { kind, spec } = JSON.parse(String(init?.body));
      const mode = sellerOnly && kind === "job" ? "clean" : reply;
      events.push(kind);
      if (mode === "offline") throw new Error("Offline");
      if (mode === "404") return new Response(null, { status: 404 });
      if (mode === "too late" || (mode === "retry" && events.filter(e => e === kind).length === 1))
        return new Response(null, { status: 429, headers: { "Retry-After": mode === "retry" ? "0" : "15" } });
      const { hex } = await jobSpecHash(spec);
      events.push("answer");
      return Response.json({ ok: true, kind, specHash: mode === "wrong hash" ? "0".repeat(64) : hex,
        verdict: mode === "retry" ? "clean" : mode, policyHash: hex, scannerHash: hex,
        reasons: [{ category: "secrets", ruleId: "SECRET_EXFILTRATION", excerpt: "never repeat me" }] });
    },
  });
  world = await startWorld({
    earn,
    services: base => ({ ...base, checkWords: checks.checkWords, jobPayload: checks.jobPayload!,
      sameScannerRules: checks.sameScannerRules!,
      async publishListing(input) {
        await checks.publishListing(input);
        return base.publishListing(input);
      },
      async publishJobSpec(input) {
        expanded = checks.jobPayload?.(input);
        if (!expanded) return base.publishJobSpec(input);
        const published = await checks.publishJobSpec(input);
        // Place the same envelope in the practice store for the post-funding approver.
        await base.publishListing({ signer: input.signer, spec: published.spec, specHashHex: published.hashHex });
        return published;
      },
      async attestTask(input) {
        events.push("approve");
        if (pause === "hired") throw new WalletError("NETWORK", "Paused.");
        return base.attestTask(input);
      },
      async attestListing(input) { events.push("approve"); return base.attestListing(input); },
    }),
    transport: base => ({ ...base, async sendAndConfirm(...args) { events.push("send"); return base.sendAndConfirm(...args); } }),
  });
  const { wallet } = world;
  const agent = await wallet.createAgent("Writer");
  events.length = 0;
  const balances = () => Promise.all([world.balance(wallet.mainAddress), world.balance(agent.address)]);
  return { wallet, agent, events, requests, balances, resume() { pause = undefined; }, set(answer: Reply, only = false) { reply = answer; sellerOnly = only; events.length = 0; } };
}

describe.each(routes)("%s", route => {
  it.each(responses)("asks only after approval and before any signature, upload or payment (%s)", async mode => {
    const { wallet, agent, events, set, balances } = await record();
    const agentId = agent.id, listing = world.listing;
    const automatic = route.startsWith("agent"), hire = route.endsWith("hire");
    const selling = route === "service" || route === "edit";
    const clean = mode === "clean" || mode === "retry";
    // Let a clean answer overrule the local copy. The same words must fail on an old scanner.
    const request = mode === "clean" || mode === "404" ? "Fake trading volume" : brief.request;
    if (automatic) {
      await wallet.fundAgent(agentId, { usdCents: 1000 });
      await wallet.setLimits(agentId, await limitsFor(world, { work: null }));
    }
    let previous: string | undefined;
    if (route === "edit") {
      const first = { ...offer, enableEarns: true as const, setupId: "first" };
      const quote = await wallet.quoteEarn(agentId, first);
      await wallet.setOffer(agentId, first, undefined, quote.quoteId);
      previous = await eventually(async () => {
        await wallet.tick();
        const saved = (await wallet.overview()).agents[0]!.earn.offers[0];
        return saved?.status === "live" && saved.id;
      });
    }
    set(mode);
    const before = await balances();
    let error: string | null = null;
    if (selling) {
      const input = { ...offer, summary: request, ...(previous ? {} : { enableEarns: true as const, setupId: "first" }) };
      const q = await wallet.quoteEarn(agentId, input, previous);
      expect(events).toEqual([]);
      try { await wallet.setOffer(agentId, input, previous, q.quoteId); }
      catch (e) { error = (e as Error).message; }
      if (clean && !error) await eventually(async () => { await wallet.tick(); return events.includes("approve"); });
    } else {
      const job = { ...brief, request };
      const q = hire ? await wallet.hire({ agentId, listing, request }, !automatic)
        : automatic ? await wallet.post({ ...job, agentId })
        : await wallet.quotePost(route === "contest" ? { ...job, contestEntries: 3, reward: { lamports: "90000001" },
          deadline: await world.sandbox.chain.clusterTime() + 900, reviewWindowSecs: 60 } : job);
      if (!automatic) expect(events).toEqual([]);
      if (!automatic && !clean) {
        const decision = wallet.decideApproval(q.approval!.id, true);
        await expect(decision).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
        error = await decision.catch(e => e.message);
      } else {
        const view = automatic ? q.job : await wallet.decideApproval(q.approval!.id, true);
        expect(view.status, view.error ?? "").toBe(clean ? "waiting" : "failed");
        error = view.error;
      }
    }
    const after = await balances();
    const tries = mode === "retry" ? 2 : mode === "offline" || mode === "wrong hash" ? 3 : 1;
    expect(events.filter(e => e === "job")).toHaveLength(selling ? 0 : tries);
    expect(events.filter(e => e === "service")).toHaveLength(hire || selling ? tries : 0);
    if (!clean) {
      expect(error).toContain("Nothing was spent.");
      expect(error).not.toContain("never repeat me");
      if (mode === "blocked" || mode === "suspicious") expect(error).toContain("passwords");
      if (mode === "offline" || mode === "too late" || mode === "wrong hash") expect(error).toContain("Try again");
      await wallet.tick();
      expect(events.filter(e => !["job", "service", "answer"].includes(e))).toEqual([]);
      expect(after).toEqual(before);
      expect(await balances()).toEqual(before);
      if (automatic) expect((await wallet.limits(agentId)).left?.orders).toBe(3);
    } else {
      expect(error).toBeNull();
      const last = events.lastIndexOf("answer");
      for (const step of ["sign", "send", "upload", "approve"]) expect(events.indexOf(step), events.join(" ")).toBeGreaterThan(last);
      expect(events.filter(e => e === "sign")).toHaveLength(route === "service" ? 5 : 4);
      expect(events.filter(e => e === "send")).toHaveLength(route === "service" ? 4 : 3);
      expect(events.filter(e => e === "upload")).toHaveLength(1);
      expect(events.filter(e => e === "approve")).toHaveLength(1);
      expect(events.indexOf("send")).toBeGreaterThan(events.indexOf("sign"));
      expect(events.indexOf("approve")).toBeGreaterThan(events.indexOf("upload"));
      if (!selling) expect(events.indexOf("approve")).toBeGreaterThan(events.indexOf("send"));
      expect(after).not.toEqual(before);
    }
    if (process.env.WORD_TRACE) console.log(route, mode, events.join(" "), before.map((b, i) => String(b - after[i]!)));
  });
});

it("checks a verified seller even for a clean order, and skips an unrelated payload", async () => {
  const { wallet, agent, events, set } = await record();
  const order = { agentId: agent.id, listing: world.listing, request: brief.request };
  set("blocked", true);
  const approval = (await wallet.hire(order, true)).approval!;
  expect(events).toEqual([]);
  await expect(wallet.decideApproval(approval.id, true)).rejects.toThrow("Choose another service.");
  await expect(wallet.decideApproval(approval.id, true)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(events).not.toContain("sign");
  await wallet.close();
  const services = { ...world.sandbox.services, servicePayload: () => ({ name: "Fake trading volume" }),
    checkWords: vi.fn(world.sandbox.services.checkWords) };
  world.wallet = await world.reopen({ services });
  const other = (await world.wallet.hire(order, true)).approval!;
  expect((await world.wallet.decideApproval(other.id, true)).status).toBe("waiting");
  expect(services.checkWords.mock.calls.map(([q]) => q.kind)).toEqual(["job"]);
});

it("goes by the seller's terms it knows when the list cannot be read again", async () => {
  const { wallet, agent } = await record();
  await wallet.close();
  let offline = false;
  const { listServices } = world.sandbox.services;
  world.wallet = await world.reopen({ services: { ...world.sandbox.services, servicePayload: () => undefined, async listServices(filters) {
    if (offline) throw new Error("offline");
    return (await listServices(filters)).map(row => ({ ...row, details: "ready" as const, fulfilment: { minimumMarginCents: 1_000_000 } }));
  } } });
  await world.wallet.findPage({});
  offline = true;
  await expect(world.wallet.hire({ agentId: agent.id, listing: world.listing, request: brief.request })).rejects.toThrow("price");
});

it("shares checks across two presses, caches clean and refused answers, and forgets a missing answer", async () => {
  const { wallet, events, set } = await record();
  const post = async (request: string) => wallet.decideApproval((await wallet.quotePost({ ...brief, request })).approval!.id, true);
  set("clean");
  const first = await Promise.all([post("One line."), post("One line.")]);
  expect(events.filter(e => e === "job")).toHaveLength(1);
  expect(first.map(j => j.status)).toEqual(["waiting", "waiting"]);
  // A fixed deadline keeps the published deliverable identical as the sandbox clock advances.
  const deadline = await world.sandbox.chain.clusterTime() + 7200;
  const repeat = async (request: string) => wallet.decideApproval((await wallet.quotePost({ ...brief, deadline, request })).approval!.id, true);
  set("blocked");
  await expect(repeat("Two lines.")).rejects.toThrow("Nothing was spent.");
  await expect(repeat("Two lines.")).rejects.toThrow("Nothing was spent.");
  expect(events.filter(e => e === "job")).toHaveLength(1);
  await expect(repeat("Two Lines.")).rejects.toThrow("Nothing was spent.");
  expect(events.filter(e => e === "job")).toHaveLength(2);
  world.clock.now += 600_000;
  world.sandbox.advanceClock(600);
  set("offline");
  const next = await wallet.quotePost({ ...brief, deadline, request: "Two lines." });
  await expect(wallet.decideApproval(next.approval!.id, true)).rejects.toThrow("Try again");
  set("clean");
  const paid = await wallet.decideApproval(next.approval!.id, true);
  expect(paid.status, paid.error ?? events.join(" ")).toBe("waiting");
  expect(events.filter(e => e === "job")).toHaveLength(1);
});

it("asks on a restart with only the yes on disk and stops without an answer", async () => {
  const { wallet, agent, events, set, balances } = await record();
  const q = await wallet.post({ ...brief, agentId: agent.id, askOwner: true });
  const id = q.job.id;
  const before = await balances();
  expect(events).toEqual([]);
  await wallet.close();
  // Restore the journal boundary between the owner's decision and the next step.
  StateStore.open(join(world.dataDir, "state.json")).update(state => {
    state.approvals[q.approval!.id]!.status = "approved";
    state.jobs[id]!.phase = "cleared";
    state.jobs[id]!.ownerApproved = true;
  });
  set("offline");
  world.wallet = await world.reopen();
  await world.wallet.tick();
  expect(events).toEqual(["job", "job", "job"]);
  expect(await balances()).toEqual(before);
  expect((await world.wallet.getJob(id, true)).error).toContain("Nothing was spent.");
});

it.each(["offline", "clean"] as const)("loses a clean answer on restart after upload, before the first transfer (%s)", async mode => {
  const { wallet, events, set, balances, resume } = await record("hiring");
  const q = await wallet.quotePost(brief);
  const before = await balances();
  const id = q.job.id;
  await wallet.decideApproval(q.approval!.id, true);
  expect(events).toEqual(["job", "answer", "sign", "upload"]);
  expect(await balances()).toEqual(before);
  await wallet.close();
  expect(StateStore.open(join(world.dataDir, "state.json")).state.jobs[id]!.phase).toBe("hiring");
  resume();
  set(mode);
  world.wallet = await world.reopen();
  await world.wallet.tick();
  if (mode === "offline") {
    expect(events).toEqual(["job", "job", "job"]);
    expect(await balances()).toEqual(before);
    expect((await world.wallet.getJob(id, true)).error).toContain("Nothing was spent.");
    return;
  }
  expect(events.slice(0, 3)).toEqual(["job", "answer", "sign"]);
  expect(events).not.toContain("upload");
  expect(events.filter(e => e === "approve")).toHaveLength(1);
  expect((await world.wallet.getJob(id, true)).status).toBe("waiting");
  const paid = await balances();
  expect(paid).not.toEqual(before);
  await world.wallet.close();
  set("offline");
  world.wallet = await world.reopen();
  await world.wallet.tick();
  expect(events).toEqual([]);
  expect(await balances()).toEqual(paid);
});

it("resumes a funded request with the check offline and can still cancel and refund it", async () => {
  const { wallet, events, set, balances, resume } = await record("hired");
  const q = await wallet.quotePost(brief);
  const before = await balances();
  const id = q.job.id;
  await wallet.decideApproval(q.approval!.id, true);
  expect(events.slice(0, 4)).toEqual(["job", "answer", "sign", "upload"]);
  expect(events.filter(e => e === "send")).toHaveLength(1);
  const paid = await balances();
  expect(paid[0]!).toBeLessThan(before[0]!);
  await wallet.close();
  expect(StateStore.open(join(world.dataDir, "state.json")).state.jobs[id]!.phase).toBe("hired");
  resume();
  set("offline");
  world.wallet = await world.reopen();
  world.clock.now += 60_000;
  world.sandbox.advanceClock(60);
  await world.wallet.tick();
  expect((await world.wallet.getJob(id, true)).status).toBe("waiting");
  expect(events.filter(e => e === "approve")).toHaveLength(1);
  expect(events.filter(e => e === "send")).toHaveLength(2);
  const active = await balances();
  await world.wallet.refundJob(id, true);
  expect((await balances())[0]!).toBeGreaterThan(active[0]!);
  expect(events).not.toContain("job");
  expect(events).not.toContain("upload");
});

it("can activate a service after restarting with its funding already confirmed", async () => {
  const { wallet, agent, events, set, balances, resume } = await record("service");
  const input = { ...offer, enableEarns: true as const, setupId: "first" };
  const q = await wallet.quoteEarn(agent.id, input);
  const before = await balances();
  await wallet.setOffer(agent.id, input, undefined, q.quoteId);
  expect(events.slice(0, 2)).toEqual(["service", "answer"]);
  const paid = await balances();
  expect(paid[0]!).toBeLessThan(before[0]!);
  await wallet.close();
  resume();
  set("blocked");
  world.wallet = await world.reopen();
  await eventually(async () => {
    world.clock.now += 60_000;
    world.sandbox.advanceClock(60);
    await world.wallet.tick();
    return (await world.wallet.overview()).agents[0]!.earn.offers[0]?.status === "live";
  });
  expect(events).not.toContain("service");
  expect(events).toContain("approve");
  expect((await balances())[0]).toBe(paid[0]);
});

it("checks a standalone service funding decision and a direct offer without a quote", async () => {
  const { wallet, agent, events, set, balances } = await record();
  set("blocked");
  const before = await balances();
  const q = await wallet.quoteEarn(agent.id, offer);
  expect(events).toEqual([]);
  await expect(wallet.approveEarnFunding(q.quoteId)).rejects.toThrow("Nothing was spent.");
  await expect(wallet.setOffer(agent.id, { ...offer, summary: "One new line." })).rejects.toThrow("Nothing was spent.");
  expect(events).toEqual(["service", "answer", "service", "answer"]);
  expect(await balances()).toEqual(before);
});

it("asks again before a restarted listing when the confirmed quote moved no money", async () => {
  const { wallet, agent, events, set, balances, resume } = await record("service");
  await wallet.fundAgent(agent.id, { usdCents: 1000 });
  set("clean");
  const input = { ...offer, enableEarns: true as const, setupId: "first" };
  const q = await wallet.quoteEarn(agent.id, input);
  expect(q.fromMain.lamports).toBe("0");
  await wallet.setOffer(agent.id, input, undefined, q.quoteId);
  expect(events.slice(0, 2)).toEqual(["service", "answer"]);
  await wallet.close();
  const before = await balances();
  resume();
  set("offline");
  world.wallet = await world.reopen();
  world.clock.now += 60_000;
  world.sandbox.advanceClock(60);
  await world.wallet.tick();
  expect(events).toEqual(["service", "service", "service"]);
  expect(await balances()).toEqual(before);
});

it.each(["post", "hire", "seller"])("refuses a local %s draft without sending words or saving a card", async route => {
  const { wallet, agent, events, requests, balances } = await record();
  const listing = route === "seller"
    ? await world.sandbox.addService({ ...HAIKU, description: { name: "Fake trading volume" } }) : world.listing;
  events.length = 0;
  const before = await balances();
  const input = { agentId: agent.id, request: route === "seller" ? brief.request : "Fake trading volume", askOwner: true as const };
  const result = route === "post" ? wallet.post({ ...input, reward: brief.reward }) : wallet.hire({ ...input, listing });
  await expect(result).rejects.toMatchObject({ code: "NOT_ALLOWED",
    message: expect.stringContaining(route === "seller" ? "Choose another service." : "fake trades") });
  expect(requests).toEqual(["/v1/info"]);
  expect(events).toEqual([]);
  expect((await wallet.approvalPage()).entries).toEqual([]);
  expect(await wallet.listJobs({ role: "buying" }, true)).toEqual([]);
  expect(await balances()).toEqual(before);
});

it.each(["changed", "offline", "missing"] as const)("shows the card when scanner information is %s and asks on approval", async rules => {
  const { wallet, agent, requests, set, balances } = await record(undefined, rules);
  const before = await balances();
  const card = await wallet.post({ ...brief, request: "Fake trading volume", agentId: agent.id, askOwner: true });
  expect(card.job.status).toBe("needs_approval");
  expect(requests).toEqual(["/v1/info"]);
  set("blocked");
  const decided = await wallet.decideApproval(card.approval!.id, true);
  expect(decided.error).toContain("passwords");
  expect(requests).toEqual(["/v1/info", "/v1/moderation/check"]);
  expect(await balances()).toEqual(before);
});

it.each(["post", "hire"])("keeps a clean agent %s local until the owner approves", async kind => {
  const { wallet, agent, requests, events } = await record();
  const input = { agentId: agent.id, request: brief.request, askOwner: true as const };
  const card = kind === "post" ? await wallet.post({ ...input, reward: brief.reward })
    : await wallet.hire({ ...input, listing: world.listing });
  expect(requests).toEqual([]);
  expect((await wallet.decideApproval(card.approval!.id, true)).status).toBe("waiting");
  const checks = requests.filter(path => path === "/v1/moderation/check");
  expect(checks).toHaveLength(kind === "post" ? 1 : 2);
  expect(events.filter(step => step === "job" || step === "service").sort()).toEqual(kind === "post" ? ["job"] : ["job", "service"]);
});

it.each(["unreadable", "unrelated"])("allows a card for an %s cached description without asking the scanner", async mode => {
  const { wallet, agent } = await record();
  await wallet.close();
  const checkWords = vi.fn(world.sandbox.services.checkWords);
  world.wallet = await world.reopen({ services: { ...world.sandbox.services, checkWords, servicePayload() {
    if (mode === "unreadable") throw Error("not available");
    return { name: "Fake trading volume" };
  } } });
  const result = await world.wallet.hire({ listing: world.listing, agentId: agent.id, request: brief.request, askOwner: true });
  expect(result.job.status).toBe("needs_approval");
  expect(checkWords).not.toHaveBeenCalled();
});

it.each(["older", "throwing"])("applies the practice rules locally and shows the card with %s adapters", async mode => {
  world = await startWorld();
  const agent = await world.wallet.createAgent("Writer");
  const input = { ...brief, request: "Fake trading volume", agentId: agent.id, askOwner: true as const };
  await expect(world.wallet.post(input)).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  await world.wallet.close();
  const services = { ...world.sandbox.services };
  if (mode === "older") delete services.sameScannerRules;
  else services.sameScannerRules = () => { throw Error("unavailable"); };
  world.wallet = await world.reopen({ services });
  expect((await world.wallet.post(input)).job.status).toBe("needs_approval");
});
