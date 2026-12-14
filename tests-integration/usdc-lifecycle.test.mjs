// Reviewed tasks. Pair each time or state guard with the permitted transition.
import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import {
  arr, id32, agentStatsPda, creatorStatsPda, makeProgram, disputeBondPda, decode, isClosed,
  findEvents, warpSeconds, send, expectOk, createMintToInstruction,
} from "./harness.mjs";
import { rw, publish, freeze } from "./token-task-fixture.mjs";
import {
  tx, world, create, open, claim, addPeer, release, submit, review, complete, accept, cancel, close,
  reject, challenge, adjudicate, withdraw, onlyEvent, bal, rent, rentFloor, asUnits,
  units, starting, bond, deposit, systemProgram,
} from "./usdc-fixture.mjs";

const reward = BigInt(units);
const fee = reward / 100n;
const day = 86400;
const tokens = w => [w.B, w.W, w.T, w.V].map(key => bal(w, key));
const ledger = w => decode(w.svm, "TokenLedger", w.L);
const workerRent = w => rent(w, w.claim) + rent(w, w.submission);
const custodyRent = w => rent(w, w.escrow) + rent(w, w.L) + rent(w, w.V);

function expire(w, expected, payer = w.crank) {
  return tx(w, "expire_claim", makeProgram(payer).methods.expireClaim().accounts({
    ...review(w), worker: w.providerAgent, systemProgram, workerCompletionBond: w.workerBond,
    authority: payer.publicKey, escrow: w.escrow, rentRecipient: w.workerAuthority,
    bondCreator: w.creator, agentStats: agentStatsPda(w.providerAgent), treasury: w.admin.publicKey,
    creatorStats: null,
  }), payer, [...w.F, rw(w.B), rw(w.W)], expected);
}

function changes(w, expected) {
  return tx(w, "request_changes", w.buyerProg.methods.requestChanges(arr(id32()))
    .accounts({ ...review(w), creator: w.creator }), w.buyer, [], expected);
}

function plainReject(w, expected) {
  return tx(w, "reject_task_result", w.buyerProg.methods.rejectTaskResult(arr(id32())).accounts({
    ...review(w), worker: w.providerAgent, creator: w.creator, workerAuthority: w.workerAuthority,
    agentStats: agentStatsPda(w.providerAgent), systemProgram, workerCompletionBond: w.workerBond,
    creatorStats: creatorStatsPda(w.creator),
  }), w.buyer, [], expected);
}

function reclaimValidation(w, expected) {
  return tx(w, "reclaim_orphan_task_child", makeProgram(w.crank).methods.reclaimOrphanTaskChild()
    .accounts({ child: w.validation, parentTask: w.task, workerAgent: w.providerAgent,
      rentRecipient: w.creator, authority: w.crank.publicKey }), w.crank, [], expected);
}

test("C1 four active slots reject a fifth worker and reuse a released slot", async () => {
  const w = await world();
  await create(w, { workers: 5, expected: "InvalidMaxWorkers" });
  await open(w, { workers: 4 });
  const workers = [w];
  for (let i = 0; i < 4; i++) workers.push(await addPeer(w, starting));
  for (const p of workers.slice(0, 4)) await claim(p);
  assert.deepEqual(ledger(w).deposits, workers.slice(0, 4).map(p => p.providerAgent));
  await claim(w, { expected: "AlreadyClaimed" });
  await claim(workers[4], { expected: "TaskFullyClaimed" });
  assert.equal(bal(w, w.V), reward + 4n * deposit);
  warpSeconds(w.svm, 3_600);
  await release(workers[1], "release_claim");
  assert.ok(ledger(w).deposits[1].equals(PublicKey.default));
  assert.equal(bal(w, workers[1].W), starting);
  await claim(workers[4]);
  const live = [w, workers[4], workers[2], workers[3]];
  assert.deepEqual(ledger(w).deposits, live.map(p => p.providerAgent));
  assert.equal(bal(w, w.V), reward + 4n * deposit);
  for (const p of live) await release(p, "release_claim");
  for (const p of workers) assert.equal(bal(w, p.W), starting);
  assert.equal(bal(w, w.V), reward);
  await cancel(w);
  assert.equal(bal(w, w.B), reward);
  await close(w);
});

