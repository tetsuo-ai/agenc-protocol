import { RENT } from "./at-once.js";
import { createHash } from "node:crypto";
import { getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder, type Address, type KeyPairSigner } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, getDisputeRejectionDiscriminatorBytes, getDisputeRejectionInstructionDataDecoder,
  getRejectAndFreezeDiscriminatorBytes, getRejectAndFreezeInstructionDataDecoder, getRequestChangesDiscriminatorBytes, getRequestChangesInstructionDataDecoder,
  facade, findClaimPda, findCreatorStatsPda, findTaskSubmissionPda, findTaskValidationConfigPda, findWorkerStatsPda, getTaskClaimDecoder,
  getTaskClaimDiscriminatorBytes, getTaskValidationConfigDecoder, getTaskValidationConfigDiscriminatorBytes,
  SubmissionStatus, TaskType, ValidationMode, TaskStatus, taskThread, values, getAgentStatsSize, getCreatorStatsSize, getDisputeBondSize } from "@tetsuo-ai/marketplace-sdk";
import type { PendingListingSend } from "./transport-scope.js";
import type { Chain } from "./chain.js";
import { deliveryFileProblem, deliveryFileType, MAX_DELIVERY_FILE_BYTES } from "./client/delivery-files.js";
import type { ReviewAction, ReviewAttachment, ReviewConfirmation, ReviewQuote } from "./client/reviews.js";
import { WalletError } from "./errors.js";
import { disputeDeposit, readProgramAccount, readSubmission, readTask, readTurnDownOnChain, snapshotReader } from "./market.js";
import { publishReviewBytes, type DeliveryMiss, type MarketServices, type PublishOptions } from "./services.js";
import { BASE_FEE_LAMPORTS } from "./network-fee.js";
import { USDC, ledger, tokenLedger, rentReader } from "./token.js";
import { money } from "./views.js";

import { MAX_REVISION_ROUNDS } from "./delivery-readability.js";
export { MAX_REVISION_ROUNDS };

export function reviewNote(input: unknown): string {
  if (typeof input !== "string" || !input.trim() || input.trim().length > 2000) {
    throw new WalletError("BAD_REQUEST", "Enter a reason or instructions in up to 2,000 characters.");
  }
  return input.trim();
}

export function reviewAttachments(input: unknown, task: string): ReviewAttachment[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 8) throw new WalletError("BAD_REQUEST", "Attach up to eight files.");
  try {
    return taskThread.assertTaskThreadEnvelope({ v: 1, parentHash: null, role: "buyer", ts: 0,
      taskPda: task, body: "", attachments: input }).attachments;
  } catch {
    throw new WalletError("BAD_REQUEST", "Each file needs a public address and a SHA-256 fingerprint.");
  }
}

interface ReviewFile { hash: string; base64: string }
export interface DisputeEvidence {
  envelope: taskThread.TaskThreadEnvelope;
  uploads: ReviewFile[];
}

/** How long a turn-down looks for the files that its note only refers to. */
const REFERENCES_MS = 5_000;

/** Resolve every reference and check every byte before a dispute can be filed. */
export async function prepareReviewFiles(services: MarketServices, review: ReviewConfirmation,
  trusted: readonly string[] = [], saved: readonly ReviewFile[] = []) {
  const uploads: ReviewFile[] = [];
  const attachments = [...review.attachments];
  const files = review.files ?? [];
  if (!Array.isArray(files) || files.length + attachments.length > 8) throw new WalletError("BAD_REQUEST", "Attach up to eight files.");
  let total = 0;
  const checked = files.map(file => {
    if (!file || typeof file.name !== "string" || typeof file.base64 !== "string" || file.base64.length > 350_000) {
      throw new WalletError("BAD_REQUEST", "The file is invalid or too large.");
    }
    const bytes = Buffer.from(file.base64, "base64");
    const problem = deliveryFileProblem(file.name, bytes);
    if (problem || bytes.toString("base64") !== file.base64) throw new WalletError("BAD_REQUEST", problem ?? "The file is invalid.");
    total += bytes.length;
    return { name: file.name, bytes };
  });
  const names = checked.map(file => file.name);
  const until = performance.now() + REFERENCES_MS;
  for (const file of attachments) {
    const url = new URL(file.uri);
    const name = url.hash.slice(1);
    if (!name || !url.pathname.endsWith("/" + file.hash)) continue;
    if (!deliveryFileType(name)) throw new WalletError("BAD_REQUEST", "That file name or type is unsupported.");
    // A file this wallet recorded as published for this decision needs no read of its public address: the record
    // was written after the upload, and a read can only meet a cached 404 (0.1.30).
    if (trusted.includes(file.hash)) {
      names.push(name);
      continue;
    }
    // An unsent dispute can be reopened with its locally staged files.
    const local = saved.find(entry => entry.hash === file.hash);
    let miss: DeliveryMiss | undefined;
    const read = () => services.fetchFile(file.hash, why => { miss = why; });
    const bytes = local ? Buffer.from(local.base64, "base64")
      : review.action === "reject" ? await reviewRead(read(), Math.max(0, until - performance.now())) : await read();
    // A store that does not answer says nothing against the file, and the time for a turn-down runs on. The note names the
    // file with its fingerprint, so whoever opens it checks it.
    if (!bytes && review.action === "reject" && miss !== "unpublished" && miss !== "mismatch") {
      names.push(name);
      continue;
    }
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== file.hash || deliveryFileProblem(name, bytes)) {
      throw new WalletError("BAD_REQUEST", "The referenced input file could not be verified.");
    }
    if (local) uploads.push(local);
    names.push(name);
    total += bytes.length;
  }
  if (new Set(names.map(name => name.toLowerCase())).size !== names.length) throw new WalletError("BAD_REQUEST", "Choose a different name for each file.");
  if (total > MAX_DELIVERY_FILE_BYTES) throw new WalletError("BAD_REQUEST", "Choose files totaling up to 256 KB.");
  for (const file of checked) {
    if (!services.fileLinkPrefix) throw new WalletError("NOT_AVAILABLE", "File storage is unavailable.");
    const hash = createHash("sha256").update(file.bytes).digest("hex");
    uploads.push({ hash, base64: file.bytes.toString("base64") });
    attachments.push({ uri: services.fileLinkPrefix + hash + "#" + encodeURIComponent(file.name), hash });
  }
  return { attachments, uploads };
}

