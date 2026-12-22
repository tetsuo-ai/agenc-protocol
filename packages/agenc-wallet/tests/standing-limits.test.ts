import { describe, expect, it } from "vitest";
import { USDC_MINT } from "../src/client/format.js";
import { AGENT_METHODS, MAX_LIMITS_MS, STANDING_AGENT_METHODS, WORK_KINDS, type LimitsInput } from "../src/client/index.js";
import { DEFAULT_OUTPUT_AGREEMENT, outputAgreementCriterion } from "../src/client/job-exchange.js";
import { holdRestoredAllowances, reserveJobSpend } from "../src/job-money.js";
import {
  claimRefusal, countClaim, countFinish, countOrder, countStep, dropLimits, dropOrder, endedClaims, followOrder, leastCents, limitsView, mostCents,
  COMPARED, missedStep, networkUsed, newLimits, orderRefusal, paymentRefusal, raiseOrder, RECORDS_BEHIND, rememberSigned, settleStep, StandingGate, standingRecord, workKinds,
  type ClaimFacts, type OrderFacts, type StandingRecord,
} from "../src/standing-limits.js";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const FEE = 5_000n;
/** One cent is exactly this many lamports at 100 dollars per SOL. */
const CENT = 100_000n;
const RATE = [100];
const input = (patch: Partial<LimitsInput> = {}): LimitsInput => ({
  until: NOW + DAY, networkLamports: "1000000000",
  work: { kinds: ["text"], jobs: 3, perJobCents: 100, totalCents: 250, minPayCents: 50 },
  buy: { orders: 3, perOrderCents: 1000, totalCents: 2500, payAlone: true },
  ...patch,
});
const agent = (patch: Partial<LimitsInput> = {}) => ({ standing: standingRecord(newLimits(input(patch), NOW, "limits_1")) });
const claim = (patch: Partial<ClaimFacts> = {}): ClaimFacts =>
  ({ kinds: ["text"], deposit: 100n * CENT, payout: 95n * CENT, fee: FEE, kept: 0n, finish: FEE, ...patch });
const order = (patch: Partial<OrderFacts> = {}): OrderFacts => ({ price: 1000n * CENT, kept: 1_000n, cancellation: 0n, fees: 6n * FEE, ...patch });
const refusal = (record: StandingRecord | undefined, facts = claim(), rates = RATE, now = NOW) => claimRefusal(record, facts, rates, now);
let step = 0;
/** One claim that went through and is held. */
function take(owner: { standing: StandingRecord }, facts = claim(), task = `task_${step}`) {
  const signature = `sig_${++step}`;
  expect(refusal(owner.standing, facts)).toBeNull();
  countClaim(owner, facts, { signature, task, at: NOW }, RATE);
  settleStep(owner, signature, "landed");
  return task;
}
function finish(owner: { standing: StandingRecord }, task: string, back: boolean) {
  const signature = `sig_${++step}`;
  countFinish(owner, { signature, task, back, fee: FEE });
  settleStep(owner, signature, "landed");
}

describe("what the owner chooses", () => {
  it("keeps the choice, makes the id and the time itself and starts every count at zero", () => {
    const limits = newLimits({ ...input(), id: "mine", setAt: 1 } as LimitsInput, NOW, "limits_7");
    expect(limits).toEqual({ ...input(), id: "limits_7", setAt: NOW });
    expect(limitsView(standingRecord(limits), NOW)).toEqual({ limits, state: "on", endedBy: null,
      left: { ms: DAY, networkLamports: "1000000000", jobs: 3, riskCents: 250, orders: 3, spendCents: 2500 } });
  });

  it("runs for 31 days at most, by the chain's clock", () => {
    expect(newLimits(input({ until: NOW + MAX_LIMITS_MS }), NOW, "x").until).toBe(NOW + MAX_LIMITS_MS);
    for (const until of [NOW + MAX_LIMITS_MS + 1, NOW, NOW - 1, Number.NaN, 1.5, "tomorrow"])
      expect(() => newLimits(input({ until: until as number }), NOW, "x")).toThrow(/end|31 days/);
  });

  it.each([
    ["nothing at all", { work: null, buy: null }], ["a missing half", { buy: undefined }], ["no network cost", { networkLamports: "0" }],
    ["network cost as a number", { networkLamports: 5 }], ["a negative network cost", { networkLamports: "-1" }],
    ["no kind", { work: { ...input().work!, kinds: [] } }], ["an unknown kind", { work: { ...input().work!, kinds: ["video"] } }],
    ["a kind twice", { work: { ...input().work!, kinds: ["text", "text"] } }], ["no jobs", { work: { ...input().work!, jobs: 0 } }],
    ["half a job", { work: { ...input().work!, jobs: 1.5 } }], ["less in total than per job", { work: { ...input().work!, totalCents: 99 } }],
    ["a negative least pay", { work: { ...input().work!, minPayCents: -1 } }], ["a missing least pay", { work: { ...input().work!, minPayCents: undefined } }],
    ["no orders", { buy: { ...input().buy!, orders: 0 } }], ["less in total than per order", { buy: { ...input().buy!, totalCents: 999 } }],
    ["an unclear own payment", { buy: { ...input().buy!, payAlone: "yes" } }], ["endless money", { buy: { ...input().buy!, totalCents: Infinity } }],
  ])("refuses %s", (_name, patch) => {
    expect(() => newLimits(input(patch as Partial<LimitsInput>), NOW, "x")).toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
  });
  it("refuses something that is no choice", () => {
    for (const value of [null, undefined, "all", 7]) expect(() => newLimits(value as never, NOW, "x")).toThrow(/Choose the limits/);
  });
});

