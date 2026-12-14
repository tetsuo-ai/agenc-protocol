import { expect, it, vi } from "vitest";
import {
  address,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getTransactionEncoder,
  lamports,
  type Address,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import {
  getCreateLookupTableInstructionAsync,
  getExtendLookupTableInstruction,
  getFreezeLookupTableInstruction,
} from "@solana-program/address-lookup-table";
import {
  AgencCoordinationInstruction,
  CLASSIC_TOKEN_PROGRAM,
  createMarketplaceClient,
  facade,
  findAgentPda,
  findClaimPda,
  findDisputePda,
  findDisputeResolverPda,
  findEscrowPda,
  findHireRecordPda,
  findTaskPda,
  findTaskSubmissionPda,
  findTaskValidationConfigPda,
  findWorkerStatsPda,
  getRewardMintEncoder,
  identifyAgencCoordinationInstruction,
  SURFACE_REVISION_OFFSET,
  type Transport,
} from "../src/index.js";
import { createLiteSvmTransport } from "../src/testing/litesvm-transport.js";
import {
  accountData,
  freshSvm,
  fundedSigner,
  PROGRAM,
  seedModerationConfig,
  seedProtocolConfig,
  send,
} from "./harness.js";

const hash = (n: number) => new Uint8Array(32).fill(n);
const uri = (size = 64) => "agenc://job-spec/sha256/".padEnd(size, "a");
const rewardAmount = 2_000_000n;
const moderation = {
  status: 0,
  riskScore: 0,
  categoryMask: 0n,
  policyHash: hash(1),
  scannerHash: hash(2),
  expiresAt: 0n,
};

async function world(label: string, shared = false, defaultBudget = false) {
  const svm = freshSvm();
  const fund = () => fundedSigner(svm);
  const admin = await fund(),
    moderator = await fund(),
    buyer = await fund(),
    worker = await fund();
  const authority = shared ? admin : await fund(),
    other = await fund();
  const multisigSigners = [authority, other];
  const multisigOwners = [authority.address, other.address, shared ? (await fund()).address : admin.address];
  const treasury = admin.address;
  const protocol = await seedProtocolConfig(svm, treasury, { multisigOwners, multisigThreshold: 2 });
  const config = svm.getAccount(protocol);
  if (!config.exists) throw Error();
  const stamp = Buffer.from(config.data);
  stamp.writeUInt16LE(9, SURFACE_REVISION_OFFSET);
  svm.setAccount({ ...config, data: stamp });
  await seedModerationConfig(svm, treasury, moderator.address);
  const mint = (await fund()).address;
  const tokenProgram = address(CLASSIC_TOKEN_PROGRAM);
  const ata = (owner: Address) => facade.rewardAta(owner, mint);
  const operator = (await fund()).address,
    referrer = (await fund()).address;
  function seed(key: Address, data: Uint8Array, programAddress: Address = tokenProgram) {
    const space = BigInt(data.length);
    svm.setAccount({
      address: key,
      programAddress,
      data,
      space,
      executable: false,
      lamports: lamports(svm.minimumBalanceForRentExemption(space)),
    });
  }
  const bytes = Buffer.alloc(82);
  bytes.writeBigUInt64LE(100_000_000n, 36);
  bytes.set([6, 1], 44);
  seed(mint, bytes);
  const [entry, bump] = await facade.findRewardMintPda(mint);
  seed(
    entry,
    Uint8Array.from(
      getRewardMintEncoder().encode({
        mint,
        bump,
        decimals: 6,
        enabled: true,
        minReward: 1_000_000n,
        minDeposit: 300_000n,
        minBond: 600_000n,
      }),
    ),
    PROGRAM,
  );
  async function balance(owner: Address) {
    return Buffer.from(accountData(svm, await ata(owner))!).readBigUInt64LE(64);
  }
  async function tokens(owner: Address, amount = 0n) {
    const data = Buffer.alloc(165);
    data.set(getAddressEncoder().encode(mint));
    data.set(getAddressEncoder().encode(owner), 32);
    data.writeBigUInt64LE(amount, 64);
    data[108] = 1;
    seed(await ata(owner), data);
  }
  await tokens(buyer.address, 10_000_000n);
  await tokens(worker.address, 1_000_000n);
  for (const owner of [treasury, operator, referrer]) await tokens(owner);
  const rewardToken = {
    mint,
    readAccount: async (key: Address) => {
      const a = svm.getAccount(key);
      return a.exists ? { owner: a.programAddress, data: Uint8Array.from(a.data) } : null;
    },
  };

  const addresses = [
    protocol,
    address("11111111111111111111111111111111"),
    tokenProgram,
    mint,
    treasury,
    await ata(treasury),
  ];
  const create = await getCreateLookupTableInstructionAsync({
    authority: admin.address,
    payer: admin,
    recentSlot: svm.getSlotHashes()[0].slot,
  });
  const table = create.accounts[0].address;
  await send(svm, admin, [
    create,
    getExtendLookupTableInstruction({ address: table, authority: admin, payer: admin, addresses }),
    getFreezeLookupTableInstruction({ address: table, authority: admin }),
  ]);
  svm.warpToSlot(svm.getClock().slot + 1n);
  const base = createLiteSvmTransport(svm);
  const execute = vi.spyOn(svm, "sendTransaction");
  let probe: Transaction | undefined, used: bigint | undefined;
  const transport: Transport = {
    ...base,
    async simulateTransaction(tx) {
      const result = await base.simulateTransaction!(tx);
      if (result.err) throw Error(String(result.err) + "\n" + result.logs?.join("\n"));
      probe = tx;
      used = result.unitsConsumed;
      return result;
    },
    async sendAndConfirm(tx, guard) {
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (msg.version !== 0) throw Error();
      const last = msg.instructions.at(-1)!;
      const name = AgencCoordinationInstruction[identifyAgencCoordinationInstruction(last.data!)];
      const wire = getTransactionEncoder().encode(tx).length;
      const lookups = msg.addressTableLookups ?? [];
      const keys = [
        ...msg.staticAccounts,
        ...lookups.flatMap((l) => l.writableIndexes.map((i) => addresses[i])),
        ...lookups.flatMap((l) => l.readonlyIndexes.map((i) => addresses[i])),
      ];
      const sum = () => keys.reduce((n, k) => n + (svm.getBalance(k) ?? 0n), 0n);
      const before = sum();
      const result = await base.sendAndConfirm(tx, guard);
      const fee = before - sum();
      const meta = execute.mock.results.at(-1)!.value;
      const consumed = meta.computeUnitsConsumed();
      if (
        ![
          "RegisterAgent",
          "RecordTaskModeration",
          "SetTaskJobSpec",
          "RecordListingModeration",
          "RejectAndFreeze",
          "ConfigureTaskValidation",
          "AssignDisputeResolver",
        ].includes(name)
      )
        expect(probe, name).toBeDefined();
      if (probe) {
        expect(probe.messageBytes).toEqual(tx.messageBytes);
        expect(Object.keys(probe.signatures)).toEqual(Object.keys(tx.signatures));
        expect(used).toBe(consumed);
        expect(wire).toBeLessThanOrEqual(1172);
        expect(lookups.length).toBeLessThanOrEqual(1);
        if (lookups.length) {
          expect(lookups[0].lookupTableAddress).toBe(table);
          expect(wire + 31 * (keys.length - msg.staticAccounts.length) - 34).toBeGreaterThan(1172);
        }
        expect(keys.length).toBe(new Set(keys).size);
        const limit = Buffer.from(msg.instructions[0].data!).readUInt32LE(1);
        const price = defaultBudget ? 0n : Buffer.from(msg.instructions[1].data!).readBigUInt64LE(1);
        expect(limit).toBe(defaultBudget ? 600_000 : 350_000);
        expect(msg.instructions).toHaveLength(defaultBudget ? 2 : 3);
        expect(fee).toBe(5000n * BigInt(msg.header.numSignerAccounts) + (defaultBudget ? 0n : 350n));
        if (process.env.AGENC_USDC_CU)
          console.log(
            "CLIENT",
            label,
            name,
            wire,
            msg.header.numSignerAccounts,
            msg.instructions.length,
            limit,
            String(price),
            String(used),
            String(consumed),
            String(fee),
            keys.length - msg.staticAccounts.length,
          );
      }
      probe = undefined;
      return result;
    },
  };
  const client = (signer: KeyPairSigner) =>
    createMarketplaceClient({
      signer,
      transport,
      ...(!defaultBudget && { computeUnitLimit: 350_000, computeUnitPrice: 1000n }),
      rewardLookupTable: { address: table, mint },
    });
  async function register(signer: KeyPairSigner, n: number) {
    const agentId = hash(n);
    await client(signer).registerAgent({
      authority: signer,
      agentId,
      capabilities: 1n,
      endpoint: "https://example.test/agent",
      metadataUri: null,
      stakeAmount: 0n,
    });
    return (await findAgentPda({ agentId }))[0];
  }
  const providerAgent = await register(worker, 11);
  const buyerAgent = await register(buyer, 12);
  async function job(id: number) {
    const taskId = hash(id),
      jobSpecHash = hash(id + 1),
      creator = buyer.address;
    const [task] = await findTaskPda({ creator, taskId });
    const [claim] = await findClaimPda({ task, bidder: providerAgent });
    const [hireRecord] = await findHireRecordPda({ task });
    const payees = {
      task,
      claim,
      creator,
      worker: providerAgent,
      workerAuthority: worker.address,
      treasury,
      hireRecord,
      rewardToken,
    };
    const request = {
      taskId,
      requiredCapabilities: 1n,
      description: new Uint8Array(64).fill(3, 0, 32),
      rewardAmount,
      deadline: svm.getClock().unixTimestamp + 3600n,
      minReputation: 0,
      creator: buyer,
      rewardToken,
    };
    async function publish() {
      await client(moderator).send([
        await facade.recordTaskModeration({ ...moderation, task, moderator, jobSpecHash }),
      ]);
      await client(buyer).setTaskJobSpec({
        task,
        creator: buyer,
        jobSpecHash,
        jobSpecUri: uri(256),
        moderator: moderator.address,
      });
    }
    async function take(signer = worker, agent = providerAgent, parentTask?: Address) {
      await client(signer).claimTaskWithJobSpec({
        task,
        worker: agent,
        authority: signer,
        jobSpecHash,
        rewardToken,
        parentTask,
      });
      return {
        claim: (await findClaimPda({ task, bidder: agent }))[0],
        workerAgent: agent,
        workerAuthority: signer.address,
      };
    }
    async function submit() {
      await client(worker).submitTaskResult({
        task,
        worker: providerAgent,
        authority: worker,
        rewardToken,
        proofHash: hash(50),
        resultData: new Uint8Array(64).fill(9),
      });
    }
    async function hire(humanless: boolean) {
      const listingId = hash(80),
        listingSpecHash = hash(81);
      await client(worker).createServiceListing({
        authority: worker,
        providerAgent,
        listingId,
        name: hash(1),
        category: hash(2),
        tags: new Uint8Array(64).fill(3),
        specHash: listingSpecHash,
        specUri: uri(label === "default" ? 256 : 64),
        price: rewardAmount,
        priceMint: mint,
        requiredCapabilities: 1n,
        defaultDeadlineSecs: 3600n,
        maxOpenJobs: 2,
        operator,
        operatorFeeBps: 100,
        rewardToken,
      });
      const [listing] = await facade.findListingPda({ providerAgent, listingId });
      await client(moderator).send([
        await facade.recordListingModeration({
          ...moderation,
          listing,
          moderator,
          jobSpecHash: listingSpecHash,
        }),
      ]);
      const input = {
        creator: buyer,
        listing,
        providerAgent,
        taskId,
        expectedPrice: rewardAmount,
        expectedVersion: 1n,
        reviewWindowSecs: 3600n,
        listingSpecHash,
        taskJobSpecHash: jobSpecHash,
        moderator: moderator.address,
        referrer,
        referrerFeeBps: 50,
        rewardToken,
      };
      if (humanless) await client(buyer).hireFromListingHumanless(input);
      else await client(buyer).hireFromListing({ ...input, authority: buyer, creatorAgent: buyerAgent });
    }
    async function direct(maxWorkers = 1, parentTask?: Address, referral = false) {
      const input = {
        ...request,
        authority: buyer,
        creatorAgent: buyerAgent,
        maxWorkers,
        taskType: maxWorkers > 1 ? 1 : 0,
        constraintHash: null,
        rewardMintArg: mint,
      };
      if (parentTask)
        await client(buyer).send([
          await facade.createDependentTask({ ...input, parentTask, dependencyType: 3 }),
        ]);
      else
        await client(buyer).send([
          await facade.createTask({ ...input, ...(referral && { referrer, referrerFeeBps: 50 }) }),
        ]);
    }
    return { taskId, task, claim, request, hireRecord, payees, publish, take, submit, hire, direct };
  }
  function advance(seconds: bigint) {
    const clock = svm.getClock();
    clock.unixTimestamp += seconds;
    svm.setClock(clock);
    svm.expireBlockhash();
  }
  return {
    svm,
    client,
    fund,
    admin,
    buyer,
    worker,
    providerAgent,
    authority,
    operator,
    referrer,
    treasury,
    multisigOwners,
    multisigSigners,
    rewardToken,
    register,
    buyerAgent,
    tokens,
    balance,
    job,
    advance,
    execute,
  };
}

it.each(["accept", "auto", "worker", "default", "shared", "shared-refund", "refund", "expire"])(
  "settles a two-fee token hire via %s",
  async (exit) => {
    const w = await world(exit, exit.startsWith("shared"), exit === "default");
    const { client, buyer, worker, providerAgent, authority, multisigSigners, rewardToken } = w;
    const { task, payees, hire, publish, take, submit } = await w.job(30);
    await hire(exit === "auto" || exit.endsWith("refund"));
    await publish();
    await take();
    await submit();
    if (exit === "accept") await client(buyer).acceptTaskResult({ ...payees, creator: buyer });
    else if (exit === "auto") {
      w.advance(3601n);
      await client(authority).autoAcceptTaskResult({ ...payees, authority });
    } else {
      await client(buyer).rejectAndFreeze({
        task,
        worker: providerAgent,
        creator: buyer,
        rejectionHash: hash(44),
      });
      await client(worker).disputeRejection({
        task,
        worker: providerAgent,
        creator: buyer.address,
        authority: worker,
        evidenceHash: hash(45),
        evidenceUri: uri(256),
        rewardToken,
      });
      if (exit === "expire") {
        w.advance(259201n);
        await client(authority).expireRejectFrozen({ ...payees, authority });
      } else {
        const ruling = {
          ...payees,
          authority,
          multisigSigners,
          approveCompletion: !exit.endsWith("refund"),
          rationaleHash: hash(46),
          rationaleUri: uri(),
        };
        const calls = w.execute.mock.calls.length;
        await expect(
          client(authority).resolveRejectFrozen({ ...ruling, rationaleUri: uri(128) }),
        ).rejects.toThrow(/1172/);
        expect(w.execute.mock.calls.length).toBe(calls);
        await client(authority).resolveRejectFrozen(ruling);
      }
    }
    if (exit.endsWith("refund") || exit === "expire")
      expect(await w.balance(buyer.address)).toBe(exit.endsWith("refund") ? 10_600_000n : 10_000_000n);
    else {
      expect(await w.balance(w.operator)).toBe(20_000n);
      expect(await w.balance(w.referrer)).toBe(10_000n);
      expect((await w.balance(worker.address)) + (await w.balance(w.treasury))).toBe(2_970_000n);
    }
    expect(accountData(w.svm, (await facade.findTokenLedgerPda(task))[0])).toBeNull();
  },
);

it.each(["parent", "records", "plain"])("cancels four live worker claims with %s", async (variant) => {
  const w = await world(variant);
  const { client, buyer, worker, providerAgent, buyerAgent, rewardToken, treasury } = w;
  let parentTask: Address | undefined;
  if (variant === "parent") {
    const parent = await w.job(40);
    parentTask = parent.task;
    await parent.direct();
    await parent.publish();
    await parent.take();
    await client(worker).send([
      await facade.completeTask({
        task: parentTask,
        authority: worker,
        creator: buyer.address,
        worker: providerAgent,
        treasury,
        hireRecord: parent.hireRecord,
        rewardToken,
        proofHash: hash(50),
        resultData: new Uint8Array(64).fill(7),
      }),
    ]);
  }
  const { task, direct, publish, take } = await w.job(60);
  const before = await w.balance(buyer.address);
  await direct(4, parentTask);
  await publish();
  const workerAccounts = [await take(worker, providerAgent, parentTask)];
  for (let i = 1; i < 4; i++) {
    const peer = await w.fund();
    await w.tokens(peer.address, 300_000n);
    workerAccounts.push(await take(peer, await w.register(peer, 12 + i), parentTask));
  }
  w.advance(3601n);
  await client(buyer).cancelTask({
    task,
    authority: buyer,
    rewardToken,
    workerBondAuthority: worker.address,
    workerAccounts,
    ...(parentTask && { dependencyParent: parentTask }),
    ...(variant !== "plain" && {
      creatorAgent: buyerAgent,
      agentStats: (await findWorkerStatsPda({ worker: buyerAgent }))[0],
    }),
  });
  expect(await w.balance(buyer.address)).toBe(before + 4n * 300_000n);
  for (const { claim } of workerAccounts) expect(accountData(w.svm, claim)).toBeNull();
});

it.each(["multisig", "multisig-referrer", "resolver", "resolver-referrer"])(
  "settles a worker dispute via %s",
  async (variant) => {
    const w = await world(variant);
    const { client, buyer, worker, providerAgent, rewardToken, authority, multisigOwners, multisigSigners } =
      w;
    const { task, taskId, claim, hireRecord, direct, publish, take, submit } = await w.job(30);
    const referral = variant.endsWith("-referrer");
    await direct(2, undefined, referral);
    await client(buyer).send([
      await facade.configureTaskValidation({
        task,
        creator: buyer,
        hireRecord,
        mode: 1,
        reviewWindowSecs: 3600n,
        validatorQuorum: 0,
        attestor: null,
      }),
    ]);
    await publish();
    await take();
    await submit();
    const disputeId = hash(80);
    const [dispute] = await findDisputePda({ disputeId });
    const [taskSubmission] = await findTaskSubmissionPda({ claim });
    await client(worker).initiateDispute({
      task,
      taskId,
      agent: providerAgent,
      authority: worker,
      disputeId,
      taskSubmission,
      evidenceHash: hash(82),
      evidence: uri(256),
      resolutionType: 1,
      rewardToken,
    });
    const input = {
      task,
      dispute,
      creator: buyer.address,
      workerClaim: claim,
      worker: providerAgent,
      workerWallet: worker.address,
      taskSubmission,
      taskValidationConfig: (await findTaskValidationConfigPda({ task }))[0],
      bondTreasury: w.treasury,
      approve: true,
      rationaleUri: uri(),
      rationaleHash: hash(56),
      rewardToken,
    };
    if (variant.startsWith("multisig")) {
      const ruling = { ...input, authority, multisigOwners, multisigSigners };
      await expect(client(authority).resolveDispute({ ...ruling, rationaleUri: uri(256) })).rejects.toThrow(
        /1172/,
      );
      await client(authority).resolveDispute(ruling);
    } else {
      const resolver = await w.fund();
      await client(w.admin).assignDisputeResolver({
        authority: w.admin,
        resolver: resolver.address,
        multisigSigners,
      });
      const [resolverAssignment] = await findDisputeResolverPda({ resolver: resolver.address });
      const ruling = { ...input, authority: resolver, resolverAssignment };
      await expect(client(resolver).resolveDispute({ ...ruling, rationaleUri: uri(256) })).rejects.toThrow(
        /1172/,
      );
      await client(resolver).resolveDispute(ruling);
    }
    expect(await w.balance(worker.address)).toBe(referral ? 2_990_000n : 3_000_000n);
  },
);

it.each(["no-fees", "shared-plain", "referral", "referral-64", "humanless"])(
  "rules on a reviewed create with %s",
  async (variant) => {
    const w = await world(variant, variant === "shared-plain");
    const { client, buyer, worker, providerAgent, rewardToken, authority, multisigSigners } = w;
    const { task, request, payees, hireRecord, direct, publish, take, submit } = await w.job(30);
    if (variant === "humanless") {
      await client(buyer).send([await facade.createTaskHumanless({ ...request, reviewWindowSecs: 3600n })]);
    } else {
      await direct(1, undefined, variant.startsWith("referral"));
      await client(buyer).send([
        await facade.configureTaskValidation({
          task,
          creator: buyer,
          hireRecord,
          mode: 1,
          reviewWindowSecs: 3600n,
          validatorQuorum: 0,
          attestor: null,
        }),
      ]);
    }
    await publish();
    await take();
    await submit();
    await client(buyer).rejectAndFreeze({
      task,
      worker: providerAgent,
      creator: buyer,
      rejectionHash: hash(44),
    });
    await client(worker).disputeRejection({
      task,
      worker: providerAgent,
      creator: buyer.address,
      authority: worker,
      evidenceHash: hash(45),
      evidenceUri: uri(256),
      rewardToken,
    });
    await client(authority).resolveRejectFrozen({
      ...payees,
      authority,
      multisigSigners,
      approveCompletion: true,
      rationaleHash: hash(46),
      rationaleUri: uri(variant === "humanless" || variant === "referral" ? 128 : 64),
    });
    expect(await w.balance(worker.address)).toBeGreaterThan(2_900_000n);
  },
);

it("refunds an unreviewed task by multisig without a validation account", async () => {
  const w = await world("direct-refund");
  const {
    client,
    buyer,
    worker,
    providerAgent,
    buyerAgent,
    rewardToken,
    authority,
    multisigOwners,
    multisigSigners,
  } = w;
  const { task, taskId, claim, direct, publish, take } = await w.job(30);
  await direct();
  await publish();
  await take();
  const disputeId = hash(80);
  const [dispute] = await findDisputePda({ disputeId });
  await client(buyer).initiateDispute({
    task,
    taskId,
    agent: buyerAgent,
    authority: buyer,
    disputeId,
    initiatorClaim: PROGRAM,
    workerAgent: providerAgent,
    workerClaim: claim,
    evidenceHash: hash(82),
    evidence: uri(256),
    resolutionType: 0,
    rewardToken,
  });
  const input = {
    task,
    dispute,
    creator: buyer.address,
    workerClaim: claim,
    worker: providerAgent,
    workerWallet: worker.address,
    bondTreasury: w.treasury,
    approve: true,
    rationaleUri: uri(),
    rationaleHash: hash(56),
    rewardToken,
    authority,
    multisigOwners,
    multisigSigners,
  };
  // This account is optional in the program, but the generated builder always derives it.
  const ix = await facade.resolveDispute(input);
  const accounts = [...ix.accounts];
  expect(accounts[25].address).toBe((await findTaskValidationConfigPda({ task }))[0]);
  accounts[25] = { address: PROGRAM, role: 0 };
  await client(authority).send([{ ...ix, accounts }]);
  expect(await w.balance(buyer.address)).toBe(9_000_000n);
  const [escrow] = await findEscrowPda({ task });
  const rewardMint = rewardToken.mint;
  await client(authority).applyDisputeSlash({
    task,
    dispute,
    workerClaim: claim,
    workerAgent: providerAgent,
    workerAuthority: worker.address,
    treasury: w.treasury,
    authority,
    creator: buyer.address,
    rewardToken,
    escrow,
    rewardMint,
    tokenEscrowAta: await facade.rewardAta(escrow, rewardMint),
    treasuryTokenAccount: await facade.rewardAta(w.treasury, rewardMint),
  });
  expect(await w.balance(w.treasury)).toBe(1_000_000n);
  expect(accountData(w.svm, (await facade.findTokenLedgerPda(task))[0])).toBeNull();
});
