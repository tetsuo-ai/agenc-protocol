// D2 and D5. Compare the SPL flows with the SOL stake and rent on the same task.
import assert from "node:assert/strict";
import test from "node:test";
import { TransactionInstruction } from "@solana/web3.js";
import {
  arr, id32, agentStatsPda, creatorStatsPda, makeProgram, findEvents, seatTestAuthorityResolver, decode, isClosed, warpSeconds,
  TOKEN_PROGRAM_ID as P, send, expectOk, Keypair, configureTestMultisig, setMultisig, disputeBondPda,
} from "./harness.mjs";
import { rw, ro, publish, fund, freeze, derive, govern } from "./token-task-fixture.mjs";
import {
  tx, world, create, open, claim, submit, addPeer, release, accept, cancel, close, withdraw,
  file, workerFiles, disputeAccounts, onlyEvent, bal, rent, rentFloor, asUnits, units, starting,
  deposit, bond, review, complete, systemProgram, nextTask, settlement, listing, hire, reject, challenge, paid, blank,
} from "./usdc-fixture.mjs";

const stake = 7_000_003n;
const reward = BigInt(units) + 1n;
const tokens = w => [w.B, w.W, w.T, w.V].map(key => bal(w, key));
const dispute = w => decode(w.svm, "Dispute", w.dispute);
const agentStake = (w, id) => asUnits(decode(w.svm, "AgentRegistration", id).stake);
const validation = w => isClosed(w.svm, w.validation) ? null : w.validation;

async function direct(workerFunds = starting) {
  const w = await world({ registrationStake: Number(stake), workerFunds });
  w.reward = reward;
  fund(w, w.mint, w.buyer, reward - BigInt(units));
  await create(w);
  await publish(w, w.task, w.jobHash);
  await claim(w);
  return w;
}

async function rule(w, approve, expected, votes = 0, accounts = {}) {
  const resolverAssignment = votes ? null : await seatTestAuthorityResolver(w);
  const owners = votes ? await configureTestMultisig(w) : null;
  return tx(w, "resolve_dispute", makeProgram(w.admin).methods
    .resolveDispute(approve, arr(id32()), "agenc://ruling/1")
    .accounts({ ...disputeAccounts(w), authority: w.admin.publicKey, resolverAssignment,
      taskValidationConfig: validation(w), agentStats: agentStatsPda(w.providerAgent),
      disputeReferrer: w.referrer, treasuryTokenAccount: null, bondTreasury: w.admin.publicKey, ...accounts }),
    owners ? owners.approvers.slice(0, votes) : w.admin, [rw(w.L), ...w.fees], expected,
    owners?.remainingAccounts.slice(0, votes));
}

function expire(w, expected) {
  return tx(w, "expire_dispute", makeProgram(w.crank).methods.expireDispute()
    .accounts({ ...disputeAccounts(w), authority: w.crank.publicKey, taskValidationConfig: validation(w) }),
    w.crank, [rw(w.L)], expected);
}

function cancelFiling(w, expected, { signer = w.buyer, respondent = w.workerAuthority, defendant = w.providerAgent } = {}) {
  return tx(w, "cancel_dispute", w.buyerProg.methods.cancelDispute().accounts({
    ...disputeAccounts(w), authority: signer.publicKey, respondent,
  }), signer, [...w.F, rw(w.B), rw(w.W)], expected, [rw(defendant)]);
}

function initiatorSlash(w, expected) {
  return tx(w, "apply_initiator_slash", makeProgram(w.crank).methods.applyInitiatorSlash()
    .accounts({ dispute: w.dispute, initiatorAgent: w.buyerAgent, protocolConfig: w.protocolPda,
      treasury: w.admin.publicKey, authority: w.crank.publicKey }), w.crank, [], expected);
}

function workerSlash(w, expected, accounts = {}) {
  return tx(w, "apply_dispute_slash", makeProgram(w.crank).methods.applyDisputeSlash()
    .accounts({ ...disputeAccounts(w), workerAgent: w.providerAgent, workerAuthority: w.workerAuthority,
      treasury: w.admin.publicKey, authority: w.crank.publicKey, treasuryTokenAccount: w.T, ...accounts }),
    w.crank, [rw(w.L), rw(w.W)], expected);
}

function reclaim(w, expected, accounts = {}) {
  return tx(w, "reclaim_terminal_claim", makeProgram(w.crank).methods.reclaimTerminalClaim().accounts({
    task: w.task, claim: w.claim, taskSubmission: w.submission, taskValidationConfig: validation(w),
    worker: w.providerAgent, protocolConfig: w.protocolPda, treasury: w.admin.publicKey,
    authority: w.crank.publicKey, rentRecipient: w.workerAuthority, creator: w.creator, ...accounts,
  }), w.crank, [...w.F, rw(w.B), rw(w.W)], expected);
}

function settlePeer(w, peer, expected) {
  return tx(w, "settle_dispute_claim", makeProgram(w.crank).methods.settleDisputeClaim().accounts({
    protocolConfig: w.protocolPda, dispute: w.dispute, task: w.task, claim: peer.claim,
    worker: peer.providerAgent, taskSubmission: peer.submission, taskValidationConfig: w.validation,
    authority: w.crank.publicKey, workerAuthority: peer.workerAuthority,
  }), w.crank, [...w.F, rw(peer.W)], expected);
}

async function checkInitiator(w, loss) {
  const before = tokens(w);
  const sol = rent(w, w.admin.publicKey);
  const agent = rent(w, w.buyerAgent);
  const penalty = loss ? stake / 2n : 0n;
  await initiatorSlash(w);
  assert.equal(agentStake(w, w.buyerAgent), stake - penalty);
  assert.equal(agent - rent(w, w.buyerAgent), penalty);
  assert.equal(rent(w, w.admin.publicKey) - sol, penalty);
  assert.deepEqual(tokens(w), before);
  assert.equal(dispute(w).initiator_slash_applied, true);
  await initiatorSlash(w, "SlashAlreadyApplied");
}

