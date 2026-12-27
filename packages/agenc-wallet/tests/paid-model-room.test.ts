// The model a seller chose decides what a job has to pay and how long it may take, for every agent, as the host wrote it
// down (tests/fixtures/paid-agent-models.json is a file the desktop app wrote).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { none, type KeyPairSigner } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { admissionRounds, monotonicMs, type WorkerContext } from "@tetsuo-ai/agenc-worker";
import type { Chain } from "../src/chain.js";
import { outputAgreementCriterion } from "../src/client/job-exchange.js";
import { CHOOSE_MODEL_AGAIN, EarnHost, type EarnExecutor } from "../src/earn.js";
import { earnOptions } from "../src/earn-bootstrap.js";
import { admissionArgs, claimPaidModel, firstCallFits, liveRoomSelection, MODEL_ADMISSION } from "../src/room-selection.js";
import type { MarketServices } from "../src/services.js";

const seen = vi.hoisted(() => ({ contexts: [] as unknown[] }));
vi.mock("@tetsuo-ai/agenc-worker", async original => ({
  ...await original<typeof import("@tetsuo-ai/agenc-worker")>(),
  checkSettlements: vi.fn(async () => []),
  runUpkeep: vi.fn(async () => undefined),
  runUp: vi.fn(async (ctx: unknown) => { seen.contexts.push(ctx); throw new Error("stop after one look"); }),
}));

const written = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "paid-agent-models.json"), "utf8");
interface Price { baseTicks: number; inputTicksPerByte: number; long?: { above: number; baseTicks: number; inputTicksPerByte: number } }
interface Entry { first: Price; least: Price; ms: number }
const host = JSON.parse(written) as { version: number; agents: Record<string, Entry>; core: { effort: string; ms: number } };
const agents = Object.keys(host.agents), PI = agents.filter(id => id.startsWith("pi-"));
const kind = (id: string) => id.startsWith("pi-") ? "pi" : ["claude-code", "codex-api", "codex-plan"].includes(id) ? id : "acp";
const MIN = 60_000;

let dir = "", hosts: EarnHost[] = [];
const file = (name: string) => join(dir, name);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paid-model-"));
  for (const name of ["base", "image"]) writeFileSync(file(name), "fixture");
  writeFileSync(file("models"), written);
  seen.contexts.length = 0;
});
afterEach(async () => {
  for (const earn of hosts.splice(0)) await earn.stopAll();
  rmSync(dir, { recursive: true, force: true });
});

const choose = (agent: string | null) => agent === null ? rmSync(file("choice"), { force: true })
  : writeFileSync(file("choice"), JSON.stringify({ agent, version: "a".repeat(64), ...(agent === "antigravity-business" && { validUntil: Date.now() + 60 * MIN }) }));
const live = () => ({ setting: file("choice"), keyStore: file("keys"), coreCandidates: [], baseFiles: [file("base")], agentFiles: [file("image")], models: file("models"),
  codexFiles: [file("image")], acpFiles: [file("image")], piFiles: [file("image")], piAgents: PI,
  acpAgents: Object.fromEntries(agents.filter(id => kind(id) === "acp").map(id => [id, { needsExpiry: id === "antigravity-business" }])) });
const room = () => liveRoomSelection(live());
/** Another choice for one agent, written whole in place of the file, as the host does. */
const change = (agent: string, entry: unknown) => {
  writeFileSync(file("next"), JSON.stringify({ ...host, agents: { ...JSON.parse(readFileSync(file("models"), "utf8")).agents, [agent]: entry } }));
  renameSync(file("next"), file("models"));
};

