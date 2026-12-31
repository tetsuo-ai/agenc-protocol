import { WHILE_ASLEEP_LEAST_SECS } from "./attendance.js";
import { agentOffers, wantedDeliverySecs, type AgentRecord, type OfferRecord } from "./store.js";

export type SellerEffect = { offer: OfferRecord; enableEarns?: true; setupId?: string } | { minPayCents: number };
interface SellerSetupReceipt {
  action: string;
  quoteId: string;
  offerId: string;
  fundedLamports: string;
  signature: string | null;
}
declare module "./store.js" {
  interface AgentRecord { serviceSetups?: Record<string, SellerSetupReceipt> }
}
export interface SellerDecision {
  quoteId: string;
  action: string;
  effect: SellerEffect;
  expiresAt: number;
  fundedLamports?: string;
}

export function saveSellerOffer(agent: AgentRecord, offer: OfferRecord): void {
  const list = agentOffers(agent);
  const previous = list.find((entry) => entry.id === offer.id);
  if (previous) {
    // The chain may have confirmed a listing operation while the quote was open.
    offer = { ...offer, listing: previous.listing, listed: previous.listed, signatures: previous.signatures };
    // A new price or new words change nothing about it. A shorter time to deliver ends it.
    if (previous.whileAsleep && offer.wanted && wantedDeliverySecs(offer) >= WHILE_ASLEEP_LEAST_SECS) offer.whileAsleep = true;
    if (previous.checkPayments) offer.checkPayments = previous.checkPayments;
    if (previous.specHashHex === offer.specHashHex) {
      if (previous.approval) offer.approval = previous.approval;
      if (previous.renewal) offer.renewal = previous.renewal;
      offer.approvalAttemptAt = previous.approvalAttemptAt ?? null;
      offer.specUri = previous.specUri ?? null;
      offer.refused = previous.refused;
      offer.lastCheckAt = previous.lastCheckAt;
    }
  }
  agent.earn.offers = previous ? list.map(entry => entry.id === offer.id ? offer : entry) : [...list, offer];
  delete agent.earn.offer;
}

/** Apply only inside the journal write that resolves the funding signature. */
export function applySellerDecision(agent: AgentRecord, decision: SellerDecision, landed: boolean, signature?: string): void {
  const receipts = agent.earn.sellerDecisions ??= {};
  receipts[decision.quoteId] = { action: decision.action, landed, ...(signature && { signature }) };
  // Older IDs remain spent after eviction: only a live quote can authorize a send.
  const ids = Object.keys(receipts);
  if (ids.length > 128) delete receipts[ids[0]!];
  if (!landed) return;
  const current = !agent.earn.preferenceId || agent.earn.preferenceId === decision.quoteId;
  if ("offer" in decision.effect) {
    // The same journal write both spends the quote and limits the first sweep.
    agent.earn.chooseOpenJobs ??= true;
    if (decision.effect.setupId) {
      (agent.serviceSetups ??= {})[decision.effect.setupId] = {
        quoteId: decision.quoteId, action: decision.action, offerId: decision.effect.offer.id,
        fundedLamports: decision.fundedLamports ?? "0", signature: signature ?? null,
      };
    }
    saveSellerOffer(agent, { ...decision.effect.offer, fundingConfirmed: true });
    if (current && decision.effect.enableEarns && agent.earn.retiredAt == null) {
      agent.earn.enabled = true;
      agent.earn.lastError = null;
    }
  }
  else if (current) {
    for (const offer of agentOffers(agent)) {
      if (offer.wanted) offer.fundingConfirmed = true;
    }
    agent.earn.enabled = agent.earn.retiredAt == null;
    if (decision.action === "start-manual") agent.earn.chooseOpenJobs = true;
    else if (agentOffers(agent).length === 0) agent.earn.chooseOpenJobs ??= false;
    agent.earn.minPayCents = decision.effect.minPayCents;
    agent.earn.lastError = null;
  }
}
