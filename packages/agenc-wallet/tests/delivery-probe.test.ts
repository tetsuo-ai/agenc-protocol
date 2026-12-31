import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { JobSpecError, JobSpecUnreachableError } from "@tetsuo-ai/agenc-worker";
import { createHostedServices } from "../src/services.js";

const STORE = "https://store.test";
const bytes = new TextEncoder().encode("the delivery");
const proof = createHash("sha256").update(bytes).digest("hex");
const storeUri = `${STORE}/artifacts/${proof}`;
const pointer = (text: string) => { const data = new Uint8Array(64); data.set(new TextEncoder().encode(text)); return data; };
const statusError = (status: number) => Object.assign(status >= 500 ? new JobSpecUnreachableError("busy") : new JobSpecError("refused"), { status });

// An object the store holds: a file this wallet read from it before. The store's "not found" counts only while the
// store can still answer for it.
const controlBytes = new TextEncoder().encode("a file the store holds");
const controlHash = createHash("sha256").update(controlBytes).digest("hex");

function services(answer: (uri: string) => Promise<Uint8Array>, store: string | null = STORE, control: "holds" | "gone" | "unknown" = "holds") {
  const asked: string[] = [];
  let teaching = true;
  const hosted = createHostedServices({
    fetchImpl: (async () => { throw new Error("no network in this test"); }) as typeof fetch,
    publicFetcher: async uri => {
      if (uri.endsWith(`/artifacts/${controlHash}`)) {
        if (control === "gone" && !teaching) throw statusError(404);
        return controlBytes;
      }
      asked.push(uri);
      return answer(uri);
    },
    ...(store === null ? {} : { artifactBaseUrl: store, artifactUploadUrl: `${store}/upload` }),
  });
  // The wallet read the control file before (a delivery, a review file), unless the case says it never did.
  if (control !== "unknown" && store !== null) void hosted.fetchFile!(controlHash).then(() => { teaching = false; });
  else teaching = false;
  return { hosted, asked };
}

describe("probeDelivery checks the stores without calling the worker", () => {
  it("uses a verified store copy without starting a worker request", async () => {
    const worker = "https://worker.test/result";
    const { hosted, asked } = services(async () => bytes);
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(worker) })).toMatchObject({ state: "readable" });
    expect(asked).toEqual([storeUri]);
  });

  it("normalizes only the scheme of a worker address", async () => {
    const { hosted } = services(async uri => {
      if (uri === "https://worker.test/Report") return bytes;
      throw statusError(404);
    });
    const data = pointer("HTTPS://worker.test/Report");
    expect(await hosted.fetchResult({ proofHashHex: proof, resultData: data, openExternal: true })).toMatchObject({ bytes });
  });

  it("is readable from the store's address for its fingerprint", async () => {
    const { hosted, asked } = services(async () => bytes);
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "readable" });
    expect(asked).toEqual([`${STORE}/artifacts/${proof}`]);
  });
  it("leaves the pointer alone with or without a copy", async () => {
    const first = services(async uri => { if (uri === storeUri) throw statusError(404); return bytes; });
    expect(await first.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "unknown" });
    expect(first.asked).toEqual([storeUri]);
    const second = services(async uri => { if (uri !== storeUri) throw statusError(404); return bytes; });
    expect(await second.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "readable" });
    expect(second.asked).toEqual([storeUri]);
  });
  it.each([404, 410])("is unreadable on a %s", async status => {
    const { hosted } = services(async () => { throw statusError(status); });
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unreadable" });
  });
  it("leaves bad worker bytes undecided until asked", async () => {
    for (const bad of [new Uint8Array(), new TextEncoder().encode("other")]) {
      const { hosted } = services(async uri => { if (uri === storeUri) throw statusError(404); return bad; });
      expect((await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).state).toBe("unknown");
    }
  });
  it("is unknown on a 404 when the store cannot show that it still holds any file", async () => {
    const never = services(async () => { throw statusError(404); }, STORE, "unknown");
    expect(await never.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unknown" });
    const gone = services(async () => { throw statusError(404); }, STORE, "gone");
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await gone.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unknown" });
  });
  it("leaves worker availability unknown on a confirmed store miss", async () => {
    const { hosted } = services(async uri => { throw statusError(uri === storeUri ? 404 : 503); });
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "unknown" });
  });
  it("keeps a worker's own address that answers 503 unknown when the store itself is not known to answer", async () => {
    const { hosted } = services(async () => { throw statusError(503); });
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "unknown" });
  });
  it.each([500, 502, 503, 429, 408, 403])("is unknown on a %s", async status => {
    const { hosted } = services(async () => { throw statusError(status); });
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unknown" });
  });
  it("is unknown on a lost connection or a timeout", async () => {
    const { hosted } = services(async () => { throw new JobSpecUnreachableError("job-spec download timed out after 30000ms"); });
    expect((await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).state).toBe("unknown");
    expect((await services(async () => { throw new Error("ECONNRESET"); }).hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).state).toBe("unknown");
  });
  it("does not ask a worker even without stores and accepts a registry copy", async () => {
    const input = { proofHashHex: proof, resultData: pointer("https://registry.test/worker") };
    const worker = services(async () => new Uint8Array(), null);
    expect((await worker.hosted.probeDelivery!(input)).state).toBe("unknown");
    const unavailable = services(async () => { throw statusError(503); }, null);
    expect((await unavailable.hosted.probeDelivery!(input)).state).toBe("unknown");
    for (const answer of [404, 503, bytes]) {
      const hosted = createHostedServices({
        artifactRegistryUrl: "https://registry.test",
        publicFetcher: async uri => {
          if (uri.endsWith("/worker")) throw statusError(503);
          if (typeof answer === "number") throw statusError(answer);
          return answer;
        },
      });
      expect((await hosted.probeDelivery!(input)).state).toBe(typeof answer === "number" ? "unknown" : "readable");
      const miss: string[] = [];
      const read = await hosted.fetchResult({ ...input, onMiss: why => miss.push(why) });
      expect(read?.bytes ?? miss[0]).toEqual(typeof answer === "number" ? "external" : bytes);
    }
  });
  it("is unknown without a store to ask, and unreadable when the pointer names another delivery in a store", async () => {
    expect((await services(async () => bytes, null).hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).state).toBe("unknown");
    expect((await services(async () => bytes).hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("f".repeat(64)) })).state).toBe("unreadable");
  });
  it("leaves bad store content unknown with either pointer", async () => {
    for (const bad of [new Uint8Array(), new TextEncoder().encode("a placeholder page")]) {
      const own = services(async () => bad);
      expect(await own.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unknown" });
      const theirs = services(async uri => { if (uri === storeUri) throw statusError(404); return bad; });
      expect(await theirs.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "unknown" });
      const both = services(async () => bad);
      expect((await both.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).state).toBe("unknown");
    }
  });
});

