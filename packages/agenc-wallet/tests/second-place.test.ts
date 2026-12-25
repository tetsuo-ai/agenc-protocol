// While the store's upload route is away, a delivery and its files go to the marketplace registry, where every wallet reads
// deliveries too. An answer about the upload itself stands, and nothing counts as kept before it was read back.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Address } from "@solana/kit";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withFiles } from "../src/client/delivery-files.js";
import { publishingOutbox } from "../src/outbox.js";
import { publishReviewBytes, STORE_CONFIRMED_HEADER } from "../src/services.js";
import { version } from "../package.json";
import { cut, hanging, paused, quickSigner, REGISTRY, ROUTE, sha, STORE, twoPlaces } from "../tests-e2e/two-places.js";

const AGENT = "8yZFpHVBmgTTL1pZEnp3w1QhV39DM3fBqBEmMpJRaY8r" as Address;
const body = new TextEncoder().encode("the finished work"), hash = sha(body);
const MINUTE = 60_000;
const refused = (status: number, headers: Record<string, string> = {}) => () => new Response("no", { status, headers });
const mitigated = (kind: string, status: number) => refused(status, { "x-vercel-mitigated": kind });
const pointer = () => new TextEncoder().encode(hash);

function setup() {
  const { places, services } = twoPlaces();
  const signer = quickSigner(), hosted = services();
  const uploader = hosted.resultUploader(signer, async () => AGENT)!;
  const upload = (deliverBy?: number, bytes = body) => uploader.fetch(uploader.url, { method: "POST", body: bytes }, deliverBy);
  /** Another wallet, on another computer. */
  const buyer = services();
  return { places, signer, hosted, uploader, upload, buyer };
}
/** From here on time passes only in `drive`. */
function clock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  // AbortSignal.timeout runs on a timer of its own that no test clock moves.
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
    return controller.signal;
  });
}
/** Lets time pass until the promise settles. */
async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  void promise.finally(() => { done = true; }).catch(() => {});
  while (!done) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise(resolve => setImmediate(resolve));
  }
  return promise;
}
const after = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("a delivery while the store's route is away", () => {
  it.each([
    ["paused", paused],
    ["503 of the route itself", refused(503)],
    ["500", refused(500)],
    ["504", refused(504)],
    ["the host's guard: deny", mitigated("deny", 403)],
    ["the host's guard: challenge with 403", mitigated("challenge", 403)],
    ["the host's guard: challenge with 429", mitigated("challenge", 429)],
    ["switched off by the host", refused(402, { "x-vercel-error": "DEPLOYMENT_DISABLED" })],
    ["a page that is not the route's", () => new Response("<html>Just a moment</html>")],
    ["a cut connection", cut],
    ["a wait that ends too late for the job", refused(429, { "retry-after": "240" })],
  ])("goes to the registry: %s", async (_name, route) => {
    const { places, upload, buyer } = setup();
    places.route = route;
    const answer = await upload(Date.now() + 5 * MINUTE);
    // The worker hears what it hears from the store.
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ uri: `agenc://result/sha256/${hash}` });
    expect(answer.headers.has(STORE_CONFIRMED_HEADER)).toBe(false);
    expect(places.asked).toEqual(["POST site", "GET registry", "POST ticket", "PUT registry", "GET registry"]);
    expect(places.agents).toEqual([AGENT]);
    // The buyer's wallet finds it, whether or not the store can be read.
    for (const reads of [true, false]) {
      places.storeReads = reads;
      expect(await buyer.probeDelivery!({ proofHashHex: hash, resultData: pointer() })).toMatchObject({ state: "readable" });
      expect(await buyer.fetchResult({ proofHashHex: hash, resultData: pointer() })).toEqual({ bytes: body, uri: `${REGISTRY}/${hash}` });
      expect(await buyer.fetchFile(hash)).toEqual(body);
    }
  });

  it.each([
    [400, {}], [401, {}], [403, {}], [409, {}], [413, {}], [415, {}], [422, {}],
    [429, { "retry-after": "60" }], [429, {}],
  ])("an answer about the upload stands: %i %o", async (status, headers) => {
    const { places, upload } = setup();
    places.route = refused(status, headers);
    expect((await upload(Date.now() + 5 * MINUTE)).status).toBe(status);
    expect(places.asked).toEqual(["POST site"]);
  });

  it("a busy route is waited out for as long as the job has, and never by a job without an end", async () => {
    const { places, upload } = setup();
    places.route = refused(429, { "retry-after": "600" });
    expect((await upload(Date.now() + 13 * MINUTE)).status).toBe(429);
    expect((await upload()).status).toBe(429);
    expect(places.registry.size).toBe(0);
    expect((await upload(Date.now() + 11 * MINUTE)).status).toBe(200);
    expect(places.registry.has(hash)).toBe(true);
  });

  it("the store stays the first place, and the registry is not asked when it takes the delivery", async () => {
    const { places, upload } = setup();
    const answer = await upload(Date.now() + 5 * MINUTE);
    expect({ status: answer.status, confirmed: answer.headers.get(STORE_CONFIRMED_HEADER) }).toEqual({ status: 200, confirmed: "1" });
    expect(places.asked).toEqual(["POST site"]);
    expect(places.store.has(hash)).toBe(true);
  });

  it("the store takes the next file when it is back in between", async () => {
    const { places, upload, buyer } = setup();
    const second = new TextEncoder().encode("the second file");
    places.route = paused;
    expect((await upload()).status).toBe(200);
    places.route = null;
    expect((await upload(undefined, second)).status).toBe(200);
    expect([[...places.registry.keys()], [...places.store.keys()]]).toEqual([[hash], [sha(second)]]);
    expect(await buyer.fetchFile(hash)).toEqual(body);
    expect(await buyer.fetchFile(sha(second))).toEqual(second);
  });

  it("tells the registry which program writes there, and nothing about whose it is", async () => {
    const said = await Promise.all([setup(), setup()].map(async ({ places, upload }) => {
      places.route = paused;
      expect((await upload()).status).toBe(200);
      return places.clients;
    }));
    const system = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
    const same = `agenc-wallet-delivery package-or-source ${version} stable ${system} ${process.arch === "arm64" ? "arm64" : "x64"}`;
    expect(said).toEqual([[same, same], [same, same]]);
  });

  it("the same bytes again need no second ticket", async () => {
    const { places, upload } = setup();
    places.route = paused;
    expect((await upload()).status).toBe(200);
    places.asked.length = 0;
    expect((await upload()).status).toBe(200);
    expect(places.asked).toEqual(["POST site", "GET registry"]);
  });

  it("without a registry, or for bytes that nobody reads there, all stays with the store", async () => {
    const { places, signer, hosted } = setup(), alone = twoPlaces();
    places.route = paused;
    // A buyer's note: the people who decide a dispute read it from the store alone.
    await expect(publishReviewBytes(hosted, signer, body)).rejects.toThrow("The published evidence could not be read back. Try again.");
    expect(places.asked).toEqual(["POST site", "GET store"]);
    alone.places.route = paused;
    const single = alone.services({ artifactRegistryUrl: null }).resultUploader(signer, async () => AGENT)!;
    expect((await single.fetch(ROUTE, { method: "POST", body })).status).toBe(503);
    expect(alone.places.asked).toEqual(["POST site"]);
  });
});

