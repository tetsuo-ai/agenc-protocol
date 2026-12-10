// publishReviewBytes: upload first, then a short bounded read-back (0.1.30).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHostedServices,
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
  publishReviewBytes(f.services, {} as never, bytes, log);

describe("publishReviewBytes", () => {
  afterEach(() => vi.useRealTimers());

  it("uploads before any read of the public address", async () => {
    const f = fake([bytes], ok);
    await post(f);
    expect(f.calls).toEqual(["post", "get"]);
  });

  it("passes when the store answers 404 twice and then the bytes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const f = fake([null, null, bytes], ok);
    const run = post(f);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(run).resolves.toBe(hash);
    expect(f.calls).toEqual(["post", "get", "get", "get"]);
  });

  it("without the store's confirmation fails with the same error when the file is never served", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const f = fake([null], ok);
    const caught = post(f).catch((error: unknown) => error as Error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(((await caught) as Error).message).toBe(WORDS);
    expect(f.calls.filter(c => c === "get")).toHaveLength(5);
    expect(f.calls.filter(c => c === "post")).toHaveLength(1);
  });

  it("goes on, in under 10 s and with one log line, when the store confirmed and keeps a cached 404", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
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

/** Advance fake time in steps until the promise settles; its steps may need real turns (signing) between timers. */
async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  const tracked = promise.finally(() => { done = true; });
  tracked.catch(() => {});
  for (let i = 0; i < 400 && !done; i += 1) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise(resolve => setImmediate(resolve));
  }
  return tracked;
}

describe("the hosted upload route's answer", () => {
  async function hosted(answer: (digest: string) => unknown) {
    const signer = await generateKeyPairSigner();
    const calls: string[] = [];
    const services = createHostedServices({
      artifactBaseUrl: BASE,
      artifactUploadUrl: `${BASE}/api/artifacts`,
      fetchImpl: (async (input: unknown, init?: { method?: string }) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (init?.method === "POST") return new Response(JSON.stringify(answer(hash)), { status: 200 });
        return new Response(null, { status: 404 });
      }) as typeof fetch,
      publicFetcher: async () => { throw new Error("not found"); },
    });
    return { services, signer, calls };
  }
  const good = (digest: string) => ({ uri: `${BASE}/artifacts/${digest}`, sha256: digest, bytes: bytes.length, pointer: "x" });

  it("is proof: a cached 404 afterwards does not stop the decision", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const h = await hosted(good);
    await expect(drive(publishReviewBytes(h.services, h.signer, bytes))).resolves.toBe(hash);
    vi.useRealTimers();
    expect(h.calls[0]).toMatch(/^POST /);
  });

  it.each([
    ["another sha256", (d: string) => ({ ...good(d), sha256: "0".repeat(64) })],
    ["another uri", (d: string) => ({ ...good(d), uri: `${BASE}/artifacts/${"1".repeat(64)}` })],
    ["another byte count", (d: string) => ({ ...good(d), bytes: bytes.length + 1 })],
  ])("is refused with %s", async (_name, answer) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const h = await hosted(answer);
    const caught = await drive(publishReviewBytes(h.services, h.signer, bytes)).catch((error: unknown) => error as Error);
    expect((caught as Error).message).toBe(WORDS);
    vi.useRealTimers();
  });

  it("without uri and bytes (an older store) keeps the required read-back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const h = await hosted(d => ({ sha256: d }));
    const caught = await drive(publishReviewBytes(h.services, h.signer, bytes)).catch((error: unknown) => error as Error);
    expect((caught as Error).message).toBe(WORDS);
    vi.useRealTimers();
  });
});
