import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  address, generateKeyPairSigner, compileTransaction, decompileTransactionMessage, getCompiledTransactionMessageDecoder,
  getTransactionDecoder, getTransactionEncoder, lamports, partiallySignTransaction, type Address,
} from "@solana/kit";
import {
  findClaimPda, findTaskJobSpecPda, getServiceListingDecoder, getServiceListingEncoder,
  getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction, getTaskDecoder,
  getTaskJobSpecDecoder, values,
} from "@tetsuo-ai/marketplace-sdk";
import { uploadResult } from "@tetsuo-ai/agenc-worker";
import { expect, vi } from "vitest";
import type { Chain } from "../src/chain.js";
import type { MarketServices } from "../src/services.js";
import type { WalletState } from "../src/store.js";
import { USDC, tokenFunds } from "../src/token.js";
import type { startupHire } from "./startup-hire.js";
import type { startupRpc } from "./startup-rpc.js";

type Hire = Awaited<ReturnType<typeof startupHire>>;
type Rpc = Awaited<ReturnType<typeof startupRpc>>;

// Use the fixture's catalog and content store. Its moderator checks the published
// words, then signs the same record with the RPC chain's two budget instructions.
function servicesFor({ sandbox, listing, listingSpecHash, providerAgent, operator }: Hire, chain: Chain, rpc: Rpc): MarketServices {
  const { moderator } = sandbox.market;
  return {
    ...sandbox.services,
    trustedModerators: async () => [moderator.address],
    listServices: async () => [{
      listing, providerAgent, listingVersion: "1", name: "Salt report", category: "research",
      summary: "A short report.", description: null, tags: [], inputs: [], outputs: [], terms: [],
      details: "ready", mint: USDC, priceLamports: 2_000_000n, rating: null, ratingCount: 0,
      jobsDone: 0, deliverySecs: 3600, operatorFeeBps: 100, operator, maxOpenJobs: 2,
      specHashHex: values.bytesToHex(listingSpecHash),
    }],
    async attestTask(input) {
      const payment = await sandbox.services.attestTask(input);
      if (!payment || !input.computeBudget) throw Error("Missing moderator quote");
      const tx = getTransactionDecoder().decode(payment.transaction);
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (msg.version !== 0 || msg.addressTableLookups?.length) throw Error("Unexpected moderation packet");
      const body = decompileTransactionMessage(msg);
      // Only this fixture shares the buyer's endpoint with the moderator.
      const before = rpc.reserveUnits;
      const budget = await chain.computeBudgetFor!(input.payer, body.instructions);
      expect(rpc.reserveUnits - before).toBe(3);
      expect(String(budget.computeUnitPrice)).toBe(input.computeBudget.computeUnitPriceMicroLamports);
      const priced = compileTransaction({ ...body, instructions: [
        getSetComputeUnitLimitInstruction(budget.computeUnitLimit),
        getSetComputeUnitPriceInstruction(budget.computeUnitPrice),
        ...body.instructions,
      ] });
      const partial = await partiallySignTransaction([moderator.signer.keyPair], priced);
      return { ...payment, transaction: Uint8Array.from(getTransactionEncoder().encode(partial)) };
    },
  };
}

async function changeTerms(fixture: Hire, payer: Address, approve: () => Promise<unknown>) {
  const { svm, listing, setBalance, setTreasury, treasury } = fixture;
  await setBalance(payer, 1_999_999n);
  await expect(approve()).rejects.toThrow(/reward.*USDC/);
  await setBalance(payer, 10_000_000n);

  const raw = svm.getAccount(listing);
  if (!raw.exists) throw Error("Missing listing");
  const terms = getServiceListingDecoder().decode(raw.data);
  svm.setAccount({ ...raw, data: Uint8Array.from(getServiceListingEncoder().encode({ ...terms, price: terms.price + 1n })) });
  await expect(approve()).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  svm.setAccount(raw);
  setTreasury(treasury, 101);
  await expect(approve()).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  setTreasury(treasury);

  const rent = svm.getRent();
  rent.lamportsPerByteYear += 1n;
  svm.setRent(rent);
  await expect(approve()).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  rent.lamportsPerByteYear -= 1n;
  svm.setRent(rent);

  const main = svm.getAccount(payer);
  if (!main.exists) throw Error("Missing payer");
  svm.setAccount({ ...main, lamports: lamports(1_000_000n) });
  await expect(approve()).rejects.toMatchObject({ code: "NOT_ENOUGH_MONEY" });
  svm.setAccount(main);
}

