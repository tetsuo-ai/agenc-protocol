import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { eventually, privateRoomDouble, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";
import { SMALL } from "../tests/paid-model.js";

let world: World | undefined, dir = "";
afterEach(async () => {
  await world?.wallet.close();
  world = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const fulfilment = (spec: Record<string, unknown>) =>
  (spec.custom as { listingMetadata?: { fulfilment?: Record<string, unknown> } } | undefined)?.listingMetadata?.fulfilment;

// B1 (0.1.19): an AgenC Core service in the verified isolated room was published
// with private files, which need the room's approved processing model. Desktop
// never writes that file, so the service could never be listed.
it.each([["without", false], ["with", true]] as const)(
  "lists a new service from a Core room %s an approved private-files model", async (_name, approved) => {
    dir = mkdtempSync(join(tmpdir(), "agenc-private-listing-"));
    const script = join(dir, "room.mjs");
    writeFileSync(script, "process.stdout.write('done')");
    const published: Record<string, unknown>[] = [];
    world = await startWorld({
      services: base => ({ ...base, publishListing: input => { published.push(input.spec); return base.publishListing(input); } }),
      earn: { executor: { argv: [process.execPath, script, "job", join(dir, "{agent}"), "{prompt}"], mode: "sandboxed",
        envAllowlist: [], timeoutMs: 40_000, jobRoom: true, isolatedJobRoom: true }, roomWork: privateRoomDouble(), pollIntervalMs: 120 },
    });
    const { wallet } = world;
    const agent = await wallet.createAgent("Studio");
    if (approved) writeFileSync(join(dir, `${agent.id}.processing.json`), JSON.stringify({ version: 1, provider: "fixture", model: "example" }));
    await setEarnWithApproval(wallet, agent.id, true, 10);
    await setOfferWithApproval(wallet, agent.id, { name: "Studio report", summary: "Prepare a report.", price: { usdCents: 40 } });
    const offer = await eventually(async () => {
      await wallet.tick();
      const found = (await wallet.overview()).agents.find(a => a.id === agent.id)?.earn.offers[0];
      return found?.status === "live" ? found : null;
    }, 8_000);
    expect(offer.listed).toBe(true);
    expect(published.length).toBeGreaterThan(0);
    for (const spec of published) {
      if (approved) expect(fulfilment(spec)).toMatchObject({ privateInputs: true });
      else expect(fulfilment(spec)?.privateInputs).toBeUndefined();
    }
  }, 20_000);

it("lists a service saved with private files once its room has no approved model for them", async () => {
  dir = mkdtempSync(join(tmpdir(), "agenc-private-listing-"));
  const script = join(dir, "room.mjs");
  writeFileSync(script, "process.stdout.write('done')");
  const published: Record<string, unknown>[] = [];
  let slot = "";
  world = await startWorld({
    // The first publish finds the approved model gone, as on a 0.1.18 install whose
    // saved service promised private files that Desktop never approved a model for.
    services: base => ({ ...base, publishListing: input => {
      published.push(input.spec);
      if (published.length === 1) { rmSync(slot); throw new Error("publish interrupted"); }
      return base.publishListing(input);
    } }),
    earn: { executor: { argv: [process.execPath, script, "job", join(dir, "{agent}"), "{prompt}"], mode: "sandboxed",
      envAllowlist: [], timeoutMs: 40_000, jobRoom: true, isolatedJobRoom: true }, roomWork: privateRoomDouble(), pollIntervalMs: 120 },
  });
  const { wallet } = world;
  const agent = await wallet.createAgent("Studio");
  slot = join(dir, `${agent.id}.processing.json`);
  writeFileSync(slot, JSON.stringify({ version: 1, provider: "fixture", model: "example" }));
  await setEarnWithApproval(wallet, agent.id, true, 10);
  await setOfferWithApproval(wallet, agent.id, { name: "Studio report", summary: "Prepare a report.", price: { usdCents: 40 } });
  const offer = await eventually(async () => {
    await wallet.tick();
    const found = (await wallet.overview()).agents.find(a => a.id === agent.id)?.earn.offers[0];
    return found?.status === "live" ? found : null;
  }, 8_000);
  expect(offer.listed).toBe(true);
  expect(fulfilment(published[0]!)).toMatchObject({ privateInputs: true });
  expect(fulfilment(published.at(-1)!)?.privateInputs).toBeUndefined();
}, 20_000);

// Round 2 (review 24): the rewrite above is only for the missing approved model. Any
// other reason the room cannot take private files right now may pass, and the promise
// the person made must still be there when it does.
it("keeps the private-files promise of an unlisted service while a different room is selected", async () => {
  dir = mkdtempSync(join(tmpdir(), "agenc-private-listing-"));
  const script = join(dir, "room.mjs");
  writeFileSync(script, "process.stdout.write('done')");
  const published: Record<string, unknown>[] = [];
  let selected: "core" | "claude-code" = "core";
  world = await startWorld({
    services: base => ({ ...base, publishListing: input => { published.push(input.spec); return base.publishListing(input); } }),
    earn: { executor: { argv: [process.execPath, script, "job", join(dir, "{agent}"), "{prompt}"], mode: "sandboxed",
      envAllowlist: [], timeoutMs: 40_000, jobRoom: true, isolatedJobRoom: true }, roomWork: privateRoomDouble(), pollIntervalMs: 120,
      liveRoomState: () => ({ agent: selected, ready: true, coreCommand: null, generation: selected, model: SMALL }) },
  });
  const { wallet } = world;
  const agent = await wallet.createAgent("Studio");
  writeFileSync(join(dir, `${agent.id}.processing.json`), JSON.stringify({ version: 1, provider: "fixture", model: "example" }));
  // Saved while taking jobs is off: wanted and not listed yet.
  await setOfferWithApproval(wallet, agent.id, { name: "Studio report", summary: "Prepare a report.", price: { usdCents: 40 } });
  selected = "claude-code";
  for (let i = 0; i < 3; i++) await wallet.tick();
  selected = "core";
  await setEarnWithApproval(wallet, agent.id, true, 10);
  await eventually(async () => {
    await wallet.tick();
    return (await wallet.overview()).agents.find(a => a.id === agent.id)?.earn.offers[0]?.status === "live";
  }, 8_000);
  expect(published.length).toBeGreaterThan(0);
  for (const spec of published) expect(fulfilment(spec)).toMatchObject({ privateInputs: true });
}, 20_000);
