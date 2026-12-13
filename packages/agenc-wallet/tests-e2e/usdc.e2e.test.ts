import { createHash } from "node:crypto";
import { AccountRole, getAddressEncoder, lamports, type Address } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS as program,
  facade,
  findAgentPda,
  findClaimPda,
  findTaskJobSpecPda,
  getTaskJobSpecDecoder,
  getTaskClaimDecoder,
  findWorkerCompletionBondPda,
  values,
} from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { afterEach, expect, it } from "vitest";
import { parseUsdc, formatMoney } from "../src/client/format.js";
import {
  allowlist,
  ASSOCIATED,
  ata,
  outstandingCredit,
  payeeTokens,
  prefix,
  readToken,
  SPL,
  tokenFunds,
  USDC,
  workerMetas,
} from "../src/token.js";
import { readProtocolConfig, readTask, sendDisputeTurnDown } from "../src/market.js";
import { approvedPost, confirmDecision, confirmPayout, startWorld, type World } from "./harness.js";

const programPath = process.env.AGENC_USDC_PROGRAM;
const input = { request: "Write a short report on salt water.", reward: parseUsdc("1.000001")! };
let world: World;
afterEach(async () => {
  await world?.wallet.close();
});
const key = (address: Address) => getAddressEncoder().encode(address);
function put(address: Address, data: Buffer, programAddress: Address = SPL) {
  world.sandbox.market.svm.setAccount({
    address,
    data: Uint8Array.from(data),
    programAddress,
    lamports: lamports(5_000_000n),
    executable: false,
    space: BigInt(data.length),
  });
}
async function fund(owner: Address, units: bigint, state = 1) {
  const account = Buffer.alloc(165);
  account.set(key(USDC));
  account.set(key(owner), 32);
  account.writeBigUInt64LE(units, 64);
  account[108] = state;
  put(await ata(owner), account);
}
async function balance(owner: Address) {
  return readToken(await world.sandbox.chain.readRawAccount(await ata(owner)), owner);
}
async function enable(active = true) {
  const [entry, bump] = await allowlist();
  const data = Buffer.alloc(67);
  data.set(createHash("sha256").update("account:RewardMint").digest().subarray(0, 8));
  data.set(key(USDC), 8);
  data[40] = 6;
  data[41] = Number(active);
  data.writeBigUInt64LE(1_000_000n, 42);
  data.writeBigUInt64LE(300_000n, 50);
  data.writeBigUInt64LE(600_000n, 58);
  data[66] = bump;
  put(entry, data, program);
}
async function seed() {
  const mint = Buffer.alloc(82);
  mint[44] = 6;
  mint[45] = 1;
  mint.writeBigUInt64LE(100_000_000n, 36);
  mint.writeUInt32LE(1, 46);
  mint.set(key(program), 50);
  put(USDC, mint);
  await enable();
  const owner = world.wallet.mainAddress as Address;
  await fund(owner, 10_000_000n);
  await fund((await readProtocolConfig(world.sandbox.chain)).treasury, 0n);
  return owner;
}

it("reads the entry, mint and ATA in the visible balance batch and skips them while hidden", async () => {
  let reads = 0;
  world = await startWorld({
    chain: (chain) => ({
      ...chain,
      async readRawAccounts(keys, slot) {
        if (keys.includes(USDC)) {
          expect(keys).toContain(await ata(world.wallet.mainAddress as Address));
          expect(keys).toContain((await allowlist())[0]);
          reads++;
        }
        return chain.readRawAccounts(keys, slot);
      },
    }),
  });
  await seed();
  world.wallet.setPolls({ visible: false, looking: false });
  await world.wallet.overview({ fresh: true });
  expect(reads).toBe(0);
  world.wallet.setPolls({ visible: true, looking: true });
  const overview = await world.wallet.overview({ fresh: true });
  expect(overview.usdcEnabled).toBe(true);
  expect(formatMoney(overview.main.usdcBalance!)).toBe("10 USDC");
  expect(reads).toBe(1);
});