describe("both places away", () => {
  const says = async (upload: ReturnType<typeof setup>["uploader"]) =>
    uploadResult({ uploaderUrl: upload.url, body, fetchImpl: upload.fetch, deliverBy: Date.now() + 5 * MINUTE }).then(uri => ({ uri }), error => ({ said: error.message, final: error.final }));

  it.each([
    ["no ticket: too many", { ticket: refused(429, { "retry-after": "900" }) }],
    ["no ticket: not allowed", { ticket: refused(403) }],
    ["no ticket: these bytes are too large there", { ticket: refused(413) }],
    ["no ticket: a cut connection", { ticket: cut }],
    ["no ticket in the answer", { ticket: () => new Response("{}", { status: 201 }) }],
    ["the upload is refused: too many", { put: refused(429) }],
    ["the upload is refused: not allowed", { put: refused(403) }],
    ["the upload fails", { put: refused(503) }],
    ["the upload is cut", { put: cut }],
    ["what comes back is something else", { read: () => new TextEncoder().encode("something else") }],
    ["nothing comes back", { read: () => { throw Object.assign(new Error("404"), { status: 404 }); } }],
  ])("the worker hears what the store's route said: %s", async (_name, registry) => {
    const { places, uploader } = setup();
    clock();
    Object.assign(places, registry);
    places.route = paused;
    expect(await drive(says(uploader))).toEqual({ said: "result uploader answered 503 ", final: false });
    places.route = cut;
    expect(await drive(says(uploader))).toEqual({ said: "result upload failed: fetch failed", final: false });
  });

  it("a file that the registry refused is not looked for", async () => {
    const { places, upload } = setup();
    places.route = paused;
    places.put = refused(429);
    expect((await upload()).status).toBe(503);
    expect(places.asked).toEqual(["POST site", "GET registry", "POST ticket", "PUT registry"]);
  });

  it("a later try finds the bytes that reached the registry the first time", async () => {
    const { places, uploader } = setup();
    clock();
    places.route = paused;
    places.read = () => { throw new Error("busy"); };
    expect(await drive(says(uploader))).toMatchObject({ final: false });
    places.read = null;
    places.ticket = refused(429);
    expect(await drive(says(uploader))).toEqual({ uri: `agenc://result/sha256/${hash}` });
  });
});

