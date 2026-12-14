import { expect, it, vi } from "vitest";
import {
  address,
  generateKeyPairSigner,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionSize,
  type Address,
  type Instruction,
  type RpcTransport,
  type Transaction,
} from "@solana/kit";
import {
  getAddressLookupTableEncoder,
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
} from "@solana-program/address-lookup-table";
import { CLASSIC_TOKEN_PROGRAM, facade, SURFACE_REVISION_OFFSET } from "@tetsuo-ai/marketplace-sdk";
import { seedProtocolConfig } from "@tetsuo-ai/marketplace-sdk/testing";
import { LiteSVM } from "litesvm";
import { createRpcChain, SYSTEM_PROGRAM_ADDRESS } from "../src/chain.js";
import { wireBudget } from "../src/priority-fee.js";

async function setup(fault?: string) {
  const payer = await generateKeyPairSigner();
  const signer = { ...payer, signTransactions: vi.fn(payer.signTransactions) };
  const key = async () => (await generateKeyPairSigner()).address;
  const treasury = await key(),
    mint = await key(),
    table = await key();
  const svm = new LiteSVM();
  const protocol = await seedProtocolConfig(svm, treasury);
  const config = svm.getAccount(protocol);
  if (!config.exists) throw new Error();
  const data = Buffer.from(config.data);
  data[SURFACE_REVISION_OFFSET] = 9;
  const addresses = [
    protocol,
    SYSTEM_PROGRAM_ADDRESS,
    address(CLASSIC_TOKEN_PROGRAM),
    mint,
    treasury,
    await facade.rewardAta(treasury, mint),
  ];
  const alt = getAddressLookupTableEncoder().encode({
    addresses,
    authority: null,
    deactivationSlot: 0xffff_ffff_ffff_ffffn,
    lastExtendedSlot: 1n,
    lastExtendedSlotStartIndex: 0,
  });
  const account = (owner: Address, bytes: Uint8Array) => ({
    owner,
    data: [Buffer.from(bytes).toString("base64"), "base64"],
    executable: false,
    lamports: 1,
    rentEpoch: 0,
    space: bytes.length,
  });
  const protocolAccount = account(config.programAddress, data);
  const context = { slot: 2 };
  const probes: Transaction[] = [],
    sends: Transaction[] = [];
  const transport: RpcTransport = async ({ payload }) => {
    const { method, params, id } = payload as { method: string; params: unknown[]; id: string };
    let result: unknown;
    if (method === "getAccountInfo") result = { context, value: protocolAccount };
    else if (method === "getMultipleAccounts") {
      expect(params[0]).toEqual([table, protocol]);
      result = {
        context,
        value: [account(ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS, Uint8Array.from(alt)), protocolAccount],
      };
    } else if (method === "simulateTransaction") {
      const tx = getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"));
      probes.push(tx);
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (msg.version !== 0) throw new Error();
      const tables = msg.addressTableLookups ?? [];
      const preBalances = Array(
        msg.staticAccounts.length +
          tables.reduce((n, t) => n + t.writableIndexes.length + t.readonlyIndexes.length, 0),
      ).fill(1_000_000);
      const priced = wireBudget(tx)!.computeUnitPrice !== 0n;
      const fee = priced ? (fault === "fee" ? 5121 : 5120) : 5000;
      const postBalances = [...preBalances];
      postBalances[0] -= fee + 42;
      postBalances[msg.staticAccounts.length] += 42;
      result = {
        context,
        value: {
          err: null,
          fee,
          preBalances,
          postBalances,
          unitsConsumed: priced && fault === "units" ? 100001 : 100000,
        },
      };
    } else if (method === "getRecentPrioritizationFees") result = [];
    else if (method === "getLatestBlockhash")
      result = { context, value: { blockhash: mint, lastValidBlockHeight: 200 } };
    else if (method === "sendTransaction") {
      const tx = getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"));
      sends.push(tx);
      result = getSignatureFromTransaction(tx);
    } else if (method === "getSignatureStatuses")
      result = { context, value: [{ err: null, confirmationStatus: "confirmed" }] };
    else throw new Error(method);
    return { jsonrpc: "2.0", id, result } as never;
  };
  const chain = createRpcChain({
    network: "mainnet",
    rpcUrl: "http://127.0.0.1",
    minRequestGapMs: 0,
    transport,
    rewardLookupTable: { address: table, mint },
  });
  const guard: Instruction = { programAddress: await key(), data: new Uint8Array(700) };
  const ix = await facade.withdrawTokenCredit(await key(), mint, treasury, payer.address);
  return { chain, signer, probes, sends, guard, ix, treasury };
}

it("quotes loaded balances and sends the identical priced and guarded packet", async () => {
  const { chain, signer, probes, sends, guard, ix, treasury } = await setup();
  const preview = await chain.simulateWork!(signer.address, ix, [guard]);
  expect(preview).toEqual({
    fee: "5120",
    changes: [
      { address: signer.address, delta: "-5162" },
      { address: treasury, delta: "42" },
    ],
  });
  expect(await chain.quoteFee!(signer.address, [guard, ix])).toBe(5120n);
  await chain.clientFor(signer, { expectedFee: 5120n }).send([guard, ix]);
  expect(sends).toHaveLength(1);
  expect(probes.length).toBeGreaterThanOrEqual(6);
  for (const tx of [...probes, ...sends]) {
    expect(getTransactionSize(tx)).toBeLessThanOrEqual(1172);
    expect(getCompiledTransactionMessageDecoder().decode(tx.messageBytes)).toMatchObject({
      addressTableLookups: [{ writableIndexes: [4] }],
    });
  }
  expect(probes.at(-1)!.messageBytes).toEqual(sends[0]!.messageBytes);
  expect(wireBudget(sends[0]!)).toEqual({ computeUnitLimit: 120000, computeUnitPrice: 1000n });
});

it.each(["units", "fee", "quote"])("refuses a change of %s before signing", async (fault) => {
  const { chain, signer, sends, guard, ix } = await setup(fault);
  await expect(
    chain.clientFor(signer, { expectedFee: fault === "quote" ? 5119n : 5120n }).send([guard, ix]),
  ).rejects.toThrow(/margin|fee/i);
  expect(signer.signTransactions).not.toHaveBeenCalled();
  expect(sends).toHaveLength(0);
});
