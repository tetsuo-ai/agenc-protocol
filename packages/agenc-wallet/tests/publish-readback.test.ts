// publishReviewBytes: upload first, then a short bounded read-back (0.1.30).
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobSpecError, JobSpecUnreachableError } from "@tetsuo-ai/agenc-worker";
import { publishReviewFiles } from "../src/review.js";
import {
  createHostedServices,
  newReadBackBudget,
  readTimeoutMs,
  publishReviewBytes,
  sha256Hex,
  type MarketServices,
} from "../src/services.js";
import { generateKeyPairSigner } from "@solana/kit";

const bytes = new TextEncoder().encode("evidence");
const hash = sha256Hex(bytes);
const WORDS = "The published evidence could not be read back. Try again.";
const BASE = "https://store.test";

/** A store stand-in: `reads` are what fetchFile answers in turn (the last one repeats). */
function fake(reads: Array<Uint8Array | null>, upload: () => Response | Promise<Response>) {
  const calls: string[] = [];
  let n = 0;
  const services = {
    resultUploader: () => ({
      url: `${BASE}/upload`,
      fetch: async () => { calls.push("post"); return upload(); },
    }),
    fetchFile: async () => { calls.push("get"); return reads[Math.min(n++, reads.length - 1)] ?? null; },
  } as unknown as MarketServices;
  return { services, calls };
}
const ok = () => new Response("{}", { status: 200 });
const confirmed = () => new Response("{}", { status: 200, headers: { "x-agenc-store-confirmed": "1" } });
const post = (f: ReturnType<typeof fake>, log: (l: string) => void = () => {}) =>
  publishReviewBytes(f.services, {} as never, bytes, { log });

describe("publishReviewBytes", () => {
  afterEach(() => vi.useRealTimers());

  it("uploads before any read of the public address", async () => {
    const f = fake([bytes], ok);
    await post(f);
    expect(f.calls).toEqual(["post", "get"]);
  });

  it("passes when the store answers 404 twice and then the bytes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake([null, null, bytes], ok);
    const run = post(f);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(run).resolves.toBe(hash);
    expect(f.calls).toEqual(["post", "get", "get", "get"]);
  });

  it("without the store's confirmation fails with the same error when the file is never served", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake([null], ok);
    const caught = post(f).catch((error: unknown) => error as Error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(((await caught) as Error).message).toBe(WORDS);
    expect(f.calls.filter(c => c === "get")).toHaveLength(4);
    expect(f.calls.filter(c => c === "post")).toHaveLength(1);
  });

  it("goes on, in under 10 s and with one log line, when the store confirmed and keeps a cached 404", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake([null], confirmed);
    const lines: string[] = [];
    const run = post(f, line => lines.push(line));
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(run).resolves.toBe(hash);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/store confirmed the upload/);
    expect(f.calls.filter(c => c === "post")).toHaveLength(1);
  });

  it("fails at once on other bytes, even when the store confirmed", async () => {
    const f = fake([new TextEncoder().encode("other")], confirmed);
    await expect(post(f)).rejects.toThrow(WORDS);
    expect(f.calls).toEqual(["post", "get"]);
  });

  it("when the upload fails and the store has exactly these bytes, passes", async () => {
    const f = fake([bytes], () => new Response(null, { status: 503 }));
    await expect(post(f)).resolves.toBe(hash);
    expect(f.calls).toEqual(["post", "get"]);
  });

  it("when the upload fails and the store does not have them, fails with today's error", async () => {
    const f = fake([null], () => new Response(null, { status: 503 }));
    await expect(post(f)).rejects.toThrow(WORDS);
    expect(f.calls).toEqual(["post", "get"]);
    const other = fake([new TextEncoder().encode("other")], () => new Response(null, { status: 503 }));
    await expect(post(other)).rejects.toThrow(WORDS);
  });

  it("when the upload throws and the store does not have the bytes, rethrows that error", async () => {
    const f = fake([null], () => { throw new Error("offline"); });
    await expect(post(f)).rejects.toThrow("offline");
    const g = fake([bytes], () => { throw new Error("offline"); });
    await expect(post(g)).resolves.toBe(hash);
  });
});

/** Only the store and retry waits use timers. Leave the clock still while the signer works. */
async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  const tracked = promise.finally(() => { done = true; });
  tracked.catch(() => {});
  for (let i = 0; i < 5000 && !done; i += 1) {
    await pause(2);
    if (!done && vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync();
  }
  return tracked;
}

