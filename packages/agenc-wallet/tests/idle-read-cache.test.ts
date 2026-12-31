// Reads an idle wallet no longer repeats (0.1.28): the price read is shared, the rent constant is read once
// per account size, and neither changes any figure a quote, a limit or a signed amount uses.
import { describe, expect, it } from "vitest";
import type { RpcTransport } from "@solana/kit";
import { createRpcChain } from "../src/chain.js";
import { pythPrice, PYTH_RECEIVER_PROGRAM, PYTH_SOL_USD_ACCOUNT, PYTH_SOL_USD_FEED_ID } from "../src/pricing.js";

const ACCOUNT = Buffer.from(
  "IvEjY51+9M1gMUcENA3t3zcf1CRyFI8kjp0abRpesqw6zYt/1dayQwHvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1bS2BBqsBAAAAYaU9AAAAAAD4////T7X4agAAAABOtfhqAAAAAJBN1a8BAAAAp4YeAAAAAADRJPsbAAAAAAA=",
  "base64",
);
const PUBLISHED = 1_794_684_239;

describe("the price read", () => {
  it("is one read for callers asking together, and a fresh ask still always reads", async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const source = pythPrice(
      { readRawAccount: async () => { reads += 1; await gate; return { owner: PYTH_RECEIVER_PROGRAM, data: ACCOUNT, lamports: 1n }; } },
      { now: () => PUBLISHED * 1000 },
    );
    const together = Promise.all([source.solUsd(), source.solUsd(), source.solUsd()]);
    release();
    const values = await together;
    expect(reads).toBe(1);
    expect(new Set(values).size).toBe(1);
    expect(values[0]).toBeGreaterThan(0);
    // Within the cache time nothing is read; a fresh ask (a price that binds money) reads every time.
    await source.solUsd();
    expect(reads).toBe(1);
    await Promise.all([source.solUsd({ fresh: true }), source.solUsd({ fresh: true })]);
    expect(reads).toBe(3);
  });

  it("retries a failed price in ten seconds and keeps a good price for a minute", async () => {
    let reads = 0;
    let at = PUBLISHED * 1000;
    const source = pythPrice(
      { readRawAccount: async () => { if (++reads === 1) throw new Error("down"); return { owner: PYTH_RECEIVER_PROGRAM, data: ACCOUNT, lamports: 1n }; } },
      { now: () => at },
    );
    expect(await Promise.all([source.solUsd(), source.solUsd()])).toEqual([null, null]);
    expect(reads).toBe(1);
    expect(await source.solUsd()).toBeNull();
    expect(reads).toBe(1);
    at += 9_999;
    expect(await source.solUsd()).toBeNull();
    expect(source.remainingMs?.()).toBe(1);
    at++;
    expect(await source.solUsd()).toBeGreaterThan(0);
    at += 59_999;
    expect(await source.solUsd()).toBeGreaterThan(0);
    expect(reads).toBe(2);
    void PYTH_SOL_USD_FEED_ID;
  });

  it("comes with the chain's time in the same call", async () => {
    const asked: string[] = [];
    const clock = Buffer.alloc(40);
    clock.writeBigInt64LE(BigInt(PUBLISHED), 32);
    const row = (data: Buffer, owner: string) => ({ data: [data.toString("base64"), "base64"], executable: false, lamports: 1, owner, rentEpoch: 0, space: data.length });
    const transport = (async ({ payload }: { payload: { id: unknown; method: string; params: [string[]] } }) => {
      asked.push(`${payload.method} ${payload.params[0].length}`);
      return { jsonrpc: "2.0", id: payload.id, result: { context: { slot: 1 }, value: payload.params[0].map(key =>
        key === PYTH_SOL_USD_ACCOUNT ? row(ACCOUNT, PYTH_RECEIVER_PROGRAM) : row(clock, "Sysvar1111111111111111111111111111111111111")) } };
    }) as unknown as RpcTransport;
    const chain = createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.example", transport, minRequestGapMs: 0 });
    expect(await pythPrice(chain).solUsd()).toBeGreaterThan(0);
    expect(asked).toEqual(["getMultipleAccounts 2"]);
  });
});

describe("the rent constant", () => {
  function chainCounting(failFirst = false) {
    const asked: number[] = [];
    const transport = (async (config: { payload: { id: unknown; method: string; params: unknown[] } }) => {
      if (config.payload.method !== "getMinimumBalanceForRentExemption") throw new Error("unexpected " + config.payload.method);
      asked.push(Number(config.payload.params[0]));
      if (failFirst && asked.length === 1) throw new Error("down");
      return { jsonrpc: "2.0", id: config.payload.id, result: 890_880 + Number(config.payload.params[0]) };
    }) as unknown as RpcTransport;
    return { asked, chain: createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.example", transport, minRequestGapMs: 0 }) };
  }

  it("is read once per account size, with the same figure every time", async () => {
    const { asked, chain } = chainCounting();
    const first = await Promise.all([chain.getMinimumBalanceForRentExemption(0), chain.getMinimumBalanceForRentExemption(0), chain.getMinimumBalanceForRentExemption(566)]);
    const again = await Promise.all([chain.getMinimumBalanceForRentExemption(0), chain.getMinimumBalanceForRentExemption(566)]);
    expect(asked.sort()).toEqual([0, 566]);
    expect(first).toEqual([890_880n, 890_880n, 891_446n]);
    expect(again).toEqual([890_880n, 891_446n]);
  });

  it("does not keep a failed read", async () => {
    const { asked, chain } = chainCounting(true);
    await expect(chain.getMinimumBalanceForRentExemption(8)).rejects.toBeDefined();
    expect(await chain.getMinimumBalanceForRentExemption(8)).toBe(890_888n);
    expect(await chain.getMinimumBalanceForRentExemption(8)).toBe(890_888n);
    expect(asked).toEqual([8, 8]);
  });
});
