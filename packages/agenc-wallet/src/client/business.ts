// Owner and agent projections shared by the wallet, Desktop and scoped broker.
import type { DeliveryFile } from "./delivery-files.js";

export interface JobParties {
  /** Kept with the verified claim even when the worker later gives it back. */
  rewardMint?: string;
  creatorWallet: string;
  creatorProfile?: string;
  workerRegistration: string | null;
  workerWallet: string | null;
  claimedAt: number | null; // Unix ms from the claim account
  workerProfile: string | null;
  /** The stock task's claim generation (Task._reserved[3..11]) when the claim was read. A release and reclaim changes it. */
  claimGeneration?: string;
}

export interface JobLink {
  jobId: string;
  role: "buying" | "working";
}
export interface JobAction extends JobLink {
  id: string;
  agentId: string;
  event: "review" | "dispute" | "refund" | "unreadable";
  finalMissingFile?: true;
  missingFiles?: string[];
  title: string;
  dueAt: number | null; // Unix ms
  stage: "new" | "soon" | "due";
}

export interface WorkInspection {
  hash: string;
  part: string;
  base64: string;
  next: number | null;
  totalBytes: number;
  files: DeliveryFile[];
  correctionCents: number;
}

export interface PortableDraft {
  id: string;
  agentId: string;
  name: string;
  description: string;
  priceCents: number | null;
  lamports?: string;
  createdAt: number;
  terms?: import("./seller-terms.js").SellerTerms;
}
export interface PortableAsset {
  sha256: string;
  base64: string;
}
export interface PortableService {
  agentId: string;
  listingId: string;
  version: string;
  // The pinned bundle manifest is itself a content-addressed asset.
  manifest: string;
  assets: PortableAsset[];
}
export interface PortableBusiness {
  version: 1;
  drafts: PortableDraft[];
  services: PortableService[];
}
export interface RecoveryView {
  restoredAt: number;
  obligations: Array<
    JobLink & {
      unclaimed?: boolean;
      title: string;
      agentId: string;
      task: string | null;
    }
  >;
  pendingSignatures: string[];
  drafts: number;
  services: number;
  requiresConsent: boolean;
}
export interface BusinessMethods {
  "jobs.inbox": {
    params: Record<string, never>;
    result: { actions: JobAction[] };
  };
  "jobs.dismiss": { params: { id: string }; result: { dismissed: boolean } };
  /** Settings > Market: turn down deliveries that cannot be read, by itself. Reads it, or sets it (owner only). */
  "jobs.unreadableSetting": { params: { on?: boolean }; result: { on: boolean } };
  "work.inspect": {
    params: {
      agentId: string;
      task: string;
      hash: string;
      part: string;
      offset: number;
    };
    result: WorkInspection;
  };
  "work.correct": {
    params: { agentId: string; task: string; hash: string; note: string };
    result: { hash: string };
  };
  /**
   * The owner's own delivery for a job this agent took, in place of its room's result (0.1.37). It sends nothing:
   * `work.quote` submit shows it with its costs and waits for the owner's yes. An agent may write for itself only.
   * `files` go beside the text, up to eight, each with the name the job asks for. Without them a job that names one
   * text file gets the text as that file. All of it must fit one message (`MAX_FRAME_BYTES`).
   */
  "work.write": {
    params: { agentId: string; task: string; text: string; claimId?: string; files?: { name: string; base64: string }[] };
    result: { hash: string };
  };
  /** `task`: the one job the worker is set up for. `closed` says why nobody can take that one now, `unavailable` that it could not be read. Without it the job is open. */
  "work.quoteManual": {
    params: { agentId: string; task?: string };
    result: import("./types.js").EarnFundingQuote & { closed?: { task: string; code: string; message: string; retryable: boolean } };
  };
  /** Figures that were asked for with a `task` are for that job: it is read once more, and nothing starts when it is not open. */
  "work.startManual": {
    params: { agentId: string; fundingQuoteId: string };
    result: import("./types.js").AgentView;
  };
  "business.resume": {
    params: { restoredAt: number };
    result: RecoveryView | null;
  };
  "business.status": {
    params: Record<string, never>;
    result: RecoveryView | null;
  };
}

declare module "./types.js" {
  interface JobTerms {
    inquiry?: Awaited<ReturnType<typeof import("./listing-exchange.js").selectedListingTerms>> & {
      /** The wallet that funds and reviews the task: the buyer agent or the main wallet. */
      payingCreator?: string;
    };
  }
  interface WalletOverview {
    businessVersion?: 1;
  }
  interface JobView {
    parties?: JobParties;
  }
  interface WorkerJobView {
    /** Unix seconds a correction must finish by, leaving time to submit or give back the claim. */
    correctionEndsAt?: number | null;
  }
}