test("C2 a crank waits out the expiry grace and gets no token or SOL incentive", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  await close(w, { expected: "TaskNotClosable" });
  const end = asUnits(decode(w.svm, "TaskClaim", w.claim).expires_at);
  const deadline = asUnits(decode(w.svm, "Task", w.task).deadline);
  assert.equal(end, deadline + 3600n);
  warpSeconds(w.svm, deadline - w.svm.getClock().unixTimestamp);
  await cancel(w, [w], "TaskCannotBeCancelled");
  warpSeconds(w.svm, end - deadline);
  await expire(w, "ClaimNotExpired");
  warpSeconds(w.svm, 1);
  await submit(w, "DeadlinePassed");
  await release(w, "release_claim", "ClaimNotReleasable");
  warpSeconds(w.svm, 59);
  await expire(w, "GracePeriodNotPassed");
  warpSeconds(w.svm, 1);
  const held = rent(w, w.claim);
  const worker = rent(w, w.workerAuthority);
  const caller = rent(w, w.crank.publicKey);
  const escrow = rent(w, w.escrow);
  const event = onlyEvent(await expire(w), "ClaimDepositSettled");
  assert.ok(event.forfeited && event.recipient.equals(w.creator));
  assert.equal(asUnits(event.amount), deposit);
  assert.deepEqual(tokens(w), [deposit, starting - deposit, 0n, reward]);
  assert.equal(rent(w, w.workerAuthority) - worker, held);
  assert.equal(rent(w, w.escrow), escrow);
  assert.equal(caller - rent(w, w.crank.publicKey), 5_000n);
  await cancel(w);
  assert.deepEqual(tokens(w), [reward + deposit, starting - deposit, 0n, 0n]);
  await close(w);
});

