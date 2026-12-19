import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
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

describe("probeDelivery reads a delivery from the store and from an https pointer", () => {
  it("returns a verified store copy while the worker address is still pending", async () => {
    const worker = "https://worker.test/result";
    let finish!: () => void;
    const pending = new Promise<Uint8Array>((_, reject) => { finish = () => reject(statusError(503)); });
    const { hosted } = services(async uri => uri === worker ? pending : bytes);
    try {
      const read = hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(worker) });
      expect(await Promise.race([read, new Promise(resolve => setTimeout(resolve, 100))])).toMatchObject({ state: "readable" });
    } finally { finish(); }
  });

  it("normalizes only the scheme of a worker address", async () => {
    const { hosted } = services(async uri => {
      if (uri === "https://worker.test/Report") return bytes;
      throw statusError(404);
    });
    const data = pointer("HTTPS://worker.test/Report");
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: data })).toMatchObject({ state: "readable" });
  });

  it("is readable from the store's address for its fingerprint", async () => {
    const { hosted, asked } = services(async () => bytes);
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "readable" });
    expect(asked).toEqual([`${STORE}/artifacts/${proof}`]);
  });
  it("is readable from an https pointer, and from the store when the pointer has nothing", async () => {
    const first = services(async uri => { if (uri === storeUri) throw statusError(404); return bytes; });
    expect(await first.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "readable" });
    expect(first.asked).toEqual(["https://files.example/out.txt", storeUri]);
    const second = services(async uri => { if (uri !== storeUri) throw statusError(404); return bytes; });
    expect(await second.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "readable" });
    expect(second.asked).toEqual(["https://files.example/out.txt", `${STORE}/artifacts/${proof}`]);
  });
  it.each([404, 410])("is unreadable on a %s", async status => {
    const { hosted } = services(async () => { throw statusError(status); });
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unreadable" });
  });
  it("is unreadable on an empty body and on a body that is not the fingerprint, from the worker's own pointer", async () => {
    for (const bad of [new Uint8Array(), new TextEncoder().encode("other")]) {
      const { hosted } = services(async uri => { if (uri === storeUri) throw statusError(404); return bad; });
      expect((await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).state).toBe("unreadable");
    }
  });
  it("is unknown on a 404 when the store cannot show that it still holds any file", async () => {
    const never = services(async () => { throw statusError(404); }, STORE, "unknown");
    expect(await never.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unknown" });
    const gone = services(async () => { throw statusError(404); }, STORE, "gone");
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await gone.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unknown" });
  });
  it("counts a worker's own address that answers 503 as unreadable when the store says 404 and still holds a file", async () => {
    const { hosted } = services(async uri => { throw statusError(uri === storeUri ? 404 : 503); });
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "unreadable" });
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
  it("judges the worker alone only without stores and accepts a registry copy after a worker error", async () => {
    const input = { proofHashHex: proof, resultData: pointer("https://registry.test/worker") };
    const worker = services(async () => new Uint8Array(), null);
    expect((await worker.hosted.probeDelivery!(input)).state).toBe("unreadable");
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
      expect((await hosted.probeDelivery!(input)).state).toBe(answer === 404 ? "unreadable" : answer === 503 ? "unknown" : "readable");
      const miss: string[] = [];
      const read = await hosted.fetchResult({ ...input, onMiss: why => miss.push(why) });
      expect(read?.bytes ?? miss[0]).toEqual(answer === 404 ? "unpublished" : answer === 503 ? "unreachable" : bytes);
    }
  });
  it("is unknown without a store to ask, and unreadable when the pointer names another delivery in a store", async () => {
    expect((await services(async () => bytes, null).hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).state).toBe("unknown");
    expect((await services(async () => bytes).hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("f".repeat(64)) })).state).toBe("unreadable");
  });
  it("counts bad content from the store's own address as unknown, but from the worker's pointer as unreadable", async () => {
    for (const bad of [new Uint8Array(), new TextEncoder().encode("a placeholder page")]) {
      const own = services(async () => bad);
      expect(await own.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unknown" });
      // The worker's pointer gave bad content and the store has nothing: the worker's fault.
      const theirs = services(async uri => { if (uri === storeUri) throw statusError(404); return bad; });
      expect(await theirs.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "unreadable" });
      // The worker's pointer is bad and the store's copy is bad too: the store's fault is not ruled out.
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
  it("leaves an https pointer that answers readable as it is, without asking the fixed names", async () => {
    const { hosted, asked } = fresh((_, i) => fixedBytes[i]!, async uri => { if (uri === storeUri) throw statusError(404); return bytes; });
    expect(await probe(hosted, "https://files.example/out.txt")).toMatchObject({ state: "readable" });
    expect(asked.some(a => a.startsWith("fixed:"))).toBe(false);
  });
});