describe("amounts in cents", () => {
  it("rounds up what leaves and down what comes in, exactly", () => {
    expect(mostCents(100n * CENT, RATE)).toBe(100);
    expect(mostCents(100n * CENT + 1n, RATE)).toBe(101);
    expect(leastCents(100n * CENT, RATE)).toBe(100);
    expect(leastCents(100n * CENT - 1n, RATE)).toBe(99);
    expect(mostCents(1n, RATE)).toBe(1);
    // A rate with decimals: 0.01 SOL at 176.37 dollars is 176.37 cents.
    expect([mostCents(10_000_000n, [176.37]), leastCents(10_000_000n, [176.37])]).toEqual([177, 176]);
  });
  it("counts a USDC as a dollar at any price of SOL", () => {
    expect([mostCents(1_000_000n, [100, 7], USDC_MINT), leastCents(1_000_000n, [100, 7], USDC_MINT)]).toEqual([100, 100]);
    expect(mostCents(1_000_001n, RATE, USDC_MINT)).toBe(101);
    expect(leastCents(999_999n, RATE, USDC_MINT)).toBe(99);
  });
  it("takes the worse of the prices it saw", () => {
    expect(mostCents(100n * CENT, [100, 150, 90])).toBe(150);
    expect(leastCents(100n * CENT, [100, 150, 90])).toBe(90);
  });
  it("counts nothing without a price or in another currency", () => {
    for (const rate of [Number.NaN, 0, -1, Infinity]) expect(() => mostCents(1n, [rate])).toThrow(/prices/);
    expect(() => mostCents(1n, RATE, "So11111111111111111111111111111111111111112")).toThrow(/currency/);
  });
});

describe("the kind of a job, from its verified text", () => {
  const job = (patch: Partial<Parameters<typeof workKinds>[0]> = {}) => workKinds({ request: "Write one line about salt.", criteria: [], contest: false, ...patch });
  it("is text when text alone is accepted", () => {
    expect(job()).toEqual(["text"]);
    expect(job({ criteria: ["It is short.", outputAgreementCriterion(DEFAULT_OUTPUT_AGREEMENT)] })).toEqual(["text"]);
  });
  it("is files when named files, or any file, must come along", () => {
    expect(job({ criteria: [outputAgreementCriterion({ requiredFiles: ["report.md"], allowTextOnly: true })] })).toEqual(["files"]);
    expect(job({ criteria: [outputAgreementCriterion({ requiredFiles: [], allowTextOnly: false })] })).toEqual(["files"]);
  });
  it("is a pull request when the text or a check asks for one", () => {
    expect(job({ request: "Fix the typo and open a pull request." })).toEqual(["pull_request"]);
    expect(job({ criteria: ["Submit a pull request to github.com/example/notes."] })).toEqual(["pull_request"]);
  });
  it("needs every kind it has: a contest for files is both", () => {
    expect(job({ contest: true })).toEqual(["contest"]);
    expect(job({ contest: false, race: true })).toEqual(["contest"]);
    expect(job({ contest: true, criteria: [outputAgreementCriterion({ requiredFiles: ["logo.png"], allowTextOnly: false })] })).toEqual(["contest", "files"]);
  });
  it("is an order for an own service, whatever that service hands over", () => {
    expect(job({ listing: "L".repeat(32), criteria: [outputAgreementCriterion({ requiredFiles: ["report.md"], allowTextOnly: true })] })).toEqual(["service"]);
  });
  it("is unknown when the agreed outputs cannot be read", () => {
    expect(job({ criteria: ["Agreed outputs v1: something else"] })).toBeNull();
    expect(job({ criteria: undefined as never })).toBeNull();
    expect(refusal(agent({ work: { ...input().work!, kinds: [...WORK_KINDS] } }).standing, claim({ kinds: null }))).toMatch(/could not be read/);
  });
});

describe("a claim", () => {
  it("goes through at exactly every limit", () => {
    const owner = agent({ work: { kinds: ["text"], jobs: 1, perJobCents: 100, totalCents: 100, minPayCents: 95 }, networkLamports: "10000" });
    expect(refusal(owner.standing)).toBeNull();
    expect(refusal(owner.standing, claim({ fee: FEE + 1n }))).toMatch(/network cost/);
  });
  it("needs limits that are set, on and not over", () => {
    expect(refusal(undefined)).toMatch(/No limits/);
    const owner = agent();
    expect(refusal(owner.standing, claim(), RATE, NOW + DAY - 1)).toBeNull();
    expect(refusal(owner.standing, claim(), RATE, NOW + DAY)).toMatch(/time of the limits is over/);
    owner.standing.offAt = NOW;
    expect(refusal(owner.standing)).toMatch(/switched off/);
    expect(refusal(agent({ work: null }).standing)).toMatch(/do not cover taking jobs/);
  });
  it("needs its kind in the limits", () => {
    const work = input().work!;
    expect(refusal(agent().standing, claim({ kinds: ["files"] }))).toMatch(/do not cover jobs that need files/);
    expect(refusal(agent({ work: { ...work, kinds: ["contest"] } }).standing, claim({ kinds: ["contest", "files"] }))).toMatch(/files/);
    expect(refusal(agent({ work: { ...work, kinds: ["contest", "files"] } }).standing, claim({ kinds: ["contest", "files"] }))).toBeNull();
    for (const kind of WORK_KINDS) expect(refusal(agent({ work: { ...work, kinds: WORK_KINDS.filter(other => other !== kind) } }).standing, claim({ kinds: [kind] })), kind).not.toBeNull();
  });
  it("counts claims, also those given back or delivered", () => {
    const owner = agent({ work: { ...input().work!, jobs: 2, totalCents: 1000 } });
    finish(owner, take(owner), true);
    expect(limitsView(owner.standing, NOW).left!.jobs).toBe(1);
    take(owner);
    expect(refusal(owner.standing)).toMatch(/allow 2 jobs/);
  });
  it("weighs its deposit in dollars, rounded up", () => {
    expect(refusal(agent().standing, claim({ deposit: 100n * CENT + 1n }))).toMatch(/deposit is worth 1\.01 USDC.*1\.00 USDC per job/);
    expect(refusal(agent().standing, claim({ deposit: 1_000_000n, payout: 950_000n, mint: USDC_MINT }))).toBeNull();
    expect(refusal(agent().standing, claim({ deposit: 1_000_001n, payout: 950_000n, mint: USDC_MINT }))).toMatch(/deposit is 1\.01 USDC/);
  });
  it("adds the deposits that are out and those that were lost, and frees one that came back", () => {
    const owner = agent({ work: { ...input().work!, jobs: 10 } });
    const first = take(owner), second = take(owner);
    expect(limitsView(owner.standing, NOW).left!.riskCents).toBe(50);
    expect(refusal(owner.standing)).toMatch(/3\.00 USDC would be at risk.*2\.50 USDC/);
    finish(owner, first, true);
    expect(limitsView(owner.standing, NOW).left!.riskCents).toBe(150);
    expect(refusal(owner.standing)).toBeNull();
    finish(owner, second, false);
    expect(limitsView(owner.standing, NOW).left!.riskCents).toBe(150);
    take(owner);
    expect(refusal(owner.standing)).toMatch(/at risk/);
  });
  it("must pay the least after the marketplace's share, rounded down", () => {
    expect(refusal(agent().standing, claim({ payout: 50n * CENT }))).toBeNull();
    expect(refusal(agent().standing, claim({ payout: 50n * CENT - 1n }))).toMatch(/pay is worth 0\.49 USDC.*at least 0\.50 USDC/);
    expect(refusal(agent().standing, claim({ payout: 499_999n, mint: USDC_MINT, deposit: 300_000n }))).toMatch(/pay is 0\.49 USDC/);
  });
  it("leaves the price of an own service to the owner who set it", () => {
    const owner = agent({ work: { ...input().work!, kinds: ["service"] } });
    expect(refusal(owner.standing, claim({ kinds: ["service"], payout: CENT }))).toBeNull();
    expect(refusal(owner.standing, claim({ kinds: ["service"], payout: CENT, deposit: 101n * CENT }))).toMatch(/deposit/);
  });
  it("reserves its fee, the rent that stays and the later delivery", () => {
    const owner = agent({ networkLamports: "2000000" });
    expect(refusal(owner.standing, claim({ kept: 1_990_001n }))).toMatch(/network cost/);
    expect(refusal(owner.standing, claim({ kept: 1_990_000n }))).toBeNull();
    countClaim(owner, claim({ kept: 1_990_000n }), { signature: "a", task: "t", at: NOW }, RATE);
    expect(networkUsed(owner.standing)).toBe(2_000_000n);
    settleStep(owner, "a", "landed");
    expect(networkUsed(owner.standing)).toBe(2_000_000n);
    countFinish(owner, { signature: "b", task: "t", back: true, fee: 4_000n });
    expect(networkUsed(owner.standing)).toBe(1_999_000n);
    settleStep(owner, "b", "landed");
    expect(networkUsed(owner.standing)).toBe(1_999_000n);
  });
});