test("D1 a single-worker review uses the rejection route for either filer", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  await submit(w);
  await file(w, 0, 0n, "DisputeRefusedOnReviewTask");
  await workerFiles(w, 1, "DisputeRefusedOnReviewTask");
  assert.deepEqual(tokens(w), [bond, starting, 0n, BigInt(units)]);
  await accept(w);
  assert.deepEqual(tokens(w), [bond, starting + 1_980_000n, 20_000n, 0n]);
  await close(w);
});

for (const [outcome, resolution] of [
  ["complete", 1], ["split", 2], ["deny", 1], ["expire", 0], ["refund", 0], ["late slash", 0],
]) {
  test("D2 buyer dispute at the ruling deadline, " + outcome, async () => {
    const w = await direct();
    await reclaim(w, "ClaimReclaimRequiresTerminalTask");
    const posted = onlyEvent(await file(w, resolution), "DisputeBondPosted");
    assert.ok(posted.filer.equals(w.creator) && posted.respondent.equals(w.workerAuthority));
    assert.equal(asUnits(posted.amount), bond);
    assert.deepEqual(tokens(w), [0n, starting - deposit, 0n, reward + deposit + bond]);
    const record = decode(w.svm, "DisputeBond", w.disputeBond);
    assert.ok(record.task.equals(w.task) && record.subject.equals(w.dispute));
    assert.equal(asUnits(record.amount), bond);
    const bondRent = rent(w, w.disputeBond);
    assert.equal(bondRent, rentFloor(w, w.disputeBond));
    await workerSlash(w, "DisputeNotResolved");
    await initiatorSlash(w, "DisputeNotResolved");
    warpSeconds(w.svm, asUnits(record.ruling_deadline) - w.svm.getClock().unixTimestamp);
    await expire(w, "DisputeNotExpired");
    const expired = outcome === "expire";
    if (expired) {
      warpSeconds(w.svm, 1);
      await rule(w, true, "DisputeResolutionWindowExpired");
    }
    const creator = rent(w, w.creator);
    const worker = rent(w, w.workerAuthority);
    const claimRent = rent(w, w.claim);
    const custody = rent(w, w.V) + rent(w, w.L);
    const escrow = rent(w, w.escrow);
    const denied = outcome === "deny";
    const meta = expired ? await expire(w) : await rule(w, !denied);
    const paid = onlyEvent(meta, "DisputeBondSettled");
    assert.equal(asUnits(paid.amount), bond);
    assert.ok(paid.recipient.equals(denied ? w.workerAuthority : w.creator));
    assert.ok(isClosed(w.svm, w.disputeBond));
    const refund = outcome === "refund" || outcome === "late slash";
    if (refund) {
      const reserve = reward / 2n;
      assert.deepEqual(tokens(w), [reward - reserve + bond, starting - deposit, 0n, reserve + deposit]);
      assert.equal(rent(w, w.creator) - creator, bondRent);
      assert.equal(rent(w, w.workerAuthority), worker);
      assert.equal(agentStake(w, w.providerAgent), stake);
      await close(w, { expected: "TaskNotClosable" });
      await reclaim(w, "ClaimSlashPending");
      warpSeconds(w.svm, outcome === "refund" ? 604800 : 604801);
      const treasury = rent(w, w.admin.publicKey);
      const agent = rent(w, w.providerAgent);
      const penalty = outcome === "refund" ? stake / 2n : 0n;
      await workerSlash(w);
      assert.equal(dispute(w).slash_applied, true);
      assert.equal(agentStake(w, w.providerAgent), stake - penalty);
      assert.equal(agent - rent(w, w.providerAgent), penalty);
      assert.equal(rent(w, w.admin.publicKey) - treasury, penalty);
      assert.deepEqual(tokens(w), [reward - reserve + bond, starting, reserve, 0n]);
    } else {
      const gross = outcome === "complete" ? reward : outcome === "split" ? reward / 2n : 0n;
      const toWorker = gross + (denied ? bond : 0n);
      assert.deepEqual(tokens(w), [reward + bond - toWorker, starting + toWorker, 0n, 0n]);
      assert.equal(agentStake(w, w.providerAgent), stake);
    }
    assert.equal(rent(w, w.workerAuthority) - worker, claimRent);
    const refusedCloseFee = refund ? 5_000n : 0n;
    assert.equal(rent(w, w.creator) - creator, bondRent + custody + (expired || refund ? escrow : 0n) - refusedCloseFee);
    for (const key of [w.claim, w.V, w.L]) assert.ok(isClosed(w.svm, key));
    const remaining = rent(w, w.escrow);
    const before = rent(w, w.creator);
    const aux = rent(w, w.task) + rent(w, w.taskJobSpec);
    await close(w);
    assert.equal(rent(w, w.creator) - before, remaining + aux - rent(w, w.task) - 5_000n);
    assert.ok(isClosed(w.svm, w.escrow));
    await checkInitiator(w, denied);
  });
}

test("D3 cancelling a dispute pays the respondent and preserves the late release refund", async () => {
  const w = await direct();
  await file(w, 0);
  warpSeconds(w.svm, 3601);
  const rentToFiler = rent(w, w.disputeBond);
  const buyer = rent(w, w.creator);
  const stats = creatorStatsPda(w.creator);
  const before = rent(w, stats);
  const event = onlyEvent(await cancelFiling(w), "DisputeBondSettled");
  assert.ok(event.recipient.equals(w.workerAuthority));
  assert.equal(asUnits(event.amount), bond);
  assert.equal(rent(w, w.creator) - buyer, rentToFiler - 5_000n - (rent(w, stats) - before));
  assert.deepEqual(tokens(w), [0n, starting - deposit + bond, 0n, reward + deposit]);
  await cancelFiling(w, "DisputeNotActive");
  const released = onlyEvent(await release({ ...w, validation: null }, "release_claim"), "ClaimDepositSettled");
  assert.ok(!released.forfeited && released.recipient.equals(w.workerAuthority));
  assert.deepEqual(tokens(w), [0n, starting + bond, 0n, reward]);
  await cancel(w);
  await close(w);
  await checkInitiator(w, true);
  assert.deepEqual(tokens(w), [reward, starting + bond, 0n, 0n]);
});

