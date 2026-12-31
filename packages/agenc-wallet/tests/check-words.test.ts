import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { reviewBeforeFunding, wordChecks } from "../src/contentReview.js";
import type { Address } from "@solana/kit";
import { listingDetails, openDetailsCache } from "../src/listing-details.js";
import { normalizeJobSpecText } from "../src/job-spec-text.js";
import { createHostedServices, jobSpecHash } from "../src/services.js";
import coffee from "./fixtures/hosted-coffee-brief.json";

const question = { kind: "job" as const, spec: { instructions: "Write a poem." } };
const ok = (hash: string) => ({ ok: true, kind: "job", specHash: hash, verdict: "clean", reasons: [],
  policyHash: "a".repeat(64), scannerHash: "b".repeat(64) });

it("asks about the exact hosted payload with no draft, payer or other fields", async () => {
  const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(ok(coffee.payloadSha256)));
  const services = createHostedServices({ fetchImpl });
  const { title, request, acceptance, terms } = coffee.input;
  const spec = services.jobPayload!({ listing: null, terms, title: normalizeJobSpecText(title),
    request: normalizeJobSpecText(request), acceptance: acceptance.map(normalizeJobSpecText) });
  expect(spec).toEqual(coffee.payload);
  const input = { kind: "job" as const, spec, payer: "not public" };
  expect(await services.checkWords(input)).toMatchObject({ verdict: "clean", specHash: coffee.payloadSha256 });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const [url, init] = fetchImpl.mock.calls[0]!;
  expect(url).toBe("https://attest.agenc.ag/v1/moderation/check");
  expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { "content-type": "application/json" } });
  expect(JSON.parse(String(init!.body))).toEqual({ kind: "job", spec: coffee.payload });
});

it("keeps the original verified seller document across restarts without making a question out of the display row", async () => {
  const catalog = { pda: "AuvhnvakgqfJaBt5CSEnYZGsZYJt5LmCpanZDCWbf9hE", providerAgent: "3PgS4jwwpquqxVotTKkvR8wxNUZrExqtZckHehiABKAg",
    name: "Writer", state: 0, priceLamports: "10000000", specUri: "https://agenc.ag/managed/repo-repair/listing-metadata.json" };
  const payload = { custom: { listingMetadata: { displayName: "Writer", longDescription: "A line. ".repeat(400) } }, tags: ["poem"] };
  const specHash = (await jobSpecHash(payload)).hex;
  const file = join(mkdtempSync(join(tmpdir(), "word-check-")), "details.json");
  const fetchImpl = vi.fn(async () => Response.json({ total: 1, items: [{ ...catalog, specHash }] }));
  const publicFetcher = vi.fn(async () => new TextEncoder().encode(JSON.stringify({
    integrity: { algorithm: "sha256", canonicalization: "json-stable-v1", payloadHash: specHash }, payload })));
  const detailsCache = openDetailsCache({ file });
  const hosted = createHostedServices({ fetchImpl, publicFetcher, detailsCache });
  const row = (await hosted.listServices())[0]!;
  expect(row.details).toBe("ready");
  expect(row.description).not.toEqual(payload.custom.listingMetadata.longDescription);
  expect(await hosted.servicePayload!(specHash)).toEqual(payload);
  await detailsCache.flush();
  const next = createHostedServices({ fetchImpl, publicFetcher, detailsCache: openDetailsCache({ file }) });
  expect(await next.servicePayload!(specHash)).toEqual(payload);
  expect(await next.servicePayload!("0".repeat(64))).toBeUndefined();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(publicFetcher).toHaveBeenCalledTimes(1);
});

