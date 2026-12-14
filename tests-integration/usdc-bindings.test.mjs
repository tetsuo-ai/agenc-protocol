// Validation of the named accounts and remaining-account prefixes in USDC_SPEC.
import assert from "node:assert/strict";
import test from "node:test";
import {
  Keypair, PublicKey, SystemProgram, TOKEN_PROGRAM_ID as P, ASSOCIATED_TOKEN_PROGRAM_ID as X,
  send, sendMany, expectOk, decode, isClosed, createMintToInstruction, agentStatsPda, warpSeconds,
} from "./harness.mjs";
import {
  ACCOUNT_SIZE, AuthorityType, createInitializeAccountInstruction, createSetAuthorityInstruction,
} from "./spl-token-legacy.mjs";
import { ro, rw, derive, ata, entry, claimPrefix, fund, makeMint, govern, policyIx, freeze } from "./token-task-fixture.mjs";
import {
  world, nextTask, create, open, claim, submit, accept, cancel, close, release, withdraw,
  addPeer, sendChecked, onlyEvent, bal, rent, asUnits, units, starting, deposit, blank,
} from "./usdc-fixture.mjs";
import { singleSignerFee } from "./token-packets.mjs";

const reward = BigInt(units);
const token2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

// A valid, initialized classic SPL account of the same wallet and mint, outside
// the associated-token address. Fund inputs to keep address and balance checks separate.
function ordinaryAccount(w, owner, balance = 0n) {
  const account = Keypair.generate();
  const lamports = Number(w.svm.minimumBalanceForRentExemption(BigInt(ACCOUNT_SIZE)));
  const setup = [
    SystemProgram.createAccount({ fromPubkey: w.admin.publicKey, newAccountPubkey: account.publicKey,
      lamports, space: ACCOUNT_SIZE, programId: P }),
    createInitializeAccountInstruction(account.publicKey, w.mint, owner),
  ];
  if (balance) setup.push(createMintToInstruction(w.mint, account.publicKey, w.admin.publicKey, balance));
  expectOk(sendMany(w.svm, setup, [w.admin, account]), "ordinary token account");
  const key = account.publicKey;
  assert.ok(!key.equals(ata(w.mint, owner)));
  const { data } = w.svm.getAccount(key);
  assert.ok(new PublicKey(data.subarray(0, 32)).equals(w.mint));
  assert.ok(new PublicKey(data.subarray(32, 64)).equals(owner));
  assert.equal(bal(w, key), balance);
  return key;
}

async function otherCurrency(w) {
  const mint = await makeMint(w, P, 8);
  await govern(w, mint, { floors: [1_000_100, 310_001, 650_002] });
  return nextTask({ ...w, mint, B: fund(w, mint, w.buyer, reward),
    W: fund(w, mint, w.provider, starting), T: ata(mint, w.admin.publicKey) });
}

