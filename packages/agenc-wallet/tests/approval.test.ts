// The check a wallet key runs before it signs an approval somebody else
// built. Every transaction here is a real one, signed by a real approver key,
// so each refusal below is of something the network itself would have run.
import { describe, expect, it, vi } from "vitest";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getTransactionEncoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  type Address,
  type Blockhash,
  type Instruction, type RpcTransport,
  type KeyPairSigner,
  type TransactionSigner,
} from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  facade,
  findListingModerationPda,
  findModerationAttestorPda,
  getListingModerationSize,
  getTaskModerationSize,
  getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction, findTaskModerationPda,
} from "@tetsuo-ai/marketplace-sdk";
import {
  APPROVAL_FEE_LAMPORTS,
  approvalCost, approvalFeeLimit, quoteModerationBudget,
  checkApprovalTransaction,
  signApproval,
  type ApprovalTarget,
} from "../src/approval.js";
import { createRpcChain, SYSTEM_PROGRAM_ADDRESS, transferInstruction, type Chain } from "../src/chain.js";
import { feeQuote } from "../src/priority-fee.js";
import { jobNetworkFees } from "../src/job-money.js";
import type { MarketServices } from "../src/services.js";
import { revisionRefusal } from "../src/revision.js";

const fill = (byte: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(byte));
const TASK = fill(3);
const LISTING = fill(4);
const THIEF = fill(5);
const HASH = new Uint8Array(32).fill(0xab);
const BLOCKHASH = fill(7) as unknown as Blockhash;
/** The deposit behind one approval record on this pretend chain. */
const DEPOSIT = 2_519_520n;

const VERDICT = {
  riskScore: 0,
  categoryMask: 0n,
  policyHash: new Uint8Array(32).fill(1),
  scannerHash: new Uint8Array(32).fill(2),
  expiresAt: 0n,
};

const payer = await generateKeyPairSigner();
const approver = await generateKeyPairSigner();
/** The payer as the approver's side sees it: an address, no key. */
const payerSlot = createNoopSigner(payer.address);

const TARGET: ApprovalTarget = { kind: "task", task: TASK, hash: HASH };
const EXPECTED = {
  payer: payer.address,
  moderator: approver.address,
  target: TARGET,
  maxDepositLamports: DEPOSIT,
};

async function taskApproval(
  overrides: {
    moderator?: TransactionSigner;
    task?: Address;
    hash?: Uint8Array;
    status?: number;
    roster?: boolean;
    rentPayer?: TransactionSigner;
    expiresAt?: bigint;
  } = {},
): Promise<Instruction> {
  const moderator = overrides.moderator ?? approver;
  // Revision 9: the job's buyer pays the record's rent as its rent payer.
  return (await facade.recordTaskModeration({
    moderator,
    rentPayer: overrides.rentPayer ?? payerSlot,
    task: overrides.task ?? TASK,
    jobSpecHash: overrides.hash ?? HASH,
    status: overrides.status ?? 0,
    ...(overrides.roster
      ? { moderationAttestor: (await findModerationAttestorPda({ attestor: moderator.address }))[0] }
      : {}),
    ...VERDICT,
    ...(overrides.expiresAt !== undefined && { expiresAt: overrides.expiresAt }),
  })) as Instruction;
}

async function listingApproval(expiresAt = VERDICT.expiresAt): Promise<Instruction> {
  return (await facade.recordListingModeration({
    moderator: approver,
    listing: LISTING,
    jobSpecHash: HASH,
    status: 0,
    ...VERDICT,
    expiresAt,
  })) as Instruction;
}

