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
  getServiceListingDecoder,
  getServiceListingDiscriminatorBytes,
  type Task,
} from "../generated/index.js";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  CLASSIC_TOKEN_PROGRAM,
  classicMintDecimals,
  decodeRewardMint,
  decodeTokenLedger,
  tokenLedgerClaimSize,
  money,
  tokenLayout,
  tokenTerms,
  writableTokenRole,
} from "../rewardCurrency.js";
import { decodeTaskAccount } from "./task-read.js";
import type { ReadAccountSnapshot } from "./turn-downs.js";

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

async function owned(
  read: ReadAccountSnapshot,
  key: Address,
  owner: Address,
  label: string,
) {
  const account = await read(key);
  if (!account || account.owner !== owner) throw new Error(label);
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
  const terms = decodeRewardMint(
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
  const data = await owned(
    read,
    ledger,
    programAddress,
    "Missing token ledger",
  );
  const terms = decodeTokenLedger(
    data,
    encode(task),
    encode(mint),
    encode(account.creator),
  );
  const decimals = await readRewardDecimals(read, mint);
  return {
    mint,
    decimals,
    ...terms,
    claimLedgerSize: tokenLedgerClaimSize(data),
    reward: money(account.rewardAmount, mint, decimals),
  };
}

/** Explicit mint pin and an owner-aware account reader. Omit for SOL. */
export type RewardTokenInput = {
  rewardToken?: { mint: Address; readAccount: ReadAccountSnapshot } | undefined;
};

// Named revision 9 slots. The token prefix starts immediately after these.
const slots = {
  create_task_humanless:
    "task escrow taskValidationConfig protocolConfig authorityRateLimit creator systemProgram",
  create_task:
    "task escrow protocolConfig creatorAgent authorityRateLimit authority creator systemProgram rewardMint creatorTokenAccount tokenEscrowAta tokenProgram associatedTokenProgram",
  create_dependent_task:
    "task escrow parentTask protocolConfig creatorAgent authorityRateLimit authority creator systemProgram rewardMint creatorTokenAccount tokenEscrowAta tokenProgram associatedTokenProgram",
  create_service_listing:
    "listing providerAgent protocolConfig authority systemProgram",
  update_service_listing: "listing providerAgent protocolConfig authority",
  hire_from_listing:
    "task escrow hireRecord taskValidationConfig listing providerAgent protocolConfig moderationConfig listingModeration moderationAttestor moderationBlock creatorAgent authorityRateLimit authority creator systemProgram",
  hire_from_listing_humanless:
    "task escrow hireRecord taskValidationConfig listing providerAgent protocolConfig moderationConfig listingModeration moderationAttestor moderationBlock authorityRateLimit creator systemProgram",
  claim_task_with_job_spec:
    "task taskJobSpec hireRecord legacyListing moderationBlock claim protocolConfig worker authority systemProgram workerStats",
  submit_task_result:
    "task claim taskValidationConfig taskSubmission protocolConfig worker authority systemProgram",
  settle_dispute_claim:
    "protocolConfig dispute task claim worker taskSubmission taskValidationConfig authority workerAuthority",
  release_claim:
    "task claim worker taskSubmission taskValidationConfig workerCompletionBond creator workerStats protocolConfig authority systemProgram",
  expire_claim:
    "authority task escrow claim worker protocolConfig taskValidationConfig taskSubmission rentRecipient workerCompletionBond bondCreator agentStats treasury systemProgram creatorStats",
  reclaim_terminal_claim:
    "authority task claim taskSubmission taskValidationConfig worker protocolConfig treasury rentRecipient creator",
  cancel_dispute:
    "protocolConfig dispute task authority disputeBond respondent workerStats creatorStats systemProgram",
  complete_task:
    "task claim escrow creator worker protocolConfig treasury authority systemProgram tokenEscrowAta workerTokenAccount treasuryTokenAccount rewardMint tokenProgram hireRecord operator referrer creatorCompletionBond workerCompletionBond",
  accept_task_result:
    "task claim escrow taskValidationConfig taskSubmission worker protocolConfig treasury creator workerAuthority hireRecord operator referrer creatorCompletionBond workerCompletionBond tokenEscrowAta workerTokenAccount treasuryTokenAccount rewardMint tokenProgram systemProgram",
  auto_accept_task_result:
    "task claim escrow taskValidationConfig taskSubmission worker protocolConfig treasury creator workerAuthority hireRecord operator referrer creatorCompletionBond workerCompletionBond authority tokenEscrowAta workerTokenAccount treasuryTokenAccount rewardMint tokenProgram systemProgram",
  validate_task_result:
    "task claim escrow taskValidationConfig taskAttestorConfig taskSubmission taskValidationVote worker protocolConfig validatorAgent treasury creator workerAuthority reviewer tokenEscrowAta workerTokenAccount treasuryTokenAccount rewardMint tokenProgram systemProgram creatorCompletionBond workerCompletionBond",
  cancel_task:
    "task escrow authority protocolConfig systemProgram tokenEscrowAta creatorTokenAccount rewardMint tokenProgram creatorCompletionBond workerCompletionBond workerBondAuthority creatorAgent agentStats treasury creatorStats",
  initiate_dispute:
    "dispute task agent authorityRateLimit protocolConfig initiatorClaim workerAgent workerClaim taskSubmission authority systemProgram disputeBond",
  dispute_rejection:
    "task claim taskSubmission worker disputeBond creatorStats protocolConfig authority systemProgram",
  resolve_reject_frozen:
    "task claim escrow taskSubmission worker protocolConfig treasury creator workerAuthority hireRecord operator referrer authority creatorCompletionBond workerCompletionBond systemProgram disputeBond workerStats creatorStats",
  expire_reject_frozen:
    "task claim escrow taskSubmission worker protocolConfig treasury creator workerAuthority hireRecord operator referrer authority creatorCompletionBond workerCompletionBond systemProgram disputeBond workerStats creatorStats",
  resolve_dispute:
    "dispute task escrow protocolConfig authority resolverAssignment creator workerClaim worker agentStats workerWallet hireRecord disputeOperator disputeReferrer systemProgram tokenEscrowAta creatorTokenAccount workerTokenAccountAta treasuryTokenAccount rewardMint tokenProgram creatorCompletionBond workerCompletionBond bondTreasury taskSubmission taskValidationConfig disputeBond creatorStats",
  expire_dispute:
    "dispute task escrow protocolConfig creator authority workerClaim worker workerWallet hireRecord disputeOperator disputeReferrer tokenEscrowAta creatorTokenAccount workerTokenAccountAta rewardMint tokenProgram creatorCompletionBond workerCompletionBond taskSubmission taskValidationConfig disputeBond workerStats creatorStats systemProgram",
  apply_dispute_slash:
    "dispute task workerClaim workerAgent workerAuthority protocolConfig treasury authority escrow tokenEscrowAta treasuryTokenAccount rewardMint tokenProgram creator",
  close_task:
    "task taskJobSpec escrow hireRecord listing creatorCompletionBond workerCompletionBond authority protocolConfig",
} as const;

type Kind = keyof typeof slots;
type Wire = {
  readonly accounts: readonly AccountMeta[];
  readonly data: ReadonlyUint8Array;
};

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
  const get = (name: string) => accounts[names.indexOf(name)]?.address;
  const task = get("task");
  const creator = get("creator");
  const authority = get("authority");
  const hiring =
    kind === "hire_from_listing" || kind === "hire_from_listing_humanless";
  let buyer = creator;
  let operator: Address | undefined, referrer: Address | undefined;
  let amount = fresh?.amount;
  if (fresh) {
    if (fresh.mint !== mint)
      throw new Error("Reward mint differs from the creation argument");
  } else if (hiring || kind === "update_service_listing") {
    const bytes = await owned(
      read,
      get("listing"),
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
    const current = decodeTaskAccount(await read(task));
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
    buyer = live.creator;
    if (live.operatorFeeBps > 0) operator = live.operator;
    if (live.referrerFeeBps > 0) referrer = live.referrer;
  }
  if (amount !== undefined)
    tokenTerms(amount, await readRewardMint(read, mint));
  const escrow = task ? (await findEscrowPda({ task }))[0] : undefined;
  const worker =
    kind === "cancel_dispute"
      ? authority === buyer
        ? get("respondent")
        : authority
      : (get("workerAuthority") ??
        get("workerWallet") ??
        get("rentRecipient") ??
        authority);
  // Cancel bundles end in (claim, agent, authority), after an optional parent.
  const tail = accounts.slice(names.length);
  const workers = kind === "cancel_task" ? Math.floor(tail.length / 3) : 0;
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
  for (let n = 0; n < workers; ++n)
    owners["workerTokenAccount" + n] =
      tail[tail.length - 1 - (workers - n - 1) * 3].address;
  const key = async (role: string): Promise<Address> => {
    switch (role) {
      case "escrow":
        return escrow!;
      case "creator":
        return buyer;
      case "rewardMintEntry":
        return (await findRewardMintPda(mint))[0];
      case "tokenLedger":
        return (await findTokenLedgerPda(task))[0];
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
  const keys = [
    ledger,
    escrow,
    await rewardAta(escrow, mint),
    mint,
    recipient,
    await rewardAta(recipient, mint),
    creator,
    tokenProgram,
  ];
  return {
    programAddress,
    accounts: keys.map((address, i) => ({
      address,
      role: [0, 2, 5, 6].includes(i)
        ? AccountRole.WRITABLE
        : AccountRole.READONLY,
    })),
    data: new Uint8Array([222, 65, 61, 111, 146, 153, 1, 165]),
  };
}
