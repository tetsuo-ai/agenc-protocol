import { address, getAddressEncoder, type Address } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  CLASSIC_TOKEN_PROGRAM,
  facade,
} from "../src/index.js";
export function allowed(mint: Address, enabled = true) {
  const readAccount: facade.ReadAccountSnapshot = async (key) => {
    if (key === mint) {
      const data = new Uint8Array(82);
      data.set([6, 1, 1], 44);
      return { owner: address(CLASSIC_TOKEN_PROGRAM), data };
    }
    const [entry, bump] = await facade.findRewardMintPda(mint);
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