it.each(["missing", "frozen", "disabled", "short", "rpc"])(
  "does not spend when a quoted currency becomes %s",
  async (problem) => {
    let approved = false,
      sends = 0;
    world = await startWorld({
      transport: (base) => ({
        ...base,
        async sendAndConfirm(tx, guard) {
          if (approved) sends++;
          return base.sendAndConfirm(tx, guard);
        },
      }),
      chain: (chain) => ({
        ...chain,
        async readRawAccounts(keys, slot) {
          if (approved && keys.includes(USDC)) {
            if (problem === "short") return [null];
            if (problem === "rpc") throw new Error("fixture unavailable");
            if (problem === "missing") return keys.map(() => null);
          }
          return chain.readRawAccounts(keys, slot);
        },
      }),
    });
    const owner = await seed();
    const { approval } = await world.wallet.quotePost(input);
    expect(formatMoney(approval!.price)).toBe("1.000001 USDC");
    expect(approval!.total!.mint).toBeNull();
    if (problem === "frozen") await fund(owner, 10_000_000n, 2);
    if (problem === "disabled") await enable(false);
    approved = true;
    const result = await world.wallet.decideApproval(approval!.id, true).catch(() => null);
    expect(result?.status).not.toBe("open");
    expect(sends).toBe(0);
  },
);

it("refuses unsupported denominations, a missing source and prices below the governed minimum", async () => {
  world = await startWorld();
  const owner = await seed();
  await expect(world.wallet.quotePost({ ...input, reward: parseUsdc("0.999999")! })).rejects.toThrow();
  await expect(world.wallet.quotePost({ ...input, reward: { ...input.reward, mint: SPL } })).rejects.toThrow();
  await fund(owner, 1n);
  await expect(world.wallet.quotePost(input)).rejects.toThrow(/USDC/);
});

