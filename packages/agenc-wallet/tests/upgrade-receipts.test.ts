import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { address, getBase64EncodedWireTransaction, getSignatureFromTransaction, type KeyPairSigner } from "@solana/kit";
import { findClaimPda, type SignedTransaction, type Transport } from "@tetsuo-ai/marketplace-sdk";
import type { WorkerContext } from "@tetsuo-ai/agenc-worker";
import { expect, it, vi } from "vitest";
import { sendClaimOperation } from "../../agenc-worker/src/claim-operation.js";
import type { Chain } from "../src/chain.js";
import { canRetryOperation, reconcileOperation, sendOperation, type MoneyOperation } from "../src/operation-receipts.js";
import { allowsWirePriorityFee } from "../src/priority-fee.js";
import { StateStore } from "../src/store.js";
import { MoneyArchive } from "../src/money-archive.js";
import { scopedSendTransport } from "../src/transport-scope.js";
import fixture from "./fixtures/receipts-0.1.24b.json";

// dcab4e2d's SDK and receipt writers produced these with constant dummy signature bytes.
// Its priced limit was 250,000 units. The default wire carried only a limit.
const worker = address(fixture.worker), task = address(fixture.task);
const signer = { address: address(fixture.payer) } as KeyPairSigner;

it("leaves an older receipt archive untouched when its identity check fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-archive-"));
  const file = join(dir, "money.sqlite");
  writeFileSync(file, "", { mode: 0o600 });
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE identity (id TEXT NOT NULL); INSERT INTO identity VALUES ('original')");
    expect(() => new MoneyArchive(file, "other")).toThrow(/another balance/);
    expect(db.prepare("SELECT name FROM sqlite_schema").all()).toEqual([{ name: "identity" }]);
    // A failed migration must also leave no lock behind.
    const archive = new MoneyArchive(file, "original");
    try { expect(archive.page({}, []).rows).toEqual([]); }
    finally { archive.close(); }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

function dispatch() {
  const send = vi.fn(async (tx: SignedTransaction) => ({ signature: getSignatureFromTransaction(tx) }));
  const transport = scopedSendTransport({ sendAndConfirm: send, getSignatureStatus: async () => null } as unknown as Transport);
  return { send, transport };
}

it.each(["over", "cap", "unpriced"] as const)("reopens the shipped %s transfer journal", async label => {
  const original = fixture.wallet.moneyOperations[label] as MoneyOperation;
  const dir = mkdtempSync(join(tmpdir(), "upgrade-transfer-"));
  const file = join(dir, "state.json");
  writeFileSync(file, JSON.stringify(fixture.wallet), { mode: 0o600 });
  const store = StateStore.open(file);
  try {
    const { send, transport } = dispatch();
    const sign = vi.fn();
    const chain = { network: "mainnet", clientFor: () => ({ transport, send: sign }),
      operationBlockhashValid: async () => true, reviewSendOutcome: async () => "pending" } as unknown as Chain;
    expect(await canRetryOperation(chain, original)).toBe(label !== "over");
    const result = await sendOperation({ chain, store, signer, id: label, fingerprint: label, instructions: [],
      amount: 1n, recipient: address(fixture.recipient), kind: "withdraw" });
    if (label === "over") {
      expect(result).toEqual(original);
      expect(send).not.toHaveBeenCalled();
      chain.reviewSendOutcome = async () => "landed";
      expect(await reconcileOperation(chain, store, label)).toMatchObject({ state: "confirmed", receipt: original.receipt });
    } else {
      expect(result.state).toBe("confirmed");
      expect(send.mock.calls.map(([tx]) => getBase64EncodedWireTransaction(tx))).toEqual([original.receipt.signedTransaction]);
    }
    expect(sign).not.toHaveBeenCalled();
  } finally { store.close(); }
});

it.each(["over", "cap", "unpriced"] as const)("recovers the shipped %s worker release marker", async label => {
  const record = fixture.releases[label];
  const stateDir = mkdtempSync(join(tmpdir(), "upgrade-release-"));
  const [claim] = await findClaimPda({ task, bidder: worker });
  const dir = join(stateDir, signer.address + "-" + claim);
  mkdirSync(dir);
  const marker = join(dir, "release"), saved = marker + ".signed";
  writeFileSync(marker, "release");
  writeFileSync(saved, JSON.stringify(record));
  const { send, transport } = dispatch();
  const replace = vi.fn(async () => { throw Error("unexpected replacement"); });
  const lifetime = { blockhashValid: async () => true, neverLanded: async () => true };
  const ctx = { client: { transport }, stateDir, signer, operationLifetime: lifetime } as unknown as WorkerContext;
  const retry = () => sendClaimOperation(ctx, worker, task, "release", "release", replace);
  if (label === "over") {
    // Even a direct resend through the transport checks the fee.
    await expect(retry()).rejects.toThrow(/fee of this step is higher than Market allows/);
    ctx.operationLifetime!.allowsSavedMessage = allowsWirePriorityFee;
    lifetime.blockhashValid = async () => false;
    await expect(retry()).rejects.toThrow(/fee policy/);
    expect(send).not.toHaveBeenCalled();
    expect(readFileSync(marker, "utf8")).toBe("release");
    expect(readFileSync(saved, "utf8")).toBe(JSON.stringify(record));
    transport.getSignatureStatus = async () => ({ confirmationStatus: "finalized", err: null });
    await expect(retry()).resolves.toBe(record.signature);
  } else {
    await expect(retry()).resolves.toBe(record.signature);
    expect(send.mock.calls.map(([tx]) => getBase64EncodedWireTransaction(tx))).toEqual([record.signedTransaction]);
  }
  expect(replace).not.toHaveBeenCalled();
});
