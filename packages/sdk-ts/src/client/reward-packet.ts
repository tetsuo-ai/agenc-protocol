import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getPublicKeyFromAddress,
  verifySignature,
  getTransactionEncoder,
  getTransactionSize,
  isNone,
  isTransactionPartialSigner,
  isTransactionModifyingSigner,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type AddressesByLookupTableAddress,
  type Blockhash,
  type Instruction,
  type Transaction,
  type TransactionSigner,
} from "@solana/kit";
import {
  ADDRESS_LOOKUP_TABLE_DISCRIMINATOR,
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
  getAddressLookupTableDecoder,
} from "@solana-program/address-lookup-table";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS as program,
  AgencCoordinationInstruction as Kind,
  findProtocolConfigPda,
  getProtocolConfigDecoder,
  getProtocolConfigDiscriminatorBytes,
  identifyAgencCoordinationInstruction,
} from "../generated/index.js";
import { slots } from "../facade/reward-slots.js";
import { rewardAta } from "../facade/reward-token.js";
import { CLASSIC_TOKEN_PROGRAM, tokenLayout } from "../rewardCurrency.js";
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from "./compute-budget.js";
import type { Transport } from "./transport.js";

const MAX_BYTES = 1232 - 60;
const MAX_UNITS = 1_400_000;
const SYSTEM = address("11111111111111111111111111111111");

/** Operator-published address for this connection and mint. Contents always come from the venue. */
export interface RewardLookupTable {
  readonly address: Address;
  readonly mint: Address;
}

const layouts = new Map<Kind, { mint: number; token: number; treasury: number }>();
for (const name of Object.keys(slots) as (keyof typeof slots)[]) {
  const kind = name.replace(/(^|_)([a-z])/g, (_, _prefix, letter) =>
    letter.toUpperCase(),
  ) as keyof typeof Kind;
  const keys = [...slots[name].split(" "), ...tokenLayout(name).prefix];
  layouts.set(Kind[kind], {
    mint: keys.indexOf("rewardMint"),
    token: keys.indexOf("tokenProgram"),
    treasury: keys.findIndex((k) => k === "treasury" || k === "bondTreasury"),
  });
}

// Read the wire after canonicalization. Wallet-built and prepared instructions
// do not carry the facade's rewardToken input. SOL uses program placeholders.
function rewardAccounts(ix: Instruction) {
  if (ix.programAddress !== program || !ix.data || !ix.accounts) return;
  let kind: Kind;
  try {
    kind = identifyAgencCoordinationInstruction(ix.data);
  } catch {
    return;
  }
  if (kind === Kind.WithdrawTokenCredit) return { mint: ix.accounts[3]?.address };
  if (kind === Kind.SetRewardMint)
    return { mint: ix.accounts[1]?.address, treasury: ix.accounts[3]?.address };
  if (kind === Kind.UpdateServiceListing) {
    // A price update adds only the allowlist entry.
    if (ix.accounts.length > 4) return {};
    return;
  }
  const layout = layouts.get(kind);
  if (!layout || layout.token < 0) return;
  const token = ix.accounts[layout.token];
  const mint = ix.accounts[layout.mint];
  // Several SOL builders supply the classic program even when the optional
  // reward mint is absent. A loaded meta cannot establish that absence.
  if (!token || !mint) return;
  if (
    !("lookupTableAddress" in token || "lookupTableAddress" in mint) &&
    (mint.address === program || token.address !== CLASSIC_TOKEN_PROGRAM)
  )
    return;
  return { mint: mint.address, treasury: ix.accounts[layout.treasury]?.address };
}

async function verifiedTable(
  transport: Transport,
  config: RewardLookupTable,
  treasuries: readonly Address[],
): Promise<AddressesByLookupTableAddress> {
  const [protocolAddress, bump] = await findProtocolConfigPda();
  if (!transport.getRewardLookupAccounts)
    throw new Error("Cannot verify the reward lookup table on this transport.");
  const { slot, protocol, table } = await transport.getRewardLookupAccounts(config.address, protocolAddress);
  if (
    !protocol ||
    protocol.address !== protocolAddress ||
    protocol.programAddress !== program ||
    protocol.executable !== false ||
    !getProtocolConfigDiscriminatorBytes().every((b, i) => protocol.data[i] === b)
  ) {
    throw new Error("Invalid protocol configuration for the reward lookup table.");
  }
  const current = getProtocolConfigDecoder().decode(protocol.data);
  if (current.bump !== bump || treasuries.some((t) => t !== current.treasury))
    throw new Error("The protocol treasury changed. Review the reward lookup table.");
  if (
    !table ||
    table.address !== config.address ||
    table.programAddress !== ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS ||
    table.executable !== false ||
    table.data.length !== 56 + 6 * 32 ||
    table.data[21] !== 0
  )
    throw new Error("Missing or invalid frozen reward lookup table.");
  const state = getAddressLookupTableDecoder().decode(table.data);
  if (
    state.discriminator !== ADDRESS_LOOKUP_TABLE_DISCRIMINATOR ||
    !isNone(state.authority) ||
    state.deactivationSlot !== 0xffff_ffff_ffff_ffffn ||
    typeof slot !== "bigint" ||
    slot <= state.lastExtendedSlot ||
    state.lastExtendedSlotStartIndex >= 6
  )
    throw new Error(
      "The reward lookup table must be initialized, frozen and active after its extension slot.",
    );
  const expected = [
    protocolAddress,
    SYSTEM,
    address(CLASSIC_TOKEN_PROGRAM),
    config.mint,
    current.treasury,
    await rewardAta(current.treasury, config.mint),
  ];
  if (state.addresses.length !== expected.length || expected.some((a, i) => state.addresses[i] !== a))
    throw new Error("The reward lookup table does not match the protocol, mint and current treasury.");
  return Object.freeze({ [config.address]: Object.freeze(expected) as Address[] });
}

