import { expect, it, vi } from "vitest";
import { earnOptions } from "../src/earn-bootstrap.js";
import { AGENC_CONTENT_HOSTS, createHostedServices } from "../src/services.js";

const made = vi.hoisted(() => [] as { firstPartyHosts?: ReadonlySet<string>; httpsOnly?: boolean; maxBytes?: number }[]);
vi.mock("@tetsuo-ai/agenc-worker", async original => ({ ...await original<object>(),
  createPublicUriFetcher: (options: (typeof made)[number]) => { made.push(options); return async () => new Uint8Array(); } }));

const store = "https://hppmdbethfb8gze5.public.blob.vercel-storage.com";

it("names exactly AgenC's own content hosts", () => {
  expect([...AGENC_CONTENT_HOSTS].sort()).toEqual(["agenc.ag", new URL(store).hostname, "marketplace.agenc.tech"]);
});

it("takes the setting only as a plain true from the start-up line", () => {
  const line = (innerContentHosts: unknown) => earnOptions({ unlockSecret: "", ownerToken: "", hosted: { innerContentHosts: innerContentHosts as boolean } });
  expect(line(true).innerContentHosts).toBe(true);
  expect(line("true")).not.toHaveProperty("innerContentHosts");
  expect(earnOptions({ unlockSecret: "", ownerToken: "" })).not.toHaveProperty("innerContentHosts");
});

it("gives those names to the reader of AgenC's stores only with the setting, and never to the reader of a provider's address", () => {
  createHostedServices({ artifactBaseUrl: store });
  createHostedServices({ artifactBaseUrl: store, innerContentHosts: "true" as never });
  createHostedServices({ artifactBaseUrl: store, innerContentHosts: true });
  const stores = made.filter(options => !options.httpsOnly), providers = made.filter(options => options.httpsOnly);
  expect(stores.map(options => options.firstPartyHosts)).toEqual([undefined, undefined, AGENC_CONTENT_HOSTS]);
  expect(providers).toEqual(Array(3).fill({ httpsOnly: true, maxBytes: 16 * 1024 ** 2 }));
});
