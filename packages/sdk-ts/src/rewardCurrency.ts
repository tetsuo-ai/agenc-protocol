import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  getRewardMintDecoder,
  getRewardMintDiscriminatorBytes,
  getRewardMintSize,
  getTokenLedgerDecoder,
  getTokenLedgerDiscriminatorBytes,
} from "./generated/index.js";

/** Revision 9 reward units. Symbols are display aliases, never an allowlist. */
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const CLASSIC_TOKEN_PROGRAM =
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM =
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export class TokenPaymentShortfall extends Error {
  override name = "TokenPaymentShortfall";
  /** Amount missing from the source account at the time of the check. */
  shortfall?: Money;
}

const payments = new Map([
  ["CreateTask", "reward"], ["CreateDependentTask", "reward"], ["CreateTaskHumanless", "reward"],
  ["HireFromListing", "reward"], ["HireFromListingHumanless", "reward"],
  ["ClaimTaskWithJobSpec", "deposit"], ["DisputeRejection", "bond"], ["InitiateDispute", "bond"],
] as const);

/** Attribute code 1 only to the failing CPI, never to an earlier transfer or another program. */
export function failedTokenPayment(error: { code: number | null; logs: readonly string[] }) {
  if (error.code !== 1) return null;
  const { logs } = error;
  const parent = `Program ${AGENC_COORDINATION_PROGRAM_ADDRESS}`;
  const token = `Program ${CLASSIC_TOKEN_PROGRAM}`;
  const start = logs.lastIndexOf(parent + " invoke [1]");
  const transfer = logs.lastIndexOf(token + " invoke [2]");
  if (start < 0 || transfer <= start || logs[transfer + 1] !== "Program log: Instruction: Transfer" ||
      logs[transfer + 2] !== "Program log: Error: insufficient funds") return null;
  let end = transfer + 3;
  if (logs[end]?.startsWith(token + " consumed ")) end++;
  if (logs[end++] !== token + " failed: custom program error: 0x1") return null;
  if (logs[end]?.startsWith(parent + " consumed ")) end++;
  if (logs[end] !== parent + " failed: custom program error: 0x1") return null;
  for (const [name, purpose] of payments)
    if (logs[start + 1] === "Program log: Instruction: " + name) return purpose;
  return null;
}

export type Money = {
  mint: string;
  decimals: number;
  amount: string;
  display: string;
};

export function baseUnits(input: string | bigint | number): bigint {
  if (
    (typeof input !== "string" && typeof input !== "bigint" && typeof input !== "number") ||
    (typeof input === "number" && !Number.isSafeInteger(input)) ||
    !/^\d{1,20}$/.test(String(input)) ||
    BigInt(input) > 0xffff_ffff_ffff_ffffn
  ) {
    throw new RangeError("Use a u64 integer in base units");
  }
  return BigInt(input);
}

export function money(
  input: string | bigint | number,
  mint = "SOL",
  decimals?: number,
): Money {
  const scale = mint === "SOL" ? 9 : mint === USDC_MINT ? 6 : decimals;
  if (
    scale === undefined ||
    !Number.isInteger(scale) ||
    scale < 0 ||
    scale > 255 ||
    (decimals !== undefined && decimals !== scale)
  ) {
    throw new Error("Missing or invalid decimals for " + mint);
  }
  const amount = baseUnits(input).toString();
  const digits = amount.padStart(scale + 1, "0");
  const split = digits.length - scale;
  let end = digits.length;
  while (end > split && digits[end - 1] === "0") end--;
  const fraction = digits.slice(split, end);
  const whole = digits.slice(0, split);
  const display =
    whole +
    (fraction ? "." + fraction : "") +
    " " +
    (mint === USDC_MINT ? "USDC" : mint);
  return { mint, decimals: scale, amount, display };
}

