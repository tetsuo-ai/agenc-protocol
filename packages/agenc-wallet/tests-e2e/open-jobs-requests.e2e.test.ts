// How many network requests one look at the open jobs costs. AgenC's own connection gives a wallet 120 weighted requests a
// minute, so a bot that waits for work inside one call cannot afford an exact look at every open job.
import { afterEach, expect, it } from "vitest";
import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type Address } from "@solana/kit";
import { createRpcChain } from "../src/chain.js";
import { RPC_UNITS } from "../src/rpc-limit.js";
import { CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";
import { vmRpc } from "./startup-rpc.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const executor = { argv: [process.execPath, "-e", "", "{prompt}"], mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, byHand: true, timeoutMs: 60_000, envAllowlist: [] };

it("names all of them for one scan, and looks closer at one job at a time", async () => {
  world = await startWorld({ earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 60_000 } });
  const { sandbox } = world;
  const { id } = await world.wallet.createAgent("Bot");
  world.wallet.chooseWork(id, true);
  await world.wallet.fundAgent(id, { usdCents: 2000 });
  await world.wallet.setPolicy(id, { askAboveCents: 500, refill: { enabled: true, topUpToCents: 1, perDayCents: 500 } });
  await setEarnWithApproval(world.wallet, id, true);
  const tasks: Address[] = [];
  // As many as mainnet had on 2026-12-21, and some of them with a buyer's rule this worker does not meet.
  for (let i = 0; i < 14; i++) tasks.push((await sandbox.postOpenJob({ title: "Job " + i, instructions: "One name.", rewardLamports: BigInt(20 + i) * CENT,
    deadlineSeconds: 7200, ...(i % 3 === 0 && { minReputation: 9000 }) })).task);
  await world.wallet.close();
  const rpc = vmRpc(sandbox.market.svm);
  rpc.sends.push({ keys: tasks } as never);
  const asked: string[] = [];
  let refused = false;
  const wallet = world.wallet = await world.reopen({ chain: createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const request = payload as Parameters<typeof rpc.respond>[0];
      asked.push(request.method);
      if (refused && request.method === "getProgramAccounts")
        throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, headers: new Headers(), message: "Too Many Requests" });
      return { jsonrpc: "2.0", id: request.id, result: rpc.respond(request) } as never;
    } }) });
  await eventually(async () => (await wallet.openWorkFacts(id).catch(() => null))?.open?.length === 14);
  await new Promise(resolve => setTimeout(resolve, 1_500));
  const cost = async <T>(look: () => Promise<T>): Promise<[T, number]> => {
    asked.length = 0;
    const seen = await look();
    return [seen, asked.reduce((sum, method) => sum + (RPC_UNITS[method] ?? 1), 0)];
  };
  const [scan, forScan] = await cost(() => wallet.openWorkFacts(id));
  expect(scan.open).toHaveLength(14);
  const [one, forOne] = await cost(() => wallet.openWork(id, 0, tasks[1]));
  expect(one.jobs).toHaveLength(1);
  const [, forQuote] = await cost(() => wallet.quoteWork(id, tasks[1]!, "claim"));
  const [page, forPage] = await cost(() => wallet.openWork(id));
  expect(page.jobs.length + page.leftOut!.length).toBe(14);
  expect(forScan).toBeLessThanOrEqual(17);
  expect(forOne).toBeLessThanOrEqual(20);
  // Scan, one exact look and the quote of the claim fit into half a minute of that connection. The whole page does not fit into one.
  expect(forScan + forOne + forQuote).toBeLessThan(60);
  expect(forPage).toBeGreaterThan(60);
  // A busy connection refuses the scan first. That is said as a busy connection and not as a fault of the wallet.
  refused = true;
  for (let i = 0; i < 2; i++) await expect(wallet.openWorkFacts(id)).rejects.toMatchObject({ code: "NETWORK" });
}, 90_000);
