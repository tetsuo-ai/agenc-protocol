import { getAddressDecoder, getBase58Decoder } from "@solana/kit";
import { createIndexerClient, getServiceListingEncoder, ListingState, values } from "@tetsuo-ai/marketplace-sdk";
import { describe, expect, it, vi } from "vitest";
import { createHostedServices } from "../src/services.js";

const id = (i: number) => {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, i + 1);
  return getAddressDecoder().decode(bytes);
};
const rows = Array.from({ length: 200 }, (_, i) => ({
  pda: id(i), name: "Service", providerAgent: id(300), state: 0, priceLamports: "100",
}));

describe("the hosted discovery index", () => {
  it.each([ListingState.Active, "Active", "Paused", "Retired"] as const)(
    "keeps the SDK listing terms on a cold ID read with state %s", async (wireState) => {
      const state = typeof wireState === "number" ? wireState : ListingState[wireState];
      const stateFilter = (["active", "paused", "retired"] as const)[state]!;
      const pda = id(1), provider = id(2), authority = id(3);
      const name = "Proofreader", category = "writing", tags = ["editing", "english"];
      const fields = {
        name, category, tags, provider, authority, state: wireState, price: "5000", priceMint: null,
        specHash: "ab".repeat(32), specUri: "agenc://description", openJobs: 1, maxOpenJobs: 4,
        totalHires: "6", version: "2", createdAt: "10", updatedAt: "20",
      };
      const bytes = getServiceListingEncoder().encode({
        ...fields, name: values.encodeListingName(name), category: values.encodeListingCategory(category),
        tags: values.encodeListingTags(tags), state, providerAgent: provider, listingId: new Uint8Array(32),
        specHash: Buffer.from(fields.specHash, "hex"), price: 5000n, defaultDeadlineSecs: 3600n,
        requiredCapabilities: 1n, operator: authority, operatorFeeBps: 0, ratingCount: 2, totalRating: 8n,
        totalHires: 6n, version: 2n, createdAt: 10n, updatedAt: 20n, reserved: new Uint8Array(32), bump: 1,
      });
      const listing = { pda, decoded: fields, accountData: Buffer.from(bytes).toString("base64"),
        metadataValid: true, metadataIssues: [], lastSlot: 25, lastSignature: getBase58Decoder().decode(new Uint8Array(64)) };
      const item = { ...fields, state, pda, providerAgent: provider, priceLamports: fields.price,
        defaultDeadlineSecs: 3600, ratingCount: 2, provenance: { rawRatingAverage: 4 } };
      const fetchImpl: typeof fetch = async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === `/api/explorer/listings/${pda}`) return Response.json({ success: true, listing });
        if (path === `/listings/${pda}/agent-card.json`) return Response.json({ id: pda, providerAgent: provider, hireability: { hireable: true } });
        expect(path).toBe("/api/listings");
        return Response.json({ items: [item], total: 1 });
      };
      const sdk = createIndexerClient({ baseUrl: "http://localhost", fetchImpl });
      expect((await sdk.getListing(pda)).decoded.state).toBe(wireState);
      const adapter = createHostedServices({ fetchImpl });
      const [cold] = await adapter.listServices({ listing: pda, state: stateFilter });
      const [catalog] = await adapter.listServices({ state: stateFilter });
      expect(catalog).toMatchObject({ listing: pda, deliverySecs: 3600, rating: 4, ratingCount: 2, jobsDone: 0, tags });
      expect(cold).toMatchObject(catalog!);
    },
  );

  it.each([
    ["every counted row is there", [200, 201, 200], [1, 2, 3]],
    ["a page adds none", [200, 201, 205, 205], [1, 2, 3, 4]],
  ])("reads through moving counts, slots and overlapping rows until %s", async (_end, totals, read) => {
    const asked: number[] = [];
    const pages = [rows.slice(0, 100), rows.slice(99, 199), [rows[198], rows[199]], [rows[199]]];
    const adapter = createHostedServices({ fetchImpl: async input => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      asked.push(page);
      return Response.json({ page, items: pages[page - 1], total: totals[page - 1], slot: page });
    } });
    for (let i = 0; i < 2; i++)
      expect((await adapter.listServices()).map(row => row.listing)).toEqual(rows.map(row => row.pda));
    expect(asked).toEqual(read);
  });

  it("stops at an empty page even if the count says more, but never publishes a failed page", async () => {
    const asked: number[] = [];
    const adapter = createHostedServices({ fetchImpl: async input => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      asked.push(page);
      if (asked.length === 2) return new Response(null, { status: 503 });
      return Response.json({ page, total: 200, items: page === 1 ? rows.slice(0, 100) : [] });
    } });
    await expect(adapter.listServices()).rejects.toMatchObject({ code: "NETWORK" });
    expect(await adapter.listServices()).toHaveLength(100);
    expect(asked).toEqual([1, 2, 2]);
  });

  it("bounds the whole scan, resumes at the interrupted page, and reads a cold ID while it is busy", async () => {
    let blocked = true;
    let onSecond!: () => void;
    const second = new Promise<void>((resolve) => { onSecond = resolve; });
    const asked: number[] = [];
    const wanted = rows[199]!;
    const adapter = createHostedServices({ catalogTimeoutMs: 100, fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/api/explorer/listings/${wanted.pda}`) return Response.json({ listing: {
        pda: wanted.pda, metadataValid: true, decoded: { ...wanted, provider: wanted.providerAgent, price: wanted.priceLamports },
      } });
      if (url.pathname.endsWith("/agent-card.json")) return Response.json({ id: wanted.pda, providerAgent: wanted.providerAgent, hireability: { hireable: true } });
      if (url.searchParams.has("providerAgent")) return Response.json({ total: 1, items: [wanted] });
      const page = Number(url.searchParams.get("page"));
      asked.push(page);
      if (blocked && page === 2) { onSecond(); return new Promise<Response>(() => {}); }
      return Response.json({ slot: 2, page, total: 200, items: rows.slice((page - 1) * 100, page * 100) });
    } });
    const full = adapter.listServices();
    const timeout = expect(full).rejects.toMatchObject({ code: "NETWORK" });
    await second;
    expect(await adapter.listServices({ listing: wanted.pda })).toMatchObject([{ listing: wanted.pda }]);
    await timeout;
    blocked = false;
    expect(await adapter.listServices()).toHaveLength(200);
    expect(asked).toEqual([1, 2, 2]);
  });
});

describe("an exact listing read from the explorer", () => {
  const pda = id(11), provider = id(12), authority = id(13);
  const specUri = "https://agenc.ag/specs/" + "a".repeat(135 - "https://agenc.ag/specs/".length);
  const fields = {
    name: "Translator", category: "writing", tags: ["english"], provider, authority, state: "Active", price: "5000", priceMint: null,
    specHash: "cd".repeat(32), specUri, openJobs: 0, maxOpenJobs: 4,
    totalHires: "1", version: "1", createdAt: "10", updatedAt: "20",
  };
  const struct = getServiceListingEncoder().encode({
    ...fields, name: values.encodeListingName(fields.name), category: values.encodeListingCategory(fields.category),
    tags: values.encodeListingTags(fields.tags), state: ListingState.Active, providerAgent: provider, listingId: new Uint8Array(32),
    specHash: Buffer.from(fields.specHash, "hex"), price: 5000n, defaultDeadlineSecs: 3600n,
    requiredCapabilities: 1n, operator: authority, operatorFeeBps: 0, ratingCount: 0, totalRating: 0n,
    totalHires: 1n, version: 1n, createdAt: 10n, updatedAt: 20n, reserved: new Uint8Array(32), bump: 1,
  });
  // The provider description uses a separate fetcher from the explorer.
  const read = (account: Uint8Array, publicFetcher = vi.fn(async (_uri: string) => new Uint8Array())) =>
    createHostedServices({ publicFetcher, fetchImpl: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === `/api/explorer/listings/${pda}`) return Response.json({ success: true, listing: {
        pda, decoded: fields, accountData: Buffer.from(account).toString("base64"), metadataValid: true, metadataIssues: [] } });
      if (path === `/listings/${pda}/agent-card.json`) return Response.json({ id: pda, providerAgent: provider, hireability: { hireable: true } });
      return Response.json({ items: [{ ...fields, state: 0, pda, providerAgent: provider, priceLamports: "5000" }], total: 1 });
    } }).listServices({ listing: pda, state: "active" });

  it("accepts the spare space of a 697-byte account whose listing ends at 544 bytes", async () => {
    expect(struct.length).toBe(544);
    const account = new Uint8Array(697);
    account.set(struct);
    const description = vi.fn(async (_uri: string) => new Uint8Array());
    expect(await read(account, description)).toMatchObject([{ listing: pda, providerAgent: provider, priceLamports: 5000n, deliverySecs: 3600 }]);
    expect(description).toHaveBeenCalledExactlyOnceWith(specUri);
  });

  it("still refuses an account too short for its listing, or without the listing discriminator", async () => {
    await expect(read(struct.slice(0, 500))).rejects.toMatchObject({ code: "NETWORK", message: "The service could not be read." });
    const foreign = new Uint8Array(697);
    foreign.set(struct);
    foreign[0] = foreign[0]! ^ 0xff;
    await expect(read(foreign)).rejects.toMatchObject({ code: "NETWORK", message: "The service could not be read." });
  });
});
