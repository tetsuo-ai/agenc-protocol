// Solana decides when a hash expires. Shortening lastValidBlockHeight locally
// would only stop confirmation polling; the signed transaction could still land.
import type { GetLatestBlockhashApi, Rpc } from "@solana/kit";

/**
 * The lifetime of a buyer decision: the newest confirmed hash, with the
 * whole lifetime the node gives it (150 blocks, about 30 s on mainnet in
 * December 2026, at about 5 blocks a second). The decision is still sent once
 * and never again, and the state guards ahead of it (the submission's round
 * and proof hash, the claim's generation, the clock for a change request)
 * keep a late landing harmless, so all an older hash bought was a sooner
 * "not sent". It cost every decision: a node simulates a transaction, and so
 * preflights it, only while its hash has more than 6 blocks left (Agave's
 * MAX_PROCESSING_AGE less MAX_TRANSACTION_FORWARDING_DELAY), and the signer
 * reads the task and the submission again first, through a connection that
 * allows 2 calls a second. Chosen with 16 blocks left, the hash was refused
 * (BlockhashNotFound) about 3 s later, so on mainnet every Approve and pay,
 * Ask for changes and Turn down failed its preflight (2026-12-02); with 75
 * left, after about 15 s.
 */
export async function reviewBlockhash(rpc: Rpc<GetLatestBlockhashApi>) {
  const { value } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight };
}