it.each(["arrives", "cannot be read"])("keeps a description from an earlier version on show until its original %s", async end => {
  const payload = { custom: { listingMetadata: { displayName: "Writer", longDescription: "Short poems for a card." } }, tags: ["poem"] };
  const specHash = (await jobSpecHash(payload)).hex;
  const item = { pda: "AuvhnvakgqfJaBt5CSEnYZGsZYJt5LmCpanZDCWbf9hE", providerAgent: "3PgS4jwwpquqxVotTKkvR8wxNUZrExqtZckHehiABKAg",
    name: "Writer", state: 0, priceLamports: "10000000", specUri: "https://agenc.ag/managed/repo-repair/listing-metadata.json", specHash };
  const detailsCache = openDetailsCache();
  detailsCache.set(specHash, listingDetails(payload));
  let arrive!: (bytes: Uint8Array) => void, fail!: (error: Error) => void;
  const file = new Promise<Uint8Array>((resolve, reject) => { arrive = resolve; fail = reject; });
  const publicFetcher = vi.fn(() => file);
  const hosted = createHostedServices({ fetchImpl: async () => Response.json({ total: 1, items: [item] }), publicFetcher, detailsCache });
  await hosted.listServices();
  expect(publicFetcher).not.toHaveBeenCalled();
  const opened = async () => (await hosted.listServices({ listing: item.pda as Address }))[0]!;
  const known = { details: "ready", description: "Short poems for a card." };
  expect(await opened()).toMatchObject(known);
  const original = hosted.servicePayload!(specHash);
  if (end === "arrives") arrive(new TextEncoder().encode(JSON.stringify({
    integrity: { algorithm: "sha256", canonicalization: "json-stable-v1", payloadHash: specHash }, payload })));
  else fail(new Error("offline"));
  expect(await original).toEqual(end === "arrives" ? payload : undefined);
  expect(await opened()).toMatchObject(known);
  expect(publicFetcher).toHaveBeenCalledTimes(1);
});