// Never send a token transaction through the revision 9 SOL-only test asset.
it
  .skipIf(!programPath)
  .each([
    "cancel",
    "frozen refund",
    "release",
    "no-show",
    "accept",
    "auto",
    "ruling",
    "worker wins",
    "expire",
    "no ruling",
  ])("settles a local USDC request through %s", async (exit) => {
  world = await startWorld({ programPath: programPath! });
  const { wallet, sandbox } = world;
  const owner = await seed();
  const job = await approvedPost(wallet, input);
  const task = job.task as Address;
  const { vault, book } = await tokenFunds(task);
  expect(await balance(owner)).toBe(8_999_999n);
  await enable(false);
  if (exit === "cancel" || exit === "frozen refund") {
    if (exit === "frozen refund") await fund(owner, 8_999_999n, 2);
    expect((await wallet.refundJob(job.id, true)).status).toBe("refunded");
    if (exit === "frozen refund") {
      wallet.setPolls({ visible: true, looking: true });
      expect(await outstandingCredit(sandbox.chain, task, owner)).toBe(1_000_001n);
      expect((await wallet.getJob(job.id, true)).statusText).toContain("1.000001 USDC is still owed");
      // Thaw the fixture. A permissionless withdrawal pays the original address only.
      await fund(owner, 8_999_999n);
      const { escrow } = await tokenFunds(task);
      const keys = [book, escrow, vault, USDC, owner, await ata(owner), owner, SPL];
      const payer = await sandbox.market.fundedSigner();
      await sandbox.chain.clientFor(payer).send([
        {
          programAddress: program,
          accounts: keys.map((address, i) => ({
            address,
            role: [0, 2, 5, 6].includes(i) ? AccountRole.WRITABLE : AccountRole.READONLY,
          })),
          data: createHash("sha256").update("global:withdraw_token_credit").digest().subarray(0, 8),
        },
      ]);
    }
    expect(await balance(owner)).toBe(10_000_000n);
  } else {
    const authority = await sandbox.market.fundedSigner();
    await fund(authority.address, 2_000_000n);
    const client = sandbox.chain.clientFor(authority);
    const agentId = values.randomId32();
    await client.registerAgent({
      authority,
      agentId,
      capabilities: 1n,
      endpoint: "https://worker.invalid",
      metadataUri: null,
      stakeAmount: 10_000_000n,
    });
    const [worker] = await findAgentPda({ agentId });
    const [claim] = await findClaimPda({ task, bidder: worker });
    const [pointer] = await findTaskJobSpecPda({ task });
    const spec = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
    const take = await facade.claimTaskWithJobSpec({
      task,
      worker,
      authority,
      jobSpecHash: Uint8Array.from(spec.jobSpecHash),
    });
    await client.send([prefix(take, await workerMetas("claim", task, authority.address))]);
    expect(await balance(authority.address)).toBe(1_700_000n);
    const { treasury } = await readProtocolConfig(sandbox.chain);
    if (exit === "release" || exit === "no-show") {
      const [workerCompletionBond] = await findWorkerCompletionBondPda({ task, workerAuthority: authority.address });
      const noShow = exit === "no-show";
      if (noShow) {
        const { expiresAt } = getTaskClaimDecoder().decode((await sandbox.chain.readAccount(claim))!);
        sandbox.advanceClock(Number(expiresAt) - (await sandbox.chain.clusterTime()) + 1);
      }
      const leave = noShow
        ? await facade.expireClaim({
            authority,
            task,
            worker,
            treasury,
            creator: owner,
            rentRecipient: authority.address,
            workerCompletionBond,
          })
        : await facade.releaseClaim({ task, worker, creator: owner, authority });
      await client.send([prefix(leave, await workerMetas("release", task, authority.address, owner))]);
      expect(await balance(authority.address)).toBe(noShow ? 1_700_000n : 2_000_000n);
      await wallet.getJob(job.id, true);
      await wallet.refundJob(job.id, true);
      expect(await balance(owner)).toBe(noShow ? 10_300_000n : 10_000_000n);
    } else {
      const deliver = async (version: number) => {
        const body = Buffer.from("The report on salt water. Version " + version);
        const uploader = sandbox.services.resultUploader(authority)!;
        await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch! });
        const submit = await facade.submitTaskResult({
          task,
          worker,
          claim,
          authority,
          proofHash: createHash("sha256").update(body).digest(),
          resultData: new Uint8Array(64).fill(version),
        });
        await client.send([prefix(submit, await workerMetas("submit", task, authority.address))]);
        expect(await balance(authority.address)).toBe(2_000_000n);
        await wallet.getJob(job.id, true);
      };
      await deliver(1);
      if (exit === "auto") {
        sandbox.advanceClock(72 * 3600 + 1);
        const tokens = await payeeTokens(task, (await readTask(sandbox.chain, task))!, authority.address, treasury);
        const settle = await facade.autoAcceptTaskResult({
          task,
          worker,
          treasury,
          creator: owner,
          workerAuthority: authority.address,
          authority,
          ...tokens.named,
        });
        await client.send([prefix(settle, tokens.completion)]);
        expect(await balance(authority.address)).toBe(2_950_001n);
      } else if (exit === "accept") {
        await confirmDecision(wallet, job.id, "change");
        await deliver(2);
        await confirmPayout(wallet, job.id);
        expect(await balance(authority.address)).toBe(2_950_001n);
      } else {
        await confirmDecision(wallet, job.id, "reject");
        if (exit !== "expire") {
          await sendDisputeTurnDown(sandbox.chain, authority, task, worker);
          expect(await balance(authority.address)).toBe(1_400_000n);
          if (exit === "no ruling") sandbox.advanceClock(3 * 86400 + 1);
          else await sandbox.ruleOnTurnedDown({ task, providerAgent: worker, payProvider: exit === "worker wins" });
        } else sandbox.advanceClock(3 * 86400 + 1);
        await wallet.tick();
        expect(await balance(owner)).toBe(
          exit === "worker wins" ? 8_999_999n : exit === "ruling" ? 10_600_000n : 10_000_000n,
        );
        expect(await balance(authority.address)).toBe(
          exit === "worker wins" ? 2_950_001n : exit === "ruling" ? 1_400_000n : 2_000_000n,
        );
      }
    }
  }
  await wallet.tick();
  expect(await sandbox.chain.readRawAccount(vault)).toBeNull();
  expect(await sandbox.chain.readRawAccount(book)).toBeNull();
});

