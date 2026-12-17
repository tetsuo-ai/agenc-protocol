import {
  AccountRole,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  unwrapOption,
  type Address,
  type AccountMeta,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS as programAddress,
  findEscrowPda,
  getCreateTaskHumanlessInstructionDataDecoder,
  getCreateTaskInstructionDataDecoder,
  getCreateDependentTaskInstructionDataDecoder,
  getCreateServiceListingInstructionDataDecoder,
  getUpdateServiceListingInstructionDataDecoder,
  getHireFromListingInstructionDataDecoder,
  getHireFromListingHumanlessInstructionDataDecoder,
  getWithdrawTokenCreditInstruction,
  getServiceListingDecoder,
  getServiceListingDiscriminatorBytes,
  type Task,
} from "../generated/index.js";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  CLASSIC_TOKEN_PROGRAM,
  classicMintDecimals,
  decodeRewardMintTerms,
  decodeBoundTokenLedger,
  TokenPaymentShortfall, money,
  tokenLayout,
  tokenTerms,
  writableTokenRole,
} from "../rewardCurrency.js";
import { slots } from "./reward-slots.js";
import { decodeTaskAccount } from "./task-read.js";
import type { ProgramAccountSnapshot, ReadAccountSnapshot } from "./turn-downs.js";

const tokenProgram = address(CLASSIC_TOKEN_PROGRAM);
const associatedTokenProgram = address(ASSOCIATED_TOKEN_PROGRAM);
const encode = (key: Address) => getAddressEncoder().encode(key);
const pda = (seed: string, key: Address) =>
  getProgramDerivedAddress({
    programAddress,
    seeds: [new TextEncoder().encode(seed), encode(key)],
  });

export const findRewardMintPda = (mint: Address) => pda("reward_mint", mint);
export const findTokenLedgerPda = (task: Address) => pda("token_ledger", task);
export async function rewardAta(owner: Address, mint: Address) {
  return (
    await getProgramDerivedAddress({
      programAddress: associatedTokenProgram,
      seeds: [encode(owner), encode(tokenProgram), encode(mint)],
    })
  )[0];
}

/** Validate even a zero-balance source. Never treat a System account as a funded ATA. */
export function rewardAccountBalance(
  account: ProgramAccountSnapshot, wallet: Address, mint: Address,
) {
  const data = account.data;
  if (account.owner !== tokenProgram || account.executable || data.length !== 165 ||
      data[108] !== 1 || !encode(mint).every((v, i) => data[i] === v) ||
      !encode(wallet).every((v, i) => data[32 + i] === v))
    throw new Error("Invalid or frozen token account for " + mint);
  return new DataView(Uint8Array.from(data).buffer).getBigUint64(64, true);
}

export async function requireTokenPayment(
  read: ReadAccountSnapshot, wallet: Address, mint: Address,
  amount: bigint, purpose: "reward" | "deposit" | "bond", decimals: number,
) {
  const source = await read(await rewardAta(wallet, mint));
  // A prefunded address still needs allocation before it can hold tokens.
  const missing = source === null ||
    (source.owner === "11111111111111111111111111111111" && !source.executable && source.data.length === 0);
  const balance = missing ? 0n : rewardAccountBalance(source, wallet, mint);
  if (missing || balance < amount) {
    const error = new TokenPaymentShortfall(
      `The ${purpose} needs ${money(amount, mint, decimals).display} in the paying balance. Fees and rent use SOL.`,
    );
    error.shortfall = money(amount - balance, mint, decimals);
    throw error;
  }
}

async function owned(
  read: ReadAccountSnapshot,
  key: Address,
  owner: Address,
  label: string,
) {
  const account = await read(key);
  if (!account || account.executable || account.owner !== owner) throw new Error(label);
  return new Uint8Array(account.data);
}
const mintData = (read: ReadAccountSnapshot, mint: Address) =>
  owned(read, mint, tokenProgram, "Expected a classic SPL reward mint");