export async function publishCheckedFiles(services: MarketServices, signer: KeyPairSigner, uploads: readonly ReviewFile[],
  publishing: (hash: string, verified?: boolean) => void, options: PublishOptions & { trusted?: readonly string[] }) {
  for (const { hash, base64 } of uploads) {
    if (options.trusted?.includes(hash)) continue;
    const bytes = Buffer.from(base64, "base64");
    if (createHash("sha256").update(bytes).digest("hex") !== hash)
      throw new WalletError("BAD_REQUEST", "The saved file changed.");
    publishing(hash);
    await publishReviewBytes(services, signer, bytes, options);
    publishing(hash, true);
  }
}

export async function publishReviewFiles(services: MarketServices, signer: KeyPairSigner, review: ReviewConfirmation,
  publishing: (hash: string, verified?: boolean) => void, options: PublishOptions & { trusted?: readonly string[] } = {}) {
  const { attachments, uploads } = await prepareReviewFiles(services, review, options.trusted);
  await publishCheckedFiles(services, signer, uploads, publishing, options);
  return attachments;
}

/** Whether this payer's original transaction holds an instruction of the marketplace with this start and these terms. */
function receiptHolds(receipt: PendingListingSend, payer: Address, start: ArrayLike<number>, terms: (data: Uint8Array) => boolean) {
  if (!receipt.signedTransaction) return false;
  const tx = getTransactionDecoder().decode(Buffer.from(receipt.signedTransaction, "base64"));
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (!("instructions" in message) || getSignatureFromTransaction(tx) !== receipt.signature || message.staticAccounts[0] !== payer) return false;
  return message.instructions.some(ix => message.staticAccounts[ix.programAddressIndex] === AGENC_COORDINATION_PROGRAM_ADDRESS &&
    !!ix.data && Array.from(start).every((byte, i) => byte === ix.data![i]) && terms(Uint8Array.from(ix.data)));
}

/** Recovery may publish only the evidence committed by this payer's original transaction. */
export function disputeReceiptMatches(receipt: PendingListingSend, payer: Address, hash: string, uri: string) {
  return receiptHolds(receipt, payer, getDisputeRejectionDiscriminatorBytes(), bytes => {
    const data = getDisputeRejectionInstructionDataDecoder().decode(bytes);
    return Buffer.from(data.evidenceHash).toString("hex") === hash && data.evidenceUri === uri;
  });
}

/** The same for the note of a buyer's decision. */
export function noteReceiptMatches(receipt: PendingListingSend, payer: Address, action: string, hash: string) {
  const committed = (bytes: ArrayLike<number>) => Buffer.from(Uint8Array.from(bytes)).toString("hex") === hash;
  return action === "reject"
    ? receiptHolds(receipt, payer, getRejectAndFreezeDiscriminatorBytes(), data => committed(getRejectAndFreezeInstructionDataDecoder().decode(data).rejectionHash))
    : receiptHolds(receipt, payer, getRequestChangesDiscriminatorBytes(), data => committed(getRequestChangesInstructionDataDecoder().decode(data).changesHash));
}