/** Build a transaction the way an approver would and sign the approver's part. */
async function build(
  instructions: Instruction[],
  options: {
    feePayer?: TransactionSigner;
    version?: 0 | "legacy";
    lookups?: Record<Address, Address[]>;
  } = {},
): Promise<Uint8Array> {
  const feePayer = options.feePayer ?? payerSlot;
  let message = pipe(
    createTransactionMessage({ version: (options.version ?? 0) as 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: BLOCKHASH, lastValidBlockHeight: 100n },
        m,
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  if (options.lookups) {
    message = compressTransactionMessageUsingAddressLookupTables(
      message,
      options.lookups as never,
    ) as typeof message;
  }
  const partial = await partiallySignTransactionMessageWithSigners(message);
  return new Uint8Array(getTransactionEncoder().encode(partial));
}

const pay = (lamports: bigint, to: Address = approver.address): Instruction =>
  transferInstruction(payerSlot, to, lamports);

/** The honest job approval: record it, its buyer paying the record's rent. */
const honest = async (): Promise<Uint8Array> => build([await taskApproval()]);

const LISTING_TARGET: ApprovalTarget = { kind: "listing", listing: LISTING, hash: HASH };
const LISTING_EXPECTED = { ...EXPECTED, target: LISTING_TARGET };
/** The honest service approval: hand over the deposit, record the approval. */
const honestListing = async (): Promise<Uint8Array> => build([pay(DEPOSIT), await listingApproval()]);

async function refused(
  wire: Uint8Array,
  expected: Parameters<typeof checkApprovalTransaction>[1] = EXPECTED,
): Promise<string> {
  const error = await checkApprovalTransaction(wire, expected).then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error, "the transaction was accepted").toMatchObject({
    code: "NETWORK",
    message: expect.stringMatching(/cannot be trusted\. Nothing was paid\.$/),
  });
  return String(((error as Error).cause as Error).message);
}

describe("an approval this wallet will sign", () => {
  it("is the approval of what was asked for, with the job's buyer as the record's rent payer", async () => {
    const checked = await checkApprovalTransaction(await honest(), EXPECTED);
    // Nothing goes to the approver: the payer funds the record itself and
    // gets the deposit back when the job is tidied.
    expect(checked.depositLamports).toBe(0n);
    // Signed by the approver already; the payer's place is still empty.
    expect(checked.transaction.signatures[approver.address]).toBeInstanceOf(Uint8Array);
    expect(checked.transaction.signatures[payer.address]).toBeNull();
  });

  it("for a service, is the deposit to the approver, less of it, or nothing when the record exists", async () => {
    expect((await checkApprovalTransaction(await honestListing(), LISTING_EXPECTED)).depositLamports).toBe(
      DEPOSIT,
    );
    const less = await checkApprovalTransaction(
      await build([pay(900_000n), await listingApproval()]),
      LISTING_EXPECTED,
    );
    expect(less.depositLamports).toBe(900_000n);
    const none = await checkApprovalTransaction(await build([await listingApproval()]), LISTING_EXPECTED);
    expect(none.depositLamports).toBe(0n);
  });

  it("may come from an approver on the roster as well as from the marketplace itself", async () => {
    const checked = await checkApprovalTransaction(
      await build([await taskApproval({ roster: true })]),
      EXPECTED,
    );
    expect(checked.depositLamports).toBe(0n);
  });

  it("is told apart by what it approves", async () => {
    const wire = await honestListing();
    // A service's approval is not one of a job.
    expect(await refused(wire)).toMatch(/pays its deposit by a transfer/);
    expect(await refused(await build([await listingApproval()]))).toMatch(/something else/);
    // And a job's approval is not one of a service.
    expect(await refused(await honest(), LISTING_EXPECTED)).toMatch(/something else/);
  });

  it("gets the payer's signature only after it passed", async () => {
    const chain = { getMinimumBalanceForRentExemption: async () => DEPOSIT, readRawAccount: async () => null } as unknown as Chain;
    const payment = { transaction: await honest(), moderator: approver.address };

    const ready = await signApproval(chain, payer, payment, TARGET);

    expect(ready.depositLamports).toBe(0n);
    for (const signer of [payer, approver] as KeyPairSigner[]) {
      const signature = ready.transaction.signatures[signer.address];
      expect(signature).toBeInstanceOf(Uint8Array);
      expect(
        await verifySignature(signer.keyPair.publicKey, signature!, ready.transaction.messageBytes),
      ).toBe(true);
    }

    // One lamport above what the chain says the record costs: not signed.
    const greedy = {
      transaction: await build([pay(DEPOSIT + 1n), await listingApproval()]),
      moderator: approver.address,
    };
    await expect(signApproval(chain, payer, greedy, LISTING_TARGET)).rejects.toMatchObject({ code: "NETWORK" });
    // A job's approval that also asks for a transfer: not signed either.
    const old = { transaction: await build([pay(DEPOSIT), await taskApproval()]), moderator: approver.address };
    await expect(signApproval(chain, payer, old, TARGET)).rejects.toMatchObject({ code: "NETWORK" });
  });

  it("for a service whose record exists, costs the network fee and no deposit", async () => {
    const [record] = await findListingModerationPda({ listing: LISTING, jobSpecHash: HASH, moderator: approver.address });
    const held = (owner: Address) => ({
      getMinimumBalanceForRentExemption: async () => DEPOSIT,
      readRawAccount: async (account: Address) => account === record ? { data: new Uint8Array(8), owner, lamports: DEPOSIT } : null,
    }) as unknown as Chain;
    const renewal = { transaction: await build([await listingApproval()]), moderator: approver.address };
    const deposit = { transaction: await honestListing(), moderator: approver.address };
    expect(await signApproval(held(AGENC_COORDINATION_PROGRAM_ADDRESS), payer, renewal, LISTING_TARGET))
      .toMatchObject({ depositLamports: 0n, feeLamports: APPROVAL_FEE_LAMPORTS });
    await expect(signApproval(held(AGENC_COORDINATION_PROGRAM_ADDRESS), payer, deposit, LISTING_TARGET))
      .rejects.toMatchObject({ code: "NETWORK", cause: { message: expect.stringMatching(/above the deposit of 0/) } });
    // Money sent to the address in advance does not make it a record.
    expect((await signApproval(held(SYSTEM_PROGRAM_ADDRESS), payer, deposit, LISTING_TARGET)).depositLamports).toBe(DEPOSIT);
  });

  it("never runs out, or lasts a week or longer", async () => {
    const now = 1_800_000_000;
    const week = BigInt(now + 7 * 86_400);
    const clusterTime = vi.fn(async () => now);
    for (const [expected, approval] of [
      [EXPECTED, (expiresAt: bigint) => taskApproval({ expiresAt })],
      [LISTING_EXPECTED, listingApproval],
    ] as const) {
      await checkApprovalTransaction(await build([await approval(0n)]), { ...expected, clusterTime });
      expect(clusterTime).not.toHaveBeenCalled();
      await checkApprovalTransaction(await build([await approval(week)]), { ...expected, clusterTime });
      for (const early of [BigInt(now) + 1n, week - 1n, 1n])
        expect(await refused(await build([await approval(early)]), { ...expected, clusterTime })).toMatch(/runs out too soon/);
      // Without the chain's clock nobody can tell.
      expect(await refused(await build([await approval(week)]), expected)).toMatch(/runs out too soon/);
      clusterTime.mockClear();
    }
  });

  it("is not signed while the marketplace program is on another revision", async () => {
    const chain = {
      getMinimumBalanceForRentExemption: async () => DEPOSIT,
      assertSigningRevision: async () => {
        throw revisionRefusal(8)!;
      },
    } as unknown as Chain;
    const payment = { transaction: await honest(), moderator: approver.address };
    await expect(signApproval(chain, payer, payment, TARGET)).rejects.toMatchObject({
      code: "NOT_AVAILABLE",
      retryable: true,
      message: expect.stringMatching(/still on revision 8.*only for revision 9\. Nothing was signed\./),
    });
  });

  it("costs its deposit and the fee of two signatures", async () => {
    const asked: number[] = [];
    const chain = {
      getMinimumBalanceForRentExemption: async (space: number) => {
        asked.push(space);
        return DEPOSIT;
      },
    } as unknown as Chain;
    expect(APPROVAL_FEE_LAMPORTS).toBe(10_000n);
    expect(await approvalCost(chain, "task")).toBe(DEPOSIT + 10_000n);
    expect(await approvalCost(chain, "listing")).toBe(DEPOSIT + 10_000n);
    expect(asked).toEqual([getTaskModerationSize(), getListingModerationSize()]);
  });
});

describe("priced moderator payments", () => {
  const sized = { computeUnitLimit: 96_002, computeUnitPrice: 25_000n, unitsConsumed: 80_001n };
  const limit = getSetComputeUnitLimitInstruction(sized.computeUnitLimit);
  const price = getSetComputeUnitPriceInstruction(sized.computeUnitPrice);
  const measure = vi.fn(async () => sized);
  const priced = { ...EXPECTED, computeBudgetFor: measure };

  it("requests a sample for the payer, moderator and record and reserves one priority fee per transaction", async () => {
    const unitPriceFor = vi.fn(async () => 25_000n);
    const chain = { unitPriceFor, computeBudgetFor: measure, transferFeeLamports: 55_000n } as unknown as Chain;
    const services = { trustedModerators: async () => [approver.address] } as MarketServices;
    const [record] = await findTaskModerationPda({ task: TASK, jobSpecHash: HASH, moderator: approver.address });
    const budget = await quoteModerationBudget(chain, services, payer.address, TARGET);
    expect(unitPriceFor).toHaveBeenCalledWith([payer.address, approver.address, record]);
    expect(budget?.request).toEqual({ computeUnitPriceMicroLamports: "25000", maxPriorityFeeLamports: "50000", marginPercent: 20 });
    expect(approvalFeeLimit(chain)).toBe(60_000n);
    expect(jobNetworkFees(chain)).toBe(280_000n);
  });

  it.each(["task", "listing"] as const)("checks the %s body and both signed budget instructions", async kind => {
    const body = kind === "task" ? [await taskApproval()] : [pay(DEPOSIT), await listingApproval()];
    const wire = await build([limit, price, ...body]);
    const checked = await checkApprovalTransaction(wire, { ...(kind === "task" ? EXPECTED : LISTING_EXPECTED), computeBudgetFor: measure });
    expect(checked.feeLamports).toBe(12_401n);
    expect(measure).toHaveBeenLastCalledWith(payer.address, body.map(ix => expect.objectContaining({ data: ix.data })));
    expect(getTransactionEncoder().encode(checked.transaction)).toEqual(wire);
  });

  it.each([
    { maximumFee: 60_000n, price: 25_000n, expectedFee: 12_401n },
    { maximumFee: 10_000n, price: 0n, expectedFee: 10_000n },
  ])("holds the moderator to the funded job fee of $maximumFee lamports and the measured units", async row => {
    const calls: string[] = [];
    const transport: RpcTransport = async ({ payload }) => {
      const { method, id } = payload as { method: string; id: string };
      calls.push(method);
      if (method === "getRecentPrioritizationFees") return { jsonrpc: "2.0", id, result: [{ slot: 1, prioritizationFee: 25_000 }] } as never;
      if (method === "simulateTransaction") return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: { err: null, unitsConsumed: 96_002 } } } as never;
      throw new Error("Unexpected RPC " + method);
    };
    const chain = createRpcChain({ network: "mainnet", rpcUrl: "https://rpc.invalid", transport });
    const budget = await quoteModerationBudget(chain, { trustedModerators: async () => [approver.address] } as MarketServices, payer.address, TARGET, row.maximumFee);
    expect(budget!.request.maxPriorityFeeLamports).toBe(String(row.maximumFee - APPROVAL_FEE_LAMPORTS));
    const wire = await build([limit, getSetComputeUnitPriceInstruction(row.price), await taskApproval()]);
    const result = await feeQuote.run({ prices: budget!.prices }, () =>
      checkApprovalTransaction(wire, { ...EXPECTED, maximumFee: row.maximumFee, computeBudgetFor: chain.computeBudgetFor! }));
    expect(result.feeLamports).toBe(row.expectedFee);
    expect(calls).toEqual(["getRecentPrioritizationFees", "simulateTransaction"]);
    const short = await build([getSetComputeUnitLimitInstruction(96_001), getSetComputeUnitPriceInstruction(row.price), await taskApproval()]);
    await expect(checkApprovalTransaction(short, { ...EXPECTED, maximumFee: row.maximumFee, computeBudgetFor: chain.computeBudgetFor! }))
      .rejects.toThrow(/compute limit/);
  });

  it("checks the moderator signature on the final message before sizing it", async () => {
    const wire = await build([limit, price, await taskApproval()]);
    // The shortvec and the empty payer signature precede the moderator signature.
    wire[1 + 64] = wire[1 + 64]! ^ 1;
    const measure = vi.fn();
    expect(await refused(wire, { ...EXPECTED, computeBudgetFor: measure })).toMatch(/approver signature is invalid/);
    expect(measure).not.toHaveBeenCalled();
  });

  it("requires the same write locks as the moderation fee sample", async () => {
    const body = await taskApproval();
    const accounts = body.accounts!.map((meta, index) => index === 1 ? { ...meta, role: AccountRole.WRITABLE } : meta);
    const wire = await build([limit, price, { ...body, accounts }]);
    const measure = vi.fn();
    expect(await refused(wire, { ...EXPECTED, computeBudgetFor: measure })).toMatch(/different writable accounts/);
    expect(measure).not.toHaveBeenCalled();
  });

  it("accepts a measured approval that fits and withholds undersized or over-cap payments", async () => {
    const body = await taskApproval();
    await expect(checkApprovalTransaction(await build([body]), priced)).rejects.toThrow(/must include/);
    await expect(checkApprovalTransaction(await build([limit, getSetComputeUnitPriceInstruction(24_999n), body]), priced))
      .resolves.toBeDefined();
    for (const units of [80_001, 97_000])
      await expect(checkApprovalTransaction(await build([getSetComputeUnitLimitInstruction(units), price, body]), priced))
        .resolves.toBeDefined();
    await expect(checkApprovalTransaction(await build([getSetComputeUnitLimitInstruction(80_000), price, body]), priced))
      .rejects.toThrow(/compute limit/);
    await expect(checkApprovalTransaction(await build([limit, getSetComputeUnitPriceInstruction(999_999n), body]), priced))
      .rejects.toThrow(/cannot be trusted/);
    await expect(checkApprovalTransaction(await build([limit, price, price, body]), priced)).rejects.toThrow(/cannot be trusted/);
    const chain = { computeBudgetFor: measure, getMinimumBalanceForRentExemption: async () => DEPOSIT } as unknown as Chain;
    await expect(signApproval(chain, payer, { transaction: await build([limit, price, body]), moderator: approver.address },
      TARGET, APPROVAL_FEE_LAMPORTS)).rejects.toThrow(/exceeds the approved fee/);
  });
});

