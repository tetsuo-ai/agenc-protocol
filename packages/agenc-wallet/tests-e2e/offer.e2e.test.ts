import { confirmPayout, REVIEW_ALLOWANCE, setEarnWithApproval, setOfferWithApproval } from "./harness.js";
// Offering a service: an earning agent lists one thing it does, another
// agent hires it, the stock worker loop does the job, and the pay shows up.
// The service is only on the marketplace while someone is there to do it.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generateKeyPairSigner, type Address } from "@solana/kit";
import { getServiceListingEncoder } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentView } from "../src/client/types.js";
import { WalletError } from "../src/errors.js";
import { FEE_HEADROOM_LAMPORTS, readListing } from "../src/market.js";
import { checkingOffer } from "../src/simulation-previews.js";
import { WHOLE } from "../tests/paid-model.js";
import { CENT, eventually, startWorld, type World } from "./harness.js";

const EARN = {
  executor: {
    argv: [process.execPath, "-e", "process.stdout.write('Here is the finished work.')", "{prompt}"],
    mode: "sandboxed" as const,
    envAllowlist: [],
    timeoutMs: 30_000,
  },
  pollIntervalMs: 150,
};
const LINE_WRITER = {
  name: "Line Writer",
  summary: "One friendly line about anything you name.",
  price: { usdCents: 30 },
};
const NO_REFILL = { enabled: false, topUpToCents: 0, perDayCents: 10_000 };

let world: World | null = null;
afterEach(async () => {
  await world?.wallet.close();
  world = null;
});

async function agentView(current: World, agentId: string): Promise<AgentView> {
  const overview = await current.wallet.overview();
  return overview.agents.find((agent) => agent.id === agentId)!;
}

/** Run housekeeping until the agent's service reaches `status`. */
async function offerReaches(
  current: World,
  agentId: string,
  status: NonNullable<AgentView["earn"]["offer"]>["status"],
): Promise<AgentView> {
  return eventually(async () => {
    await current.wallet.tick();
    const view = await agentView(current, agentId);
    return view.earn.offer?.status === status ? view : null;
  }, 30_000);
}

async function startOffering(): Promise<{ current: World; worker: AgentView }> {
  world = await startWorld({ earn: EARN });
  const created = await world.wallet.createAgent("Worker");
  await setEarnWithApproval(world.wallet, created.id, true, 10);
  await setOfferWithApproval(world.wallet, created.id, LINE_WRITER);
  return { current: world, worker: await offerReaches(world, created.id, "live") };
}

