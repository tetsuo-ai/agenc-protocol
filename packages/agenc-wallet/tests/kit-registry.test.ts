import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JobSpecError, JobSpecUnreachableError } from "@tetsuo-ai/agenc-worker";
import { createHostedServices, digestFromPointer } from "../src/services.js";

const STORE = "https://store.test";
const REGISTRY = "https://registry.test/api/artifacts";
const bytes = new TextEncoder().encode("the kit delivery");
const proof = createHash("sha256").update(bytes).digest("hex");
const kitPointer = `artifact:sha256:${Buffer.from(proof, "hex").toString("base64url")}`;
const pointer = (text: string) => { const data = new Uint8Array(64); data.set(new TextEncoder().encode(text)); return data; };
const statusError = (status: number) => Object.assign(status >= 500 ? new JobSpecUnreachableError("busy") : new JobSpecError("refused"), { status });

// A file the store holds, so that the store's "not found" counts (the store control).
const controlBytes = new TextEncoder().encode("a file the store holds");
const controlHash = createHash("sha256").update(controlBytes).digest("hex");

type Place = (uri: string) => Promise<Uint8Array>;
const missing: Place = async () => { throw statusError(404); };

function setup(store: Place, registry: Place, opts: { registry?: boolean } = {}) {
  const asked: string[] = [];
  let teaching = true;
  const hosted = createHostedServices({
    fetchImpl: (async () => { throw new Error("no network in this test"); }) as typeof fetch,
    publicFetcher: async uri => {
      if (uri.endsWith(`/artifacts/${controlHash}`)) {
        if (!teaching && storeDown()) throw statusError(503);
        return controlBytes;
      }
      asked.push(uri);
      return uri.startsWith(REGISTRY) ? registry(uri) : store(uri);
    },
    artifactBaseUrl: STORE,
    artifactUploadUrl: `${STORE}/upload`,
    ...(opts.registry === false ? {} : { artifactRegistryUrl: `${REGISTRY}/` }),
  });
  let down = false;
  const storeDown = () => down;
  void hosted.fetchFile!(controlHash).then(() => { teaching = false; });
  return { hosted, asked, setDown: (v: boolean) => { down = v; } };
}

const probe = (h: ReturnType<typeof setup>["hosted"], data = pointer(kitPointer)) => h.probeDelivery!({ proofHashHex: proof, resultData: data });
const registryOnly: Place = async uri => { if (uri.startsWith(REGISTRY)) return bytes; throw statusError(404); };