// The CLI resets its modules on each boot. Load the wallet in the same module
// graph as its chain so the journal observes the RPC transport scope.
export async function ownerHire(fixture: Hire, rpc: Rpc, chain: Chain, mode: "configured" | "missing") {
  const { AgencWallet } = await import("../src/wallet.js");
  const { KeyVault } = await import("../src/vault.js");
  const { svm, sandbox, listing, providerAgent, balance, setBalance, worker, table, protocol } = fixture;
  const dataDir = mkdtempSync(join(tmpdir(), "owner-"));
  const state = () => JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8")) as WalletState;
  const config = {
    dataDir, unlockSecret: randomBytes(32), chain, services: servicesFor(fixture, chain, rpc), prices: sandbox.prices,
  };
  const signed = vi.fn();
  const original = KeyVault.prototype.signer;
  const watch = vi.spyOn(KeyVault.prototype, "signer").mockImplementation(async function(this: typeof KeyVault.prototype, id) {
    const signer = await original.call(this, id);
    return { ...signer, signTransactions: async (...args: Parameters<typeof signer.signTransactions>) => {
      signed();
      return signer.signTransactions(...args);
    } };
  });
  let wallet = await AgencWallet.open(config);
  try {
    const payer = address(wallet.mainAddress);
    sandbox.fund(payer, 5_000_000_000n);
    await setBalance(fixture.buyer.address, 0n);
    await setBalance(payer, 10_000_000n);
    const buyer = await wallet.createAgent("Buyer");
    const { approval, job } = await wallet.hire({
      agentId: buyer.id, listing, request: "Write a short report on salt water.",
      expectedMint: USDC, expectedPriceLamports: "2000000",
    }, true);
    expect(approval).toMatchObject({
      price: { mint: USDC, units: "2000000" }, total: { mint: null },
      terms: { hire: { operatorFeeBps: 100, operator: fixture.operator, marketplaceFeeBps: 100 } },
    });
    const buy = () => wallet.decideApproval(approval!.id, true);
    if (mode === "configured") await changeTerms(fixture, payer, buy);
    expect(signed).not.toHaveBeenCalled();
    expect(rpc.attempts).toBe(0);
    if (mode === "configured" && process.env.AGENC_USDC_CU)
      console.log("QUOTE-REFUSED principal balance, listing price, protocol fee, rent, SOL balance", 0, 0);
    const beforeHire = rpc.reserveUnits;
    const purchased = await buy();
    expect(purchased.status, purchased.error ?? purchased.statusText).toBe("waiting");
    const task = address(purchased.task!);
    const [claim] = await findClaimPda({ task, bidder: providerAgent });
    const [pointer] = await findTaskJobSpecPda({ task });
    const jobSpec = getTaskJobSpecDecoder().decode((await chain.readAccount(pointer))!);
    expect(await balance(payer)).toBe(8_000_000n);
    expect(rpc.sends).toHaveLength(3);
    // The buyer checks the co-signed moderator packet (3), sends three times (9)
    // and sees three confirmations (3). Only the fixture shares the moderator's probe (3).
    expect(rpc.reserveUnits - beforeHire).toBe(3 + 9 + 3 + 3);
    expect(state().jobs[job.id]).toMatchObject({
      task, payer: "main", mint: USDC, ownerApproved: true, phase: "active",
      signatures: { hire: rpc.sends[0]!.signature, approval: rpc.sends[1]!.signature, activate: rpc.sends[2]!.signature },
    });
    expect(rpc.reads.some(keys => keys.includes(table))).toBe(false);
    const body = Buffer.from("The report on salt water.");
    const uploader = sandbox.services.resultUploader(worker)!;
    await uploadResult({ uploaderUrl: uploader.url, body, fetchImpl: uploader.fetch });
    const proof = createHash("sha256").update(body).digest();
    await fixture.submit(chain, task, Uint8Array.from(jobSpec.jobSpecHash), proof);
    expect((await wallet.getJob(job.id, true)).status).toBe("delivered");
    const reviewed = { deliveryHash: proof.toString("hex"), submissionCount: 1 };
    const { quote } = await wallet.reviewRecord(job.id, undefined, { termsOnly: true });
    expect(quote).toMatchObject({ ...reviewed, canPay: true, payer, claimGeneration: "1", fee: { lamports: "55000" } });
    const account = getTaskDecoder().decode((await chain.readAccount(task))!);
    const { ownerShown } = await import("./harness.js");
    const shown = await ownerShown(wallet, job.id, quote!);
    const approve = () => wallet.approveJob(job.id, undefined, true, undefined, quote!.id, undefined, undefined, shown);
    const count = rpc.attempts;
    signed.mockClear();
    const refused = async (reason: string) => {
      await expect(approve()).rejects.toMatchObject({ code: "NETWORK" });
      expect(signed).not.toHaveBeenCalled();
      expect(rpc.attempts).toBe(count);
      expect(state().reviewIntents?.[job.id]?.receipt).toBeUndefined();
      expect(await balance(fixture.operator)).toBe(0n);
      expect(svm.getAccount((await tokenFunds(task)).vault).exists).toBe(true);
      if (process.env.AGENC_USDC_CU) console.log("OWNER-REFUSED", reason, signed.mock.calls.length, rpc.attempts - count);
    };
    if (mode === "missing") {
      await refused(mode);
      expect(rpc.reads.some(keys => keys.includes(table))).toBe(false);
      return;
    }
    fixture.setTable({ lastExtendedSlot: svm.getClock().slot });
    await refused("extension");
    fixture.setTable({ addresses: fixture.addresses.map(key => key === USDC ? fixture.operator : key) });
    await refused("mint");
    fixture.setTable();
    fixture.setTreasury((await generateKeyPairSigner()).address);
    await refused("treasury");
    fixture.setTreasury(fixture.treasury);
    // Older transports still check the fee in the final packet simulation.
    const prepare = chain.prepareSigning;
    try {
      delete chain.prepareSigning;
      rpc.setFault("fee");
      await refused("fee");
    } finally {
      if (prepare) chain.prepareSigning = prepare;
      rpc.setFault();
    }
    let signature = "";
    rpc.onSend((sig, wire) => {
      expect(state().reviewIntents?.[job.id]).toMatchObject({
        action: "approve", quoteId: quote!.id, confirmed: false, payer, intendedDelivery: reviewed,
        receipt: { signature: sig, signedTransaction: wire, lastValidBlockHeight: "200" },
      });
      signature = sig;
      rpc.onSend();
    });
    const beforeAccept = rpc.reserveUnits;
    const result = await approve();
    expect(result.status).toBe("paid");
    // Preflight on the signed packet (3) and one status read (1).
    expect(rpc.reserveUnits - beforeAccept).toBe(3 + 1);
    expect(signature).not.toBe("");
    expect(signed).toHaveBeenCalled();
    expect(rpc.reads.some(keys => keys.includes(table) && keys.includes(protocol))).toBe(true);
    expect(state().jobs[job.id]!.signatures.accept).toBe(signature);
    const verify = async () => {
      expect(state().reviewIntents?.[job.id]).toMatchObject({ confirmed: true, reconciled: true, receipt: { signature } });
      expect(await wallet.reviewRecord(job.id)).toMatchObject({
        historyAvailable: true, publication: { signature, confirmed: true, action: "approve" },
        entries: [{ action: "approve", signature, paidDeliveryHash: reviewed.deliveryHash }],
      });
    };
    await verify();
    await wallet.close();
    wallet = await AgencWallet.open(config);
    await verify();
    expect((await approve()).status).toBe("paid");
    // USDC hires earn no stars, so the job's deposits return without the wait for a rating.
    await vi.waitFor(() => expect(state().jobs[job.id]).toMatchObject({ outcome: "paid", tidied: true }), { timeout: 20_000 });
    const closed = rpc.sends.at(-1)!;
    expect(closed.postBalances[0]! - closed.preBalances[0]!).toBeGreaterThan(5_000_000);
    await verify();
    expect(await balance(payer)).toBe(8_000_000n);
    expect(rpc.sends.filter(row => row.keys.includes(table) || row.keys.includes(USDC) && row.keys.includes(fixture.operator) &&
      row.keys.includes(fixture.treasury))).toHaveLength(1);
    return { payment: { ...fixture, task, claim, buyer: { address: payer } }, account, signature, reviewed };
  } finally {
    await wallet.close();
    watch.mockRestore();
    rmSync(dataDir, { recursive: true, force: true });
  }
}
