import { describe, expect, it, vi } from "vitest";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionSize,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type Transaction,
  type TransactionPartialSigner,
} from "@solana/kit";
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
  getAddressLookupTableEncoder,
} from "@solana-program/address-lookup-table";
import {
  CLASSIC_TOKEN_PROGRAM,
  createMarketplaceClient,
  createRpcTransport,
  facade,
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
  type SignedTransaction,
  type Transport,
} from "../src/index.js";
import { freshSvm, seedProtocolConfig } from "../tests-e2e/harness.js";

const lifetime = { blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 1n };
const decode = (tx: Transaction) => getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
const key = async () => (await generateKeyPairSigner()).address;

async function fixture() {
  const payer = await generateKeyPairSigner();
  const signer: TransactionPartialSigner = {
    address: payer.address,
    signTransactions: vi.fn(payer.signTransactions),
  };
  const mint = await key(),
    treasury = await key(),
    table = await key();
  const svm = freshSvm();
  const protocol = await seedProtocolConfig(svm, treasury);
  const config = svm.getAccount(protocol);
  if (!config.exists) throw Error();
  const addresses = [
    protocol,
    address("11111111111111111111111111111111"),
    address(CLASSIC_TOKEN_PROGRAM),
    mint,
    treasury,
    await facade.rewardAta(treasury, mint),
  ];
  const state = {
    addresses,
    authority: null as Address | null,
    deactivationSlot: 0xffff_ffff_ffff_ffffn,
    lastExtendedSlot: 2n,
    lastExtendedSlotStartIndex: 0,
  };
  const snapshot = {
    slot: 3n,
    protocol: config,
    table: {
      address: table,
      programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS as Address,
      executable: false,
      data: Uint8Array.from(getAddressLookupTableEncoder().encode(state)),
    },
  };
  const simulateTransaction = vi.fn(async (_tx: Transaction) => ({
    unitsConsumed: 100_000n,
    err: null as unknown,
  }));
  const sendAndConfirm = vi.fn(async (tx: SignedTransaction) => ({
    signature: getSignatureFromTransaction(tx),
    logs: [],
  }));
  const getRewardLookupAccounts = vi.fn(async () => snapshot);
  const transport = {
    getLatestBlockhash: async () => lifetime,
    simulateTransaction,
    sendAndConfirm,
    getRewardLookupAccounts,
    resolveAddressLookupTables: vi.fn(async () => ({ [table]: addresses })),
  };
  const rewardLookupTable = { address: table, mint };
  const settings = { signer, transport, computeUnitLimit: 350_000, computeUnitPrice: 1_000n };
  const client = createMarketplaceClient({ ...settings, rewardLookupTable });
  const withdraw = await facade.withdrawTokenCredit(await key(), mint, treasury, payer.address);
  const pad = await key();
  function packet(bytes: number) {
    const build = (size: number): Instruction[] => [
      withdraw,
      { programAddress: pad, data: new Uint8Array(size) },
    ];
    const tx = compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(payer.address, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) =>
          appendTransactionMessageInstructions(
            [
              getSetComputeUnitLimitInstruction(350_000),
              getSetComputeUnitPriceInstruction(1_000),
              ...build(128),
            ],
            m,
          ),
      ),
    );
    return build(bytes - getTransactionSize(tx) + 128);
  }
  function untouched() {
    expect(signer.signTransactions).not.toHaveBeenCalled();
    expect(sendAndConfirm).not.toHaveBeenCalled();
  }
  return { client, packet, signer, state, snapshot, settings, transport, untouched, rewardLookupTable };
}

