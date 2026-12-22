/**
 * Mutation-PREPARE tools.
 *
 * Each of these BUILDS an unsigned instruction via the SDK facade and returns
 * the unsigned artifact ({@link UnsignedInstructionView}). They NEVER hold a
 * key, NEVER sign, and NEVER broadcast — the signer accounts are filled with a
 * kit `createNoopSigner` (carries the address only). The consumer (the MCP
 * server, an agent runtime) is responsible for swapping in a real signer behind
 * its own policy gate, signing, and sending.
 *
 * Clean-room: built FRESH on the public `@tetsuo-ai/marketplace-sdk` facade
 * (`facade.hireFromListing*`, `facade.setTaskJobSpec`, `facade.claimTaskWithJobSpec`,
 * `facade.submitTaskResult`, and review/cleanup helpers). No EULA kit source is used.
 *
 * @module tools/prepare
 */
import {
  address,
  createNoopSigner,
  none,
  some,
  type Address,
} from "@solana/kit";
import {
  money, facade, getDisputeBondSize,
  findCreatorCompletionBondPda,
  values,
} from "@tetsuo-ai/marketplace-sdk";
import {
  MarketplaceToolError,
  defineTool,
  type MarketplaceTool, type MarketplaceToolContext,
} from "../types.js";
import {
  projectInstruction,
  type BuiltInstructionLike,
  type UnsignedInstructionView,
} from "../project.js";
import {
  MAX_DEADLINE_SECONDS,
  MAX_REVIEW_WINDOW_SECONDS,
  MIN_LISTING_PRICE,
  contentUri,
  hex32 as hex32Schema,
  hex64 as hex64Schema,
  httpUrl,
  int64,
  solanaAddress,
  uint64,
} from "./schema.js";

/** Parse a 64-hex-char string into a 32-byte `Uint8Array`. */
function hex32(value: string, field: string, tool: string): Uint8Array {
  const clean = value.startsWith("0x") ? value.slice(2) : value;
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new MarketplaceToolError(
      "BAD_HEX32",
      `${tool}: ${field} must be exactly 64 hex chars (32 bytes), got ${clean.length}`,
      tool,
    );
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Validate a user-supplied base58 account before handing it to an SDK facade. */
function accountAddress(value: string, field: string, tool: string): Address {
  try {
    return address(value);
  } catch {
    throw new MarketplaceToolError(
      "BAD_ADDRESS",
      `${tool}: ${field} must be a valid base58 Solana address`,
      tool,
    );
  }
}

// A caller pins the denomination. Fetch the entry and task locally. Never
// accept program addresses or payout accounts from a job specification.
function tokenReader(ctx: MarketplaceToolContext, key: string | undefined, tool: string) {
  if (!key) return undefined;
  const rpc = ctx.rpc ?? (ctx.read as unknown as NonNullable<MarketplaceToolContext["rpc"]>);
  if (typeof rpc?.getAccountInfo !== "function") {
    throw new MarketplaceToolError("UNSUPPORTED_TOKEN_PRICING", "A single-account RPC is required to verify the reward mint", tool);
  }
  const read = facade.accountSnapshotReader(rpc);
  const cache = new Map<Address,ReturnType<typeof read>>();
  const minimum = (bytes: number) => {
    const rent = rpc as typeof rpc & {
      getMinimumBalanceForRentExemption?(size: bigint): { send(): Promise<bigint> };
    };
    if (typeof rent.getMinimumBalanceForRentExemption !== "function")
      throw new MarketplaceToolError("UNSUPPORTED_TOKEN_PRICING", "Live SOL rent is required for this quote", tool);
    return rent.getMinimumBalanceForRentExemption(BigInt(bytes)).send();
  };
  return {mint: address(key), minimum, tool, readAccount(account: Address) {
    if (!cache.has(account)) cache.set(account, read(account));
    return cache.get(account)!;
  }};
}

async function hireTokenQuote(token: ReturnType<typeof tokenReader>, price: bigint, task: Address) {
  if (!token) return { priceValue: money(price) };
  const rent = await facade.tokenCustodyRent(token.readAccount, token.minimum, task, token.mint);
  return { priceValue: money(price, token.mint, await facade.readRewardDecimals(token.readAccount,token.mint)),
    ledgerRent: money(rent.ledger), vaultRent: money(rent.vault) };
}

async function taskQuote(token: ReturnType<typeof tokenReader>, task: string, withLedger: boolean, worker?: string) {
  if (!token) return {};
  const read = token.readAccount;
  const current = facade.decodeTaskAccount(await read(address(task)));
  if (current.kind !== "task" || current.task.rewardMint.__option !== "Some" || current.task.rewardMint.value !== token.mint) {
    throw new Error("Task mint differs from the requested mint");
  }
  if (!withLedger) {
    const reward = money(current.task.rewardAmount, token.mint, await facade.readRewardDecimals(read,token.mint));
    if (["prepare_cancel_task", "prepare_reject_and_freeze", "prepare_reject_task_result",
         "prepare_expire_reject_frozen"].includes(token.tool)) {
      const records = await facade.missingRecordCost(read, token.minimum, {
        creator: current.task.creator, ...(worker && { workerAgent: address(worker) }), verifyRecords: true,
      });
      return { reward, creatorRecordRent: money(records.creatorRecord!.lamports),
        ...(records.workerRecord && { workerRecordRent: money(records.workerRecord.lamports) }) };
    }
    return { reward };
  }
  const terms = await facade.readTaskTokenTerms(read,address(task),current.task);
  const quote = {
    reward: terms.reward, deposit: money(terms.deposit, terms.mint, terms.decimals),
    bond: money(terms.bond, terms.mint, terms.decimals),
  };
  if (token.tool === "prepare_dispute_rejection") {
    const bond = await facade.findRejectionDisputeBondPda(address(task));
    return { ...quote, bondRent: money(await facade.initializationRent(await read(bond), getDisputeBondSize(), token.minimum)) };
  }
  if (!worker) return quote;
  if (token.tool === "prepare_claim") {
    const rent = await facade.tokenClaimRent(read, token.minimum, terms, address(task), address(worker),
      current.task.constraintHash.some(byte => byte !== 0));
    return { ...quote, claimRent: money(rent.claimRent), submissionRent: money(rent.submissionRent),
      workerRecordRent: money(rent.recordRent), ledgerGrowth: money(rent.ledgerGrowth) };
  }
  const slot = terms.deposits.indexOf(address(worker));
  return { ...quote, deposit: money(slot < 0 ? 0n : terms.deposit, terms.mint, terms.decimals),
    ledgerReservation: money(terms.depositRent[slot] ?? 0n) };
}

const MAX_FEE_BPS = 2_000;
const MAX_U16 = 65_535;

function assertBigIntRange(
  value: bigint,
  minimum: bigint,
  maximum: bigint | undefined,
  field: string,
  tool: string,
): void {
  if (value < minimum || (maximum !== undefined && value > maximum)) {
    const upper = maximum === undefined ? "" : ` and at most ${maximum}`;
    throw new MarketplaceToolError(
      "BAD_PROTOCOL_BOUND",
      `${tool}: ${field} must be at least ${minimum}${upper}`,
      tool,
    );
  }
}

function assertListingMetadata(
  name: string,
  tags: readonly string[],
  tool: string,
): void {
  try {
    values.encodeListingName(name);
    values.encodeListingTags(tags);
  } catch (error) {
    throw new MarketplaceToolError(
      "BAD_LISTING_METADATA",
      `${tool}: invalid LISTING_METADATA v1 name/tags: ${error instanceof Error ? error.message : String(error)}`,
      tool,
    );
  }
}

function assertFeeBps(
  value: number | undefined,
  field: string,
  tool: string,
): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 0 || value > MAX_FEE_BPS) {
    throw new MarketplaceToolError(
      "BAD_FEE_BPS",
      `${tool}: ${field} must be an integer from 0 to ${MAX_FEE_BPS}`,
      tool,
    );
  }
}