describe("a step whose answer comes late", () => {
  it("counts a claim from its signature on and frees it only when it never landed", () => {
    for (const [outcome, jobs, risk, used] of [["landed", 2, 150, 10_500n], ["failed", 3, 250, 5_000n], ["expired", 3, 250, 0n]] as const) {
      const owner = agent();
      countClaim(owner, claim({ kept: 500n }), { signature: "a", task: "t", at: NOW }, RATE);
      expect(limitsView(owner.standing, NOW).left).toMatchObject({ jobs: 2, riskCents: 150 });
      expect(networkUsed(owner.standing)).toBe(10_500n);
      settleStep(owner, "a", outcome);
      settleStep(owner, "a", outcome);
      expect(limitsView(owner.standing, NOW).left, outcome).toMatchObject({ jobs, riskCents: risk });
      expect(networkUsed(owner.standing), outcome).toBe(used);
    }
  });
  it("keeps a deposit counted until its give-back is known", () => {
    const owner = agent();
    const task = take(owner);
    countFinish(owner, { signature: "back", task, back: true, fee: FEE });
    expect(limitsView(owner.standing, NOW).left!.riskCents).toBe(150);
    settleStep(owner, "back", "expired");
    expect(limitsView(owner.standing, NOW).left!.riskCents).toBe(150);
    countFinish(owner, { signature: "again", task, back: true, fee: FEE });
    settleStep(owner, "again", "landed");
    expect(limitsView(owner.standing, NOW).left!.riskCents).toBe(250);
  });
  it.each([true, false, null])("keeps the cost of the next try free when a delivery or a give-back did not land (the deposit comes back: %s)", back => {
    for (const [outcome, spent] of [["expired", 0n], ["failed", FEE]] as const) {
      const owner = agent();
      // Its fee is known, and the later step is kept free: 5,000 and 55,000 lamports.
      const task = take(owner, claim({ finish: 55_000n }));
      const before = networkUsed(owner.standing);
      expect(before).toBe(60_000n);
      countFinish(owner, { signature: "first", task, back, fee: FEE });
      expect(networkUsed(owner.standing), "its true fee instead of what was kept free").toBe(before - 55_000n + FEE);
      settleStep(owner, "first", outcome);
      expect(networkUsed(owner.standing), outcome).toBe(before + spent);
      countFinish(owner, { signature: "second", task, back, fee: FEE });
      settleStep(owner, "second", "landed");
      expect(networkUsed(owner.standing), "sent at last").toBe(2n * FEE + spent);
    }
  });
  it("reads a claim that was saved before its closing step kept that cost", () => {
    const owner = agent();
    const task = take(owner);
    countFinish(owner, { signature: "old", task, back: true, fee: FEE });
    delete (owner.standing.claims[0]!.closing as { finish?: string }).finish;
    settleStep(owner, "old", "expired");
    expect(owner.standing.claims[0]).toMatchObject({ state: "held", finish: "0" });
    expect(limitsView(owner.standing, NOW).state).toBe("on");
  });
  it("counts the same claim once, however often it is told", () => {
    const owner = agent();
    const facts = claim({ deposit: 300_000n, mint: USDC_MINT });
    for (let i = 0; i < 2; i++) countClaim(owner, facts, { signature: "same", task: "task", at: NOW }, RATE);
    expect(limitsView(owner.standing, NOW).left).toMatchObject({ jobs: 2, riskCents: 220 });
    settleStep(owner, "same", "landed");
    countClaim(owner, facts, { signature: "same", task: "task", at: NOW }, RATE);
    expect(owner.standing.claims).toHaveLength(1);
    expect(owner.standing).toMatchObject({ steps: {}, spentLamports: "5000" });
  });
  it("follows a step the owner decided without counting its cost", () => {
    const owner = agent();
    const task = take(owner);
    const before = networkUsed(owner.standing);
    countFinish(owner, { signature: "yes", task, back: false });
    settleStep(owner, "yes", "landed");
    expect(owner.standing.claims[0]!.state).toBe("lost");
    // Only what was kept free for the step is free again.
    expect(networkUsed(owner.standing)).toBe(before - FEE);
  });
  it("learns from the worker's journal how a job ended without its own step", () => {
    const submission = { settled: true } as never as { task: string; settled: boolean };
    const worker = (patch: object) => ({ openClaim: null, submissions: [], failedJobs: [], ...patch }) as never;
    const held = () => { const owner = agent(); return { owner, task: take(owner) }; };
    let { owner, task } = held();
    expect(endedClaims(owner, worker({ openClaim: { task } }))).toBe(false);
    expect(endedClaims(owner, worker({}))).toBe(false);
    expect(endedClaims(owner, worker({ submissions: [{ ...submission, task, settled: false }] }))).toBe(false);
    expect(endedClaims(owner, worker({ submissions: [{ ...submission, task }] }))).toBe(true);
    expect(owner.standing.claims[0]!.state).toBe("back");
    ({ owner, task } = held());
    expect(endedClaims(owner, worker({ failedJobs: [{ task, claimReleased: false }] }))).toBe(false);
    expect(endedClaims(owner, worker({ failedJobs: [{ task, claimReleased: true }] }))).toBe(true);
    expect(owner.standing.claims[0]!.state).toBe("lost");
  });
});

