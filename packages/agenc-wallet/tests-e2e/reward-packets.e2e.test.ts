import { expect, it } from "vitest";
import {
  generateKeyPairSigner,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionSize,
  lamports,
  type Address,
  type RpcTransport,
  type Transaction,
} from "@solana/kit";
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
  getAddressLookupTableEncoder,
} from "@solana-program/address-lookup-table";
import {
  AgencCoordinationInstruction,
  facade,
  findAgentPda,
  findTaskPda,
  getRewardMintEncoder,
  getTaskDecoder,
  identifyAgencCoordinationInstruction,
  getProtocolConfigDecoder, getProtocolConfigEncoder, SURFACE_REVISION_OFFSET,
} from "@tetsuo-ai/marketplace-sdk";
import { seedProtocolConfig, type LocalMarketplace } from "@tetsuo-ai/marketplace-sdk/testing";
import { createRpcChain, SYSTEM_PROGRAM_ADDRESS } from "../src/chain.js";
import { assertTaskClaimGeneration } from "../../agenc-worker/src/claim-generation.js";
import { reservationSigner } from "../src/child-reservations.js";
import { readHireRent } from "../src/money-assertions.js";
import { sendApproval, sendFrozenRuling, sendHire, sendRequest } from "../src/market.js";
import { startSandbox } from "../src/sandbox.js";
import { ata, SPL, USDC, workerMetas, prefix } from "../src/token.js";
import { transactionAccounts } from "../src/work-simulation.js";
import { operationFee, wireBudget } from "../src/priority-fee.js";

const hash = (n: number) => new Uint8Array(32).fill(n);

// Exercise the wallet's RPC policy against the same VM. Return the VM's
// balance changes and fee, including any accounts loaded through the table.
function rpcFor({ svm }: LocalMarketplace, table: Address, addresses: Address[]) {
  const account = (key: Address) => {
    const a = svm.getAccount(key);
    return !a.exists
      ? null
      : {
          owner: a.programAddress,
          executable: a.executable,
          space: Number(a.space),
          lamports: Number(a.lamports),
          data: [Buffer.from(a.data).toString("base64"), "base64"],
          rentEpoch: 0,
        };
  };
  let final: Transaction | undefined, simulated: bigint | undefined;
  const sent: string[] = [];
  const transport: RpcTransport = async ({ payload }) => {
    const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
    const context = { slot: Number(svm.getClock().slot) };
    let result: unknown;
    if (method === "getAccountInfo") result = { context, value: account(params[0] as Address) };
    else if (method === "getBalance")
      result = { context, value: Number(svm.getBalance(params[0] as Address) ?? 0n) };
    else if (method === "getMinimumBalanceForRentExemption")
      result = Number(svm.minimumBalanceForRentExemption(BigInt(params[0] as number)));
    else if (method === "getMultipleAccounts")
      result = { context, value: (params[0] as Address[]).map(account) };
    else if (method === "getRecentPrioritizationFees") result = [];
    else if (method === "getLatestBlockhash")
      result = { context, value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 200 } };
    else if (method === "getSignatureStatuses")
      result = { context, value: [{ err: null, confirmationStatus: "confirmed" }] };
    else if (method === "simulateTransaction" || method === "sendTransaction") {
      const tx = getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"));
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (msg.version !== 0) throw Error();
      const keys = transactionAccounts(tx, { [table]: addresses });
      const preBalances = keys.map((key) => Number(svm.getBalance(key) ?? 0n));
      expect(getTransactionSize(tx)).toBeLessThanOrEqual(1172);
      if (method === "simulateTransaction") {
        const replace = (params[1] as { replaceRecentBlockhash?: boolean }).replaceRecentBlockhash;
        const probe = replace
          ? ({
              ...tx,
              messageBytes: getCompiledTransactionMessageEncoder().encode({
                ...msg,
                lifetimeToken: svm.latestBlockhash(),
              }),
            } as Transaction)
          : tx;
        svm.withSigverify(false);
        try {
          const outcome = svm.simulateTransaction(probe);
          if (!("postAccounts" in outcome)) throw Error(outcome.meta().logs().join("\n"));
          const post = new Map(outcome.postAccounts().map((a) => [a.address, Number(a.lamports)]));
          const postBalances = keys.map((key, i) => post.get(key) ?? preBalances[i]!);
          const fee = postBalances.reduce((n, value, i) => n + preBalances[i]! - value, 0);
          const unitsConsumed = outcome.meta().computeUnitsConsumed();
          if (!replace) {
            final = tx;
            simulated = unitsConsumed;
          }
          const requested = (params[1] as { accounts?: { addresses: Address[] } }).accounts;
          const accounts = requested?.addresses.map((key) => ({
            ...account(key),
            lamports: postBalances[keys.indexOf(key)],
          }));
          if (requested) expect(keys.length).toBeGreaterThan(msg.staticAccounts.length);
          result = {
            context,
            value: {
              err: null,
              unitsConsumed: Number(unitsConsumed),
              fee,
              preBalances,
              postBalances,
              accounts,
            },
          };
        } finally {
          svm.withSigverify(true);
        }
      } else {
        expect(tx.messageBytes).toEqual(final!.messageBytes);
        const outcome = svm.sendTransaction(tx);
        if ("err" in outcome) throw Error(outcome.meta().logs().join("\n"));
        expect(outcome.computeUnitsConsumed()).toBe(simulated);
        const fee = keys.reduce((n, key, i) => n + BigInt(preBalances[i]!) - (svm.getBalance(key) ?? 0n), 0n);
        expect(fee).toBe(operationFee(tx));
        const name =
          AgencCoordinationInstruction[identifyAgencCoordinationInstruction(msg.instructions.at(-1)!.data!)];
        const budget = wireBudget(tx)!;
        expect(budget.computeUnitLimit).toBe(Math.ceil(Number(simulated) * 1.2));
        if (process.env.AGENC_USDC_CU)
          console.log(
            "CLIENT",
            "wallet",
            name,
            getTransactionSize(tx),
            msg.header.numSignerAccounts,
            msg.instructions.length,
            budget.computeUnitLimit,
            String(budget.computeUnitPrice),
            String(simulated),
            String(outcome.computeUnitsConsumed()),
            String(fee),
            keys.length - msg.staticAccounts.length,
          );
        sent.push(name);
        result = getSignatureFromTransaction(tx);
      }
    } else throw Error(method);
    return { jsonrpc: "2.0", id, result } as never;
  };
  return {
    sent,
    chain: createRpcChain({
      network: "mainnet",
      rpcUrl: "http://127.0.0.1",
      transport,
      minRequestGapMs: 0,
      rewardLookupTable: { address: table, mint: USDC },
    }),
  };
}