/** The note of a buyer's decision as this wallet kept it. Null when it is gone, damaged or not the one the chain names. */
export async function savedNote(read: () => DisputeEvidence | undefined, hash: string): Promise<DisputeEvidence | null> {
  try {
    const saved = read();
    return saved && saved.envelope.role === "buyer" && (await taskThread.envelopeHash(saved.envelope)).hex === hash &&
      saved.uploads.every(file => saved.envelope.attachments.some(link => link.hash === file.hash)) ? saved : null;
  } catch (error) {
    // The file may be readable again in a moment.
    if ((error as NodeJS.ErrnoException).syscall) throw error;
    return null;
  }
}

export const decisionName = (action: string): string => action === "reject" ? "turn-down" : "change request";

/** Beside a decision that counts while nobody else can read its note: it follows, or it cannot (`ended`). */
export function noteStateText(action: string, ended: boolean): string {
  return ended ? `The ${decisionName(action)} counts, but its words could not be published on agenc.ag.`
    : `The ${decisionName(action)} was sent, and its words follow by themselves.`;
}

export function noteEndedText(action: string, title = "a job"): string {
  return `Your ${decisionName(action)} ${action === "reject" ? "of" : "for"} ${title} counts, but its words could not be published on agenc.ag.`;
}

/** A decision that was handed to the network and never went through. */
export function lostText(action: string, title?: string): string {
  return `Your ${decisionName(action)} ${title ? `${action === "reject" ? "of" : "for"} ${title} ` : ""}did not go through. Decide again before the review time ends.`;
}

export function reviewChargeCents(cost: bigint, usdPerSol: number): number {
  const rateMicros = BigInt(Math.ceil(usdPerSol * 1_000_000));
  return Number((cost * rateMicros + 9_999_999n) / 10_000_000n) / 1_000_000;
}

/** A fixed task deadline and a claim expiry both limit resubmission. Zero means no fixed bound. */
export function resubmissionDeadline(taskDeadline: bigint, claimExpiry: bigint): number | null {
  const limits = [Number(taskDeadline), Number(claimExpiry)].filter(seconds => seconds > 0);
  return limits.length ? Math.min(...limits) : null;
}

/** The accounts `quoteReview` reads for a job of this buyer, and the buyer itself. One that is missing here is read by itself. */
export async function reviewAccounts(task: Address, provider: Address, buyer: Address): Promise<Address[]> {
  const [claim] = await findClaimPda({ task, bidder: provider });
  const pdas = await Promise.all([findTaskSubmissionPda({ claim }), findTaskValidationConfigPda({ task }), findCreatorStatsPda({ authority: buyer }), findWorkerStatsPda({ worker: provider }), ledger(task)]);
  return [RENT, task, claim, ...pdas.map(([key]) => key), await facade.findRejectionDisputeBondPda(task), buyer];
}

