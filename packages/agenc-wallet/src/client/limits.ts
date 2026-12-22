// The owner's standing limits: what an agent may do alone, set once. The wallet service checks them on the facts it
// read itself, right before anything is signed. Everything outside them waits for the owner.

/**
 * What a job asks for, from its verified text. "text": text alone is accepted. "files": named files must come along.
 * "contest": several work and one is paid. "service": an order for a service this agent offers.
 */
export const WORK_KINDS = ["text", "files", "pull_request", "contest", "service"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

/** Deposits and pay in US cents. */
export interface WorkLimits { kinds: WorkKind[]; jobs: number; perJobCents: number; totalCents: number; minPayCents: number }
/** Prices in US cents. `payAlone`: the agent may pay for what it ordered under these limits. */
export interface BuyLimits { orders: number; perOrderCents: number; totalCents: number; payAlone: boolean }

export interface BotLimits {
  /** Made by the wallet, new on every save. All counts belong to one id. */
  id: string;
  /** Unix ms, by the chain's clock. */
  setAt: number;
  /** Unix ms, by the chain's clock, at most 31 days ahead. */
  until: number;
  /** Most network cost and rent that does not come back, all steps together. */
  networkLamports: string;
  /** Null: the agent takes no work alone. */
  work: WorkLimits | null;
  /** Null: the agent buys nothing alone. */
  buy: BuyLimits | null;
}
/** What the owner chooses. The wallet makes `id` and `setAt`. */
export type LimitsInput = Omit<BotLimits, "id" | "setAt">;
export type LimitsEnd = "time" | "jobs" | "risk" | "orders" | "spend" | "network";

export interface LimitsView {
  /** Null while no limits hold. */
  limits: BotLimits | null;
  /** "ended": nothing new can happen under these limits any more. What is under way is still finished. */
  state: "off" | "on" | "ended";
  endedBy: LimitsEnd | null;
  /** What is left right now. A deposit or a price that comes back is left again. */
  left: { ms: number; networkLamports: string; jobs: number; riskCents: number; orders: number; spendCents: number } | null;
  /** Why the wallet itself switched the limits off, in words for the owner. Absent when it did not. */
  note?: string;
}
/** The longest time limits may run. */
export const MAX_LIMITS_MS = 31 * 86_400_000;

export interface LimitsMethods {
  /** Owner only. New limits replace the old ones and start all counts at zero. */
  "limits.set": { params: { agentId: string; limits: LimitsInput }; result: LimitsView };
  "limits.get": { params: { agentId: string }; result: LimitsView };
  /** Owner only. No new claim, order, post or own payment from now on. What is under way is still finished. */
  "limits.off": { params: { agentId: string }; result: LimitsView };
  /** An agent reads its own limits. */
  "limits.mine": { params: Record<string, never>; result: LimitsView };
  /**
   * An agent applies its own work quote (`work.quote`). A claim goes through only inside the limits: outside them the
   * answer is APPROVAL_REQUIRED and the quote stays, so the owner can still say yes to exactly this quote
   * (`work.decide`). Delivering or giving back a job in hand needs no limits.
   */
  "work.apply": { params: { id: string }; result: { approved: boolean } };
}

/** What an agent connection may call besides `AGENT_METHODS`. A paired outside connection may not. */
export const STANDING_AGENT_METHODS = ["limits.mine", "work.apply"] as const;

/** Named in `overview.capabilities` where an agent works by hand or under limits. */
export const STANDING_CAPABILITIES = ["standing-limits-v1", "by-hand-v1"] as const;
