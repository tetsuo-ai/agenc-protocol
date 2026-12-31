import { AsyncLocalStorage } from "node:async_hooks";
import { fullAllowance, notePreflightRefusal, approvedRead, currentApproval, currentRequest, currentStep, recoverSend, signedRpc, somebodyWaits, timeLeft, type Observation } from "./approved-send.js";
import { operationTransport } from "./operation-transport.js";
import { readChangePage, readAccountChange, type AccountChange, type ChangePage } from "./money-history.js";
import { readEscrowReceipt, type EscrowReceipt } from "./child-escrow.js";
import { BASE_FEE_LAMPORTS } from "./network-fee.js";
import { type SigningStep, YES_UNIT_PRICE, preflightBudget, estimateBudget, operationFee, previewBudget, localUnitPrice, MAX_PRIORITY_FEE_LAMPORTS, priorityFee, wireBudget, feeQuote, type ComputeBudget } from "./priority-fee.js";
import { balanceChanges, transactionAccounts } from "./work-simulation.js";
// The one seam between the wallet and a Solana cluster. Everything above this
// file asks for bytes, balances and a signing client; nothing above it knows
// whether the cluster is mainnet over RPC or the in-process sandbox.
import {
  AccountRole,
  address,
  createSolanaRpcFromTransport,
  getCompiledTransactionMessageDecoder, getBase64EncodedWireTransaction, getSignatureFromTransaction, getTransactionDecoder,
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__METHOD_NOT_FOUND,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_HISTORY_NOT_AVAILABLE,
  type Address,
  type Blockhash,
  type Instruction,
  type RpcTransport,
  type Transaction,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import {
  AGENC_COORDINATION_ERROR__COOLDOWN_NOT_ELAPSED, AgencError, extractCustomProgramErrorCode,
  createMarketplaceClient,
  createRpcTransport,
  facade, findProtocolConfigPda,
  type MarketplaceClient,
  type RewardLookupTable,
  type ProgramAccountsSource,
  type SignedTransaction,
  type Transport,
} from "@tetsuo-ai/marketplace-sdk";
import {
  createSolanaAccountReaders,
  findVerifiedSettlementSignature,
  provenNeverLanded,
  type AccountInfoReader, type WorkSimulation, type WorkerContext,
} from "@tetsuo-ai/agenc-worker";
import type { WalletNetwork } from "./client/types.js";
import { WalletError } from "./errors.js";
import { readContestHistory } from "./contest-history.js";
import { readSettledDelivery, type SettledDelivery } from "./delivery-history.js";
import { readEndSignature } from "./job-end.js";
import { assertSigningRevision, revisionGatedClient } from "./revision.js";
import {
  HistoryGoesOn,
  readSettlementFacts,
  readSettlementWorker,
  type HistoryLook,
  type SettlementFacts,
} from "./settlement.js";
import { readProtocolConfig } from "./market.js";
import { reviewBlockhash } from "./review-blockhash.js";
import { finalityReader } from "./finality.js";
import type { FinalityRow } from "./client/owner-guard.js";
import { remembering } from "./read-transactions.js";
import { deliveryBeforeDecision, readReviewHistory, type ReviewAnchor, type ReviewHistory } from "./review-history.js";
import { AGENC_RPC_HOSTS, PUBLIC_STAND_IN, RpcBusyError, RpcLimit, refusedStatus, rpcLimitFor, type RpcLimitOptions } from "./rpc-limit.js";
import { batchStatuses, postReads, httpTransport, marketplaceTransport, publicTransport, refusalsInAnswers } from "./rpc-transport.js";
import { SimulationPreviews } from "./simulation-previews.js";
import { answerBegins, FOR_AGENC, FOR_OWN_PROVIDER, onOneConnection, StandIn } from "./stand-in.js";
import { transportSubmitted, abortableTransport, assertRpcAdmission, sendAdmissionSignal, scopedRpcTransport, scopedSendTransport, scopeAdapterRequests, transportSignal, usesScopedRequests, type ListingSendOutcome, type PendingListingSend } from "./transport-scope.js";

export const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
const CLOCK_SYSVAR_ADDRESS = address("SysvarC1ock11111111111111111111111111111111");
/** How long a clock that was read serves the callers that did not ask for a fresh one. */
const CLOCK_SAMPLE_MS = 2_000;
const POST_HASH_MS = 10_000;
const POST_DISPATCH_MS = POST_HASH_MS + 2_000;
const POST_POLL_MS = 1_050;
const MAX_MULTIPLE_ACCOUNTS = 100;
// Larger account batches cannot use the marketplace proxy's settlement reserve. A person's own provider has none (`accountsAtOnce`).
const MARKETPLACE_RPC_ACTION_MAX_MULTIPLE_ACCOUNTS = 8;
// A new USDC request needs 16 accounts plus the moderation config on a cold start.
// Settlement and cancellation still fit the proxy's eight-account reserve.
const REQUEST_ACCOUNTS = 17;

/** A wallet with no data needs this much to exist at all (0-byte account). */
export const WALLET_RENT_FLOOR_SPACE = 0;

export interface RawAccount {
  data: Uint8Array;
  owner: Address;
  lamports: bigint;
  executable?: boolean;
}

/** One signing look. Its bid and blockhash may also serve another post. */
export interface SigningInputs {
  at: number;
  price: bigint;
  lookup?: Awaited<ReturnType<NonNullable<Transport["getRewardLookupAccounts"]>>>;
  latest: Awaited<ReturnType<Transport["getLatestBlockhash"]>>;
}
export const signingRound = new AsyncLocalStorage<SigningInputs & { look: Chain; step: SigningStep | "moderation" | "transfer" }>();

export interface Chain {
  warmPrice?(payer: Address, task?: Address): void;
  withSigningReads?<T>(keys: readonly Address[], run: () => Promise<T>, seller?: Address): Promise<T>;
  prepareSigning?(payer: Address, task?: Address, kind?: "tokenPayment" | "moderation" | "transfer", protocol?: Address): Promise<SigningInputs>;

  /** The calls this connection handed out since the last summary (the wallet logs them every 10 minutes). */
  rpcCalls?: import("./rpc-limit.js").RpcCallLog;
  /** True while this connection's transport is paused, including a custom limiter. */
  readonly rpcPaused?: boolean;
  /** The connection is the person's own provider. */
  readonly personal?: boolean;
  /** While another connection steps in for this one (stand-in.ts): one sentence that says so. */
  readonly standIn?: { message: string } | undefined;
  readonly savingReserve?: boolean;
  /** While {@link savingReserve}: until when a service waits off offer, in one sentence for the person. */
  readonly savingNotice?: { resetAt: number; message: string } | undefined;
  readonly sendPause?: { resetAt: number; message: string } | undefined;
  accountChange?(account: Address, signature: string): Promise<AccountChange | null>;
  /** The newest transactions that name this account, newest first, in one request. `at`: unix ms, null when the network keeps none. */
  recentSignatures?(account: Address, limit: number, before?: string): Promise<{ signature: string; at: number | null }[]>;
  /** The network's own finalized answer for each signature, in the order asked (finality.ts). */
  finality?(signatures: readonly string[]): Promise<FinalityRow[]>;
  accountChanges?(account: Address, before?: string, until?: string, owner?: Address, reads?: import("./money-history.js").HistoryReads): Promise<ChangePage>;
  operationBlockhashValid?(blockhash: Blockhash): Promise<boolean>;
  contestHistory?(task: Address, since: string | null, checkpoint?: import("./contest-history.js").ContestCheckpoint): Promise<import("./contest-history.js").ContestHistory>;
  readonly network: WalletNetwork;
  claimDispatched?: (signature: string) => boolean;
  /** A saved signature may already have left in an earlier run. */
  rememberDispatch?(signature: string): void;
  balanceAfter?(tx: Transaction, payer: Address): Promise<bigint | null>;
  postPrice?(payer: Address): Promise<bigint>;
  unitPriceFor?(writable: readonly Address[]): Promise<bigint>;
  /** Price the instructions a hosted moderator has already built. */
  computeBudgetFor?(payer: Address, instructions: readonly Instruction[], payment?: Transaction): Promise<ComputeBudget & { unitsConsumed?: bigint }>;
  /** Total network fee for a transaction whose instructions are known. */
  quoteFee?(payer: Address, instructions: readonly Instruction[]): Promise<bigint>;
  simulateWork?(payer: Address, ix: Instruction, guards?: readonly Instruction[]): Promise<WorkSimulation | null>;
  /** Display only. The selected action gets a fresh priced simulation at quote, authorization and before send. */
  previewWork?(payer: Address, ix: Instruction, guards: readonly Instruction[] | undefined,
    kind: "open" | "held" | "watch", read?: Chain["readRawAccounts"]): Promise<WorkSimulation | null>;
  automaticClaimOutcome?: WorkerContext["automaticClaimOutcome"];
  workOutcome?(receipt: PendingListingSend): Promise<ListingSendOutcome | "expired">;
  /**
   * A client that signs and pays fees with `signer`. On a real network it
   * refuses, with nothing signed, anything that calls the marketplace
   * program unless the program is on the revision this service signs for
   * (`assertSigningRevision`).
   */
  clientFor(signer: TransactionSigner, options?: { review?: boolean; expectedFee?: bigint; service?: boolean }): MarketplaceClient;
  /**
   * Send a transaction that was built somewhere else, once it carries every
   * signature it needs. Returns its signature when it is confirmed. The
   * caller has already checked what it does (see approval.ts).
   */
  sendSigned(transaction: Transaction): Promise<string>;
  /** Distinguish a confirmed failure from a send never seen before verified expiry. */
  reviewSendOutcome?(receipt: PendingListingSend): Promise<ListingSendOutcome | "expired">;
  /** Actual fee and payer debit from a confirmed review receipt. */
  reviewDebit?(signature: string, payer: Address): Promise<{ fee: bigint; debit: bigint; error?: unknown } | null>;
  listingSendOutcome?(receipt: PendingListingSend): Promise<ListingSendOutcome>;
  /**
   * True only on proof that the saved signed transaction never landed and can
   * no longer land (see send-expiry.ts). False, absent or a thrown error means
   * "not proven": the payment stays pending and its payer stays held.
   */
  sendNeverLands?(receipt: PendingListingSend, fundingTask?: Address): Promise<boolean>;
  /** Positive local evidence that no connection took even one copy of this signature. */
  sendNeverDispatched?(signature: string): boolean;
  /** True only after confirmation, failure, or verified expiry of an interrupted listing send. */
  listingSendSettled?(receipt: PendingListingSend): Promise<boolean>;
  /**
   * Refuse, with a retryable `NOT_AVAILABLE` that names the revision, unless
   * the marketplace program is on the revision this service signs for (see
   * revision.ts). Callers run it before a money check or a signature, so a
   * person hears about the revision first. Absent on the practice network,
   * whose program is the one bundled with this service.
   */
  assertSigningRevision?(): Promise<void>;
  /** Account bytes, or null when the account does not exist. */
  readAccount(account: Address): Promise<Uint8Array | null>;
  /** Bytes plus owner, for accounts whose owner matters. */
  readRawAccount(account: Address): Promise<RawAccount | null>;
  /** Several accounts at once, in the order asked; null for one that does not exist. */
  readRawAccounts(accounts: readonly Address[], minContextSlot?: number): Promise<Array<RawAccount | null>>;
  /** Owner/executable-aware reader in the shape the worker runtime expects. */
  readAccountInfo: AccountInfoReader;
  /** A batch with the same strict decoding as individual worker reads. */
  readClaimAccounts?(keys: readonly Address[]): Promise<Array<Awaited<ReturnType<AccountInfoReader>>>>;
  getBalance(account: Address): Promise<bigint>;
  /** Several balances in one request, in the order asked. */
  getBalances(accounts: readonly Address[]): Promise<bigint[]>;
  getMinimumBalanceForRentExemption(space: number): Promise<bigint>;
  /**
   * The cluster's clock, unix seconds, as it was read: up to 2 s ago, or now when `fresh` is asked. Ask for a fresh one
   * right before a signature and wherever time must still be left: an older clock shows more time than there is.
   */
  clusterTime(options?: { fresh?: boolean }): Promise<number>;
  /** Program-account scans (task discovery for the earn side). */
  readonly gpa: ProgramAccountsSource;
  /**
   * Maximum network fee for a single-signature transaction. Multi-step
   * quotes reserve this amount for a step whose instructions are not yet known.
   */
  readonly transferFeeLamports: bigint;
  /** Most recent verified settlement transaction for a task, when known. */
  escrowReceipt?(task: Address, creator?: Address): Promise<EscrowReceipt | null>;
  findSettlementSignature?(task: Address, worker?: Address): Promise<string | null>;
  /** The final transaction that ended a task, also when it gave the price back. Only a wallet behind the owner's lock asks for it. */
  findEndSignature?(task: Address): Promise<string | null>;
  /** Confirmed review instructions and costs from the claim history. */
  reviewHistory?(task: Address, claim: Address, before?: string): Promise<ReviewHistory>;
  /** Delivery commitment from a settled task's authenticated transaction history. */
  settledChildRound?(task: Address, claim: Address, signature: string): Promise<import("./client/reviews.js").ReviewedDelivery | undefined>;
  findSettledDelivery?(task: Address, creator: Address, knownSignature?: string, look?: HistoryLook): Promise<SettledDelivery | null>;
  /**
   * The agent the transaction that settled a finished task paid, read from
   * the task's history on the chain; null when none of it settles the task.
   * Absent where the chain keeps no history to read.
   */
  findSettlementWorker?(task: Address): Promise<Address | null>;
  /**
   * What the transactions of a finished task say: the agent it paid, the
   * job's whole price and the marketplace's fee, read from the task's
   * history (see `settlementFactsIn`), and, when `listing` is asked for, the
   * service its hire named. `creator` is the task's buyer. Null when none of
   * the history settles the task. Absent where the chain keeps no history.
   */
  findSettlement?(
    task: Address,
    creator: Address,
    options?: { listing?: boolean; includeFrozen?: boolean; signature?: string; worker?: Address },
  ): Promise<SettlementFacts | null>;
}

/** Bound read-only adapters too. Mutation continuations are always joined. */
export function scopedChainReads(chain: Chain): Chain {
  return scopeAdapterRequests(chain, [
    "readAccount", "readRawAccount", "readRawAccounts", "readAccountInfo", "readClaimAccounts", "getBalance", "getBalances",
    "getMinimumBalanceForRentExemption", "clusterTime", "assertSigningRevision", "listingSendSettled", "listingSendOutcome",
  ]);
}

/** A System Program transfer, built by hand so no extra package is needed. */
export function transferInstruction(
  from: TransactionSigner,
  to: Address,
  lamports: bigint,
): Instruction {
  if (lamports <= 0n || lamports > 0xffff_ffff_ffff_ffffn) {
    throw new WalletError("BAD_REQUEST", "That amount cannot be sent.");
  }
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true); // SystemInstruction::Transfer
  view.setBigUint64(4, lamports, true);
  return {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [
      { address: from.address, role: AccountRole.WRITABLE_SIGNER, signer: from } as never,
      { address: to, role: AccountRole.WRITABLE },
    ],
    data,
  };
}