it("quotes a listing with no provider ATA, separating account rent and the per-slot token deposits", async () => {
  world = await startWorld({
    earn: {
      executor: {
        argv: [process.execPath, "-e", "process.stdout.write('Done')", "{prompt}"],
        mode: "sandboxed",
        envAllowlist: [],
        timeoutMs: 30000,
      },
    },
  });
  await seed();
  const seller = await world.wallet.createAgent("Writer");
  const offer = {
    name: "Salt report",
    summary: "One page on salt water.",
    price: input.reward,
    terms: { maxOpenJobs: 2 },
  };
  const quote = await world.wallet.quoteEarn(seller.id, offer);
  expect(formatMoney(quote.offerPrice!)).toBe("1.000001 USDC");
  expect(formatMoney(quote.sellerFunding!.usdcDeposits!)).toBe("0.6 USDC");
  expect(quote.sellerFunding!.claimDeposits.lamports).toBe("0");
  expect(quote.sellerFunding!.usdcAccountRent!.lamports).toBe(
    String(await world.sandbox.chain.getMinimumBalanceForRentExemption(165)),
  );
  expect(formatMoney(quote.proceeds!.sellerNet!)).toBe("0.950001 USDC");
  await enable(false);
  await expect(world.wallet.quoteEarn(seller.id, offer)).rejects.toThrow();
});

it("binds the buyer's approval to both listing price and mint, including agent hires", async () => {
  const { getServiceListingDecoder, getServiceListingEncoder } = await import("@tetsuo-ai/marketplace-sdk");
  const { some } = await import("@solana/kit");
  world = await startWorld();
  await seed();
  const { wallet, listing, sandbox } = world;
  const raw = sandbox.market.svm.getAccount(listing);
  if (!raw.exists) throw new Error("No listing");
  const account = getServiceListingDecoder().decode(raw.data);
  const bytes = getServiceListingEncoder().encode({ ...account, price: 1_000_001n, priceMint: some(USDC) });
  sandbox.market.svm.setAccount({ ...raw, data: Uint8Array.from(bytes), space: BigInt(bytes.length) });
  const agent = await wallet.createAgent("Buyer");
  const buy = { agentId: agent.id, listing, request: "Write a haiku about salt.", expectedPriceLamports: "1000001" };
  await expect(wallet.hire(buy, true)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  const found = (await wallet.find({ query: "haiku" })).services.find((row) => row.listing === listing);
  expect(found?.price.mint).toBe(USDC);
  const { job, approval } = await wallet.hire({ ...buy, expectedMint: USDC }, true);
  expect(formatMoney(job.price)).toBe("1.000001 USDC");
  expect(approval!.price.mint).toBe(USDC);
  expect(approval!.service!.price.mint).toBe(USDC);
  expect(approval!.total!.mint).toBeNull();
  sandbox.market.svm.setAccount(raw);
  const result = await wallet.decideApproval(approval!.id, true).catch(() => null);
  expect(result?.task).toBeFalsy();
});

it("posts a USDC request with buyer review in one humanless instruction", async () => {
  const { getTransactionEncoder, getCompiledTransactionMessageDecoder } = await import("@solana/kit");
  const { getCreateTaskHumanlessInstructionDataDecoder } = await import("@tetsuo-ai/marketplace-sdk");
  let size = 0;
  let captured: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]> | undefined;
  world = await startWorld({
    transport: (base) => ({
      ...base,
      async sendAndConfirm(tx, guard) {
        const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
        if (message.staticAccounts.includes(USDC)) {
          size = getTransactionEncoder().encode(tx).length;
          captured = message;
          throw new Error("Stopped before the SOL-only fixture.");
        }
        return base.sendAndConfirm(tx, guard);
      },
    }),
  });
  const owner = await seed();
  const { approval } = await world.wallet.quotePost(input);
  await world.wallet.decideApproval(approval!.id, true).catch(() => null);
  expect(captured).toBeDefined();
  const msg = captured!;
  if (!("instructions" in msg)) throw new Error("Unsupported message format.");
  expect(size).toBeLessThanOrEqual(1232);
  const instructions = msg.instructions.filter((ix) => msg.staticAccounts[ix.programAddressIndex] === program);
  expect(instructions).toHaveLength(1);
  const create = instructions[0]!;
  const keys = create.accountIndices!.map((i) => msg.staticAccounts[i]);
  expect(keys.slice(7, 14)).toEqual([
    (await allowlist())[0],
    (await tokenFunds(keys[0]!)).book,
    USDC,
    await ata(owner),
    await ata(keys[1]!),
    SPL,
    ASSOCIATED,
  ]);
  const data = getCreateTaskHumanlessInstructionDataDecoder().decode(create.data!);
  expect(data.rewardAmount).toBe(1000001n);
  expect(data.reviewWindowSecs).toBeGreaterThan(0n);
  console.log("USDC humanless create bytes", size);
});

