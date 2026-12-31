import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  compileTransaction, decompileTransactionMessage, generateKeyPairSigner, getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress, getTransactionSize, verifySignature, type Transaction,
} from "@solana/kit";
import {
  AgencCoordinationInstruction, findTaskSubmissionPda, getTaskDecoder, identifyAgencCoordinationInstruction, lighthouse, type Task,
} from "@tetsuo-ai/marketplace-sdk";
import { expect, it, vi } from "vitest";
import { openBackgroundWallet, unlockServerKeyFile } from "../src/client/unlock.js";
import type { WalletNetwork } from "../src/client/types.js";
import type { Chain } from "../src/chain.js";
import { reservationSigner } from "../src/child-reservations.js";
import { sendApproval } from "../src/market.js";
import { decisionAssertions } from "../src/money-assertions.js";
import { wireBudget, operationFee } from "../src/priority-fee.js";
import { ownerHire } from "./owner-hire.js";
import { startupHire } from "./startup-hire.js";
import { startupRpc } from "./startup-rpc.js";
import { ata, tokenFunds, USDC } from "../src/token.js";
import { KeyVault } from "../src/vault.js";

interface Startup {
  mode: "foreground" | "background";
  rpcUrl?: string;
  network?: WalletNetwork;
  setting?: unknown;
}