describe("a registry that has the file and does not say so at once", () => {
  it("is asked again when its answer to the upload was lost", async () => {
    const { places, upload } = setup();
    places.route = paused;
    places.took = cut;
    expect((await upload()).status).toBe(200);
    expect(places.asked).toEqual(["POST site", "GET registry", "POST ticket", "PUT registry", "GET registry"]);
  });

  it("is asked again when a server in between said that it failed", async () => {
    const { places, upload } = setup();
    places.route = paused;
    places.took = refused(502);
    expect((await upload()).status).toBe(200);
  });

  it("is asked four times within twelve seconds while it is busy", async () => {
    const { places, upload } = setup();
    clock();
    places.route = paused;
    let busy = 4;
    places.read = () => { if (busy-- > 0) throw new Error("503"); return places.registry.get(hash)!; };
    const start = Date.now();
    expect((await drive(upload())).status).toBe(200);
    expect(Math.round((Date.now() - start) / 1000)).toBe(12);
    expect(places.asked.filter(entry => entry === "GET registry")).toHaveLength(5);
  });
});

describe("a slow route close to the end of the job", () => {
  it.each([["refuses", refused(403)], ["never answers", () => hanging()]])("still takes the delivery when the registry %s", async (_name, ticket) => {
    const { places, upload } = setup();
    clock();
    places.route = () => after(12_000);
    places.ticket = ticket;
    const start = Date.now();
    const answer = await drive(upload(start + 30_000));
    expect({ status: answer.status, confirmed: answer.headers.get(STORE_CONFIRMED_HEADER) }).toEqual({ status: 200, confirmed: "1" });
    expect(places.store.has(hash)).toBe(true);
    // Nobody waits for the registry any longer than for the route.
    expect(Math.round((Date.now() - start) / 1000)).toBe(12);
  });

  it("a delivery with a file loses no time to a registry that never answers", async () => {
    const { places, uploader } = setup();
    const outbox = mkdtempSync(path.join(tmpdir(), "second-place-")), bytes = Buffer.from("The text of one."), sha256 = sha(bytes);
    writeFileSync(path.join(outbox, sha256), bytes);
    const delivery = new TextEncoder().encode(withFiles("One file.", [{ name: "one.txt", type: "text/plain", bytes: bytes.length, sha256 }], `${STORE}/artifacts/`));
    clock();
    places.route = () => after(20_000);
    places.ticket = () => hanging();
    const start = Date.now();
    const answer = await drive(publishingOutbox(uploader.fetch, outbox, true)(uploader.url, { method: "POST", body: delivery }, start + MINUTE));
    expect({ status: answer.status, seconds: Math.round((Date.now() - start) / 1000) }).toEqual({ status: 200, seconds: 40 });
    expect([...places.store.keys()].sort()).toEqual([sha(delivery), sha256].sort());
  });

  it("nothing more is asked of the registry once the route has the delivery", async () => {
    const { places, upload } = setup();
    clock();
    places.route = () => after(12_000);
    places.read = async () => { await after(6_000); throw new Error("503"); };
    expect((await drive(upload(Date.now() + 30_000))).headers.get(STORE_CONFIRMED_HEADER)).toBe("1");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(places.asked).toEqual(["POST site", "GET registry"]);
  });

  it("an answer of it about the upload stands, however late it comes", async () => {
    const { places, upload } = setup();
    clock();
    places.route = async () => { await after(12_000); return new Response(null, { status: 422 }); };
    places.ticket = refused(403);
    expect((await drive(upload(Date.now() + 30_000))).status).toBe(422);
  });
});