it("constructs token listing and edited price instructions without creating payee accounts on read", async () => {
  const { sendCreateListing, sendUpdateListing } = await import("../src/market.js");
  const { DEFAULT_SELLER_TERMS: terms } = await import("../src/client/seller-terms.js");
  world = await startWorld();
  await seed();
  const provider = await world.sandbox.market.fundedSigner();
  const agentId = values.randomId32();
  const [providerAgent] = await findAgentPda({ agentId });
  const instructions: import("@solana/kit").Instruction[] = [];
  const chain = {
    ...world.sandbox.chain,
    clientFor: () => ({
      send: async (ix: import("@solana/kit").Instruction[]) => {
        instructions.push(...ix);
        return { signature: "fixture" };
      },
    }),
  } as unknown as typeof world.sandbox.chain;
  const termsInput = { providerAgent, priceLamports: 1000001n, mint: USDC, terms };
  await sendCreateListing(chain, provider, {
    ...termsInput,
    listingId: values.randomId32(),
    specHash: values.randomId32(),
    name: "Summary",
    specUri: "https://writer.invalid/spec",
    category: "other",
    deliverySecs: 86400,
  });
  const accounts = instructions[0]!.accounts!.map((a) => a.address);
  expect(accounts.slice(5, 9)).toEqual([(await allowlist())[0], USDC, await ata(provider.address), SPL]);
  expect(await chain.readRawAccount(await ata(provider.address))).toBeNull();
  const update = { ...termsInput, listing: accounts[0]!, spec: null };
  await sendUpdateListing(chain, provider, update);
  expect(instructions[1]!.accounts?.at(-1)?.address).toBe((await allowlist())[0]);
  await enable(false);
  await expect(sendUpdateListing(chain, provider, update)).rejects.toThrow();
  expect(instructions).toHaveLength(2);
});

it("constructs a guarded humanless USDC hire with the buyer and vault ATAs", async () => {
  const { getServiceListingDecoder, getServiceListingEncoder } = await import("@tetsuo-ai/marketplace-sdk");
  const { getCompiledTransactionMessageDecoder, some } = await import("@solana/kit");
  let keys: readonly (Address | undefined)[] = [];
  world = await startWorld({
    transport: (base) => ({
      ...base,
      async sendAndConfirm(tx, guard) {
        const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
        if (message.staticAccounts.includes(USDC)) {
          if (!("instructions" in message)) throw new Error("Unsupported message format.");
          const hire = message.instructions.find((ix) => message.staticAccounts[ix.programAddressIndex] === program)!;
          keys = hire.accountIndices!.map((index) => message.staticAccounts[index]);
          throw new Error("Stopped before the SOL-only fixture.");
        }
        return base.sendAndConfirm(tx, guard);
      },
    }),
  });
  const owner = await seed();
  const { wallet, listing, sandbox } = world;
  const buyer = await wallet.createAgent("Buyer");
  const raw = sandbox.market.svm.getAccount(listing);
  if (!raw.exists) throw new Error("No listing");
  const bytes = getServiceListingEncoder().encode({
    ...getServiceListingDecoder().decode(raw.data),
    price: 1000001n,
    priceMint: some(USDC),
  });
  sandbox.market.svm.setAccount({ ...raw, data: Uint8Array.from(bytes), space: BigInt(bytes.length) });
  const { approval } = await wallet.hire(
    {
      agentId: buyer.id,
      listing,
      request: "Write a short poem about the coast.",
      expectedMint: USDC,
      expectedPriceLamports: "1000001",
    },
    true,
  );
  await wallet.decideApproval(approval!.id, true).catch(() => null);
  expect(keys.length).toBeGreaterThan(16);
  const { book, vault } = await tokenFunds(keys[0]!);
  expect(keys.slice(-7, -1)).toEqual([(await allowlist())[0], book, USDC, await ata(owner), vault, SPL]);
});

