// Unit tests for the credential-redaction seam (audit F-8): every diagnostic
// surface — boot logs, the fatal handler, MCP tool-error results, and process
// crash handlers — shares the same sanitizer, so a provider URL carrying
// userinfo or a query-string API key can never reach stderr or the MCP client.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveMcpConfig, type EnvLike } from "../src/config.js";
import { buildToolContext } from "../src/context.js";
import { createDiagnosticSanitizer, redactUrl, sanitizeDiagnostic } from "../src/redact.js";
import { createMarketplaceMcpServer, toErrorResult, type CreateMcpServerOptions } from "../src/server.js";

const CRED_URL = "https://user:pass@mainnet.helius-rpc.com/?api-key=SECRETKEY123";
const CRED_INDEXER = "https://idx.example.com/v2/INDEXERKEY456/path";

const ENV_BACKUP: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ["AGENC_RPC_URL", "AGENC_INDEXER_URL", "AGENC_INDEXER_API_KEY"]) {
    ENV_BACKUP[key] = process.env[key];
  }
});

afterEach(() => {
  for (const key of ["AGENC_RPC_URL", "AGENC_INDEXER_URL", "AGENC_INDEXER_API_KEY"]) {
    if (ENV_BACKUP[key] === undefined) delete process.env[key];
    else process.env[key] = ENV_BACKUP[key];
  }
});

describe("redactUrl", () => {
  it("reduces credential-bearing URLs to their origin", () => {
    expect(redactUrl(CRED_URL)).toBe("https://mainnet.helius-rpc.com");
    expect(redactUrl("wss://user:pass@host:8900/ws?token=x")).toBe("wss://host:8900");
  });

  it("never echoes unparseable input", () => {
    expect(redactUrl("not a url")).toBe("<unparseable-url-redacted>");
    expect(redactUrl(undefined)).toBe("none");
    expect(redactUrl("")).toBe("none");
  });
});

describe("sanitizeDiagnostic", () => {
  it("strips the configured RPC/indexer URL (and its trimmed form) from error text", () => {
    process.env.AGENC_RPC_URL = `  ${CRED_URL} `; // config.ts trims — cover both forms
    process.env.AGENC_INDEXER_URL = CRED_INDEXER;

    const undiciStyle = `TypeError: Request cannot be constructed from a URL that includes credentials: ${CRED_URL}`;
    const out1 = sanitizeDiagnostic(undiciStyle);
    expect(out1).not.toContain("SECRETKEY123");
    expect(out1).not.toContain("user:pass");
    expect(out1).toContain("https://mainnet.helius-rpc.com");

    const sdkStyle = `indexer at ${CRED_INDEXER} responded 502 for GET /agents`;
    const out2 = sanitizeDiagnostic(sdkStyle);
    expect(out2).not.toContain("INDEXERKEY456");
    expect(out2).toContain("https://idx.example.com");
  });

  it("redacts the indexer API key wherever it appears", () => {
    process.env.AGENC_INDEXER_API_KEY = "rawkey789";
    const out = sanitizeDiagnostic("request failed with key rawkey789 in header");
    expect(out).not.toContain("rawkey789");
    expect(out).toContain("<redacted>");
  });

  it("leaves unrelated text alone", () => {
    delete process.env.AGENC_RPC_URL;
    delete process.env.AGENC_INDEXER_URL;
    expect(sanitizeDiagnostic("plain failure, no urls")).toBe("plain failure, no urls");
  });
});

describe("toErrorResult", () => {
  it("sanitizes handler error messages before they reach the MCP client", () => {
    process.env.AGENC_INDEXER_URL = CRED_INDEXER;
    const result = toErrorResult(
      "get_agent_track_record",
      new Error(`indexer at ${CRED_INDEXER} responded 502 for GET /x`),
    );
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { type: string; text: string }).text;
    expect(text).not.toContain("INDEXERKEY456");
    expect(text).toContain("https://idx.example.com");
  });
});