type Bytes = ArrayLike<number>;
function matches(data: Bytes, offset: number, expected: Bytes): boolean {
  for (let i = 0; i < expected.length; i++)
    if (data[offset + i] !== expected[i]) return false;
  return true;
}
export function classicMintDecimals(mint: Bytes): number {
  // Classic Mint layout. Freeze authority is permitted for a governed mint.
  if (mint.length !== 82 || mint[45] !== 1)
    throw new Error("Expected an initialized classic SPL mint");
  return mint[44]!;
}
export interface RewardMintTerms {
  decimals: number;
  minReward: bigint;
  minDeposit: bigint;
  minBond: bigint;
}
export function decodeRewardMintTerms(
  data: Bytes,
  key: Bytes,
  bump: number,
  mint: Bytes,
): RewardMintTerms {
  const decimals = classicMintDecimals(mint);
  if (
    data.length !== getRewardMintSize() ||
    key.length !== 32 ||
    !matches(data, 0, getRewardMintDiscriminatorBytes()) ||
    !matches(data, 8, key) ||
    data[40] !== decimals ||
    data[41] !== 1 ||
    data[66] !== bump
  ) {
    throw new Error("Reward mint is disabled or not on the allowlist");
  }
  const { minReward, minDeposit, minBond } = getRewardMintDecoder().decode(
    Uint8Array.from(data),
  );
  if (!minReward || !minDeposit || !minBond)
    throw new Error("Invalid reward mint minimums");
  return { decimals, minReward, minDeposit, minBond };
}

/** For new obligations only. Existing tasks use the immutable ledger terms. */
export function tokenTerms(reward: bigint, entry: RewardMintTerms, parts = 1) {
  if (baseUnits(reward) < entry.minReward)
    throw new Error(
      "Reward below mint minimum of " + entry.minReward + " base units",
    );
  if (!Number.isInteger(parts) || parts < 1)
    throw new Error("Invalid worker count");
  const tenth = reward / BigInt(parts) / 10n;
  return {
    deposit: tenth > entry.minDeposit ? tenth : entry.minDeposit,
    bond: tenth > entry.minBond ? tenth : entry.minBond,
  };
}

/** Allocation includes the discriminator, header and twelve reserved credits. */
export const TOKEN_LEDGER_BASE_SIZE = 861;
const CREDIT_SIZE = 48;
const CREDITS_OFFSET = 285;

/** Reserve one slot beyond the live allocation only while a credit is unpaid. */
export function tokenLedgerClaimSize(data: Bytes): number {
  if (
    data.length < TOKEN_LEDGER_BASE_SIZE ||
    (data.length - TOKEN_LEDGER_BASE_SIZE) % CREDIT_SIZE !== 0 ||
    !matches(data, 0, getTokenLedgerDiscriminatorBytes()) ||
    data[280]! > 1
  ) throw new Error("Invalid token ledger header");
  // Bound the vector before handing its count to the generated decoder.
  const count = new DataView(Uint8Array.from(data).buffer).getUint32(281, true);
  if (CREDITS_OFFSET + count * CREDIT_SIZE > data.length)
    throw new Error("Invalid token ledger credits");
  return data.length + (count ? CREDIT_SIZE : 0);
}

export function decodeBoundTokenLedger(
  data: Bytes,
  task: Bytes,
  mint: Bytes,
  creator?: Bytes,
) {
  const claimLedgerSize = tokenLedgerClaimSize(data);
  if (
    ![task, mint, ...(creator ? [creator] : [])].every(
      (key, index) => key.length === 32 && matches(data, 8 + index * 32, key),
    )
  ) throw new Error("Invalid token ledger for this task, mint or creator");
  const ledger = getTokenLedgerDecoder().decode(Uint8Array.from(data));
  if (!ledger.deposit || !ledger.bond) throw new Error("Invalid token ledger terms");
  return { ...ledger, ledgerSize: data.length, claimLedgerSize };
}

export function decodeTokenLedgerTerms(
  data: Bytes,
  task: Bytes,
  mint: Bytes,
  creator: Bytes,
) {
  const { deposit, bond } = decodeBoundTokenLedger(data, task, mint, creator);
  return { deposit, bond };
}