it.skipIf(!programPath)(
  "lists, hires, delivers and pays a USDC service through the wallet worker",
  async () => {
    const { eventually } = await import("./harness.js");
    world = await startWorld({
      programPath: programPath!,
      earn: {
        executor: {
          argv: [process.execPath, "-e", "process.stdout.write('A short report about salt water.')", "{prompt}"],
          mode: "sandboxed",
          envAllowlist: [],
          timeoutMs: 30000,
        },
        pollIntervalMs: 150,
      },
    });
    const { wallet } = world;
    await seed();
    const seller = await wallet.createAgent("Writer");
    const buyer = await wallet.createAgent("Buyer");
    const offer = {
      name: "Salt report",
      summary: "One page on salt water.",
      price: input.reward,
      enableEarns: true as const,
      setupId: "usdc-test",
    };
    const funding = await wallet.quoteEarn(seller.id, offer);
    await wallet.setOffer(seller.id, offer, undefined, funding.quoteId);
    const listing = await eventually(async () => {
      await wallet.tick();
      const row = (await wallet.overview()).agents.find((a) => a.id === seller.id)?.earn.offer;
      return row?.status === "live" && row.listing;
    });
    const provider = seller.address as Address;
    expect(await world.sandbox.chain.readRawAccount(await ata(provider))).not.toBeNull();
    await fund(provider, 1_000_000n);
    const { approval } = await wallet.hire(
      { agentId: buyer.id, listing, request: input.request, expectedMint: USDC, expectedPriceLamports: "1000001" },
      true,
    );
    const job = await wallet.decideApproval(approval!.id, true);
    await eventually(async () => (await wallet.getJob(job.id, true)).status === "delivered");
    expect(await balance(provider)).toBe(1_000_000n);
    await confirmPayout(wallet, job.id);
    expect(await balance(provider)).toBe(1_950_001n);
    await eventually(
      async () =>
        (await wallet.overview({ fresh: true })).agents.find((a) => a.id === seller.id)?.usdcEarned?.units === "950001",
    );
  },
  60000,
);

// Use the SOL fixture to reach the lifecycle state, then replace only the
// reward accounts. Stop at the transport before the old program can run.
it.each(["approve", "cancel", "bond", "expiry", "ruling"])(
  "signs a USDC %s with canonical payees",
  async (action) => {
    const { getCompiledTransactionMessageDecoder, some } = await import("@solana/kit");
    const { getTaskEncoder } = await import("@tetsuo-ai/marketplace-sdk");
    const { readAgent } = await import("../src/market.js");
    const { REVIEW_ALLOWANCE } = await import("./harness.js");
    let metas: readonly (Address | undefined)[] = [];
    world = await startWorld({
      transport: (base) => ({
        ...base,
        async sendAndConfirm(tx, guard) {
          const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
          if (message.staticAccounts.includes(USDC) && "instructions" in message) {
            const current = message.instructions.find(
              (ix) =>
                message.staticAccounts[ix.programAddressIndex] === program &&
                ix.accountIndices?.some((index) => message.staticAccounts[index] === USDC),
            );
            if (current) metas = current.accountIndices!.map((index) => message.staticAccounts[index]);
            throw new Error("Stopped before the SOL-only fixture.");
          }
          return base.sendAndConfirm(tx, guard);
        },
      }),
    });
    const { wallet, sandbox, listing } = world;
    const buyer = await wallet.createAgent("Buyer");
    await wallet.setPolicy(buyer.id, { askAboveCents: 500, refill: REVIEW_ALLOWANCE });
    await wallet.fundAgent(buyer.id, { usdCents: 500 });
    const { job } = await wallet.hire({ agentId: buyer.id, listing, request: "Write a haiku." });
    if (action !== "cancel") {
      await sandbox.workOnce();
      await wallet.getJob(job.id, true);
      if (action !== "approve") await confirmDecision(wallet, job.id, "reject");
    }
    const task = job.task as Address;
    const worker = job.provider as Address;
    const source = (await readTask(sandbox.chain, task))!;
    const provider = (await readAgent(sandbox.chain, worker))!.authority;
    const { treasury } = await readProtocolConfig(sandbox.chain);
    await seed();
    await fund(source.creator, 9_000_000n);
    await fund(provider, 90_000_000n);
    const { vault, book, escrow } = await tokenFunds(task);
    const raw = sandbox.market.svm.getAccount(task)!;
    if (!raw.exists) throw new Error("Expected a funded task.");
    sandbox.market.svm.setAccount({
      ...raw,
      data: getTaskEncoder().encode({ ...source, rewardMint: some(USDC) }),
    } as never);
    const ledger = Buffer.alloc(733);
    ledger.set(createHash("sha256").update("account:TokenLedger").digest().subarray(0, 8));
    for (const [i, address] of [task, USDC, source.creator].entries()) ledger.set(key(address!), 8 + 32 * i);
    ledger.writeBigUInt64LE(300_000n, 104);
    ledger.writeBigUInt64LE(640_045n, 112);
    put(book, ledger, program);
    await enable(false);
    if (action === "expiry") sandbox.advanceClock(3 * 86400 + 1);
    const show = await wallet.getJob(job.id, true);
    expect(show.price.mint).toBe(USDC);
    const overview = await wallet.overview();
    expect(overview.main.usdcHeld?.units).toBe("0");
    expect(overview.agents.find((agent) => agent.id === buyer.id)?.usdcHeld?.units).toBe(String(source.rewardAmount));
    if (action === "approve") {
      const record = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
      expect(record.quote?.bond).toMatchObject({ units: "640045", mint: USDC });
      await confirmPayout(wallet, job.id).catch(() => null);
    } else if (action === "cancel") await wallet.refundJob(job.id, true).catch(() => null);
    else if (action === "ruling")
      await sandbox.ruleOnTurnedDown({ task, providerAgent: worker, payProvider: true }).catch(() => null);
    else if (action === "bond") await sandbox.disputeTurnDown({ task, providerAgent: worker }).catch(() => null);
    else await wallet.tick();
    expect(metas).toContain(book);
    expect(metas).toContain(vault);
    expect(metas).toContain(SPL);
    if (action === "cancel") expect(metas).toContain(await ata(source.creator));
    else expect(metas).toContain(await ata(provider));
    if (action === "expiry" || action === "ruling")
      expect(metas.slice(19, 27)).toEqual([
        book,
        escrow,
        vault,
        USDC,
        SPL,
        await ata(source.creator),
        await ata(provider),
        await ata(treasury),
      ]);
    if (action === "approve") expect(metas).toContain(await ata(treasury));
  },
  15000,
);

