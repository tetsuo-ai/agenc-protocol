import type { Money } from "./types.js";

type Destination =
  | { kind: "fund" | "reclaim"; agentId: string; to?: never }
  /** With `agentId` it leaves that agent's own wallet, which then pays the network itself. Without one it leaves the main balance. */
  | { kind: "withdraw"; to: string; agentId?: string };

export type TransferRequest = Destination & (
  | { asset?: "SOL"; amount: { lamports: string } | { usdCents: number } | "all" }
  | { asset: "USDC"; amount: { units: string } }
);

/** Shared by the panel IPC and the wallet. Never infer the asset from an amount. */
export function isTransferRequest(value: unknown): value is TransferRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  const { kind, amount } = input;
  // Clients before the currency selector could only request SOL.
  const asset = Object.hasOwn(input, "asset") ? input.asset : "SOL";
  const fromAgent = kind === "withdraw" && Object.hasOwn(input, "agentId");
  if (Object.keys(input).length !== 3 + Number(Object.hasOwn(input, "asset")) + Number(fromAgent)) return false;
  if (kind === "withdraw") {
    if (typeof input.to !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(input.to)) return false;
  } else if (kind !== "fund" && kind !== "reclaim") return false;
  if ((kind !== "withdraw" || fromAgent) &&
      (typeof input.agentId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.agentId))) return false;
  if (amount === "all") return asset === "SOL";
  if (!amount || typeof amount !== "object" || Array.isArray(amount) || Object.keys(amount).length !== 1) return false;
  if (asset === "USDC") return "units" in amount && typeof amount.units === "string" &&
    /^[1-9][0-9]{0,19}$/.test(amount.units) && BigInt(amount.units) <= 0xffff_ffff_ffff_ffffn;
  if (asset !== "SOL") return false;
  if ("lamports" in amount) return typeof amount.lamports === "string" && /^[1-9][0-9]{0,18}$/.test(amount.lamports);
  return "usdCents" in amount && typeof amount.usdCents === "number" &&
    Number.isSafeInteger(amount.usdCents) && amount.usdCents > 0;
}

export type TransferQuote = {
  id: string; network: string; kind: TransferRequest["kind"]; payer: string; recipient: string;
  /** Credit and retained are in the selected asset. Fee and maximumDebit are always SOL. */
  credit: Money; fee: Money; retained: Money; maximumDebit: Money; expiresAt: number;
} & (
  /** `jobInHand`: brought back from a bot with a job in hand, what stays for handing it in or giving it back, beside the network's minimum. */
  | { asset?: "SOL"; reserveNote?: string; jobInHand?: Money } // Saved SOL receipts from before the selector have no asset.
  /** payer supplies the USDC. feePayer pays fee and rent and keeps retainedSol. */
  | { asset: "USDC"; feePayer: string; feeNote: string; rent: Money; createRecipientAccount: boolean; retainedSol: Money }
);
/** One merged entitlement per task and wallet, independent of the job journal. */
export interface UsdcCredit {
  task: string; recipient: string; credit: Money; rentRefund: Money;
}
export interface CreditRequest { task: string; recipient: string; units: string }
export interface CreditQuote extends UsdcCredit {
  kind: "collect"; asset: "USDC"; id: string; network: string; expiresAt: number;
  /** Main pays only SOL. The original wallet receives the full credit. */
  payer: string; creator: string; fee: Money; rent: Money; createRecipientAccount: boolean;
  maximumDebit: Money; retainedSol: Money;
}
export interface RatingQuote {
  id: string; jobId: string; task: string; listing: string; payer: string; score: number;
  fee: Money; rent: Money; maximumDebit: Money; expiresAt: number;
}
export interface UsdcMovement {
  signature: string;
  task: string;
  kind: "funding" | "reward" | "marketplace fee" | "operator fee" | "referrer fee" | "refund"
    | "deposit posted" | "deposit return" | "deposit award" | "bond posted" | "bond return" | "bond award" | "credit collected";
  amount: Money;
  recipient: string;
  /** The program reserved a credit instead of transferring this amount at settlement. */
  deferred: boolean;
}
export interface AccountChange {
  /** The program's receipts. Credited units are not a change to the token balance. */
  usdcCredits?: { kind: "credited" | "collected"; task: string; amount: Money }[];
  usdcMovements?: UsdcMovement[];
  /** A transaction involving the canonical USDC account can fail without a token delta. */
  usdcTransfer?: boolean;
  /** Signed change to the canonical token account, separate from the SOL delta. */
  tokenDelta?: Money;
  signature: string; account: string; delta: string; payerFee: string; at: number | null;
  externalSender: string | null; failed: boolean;
  /** The marketplace step this account's own receipt took, when it paid for one. */
  step?: "registration" | "job claim" | "job delivery" | "job release" | "dispute";
}
export interface HistoryCursor { account: string; signature: string }
export interface HistoryQuery { account?: string; jobId?: string; before?: HistoryCursor; limit?: number; /** Only what is noted here already. Nothing is asked of the network first. */ kept?: true }