/**
 * Hand a transport a fully signed transaction it did not build. The transport
 * needs to know when to stop waiting for it. The newest blockhash never
 * expires before the one the transaction was built on, so its last valid
 * height is a safe place to stop. `lifetimes` reads that blockhash when the
 * sending transport's own read is a send's (see `scopedSendTransport`).
 */
export async function sendThroughTransport(
  transport: Transport,
  transaction: Transaction,
  lifetimes: Pick<Transport, "getLatestBlockhash"> = transport,
): Promise<string> {
  const latest = await lifetimes.getLatestBlockhash();
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  const signed = {
    ...transaction,
    lifetimeConstraint: {
      blockhash: message.lifetimeToken as Blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    },
  } as SignedTransaction;
  return (await transport.sendAndConfirm(signed)).signature;
}

/** The HTTP status an endpoint refused a request with, when that is what happened. */
export { refusedStatus } from "./rpc-limit.js";

/**
 * True when a request failed because the network was busy, down or out of
 * reach, as opposed to being answered with a no.
 */
export function isNetworkTrouble(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 6; depth += 1) {
    if (current instanceof RpcBusyError || current.name === "RpcBusyError") return true;
    const refused = refusedStatus(current);
    if (refused !== null && (refused.status === 429 || refused.status >= 500)) return true;
    if (
      current.name !== "WalletError" &&
      /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(
        current.message,
      )
    ) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/** The connection does not offer what an address did at all, as some nodes do not. Every other fault can pass. */
export function historyNotOffered(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current instanceof Error && depth < 6; depth += 1, current = current.cause) {
    if (isSolanaError(current, SOLANA_ERROR__JSON_RPC__METHOD_NOT_FOUND) ||
        isSolanaError(current, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_HISTORY_NOT_AVAILABLE)) return true;
    if ([400, 401, 403, 404, 405, 501].includes(refusedStatus(current)?.status ?? 0)) return true;
  }
  return false;
}

/**
 * The calls of a send that must not give up because of the limit: the send
 * itself and the reads that follow its outcome. Every other call may fail at
 * once, unsent, when its turn is too far off.
 */
const SEND_PATH_METHODS = new Set(["sendTransaction", "getSignatureStatuses", "getEpochInfo"]);

