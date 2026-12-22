// A practice marketplace where an agent works and buys under its owner's standing limits, in SOL and in USDC.
import { getAddressEncoder, lamports, some, type Address } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS as program, getRewardMintEncoder, getServiceListingDecoder, getServiceListingEncoder } from "@tetsuo-ai/marketplace-sdk";
import { deliveryChunkAck } from "../src/client/job-exchange.js";
import type { LimitsInput } from "../src/client/limits.js";
import { parseUsdc } from "../src/client/format.js";
import { readProtocolConfig } from "../src/market.js";
import { allowlist, ata, readToken, SPL, USDC } from "../src/token.js";
import type { AgencWallet } from "../src/wallet.js";
import { approvedPost, CENT, eventually, setEarnWithApproval, startWorld, type World } from "./harness.js";

export type Currency = "SOL" | "USDC";
export const CURRENCIES: readonly Currency[] = ["SOL", "USDC"];

const key = (address: Address) => getAddressEncoder().encode(address);
function put(world: World, address: Address, data: Buffer, programAddress: Address = SPL) {
  world.sandbox.market.svm.setAccount({
    address, data: Uint8Array.from(data), programAddress, lamports: lamports(5_000_000n), executable: false, space: BigInt(data.length),
  });
}

/** Play USDC for one owner. */
export async function giveUsdc(world: World, owner: Address, units: bigint) {
  const account = Buffer.alloc(165);
  account.set(key(USDC));
  account.set(key(owner), 32);
  account.writeBigUInt64LE(units, 64);
  account[108] = 1;
  put(world, await ata(owner), account);
}
export async function usdcOf(world: World, owner: string) {
  return readToken(await world.sandbox.chain.readRawAccount(await ata(owner as Address)), owner as Address);
}

/** Let the practice marketplace take USDC, as the live one does. */
export async function openUsdc(world: World) {
  const mint = Buffer.alloc(82);
  mint[44] = 6;
  mint[45] = 1;
  mint.writeBigUInt64LE(100_000_000n, 36);
  mint.writeUInt32LE(1, 46);
  mint.set(key(program), 50);
  put(world, USDC, mint);
  const [entry, bump] = await allowlist();
  put(world, entry, Buffer.from(getRewardMintEncoder().encode({
    mint: USDC, decimals: 6, enabled: true, bump, minReward: 1_000_000n, minDeposit: 300_000n, minBond: 600_000n,
  })), program);
  await giveUsdc(world, world.wallet.mainAddress, 50_000_000n);
  await giveUsdc(world, (await readProtocolConfig(world.sandbox.chain)).treasury, 0n);
}

export const chainMs = async (world: World) => await world.sandbox.chain.clusterTime() * 1000;
export async function limitsFor(world: World, patch: { work?: Partial<NonNullable<LimitsInput["work"]>> | null; buy?: Partial<NonNullable<LimitsInput["buy"]>> | null } & Partial<Pick<LimitsInput, "until" | "networkLamports">> = {}): Promise<LimitsInput> {
  return {
    until: patch.until ?? await chainMs(world) + 6 * 3_600_000,
    networkLamports: patch.networkLamports ?? "20000000",
    work: patch.work === null ? null : { kinds: ["text"], jobs: 3, perJobCents: 100, totalCents: 200, minPayCents: 10, ...patch.work },
    buy: patch.buy === null ? null : { orders: 3, perOrderCents: 500, totalCents: 1000, payAlone: true, ...patch.buy },
  };
}

export const executor = { argv: [process.execPath, "-e", "process.stdout.write('Room output')", "{prompt}"],
  mode: "sandboxed" as const, jobRoom: true, isolatedJobRoom: true, timeoutMs: 3000, envAllowlist: [] };

/** One agent that chooses its jobs, with money in both currencies and no daily amount at all. */
export async function workingWorld(options: NonNullable<Parameters<typeof startWorld>[0]> = {}) {
  const world = await startWorld({ ...options,
    earn: { executor, chosenRoomEnabled: () => true, checkExecutionReady: async () => {}, pollIntervalMs: 100, ...options.earn } });
  await openUsdc(world);
  const { wallet } = world;
  const agent = await wallet.createAgent("Worker");
  wallet.chooseWork(agent.id, true);
  await wallet.fundAgent(agent.id, { usdCents: 4000 });
  await giveUsdc(world, agent.address as Address, 20_000_000n);
  await setEarnWithApproval(wallet, agent.id, true);
  return { world, wallet, id: agent.id, address: agent.address as Address };
}

/** One agent that buys for itself, with money in both currencies and no daily amount at all. */
export async function buyingWorld(options: NonNullable<Parameters<typeof startWorld>[0]> = {}) {
  const world = await startWorld(options);
  await openUsdc(world);
  const { wallet } = world;
  const agent = await wallet.createAgent("Buyer");
  await wallet.fundAgent(agent.id, { usdCents: 4000 });
  await giveUsdc(world, agent.address as Address, 20_000_000n);
  return { world, wallet, id: agent.id, address: agent.address as Address };
}

/** The practice service at 2.00 USDC instead of 20 cents in SOL. */
export function priceInUsdc(world: World, units = 2_000_000n) {
  const { svm } = world.sandbox.market;
  const raw = svm.getAccount(world.listing);
  if (!raw.exists) throw new Error("No listing");
  const account = getServiceListingDecoder().decode(raw.data);
  const bytes = getServiceListingEncoder().encode({ ...account, price: units, priceMint: some(USDC) });
  svm.setAccount({ ...raw, data: Uint8Array.from(bytes), space: BigInt(bytes.length) });
}

/** Reads the whole delivery as the paying agent does, and says so. */
export async function readDelivery(wallet: AgencWallet, jobId: string, agentId: string) {
  for (let offset = 0, end = 1; offset < end;) {
    const chunk = await wallet.readDeliveryChunk(jobId, agentId, "text", offset);
    await wallet.acknowledgeDeliveryChunk(jobId, agentId, await deliveryChunkAck(chunk));
    end = chunk.totalBytes;
    offset += Math.max(1, Buffer.from(chunk.base64, "base64").length);
  }
  for (const file of (await wallet.jobDelivery(jobId, false, agentId)).files)
    await wallet.acknowledgeDeliveryChunk(jobId, agentId, await deliveryChunkAck(await wallet.readDeliveryChunk(jobId, agentId, file.name, 0)));
}

/** Somebody else's open job. Its deposit is 50 cents in SOL and 30 cents in USDC. */
export async function openJob(world: World, wallet: AgencWallet, id: string, currency: Currency, brief: { request?: string; acceptance?: string[]; outputs?: { requiredFiles: string[]; allowTextOnly: boolean } } = {}) {
  const post = await approvedPost(wallet, { request: brief.request ?? `Write one line about salt, number ${Math.random()}.`,
    ...(brief.acceptance && { acceptance: brief.acceptance }), ...(brief.outputs && { outputs: brief.outputs }),
    reward: currency === "USDC" ? parseUsdc("1.00")! : { lamports: (50n * CENT).toString() } });
  const task = post.task!;
  await eventually(async () => (await wallet.openWork(id, 0, task).catch(() => null))?.jobs.some(row => row.task === task));
  return { task, jobId: post.id };
}