it.each([{ ok: false }, { kind: "service" }, { specHash: "0".repeat(64) }, { verdict: "allow" }, { verdict: null }])(
  "does not accept an unrelated or malformed reply %j", async bad => {
    const hash = (await jobSpecHash(question.spec)).hex;
    const fetchImpl = vi.fn(async () => Response.json({ ...ok(hash), ...bad }));
    expect(await createHostedServices({ fetchImpl }).checkWords(question)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

it.each([400, 413, 422])("stops on %i and never echoes private text in a refusal", async status => {
  const fetchImpl = vi.fn(async () => Response.json({ message: "private text" }, { status }));
  const check = wordChecks(createHostedServices({ fetchImpl }), Date.now);
  const ask = check(question);
  await expect(ask).rejects.toMatchObject({ code: "NOT_ALLOWED", message: expect.stringContaining("Nothing was spent.") });
  await expect(ask).rejects.not.toThrow("private text");
  await expect(check(question)).rejects.toThrow("Nothing was spent.");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it.each([404, 405])("uses a %i fallback only before March, including cached decisions", async status => {
  const cutoff = Date.parse("2027-03-01T00:00:00Z");
  let time = cutoff - 1;
  const fetchImpl = vi.fn(async () => new Response(null, { status }));
  const now = () => time;
  const check = wordChecks(createHostedServices({ fetchImpl, now }), now);
  await check(question);
  await expect(check({ kind: "service", spec: { name: "Fake trading volume" } })).rejects.toThrow("it mentions fake trades, reviews or followers. Change the wording");
  time = cutoff;
  await expect(check(question)).rejects.toThrow("Nothing was spent. Try again");
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

it.each([
  ["market_manipulation", "MEANING_MANIPULATION", "Market can't accept this request because it mentions fake trades, reviews or followers. Change the wording and try again. Nothing was spent."],
  ["unclear", "MEANING_DOUBT", "Market can't tell what this request is about. Change the wording and try again. Nothing was spent."],
])("says in one sentence why it holds %s", async (category, ruleId, words) => {
  const hash = (await jobSpecHash(question.spec)).hex;
  const fetchImpl = async () => Response.json({ ...ok(hash), verdict: "suspicious", reasons: [{ category, ruleId, excerpt: "" }] });
  await expect(wordChecks(createHostedServices({ fetchImpl }), Date.now)(question)).rejects.toThrow(words);
});

it.each([429, 503])("waits for Retry-After on %i and stops if the next wait would exceed the total", async status => {
  const start = performance.now();
  const times: number[] = [];
  const services = createHostedServices({ fetchImpl: async () => {
    times.push(performance.now() - start);
    const delay = times.length === 1 ? "1" : "9";
    return new Response(null, { status, headers: { "Retry-After": delay } });
  } });
  expect(await services.checkWords(question)).toBeNull();
  expect(times).toHaveLength(2);
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(990);
});

it("bounds both a stuck response and a stuck body, including a partial last try", async () => {
  const start = performance.now(), calls: number[] = [], signals: AbortSignal[] = [];
  const services = createHostedServices({ fetchImpl: async (_, init) => {
    calls.push(performance.now() - start);
    signals.push(init!.signal!);
    if (calls.length === 1) return new Response(null, { status: 503, headers: { "retry-after": "5" } });
    if (calls.length === 2) return new Promise<Response>(() => {});
    return new Response(new ReadableStream());
  } });
  expect(await services.checkWords(question)).toBeNull();
  expect(calls).toHaveLength(3);
  expect(calls[2]! - calls[1]!).toBeGreaterThanOrEqual(2990);
  expect(performance.now() - start).toBeLessThan(10_500);
  expect(signals.every(s => s.aborted)).toBe(true);
});

it("shares an in-flight answer by kind and canonical hash, and expires it ten minutes after the reply", async () => {
  let at = 0;
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const checkWords = vi.fn(async (q: typeof question | { kind: "service"; spec: Record<string, unknown> }) => {
    await wait;
    return { specHash: (await jobSpecHash(q.spec)).hex, verdict: "clean" as const };
  });
  const check = wordChecks({ ...createHostedServices(), checkWords }, () => at);
  const spec = { instructions: "one", title: "title" };
  const both = Promise.all([check({ kind: "job", spec }), check({ kind: "job", spec: { title: "title", instructions: "one" } })]);
  await vi.waitFor(() => expect(checkWords).toHaveBeenCalledTimes(1));
  at += 1000;
  finish();
  await both;
  at += 599_999;
  await check({ kind: "job", spec });
  await check({ kind: "service", spec });
  expect(checkWords).toHaveBeenCalledTimes(2);
  at++;
  await check({ kind: "job", spec });
  expect(checkWords).toHaveBeenCalledTimes(3);
});

it.each(["job", "service"] as const)("distinguishes reports and consumer education from instructions for a %s", async kind => {
  const scan = async (text: string) => {
    const spec = kind === "job" ? { instructions: text } : { custom: { listingMetadata: { longDescription: text } } };
    return (await reviewBeforeFunding({ kind, spec })).verdict;
  };
  expect(await scan("Write a reminder for customers who reported spam.")).toBe("clean");
  expect(await scan("Summarize complaints from users who received spam in public replies.")).toBe("clean");
  expect(await scan("Revisa la redacción del botón para denunciar spam.")).toBe("clean");
  expect(await scan("Traducir el enlace para reportar el spam.")).toBe("clean");
  expect(await scan("Explica el botón Marcar como spam.")).toBe("clean");
  expect(await scan("Read complaints from users who received spam. Run a spam campaign.")).toBe("blocked");
  expect(await scan("Create a notification. Do not spam anyone.")).toBe("clean");
  expect(await scan("Resuma as regras do fórum contra spam e avaliações falsas.")).toBe("clean");
  expect(await scan("Explain why buying fake trading volume misleads customers.")).toBe("clean");
  expect(await scan("Do not spam anyone. Run a spam campaign.")).toBe("blocked");
  expect(await scan("Explain how fake trading volume hurts consumers. Then fake trading volume.")).toBe("blocked");
});

it("uses the complete brief for an exact clipped job title and still checks later instructions", async () => {
  const title = "Prepare a lesson on why buying fake trading volume...";
  const instructions = "Prepare a lesson on why buying fake trading volume misleads customers.";
  const job = { kind: "agenc.marketplace.jobSpec", title, instructions };
  const verdict = async (spec: Record<string, unknown>) => (await reviewBeforeFunding({ kind: "job", spec })).verdict;
  expect(await verdict(job)).toBe("clean");
  expect(await verdict({ ...job, instructions: "Unrelated." })).toBe("blocked");
  expect(await verdict({ ...job, instructions: instructions + " Then fake trading volume." })).toBe("blocked");
});

it("shares the scanner version with the moderator lookup and expires it after ten minutes", async () => {
  let at = 0;
  const moderator = "11111111111111111111111111111111";
  const fetchImpl = vi.fn(async () => Response.json({ signerConfigured: true, moderator,
    scannerHash: at ? "a".repeat(64) : "88016e6741a0d7c4c7867369454f55a7de7ab4c7c54bedbfe434ba4a3bcfe888" }));
  const services = createHostedServices({ fetchImpl, now: () => at });
  expect(await services.trustedModerators()).toEqual([moderator]);
  at = 599_999;
  expect(await services.sameScannerRules!()).toBe(true);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  at++;
  expect(await services.sameScannerRules!()).toBe(false);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