export function rentShortfall(minimum: bigint, funded: bigint): bigint {
  if (typeof minimum !== "bigint" || minimum <= 0n ||
      typeof funded !== "bigint" || funded < 0n)
    throw new Error("Invalid rent or account balance");
  return minimum > funded ? minimum - funded : 0n;
}

/** Do not charge a worker for base rent, even after a rent schedule change. */
export async function tokenLedgerGrowth(
  terms: { ledgerSize: number; claimLedgerSize: number; ledgerLamports: bigint | undefined },
  minimum: (size: number) => Promise<bigint>,
) {
  if (terms.claimLedgerSize === terms.ledgerSize) return 0n;
  if (terms.ledgerLamports === undefined)
    throw new Error("Missing token ledger balance");
  return rentShortfall(await minimum(terms.claimLedgerSize), terms.ledgerLamports);
}

// Prefix precedes every existing remaining account, including owner signers,
// quota, dependency and worker bundles. Never deduplicate overlapping roles.
export function tokenLayout(
  kind: string,
  operator = false,
  referrer = false,
  workers = 0,
) {
  const ledger = "tokenLedger",
    escrow = "escrow",
    entry = "rewardMintEntry";
  const mint = "rewardMint",
    token = "tokenProgram",
    associated = "associatedTokenProgram";
  const vault = "tokenEscrowAta",
    buyer = "creatorTokenAccount",
    worker = "workerTokenAccount",
    treasury = "treasuryTokenAccount";
  const funding = [ledger, escrow, vault, mint, token];
  const fees = [
    ...(operator ? ["operatorTokenAccount"] : []),
    ...(referrer ? ["referrerTokenAccount"] : []),
  ];
  const slots = (prefix: string[], named: string[] = []) => ({ prefix, named });
  switch (kind) {
    case "create_task":
    case "create_dependent_task":
      return slots([entry, ledger], [mint, buyer, vault, token, associated]);
    case "create_service_listing":
      return slots([entry, mint, "providerTokenAccount", token, associated]);
    case "update_service_listing":
      return slots([entry]);
    case "create_task_humanless":
    case "hire_from_listing":
    case "hire_from_listing_humanless":
      return slots([entry, ledger, mint, buyer, vault, token, associated]);
    case "claim_task_with_job_spec":
      return slots([...funding, worker, associated]);
    case "submit_task_result":
    case "settle_dispute_claim":
      return slots([...funding, worker]);
    case "release_claim":
    case "expire_claim":
    case "reclaim_terminal_claim":
    case "cancel_dispute":
      return slots([...funding, buyer, worker]);
    case "complete_task":
    case "accept_task_result":
    case "auto_accept_task_result":
    case "validate_task_result":
      return slots([ledger, ...fees], [vault, worker, treasury, mint, token]);
    case "cancel_task":
      return slots(
        [ledger, ...Array.from({ length: workers }, (_, i) => worker + i)],
        [vault, buyer, mint, token],
      );
    case "initiate_dispute":
    case "dispute_rejection":
      return slots([...funding, "filerTokenAccount"]);
    case "resolve_reject_frozen":
    case "accept_turn_down":
    case "expire_reject_frozen":
      return slots([...funding, buyer, worker, treasury, ...fees]);
    case "resolve_dispute":
    case "expire_dispute":
      return slots(
        [ledger, ...(kind === "resolve_dispute" ? fees : [])],
        [vault, buyer, "workerTokenAccountAta", mint, token],
      );
    case "apply_dispute_slash":
      return slots(
        [ledger, worker],
        [escrow, vault, treasury, mint, token, "creator"],
      );
    case "close_task":
      return slots([], [escrow]);
    case "configure_task_validation":
    case "set_task_job_spec":
    case "request_changes":
    case "reject_and_freeze":
    case "reject_task_result":
    case "apply_initiator_slash":
    case "rate_hire":
    case "set_service_listing_state":
      return slots([]);
    default:
      throw new Error("Token rewards are unsupported for " + kind);
  }
}
export function writableTokenRole(name: string): boolean {
  return (
    name === "tokenLedger" ||
    name === "tokenEscrowAta" ||
    name.includes("TokenAccount")
  );
}