// Scope display and poll priority to the read, never to a pass that may settle.
const readPurpose = new AsyncLocalStorage<"poll" | "display" | "action" | "request">();
export function pollRead<T>(read: () => Promise<T>): Promise<T> {
  return readPurpose.run("poll", read);
}
export function readFor<T>(purpose: "display" | "action" | "request", read: () => Promise<T>): Promise<T> {
  return readPurpose.run(purpose, read);
}

// An approval makes unmarked bulk reads actions. A nested display or poll
// keeps its own batch size and wait, even while the decision is in progress.
function readContext() {
  const purpose = readPurpose.getStore();
  const approval = purpose === "poll" || purpose === "display" ? undefined : currentApproval();
  return { purpose: purpose ?? (approval && "action"), approval } as const;
}

/** What a person asked for and waits for on a connection of their own, also when it is only shown. */
function askedOf(limit: RpcLimit) {
  const step = limit.personal && readPurpose.getStore() !== "poll" ? currentStep() : undefined;
  return step?.asked ? step : undefined;
}

/**
 * Wrap an RPC transport so every call takes its turn from `limit`, the one
 * limit of the wallet's connection (see rpc-limit.ts). Only approved reads
 * retry here. Signed sends and confirmation are handled by recoverSend.
 * `leaves`: a refused read goes to another connection instead (stand-in.ts).
 */
export function limitedTransport(base: RpcTransport, limit: RpcLimit, unsent?: UnsentSends, leaves?: () => boolean): RpcTransport {
  const join = postReads();
  return (async (config: Parameters<RpcTransport>[0]) => {
    const method = (config.payload as { method?: string }).method ?? "";
    const signature = method === "sendTransaction" && unsent ? wireSignature(config.payload) : null;
    // Another copy of a send already out (no preflight, see REBROADCAST_MS) goes only on a free turn (0.1.24): it
    // never waits behind confirmation polls or other calls, and a refusal of it starts no pause.
    const copy = method === "sendTransaction" &&
      (config.payload as { params?: [unknown, { skipPreflight?: unknown }?] }).params?.[1]?.skipPreflight === true;
    // A copy is optional. Leave the first send and its confirmation alone.
    if (copy && limit.savingReserve) throw new WalletError("NOT_AVAILABLE", "The daily send limit is low. Skipping an extra copy.");
    const probe = method === "simulateTransaction" &&
      !(config.payload as { params?: [unknown, { accounts?: unknown }?] }).params?.[1]?.accounts;
    const pause = probe ? limit.sendPause : undefined;
    if (pause) throw new WalletError("NETWORK", pause.message);
    let handed = false, earlierCopy = false;
    // A send's first copy waits for its turn only until its scope's last moment to go (an automatic change request's).
    const until = sendAdmissionSignal(config);
    const waiting = until === undefined ? config.signal : config.signal === undefined ? until : AbortSignal.any([config.signal, until]);
    const context = readContext();
    const approval = copy ? undefined : context.approval;
    const attempt = approval && signedRpc.getStore();
    const sending = method === "sendTransaction";
    // Whoever asks for a price sends nothing.
    const step = approval ?? (sending ? undefined : askedOf(limit));
    const remaining = () => step ? timeLeft(step, limit) : Infinity;
    const paced = (retry: boolean, depart: () => Parameters<RpcTransport>[0]) => limit.run(async () => {
      const config = depart();
      // Bound the HTTP attempt separately from the whole signed operation.
      // A stalled POST must still leave time to check its wire signature.
      const timeout = attempt ? AbortSignal.timeout(15_000)
        : retry ? AbortSignal.timeout(Math.max(1, Math.ceil(remaining()))) : undefined;
      const signal = !timeout ? config.signal : config.signal ? AbortSignal.any([timeout, config.signal]) : timeout;
      const request = () => {
        assertRpcAdmission(config);
        // The signed request can yield after the limiter grants its turn.
        if (sending && approval && remaining() <= 0) throw new RpcBusyError(limit.pausedUntil);
        // This is the last instant before HTTP, after admission and pacing.
        // Never replace signed bytes. An old first copy stays unsent and
        // follows the usual journal reconciliation. Copies already out may land.
        if (sending && approval?.posting && approval.hashAt !== undefined && attempt) {
          const age = Date.now() - approval.hashAt;
          if (age < 0 || age >= POST_DISPATCH_MS)
            throw new WalletError("NETWORK", "The blockhash aged while waiting to send.");
        }
        const stopped = probe ? limit.sendPause : undefined;
        if (stopped) throw new WalletError("NETWORK", stopped.message);
        handed = true;
        limit.calls.note(method, (config.payload as { params?: unknown[] }).params?.[0]);
        if (signature !== null) {
          earlierCopy = unsent!.dispatched(signature);
          unsent!.handed(signature);
        }
        return base(signal ? { ...config, signal } : config);
      };
      try {
        return await (timeout ? abortableTransport(signal, request) : request());
      } catch (error) {
        const interrupted = timeout?.aborted || (error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError" || /timed out|timeout/i.test(error.message)));
        if (attempt && sending && handed && (interrupted || isNetworkTrouble(error))) attempt.lostReply = true;
        throw error;
      }
    }, {
      ...(waiting && { signal: waiting }),
      wait: copy ? "idle" : approval ? "approved" : step ? "asked" : SEND_PATH_METHODS.has(method) ? "always"
        : context.purpose === "poll" ? "poll" : context.purpose === "display" ? "display" : "bounded",
      // Quote expiry ends dispatch, never the first read of a later receipt.
      ...(step && (retry || sending) && { remaining }),
      method,
      ...(limit.personal && currentStep() && { ofStep: true }),
      ...(limit.personal && { urgent: somebodyWaits }),
    });
    const call = (retry = false) => {
      if (!retry && approval?.posting && approval.posting() > 1 && method === "getMultipleAccounts") {
        const maximum = limit.personal ? MAX_MULTIPLE_ACCOUNTS : MARKETPLACE_RPC_ACTION_MAX_MULTIPLE_ACCOUNTS;
        return join(config, maximum, async depart => {
          await limit.sleep(35, waiting);
          return paced(false, depart);
        });
      }
      return paced(retry, () => config);
    };
    try {
      const read = method.startsWith("get") || method === "simulateTransaction" || method === "isBlockhashValid";
      const result = step && !attempt && read ? await approvedRead(step, limit, call, waiting, leaves) : await call();
      if (sending && !copy && signature && (result as { error?: unknown })?.error) {
        // Both providers share this dispatch record. Even BlockhashNotFound
        // on a later copy must never become an unsigned refusal in the SDK.
        if (earlierCopy) throw Object.assign(new Error("The transaction is awaiting confirmation."), { signature });
        const step = signingRound.getStore()?.step;
        const wire = (config.payload as { params: [string] }).params[0];
        const units = step && step !== "moderation" && step !== "transfer"
          ? wireBudget(getTransactionDecoder().decode(Buffer.from(wire, "base64")))?.computeUnitLimit : undefined;
        notePreflightRefusal(signature, result, config.payload, units ?? 0);
      }
      if (approval && method === "getLatestBlockhash") approval.checkHeight = false;
      return result;
    } catch (error) {
      // Cancelled (a listing send's time ran out) or refused admission while it waited for
      // its turn: this transaction never left the wallet.
      if (signature !== null && !handed) unsent!.gaveUp(signature);
      if (probe && limit.sendPause && refusedStatus(error)?.status === 429)
        throw new WalletError("NETWORK", limit.sendPause.message, { cause: error });
      throw error;
    }
  }) as RpcTransport;
}

/** The signature of the transaction a `sendTransaction` call carries, when it can be read. */
function wireSignature(payload: unknown): string | null {
  try {
    const wire = (payload as { params?: unknown[] }).params?.[0];
    if (typeof wire !== "string") return null;
    return getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(wire, "base64")));
  } catch {
    return null;
  }
}

/**
 * W2 (0.1.20): signed transactions whose send gave up while waiting for its turn at the
 * limit, in this run, and were never handed to the connection, before or after. Such a
 * send has a known outcome at once (it cannot land) instead of an unknown one until its
 * blockhash expires. Only this run's own sends: after a restart, the chain decides.
 *
 * Round 2 (review 31): the wallet sends the same signed bytes more than once (an owner
 * operation's retry, the worker's claim resend). A resend that gave up says nothing about
 * an earlier send of the same bytes that went out, so a signature handed to the
 * connection once in this run is never "never sent".
 */
