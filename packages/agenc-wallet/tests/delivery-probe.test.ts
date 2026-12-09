import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JobSpecError, JobSpecUnreachableError } from "@tetsuo-ai/agenc-worker";
import { createHostedServices } from "../src/services.js";

const STORE = "https://store.test";
const bytes = new TextEncoder().encode("the delivery");
const proof = createHash("sha256").update(bytes).digest("hex");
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
  it("is readable from the store's address for its fingerprint", async () => {
    const { hosted, asked } = services(async () => bytes);
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "readable" });
    expect(asked).toEqual([`${STORE}/artifacts/${proof}`]);
  });
  it("is readable from an https pointer, and from the store when the pointer has nothing", async () => {
    const first = services(async uri => { if (uri.startsWith(STORE)) throw statusError(404); return bytes; });
    expect(await first.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "readable" });
    expect(first.asked).toEqual(["https://files.example/out.txt"]);
    const second = services(async uri => { if (!uri.startsWith(STORE)) throw statusError(404); return bytes; });
    expect(await second.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "readable" });
    expect(second.asked).toEqual(["https://files.example/out.txt", `${STORE}/artifacts/${proof}`]);
  });
  it.each([404, 410])("is unreadable on a %s", async status => {
    const { hosted } = services(async () => { throw statusError(status); });
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unreadable" });
  });
  it("is unreadable on an empty body and on a body that is not the fingerprint, from the worker's own pointer", async () => {
    for (const bad of [new Uint8Array(), new TextEncoder().encode("other")]) {
      const { hosted } = services(async uri => { if (uri.startsWith(STORE)) throw statusError(404); return bad; });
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
    const { hosted } = services(async uri => { throw statusError(uri.startsWith(STORE) ? 404 : 503); });
    expect(await hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "unreadable" });
  });
  it("keeps a worker's own address that answers 503 unknown when the store itself is not known to answer", async () => {
    const { hosted } = services(async uri => { throw statusError(uri.startsWith(STORE) ? 503 : 503); });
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
  it("is unknown without a store to ask, and unreadable when the pointer names another delivery in a store", async () => {
    expect((await services(async () => bytes, null).hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).state).toBe("unknown");
    expect((await services(async () => bytes).hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("f".repeat(64)) })).state).toBe("unreadable");
  });
  it("counts bad content from the store's own address as unknown, but from the worker's pointer as unreadable", async () => {
    for (const bad of [new Uint8Array(), new TextEncoder().encode("a placeholder page")]) {
      const own = services(async () => bad);
      expect(await own.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer(proof) })).toMatchObject({ state: "unknown" });
      // The worker's pointer gave bad content and the store has nothing: the worker's fault.
      const theirs = services(async uri => { if (uri.startsWith(STORE)) throw statusError(404); return bad; });
      expect(await theirs.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).toMatchObject({ state: "unreadable" });
      // The worker's pointer is bad and the store's copy is bad too: the store's fault is not ruled out.
      const both = services(async () => bad);
      expect((await both.hosted.probeDelivery!({ proofHashHex: proof, resultData: pointer("https://files.example/out.txt") })).state).toBe("unknown");
    }
  });
});