test("B1 mint admission counts distinct owner signatures and binds the entry, treasury and programs", async () => {
  const w = await world({ enable: false });
  const other = await otherCurrency(w);
  const owners = w.testMultisig.approvers;
  const [first, second] = w.testMultisig.remainingAccounts;
  for (const [label, votes, signers] of [
    ["duplicate owner", [first, first], [w.admin]],
    ["payer omitted from votes", [second], owners],
    ["unsigned second owner", [first, ro(second.pubkey)], [w.admin]],
    ["non-owner vote", [first, { ...ro(w.crank.publicKey), isSigner: true }], [w.admin, w.crank]],
  ]) {
    const ix = await policyIx(w, w.mint, { votes: 0 });
    ix.keys.push(...votes);
    sendChecked(w, label, ix, signers, "MultisigNotEnoughSigners");
  }
  for (const [slot, key, label, error] of [
    [2, entry(other.mint), "other mint entry", "ConstraintSeeds"],
    [3, w.creator, "wrong treasury", "ConstraintAddress"],
    [4, w.B, "wrong treasury owner", "ConstraintAddress"],
    [4, ordinaryAccount(w, w.admin.publicKey), "ordinary treasury account", "ConstraintAddress"],
    [7, token2022, "wrong token program", "InvalidProgramId"],
    [8, P, "wrong associated program", "InvalidProgramId"],
  ]) {
    const ix = await policyIx(w, w.mint);
    ix.keys[slot].pubkey = key;
    sendChecked(w, label, ix, owners, error);
  }
  assert.ok(isClosed(w.svm, entry(w.mint)) && isClosed(w.svm, w.T));
  const ix = await policyIx(w, w.mint);
  ix.keys.push(first);
  const before = rent(w, w.admin.publicKey);
  sendChecked(w, "two distinct votes plus repeat", ix, owners);
  assert.equal(before - rent(w, w.admin.publicKey), rent(w, entry(w.mint)) + rent(w, w.T) + 2n * singleSignerFee);
  assert.equal(decode(w.svm, "RewardMint", entry(w.mint)).enabled, true);
  const removal = await policyIx(w, w.mint, { enabled: false });
  removal.keys[4].pubkey = other.T;
  sendChecked(w, "wrong ATA on disable", removal, owners, "ConstraintAddress");
  await govern(w, w.mint, { enabled: false });
  assert.equal(decode(w.svm, "RewardMint", entry(w.mint)).enabled, false);
  assert.equal(decode(w.svm, "RewardMint", entry(other.mint)).enabled, true);
});

test("B2 creator funding binds the registered signer, mint entry, ledger, source and vault", async () => {
  const w = await world();
  const other = await otherCurrency(w);
  await open(other);
  const source = ordinaryAccount(w, w.creator, reward);
  const vault = ordinaryAccount(w, w.escrow);
  await create({ ...w, buyerAgent: w.providerAgent }, { expected: "UnauthorizedAgent" });
  await create({ ...w, buyerAgent: w.providerAgent }, { authority: w.provider, expected: "CreatorAuthorityMismatch" });
  await create(w, { description: blank(64, 1), expected: "InvalidDescription" });
  await create(w, { policy: entry(other.mint), expected: "RewardMintNotAllowed" });
  await create(w, { mint: other.mint, expected: "InvalidTokenMint" });
  await create({ ...w, L: other.L }, { expected: "InvalidTokenLedger" });
  await create(w, { tokenProgram: token2022, expected: "InvalidProgramId" });
  await create(w, { associatedTokenProgram: P, expected: "InvalidProgramId" });
  for (const B of [source, other.B, w.W]) await create({ ...w, B }, { expected: "InvalidTokenEscrow" });
  for (const key of [vault, other.V]) await create(w, { vault: key, expected: "InvalidTokenEscrow" });
  assert.ok([w.task, w.escrow, w.V, w.L].every(key => isClosed(w.svm, key)));
  await open(w);
  assert.deepEqual([w.V, other.V, source, vault].map(k => bal(w, k)), [reward, reward, reward, 0n]);
  await cancel({ ...w, escrow: other.escrow }, [], "ConstraintSeeds");
  await cancel({ ...w, L: other.L }, [], "InvalidTokenLedger");
  await cancel({ ...w, V: vault }, [], "InvalidTokenEscrow");
  await cancel({ ...w, B: source }, [], "InvalidTokenAccountOwner");
  await cancel({ ...w, buyer: w.crank, creator: w.crank.publicKey }, [], "UnauthorizedTaskAction");
  await cancel(w);
  await close({ ...w, buyer: w.crank, creator: w.crank.publicKey,
    creatorBond: derive("completion_bond", w.task, w.crank.publicKey) }, { expected: "UnauthorizedTaskAction" });
  await close(w, { escrow: other.escrow, expected: "ConstraintSeeds" });
  await close(w);
  assert.deepEqual([w.B, other.B, other.V].map(k => bal(w, k)), [reward, 0n, reward]);
  await cancel(other);
  await close(other);
  assert.equal(bal(w, other.B), reward);
});