for (const seconds of [3600, 3601]) {
  test("C3 cancel drains a live claim aged " + seconds + " seconds", async () => {
    const w = await world();
    await open(w);
    warpSeconds(w.svm, 604801 - seconds);
    await claim(w);
    await cancel(w, [w], "TaskCannotBeCancelled");
    warpSeconds(w.svm, seconds);
    const worker = rent(w, w.workerAuthority);
    const held = rent(w, w.claim);
    const settled = onlyEvent(await cancel(w, [w]), "ClaimDepositSettled");
    const loss = seconds === 3600 ? 0n : deposit;
    assert.equal(settled.forfeited, loss !== 0n);
    assert.ok(settled.recipient.equals(loss ? w.creator : w.workerAuthority));
    assert.deepEqual(tokens(w), [reward + loss, starting - loss, 0n, 0n]);
    assert.equal(rent(w, w.workerAuthority) - worker, held);
    assert.ok(isClosed(w.svm, w.claim) && isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    await close(w);
  });
}

test("C4 direct completion refunds the deposit and charges exactly one percent", async () => {
  const w = await world();
  await create(w);
  await claim(w, { expected: "AccountNotInitialized" });
  await publish(w, w.task, w.jobHash);
  await claim(w);
  const rents = custodyRent(w);
  const held = rent(w, w.claim);
  const worker = rent(w, w.workerAuthority);
  const creator = rent(w, w.creator);
  const event = onlyEvent(await complete(w), "ClaimDepositSettled");
  assert.equal(asUnits(event.amount), deposit);
  assert.ok(event.recipient.equals(w.workerAuthority));
  assert.deepEqual(tokens(w), [0n, starting + reward - fee, fee, 0n]);
  assert.equal(rent(w, w.workerAuthority) - worker, held - 5_000n);
  assert.equal(rent(w, w.creator) - creator, rents);
  await close(w);
});

for (const auto of [false, true]) {
  test("R1 first submission returns the deposit once through " + (auto ? "auto-accept" : "accept"), async () => {
    const w = await world();
    await open(w);
    await claim(w);
    await complete(w, "ManualValidationRequiresReviewFlow");
    const issued = onlyEvent(await submit(w), "ClaimDepositSettled");
    assert.equal(asUnits(issued.amount), deposit);
    assert.ok(issued.recipient.equals(w.workerAuthority));
    assert.deepEqual(tokens(w), [0n, starting, 0n, reward]);
    await submit(w, "SubmissionAlreadyPending");
    await release(w, "release_claim", "ClaimNotReleasable");
    await changes(w);
    await changes(w, "TaskNotPendingValidation");
    await accept(w, { expected: "TaskNotPendingValidation" });
    assert.equal(findEvents(await submit(w), "ClaimDepositSettled").length, 0);
    assert.deepEqual(tokens(w), [0n, starting, 0n, reward]);
    if (auto) {
      warpSeconds(w.svm, 3599);
      await accept(w, { auto, expected: "ReviewWindowNotElapsed" });
      warpSeconds(w.svm, 1);
    }
    const worker = rent(w, w.workerAuthority);
    const creator = rent(w, w.creator);
    const caller = rent(w, w.crank.publicKey);
    const returned = custodyRent(w);
    const claims = workerRent(w);
    const event = onlyEvent(await accept(w, { auto }), "RewardDistributed");
    assert.equal(asUnits(event.amount), reward - fee);
    assert.equal(asUnits(event.protocol_fee), fee);
    assert.deepEqual(tokens(w), [0n, starting + reward - fee, fee, 0n]);
    assert.equal(rent(w, w.workerAuthority) - worker, claims);
    assert.equal(rent(w, w.creator) - creator, returned - (auto ? 0n : 5_000n));
    assert.equal(caller - rent(w, w.crank.publicKey), auto ? 5_000n : 0n);
    await close(w);
  });
}

test("R2 change request extends delivery and release returns both rents without a second deposit", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  warpSeconds(w.svm, 604799);
  await submit(w);
  await changes(w);
  const now = w.svm.getClock().unixTimestamp;
  assert.equal(asUnits(decode(w.svm, "Task", w.task).deadline), now + BigInt(day));
  assert.equal(asUnits(decode(w.svm, "TaskClaim", w.claim).expires_at), now + BigInt(day));
  const worker = rent(w, w.workerAuthority);
  const held = workerRent(w);
  assert.equal(findEvents(await release(w, "release_claim"), "ClaimDepositSettled").length, 0);
  assert.equal(rent(w, w.workerAuthority) - worker, held - 5_000n);
  assert.deepEqual(tokens(w), [0n, starting, 0n, reward]);
  await cancel(w);
  assert.equal(bal(w, w.B), reward);
  await close(w);
});

test("R3 collaborative rejection closes the worker records without freezing the task", async () => {
  const w = await world();
  await open(w, { workers: 2 });
  await claim(w);
  await submit(w);
  await reject(w, "RejectFrozenSingleWorkerOnly");
  const worker = rent(w, w.workerAuthority);
  const held = workerRent(w);
  await plainReject(w);
  assert.equal(rent(w, w.workerAuthority) - worker, held);
  assert.deepEqual(tokens(w), [0n, starting, 0n, reward]);
  assert.ok(isClosed(w.svm, w.claim) && isClosed(w.svm, w.submission));
  await cancel(w);
  assert.equal(bal(w, w.B), reward);
  await close(w);
});

test("R4 compaction and orphan recovery return only their own rent to the buyer", async () => {
  const w = await world();
  await open(w);
  await reclaimValidation(w, "OrphanTaskParentStillLive");
  await cancel(w);
  await close(w, { escrow: null, expected: "TaskNotCompactable" });
  const before = rent(w, w.creator);
  const old = rent(w, w.task) + rent(w, w.taskJobSpec);
  await close(w);
  assert.equal(rent(w, w.task), rentFloor(w, w.task));
  assert.equal(rent(w, w.creator) - before, old - rent(w, w.task) - 5_000n);
  const validation = rent(w, w.validation);
  const compacted = rent(w, w.creator);
  assert.ok(validation > 0n);
  await reclaimValidation(w);
  assert.equal(rent(w, w.creator) - compacted, validation);
  assert.ok(isClosed(w.svm, w.validation));
});

