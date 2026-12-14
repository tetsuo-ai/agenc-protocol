import { describe, expect, it, vi } from "vitest";
import { AccountRole, address, createNoopSigner, getAddressDecoder, type Address } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS as program,
  ASSOCIATED_TOKEN_PROGRAM,
  CLASSIC_TOKEN_PROGRAM,
  facade,
  findEscrowPda,
  getServiceListingEncoder,
  ListingState,
  USDC_MINT,
} from "../src/index.js";
import { withRewardAccounts } from "../src/facade/reward-token.js";
import { slots } from "../src/facade/reward-slots.js";
import { allowed } from "./rewardFixture.js";

const mint = address(USDC_MINT);
const bytes = (n: number) => new Uint8Array(32).fill(n);
const key = (n: number) => getAddressDecoder().decode(bytes(n));
const creator = createNoopSigner(key(1));
const listing = key(2);
const providerAgent = key(3);
const authority = createNoopSigner(key(4));
const price = 1_000_000n;
const hire = {
  creator, listing, providerAgent, taskId: bytes(5), expectedPrice: price, expectedVersion: 1n,
  reviewWindowSecs: 3600n, listingSpecHash: bytes(6), taskJobSpecHash: bytes(6), moderator: key(7),
};
const update = {
  listing, providerAgent, authority, specHash: null, specUri: null, tags: null,
  requiredCapabilities: null, defaultDeadlineSecs: null, maxOpenJobs: 2,
  operator: null, operatorFeeBps: null,
};

function payments(balance = price, listingPrice = price) {
  const source = allowed(mint, true, creator.address, balance);
  const data = getServiceListingEncoder().encode({
    providerAgent, authority: authority.address, listingId: bytes(8), name: bytes(9),
    category: bytes(10), tags: new Uint8Array(64), specHash: hire.listingSpecHash, specUri: "spec",
    price: listingPrice, priceMint: mint, requiredCapabilities: 1n, defaultDeadlineSecs: 3600n,
    operator: key(11), operatorFeeBps: 0, state: ListingState.Active, maxOpenJobs: 1,
    openJobs: 0, totalHires: 0n, totalRating: 0n, ratingCount: 0, version: 1n,
    createdAt: 0n, updatedAt: 0n, bump: 254, reserved: bytes(0),
  });
  const readAccount = vi.fn(async (account: Address) =>
    account === listing ? { owner: program, data } : source.readAccount(account),
  );
  return { mint, readAccount };
}

describe("required reward inputs", () => {
  it.each(["listing", "task", "creator", "escrow"])(
    "refuses a missing %s in a wallet hire before reading accounts",
    async (role) => {
      const rewardToken = payments();
      const ix = await facade.hireFromListingHumanless(hire);
      const accounts = [...ix.accounts];
      delete accounts[slots.hire_from_listing_humanless.split(" ").indexOf(role)];
      await expect(withRewardAccounts(
        "hire_from_listing_humanless", { rewardToken }, Promise.resolve({ ...ix, accounts }),
      )).rejects.toThrow(new RegExp("missing.*" + role, "i"));
      expect(rewardToken.readAccount).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])("funds the creator's hire in layout order (humanless %s)", async (humanless) => {
    const rewardToken = payments();
    const build = (token: typeof rewardToken) => humanless
      ? facade.hireFromListingHumanless({ ...hire, rewardToken: token })
      : facade.hireFromListing({ ...hire, creatorAgent: key(12), authority: creator, rewardToken: token });
    const ix = await build(rewardToken);
    const [task, escrow] = ix.accounts;
    const [entry] = await facade.findRewardMintPda(mint);
    const source = await facade.rewardAta(creator.address, mint);
    expect(rewardToken.readAccount.mock.calls).toEqual([[listing], [entry], [mint], [source]]);
    expect(ix.accounts.slice(humanless ? 14 : 16).map((a) => a.address)).toEqual([
      entry, (await facade.findTokenLedgerPda(task.address))[0], mint, source,
      await facade.rewardAta(escrow.address, mint), CLASSIC_TOKEN_PROGRAM, ASSOCIATED_TOKEN_PROGRAM,
    ]);
    await expect(build(payments(price - 1n))).rejects.toThrow(/reward.*1 USDC/);
  });

  it.each([null, price])("updates a listing without a task (price %s)", async (newPrice) => {
    const rewardToken = payments();
    const ix = await facade.updateServiceListing({ ...update, price: newPrice, rewardToken });
    const [entry] = await facade.findRewardMintPda(mint);
    expect(ix.accounts.slice(4).map((a) => a.address)).toEqual(newPrice ? [entry] : []);
    expect(rewardToken.readAccount.mock.calls).toEqual(newPrice ? [[listing], [entry], [mint]] : [[listing]]);
  });
});