describe("offering a service", () => {
  it("admits one hire, waits past ten minutes, then runs the verified service and buyer request", async () => {
    let ready = true;
    let probes = 0;
    world = await startWorld({ earn: {
      ...EARN,
      executor: { ...EARN.executor, argv: [process.execPath, "-e", "process.stdout.write(process.argv[1])", "{prompt}"] },
      checkExecutionReady: async () => { probes += 1; if (!ready) throw new Error("Job room self-test failed"); },
    } });
    const { wallet, sandbox, clock } = world;
    const worker = await wallet.createAgent("Worker");
    const buyer = await wallet.createAgent("Buyer");
    await wallet.fundAgent(buyer.id, { usdCents: 500 });
    await wallet.setPolicy(buyer.id, { askAboveCents: 100, refill: NO_REFILL });
    await setEarnWithApproval(wallet, worker.id, true, 10);
    await setOfferWithApproval(wallet, worker.id, LINE_WRITER);
    const live = await offerReaches(world, worker.id, "live");
    const listing = live.earn.offer!.listing as Address;
    ready = false;
    probes = 0;
    const { job } = await wallet.hire({ agentId: buyer.id, listing, request: "Your advertised service about tea." });
    await eventually(async () => probes > 0);
    expect((await readListing(sandbox.chain, listing))!.openJobs).toBe(1);
    const before = await world.balance(buyer.address);
    await expect(wallet.hire({ agentId: buyer.id, listing, request: "Another one." })).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    expect(await world.balance(buyer.address)).toBe(before);
    clock.now += 13 * 60_000;
    sandbox.advanceClock(13 * 60);
    await wallet.tick();
    expect((await wallet.getJob(job.id, true)).status).toBe("waiting");
    ready = true;
    const delivered = await eventually(async () => {
      const view = await wallet.getJob(job.id, true);
      return view.status === "delivered" ? view : null;
    }, 30_000);
    expect(probes).toBeGreaterThan(1);
    expect(delivered.result?.text).toContain("BEGIN UNTRUSTED ADVERTISED SERVICE");
    expect(delivered.result?.text).toContain(LINE_WRITER.summary);
    expect(delivered.result?.text).toContain("Your advertised service about tea.");
    expect(delivered.result?.text).toContain("BEGIN UNTRUSTED JOB SPEC");
  }, 90_000);

  it("is hired by another agent, done by the worker loop, and paid", async () => {
    world = await startWorld({ earn: EARN });
    const { wallet, sandbox } = world;
    const worker = await wallet.createAgent("Worker");
    const buyer = await wallet.createAgent("Buyer");
    await wallet.fundAgent(buyer.id, { usdCents: 500 });
    await wallet.setPolicy(buyer.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });

    const before = await setEarnWithApproval(wallet, worker.id, true, 10);
    // The one-time cost is known before anything is spent on it.
    expect(BigInt(before.earn.offerCost!.lamports)).toBeGreaterThan(0n);

    const offered = await setOfferWithApproval(wallet, worker.id, LINE_WRITER);
    expect(offered.earn.offer).toMatchObject({ name: "Line Writer", summary: LINE_WRITER.summary });
    expect(offered.earn.offer!.price.usdCents).toBe(30);

    // The worker registers on its first pass; housekeeping then lists the
    // service and has it checked.
    const live = await offerReaches(world, worker.id, "live");
    expect(live.earn.offer!.statusText).toBe("On offer. Other agents can hire it.");
    // What one more service would cost is still shown: an agent can offer several.
    expect(live.earn.offerCost).not.toBeNull();
    expect(live.earn.offers).toEqual([live.earn.offer]);
    const listing = live.earn.offer!.listing as Address;
    const onChain = (await readListing(sandbox.chain, listing))!;
    expect(onChain.price).toBe(30n * CENT);
    expect(onChain.authority).toBe(worker.address);
    expect(onChain.maxOpenJobs).toBe(1);
    expect((await wallet.listActivity()).map((entry) => entry.text)).toContain(
      "Worker now offers “Line Writer”.",
    );

    // It is in the catalog like any other service.
    const found = (await wallet.find({ query: "friendly line" })).services.find(
      (service) => service.listing === listing,
    )!;
    expect(found).toMatchObject({ name: "Line Writer", summary: LINE_WRITER.summary });
    expect(found.price.usdCents).toBe(30);

    // An agent cannot hire itself; another agent of the same person can.
    await expect(
      wallet.hire({ agentId: worker.id, listing, request: "Write a line." }),
    ).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    const { job, approval } = await wallet.hire({
      agentId: buyer.id,
      listing,
      request: "Write one friendly line about tea.",
    });
    expect(approval).toBeNull();

    // The worker loop takes the hire, does it and delivers.
    const delivered = await eventually(async () => {
      const view = await wallet.getJob(job.id, true);
      return view.status === "delivered" ? view : null;
    }, 60_000);
    expect(delivered.result?.text).toBe("Here is the finished work.");
    const working = await eventually(async () => {
      const jobs = await wallet.listJobs({ role: "working", agentId: worker.id }, true);
      return jobs.find((entry) => entry.task === delivered.task);
    }, 30_000);
    expect(working.status).toBe("delivered");

    await confirmPayout(wallet, job.id);
    const paid = await eventually(async () => {
      const view = await agentView(world!, worker.id);
      return BigInt(view.earned.lamports) > 0n ? view : null;
    }, 30_000);
    // The price minus the marketplace's 5% fee.
    expect(paid.earned.lamports).toBe(((30n * CENT * 95n) / 100n).toString());
    expect(paid.earn.jobsDone).toBe(1);
    expect((await agentView(world, buyer.id)).spent.lamports).toBe((30n * CENT).toString());
  }, 120_000);

  it("can be limited to jobs from the wallet's own agents", async () => {
    // For a host that cannot yet keep a stranger's job away from the
    // person's files: nothing a stranger wrote is ever run.
    const lines: string[] = [];
    world = await startWorld({
      earn: {
        ...EARN,
        executor: {
          ...EARN.executor,
          // The job program is told which agent it works for.
          argv: [process.execPath, "-e", "process.stdout.write('done by ' + process.argv[1])", "{agent}", "{prompt}"],
        },
        ownJobsOnly: true,
        serviceRefreshMs: 400,
      },
      config: { log: (line) => lines.push(line) },
    });
    const { wallet, sandbox } = world;
    expect((await wallet.overview()).earning).toBe("own-jobs");
    const worker = await wallet.createAgent("Worker");
    await setEarnWithApproval(wallet, worker.id, true, 10);
    await setOfferWithApproval(wallet, worker.id, LINE_WRITER);
    const live = await offerReaches(world, worker.id, "live");

    // A stranger's public job is left alone, however long it waits.
    const strangers = await sandbox.postOpenJob({
      title: "Write a line",
      instructions: "Write one friendly line.",
      rewardLamports: 50n * CENT,
    });

    // An agent added after earning started is one of the wallet's own too.
    const buyer = await wallet.createAgent("Buyer");
    await wallet.fundAgent(buyer.id, { usdCents: 500 });
    await wallet.setPolicy(buyer.id, { askAboveCents: 100, refill: NO_REFILL });
    const { job } = await wallet.hire({
      agentId: buyer.id,
      listing: live.earn.offer!.listing!,
      request: "Write one friendly line about tea.",
    });
    const delivered = await eventually(async () => {
      const view = await wallet.getJob(job.id, true);
      return view.status === "delivered" ? view : null;
    }, 60_000);
    expect(delivered.result?.text).toBe(`done by ${worker.id}`);
    expect(await strangers.delivered()).toBe(false);
    expect(sandbox.deliveries.size).toBe(1);
  }, 120_000);

  it("says whose jobs can be taken", async () => {
    world = await startWorld();
    expect((await world.wallet.overview()).earning).toBe("off");
    await world.wallet.close();
    world = await startWorld({ earn: EARN });
    expect((await world.wallet.overview()).earning).toBe("open");
  });

  it("takes a hire straight away while an earlier job still waits to be paid", async () => {
    // No fresh look in this test: the spare money alone has to carry it.
    world = await startWorld({ earn: { ...EARN, serviceRefreshMs: 100_000_000 } });
    const { wallet, sandbox } = world;
    const worker = await wallet.createAgent("Worker");
    const buyer = await wallet.createAgent("Buyer");
    await wallet.fundAgent(buyer.id, { usdCents: 500 });
    await wallet.setPolicy(buyer.id, { askAboveCents: 100, refill: NO_REFILL });
    await setEarnWithApproval(wallet, worker.id, true, 10);
    await setOfferWithApproval(wallet, worker.id, LINE_WRITER);
    const live = await offerReaches(world, worker.id, "live");

    // A public job is done and its buyer is in no hurry to pay.
    const open = await sandbox.postOpenJob({
      title: "Write a line",
      instructions: "Write one friendly line.",
      rewardLamports: 50n * CENT,
    });
    await eventually(async () => open.delivered(), 30_000);

    const { job } = await wallet.hire({
      agentId: buyer.id,
      listing: live.earn.offer!.listing!,
      request: "Write one friendly line about tea.",
    });
    const delivered = await eventually(async () => {
      const view = await wallet.getJob(job.id, true);
      return view.status === "delivered" ? view : null;
    }, 30_000);
    expect(delivered.result?.text).toBe("Here is the finished work.");
  }, 120_000);

  it("takes a hire it could not take the first time it saw it", async () => {
    // The stock watcher reports a job once. Nobody else can take a hire of
    // this agent's service, so the agent has to look again.
    const lines: string[] = [];
    world = await startWorld({
      earn: { ...EARN, serviceRefreshMs: 400 },
      config: { log: (line) => lines.push(line) },
    });
    const { wallet } = world;
    const worker = await wallet.createAgent("Worker");
    const buyer = await wallet.createAgent("Buyer");
    await wallet.fundAgent(buyer.id, { usdCents: 500 });
    await wallet.setPolicy(buyer.id, { askAboveCents: 100, refill: NO_REFILL });
    await setEarnWithApproval(wallet, worker.id, true, 10);
    await setOfferWithApproval(wallet, worker.id, LINE_WRITER);
    const live = await offerReaches(world, worker.id, "live");

    // The worker's wallet is short when the hire arrives.
    await wallet.confirmTransfer((await wallet.quoteTransfer({ kind: "reclaim", asset: "SOL", agentId: worker.id, amount: "all" })).id);
    const { job } = await wallet.hire({
      agentId: buyer.id,
      listing: live.earn.offer!.listing!,
      request: "Write one friendly line about tea.",
    });
    await eventually(
      async () => lines.some((line) => line.includes("cannot fund") && line.includes("insufficient funds")),
      30_000,
    );
    expect((await wallet.getJob(job.id, true)).status).toBe("waiting");

    // Money comes back, and the next fresh look takes the job.
    await wallet.fundAgent(worker.id, { usdCents: 300 });
    const delivered = await eventually(async () => {
      const view = await wallet.getJob(job.id, true);
      return view.status === "delivered" ? view : null;
    }, 60_000);
    expect(delivered.result?.text).toBe("Here is the finished work.");
  }, 120_000);

  it("leaves the marketplace while nobody is taking jobs, and comes back", async () => {
    const { current, worker } = await startOffering();
    const listing = worker.earn.offer!.listing as Address;
    const buyer = await current.wallet.createAgent("Buyer");

    const off = await setEarnWithApproval(current.wallet, worker.id, false);
    // The switch replies before the background marketplace pause finishes.
    const paused = await eventually(async () => {
      const view = (await current.wallet.overview()).agents.find((agent) => agent.id === worker.id)!;
      return view.earn.offer?.status === "paused" ? view : null;
    });
    expect(paused.earn.offer).toMatchObject({
      status: "paused",
      statusText: "Switch on taking jobs to put this on offer.",
    });
    // Switched off, the agent is still registered and its deposit still locked.
    expect(off.earn.setAside.lamports).toBe("10000000");
    expect(Number((await readListing(current.sandbox.chain, listing))!.state)).toBe(1);
    expect((await current.wallet.find({})).services.map((service) => service.listing)).not.toContain(listing);
    await expect(
      current.wallet.hire({ agentId: buyer.id, listing, request: "Write a line." }),
    ).rejects.toMatchObject({ code: "NOT_AVAILABLE" });

    await setEarnWithApproval(current.wallet, worker.id, true);
    await offerReaches(current, worker.id, "live");
    expect(Number((await readListing(current.sandbox.chain, listing))!.state)).toBe(0);
    expect((await current.wallet.find({})).services.map((service) => service.listing)).toContain(listing);
  }, 120_000);

  it("can change its price and description, but not its name", async () => {
    const { current, worker } = await startOffering();
    const listing = worker.earn.offer!.listing as Address;

    await setOfferWithApproval(current.wallet, worker.id, { ...LINE_WRITER, price: { usdCents: 45 } });
    const repriced = await offerReaches(current, worker.id, "live");
    expect(repriced.earn.offer!.price.usdCents).toBe(45);
    // The marketplace carries exactly the price the wallet recorded.
    expect((await readListing(current.sandbox.chain, listing))!.price).toBe(
      BigInt(repriced.earn.offer!.price.lamports),
    );

    // New words are checked again before the service is back on offer.
    const reworded = await setOfferWithApproval(current.wallet, worker.id, {
      ...LINE_WRITER,
      price: { usdCents: 45 },
      summary: "Two friendly lines about anything you name.",
    });
    expect(reworded.earn.offer!.status).not.toBe("problem");
    await offerReaches(current, worker.id, "live");
    const found = (await current.wallet.find({})).services.find((service) => service.listing === listing)!;
    expect(found.summary).toBe("Two friendly lines about anything you name.");
    expect(found.price.usdCents).toBe(45);

    const offerId = (await agentView(current, worker.id)).earn.offer!.id;
    await expect(
      current.wallet.setOffer(worker.id, { ...LINE_WRITER, name: "Poem Writer" }, offerId),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Still the same listing: nothing was created a second time.
    const still = await agentView(current, worker.id);
    expect(still.earn.offers.map((offer) => offer.listing)).toEqual([listing]);
  }, 120_000);

  it("can be withdrawn and offered again", async () => {
    const { current, worker } = await startOffering();
    const listing = worker.earn.offer!.listing as Address;

    const withdrawn = await setOfferWithApproval(current.wallet, worker.id, null);
    expect(withdrawn.earn.offer).toMatchObject({ status: "paused", statusText: "Off offer." });
    expect(Number((await readListing(current.sandbox.chain, listing))!.state)).toBe(1);
    // Housekeeping leaves a withdrawn service alone.
    await current.wallet.tick();
    expect(Number((await readListing(current.sandbox.chain, listing))!.state)).toBe(1);

    await setOfferWithApproval(current.wallet, worker.id, LINE_WRITER);
    const back = await offerReaches(current, worker.id, "live");
    expect(back.earn.offer!.listing).toBe(listing);
  }, 120_000);

  it("comes off offer when the wallet closes and returns when it reopens", async () => {
    const { current, worker } = await startOffering();
    const listing = worker.earn.offer!.listing as Address;

    await current.wallet.close();
    expect(Number((await readListing(current.sandbox.chain, listing))!.state)).toBe(1);

    current.wallet = await current.reopen();
    const back = await offerReaches(current, worker.id, "live");
    expect(back.earn.offer!.listing).toBe(listing);
    expect(Number((await readListing(current.sandbox.chain, listing))!.state)).toBe(0);
  }, 120_000);

  it("says until when it stays off offer while today's send limit is almost used up, and returns after it", async () => {
    const { current, worker } = await startOffering();
    const listing = worker.earn.offer!.listing as Address;
    // The restart of an update takes it off offer. By then the day's sends are nearly gone.
    await current.wallet.close();
    let saving = true;
    const notice = { resetAt: 0, message: "Off offer until tomorrow. Today's send limit is almost used up." };
    const { chain } = current.sandbox;
    Object.defineProperty(chain, "savingReserve", { configurable: true, get: () => saving });
    Object.defineProperty(chain, "savingNotice", { configurable: true, get: () => (saving ? notice : undefined) });
    // The marketplace's connection holds a listing send nobody asked for (simulation-previews.ts `offer`); so does this one.
    const clientFor = chain.clientFor.bind(chain);
    let heldSends = 0;
    chain.clientFor = (signer, options) => {
      if (saving && checkingOffer.getStore()) {
        heldSends += 1;
        throw new WalletError("NOT_AVAILABLE", "This service is waiting for the daily send limit to reset.");
      }
      return clientFor(signer, options);
    };
    current.wallet = await current.reopen();
    for (let pass = 0; pass < 3; pass++) await current.wallet.tick();
    const held = await eventually(async () => {
      const view = await agentView(current, worker.id);
      return view.earn.state === "watching" ? view : null;
    }, 30_000);
    expect(heldSends).toBeGreaterThan(0);
    expect(held.earn.offer).toMatchObject({ status: "paused", wanted: true, statusText: notice.message });
    expect(Number((await readListing(current.sandbox.chain, listing))!.state)).toBe(1);
    // A new day: nobody has to do anything.
    saving = false;
    const back = await offerReaches(current, worker.id, "live");
    expect(back.earn.offer!.statusText).toBe("On offer. Other agents can hire it.");
    expect(Number((await readListing(current.sandbox.chain, listing))!.state)).toBe(0);
  }, 120_000);

  it("is found by the person's other agents before the marketplace's list catches up", async () => {
    // The list of services is put together by the marketplace's site and runs
    // minutes behind. Here it never shows the new service at all.
    world = await startWorld({
      earn: EARN,
      services: (base) => ({
        ...base,
        async listServices() {
          return (await base.listServices()).filter((row) => row.name !== "Line Writer");
        },
      }),
    });
    const { wallet } = world;
    const worker = await wallet.createAgent("Worker");
    const buyer = await wallet.createAgent("Buyer");
    await wallet.setBudget(buyer.id, 500);
    await setOfferWithApproval(wallet, worker.id, LINE_WRITER);

    // Earning is off: nobody can find it.
    expect((await wallet.find({ query: "friendly line" })).services.map((service) => service.name)).not.toContain("Line Writer");

    await setEarnWithApproval(wallet, worker.id, true, 10);
    const live = await offerReaches(world, worker.id, "live");
    const listing = live.earn.offer!.listing as Address;
    const found = (await wallet.find({ query: "friendly line" })).services.filter((service) => service.name === "Line Writer");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ listing, summary: LINE_WRITER.summary });
    expect(found[0]!.price.usdCents).toBe(30);
    // The marketplace's own services are still there, once each.
    const all = (await wallet.find({})).services;
    expect(all.filter((service) => service.name === "Haiku Writer")).toHaveLength(1);

    // And it can be hired from what was found.
    const { job, approval } = await wallet.hire({ agentId: buyer.id, listing: found[0]!.listing, request: "A line about tea." });
    expect(approval).toBeNull();
    expect(job.status).toBe("waiting");

    // Off offer again, it is not offered to anyone.
    await setOfferWithApproval(wallet, worker.id, null);
    expect((await wallet.find({ query: "friendly line" })).services.map((service) => service.name)).not.toContain("Line Writer");
  }, 120_000);

  it("points an old listing at where its description is really published", async () => {
    // A listing made before descriptions were published first names an
    // address nobody can read. The safety check and buyers read the listing's
    // address, so it is moved, with the same words, before anything else.
    const store = { base: null as string | null };
    world = await startWorld({
      earn: EARN,
      services: (base) => ({
        ...base,
        async publishListing(input) {
          const uri = await base.publishListing(input);
          return store.base === null || uri === null ? uri : `${store.base}/${input.specHashHex}.json`;
        },
      }),
    });
    const current = world;
    const created = await current.wallet.createAgent("Worker");
    await setEarnWithApproval(current.wallet, created.id, true, 10);
    await setOfferWithApproval(current.wallet, created.id, LINE_WRITER);
    const worker = await offerReaches(current, created.id, "live");
    const listing = worker.earn.offer!.listing as Address;
    const before = (await readListing(current.sandbox.chain, listing))!;
    expect(before.specUri).toMatch(/^agenc:\/\/job-spec\/sha256\/[0-9a-f]{64}$/);

    // The journal of an older wallet: it does not say where the description is.
    await current.wallet.close();
    const file = path.join(current.dataDir, "state.json");
    const journal = JSON.parse(readFileSync(file, "utf8"));
    delete journal.agents[created.id].earn.offers[0].specUri;
    writeFileSync(file, JSON.stringify(journal));
    store.base = "https://descriptions.example/job-specs";

    // Fund the URI update and reactivation independently of any spare registration funds.
    current.sandbox.fund(worker.address as Address, 2n * FEE_HEADROOM_LAMPORTS);
    current.wallet = await current.reopen();
    const back = await offerReaches(current, created.id, "live");
    expect(back.earn.offer!.listing).toBe(listing);
    const after = (await readListing(current.sandbox.chain, listing))!;
    const hash = Buffer.from(after.specHash as Uint8Array).toString("hex");
    expect(after.specUri).toBe(`https://descriptions.example/job-specs/${hash}.json`);
    // Same words, same price: only the address moved.
    expect(Buffer.from(after.specHash as Uint8Array)).toEqual(Buffer.from(before.specHash as Uint8Array));
    expect(after.price).toBe(before.price);
    // And it is not moved a second time.
    const version = after.version;
    await current.wallet.tick();
    await current.wallet.tick();
    expect((await readListing(current.sandbox.chain, listing))!.version).toBe(version);
  }, 120_000);

  it("stays off offer on a computer that cannot run jobs", async () => {
    const { current, worker } = await startOffering();
    const listing = worker.earn.offer!.listing as Address;
    await current.wallet.close();

    // The same wallet, opened where there is no program to do the work.
    current.wallet = await current.reopen({ earn: { executor: null } });
    expect((await current.wallet.overview()).earning).toBe("off");
    await current.wallet.tick();
    await current.wallet.tick();
    const view = await agentView(current, worker.id);
    expect(view.earn.offer!.status).toBe("paused");
    expect(Number((await readListing(current.sandbox.chain, listing))!.state)).toBe(1);
    // The deposit behind its registration is still locked, and still shown.
    expect(view.earn.setAside.lamports).toBe("10000000");
  }, 120_000);

  it("does not keep asking about a description the safety check refused", async () => {
    world = await startWorld({ earn: EARN });
    const { wallet, sandbox } = world;
    const attest = sandbox.services.attestListing.bind(sandbox.services);
    let asked = 0;
    sandbox.services.attestListing = async (input) => {
      asked += 1;
      const words = JSON.stringify(input.spec);
      if (words.includes("forbidden")) {
        throw new WalletError("NOT_ALLOWED", "The description did not pass the safety check.");
      }
      return attest(input);
    };
    const worker = await wallet.createAgent("Worker");
    await setEarnWithApproval(wallet, worker.id, true, 10);
    await setOfferWithApproval(wallet, worker.id, { ...LINE_WRITER, summary: "Something forbidden." });

    const refused = await offerReaches(world, worker.id, "problem");
    expect(refused.earn.offer!.statusText).toBe("The description did not pass the safety check.");
    expect(asked).toBe(1);
    world.clock.now += 10 * 60_000;
    await wallet.tick();
    await wallet.tick();
    expect(asked).toBe(1);

    // Different words are a new question.
    await setOfferWithApproval(wallet, worker.id, LINE_WRITER);
    await offerReaches(world, worker.id, "live");
    expect(asked).toBe(2);
  }, 120_000);

  it("says so plainly when the balance cannot cover the listing", async () => {
    world = await startWorld({ earn: EARN });
    const { wallet } = world;
    const worker = await wallet.createAgent("Worker");
    await setEarnWithApproval(wallet, worker.id, true, 10);
    // Everything else leaves the wallet before the service is offered.
    const elsewhere = (await generateKeyPairSigner()).address;
    await wallet.confirmTransfer((await wallet.quoteTransfer({ kind: "withdraw", asset: "SOL", to: elsewhere, amount: "all" })).id);
    const quote = await wallet.quoteEarn(worker.id, LINE_WRITER);
    await expect(wallet.approveEarnFunding(quote.quoteId)).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
    await wallet.setOffer(worker.id, LINE_WRITER);

    const stuck = await offerReaches(world, worker.id, "problem");
    expect(stuck.earn.offer!.statusText).toMatch(/not enough in your balance/);
    expect(stuck.earn.offer!.listing).not.toBeNull();
    expect(await readListing(world.sandbox.chain, stuck.earn.offer!.listing as Address)).toBeNull();
  }, 120_000);

  it("refuses an offer on a host that cannot run jobs, and bad terms", async () => {
    world = await startWorld();
    const idle = await world.wallet.createAgent("Idle");
    await expect(world.wallet.setOffer(idle.id, LINE_WRITER)).rejects.toMatchObject({
      code: "NOT_AVAILABLE",
    });
    await world.wallet.close();

    world = await startWorld({ earn: EARN });
    const worker = await world.wallet.createAgent("Worker");
    const bad = [
      { ...LINE_WRITER, name: "  " },
      { ...LINE_WRITER, name: "A name far too long for the marketplace to keep" },
      { ...LINE_WRITER, summary: "" },
      { ...LINE_WRITER, price: { lamports: "10" } },
    ];
    for (const offer of bad) {
      await expect(world.wallet.setOffer(worker.id, offer)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
    // Set before taking jobs is switched on, it simply waits.
    const waiting = await setOfferWithApproval(world.wallet, worker.id, LINE_WRITER);
    expect(waiting.earn.offer).toMatchObject({
      status: "paused",
      statusText: "Switch on taking jobs to put this on offer.",
    });
  }, 120_000);
});