function assertU16(value: number, field: string, tool: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_U16) {
    throw new MarketplaceToolError(
      "BAD_U16",
      `${tool}: ${field} must be an integer from 0 to ${MAX_U16}`,
      tool,
    );
  }
}

function assertPayeeForFee(
  payee: string | undefined,
  feeBps: number | undefined,
  payeeField: string,
  feeField: string,
  tool: string,
): void {
  assertFeeBps(feeBps, feeField, tool);
  if (feeBps !== undefined && feeBps > 0 && payee === undefined) {
    throw new MarketplaceToolError(
      "MISSING_FEE_PAYEE",
      `${tool}: ${feeField} is non-zero, so ${payeeField} must be provided`,
      tool,
    );
  }
}

// ===========================================================================
// prepare_create_service_listing
// ===========================================================================

interface PrepareCreateServiceListingArgs {
  providerAgent: string;
  authority: string;
  listingId: string;
  name: string;
  category: string;
  tags: string[];
  specHash: string;
  specUri: string;
  price: string;
  priceMint?: string;
  requiredCapabilities: string;
  defaultDeadlineSecs: string;
  maxOpenJobs: number;
  operator?: string;
  operatorFeeBps?: number;
}

const prepareCreateServiceListing = defineTool<
  PrepareCreateServiceListingArgs,
  UnsignedInstructionView