describe("an order", () => {
  const refused = (record: StandingRecord | undefined, facts = order(), rates = RATE, now = NOW, except?: string) => orderRefusal(record, facts, rates, now, except);
  it("goes through at exactly every limit", () => {
    const owner = agent({ buy: { orders: 1, perOrderCents: 1000, totalCents: 1000, payAlone: false }, networkLamports: "31000" });
    expect(refused(owner.standing)).toBeNull();
    expect(refused(owner.standing, order({ kept: 1_001n }))).toMatch(/network cost/);
  });
  it("needs limits that are set, on, not over and for buying", () => {
    expect(refused(undefined)).toMatch(/No limits/);
    expect(refused(agent().standing, order(), RATE, NOW + DAY)).toMatch(/over/);
    expect(refused(agent({ buy: null }).standing)).toMatch(/do not cover buying/);
    const owner = agent();
    owner.standing.offAt = NOW;
    expect(refused(owner.standing)).toMatch(/switched off/);
  });
  it("weighs the price per order and in total at the higher price", () => {
    const owner = agent();
    expect(refused(owner.standing, order({ price: 1000n * CENT + 1n }))).toMatch(/price is worth 10\.01 USDC.*10\.00 USDC per order/);
    expect(refused(owner.standing, order(), [100, 100.2])).toMatch(/10\.02 USDC/);
    expect(refused(owner.standing, order({ price: 10_000_000n, mint: USDC_MINT }), [100, 900])).toBeNull();
    expect(refused(owner.standing, order({ price: 10_000_001n, mint: USDC_MINT }))).toMatch(/price is 10\.01 USDC/);
    countOrder(owner, "a", order(), RATE, NOW);
    countOrder(owner, "b", order(), RATE, NOW);
    expect(limitsView(owner.standing, NOW).left).toMatchObject({ orders: 1, spendCents: 500 });
    expect(refused(owner.standing)).toMatch(/30\.00 USDC would be spent.*25\.00 USDC/);
    expect(refused(owner.standing, order({ price: 500n * CENT }))).toBeNull();
    countOrder(owner, "c", order({ price: CENT }), RATE, NOW);
    expect(refused(owner.standing, order({ price: CENT }))).toMatch(/allow 3 orders/);
  });
  it("is weighed anew and counted once when the same order is reserved again", () => {
    const owner = agent({ buy: { orders: 1, perOrderCents: 1000, totalCents: 1000, payAlone: false }, networkLamports: "31000" });
    countOrder(owner, "a", order(), RATE, NOW);
    expect(refused(owner.standing)).toMatch(/order/);
    expect(refused(owner.standing, order(), RATE, NOW, "a")).toBeNull();
    countOrder(owner, "a", order(), RATE, NOW);
    expect(limitsView(owner.standing, NOW).left).toMatchObject({ orders: 0, spendCents: 0, networkLamports: "0" });
  });
});

describe("an order whose price moves until it leaves", () => {
  it("counts at the highest price it was checked at, and changes nothing else of it", () => {
    const owner = agent({ buy: { orders: 3, perOrderCents: 2000, totalCents: 9000, payAlone: true } });
    countOrder(owner, "a", order({ price: 100n * CENT }), RATE, NOW);
    countStep(owner, "make", { fee: "7000", order: "a" });
    const before = structuredClone(owner.standing.orders.a!);
    raiseOrder(owner, "a", [100, 120]);
    expect(owner.standing.orders.a).toEqual({ ...before, cents: 120 });
    // A price that fell meanwhile was still checked at the higher one.
    raiseOrder(owner, "a", [100, 80]);
    expect(owner.standing.orders.a!.cents).toBe(120);
    expect(limitsView(owner.standing, NOW).left).toMatchObject({ orders: 2, spendCents: 8880 });
    countOrder(owner, "b", order({ price: 2_000_000n, mint: USDC_MINT }), RATE, NOW);
    raiseOrder(owner, "b", [100, 500]);
    expect(owner.standing.orders.b!.cents).toBe(200);
    expect(() => { raiseOrder(owner, "gone", RATE); raiseOrder({}, "a", RATE); }).not.toThrow();
  });
});