it.skipIf(!("withRewardAccounts" in facade))(
  "quotes a chosen worker's USDC deposit and blocks signing after it disappears",
  async () => {
    const { some } = await import("@solana/kit");
    const { getTaskEncoder } = await import("@tetsuo-ai/marketplace-sdk");
    const { eventually, setEarnWithApproval } = await import("./harness.js");
    let sends = 0;
    let checking = false;
    world = await startWorld({
      earn: {
        executor: {
          argv: [process.execPath, "-e", "process.stdout.write('A report')", "{prompt}"],
          jobRoom: true,
          isolatedJobRoom: true,
          mode: "sandboxed",
          timeoutMs: 10000,
          envAllowlist: [],
        },
        chosenRoomEnabled: () => true,
        checkExecutionReady: async () => {},
        pollIntervalMs: 100,
      },
      chain: (base) => ({
        ...base,
        async simulateWork(payer, ix, guards) {
          if (!ix.accounts?.some((meta) => meta.address === USDC)) return base.simulateWork!(payer, ix, guards);
          const claim = ix.accounts[5]!.address;
          return {
            changes: [
              { address: payer, delta: "-105000" },
              { address: claim, delta: "100000" },
            ],
            fee: "5000",
          };
        },
      }),
      transport: (base) => ({
        ...base,
        async sendAndConfirm(tx, guard) {
          if (checking) {
            sends++;
            throw new Error("Unexpected payment.");
          }
          return base.sendAndConfirm(tx, guard);
        },
      }),
    });
    const { wallet, sandbox } = world;
    await seed();
    const worker = await wallet.createAgent("Worker");
    wallet.chooseWork(worker.id, true);
    const { task } = await sandbox.postOpenJob({
      title: "Write one line",
      instructions: "One line about water.",
      rewardLamports: 50_000_000n,
      deadlineSeconds: 7200,
    });
    const data = (await readTask(sandbox.chain, task))!;
    const raw = sandbox.market.svm.getAccount(task)!;
    if (!raw.exists) throw new Error("Expected an open task.");
    sandbox.market.svm.setAccount({
      ...raw,
      data: getTaskEncoder().encode({ ...data, rewardAmount: 1_000_001n, rewardMint: some(USDC) }),
    } as never);
    const { book } = await tokenFunds(task);
    const ledger = Buffer.alloc(733);
    ledger.set(createHash("sha256").update("account:TokenLedger").digest().subarray(0, 8));
    for (const [i, address] of [task, USDC, data.creator].entries()) ledger.set(key(address!), 8 + 32 * i);
    ledger.writeBigUInt64LE(300_011n, 104);
    ledger.writeBigUInt64LE(600_022n, 112);
    put(book, ledger, program);
    await fund(worker.address as Address, 500_000n);
    await wallet.fundAgent(worker.id, { usdCents: 2000 });
    await wallet.setPolicy(worker.id, {
      askAboveCents: 500,
      refill: { enabled: true, topUpToCents: 1, perDayCents: 500 },
    });
    await setEarnWithApproval(wallet, worker.id, true);
    await eventually(
      async () => (await wallet.openWork(worker.id).catch(() => null))?.jobs.some((row) => row.task === task),
      5000,
    );
    const quote = await wallet.quoteWork(worker.id, task, "claim");
    expect(quote.job.reward).toMatchObject({ units: "1000001", mint: USDC });
    expect(quote.job.deposit).toMatchObject({ units: "300011", mint: USDC });
    expect(quote.charge).toMatchObject({ units: "105000", mint: null });
    checking = true;
    await fund(worker.address as Address, 0n);
    await expect(wallet.decideWork(quote.id, true)).rejects.toThrow();
    expect(sends).toBe(0);
  },
  15000,
);