describe("the hosted upload route's answer", () => {
  afterEach(() => vi.useRealTimers());
  type Reader = () => Promise<Uint8Array>;
  const refused = (status: number) => () => Promise.reject(Object.assign(new JobSpecError(`refused ${status}`), { status }));
  const unreachable: Reader = () => Promise.reject(new JobSpecUnreachableError("store answered 503"));
  async function hosted(answer: (digest: string) => unknown, read: Reader, uploadStatus = 200) {
    const signer = await generateKeyPairSigner();
    const reads = { n: 0 };
    const posts = { n: 0 };
    const services = createHostedServices({
      artifactBaseUrl: BASE,
      artifactUploadUrl: `${BASE}/api/artifacts`,
      fetchImpl: (async (_input: unknown, init?: { method?: string }) => {
        if (init?.method === "POST") {
          posts.n += 1;
          return new Response(uploadStatus === 200 ? JSON.stringify(answer(hash)) : null, { status: uploadStatus });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch,
      publicFetcher: async () => { reads.n += 1; return read(); },
    });
    return { services, signer, reads, posts };
  }
  const good = (digest: string) => ({ uri: `${BASE}/artifacts/${digest}`, sha256: digest, bytes: bytes.length, pointer: "x" });
  const fake = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const fail = async (run: Promise<unknown>) => ((await run.catch((error: unknown) => error)) as Error).message;

  it("is proof: a cached 404 afterwards does not stop the decision, and no minutes of waiting", async () => {
    fake();
    const h = await hosted(good, refused(404));
    const lines: string[] = [];
    const started = Date.now();
    await expect(drive(publishReviewBytes(h.services, h.signer, bytes, { log: l => lines.push(l) }))).resolves.toBe(hash);
    expect(Date.now() - started).toBeLessThanOrEqual(10_500);
    expect(lines).toHaveLength(1);
    expect(h.posts.n).toBe(1);
  });

  it("fails at once when the public address serves other bytes, even after a confirmed upload", async () => {
    fake();
    const h = await hosted(good, async () => new TextEncoder().encode("damaged"));
    expect(await fail(drive(publishReviewBytes(h.services, h.signer, bytes)))).toBe(WORDS);
    expect(h.reads.n).toBe(1);
  });

  it("fails with the read-back words when the store answers 5xx after a confirmed upload", async () => {
    fake();
    const h = await hosted(good, unreachable);
    const started = Date.now();
    expect(await fail(drive(publishReviewBytes(h.services, h.signer, bytes)))).toBe(WORDS);
    expect(Date.now() - started).toBeLessThanOrEqual(11_000);
    expect(h.reads.n).toBeGreaterThan(1);
  });

  it("fails inside the budget when the store hangs after a confirmed upload", async () => {
    fake();
    const h = await hosted(good, () => new Promise<Uint8Array>(() => {}));
    const started = Date.now();
    expect(await fail(drive(publishReviewBytes(h.services, h.signer, bytes)))).toBe(WORDS);
    expect(Date.now() - started).toBeLessThanOrEqual(14_000);
  });

  it("goes on when a slow read comes in time", async () => {
    const h = await hosted(good, async () => { await new Promise(r => setTimeout(r, 50)); return bytes; });
    await expect(publishReviewBytes(h.services, h.signer, bytes)).resolves.toBe(hash);
  });

  it("shares one budget between several files", async () => {
    fake();
    const h = await hosted(good, refused(404));
    const budget = newReadBackBudget();
    const started = Date.now();
    const run = (async () => {
      for (let i = 0; i < 9; i += 1) await publishReviewBytes(h.services, h.signer, bytes, { budget });
    })();
    await drive(run);
    expect(Date.now() - started).toBeLessThanOrEqual(11_000);
    expect(h.posts.n).toBe(9);
  });

  it("with a 429 on the upload passes when the store has the bytes and fails with the words when not", async () => {
    fake();
    const there = await hosted(good, async () => bytes, 429);
    await expect(publishReviewBytes(there.services, there.signer, bytes)).resolves.toBe(hash);
    const notThere = await hosted(good, refused(404), 429);
    expect(await fail(drive(publishReviewBytes(notThere.services, notThere.signer, bytes)))).toBe(WORDS);
    expect(notThere.posts.n).toBe(1);
  });

  it("fails on another sha256", async () => {
    fake();
    const h = await hosted(d => ({ ...good(d), sha256: "0".repeat(64) }), refused(404));
    expect(await fail(drive(publishReviewBytes(h.services, h.signer, bytes)))).toBe(WORDS);
  });

  it.each([
    ["another uri", (d: string) => ({ ...good(d), uri: `${BASE}/artifacts/${"1".repeat(64)}` })],
    ["another byte count", (d: string) => ({ ...good(d), bytes: bytes.length + 1 })],
    ["no uri", (d: string) => ({ sha256: d, bytes: bytes.length })],
    ["no bytes", (d: string) => ({ sha256: d, uri: `${BASE}/artifacts/${d}` })],
  ])("with %s is no proof: the read-back decides, and a delivery upload still answers 200", async (_name, answer) => {
    fake();
    const h = await hosted(answer, refused(404));
    expect(await fail(drive(publishReviewBytes(h.services, h.signer, bytes)))).toBe(WORDS);
    // The earn loop hands the uploader's fetch to the worker runtime: it needs the 200 it got before.
    const uploader = h.services.resultUploader(h.signer)!;
    const response = await uploader.fetch(uploader.url, { method: "POST", body: Uint8Array.from(bytes) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ uri: `agenc://result/sha256/${hash}` });
    expect(response.headers.get("x-agenc-store-confirmed")).toBeNull();
  });
});

describe("a slow link, one budget for the decision (round 4)", () => {
  afterEach(() => vi.useRealTimers());
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const item = (i: number, size = 40) => new TextEncoder().encode(`item ${i} `.repeat(Math.ceil(size / 7)).slice(0, size));

  /** Every upload takes `uploadMs` and is confirmed; each good read takes `readMs`. `cached` hashes answer a 404. */
  async function slow(opts: { uploadMs: number; readMs: number; cached?: Set<string>; hang?: boolean }) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const signer = await generateKeyPairSigner();
    const stored = new Map<string, Uint8Array>();
    const services = createHostedServices({
      artifactBaseUrl: BASE,
      artifactUploadUrl: `${BASE}/api/artifacts`,
      fetchImpl: (async (_input: unknown, init?: { body?: Uint8Array }) => {
        await sleep(opts.uploadMs);
        const body = init!.body as Uint8Array;
        const digest = sha256Hex(body);
        stored.set(digest, body);
        return new Response(JSON.stringify({ uri: `${BASE}/artifacts/${digest}`, sha256: digest, bytes: body.length }), { status: 200 });
      }) as typeof fetch,
      publicFetcher: async (uri: string) => {
        const digest = uri.slice(`${BASE}/artifacts/`.length);
        if (opts.hang) return new Promise<Uint8Array>(() => {});
        await sleep(opts.readMs);
        if (opts.cached?.has(digest)) throw Object.assign(new JobSpecError("refused 404"), { status: 404 });
        return stored.get(digest)!;
      },
    });
    return { services, signer };
  }

  it("9 items with uploads of 1.5 s and good reads of 2.5 s pass", async () => {
    const h = await slow({ uploadMs: 1500, readMs: 2500 });
    const budget = newReadBackBudget();
    await drive((async () => { for (let i = 0; i < 9; i += 1) await publishReviewBytes(h.services, h.signer, item(i), { budget }); })());
    expect(budget.usedMs).toBe(0);
  });

  it("9 items with uploads of 0.7 s and reads of 1.2 s pass", async () => {
    const h = await slow({ uploadMs: 700, readMs: 1200 });
    const budget = newReadBackBudget();
    await drive((async () => { for (let i = 0; i < 9; i += 1) await publishReviewBytes(h.services, h.signer, item(i), { budget }); })());
    expect(budget.usedMs).toBe(0);
  });

  it("one cached 404 on item 1, then reads of 1.2 s, passes", async () => {
    const first = item(0);
    const h = await slow({ uploadMs: 700, readMs: 1200, cached: new Set([sha256Hex(first)]) });
    const budget = newReadBackBudget();
    const lines: string[] = [];
    await drive((async () => {
      await publishReviewBytes(h.services, h.signer, first, { budget, log: l => lines.push(l) });
      for (let i = 1; i < 9; i += 1) await publishReviewBytes(h.services, h.signer, item(i), { budget });
    })());
    expect(lines).toHaveLength(1);
    expect(budget.usedMs).toBeLessThanOrEqual(10_000);
  });

  it("a store that never answers fails within the first read's timeout plus the budget", async () => {
    const h = await slow({ uploadMs: 700, readMs: 0, hang: true });
    const started = Date.now();
    const caught = await drive(publishReviewBytes(h.services, h.signer, item(0))).catch((error: unknown) => error as Error);
    expect((caught as Error).message).toBe(WORDS);
    expect(Date.now() - started).toBeLessThanOrEqual(700 + 3000 + 10_000 + 100);
  });

  it("gives a 256 KiB file 7 s and a note 3 s", () => {
    expect(readTimeoutMs(300)).toBe(3000);
    expect(readTimeoutMs(256 * 1024)).toBe(7000);
  });
});

describe("files kept with an unsent decision", () => {
  it("are not read again when this wallet recorded them as published", async () => {
    const reads: string[] = [];
    const services = {
      fileLinkPrefix: `${BASE}/artifacts/`,
      resultUploader: () => ({ url: `${BASE}/upload`, fetch: async () => new Response("{}") }),
      fetchFile: async (h: string) => { reads.push(h); return null; },
    } as unknown as MarketServices;
    const task = "11111111111111111111111111111111";
    const kept = { uri: `${BASE}/artifacts/${hash}#note.txt`, hash };
    const review = { action: "dispute", quoteId: "q", note: "n", attachments: [kept], files: [] } as never;
    await expect(publishReviewFiles(services, {} as never, review, () => {}, { trusted: [hash] })).resolves.toEqual([kept]);
    expect(reads).toEqual([]);
    await expect(publishReviewFiles(services, {} as never, review, () => {})).rejects.toThrow(/could not be verified/);
    expect(reads).toEqual([hash]);
    void task;
  });
});
