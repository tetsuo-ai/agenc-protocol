// publishReviewBytes reads the evidence back a few times before it gives up (0.1.30).
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishReviewBytes, sha256Hex, type MarketServices } from "../src/services.js";

const bytes = new TextEncoder().encode("evidence");
const hash = sha256Hex(bytes);

function fake(reads: Array<Uint8Array | null>) {
  let posts = 0;
  let calls = 0;
  const services = {
    resultUploader: () => ({
      url: "https://store.test/upload",
      fetch: async () => {
        posts += 1;
        return { ok: true } as Response;
      },
    }),
    fetchFile: async () => reads[Math.min(calls++, reads.length - 1)] ?? null,
  } as unknown as MarketServices;
  return { services, posts: () => posts, reads: () => calls };
}

const WORDS = "The published evidence could not be read back. Try again.";

describe("publishReviewBytes read-back", () => {
  afterEach(() => vi.useRealTimers());

  it("passes when the store answers 404 twice and then the bytes", async () => {
    vi.useFakeTimers();
    const f = fake([null, null, bytes]);
    const run = publishReviewBytes(f.services, {} as never, bytes);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(run).resolves.toBe(hash);
    expect(f.reads()).toBe(3);
    expect(f.posts()).toBe(1);
  });

  it("fails with the same error after a bounded time when the file is never served", async () => {
    vi.useFakeTimers();
    const f = fake([null]);
    const run = publishReviewBytes(f.services, {} as never, bytes);
    const caught = run.catch((error: unknown) => error as Error);
    await vi.advanceTimersByTimeAsync(10_000);
    const error = (await caught) as Error;
    expect(error.message).toBe(WORDS);
    expect(f.reads()).toBe(5);
    expect(f.posts()).toBe(1);
  });

  it("fails at once, without a retry, when the store serves other bytes", async () => {
    vi.useFakeTimers();
    const f = fake([new TextEncoder().encode("other")]);
    await expect(publishReviewBytes(f.services, {} as never, bytes)).rejects.toThrow(WORDS);
    expect(f.reads()).toBe(1);
    expect(f.posts()).toBe(1);
  });
});