test("B3 claim and payment require the task's own custody accounts even in the same currency", async () => {
  const w = await world();
  const other = nextTask(w);
  const alt = await otherCurrency(w);
  fund(w, w.mint, w.buyer, reward);
  await open(other);
  await open(w);
  await claim(other);
  const external = ordinaryAccount(w, w.workerAuthority, deposit);
  const vault = ordinaryAccount(w, w.escrow);
  const canonical = claimPrefix(w.mint, w.task, w.workerAuthority);
  for (const [i, meta, expected] of [
    [0, rw(other.L), "InvalidTokenLedger"], [0, ro(w.L), "InvalidTokenLedger"],
    [0, rw(w.B), "AccountOwnedByWrongProgram"], [0, rw(entry(w.mint)), "AccountDiscriminatorMismatch"],
    [1, ro(other.escrow), "InvalidTokenLedger"], [2, rw(other.V), "InvalidTokenEscrow"],
    [2, rw(vault), "InvalidTokenEscrow"], [2, ro(w.V), "InvalidTokenLedger"],
    [3, ro(alt.mint), "InvalidTokenMint"], [4, ro(token2022), "InvalidInput"],
    [5, rw(external), "InvalidTokenEscrow"], [5, rw(alt.W), "InvalidTokenEscrow"],
    [5, ro(w.W), "InvalidTokenEscrow"], [6, ro(P), "InvalidInput"],
  ]) await claim(w, { prefix: canonical.with(i, meta), expected });
  await claim(w, { prefix: canonical.slice(0, 6), expected: "MissingTokenAccounts" });
  for (const overrides of [{ taskJobSpec: other.taskJobSpec }, { hireRecord: other.hireRecord }, { claim: other.claim }]) {
    await claim({ ...w, ...overrides }, { expected: "ConstraintSeeds" });
  }
  await claim({ ...w, jobHash: other.jobHash }, { expected: "InvalidModerationBlockAccount" });
  const unauthorized = { ...w, provider: w.crank, workerAuthority: w.crank.publicKey };
  await claim(unauthorized, { expected: "UnauthorizedAgent" });
  await claim(w);
  await submit(unauthorized, "UnauthorizedAgent");
  await release(unauthorized, "release_claim", "UnauthorizedAgent");
  await release({ ...w, creator: w.crank.publicKey }, "release_claim", "InvalidCreator");
  await submit({ ...w, validation: other.validation }, "ConstraintSeeds");
  await submit({ ...w, claim: other.claim }, "ConstraintSeeds");
  await submit({ ...w, W: external }, "InvalidTokenAccountOwner");
  await submit(w);
  await submit(other);
  for (const overrides of [{ claim: other.claim }, { submission: other.submission },
    { escrow: other.escrow }, { validation: other.validation }, { hireRecord: other.hireRecord }]) {
    await accept({ ...w, ...overrides }, { expected: "ConstraintSeeds" });
  }
  await accept({ ...w, L: other.L }, { expected: "InvalidTokenLedger" });
  await accept({ ...w, V: other.V }, { expected: "InvalidTokenEscrow" });
  await accept({ ...w, mint: alt.mint }, { expected: "InvalidTokenMint" });
  await accept(w, { payee: external, expected: "InvalidTokenAccountOwner" });
  await accept({ ...w, T: w.W }, { expected: "InvalidTokenAccountOwner" });
  await accept({ ...w, workerAuthority: w.creator }, { expected: "UnauthorizedAgent" });
  await accept({ ...w, buyer: w.crank, creator: w.crank.publicKey }, { expected: "InvalidCreator" });
  await accept(w);
  assert.deepEqual([w.V, other.V, external, w.W, w.T].map(k => bal(w, k)),
    [0n, reward, deposit, starting + 1_980_000n, 20_000n]);
  await accept(other);
  assert.deepEqual([w.W, w.T, alt.W, alt.T].map(k => bal(w, k)), [starting + 3_960_000n, 40_000n, starting, 0n]);
  await close(w);
  await close(other);
});