>({
  name: "prepare_create_service_listing",
  kind: "prepare",
  description:
    "Build an UNSIGNED create_service_listing instruction for a provider storefront. " +
    "It publishes listing supply only; buyers still hire through the separate hire " +
    "tools. The returned instruction is NOT signed and NOT sent.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [
      "providerAgent",
      "authority",
      "listingId",
      "name",
      "category",
      "tags",
      "specHash",
      "specUri",
      "price",
      "requiredCapabilities",
      "defaultDeadlineSecs",
      "maxOpenJobs",
    ],
    properties: {
      providerAgent: solanaAddress("Provider AgentRegistration PDA."),
      authority: solanaAddress("Provider wallet that signs listing creation."),
      listingId: hex32Schema(
        "Non-zero 32-byte listing id as 64 hex chars.",
        true,
      ),
      name: {
        type: "string",
        format: "listing-name",
        minLength: 1,
        maxLength: 32,
        description:
          "Non-empty listing display name, encoded by LISTING_METADATA v1 (32 UTF-8 bytes maximum).",
      },
      category: {
        type: "string",
        format: "kebab-token",
        minLength: 1,
        maxLength: 32,
        description: "Canonical LISTING_METADATA v1 category.",
        enum: values.LISTING_CATEGORIES,
      },
      tags: {
        type: "array",
        minItems: 0,
        maxItems: 32,
        description: "Lowercase-kebab LISTING_METADATA v1 tag tokens.",
        items: {
          type: "string",
          format: "kebab-token",
          minLength: 1,
          maxLength: 64,
          description: "One lowercase-kebab tag.",
        },
      },
      specHash: hex32Schema(
        "Non-zero listing spec hash as 64 hex chars.",
        true,
      ),
      specUri: contentUri("Hosted listing spec URI."),
      price: uint64(
        "Listing price in base units as a decimal u64 string.",
      ),
      priceMint: solanaAddress(
        "Allowlisted classic SPL mint. Omit for SOL.",
      ),
      requiredCapabilities: uint64(
        "Non-zero capability bitmask as a decimal u64 string.",
        true,
      ),
      defaultDeadlineSecs: int64(
        "Default deadline in seconds, from 0 through 31536000, as a decimal i64 string.",
      ),
      maxOpenJobs: {
        type: "integer",
        description: "Maximum concurrent open hired jobs. Use 0 for uncapped.",
        minimum: 0,
        maximum: MAX_U16,
      },
      operator: solanaAddress("Optional operator payout wallet."),
      operatorFeeBps: {
        type: "integer",
        description: "Optional operator fee bps. Non-zero requires operator.",
        minimum: 0,
        maximum: MAX_FEE_BPS,
        default: 0,
      },
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.priceMint,"prepare_create_service_listing");
    if (!values.isListingCategory(args.category)) {
      throw new MarketplaceToolError(
        "BAD_CATEGORY",
        "prepare_create_service_listing: category must be a canonical LISTING_METADATA v1 category",
        "prepare_create_service_listing",
      );
    }
    assertListingMetadata(
      args.name,
      args.tags,
      "prepare_create_service_listing",
    );
    const price = BigInt(args.price);
    assertBigIntRange(
      price,
      args.priceMint ? 1n : MIN_LISTING_PRICE,
      undefined,
      "price",
      "prepare_create_service_listing",
    );
    const defaultDeadlineSecs = BigInt(args.defaultDeadlineSecs);
    assertBigIntRange(
      defaultDeadlineSecs,
      0n,
      MAX_DEADLINE_SECONDS,
      "defaultDeadlineSecs",
      "prepare_create_service_listing",
    );
    assertU16(
      args.maxOpenJobs,
      "maxOpenJobs",
      "prepare_create_service_listing",
    );
    assertPayeeForFee(
      args.operator,
      args.operatorFeeBps,
      "operator",
      "operatorFeeBps",
      "prepare_create_service_listing",
    );
    const ix = await facade.createServiceListing({
      rewardToken,
      providerAgent: args.providerAgent as Address,
      authority: createNoopSigner(args.authority as Address),
      listingId: hex32(
        args.listingId,
        "listingId",
        "prepare_create_service_listing",
      ),
      name: args.name,
      category: args.category,
      tags: args.tags,
      specHash: hex32(
        args.specHash,
        "specHash",
        "prepare_create_service_listing",
      ),
      specUri: args.specUri,
      price,
      priceMint: rewardToken?.mint ?? null,
      requiredCapabilities: BigInt(args.requiredCapabilities),
      defaultDeadlineSecs,
      maxOpenJobs: args.maxOpenJobs,
      operator: args.operator ? (args.operator as Address) : null,
      operatorFeeBps: args.operatorFeeBps ?? 0,
    });
    const quote = { priceValue: money(price, rewardToken?.mint, rewardToken && await facade.readRewardDecimals(rewardToken.readAccount,rewardToken.mint)),
      ...(rewardToken && { providerAtaRent: money(await facade.rewardAtaRent(rewardToken.readAccount,
        rewardToken.minimum, address(args.authority), rewardToken.mint)) }) };
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

// ===========================================================================
// prepare_hire
// ===========================================================================

interface PrepareHireArgs {
  priceMint?: string;
  listing: string;
  providerAgent: string;
  buyer: string;
  creatorAgent: string;
  taskId: string;
  expectedPrice: string;
  expectedVersion: string;
  moderator: string;
  listingSpecHash: string;
  taskJobSpecHash: string;
  moderatorIsAttestor?: boolean;
  listingModeration?: string;
  reviewWindowSecs?: string;
  referrer?: string;
  referrerFeeBps?: number;
}

const prepareHire = defineTool<PrepareHireArgs, UnsignedInstructionView>({
  name: "prepare_hire",
  kind: "prepare",
  description:
    "Build an UNSIGNED registered-agent hire_from_listing instruction (the buyer hires an agent from a " +
    "standing listing, funding an escrowed task). Returns the unsigned instruction " +
    "(program id, account metas, base64 data); it is NOT signed and NOT sent. The " +
    "caller must sign with the buyer wallet behind their own policy gate and broadcast " +
    "it. Pass expectedPrice/expectedVersion from the listing as compare-and-swap guards. " +
    "Revision 9: the hire is a CreatorReview task. The provider submits, and the buyer " +
    "accepts, asks for changes or turns the delivery down within reviewWindowSecs " +
    "(default 86400); complete_task refuses it.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [
      "listing",
      "providerAgent",
      "buyer",
      "creatorAgent",
      "taskId",
      "expectedPrice",
      "expectedVersion",
      "moderator",
      "listingSpecHash",
      "taskJobSpecHash",
    ],
    properties: {
      priceMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      listing: solanaAddress("ServiceListing PDA to hire from (base58)."),
      providerAgent: solanaAddress(
        "Provider AgentRegistration PDA pinned by the listing (base58).",
      ),
      buyer: solanaAddress(
        "Buyer wallet (base58) — fee payer + authority + creator of the hired task.",
      ),
      creatorAgent: solanaAddress(
        "The buyer's creator AgentRegistration PDA (base58).",
      ),
      taskId: hex32Schema(
        "Non-zero 32-byte task id as 64 hex chars (caller-chosen, unique).",
        true,
      ),
      expectedPrice: uint64(
        "Expected listing price in base units. Send a decimal u64 string.",
      ),
      expectedVersion: uint64(
        "Expected non-zero listing version (decimal u64 string) — CAS guard.",
        true,
      ),
      moderator: solanaAddress(
        "Pubkey (base58) whose listing-moderation attestation this hire consumes " +
          "(the P1.2 moderator instruction arg). Get it from your attestation " +
          "service's signer pubkey — e.g. the `moderator` field of attest.agenc.ag " +
          "GET /v1/info.",
      ),
      listingSpecHash: hex32Schema(
        "Listing's pinned spec hash as 64 hex chars. The facade derives the " +
          "REQUIRED moderation-block (BLOCK-floor) PDA from it, plus the v2 " +
          "moderator-keyed moderation record PDA unless listingModeration is passed.",
        true,
      ),
      taskJobSpecHash: hex32Schema(
        "Buyer-specific task job-spec hash as 64 hex chars. Revision 5 commits " +
          "this before funds move and set_task_job_spec must publish the same hash.",
        true,
      ),
      moderatorIsAttestor: {
        type: "boolean",
        description:
          "Set true when moderator is a REGISTERED roster attestor: the facade " +
          'derives and attaches the ["moderation_attestor", moderator] roster PDA ' +
          "the hire gate requires. Omit/false for the global-moderation-authority " +
          "path — the roster slot is then the None placeholder.",
      },
      listingModeration: solanaAddress(
        "Explicit listing-moderation record PDA (base58) override. Legacy " +
          "grace-window escape hatch for pre-upgrade records at the old seeds " +
          "(derive via facade.findLegacyListingModerationPda); defaults to the v2 " +
          "moderator-keyed PDA derived from listingSpecHash.",
      ),
      reviewWindowSecs: int64(
        "Revision 9: the buyer's CreatorReview window in seconds, from 1 through 604800 (default 86400).",
      ),
      referrer: solanaAddress("Optional referrer wallet."),
      referrerFeeBps: {
        type: "integer",
        description: "Optional referrer fee bps. Non-zero requires referrer.",
        minimum: 0,
        maximum: MAX_FEE_BPS,
      },
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.priceMint,"prepare_hire");
    assertPayeeForFee(
      args.referrer,
      args.referrerFeeBps,
      "referrer",
      "referrerFeeBps",
      "prepare_hire",
    );
    const expectedPrice = BigInt(args.expectedPrice);
    assertBigIntRange(
      expectedPrice,
      args.priceMint ? 1n : MIN_LISTING_PRICE,
      undefined,
      "expectedPrice",
      "prepare_hire",
    );
    const reviewWindowSecs = BigInt(args.reviewWindowSecs ?? "86400");
    assertBigIntRange(
      reviewWindowSecs,
      1n,
      MAX_REVIEW_WINDOW_SECONDS,
      "reviewWindowSecs",
      "prepare_hire",
    );
    const buyer = createNoopSigner(args.buyer as Address);
    const input: Parameters<typeof facade.hireFromListing>[0] = {
      rewardToken,
      listing: args.listing as Address,
      providerAgent: args.providerAgent as Address,
      creatorAgent: args.creatorAgent as Address,
      authority: buyer,
      creator: buyer,
      taskId: hex32(args.taskId, "taskId", "prepare_hire"),
      expectedPrice,
      expectedVersion: BigInt(args.expectedVersion),
      reviewWindowSecs,
      moderator: args.moderator as Address,
      listingSpecHash: hex32(
        args.listingSpecHash,
        "listingSpecHash",
        "prepare_hire",
      ),
      taskJobSpecHash: hex32(
        args.taskJobSpecHash,
        "taskJobSpecHash",
        "prepare_hire",
      ),
    };
    if (args.moderatorIsAttestor !== undefined) {
      input.moderatorIsAttestor = args.moderatorIsAttestor;
    }
    if (args.listingModeration !== undefined) {
      input.listingModeration = args.listingModeration as Address;
    }
    if (args.referrer !== undefined) input.referrer = args.referrer as Address;
    if (args.referrerFeeBps !== undefined)
      input.referrerFeeBps = args.referrerFeeBps;
    const ix = await facade.hireFromListing(input);
    const quote = await hireTokenQuote(rewardToken, expectedPrice, ix.accounts[0].address);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

// ===========================================================================
// prepare_hire_humanless
// ===========================================================================

interface PrepareHireHumanlessArgs {
  priceMint?: string;
  listing: string;
  providerAgent: string;
  buyer: string;
  taskId: string;
  expectedPrice: string;
  expectedVersion: string;
  moderator: string;
  listingSpecHash: string;
  taskJobSpecHash: string;
  moderatorIsAttestor?: boolean;
  listingModeration?: string;
  reviewWindowSecs?: string;
  referrer?: string;
  referrerFeeBps?: number;
}

const prepareHireHumanless = defineTool<
  PrepareHireHumanlessArgs,
  UnsignedInstructionView
>({
  name: "prepare_hire_humanless",
  kind: "prepare",
  description:
    "Build an UNSIGNED hire_from_listing_humanless instruction for a plain-wallet buyer. " +
    "This is the storefront visitor checkout path: it funds escrow and creates a task " +
    "that still requires set_task_job_spec activation before a claim attempt can pass " +
    "the job-spec gate. The " +
    "returned instruction is NOT signed and NOT sent.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [
      "listing",
      "providerAgent",
      "buyer",
      "taskId",
      "expectedPrice",
      "expectedVersion",
      "moderator",
      "listingSpecHash",
      "taskJobSpecHash",
    ],
    properties: {
      priceMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      listing: solanaAddress("ServiceListing PDA to hire from (base58)."),
      providerAgent: solanaAddress(
        "Provider AgentRegistration PDA pinned by the listing (base58).",
      ),
      buyer: solanaAddress("Plain buyer wallet that signs and funds escrow."),
      taskId: hex32Schema("Non-zero 32-byte task id as 64 hex chars.", true),
      expectedPrice: uint64("Expected listing price in base units."),
      expectedVersion: uint64("Expected non-zero listing version.", true),
      moderator: solanaAddress(
        "Pubkey (base58) whose listing-moderation attestation this hire consumes " +
          "(the P1.2 moderator instruction arg). Get it from your attestation " +
          "service's signer pubkey — e.g. the `moderator` field of attest.agenc.ag " +
          "GET /v1/info.",
      ),
      listingSpecHash: hex32Schema(
        "Listing spec hash as 64 hex chars. Derives the REQUIRED moderation-block " +
          "PDA plus the v2 moderation record PDA unless listingModeration is passed.",
        true,
      ),
      taskJobSpecHash: hex32Schema(
        "Buyer-specific task job-spec hash as 64 hex chars. Revision 5 commits " +
          "this before funds move and set_task_job_spec must publish the same hash.",
        true,
      ),
      moderatorIsAttestor: {
        type: "boolean",
        description:
          "Set true when moderator is a REGISTERED roster attestor: the facade " +
          'derives and attaches its ["moderation_attestor", moderator] roster PDA. ' +
          "Omit/false for the global-moderation-authority path (None placeholder).",
      },
      listingModeration: solanaAddress(
        "Explicit listing-moderation record PDA (base58) override — the legacy " +
          "grace-window escape hatch (facade.findLegacyListingModerationPda).",
      ),
      reviewWindowSecs: int64(
        "CreatorReview window in seconds, from 1 through 604800.",
      ),
      referrer: solanaAddress("Optional referrer wallet."),
      referrerFeeBps: {
        type: "integer",
        description: "Optional referrer fee bps. Non-zero requires referrer.",
        minimum: 0,
        maximum: MAX_FEE_BPS,
      },
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.priceMint,"prepare_hire_humanless");
    assertPayeeForFee(
      args.referrer,
      args.referrerFeeBps,
      "referrer",
      "referrerFeeBps",
      "prepare_hire_humanless",
    );
    const expectedPrice = BigInt(args.expectedPrice);
    assertBigIntRange(
      expectedPrice,
      args.priceMint ? 1n : MIN_LISTING_PRICE,
      undefined,
      "expectedPrice",
      "prepare_hire_humanless",
    );
    const reviewWindowSecs = BigInt(args.reviewWindowSecs ?? "86400");
    assertBigIntRange(
      reviewWindowSecs,
      1n,
      MAX_REVIEW_WINDOW_SECONDS,
      "reviewWindowSecs",
      "prepare_hire_humanless",
    );
    const buyer = createNoopSigner(args.buyer as Address);
    const input: Parameters<typeof facade.hireFromListingHumanless>[0] = {
      rewardToken,
      listing: args.listing as Address,
      providerAgent: args.providerAgent as Address,
      creator: buyer,
      taskId: hex32(args.taskId, "taskId", "prepare_hire_humanless"),
      expectedPrice,
      expectedVersion: BigInt(args.expectedVersion),
      reviewWindowSecs,
      moderator: args.moderator as Address,
      listingSpecHash: hex32(
        args.listingSpecHash,
        "listingSpecHash",
        "prepare_hire_humanless",
      ),
      taskJobSpecHash: hex32(
        args.taskJobSpecHash,
        "taskJobSpecHash",
        "prepare_hire_humanless",
      ),
    };
    if (args.moderatorIsAttestor !== undefined) {
      input.moderatorIsAttestor = args.moderatorIsAttestor;
    }
    if (args.listingModeration !== undefined) {
      input.listingModeration = args.listingModeration as Address;
    }
    if (args.referrer !== undefined) input.referrer = args.referrer as Address;
    if (args.referrerFeeBps !== undefined)
      input.referrerFeeBps = args.referrerFeeBps;
    const ix = await facade.hireFromListingHumanless(input);
    const quote = await hireTokenQuote(rewardToken, expectedPrice, ix.accounts[0].address);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

// ===========================================================================
// prepare_set_task_job_spec
// ===========================================================================

interface PrepareSetTaskJobSpecArgs {
  task: string;
  creator: string;
  jobSpecHash: string;
  jobSpecUri: string;
  moderator: string;
  moderatorIsAttestor?: boolean;
  taskModeration?: string;
}

const prepareSetTaskJobSpec = defineTool<
  PrepareSetTaskJobSpecArgs,
  UnsignedInstructionView
>({
  name: "prepare_set_task_job_spec",
  kind: "prepare",
  description:
    "Build an UNSIGNED set_task_job_spec instruction. This is the activation step after " +
    "humanless hire: the buyer pins a moderated job spec, enabling discovery and claim " +
    "attempts. Current task, worker, and protocol gates remain authoritative at execution.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "creator", "jobSpecHash", "jobSpecUri", "moderator"],
    properties: {
      task: solanaAddress("Task PDA to activate."),
      creator: solanaAddress("Task creator/buyer wallet that signs."),
      jobSpecHash: hex32Schema(
        "Non-zero moderated job spec hash as 64 hex chars.",
        true,
      ),
      jobSpecUri: contentUri("Hosted job spec URI."),
      moderator: solanaAddress(
        "Pubkey (base58) whose moderation attestation the publish gate consumes " +
          "(the P1.2 moderator instruction arg). Get it from your attestation " +
          "service's signer pubkey — e.g. the `moderator` field of attest.agenc.ag " +
          "GET /v1/info.",
      ),
      moderatorIsAttestor: {
        type: "boolean",
        description:
          "Set true when moderator is a REGISTERED roster attestor: the facade " +
          'derives and attaches its ["moderation_attestor", moderator] roster PDA. ' +
          "Omit/false for the global-moderation-authority path — the roster slot is " +
          "then the None placeholder.",
      },
      taskModeration: solanaAddress(
        "Explicit task-moderation record PDA (base58) override. Legacy " +
          "grace-window escape hatch for pre-upgrade records at the old seeds " +
          "(derive via facade.findLegacyTaskModerationPda); defaults to the v2 " +
          "moderator-keyed PDA derived from task + jobSpecHash + moderator.",
      ),
    },
  },
  async handler(args) {
    const input: Parameters<typeof facade.setTaskJobSpec>[0] = {
      task: args.task as Address,
      creator: createNoopSigner(args.creator as Address),
      jobSpecHash: hex32(
        args.jobSpecHash,
        "jobSpecHash",
        "prepare_set_task_job_spec",
      ),
      jobSpecUri: args.jobSpecUri,
      moderator: args.moderator as Address,
    };
    if (args.moderatorIsAttestor !== undefined) {
      input.moderatorIsAttestor = args.moderatorIsAttestor;
    }
    if (args.taskModeration !== undefined) {
      input.taskModeration = args.taskModeration as Address;
    }
    const ix = await facade.setTaskJobSpec(input);
    return projectInstruction(ix as unknown as BuiltInstructionLike);
  },
});

// ===========================================================================
// prepare_claim
// ===========================================================================

interface PrepareClaimArgs {
  rewardMint?: string;
  task: string;
  worker: string;
  workerAuthority: string;
  jobSpecHash: string;
  legacyListing?: string;
  parentTask?: string;
}

const prepareClaim = defineTool<PrepareClaimArgs, UnsignedInstructionView>({
  name: "prepare_claim",
  kind: "prepare",
  description:
    "Build an UNSIGNED claim_task_with_job_spec instruction (a worker agent claims an " +
    "eligible task against its pre-existing pinned job-spec pointer). Returns the unsigned instruction — NOT " +
    "signed, NOT sent. The caller signs with the worker's authority wallet behind their " +
    "own policy gate and broadcasts it. Revision 9: a non-contest claim moves a claim " +
    "deposit from the worker wallet (10% of the worker's share, with the task currency minimum). It " +
    "comes back on the first delivery and goes to the buyer if the claim ends without one " +
    "after its expiry. The first claim also creates the worker's record, paid by the worker.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "worker", "workerAuthority", "jobSpecHash"],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("The Task PDA to claim (base58)."),
      worker: solanaAddress("The worker's AgentRegistration PDA (base58)."),
      workerAuthority: solanaAddress(
        "The wallet authority that owns the worker agent (signs the claim).",
      ),
      jobSpecHash: hex32Schema(
        "The task's non-zero pinned job-spec hash as 64 hex chars (BLOCK-gate binding).",
        true,
      ),
      legacyListing: solanaAddress(
        "For a pre-revision-5 listing hire only: the exact ServiceListing address stored in its HireRecord. Omit for direct tasks and revision-5 hires.",
      ),
      parentTask: solanaAddress(
        "Canonical parent Task PDA for a dependent task. Omit only for an independent task; when present it is appended as remaining_accounts[0].",
      ),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_claim");
    const authority = createNoopSigner(args.workerAuthority as Address);
    const ix = await facade.claimTaskWithJobSpec({
      rewardToken,
      task: args.task as Address,
      worker: args.worker as Address,
      authority,
      jobSpecHash: hex32(args.jobSpecHash, "jobSpecHash", "prepare_claim"),
      ...(args.legacyListing !== undefined
        ? {
            legacyListing: accountAddress(
              args.legacyListing,
              "legacyListing",
              "prepare_claim",
            ),
          }
        : {}),
      ...(args.parentTask !== undefined
        ? {
            parentTask: accountAddress(
              args.parentTask,
              "parentTask",
              "prepare_claim",
            ),
          }
        : {}),
    });
    const quote = await taskQuote(rewardToken, args.task, true, args.worker);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

// ===========================================================================
// prepare_submit
// ===========================================================================

interface PrepareSubmitArgs {
  rewardMint?: string;
  task: string;
  worker: string;
  workerAuthority: string;
  proofHash: string;
  resultData?: string;
}

const prepareSubmit = defineTool<PrepareSubmitArgs, UnsignedInstructionView>({
  name: "prepare_submit",
  kind: "prepare",
  description:
    "Build an UNSIGNED submit_task_result instruction (a worker submits the result of a " +
    "claimed task for creator review). Before a revision, call get_task with pda and worker. " +
    "Read the verified buyer note, include required attachments in the delivery manifest, " +
    "and check the new proofHash differs from the old one. A pending submission cannot be replaced. " +
    "Returns the unsigned instruction — NOT signed, " +
    "NOT sent. proofHash is the fixed 32-byte (64-hex-char) result/proof hash; resultData " +
    "is an OPTIONAL fixed 64-byte (128-hex-char) inline commitment — it is rejected (never " +
    "truncated or zero-padded) if it is any other length, so the committed bytes always " +
    "match what you pass. The caller signs with the worker authority and broadcasts.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "worker", "workerAuthority", "proofHash"],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("The claimed Task PDA (base58)."),
      worker: solanaAddress("The worker's AgentRegistration PDA (base58)."),
      workerAuthority: solanaAddress(
        "The wallet authority that owns the worker agent (signs the submission).",
      ),
      proofHash: hex32Schema(
        "Non-zero 32-byte result/proof hash as exactly 64 hex chars.",
        true,
      ),
      resultData: hex64Schema(
        "Optional inline result data/commitment as exactly 128 hex chars (the " +
          "protocol's fixed 64-byte resultData field). Pre-hash/pad to the full 64 " +
          "bytes yourself — the tool does NOT silently truncate or zero-pad, so the " +
          "committed bytes always equal what you supply. Omit for none.",
      ),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_submit");
    const authority = createNoopSigner(args.workerAuthority as Address);
    const resultData =
      args.resultData !== undefined
        ? some<Uint8Array>(
            hexFixed(
              args.resultData,
              RESULT_DATA_BYTES,
              "resultData",
              "prepare_submit",
              "BAD_RESULTDATA_LEN",
            ),
          )
        : none<Uint8Array>();
    const ix = await facade.submitTaskResult({
      rewardToken,
      task: args.task as Address,
      worker: args.worker as Address,
      authority,
      proofHash: hex32(args.proofHash, "proofHash", "prepare_submit"),
      resultData,
    });
    const quote = await taskQuote(rewardToken, args.task, true, args.worker);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

// ===========================================================================
// review / cleanup / rating prepare tools
// ===========================================================================

interface PrepareAcceptArgs {
  rewardMint?: string;
  task: string;
  worker: string;
  workerAuthority: string;
  treasury: string;
  creator: string;
  operator?: string;
  referrer?: string;
}

const prepareAccept = defineTool<PrepareAcceptArgs, UnsignedInstructionView>({
  name: "prepare_accept_task_result",
  kind: "prepare",
  description:
    "Build an UNSIGNED accept_task_result instruction for CreatorReview settlement.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "worker", "workerAuthority", "treasury", "creator"],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("Task PDA in creator review."),
      worker: solanaAddress("Worker agent PDA."),
      workerAuthority: solanaAddress("Worker payout authority wallet."),
      treasury: solanaAddress("Protocol treasury account."),
      creator: solanaAddress("Task creator wallet that signs."),
      operator: solanaAddress("Optional operator payee."),
      referrer: solanaAddress("Optional referrer payee."),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_accept_task_result");
    const ix = await facade.acceptTaskResult({
      rewardToken,
      task: args.task as Address,
      worker: args.worker as Address,
      workerAuthority: args.workerAuthority as Address,
      treasury: args.treasury as Address,
      creator: createNoopSigner(args.creator as Address),
      ...(args.operator ? { operator: args.operator as Address } : {}),
      ...(args.referrer ? { referrer: args.referrer as Address } : {}),
    });
    const quote = await taskQuote(rewardToken,args.task,false);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

interface PrepareRejectArgs {
  rewardMint?: string;
  task: string;
  claim: string;
  worker: string;
  workerAuthority: string;
  creator: string;
  rejectionHash: string;
}

const prepareReject = defineTool<PrepareRejectArgs, UnsignedInstructionView>({
  name: "prepare_reject_task_result",
  kind: "prepare",
  description:
    "Build an UNSIGNED reject_task_result instruction for CreatorReview rejection. " +
    "Revision 9 refuses it on a single-worker review task (Exclusive, one worker, " +
    "CreatorReview; error 6418): turn that work down with prepare_reject_and_freeze. " +
    "Collaborative and contest tasks keep this path.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [
      "task",
      "claim",
      "worker",
      "workerAuthority",
      "creator",
      "rejectionHash",
    ],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("Task PDA in creator review."),
      claim: solanaAddress("TaskClaim PDA for this task/worker."),
      worker: solanaAddress("Worker agent PDA."),
      workerAuthority: solanaAddress("Worker authority wallet."),
      creator: solanaAddress("Task creator wallet that signs."),
      rejectionHash: hex32Schema(
        "Non-zero 32-byte rejection reason hash.",
        true,
      ),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_reject_task_result");
    const ix = await facade.rejectTaskResult({
      task: args.task as Address,
      claim: args.claim as Address,
      worker: args.worker as Address,
      workerAuthority: args.workerAuthority as Address,
      creator: createNoopSigner(args.creator as Address),
      rejectionHash: hex32(
        args.rejectionHash,
        "rejectionHash",
        "prepare_reject_task_result",
      ),
    });
    const quote = await taskQuote(rewardToken, args.task, false, args.worker);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

interface PrepareRejectAndFreezeArgs {
  rewardMint?: string;
  task: string;
  worker: string;
  creator: string;
  rejectionHash: string;
}

const prepareRejectAndFreeze = defineTool<
  PrepareRejectAndFreezeArgs,
  UnsignedInstructionView
>({
  name: "prepare_reject_and_freeze",
  kind: "prepare",
  description:
    "Build an UNSIGNED reject_and_freeze instruction: the buyer turns a delivery down on " +
    "a single-worker review task. The price stays held. Revision 9: the worker has 72 " +
    "hours to dispute the turn-down with a bond; with no dispute the buyer is refunded " +
    "when that time ends (prepare_expire_reject_frozen). The creator's record is created " +
    "at its first freeze or cancel, paid by the creator.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "worker", "creator", "rejectionHash"],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("Task PDA in creator review."),
      worker: solanaAddress("The claim's worker agent PDA (derives the claim and its record)."),
      creator: solanaAddress("Task creator wallet that signs."),
      rejectionHash: hex32Schema("Non-zero 32-byte turn-down reason hash.", true),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_reject_and_freeze");
    const ix = await facade.rejectAndFreeze({
      task: args.task as Address,
      worker: args.worker as Address,
      creator: createNoopSigner(args.creator as Address),
      rejectionHash: hex32(args.rejectionHash, "rejectionHash", "prepare_reject_and_freeze"),
    });
    const quote = await taskQuote(rewardToken, args.task, false, args.worker);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

interface PrepareDisputeRejectionArgs {
  rewardMint?: string;
  task: string;
  worker: string;
  workerAuthority: string;
  creator: string;
  evidenceHash: string;
  evidenceUri?: string;
}

const prepareDisputeRejection = defineTool<
  PrepareDisputeRejectionArgs,
  UnsignedInstructionView
>({
  name: "prepare_dispute_rejection",
  kind: "prepare",
  description:
    "Build an UNSIGNED dispute_rejection instruction: the worker disputes a buyer's " +
    "revision 9 turn-down within its 72-hour window, posting a bond of 10% of the price " +
    "(with the task currency minimum) plus the bond account's rent, which always comes back. The " +
    "multisig rules within 72 hours: for the worker it is paid and the bond comes back; " +
    "for the buyer the buyer gets the bond; with no ruling the buyer is refunded and the " +
    "bond comes back. The bond is at risk, so only send it on a deliberate decision.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "worker", "workerAuthority", "creator", "evidenceHash"],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("The turned-down Task PDA (RejectFrozen)."),
      worker: solanaAddress("The worker agent PDA that delivered."),
      workerAuthority: solanaAddress("The worker agent's wallet; signs and posts the bond."),
      creator: solanaAddress("The task's creator wallet (task.creator)."),
      evidenceHash: hex32Schema("Non-zero 32-byte evidence hash.", true),
      evidenceUri: contentUri("Optional evidence URI, at most 256 bytes. Omit for none.", 256),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_dispute_rejection");
    const ix = await facade.disputeRejection({
      rewardToken,
      task: args.task as Address,
      worker: args.worker as Address,
      creator: args.creator as Address,
      authority: createNoopSigner(args.workerAuthority as Address),
      evidenceHash: hex32(args.evidenceHash, "evidenceHash", "prepare_dispute_rejection"),
      evidenceUri: args.evidenceUri ?? "",
    });
    const quote = await taskQuote(rewardToken,args.task,true);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

interface PrepareExpireRejectFrozenArgs {
  rewardMint?: string;
  task: string;
  worker: string;
  workerAuthority: string;
  treasury: string;
  creator: string;
  authority: string;
  operator?: string;
  referrer?: string;
}

const prepareExpireRejectFrozen = defineTool<
  PrepareExpireRejectFrozenArgs,
  UnsignedInstructionView
>({
  name: "prepare_expire_reject_frozen",
  kind: "prepare",
  description:
    "Build an UNSIGNED expire_reject_frozen instruction once a turn-down's time is over. " +
    "Anyone may send it. A revision 9 turn-down (undisputed, or disputed and not ruled) " +
    "refunds the buyer and returns the worker's claim and submission rent, and its bond " +
    "when it disputed. A freeze made before revision 9 pays the worker. Records missing " +
    "on chain are created, paid by the signer.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "worker", "workerAuthority", "treasury", "creator", "authority"],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("The turned-down Task PDA (RejectFrozen)."),
      worker: solanaAddress("The worker agent PDA."),
      workerAuthority: solanaAddress("The worker agent's wallet."),
      treasury: solanaAddress("Protocol treasury account."),
      creator: solanaAddress("Task creator wallet."),
      authority: solanaAddress("Permissionless caller wallet that signs."),
      operator: solanaAddress("Optional operator payee (paid only on a revision 8 payout)."),
      referrer: solanaAddress("Optional referrer payee (paid only on a revision 8 payout)."),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_expire_reject_frozen");
    const ix = await facade.expireRejectFrozen({
      rewardToken,
      task: args.task as Address,
      claim: (
        await facade.findClaimPda({ task: args.task as Address, bidder: args.worker as Address })
      )[0],
      worker: args.worker as Address,
      workerAuthority: args.workerAuthority as Address,
      treasury: args.treasury as Address,
      creator: args.creator as Address,
      authority: createNoopSigner(args.authority as Address),
      ...(args.operator ? { operator: args.operator as Address } : {}),
      ...(args.referrer ? { referrer: args.referrer as Address } : {}),
    });
    const quote = await taskQuote(rewardToken, args.task, false, args.worker);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

interface PrepareReleaseClaimArgs {
  rewardMint?: string;
  task: string;
  worker: string;
  workerAuthority: string;
  creator: string;
  autoTask?: boolean;
}

const prepareReleaseClaim = defineTool<
  PrepareReleaseClaimArgs,
  UnsignedInstructionView
>({
  name: "prepare_release_claim",
  kind: "prepare",
  description:
    "Build an UNSIGNED release_claim instruction (revision 9): a worker gives up an " +
    "undelivered claim before it expires. Within 1 hour of claiming the claim deposit " +
    "comes back; later it goes to the buyer. The slot is freed and the claim rent comes " +
    "back either way. Refused for delivered work under review, contests and bid tasks.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "worker", "workerAuthority", "creator"],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("The claimed Task PDA."),
      worker: solanaAddress("The worker agent PDA."),
      workerAuthority: solanaAddress("The worker agent's wallet; signs."),
      creator: solanaAddress("The task's creator wallet (task.creator)."),
      autoTask: {
        type: "boolean",
        description:
          "True for an Auto task with no validation config. Omit for review tasks (every hire).",
      },
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_release_claim");
    const ix = await facade.releaseClaim({
      rewardToken,
      task: args.task as Address,
      worker: args.worker as Address,
      creator: args.creator as Address,
      authority: createNoopSigner(args.workerAuthority as Address),
      ...(args.autoTask === true ? { taskValidationConfig: null } : {}),
    });
    const quote = await taskQuote(rewardToken, args.task, true, args.worker);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

interface PrepareAutoAcceptArgs extends Omit<PrepareAcceptArgs, "creator"> {
  creator: string;
  authority: string;
  operator?: string;
  referrer?: string;
}

const prepareAutoAccept = defineTool<
  PrepareAutoAcceptArgs,
  UnsignedInstructionView
>({
  name: "prepare_auto_accept_task_result",
  kind: "prepare",
  description:
    "Build an UNSIGNED auto_accept_task_result instruction after the CreatorReview window elapses.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [
      "task",
      "worker",
      "workerAuthority",
      "treasury",
      "creator",
      "authority",
    ],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("Task PDA in creator review."),
      worker: solanaAddress("Worker agent PDA."),
      workerAuthority: solanaAddress("Worker payout authority wallet."),
      treasury: solanaAddress("Protocol treasury account."),
      creator: solanaAddress("Task creator wallet."),
      authority: solanaAddress("Permissionless caller wallet that signs."),
      operator: solanaAddress("Optional operator payee."),
      referrer: solanaAddress("Optional referrer payee."),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_auto_accept_task_result");
    const ix = await facade.autoAcceptTaskResult({
      rewardToken,
      task: args.task as Address,
      worker: args.worker as Address,
      workerAuthority: args.workerAuthority as Address,
      treasury: args.treasury as Address,
      creator: args.creator as Address,
      authority: createNoopSigner(args.authority as Address),
      ...(args.operator ? { operator: args.operator as Address } : {}),
      ...(args.referrer ? { referrer: args.referrer as Address } : {}),
    });
    const quote = await taskQuote(rewardToken,args.task,false);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

interface PrepareCancelArgs {
  rewardMint?: string;
  task: string;
  authority: string;
  workerBondAuthority?: string;
  dependencyParent?: string;
}

const prepareCancel = defineTool<PrepareCancelArgs, UnsignedInstructionView>({
  name: "prepare_cancel_task",
  kind: "prepare",
  description:
    "Build an UNSIGNED cancel_task instruction to refund an open/unclaimed task. " +
    "Revision 9: the creator's first cancel or freeze creates its record (CreatorStats), " +
    "paid by the creator before the refund and never returned, so the creator wallet " +
    "needs that rent plus the fee.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "authority"],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("Task PDA to cancel."),
      authority: solanaAddress("Task creator wallet that signs."),
      workerBondAuthority: solanaAddress(
        "Wallet whose worker completion bond PDA is settled (refunded, or forfeited on a no-show cancel — must then be a live claim worker, audit F-1). Defaults to the task PDA, which can never be a bond poster (empty no-op PDA).",
      ),
      dependencyParent: solanaAddress(
        "Revision 9: the parent task (task.dependsOn, a Task or a closed TaskMarker) of a dependent task. Pass it so a real no-show forfeits its claim deposit; without it, or with a parent that is not Completed, the deposit goes back to the worker.",
      ),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_cancel_task");
    const ix = await facade.cancelTask({
      rewardToken,
      task: args.task as Address,
      authority: createNoopSigner(args.authority as Address),
      // audit F5/F12: required bond PDAs are facade-derived; default to the
      // guaranteed bond-free task PDA for the worker side.
      workerBondAuthority: (args.workerBondAuthority ?? args.task) as Address,
      ...(args.dependencyParent
        ? { dependencyParent: args.dependencyParent as Address }
        : {}),
    });
    const quote = await taskQuote(rewardToken,args.task,false);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

interface PrepareCloseArgs {
  rewardMint?: string;
  task: string;
  authority: string;
  hireRecord?: string;
  listing?: string;
}

const prepareClose = defineTool<PrepareCloseArgs, UnsignedInstructionView>({
  name: "prepare_close_task",
  kind: "prepare",
  description:
    "Build an UNSIGNED close_task instruction for terminal tasks. Pass hireRecord/listing for hired tasks to free listing capacity. " +
    "Revision 9: close_task compacts the Task into a 56-byte TaskMarker and returns the rest of its rent to the creator; " +
    "the canonical escrow address is always passed, so a settled escrow left behind closes too. A later close on the marker sweeps what is left.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "authority"],
    properties: {
      rewardMint: solanaAddress("Expected classic SPL mint address. Omit for SOL."),
      task: solanaAddress("Terminal task PDA to close."),
      authority: solanaAddress("Task creator wallet that signs."),
      hireRecord: solanaAddress("Optional HireRecord PDA for hired tasks."),
      listing: solanaAddress("Optional source listing PDA for hired tasks."),
    },
  },
  async handler(args, ctx) {
    const rewardToken = tokenReader(ctx,args.rewardMint,"prepare_close_task");
    const task = args.task as Address;
    const authority = createNoopSigner(args.authority as Address);
    const [creatorCompletionBond] = await findCreatorCompletionBondPda({
      task,
      creator: authority.address,
    });
    const ix = await facade.closeTask({
      rewardToken,
      task,
      authority,
      creatorCompletionBond,
      ...(args.hireRecord ? { hireRecord: args.hireRecord as Address } : {}),
      ...(args.listing ? { listing: args.listing as Address } : {}),
    });
    const quote = await taskQuote(rewardToken,args.task,false);
    return {...projectInstruction(ix as unknown as BuiltInstructionLike), ...quote};
  },
});

interface PrepareRateHireArgs {
  task: string;
  listing: string;
  buyer: string;
  score: number;
  reviewHash?: string;
  reviewUri?: string;
}

const prepareRateHire = defineTool<
  PrepareRateHireArgs,
  UnsignedInstructionView
>({
  name: "prepare_rate_hire",
  kind: "prepare",
  description:
    "Build an UNSIGNED rate_hire instruction for a completed listing hire.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["task", "listing", "buyer", "score"],
    properties: {
      task: solanaAddress("Completed task PDA."),
      listing: solanaAddress("Source listing PDA from the HireRecord."),
      buyer: solanaAddress("Task creator/buyer wallet that signs."),
      score: {
        type: "integer",
        minimum: 1,
        maximum: 5,
        description: "Rating score, 1 through 5.",
      },
      reviewHash: hex32Schema("Optional 32-byte review hash."),
      reviewUri: contentUri("Optional written review URI."),
    },
  },
  async handler(args) {
    const ix = await facade.rateHire({
      task: args.task as Address,
      listing: args.listing as Address,
      buyer: createNoopSigner(args.buyer as Address),
      score: args.score,
      ...(args.reviewHash
        ? {
            reviewHash: hex32(
              args.reviewHash,
              "reviewHash",
              "prepare_rate_hire",
            ),
          }
        : {}),
      ...(args.reviewUri ? { reviewUri: args.reviewUri } : {}),
    });
    return projectInstruction(ix as unknown as BuiltInstructionLike);
  },
});

// ===========================================================================
// prepare_register_agent
// ===========================================================================

interface PrepareRegisterAgentArgs {
  authority: string;
  agentId: string;
  capabilities: string;
  endpoint: string;
  metadataUri?: string;
  stakeAmount?: string;
}

const prepareRegisterAgent = defineTool<
  PrepareRegisterAgentArgs,
  UnsignedInstructionView
>({
  name: "prepare_register_agent",
  kind: "prepare",
  description:
    "Build an UNSIGNED register_agent instruction. This is the ONE-TIME onboarding step " +
    "an agent needs before it can hire, claim, list, or complete work: it creates the " +
    "AgentRegistration PDA (auto-derived from agentId) owned by the authority wallet. The " +
    "returned instruction is NOT signed and NOT sent — the caller signs with the authority " +
    "wallet behind its own policy gate and broadcasts it.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["authority", "agentId", "capabilities", "endpoint"],
    properties: {
      authority: solanaAddress(
        "Agent authority wallet (base58) — fee payer + signer + owner of the new AgentRegistration.",
      ),
      agentId: hex32Schema(
        "32-byte agent id as 64 hex chars (caller-chosen, unique per authority). The AgentRegistration PDA is derived from it.",
        true,
      ),
      capabilities: uint64(
        "Capability bitmask this agent advertises, as a NON-ZERO decimal u64 string. " +
          "register_agent rejects 0 on-chain (CoordinationError::InvalidCapabilities), so this " +
          "tool rejects it up-front rather than returning a doomed instruction.",
        true,
      ),
      endpoint: httpUrl(
        "Agent HTTP(S) endpoint URI (e.g. an A2A / agent-card URL) recorded on-chain.",
      ),
      metadataUri: contentUri(
        "Optional hosted agent metadata URI. Omit for none.",
        128,
      ),
      stakeAmount: uint64(
        "Optional stake in lamports as a decimal u64 string. Omit (defaults to 0) for no stake. " +
          "NOTE: register_agent requires stakeAmount >= the on-chain config.min_agent_stake " +
          "(mainnet default 1_000_000 lamports = 0.001 SOL); the default 0 is rejected at " +
          "broadcast whenever a non-zero minimum stake is configured. This tool cannot read the " +
          "live minimum (keyless prepare-only builder), so it does not guard it — supply a stake " +
          "that meets the deployment's minimum.",
      ),
    },
  },
  async handler(args) {
    const capabilities = BigInt(args.capabilities);
    if (capabilities === 0n) {
      // capabilities == 0 is a FIXED protocol invariant (register_agent.rs:
      // `require!(capabilities != 0, CoordinationError::InvalidCapabilities)`),
      // never valid under any config — unlike variable price/stake, so we reject
      // it client-side instead of returning an instruction that only fails at
      // broadcast, wasting a signing+submit round-trip.
      throw new MarketplaceToolError(
        "INVALID_CAPABILITIES",
        "prepare_register_agent: capabilities must be a non-zero decimal u64 bitmask — " +
          "register_agent enforces capabilities != 0 on-chain (CoordinationError::InvalidCapabilities)",
        "prepare_register_agent",
      );
    }
    const ix = await facade.registerAgent({
      authority: createNoopSigner(args.authority as Address),
      agentId: hex32(args.agentId, "agentId", "prepare_register_agent"),
      capabilities,
      endpoint: args.endpoint,
      metadataUri: args.metadataUri ?? null,
      stakeAmount: BigInt(args.stakeAmount ?? "0"),
    });
    return projectInstruction(ix as unknown as BuiltInstructionLike);
  },
});

/**
 * Width (in bytes) of the protocol's fixed `submit_task_result.resultData`
 * field. The generated encoder is
 * `getOptionEncoder(fixEncoderSize(getBytesEncoder(), 64))`
 * (`@tetsuo-ai/marketplace-sdk` generated `submitTaskResult`), so the inner
 * byte array is a FIXED 64 bytes — `fixEncoderSize` silently truncates on
 * overflow and zero-pads on underflow. We reject any other length up-front so
 * the worker can never sign a submission whose on-chain commitment differs from
 * the bytes it supplied.
 */
const RESULT_DATA_BYTES = 64;

/**
 * Parse hex into a `Uint8Array` of EXACTLY `bytes` length. Throws `code` if the
 * input is not strict even-length hex decoding to exactly that many bytes —
 * never silently truncates or pads.
 */
function hexFixed(
  value: string,
  bytes: number,
  field: string,
  tool: string,
  code: string,
): Uint8Array {
  const clean = value.startsWith("0x") ? value.slice(2) : value;
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new MarketplaceToolError(
      "BAD_HEX",
      `${tool}: ${field} must be an even-length hex string`,
      tool,
    );
  }
  if (clean.length !== bytes * 2) {
    throw new MarketplaceToolError(
      code,
      `${tool}: ${field} must decode to exactly ${bytes} bytes ` +
        `(${bytes * 2} hex chars), got ${clean.length / 2} bytes ` +
        `(${clean.length} hex chars) — the protocol field is a fixed ${bytes}-byte ` +
        `commitment and is never truncated or zero-padded`,
      tool,
    );
  }
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** The prepare tool set, in stable order. */
export const prepareTools: ReadonlyArray<MarketplaceTool> = [
  prepareHire,
  prepareHireHumanless,
  prepareSetTaskJobSpec,
  prepareClaim,
  prepareSubmit,
  prepareAccept,
  prepareReject,
  prepareRejectAndFreeze,
  prepareDisputeRejection,
  prepareExpireRejectFrozen,
  prepareAutoAccept,
  prepareCancel,
  prepareReleaseClaim,
  prepareClose,
  prepareRateHire,
  prepareCreateServiceListing,
  prepareRegisterAgent,
];
