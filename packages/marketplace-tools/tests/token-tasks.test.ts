import { expect, it } from "vitest";
import { address, getAddressEncoder } from "@solana/kit";
import {
  facade,
  USDC_MINT,
  CLASSIC_TOKEN_PROGRAM,
  ASSOCIATED_TOKEN_PROGRAM,
} from "@tetsuo-ai/marketplace-sdk";
import {
  getTool,
  type MarketplaceToolContext,
  type UnsignedInstructionView,
} from "../src/index.js";
import {
  A_LISTING_PDA,
  A_AUTHORITY,
  A_PROVIDER,
  A_TASK_PDA,
  A_MODERATOR,
  A_CREATOR,
  encodeTask,
  encodeListing,
  fakeRpc,
  fakeTransport,
} from "./fixtures.js";

const mint = address(USDC_MINT);
const hex = "07".repeat(32);
const task = encodeTask({ rewardMint: mint, reward: 1000000n });
const listing = encodeListing({ priceMint: mint, price: 2500000n });
const encode = getAddressEncoder();
async function context(enabled = true): Promise<MarketplaceToolContext> {
  const [entry, bump] = await facade.findRewardMintPda(mint);
  const [ledger] = await facade.findTokenLedgerPda(task.address);
  const mintBytes = Buffer.alloc(82);
  mintBytes.set([6, 1, 1], 44);
  const terms = Buffer.alloc(67);
  terms.set([
    233,
    63,
    191,
    22,
    229,
    91,
    74,
    155,
    ...encode.encode(mint),
    6,
    +enabled,
  ]);
  terms[66] = bump;
  [1000000n, 300000n, 600000n].forEach((n, i) =>
    terms.writeBigUInt64LE(n, 42 + i * 8),
  );
  const snapshot = Buffer.alloc(733);
  snapshot.set([
    156,
    247,
    9,
    188,
    54,
    108,
    85,
    77,
    ...encode.encode(task.address),
    ...encode.encode(mint),
    ...encode.encode(A_CREATOR),
  ]);
  snapshot.writeBigUInt64LE(300000n, 104);
  snapshot.writeBigUInt64LE(600000n, 112);
  return {
    read: fakeTransport([task, listing]),
    rpc: fakeRpc([
      listing,
      task,
      { address: entry, data: terms },
      { address: ledger, data: snapshot },
      { address: mint, owner: address(CLASSIC_TOKEN_PROGRAM), data: mintBytes },
    ]) as never,
  };
}
it("projects minted rewards and applies a threshold only within its denomination", async () => {
  const ctx = await context();
  const open = getTool("list_open_tasks")!;
  expect(await open.handler({ minReward: "1" }, ctx)).toMatchObject({
    tasks: [],
  });
  expect(
    await open.handler({ rewardMint: mint, minReward: "1000000" }, ctx),
  ).toMatchObject({
    tasks: [
      { reward: { amount: "1000000", display: "1 USDC", mint, decimals: 6 } },
    ],
  });
  expect(await getTool("list_listings")!.handler({}, ctx)).toMatchObject({
    listings: [
      {
        priceValue: {
          amount: "2500000",
          display: "2.5 USDC",
          mint,
          decimals: 6,
        },
      },
    ],
  });
});
it("checks governance and supplies the provider ATA on a new listing", async () => {
  const tool = getTool("prepare_create_service_listing")!;
  const args = {
    providerAgent: A_PROVIDER,
    authority: A_AUTHORITY,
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
  };
  await expect(tool.handler(args, await context(false))).rejects.toThrow(
    /allowlist/,
  );
  const ix = (await tool.handler(
    args,
    await context(),
  )) as UnsignedInstructionView;
  expect(ix.accounts.slice(-4).map((a) => a.address)).toEqual([
    mint,
    await facade.rewardAta(A_AUTHORITY, mint),
    CLASSIC_TOKEN_PROGRAM,
    ASSOCIATED_TOKEN_PROGRAM,
  ]);
  expect(ix).toMatchObject({ priceValue: { display: "2.5 USDC" } });
});
for (const name of ["prepare_hire", "prepare_hire_humanless"])
  it(name + " binds the price, currency and canonical buyer ATA", async () => {
    const tool = getTool(name)!;
    const args = {
      listing: A_LISTING_PDA,
      providerAgent: A_PROVIDER,
      buyer: A_AUTHORITY,
      taskId: hex,
      priceMint: mint,
      ...(name === "prepare_hire" && { creatorAgent: A_PROVIDER }),
      expectedPrice: "2500000",
      expectedVersion: "4",
      moderator: A_MODERATOR,
      listingSpecHash: hex,
      taskJobSpecHash: hex,
    };
    const ctx = await context();
    await expect(
      tool.handler({ ...args, expectedPrice: "1000000" }, ctx),
    ).rejects.toThrow(/price changed/);
    const ix = (await tool.handler(args, ctx)) as UnsignedInstructionView;
    expect(ix.accounts.slice(-7, -3).map((a) => a.address)).toEqual([
      (await facade.findRewardMintPda(mint))[0],
      (await facade.findTokenLedgerPda(address(ix.accounts[0]!.address)))[0],
      mint,
      await facade.rewardAta(A_AUTHORITY, mint),
    ]);
    expect(ix).toMatchObject({ priceValue: { display: "2.5 USDC" } });
  });
it("uses the immutable claim deposit after delisting and keeps the dependency last", async () => {
  const ix = (await getTool("prepare_claim")!.handler(
    {
      task: A_TASK_PDA,
      worker: A_PROVIDER,
      workerAuthority: A_AUTHORITY,
      jobSpecHash: hex,
      rewardMint: mint,
      parentTask: A_CREATOR,
    },
    await context(false),
  )) as UnsignedInstructionView;
  expect(ix.accounts.slice(-3).map((a) => a.address)).toEqual([
    await facade.rewardAta(A_AUTHORITY, mint),
    ASSOCIATED_TOKEN_PROGRAM,
    A_CREATOR,
  ]);
  expect(ix).toMatchObject({
    reward: { display: "1 USDC" },
    deposit: { display: "0.3 USDC" },
    bond: { display: "0.6 USDC" },
  });
});
