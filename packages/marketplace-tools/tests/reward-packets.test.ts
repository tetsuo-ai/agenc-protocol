import { expect, it, vi } from "vitest";
import {
  address,
  generateKeyPairSigner,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionSize,
  type AccountRole,
  type Blockhash,
  type Transaction,
  type KeyPairSigner,
} from "@solana/kit";
import {
  CLASSIC_TOKEN_PROGRAM,
  createMarketplaceClient,
  facade,
  getRewardMintEncoder,
  getTokenLedgerEncoder,
  USDC_MINT,
  type SignedTransaction,
} from "@tetsuo-ai/marketplace-sdk";
import { getTool, type MarketplaceToolContext, type UnsignedInstructionView } from "../src/index.js";
import { A_PROVIDER, A_MODERATOR, encodeTask, encodeListing, fakeRpc, fakeTransport } from "./fixtures.js";

it("keeps unsigned token tool instructions intact through SDK packet admission", async () => {
  const mint = address(USDC_MINT);
  const buyer = await generateKeyPairSigner(),
    worker = await generateKeyPairSigner(),
    caller = await generateKeyPairSigner();
  const task = encodeTask({ creator: buyer.address, rewardMint: mint, reward: 1_000_000n });
  const listing = encodeListing({ priceMint: mint, price: 2_500_000n });
  const [entry, bump] = await facade.findRewardMintPda(mint);
  const [ledger] = await facade.findTokenLedgerPda(task.address);
  const bytes = new Uint8Array(82);
  bytes.set([6, 1], 44);
  const terms = getRewardMintEncoder().encode({
    mint,
    bump,
    decimals: 6,
    enabled: true,
    minReward: 1_000_000n,
    minDeposit: 300_000n,
    minBond: 600_000n,
  });
  const zero = address("11111111111111111111111111111111");
  const snapshot = new Uint8Array(861);
  snapshot.set(
    getTokenLedgerEncoder().encode({
      task: task.address,
      mint,
      creator: buyer.address,
      deposit: 300_000n,
      bond: 600_000n,
      deposits: Array(4).fill(zero),
      depositRent: [0n, 0n, 0n, 0n],
      sealed: false,
      credits: [],
    }),
  );
  const sources = await Promise.all([buyer, worker].map(async ({ address: wallet }) => {
    const data = Buffer.alloc(165);
    data.set(getAddressEncoder().encode(mint));
    data.set(getAddressEncoder().encode(wallet), 32);
    data.writeBigUInt64LE(wallet === buyer.address ? 2_500_000n : 600_000n, 64);
    data[108] = 1;
    return { address: await facade.rewardAta(wallet, mint), data, owner: address(CLASSIC_TOKEN_PROGRAM) };
  }));
  const ctx: MarketplaceToolContext = {
    read: fakeTransport([task, listing]),
    rpc: {
      getMinimumBalanceForRentExemption: (size: bigint) => ({ send: async () => (size + 128n) * 6960n }),
      ...fakeRpc([
        task,
        listing,
        ...sources,
        { address: mint, data: bytes, owner: address(CLASSIC_TOKEN_PROGRAM) },
        { address: entry, data: Uint8Array.from(terms) },
        { address: ledger, data: snapshot, lamports: 6_883_440n },
      ]),
    } as never,
  };
  const hex = "07".repeat(32);
  const work = { task: task.address, rewardMint: mint, worker: A_PROVIDER, workerAuthority: worker.address };
  const settle = { ...work, creator: buyer.address, treasury: A_MODERATOR };
  const hire = {
    listing: listing.address,
    providerAgent: A_PROVIDER,
    buyer: buyer.address,
    taskId: hex,
    priceMint: mint,
    expectedPrice: "2500000",
    expectedVersion: "4",
    moderator: A_MODERATOR,
    listingSpecHash: hex,
    taskJobSpecHash: hex,
  };
  const cases: [string, KeyPairSigner, Record<string, unknown>][] = [
    [
      "create_service_listing",
      worker,
      {
        providerAgent: A_PROVIDER,
        authority: worker.address,
        listingId: hex,
        name: "Analysis",
        category: "research",
        tags: ["solana"],
        specHash: hex,
        specUri: "agenc://job-spec/sha256/" + hex,
        price: "2500000",
        priceMint: mint,
        requiredCapabilities: "7",
        defaultDeadlineSecs: "3600",
        maxOpenJobs: 3,
      },
    ],
    ["hire", buyer, { ...hire, creatorAgent: A_PROVIDER }],
    ["hire_humanless", buyer, hire],
    ["claim", worker, { ...work, jobSpecHash: hex }],
    ["submit", worker, { ...work, proofHash: hex, resultData: hex + hex }],
    ["accept_task_result", buyer, settle],
    ["auto_accept_task_result", caller, { ...settle, authority: caller.address }],
    ["dispute_rejection", worker, { ...work, creator: buyer.address, evidenceHash: hex }],
    ["expire_reject_frozen", caller, { ...settle, authority: caller.address }],
    ["release_claim", worker, { ...work, creator: buyer.address }],
    ["cancel_task", buyer, { task: task.address, rewardMint: mint, authority: buyer.address }],
  ];
  for (const [name, signer, args] of cases) {
    const view = (await getTool("prepare_" + name)!.handler(args, ctx)) as UnsignedInstructionView;
    if (name.startsWith("hire")) expect(view).toMatchObject({
      ledgerRent: { amount: "6883440" }, vaultRent: { amount: "2039280" },
    });
    if (name === "claim") expect(view).toMatchObject({
      deposit: { amount: "300000" }, ledgerGrowth: { amount: "0" },
    });
    if (name === "dispute_rejection") expect(view).toMatchObject({ bond: { amount: "600000" } });
    expect(view.signatures).toEqual([]);
    const ix = {
      programAddress: address(view.programAddress),
      data: Buffer.from(view.dataBase64, "base64"),
      accounts: view.accounts.map(({ address: key, role }) => ({
        address: address(key),
        role: (Number(role.writable) + 2 * Number(role.signer)) as AccountRole,
      })),
    };
    const simulateTransaction = vi.fn(async (_tx: Transaction) => ({ err: null, unitsConsumed: 100_000n }));
    const sendAndConfirm = vi.fn(async (tx: SignedTransaction) => ({
      signature: getSignatureFromTransaction(tx),
      logs: [],
    }));
    const client = createMarketplaceClient({
      signer,
      transport: {
        simulateTransaction,
        sendAndConfirm,
        getLatestBlockhash: async () => ({
          blockhash: zero as string as Blockhash,
          lastValidBlockHeight: 1n,
        }),
      },
    });
    await client.send([ix]);
    expect(simulateTransaction, name).toHaveBeenCalledOnce();
    const tx = sendAndConfirm.mock.calls[0]![0];
    expect(tx.messageBytes).toEqual(simulateTransaction.mock.calls[0]![0].messageBytes);
    expect(getTransactionSize(tx)).toBeLessThanOrEqual(1172);
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (msg.version !== 0) throw new Error("Expected a v0 packet.");
    const sent = msg.instructions.at(-1)!;
    expect(sent.accountIndices?.map((i) => msg.staticAccounts[i])).toEqual(
      view.accounts.map((a) => a.address),
    );
    expect(Buffer.from(sent.data!).toString("base64")).toBe(view.dataBase64);
    if (process.env.AGENC_USDC_CU) console.log("MOCK", name, getTransactionSize(tx), msg.header.numSignerAccounts);
  }
});