describe("a route that never answers", () => {
  let waited: number[] = [];
  const silent = (signal?: AbortSignal | null) => {
    const asked = Date.now();
    signal!.addEventListener("abort", () => waited.push((Date.now() - asked) / 1000));
    return hanging(signal);
  };
  beforeEach(() => { waited = []; });

  it.each([[60, 60], [5, 60], [2, 30], [1, 15], [0.25, 5]])("has its time, less near the end of the job: %d minutes left, %d seconds", async (minutes, seconds) => {
    const { places, upload } = setup();
    clock();
    places.route = silent;
    expect((await drive(upload(Date.now() + minutes * MINUTE))).status).toBe(200);
    expect(places.registry.has(hash)).toBe(true);
    expect(waited).toEqual([seconds]);
  });

  const slow = async () => { await after(20_000); return new Response(null, { status: 504 }); };
  it.each([["never answers", silent, 60, [60]], ["fails after 20 seconds", slow, 20, []]] as const)(
    "is waited for once by a delivery with files, and stays the first place: %s", async (_name, route, seconds, times) => {
    const { places, uploader, upload, buyer } = setup();
    const outbox = mkdtempSync(path.join(tmpdir(), "second-place-"));
    const files = ["one", "two", "three"].map(name => {
      const bytes = Buffer.from(`The text of ${name}.`), sha256 = sha(bytes);
      writeFileSync(path.join(outbox, sha256), bytes);
      return { name: `${name}.txt`, type: "text/plain", bytes: bytes.length, sha256 };
    });
    const delivery = new TextEncoder().encode(withFiles("Three files.", files, `${STORE}/artifacts/`));
    clock();
    places.route = route;
    const start = Date.now();
    expect((await drive(publishingOutbox(uploader.fetch, outbox, true)(uploader.url, { method: "POST", body: delivery }, start + 5 * MINUTE))).status).toBe(200);
    // The other two files and the text went out at once.
    expect((Date.now() - start) / 1000).toBeLessThan(seconds + 2);
    expect(waited.filter(wait => wait > 1)).toEqual(times);
    for (const file of files) expect(Buffer.from((await buyer.fetchFile(file.sha256))!).toString()).toMatch(/^The text of /);
    expect([...places.registry.keys()].sort()).toEqual([sha(delivery), ...files.map(file => file.sha256)].sort());
    // The registry takes no more: the store is asked although it was away a moment ago.
    places.route = null;
    places.ticket = refused(429);
    expect((await drive(upload())).status).toBe(200);
    expect(places.store.has(hash)).toBe(true);
    places.ticket = null;
    await vi.advanceTimersByTimeAsync(MINUTE);
    const later = new TextEncoder().encode("later");
    expect((await drive(upload(undefined, later))).status).toBe(200);
    expect(places.store.has(sha(later))).toBe(true);
  });
});