describe("a fresh wallet has fixed store objects as its control", () => {
  const fixedBytes = [1, 2, 3].map(n => new TextEncoder().encode(`fixed store object ${n}`));
  const fixed = fixedBytes.map(b => createHash("sha256").update(b).digest("hex"));
  const OTHER = "https://other-store.test";

  /** Fresh process: nothing was read from or put in the store. `serve` says which fixed names the store answers. */
  function fresh(serve: (name: string, index: number) => Uint8Array | null, answer: (uri: string) => Promise<Uint8Array>, store = STORE) {
    const asked: string[] = [];
    const hosted = createHostedServices({
      fetchImpl: (async () => { throw new Error("no network in this test"); }) as typeof fetch,
      publicFetcher: async uri => {
        const name = fixed.find(f => uri.endsWith(`/artifacts/${f}`));
        if (name !== undefined) {
          asked.push(`fixed:${uri}`);
          const served = serve(name, fixed.indexOf(name));
          if (served === null) throw statusError(404);
          return served;
        }
        asked.push(uri);
        return answer(uri);
      },
      artifactBaseUrl: store,
      artifactUploadUrl: `${store}/upload`,
      fixedStoreObjects: { [STORE]: fixed },
    });
    return { hosted, asked };
  }
  const missing = async () => { throw statusError(404); };
  const probe = (h: ReturnType<typeof fresh>["hosted"], text = proof) => h.probeDelivery!({ proofHashHex: proof, resultData: pointer(text) });

  it("is unreadable on a 404 when a fixed name is served with the right bytes", async () => {
    const { hosted } = fresh((_, i) => fixedBytes[i]!, missing);
    expect(await probe(hosted)).toMatchObject({ state: "unreadable" });
  });
  it("uses the next fixed name when the first is gone", async () => {
    const { hosted, asked } = fresh((_, i) => (i === 2 ? fixedBytes[2]! : null), missing);
    expect(await probe(hosted)).toMatchObject({ state: "unreadable" });
    expect(asked.filter(a => a.startsWith("fixed:"))).toEqual(fixed.map(f => `fixed:${STORE}/artifacts/${f}`));
  });
  it("stops at the first fixed name that answers", async () => {
    const { hosted, asked } = fresh((_, i) => fixedBytes[i]!, missing);
    await probe(hosted);
    expect(asked.filter(a => a.startsWith("fixed:"))).toEqual([`fixed:${STORE}/artifacts/${fixed[0]}`]);
  });
  it("is unknown when every fixed name answers 404", async () => {
    const { hosted } = fresh(() => null, missing);
    expect(await probe(hosted)).toMatchObject({ state: "unknown" });
  });
  it("is unknown when a fixed name is served with wrong bytes", async () => {
    const { hosted } = fresh(() => new TextEncoder().encode("a placeholder page"), missing);
    expect(await probe(hosted)).toMatchObject({ state: "unknown" });
  });
  it("is unknown when the store answers 503 for the fixed names", async () => {
    const { hosted } = fresh(() => { throw statusError(503); }, missing);
    expect(await probe(hosted)).toMatchObject({ state: "unknown" });
  });
  it("keeps today's rule when the wallet knows an object: gone means unknown, a served fixed name does not help", async () => {
    let known = true;
    // Teach the wallet one object (fixed[1]), then let the store lose it while fixed[0] and fixed[2] are still served.
    const learned = fixedBytes[1]!;
    const gone = createHostedServices({
      fetchImpl: (async () => { throw new Error("no network in this test"); }) as typeof fetch,
      publicFetcher: async uri => {
        if (uri.endsWith(`/artifacts/${fixed[1]}`)) { if (!known) throw statusError(404); return learned; }
        if (uri.endsWith(`/artifacts/${fixed[0]}`) || uri.endsWith(`/artifacts/${fixed[2]}`)) return uri.endsWith(fixed[0]!) ? fixedBytes[0]! : fixedBytes[2]!;
        throw statusError(404);
      },
      artifactBaseUrl: STORE,
      artifactUploadUrl: `${STORE}/upload`,
      fixedStoreObjects: { [STORE]: fixed },
    });
    await gone.fetchFile!(fixed[1]!);
    known = false;
    expect(await probe(gone)).toMatchObject({ state: "unknown" });
  });
  it("has no fixed names for another store address", async () => {
    const { hosted, asked } = fresh((_, i) => fixedBytes[i]!, missing, OTHER);
    expect(await probe(hosted)).toMatchObject({ state: "unknown" });
    expect(asked.some(a => a.startsWith("fixed:"))).toBe(false);
  });
  it("leaves an outside pointer undecided without asking the fixed names", async () => {
    const { hosted, asked } = fresh((_, i) => fixedBytes[i]!, async uri => { if (uri === storeUri) throw statusError(404); return bytes; });
    expect(await probe(hosted, "https://files.example/out.txt")).toMatchObject({ state: "unknown" });
    expect(asked.some(a => a.startsWith("fixed:"))).toBe(false);
  });
});