it("binds a withdrawal to the ledger, escrow and writable recipient", async () => {
  const task = key(20);
  const recipient = key(21);
  const ix = await facade.withdrawTokenCredit(task, mint, creator.address, recipient);
  const [escrow] = await findEscrowPda({ task });
  expect(ix.accounts.map((a) => a.address)).toEqual([
    (await facade.findTokenLedgerPda(task))[0], escrow, await facade.rewardAta(escrow, mint),
    mint, recipient, await facade.rewardAta(recipient, mint), creator.address, CLASSIC_TOKEN_PROGRAM,
  ]);
  expect(ix.accounts[4].role).toBe(AccountRole.WRITABLE);
});

it("requires bigint above the safe integer range for a token reward", async () => {
  const exact = 9_007_199_254_740_993n;
  const rewardToken = allowed(mint, true, creator.address, exact);
  const request = {
    creator, taskId: bytes(20), requiredCapabilities: 1n, description: new Uint8Array(64).fill(1),
    deadline: 3600n, minReputation: 0, reviewWindowSecs: 3600n, rewardToken,
  };
  const ix = await facade.createTaskHumanless({ ...request, rewardAmount: exact });
  const { getCreateTaskHumanlessInstructionDataDecoder } = await import("../src/index.js");
  expect(getCreateTaskHumanlessInstructionDataDecoder().decode(ix.data).rewardAmount).toBe(exact);
  await expect(facade.createTaskHumanless({ ...request, rewardAmount: Number(exact) }))
    .rejects.toThrow(/safe integer|bigint|base units/i);
});

it("requires an exact token price on a listing update", async () => {
  const rewardToken = payments();
  const exact = 9_007_199_254_740_993n;
  await expect(facade.updateServiceListing({ ...update, rewardToken, price: exact })).resolves.toBeDefined();
  await expect(facade.updateServiceListing({ ...update, rewardToken, price: Number(exact) }))
    .rejects.toThrow(/safe integer|bigint|base units/i);
});

it.each(["create", "dependent", "listing", "update Some", "hire", "wallet hire"])(
  "rejects an unsafe token amount before account reads for %s", async (operation) => {
    const units = Number.MAX_SAFE_INTEGER + 1;
    const rewardToken = payments(BigInt(units), BigInt(units));
    const task = {
      creator, authority: creator, creatorAgent: key(16), taskId: bytes(20), requiredCapabilities: 1n,
      description: new Uint8Array(64).fill(1), rewardAmount: units, deadline: 3600n, minReputation: 0,
      maxWorkers: 1, taskType: 0, constraintHash: null, rewardMintArg: mint, rewardToken,
    };
    const build = () => {
      switch (operation) {
        case "create": return facade.createTask(task);
        case "dependent": return facade.createDependentTask({ ...task, parentTask: key(18), dependencyType: 1 });
        case "listing": return facade.createServiceListing({
          providerAgent, authority, listingId: bytes(9), name: "Editing", category: "translation",
          tags: ["notes"], specHash: bytes(7), specUri: "spec", price: units, priceMint: mint,
          requiredCapabilities: 1n, defaultDeadlineSecs: 3600n, maxOpenJobs: 1,
          operator: null, operatorFeeBps: 0, rewardToken,
        });
        case "update Some": return facade.updateServiceListing({
          ...update, rewardToken, price: { __option: "Some", value: units },
        });
        case "hire": return facade.hireFromListing({
          ...hire, creatorAgent: key(12), authority: creator, expectedPrice: units, rewardToken,
        });
        default: return facade.hireFromListingHumanless({ ...hire, expectedPrice: units, rewardToken });
      }
    };
    await expect(build()).rejects.toThrow(/safe integer|bigint|base units/i);
    expect(rewardToken.readAccount).not.toHaveBeenCalled();
  },
);

it.each([true, false])("checks an explicit escrow against the hire's task (humanless %s)", async humanless => {
  const rewardToken = payments();
  const build = (escrow: Address) => humanless
    ? facade.hireFromListingHumanless({ ...hire, escrow, rewardToken })
    : facade.hireFromListing({ ...hire, creatorAgent: key(12), authority: creator, escrow, rewardToken });
  const task = (await facade.hireFromListingHumanless(hire)).accounts[0].address;
  const [expected] = await findEscrowPda({ task });
  const [previous] = await findEscrowPda({ task: key(25) });
  await expect(build(previous)).rejects.toThrow(/escrow/i);
  expect(rewardToken.readAccount).not.toHaveBeenCalled();
  const ix = await build(expected);
  expect(ix.accounts[1].address).toBe(expected);
  expect(ix.accounts.at(-3)?.address).toBe(await facade.rewardAta(expected, mint));
});
