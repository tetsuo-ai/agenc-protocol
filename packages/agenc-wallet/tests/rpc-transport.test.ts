// What the wallet takes as an answer of its RPC endpoint: how large, how long, and how its numbers are read.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { address } from "@solana/kit";
import { parseJsonWithBigInts } from "@solana/rpc-spec-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRpcChain, isNetworkTrouble } from "../src/chain.js";
import { httpTransport, parseRpcJson } from "../src/rpc-transport.js";

const MIB = 1 << 20;
const HOSTS = [["the included connection", "https://marketplace.agenc.tech/api/rpc"], ["another endpoint", "https://rpc.example"]] as const;
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** An answer that is `head`, then as many blanks as are asked for, and never ends when `mib` is not given. */
function blanks(head: string, mib = Infinity) {
  const seen = { mib: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(head)); },
    async pull(controller) {
      if (seen.mib >= mib) { controller.close(); return; }
      if (mib === Infinity) await new Promise(resolve => setTimeout(resolve, 5));
      seen.mib += 1;
      controller.enqueue(new Uint8Array(mib === Infinity ? 1 : MIB).fill(0x20));
    },
    cancel() { seen.cancelled = true; },
  });
  return { seen, response: new Response(body) };
}
const ask = (method: string, url = "https://rpc.example") => httpTransport(url)({ payload: { jsonrpc: "2.0", id: "1", method, params: [] } });

describe("an answer of the RPC endpoint", () => {
  it.each(HOSTS)("has to be whole within its time (%s)", async (_name, url) => {
    // A thousandth of each limit.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms / 1000));
    const { seen, response } = blanks('{"jsonrpc":"2.0",');
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      init.signal!.addEventListener("abort", () => void response.body!.cancel().catch(() => undefined));
      return new Response(response.body!.pipeThrough(new TransformStream(), { signal: init.signal! }));
    }));
    const chain = createRpcChain({ network: "mainnet", rpcUrl: url, minRequestGapMs: 0 });
    await expect(chain.getBalance(address("11111111111111111111111111111111"))).rejects.toMatchObject({ code: "NETWORK",
      cause: expect.objectContaining({ message: "fetch failed: no whole answer in 60 seconds" }) });
    expect(seen.mib).toBeGreaterThan(1);
  });

  it("has to fit its size, with room for a long list of program accounts", async () => {
    const answers = [blanks("", 20), blanks("", 100), blanks('{"result":7}', 20), blanks("", 100)];
    vi.stubGlobal("fetch", vi.fn(async () => answers.shift()!.response));
    const [small, endless, list, longList] = [...answers];
    const refused = await ask("getMultipleAccounts").catch((error: unknown) => error);
    expect(refused).toMatchObject({ message: `fetch failed: the answer is larger than ${8 * MIB} bytes` });
    expect(isNetworkTrouble(refused)).toBe(true);
    await expect(ask("getTransaction")).rejects.toThrow("larger than");
    expect(await ask("getProgramAccounts")).toEqual({ result: 7n });
    await expect(ask("getProgramAccounts")).rejects.toThrow(`larger than ${32 * MIB} bytes`);
    // The rest of a refused answer is not read.
    for (const [answer, most] of [[small!, 8], [endless!, 8], [longList!, 32]] as const) {
      expect(answer.seen.cancelled).toBe(true);
      expect(answer.seen.mib).toBeLessThanOrEqual(most + 3);
    }
    expect(list!.seen).toEqual({ mib: 20, cancelled: false });
  });

  it("preserves split Unicode and exact amounts across many fragments and releases the stream", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ text: "€".repeat(2000) }).slice(0, -1) + ',"amount":9007199254740993}');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0));
        for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    await expect(ask("getSlot")).resolves.toEqual({ text: "€".repeat(2000), amount: 9007199254740993n });
    expect(body.locked).toBe(false);
  });

  it("rejects invalid UTF-8 instead of changing a JSON string", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([34, 0xff, 34]))));
    await expect(ask("getSlot")).rejects.toThrow("not valid UTF-8");
  });

  it("is taken from the address the endpoint points to, within the same limits", async () => {
    const servers = [0, 1].map(() => createServer()) as [Server, Server];
    const [endpoint, target] = await Promise.all(servers.map(server => new Promise<string>(resolve =>
      server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)))));
    servers[0].on("request", (_request, response) => { response.writeHead(308, { location: target! }).end(); });
    servers[1].on("request", (request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => { response.end(JSON.parse(body).method === "getSlot" ? '{"jsonrpc":"2.0","id":"1","result":42}' : " ".repeat(9 * MIB)); });
    });
    try {
      expect(await ask("getSlot", endpoint)).toMatchObject({ result: 42n });
      await expect(ask("getBlock", endpoint)).rejects.toThrow("larger than");
    } finally { for (const server of servers) { server.closeAllConnections(); server.close(); } }
  });
});

describe("the numbers of an answer", () => {
  it.each(["1", "-0", "0", "1.5", "1.0", "1e3", "1E+3", "-2e2", "1e-3", "1.5e3", "2E-7", "9007199254740993", "18446744073709551615", "1e400",
    '"12"', '{"1":2,"a":[3,{"b":-4}],"c":"5e6","d":"\\"7\\" \\\\","e":null,"f":true}'])("are read as Kit reads them: %s", text => {
    expect(parseRpcJson(text)).toEqual(parseJsonWithBigInts(text));
  });

  it("are refused, not computed, when they are larger than any the network has", () => {
    const start = performance.now();
    for (const text of ["1e50000000", "[1,2e+99999999]", '{"value":-1E401}', "9".repeat(8 * MIB)])
      expect(() => parseRpcJson(text), text.slice(0, 20)).toThrow("fetch failed: the answer has a number that is too large");
    expect(performance.now() - start).toBeLessThan(1_500);
  });
});