const text = [outputAgreementCriterion({ requiredFiles: [], allowTextOnly: true })];
const files = [outputAgreementCriterion({ requiredFiles: ["answer.txt"], allowTextOnly: false })];
const facts = { task: "job" as never, creator: "buyer" as never, acceptance: text, promptBytes: 0 };
/** The worker's view of a seller whose jobs run in the chosen room. */
async function seller(executor: Partial<EarnExecutor> = {}, chainNow = 1_000, checkExecutionReady: (() => Promise<void>) | null = async () => {}) {
  const select = room();
  const earn = new EarnHost({ dataDir: file("data"), chain: { clusterTime: async () => chainNow, clientFor: () => ({}), network: "sandbox" } as unknown as Chain,
    services: { resultUploader: () => ({ url: "agenc://local", fetch: vi.fn() }), fileLinkPrefix: "agenc://file/" } as unknown as MarketServices, log: vi.fn(), notify: vi.fn(),
    options: { ...earnOptions({ unlockSecret: "", ownerToken: "", earn: { liveRoom: live(), executor: {
      argv: [process.execPath, file("base"), "job", "room:{agent}", "{prompt}"], mode: "sandboxed", timeoutMs: 15 * MIN, isolatedJobRoom: true, jobRoom: true, reserveRevisionBudget: true, ...executor } } }),
      roomWork: () => ({}) as never, ...(checkExecutionReady && { checkExecutionReady }), chosenRoomEnabled: () => true } });
  hosts.push(earn);
  void earn.start({ agentId: "seller", signer: { address: "fixture" } as unknown as KeyPairSigner, minRewardLamports: 0n, solUsd: async () => 100 });
  await vi.waitFor(() => expect(seen.contexts.length).toBeGreaterThan(0));
  return { earn, select, ctx: seen.contexts.at(-1) as WorkerContext };
}
const cents = (entry: Entry, bytes = 0, calls = 1) => {
  const paid = entry.first.long && bytes > entry.first.long.above ? entry.first.long : entry.first;
  return Math.ceil((paid.baseTicks + paid.inputTicksPerByte * bytes) * calls / 100_000_000);
};