describe("the marketplace registry finds a kit delivery", () => {
  it("reads a kit pointer whose bytes are only on the registry, and fetchResult returns them", async () => {
    const { hosted } = setup(missing, async () => bytes);
    expect(await probe(hosted)).toMatchObject({ state: "readable" });
    const result = await hosted.fetchResult({ proofHashHex: proof, resultData: pointer(kitPointer) });
    expect(result?.uri).toBe(`${REGISTRY}/${proof}`);
    expect(Buffer.from(result!.bytes!).toString()).toBe("the kit delivery");
  });
  it("reads a hash-only delivery from the registry too", async () => {
    const { hosted } = setup(missing, async () => bytes);
    expect(await probe(hosted, pointer(proof))).toMatchObject({ state: "readable" });
  });
  it("is unreadable when both the store and the registry say 404 (after the store control)", async () => {
    const { hosted } = setup(missing, missing);
    expect(await probe(hosted, pointer(proof))).toMatchObject({ state: "unreadable" });
  });
  it.each([
    ["a timeout", async () => { throw new Error("read timed out"); }],
    ["a 500", async () => { throw statusError(500); }],
    ["a connection reset", async () => { throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }); }],
  ] as [string, Place][])("is unknown when the store says 404 and the registry gives %s", async (_name, registry) => {
    const { hosted } = setup(missing, registry);
    expect(await probe(hosted)).toMatchObject({ state: "unknown" });
  });
  it("is unknown when the store cannot be reached and the registry says 404", async () => {
    const { hosted } = setup(async () => { throw statusError(503); }, missing);
    expect(await probe(hosted)).toMatchObject({ state: "unknown" });
  });
  it("holds a decision on wrong or empty bytes from the registry", async () => {
    for (const bad of [new TextEncoder().encode("other"), new Uint8Array()]) {
      const down = setup(async () => { throw statusError(503); }, async () => bad);
      expect(await probe(down.hosted)).toMatchObject({ state: "unknown" });
      const gone = setup(missing, async () => bad);
      expect(await probe(gone.hosted)).toMatchObject({ state: "unknown" });
      const miss: unknown[] = [];
      expect(await gone.hosted.fetchResult({ proofHashHex: proof, resultData: pointer(kitPointer), onMiss: why => miss.push(why) })).toBeNull();
      expect(miss).toEqual(["mismatch"]);
    }
  });
  it("never asks the registry when the store has the file", async () => {
    const { hosted, asked } = setup(async () => bytes, async () => bytes);
    expect(await probe(hosted, pointer(proof))).toMatchObject({ state: "readable" });
    expect(await hosted.fetchResult({ proofHashHex: proof, resultData: pointer(proof) })).not.toBeNull();
    expect(asked.filter(uri => uri.startsWith(REGISTRY))).toEqual([]);
  });
  it("asks the registry before the store control", async () => {
    const { hosted, asked } = setup(missing, registryOnly);
    await probe(hosted);
    expect(asked).toEqual([`${STORE}/artifacts/${proof}`, `${REGISTRY}/${proof}`]);
  });
  it("does not ask the registry for a pointer that names another file", async () => {
    const other = `artifact:sha256:${Buffer.alloc(32, 7).toString("base64url")}`;
    const { hosted, asked } = setup(missing, async () => bytes);
    expect(await probe(hosted, pointer(other))).toMatchObject({ state: "unreadable" });
    expect(await hosted.fetchResult({ proofHashHex: proof, resultData: pointer(other) })).toBeNull();
    expect(asked.filter(uri => uri.startsWith(REGISTRY))).toEqual([]);
  });
  it("keeps fetchResult's reason when the registry misses", async () => {
    const reasons: Record<string, string> = {};
    for (const [name, store] of [["unpublished", missing], ["unreachable", async () => { throw statusError(503); }], ["mismatch", async () => new TextEncoder().encode("other")]] as [string, Place][]) {
      const { hosted } = setup(store, missing);
      await hosted.fetchResult({ proofHashHex: proof, resultData: pointer(kitPointer), onMiss: why => { reasons[name] = why; } });
    }
    expect(reasons).toEqual({ unpublished: "unpublished", unreachable: "unreachable", mismatch: "mismatch" });
  });
  it("behaves as before when no registry is configured", async () => {
    const { hosted, asked } = setup(missing, async () => bytes, { registry: false });
    expect(await probe(hosted)).toMatchObject({ state: "unreadable" });
    expect(await hosted.fetchResult({ proofHashHex: proof, resultData: pointer(kitPointer) })).toBeNull();
    expect(await hosted.fetchFile!(proof)).toBeNull();
    expect(asked.filter(uri => uri.startsWith(REGISTRY))).toEqual([]);
  });
});

describe("files", () => {
  it("fetchFile falls back to the registry, probeFile does not", async () => {
    const { hosted, asked } = setup(missing, registryOnly);
    expect(Buffer.from((await hosted.fetchFile!(proof))!).toString()).toBe("the kit delivery");
    asked.length = 0;
    expect(await hosted.probeFile!(proof, 1000)).toEqual({ state: "missing" });
    expect(asked).toEqual([`${STORE}/artifacts/${proof}`]);
  });
  it("fetchFile ignores wrong bytes from the registry", async () => {
    const { hosted } = setup(missing, async () => new TextEncoder().encode("other"));
    expect(await hosted.fetchFile!(proof)).toBeNull();
  });
});

describe("digestFromPointer reads the kit pointer", () => {
  it("accepts 43 base64url characters of a 32-byte digest", () => {
    expect(digestFromPointer(kitPointer)).toBe(proof);
  });
  it("rejects a wrong length and bad characters", () => {
    expect(digestFromPointer(`artifact:sha256:${kitPointer.slice(16, -1)}`)).toBeNull();
    expect(digestFromPointer(`${kitPointer}A`)).toBeNull();
    expect(digestFromPointer(`artifact:sha256:${"+".repeat(43)}`)).toBeNull();
    expect(digestFromPointer(`artifact:sha256:${"=".repeat(43)}`)).toBeNull();
    expect(digestFromPointer("artifact:sha256:")).toBeNull();
    expect(digestFromPointer(`artifact:sha512:${kitPointer.slice(16)}`)).toBeNull();
  });
});