function checkSize(size: number) {
  if (size > MAX_BYTES)
    throw new Error(`The reward packet needs ${size} bytes. The limit is ${MAX_BYTES} including signatures.`);
}

/**
 * Select the same verified v0 accounts for a fee probe, preview or send.
 * Supply all instructions, including both budget instructions when pricing.
 * Returns undefined for ordinary transactions. No background reads.
 */
export async function prepareRewardPacket(
  payer: Address,
  instructions: readonly Instruction[],
  transport: Transport,
  config?: RewardLookupTable,
): Promise<{ lookupTables?: AddressesByLookupTableAddress } | undefined> {
  const rewards = instructions.map(rewardAccounts).filter((r) => r !== undefined);
  if (!rewards.length) return;
  if (instructions.some((ix) => ix.accounts?.some((meta) => "lookupTableAddress" in meta)))
    throw new Error("Reward packets cannot use preselected lookup table indexes.");
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: SYSTEM as string as Blockhash, lastValidBlockHeight: 0n },
        m,
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const size = getTransactionSize(compileTransaction(message));
  if (size <= MAX_BYTES) return {};
  if (!config || rewards.some((r) => !r.mint || r.mint !== config.mint))
    throw new Error(
      `The ${size}-byte reward packet needs a configured lookup table for its mint above ${MAX_BYTES} bytes.`,
    );
  const lookupTables = await verifiedTable(
    transport,
    config,
    rewards.flatMap((r) => (r.treasury && r.treasury !== program ? [r.treasury] : [])),
  );
  checkSize(
    getTransactionSize(
      compileTransaction(compressTransactionMessageUsingAddressLookupTables(message, lookupTables)),
    ),
  );
  return { lookupTables };
}

export async function simulateRewardPacket(
  transport: Transport,
  tx: Transaction,
  instructions: readonly Instruction[],
  signers: readonly TransactionSigner[],
  preflight = false,
) {
  const keys = Object.keys(tx.signatures) as Address[];
  if (
    keys.some(
      (key) =>
        !signers.some(
          (s) => s.address === key && (isTransactionPartialSigner(s) || isTransactionModifyingSigner(s)),
        ),
    )
  )
    throw new Error("Missing required signer for reward packet.");
  const expected = Uint8Array.from(tx.messageBytes);
  checkSize(getTransactionSize(tx));
  const limits = instructions.filter(
    (ix) => ix.programAddress === COMPUTE_BUDGET_PROGRAM_ADDRESS && ix.data?.[0] === 2,
  );
  const data = limits[0]?.data;
  if (limits.length !== 1 || data?.length !== 5)
    throw new Error("Reward packets require one compute unit limit.");
  const limit = new DataView(Uint8Array.from(data).buffer).getUint32(1, true);
  if (!limit || limit > MAX_UNITS) throw new Error("Invalid reward compute unit limit.");
  if (!preflight || limit !== MAX_UNITS) {
    if (!transport.simulateTransaction) throw new Error("This transport cannot simulate reward packets.");
    const result = await transport.simulateTransaction(tx);
    if (result?.err !== null || typeof result.unitsConsumed !== "bigint" || result.unitsConsumed <= 0n)
      throw Object.assign(new Error("Reward packet simulation failed."), {
        logs: result?.logs ?? [],
        context: { err: result?.err },
      });
    if (result.unitsConsumed * 120n > BigInt(limit) * 100n)
      throw new Error(
        `The compute limit of ${limit} needs 20% margin over ${result.unitsConsumed} simulated units.`,
      );
  }
  const checkMessage = (candidate: Transaction) => {
    const actual = Object.keys(candidate.signatures);
    if (
      expected.length !== candidate.messageBytes.length ||
      !expected.every((b, i) => b === candidate.messageBytes[i]) ||
      actual.length !== keys.length ||
      keys.some((key, i) => actual[i] !== key)
    )
      throw new Error("The reward message or signer set changed after simulation.");
  };
  checkMessage(tx);
  return {
    checkMessage,
    async signed(candidate: Transaction) {
      checkMessage(candidate);
      return checkedRewardWire(candidate, keys, expected);
    },
  };
}

async function checkedRewardWire(tx: Transaction, keys: Address[], expected: Uint8Array) {
  const wire = getTransactionEncoder().encode(tx);
  checkSize(wire.length);
  for (const key of keys) {
    const signature = tx.signatures[key];
    if (!signature || !(await verifySignature(await getPublicKeyFromAddress(key), signature, expected)))
      throw new Error("Invalid reward packet signature.");
  }
  return () => {
    const current = getTransactionEncoder().encode(tx);
    checkSize(current.length);
    if (wire.length !== current.length || !wire.every((b, i) => b === current[i]))
      throw new Error("The signed reward packet changed before dispatch.");
  };
}