export async function readRewardDecimals(
  read: ReadAccountSnapshot,
  mint: Address,
) {
  return classicMintDecimals(await mintData(read, mint));
}
export async function readRewardMint(read: ReadAccountSnapshot, mint: Address) {
  const [entry, bump] = await findRewardMintPda(mint);
  const bytes = await owned(
    read,
    entry,
    programAddress,
    "Reward mint is not on the allowlist",
  );
  const terms = decodeRewardMintTerms(
    bytes,
    encode(mint),
    bump,
    await mintData(read, mint),
  );
  money(0n, mint, terms.decimals);
  return terms;
}

/** Never consult today's enablement or minima when settling a funded task. */
export async function readTaskTokenTerms(
  read: ReadAccountSnapshot,
  task: Address,
  account: Task,
) {
  const mint = unwrapOption(account.rewardMint);
  if (!mint) throw new Error("Task has no token reward");
  const [ledger] = await findTokenLedgerPda(task);
  const snapshot = await read(ledger);
  if (!snapshot || snapshot.executable || snapshot.owner !== programAddress)
    throw new Error("Missing or invalid token ledger");
  const terms = decodeBoundTokenLedger(
    snapshot.data, encode(task), encode(mint), encode(account.creator),
  );
  const decimals = await readRewardDecimals(read, mint);
  return {
    mint,
    decimals,
    ledger,
    ledgerLamports: snapshot.lamports,
    ledgerSize: terms.ledgerSize,
    claimLedgerSize: terms.claimLedgerSize,
    deposit: terms.deposit,
    bond: terms.bond,
    sealed: terms.sealed,
    deposits: terms.deposits,
    depositRent: terms.depositRent,
    credits: terms.credits,
    reward: money(account.rewardAmount, mint, decimals),
  };
}

/** Explicit mint pin and an owner-aware account reader. Omit for SOL. */
export type RewardTokenInput = {
  rewardToken?: { mint: Address; readAccount: ReadAccountSnapshot } | undefined;
};

type Kind = keyof typeof slots;
type Wire = {
  readonly accounts: readonly AccountMeta[];
  readonly data: ReadonlyUint8Array;
};

function requiredAddress(value: Address | undefined, role: string): Address {
  if (!value || value === programAddress)
    throw new Error("Missing reward account for " + role);
  return value;
}

/** Read the encoded argument after the builder has detached mutable inputs. */
function creation(kind: Kind, data: ReadonlyUint8Array) {
  if (kind === "create_service_listing") {
    const listing =
      getCreateServiceListingInstructionDataDecoder().decode(data);
    return { mint: unwrapOption(listing.priceMint), amount: listing.price };
  }
  if (kind === "create_task" || kind === "create_dependent_task") {
    const task =
      kind === "create_task"
        ? getCreateTaskInstructionDataDecoder().decode(data)
        : getCreateDependentTaskInstructionDataDecoder().decode(data);
    const mint = unwrapOption(task.rewardMint);
    if (mint && unwrapOption(task.constraintHash))
      throw new Error("Private tasks cannot use token rewards");
    if (mint && task.taskType > 1)
      throw new Error("Bid and contest tasks require SOL");
    return { mint, amount: task.rewardAmount };
  }
  return null;
}