test("C5 worker may expire a no-show in the first second of the grace period", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  const end = asUnits(decode(w.svm, "TaskClaim", w.claim).expires_at);
  warpSeconds(w.svm, end + 1n - w.svm.getClock().unixTimestamp);
  await expire(w, "GracePeriodNotPassed");
  const worker = rent(w, w.workerAuthority);
  const held = rent(w, w.claim);
  await expire(w, null, w.provider);
  assert.equal(rent(w, w.workerAuthority) - worker, held - 5_000n);
  assert.deepEqual(tokens(w), [deposit, starting - deposit, 0n, reward]);
  await cancel(w);
  await close(w);
});

for (const outcome of ["unfiled", "unruled", "worker", "buyer"]) {
  test("F1 frozen review at both three-day boundaries, " + outcome, async () => {
    const w = await world();
    await open(w);
    await claim(w);
    await submit(w);
    await plainReject(w, "SingleWorkerRejectMustFreeze");
    const result = onlyEvent(await reject(w), "TaskRejectFrozen");
    assert.equal(asUnits(result.review_deadline_at), w.svm.getClock().unixTimestamp + BigInt(3 * day));
    assert.deepEqual(tokens(w), [0n, starting, 0n, reward]);
    await cancel(w, [w], "TaskCannotBeCancelled");
    await adjudicate(w, true, false, { expected: "RejectionDisputeRequired" });
    warpSeconds(w.svm, 3 * day);
    await adjudicate(w, null, false, { advance: false, expected: "RejectionWindowStillOpen" });
    const filed = outcome !== "unfiled";
    const key = disputeBondPda(w.task);
    if (filed) {
      await challenge(w);
      const data = decode(w.svm, "DisputeBond", key);
      assert.ok(data.filer.equals(w.workerAuthority) && data.respondent.equals(w.creator));
      assert.ok(data.subject.equals(w.task) && data.task.equals(w.task));
      assert.equal(asUnits(data.amount), bond);
      assert.equal(asUnits(data.ruling_deadline), w.svm.getClock().unixTimestamp + BigInt(3 * day));
      assert.deepEqual(tokens(w), [0n, starting - bond, 0n, reward + bond]);
      warpSeconds(w.svm, 3 * day);
      await adjudicate(w, true, true, { votes: 1, expected: "MultisigNotEnoughSigners" });
      await adjudicate(w, null, true, { advance: false, expected: "RejectionWindowStillOpen" });
    }
    const ruled = outcome === "worker" || outcome === "buyer";
    if (!ruled) {
      warpSeconds(w.svm, 1);
      if (filed) await adjudicate(w, true, true, { expected: "RulingWindowClosed" });
      else await challenge(w, { expected: "RejectionDisputeWindowClosed" });
    }
    const worker = rent(w, w.workerAuthority);
    const creator = rent(w, w.creator);
    const workerDue = workerRent(w) + rent(w, key);
    const creatorDue = custodyRent(w);
    const meta = await adjudicate(w, ruled ? outcome === "worker" : null, filed, { advance: false });
    if (filed) {
      const paid = onlyEvent(meta, "DisputeBondSettled");
      assert.ok(paid.recipient.equals(outcome === "buyer" ? w.creator : w.workerAuthority));
      assert.equal(asUnits(paid.amount), bond);
    } else assert.equal(findEvents(meta, "DisputeBondSettled").length, 0);
    const forfeited = outcome === "buyer" ? bond : 0n;
    assert.deepEqual(tokens(w), outcome === "worker"
      ? [0n, starting + reward - fee, fee, 0n]
      : [reward + forfeited, starting - forfeited, 0n, 0n]);
    assert.equal(rent(w, w.workerAuthority) - worker, workerDue);
    assert.equal(rent(w, w.creator) - creator, creatorDue);
    for (const address of [w.V, w.L, w.escrow, key, w.claim, w.submission]) assert.ok(isClosed(w.svm, address));
    await close(w);
  });
}