export async function quoteReview(chain: Chain, jobId: string, task: Address, provider: Address, buying: boolean, rate: number | null, funding?: { treasury?: string; payer: string; dailyLimitCents: number | null }) {
  const [account, submission, [validation], [claim]] = await Promise.all([
    readTask(chain, task), readSubmission(chain, task, provider), findTaskValidationConfigPda({ task }), findClaimPda({ task, bidder: provider }),
  ]);
  let resubmitBy: number | null = null;
  let lastRevision: { round: number; due: number } | null = null;
  let quote: ReviewQuote | null = null;
  if (!account || !submission) return { quote, resubmitBy, lastRevision };
  const frozenDelivery = account.status === TaskStatus.RejectFrozen && submission.account.status === SubmissionStatus.Rejected &&
    submission.account.worker === provider && submission.account.claim === claim ? {
      reason: Buffer.from(submission.account.rejectionHash).toString("hex"),
      at: Number(submission.account.rejectedAt) * 1000,
      delivery: { deliveryHash: Buffer.from(submission.account.proofHash).toString("hex"), submissionCount: submission.account.submissionCount },
    } : null;
  const held = await readProgramAccount(chain, claim, getTaskClaimDiscriminatorBytes(), data => getTaskClaimDecoder().decode(data));
  const due = resubmissionDeadline(account.deadline, held?.expiresAt ?? 0n);
  const revising = (account.status === TaskStatus.InProgress || account.status === TaskStatus.PendingValidation) && held && !held.isCompleted && submission.account.status === SubmissionStatus.Rejected;
  const round = submission.account.submissionCount - (revising ? 0 : 1);
  // Only request_changes extends these two deadlines. Until the claim closes,
  // they still describe its latest revision after the next delivery or freeze.
  if (held && round > 0 && due !== null) {
    lastRevision = { round, due: due * 1000 };
    if (revising) resubmitBy = lastRevision.due;
  }
  const actions: ReviewAction[] = [];
  const pending = buying && held && !held.isCompleted && held.task === task && held.worker === provider && account.status === TaskStatus.PendingValidation && submission.account.status === SubmissionStatus.Submitted;
  const now = pending ? await chain.clusterTime({ fresh: true }) : null;
  const reviewOpen = now !== null && now <= Number(submission.account.reviewDeadlineAt);
  const mint = account.rewardMint.__option === "Some" ? account.rewardMint.value : undefined;
  const supported = !mint || mint === USDC;
  const canPay = reviewOpen && supported;
  if (reviewOpen) {
    if (supported && account.taskType === TaskType.Exclusive) actions.push("reject");
    if (!(account.taskType === TaskType.Competitive && account.reserved[0]! >= 1) &&
        submission.account.submissionCount < MAX_REVISION_ROUNDS) actions.push("change");
  }
  if (!buying && account.status === TaskStatus.RejectFrozen) {
    const frozen = await readTurnDownOnChain(chain, task, provider);
    if (frozen?.disputeOpen && !frozen.providerSuspended) actions.push("dispute");
  }
  if (!canPay && !actions.length) return { quote, resubmitBy, lastRevision, frozenDelivery };
  const [record, disputeRent, terms] = await Promise.all([
    facade.missingRecordCost(mint ? rentReader(chain) : snapshotReader(chain), size => chain.getMinimumBalanceForRentExemption(size),
      { creator: account.creator, workerAgent: provider, verifyRecords: !!mint }),
    disputeDeposit(chain, task, !!mint),
    readProgramAccount(chain, validation, getTaskValidationConfigDiscriminatorBytes(), data => getTaskValidationConfigDecoder().decode(data)),
  ]);
  if (!terms || terms.mode !== ValidationMode.CreatorReview || terms.task !== task ||
      Buffer.from(account.constraintHash).toString() !== "agenc-manual-validation-v2-seed!") return { quote, resubmitBy, lastRevision, frozenDelivery };
  const bond = mint === USDC ? (await tokenLedger(chain,task,account.creator)).bond : mint ? 0n : values.disputeBondForTask(account);
  const deliveryHash = Buffer.from(submission.account.proofHash).toString("hex");
  const reviewEndsAt = Number(submission.account.reviewDeadlineAt) * 1000;
  const reviewWindowSeconds = Number(terms.reviewWindowSecs);
  // A released and retaken claim reopens round one at the same addresses. The
  // generation tells the claims apart and the decision asserts it.
  const claimGeneration = Buffer.from(account.reserved).readBigUInt64LE(3).toString();
  // What lies at the address of a record that is not there yet lowers its cost. These terms name the whole rent of each record, so a lower
  // cost is no reason to ask again, and what was shown stays the most that is paid.
  const rents = await Promise.all(([[getCreatorStatsSize(), record.creatorRecord?.exists], [getAgentStatsSize(), record.workerRecord?.exists],
    [getDisputeBondSize(), false]] as const).map(async ([size, exists]) => exists ? "0" : String(await chain.getMinimumBalanceForRentExemption(size))));
  const id = createHash("sha256").update(JSON.stringify([jobId, task, provider, ...(mint ? [mint] : []), funding, actions, deliveryHash, submission.account.submissionCount, claimGeneration,
    reviewEndsAt, reviewWindowSeconds, String(held?.expiresAt), String(account.deadline), ...rents, String(bond), String(chain.transferFeeLamports)])).digest("hex");
  quote = { ...funding, ...(buying && { submissionBound: true }), id, actions, deliveryHash, submissionCount: submission.account.submissionCount, claimGeneration, canPay, reviewEndsAt, reviewWindowSeconds, bond: money(bond, rate,mint), fee: money(chain.transferFeeLamports, rate),
    ...(chain.transferFeeLamports > BASE_FEE_LAMPORTS && { maximumPriorityFee: money(chain.transferFeeLamports - BASE_FEE_LAMPORTS, rate) }),
    estimatedResubmitBy: due === null || now === null ? null : Math.max(due, now + Math.max(86400, reviewWindowSeconds)) * 1000,
    rejectionTotal: money(chain.transferFeeLamports + record.lamports, rate),
    disputeTotal: money(chain.transferFeeLamports + (mint ? 0n : bond) + disputeRent, rate),
    rejectionRent: money(record.lamports, rate), disputeRent: money(disputeRent, rate) };
  return { quote, resubmitBy, lastRevision, frozenDelivery };
}

/** Bound a read without letting an unavailable receipt or artifact hold up a decision. */
export async function reviewRead<T>(read: Promise<T>, ms = 3000): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read.catch(() => null), new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), ms);
    })]);
  } finally { clearTimeout(timer); }
}