for (const outcome of ["split", "expire"]) {
  test("D4 pending peer rents and deposits survive " + outcome + " until individual settlement", async () => {
    const w = await world();
    await open(w, { workers: 3 });
    const waiting = await addPeer(w);
    const delivered = await addPeer(w);
    for (const p of [w, waiting, delivered]) await claim(p);
    await submit(delivered);
    await file(w, 2, 2n * deposit);
    await settlePeer(w, waiting, "DisputeSettlementNotPending");
    if (outcome === "split") await rule(w, true);
    else {
      warpSeconds(w.svm, 900000);
      await expire(w);
    }
    const half = outcome === "split" ? BigInt(units / 2) : 0n;
    assert.deepEqual(tokens(w), [BigInt(units) - half + bond, starting + half, 0n, deposit]);
    assert.equal(dispute(w).peer_workers_total, 2);
    await close(w, { expected: "TaskNotClosable" });
    await reclaim(waiting, "ClaimSettlementPending");
    await withdraw(w, w.creator, "TokenCreditUnavailable");
    for (const peer of [delivered, waiting]) {
      const before = rent(w, peer.workerAuthority);
      const due = rent(w, peer.claim) + rent(w, peer.submission);
      const event = onlyEvent(await settlePeer(w, peer), "DisputePeerClaimSettled");
      assert.ok(event.worker.equals(peer.providerAgent));
      assert.equal(event.peers_remaining, peer === delivered ? 1 : 0);
      assert.equal(rent(w, peer.workerAuthority) - before, due);
      assert.equal(bal(w, peer.W), deposit);
      assert.equal(bal(w, w.V), peer === delivered ? deposit : 0n);
      assert.ok(isClosed(w.svm, peer.claim) && isClosed(w.svm, peer.submission));
    }
    await settlePeer(w, waiting, "DisputeSettlementNotPending");
    assert.equal(dispute(w).peer_workers_settled, 2);
    const held = rent(w, w.L) + rent(w, w.V);
    const creator = rent(w, w.creator);
    await withdraw(w, w.creator);
    assert.equal(rent(w, w.creator) - creator, held);
    assert.deepEqual(tokens(w), [BigInt(units) - half + bond, starting + half, 0n, 0n]);
    assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    await close(w);
  });
}

function closeEmptyAta(w, owner, account) {
  assert.equal(bal(w, account), 0n);
  const before = rent(w, owner.publicKey);
  const held = rent(w, account);
  const ix = new TransactionInstruction({ programId: P, data: Buffer.from([9]),
    keys: [rw(account), rw(owner.publicKey), { ...ro(owner.publicKey), isSigner: true }] });
  expectOk(send(w.svm, ix, [owner]), "close empty destination");
  assert.ok(isClosed(w.svm, account));
  assert.equal(rent(w, owner.publicKey) - before, held - 5_000n);
}

for (const unavailable of ["frozen", "closed"]) {
  for (const side of ["worker", "buyer"]) {
    test("D5 odd split with a " + unavailable + " " + side + " ATA settles the other party immediately", async () => {
      const w = await direct(deposit);
      await file(w, 2);
      const blockedBuyer = side === "buyer";
      const [owner, account] = blockedBuyer ? [w.buyer, w.B] : [w.provider, w.W];
      if (unavailable === "closed") closeEmptyAta(w, owner, account);
      else freeze(w, w.mint, account);
      await rule(w, true);
      const worker = reward / 2n + deposit;
      const buyer = reward - reward / 2n + bond;
      const due = blockedBuyer ? buyer : worker;
      assert.deepEqual(tokens(w), [blockedBuyer ? 0n : buyer, blockedBuyer ? worker : 0n, 0n, due]);
      await close(w);
      const record = decode(w.svm, "TokenLedger", w.L);
      assert.equal(record.sealed, true);
      assert.deepEqual(record.credits.map(c => [c.wallet, asUnits(c.amount)]), [[owner.publicKey, due]]);
      await withdraw(w, owner.publicKey, unavailable === "closed" ? "AccountNotInitialized" : "TokenCreditUnavailable");
      if (unavailable === "closed") fund(w, w.mint, owner, 0);
      else freeze(w, w.mint, account, false);
      const held = rent(w, w.L) + rent(w, w.V);
      const before = rent(w, w.creator);
      const paid = onlyEvent(await withdraw(w, owner.publicKey), "TokenCreditWithdrawn");
      assert.ok(paid.wallet.equals(owner.publicKey));
      assert.equal(asUnits(paid.amount), due);
      assert.deepEqual(tokens(w), [buyer, worker, 0n, 0n]);
      assert.equal(rent(w, w.creator) - before, held);
      assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    });
  }
}

for (const split of [true, false]) {
  test("D6 referral fee uses only the worker portion and no protocol fee, split=" + split, async () => {
    const w = await world();
    const gross = 2_000_399n;
    w.reward = gross;
    fund(w, w.mint, w.buyer, gross - BigInt(units));
    const referrer = Keypair.generate();
    w.referrer = referrer.publicKey;
    w.svm.airdrop(w.referrer, 1_000_000_000n);
    const account = fund(w, w.mint, referrer, 0);
    w.fees = [rw(account)];
    await create(w, { referrerBps: 50 });
    await publish(w, w.task, w.jobHash);
    await claim(w);
    await file(w, split ? 2 : 1);
    if (split) freeze(w, w.mint, account);
    const event = onlyEvent(await rule(w, true), "ReferrerFeePaid");
    const portion = split ? gross / 2n : gross;
    const referral = portion / 200n;
    assert.equal(asUnits(event.amount), referral);
    assert.deepEqual(tokens(w), [gross - portion + bond, starting + portion - referral, 0n, split ? referral : 0n]);
    await close(w);
    if (split) {
      assert.equal(bal(w, account), 0n);
      freeze(w, w.mint, account, false);
      await withdraw(w, w.referrer);
    }
    assert.equal(bal(w, account), referral);
    assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
  });
}

