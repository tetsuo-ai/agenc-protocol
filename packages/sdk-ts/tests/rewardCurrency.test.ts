import { describe, it, expect } from "vitest";
import {
  money,
  USDC_MINT,
  tokenTerms,
  decodeRewardMintTerms,
  decodeTokenLedgerTerms,
  tokenLayout,
  tokenLedgerClaimSize,
} from "../src/rewardCurrency.js";

describe("reward currency", () => {
  it("uses decimal strings through u64 max", () => {
    expect(money("18446744073709551615", USDC_MINT)).toEqual({
      mint: USDC_MINT,
      decimals: 6,
      amount: "18446744073709551615",
      display: "18446744073709.551615 USDC",
    });
    expect(money(1n).display).toBe("0.000000001 SOL");
    expect(() => money("18446744073709551616")).toThrow();
    expect(() => money("1.2")).toThrow();
    expect(() => money(1n, "unknown")).toThrow();
    expect(money(3200n, "local", 3).display).toBe("3.2 local");
  });
  it("validates the enabled classic mint entry and applies both floors", () => {
    const key = new Uint8Array(32).fill(5);
    const mint = new Uint8Array(82);
    mint.set([6, 1, 1], 44); // initialized, freeze authority allowed
    const data = new Uint8Array(67);
    data.set([233, 63, 191, 22, 229, 91, 74, 155, ...key, 6, 1]);
    data[66] = 253;
    const view = new DataView(data.buffer);
    [1000000n, 300000n, 600000n].forEach((v, i) =>
      view.setBigUint64(42 + i * 8, v, true),
    );
    const read = () => decodeRewardMintTerms(data, key, 253, mint);
    expect(tokenTerms(1000000n, read())).toEqual({
      deposit: 300000n,
      bond: 600000n,
    });
    expect(tokenTerms(25000013n, read(), 3)).toEqual({
      deposit: 833333n,
      bond: 833333n,
    });
    expect(() => tokenTerms(999999n, read())).toThrow();
    for (const index of [0, 8, 40, 41, 66]) {
      data[index] ^= 1;
      expect(read).toThrow();
      data[index] ^= 1;
    }
    mint[45] = 0;
    expect(read).toThrow();
  });
  it("uses the bound ledger after delisting", () => {
    const data = new Uint8Array(733);
    const task = new Uint8Array(32).fill(1),
      mint = new Uint8Array(32).fill(2),
      creator = new Uint8Array(32).fill(3);
    data.set([156, 247, 9, 188, 54, 108, 85, 77, ...task, ...mint, ...creator]);
    data[104] = 4;
    data[112] = 9;
    expect(decodeTokenLedgerTerms(data, task, mint, creator)).toEqual({
      deposit: 4n,
      bond: 9n,
    });
    expect(() => decodeTokenLedgerTerms(data, task, creator, mint)).toThrow();
    expect(tokenLedgerClaimSize(data)).toBe(733);
    data[249] = 2;
    expect(tokenLedgerClaimSize(data)).toBe(813);
    data[249] = 13;
    expect(() => tokenLedgerClaimSize(data)).toThrow(/credits/);
  });
  it("preserves duplicate roles and fee order", () => {
    expect(tokenLayout("expire_reject_frozen", true, true).prefix).toEqual([
      "tokenLedger",
      "escrow",
      "tokenEscrowAta",
      "rewardMint",
      "tokenProgram",
      "creatorTokenAccount",
      "workerTokenAccount",
      "treasuryTokenAccount",
      "operatorTokenAccount",
      "referrerTokenAccount",
    ]);
    expect(tokenLayout("resolve_dispute", false, true).prefix).toEqual([
      "tokenLedger",
      "referrerTokenAccount",
    ]);
    expect(() => tokenLayout("purchase_good")).toThrow();
  });
});

import { address, createNoopSigner } from "@solana/kit";
import {
  facade,
  findEscrowPda,
  AGENC_COORDINATION_PROGRAM_ADDRESS,
} from "../src/index.js";
import { allowed } from "./rewardFixture.js";

it("binds task funding to the governed mint and escrow ATA before sending", async () => {
  const mint = address(USDC_MINT);
  const wallet = createNoopSigner(
    address("So11111111111111111111111111111111111111112"),
  );
  const request = {
    creatorAgent: AGENC_COORDINATION_PROGRAM_ADDRESS,
    creator: wallet,
    authority: wallet,
    taskId: new Uint8Array(32).fill(1),
    description: new Uint8Array(64).fill(9),
    rewardAmount: 1000000n,
    maxWorkers: 1,
    deadline: 1n,
    taskType: 0,
    requiredCapabilities: 1n,
    constraintHash: null,
    minReputation: 0,
    rewardMintArg: mint,
  };
  await expect(
    facade.createTask({ ...request, rewardToken: allowed(mint), constraintHash: new Uint8Array(32).fill(1) }),
  ).rejects.toThrow(/Private/);
  await expect(facade.createTask(request)).rejects.toThrow(/allowlist/);
  await expect(
    facade.createTask({ ...request, rewardToken: allowed(mint, false) }),
  ).rejects.toThrow(/allowlist/);
  await expect(
    facade.createTask({ ...request, rewardToken: allowed(mint), taskType: 3 }),
  ).rejects.toThrow(/SOL/);
  const ix = await facade.createTask({
    ...request,
    rewardToken: allowed(mint),
  });
  const keys = ix.accounts.map((a) => a.address);
  const [escrow] = await findEscrowPda({ task: keys[0] });
  expect(keys.slice(8, 11)).toEqual([
    mint,
    await facade.rewardAta(wallet.address, mint),
    await facade.rewardAta(escrow, mint),
  ]);
  expect(keys.slice(13)).toEqual([
    (await facade.findRewardMintPda(mint))[0],
    (await facade.findTokenLedgerPda(keys[0]))[0],
  ]);
  expect(
    (
      await facade.withdrawTokenCredit(
        keys[0],
        mint,
        wallet.address,
        wallet.address,
      )
    ).accounts[2].address,
  ).toBe(keys[10]);
});

it("wallet-only creator review uses the seven hire prefix accounts", async () => {
  const mint = address(USDC_MINT);
  const creator = createNoopSigner(
    address("So11111111111111111111111111111111111111112"),
  );
  const request = {
    creator,
    taskId: new Uint8Array(32).fill(7),
    requiredCapabilities: 1n,
    description: new Uint8Array(64).fill(4),
    rewardAmount: 1000000n,
    deadline: 600n,
    minReputation: 0,
    reviewWindowSecs: 3600n,
  };
  const sol = await facade.createTaskHumanless(request);
  expect(sol.accounts).toHaveLength(7);
  const ix = await facade.createTaskHumanless({
    ...request,
    rewardToken: allowed(mint),
  });
  expect(ix.accounts.slice(7, 12).map((m) => m.address)).toEqual([
    (await facade.findRewardMintPda(mint))[0],
    (await facade.findTokenLedgerPda(ix.accounts[0].address))[0],
    mint,
    await facade.rewardAta(creator.address, mint),
    await facade.rewardAta(ix.accounts[1].address, mint),
  ]);
  expect(ix.accounts).toHaveLength(14);
  await expect(
    facade.createTaskHumanless({
      ...request,
      rewardToken: allowed(mint, false),
    }),
  ).rejects.toThrow(/allowlist/);
});
