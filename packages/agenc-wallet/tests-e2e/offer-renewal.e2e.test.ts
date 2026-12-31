import { createHash } from "node:crypto";
import { type Address, getAddressDecoder, lamports } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, facade, findListingModerationPda, findModerationAttestorPda,
  getListingModerationDecoder, getListingModerationEncoder, getListingModerationSize, getModerationAttestorEncoder,
  getServiceListingDecoder,
} from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { WalletError } from "../src/errors.js";
import { listingHandlers } from "../src/listing-handlers.js";
import { eventually, REVIEW_ALLOWANCE, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

const DAY = 86400;
const CUTOVER = Date.parse("2027-01-30T11:45:25Z") / 1000;
const earn = {
  executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"], mode: "sandboxed" as const,
    envAllowlist: [], timeoutMs: 30_000 },
  pollIntervalMs: 600_000,
};
const service = { name: "Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };
const second = getAddressDecoder().decode(new Uint8Array(32).fill(75));
let world: World;
/** The copy of the marketplace's rules inside this version of the wallet, as if it held every text. */
const rules = vi.hoisted(() => ({ hold: false }));
vi.mock("../src/contentReview.js", async original => {
  const review = await original<typeof import("../src/contentReview.js")>();
  const { WalletError: Refusal } = await import("../src/errors.js");
  return { ...review, reviewBeforeFunding(spec: Record<string, unknown>, listing = false) {
    if (rules.hold) throw new Refusal("NOT_ALLOWED", "This service does not meet the marketplace rules. Nothing was spent.");
    review.reviewBeforeFunding(spec, listing);
  } };
});
afterEach(async () => { rules.hold = false; await world?.wallet.close(); });

async function registerSecond() {
  const { svm } = world.sandbox.market;
  const [roster, bump] = await findModerationAttestorPda({ attestor: second });
  const data = getModerationAttestorEncoder().encode({ attestor: second, assignedBy: second, assignedAt: 1n, bump,
    bondLamports: 0n, registeredAt: 1n, exitAt: 0n, reserved: new Uint8Array(8) });
  svm.setAccount({ address: roster, data: Uint8Array.from(data), executable: false, lamports: lamports(10_000_000n),
    programAddress: AGENC_COORDINATION_PROGRAM_ADDRESS, space: BigInt(data.length) });
}

async function seller(count = 1) {
  const asks: Address[] = [];
  const control = { answer: "pay", pending: false, extra: false };
  let release: (() => Promise<unknown>) | undefined;
  world = await startWorld({
    earn, config: { listingTimeoutMs: 500 },
    chain: base => ({ ...base, listingSendOutcome: receipt =>
      control.pending ? Promise.resolve("pending") : base.listingSendOutcome!(receipt) }),
    transport: base => ({ ...base, sendAndConfirm: async (tx, guard) => {
      if (control.pending) {
        release = () => base.sendAndConfirm(tx, guard);
        throw new Error("Confirmation lost.");
      }
      return base.sendAndConfirm(tx, guard);
    } }),
    services: base => ({ ...base,
      publishListing: input => control.answer === "broken" ? Promise.reject(new Error("Host unavailable")) : base.publishListing(input),
      trustedModerators: async () => [...await base.trustedModerators(), ...(control.extra ? [second] : [])],
      attestListing: input => {
        asks.push(input.listing);
        if (control.answer === "timeout") return new Promise(() => {});
        if (control.answer === "refuse") throw new WalletError("NOT_ALLOWED", "Please change the description.");
        if (control.answer === "nothing") return Promise.resolve(null);
        return base.attestListing(input);
      },
    }),
  });
  const { sandbox, clock } = world;
  const { svm } = sandbox.market;
  const seconds = () => Number(svm.getClock().unixTimestamp);
  sandbox.advanceClock(CUTOVER - 28 * DAY - seconds());
  const advance = (s: number) => { clock.now += s * 1000; sandbox.advanceClock(s); };
  const pass = async (s = 0) => { advance(s); await world.wallet.tick(); };
  const all = async () => (await world.wallet.overview()).agents.flatMap(a => a.earn.offers);
  const view = async () => (await all())[0]!;
  const agents = [];
  for (let i = 0; i < count; i++) {
    if (i % 10 === 0) {
      const agent = await world.wallet.createAgent("Seller " + i);
      agents.push(agent);
      await world.wallet.fundAgent(agent.id, { lamports: "700000000" });
      await setEarnWithApproval(world.wallet, agent.id, true, 10);
    }
    await setOfferWithApproval(world.wallet, agents.at(-1)!.id, { ...service, name: "Writer " + i });
  }
  await eventually(async () => { await pass(); return asks.length === count && (await all()).every(o => o.status === "live"); });
  const agent = agents[0]!;
  const offer = await view();
  const listing = offer.listing as Address;
  const owner = sandbox.market.moderator.signer.address;
  const account = (address: Address) => {
    const row = svm.getAccount(address);
    if (!row.exists) throw new Error("Account missing");
    return row;
  };
  const words = (key: Address) => new Uint8Array(getServiceListingDecoder().decode(account(key).data).specHash);
  const record = async (key: Address) => (await findListingModerationPda({ listing: key, jobSpecHash: words(key), moderator: owner }))[0];
  const address = await record(listing);
  const original = account(address);
  const decision = getListingModerationDecoder().decode(original.data);
  const write = (address: Address, end: number, patch: Partial<typeof decision> = {}) => {
    const data = getListingModerationEncoder().encode({ ...decision, ...patch, expiresAt: BigInt(end) });
    svm.setAccount({ ...original, address, data: Uint8Array.from(data) });
  };
  const ends = async (after: number) => {
    for (const offer of await all()) {
      const key = await record(offer.listing as Address);
      write(key, after ? seconds() + after : 0, getListingModerationDecoder().decode(account(key).data));
    }
  };
  const restart = async (s: number) => {
    await world.wallet.close();
    advance(s);
    world.wallet = await world.reopen();
    await eventually(async () => { await pass(); return (await view()).status !== "paused"; });
  };
  const retry = () => world.wallet.renewOffer(agent.id, offer.id);
  asks.length = 0;
  advance(300);
  return { agent, offer, asks, control, view, pass, all, seconds, advance, ends, account, address, write, decision, retry, restart,
    land: async () => { control.pending = false; await release!(); } };
}

it("renews at three days, pays only the fee for another month and stays live across the old end", async () => {
  const s = await seller();
  await s.ends(3 * DAY + 1);
  const end = s.seconds() + 3 * DAY + 1;
  await s.pass();
  expect(s.asks).toHaveLength(0);
  const before = await world.balance(s.agent.address);
  const main = await world.balance(world.wallet.mainAddress);
  const states: string[] = [];
  world.wallet.on(event => { if (event.type === "overview") void s.view().then(v => states.push(v.status)); });
  await s.pass(1);
  expect(s.asks).toHaveLength(1);
  expect(before - await world.balance(s.agent.address)).toBe(10_000n);
  expect(await world.balance(world.wallet.mainAddress)).toBe(main);
  await s.pass(3 * DAY + 1);
  expect(await s.view()).toMatchObject({ status: "live", approvalEndsAt: end + 27 * DAY, renewal: null });
  expect(states).not.toContain("being_checked");
  expect(s.asks).toHaveLength(1);
});

it("catches up after sleeping across the whole renewal window", async () => {
  const s = await seller();
  await s.ends(4 * DAY);
  await s.pass();
  await s.restart(5 * DAY);
  expect(s.asks).toHaveLength(1);
  expect(await s.view()).toMatchObject({ status: "live", approvalEndsAt: s.seconds() + 30 * DAY, renewal: null });
});

it("spreads undated records from first sight and remembers the schedule across restarts", async () => {
  const s = await seller(6);
  await s.ends(0);
  s.control.answer = "nothing";
  await s.pass();
  expect((await s.all()).every(o => o.approvalEndsAt === CUTOVER)).toBe(true);
  await s.restart(2 * DAY);
  for (let minute = 0; minute < 6; minute++) await s.pass(60);
  expect(new Set(s.asks).size).toBe(6);
  expect(await s.view()).toMatchObject({ status: "live", renewal: "waiting", approvalEndsAt: CUTOVER });
  await s.pass(CUTOVER - s.seconds());
  expect(await s.view()).toMatchObject({ status: "being_checked", approvalEndsAt: null, renewal: null });
});

it("keeps a refusal separate from availability, respects the pace and lets only the owner retry", async () => {
  const s = await seller();
  await s.ends(DAY);
  s.control.answer = "refuse";
  await s.pass();
  expect(await s.view()).toMatchObject({ status: "live", renewal: "refused" });
  s.control.answer = "pay";
  await s.pass(60);
  expect(s.asks).toHaveLength(1);
  await expect(listingHandlers(world.wallet)["earn.renew"]({ agentId: s.agent.id, offerId: s.offer.id }, { role: "agent" }))
    .rejects.toMatchObject({ code: "NOT_ALLOWED" });
  await s.retry();
  expect(s.asks).toHaveLength(2);
  expect(await s.view()).toMatchObject({ status: "live", renewal: null, approvalEndsAt: s.seconds() + 30 * DAY });
});

it("bounds a missing answer, then shows the usual refusal once the old approval ends", async () => {
  const s = await seller();
  await s.ends(120);
  s.control.answer = "timeout";
  await s.pass();
  expect(await s.view()).toMatchObject({ status: "live", renewal: "waiting" });
  s.control.answer = "refuse";
  await s.pass(60);
  expect(await s.view()).toMatchObject({ status: "live", renewal: "refused" });
  await s.pass(61);
  expect(await s.view()).toMatchObject({ status: "problem", approvalEndsAt: null, renewal: null });
  expect(s.asks).toHaveLength(2);
});

it("uses the latest accepted end, including a legacy address, and requires a later matching record", async () => {
  const s = await seller();
  await registerSecond();
  const { listing, jobSpecHash } = s.decision;
  const [other] = await findListingModerationPda({ listing, jobSpecHash, moderator: second });
  const [legacy] = await facade.findLegacyListingModerationPda({ listing, jobSpecHash });
  const end = s.seconds() + 4 * DAY;
  await s.ends(2 * DAY);
  s.control.extra = true;
  s.control.answer = "nothing";
  s.write(other, end, { moderator: second });
  s.write(legacy, end + DAY);
  await s.pass();
  expect(await s.view()).toMatchObject({ approvalEndsAt: end + DAY, renewal: null });
  expect(s.asks).toHaveLength(0);
  s.write(legacy, end - DAY);
  await s.pass(DAY);
  expect(await s.view()).toMatchObject({ approvalEndsAt: end, renewal: "waiting" });
  for (const bad of [{ listing: second }, { jobSpecHash: new Uint8Array(32) }, { moderator: second }, { status: 1 }]) {
    s.write(s.address, end + DAY, bad);
    await s.pass();
    expect(await s.view()).toMatchObject({ approvalEndsAt: end, renewal: "waiting" });
  }
  s.write(s.address, end);
  await s.pass();
  expect((await s.view()).renewal).toBe("waiting");
  s.write(s.address, end + 10 * DAY);
  await s.pass();
  expect(await s.view()).toMatchObject({ approvalEndsAt: end + 10 * DAY, renewal: null });
});

it("waits for a late payment even after restart and the retry delay", async () => {
  const s = await seller();
  await s.ends(2 * DAY);
  s.control.pending = true;
  await s.pass();
  expect(s.asks).toHaveLength(1);
  expect(await s.view()).toMatchObject({ status: "live", renewal: "waiting" });
  await s.restart(7200);
  await s.retry();
  expect(s.asks).toHaveLength(1);
  await s.land();
  await eventually(async () => { await s.pass(); return (await s.view()).renewal === null; });
  expect(s.asks).toHaveLength(1);
  expect((await s.view()).approvalEndsAt).toBeGreaterThan(s.seconds() + 2 * DAY);
});

it("asks before drawing on the main balance beyond the allowance, with the original terms untouched", async () => {
  const s = await seller();
  await s.ends(DAY);
  const { svm } = world.sandbox.market;
  const row = s.account(s.agent.address as Address);
  svm.setAccount({ ...row, lamports: lamports(1_000_000n) });
  const before = await world.balance(world.wallet.mainAddress);
  await s.pass();
  expect(await s.view()).toMatchObject({ status: "live", renewal: "needs_money" });
  const quote = await world.wallet.quoteEarn(s.agent.id, undefined, s.offer.id);
  expect(quote.requiresApproval).toBe(true);
  expect(await world.balance(world.wallet.mainAddress)).toBe(before);
  await world.wallet.approveEarnFunding(quote.quoteId);
  s.advance(60);
  await s.retry();
  expect(await s.view()).toMatchObject({ status: "live", renewal: null, summary: service.summary });
  expect(before - await world.balance(world.wallet.mainAddress)).toBe(BigInt(quote.totalFromMain.lamports));
});

it("shares a minute between 30 due services, including when the first never gets an approval", async () => {
  const s = await seller(30);
  await s.ends(DAY);
  s.control.answer = "nothing";
  for (let minute = 0; minute < 30; minute++) {
    await s.pass(60);
    expect(s.asks).toHaveLength(minute + 1);
  }
  expect(new Set(s.asks).size).toBe(30);
  expect((await s.all()).every(o => o.status === "live")).toBe(true);
}, 120_000);

it("waits for the listing's own migration time, then replaces an undated approval", async () => {
  const s = await seller();
  await s.ends(0);
  const prefix = createHash("sha256").update(s.offer.listing!).digest("hex").slice(0, 6);
  const slot = Number.parseInt(prefix, 16) % (2 * DAY);
  await s.pass();
  if (slot) {
    await s.pass(slot - 1);
    expect(s.asks).toHaveLength(0);
    await s.pass(1);
  }
  expect(s.asks).toEqual([s.offer.listing]);
  expect(await s.view()).toMatchObject({ status: "live", approvalEndsAt: s.seconds() + 30 * DAY, renewal: null });
});

it("pays one record deposit and the fee when a different approver renews", async () => {
  const s = await seller();
  await registerSecond();
  s.control.extra = true;
  const { listing, jobSpecHash } = s.decision;
  const [other] = await findListingModerationPda({ listing, jobSpecHash, moderator: second });
  s.write(other, s.seconds() + DAY, { moderator: second });
  // Only the second approver has a record. The marketplace authority will need its own.
  world.sandbox.market.svm.setAccount({ ...s.account(s.address), lamports: lamports(0n) });
  const rent = await world.sandbox.chain.getMinimumBalanceForRentExemption(getListingModerationSize());
  expect(rent).toBe(2_519_520n);
  const before = await world.balance(s.agent.address);
  await s.pass();
  expect(s.asks).toHaveLength(1);
  expect(before - await world.balance(s.agent.address)).toBe(rent + 10_000n);
  expect(await s.view()).toMatchObject({ renewal: null, approvalEndsAt: s.seconds() + 30 * DAY });
});

it("does not renew withdrawn services or pin a refusal to new words", async () => {
  const s = await seller();
  await s.ends(DAY);
  s.control.answer = "refuse";
  await s.pass();
  expect((await s.view()).renewal).toBe("refused");
  await world.wallet.setOffer(s.agent.id, null, s.offer.id);
  await s.pass(300);
  await s.retry();
  expect(s.asks).toHaveLength(1);
  expect(await s.view()).toMatchObject({ status: "paused", renewal: null });
  s.control.answer = "pay";
  await setOfferWithApproval(world.wallet, s.agent.id, { ...service, name: s.offer.name, summary: "A short poem about tea." }, s.offer.id);
  await s.pass();
  expect(await s.view()).toMatchObject({ status: "live", approvalEndsAt: s.seconds() + 30 * DAY, renewal: null });
});

it("shares turns on a slower housekeeping clock too", async () => {
  const s = await seller(3);
  await s.ends(DAY);
  s.control.answer = "nothing";
  for (let i = 0; i < 3; i++) await s.pass(300);
  expect(new Set(s.asks).size).toBe(3);
});

it("counts renewal payments with the first check, including a retry by hand", async () => {
  const s = await seller();
  const before = await world.balance(s.agent.address);
  for (let i = 0; i < 14; i++) {
    // A lagging reader keeps returning the previous end after each payment.
    s.write(s.address, CUTOVER - 26 * DAY);
    await s.pass(3600);
  }
  expect(s.asks).toHaveLength(11);
  await s.retry();
  expect(s.asks).toHaveLength(11);
  expect(before - await world.balance(s.agent.address)).toBe(11n * 10_000n);
  expect(await s.view()).toMatchObject({ status: "live", renewal: "waiting" });
});

it("remembers an owner retry inside the quiet minute without asking twice", async () => {
  const s = await seller();
  await s.ends(DAY);
  s.control.answer = "refuse";
  await s.pass();
  s.control.answer = "pay";
  await s.retry();
  await s.pass(59);
  expect(s.asks).toHaveLength(1);
  await s.pass(1);
  expect(s.asks).toHaveLength(2);
  expect(await s.view()).toMatchObject({ status: "live", approvalEndsAt: s.seconds() + 30 * DAY, renewal: null });
});

it("uses the standing allowance for the verified fee without funding a new record", async () => {
  const s = await seller();
  await s.ends(DAY);
  await world.wallet.setPolicy(s.agent.id, { askAboveCents: 100, refill: REVIEW_ALLOWANCE });
  const required = BigInt((await world.wallet.quoteEarn(s.agent.id)).requiredBalance.lamports);
  const row = s.account(s.agent.address as Address);
  world.sandbox.market.svm.setAccount({ ...row, lamports: lamports(required) });
  const before = await world.balance(world.wallet.mainAddress);
  await s.pass();
  expect(s.asks).toHaveLength(1);
  expect(await s.view()).toMatchObject({ status: "live", approvalEndsAt: s.seconds() + 30 * DAY, renewal: null });
  expect(before - await world.balance(world.wallet.mainAddress)).toBe(10_000n + world.sandbox.chain.transferFeeLamports);
  expect(await world.balance(s.agent.address)).toBe(required);
});

it("checks again when a sibling has held a pass open across the renewal date", async () => {
  const s = await seller();
  await s.ends(4 * DAY);
  s.control.answer = "broken";
  await world.wallet.setOffer(s.agent.id, { ...service, name: "Unpublished service" });
  expect(s.asks).toHaveLength(0);
  await s.pass(2 * DAY);
  expect(s.asks).toEqual([s.offer.listing]);
  expect(await s.view()).toMatchObject({ status: "live", approvalEndsAt: s.seconds() + 30 * DAY, renewal: null });
});

it("waits for the chain if a retry after refusal returns without a new record", async () => {
  const s = await seller();
  await s.ends(DAY);
  s.control.answer = "refuse";
  await s.pass();
  s.advance(60);
  s.control.answer = "nothing";
  await s.retry();
  expect(s.asks).toHaveLength(2);
  expect(await s.view()).toMatchObject({ status: "live", renewal: "waiting" });
});

it("keeps a live service on offer and renews it while the rules inside this version would hold its words", async () => {
  const s = await seller();
  await s.ends(3 * DAY + 600);
  rules.hold = true;
  await s.restart(60);
  expect(await s.view()).toMatchObject({ status: "live", renewal: null });
  expect(s.asks).toHaveLength(0);
  const before = await world.balance(s.agent.address);
  await s.pass(600);
  await s.pass(60);
  expect(s.asks).toHaveLength(1);
  expect(before - await world.balance(s.agent.address)).toBe(10_000n);
  expect(await s.view()).toMatchObject({ status: "live", renewal: null });
  expect((await s.view()).approvalEndsAt).toBeGreaterThan(s.seconds() + 29 * DAY);
  // New words are held back before anything is uploaded or paid.
  await expect(world.wallet.quoteEarn(s.agent.id, { ...service, summary: "Two friendly lines about anything you name.",
    enableEarns: true, setupId: "again" })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  expect(await s.view()).toMatchObject({ status: "live", renewal: null });
});
