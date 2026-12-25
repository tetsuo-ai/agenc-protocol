// The two places a delivery can be kept in: the store with its upload route, and the marketplace registry with its tickets.
// Both check what the ones on the internet check.
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { getAddressDecoder, getAddressEncoder, type Address, type KeyPairSigner } from "@solana/kit";
import { JobSpecError, JobSpecUnreachableError } from "@tetsuo-ai/agenc-worker";
import { artifactUploadMessage, createHostedServices, type HostedServicesOptions } from "../src/services.js";

export const STORE = "https://store.test";
export const ROUTE = "https://site.test/api/artifacts";
export const REGISTRY = "https://registry.test/api/artifacts";
export const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** How a paused site answers, GET and POST alike. */
export const paused = () => new Response("This deployment is temporarily paused", { status: 503, headers: { "x-vercel-error": "DEPLOYMENT_PAUSED" } });
/** Never answers. Ends when the caller gives up. */
export const hanging = (signal?: AbortSignal | null) => new Promise<Response>((_, reject) => {
  if (signal?.aborted) reject(signal.reason);
  signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
});
export const cut = async (): Promise<Response> => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); };

/** A wallet that signs at once, so that a test clock decides alone how long a step takes. */
export function quickSigner(): KeyPairSigner {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const address = getAddressDecoder().decode(publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  return { address, signMessages: async (messages: { content: Uint8Array }[]) =>
    messages.map(({ content }) => ({ [address]: new Uint8Array(sign(null, content, privateKey)) })) } as unknown as KeyPairSigner;
}

function signedBy(wallet: string, message: string, signature: string): boolean {
  const key = createPublicKey({ format: "der", type: "spki",
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(getAddressEncoder().encode(wallet as Address))]) });
  return verify(null, Buffer.from(message), key, Buffer.from(signature, "base64"));
}

/** The registry lets a program write only when it says which one it is, in these forms. */
const CLIENT: Record<string, RegExp> = {
  "x-agenc-install-id": /^[a-z0-9][a-z0-9_-]{7,79}$/, "x-agenc-distribution": /^(signed-binary|package-or-source)$/, "x-agenc-version": /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/,
  "x-agenc-channel": /^(stable|next)$/, "x-agenc-platform": /^(macos|windows|linux)$/, "x-agenc-arch": /^(arm64|x64)$/,
};