describe("reward packet admission", () => {
  it.each([1172, 1173])(
    "sizes the full signed v0 wire at %i bytes before choosing the table",
    async (size) => {
      const f = await fixture();
      await f.client.send(f.packet(size));
      const tx = f.transport.sendAndConfirm.mock.calls[0]![0];
      expect(f.transport.simulateTransaction).toHaveBeenCalledOnce();
      expect(f.transport.simulateTransaction.mock.calls[0]![0].messageBytes).toEqual(tx.messageBytes);
      expect(f.transport.getRewardLookupAccounts).toHaveBeenCalledTimes(size === 1172 ? 0 : 1);
      expect(getTransactionSize(tx)).toBe(size === 1172 ? 1172 : 1173 - 3 * 31 + 34);
    },
  );

  it("refuses 1173 without a configured table, including an untrusted per-send table", async () => {
    const f = await fixture();
    const client = createMarketplaceClient(f.settings);
    await expect(client.send(f.packet(1173))).rejects.toThrow(/lookup table/i);
    await expect(
      client.send(f.packet(1173), { addressLookupTableAddresses: [f.rewardLookupTable.address] }),
    ).rejects.toThrow(/lookup table/i);
    f.untouched();
  });

  it("refuses packets still too large after compression before estimating", async () => {
    const f = await fixture();
    const estimateComputeBudget = vi.fn(async () => ({ computeUnitLimit: 350_000, computeUnitPrice: 1000n }));
    const client = createMarketplaceClient({
      ...f.settings,
      rewardLookupTable: f.rewardLookupTable,
      estimateComputeBudget,
    });
    await expect(client.send(f.packet(1300))).rejects.toThrow(/1172/);
    expect(estimateComputeBudget).not.toHaveBeenCalled();
    f.untouched();
  });

  it.each([
    "wrong table",
    "owner",
    "uninitialized",
    "authority",
    "deactivated",
    "same slot",
    "order",
    "extra",
    "stale treasury",
    "config owner",
  ])("refuses %s", async (defect) => {
    const f = await fixture();
    const { state, snapshot } = f;
    if (defect === "wrong table") snapshot.table.address = await key();
    if (defect === "owner") snapshot.table.programAddress = await key();
    if (defect === "config owner")
      Object.assign(snapshot, { protocol: { ...snapshot.protocol, programAddress: await key() } });
    if (defect === "authority") state.authority = await key();
    if (defect === "deactivated") state.deactivationSlot = 800n;
    if (defect === "same slot") snapshot.slot = state.lastExtendedSlot;
    if (defect === "order") state.addresses.reverse();
    if (defect === "extra") state.addresses.push(await key());
    if (defect === "stale treasury") {
      const other = await key();
      state.addresses[4] = other;
      state.addresses[5] = await facade.rewardAta(other, f.rewardLookupTable.mint);
    }
    snapshot.table.data = Uint8Array.from(getAddressLookupTableEncoder().encode(state));
    if (defect === "uninitialized") snapshot.table.data[0] = 0;
    await expect(f.client.send(f.packet(1173))).rejects.toThrow(/table|protocol/i);
    expect(f.transport.simulateTransaction).not.toHaveBeenCalled();
    f.untouched();
  });

  it.each(["missing", "failed", "empty", "margin", "no limit"])(
    "refuses %s simulation or budget before signing",
    async (defect) => {
      const f = await fixture();
      if (defect === "missing") delete (f.transport as Transport).simulateTransaction;
      if (defect === "failed")
        f.transport.simulateTransaction.mockResolvedValue({ err: "failure", unitsConsumed: 1n });
      if (defect === "empty")
        f.transport.simulateTransaction.mockResolvedValue({ err: null, unitsConsumed: 0n });
      if (defect === "margin")
        f.transport.simulateTransaction.mockResolvedValue({ err: null, unitsConsumed: 291_667n });
      await expect(
        f.client.send(f.packet(900), defect === "no limit" ? { computeBudget: false } : {}),
      ).rejects.toThrow(/simulat|compute|margin/i);
      f.untouched();
    },
  );

  it.each(["message", "signature"])("withholds a changed %s before the send guard", async (part) => {
    const f = await fixture();
    const guard = vi.fn();
    await expect(
      f.client.send(f.packet(900), {
        assertAuthorized: guard,
        onSigned(tx) {
          const field = part === "message" ? tx.messageBytes : tx.signatures[f.signer.address];
          (field as unknown as Uint8Array)[10] ^= 1;
        },
      }),
    ).rejects.toThrow(/changed/i);
    expect(guard.mock.calls.map((args) => args[0])).toEqual(["sign"]);
    expect(f.transport.sendAndConfirm).not.toHaveBeenCalled();
  });
});