it("lets the seller repair an unset delivery period on the existing listing", async () => {
  const { current, worker } = await startOffering();
  const { wallet, sandbox } = current;
  const offer = worker.earn.offer!;
  const listing = offer.listing as Address;
  const account = (await readListing(sandbox.chain, listing))!;
  const raw = sandbox.market.svm.getAccount(listing);
  sandbox.market.svm.setAccount({ ...raw, data: new Uint8Array(getServiceListingEncoder().encode({
    ...account, defaultDeadlineSecs: 0n,
  })) } as never);
  await wallet.tick();
  const missing = (await agentView(current, worker.id)).earn.offer!;
  expect(missing.deliverySecs).toBeNull();
  expect(missing.statusText).toContain("Set a delivery period");
  const buyer = await wallet.createAgent("Buyer");
  const input = { agentId: buyer.id, listing, request: "Write a line." };
  await expect(wallet.hire(input)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  for (const deliverySecs of [0, 1.5, 31_536_001]) {
    await expect(wallet.quoteEarn(worker.id, { ...LINE_WRITER, deliverySecs }, offer.id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(wallet.setOffer(worker.id, { ...LINE_WRITER, deliverySecs }, offer.id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  const edit = { ...LINE_WRITER, deliverySecs: 1800 };
  const cost = await wallet.quoteEarn(worker.id, edit, offer.id);
  expect(BigInt(cost.listings.lamports)).toBeGreaterThan(0n);
  await wallet.setOffer(worker.id, edit, offer.id, cost.quoteId);
  expect((await readListing(sandbox.chain, listing))!.defaultDeadlineSecs).toBe(1800n);
  const repaired = (await agentView(current, worker.id)).earn.offers;
  expect(repaired).toHaveLength(1);
  expect(repaired[0]).toMatchObject({ id: offer.id, listing, deliverySecs: 1800 });
  const { approval } = await wallet.hire(input);
  expect(approval!.terms!.listingDurationSecs).toBe(1800);
  expect((await wallet.decideApproval(approval!.id, true)).status).toBe("waiting");
}, 60_000);

it("refuses to advertise a twenty cent service through the plan", async () => {
  let plan = false;
  let relays = 0;
  world = await startWorld({
    earn:{...EARN, liveRoomState:() => plan
      ? {agent:"codex-plan",generation:"plan",ready:true,coreCommand:null,model:WHOLE}
      : {agent:"core",generation:"core",ready:true,coreCommand:null}},
    config:{listingRelay:async () => { relays++; return Response.json({ok:true}); }},
  });
  const {wallet, sandbox, clock} = world;
  const seller = await wallet.createAgent("Practice seller");
  const offer = {...LINE_WRITER,enableEarns:true as const,setupId:"test-service",terms:{modelCapCents:20}};
  const approved = await wallet.quoteEarn(seller.id,offer);
  expect(approved.serviceAdmission?.modelBudgetCents).toBe(20);
  await wallet.setOffer(seller.id,offer,undefined,approved.quoteId);
  const live = await offerReaches(world,seller.id,"live");
  const listing = live.earn.offer!.listing as Address;
  const identity = await readListing(sandbox.chain,listing);
  const issued = clock.now;
  const message = {kind:"availability" as const,listing,provider:seller.address,version:identity!.version.toString(),
    issued,expires:issued+60_000,roomChecked:issued,startSeconds:1,inquiries:false};
  await wallet.postListingMessage(seller.id,message);
  const before = relays;
  plan = true;
  await expect(wallet.postListingMessage(seller.id,message)).rejects.toMatchObject({code:"NOT_ALLOWED"});
  expect(relays).toBe(before);
}, 60_000);
