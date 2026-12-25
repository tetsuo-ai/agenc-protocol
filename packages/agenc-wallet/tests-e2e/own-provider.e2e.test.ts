// A payment, a hire and the sending of money on a person's own provider, while it has turned calls away or another program uses it, too:
// what somebody waits for goes before the wallet's own checks, and those go on by themselves.
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { JOBS, ownProviderWorld, STEPS, type Opened, type Step } from "./own-provider.js";

let made: Awaited<ReturnType<typeof ownProviderWorld>>, opened: Opened | undefined;
beforeAll(async () => {
  made = await ownProviderWorld();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
}, 240_000);
afterEach(async () => { await opened?.close(); opened = undefined; });
afterAll(() => { vi.useRealTimers(); });

/** The checks of the jobs meet a refusal. It has room again soon after. */
async function refusedOnce(w: Opened, asksToWait?: number) {
  Object.assign(w.own, { refuseNext: true, retryAfter: asksToWait });
  await w.checkRefused();
  await w.later(16_000);
}
const WHEN = {
  "while the wallet checks its jobs": async () => {},
  "after a refusal that asks for a minute": (w: Opened) => refusedOnce(w, 60),
  "after a refusal that names no time": (w: Opened) => refusedOnce(w),
  "while another program takes seven of its ten calls": async (w: Opened) => { w.own.others = 7; await w.later(60_000); },
} as const;

const rows = (["sending money", "paying for a delivery", "a hire"] as const).flatMap(step => (Object.keys(WHEN) as (keyof typeof WHEN)[]).map(when => [step, when] as const));
it.each(rows)("%s goes through within seconds %s", async (name: Step, when) => {
  const w = opened = await made.open();
  // The start is over, and the first full pass.
  await w.later(70_000);
  const step = STEPS[name](w);
  await WHEN[when](w);
  const price = await w.timed(step.price);
  expect(price).not.toHaveProperty("error");
  expect(price.seconds).toBeLessThan(5);
  // Somebody reads it. Without a pause before it, the yes comes in the moment when the checks of the jobs begin.
  if (when.startsWith("while")) await w.checksBegin(); else await w.later(1_000);
  const yes = await w.timed(() => step.yes((price as { value: string }).value));
  expect(yes, w.log.join("\n")).toMatchObject({ value: step.done });
  expect(yes.seconds).toBeLessThan(name === "a hire" ? 11 : 8);
  expect(price.refused + yes.refused).toBe(0);
  // The checks go on by themselves, and the window has its figures.
  const from = w.asked.length;
  await w.later(70_000);
  expect(w.asked.slice(from).filter(({ wait }) => wait === "poll").length).toBeGreaterThan(0);
  const { offline } = (await w.timed(() => w.app.call("overview", { fresh: true })) as unknown as { value: { offline: boolean } }).value;
  expect(offline).toBe(false);
  expect((await w.timed(() => w.app.call("jobs.list", { role: "buying", limit: 100 })) as unknown as { value: { jobs: unknown[] } }).value.jobs.length).toBeGreaterThanOrEqual(JOBS);
}, 120_000);
