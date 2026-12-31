import type { Money } from "./types.js";

export type ReviewAction = "change" | "reject" | "dispute";
export interface ReviewAttachment { uri: string; hash: string }
export interface ReviewDraft {
  action: ReviewAction;
  note: string;
  attachments: ReviewAttachment[];
  quoteId: string;
}
export interface ReviewConfirmation extends ReviewDraft {
  files?: { name: string; base64: string }[];
  /** The person was told that anybody can read this note and these files. Needed when the record says `notesNeedConsent`. */
  publicNote?: true;
}
export interface ReviewQuote {
  id: string;
  actions: ReviewAction[];
  /** Per-action network fee ceiling, including the priority fee. */
  fee: Money;
  maximumPriorityFee?: Money;
  rejectionTotal: Money;
  disputeTotal: Money;
  rejectionRent: Money;
  disputeRent: Money;
  bond: Money;
  treasury?: string;
  payer?: string;
  dailyLimitCents?: number | null;
  /**
   * SOL the paying agent's own balance lacks for each decision, counted anew at each read: its cost and the network's
   * minimum. Behind the owner's lock only. Empty: enough is there. Absent: not known.
   */
  missing?: { approve?: Money; change?: Money; reject?: Money };
  /** Only true permits payment. Null means the required files still need checking. */
  canPay: boolean | null;
  paymentBlockedReason?: string;
  /** Required file names that are absent from this delivery or could not be verified. */
  missingRequiredFiles?: string[];
  /**
   * The delivery is one plain text, and the job names one text file (0.1.37). The marketplace's command line hands a
   * file in this way. A person who read the text may pay for it, so `canPay` is true for them and stays false for an agent.
   */
  textAsFile?: true;
  /** First time to ask for a missing public file (ms), even before the next background check. */
  fileChangeAt?: number;
  /** The buyer decision checks this round and hash during execution. */
  submissionBound?: true;
  submissionCount: number;
  deliveryHash: string;
  /** The task's claim generation for the reviewed claim. The decision checks it during execution. */
  claimGeneration?: string;
  claim?: string;
  reviewEndsAt: number;
  reviewWindowSeconds: number;
  estimatedResubmitBy: number | null;
}
export interface ReviewedDelivery { deliveryHash: string; submissionCount: number }
export interface ReviewEntry {
  action: ReviewAction | "approve";
  intendedDelivery?: ReviewedDelivery | undefined;
  appliedDelivery?: ReviewedDelivery | undefined;
  /** From the payment receipt itself, including when the submission history was pruned. */
  paidDeliveryHash?: string;
  deliveryNotice?: string;
  signature: string;
  fee: Money | null;
  rent: Money | null;
  bond: Money | null;
  evidenceUri?: string;
  evidenceVerified?: boolean;
  externalEvidence?: string;
  hash: string;
  at: number;
  deadline: number | null;
  note: string | null;
  attachments: ReviewAttachment[];
}
/** The last decision, its transaction status and evidence publication progress. */
export interface ReviewPublication {
  intendedDelivery?: ReviewedDelivery;
  hashes: string[];
  published?: string[];
  signature?: string;
  confirmed: boolean;
  /** A confirmed dispute whose files or note still need to reach the evidence store. */
  evidencePending?: true;
  /** The decision. Absent from wallets before 0.1.22 round 6. */
  action?: ReviewAction | "approve";
  /**
   * Known not sent: no transaction for it was handed to the network, or the one that was can no
   * longer land, and none is being sent now. Deciding again is safe and sends it once.
   */
  notSent?: true;
  /** A decision known not sent: its note and files, to send again as they are, with the same public evidence. */
  review?: { note: string; attachments: ReviewAttachment[] };
}
export interface ReviewRecord {
  entries: ReviewEntry[];
  historyIncomplete?: boolean;
  continuation?: string;
  publication?: ReviewPublication;
  historyAvailable: boolean;
  termsAvailable: boolean;
  resubmitBy: number | null;
  quote: ReviewQuote | null;
  draft: ReviewDraft | null;
  /** The note and files of a change request, a turn-down or a dispute are published: anybody can read them. Absent from wallets before 0.1.39. */
  notesPublic?: true;
  /** The job has private files, or its text is not known just now: such a decision is sent only with `publicNote`. */
  notesNeedConsent?: true;
}