describe("an order and its job", () => {
  const job = (patch: Partial<Parameters<typeof followOrder>[1]> = {}) => ({ id: "a", phase: "active" as const, outcome: null, tidied: false, ...patch });
  const ordered = () => { const owner = agent(); countOrder(owner, "a", order({ kept: 3_000n, cancellation: 1_000n }), RATE, NOW); return owner; };
  const left = (owner: { standing: StandingRecord }) => limitsView(owner.standing, NOW).left!;
  it("frees its price when the whole of it came back, and keeps its place", () => {
    const owner = ordered();
    expect(left(owner)).toMatchObject({ orders: 2, spendCents: 1500 });
    followOrder(owner, job());
    expect(left(owner).spendCents).toBe(1500);
    followOrder(owner, job({ phase: "done", outcome: "refunded" }));
    expect(left(owner)).toMatchObject({ orders: 2, spendCents: 2500 });
    expect(paymentRefusal(owner.standing, "a", 1n, undefined, NOW)).toMatch(/not made/);
  });
  it("counts again when a recorded end did not happen", () => {
    for (const outcome of ["refunded", "paid"] as const) {
      const owner = ordered();
      followOrder(owner, job({ phase: "done", outcome }));
      followOrder(owner, job());
      expect(left(owner)).toMatchObject({ orders: 2, spendCents: 1500 });
      expect(owner.standing.orders.a!.state).toBe("open");
    }
  });
  it("keeps the price of a paid one, and of one nobody knows about", () => {
    const owner = ordered();
    followOrder(owner, job({ phase: "done", outcome: "problem" }));
    expect(left(owner).spendCents).toBe(1500);
    followOrder(owner, job({ phase: "done", outcome: "paid" }));
    expect(left(owner).spendCents).toBe(1500);
  });
  it("counts its true network cost once everything is tidied", () => {
    for (const [outcome, kept] of [["paid", 2_000n], ["refunded", 3_000n]] as const) {
      const owner = ordered();
      expect(networkUsed(owner.standing)).toBe(33_000n);
      for (const [signature, fee] of [["make", 7_000n], ["post", 5_000n], ["pay", 5_000n], ["never", 5_000n]] as const)
        countStep(owner, signature, { fee: fee.toString(), order: "a" });
      expect(networkUsed(owner.standing), "still what was quoted").toBe(33_000n);
      for (const signature of ["make", "post", "pay"]) settleStep(owner, signature, "landed");
      settleStep(owner, "never", "expired");
      followOrder(owner, job({ phase: "done", outcome }));
      expect(networkUsed(owner.standing)).toBe(33_000n);
      followOrder(owner, job({ phase: "done", outcome, tidied: true }));
      expect(networkUsed(owner.standing), outcome).toBe(kept + 17_000n);
      followOrder(owner, job({ phase: "done", outcome, tidied: true }));
      expect(networkUsed(owner.standing)).toBe(kept + 17_000n);
    }
  });
  it("counts more than was quoted when its steps had to be signed again", () => {
    const owner = ordered();
    for (let i = 0; i < 7; i++) countStep(owner, `s${i}`, { fee: "5000", order: "a" });
    expect(networkUsed(owner.standing)).toBe(3_000n + 35_000n);
  });
  it("is free again when it never reached the marketplace, and not before that is known", () => {
    const unsigned = ordered();
    followOrder(unsigned, job({ phase: "failed" }));
    expect(left(unsigned)).toMatchObject({ orders: 3, spendCents: 2500 });
    expect(networkUsed(unsigned.standing)).toBe(0n);
    for (const [outcome, orders, used] of [["expired", 3, 0n], ["failed", 3, 7_000n], ["landed", 2, 33_000n]] as const) {
      const owner = ordered();
      countStep(owner, "make", { fee: "7000", order: "a" });
      followOrder(owner, job({ phase: "failed" }));
      expect(left(owner).orders).toBe(2);
      settleStep(owner, "make", outcome);
      expect(left(owner).orders, outcome).toBe(orders);
      expect(networkUsed(owner.standing), outcome).toBe(used);
    }
  });
  it("counts again when it was given up and its task shows up on the marketplace after all", () => {
    for (const signed of [false, true]) {
      const owner = ordered(), before = left(owner);
      if (signed) {
        countStep(owner, "make", { fee: "7000", order: "a" });
        settleStep(owner, "make", "expired");
      } else followOrder(owner, job({ phase: "failed" }));
      expect(left(owner)).toMatchObject({ orders: 3, spendCents: 2500 });
      expect(networkUsed(owner.standing)).toBe(0n);
      expect(paymentRefusal(owner.standing, "a", 1n, undefined, NOW)).toMatch(/not made/);
      expect(orderRefusal(owner.standing, order(), RATE, NOW)).toBeNull();
      followOrder(owner, job({ phase: "failed" }));
      expect(left(owner).orders, "still given up").toBe(3);
      followOrder(owner, job({ phase: "hired" }));
      expect(left(owner), signed ? "signed" : "unsigned").toEqual(before);
      expect(paymentRefusal(owner.standing, "a", 1n, undefined, NOW)).toBeNull();
      followOrder(owner, job({ phase: "done", outcome: "refunded" }));
      expect(left(owner)).toMatchObject({ orders: 2, spendCents: 2500 });
    }
    // One place for one order: what never got there takes none.
    const one = agent({ work: null, buy: { orders: 1, perOrderCents: 1000, totalCents: 1000, payAlone: true } });
    countOrder(one, "a", order(), RATE, NOW);
    followOrder(one, job({ phase: "failed" }));
    expect(limitsView(one.standing, NOW)).toMatchObject({ state: "on", left: { orders: 1, spendCents: 1000 } });
    expect(orderRefusal(one.standing, order(), RATE, NOW)).toBeNull();
  });
  it("stays counted when a later step of an order that was found on the marketplace does not land", () => {
    const owner = ordered(), before = left(owner);
    // Its first signature is not known here. The next one is the safety check, not the order.
    followOrder(owner, job({ phase: "hired" }));
    countStep(owner, "check", { fee: "10000", order: "a" });
    settleStep(owner, "check", "expired");
    expect(left(owner)).toMatchObject({ orders: before.orders, spendCents: before.spendCents });
    expect(owner.standing.orders.a!.state).toBe("open");
  });
  it("counts the rent of the wallet's own cancel record once, for the first order that was cancelled", () => {
    const owner = agent();
    // Quoted before any of them was cancelled, so each quote holds that rent.
    for (const id of ["a", "b", "c"]) countOrder(owner, id, order({ price: CENT, kept: 3_000n, cancellation: 1_000n }), RATE, NOW);
    followOrder(owner, job({ id: "a", phase: "done", outcome: "paid", tidied: true }));
    expect(owner.standing.spentLamports).toBe("2000");
    followOrder(owner, job({ id: "b", phase: "done", outcome: "refunded", tidied: true }));
    expect(owner.standing.spentLamports).toBe("5000");
    followOrder(owner, job({ id: "c", phase: "done", outcome: "refunded", tidied: true }));
    expect(owner.standing.spentLamports).toBe("7000");
  });
  it("gives everything back when it returns to the owner before it left", () => {
    const owner = ordered();
    dropOrder(owner, "a");
    dropOrder(owner, "a");
    expect(left(owner)).toMatchObject({ orders: 3, spendCents: 2500 });
    expect(networkUsed(owner.standing)).toBe(0n);
  });
  it("leaves an agent without limits and other jobs alone", () => {
    expect(() => followOrder(undefined, job({ outcome: "paid" }))).not.toThrow();
    expect(() => followOrder({}, job({ outcome: "paid" }))).not.toThrow();
    const owner = ordered(), before = structuredClone(owner);
    followOrder(owner, job({ id: "b", outcome: "refunded" }));
    expect(owner).toEqual(before);
  });
});