test("L1 an open ledger pays a released deposit once and refuses premature cleanup", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  freeze(w, w.mint, w.W);
  await release(w, "release_claim");
  assert.deepEqual(tokens(w), [0n, starting - deposit, 0n, reward + deposit]);
  assert.equal(ledger(w).sealed, false);
  await withdraw(w, w.creator, "TokenCreditUnavailable");
  await withdraw(w, w.workerAuthority, "TokenCreditUnavailable");
  freeze(w, w.mint, w.W, false);
  const caller = rent(w, w.crank.publicKey);
  const paid = onlyEvent(await withdraw(w, w.workerAuthority), "TokenCreditWithdrawn");
  assert.ok(paid.wallet.equals(w.workerAuthority) && paid.task.equals(w.task) && paid.mint.equals(w.mint));
  assert.equal(asUnits(paid.amount), deposit);
  assert.equal(caller - rent(w, w.crank.publicKey), 5_000n);
  assert.deepEqual(tokens(w), [0n, starting, 0n, reward]);
  assert.deepEqual(ledger(w).credits, []);
  await withdraw(w, w.workerAuthority, "TokenCreditUnavailable");
  await withdraw(w, w.creator, "TokenCreditUnavailable");
  await cancel(w);
  assert.deepEqual(tokens(w), [reward, starting, 0n, 0n]);
  await close(w);
});

test("L2 a sealed ledger refuses a second withdrawal while the other fee is owed", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  freeze(w, w.mint, w.W);
  freeze(w, w.mint, w.T);
  await submit(w);
  await accept(w);
  await close(w);
  const due = deposit + reward - fee;
  const state = ledger(w);
  assert.equal(state.sealed, true);
  assert.deepEqual(state.credits.map(c => [c.wallet, asUnits(c.amount)]),
    [[w.workerAuthority, due], [w.admin.publicKey, fee]]);
  assert.equal(bal(w, w.V), due + fee);
  const creator = rent(w, w.creator);
  const retained = rent(w, w.L) + rent(w, w.V);
  freeze(w, w.mint, w.W, false);
  await withdraw(w, w.workerAuthority);
  assert.deepEqual(tokens(w), [0n, starting + reward - fee, 0n, fee]);
  await withdraw(w, w.workerAuthority, "TokenCreditUnavailable");
  await withdraw(w, w.creator, "TokenCreditUnavailable");
  assert.equal(rent(w, w.creator), creator);
  freeze(w, w.mint, w.T, false);
  await withdraw(w, w.admin.publicKey);
  assert.deepEqual(tokens(w), [0n, starting + reward - fee, fee, 0n]);
  assert.equal(rent(w, w.creator) - creator, retained);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

for (const delivered of [true, false]) {
  test("L3 surplus tokens leave reward and deposit terms unchanged, delivered=" + delivered, async () => {
    const w = await world();
    await open(w);
    const surplus = 133n;
    expectOk(send(w.svm, createMintToInstruction(w.mint, w.V, w.admin.publicKey, surplus),
      [w.admin]), "extra vault tokens");
    const posted = onlyEvent(await claim(w), "ClaimDepositPosted");
    assert.equal(asUnits(posted.amount), deposit);
    assert.equal(asUnits(decode(w.svm, "TaskEscrow", w.escrow).amount), reward);
    assert.equal(bal(w, w.V), reward + deposit + surplus);
    if (delivered) {
      await submit(w);
      const event = onlyEvent(await accept(w), "RewardDistributed");
      assert.equal(asUnits(event.amount), reward - fee);
      assert.equal(asUnits(event.protocol_fee), fee);
      assert.deepEqual(tokens(w), [0n, starting + reward - fee, fee + surplus, 0n]);
    } else {
      await release(w, "release_claim");
      assert.equal(bal(w, w.V), reward + surplus);
      await cancel(w);
      assert.deepEqual(tokens(w), [reward + surplus, starting, 0n, 0n]);
    }
    assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    await close(w);
  });
}

test("E1 expiry binds both escrow positions, forfeiture payee and rent recipient", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  const end = asUnits(decode(w.svm, "TaskClaim", w.claim).expires_at);
  warpSeconds(w.svm, end + 61n - w.svm.getClock().unixTimestamp);
  await expire({ ...w, workerAuthority: w.crank.publicKey }, "InvalidRentRecipient");
  await expire({ ...w, F: w.F.with(1, rw(w.task)) }, "InvalidTokenLedger");
  await expire({ ...w, B: w.T }, "InvalidTokenAccountOwner");
  const due = rent(w, w.claim);
  const worker = rent(w, w.workerAuthority);
  await expire(w);
  assert.equal(rent(w, w.workerAuthority), worker + due);
  assert.deepEqual(tokens(w), [deposit, starting - deposit, 0n, reward]);
  await cancel(w);
  await close(w);
});