describe("what a job has to pay and how long it may take", () => {
  it.each(agents)("comes from the model chosen for %s", async agent => {
    choose(agent);
    const entry = host.agents[agent]!, { ctx, select } = await seller();
    expect(select()).toMatchObject({ agent: kind(agent), ready: true, model: { firstCall: entry.first, jobMs: entry.ms } });
    for (const [bytes, calls, acceptance] of [[0, 1, text], [4_000, 1, text], [4_000, 2, files], [150_000, 1, text]] as const) {
      const need = cents(entry, bytes, calls), job = { ...facts, promptBytes: bytes, acceptance };
      await expect(ctx.checkExecutionReady!({ ...job, firstRoundCents: need }), `${bytes} bytes, ${need} cents`).resolves.toBeTypeOf("function");
      if (need > 1) await expect(ctx.checkExecutionReady!({ ...job, firstRoundCents: need - 1 })).rejects.toMatchObject({ name: "ExecutorBudgetError" });
    }
    expect(ctx.jobTimeoutMs!()).toBe(entry.ms + 2 * MIN);
    // Another agent's model does not matter. This one's does, at once.
    const before = ctx.admissionGeneration!(), held = ctx.admissionGeneration!(true);
    change(agent === "grok" ? "dsh" : "grok", { ...host.agents.grok, ms: 14 * MIN });
    expect(ctx.admissionGeneration!()).toBe(before);
    change(agent, { ...entry, first: { baseTicks: 90_000_000_000, inputTicksPerByte: 0 }, ms: 60 * MIN });
    expect(ctx.admissionGeneration!()).not.toBe(before);
    expect(ctx.admissionGeneration!(true)).toBe(held);
    await expect(ctx.checkExecutionReady!({ ...facts, firstRoundCents: 899 })).rejects.toMatchObject({ name: "ExecutorBudgetError" });
    await expect(ctx.checkExecutionReady!({ ...facts, firstRoundCents: 900 })).resolves.toBeTypeOf("function");
    expect(ctx.jobTimeoutMs!()).toBe(62 * MIN);
  });

  it("holds a check that was made for another model to nothing", async () => {
    choose("claude-code");
    const { ctx } = await seller();
    const guard = await ctx.checkExecutionReady!({ ...facts, firstRoundCents: 200 }) as () => void;
    expect(guard).not.toThrow();
    change("claude-code", host.agents["pi-anthropic"]);
    expect(guard).toThrow("no longer selected");
  });

  it("takes the long price above its limit, and never a sum that is no whole number", () => {
    const price = { baseTicks: 100_000_000, inputTicksPerByte: 1_000, long: { above: 100_000, baseTicks: 200_000_000, inputTicksPerByte: 2_000 } };
    expect(firstCallFits(price, 2, 100_000)).toBe(true);
    expect(firstCallFits(price, 2, 100_001)).toBe(false);
    expect(firstCallFits(price, 5, 100_001)).toBe(true);
    expect(firstCallFits(price, 9, 100_001, 2)).toBe(true);
    expect(firstCallFits(price, 7, 100_001, 2)).toBe(false);
    for (const bad of [Number.NaN, -1, 1.5]) expect(firstCallFits(price, bad, 0)).toBe(false);
    expect(firstCallFits({ baseTicks: Number.MAX_SAFE_INTEGER, inputTicksPerByte: 1 }, 999_999_999, 1)).toBe(false);
  });

  it("is told to the job's program, with the delivery's time kept apart", async () => {
    choose("claude-code");
    const { ctx } = await seller({ argv: [process.execPath, file("base"), "job", "room:{agent}", "core", "{jobSeconds}", "{jobDeadline}", "{prompt}"] });
    const job = { creator: "buyer", deadline: 0n, rewardAmount: 100_000_000n, rewardMint: none(), operatorFeeBps: 0, referrerFeeBps: 0 };
    const run = async (task: object) => {
      const start = monotonicMs(), argv = await ctx.executorForTask!({ ...job, ...task } as never, "job" as never);
      return { seconds: Number(argv[5]), left: (Number(argv[6]!.replace("boot:", "")) - start) / 1000 };
    };
    // Opus at max effort: two hours for the model, two minutes for the rest. A second can pass before the program is told.
    const about = (seconds: number, whole: number) => { expect(seconds).toBeLessThanOrEqual(whole); expect(seconds).toBeGreaterThanOrEqual(whole - 2); };
    about((await run({})).seconds, 7_200);
    expect((await run({})).left).toBeCloseTo(7_320, -1);
    // Its deadline in 20 minutes: it ends there, and the model two minutes before it.
    const short = await run({ deadline: 2_200n });
    expect(short.left).toBeLessThanOrEqual(1_200);
    expect(short.seconds).toBeGreaterThan(1_060);
    expect(short.seconds).toBeLessThanOrEqual(1_080);
    // Hardly any time: half of it, never none.
    about((await run({ deadline: 1_061n })).seconds, 30);
    // Core has the time of its effort. Without one it has what the host gave its program.
    choose(null);
    expect(ctx.jobTimeoutMs!()).toBe(32 * MIN);
    writeFileSync(file("next"), JSON.stringify({ version: 1, agents: {} }));
    renameSync(file("next"), file("models"));
    expect(ctx.jobTimeoutMs!()).toBe(15 * MIN);
  });
});

// The host's Settings names the same amounts (agenc-desktop, `leastJobCents`): the first round holds the chosen effort, and for
// every agent but Claude Code and Codex each round of changes, a fifth of the pay, the least one.
it.each([["claude-code", 257], ["grok", 45], ["antigravity", 50], ["codex-api", 7], ["pi-anthropic", 4], ["dsh", 10]] as const)("offers a service of %s from %i cents on", async (agent, from) => {
  choose(agent);
  const { earn, ctx } = await seller(), fits = (modelCapCents: number) => earn.supportsService("seller", { modelCapCents, promptBytes: 0 });
  for (const more of [0, 1, 2, 3, 4, 5, 50, 5_000]) expect(fits(from + more), `${from + more}`).toBe(true);
  expect(fits(from - 1)).toBe(false);
  expect(earn.minimumPublicBudget("seller", 0, {})).toBe(from);
  const { firstRoundCents, laterRoundCents } = admissionRounds(from, true);
  await expect(ctx.checkExecutionReady!({ ...facts, firstRoundCents, laterRoundCents })).resolves.toBeTypeOf("function");
});