it("reserves a purchase by the limits of an agent that has some, and by its daily amount otherwise", () => {
  const daily = { policy: { askAboveCents: 5000, refill: { enabled: true, topUpToCents: 0, perDayCents: 5000 } }, refills: [], jobSpends: [] } as never as Parameters<typeof reserveJobSpend>[0];
  const limits = { order: order(), rates: RATE, now: NOW };
  const small = 100_000_000n;
  expect(reserveJobSpend(structuredClone(daily), "a", small, small, NOW, false, limits)).toBe(true);
  // The limits decide, however large the daily amount is, also when they are switched off or no facts are given.
  const owner = Object.assign(structuredClone(daily), agent({ buy: null }));
  expect(reserveJobSpend(owner, "a", small, small, NOW, false, limits)).toBe(false);
  expect(reserveJobSpend(Object.assign(structuredClone(daily), agent()), "a", small, small, NOW, false)).toBe(false);
  const off = Object.assign(structuredClone(daily), agent());
  off.standing!.offAt = NOW;
  expect(reserveJobSpend(off, "a", small, small, NOW, false, limits)).toBe(false);
  // Inside them it goes through without any daily amount, counted in the same change.
  const poor = Object.assign(structuredClone(daily), agent());
  poor.policy = { askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } };
  expect(reserveJobSpend(poor, "a", small, small, NOW, false, limits)).toBe(true);
  expect(Object.keys(poor.standing!.orders)).toEqual(["a"]);
  // The owner's own yes is not one of the agent's orders.
  const yes = Object.assign(structuredClone(daily), agent());
  expect(reserveJobSpend(yes, "a", small, small, NOW, true, limits)).toBe(true);
  expect(yes.standing!.orders).toEqual({});
});

describe("an own payment", () => {
  const paying = (owner: { standing: StandingRecord }, id = "a", price = 1000n * CENT, mint?: string, now = NOW) => paymentRefusal(owner.standing, id, price, mint, now);
  it("is only for an order made under these limits and never above its price", () => {
    const owner = agent();
    countOrder(owner, "a", order(), RATE, NOW);
    expect(paying(owner)).toBeNull();
    expect(paying(owner, "b")).toMatch(/not made under these limits/);
    expect(paying(owner, "a", 1000n * CENT + 1n)).toMatch(/not the one/);
    expect(paying(owner, "a", 1n, USDC_MINT)).toMatch(/not the one/);
    expect(paying(owner, "a", 1000n * CENT, undefined, NOW + DAY)).toMatch(/over/);
    owner.standing.orders.a!.state = "paid";
    expect(paying(owner)).toMatch(/not made/);
    owner.standing.orders.a!.state = "open";
    owner.standing.offAt = NOW;
    expect(paying(owner)).toMatch(/switched off/);
  });
  it("ends with the network cost, by the same answer the owner reads", () => {
    const owner = agent({ networkLamports: "100000" });
    countOrder(owner, "a", order(), RATE, NOW);
    owner.standing.spentLamports = "95000";
    expect(limitsView(owner.standing, NOW).state).toBe("on");
    expect(paying(owner)).toBeNull();
    owner.standing.spentLamports = "95001";
    expect(limitsView(owner.standing, NOW)).toMatchObject({ state: "ended", endedBy: "network" });
    expect(paying(owner)).toBe("The network cost of the limits is used up, so the owner decides.");
  });
  it("is refused while the owner keeps every payment", () => {
    const owner = agent({ buy: { ...input().buy!, payAlone: false } });
    countOrder(owner, "a", order(), RATE, NOW);
    expect(paying(owner)).toMatch(/leave every payment to the owner/);
  });
});

describe("the end", () => {
  it.each([
    ["time", (owner: { standing: StandingRecord }) => limitsView(owner.standing, NOW + DAY)],
    ["jobs", owner => { for (let i = 0; i < 3; i++) finish(owner, take(owner), true); return limitsView(owner.standing, NOW); }],
    ["risk", owner => { finish(owner, take(owner), false); finish(owner, take(owner), false); finish(owner, take(owner, claim({ deposit: 50n * CENT })), false);
      return limitsView(owner.standing, NOW); }],
    ["network", owner => { owner.standing.spentLamports = "999995001"; return limitsView(owner.standing, NOW); }],
  ] as [string, (owner: { standing: StandingRecord }) => ReturnType<typeof limitsView>][])("comes by %s", (by, run) => {
    expect(run(agent({ buy: null, work: { ...input().work!, jobs: by === "risk" ? 9 : 3 } }))).toMatchObject({ state: "ended", endedBy: by });
  });
  it.each(["orders", "spend"])("comes by %s", by => {
    const owner = agent({ work: null, buy: { orders: by === "orders" ? 2 : 9, perOrderCents: 1000, totalCents: by === "orders" ? 9000 : 2000, payAlone: false } });
    for (const id of ["a", "b"]) countOrder(owner, id, order(), RATE, NOW);
    expect(limitsView(owner.standing, NOW)).toMatchObject({ state: "on" });
    for (const id of ["a", "b"]) owner.standing.orders[id]!.state = "paid";
    expect(limitsView(owner.standing, NOW)).toMatchObject({ state: "ended", endedBy: by });
  });
  it("does not come while something can still come back, or while the other half goes on", () => {
    const owner = agent();
    const tasks = [take(owner), take(owner), take(owner, claim({ deposit: 50n * CENT }))];
    // All jobs are used, buying goes on.
    expect(limitsView(owner.standing, NOW)).toMatchObject({ state: "on", left: { jobs: 0, riskCents: 0, orders: 3 } });
    const risk = agent({ work: { ...input().work!, jobs: 9 }, buy: null });
    take(risk); take(risk); take(risk, claim({ deposit: 50n * CENT }));
    expect(limitsView(risk.standing, NOW)).toMatchObject({ state: "on", left: { riskCents: 0 } });
    expect(tasks).toHaveLength(3);
  });
  it("shows nothing once they are off", () => {
    const owner = agent();
    owner.standing.offAt = NOW;
    expect(limitsView(owner.standing, NOW)).toEqual({ limits: null, state: "off", endedBy: null, left: null });
    expect(limitsView(undefined, NOW).state).toBe("off");
  });
});