test("B4 out-of-order settlement gives the buyer only the late deposit and workers their own growth rent", async () => {
  const w = await world();
  await open(w, { workers: 2 });
  const first = await addPeer(w);
  const late = await addPeer(w);
  const base = rent(w, w.L);
  const vaultRent = rent(w, w.V);
  const full = w.svm.minimumBalanceForRentExemption(909n) - base;
  const subsidy = 123_456n;
  const partial = full - subsidy;
  await claim(first);
  freeze(w, w.mint, first.W);
  await release(first, "release_claim");
  expectOk(send(w.svm, SystemProgram.transfer({ fromPubkey: w.crank.publicKey, toPubkey: w.L,
    lamports: subsidy }), [w.crank]), "partial prefunding");
  const balances = [w, late].map(p => rent(p, p.workerAuthority));
  for (const [i, p] of [w, late].entries()) {
    await claim(p);
    balances[i] -= rent(p, agentStatsPda(p.providerAgent)) + 2n * singleSignerFee;
    const cost = [partial, full][i] + rent(p, p.claim);
    assert.equal(rent(w, p.workerAuthority), balances[i] + singleSignerFee - cost);
  }
  const state = () => decode(w.svm, "TokenLedger", w.L);
  assert.deepEqual(state().deposit_rent.map(asUnits), [partial, full, 0n, 0n]);
  freeze(w, w.mint, w.W);
  await release(w, "release_claim");
  assert.equal(asUnits(state().credits[1].rent_lamports), partial);
  warpSeconds(w.svm, 3601);
  freeze(w, w.mint, w.B);
  const settled = onlyEvent(await release(late, "release_claim"), "ClaimDepositSettled");
  assert.ok(settled.forfeited && settled.recipient.equals(w.creator));
  assert.equal(asUnits(settled.amount), deposit);
  assert.equal(asUnits(state().credits[2].rent_lamports), 0n);
  assert.deepEqual(state().deposit_rent.map(asUnits), [0n, 0n, 0n, 0n]);
  assert.equal(rent(w, late.workerAuthority), balances[1]);
  assert.equal(bal(w, late.W), 0n);
  assert.equal(rent(w, w.workerAuthority), balances[0] - partial);
  assert.equal(rent(w, w.L), base + subsidy + partial);
  freeze(w, w.mint, w.W, false);
  await withdraw(w, w.workerAuthority, "InvalidRentRecipient", { writable: false });
  await withdraw(w, w.workerAuthority);
  assert.equal(rent(w, w.workerAuthority), balances[0]);
  assert.equal(bal(w, w.W), starting);
  assert.equal(rent(w, w.L), base + subsidy);
  assert.equal(w.svm.getAccount(w.L).data.length, 861);
  await withdraw(w, w.workerAuthority, "TokenCreditUnavailable");
  await cancel(w);
  await close(w);
  freeze(w, w.mint, w.B, false);
  const buyer = rent(w, w.creator);
  await withdraw(w, w.creator);
  assert.equal(bal(w, w.B), reward + deposit);
  assert.equal(rent(w, w.creator), buyer);
  freeze(w, w.mint, first.W, false);
  await withdraw(w, first.workerAuthority, null, { writable: false });
  assert.equal(bal(w, first.W), deposit);
  assert.equal(rent(w, w.creator) - buyer, base + subsidy + vaultRent);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

test("B5 a crank redeems only the named wallet and mint after compaction, including one paid slot", async () => {
  const w = await world();
  const other = await otherCurrency(w);
  await open(other);
  await open(w);
  const peer = await addPeer(w);
  await claim(peer);
  freeze(w, w.mint, peer.W);
  await release(peer, "release_claim");
  const ledgerRent = rent(w, w.L);
  const vaultRent = rent(w, w.V);
  await claim(w);
  const topup = w.svm.minimumBalanceForRentExemption(909n) - ledgerRent;
  freeze(w, w.mint, w.W);
  await submit(w);
  await accept(w);
  await close(w);
  const due = deposit + 1_980_000n;
  assert.equal(bal(w, w.V), due + deposit);
  freeze(w, w.mint, w.W, false);
  freeze(w, w.mint, peer.W, false);
  const recipient = w.workerAuthority;
  const ordinary = ordinaryAccount(w, recipient);
  const buyer = rent(w, w.creator);
  const worker = rent(w, recipient);
  for (const [accounts, error] of [
    [{ recipientTokenAccount: peer.W }, "InvalidTokenAccountOwner"],
    [{ recipientTokenAccount: ordinary }, "InvalidTokenAccountOwner"],
    [{ recipientTokenAccount: other.W }, "InvalidTokenAccountOwner"],
    [{ creator: w.crank.publicKey }, "ConstraintAddress"],
    [{ ledger: other.L }, "InvalidTokenEscrow"],
    [{ escrow: other.escrow }, "InvalidTokenEscrow"],
    [{ tokenEscrowAta: other.V }, "InvalidTokenEscrow"],
    [{ rewardMint: other.mint }, "InvalidTokenMint"],
    [{ tokenProgram: token2022 }, "InvalidProgramId"],
    [{ writable: false }, "InvalidRentRecipient"],
  ]) await withdraw(w, recipient, error, accounts);
  await withdraw(w, peer.workerAuthority, "InvalidTokenAccountOwner", { recipientTokenAccount: w.W });
  await withdraw(w, w.creator, "TokenCreditUnavailable");
  assert.deepEqual([bal(w, w.W), bal(w, peer.W), bal(w, ordinary), bal(w, other.V)], [starting - deposit, 0n, 0n, reward]);
  const caller = rent(w, w.crank.publicKey);
  const payment = onlyEvent(await withdraw(w, recipient), "TokenCreditWithdrawn");
  assert.ok(payment.wallet.equals(recipient) && payment.mint.equals(w.mint) && payment.task.equals(w.task));
  assert.equal(asUnits(payment.amount), due);
  assert.equal(rent(w, recipient) - worker, topup);
  assert.equal(caller - rent(w, w.crank.publicKey), singleSignerFee);
  assert.equal(rent(w, w.creator), buyer);
  assert.equal(bal(w, w.W), starting + 1_980_000n);
  assert.equal(bal(w, w.V), deposit);
  await withdraw(w, recipient, "TokenCreditUnavailable");
  await withdraw(w, peer.workerAuthority, "ConstraintAddress", { creator: w.workerAuthority });
  await withdraw(w, peer.workerAuthority, null, { writable: false });
  assert.equal(rent(w, w.creator) - buyer, ledgerRent + vaultRent);
  assert.equal(bal(w, peer.W), deposit);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
  await withdraw(w, peer.workerAuthority, "AccountNotInitialized");
  await cancel(other);
  await close(other);
});

function setOwner(w, current, owner) {
  const ix = createSetAuthorityInstruction(w.W, current.publicKey, AuthorityType.AccountOwner, owner);
  // SetAuthority encodes the option as a single byte in instruction data.
  ix.data = Buffer.concat([ix.data.subarray(0, 3), owner.toBuffer()]);
  expectOk(send(w.svm, ix, [current]), "set account owner");
}

test("B6 a reassigned canonical worker ATA defers payment until the registered owner is restored", async () => {
  const w = await world();
  await open(w);
  setOwner(w, w.provider, w.crank.publicKey);
  await claim(w, { expected: "InvalidTokenAccountOwner" });
  setOwner(w, w.crank, w.workerAuthority);
  await claim(w);
  setOwner(w, w.provider, w.crank.publicKey);
  await submit(w);
  await accept(w);
  assert.equal(bal(w, w.W), starting - deposit);
  assert.equal(bal(w, w.T), 20_000n);
  assert.equal(bal(w, w.V), deposit + 1_980_000n);
  await withdraw(w, w.workerAuthority, "TokenCreditUnavailable");
  setOwner(w, w.crank, w.workerAuthority);
  await withdraw(w, w.workerAuthority, null, { writable: false });
  assert.equal(bal(w, w.W), starting + 1_980_000n);
  assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
  await close(w);
});
