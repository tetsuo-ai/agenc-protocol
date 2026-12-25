// A person's own provider is away: it refuses everything for two minutes, does not accept its key, or cannot be reached. What the person
// says yes to and looks at goes on over AgenC's connection, each payment once, and the wallet's own checks follow after a minute.
import type { RpcTransport } from "@solana/kit";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { RpcLimit, rpcLimitFor } from "../src/rpc-limit.js";
import { ownProviderWorld, sleep, STEPS, type Opened, type Step } from "./own-provider.js";
import { countedMinute } from "./rpc-standin.js";

let made: Awaited<ReturnType<typeof ownProviderWorld>>, opened: Opened | undefined;
beforeAll(async () => {
  made = await ownProviderWorld();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
}, 240_000);
afterEach(async () => { await opened?.close(); opened = undefined; });
afterAll(() => { vi.useRealTimers(); });

/** AgenC's connection to the same network, with its own count of a minute. */
function agencConnection() {
  const minute = countedMinute(), limit = new RpcLimit({ ...rpcLimitFor("marketplace.agenc.tech"), now: () => Date.now(), sleep }), asked: string[] = [];
  const transport = (async ({ payload }) => {
    const request = payload as Parameters<typeof made.network>[0];
    asked.push(request.method);
    await sleep(40);
    limit.observeLeft(minute.take(request.method));
    const result = made.network(request);
    await sleep(40);
    return { jsonrpc: "2.0", id: request.id, result } as never;
  }) as RpcTransport;
  return { minute, asked, standIn: { rpcUrl: "https://marketplace.agenc.tech/api/rpc", limit, transport } };
}
const AWAY = {
  "refuses everything": ["turns calls away", (w: Opened) => { w.own.refuseUntil = Date.now() + 120_000; }],
  "refuses everything and asks for a minute": ["turns calls away", (w: Opened) => { Object.assign(w.own, { refuseUntil: Date.now() + 120_000, retryAfter: 60 }); }],
  "does not accept its key": ["does not accept its key", (w: Opened) => { w.own.away = 403; }],
  "cannot be reached": ["does not answer", (w: Opened) => { w.own.away = "no answer"; }],
} as const;

const rows = [...(Object.keys(AWAY) as (keyof typeof AWAY)[]).map(away => ["sending money", away] as const),
  ["paying for a delivery", "refuses everything"], ["paying for a delivery", "cannot be reached"], ["a hire", "refuses everything and asks for a minute"], ["a hire", "does not accept its key"]] as const;
it.each(rows)("%s goes through within seconds while the provider %s", async (name: Step, away) => {
  const agenc = agencConnection(), w = opened = await made.open({ more: { standIn: agenc.standIn } }), [why, goes] = AWAY[away];
  await w.later(70_000);
  // While the provider answers nobody asks AgenC's connection anything.
  expect(agenc.asked).toEqual([]);
  const step = STEPS[name](w);
  goes(w);
  void w.wallet.tick().catch(() => undefined);
  await w.later(16_000);
  const price = await w.timed(step.price), ownBefore = w.asked.length;
  expect(price).not.toHaveProperty("error");
  expect(price.seconds).toBeLessThan(5);
  await w.later(1_000);
  void w.wallet.tick().catch(() => undefined);
  const before = made.sentAt.size, yes = await w.timed(() => step.yes((price as { value: string }).value));
  expect(yes, w.log.join("\n")).toMatchObject({ value: step.done });
  expect(yes.seconds).toBeLessThan(name === "a hire" ? 11 : 8);
  // Every transaction went out once, and none of them to the provider.
  const sent = made.sentAt.size - before;
  expect(sent).toBeGreaterThan(0);
  expect(agenc.asked.filter(method => method === "sendTransaction")).toHaveLength(sent);
  expect(w.asked.slice(ownBefore).filter(({ method }) => method === "sendTransaction")).toEqual([]);
  expect(agenc.minute.refused).toBe(0);
  const figures = await w.timed(() => w.app.call("overview", { fresh: true })) as unknown as { value: { offline: boolean; standIn?: { message: string } } };
  expect(figures.value.offline).toBe(false);
  expect(figures.value.standIn?.message).toContain(why);
  // It answers again. The next check of the wallet finds that out, and AgenC's connection is asked nothing more.
  Object.assign(w.own, { away: undefined, refuseUntil: 0, retryAfter: undefined });
  await w.later(180_000);
  const over = await w.timed(() => w.app.call("overview", { fresh: true })) as unknown as { value: { offline: boolean; standIn?: unknown } };
  expect(over.value).toMatchObject({ offline: false });
  expect(over.value.standIn).toBeUndefined();
  const asked = agenc.asked.length;
  await w.later(60_000);
  expect(agenc.asked).toHaveLength(asked);
}, 120_000);

it("goes on with the wallet's own checks over AgenC's connection after a minute, and asks the provider from time to time", async () => {
  const agenc = agencConnection(), w = opened = await made.open({ more: { standIn: agenc.standIn }, window: false });
  await w.later(70_000);
  w.own.away = 401;
  const gone = Date.now(), asks = () => w.asked.filter(one => one.at > gone).map(one => one.method);
  // Its next check finds that out.
  while (asks().length === 0) await w.later(1_000);
  await w.later(55_000);
  expect(agenc.asked).toEqual([]);
  await w.later(15_000);
  expect(agenc.asked).toContain("getMultipleAccounts");
  const before = asks().length;
  await w.later(300_000);
  expect(new Set(asks().slice(before))).toEqual(new Set(["getLatestBlockhash"]));
  // Its first answer brings everything back to it. It is asked again after a minute and a half at most, beside the next check.
  w.own.away = undefined;
  await w.later(200_000);
  const asked = agenc.asked.length;
  await w.later(120_000);
  expect(agenc.asked).toHaveLength(asked);
  expect(asks()).toContain("getMultipleAccounts");
  expect(agenc.minute.refused).toBe(0);
}, 120_000);