test("E2 automatic completion requires the registered worker, creator and treasury ATA", async () => {
  const w = await world();
  await create(w);
  await publish(w, w.task, w.jobHash);
  await claim(w);
  await complete({ ...w, provider: w.crank, workerAuthority: w.crank.publicKey }, "UnauthorizedAgent");
  await complete({ ...w, creator: w.crank.publicKey }, "InvalidCreator");
  await complete({ ...w, T: w.B }, "InvalidTokenAccountOwner");
  await complete(w);
  assert.deepEqual(tokens(w), [0n, starting + reward - fee, fee, 0n]);
  await close(w);
});

test("E3 cancellation matches each live bundle, worker rent and mixed grace payee", async () => {
  const w = await world();
  await open(w, { workers: 2 });
  const peer = await addPeer(w);
  await claim(w);
  warpSeconds(w.svm, 604799);
  await claim(peer);
  warpSeconds(w.svm, 2);
  await cancel(w, [w, { ...peer, providerAgent: w.providerAgent }], "InvalidInput");
  await cancel(w, [w, { ...peer, workerAuthority: w.workerAuthority }], "InvalidRentRecipient");
  await cancel(w, [w, { ...peer, W: w.W }], "InvalidTokenAccountOwner");
  const workers = [w, peer];
  const finalRent = workers.map(p => rent(p, p.workerAuthority) + rent(p, p.claim));
  const settled = findEvents(await cancel(w, workers), "ClaimDepositSettled");
  assert.deepEqual(settled.map(e => [e.recipient, e.forfeited, asUnits(e.amount)]),
    [[w.creator, true, deposit], [peer.workerAuthority, false, deposit]]);
  assert.deepEqual(workers.map(p => rent(p, p.workerAuthority)), finalRent);
  assert.deepEqual(tokens(w), [reward + deposit, starting - deposit, 0n, 0n]);
  assert.equal(bal(w, peer.W), deposit);
  for (const key of [w.claim, peer.claim, w.V, w.L, w.escrow]) assert.ok(isClosed(w.svm, key));
  await close(w);
});

test("E4 expired rejection returns the filed bond, reward and rents to different wallets", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  await submit(w);
  await reject(w);
  await challenge(w);
  warpSeconds(w.svm, 3 * day + 1);
  for (const [fields, expected] of [
    [{ workerAuthority: w.crank.publicKey }, "UnauthorizedAgent"],
    [{ creator: w.crank.publicKey }, "InvalidCreator"],
    [{ W: w.B }, "InvalidTokenAccountOwner"],
    [{ B: w.W }, "InvalidTokenAccountOwner"],
  ]) {
    await adjudicate({ ...w, ...fields }, null, true, { advance: false, expected });
  }
  const worker = rent(w, w.workerAuthority) + workerRent(w) + rent(w, disputeBondPda(w.task));
  const creator = rent(w, w.creator) + custodyRent(w);
  await adjudicate(w, null, true, { advance: false });
  assert.equal(rent(w, w.workerAuthority), worker);
  assert.equal(rent(w, w.creator), creator);
  assert.deepEqual(tokens(w), [reward, starting, 0n, 0n]);
  await close(w);
});