describe("an approval this wallet refuses to sign", () => {
  it("pays a job's deposit to the approver by a transfer, as before revision 9", async () => {
    expect(await refused(await build([pay(DEPOSIT), await taskApproval()]))).toMatch(
      /pays its deposit by a transfer/,
    );
  });

  it("has somebody else pay a job record's rent", async () => {
    // The approver itself, or a stranger, as the rent payer.
    expect(await refused(await build([await taskApproval({ rentPayer: approver })]))).toMatch(
      /something else|signers/,
    );
    const stranger = await generateKeyPairSigner();
    expect(await refused(await build([await taskApproval({ rentPayer: stranger })]))).toMatch(
      /signers/,
    );
  });

  it("takes more than the record's deposit", async () => {
    expect(
      await refused(await build([pay(DEPOSIT + 1n), await listingApproval()]), LISTING_EXPECTED),
    ).toMatch(/above the deposit/);
    expect(
      await refused(await build([pay(1_000_000_000n), await listingApproval()]), LISTING_EXPECTED),
    ).toMatch(/above the deposit/);
  });

  it("pays somebody other than the approver", async () => {
    expect(
      await refused(await build([pay(DEPOSIT, THIEF), await listingApproval()]), LISTING_EXPECTED),
    ).toMatch(/not from the payer to the approver/);
  });

  it("holds a second payment, in any place", async () => {
    const approval = await listingApproval();
    for (const steps of [
      [pay(DEPOSIT), pay(1_000_000_000n, THIEF), approval],
      [pay(DEPOSIT), approval, pay(1_000_000_000n, THIEF)],
      [pay(1_000_000_000n, THIEF), pay(DEPOSIT), approval],
    ]) {
      expect(await refused(await build(steps), LISTING_EXPECTED)).toMatch(/wrong number of steps/);
    }
    // Two steps signed by both, but the approver takes the deposit and
    // records nothing.
    const pocket = transferInstruction(approver, THIEF, 1n);
    expect(await refused(await build([pay(DEPOSIT), pocket]), LISTING_EXPECTED)).toMatch(
      /not the marketplace's/,
    );
    // Any payment next to a job's approval.
    expect(await refused(await build([await taskApproval(), pay(1n, THIEF)]))).toMatch(
      /pays its deposit by a transfer/,
    );
  });

  it("bids up the network fee at the payer's cost", async () => {
    const price = new Uint8Array(9);
    price[0] = 3; // ComputeBudget: SetComputeUnitPrice
    new DataView(price.buffer).setBigUint64(1, 1_000_000_000_000n, true);
    const bid: Instruction = {
      programAddress: address("ComputeBudget111111111111111111111111111111"),
      accounts: [],
      data: price,
    };
    expect(await refused(await build([bid, await taskApproval()]))).toMatch(/by a transfer/);
    expect(
      await refused(await build([bid, pay(DEPOSIT), await listingApproval()]), LISTING_EXPECTED),
    ).toMatch(/wrong number of steps/);
    expect(await refused(await build([bid, await listingApproval()]), LISTING_EXPECTED)).toMatch(
      /not a transfer/,
    );
  });

  it("uses the payer's key for anything but a plain transfer", async () => {
    // Twelve bytes like a transfer, but "allocate" on the payer's own account.
    const data = new Uint8Array(12);
    const view = new DataView(data.buffer);
    view.setUint32(0, 9, true);
    view.setBigUint64(4, DEPOSIT, true);
    const other: Instruction = {
      programAddress: SYSTEM_PROGRAM_ADDRESS,
      accounts: [
        { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payerSlot } as never,
        { address: approver.address, role: AccountRole.WRITABLE },
      ],
      data,
    };
    expect(await refused(await build([other, await listingApproval()]), LISTING_EXPECTED)).toMatch(
      /not a plain transfer/,
    );

    // "Assign": hand the payer's account to another program.
    const assign = new Uint8Array(36);
    new DataView(assign.buffer).setUint32(0, 1, true);
    expect(
      await refused(await build([{ ...other, data: assign }, await listingApproval()]), LISTING_EXPECTED),
    ).toMatch(/malformed/);
  });

  it("runs the transfer the other way round", async () => {
    const back = transferInstruction(approver, payer.address, DEPOSIT);
    expect(await refused(await build([back, await listingApproval()]), LISTING_EXPECTED)).toMatch(
      /not from the payer to the approver/,
    );
  });

  it("approves something other than what was asked for", async () => {
    expect(await refused(await build([await taskApproval({ task: fill(8) })]))).toMatch(/something else/);
    expect(
      await refused(await build([await taskApproval({ hash: new Uint8Array(32).fill(0xcd) })])),
    ).toMatch(/something else/);
    // A verdict that does not pass the words is worth nothing to the payer.
    for (const status of [1, 2, 3]) {
      expect(await refused(await build([await taskApproval({ status })]))).toMatch(
        /does not pass the words/,
      );
    }
  });

  it("calls a different program, or a different instruction of the marketplace's", async () => {
    const approval = await taskApproval();
    expect(await refused(await build([{ ...approval, programAddress: fill(6) }]))).toMatch(
      /not the marketplace's/,
    );

    const data = Uint8Array.from(approval.data!);
    data[0] = (data[0]! + 1) % 256;
    expect(await refused(await build([{ ...approval, data }]))).toMatch(/not an approval/);
    expect(await refused(await build([{ ...approval, data: data.subarray(0, 40) }]))).toMatch(/malformed/);
  });

  it("brings the payer, or anyone else, into the approval", async () => {
    const approval = await taskApproval();
    const accounts = [...approval.accounts!];
    const withPayer = {
      ...approval,
      accounts: [...accounts, { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payerSlot } as never],
    };
    expect(await refused(await build([withPayer]))).toMatch(/something else/);

    // In the one place that is allowed to vary.
    const swapped = [...accounts];
    swapped[4] = { address: payer.address, role: AccountRole.READONLY };
    expect(await refused(await build([{ ...approval, accounts: swapped }]))).toMatch(/something else/);

    const stranger = await generateKeyPairSigner();
    const third = {
      ...approval,
      accounts: [...accounts, { address: stranger.address, role: AccountRole.READONLY_SIGNER, signer: stranger } as never],
    };
    expect(await refused(await build([third]))).toMatch(/wrong number of signers/);

    // A service's approval still takes no part of the payer's.
    const listing = await listingApproval();
    const listingWithPayer = {
      ...listing,
      accounts: [
        ...listing.accounts!,
        { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payerSlot } as never,
      ],
    };
    expect(await refused(await build([pay(DEPOSIT), listingWithPayer]), LISTING_EXPECTED)).toMatch(
      /something else/,
    );
  });

  it("is paid for, or signed, by the wrong party", async () => {
    // Somebody else as the fee payer.
    const stranger = await generateKeyPairSigner();
    expect(await refused(await build([await taskApproval()], { feePayer: stranger }))).toMatch(
      /wrong number of signers/,
    );
    // The approver pays the fee and the wallet is second.
    expect(await refused(await build([await taskApproval()], { feePayer: approver }))).toMatch(
      /somebody else pays/,
    );
    // An approval by an approver other than the one this wallet was told of.
    const other = await generateKeyPairSigner();
    expect(await refused(await build([await taskApproval({ moderator: other })]))).toMatch(
      /somebody else signs/,
    );
    // The approver named itself as the payer.
    expect(await refused(await honest(), { ...EXPECTED, payer: approver.address })).toMatch(
      /the payer is the approver/,
    );
  });

  it("checks the moderator signature before using the payer key", async () => {
    const wire = await honest();
    // Two 64-byte signature slots follow the compact signature count.
    wire[65] = wire[65]! ^ 1;
    expect(await refused(wire)).toMatch(/approver signature is invalid/);
    const unusedPayer: KeyPairSigner = { ...payer, get keyPair(): never { throw new Error("payer used"); } };
    const chain = { getMinimumBalanceForRentExemption: async () => DEPOSIT } as unknown as Chain;
    await expect(signApproval(chain, unusedPayer,
      { transaction: wire, moderator: approver.address }, TARGET)).rejects.toMatchObject({ code: "NETWORK" });
  });

  it("was not signed by the approver", async () => {
    const unsigned = await build([await taskApproval({ moderator: createNoopSigner(approver.address) })]);
    expect(await refused(unsigned)).toMatch(/has not signed/);
  });

  it("hides accounts in a lookup table", async () => {
    const approval = await taskApproval();
    const hidden = await build([approval], {
      lookups: { [fill(9)]: [TASK, approval.accounts![0]!.address] },
    });
    expect(await refused(hidden)).toMatch(/lookup tables/);
  });

  it("is in the old format, has bytes after its end, or is not a transaction", async () => {
    expect(await refused(await build([await taskApproval()], { version: "legacy" }))).toMatch(/version 0/);

    const wire = await honest();
    const longer = new Uint8Array(wire.length + 2);
    longer.set(wire);
    longer.set([0, 0], wire.length);
    expect(await refused(longer)).toMatch(/more than was read/);

    expect(await refused(new Uint8Array())).toMatch(/size/);
    expect(await refused(new Uint8Array(1233))).toMatch(/size/);
    expect(await refused(Uint8Array.from({ length: 200 }, (_, index) => index))).toMatch(
      /does not decode|version 0|more than was read|signers/,
    );
    expect(await refused(wire.subarray(0, wire.length - 9))).toMatch(
      /does not decode|more than was read|malformed|something else|steps/,
    );
  });
});

it("never pays to overwrite a service approval with the same or an earlier end", async () => {
  const end = Date.parse("2027-01-30T11:45:25Z") / 1000;
  const expected = { ...LISTING_EXPECTED, target: { ...LISTING_TARGET, renewAfter: end },
    clusterTime: async () => end - 14 * 86400 };
  for (const expiry of [0n, BigInt(end), BigInt(end - 1)])
    await refused(await build([await listingApproval(expiry)]), expected);
  await expect(checkApprovalTransaction(await build([await listingApproval(BigInt(end + 1))]), expected))
    .resolves.toMatchObject({ depositLamports: 0n });
});