for (const approve of [false, true]) {
  test("D7 worker-filed refund returns the bond according to the ruling, approved=" + approve, async () => {
    const w = await world();
    await open(w, { workers: 2 });
    await claim(w);
    await submit(w);
    await workerFiles(w, 0);
    assert.deepEqual(tokens(w), [0n, starting - bond, 0n, BigInt(units) + bond]);
    const settlement = onlyEvent(await rule(w, approve), "DisputeBondSettled");
    assert.ok(settlement.recipient.equals(approve ? w.workerAuthority : w.creator));
    assert.equal(asUnits(settlement.amount), bond);
    const reserve = approve ? BigInt(units / 2) : 0n;
    if (approve) {
      assert.equal(bal(w, w.V), reserve);
      await workerSlash(w);
    }
    const loss = approve ? 0n : bond;
    assert.deepEqual(tokens(w), [BigInt(units) - reserve + loss, starting - loss, reserve, 0n]);
    await close(w);
    assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V) && isClosed(w.svm, w.disputeBond));
  });
}

test("D8 direct dispute ruling needs the protocol threshold when no resolver is assigned", async () => {
  const w = await direct();
  await file(w, 2);
  await rule(w, true, "MultisigNotEnoughSigners", 1);
  await rule(w, true, null, 2);
  assert.deepEqual(tokens(w), [reward - reward / 2n + bond, starting + reward / 2n, 0n, 0n]);
  await close(w);
  await checkInitiator(w, false);
});

// Two simultaneous slots, three claimants over time. Acceptance frees a slot
// before the last completion. No legacy task or account edits are involved.
for (const state of ["unsubmitted at expiry", "unsubmitted after expiry", "changes requested", "submitted"]) {
  test("T1 collaborative terminal reclaim, " + state, async () => {
    const w = await world();
    await open(w, { workers: 2 });
    const last = await addPeer(w);
    const peer = await addPeer(w);
    await claim(w);
    await claim(peer);
    await submit(w);
    await accept(w);
    assert.equal(decode(w.svm, "Task", w.task).current_workers, 1);
    await claim(last);
    const delivered = !state.startsWith("unsubmitted");
    const late = state.endsWith("after expiry");
    if (delivered) await submit(peer);
    if (state === "changes requested") {
      await tx(w, "request_changes", w.buyerProg.methods.requestChanges(arr(id32()))
        .accounts({ ...review(peer), creator: w.creator }), w.buyer);
    }
    await submit(last);
    await accept(last);
    const terminal = decode(w.svm, "Task", w.task);
    assert.ok(terminal.status.Completed);
    assert.deepEqual([terminal.completions, terminal.current_workers], [2, 1]);
    assert.deepEqual([bal(w, w.W), bal(w, last.W), bal(w, w.T)],
      [starting + 990_000n, deposit + 990_000n, 20_000n]);
    assert.equal(isClosed(w.svm, w.L), delivered);
    assert.equal(bal(w, w.V), delivered ? 0n : deposit);
    await close(w, { expected: "TaskNotClosable" });
    if (!delivered) {
      const end = asUnits(decode(w.svm, "TaskClaim", peer.claim).expires_at);
      warpSeconds(w.svm, end - w.svm.getClock().unixTimestamp + (late ? 1n : 0n));
    }
    await reclaim(peer, "InvalidRentRecipient", { rentRecipient: w.crank.publicKey });
    await reclaim(peer, "InvalidCreator", { creator: w.crank.publicKey });
    await reclaim({ ...peer, F: [rw(w.hireRecord), ...w.F.slice(1)] }, "InvalidTokenLedger");
    if (state === "submitted") {
      await reclaim(peer, "TaskValidationConfigRequired", { taskValidationConfig: null });
    }
    const before = rent(w, peer.workerAuthority);
    const crank = rent(w, w.crank.publicKey);
    const claimRent = rent(w, peer.claim);
    const submissionRent = rent(w, peer.submission);
    const result = await reclaim(peer);
    const event = onlyEvent(result, "TerminalClaimReclaimed");
    assert.ok(event.claim.equals(peer.claim) && event.worker_agent.equals(peer.providerAgent));
    assert.equal(asUnits(event.worker_refund), claimRent);
    assert.equal(asUnits(event.forfeited), 0n); // SOL only
    assert.equal(rent(w, peer.workerAuthority) - before, claimRent + submissionRent);
    assert.equal(crank - rent(w, w.crank.publicKey), 5_000n);
    assert.ok(isClosed(w.svm, peer.claim) && isClosed(w.svm, peer.submission));
    assert.equal(decode(w.svm, "Task", w.task).current_workers, 0);
    assert.equal(decode(w.svm, "AgentRegistration", peer.providerAgent).active_tasks, 0);
    assert.equal(findEvents(result, "ClaimDepositSettled").length, delivered ? 0 : 1);
    if (!delivered) {
      const payment = onlyEvent(result, "ClaimDepositSettled");
      assert.ok(payment.recipient.equals(late ? w.creator : peer.workerAuthority));
      assert.equal(payment.forfeited, late);
      assert.equal(asUnits(payment.amount), deposit);
      const closing = rent(w, w.L) + rent(w, w.V);
      const buyer = rent(w, w.creator);
      await withdraw(w, w.creator);
      assert.equal(rent(w, w.creator) - buyer, closing);
    }
    assert.deepEqual([bal(w, peer.W), bal(w, w.B)], late ? [0n, deposit] : [deposit, 0n]);
    assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    await reclaim(peer, "AccountNotInitialized");
    await close(w);
  });
}

