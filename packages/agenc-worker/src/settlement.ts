import { getBase58Encoder, type Address, type Signature } from "@solana/kit";

export const AGENC_PROGRAM_ID =
  "HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK" as Address;
export const DEFAULT_SETTLEMENT_SIGNATURE_SCAN_LIMIT = 20;

const SETTLEMENT_INSTRUCTIONS = Object.freeze([
  { name: "accept_task_result", discriminator: [89, 230, 51, 25, 0, 219, 5, 137], taskIndex: 0 },
  { name: "auto_accept_task_result", discriminator: [217, 200, 76, 0, 144, 80, 23, 241], taskIndex: 0 },
  { name: "complete_task", discriminator: [109, 167, 192, 41, 129, 108, 220, 196], taskIndex: 0 },
  { name: "resolve_dispute", discriminator: [231, 6, 202, 6, 96, 103, 12, 230], taskIndex: 1 },
  // The reviewers' ruling on a turn-down. The byte after its name says whether the worker is paid.
  { name: "resolve_reject_frozen", discriminator: [64, 51, 69, 144, 38, 227, 148, 59, 1], taskIndex: 0 },
]);

type SignatureRecord = {
  signature?: unknown;
  err?: unknown;
  confirmationStatus?: unknown;
  blockTime?: unknown;
};

type SettlementRpc = {
  getSignaturesForAddress(
    task: Address,
    config: { limit: number; commitment: "finalized"; before?: Signature },
  ): { send(): Promise<readonly SignatureRecord[]> };
  getTransaction(
    signature: string,
    config: {
      commitment: "finalized";
      encoding: "jsonParsed";
      maxSupportedTransactionVersion: 0;
    },
  ): { send(): Promise<unknown> };
};

function addressString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "pubkey" in value) {
    const pubkey = (value as { pubkey?: unknown }).pubkey;
    return typeof pubkey === "string" ? pubkey : null;
  }
  return null;
}
function instructionData(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return new Uint8Array(getBase58Encoder().encode(value));
  } catch {
    return null;
  }
}

/**
 * Pure verification for a finalized transaction returned by Solana JSON-RPC.
 * With `worker`, the settlement must also name that worker's agent.
 */
export function isVerifiedSettlementTransaction(
  value: unknown,
  { task, signature, worker }: { task: Address; signature: string; worker?: Address },
): boolean {
  if (!value || typeof value !== "object") return false;
  const transaction = value as {
    meta?: { err?: unknown } | null;
    transaction?: {
      signatures?: unknown;
      message?: { accountKeys?: unknown; instructions?: unknown };
    };
  };
  if (transaction.meta?.err !== null) return false;
  const signatures = transaction.transaction?.signatures;
  if (!Array.isArray(signatures) || signatures[0] !== signature) return false;
  const message = transaction.transaction?.message;
  if (!message || !Array.isArray(message.instructions)) return false;
  const messageKeys = Array.isArray(message.accountKeys)
    ? message.accountKeys.map(addressString)
    : [];
  return message.instructions.some((raw) => {
    if (!raw || typeof raw !== "object") return false;
    const instruction = raw as {
      programId?: unknown;
      programIdIndex?: unknown;
      accounts?: unknown;
      data?: unknown;
    };
    const programId = addressString(instruction.programId) ??
      (Number.isSafeInteger(instruction.programIdIndex)
        ? messageKeys[instruction.programIdIndex as number]
        : null);
    if (programId !== AGENC_PROGRAM_ID || !Array.isArray(instruction.accounts)) return false;
    const accounts = instruction.accounts.map((account) =>
      typeof account === "number" ? messageKeys[account] : addressString(account),
    );
    const data = instructionData(instruction.data);
    if (!data || data.length < 8) return false;
    return SETTLEMENT_INSTRUCTIONS.some(
      ({ discriminator, taskIndex }) =>
        accounts[taskIndex] === task &&
        (worker === undefined || accounts.includes(worker)) &&
        discriminator.every((byte, index) => data[index] === byte),
    );
  });
}

/** A long history is read in pages of this many rows, and at most this many of them. */
const HISTORY_ROWS = 100;
const HISTORY_PAGES = 10;
/** A block's own time and the time a program writes are the same clock. This much is left for rounding. */
const ENDED_MARGIN_SECS = 60;

/**
 * Scan a bounded finalized history and return only a transaction that actually
 * invoked an AgenC terminal settlement instruction for this exact Task PDA,
 * and for this worker's agent when one is given. Anybody can name a task in a
 * transaction, so in a history longer than `limit` rows from after the task
 * ended (`endedAt`, unix seconds) are passed over unread.
 */
export async function findVerifiedSettlementSignature(
  rpc: SettlementRpc,
  task: Address,
  limit = DEFAULT_SETTLEMENT_SIGNATURE_SCAN_LIMIT,
  worker?: Address,
  endedAt?: () => Promise<number | null>,
): Promise<string | null> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("settlement signature scan limit must be in 1..100");
  }
  let before: Signature | undefined;
  let ended: number | null | undefined;
  let reads = 0;
  for (let page = 0; page < HISTORY_PAGES; page += 1) {
    const rows = page === 0 ? limit : HISTORY_ROWS;
    const candidates = await rpc
      .getSignaturesForAddress(task, { limit: rows, commitment: "finalized", ...(before && { before }) })
      .send();
    if (candidates.length >= rows && ended === undefined) ended = await endedAt?.().catch(() => null) ?? null;
    for (const candidate of candidates) {
      if (typeof candidate.signature !== "string") continue;
      before = candidate.signature as Signature;
      if (candidate.err !== null || candidate.confirmationStatus !== "finalized") continue;
      if (ended != null && candidate.blockTime != null && Number(candidate.blockTime) > ended + ENDED_MARGIN_SECS) continue;
      if (reads === limit) return null;
      reads += 1;
      const transaction = await rpc
        .getTransaction(candidate.signature, {
          commitment: "finalized",
          encoding: "jsonParsed",
          maxSupportedTransactionVersion: 0,
        })
        .send();
      if (
        isVerifiedSettlementTransaction(transaction, {
          task,
          signature: candidate.signature,
          ...(worker !== undefined && { worker }),
        })
      ) {
        return candidate.signature;
      }
    }
    // Without the end of the task nothing says which rows can be passed over.
    if (candidates.length < rows || ended === null) return null;
  }
  return null;
}