describe("error texts of a server built from its own configuration", () => {
  beforeEach(() => {
    for (const key of ["AGENC_RPC_URL", "AGENC_INDEXER_URL", "AGENC_INDEXER_API_KEY"]) delete process.env[key];
  });

  const forms: Array<[string, string]> = [
    ["as given", CRED_URL],
    ["with capital letters and the default port", "https://user:pass@MAINNET.helius-rpc.com:443?api-key=SECRETKEY123"],
    ["with a slash at the end", `${CRED_INDEXER}/`],
    ["with several slashes at the end", `${CRED_INDEXER}//`],
    ["with an escaped login", "https://us%40er:p%23ssw0rd%21@rpc.example.com/SECRETKEY123/"],
  ];
  it.each(forms)("know the endpoint %s", (_name, url) => {
    const sanitize = createDiagnosticSanitizer({ rpcUrl: url });
    const { href, origin, pathname } = new URL(url);
    const open = new URL(url);
    open.username = open.password = "";
    for (const shown of [url, href, href.replace(/\/+$/u, ""), open.href, origin + pathname, origin + pathname.replace(/\/+$/u, "")]) {
      const out = sanitize(`request to ${shown} failed, see https://docs.example.com/errors`);
      expect(out).not.toMatch(/SECRETKEY123|INDEXERKEY456|user:pass|us%40er|ssw0rd/u);
      expect(out).toContain(`request to ${origin}`);
      expect(out).toContain("failed, see https://docs.example.com/errors");
    }
  });

  it("know the key of a URL by itself, and leave its words alone", () => {
    const sanitize = createDiagnosticSanitizer({ rpcUrl: "https://rpc.example.com/v2/SECRETKEY123?network=mainnet&token=abc%2Bdefgh123" });
    expect(sanitize("GET /v2/SECRETKEY123/health: v2 mainnet network token abc+defgh123")).toBe(
      "GET /v2/<redacted>/health: v2 mainnet network token <redacted>");
    expect(sanitize("https://rpc.example.com/status answered 500")).toBe("https://rpc.example.com/status answered 500");
    expect(createDiagnosticSanitizer({ rpcUrl: "https://api.mainnet-beta.solana.com" })("https://api.mainnet-beta.solana.com/x"))
      .toBe("https://api.mainnet-beta.solana.com/x");
    expect(createDiagnosticSanitizer({ rpcUrl: "no url SECRETKEY123" })("bad address: no url SECRETKEY123")).toBe("bad address: <unparseable-url-redacted>");
  });

  async function call(name: string, args: Record<string, unknown>, options: CreateMcpServerOptions) {
    const { server } = createMarketplaceMcpServer(options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      return (result.content as Array<{ text: string }>)[0]!.text;
    } finally {
      await client.close();
      await server.close();
    }
  }
  const address = "11111111111111111111111111111111";
  /** Every read fails with the endpoint in its message. */
  const failing = (url: string) => new Proxy({}, { get: () => () => ({ send: async () => { throw new Error(`rpc request failed for ${url}`); } }) }) as never;

  it("come from the settings given to resolveMcpConfig, not only from process.env", async () => {
    const env: EnvLike = { AGENC_INDEXER_URL: "http://LOCALHOST:9/v2/INDEXERKEY456/", AGENC_RPC_URL: "http://127.0.0.1:9", AGENC_INDEXER_API_KEY: "rawkey789" };
    const text = await call("get_agent_track_record", { agent: address }, { context: buildToolContext(resolveMcpConfig(env)) });
    expect(text).toContain("indexer at http://localhost:9 could not be reached");
    expect(text).not.toContain("INDEXERKEY456");
  });

  it("come from the config given with a context somebody put together", async () => {
    const context = { rpc: failing(CRED_URL), read: failing(CRED_URL) };
    const text = await call("get_listing", { pda: address }, { context, config: resolveMcpConfig({ AGENC_RPC_URL: CRED_URL }) });
    expect(text).toContain("rpc request failed for https://mainnet.helius-rpc.com");
    expect(text).not.toMatch(/SECRETKEY123|user:pass/u);
  });

  it("still use process.env as the second source", async () => {
    process.env.AGENC_RPC_URL = CRED_URL;
    const context = { rpc: failing(CRED_URL), read: failing(CRED_URL) };
    for (const options of [{ context }, { context, config: { rpcUrl: "https://other.example.com" } }]) {
      expect(await call("get_listing", { pda: address }, options)).not.toMatch(/SECRETKEY123|user:pass/u);
    }
  });
});
