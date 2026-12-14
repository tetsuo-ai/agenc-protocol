import type { Address } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  getServiceListingDecoder,
  getServiceListingDiscriminatorBytes,
  values,
} from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "./chain.js";
import { SERVICE_STATES, type ServiceState } from "./client/discovery.js";

/**
 * A service listing as the chain has it right now: what a list of services
 * read from the marketplace's site is checked against (0.1.23). The site's
 * list can be minutes behind the chain; these few fields are what a buyer's
 * list needs to be current: whether it is on offer, for how much, and
 * whether what it says about itself is still what it committed to.
 */
export interface ListingNow {
  state: ServiceState;
  providerAgent: Address;
  /** Lowercase hex of the description the listing commits to. */
  specHashHex: string;
  priceLamports: bigint;
  /** Priced in a token, not in SOL: no buyer here can pay it. */
  tokenPriced: boolean;
  mint?: string;
  maxOpenJobs: number;
  openJobs: number;
  /** Bumped by every change of its terms or its state, never by a hire. */
  version: string;
  deliverySecs: number | null;
  operator: Address | null;
  operatorFeeBps: number;
  /** When it last changed on the chain, unix milliseconds by the cluster's clock. */
  updatedAtMs: number;
}

const NO_OPERATOR = "11111111111111111111111111111111";

/**
 * The listings at `addresses` as the chain has them now: one request for up
 * to 100 of them. Null for an address where it holds no listing this wallet
 * can read (none yet on a node behind, not the marketplace's, a layout it
 * does not know): a caller takes that as no answer. Throws when the chain
 * could not be read.
 */
export async function readListingsNow(
  chain: Pick<Chain, "readRawAccounts">,
  addresses: readonly Address[],
): Promise<Map<Address, ListingNow | null>> {
  const found = new Map<Address, ListingNow | null>();
  if (addresses.length === 0) return found;
  const accounts = await chain.readRawAccounts(addresses);
  const prefix = getServiceListingDiscriminatorBytes();
  for (const [index, listing] of addresses.entries()) {
    const raw = accounts[index];
    if (!raw || raw.owner !== AGENC_COORDINATION_PROGRAM_ADDRESS || !Array.from(prefix).every((byte, i) => raw.data[i] === byte)) {
      found.set(listing, null);
      continue;
    }
    try {
      // Listing accounts are allocated for the longest fields: the spare room after the struct is ignored.
      const [account] = getServiceListingDecoder().read(raw.data, 0);
      const state = SERVICE_STATES[Number(account.state)];
      if (state === undefined) {
        found.set(listing, null);
        continue;
      }
      found.set(listing, {
        state,
        providerAgent: account.providerAgent,
        specHashHex: values.bytesToHex(new Uint8Array(account.specHash)),
        priceLamports: account.price,
        ...(account.priceMint.__option === "Some" && {mint:account.priceMint.value}),
        tokenPriced: account.priceMint.__option === "Some",
        maxOpenJobs: account.maxOpenJobs,
        openJobs: account.openJobs,
        version: account.version.toString(),
        deliverySecs: account.defaultDeadlineSecs > 0n ? Number(account.defaultDeadlineSecs) : null,
        operator: account.operator === NO_OPERATOR ? null : account.operator,
        operatorFeeBps: account.operatorFeeBps,
        updatedAtMs: Number(account.updatedAt) * 1000,
      });
    } catch {
      // Not a listing this wallet can read.
      found.set(listing, null);
    }
  }
  return found;
}