// Isolate the CLI's process streams and signals. Observe the production
// factory call without replacing it or supplying any of its options.
async function service(
  { mode, rpcUrl = "http://127.0.0.1:0", network = "localnet", setting }: Startup,
  run?: (chain: Chain) => Promise<void>,
) {
  vi.resetModules();
  const factory = vi.spyOn(await import("../src/chain.js"), "createRpcChain");
  const dir = mkdtempSync(join(tmpdir(), "boot-"));
  const secret = randomBytes(32);
  const unlock = join(dir, "u.sock");
  const socket = join(dir, "w.sock");
  const argv = ["node", "cli", "serve", "--network", network, "--data-dir", dir, "--socket", socket];
  const line = {
    unlockSecret: secret.toString("base64"), ownerToken: randomBytes(32).toString("hex"),
    rpcUrl, usdcLookupTable: setting,
  };
  if (mode === "background") {
    KeyVault.open({ file: join(dir, network, "vault.json"), secret });
    argv.push("--unlock-socket", unlock);
  }
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signals = new EventEmitter();
  const exited = once(signals, "exit");
  let ready = false;
  vi.stubGlobal("process", Object.create(process, Object.getOwnPropertyDescriptors({
    argv, stdin, stdout, stderr, exit: () => signals.emit("exit"), once: signals.once.bind(signals), exitCode: 0,
  })));
  try {
    await import("../src/cli.js");
    if (mode === "foreground") stdin.write(JSON.stringify(line) + "\n");
    else {
      await vi.waitFor(() => expect(stdout.readableLength).toBeGreaterThan(0), { timeout: 20_000 });
      expect(JSON.parse(String(stdout.read()))).toMatchObject({ locked: true });
      const open = (startup: () => typeof line) => openBackgroundWallet({
        socketPath: unlock, serverKeyFile: unlockServerKeyFile(dir), requireServerProof: true,
        unlockSecret: secret, startup,
      });
      expect((await open(() => line)).unlocked).toBe(true);
      const reconnect = vi.fn(() => line);
      expect((await open(reconnect)).unlocked).toBe(false);
      expect(reconnect).not.toHaveBeenCalled();
    }
    // The whole service is loaded here. That takes more than a second on a busy computer.
    await vi.waitFor(() => expect(stdout.readableLength || process.exitCode).toBeTruthy(), { timeout: 20_000 });
    if (process.exitCode) throw Error(String(stderr.read()).trim());
    expect(JSON.parse(String(stdout.read()))).toMatchObject({ ready: true, network, socket });
    ready = true;
    if (network === "sandbox") {
      expect(factory).not.toHaveBeenCalled();
      return;
    }
    expect(factory).toHaveBeenCalledTimes(1);
    const options = factory.mock.calls[0]![0];
    expect(options.network).toBe(network);
    expect(options.rpcUrl).toBe(rpcUrl);
    await run?.(factory.mock.results[0]!.value);
    return options;
  } catch (error) {
    if (!ready) expect(factory).not.toHaveBeenCalled();
    throw error;
  } finally {
    if (signals.listenerCount("SIGTERM")) {
      if (mode === "background") signals.emit("SIGTERM");
      else stdin.end();
      await exited;
    }
    vi.unstubAllGlobals();
    factory.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each(["foreground", "background"] as const)("passes the %s USDC table to the RPC chain", async mode => {
  const address = (await generateKeyPairSigner()).address;
  const options = await service({ mode, setting: { network: "localnet", address } });
  expect(options!.rewardLookupTable).toEqual({ address, mint: USDC });
});

it.each(["foreground", "background"] as const)("refuses a mismatched network on %s startup", async mode => {
  const address = (await generateKeyPairSigner()).address;
  await expect(service({ mode, setting: { network: "mainnet", address } })).rejects.toThrow(/USDC lookup table/);
});

it("starts a background wallet without a table", async () => {
  const options = await service({ mode: "background" });
  expect(options).not.toHaveProperty("rewardLookupTable");
});

it("keeps the operator table out of practice", async () => {
  const address = (await generateKeyPairSigner()).address;
  await expect(service({ mode: "foreground", network: "sandbox", setting: { network: "sandbox", address } }))
    .rejects.toThrow(/USDC lookup table/);
  await service({ mode: "foreground", network: "sandbox" });
});

it("refuses malformed settings without reflecting the input", async () => {
  const address = (await generateKeyPairSigner()).address;
  const network = "localnet";
  for (const setting of [
    null, address, [], { address }, { network }, { network, address: 1 }, { network, address: "bad" },
    { network, address: "0".repeat(44) }, { network, address: " " + address }, { network, address, mint: address },
  ]) {
    await expect(service({ mode: "foreground", setting }))
      .rejects.toThrow(/^Check the USDC lookup table address and wallet network\.$/);
  }
});

type Hire = Awaited<ReturnType<typeof startupHire>>;
type Rpc = Awaited<ReturnType<typeof startupRpc>>;
const delivery = { deliveryHash: "08".repeat(32), submissionCount: 1 };
const expected = { ...delivery, claimGeneration: "1" };

// Remove only the lookup annotations. Recompile all instructions including
// the two budget instructions and the original number of signature slots.
function expand(tx: Transaction, { table, addresses }: Pick<Hire, "table" | "addresses">) {
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (msg.version !== 0) throw Error("Expected a v0 approval");
  const expanded = decompileTransactionMessage(msg, { addressesByLookupTableAddress: { [table]: addresses } });
  const instructions = expanded.instructions.map(ix => ({
    ...ix, accounts: (ix.accounts ?? []).map(({ address, role }) => ({ address, role })),
  }));
  return { msg, instructions, plain: compileTransaction({ ...expanded, instructions }) };
}

function checkOwnerPackets(fixture: Hire, rpc: Rpc) {
  const legs = ["hire", "moderate", "activate", "claim", "submit", "approve", "close"];
  expect(rpc.sends).toHaveLength(legs.length);
  for (const [index, sent] of rpc.sends.entries()) {
    const { msg, plain } = expand(sent.tx, fixture);
    const budget = wireBudget(sent.tx)!;
    const final = [...rpc.probes].reverse().find(p => !p.replace && Buffer.from(p.tx.messageBytes).equals(Buffer.from(sent.tx.messageBytes)));
    expect(sent.units).toBe(sent.signedUnits);
    if (final) expect(final.units).toBe(sent.units);
    expect(sent.bytes).toBeLessThanOrEqual(1172);
    expect(budget.computeUnitLimit * 100).toBeGreaterThanOrEqual(sent.units * 120);
    expect(operationFee(sent.tx)).toBe(BigInt(sent.fee));
    if (process.env.AGENC_USDC_CU) console.log("LEG", legs[index], JSON.stringify({
      sha256: sent.sha256, signed: sent.bytes, uncompressed: getTransactionSize(plain),
      signatures: msg.header.numSignerAccounts, instructions: msg.instructions.length,
      loaded: sent.keys.length - msg.staticAccounts.length, tables: msg.addressTableLookups?.length ?? 0,
      simulated: sent.signedUnits, clientSimulation: final?.units ?? null, executed: sent.units,
      limit: budget.computeUnitLimit, price: Number(budget.computeUnitPrice), fee: sent.fee,
      deltas: sent.postBalances.map((n, i) => n - sent.preBalances[i]!),
    }));
  }
}

async function checkFaults(fixture: Hire, rpc: Rpc, approve: () => Promise<string>) {
  const { treasury, svm, addresses, operator } = fixture;
  const probes = rpc.probes.length;
  fixture.setTreasury((await generateKeyPairSigner()).address);
  await expect(approve()).rejects.toThrow(/current treasury/);
  fixture.setTreasury(treasury);
  fixture.setTable({}, USDC);
  await expect(approve()).rejects.toThrow(/invalid frozen/);
  fixture.setTable({ authority: treasury });
  await expect(approve()).rejects.toThrow(/invalid frozen/);
  fixture.setTable({ deactivationSlot: 1n });
  await expect(approve()).rejects.toThrow(/frozen and active/);
  fixture.setTable({ lastExtendedSlot: svm.getClock().slot });
  await expect(approve()).rejects.toThrow(/extension slot/);
  fixture.setTable({ addresses: addresses.map(key => key === USDC ? operator : key) });
  await expect(approve()).rejects.toThrow(/protocol, mint and current treasury/);
  expect(rpc.probes).toHaveLength(probes);
  fixture.setTable();
  rpc.setFault("fee");
  await expect(approve()).rejects.toThrow(/network fee changed/);
  rpc.setFault("compute");
  await expect(approve()).rejects.toThrow(/20% margin/);
  rpc.setFault();
}

type Payment = Omit<Hire, "buyer" | "claim" | "task"> & {
  buyer: Pick<Hire["buyer"], "address">;
  claim: Hire["buyer"]["address"];
  task: Hire["buyer"]["address"];
};

async function checkWire(fixture: Payment, rpc: Rpc, account: Task, expectedDelivery = expected, signature?: string) {
  const { table, addresses, task, claim, buyer, treasury } = fixture;
  const sent = signature ? rpc.sends.find(s => s.signature === signature)! : rpc.sends.at(-1)!;
  const { msg, plain } = expand(sent.tx, fixture);
  // The memo writes the claim as base58 text, which varies in length.
  expect(sent.bytes).toBe(1051 + claim.length - 44);
  expect(sent.bytes).toBeLessThanOrEqual(1172);
  expect(getTransactionSize(sent.tx)).toBe(sent.bytes);
  expect(getTransactionSize(plain)).toBe(1203 + claim.length - 44);
  expect(msg.header.numSignerAccounts).toBe(1);
  expect(msg.staticAccounts[0]).toBe(buyer.address);
  expect(msg.addressTableLookups).toMatchObject([{ lookupTableAddress: table }]);
  const lookup = msg.addressTableLookups![0]!;
  const loaded = [...lookup.writableIndexes, ...lookup.readonlyIndexes].map(i => addresses[i]);
  expect(loaded).toHaveLength(6);
  expect(sent.keys.slice(msg.staticAccounts.length)).toEqual(loaded);
  expect([...lookup.writableIndexes].sort()).toEqual([0, 4, 5]);
  expect([...lookup.readonlyIndexes].sort()).toEqual([1, 2, 3]);
  expect(loaded).toContain(await ata(treasury));
  expect(msg.instructions).toHaveLength(7);
  const [submission] = await findTaskSubmissionPda({ claim });
  for (const [i, guard] of decisionAssertions(task, account, submission, expectedDelivery).entries()) {
    const ix = msg.instructions[i + 2]!;
    expect(msg.staticAccounts[ix.programAddressIndex]).toBe(lighthouse.LIGHTHOUSE);
    expect(ix.accountIndices?.map(k => sent.keys[k])).toEqual([guard.accounts![0]!.address]);
    expect(Buffer.from(ix.data!)).toEqual(Buffer.from(guard.data!));
  }
  const memo = msg.instructions[5]!;
  expect(msg.staticAccounts[memo.programAddressIndex]).toBe("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  expect(Buffer.from(memo.data!).toString()).toBe(`agenc.review.v1 approve ${claim} 1 ${expectedDelivery.deliveryHash}`);
  expect(identifyAgencCoordinationInstruction(msg.instructions[6]!.data!)).toBe(AgencCoordinationInstruction.AcceptTaskResult);

  const final = rpc.probes.filter(probe => !probe.replace &&
    Buffer.from(probe.tx.messageBytes).equals(Buffer.from(sent.tx.messageBytes))).at(-1)!;
  const budget = wireBudget(sent.tx)!;
  // A direct SDK call still checks its unsigned packet. A person's payment
  // has one preflight of the signed wire on this test node.
  if (signature) {
    expect(final).toBeUndefined();
    expect(sent.signedUnits).toBe(sent.units);
    expect(budget.computeUnitLimit).toBe(320_000);
    expect(budget.computeUnitPrice).toBe(20_000n);
  } else {
    expect(final.tx.signatures[buyer.address]).toBeNull();
    expect(final.preBalances).toHaveLength(sent.keys.length);
    expect(final.preBalances).toEqual(sent.preBalances);
    expect(final.postBalances).toEqual(sent.postBalances);
    expect(final.tx.messageBytes).toEqual(sent.tx.messageBytes);
    expect(final.units).toBe(sent.units);
    expect(final.fee).toBe(sent.fee);
    expect(budget.computeUnitLimit).toBe(Math.ceil(sent.units * 1.2));
    expect(budget.computeUnitPrice).toBe(1000n);
  }
  expect(await verifySignature(await getPublicKeyFromAddress(buyer.address), sent.tx.signatures[buyer.address]!,
    sent.tx.messageBytes)).toBe(true);
  expect(operationFee(sent.tx)).toBe(BigInt(sent.fee));
  expect(sent.fee).toBe(5000 + Math.ceil(budget.computeUnitLimit * Number(budget.computeUnitPrice) / 1e6));
  return { claimLength: claim.length, uncompressed: getTransactionSize(plain), signed: sent.bytes, sha256: sent.sha256,
    loaded: loaded.length, simulated: sent.signedUnits, executed: sent.units, limit: budget.computeUnitLimit,
    price: Number(budget.computeUnitPrice), fee: sent.fee };
}

async function checkPayout(fixture: Payment, chain: Chain, signature: string, fee: number, reviewed = delivery) {
  const { task, claim, buyer, worker, operator, treasury, providerAgent, balance, svm } = fixture;
  const { book, vault } = await tokenFunds(task);
  expect(await balance(buyer.address)).toBe(8_000_000n);
  expect(await balance(worker.address)).toBe(11_960_000n);
  expect(await balance(operator)).toBe(20_000n);
  expect(await balance(treasury)).toBe(20_000n);
  expect(svm.getAccount(vault).exists).toBe(false);
  expect(svm.getAccount(book).exists).toBe(false);
  expect(await chain.reviewHistory!(task, claim)).toMatchObject({
    complete: true, entries: [{ action: "approve", signature, feeLamports: BigInt(fee),
      intendedDelivery: reviewed, appliedDelivery: reviewed, paidDeliveryHash: reviewed.deliveryHash }],
  });
  expect(await chain.findSettlement!(task, buyer.address)).toMatchObject({
    worker: providerAgent, mint: USDC, sellerUnits: 1_960_000n, priceLamports: 2_000_000n, feeLamports: 20_000n,
    operatorPayment: { address: operator, paid: 20_000n },
  });
  expect(await chain.escrowReceipt!(task, buyer.address)).toEqual({ signature, status: "paid" });
  expect(await chain.reviewDebit!(signature, buyer.address)).toMatchObject({ fee: BigInt(fee) });
}

it.each(["foreground", "background", "missing", "unknown"] as const)(
  "checks a guarded hire payment through the %s startup configuration",
  async mode => {
    const fixture = await startupHire();
    const { svm, table, protocol, operator, buyer, task, claim, providerAgent, balance } = fixture;
    const address = mode === "unknown" ? (await generateKeyPairSigner()).address : table;
    const setting = mode === "missing" ? undefined : { network: "localnet", address };
    const rpc = await startupRpc(svm);
    try {
      await service({ mode: mode === "background" ? mode : "foreground", rpcUrl: rpc.rpcUrl, setting }, async chain => {
        await fixture.deliver(chain);
        expect(rpc.sends).toHaveLength(2);
        for (const { tx, bytes } of rpc.sends) {
          expect(bytes).toBeLessThanOrEqual(1172);
          const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
          expect(message.version === 0 && !message.addressTableLookups?.length).toBe(true);
        }
        const tableReads = () => rpc.reads.filter(keys => keys.includes(address));
        expect(tableReads()).toEqual([]);
        const signer = { ...buyer, signTransactions: vi.fn(buyer.signTransactions) };
        const approve = (reserve = 1n) =>
          sendApproval(chain, reservationSigner(signer, chain, () => reserve), task, providerAgent, expected);
        const { vault } = await tokenFunds(task);
        const unchanged = async (reason: string) => {
          expect(signer.signTransactions).not.toHaveBeenCalled();
          expect(rpc.attempts).toBe(2);
          expect(rpc.sends).toHaveLength(2);
          expect(await balance(operator)).toBe(0n);
          expect(svm.getAccount(vault).exists).toBe(true);
          if (process.env.AGENC_USDC_CU) console.log("REFUSED", mode, reason,
            { signed: signer.signTransactions.mock.calls.length, sent: rpc.attempts - 2 });
        };
        // The memo writes the claim as base58 text, which varies in length.
        const uncompressedBytes = 1203 + claim.length - 44;
        if (!setting) {
          await expect(approve()).rejects.toThrow(new RegExp(uncompressedBytes + "-byte.*configured lookup table.*1172"));
          expect(tableReads()).toEqual([]);
          await unchanged("lookup table");
          return;
        }

        if (mode === "unknown") {
          await expect(approve()).rejects.toThrow(/missing or invalid frozen reward lookup table/i);
          expect(tableReads()).toEqual([[address, protocol]]);
          await unchanged("lookup table");
          return;
        }

        await expect(approve(100_000_000_000_000n)).rejects.toThrow(/reserved/);
        await unchanged("reserved SOL");
        const reservation = rpc.probes.at(-1)!;
        expect(reservation.reserve).toBe(true);
        const { instructions } = expand(reservation.tx, fixture);
        const preview = await chain.simulateWork!(buyer.address, instructions.at(-1)!, instructions.slice(2, -1));
        expect(preview).not.toBeNull();
        await checkFaults(fixture, rpc, approve);
        await unchanged("treasury, owner, authority, deactivation, slot, mint, fee, compute");
        const account = getTaskDecoder().decode((await chain.readAccount(task))!);
        const beforePayment = tableReads().length;
        const signature = await approve();
        expect(signer.signTransactions).toHaveBeenCalledTimes(1);
        expect(rpc.sends).toHaveLength(3);
        expect(tableReads().length).toBeGreaterThan(beforePayment);
        for (const keys of tableReads()) expect(keys).toEqual([table, protocol]);
        const sent = rpc.sends.at(-1)!;
        expect(sent.signature).toBe(signature);
        expect(rpc.attempts).toBe(3);
        expect(preview).toEqual({
          fee: String(sent.fee),
          changes: sent.keys.flatMap((address, i) => {
            const delta = sent.postBalances[i]! - sent.preBalances[i]!;
            return delta ? [{ address, delta: String(delta) }] : [];
          }),
        });
        const trace = await checkWire(fixture, rpc, account);
        await checkPayout(fixture, chain, signature, sent.fee);
        if (process.env.AGENC_USDC_CU) console.log("STARTUP", mode, JSON.stringify({
          ...trace, solBytes: rpc.sends[0]!.bytes, hireBytes: rpc.sends[1]!.bytes,
          guards: 3, memo: true, receipt: "paid", tableReads: tableReads().length,
          workerUnitsPaid: Number(await balance(fixture.worker.address) - 10_000_000n),
          operatorUnits: Number(await balance(operator)), treasuryUnits: Number(await balance(fixture.treasury)),
        }));
      });
    } finally {
      await rpc.close();
    }
  // The unmodified CLI now paces this loopback RPC at 8/s, including all fault cases.
  }, 35_000,
);

it.each(["configured", "missing"] as const)("runs the owner's USDC hire through %s startup and the wallet journal",
  async mode => {
    const fixture = await startupHire();
    const rpc = await startupRpc(fixture.svm);
    const setting = mode === "missing" ? undefined : { network: "localnet", address: fixture.table };
    try {
      await service({ mode: "foreground", rpcUrl: rpc.rpcUrl, setting }, async chain => {
        const paid = await ownerHire(fixture, rpc, chain, mode);
        if (!paid) {
          expect(mode).toBe("missing");
          return;
        }
        const { payment, account, signature, reviewed } = paid;
        checkOwnerPackets(fixture, rpc);
        const trace = await checkWire(payment, rpc, account, { ...reviewed, claimGeneration: "1" }, signature);
        await checkPayout(payment, chain, signature, trace.fee, reviewed);
        console.log("Owner hire RPC requests", rpc.requests);
        if (process.env.AGENC_USDC_CU) console.log("OWNER", mode, JSON.stringify({
          ...trace, guards: 3, memo: true, journal: true, receipt: "paid",
          workerUnitsPaid: Number(await fixture.balance(fixture.worker.address) - 10_000_000n),
          operatorUnits: Number(await fixture.balance(fixture.operator)),
          treasuryUnits: Number(await fixture.balance(fixture.treasury)),
        }));
      });
    } finally {
      await rpc.close();
    }
  // The configured case also rechecks changed terms and reopens the journal.
  }, 75_000,
);