export interface HistoryRow extends AccountChange {
  kind: "deposit" | "fee" | "refund" | "rent" | "transfer" | "settlement" | "job funding" | "job check" | "job update" | "rating" | "stake return" | "service setup" | "other"
    | "registration" | "job claim" | "job delivery" | "job release" | "dispute"
    | "turn-down" | "credit" | "collection";
  jobId?: string;
}

export interface ContestStakeQuote {
  id: string; jobId: string; registration: string; authority: string; expiresAt: number; sharedJobs: string[];
  reusedRegistration: boolean; obligations: string[]; stake: Money; retainedRent: Money; fee: Money; credit: Money; netCredit: Money;
}
export interface PaymentOutcome {
  collected?: Money;
  actualFee?: Money;
  canRetry?: boolean;
  asset?: TransferRequest["asset"];
  id: string; signature: string; state: "pending" | "confirmed" | "failed";
}

export interface MoneyMethods {
  "wallet.usdcCredits": { params: Record<string, never>; result: UsdcCredit[] };
  "wallet.creditQuote": { params: CreditRequest; result: CreditQuote };
  "wallet.transferQuote": { params: TransferRequest; result: TransferQuote };
  "wallet.confirmTransfer": { params: { id: string; retry?: true }; result: PaymentOutcome };
  "wallet.pendingTransfers": { params: Record<string, never>; result: { quote: TransferQuote | CreditQuote; outcome: PaymentOutcome }[] };
  "wallet.operationOutcome": { params: { id: string }; result: PaymentOutcome | null };
  "wallet.moneyHistory": { params: HistoryQuery; result: { query: Omit<HistoryQuery, "before">; next: HistoryCursor | null; rows: HistoryRow[]; gaps: { account: string; message: string }[];
    /** True while a recent move of money this wallet made is not in the history yet. */
    catchingUp?: boolean } };
  "jobs.ratingQuote": { params: { jobId: string; score: number }; result: RatingQuote };
  "jobs.publishReview": { params: { jobId: string; stars: number; text: string }; result: import("./task-review.js").SignedTaskReview };
  "jobs.contestRegistrations": { params: Record<string, never>; result: { jobId: string; agentId: string }[] };
  "jobs.contestStake": { params: { jobId: string }; result: ContestStakeQuote };
  "jobs.retireRegistration": { params: { id: string }; result: PaymentOutcome & { actualCreditLamports: string | null; actualNetLamports: string | null } };
  "earn.operation": { params: { agentId: string; quoteId: string }; result: SellerOperationReceipt | null };
}

export interface SellerOperationReceipt {
  quoteId: string; seller: string; offerId: string; listingId: string; listing: string | null; terms: string;
  metadataHash: string; priceMint?: string; priceDecimals?: number; priceLamports: string; fundedLamports: string; state: PaymentOutcome["state"];
  fundingSignature: string | null; listingSignature: string | null; network: string;
}