export class UnsentSends {
  readonly #unsent = new Set<string>();
  /** Every signature handed to the connection in this run. Each costs a fee: few, and kept. */
  readonly #handed = new Set<string>();
  gaveUp(signature: string): void {
    if (this.#handed.has(signature)) return;
    this.#unsent.add(signature);
    // Forgetting one only leaves its outcome to the chain.
    if (this.#unsent.size > 1_000) this.#unsent.delete(this.#unsent.values().next().value!);
  }
  handed(signature: string): void {
    this.#handed.add(signature);
    this.#unsent.delete(signature);
  }
  dispatched(signature: string): boolean { return this.#handed.has(signature); }
  neverSent(signature: string): boolean {
    return this.#unsent.has(signature) && !this.#handed.has(signature);
  }
}

export interface RpcChainOptions {
  /** Operator-published reward table on this cluster. Never taken from a request. */
  rewardLookupTable?: RewardLookupTable;
  network: Exclude<WalletNetwork, "sandbox">;
  /** HTTP RPC endpoint. */
  rpcUrl: string;
  /**
   * Least time between two requests, in milliseconds. Unset: AgenC's
   * connection at most 1.5 calls a second (a burst of 8), the free public
   * endpoints one call every 280 ms, any other up to 6/s with a burst of 2.
   */
  minRequestGapMs?: number;
  /** The connection's limit (tests). Default: from the host, see `minRequestGapMs`. */
  limit?: RpcLimit;
  /** Told of every refusal (429 or 503, with its Retry-After) and every answer: how the wallet's housekeeping learns to wait. Ignored when `limit` is given. */
  polls?: Told & { observeRpcHeaders?(headers: Headers): void; elsewhere?: Told; follow?(elsewhere: () => boolean): void };
  /** The transport to wrap (tests). Default: plain HTTP to `rpcUrl`. */
  transport?: RpcTransport;
  /**
   * The connection that steps in while this one is away, with its own pace and limits. `rpcUrl` is AgenC's connection for this
   * install, beside a person's own provider. For AgenC's own one it is Solana's public one, without being named. `transport`,
   * `limit` and `random` are for tests.
   */
  standIn?: { rpcUrl?: string; log?: (line: string) => void; transport?: RpcTransport; limit?: RpcLimit; random?: () => number };
  /**
   * Optional higher floor for the sampled price in micro-lamports per unit.
   * The per-transaction priority fee cap still applies.
   */
  computeUnitPrice?: bigint;
}

/** Who learns from every refusal and every answer of a connection. */
interface Told { noteRefusal(retryAfterMs: number | null, dailyResetAt?: number): void; noteAnswer(sentAt?: number): void }

/** What the network charges per signature. */
export { BASE_FEE_LAMPORTS } from "./network-fee.js";

/** Time between two confirmation polls of a send. */
const CONFIRM_POLL_MS = 2_000;
/** A person waits for the first few slots. Leave the wallet's own checks on their regular pace. */
const yesInterval = (elapsed: number) => elapsed < 6_000 ? 300 : elapsed < 30_000 ? 1_000 : CONFIRM_POLL_MS;

/**
 * While the network has not seen a send and its blockhash is still valid,
 * the same signed bytes go out again this often (0.1.24). On mainnet on
 * 2026-12-03 a buyer's turn-down was handed over once, with the node told
 * never to pass it on again, and it never landed; a worker's Submit expired
 * unlanded too, and each one sent again by hand landed. A copy carries the
 * same signature, so at most one can land. Every second poll, so a send's
 * confirmation stays under the connection's pace of 1.5 calls a second.
 */
export const REBROADCAST_MS = 4_000;

/** Wrap any RPC failure as a plain "cannot reach the network" refusal. */
async function network<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof WalletError) throw error;
    throw new WalletError("NETWORK", "The network could not be reached. Try again in a moment.", {
      cause: error,
    });
  }
}

/** Who steps in while the chosen connection is away. Nobody does for a free one, or outside of mainnet. */
function standInFor({ network, standIn = {}, transport, polls }: RpcChainOptions, host: string, limit: RpcLimit, more: Partial<RpcLimitOptions>) {
  if (limit.personal && standIn.rpcUrl !== undefined) {
    const { rpcUrl } = standIn, agencHost = URL.canParse(rpcUrl) ? new URL(rpcUrl).hostname : "";
    if (!AGENC_RPC_HOSTS.has(agencHost)) throw new WalletError("BAD_REQUEST", "Only AgenC's connection can step in.");
    const agenc = standIn.limit ?? new RpcLimit({ ...rpcLimitFor(agencHost), ...more });
    return { kind: FOR_OWN_PROVIDER, limit: agenc, transport: standIn.transport ?? marketplaceTransport(rpcUrl, agenc, polls) };
  }
  // A test that brings its own connection brings the other one, too.
  if (network !== "mainnet" || !AGENC_RPC_HOSTS.has(host) || (transport && !standIn.transport)) return undefined;
  const free = standIn.limit ?? new RpcLimit({ ...PUBLIC_STAND_IN, ...more });
  return { kind: FOR_AGENC, limit: free, transport: standIn.transport ?? publicTransport(DEFAULT_RPC_URLS.mainnet, free) };
}