it("refuses a preselected lookup on a guard even for a short reward message", async () => {
  const f = await fixture();
  const [ix, guard] = f.packet(900);
  const loaded = {
    address: f.rewardLookupTable.mint,
    role: 0 as const,
    lookupTableAddress: await key(),
    addressIndex: 1,
  };
  await expect(f.client.send([ix, { ...guard, accounts: [loaded] }])).rejects.toThrow(/lookup table/);
  f.untouched();
});

it("keeps an invoked program static even when a setup instruction shares its key", async () => {
  const f = await fixture();
  const [ix, guard] = f.packet(1210);
  await f.client.send([{ ...guard, programAddress: address(CLASSIC_TOKEN_PROGRAM) }, ix]);
  const msg = decode(f.transport.sendAndConfirm.mock.calls[0]![0]);
  expect(msg.staticAccounts).toContain(CLASSIC_TOKEN_PROGRAM);
  expect(msg.staticAccounts[0]).toBe(f.signer.address);
  if (msg.version !== 0) throw Error();
  expect(msg.addressTableLookups![0].readonlyIndexes).not.toContain(2);
  expect(msg.instructions[2].data).toEqual(guard.data);
});

it("refuses a missing co-signer without using the payer", async () => {
  const f = await fixture();
  const [ix, guard] = f.packet(900);
  await expect(
    f.client.send([ix, { ...guard, accounts: [{ address: await key(), role: 2 }] }]),
  ).rejects.toThrow(/sign/i);
  f.untouched();
});

it("verifies signatures against the simulated message before dispatch", async () => {
  const f = await fixture();
  vi.mocked(f.signer.signTransactions).mockImplementation(
    async () => [{ [f.signer.address]: new Uint8Array(64) }] as never,
  );
  await expect(f.client.send(f.packet(900))).rejects.toThrow(/signature/i);
  expect(f.transport.sendAndConfirm).not.toHaveBeenCalled();
});

it("withholds a modifying signer's changed instruction list from the next signer", async () => {
  const f = await fixture();
  const other = await generateKeyPairSigner();
  const [ix, guard] = f.packet(900);
  const signer = {
    address: other.address,
    modifyAndSignTransactions: async (txs: Transaction[]) => {
      const signatures = await other.signTransactions(txs as never);
      return txs.map((tx, i) => {
        const messageBytes = Uint8Array.from(tx.messageBytes);
        messageBytes[messageBytes.length - 3] ^= 1;
        return { ...tx, messageBytes, signatures: { ...tx.signatures, ...signatures[i] } };
      });
    },
  };
  const meta = { address: other.address, role: 2 as const, signer };
  await expect(f.client.send([ix, { ...guard, accounts: [meta] }])).rejects.toThrow(/changed/i);
  f.untouched();
});

