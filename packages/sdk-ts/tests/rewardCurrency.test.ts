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
  it("preserves whole zeros and trims only fractional zeros at every mint scale", () => {
    for (let decimals = 0; decimals <= 255; decimals++) {
      const unit = 10n ** BigInt(decimals);
      for (const value of [0n, 1n, 10n, 1000000000n, 1000200300n, 18446744073709551615n]) {
        let part = value % unit;
        let width = decimals;
        while (part !== 0n && part % 10n === 0n) {
          part /= 10n;
          width--;
        }
        const fraction = part ? "." + String(part).padStart(width, "0") : "";
        expect(money(value, "local", decimals).display).toBe(String(value / unit) + fraction + " local");
      }
    }
  });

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
    const data = new Uint8Array(861);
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
    expect(tokenLedgerClaimSize(data)).toBe(861);
    expect(() => decodeTokenLedgerTerms(data.slice(0, 733), task, mint, creator)).toThrow();
    expect(() => tokenLedgerClaimSize(data.slice(1))).toThrow();
    data[280] = 2;
    expect(() => tokenLedgerClaimSize(data)).toThrow();
    data[280] = 0;
    data[248] = 255; // paid rent, not a boolean
    data[281] = 2;
    expect(tokenLedgerClaimSize(data)).toBe(909);
    const grown = new Uint8Array(957);
    grown.set(data);
    grown[281] = 1;
    expect(tokenLedgerClaimSize(grown)).toBe(1005);
    grown[281] = 0;
    expect(tokenLedgerClaimSize(grown)).toBe(957);
    data[281] = 13;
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
    facade.createTask({ ...request, rewardToken: allowed(mint, true, wallet.address), constraintHash: new Uint8Array(32).fill(1) }),
  ).rejects.toThrow(/Private/);
  await expect(facade.createTask(request)).rejects.toThrow(/allowlist/);
  await expect(
    facade.createTask({ ...request, rewardToken: allowed(mint, false) }),
  ).rejects.toThrow(/allowlist/);
  await expect(
    facade.createTask({ ...request, rewardToken: allowed(mint, true, wallet.address), taskType: 3 }),
  ).rejects.toThrow(/SOL/);
  const ix = await facade.createTask({
    ...request,
    rewardToken: allowed(mint, true, wallet.address),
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
  await expect(facade.createTaskHumanless({
    ...request, rewardToken: allowed(mint, true, creator.address, 999999n),
  })).rejects.toThrow(/reward.*1 USDC.*SOL/);
  const sol = await facade.createTaskHumanless(request);
  expect(sol.accounts).toHaveLength(7);
  const ix = await facade.createTaskHumanless({
    ...request,
    rewardToken: allowed(mint, true, creator.address),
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

it("keeps a distinct withdrawal recipient writable without requiring a signature", async () => {
  const recipient = address(USDC_MINT);
  const ix = await facade.withdrawTokenCredit(AGENC_COORDINATION_PROGRAM_ADDRESS, recipient,
    address("11111111111111111111111111111111"), recipient);
  expect(ix.accounts[4]).toMatchObject({ address: recipient, role: 1 });
});

it("requires the failing classic Transfer inside the paying instruction to explain code 1", async () => {
  const { failedTokenPayment, CLASSIC_TOKEN_PROGRAM: token } = await import("../src/rewardCurrency.js");
  const { AGENC_COORDINATION_PROGRAM_ADDRESS: program } = await import("../src/generated/index.js");
  for (const [name, purpose] of [["CreateTaskHumanless","reward"],["ClaimTaskWithJobSpec","deposit"],["DisputeRejection","bond"]]) {
    const logs = [
      `Program ${program} invoke [1]`, `Program log: Instruction: ${name}`,
      `Program ${token} invoke [2]`, "Program log: Instruction: Transfer",
      "Program log: Error: insufficient funds", `Program ${token} consumed 4300 of 287791 compute units`,
      `Program ${token} failed: custom program error: 0x1`,
      `Program ${program} failed: custom program error: 0x1`,
    ];
    expect(failedTokenPayment({code:1, logs})).toBe(purpose);
    expect(failedTokenPayment({code:null, logs})).toBeNull();
    for (const unrelated of [[], logs.slice(2), logs.slice(0,5), logs.filter(line => !line.includes("insufficient")),
      logs.map(line => line.replace(token,"11111111111111111111111111111111")),
      logs.map(line => line.replace("Transfer", "CloseAccount")),
      logs.map(line => line.replace(String(name), "ReleaseClaim")),
      [...logs.slice(0,5), `Program ${token} success`, logs[2]!, ...logs.slice(5)]])
      expect(failedTokenPayment({code:1, logs:unrelated})).toBeNull();
  }
});

it("reports the missing deposit in USDC when a worker has no token account", async () => {
  const owner = address("11111111111111111111111111111111");
  await expect(facade.requireTokenPayment(async () => null, owner, address(USDC_MINT), 2_500_000n, "deposit", 6))
    .rejects.toMatchObject({ name: "TokenPaymentShortfall", shortfall: { mint: USDC_MINT, amount: "2500000", display: "2.5 USDC" } });
});

it("prices only a missing allocation and rejects invalid records and token accounts", async () => {
  const { getAgentStatsSize, getAgentStatsEncoder, tokenLedgerGrowth } = await import("../src/index.js");
  const owner = address("11111111111111111111111111111111");
  const mint = address(USDC_MINT);
  const minimum = async (size: number) => BigInt(size + 128)*6960n;
  const empty = {owner, data:new Uint8Array(), lamports:1000000n};
  for (const [lamports, expected] of [[0n,2039280n],[1000000n,1039280n],[2039280n,0n],[2500000n,0n]] as const) {
    const read = async () => ({...empty,lamports});
    expect(await facade.rewardAtaRent(read,minimum,owner,mint)).toBe(expected);
    await expect(facade.requireTokenPayment(read,owner,mint,1n,"deposit",6)).rejects.toThrow();
  }
  for (const bad of [{executable:true},{owner:mint},{data:Uint8Array.of(1)},{lamports:-1n}])
    await expect(facade.rewardAtaRent(async () => ({...empty,...bad}),minimum,owner,mint)).rejects.toThrow();
  const data = Uint8Array.from(getAgentStatsEncoder().encode({
    agent:mint, tasksRejected:0n, disputesWon:0n, disputesLost:0n, claimsExpired:0n,
    totalCancelled:0n,lastUpdated:0n,bump:255,reserved:new Uint8Array(32),
  }));
  const record = {owner:AGENC_COORDINATION_PROGRAM_ADDRESS, data, lamports:await minimum(getAgentStatsSize())};
  expect(await facade.workerRecordRent(async () => record,minimum,mint)).toBe(0n);
  await expect(facade.workerRecordRent(async () => record,minimum,owner)).rejects.toThrow();
  for (const bad of [{executable:true},{data:data.slice(1)},{lamports:record.lamports-1n}])
    await expect(facade.workerRecordRent(async () => ({...record,...bad}),minimum,mint)).rejects.toThrow();
  expect(await tokenLedgerGrowth({ledgerSize:909,claimLedgerSize:909,ledgerLamports:0n},minimum)).toBe(0n);
  const rent = await minimum(957);
  for (const funded of [rent-1n,rent,rent+1n])
    expect(await tokenLedgerGrowth({ledgerSize:909,claimLedgerSize:957,ledgerLamports:funded},minimum)).toBe(funded < rent ? 1n : 0n);
});

it("accepts only scalar base units when formatting a JSON reward", () => {
  const values: unknown[] = JSON.parse('[["1000001"], [1000001], [["1000001"]], {}, true, null]');
  for (const units of values) {
    expect(() => money(units as string, USDC_MINT)).toThrow(RangeError);
  }
  for (const units of [1_000_001, 1_000_001n, "1000001"]) {
    expect(money(units, USDC_MINT).display).toBe("1.000001 USDC");
  }
});