export async function withRewardAccounts<T extends Wire>(
  kind: Kind,
  input: RewardTokenInput,
  pending: Promise<T>,
): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(input, "rewardToken");
  const pin = descriptor?.value as RewardTokenInput["rewardToken"];
  const mint = pin?.mint,
    read = pin?.readAccount;
  const ix = await pending;
  if (descriptor && !("value" in descriptor))
    throw new Error("Use a stable rewardToken input");
  const fresh =
    kind === "create_task_humanless" && mint
      ? {
          mint,
          amount: getCreateTaskHumanlessInstructionDataDecoder().decode(ix.data)
            .rewardAmount,
        }
      : creation(kind, ix.data);
  if (!mint || !read) {
    if (fresh?.mint || pin)
      throw new Error(
        "A rewardToken mint and account reader are required to verify the allowlist",
      );
    return ix;
  }
  const names = slots[kind].split(" ");
  const accounts: AccountMeta[] = [...ix.accounts];
  // Optional IDL accounts still occupy their positions with a program placeholder.
  for (const [index, name] of names.entries()) {
    if (!accounts[index]?.address) throw new Error("Missing reward account for " + name);
  }
  const get = (name: string) => accounts[names.indexOf(name)]?.address;
  const required = (name: string) => requiredAddress(get(name), name);
  const authority = names.includes("authority") ? required("authority") : undefined;
  const task = names.includes("task") ? required("task") : undefined;
  const escrow = task ? (await findEscrowPda({ task }))[0] : undefined;
  // Close and slash fill their optional escrow slot in the named layout below.
  if (names.includes("escrow") && kind !== "close_task" && kind !== "apply_dispute_slash" &&
      required("escrow") !== escrow)
    throw new Error("Unexpected token account for escrow");
  const hiring =
    kind === "hire_from_listing" || kind === "hire_from_listing_humanless";
  let buyer = get("creator");
  let operator: Address | undefined, referrer: Address | undefined;
  let amount = fresh?.amount;
  if (fresh) {
    if (fresh.mint !== mint)
      throw new Error("Reward mint differs from the creation argument");
  } else if (hiring || kind === "update_service_listing") {
    const bytes = await owned(
      read,
      required("listing"),
      programAddress,
      "Missing service listing",
    );
    if (!getServiceListingDiscriminatorBytes().every((v, i) => bytes[i] === v))
      throw new Error("Invalid service listing");
    const listing = getServiceListingDecoder().decode(bytes);
    if (unwrapOption(listing.priceMint) !== mint)
      throw new Error("Listing mint differs from the expected mint");
    if (kind === "update_service_listing") {
      const updated = unwrapOption(
        getUpdateServiceListingInstructionDataDecoder().decode(ix.data).price,
      );
      if (updated === null) return ix;
      amount = updated;
    } else {
      amount = (
        kind === "hire_from_listing"
          ? getHireFromListingInstructionDataDecoder()
          : getHireFromListingHumanlessInstructionDataDecoder()
      ).decode(ix.data).expectedPrice;
      if (amount !== listing.price) throw new Error("Listing price changed");
    }
  } else {
    const taskAddress = requiredAddress(task, "task");
    const current = decodeTaskAccount(await read(taskAddress));
    if (
      current.kind !== "task" ||
      unwrapOption(current.task.rewardMint) !== mint
    ) {
      throw new Error("Task mint differs from the expected mint");
    }
    const live = current.task;
    if (
      live.taskType > 1 ||
      ("bidSettlement" in input && input.bidSettlement != null)
    ) {
      throw new Error("Bid and contest tasks require SOL");
    }
    buyer = requiredAddress(live.creator, "creator");
    if (kind === "claim_task_with_job_spec" || kind === "dispute_rejection" || kind === "initiate_dispute") {
      const terms = await readTaskTokenTerms(read, taskAddress, live);
      if (terms.sealed) throw new Error("Token ledger is sealed");
      const purpose = kind === "claim_task_with_job_spec" ? "deposit" : "bond";
      await requireTokenPayment(
        read, requiredAddress(authority, "authority"), mint, terms[purpose], purpose, terms.decimals,
      );
    }
    if (live.operatorFeeBps > 0) operator = live.operator;
    if (live.referrerFeeBps > 0) referrer = live.referrer;
  }
  if (amount !== undefined) {
    const entry = await readRewardMint(read, mint);
    tokenTerms(amount, entry);
    if (kind !== "create_service_listing" && kind !== "update_service_listing")
      await requireTokenPayment(
        read, requiredAddress(buyer, "creator"), mint, amount, "reward", entry.decimals,
      );
  }
  // A missing worker slot must never redirect payment to the caller.
  const workerRole = ["workerAuthority", "workerWallet", "rentRecipient"].find(
    (role) => names.includes(role),
  );
  const worker =
    kind === "cancel_dispute"
      ? authority === buyer
        ? get("respondent")
        : authority
      : workerRole
        ? get(workerRole)
        : authority;
  // Only the optional parent is readonly. Each worker supplies three writable metas.
  const tail = accounts.slice(names.length);
  const firstWorker = tail[0]?.role === AccountRole.READONLY ? 1 : 0;
  const workers = kind === "cancel_task" ? (tail.length - firstWorker) / 3 : 0;
  if (!Number.isInteger(workers)) throw new Error("Incomplete cancellation worker triple");
  const owners: Record<string, Address | undefined> = {
    tokenEscrowAta: escrow,
    creatorTokenAccount: buyer,
    workerTokenAccount: worker,
    workerTokenAccountAta: worker,
    filerTokenAccount: authority,
    providerTokenAccount: authority,
    treasuryTokenAccount: get("treasury"),
    operatorTokenAccount: operator,
    referrerTokenAccount: referrer,
  };
  for (let n = 0; n < workers; ++n) {
    const index = firstWorker + n * 3;
    owners["workerTokenAccount" + n] = requiredAddress(
      tail[index + 2]?.address, "cancellation worker " + n,
    );
  }
  if (tail.some((meta) => !meta?.address)) throw new Error("Missing remaining reward account");
  const key = async (role: string): Promise<Address> => {
    switch (role) {
      case "escrow":
        return requiredAddress(escrow, "escrow");
      case "creator":
        return requiredAddress(buyer, "creator");
      case "rewardMintEntry":
        return (await findRewardMintPda(mint))[0];
      case "tokenLedger":
        return (await findTokenLedgerPda(requiredAddress(task, "task")))[0];
      case "rewardMint":
        return mint;
      case "tokenProgram":
        return tokenProgram;
      case "associatedTokenProgram":
        return associatedTokenProgram;
      default: {
        const owner = owners[role];
        if (!owner || owner === programAddress)
          throw new Error("Missing token payee for " + role);
        return rewardAta(owner, mint);
      }
    }
  };
  const layout = tokenLayout(kind, !!operator, !!referrer, workers);
  for (const role of layout.named) {
    const index = names.indexOf(role);
    const expected = await key(role);
    if (
      index < 0 ||
      !accounts[index] ||
      (accounts[index].address !== programAddress &&
        accounts[index].address !== expected)
    ) {
      throw new Error("Unexpected token account for " + role);
    }
    accounts[index] = {
      address: expected,
      role:
        writableTokenRole(role) || role === "escrow" || role === "creator"
          ? AccountRole.WRITABLE
          : AccountRole.READONLY,
    };
  }
  if (
    kind === "resolve_dispute" &&
    get("treasuryTokenAccount") !== programAddress
  ) {
    throw new Error("Leave the dispute treasury token slot empty");
  }
  for (const [payee, wallet] of [
    ["operator", operator],
    ["referrer", referrer],
  ] as const) {
    if (!wallet || !layout.prefix.includes(payee + "TokenAccount")) continue;
    const index = names.indexOf(
      kind === "resolve_dispute"
        ? payee === "operator"
          ? "disputeOperator"
          : "disputeReferrer"
        : payee,
    );
    if (index >= 0)
      accounts[index] = { address: wallet, role: AccountRole.WRITABLE };
  }
  const prefix = await Promise.all(
    layout.prefix.map(async (role) => ({
      address: await key(role),
      role: writableTokenRole(role)
        ? AccountRole.WRITABLE
        : AccountRole.READONLY,
    })),
  );
  accounts.splice(names.length, 0, ...prefix);
  return { ...ix, accounts };
}

/** Permissionless redemption pays the recorded wallet, including after task compaction. */
export async function withdrawTokenCredit(
  task: Address,
  mint: Address,
  creator: Address,
  recipient: Address,
) {
  const [ledger] = await findTokenLedgerPda(task);
  const [escrow] = await findEscrowPda({ task });
  const ix = getWithdrawTokenCreditInstruction({
    ledger,
    escrow,
    tokenEscrowAta: await rewardAta(escrow, mint),
    rewardMint: mint,
    recipient,
    recipientTokenAccount: await rewardAta(recipient, mint),
    creator,
  });
  // The IDL permits a readonly wallet for a token-only credit. A paid
  // reservation also returns SOL, even when another wallet cranks the exit.
  const accounts = ix.accounts.map((meta, index) =>
    index === 4 ? { ...meta, role: AccountRole.WRITABLE } : meta,
  );
  return { ...ix, accounts };
}