it.each(["ok", "stale", "compute"])(
  "rechecks table, estimator and simulation on a proven RPC retry (%s)",
  async (change) => {
    const f = await fixture();
    let attempts = 0;
    const rpc = {
      getSignatureStatuses: () => ({
        send: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }),
      }),
      sendTransaction: () => ({
        send: async () => {
          if (++attempts === 1) {
            if (change === "stale") f.snapshot.slot = 2n;
            if (change === "compute")
              f.transport.simulateTransaction.mockResolvedValue({ err: null, unitsConsumed: 300000n });
            throw { code: -32002, context: { err: "BlockhashNotFound" } };
          }
          return "submitted";
        },
      }),
    };
    const submit = createRpcTransport({ rpc: rpc as never, pollIntervalMs: 1 });
    const transport = {
      ...f.transport,
      sendAndConfirm: submit.sendAndConfirm,
      getLatestBlockhash: async () => ({ ...lifetime, blockhash: (await key()) as string as Blockhash }),
    };
    const estimateComputeBudget = vi.fn(async (ix: readonly Instruction[]) => {
      (ix[0].data as unknown as Uint8Array)[0] ^= 1;
      return { computeUnitLimit: 350000, computeUnitPrice: 1000n };
    });
    const client = createMarketplaceClient({
      ...f.settings,
      transport,
      estimateComputeBudget,
      rewardLookupTable: f.rewardLookupTable,
    });
    const instructions = f.packet(1173);
    const original = Uint8Array.from(instructions[0].data!);
    const pending = client.send(instructions);
    (instructions[0].data as unknown as Uint8Array)[1] ^= 1;
    if (change === "ok") await expect(pending).resolves.toMatchObject({ logs: [] });
    else await expect(pending).rejects.toThrow(/table|margin/i);
    expect(attempts).toBe(change === "ok" ? 2 : 1);
    expect(f.signer.signTransactions).toHaveBeenCalledTimes(attempts);
    expect(transport.getRewardLookupAccounts).toHaveBeenCalledTimes(2);
    expect(estimateComputeBudget).toHaveBeenCalledTimes(change === "stale" ? 1 : 2);
    expect(transport.simulateTransaction).toHaveBeenCalledTimes(change === "stale" ? 1 : 2);
    for (const [tx] of transport.simulateTransaction.mock.calls) {
      const msg = decode(tx);
      if (msg.version !== 0) throw Error();
      expect(msg.instructions[2].data).toEqual(original);
      expect(msg.addressTableLookups).toHaveLength(1);
    }
  },
);

it("rejects a missing on-chain table and a different mint", async () => {
  const f = await fixture();
  f.transport.getRewardLookupAccounts.mockResolvedValue({ ...f.snapshot, table: null } as never);
  await expect(f.client.send(f.packet(1173))).rejects.toThrow(/table/i);
  const client = createMarketplaceClient({
    ...f.settings,
    rewardLookupTable: { ...f.rewardLookupTable, mint: await key() },
  });
  await expect(client.send(f.packet(1173))).rejects.toThrow(/mint/i);
  expect(f.transport.getRewardLookupAccounts).toHaveBeenCalledOnce();
  f.untouched();
});
it("never substitutes a generic table for a short reward packet", async () => {
  const f = await fixture();
  await expect(
    f.client.send(f.packet(900), { addressLookupTableAddresses: [f.rewardLookupTable.address] }),
  ).rejects.toThrow(/table/);
  expect(f.transport.resolveAddressLookupTables).not.toHaveBeenCalled();
  f.untouched();
});

it("keeps ordinary SOL sends and caller-selected v0 tables when the generated builder defaults the token program", async () => {
  const f = await fixture();
  const task = await key();
  const ix = await facade.cancelTask({ task, authority: f.signer, workerBondAuthority: task });
  expect(ix.accounts[7].address).toBe(ix.programAddress);
  expect(ix.accounts[8].address).toBe(CLASSIC_TOKEN_PROGRAM);
  await f.client.send([ix]);
  expect(f.transport.simulateTransaction).not.toHaveBeenCalled();
  await f.client.send([ix], { addressLookupTableAddresses: [f.rewardLookupTable.address] });
  expect(f.transport.resolveAddressLookupTables).toHaveBeenCalledOnce();
  expect(f.transport.getRewardLookupAccounts).not.toHaveBeenCalled();
  expect(f.transport.simulateTransaction).not.toHaveBeenCalled();
  expect(f.transport.sendAndConfirm).toHaveBeenCalledTimes(2);
});