const outside = "https://provider.test/download";
const cap = 16 * 1024 ** 2;
const inputFor = (body: Uint8Array) => ({ proofHashHex: createHash("sha256").update(body).digest("hex"), resultData: pointer(outside), openExternal: true });

it("keeps only size and kind for a verified provider file, never raising either store's limit", async () => {
  const body = Buffer.alloc(cap, 65);
  body.write("PK\x03\x04");
  const input = inputFor(body);
  const hosted = createHostedServices({ publicFetcher: async () => body, artifactBaseUrl: STORE, artifactRegistryUrl: "https://registry.test" });
  expect(await hosted.fetchFile(input.proofHashHex)).toBeNull();
  expect(await hosted.fetchResult({ ...input, resultData: pointer(input.proofHashHex) })).toBeNull();
  expect(await hosted.fetchResult(input)).toEqual({ file: { kind: "zip", bytes: cap }, uri: outside });
  body[cap - 1] = 0;
  expect(await hosted.fetchResult(input)).toBeNull();
});

it("names a file by its first bytes alone", async () => {
  for (const [prefix, kind] of [
    ["#! /bin/sh\n", "program"], ["MZ\0", "program"], ["\x7fELF", "program"], ["\xcf\xfa\xed\xfe", "program"],
    ["xar!", "program"], ["\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1", "program"], ["koly", "program"],
    ["ID3", "audio"], ["RIFF....WAVE", "audio"], ["....ftypisom", "video"], ["\x89PNG\r\n\x1a\n", "picture"],
    ["%PDF-1.6", "pdf"], ["\0a", "other"], ["\xff", "other"],
  ] as const) {
    const body = Buffer.from(prefix + "\0\xff", "latin1");
    const { hosted } = services(async () => body, null);
    expect(await hosted.fetchResult(inputFor(body)), kind).toEqual({ file: { bytes: body.length, kind }, uri: outside });
  }
  const long = Buffer.from("#!/bin/sh\n" + "# a\n".repeat(80_000));
  expect((await services(async () => long, null).hosted.fetchResult(inputFor(long)))?.file).toEqual({ bytes: long.length, kind: "program" });
  const text = Buffer.alloc(256 * 1024, 97);
  const { hosted } = services(async () => text, null);
  expect((await hosted.fetchResult(inputFor(text)))?.bytes).toBe(text);
});