/** A {@link Chain} over a Solana JSON-RPC endpoint. */
export function createRpcChain(options: RpcChainOptions): Chain {
  let host = "";
  try {
    host = new URL(options.rpcUrl).hostname;
  } catch {
    throw new WalletError("BAD_REQUEST", "The network address is not a valid URL.");
  }
  // One limit for every call on this connection, sends and their checks included.
  const telling = (told: Told | undefined) => told && { onRefusal: (ms: number | null, reset?: number) => told.noteRefusal(ms, reset), onAnswer: (sentAt: number) => told.noteAnswer(sentAt) };
  const limit = options.limit ?? new RpcLimit({ ...rpcLimitFor(host, options.minRequestGapMs), ...telling(options.polls) });
  const unsent = new UnsentSends();
  const rentMinimums = new Map<number, Promise<bigint>>();
  const http = refusalsInAnswers(options.transport ?? (AGENC_RPC_HOSTS.has(host)
    ? marketplaceTransport(options.rpcUrl, limit, options.polls) : httpTransport(options.rpcUrl, answerBegins)));
  const other = standInFor(options, host, limit, { ...telling(options.polls?.elsewhere), calls: limit.calls });
  const standIn = other && new StandIn(limit, other.kind, { ...options.standIn, isBack: sentAt => options.polls?.noteAnswer(sentAt) });
  let baseRpc = limitedTransport(standIn?.watch(http) ?? http, limit, unsent, standIn && (() => standIn.leaves()));
  // A transaction that one of them was handed is handed out, whichever is asked about it.
  if (standIn) baseRpc = standIn.over(baseRpc, limitedTransport(refusalsInAnswers(other.transport), other.limit, unsent));
  // The wallet's own passes wait out the refusals of the connection they go over, and nobody else's.
  if (standIn) options.polls?.follow?.(() => standIn.elsewhere);
  /** The limit of the connection that the caller's next call takes. */
  const inUse = () => standIn?.elsewhere ? other!.limit : limit;
  /** So many accounts go into one call there. */
  const accountsAtOnce = (purpose: string | undefined) => {
    const active = inUse();
    if (active.personal) return MAX_MULTIPLE_ACCOUNTS;
    if (purpose === "request" && !active.paused && !active.savingReserve) return REQUEST_ACCOUNTS;
    return purpose === "action" || purpose === "request" ? MARKETPLACE_RPC_ACTION_MAX_MULTIPLE_ACCOUNTS : MAX_MULTIPLE_ACCOUNTS;
  };
  const rpc = createSolanaRpcFromTransport(scopedRpcTransport((config => {
    const attempt = signedRpc.getStore();
    if (!attempt) return batches().statuses(config);
    const sends = (config.payload as { method?: string }).method === "sendTransaction";
    if (!sends) attempt.confirming = true;
    // Background checks must not set the wait or error for a signed send. Two payments can be on two connections.
    return (standIn?.elsewhere ? elsewhere : shared).confirmations(config);
  }) as RpcTransport));
  const encoding = { commitment: "confirmed", encoding: "base64" } as const;
  const fetchOne = async (account: Address) => (await rpc.getAccountInfo(account, encoding).send()).value;
  // Combine only peers in this microtask. Remove the batch before dispatch:
  // even a second check while the first is in flight needs its own observation.
  type Row = Awaited<ReturnType<typeof fetchOne>>;
  type Batch = { keys: Address[]; slot?: bigint; result: Promise<readonly Row[]> };
  const newClocks = () => new Map<AbortSignal | undefined, Promise<number>>();
  const newBatches = () => ({
    statuses: batchStatuses(baseRpc),
    confirmations: batchStatuses(baseRpc),
    action: new Map<AbortSignal | undefined, Batch>(),
    request: new Map<AbortSignal | undefined, Batch>(),
    display: new Map<AbortSignal | undefined, Batch>(),
    poll: new Map<AbortSignal | undefined, Batch>(),
    clocks: { action: newClocks(), request: newClocks(), display: newClocks(), poll: newClocks() },
  });
  // The first caller dispatches the batch. Never let a settlement take an
  // approval's retry budget or make an approved read wait out its pause.
  const shared = newBatches();
  // What takes the other connection never goes along with what takes this one.
  const elsewhere = newBatches();
  const decisions = new WeakMap<object, ReturnType<typeof newBatches>>();
  function batches() {
    const step = readContext().approval ?? askedOf(limit) ?? (limit.personal && standIn && currentRequest());
    if (!step) return standIn?.elsewhere ? elsewhere : shared;
    let pending = decisions.get(step);
    if (!pending) decisions.set(step, pending = newBatches());
    return pending;
  }
  // Independent readers for a single decision share one fresh observation.
  // Never reuse it for another signature, after a handoff, or after a pause.
  const reads = new AsyncLocalStorage<{
    at: number; connection: boolean; done: boolean;
    rows: Map<Address, Row>; latest: SigningInputs["latest"];
    checked: Map<string, WorkSimulation>; priced?: boolean; seller?: Address; price?: bigint;
  }>();
  const currentChecks = () => {
    const round = reads.getStore();
    if (!round || round.done || !currentApproval()) return;
    if (round.connection !== !!standIn?.elsewhere || Math.abs(Date.now() - round.at) >= 500 || currentApproval()?.checkHeight) {
      round.done = true;
      return;
    }
    return round;
  };
  const fetchInfo = async (account: Address, group?: { batch?: Batch }) => {
    feeQuote.getStore()?.workKeys?.add(account);
    const round = currentChecks();
    if (!group && round?.rows.has(account)) return round.rows.get(account)!;
    // Unmarked lookups include automatic settlements and signing checks.
    const purpose = readPurpose.getStore() ?? "action";
    const groups = batches()[purpose];
    const max = accountsAtOnce(purpose);
    const signal = transportSignal();
    let batch = groups.get(signal);
    if (group && batch && batch.keys.length + 2 > max) batch = undefined;
    if (!batch) {
      const keys: Address[] = [];
      const result = Promise.resolve().then(async () => {
        if (groups.get(signal) === batch) groups.delete(signal);
        if (keys.length === 1) return [await fetchOne(account)];
        const { value, context } = await rpc.getMultipleAccounts(keys, encoding).send();
        batch!.slot = context?.slot;
        if (value.length !== keys.length || value.some(row => row === undefined)) throw new Error("Incomplete account batch.");
        return value;
      });
      batch = { keys, result };
      groups.set(signal, batch);
    }
    if (group) group.batch = batch;
    let index = batch.keys.indexOf(account);
    if (index < 0) index = batch.keys.push(account) - 1;
    if (batch.keys.length === max) groups.delete(signal);
    return (await batch.result)[index]!;
  };
  // Keep the lookup account, configuration and slot in one response,
  // alongside the other signing checks. Never fill these from a display.
  async function lookupPair(table: Address, protocol: Address) {
    const group: { batch?: Batch } = {};
    const [a, b] = await Promise.all([fetchInfo(table, group), fetchInfo(protocol)]);
    const slot = group.batch?.slot;
    if (slot === undefined) throw new WalletError("NETWORK", "The lookup table could not be verified.");
    const decode = (address: Address, row: Row) => row?.data[1] === "base64" ? {
      address, programAddress: row.owner, executable: row.executable, data: Uint8Array.from(Buffer.from(row.data[0], "base64")),
    } : null;
    return { slot, table: decode(table, a), protocol: decode(protocol, b) };
  }

  let clock: { seconds: number; at: number; standsIn: boolean } | undefined;
  const standsIn = () => standIn?.elsewhere === true;
  const keptClock = () => clock && clock.standsIn === standsIn() && Date.now() >= clock.at && Date.now() - clock.at < CLOCK_SAMPLE_MS ? clock.seconds : undefined;
  const { readAccount, readAccountInfo } = createSolanaAccountReaders(fetchInfo);
  // A confirmation is polled every 2 s, not every second: each poll is a call against the limit.
  const rewardLookupTable = options.rewardLookupTable && Object.freeze({ ...options.rewardLookupTable });
  const sends = createRpcTransport({ rpc, pollIntervalMs: CONFIRM_POLL_MS, rebroadcastIntervalMs: REBROADCAST_MS });
  async function confirmedHeight() {
    const { blockHeight } = await rpc.getEpochInfo({ commitment: "confirmed" }).send();
    if (typeof blockHeight !== "bigint" || blockHeight < 0n) throw new Error("Missing block height.");
    return blockHeight;
  }
  // Wake nearby posts together. The SDK still confirms each signature,
  // but one status call and one subsequent account read can serve them all.
  const wake = new Map<RpcLimit, { until: number; count: number; ready: Promise<void> }>();
  async function waitToPoll(ms: number) {
    const posting = currentApproval()?.posting;
    if (ms !== POST_POLL_MS || !posting) return limit.sleep(ms, transportSignal());
    const connection = inUse(), now = connection.now();
    const waiting = wake.get(connection);
    if (waiting) {
      waiting.until = now + ms;
      waiting.count++;
      return abortableTransport(transportSignal(), () => waiting.ready);
    }
    const group = { until: now + ms, count: 1, ready: Promise.resolve() };
    wake.set(connection, group);
    // Give the other signature time to arrive without holding up a
    // rebroadcast if the other post has stalled or been refused.
    const deadline = now + REBROADCAST_MS - 200;
    group.ready = (async () => {
      for (;;) {
        const at = connection.now();
        // The next creation cannot enter this group until funding confirms.
        if (at < now || at >= deadline || (at >= group.until && (group.count >= posting() || signingRound.getStore()?.step === "request"))) break;
        await connection.sleep(Math.min(deadline - at, at < group.until ? group.until - at : 100));
      }
    })().finally(() => wake.delete(connection));
    return abortableTransport(transportSignal(), () => group.ready);
  }
  const interactive = {
    rpc, rebroadcastIntervalMs: REBROADCAST_MS,
    onSubmitted(signature: string) {
      const attempt = signedRpc.getStore();
      if (attempt && attempt.submittedAt === undefined) {
        attempt.submittedAt = limit.now();
        transportSubmitted(signature);
      }
    },
    pollSchedule: {
      // A post has three confirmations. Give the first poll time to see the signature.
      intervalMs: (elapsed: number) => !elapsed && currentApproval()?.posting ? POST_POLL_MS : yesInterval(elapsed),
      heightIntervalMs: REBROADCAST_MS,
      now: () => limit.now(), wait: waitToPoll,
    },
  };
  const quick = createRpcTransport(interactive);
  const { sendAndConfirm } = sends;
  // What the wallet sends by itself is confirmed on the connection that it was sent on, as a person's step is.
  const send = recoverSend((tx, admit) => currentApproval() ? quick.sendAndConfirm(tx, admit)
    : currentRequest() ? sendAndConfirm(tx, admit) : onOneConnection(() => sendAndConfirm(tx, admit)), limit, inspectSend, transportSignal);
  sends.sendAndConfirm = async (tx, admit) => {
    const checks = reads.getStore();
    if (checks) checks.done = true;
    // A refusal after the hash was read (for example the final clock check)
    // may have consumed its lifetime. Never replace a signed transaction.
    if (currentApproval()?.checkHeight) {
      try {
        if (await confirmedHeight() > tx.lifetimeConstraint.lastValidBlockHeight)
          throw new WalletError("NETWORK", "The network could not be reached. Try again in a moment.");
      } catch (error) {
        unsent.gaveUp(getSignatureFromTransaction(tx));
        throw error;
      }
    }
    if (!currentApproval()?.posting) return send(tx, admit);
    const connection = inUse();
    try { return await send(tx, admit); }
    catch (error) {
      // An immediate retry can get the very same hash. Give the node
      // time to advance before the job rechecks an unsent signature.
      tips.delete(connection);
      if (unsent.neverSent(getSignatureFromTransaction(tx)))
        await connection.sleep(500, transportSignal()).catch(() => {});
      throw error;
    }
  };
  // Saved worker receipts and the post-expiry recheck may be older than
  // the recent status cache. Live SDK confirmation still uses recent polls.
  sends.getSignatureStatus = async signature => {
    // The worker checks its journaled signature here before replaying it.
    if (!unsent.neverSent(signature)) unsent.handed(signature);
    const [status] = (await rpc.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true }).send()).value;
    return status ? { confirmationStatus: status.confirmationStatus ?? null, err: status.err } : null;
  };
  const simulate = sends.simulateTransaction!;
  sends.simulateTransaction = async tx => {
    const value = await simulate(tx);
    if (value.err === null && value.fee !== operationFee(tx))
      throw new WalletError("PRICE_CHANGED", "The network fee changed. Review a new quote.");
    return value;
  };
  const nextBlockhash = sends.getLatestBlockhash;
  // Key by the actual connection. The hash and its last valid height
  // always travel together. Age includes the time spent waiting for RPC.
  type Tip = { at: number; latest: Promise<SigningInputs["latest"]> };
  const tips = new Map<RpcLimit, Tip>();
  async function postTip(since?: number) {
    const connection = inUse(), at = Date.now();
    let tip = tips.get(connection);
    if (!tip || connection.paused || currentApproval()?.checkHeight || at < tip.at ||
        at - tip.at >= POST_HASH_MS || (since !== undefined && tip.at < since)) {
      tip = { at, latest: nextBlockhash() };
      tips.set(connection, tip);
    }
    try {
      const latest = await tip.latest;
      if (connection !== inUse() || Date.now() < tip.at || Date.now() - tip.at >= POST_HASH_MS)
        throw new WalletError("NETWORK", "The connection could not supply a fresh blockhash.");
      return { latest, at: tip.at };
    } catch (error) {
      if (tips.get(connection) === tip) tips.delete(connection);
      throw error;
    }
  }
  // A slow check, a pause, or a retry must not consume a prefetched lifetime.
  const lifetime = (fallback: Transport["getLatestBlockhash"]) => async () => {
    const checks = currentChecks();
    if (checks) return checks.latest;
    const prepared = signingRound.getStore();
    const approval = currentApproval();
    if (approval?.posting) {
      // After the reservation simulation, including on the slow SDK path.
      const tip = await postTip();
      approval.hashAt = tip.at;
      return tip.latest;
    }
    if (!prepared || currentApproval()?.checkHeight || Date.now() - prepared.at > 2_000)
      return fallback();
    return prepared.latest;
  };
  sends.getLatestBlockhash = lifetime(nextBlockhash);
  const transport = operationTransport(scopedSendTransport(sends));
  // Buyer decisions are signed once, with preflight, and polled through the
  // normal RPC. Until 0.1.24 the node was also told never to pass one on
  // again (maxRetries 0): one dropped copy and the decision expired unlanded
  // (a turn-down on mainnet, 2026-12-03). Now the node keeps passing the same
  // bytes on while their blockhash is valid, and the wallet sends them again
  // too. Same signature: still one decision.
  const reviewTransport = scopedSendTransport({
    ...sends,
    getLatestBlockhash: lifetime(() => reviewBlockhash(rpc)),
    async getRewardLookupAccounts(table, protocol) {
      const pair = signingRound.getStore()?.lookup;
      if (pair?.table?.address === table && pair.protocol?.address === protocol) return pair;
      return sends.getRewardLookupAccounts!(table, protocol);
    },
  });
  // Read every time: the stamp changes once, at a release, and a send never
  // goes out on an old answer.
  const signingRevision = () =>
    assertSigningRevision(async (account) => {
      const value = await fetchInfo(account);
      return value === null
        ? null
        : { data: new Uint8Array(Buffer.from(value.data[0], "base64")), owner: value.owner };
    });

  // Only an estimate of competition can be shared. No account data,
  // admission, blockhash or quote is retained with it.
  const samples = new Map<string, { at: number; price: Promise<bigint> }>();
  const sample = async (payer: Address, task?: Address) => {
    const key = [standsIn(), payer, task].join(":"), at = Date.now(), prior = samples.get(key);
    if (!fullAllowance() && prior && at >= prior.at && at - prior.at < 10_000) return prior.price;
    const price = localUnitPrice(rpc, task ? [payer, task] : [payer], options.computeUnitPrice);
    if (samples.size >= 128) samples.delete(samples.keys().next().value!);
    samples.set(key, { at, price });
    try { return await price; }
    catch (error) {
      if (samples.get(key)?.price === price) samples.delete(key);
      throw error;
    }
  };
  const approvalPrice = () => currentApproval() && (options.computeUnitPrice ?? 0n) < YES_UNIT_PRICE
    ? YES_UNIT_PRICE : options.computeUnitPrice;
  const budgetFor = (payer: Address, instructions: readonly Instruction[], balances = false, floor = options.computeUnitPrice) =>
    previews.offer(payer, instructions, () =>
      previewBudget(rpc, payer, instructions, sends, rewardLookupTable, floor, balances));
  // A status from one connection beside the block height of another one could call a payment expired that landed.
  function inspectSend(signature: Signature, lastValid: bigint): Promise<Observation> { return onOneConnection(async () => {
    const status = async () => (await rpc.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    }).send()).value[0];
    const outcome = (value: Awaited<ReturnType<typeof status>>): Observation => {
      if (value?.confirmationStatus !== "confirmed" && value?.confirmationStatus !== "finalized") return "pending";
      return value.err === null ? "landed" : { transactionError: value.err };
    };
    const first = await status();
    const observed = outcome(first);
    if (observed !== "pending") return observed;
    if (await confirmedHeight() <= lastValid) return first === null ? "unseen" : "pending";
    // The status view can lag the height. Recheck after verified expiry.
    const last = await status();
    return first == null && last == null ? "expired" : outcome(last);
  }); }
  const neverLanded = (receipt: PendingListingSend) => onOneConnection(() => provenNeverLanded(rpc, receipt));
  async function reviewSendOutcome(receipt: PendingListingSend): Promise<ListingSendOutcome | "expired"> {
    if (unsent.neverSent(receipt.signature)) return "expired";
    const outcome = await inspectSend(receipt.signature as Signature, BigInt(receipt.lastValidBlockHeight));
    if (typeof outcome === "object") return "failed";
    return outcome === "unseen" ? "pending" : outcome;
  }
  async function listingSendOutcome(receipt: PendingListingSend): Promise<ListingSendOutcome> {
    // It gave up before it was handed to the connection: it never left this wallet.
    if (unsent.neverSent(receipt.signature)) return "failed";
    const outcome = await reviewSendOutcome(receipt);
    if (outcome !== "expired") return outcome;
    // Older listing receipts lack bytes and use the subsequent listing read.
    if (!receipt.signedTransaction && !(receipt.operation?.kind === "funding" && receipt.operation.decision)) return "failed";
    return await neverLanded(receipt).catch(() => false) ? "failed" : "pending";
  }
  const reviewTransactions = new Map<string, readonly ReviewAnchor[]>();
  const chain: Chain = usesScopedRequests<Chain>({
    accountChange: (account, sig) => readAccountChange(rpc, account, sig as Signature),
    recentSignatures: async (account, limit, before) => (await rpc.getSignaturesForAddress(account, { limit, commitment: "confirmed", ...(before && { before: before as Signature }) }).send())
      .map(row => ({ signature: String(row.signature), at: row.blockTime === null ? null : Number(row.blockTime) * 1000 })),
    finality: finalityReader(rpc),
    accountChanges: (account, before, until, owner, reads) => readChangePage(rpc, account, before, until, owner, reads),
    operationBlockhashValid: async hash => (await rpc.isBlockhashValid(hash, { commitment: "confirmed" }).send()).value,
    reviewSendOutcome,
    sendNeverDispatched: signature => unsent.neverSent(signature),
    claimDispatched: signature => unsent.dispatched(signature),
    rememberDispatch: signature => unsent.handed(signature),
    sendNeverLands: async (receipt, fundingTask) => {
      if (unsent.neverSent(receipt.signature)) return true;
      if (receipt.signedTransaction || !fundingTask) return neverLanded(receipt);
      // Older wallets discarded failed funding bytes. A funded task always
      // leaves an account at its address, even after it becomes a marker.
      return onOneConnection(async () => {
        const tip = await rpc.getEpochInfo({ commitment: "finalized" }).send();
        if (BigInt(tip.blockHeight) <= BigInt(receipt.lastValidBlockHeight)) return false;
        const minContextSlot = BigInt(tip.absoluteSlot);
        const status = await rpc.getSignatureStatuses([receipt.signature as Signature], { searchTransactionHistory: true }).send();
        if (status.value[0] !== null || BigInt(status.context.slot) < minContextSlot) return false;
        const task = await rpc.getAccountInfo(fundingTask, { encoding: "base64", commitment: "finalized", minContextSlot }).send();
        return task.value === null && BigInt(task.context.slot) >= minContextSlot;
      });
    },
    async reviewDebit(signature, payer) {
      const tx = await rpc.getTransaction(signature as Signature, {
        commitment: "confirmed", encoding: "jsonParsed", maxSupportedTransactionVersion: 0,
      }).send();
      if (!tx?.meta || tx.transaction.signatures[0] !== signature ||
          tx.transaction.message.accountKeys[0]?.pubkey !== payer) return null;
      const debit = tx.meta.preBalances[0]! - tx.meta.postBalances[0]!;
      return { fee: tx.meta.fee, debit: debit > 0n ? debit : 0n, ...(tx.meta.err && { error: tx.meta.err }) };
    },
    workOutcome: reviewSendOutcome,
    automaticClaimOutcome: receipt => onOneConnection(async () => {
      if (unsent.neverSent(receipt.signature)) return "failed";
      const [status] = (await rpc.getSignatureStatuses([receipt.signature as Signature], { searchTransactionHistory: true }).send()).value;
      if (status) return status.confirmationStatus !== "finalized" ? "pending" : status.err === null ? "landed" : "failed";
      if (!receipt.lastValidBlockHeight) return "pending";
      const dated = { ...receipt, lastValidBlockHeight: receipt.lastValidBlockHeight };
      return await provenNeverLanded(rpc, dated).catch(() => false) ? "expired" : "pending";
    }),
    async balanceAfter(tx, payer) {
      const connection = inUse(), at = Date.now();
      const {value} = await rpc.simulateTransaction(getBase64EncodedWireTransaction(tx), {
        encoding:"base64", commitment:"confirmed", sigVerify:false, replaceRecentBlockhash:true,
        accounts:{addresses:[payer], encoding:"base64"},
      }).send();
      // A pending debit adds a reservation simulation before signing. Keep a cooldown
      // distinguishable from a low balance, just as in the compute estimate.
      if (value.err !== null && extractCustomProgramErrorCode(value.err) === AGENC_COORDINATION_ERROR__COOLDOWN_NOT_ELAPSED)
        throw new AgencError("The marketplace needs more time between transactions.", {
          code: AGENC_COORDINATION_ERROR__COOLDOWN_NOT_ELAPSED, logs: value.logs ?? [],
        });
      // Solana can return the confirmed replacement hash on this required
      // simulation. Reuse its lifetime only, never its simulated balance.
      const latest = value.replacementBlockhash;
      if (currentApproval()?.posting && value.err === null && connection === inUse() &&
          typeof latest?.blockhash === "string" && typeof latest.lastValidBlockHeight === "bigint" && latest.lastValidBlockHeight > 0n &&
          (tips.get(connection)?.at ?? -Infinity) < at)
        tips.set(connection, { at, latest: Promise.resolve(latest) });
      return value.err === null ? value.accounts?.[0]?.lamports ?? null : null;
    },
    unitPriceFor: writable => localUnitPrice(rpc, writable, approvalPrice()),
    async postPrice(payer) {
      const price = await sample(payer);
      return price > YES_UNIT_PRICE ? price : YES_UNIT_PRICE;
    },
    async computeBudgetFor(payer, instructions, payment) {
      const approval = currentApproval();
      if (payment && approval?.posting) {
        approval.moderatorAt = Date.now();
        approval.hashAt ??= approval.moderatorAt;
      }
      const estimate = await estimateBudget(rpc, payer, instructions, approvalPrice(), undefined, false,
        payment && approval?.posting ? {
          transaction: payment, waitForNode: () => inUse().sleep(500, transportSignal()),
        } : undefined);
      return { ...estimate.budget, ...(estimate.unitsConsumed && { unitsConsumed: estimate.unitsConsumed }) };
    },
    quoteFee: async (payer, instructions) => (await budgetFor(payer, instructions)).fee,
    // WorkDisplays supplies its own reader. The alternative button during a
    // Release or Submit also needs to work on the action reserve.
    previewWork: (payer, ix, guards = [], kind, read) => previews.display(payer, [...guards, ix], kind,
      () => chain.simulateWork!(payer, ix, guards), read ?? (keys => readFor("action", () => chain.readRawAccounts(keys)))),
    async withSigningReads(keys, run, seller) {
      const addresses = [...new Set([CLOCK_SYSVAR_ADDRESS, ...keys])];
      const at = Date.now(), connection = !!standIn?.elsewhere;
      const [latest, rows, price] = await Promise.all([
        nextBlockhash(), Promise.all(addresses.map(key => fetchInfo(key))), seller && sample(seller),
      ]);
      return reads.run({ at, connection, ...(seller && price !== undefined && { seller, price }), done: false, latest, checked: new Map(),
        rows: new Map(addresses.map((key, index) => [key, rows[index]!])) }, run);
    },
    async simulateWork(payer, ix, guards = []) {
      const instructions = [...guards, ix];
      const round = currentChecks();
      const key = round && JSON.stringify([payer, instructions.map(i => [i.programAddress,
        i.accounts?.map(a => [a.address, a.role]), i.data && Buffer.from(i.data).toString("base64")])]);
      const prior = key && round?.checked.get(key);
      if (prior) return prior;
      let estimate: Awaited<ReturnType<typeof budgetFor>>;
      try {
        estimate = await budgetFor(payer, instructions, true);
      } catch (error) {
        if (error instanceof WalletError) return null;
        throw error;
      }
      const { preview, fee } = estimate;
      if (!preview?.value.preBalances || !preview.value.postBalances) return null;
      const accounts = transactionAccounts(preview.tx, preview.tables);
      const changes = balanceChanges(accounts, preview.value.preBalances, preview.value.postBalances, fee);
      if (key && changes) round!.checked.set(key, changes);
      return changes;
    },
    listingSendOutcome,
    listingSendSettled: async (receipt) => await listingSendOutcome(receipt) !== "pending",
    network: options.network,
    rpcCalls: limit.calls,
    get rpcPaused() { return inUse().paused; },
    personal: limit.personal,
    get standIn() { const message = standIn?.message; return message === undefined ? undefined : { message }; },
    get savingReserve() { return inUse().savingReserve; },
    get savingNotice() { return inUse().savingNotice; },
    get sendPause() { return inUse().sendPause; },
    // Quotes for future steps reserve the maximum. A built transaction pays its sampled fee.
    transferFeeLamports: BASE_FEE_LAMPORTS + MAX_PRIORITY_FEE_LAMPORTS,
    warmPrice(payer, task) {
      if (inUse().personal && !inUse().paused)
        void readFor("display", () => sample(payer, task)).catch(() => {});
    },
    async prepareSigning(payer, task, kind, protocol) {
      const at = Date.now();
      const [price, latest, lookup] = await Promise.all([
        (kind === "moderation" || kind === "transfer") ? 0n : sample(payer, currentApproval()?.posting ? undefined : task),
        currentApproval()?.posting ? postTip().then(tip => tip.latest) : nextBlockhash(),
        kind === "tokenPayment" && rewardLookupTable && protocol
          ? lookupPair(rewardLookupTable.address, protocol)
          : undefined,
      ]);
      return { price, latest, at, ...(lookup && { lookup }) };
    },
    clientFor(signer, sendOptions) {
      const prepared = signingRound.getStore();
      return revisionGatedClient(
        createMarketplaceClient({
          transport: sendOptions?.review ? reviewTransport : transport,
          signer,
          allowResign: false,
          // A worker can hold its client across steps. Only the exact
          // message priced and checked inside this decision qualifies.
          ...{ rewardPreflight: () => !!prepared || currentChecks()?.priced === true },
          ...(rewardLookupTable && { rewardLookupTable }),
          async estimateComputeBudget(instructions, tables) {
            const service = sendOptions?.service && currentChecks();
            if (service && service.seller === signer.address && service.price !== undefined && feeQuote.getStore()?.expectedFee === undefined) {
              if (limit.sendPause) throw new WalletError("NETWORK", limit.sendPause.message);
              return preflightBudget(service.price, "service");
            }
            if (prepared && prepared.step !== "moderation" && prepared.step !== "transfer" && sendOptions?.expectedFee === undefined && feeQuote.getStore()?.expectedFee === undefined) {
              if (limit.sendPause) throw new WalletError("NETWORK", limit.sendPause.message);
              return preflightBudget(prepared.price, prepared.step);
            }
            const { budget, fee, key } = await previews.offer(signer.address, instructions,
              () => estimateBudget(rpc, signer.address, instructions, options.computeUnitPrice, tables));
            const expected = sendOptions?.expectedFee ?? feeQuote.getStore()?.expectedFee;
            if (expected !== undefined && fee > expected)
              throw new WalletError("PRICE_CHANGED", "The network fee changed. Review a new quote.");
            const round = currentChecks();
            if (round) round.priced = !!key && !!feeQuote.getStore()?.checked?.has(key);
            return budget;
          },
        }),
        prepared?.look.assertSigningRevision ?? signingRevision,
      );
    },
    async sendSigned(transaction) {
      // Only a marketplace call reaches here (a job's safety check).
      await (signingRound.getStore()?.look.assertSigningRevision ?? signingRevision)();
      const budget = wireBudget(transaction);
      if (!budget || budget.computeUnitLimit === 0 || priorityFee(budget) > MAX_PRIORITY_FEE_LAMPORTS)
        throw new WalletError("NOT_AVAILABLE", "The moderator payment needs a capped priority fee.");
      const approval = currentApproval();
      if (approval?.posting && approval.hashAt !== undefined) {
        // The moderator's signature fixes its hash. If it differs, the
        // recovery deadline needs an upper bound observed after receipt.
        const hash = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).lifetimeToken;
        const tip = await postTip();
        const latest = tip.latest.blockhash === hash ? tip.latest : (await postTip(approval.moderatorAt ?? approval.hashAt)).latest;
        return sendThroughTransport(transport, transaction, { getLatestBlockhash: async () => latest });
      }
      return sendThroughTransport(transport, transaction, sends);
    },
    assertSigningRevision: signingRevision,
    readAccount: (account) => network(() => readAccount(account)),
    readAccountInfo: (account) => network(() => readAccountInfo(account)),
    // fetchInfo joins these calls before pacing, within the connection's batch cap.
    readClaimAccounts: keys => network(() => Promise.all(keys.map(key => readAccountInfo(key)))),
    async readRawAccount(account) {
      return network(async () => {
        const value = await fetchInfo(account);
        if (value === null) return null;
        return {
          data: new Uint8Array(Buffer.from(value.data[0], "base64")),
          owner: value.owner,
          lamports: BigInt(value.lamports),
          executable: value.executable,
        };
      });
    },
    readRawAccounts: (accounts, minContextSlot) =>
      network(async () => {
        const out: Array<RawAccount | null> = [];
        const remember = feeQuote.getStore()?.workKeys;
        if (remember) for (const address of accounts) remember.add(address);
        const round = currentChecks();
        if (round && minContextSlot === undefined && accounts.every(address => round.rows.has(address)))
          return Promise.all(accounts.map(address => chain.readRawAccount(address)));
        // Explicit bulk snapshots keep whole jobs together. An action can
        // also request a batch directly, e.g. the other button's preview.
        const max = accountsAtOnce(readContext().purpose);
        for (let start = 0; start < accounts.length; start += max) {
          const keys = accounts.slice(start, start + max);
          const { value } = await rpc
            .getMultipleAccounts(keys, {
              ...(minContextSlot && { minContextSlot: BigInt(minContextSlot) }),
              commitment: "confirmed",
              encoding: "base64",
            })
            .send();
          if (value.length !== keys.length) throw new Error("Incomplete account batch.");
          for (const account of value) {
            out.push(
              account === null
                ? null
                : {
                    data: new Uint8Array(Buffer.from(account.data[0], "base64")),
                    owner: account.owner,
                    lamports: BigInt(account.lamports),
                    executable: account.executable,
                  },
            );
          }
        }
        return out;
      }),
    getBalance: (account) => network(async () => {
      feeQuote.getStore()?.workKeys?.add(account);
      const round = currentChecks();
      if (round?.rows.has(account)) return BigInt(round.rows.get(account)?.lamports ?? 0);
      return BigInt((await rpc.getBalance(account, { commitment: "confirmed" }).send()).value);
    }),
    getBalances: (accounts) =>
      network(async () => {
        // The proxy excludes dataSlice from the action reserve.
        const purpose = readContext().purpose;
        if (purpose === "action" || purpose === "request")
          return (await chain.readRawAccounts(accounts)).map(row => row?.lamports ?? 0n);
        const out: bigint[] = [];
        for (let start = 0; start < accounts.length; start += MAX_MULTIPLE_ACCOUNTS) {
          const { value } = await rpc
            .getMultipleAccounts(accounts.slice(start, start + MAX_MULTIPLE_ACCOUNTS), {
              commitment: "confirmed",
              encoding: "base64",
              dataSlice: { offset: 0, length: 0 },
            })
            .send();
          for (const account of value) out.push(account === null ? 0n : BigInt(account.lamports));
        }
        return out;
      }),
    // The rent-exempt minimum of an account size is fixed by the cluster's rent
    // settings, which never change in a running process. Read each size once;
    // a failed read is not kept, and callers asking together share one read.
    getMinimumBalanceForRentExemption: (space) => {
      const kept = rentMinimums.get(space);
      if (kept !== undefined) return kept;
      const read = network(async () =>
        BigInt(
          await rpc
            .getMinimumBalanceForRentExemption(BigInt(space), { commitment: "confirmed" })
            .send(),
        ),
      );
      rentMinimums.set(space, read);
      read.catch(() => {
        if (rentMinimums.get(space) === read) rentMinimums.delete(space);
      });
      return read;
    },
    // Many checks ask for the clock at once. They share the read on its way, with the same company as an account
    // batch, then its answer for a moment. The answer is never moved on by the time since: a clock ahead of the
    // chain's could start a step too early.
    clusterTime: (options) => {
      const signal = transportSignal();
      const reads = batches().clocks[readPurpose.getStore() ?? "action"];
      if (!options?.fresh && !signal?.aborted) {
        const kept = keptClock();
        if (kept !== undefined) return Promise.resolve(kept);
        const reading = reads.get(signal);
        if (reading) return reading;
      }
      const read = network(async () => {
        const value = await fetchInfo(CLOCK_SYSVAR_ADDRESS);
        if (value === null) throw new Error("clock sysvar is missing");
        const bytes = Buffer.from(value.data[0], "base64");
        if (bytes.length < 40) throw new Error("clock sysvar is malformed");
        return Number(bytes.readBigInt64LE(32));
      });
      reads.set(signal, read);
      const done = () => { if (reads.get(signal) === read) reads.delete(signal); };
      read.then(seconds => {
        done();
        // An older read can answer last. It does not take the place of a newer clock.
        if (seconds >= (keptClock() ?? 0)) clock = { seconds, at: Date.now(), standsIn: standsIn() };
      }, done);
      return read;
    },
    gpa: rpc,
    contestHistory: (task, since, checkpoint) => network(() => readContestHistory(rpc, task, since, checkpoint)),
    escrowReceipt: (task, creator) => lookOn("escrow", task, look => readEscrowReceipt(rpc, task, creator, look), false),
    findSettlementSignature: (task, worker) => findVerifiedSettlementSignature(remembering(rpc), task, undefined, worker, () => endedBy(task)),
    findEndSignature: (task) => lookOn("end", task, look => readEndSignature(rpc, task, undefined, look), false),
    reviewHistory: (task, claim, before) => network(() => readReviewHistory(rpc, task, claim, reviewTransactions, before,
      async () => (await readProtocolConfig(chain)).maxClaimDuration)),
    settledChildRound: (task, claim, signature) => network(() => deliveryBeforeDecision(rpc, task, claim, {signature})),
    findSettledDelivery: (task, creator, signature, look = {}) =>
      network(() => readSettledDelivery(rpc, task, creator, signature, Object.assign(look, { endedBy: () => endedBy(task) }))),
    findSettlementWorker: (task) => lookOn("worker", task, look => readSettlementWorker(rpc, task, undefined, look), true),
    findSettlement: (task, creator, options) => lookOn(`settlement ${options?.listing} ${options?.includeFrozen} ${options?.worker}`, task,
      look => readSettlementFacts(rpc, task, creator, options, look), true),
  });
  /** When a job had ended, by its own record on the chain. Null when that does not say, or cannot be read now. */
  const endedBy = async (task: Address): Promise<number | null> => {
    const read = await facade.readTask(account => chain.readRawAccount(account), task).catch(() => null);
    const at = read?.kind === "closed" ? read.marker.closedAt : read?.kind === "task" ? read.task.completedAt : 0n;
    return at > 0n ? Number(at) : null;
  };
  /** Where the next look at a job's history goes on, by what is looked for (`lookThrough`). */
  const looks = new Map<string, HistoryLook>();
  /** `say`: that the history goes on is said with an error. Without it null means "not found so far". */
  const lookOn = <T>(what: string, task: Address, read: (look: HistoryLook) => Promise<T | null>, say: boolean): Promise<T | null> => network(async () => {
    const key = `${what} ${task}`;
    const look: HistoryLook = { ...looks.get(key), endedBy: () => endedBy(task) };
    const found = await read(look);
    looks.delete(key);
    if (found !== null || !look.before) return found;
    if (looks.size >= 1_000) looks.delete(looks.keys().next().value!);
    looks.set(key, { before: look.before });
    if (say) throw new HistoryGoesOn();
    return null;
  });
  const previews = new SimulationPreviews(chain);
  return chain;
}

/** Default public endpoints. A dedicated RPC is faster and less rate-limited. */
export const DEFAULT_RPC_URLS: Record<Exclude<WalletNetwork, "sandbox">, string> = {
  mainnet: "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com",
  localnet: "http://127.0.0.1:8899",
};