it("prices both reserved changes and file delivery, using the selected effort first", async () => {
  choose("grok");
  const first = { baseTicks: 60_000_000_000, inputTicksPerByte: 0 };
  change("grok", { ...host.agents.grok, first, least: first });
  const { earn } = await seller();
  for (const [work, minimum] of [
    [{ allowTextOnly: true }, 3000], [{ requiredFiles: ["answer.txt"] }, 6000], [{ allowTextOnly: false }, 6000],
  ] as const) {
    expect(earn.minimumPublicBudget("seller", 0, work)).toBe(minimum);
    expect(earn.supportsService("seller", { ...work, modelCapCents: minimum - 1 })).toBe(false);
    expect(earn.supportsService("seller", { ...work, modelCapCents: minimum })).toBe(true);
  }
  change("grok", { ...host.agents.grok, first, least: { ...first, baseTicks: 20_000_000_000 } });
  expect(earn.minimumPublicBudget("seller", 0, {})).toBe(1000);
  const unreserved = await seller({ reserveRevisionBudget: false });
  expect(unreserved.earn.minimumPublicBudget("seller", 0, {})).toBe(600);
  expect(unreserved.earn.minimumPublicBudget("seller", 0, { allowTextOnly: false })).toBe(1200);
});

describe("without a model that can be read", () => {
  const entry = host.agents["claude-code"]!;
  it.each([
    ["no file", () => rmSync(file("models"))],
    ["no JSON", () => writeFileSync(file("models"), "{")],
    ["another version", () => writeFileSync(file("models"), JSON.stringify({ ...host, version: 2 }))],
    ["more than it should say", () => writeFileSync(file("models"), JSON.stringify({ ...host, note: 1 }))],
    ["too much", () => writeFileSync(file("models"), written + " ".repeat(70_000))],
    ["a link", () => { renameSync(file("models"), file("elsewhere")); symlinkSync(file("elsewhere"), file("models")); }],
    ["a folder", () => { rmSync(file("models")); mkdirSync(file("models")); }],
    ["no entry", () => { const { "claude-code": _, ...others } = host.agents; writeFileSync(file("models"), JSON.stringify({ ...host, agents: others })); }],
    ["an agent to choose again", () => change("claude-code", null)],
    ["no price", () => change("claude-code", { ...entry, first: undefined })],
    ["a price of nothing", () => change("claude-code", { ...entry, first: { ...entry.first, baseTicks: 0 } })],
    ["half a tick", () => change("claude-code", { ...entry, first: { ...entry.first, inputTicksPerByte: 0.5 } })],
    ["a long price without a limit", () => change("claude-code", { ...entry, first: { ...entry.first, long: { baseTicks: 1, inputTicksPerByte: 1 } } })],
    ["no time", () => change("claude-code", { ...entry, ms: undefined })],
    ["a day", () => change("claude-code", { ...entry, ms: 24 * 60 * MIN })],
    ["no price for its changes", () => change("claude-code", { ...entry, least: null })],
    ["words of somebody else", () => change("claude-code", { ...entry, note: "x" })],
  ])("no job is taken: %s", async (_why, spoil) => {
    choose("claude-code");
    const { ctx, earn, select } = await seller();
    const guard = await ctx.checkExecutionReady!({ ...facts, firstRoundCents: 99_999 }) as () => void;
    spoil();
    expect(select().model).toBeUndefined();
    expect(guard).toThrow();
    await expect(ctx.checkExecutionReady!({ ...facts, firstRoundCents: 99_999 })).rejects.toThrow(CHOOSE_MODEL_AGAIN);
    expect(earn.knowsModel("seller")).toBe(false);
    expect(() => earn.minimumPublicBudget("seller", 0)).toThrow();
  });
});