describe("the check right before the signature", () => {
  it("asks again with the clock and a fresh price and keeps the worse of all it saw", async () => {
    const owner = agent();
    const prices = [100, 90, 150];
    const gate = new StandingGate((rates, now) => claimRefusal(owner.standing, claim(), rates, now), async () => prices.shift()!, { rates: [100], now: NOW });
    await gate.fresh(NOW / 1000);
    await gate.fresh(NOW / 1000 + 1);
    expect(gate.rates).toEqual([100, 100, 90]);
    await expect(gate.fresh(NOW / 1000 + 2)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED", message: expect.stringMatching(/1\.50 USDC/) });
    expect(gate.refusal).toBeDefined();
    // The price that fell again does not make it fit.
    expect(() => gate.check()).toThrow(/1\.50 USDC/);
  });
  it("does not let the clock run back, and sees the owner switch them off", () => {
    const owner = agent();
    const gate = new StandingGate((rates, now) => claimRefusal(owner.standing, claim(), rates, now), async () => 100, { rates: RATE, now: NOW });
    expect(() => gate.at((NOW + DAY) / 1000)).toThrow(/over/);
    expect(() => gate.at(NOW / 1000)).toThrow(/over/);
    const other = new StandingGate((rates, now) => claimRefusal(owner.standing, claim(), rates, now), async () => 100, { rates: RATE, now: NOW });
    owner.standing.offAt = NOW;
    expect(() => other.check()).toThrow(/switched off/);
  });
  it("refuses nothing any more once the step was handed over", () => {
    const owner = agent();
    const gate = new StandingGate((rates, now) => claimRefusal(owner.standing, claim(), rates, now), async () => 100, { rates: RATE, now: NOW });
    gate.pass();
    owner.standing.offAt = NOW;
    expect(() => { gate.check(); gate.at(NOW / 1000 + 5); }).not.toThrow();
    expect(gate.refusal).toBeUndefined();
  });
  it("does not start outside the limits", () => {
    expect(() => new StandingGate((rates, now) => claimRefusal(undefined, claim(), rates, now), async () => 100, { rates: RATE, now: NOW })).toThrow(/No limits/);
  });
});

describe("records that came back older than the chain", () => {
  const own = (signature: string) => ({ signature, payerFee: "5000" }), foreign = (signature: string) => ({ signature, payerFee: "0" });
  const chain = (rows: { signature: string; payerFee: string; at?: number | null }[], unread: string[] = []) => {
    const looked: string[] = [];
    return { looked, recentSignatures: async (_account: string, limit: number, before?: string) => {
        const from = before === undefined ? 0 : rows.findIndex(row => row.signature === before) + 1;
        return rows.slice(from, from + limit).map(({ signature, at = NOW + DAY / 2 }) => ({ signature, at }));
      },
      accountChange: async (_account: string, signature: string) => { looked.push(signature); return unread.includes(signature) ? null : rows.find(row => row.signature === signature) ?? null; } } as never as Parameters<typeof missedStep>[2] & { looked: string[] };
  };
  const agent = () => ({ signed: { since: NOW, last: [] as string[] } });
  const look = async (owner: ReturnType<typeof agent>, facts: ReturnType<typeof chain>) => (await missedStep(() => owner.signed, "agent" as never, facts)).missed;
  it("are noticed by one transaction of its own they do not know", async () => {
    const owner = agent();
    for (const signature of ["a", "b", "b"]) rememberSigned(owner, signature);
    expect(owner.signed.last).toEqual(["a", "b"]);
    expect(await look(owner, chain([own("b"), own("a")]))).toBe(false);
    expect(await look(owner, chain([own("c"), own("b"), own("a")]))).toBe(true);
    expect(await look(owner, chain([own("b"), own("c")]))).toBe(true);
  });
  it("are not taken for older because somebody else paid this wallet, or because of what was before it began to remember", async () => {
    const owner = agent();
    rememberSigned(owner, "a");
    const facts = chain([foreign("top-up"), own("a"), { ...own("before"), at: NOW - 1 }, { ...own("landed late"), at: NOW + 100_000 }]);
    expect(await look(owner, facts)).toBe(false);
    expect(facts.looked).toEqual(["top-up"]);
    expect(await look(owner, chain([{ ...own("later"), at: NOW + 120_000 }]))).toBe(true);
    expect(await look(owner, chain([{ ...own("no time"), at: null }]))).toBe(true);
  });
  it("are not decided about while a receipt cannot be read, and are taken as they are where the chain has no history", async () => {
    await expect(look(agent(), chain([own("x")], ["x"]))).rejects.toMatchObject({ code: "NETWORK" });
    // The same words when the network refuses to answer at all.
    const busy = () => Promise.reject(new Error("429 Too Many Requests"));
    for (const refused of [{ recentSignatures: busy }, { accountChange: busy }])
      await expect(look(agent(), { ...chain([own("x")]), ...refused } as never)).rejects.toMatchObject({ code: "NETWORK", message: expect.stringMatching(/could not be compared/) });
    expect(await missedStep(() => agent().signed, "agent" as never, {})).toEqual({ missed: false, others: [] });
  });
  it("ask only once who paid for a transaction of others", async () => {
    const owner = agent();
    rememberSigned(owner, "a");
    const paid = [foreign("pay"), own("a"), foreign("older pay")];
    const { missed, others } = await missedStep(() => owner.signed, "agent" as never, chain(paid));
    expect({ missed, others }).toEqual({ missed: false, others: ["pay", "older pay"] });
    // The next start asks for the list alone, then only about what is new. A step they lack is found between those of others.
    const signed = { ...owner.signed, others };
    const quiet = chain(paid, others), news = chain([foreign("new"), ...paid], others);
    expect(await missedStep(() => signed, "agent" as never, quiet)).toEqual({ missed: false, others });
    expect(quiet.looked).toEqual([]);
    expect(await missedStep(() => signed, "agent" as never, news)).toEqual({ missed: false, others: ["new", ...others] });
    expect(news.looked).toEqual(["new"]);
    expect(await missedStep(() => signed, "agent" as never, chain([own("a"), foreign("pay"), own("lost"), foreign("older pay")], others))).toMatchObject({ missed: true });
  });
  it("are noticed behind any number of transactions of others, a few receipts a look", async () => {
    const owner = agent(), others = Array.from({ length: 60 }, (_, i) => foreign(`other ${i}`));
    rememberSigned(owner, "a");
    const compare = async (rows: ReturnType<typeof own>[]) => {
      const place = {}, facts = chain(rows), known = new Set(owner.signed.last);
      for (let looks = 1; ; looks++) {
        const answer = await missedStep(() => owner.signed, "agent" as never, facts, known, place).catch((error: { code: string }) => { if (error.code !== "NETWORK" || looks > 9) throw error; });
        if (answer) return { ...answer, looks, receipts: facts.looked.length };
      }
    };
    expect(await compare([...others, own("lost"), own("a")])).toMatchObject({ missed: true, looks: 2, receipts: 61 });
    expect(await compare([...others, own("a"), own("older than what it knew")])).toMatchObject({ missed: false, looks: 2, receipts: 60, upTo: "other 0" });
    // Twelve are compared as before, also past one it knows.
    expect(await compare([...others.slice(0, 5), own("a"), own("lost")])).toMatchObject({ missed: true, looks: 1 });
    // The next start goes back to where this one began, and no further.
    Object.assign(owner.signed, { upTo: "other 0" });
    expect(await compare([...Array.from({ length: 20 }, (_, i) => foreign(`new ${i}`)), ...others, own("a")])).toMatchObject({ missed: false, looks: 1, receipts: 20, upTo: "new 0" });
  });
  it("are noticed when the wallet signed something before they were compared", async () => {
    const owner = agent(), others = Array.from({ length: 12 }, (_, i) => foreign(`other ${i}`));
    rememberSigned(owner, "a");
    const known = new Set(owner.signed.last);
    rememberSigned(owner, "since it opened");
    expect(await missedStep(() => owner.signed, "agent" as never, chain([own("since it opened"), ...others, own("lost"), own("a")]), known)).toMatchObject({ missed: true });
  });
  it("are not compared for ever when a server always gives the same page", async () => {
    const owner = agent(), rows = Array.from({ length: 100 }, (_, i) => foreign(`other ${i}`));
    rememberSigned(owner, "a");
    Object.assign(owner.signed, { others: rows.map(row => row.signature) });
    const facts = { ...chain(rows), recentSignatures: async (_account: string, limit: number) => rows.slice(0, limit).map(row => ({ signature: row.signature, at: NOW + DAY })) };
    await expect(missedStep(() => owner.signed, "agent" as never, facts as never)).rejects.toMatchObject({ code: "NETWORK" });
  });
  it("remember the newest 64, which is more than are compared", () => {
    const owner = agent();
    for (let i = 0; i < 100; i++) rememberSigned(owner, `s${i}`);
    expect(owner.signed.last).toHaveLength(64);
    expect(owner.signed.last.at(-1)).toBe("s99");
    expect(COMPARED).toBeLessThan(64);
    // Without the owner's lock there is no such list, and none begins.
    const plain = {};
    rememberSigned(plain, "x");
    expect(plain).toEqual({});
  });
  it("switch everything new off, in words for the owner and for the agent", () => {
    const owner = { standing: standingRecord(newLimits(input(), NOW, "limits_1")) };
    countOrder(owner, "a", order(), RATE, NOW);
    Object.assign(owner.standing, { offAt: NOW, behind: true });
    expect(limitsView(owner.standing, NOW)).toEqual({ limits: null, state: "off", endedBy: null, left: null, note: RECORDS_BEHIND });
    for (const said of [refusal(owner.standing), orderRefusal(owner.standing, order(), RATE, NOW), paymentRefusal(owner.standing, "a", 1n, undefined, NOW)])
      expect(said).toBe("The records on this computer were older than the marketplace, so the limits are off and the owner decides.");
  });
});

it("leaves the limits out of a backup and off after a restore", () => {
  const daily = { askAboveCents: 1000, refill: { enabled: true, topUpToCents: 1000, perDayCents: 1000 } };
  const state = { agents: { a: { ...agent(), policy: daily }, b: { policy: daily } }, activity: [] };
  expect(dropLimits(state)).toBe(true);
  // The daily amount from before the limits does not take their place. One without limits keeps its own.
  expect(state.agents.a).toEqual({ policy: { askAboveCents: 0, refill: { enabled: false, topUpToCents: 0, perDayCents: 0 } } });
  expect(state.agents.b).toEqual({ policy: daily });
  expect(dropLimits(state)).toBe(false);
  const restored = { agents: { a: agent() }, activity: [] } as never as Parameters<typeof holdRestoredAllowances>[0];
  holdRestoredAllowances(restored, NOW);
  expect(restored.agents!.a!.standing).toBeUndefined();
  expect(limitsView(restored.agents!.a!.standing, NOW).state).toBe("off");
});

it("gives an agent its own limits and quotes, and keeps every decision about limits with the owner", () => {
  expect(STANDING_AGENT_METHODS).toEqual(["limits.mine", "work.apply"]);
  for (const method of ["limits.set", "limits.get", "limits.off", "work.decide"]) expect([...AGENT_METHODS, ...STANDING_AGENT_METHODS]).not.toContain(method);
  // A paired outside connection is held to AGENT_METHODS alone.
  for (const method of STANDING_AGENT_METHODS) expect(AGENT_METHODS).not.toContain(method);
});