test("T2 direct collaborative completions leave a dispute-protected peer eligible for late reclaim", async () => {
  const w = await world();
  await create(w, { workers: 2 });
  await publish(w, w.task, w.jobHash);
  const peer = await addPeer(w);
  const last = await addPeer(w);
  await claim(w);
  await claim(peer);
  await file(w, 0, 2n * deposit);
  await cancelFiling(w);
  await complete(w);
  await claim(last);
  await complete(last);
  assert.ok(decode(w.svm, "Task", w.task).status.Completed);
  assert.equal(bal(w, w.V), deposit);
  warpSeconds(w.svm, 900000);
  const before = rent(w, peer.workerAuthority);
  const held = rent(w, peer.claim);
  const event = onlyEvent(await reclaim(peer), "ClaimDepositSettled");
  assert.ok(!event.forfeited && event.recipient.equals(peer.workerAuthority));
  assert.equal(rent(w, peer.workerAuthority) - before, held);
  assert.equal(bal(w, peer.W), deposit);
  assert.deepEqual(tokens(w), [0n, starting + bond + 990_000n, 20_000n, 0n]);
  await withdraw(w, w.creator);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
  await close(w);
  await initiatorSlash(w);
});

test("T3 auto-accept leaves a submitted peer's unpaid credit independent of claim recovery", async () => {
  const w = await world();
  await open(w, { workers: 2 });
  const peer = await addPeer(w);
  const last = await addPeer(w);
  await claim(w);
  await claim(peer);
  await submit(w);
  await accept(w);
  await claim(last);
  freeze(w, w.mint, peer.W);
  await submit(peer);
  await submit(last);
  warpSeconds(w.svm, 3600);
  await accept(last, { auto: true });
  assert.equal(bal(w, w.V), deposit);
  const before = rent(w, peer.workerAuthority);
  const held = rent(w, peer.claim) + rent(w, peer.submission);
  assert.equal(findEvents(await reclaim(peer), "ClaimDepositSettled").length, 0);
  assert.equal(rent(w, peer.workerAuthority) - before, held);
  await close(w);
  assert.equal(bal(w, w.V), deposit);
  freeze(w, w.mint, peer.W, false);
  await withdraw(w, peer.workerAuthority);
  assert.equal(bal(w, peer.W), deposit);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

const signerMeta = signer => ({ ...ro(signer.publicKey), isSigner: true });

test("X1 a two-fee frozen ruling checks independent approvals and rolls back writable v0 lookups", async () => {
  const w = await world({ listed: true, enable: false });
  const { approvers } = await configureTestMultisig(w);
  // Standard two-of-three fixture, with the worker also an owner.
  await setMultisig(w.svm, [...approvers, w.provider].map(k => k.publicKey), 2);
  await govern(w, w.mint);
  await listing(w);
  await hire(w);
  await publish(w, w.task, w.jobHash);
  await claim(w);
  await submit(w);
  await reject(w);
  await challenge({ ...w, provider: w.crank, workerAuthority: w.crank.publicKey }, { expected: "UnauthorizedAgent" });
  await challenge(w, { source: w.B, expected: "InvalidTokenAccountOwner" });
  await challenge(w);
  const bondKey = disputeBondPda(w.task);
  const record = decode(w.svm, "DisputeBond", bondKey);
  assert.ok(record.task.equals(w.task) && record.subject.equals(w.task));
  assert.ok(record.filer.equals(w.workerAuthority) && record.respondent.equals(w.creator));
  const ruling = ({ signers = approvers, voters = signers, fees = w.fees, rationale = arr(id32()),
    accounts = {}, expected } = {}) => tx(w, "resolve_reject_frozen", makeProgram(w.admin).methods
    .resolveRejectFrozen(true, rationale, "agenc://ruling/1")
    .accounts({ ...settlement(w), disputeBond: bondKey, authority: w.admin.publicKey, ...accounts }),
    signers, [...w.F, rw(w.B), rw(w.W), rw(w.T), ...fees], expected, voters.map(signerMeta));
  await ruling({ signers: [w.admin], voters: [w.admin, w.admin], expected: "MultisigNotEnoughSigners" });
  await ruling({ signers: [w.admin, w.provider], expected: "MultisigNotEnoughSigners" });
  await ruling({ signers: [w.admin, w.crank], expected: "MultisigNotEnoughSigners" });
  await ruling({ rationale: blank(32, 0), expected: "InvalidRationaleHash" });
  await ruling({ accounts: { disputeBond: disputeBondPda(w.claim) }, expected: "ConstraintSeeds" });
  await ruling({ accounts: { workerAuthority: w.creator }, expected: "UnauthorizedAgent" });
  // The protocol ATA is a loaded writable key. Failed payouts must preserve it,
  // the bond, both worker records, every other payee and the fee payer's data.
  await ruling({ fees: w.fees.toReversed(), expected: "InvalidTokenAccountOwner" });
  assert.ok(w.lookupTable && w.lookupTable.state.addresses[5].equals(w.T));
  assert.deepEqual(tokens(w), [0n, starting - bond, 0n, BigInt(units) + bond]);
  const worker = rent(w, w.workerAuthority);
  const held = rent(w, w.claim) + rent(w, w.submission) + rent(w, bondKey);
  await ruling();
  paid(w, 30_000n);
  assert.equal(rent(w, w.workerAuthority) - worker, held);
  assert.deepEqual(w.fees.map(k => bal(w, k.pubkey)), [20_000n, 10_000n]);
  await close(w);
});

async function roster(w, actor, { revoke = false, votes = 2, expected } = {}) {
  const key = derive("dispute_resolver", actor.publicKey);
  const methods = makeProgram(w.admin).methods;
  const builder = revoke ? methods.revokeDisputeResolver() : methods.assignDisputeResolver(actor.publicKey);
  const owners = w.testMultisig.approvers.slice(0, votes);
  const before = rent(w, w.admin.publicKey);
  const held = rent(w, key);
  await tx(w, revoke ? "revoke_dispute_resolver" : "assign_dispute_resolver", builder.accounts({
    protocolConfig: w.protocolPda, disputeResolver: key, authority: w.admin.publicKey, systemProgram,
  }), owners, [], expected, owners.map(signerMeta));
  assert.equal(before - rent(w, w.admin.publicKey), rent(w, key) - held + BigInt(votes) * 5_000n);
  return key;
}

test("X2 only a matching unconflicted resolver can rule alone and a revoked appointment loses that role", async () => {
  const w = await direct();
  await file(w, 2);
  const assigned = (actor, resolverAssignment, expected) => tx(w, "resolve_dispute", makeProgram(actor).methods
    .resolveDispute(true, arr(id32()), "agenc://ruling/1")
    .accounts({ ...disputeAccounts(w), authority: actor.publicKey, resolverAssignment,
      agentStats: agentStatsPda(w.providerAgent), treasuryTokenAccount: null, bondTreasury: w.admin.publicKey }),
    actor, [rw(w.L)], expected);
  await roster(w, w.crank, { votes: 1, expected: "MultisigNotEnoughSigners" });
  const entry = await roster(w, w.crank);
  await assigned(w.admin, entry, "MultisigNotEnoughSigners");
  await assigned(w.buyer, await roster(w, w.buyer), "InitiatorCannotResolve");
  await assigned(w.provider, await roster(w, w.provider), "ResolverConflictOfInterest");
  await roster(w, w.crank, { revoke: true, votes: 1, expected: "MultisigNotEnoughSigners" });
  await roster(w, w.crank, { revoke: true });
  assert.ok(isClosed(w.svm, entry));
  await assigned(w.crank, entry, "AccountNotInitialized");
  await assigned(w.crank, null, "MultisigNotEnoughSigners");
  await roster(w, w.crank);
  await assigned(w.crank, entry);
  assert.equal(asUnits(decode(w.svm, "DisputeResolver", entry).resolved_count), 1n);
  assert.deepEqual(tokens(w), [reward - reward / 2n + bond, starting + reward / 2n, 0n, 0n]);
  await close(w);
  await checkInitiator(w, false);
});

test("X3 two disputes require their own task, claim, bond, escrow, ledger, slash and rent accounts", async () => {
  const w = await direct();
  const other = nextTask(w);
  fund(w, w.mint, w.buyer, reward);
  await create(other);
  await publish(other, other.task, other.jobHash);
  await claim(other);
  await file(w, 0);
  await file(other, 2);
  const snapshot = [other.L, other.V, other.escrow, other.task, other.claim, other.dispute, other.disputeBond];
  const before = snapshot.map(key => w.svm.getAccount(key));
  await cancelFiling(w, "UnauthorizedResolver", { signer: w.crank });
  await cancelFiling(w, "InvalidDisputeBond", { respondent: w.crank.publicKey });
  await cancelFiling(w, "WorkerNotInDispute", { defendant: w.buyerAgent });
  await cancelFiling({ ...w, disputeBond: other.disputeBond }, "ConstraintSeeds");
  await cancelFiling({ ...w, W: w.T }, "InvalidTokenAccountOwner");
  await seatTestAuthorityResolver(w);
  await rule({ ...w, dispute: other.dispute, disputeBond: other.disputeBond }, true, "TaskNotFound");
  for (const [accounts, error] of [
    [{ escrow: other.escrow }, "ConstraintSeeds"], [{ disputeBond: other.disputeBond }, "ConstraintSeeds"],
    [{ workerClaim: other.claim }, "ConstraintSeeds"], [{ worker: w.buyerAgent }, "WorkerNotInDispute"],
    [{ workerWallet: w.creator }, "UnauthorizedAgent"], [{ creator: w.crank.publicKey }, "UnauthorizedTaskAction"],
    [{ taskSubmission: other.submission }, "TaskSubmissionRequired"],
    [{ tokenEscrowAta: other.V }, "InvalidTokenEscrow"], [{ creatorTokenAccount: w.W }, "InvalidTokenAccountOwner"],
  ]) await rule(w, true, error, 0, accounts);
  await rule({ ...w, L: other.L }, true, "InvalidTokenLedger");
  await rule(w, true);
  assert.equal(bal(w, w.V), reward / 2n + deposit);
  await initiatorSlash({ ...w, buyerAgent: w.providerAgent }, "UnauthorizedAgent");
  for (const [accounts, error] of [
    [{ dispute: other.dispute }, "TaskNotFound"], [{ workerClaim: other.claim }, "ConstraintSeeds"],
    [{ workerAuthority: w.crank.publicKey }, "UnauthorizedAgent"],
    [{ creator: w.crank.publicKey }, "UnauthorizedTaskAction"], [{ creator: null }, "MissingTokenAccounts"],
    [{ escrow: null }, "MissingTokenAccounts"], [{ escrow: other.escrow }, "TaskNotFound"],
    [{ treasuryTokenAccount: w.B }, "InvalidTokenAccountOwner"], [{ tokenEscrowAta: other.V }, "InvalidTokenEscrow"],
  ]) await workerSlash(w, error, accounts);
  await workerSlash({ ...w, W: w.B }, "InvalidTokenAccountOwner");
  await workerSlash({ ...w, L: other.L }, "InvalidTokenLedger");
  const buyer = rent(w, w.creator);
  const worker = rent(w, w.workerAuthority);
  const custodyRent = rent(w, w.L) + rent(w, w.escrow) + rent(w, w.V);
  const claimRent = rent(w, w.claim);
  await workerSlash(w);
  assert.equal(rent(w, w.creator) - buyer, custodyRent);
  assert.equal(rent(w, w.workerAuthority) - worker, claimRent);
  assert.equal(bal(w, w.T), reward / 2n);
  assert.equal(bal(w, w.W), starting - deposit);
  assert.deepEqual(snapshot.map(key => w.svm.getAccount(key)), before);
  await workerSlash(w, "AccountNotInitialized");
  await close(w);
  await checkInitiator(w, false);
  warpSeconds(w.svm, 900000);
  await expire({ ...other, dispute: w.dispute, disputeBond: w.disputeBond }, "TaskNotFound");
  await expire({ ...other, disputeBond: w.disputeBond }, "ConstraintSeeds");
  await expire({ ...other, workerAuthority: w.creator }, "UnauthorizedAgent");
  await expire({ ...other, creator: w.crank.publicKey }, "InvalidCreator");
  await expire({ ...other, V: w.W }, "InvalidTokenEscrow");
  await expire({ ...other, B: w.T }, "InvalidTokenAccountOwner");
  await expire(other);
  assert.deepEqual(tokens(w), [reward * 2n - reward / 2n + 2n * bond, starting, reward / 2n, 0n]);
  await close(other);
  await checkInitiator(other, false);
});

test("X4 filings bind agent, claim, evidence and payer, and an ordinary worker filing needs no counter repair", async () => {
  const w = await world();
  await open(w, { workers: 2 });
  await claim(w);
  const peer = await addPeer(w);
  await claim(peer);
  const id = id32();
  const key = derive("dispute", id);
  const filing = (actor, accounts, expected, { evidence = arr(id32()), source = w.B, resolution = 2 } = {}) => {
    const byWorker = actor === w.provider;
    return tx(w, "initiate_dispute", makeProgram(actor).methods
      .initiateDispute(arr(id), arr(w.taskId), evidence, resolution, "local evidence")
      .accounts({ dispute: key, task: w.task, agent: byWorker ? w.providerAgent : w.buyerAgent,
        authorityRateLimit: derive("authority_rate_limit", actor.publicKey), protocolConfig: w.protocolPda,
        initiatorClaim: byWorker ? w.claim : null, workerAgent: byWorker ? null : w.providerAgent,
        workerClaim: byWorker ? null : w.claim, taskSubmission: null, authority: actor.publicKey,
        systemProgram, disputeBond: disputeBondPda(key), ...accounts }),
      actor, [...w.F, rw(source)], expected);
  };
  await filing(w.crank, {}, "UnauthorizedAgent");
  await filing(w.provider, {}, "TaskSubmissionRequired", { source: w.W });
  await filing(w.buyer, { workerAgent: w.buyerAgent }, "InvalidInput");
  await filing(w.buyer, { workerClaim: null }, "WorkerClaimRequired");
  await filing(w.buyer, { workerClaim: peer.claim }, "UnauthorizedAgent");
  await filing(w.buyer, {}, "InvalidEvidenceHash", { evidence: blank(32, 0) });
  await filing(w.buyer, {}, "InvalidInput", { resolution: 3 });
  await filing(w.buyer, {}, "InvalidTokenAccountOwner", { source: w.W });
  assert.ok(isClosed(w.svm, key) && isClosed(w.svm, disputeBondPda(key)));
  await submit(w);
  await submit(peer);
  await filing(w.provider, { taskSubmission: peer.submission }, "TaskSubmissionRequired", { source: w.W });
  await workerFiles(w, 2);
  assert.deepEqual(tokens(w), [0n, starting - bond, 0n, BigInt(units) + bond]);
  await rule(w, true);
  await settlePeer(w, peer);
  assert.equal(bal(w, peer.W), deposit);
  assert.deepEqual(tokens(w), [1_000_000n, starting + 1_000_000n, 0n, 0n]);
  const receipt = derive("dispute_counter_repair", w.dispute);
  await tx(w, "repair_dispute_initiator_counter", makeProgram(w.admin).methods
    .repairDisputeInitiatorCounter(blank(64, 1)).accounts({ protocolConfig: w.protocolPda, incidentDispute: w.dispute,
      pendingDispute: w.dispute, initiatorAgent: w.providerAgent, repairReceipt: receipt,
      authority: w.admin.publicKey, systemProgram }), w.testMultisig.approvers, [],
    "DisputeCounterNotDeficient", w.testMultisig.remainingAccounts);
  assert.ok(isClosed(w.svm, receipt));
  await initiatorSlash({ ...w, buyerAgent: w.providerAgent });
  assert.equal(dispute(w).initiator_slash_applied, true);
  await close(w);
});

for (const delivered of [true, false]) {
  test("X5 peer settlement needs the matching ledger, worker, wallet and submission, delivered=" + delivered, async () => {
    const w = await world();
    await open(w, { workers: 2 });
    const peer = await addPeer(w);
    await claim(w);
    await claim(peer);
    if (delivered) await submit(peer);
    await file(w, 2, delivered ? deposit : 2n * deposit);
    warpSeconds(w.svm, 900000);
    await expire(w);
    assert.equal(isClosed(w.svm, w.L), delivered);
    await settlePeer({ ...w, F: [rw(w.hireRecord), ...w.F.slice(1)] }, peer, "InvalidTokenLedger");
    await settlePeer(w, w, "DisputeDefendantNotPeer");
    await settlePeer(w, { ...peer, submission: w.submission }, "TaskSubmissionRequired");
    await settlePeer(w, { ...peer, claim: w.claim }, "InvalidAccountOwner");
    await settlePeer(w, { ...peer, claim: w.validation }, "InvalidInput");
    await settlePeer(w, { ...peer, workerAuthority: w.workerAuthority, W: w.W }, "UnauthorizedAgent");
    if (delivered) {
      await settlePeer({ ...w, validation: null }, peer, "TaskValidationConfigRequired");
    } else {
      await settlePeer(w, { ...peer, W: w.W }, "InvalidTokenAccountOwner");
    }
    const before = rent(w, peer.workerAuthority);
    const held = rent(w, peer.claim) + rent(w, peer.submission);
    const result = await settlePeer(w, peer);
    assert.equal(onlyEvent(result, "DisputePeerClaimSettled").peers_remaining, 0);
    assert.equal(findEvents(result, "ClaimDepositSettled").length, delivered ? 0 : 1);
    assert.equal(rent(w, peer.workerAuthority) - before, held);
    assert.equal(bal(w, peer.W), deposit);
    if (!delivered) await withdraw(w, w.creator);
    assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    await close(w);
    await initiatorSlash(w);
  });
}

test("X6 direct owners count once and exclude the creator on a general ruling", async () => {
  const w = await world({ enable: false });
  const { approvers } = await configureTestMultisig(w);
  await setMultisig(w.svm, [...approvers, w.buyer].map(k => k.publicKey), 2);
  await govern(w, w.mint);
  await create(w);
  await publish(w, w.task, w.jobHash);
  await claim(w);
  await file(w, 1);
  const directRule = (signers, voters, expected) => tx(w, "resolve_dispute", makeProgram(w.admin).methods
    .resolveDispute(true, arr(id32()), "agenc://ruling/1")
    .accounts({ ...disputeAccounts(w), authority: w.admin.publicKey, resolverAssignment: null,
      agentStats: agentStatsPda(w.providerAgent), treasuryTokenAccount: null, bondTreasury: w.admin.publicKey }),
    signers, [rw(w.L)], expected, voters.map(signerMeta));
  await directRule([w.admin], [w.admin, w.admin], "MultisigNotEnoughSigners");
  await directRule([w.admin, w.buyer], [w.admin, w.buyer], "MultisigNotEnoughSigners");
  await directRule(approvers, approvers);
  assert.deepEqual(tokens(w), [bond, starting + BigInt(units), 0n, 0n]);
  await close(w);
  await initiatorSlash(w);
});

test("X7 cancelling after a dispute refunds a late live deposit to its worker", async () => {
  const w = await direct();
  await file(w, 0);
  await cancelFiling(w);
  // Keep the claim open through cancellation. A prior filing protects the
  // deposit even after both the release grace and task deadline have passed.
  warpSeconds(w.svm, 604801);
  await cancel(w, [{ ...w, W: w.B }], "InvalidTokenAccountOwner");
  assert.deepEqual(tokens(w), [0n, starting - deposit + bond, 0n, reward + deposit]);
  const worker = rent(w, w.workerAuthority);
  const held = rent(w, w.claim);
  const event = onlyEvent(await cancel(w, [w]), "ClaimDepositSettled");
  assert.ok(!event.forfeited && event.recipient.equals(w.workerAuthority));
  assert.equal(asUnits(event.amount), deposit);
  assert.equal(rent(w, w.workerAuthority), worker + held);
  assert.deepEqual(tokens(w), [reward, starting + bond, 0n, 0n]);
  for (const key of [w.claim, w.V, w.L, w.escrow]) assert.ok(isClosed(w.svm, key));
  await close(w);
  await checkInitiator(w, true);
});

for (const late of [false, true]) {
  test("T4 terminal deposit and growth rent after mint disablement, late=" + late, async () => {
    const w = await world();
    await open(w, { workers: 2 });
    const peer = await addPeer(w);
    const last = await addPeer(w);
    const baseRent = rent(w, w.L) + rent(w, w.V);
    await claim(w);
    freeze(w, w.mint, w.W);
    await release(w, "release_before_disable");
    await govern(w, w.mint, { enabled: false });

    // Reserve one paid slot. Settle the older credit before filling the other slots.
    const before = rent(w, w.L);
    await claim(peer);
    const growth = rent(w, w.L) - before;
    assert.ok(growth > 0n);
    assert.equal(w.svm.getAccount(w.L).data.length, 909);
    freeze(w, w.mint, w.W, false);
    await withdraw(w, w.workerAuthority);
    await claim(w);
    await submit(w);
    await accept(w);
    await claim(last);
    await submit(last);
    await accept(last);
    assert.equal(bal(w, w.V), deposit);
    assert.equal(bal(w, w.T), 20_000n);

    const expires = asUnits(decode(w.svm, "TaskClaim", peer.claim).expires_at);
    warpSeconds(w.svm, expires - w.svm.getClock().unixTimestamp + BigInt(late));
    const [recipient, destination] = late ? [w.creator, w.B] : [peer.workerAuthority, peer.W];
    freeze(w, w.mint, destination);
    const worker = rent(w, peer.workerAuthority);
    const held = rent(w, peer.claim);
    const payment = onlyEvent(await reclaim(peer), "ClaimDepositSettled");
    assert.ok(payment.recipient.equals(recipient));
    assert.equal(asUnits(payment.amount), deposit);
    assert.equal(payment.forfeited, late);
    assert.equal(rent(w, peer.workerAuthority) - worker, held + (late ? growth : 0n));
    await close(w);
    const marker = w.svm.getAccount(w.task);
    const book = decode(w.svm, "TokenLedger", w.L);
    assert.ok(book.sealed);
    assert.equal(book.credits.length, 1);
    assert.ok(book.credits[0].wallet.equals(recipient));
    assert.equal(asUnits(book.credits[0].rent_lamports), late ? 0n : growth);
    await withdraw(w, recipient, "TokenCreditUnavailable");
    freeze(w, w.mint, destination, false);
    const buyer = rent(w, w.creator);
    await withdraw(w, recipient);
    assert.equal(rent(w, w.creator) - buyer, baseRent);
    assert.equal(rent(w, peer.workerAuthority) - worker, held + growth);
    assert.deepEqual([bal(w, w.B), bal(w, peer.W)], late ? [deposit, 0n] : [0n, deposit]);
    for (const address of [w.L, w.V, w.escrow, peer.claim]) {
      const account = w.svm.getAccount(address);
      assert.equal(account?.lamports ?? 0, 0);
      assert.equal(account?.data.length ?? 0, 0);
    }
    await withdraw(w, recipient, "AccountNotInitialized");
    assert.deepEqual(w.svm.getAccount(w.task), marker);
  });
}