it.each(["approve", "ruling", "sandbox", "request"])(
  "executes wallet-built USDC instructions via %s",
  async (exit) => {
    const table = (await generateKeyPairSigner()).address;
    const sandbox = await startSandbox({
      followWallClock: false,
      rewardLookupTable: { address: table, mint: USDC },
    });
    const { market } = sandbox;
    const { svm, admin, moderator } = market;
    const buyer = await market.fundedSigner(),
      worker = await market.fundedSigner();
    const reviewers = [await market.fundedSigner(), await market.fundedSigner()];
    const treasury = admin.address;
    const protocol = await seedProtocolConfig(svm, treasury, {
      multisigThreshold: 2,
      multisigOwners: reviewers.map((s) => s.address),
    });
    function put(key: Address, bytes: Uint8Array, programAddress: Address = SPL) {
      const space = BigInt(bytes.length);
      svm.setAccount({
        address: key,
        data: bytes,
        space,
        programAddress,
        executable: false,
        lamports: lamports(svm.minimumBalanceForRentExemption(space)),
      });
    }
    const config = svm.getAccount(protocol);
    if (!config.exists) throw Error();
    const stamp = Buffer.from(getProtocolConfigEncoder().encode({ ...getProtocolConfigDecoder().decode(config.data), taskCreationCooldown: 1n }));
    stamp.writeUInt16LE(9, SURFACE_REVISION_OFFSET);
    put(protocol, stamp, market.programAddress);
    const addresses = [protocol, SYSTEM_PROGRAM_ADDRESS, SPL, USDC, treasury, await ata(treasury)];
    put(
      table,
      Uint8Array.from(
        getAddressLookupTableEncoder().encode({
          addresses,
          authority: null,
          deactivationSlot: 0xffff_ffff_ffff_ffffn,
          lastExtendedSlot: 0n,
          lastExtendedSlotStartIndex: 0,
        }),
      ),
      ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
    );
    svm.warpToSlot(2n);
    const mint = Buffer.alloc(82);
    mint.set([6, 1], 44);
    mint.writeBigUInt64LE(50_000_000n, 36);
    put(USDC, mint);
    const [entry, bump] = await facade.findRewardMintPda(USDC);
    put(
      entry,
      Uint8Array.from(
        getRewardMintEncoder().encode({
          mint: USDC,
          bump,
          decimals: 6,
          enabled: true,
          minReward: 1_000_000n,
          minDeposit: 300_000n,
          minBond: 600_000n,
        }),
      ),
      market.programAddress,
    );
    const operator = (await market.fundedSigner()).address,
      referrer = (await market.fundedSigner()).address;
    for (const key of [buyer.address, worker.address, treasury, operator, referrer]) {
      const data = Buffer.alloc(165);
      data.set(getAddressEncoder().encode(USDC));
      data.set(getAddressEncoder().encode(key), 32);
      data.writeBigUInt64LE(key === worker.address || key === buyer.address ? 10_000_000n : 0n, 64);
      data[108] = 1;
      put(await ata(key), data);
    }
    const rpc = rpcFor(market, table, addresses);
    const chain = exit === "sandbox" ? sandbox.chain : rpc.chain;
    const rewardToken = { mint: USDC, readAccount: sandbox.chain.readRawAccount };
    const agentId = hash(1),
      taskId = hash(2),
      jobSpecHash = hash(3),
      listingSpecHash = hash(4),
      listingId = hash(5);
    await market.clientFor(worker).registerAgent({
      agentId,
      authority: worker,
      capabilities: 1n,
      endpoint: "https://example.test/agent",
      metadataUri: null,
      stakeAmount: 0n,
    });
    const [providerAgent] = await findAgentPda({ agentId });
    await chain.clientFor(worker).createServiceListing({
      authority: worker,
      providerAgent,
      listingId,
      name: hash(1),
      category: hash(2),
      tags: new Uint8Array(64).fill(3),
      specHash: listingSpecHash,
      specUri: "agenc://job-spec/sha256/".padEnd(64, "a"),
      price: 2_000_000n,
      priceMint: USDC,
      requiredCapabilities: 1n,
      defaultDeadlineSecs: 3600n,
      maxOpenJobs: 2,
      operator,
      operatorFeeBps: 100,
      rewardToken,
    });
    const [listing] = await facade.findListingPda({ providerAgent, listingId });
    await moderator.attestListing(listing, listingSpecHash);
    const input = {
      mint: USDC,
      listing,
      providerAgent,
      taskId,
      jobSpecHash,
      priceLamports: 2_000_000n,
      listingVersion: 1n,
      listingSpecHash,
      reviewWindowSecs: 3600n,
    };
    if (exit === "request") {
      await sendRequest(chain, buyer, {
        mint: USDC,
        taskId,
        jobSpecHash,
        minReputation: 0,
        requiredCapabilities: 1n,
        rewardLamports: input.priceLamports,
        deadline: svm.getClock().unixTimestamp + 3600n,
        reviewWindowSecs: 3600n,
      });
    } else if (exit === "approve")
      await sendHire(
        chain,
        buyer,
        input,
        { moderator: moderator.address, moderatorIsAttestor: false },
        100,
        (await readHireRent(chain)).hex,
      );
    else
      await chain.clientFor(buyer).hireFromListingHumanless({
        ...input,
        creator: buyer,
        expectedPrice: input.priceLamports,
        expectedVersion: 1n,
        taskJobSpecHash: jobSpecHash,
        moderator: moderator.address,
        referrer,
        referrerFeeBps: 50,
        rewardToken,
      });
    const [task] = await findTaskPda({ creator: buyer.address, taskId });
    await moderator.attestTask(task, jobSpecHash);
    await market.clientFor(buyer).setTaskJobSpec({
      task,
      creator: buyer,
      moderator: moderator.address,
      jobSpecHash,
      jobSpecUri: "agenc://job-spec/sha256/x",
    });
    const work = { task, worker: providerAgent, authority: worker };
    const claim = prefix(
      await facade.claimTaskWithJobSpec({ ...work, jobSpecHash }),
      await workerMetas("claim", task, worker.address),
    );
    // The chosen worker checks the generation immediately before the claim.
    const current = getTaskDecoder().decode((await chain.readAccount(task))!);
    const guards = exit === "ruling" ? [assertTaskClaimGeneration(task, current)] : [];
    const preview = await chain.simulateWork!(worker.address, claim, guards);
    expect(preview).not.toBeNull();
    await chain.clientFor(worker, { expectedFee: BigInt(preview!.fee) }).send([...guards, claim]);
    await chain.clientFor(worker).send([
      prefix(
        await facade.submitTaskResult({
          ...work,
          proofHash: hash(8),
          resultData: new Uint8Array(64).fill(9),
        }),
        await workerMetas("submit", task, worker.address),
      ),
    ]);
    if (exit === "ruling") {
      await market
        .clientFor(buyer)
        .rejectAndFreeze({ task, worker: providerAgent, creator: buyer, rejectionHash: hash(50) });
      await chain.clientFor(worker).disputeRejection({
        ...work,
        creator: buyer.address,
        evidenceHash: hash(51),
        evidenceUri: "a".repeat(256),
        rewardToken,
      });
      await sendFrozenRuling(chain, reviewers, task, providerAgent, true);
    } else {
      const receipt = { deliveryHash: "08".repeat(32), submissionCount: 1, claimGeneration: "1" };
      const blocked = reservationSigner(buyer, chain, () => 100_000_000_000_000n);
      if (exit !== "request")
        await expect(sendApproval(chain, blocked, task, providerAgent, receipt)).rejects.toThrow(/reserved/);
      await sendApproval(
        chain,
        exit === "request" ? buyer : reservationSigner(buyer, chain, () => 1n),
        task,
        providerAgent,
        receipt,
      );
    }
    const paid = svm.getAccount(await ata(operator));
    expect(paid.exists && Buffer.from(paid.data).readBigUInt64LE(64)).toBe(exit === "request" ? 0n : 20_000n);
    if (exit !== "sandbox")
      expect(rpc.sent.at(-1)).toBe(exit === "ruling" ? "ResolveRejectFrozen" : "AcceptTaskResult");
  },
);
