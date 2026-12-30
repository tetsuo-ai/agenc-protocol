import { JobSpecError, JobSpecUnreachableError } from "@tetsuo-ai/agenc-worker";
import { expect, it } from "vitest";
import { MAX_DELIVERY_FILE_BYTES, withFiles } from "../src/client/delivery-files.js";
import type { JobResult } from "../src/client/types.js";
import { checkPublicFiles, knownMissingFiles, missingPublicFiles } from "../src/delivery-evidence.js";
import { createHostedServices, sha256Hex } from "../src/services.js";

const bytes = Buffer.from("Welcome aboard!");
const file = { name: "welcome.txt", type: "text/plain", bytes: bytes.length, sha256: sha256Hex(bytes) };
const manifest = Buffer.from(withFiles("Here it is.", [file], "https://store.test/artifacts/"));
const proof = sha256Hex(manifest);
const pointer = Buffer.from(proof);
const retry = { code: "NOT_AVAILABLE", retryable: true };

function checkHostedFile(store: Uint8Array | Error | null, registry?: Uint8Array | Error) {
  const services = createHostedServices({
    artifactBaseUrl: store === null ? null : "https://store.test",
    ...(registry && { artifactRegistryUrl: "https://registry.test/artifacts" }),
    publicFetcher: async uri => {
      const answer = uri.startsWith("https://registry.test/") ? registry : store;
      if (answer instanceof Error) throw answer;
      return answer!;
    },
  });
  return missingPublicFiles({ ...services, fetchResult: async () => ({ bytes: manifest, uri: null }) },
    proof, pointer, ["absent.txt", file.name]);
}

const notFound = Object.assign(new JobSpecError("not found"), { status: 404 });
const gone = Object.assign(new JobSpecError("gone"), { status: 410 });
const other = Buffer.from("Another file");

it.each([
  ["404 and 410", notFound, gone],
  ["410 without a registry", gone, undefined],
  ["404 with a status from a custom downloader", Object.assign(new Error("not found"), { status: 404 }), notFound],
] as const)("counts a listed file as missing after %s", async (_, store, registry) => {
  expect(await checkHostedFile(store, registry)).toEqual(["absent.txt", file.name]);
});

it.each([["404", notFound], ["wrong bytes", other]] as const)("accepts a verified registry copy after %s", async (_, store) => {
  expect(await checkHostedFile(store, bytes)).toEqual(["absent.txt"]);
});

it.each([
  ["wrong store bytes and 404", other, notFound],
  ["404 and wrong registry bytes", notFound, other],
  ["no store", null, notFound],
  ["an oversized response", Buffer.alloc(MAX_DELIVERY_FILE_BYTES + 1), notFound],
  ["a refused download over the cap", new JobSpecError("exceeds byte cap"), notFound],
  ["a registry timeout", notFound, new JobSpecUnreachableError("timed out")],
  ["a busy store and wrong registry bytes", new JobSpecUnreachableError("busy"), other],
] as const)("keeps other omissions on hold for %s", async (_, store, registry) => {
  await expect(checkHostedFile(store, registry)).rejects.toMatchObject(retry);
});

it.each(["timeout", "null", "wrong bytes"])("a listed file with %s is unverified even when another name is absent", async failure => {
  const services = {
    ...createHostedServices(),
    fetchResult: async () => ({ bytes: manifest, uri: null }),
    fetchFile: async () => {
      if (failure === "timeout") throw new Error("read timed out");
      return failure === "null" ? null : Buffer.from("Wrong contents!");
    },
  };
  await expect(missingPublicFiles(services, proof, pointer, ["absent.txt", file.name])).rejects.toMatchObject(retry);
});

it.each([503, 429, "DNS", "offline"])("retries a hosted file after %s and a registry miss", async failure => {
  let restored = false;
  const services = createHostedServices({
    artifactBaseUrl: "https://store.test",
    artifactRegistryUrl: "https://registry.test/artifacts",
    publicFetcher: async uri => {
      if (uri.endsWith(proof)) return manifest;
      if (uri.startsWith("https://registry.test/")) {
        if (restored) return bytes;
        throw Object.assign(new Error("not found"), { status: 404 });
      }
      throw Object.assign(new Error(String(failure)), { status: failure });
    },
  });
  const check = () => missingPublicFiles(services, proof, pointer, [file.name, "absent.txt"]);
  await expect(check()).rejects.toMatchObject(retry);
  restored = true;
  expect(await check()).toEqual(["absent.txt"]);
});