describe("a job in hand", () => {
  /** The spend ledger of a claim, with what the wallet wrote when it took the job. */
  const claim = (words?: string) => {
    const ledger = file("ledger");
    mkdirSync(ledger, { recursive: true });
    if (words === undefined) rmSync(join(ledger, "model"), { force: true });
    else writeFileSync(join(ledger, "model"), words);
    return ledger;
  };

  it.each(["claude-code", "grok", "pi-openai", "codex-api"])("keeps its model's price and time after the seller chose another for %s", async agent => {
    choose(agent);
    const { ctx } = await seller();
    const words = ctx.claimModel!()!, entry = host.agents[agent]!, ledger = claim(words), need = cents(entry);
    expect(JSON.parse(words)).toEqual({ agent, ...entry });
    expect(claimPaidModel(ledger)).toEqual({ firstCall: entry.first, leastCall: entry.least, jobMs: entry.ms, entry: words });
    const guard = await ctx.checkExecutionReady!({ ...facts, ledger, firstRoundCents: need }) as () => void;
    change(agent, { ...entry, first: { baseTicks: 90_000_000_000, inputTicksPerByte: 0 }, ms: 60 * MIN });
    expect(guard).not.toThrow();
    await expect(ctx.checkExecutionReady!({ ...facts, ledger, firstRoundCents: need })).resolves.toBeTypeOf("function");
    await expect(ctx.checkExecutionReady!({ ...facts, firstRoundCents: need })).rejects.toMatchObject({ name: "ExecutorBudgetError" });
    expect(ctx.jobTimeoutMs!(ledger)).toBe(entry.ms + 2 * MIN);
    expect(ctx.jobTimeoutMs!()).toBe(62 * MIN);
    // A choice nobody can read stops the next job, not this one.
    writeFileSync(file("models"), "{");
    expect(guard).not.toThrow();
  });

  it.each(["claude-code", "grok", "antigravity", "pi-anthropic"])("needs for the buyer's changes only what the least effort of its model does, for %s", async agent => {
    choose(agent);
    const { ctx } = await seller();
    const entry = host.agents[agent]!, ledger = claim(ctx.claimModel!()), first = cents(entry), least = cents({ ...entry, first: entry.least });
    expect(least).toBeLessThan(first);
    // What the seller chose since is another model's price.
    change(agent, { ...entry, first: { baseTicks: 90_000_000_000, inputTicksPerByte: 0 }, least: { baseTicks: 80_000_000_000, inputTicksPerByte: 0 } });
    const changes = { ...facts, ledger, revision: true };
    await expect(ctx.checkExecutionReady!({ ...changes, firstRoundCents: least })).resolves.toBeTypeOf("function");
    await expect(ctx.checkExecutionReady!({ ...changes, firstRoundCents: least - 1 })).rejects.toMatchObject({ name: "ExecutorBudgetError" });
    const file = cents({ ...entry, first: entry.least }, 4_000, 2), delivers = { ...changes, promptBytes: 4_000, acceptance: files };
    await expect(ctx.checkExecutionReady!({ ...delivers, firstRoundCents: file })).resolves.toBeTypeOf("function");
    await expect(ctx.checkExecutionReady!({ ...delivers, firstRoundCents: file - 1 })).rejects.toMatchObject({ name: "ExecutorBudgetError" });
    // The first round has what the job was taken for.
    await expect(ctx.checkExecutionReady!({ ...facts, ledger, firstRoundCents: first - 1 })).rejects.toMatchObject({ name: "ExecutorBudgetError" });
    // A claim from before its record named the least effort: every round holds the chosen one.
    const { least: _, ...before } = entry;
    claim(JSON.stringify({ agent, ...before }));
    await expect(ctx.checkExecutionReady!({ ...changes, firstRoundCents: first })).resolves.toBeTypeOf("function");
    await expect(ctx.checkExecutionReady!({ ...changes, firstRoundCents: first - 1 })).rejects.toMatchObject({ name: "ExecutorBudgetError" });
  });

  it.each(["claude-code", "grok", "pi-anthropic"])("does the changes of a job that ran before claims named a model with the money set aside for them, for %s", async agent => {
    choose(agent);
    const { ctx } = await seller(), ledger = claim();
    // The host does such a round on the model this agent started with, whatever the seller chose since (`claimChoice`).
    for (const [name, words] of [["0", "30"], ["0.usage", JSON.stringify({ reservedCents: 30, costUsd: 0.1 })], ["0.counts", JSON.stringify({ tokens: 9, calls: 1 })]]) writeFileSync(join(ledger, name!), words!);
    change(agent, { ...host.agents[agent]!, first: { baseTicks: 90_000_000_000, inputTicksPerByte: 0 }, least: { baseTicks: 80_000_000_000, inputTicksPerByte: 0 } });
    const changes = { ...facts, ledger, revision: true, firstRoundCents: 10 };
    await expect(ctx.checkExecutionReady!(changes)).resolves.toBeTypeOf("function");
    // A choice nobody can read stops the next job, not this one.
    writeFileSync(file("models"), "{");
    await expect(ctx.checkExecutionReady!(changes)).resolves.toBeTypeOf("function");
    await expect(ctx.checkExecutionReady!({ ...facts, firstRoundCents: 99_999 })).rejects.toThrow(CHOOSE_MODEL_AGAIN);
  });

  it.each(["grok", "pi-openai"])("goes on when the seller chooses another model and the host takes its note about the last one away, for %s", async agent => {
    choose(agent);
    // Until when the host waits after the account did not have the chosen model. This one is long over, and the host leaves it.
    const note = file(".paid-agent-entitlement." + agent + "." + "a".repeat(64));
    writeFileSync(note, String(Date.now() - 60 * MIN));
    const { ctx, select } = await seller(), entry = host.agents[agent]!, ledger = claim(ctx.claimModel!()), need = cents(entry);
    expect(select().ready).toBe(true);
    const guard = await ctx.checkExecutionReady!({ ...facts, ledger, firstRoundCents: need }) as () => void, next = ctx.admissionGeneration!();
    // A job that a person picked is under way.
    const running = ctx.withChosenRoom!(async signal => { await new Promise(resolve => setTimeout(resolve, 200)); return signal.aborted ? "stopped" : "done"; });
    // Settings saves the choice, then removes the note (`savePaidModelChoice`, `unparkPaidEntitlement`).
    change(agent, { ...entry, ms: 60 * MIN });
    rmSync(note);
    expect(await running).toBe("done");
    expect(guard).not.toThrow();
    // The next job is another matter.
    expect(ctx.admissionGeneration!()).not.toBe(next);
  });

  it.each(["grok", "pi-openai"])("goes on when a check for the next one finds that the account does not have the model chosen since, for %s", async agent => {
    choose(agent);
    const { ctx, select } = await seller(), entry = host.agents[agent]!, ledger = claim(ctx.claimModel!()), need = cents(entry), hand = { ...facts, ledger, firstRoundCents: need };
    const guard = await ctx.checkExecutionReady!(hand) as () => void;
    const work = async (during: () => void) => {
      const running = ctx.withChosenRoom!(async signal => { await new Promise(resolve => setTimeout(resolve, 200)); return signal.aborted ? "stopped" : "done"; });
      during();
      return running.catch(() => "stopped");
    };
    change(agent, { ...entry, ms: 60 * MIN });
    // The host writes until when it asks the account no more (`parkPaidEntitlement`).
    expect(await work(() => writeFileSync(file(".paid-agent-entitlement." + agent + "." + "a".repeat(64)), String(Date.now() + 5 * MIN)))).toBe("done");
    expect(guard).not.toThrow();
    // Its next round starts too, for the buyer's changes.
    await expect(ctx.checkChosenRoom!()).resolves.toBeUndefined();
    await expect(ctx.checkExecutionReady!(hand)).resolves.toBeTypeOf("function");
    // No other job is taken meanwhile.
    expect(select().ready).toBe(false);
    await expect(ctx.checkExecutionReady!({ ...facts, firstRoundCents: 99_999 })).rejects.toThrow();
    // A login that its provider refused is no good for this one either.
    expect(await work(() => writeFileSync(file(".paid-agent-refused." + "a".repeat(64)), ""))).toBe("stopped");
    expect(guard).toThrow();
  });

  it.each(["grok", "codex-api"])("names its claim to the room's check, which goes by the claim's own model, for %s", async agent => {
    choose(agent);
    const check = file("check.mjs"), said = file("said"), words = () => { const argv = JSON.parse(readFileSync(said, "utf8")) as string[]; rmSync(said); return argv; };
    writeFileSync(check, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(said)}, JSON.stringify(process.argv.slice(2)));`);
    const { ctx } = await seller({ readiness: { argv: [process.execPath, check, "self-test", "/assets", "/rooms"] } }, 1_000, null);
    const ledger = claim(ctx.claimModel!()), firstRoundCents = cents(host.agents[agent]!);
    await ctx.checkExecutionReady!({ ...facts, firstRoundCents });
    expect(words()).toEqual(["self-test", "/assets", "/rooms", MODEL_ADMISSION, "admit", "external", "public"]);
    await ctx.checkExecutionReady!({ ...facts, ledger, firstRoundCents });
    expect(words()).toEqual(["self-test", "/assets", "/rooms", MODEL_ADMISSION, "claim:" + ledger, "admit", "external", "public"]);
    // Before a round of a picked job the worker asks twice. Only the second time it knows the claim, and that check counts.
    await ctx.checkChosenRoom!();
    expect(existsSync(said)).toBe(false);
  });

  it("goes by today's model when it is from before claims named one, and not at all when nobody can read its own", async () => {
    choose("claude-code");
    const { ctx } = await seller(), need = cents(host.agents["claude-code"]!);
    await expect(ctx.checkExecutionReady!({ ...facts, ledger: claim(), firstRoundCents: need })).resolves.toBeTypeOf("function");
    for (const words of ["", "{", "null", JSON.stringify({ agent: "claude-code" }), JSON.stringify(host.agents["claude-code"])]) {
      expect(claimPaidModel(claim(words)), words.slice(0, 30)).toBeNull();
      await expect(ctx.checkExecutionReady!({ ...facts, ledger: claim(words), firstRoundCents: 99_999 })).rejects.toThrow(CHOOSE_MODEL_AGAIN);
    }
  });
});

describe("a login that ends after an hour", () => {
  /** The host writes the envelope whole, in place of the one before. */
  const login = (minutes: number) => {
    writeFileSync(file("next"), JSON.stringify({ agent: "antigravity-business", version: "a".repeat(64), validUntil: Date.now() + minutes * MIN }));
    renameSync(file("next"), file("choice"));
  };
  const job = () => ({ ...facts, firstRoundCents: 5_000, laterRoundCents: [2_000, 2_000], loginThroughMs: Date.now() + 15 * MIN });

  it("is renewed by the room's check, also when it ended long ago", async () => {
    login(-60);
    const roomCheck = vi.fn(async () => login(60)), { ctx } = await seller({}, 1_000, roomCheck);
    expect(ctx.localExecutorReady!()).toBe(true);
    const generation = ctx.admissionGeneration!(), guard = await ctx.checkExecutionReady!(job()) as () => void;
    expect(roomCheck).toHaveBeenCalledOnce();
    expect(guard).not.toThrow();
    expect(ctx.admissionGeneration!()).toBe(generation);
  });

  it("is too short only when the check has brought no better one, and that is not held against the job", async () => {
    login(-60);
    let brings = 14;
    const { ctx } = await seller({}, 1_000, async () => login(brings));
    await expect(ctx.checkExecutionReady!(job())).rejects.toMatchObject({ name: "Error", message: "The login expires before this job can finish." });
    brings = 60;
    const guard = await ctx.checkExecutionReady!(job()) as () => void;
    // Between the check and the claim.
    login(14);
    expect(guard).toThrow("The login expires before this job can finish.");
  });
});

it("tells the room's check of every connected agent that this wallet knows the model's price", () => {
  const argv = ["/node", "/job-room.mjs", "self-test"], select = room();
  for (const agent of agents) {
    choose(agent);
    expect(admissionArgs(argv, select()), agent).toEqual([MODEL_ADMISSION]);
  }
  choose(null);
  expect(admissionArgs(argv, select())).toEqual([]);
  expect(admissionArgs(["/node", "/job-room.mjs", "peer-ready"], { ...select(), agent: "claude-code" })).toEqual([]);
});