export function twoPlaces(now = () => Date.now()) {
  const places = {
    /** Every request, in order: "POST site", "GET registry" and so on. */
    asked: [] as string[],
    /** What stands in for the store's upload route. Null, or nothing said: the route works. */
    route: null as ((signal?: AbortSignal | null) => Response | void | Promise<Response | void>) | null,
    /** What the registry says to a ticket, an upload or a read in place of doing it. */
    ticket: null as (() => Response | Promise<Response>) | null,
    put: null as (() => Response | Promise<Response>) | null,
    read: null as (() => Uint8Array | Promise<Uint8Array>) | null,
    /** What it says to an upload that it took. Null: that it took it. */
    took: null as (() => Response | Promise<Response>) | null,
    /** Whether the store's files can be read. "silent": it does not say. */
    storeReads: true as boolean | "silent",
    store: new Map<string, Uint8Array>(),
    registry: new Map<string, Uint8Array>(),
    tickets: new Map<string, { hash: string; size: string }>(),
    /** The registrations that tickets were asked for with. */
    agents: [] as unknown[],
    /** What the program said about itself, once for every write to the registry. */
    clients: [] as string[],
  };
  const answer = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET", headers = new Headers(init?.headers);
    const unnamed = Object.entries(CLIENT).some(([name, form]) => !form.test(headers.get(name) ?? ""));
    if (url.startsWith("https://registry.test/") && method !== "GET")
      places.clients.push(Object.keys(CLIENT).map(name => headers.get(name)).join(" "));
    if (url === ROUTE && method === "POST") {
      places.asked.push("POST site");
      const said = await places.route?.(init?.signal);
      if (said) return said;
      const bytes = init!.body as Uint8Array, wallet = headers.get("x-agenc-wallet")!, ts = Number(headers.get("x-agenc-ts"));
      if (Math.abs(now() - ts) > 600_000 || !signedBy(wallet, artifactUploadMessage(sha(bytes), wallet, ts), headers.get("x-agenc-signature")!)) return json({ error: "no" }, 401);
      places.store.set(sha(bytes), Uint8Array.from(bytes));
      return json({ uri: `${STORE}/artifacts/${sha(bytes)}`, sha256: sha(bytes), bytes: bytes.length });
    }
    if (url === "https://registry.test/api/artifact-upload-tickets" && method === "POST") {
      places.asked.push("POST ticket");
      if (places.ticket) return places.ticket();
      if (unnamed) return json({ error: { code: "HOSTED_ENTITLEMENT_METADATA_REQUIRED" } }, 403);
      const body = JSON.parse(String(init!.body)) as Record<string, string>;
      const message = `AgenC artifact upload ticket v1\nauthority=${body.authority}\nagentPda=${body.agentPda ?? ""}\nartifactSha256=${body.artifactSha256}\nsizeBytes=${body.sizeBytes ?? ""}\nissuedAt=${body.issuedAt}`;
      if (Math.abs(now() - Date.parse(body.issuedAt!)) > 300_000) return json({ error: { code: "ARTIFACT_UPLOAD_TICKET_STALE" } }, 400);
      if (!signedBy(body.authority!, message, body.signature!)) return json({ error: { code: "ARTIFACT_UPLOAD_TICKET_SIGNATURE_INVALID" } }, 401);
      places.agents.push(body.agentPda);
      const ticket = randomUUID();
      places.tickets.set(ticket, { hash: body.artifactSha256!, size: body.sizeBytes! });
      return json({ ok: true, ticket, artifactSha256: body.artifactSha256, header: "x-agenc-artifact-upload-ticket" }, 201);
    }
    if (url.startsWith(`${REGISTRY}/`) && method === "PUT") {
      places.asked.push("PUT registry");
      if (places.put) return places.put();
      if (unnamed) return json({ error: { code: "HOSTED_ENTITLEMENT_METADATA_REQUIRED" } }, 403);
      const bytes = init!.body as Uint8Array, hash = url.slice(REGISTRY.length + 1), ticket = places.tickets.get(headers.get("x-agenc-artifact-upload-ticket") ?? "");
      if (ticket?.hash !== hash) return json({ error: { code: "ARTIFACT_REGISTRY_UNAUTHORIZED" } }, 401);
      if (ticket.size !== String(bytes.length) || sha(bytes) !== hash) return json({ error: { code: "ARTIFACT_HASH_MISMATCH" } }, 400);
      places.registry.set(hash, Uint8Array.from(bytes));
      if (places.took) return places.took();
      return json({ ok: true, artifactSha256: hash, sizeBytes: bytes.length }, 201);
    }
    throw new Error(`no such place: ${method} ${url}`);
  };
  // A request that its sender gives up ends at once, whatever the place still does.
  const fetchImpl = ((input, init) => Promise.race([answer(input, init), hanging(init?.signal)])) as typeof fetch;
  const publicFetcher = async (uri: string) => {
    const hash = uri.slice(-64), registry = uri.startsWith(`${REGISTRY}/`);
    places.asked.push(registry ? "GET registry" : "GET store");
    if (registry && places.read) return places.read();
    if (!registry && places.storeReads === "silent") return new Promise<Uint8Array>(() => {});
    if (!registry && !places.storeReads) throw new JobSpecUnreachableError("503 Service Unavailable");
    const bytes = (registry ? places.registry : places.store).get(hash);
    if (!bytes) throw Object.assign(new JobSpecError("404 Not Found"), { status: 404 });
    return bytes;
  };
  const services = (more: Partial<HostedServicesOptions> = {}) => createHostedServices({ fetchImpl, publicFetcher, now,
    artifactBaseUrl: STORE, artifactUploadUrl: ROUTE, artifactRegistryUrl: REGISTRY, ...more });
  return { places, services };
}
