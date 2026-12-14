import { address, getAddressEncoder, type Address } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  CLASSIC_TOKEN_PROGRAM,
  facade,
} from "../src/index.js";
export function allowed(mint: Address, enabled = true, payer: Address = mint, balance = 1_000_000n) {
  const readAccount: facade.ReadAccountSnapshot = async (key) => {
    if (key === mint) {
      const data = new Uint8Array(82);
      data.set([6, 1, 1], 44);
      return { owner: address(CLASSIC_TOKEN_PROGRAM), data };
    }
    const [entry, bump] = await facade.findRewardMintPda(mint);
    if (key === await facade.rewardAta(payer, mint)) {
      const data = Buffer.alloc(165);
      data.set(getAddressEncoder().encode(mint));
      data.set(getAddressEncoder().encode(payer), 32);
      data[108] = 1;
      data.writeBigUInt64LE(balance, 64);
      return { owner: address(CLASSIC_TOKEN_PROGRAM), data };
    }
    if (key !== entry) return null;
    const data = new Uint8Array(67);
    data.set([
      233,
      63,
      191,
      22,
      229,
      91,
      74,
      155,
      ...getAddressEncoder().encode(mint),
      6,
      +enabled,
    ]);
    data[42] = data[50] = data[58] = 1;
    data[66] = bump;
    return { owner: AGENC_COORDINATION_PROGRAM_ADDRESS, data };
  };
  return { mint, readAccount };
}
