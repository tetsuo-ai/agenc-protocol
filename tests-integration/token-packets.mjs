// Signed client packets for the allowlisted-token integration fixtures.
import assert from "node:assert/strict";
import {
  AddressLookupTableAccount, AddressLookupTableProgram as ALT, ComputeBudgetProgram,
  SystemProgram, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import { expectOk, FailedTransactionMetadata, sendMany, TOKEN_PROGRAM_ID } from "./harness.mjs";

const maxBytes = 1232 - 60;
const units = 350_000;
const microLamports = 1_000;
// The pinned LiteSVM debits only its signature fee even with a CU price.
export const singleSignerFee = 5_000n;

export function uri64(prefix) {
  const uri = prefix.padEnd(64, "a");
  assert.equal(Buffer.byteLength(uri), 64);
  return uri;
}

// The protocol operator publishes one frozen table per mint and treasury.
// Use the actual lookup table program and advance one slot for activation.
function provisionTable(w) {
  const authority = w.admin.publicKey;
  const addresses = [w.protocolPda, SystemProgram.programId, TOKEN_PROGRAM_ID, w.mint, authority, w.T];
  const [create, key] = ALT.createLookupTable({
    authority, payer: authority, recentSlot: w.svm.getSlotHashes()[0].slot,
  });
  const extend = ALT.extendLookupTable({ lookupTable: key, authority, payer: authority, addresses });
  const freeze = ALT.freezeLookupTable({ lookupTable: key, authority });
  expectOk(sendMany(w.svm, [create, extend, freeze], [w.admin]), "provision lookup table");
  w.svm.warpToSlot(w.svm.getClock().slot + 1n);
  const account = w.svm.getAccount(key);
  assert.ok(account.owner.equals(ALT.programId));
  const table = new AddressLookupTableAccount({ key, state: AddressLookupTableAccount.deserialize(account.data) });
  assert.ok(table.isActive());
  assert.equal(table.state.authority, undefined);
  assert.deepEqual(table.state.addresses, addresses);
  return table;
}

function sign(message, signers) {
  // The versioned wrapper serializes a legacy message even above the network
  // cap. Transaction.serialize() would throw before reporting its wire size.
  const packet = new VersionedTransaction(message);
  packet.sign(signers);
  assert.ok(packet.signatures.every(signature => signature.some(byte => byte !== 0)));
  return packet;
}

export function budgetedPacket(w, label, ix, signers) {
  const message = new TransactionMessage({
    payerKey: signers[0].publicKey,
    recentBlockhash: w.svm.latestBlockhash(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
      ix,
    ],
  });
  let packet = sign(message.compileToLegacyMessage(), signers);
  const legacy = packet.serialize().length;
  if (legacy > maxBytes) {
    w.lookupTable ??= provisionTable(w);
    packet = sign(message.compileToV0Message([w.lookupTable]), signers);
    assert.equal(packet.message.addressTableLookups.length, 1);
  }
  const bytes = packet.serialize().length;
  assert.ok(bytes <= maxBytes, label + " requires " + bytes + " bytes");
  return { packet, legacy, v0: packet.version === 0 ? bytes : "-" };
}

export function measureOnly(w, label, ix, signers) {
  const { packet, legacy } = budgetedPacket(w, label, ix, signers);
  assert.equal(packet.version, "legacy");
  if (process.env.AGENC_USDC_CU) console.log("PACKET", label, legacy, "-", "-");
}

export function sendBudgeted(w, label, ix, signers) {
  const { packet, legacy, v0 } = budgetedPacket(w, label, ix, signers);
  const result = w.svm.sendTransaction(packet);
  if (process.env.AGENC_USDC_CU && !(result instanceof FailedTransactionMetadata)) {
    console.log("PACKET", label, legacy, v0, String(result.computeUnitsConsumed()));
  }
  return result;
}
