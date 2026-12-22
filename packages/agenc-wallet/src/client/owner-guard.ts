// The owner's lock (0.1.39). A host starts the service with `"owner": {"guard": true}` where other programs can reach the
// owner connection: a computer shared with a bot. The main balance and every owner step that spends or widens anything
// then need the owner's passphrase, once per step. Without that field nothing here exists and nothing changes.
import type { MethodParams, MethodResult, WalletMethod } from "./protocol.js";
import type { WalletClient } from "./socket-client.js";

export interface OwnerGuardState {
  /** The main key is sealed under a passphrase. False: only `owner.enroll` and reading work. */
  enrolled: boolean;
  /** After five wrong passphrases in a row: until when each one is refused unread (unix ms). Null: none is waiting. */
  waitUntil: number | null;
}

/** Every method the owner's passphrase can run: all but the lock's own. */
export type GuardedMethod = Exclude<WalletMethod, `owner.${string}`>;

/** What the network itself says about one signature. */
export type Finality =
  /** Final and successful: the network's own finalized answer. `at` is its block's time (unix ms), null when the network keeps none. */
  | { state: "finalized"; slot: number; at: number | null }
  /**
   * "pending": seen, not final yet. "failed": final, and refused by the network. It took effect nowhere and never will.
   * "unknown": the network does not know it now. That alone does not prove that it was never sent.
   */
  | { state: "pending" | "failed" | "unknown" };
export type FinalityRow = { signature: string } & Finality;

/**
 * `secret` and `next` are the passphrase secret: exactly 32 bytes in base64, made from the passphrase by the owner's
 * screen. A wrong one answers `NOT_ALLOWED`. After five in a row every one is refused for 30 seconds, then twice as long
 * after each further wrong one, at most 15 minutes, across restarts too.
 */
export interface OwnerGuardMethods {
  "owner.state": { params: Record<string, never>; result: OwnerGuardState };
  /** Once per wallet: seal the main key under the passphrase. */
  "owner.enroll": { params: { secret: string }; result: OwnerGuardState };
  /** Is this the owner's passphrase? Opens nothing. */
  "owner.check": { params: { secret: string }; result: { ok: true } };
  "owner.change": { params: { secret: string; next: string }; result: { ok: true } };
  /** Run one owner method with the passphrase, and lock again. Answers what that method answers. */
  "owner.run": { params: { secret: string; method: GuardedMethod; params: unknown }; result: unknown };
  /** One row for each signature, in the order asked. At most 64. */
  "chain.finality": { params: { signatures: string[] }; result: { rows: FinalityRow[] } };
}

/** `owner.run` with the types of the method it runs. The caller overwrites its own copy of the secret afterwards. */
export function ownerRun<M extends GuardedMethod>(
  client: Pick<WalletClient, "call">, secret: string, method: M, params: MethodParams<M>,
): Promise<MethodResult<M>> {
  return client.call("owner.run", { secret, method, params }) as Promise<MethodResult<M>>;
}
