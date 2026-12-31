import type { ListingExchangeView, ListingHeartbeat, ListingQuestion, ListingReply, SignedListing } from "./listing-exchange.js";

export interface ListingMethods {
  /** Retry a live service's renewal without changing the saved offer or its funding permissions. */
  "earn.renew": { params: { agentId: string; offerId: string }; result: {} };
  /** Owner only. Announce the key listener's lifetime or recheck one blocked seller. */
  "earn.checkRoom": { params: { ready: boolean } | { agentId: string }; result: {} };
  /**
   * In a wallet started with `earn.attended`, for a computer that falls asleep: somebody is here to do the orders for these
   * services (without `offers`: for all of the agent's) for so many seconds from now, at most 120. 0: nobody is. They go on
   * offer and come off with it, the others stay off.
   */
  "earn.attend": { params: { agentId?: string; seconds: number; offers?: string[] }; result: { until: number | null } };
  /** In the same wallet: the agent takes one of its own services off offer. Putting it back is the owner's (`earn.offer`). */
  "earn.withdraw": { params: { agentId?: string; offerId: string }; result: { status: import("./types.js").OfferView["status"] } };
  /**
   * Owner only, in the same wallet: keep one service on offer also while nobody is here, for a computer that sleeps. Its
   * orders wait until somebody looks, so it needs at least two hours to deliver. It still goes off when the limits or the
   * deposit do not cover an order, when it is taken off, and when the wallet closes. One service at a time.
   */
  "earn.keepOnOffer": { params: { agentId: string; offerId: string; on: boolean }; result: import("./types.js").AgentView };
  /** Owner only. Take one service off the marketplace for good. Refused while an order for it waits or is being done. */
  "earn.retireOffer": { params: { agentId: string; offerId: string }; result: import("./types.js").AgentView };
  "listings.preferences": { params: { agentId: string; listing: string; inquiries: boolean }; result: { inquiries: boolean } };
  "listings.inquiries": { params: { listing: string }; result: ListingExchangeView };
  "listings.message": { params: { agentId: string; message: ListingQuestion | ListingReply }; result: SignedListing };
  "listings.heartbeat": { params: { agentId: string; message: ListingHeartbeat }; result: SignedListing };
}
