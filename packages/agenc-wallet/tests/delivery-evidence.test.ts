import { expect, it } from "vitest";
import { withFiles } from "../src/client/delivery-files.js";
import { missingPublicFiles } from "../src/delivery-evidence.js";
import { createHostedServices, sha256Hex } from "../src/services.js";

const bytes = Buffer.from("Welcome aboard!");
const file = { name: "welcome.txt", type: "text/plain", bytes: bytes.length, sha256: sha256Hex(bytes) };
const manifest = Buffer.from(withFiles("Here it is.", [file], "https://store.test/artifacts/"));
const proof = sha256Hex(manifest);
const pointer = Buffer.from(proof);
const retry = { code: "NOT_AVAILABLE", retryable: true };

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
