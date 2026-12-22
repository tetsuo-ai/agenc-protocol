// USDC on the local chain, set by hand: the mint, the marketplace's terms for it, and balances.
import { getAddressEncoder, lamports, type Address } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, getRewardMintEncoder } from "@tetsuo-ai/marketplace-sdk";
import { readProtocolConfig } from "../src/market.js";
import type { Sandbox } from "../src/sandbox.js";
import { allowlist, ata, readToken, SPL, USDC } from "../src/token.js";

export async function setUsdc(sandbox: Sandbox, owner: string, units: bigint): Promise<void> {
  const data = Buffer.alloc(165);
  data.set(getAddressEncoder().encode(USDC));
  data.set(getAddressEncoder().encode(owner as Address), 32);
  data.writeBigUInt64LE(units, 64);
  data[108] = 1;
  put(sandbox, await ata(owner as Address), data, SPL);
}

export async function usdcOf(sandbox: Sandbox, owner: string): Promise<bigint> {
  return readToken(await sandbox.chain.readRawAccount(await ata(owner as Address)), owner as Address) ?? 0n;
}

/** The marketplace takes USDC from 1.00 up, and the treasury has an account for its share. */
export async function enableUsdc(sandbox: Sandbox): Promise<void> {
  const mint = Buffer.alloc(82);
  mint.set([6, 1], 44);
  mint.writeBigUInt64LE(1_000_000_000n, 36);
  put(sandbox, USDC, mint, SPL);
  const [entry, bump] = await allowlist();
  put(sandbox, entry, getRewardMintEncoder().encode({ mint: USDC, decimals: 6, enabled: true, bump, minReward: 1_000_000n, minDeposit: 300_000n, minBond: 600_000n }),
    AGENC_COORDINATION_PROGRAM_ADDRESS);
  await setUsdc(sandbox, (await readProtocolConfig(sandbox.chain)).treasury, 0n);
}

function put(sandbox: Sandbox, address: Address, data: ArrayLike<number>, programAddress: Address): void {
  const space = BigInt(data.length);
  const { svm } = sandbox.market;
  svm.setAccount({ address, data: Uint8Array.from(data), programAddress, space, executable: false, lamports: lamports(svm.minimumBalanceForRentExemption(space)) });
}