it.each(["BM25 ranks a page by its words.", "MZ-700 emulator, first look", "ID3 builds a tree", "GIF89a is an old format", "RIFF and WAVE", "#!/bin/sh\necho hello\n",
  "%PDF-1.7 is the first line", "xar! is an archive", "Grüße, 你好"])("still reads a text as a text: %s", async words => {
  const body = Buffer.from(words);
  const answer = await services(async () => body, null).hosted.fetchResult(inputFor(body));
  expect(answer?.file).toBeUndefined();
  expect(answer?.bytes).toBe(body);
});

it("distinguishes oversize, wrong files, a replacement web page and a missing delivery", async () => {
  const input = inputFor(bytes);
  for (const [body, issue] of [[Buffer.alloc(cap + 1), "too_large"], [Buffer.from("<html>sign in</html>"), "mismatch"],
    [Buffer.alloc(500_000), "mismatch"], [null, undefined]] as const) {
    const { hosted } = services(async uri => {
      if (uri === outside && body) return body;
      throw statusError(404);
    });
    let detail: string | undefined;
    expect(await hosted.fetchResult({ ...input, onMiss: (_, why) => { detail = why; } })).toBeNull();
    expect(detail).toBe(issue);
  }
});

it.each([2, 5])("bounds concurrent downloads and drops the buffers for %i jobs", async count => {
  const input = inputFor(Buffer.alloc(cap, 49));
  let active = 0, peak = 0;
  const before = process.memoryUsage();
  let buffers = 0;
  const { hosted } = services(async () => {
    peak = Math.max(peak, ++active);
    const body = Buffer.alloc(cap, 49);
    await new Promise(resolve => setTimeout(resolve, 10));
    buffers = Math.max(buffers, process.memoryUsage().arrayBuffers);
    active--;
    return body;
  }, null);
  const answers = await Promise.all(Array.from({ length: count }, () => hosted.fetchResult(input)));
  console.log({ count, peak, bufferDelta: buffers - before.arrayBuffers, rssDelta: process.memoryUsage().rss - before.rss });
  expect(peak).toBe(2);
  expect(answers.every(a => a && !a.bytes && a.file?.bytes === cap)).toBe(true);
  expect(JSON.stringify(answers).length).toBeLessThan(1024);
});

it("counts the queue in each file's 30 seconds, including a stalled download", async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const hosted = createHostedServices({ publicFetcher: (_uri, options) => new Promise((_resolve, reject) => {
      calls++;
      options!.signal.addEventListener("abort", () => reject(Error("timeout")));
    }) });
    const read = async () => {
      let issue: string | undefined;
      await hosted.fetchResult({ ...inputFor(bytes), onMiss: (_, why) => { issue = why; } });
      return issue;
    };
    const pending = [read(), read(), read()];
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.all(pending)).toEqual(Array(3).fill("unreachable"));
    expect(calls).toBe(2);
  } finally { vi.useRealTimers(); }
});

it("asks the stores before the worker, even with permission, and leaves an unopened delivery undecided", async () => {
  const uri = "https://worker.test/delivery";
  const input = { proofHashHex: proof, resultData: pointer(uri) };
  for (const copy of ["store", "registry", "worker"]) {
    const asked: string[] = [];
    const hosted = createHostedServices({ artifactBaseUrl: STORE, artifactRegistryUrl: "https://registry.test",
      publicFetcher: async address => {
        asked.push(address);
        if (address === uri || address.startsWith("https://" + copy + ".")) return bytes;
        throw statusError(404);
      } });
    const misses: string[] = [];
    const probe = await hosted.probeDelivery!(input);
    const result = await hosted.fetchResult({ ...input, onMiss: why => misses.push(why) });
    expect(asked).not.toContain(uri);
    expect(probe.state).toBe(copy === "worker" ? "unknown" : "readable");
    expect(result?.bytes ?? misses[0]).toEqual(copy === "worker" ? "external" : bytes);
    expect((await hosted.fetchResult({ ...input, openExternal: true }))?.bytes).toEqual(bytes);
    expect(asked.filter(a => a === uri)).toHaveLength(copy === "worker" ? 1 : 0);
  }
});

it("checks the spelling of a delivery address before normalizing its scheme", async () => {
  for (const uri of ["HTTPS://agenc.ag/File", "https://Agenc.ag/File", "https://agenc.ag:443/File", "https://u@agenc.ag/File",
    "https://agenc.ag./File", "https://agenc.ag.test/File", " https://agenc.ag/File"]) {
    const { hosted, asked } = services(async () => bytes, null);
    expect(await hosted.fetchResult({ proofHashHex: proof, resultData: pointer(uri) }), uri).toBeNull();
    expect(asked).toEqual([]);
  }
});