it("recovers a seller's USDC receipt on opening the job and never counts it twice", async () => {
  const { emptyState, saveState } = await import("@tetsuo-ai/agenc-worker");
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  let reads = 0;
  let worker: Address;
  world = await startWorld({
    chain: (chain) => ({
      ...chain,
      async findSettlement() {
        reads++;
        if (reads === 1) throw new Error("offline");
        return {
          worker: reads === 2 ? program : worker,
          mint: USDC, priceLamports: 1_000_001n, feeLamports: 50_000n, sellerUnits: 950_001n, listing: null,
        };
      },
    }),
  });
  const agent = await world.wallet.createAgent("Writer");
  worker = (await world.sandbox.market.fundedSigner()).address;
  const task = (await world.sandbox.market.fundedSigner()).address;
  const owner = world.wallet.mainAddress;
  await world.wallet.close();
  const jobId = "earn_" + agent.id + "_" + task;
  const record = join(world.dataDir, "state.json");
  const store = JSON.parse(readFileSync(record, "utf8"));
  store.workRecords = {
    [jobId]: {
      partiesFinal: true,
      parties: { rewardMint: USDC, creatorWallet: owner, workerRegistration: worker, workerWallet: agent.address,
        claimedAt: null, workerProfile: null },
    },
  };
  writeFileSync(record, JSON.stringify(store));
  const state = emptyState();
  const hash = "ab".repeat(32);
  state.agentIdHex = "cd".repeat(32);
  const at = new Date(world.clock.now).toISOString();
  state.submissions.push({
    task, submissionSignature: "submitted", resultUri: "https://artifacts.example/artifacts/" + hash,
    resultHashHex: hash, rewardAmount: "1000001", title: "Short report",
    submittedAt: at, settled: true, outcome: "closed", settledAt: at, earnedLamports: null, settlementSignature: null,
  });
  saveState(join(world.dataDir, "earn", agent.id), state);
  const wallet = (world.wallet = await world.reopen());
  const earned = async () => (await wallet.overview()).agents[0]!.usdcEarned?.units;
  wallet.setPolls({ visible: false, looking: false });
  await wallet.getJob(jobId, true);
  expect(reads).toBe(0);
  wallet.setPolls({ visible: true, looking: true });
  expect((await wallet.getJob(jobId, true)).statusText).toContain("could not verify");
  expect((await wallet.getJob(jobId, true)).status).toBe("problem");
  expect(await earned()).toBe("0");
  expect((await wallet.getJob(jobId, true)).price.units).toBe("950001");
  await wallet.getJob(jobId, true);
  expect(await earned()).toBe("950001");
  expect(reads).toBe(3);
});
