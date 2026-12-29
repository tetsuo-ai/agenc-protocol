// Read-only live check (not part of the suite): run with `npx tsx tests/live-kit-registry.check.ts`.
import { createHash, randomBytes } from "node:crypto";
import { createHostedServices } from "../src/services.js";

const hosted = createHostedServices({
  artifactBaseUrl: "https://hppmdbethfb8gze5.public.blob.vercel-storage.com",
  artifactRegistryUrl: "https://marketplace.agenc.tech/api/artifacts",
});
const kit = (hex: string) => {
  const data = new Uint8Array(64);
  data.set(new TextEncoder().encode(`artifact:sha256:${Buffer.from(hex, "hex").toString("base64url")}`));
  return data;
};
const cases = [
  ["2A file", "716b06e11c42dea95f95542576e8399fc79ec24f50556070d378f36dfc38f7c0"],
  ["random sha", createHash("sha256").update(randomBytes(16)).digest("hex")],
] as const;
for (const [name, hex] of cases) {
  const resultData = kit(hex);
  console.log(name, "probeDelivery", JSON.stringify(await hosted.probeDelivery!({ proofHashHex: hex, resultData })));
  let why = "";
  const r = await hosted.fetchResult({ proofHashHex: hex, resultData, onMiss: w => { why = w; } });
  console.log(name, "fetchResult", r ? `${r.file?.bytes ?? r.bytes!.length} bytes from ${r.uri}` : `null (${why})`);
}
