// Sending money on a person's own provider, whatever happens to the call that carries it: it moves once or stays where it is, every copy
// of it is the same signed transaction, and the answer to the person is never "failed" while it can still arrive.
import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError } from "@solana/kit";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { withBlocks } from "./agenc-away.js";
import { ownProviderWorld, STEPS, type Opened } from "./own-provider.js";
import { usdcOf } from "./usdc-seed.js";

let made: Awaited<ReturnType<typeof ownProviderWorld>>, opened: Opened | undefined;
beforeAll(async () => {
  made = await ownProviderWorld(0, { jobs: 5 });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
}, 240_000);
afterEach(async () => { await opened?.close(); opened = undefined; made.pace.confirmedAfterMs = 900; });
afterAll(() => { vi.useRealTimers(); });

const UNITS = 300_000n;
const turnedAway = (seconds: number) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "No", headers: new Headers({ "retry-after": String(seconds) }) } as never);
/** What the how manieth send meets, as it comes in or when the network has `taken` it. */
type Meets = (n: number, taken: boolean, w: Opened) => Error | undefined;

/** Somebody sends 0.30 USDC and looks what became of it, as the app does. `reads`: how long they look at the price before the yes. */
async function sends(meets: Meets, reads = 0) {
  const w = opened = await made.open({ network: withBlocks(made) }), step = STEPS["sending money"](w);
  await w.later(70_000);
  const { address } = (await w.timed(() => w.app.call("overview", {})) as unknown as { value: { agents: { id: string; address: string }[] } }).value.agents.find(agent => agent.id === w.agentId)!;
  const before = await usdcOf(made.world.sandbox, address), moved = async () => await usdcOf(made.world.sandbox, address) - before;
  const { value: id } = await w.timed(step.price) as { value: string }, from = w.asked.length;
  await w.later(reads);
  let n = 0;
  w.own.meets = (method, taken) => method === "sendTransaction" ? meets(taken ? n : ++n, taken, w) : undefined;
  const answers = [await w.timed(() => step.yes(id)) as { value?: string; error?: Error; seconds: number }];
  const said = answers[0]!.seconds;
  while (answers.at(-1)!.value === "pending" && answers.length < 120) {
    await w.later(2_000);
    answers.push(await w.timed(async () => (await w.app.call("wallet.operationOutcome", { id }))!.state));
  }
  const copies = w.asked.slice(from).filter(call => call.method === "sendTransaction").map(call => call.wire);
  return { w, id, said, copies, moved, states: answers.map(answer => answer.value ?? answer.error?.message) };
}

it.each<[string, Meets, number, number]>([
  ["the provider turns it away twice", (n, taken) => !taken && n <= 2 ? turnedAway(5) : undefined, 3, 20],
  ["its answer is lost", (n, taken) => taken && n === 1 ? new Error("socket hang up") : undefined, 1, 8],
  ["the provider says no although the network has it", (n, taken) => taken && n === 1 ? turnedAway(1) : undefined, 1, 8],
  ["the provider is gone for half a minute after it", (n, taken, w) => {
    if (!taken || n > 1) return undefined;
    w.own.away = "no answer";
    setTimeout(() => { w.own.away = undefined; }, 30_000);
    return new Error("socket hang up");
  }, 1, 50],
])("moves the money once when %s", async (_name, meets, sent, within) => {
  const { w, copies, moved, said, states } = await sends(meets);
  expect(states, w.log.join("\n")).toEqual(["confirmed"]);
  expect(said).toBeLessThan(within);
  expect(copies.length).toBeGreaterThanOrEqual(sent);
  expect(new Set(copies).size).toBe(1);
  expect(await moved()).toBe(UNITS);
  // Nothing of it comes later.
  await w.later(180_000);
  expect(await moved()).toBe(UNITS);
}, 60_000);

it("does not say that it failed while the network shows it late, also when its time is over", async () => {
  made.pace.confirmedAfterMs = 75_000;
  const { w, copies, moved, states } = await sends(() => undefined);
  expect(states, w.log.join("\n")).not.toContain("failed");
  expect(states.at(-1)).toBe("confirmed");
  expect(new Set(copies).size).toBe(1);
  expect(await moved()).toBe(UNITS);
}, 60_000);

it("sends nothing any more when the price has run out while the provider turned it away, and the money stays", async () => {
  // A price holds for two minutes. The provider asks for more than what is left of them.
  const { w, copies, moved, states, id } = await sends(() => turnedAway(15), 110_000);
  expect(copies).toHaveLength(1);
  expect(states.at(-1), w.log.join("\n")).toBe("failed");
  w.own.meets = undefined;
  await w.later(180_000);
  expect(await moved()).toBe(0n);
  // The same yes again changes nothing. A new price does.
  expect(await w.timed(() => STEPS["sending money"](w).yes(id))).toMatchObject({ value: "failed" });
  expect(await moved()).toBe(0n);
  const step = STEPS["sending money"](w), price = await w.timed(step.price) as { value: string };
  expect(await w.timed(() => step.yes(price.value))).toMatchObject({ value: "confirmed" });
  expect(await moved()).toBe(UNITS);
}, 60_000);