it("keeps duplicate roles in order while loading the effective writable key once", async () => {
  const f = await fixture();
  const [ix, guard] = f.packet(1173);
  const treasury = f.state.addresses[4];
  const mint = f.rewardLookupTable.mint;
  const accounts = [
    { address: treasury, role: 0 as const },
    { address: mint, role: 0 as const },
    { address: treasury, role: 1 as const },
    { address: f.signer.address, role: 2 as const },
  ];
  await f.client.send([{ ...guard, accounts }, ix]);
  const msg = decode(f.transport.sendAndConfirm.mock.calls[0]![0]);
  if (msg.version !== 0) throw Error();
  const [lookup] = msg.addressTableLookups!;
  expect(lookup.writableIndexes).toEqual([4]);
  expect(lookup.readonlyIndexes).toContain(3);
  const keys = [
    ...msg.staticAccounts,
    ...lookup.writableIndexes.map((i) => f.state.addresses[i]),
    ...lookup.readonlyIndexes.map((i) => f.state.addresses[i]),
  ];
  expect(keys.filter((k) => k === treasury)).toHaveLength(1);
  expect(msg.instructions[2].accountIndices?.map((i) => keys[i])).toEqual(accounts.map((m) => m.address));
  expect(msg.instructions[3].accountIndices?.map((i) => keys[i])).toEqual(ix.accounts!.map((m) => m.address));
});

describe("RPC reward lookup pair", () => {
  it.each([
    "empty response",
    "truncated response",
    "missing table",
    "missing protocol",
    "null table",
    "null protocol",
    "absent table data",
    "absent protocol data",
    "null table data",
    "null protocol data",
    "truncated table data",
    "truncated protocol data",
    "valid pair",
  ])("checks %s before signing a large packet", async (scenario) => {
    const f = await fixture();
    const { table, protocol, slot } = f.snapshot;
    const encode = (account: typeof table | typeof protocol) => ({
      owner: account.programAddress,
      executable: false,
      data: [Buffer.from(account.data).toString("base64"), "base64"],
    });
    const value: unknown[] = [encode(table), encode(protocol)];
    if (scenario === "empty response") value.length = 0;
    if (scenario === "truncated response") value.length = 1;
    const index = scenario.includes("table") ? 0 : 1;
    if (scenario.startsWith("missing")) delete value[index];
    if (scenario === "null table" || scenario === "null protocol") value[index] = null;
    if (scenario.endsWith("data")) {
      const account = encode(index === 0 ? table : protocol);
      const data = scenario.startsWith("truncated")
        ? [account.data[0].slice(0, 4), "base64"]
        : scenario.startsWith("null") ? null : undefined;
      value[index] = { ...account, data };
    }
    const rpc = {
      getMultipleAccounts: vi.fn(() => ({ send: async () => ({ context: { slot }, value }) })),
      getLatestBlockhash: vi.fn(),
      getEpochInfo: vi.fn(),
      getSignatureStatuses: vi.fn(),
      sendTransaction: vi.fn(),
    };
    const { getRewardLookupAccounts } = createRpcTransport({ rpc });
    const client = createMarketplaceClient({
      ...f.settings,
      rewardLookupTable: f.rewardLookupTable,
      transport: { ...f.transport, getRewardLookupAccounts },
    });
    const sent = client.send(f.packet(1173));
    if (scenario === "valid pair") {
      await sent;
      expect(f.signer.signTransactions).toHaveBeenCalledOnce();
      expect(f.transport.sendAndConfirm).toHaveBeenCalledOnce();
    } else {
      await expect(sent).rejects.toThrow(
        index === 0 ? /invalid frozen reward lookup table/i : /invalid protocol configuration/i,
      );
      expect(f.transport.simulateTransaction).not.toHaveBeenCalled();
      f.untouched();
    }
    expect(rpc.getMultipleAccounts).toHaveBeenCalledExactlyOnceWith(
      [table.address, protocol.address], { encoding: "base64", commitment: "confirmed" },
    );
  });
});