/** What a delivery whose recorded text is `body` lacks, for a job that names `required`. */
const asDelivered = (body: string, required: readonly string[], check: typeof checkPublicFiles | typeof missingPublicFiles = checkPublicFiles) => {
  const text = Buffer.from(body);
  return check({ ...createHostedServices(), fetchResult: async () => ({ bytes: text, uri: null }) }, sha256Hex(text), Buffer.from(sha256Hex(text)), required);
};
const summary = "Pull request 27 is ready.\nThree lines about the change.";

it.each([
  ["invalid UTF-8", Buffer.from([0xff, 0x80])],
  ["a NUL byte", Buffer.from("notes\0more")],
] as const)("requires text for payment without a recorded file (%s)", async (_, binary) => {
  const check = (body: Buffer, prefetched: boolean) => checkPublicFiles(
    { ...createHostedServices(), fetchResult: async () => ({ bytes: body, uri: null }) },
    sha256Hex(body), Buffer.from(sha256Hex(body)), undefined,
    { payment: true, ...(prefetched && { delivery: Promise.resolve(body) }) },
  );
  for (const prefetched of [true, false]) {
    expect(await check(bytes, prefetched)).toMatchObject({ missing: [], display: { text: bytes.toString(), files: [] } });
    await expect(check(binary, prefetched)).rejects.toMatchObject(retry);
  }
});

// 0.1.37: the marketplace's command line hands in one file as the delivery itself, without a list.
it.each(["result.md", "notes.txt", "rows.csv", "data.json"])("a plain text may be the one required file %s, and still counts as missing it", async name => {
  expect(await asDelivered(summary, [name])).toEqual({ missing: [name], textAsFile: true });
  expect(await asDelivered(summary, [name], missingPublicFiles)).toEqual([name]);
});

it.each([
  ["the job names two files", summary, ["result.md", "notes.txt"]],
  ["the job names a picture", summary, ["chart.png"]],
  ["the job names a document and the text starts like one", `%PDF-1.7\n${summary}`, ["report.pdf"]],
  ["the job names an archive and the text starts like one", `PK\u0003\u0004${summary}`, ["site.zip"]],
  ["the text is blank", " \n\n", ["result.md"]],
  ["the delivery lists other files", withFiles("Here it is.", [file], "https://store.test/artifacts/"), ["result.md"]],
  ["its file list cannot be read", `${summary}\n\n---\nFiles with this delivery:\n1. result.md\n`, ["result.md"]],
] as const)("a delivery is not the required file when %s", async (_, body, required) => {
  expect(await asDelivered(body, required)).toEqual({ missing: required, textAsFile: false });
});

// The text is bound by its fingerprint. A provider who takes it down, or whose server answers only the second read, must
// not switch the check off: what the delivery lacked when the wallet read it, it lacks for good.
const held = (over: Partial<JobResult> = {}): JobResult => ({ text: summary, uri: null, hash: proof, verified: true, files: [], ...over });

it.each([
  ["one text for one text file", held(), ["result.md"], { missing: ["result.md"], textAsFile: true }],
  ["a text of which only the start was kept", held({ textTruncated: true }), ["result.md"], { missing: ["result.md"], textAsFile: false }],
  ["a file list that cannot be read", held({ text: `${summary}\n\n---\nFiles with this delivery:\n1. result.md\n` }), ["result.md"], { missing: ["result.md"], textAsFile: false }],
  ["two files, one of them listed", held({ files: [file] }), [file.name, "absent.txt"], { missing: ["absent.txt"], textAsFile: false }],
  ["every file listed", held({ files: [file] }), [file.name], null],
  ["another delivery's text", held({ hash: "0".repeat(64) }), ["result.md"], null],
  ["a text that never matched its fingerprint", held({ verified: false }), ["result.md"], null],
  ["a legacy picture without a verified file list", held({ text: null }), ["result.md"], null],
  ["a verified binary with no file list", held({ text: null, literalPreview: true }), ["result.md"], { missing: ["result.md"], textAsFile: false }],
  ["nothing read yet", null, ["result.md"], null],
] as const)("knows what a delivery lacks from the copy it read before: %s", (_, result, required, known) => {
  expect(knownMissingFiles(result as JobResult | null, proof, required)).toEqual(known);
});
