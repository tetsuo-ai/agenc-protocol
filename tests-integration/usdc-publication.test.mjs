// The task rail uses revision 9 moderation, specification and review approvals.
import assert from "node:assert/strict";
import test from "node:test";
import {
  arr, id32, makeProgram, isClosed, decode, taskModV2Pda, listingModV2Pda, moderationBlockPda,
  warpSeconds, agentStatsPda, creatorStatsPda,
} from "./harness.mjs";
import { derive, amount } from "./token-task-fixture.mjs";
import {
  tx, world, nextTask, create, listing, hire, claim, submit, accept, close, cancel, reject, review, onlyEvent,
  rent, bal, asUnits, units, starting, systemProgram, paid,
} from "./usdc-fixture.mjs";
import { singleSignerFee } from "./token-packets.mjs";

function moderator(w, signer) {
  return tx(w, "configure_task_moderation", makeProgram(w.admin).methods
    .configureTaskModeration(signer.publicKey, true)
    .accounts({ protocolConfig: w.protocolPda, moderationConfig: w.modCfg, authority: w.admin.publicKey, systemProgram }),
    w.testMultisig.approvers, [], null, w.testMultisig.remainingAccounts);
}

function block(w, hash, enabled) {
  const methods = makeProgram(w.admin).methods;
  const builder = enabled ? methods.setModerationBlock(arr(hash), arr(id32()), "agenc://ruling/1")
    : methods.clearModerationBlock();
  return tx(w, enabled ? "set_moderation_block" : "clear_moderation_block", builder.accounts({
    protocolConfig: w.protocolPda, moderationBlock: moderationBlockPda(hash)[0], authority: w.admin.publicKey,
    systemProgram,
  }), w.testMultisig.approvers, [], null, w.testMultisig.remainingAccounts);
}

function taskRecord(w, hash = w.jobHash, signer = w.modAuth) {
  return taskModV2Pda(w.task, hash, signer.publicKey)[0];
}

function moderate(w, { signer = w.modAuth, payer = signer, status = 0, hash = w.jobHash,
  expiry = 0, risk = 0, expected } = {}) {
  const signers = payer === signer ? [signer] : [signer, payer];
  return tx(w, "record_task_moderation", makeProgram(signer).methods
    .recordTaskModeration(arr(hash), status, risk, amount(0), arr(id32()), arr(id32()), amount(expiry))
    .accounts({ moderationConfig: w.modCfg, task: w.task, taskModeration: taskRecord(w, hash, signer),
      moderator: signer.publicKey, rentPayer: payer.publicKey, moderationAttestor: null, systemProgram }),
    signers, [], expected);
}

function publishSpec(w, { hash = w.jobHash, signer = w.buyer, record = taskRecord(w, hash),
  uri = "agenc://job-spec/sha256/review", expected } = {}) {
  return tx(w, "set_task_job_spec", makeProgram(signer).methods
    .setTaskJobSpec(arr(hash), uri, w.modAuth.publicKey)
    .accounts({ task: w.task, moderationConfig: w.modCfg, taskModeration: record, moderationAttestor: null,
      protocolConfig: w.protocolPda, moderationBlock: moderationBlockPda(hash)[0], taskJobSpec: w.taskJobSpec,
      creator: signer.publicKey, hireRecord: w.hireRecord, systemProgram }), signer, [], expected);
}

function configure(w, signer, expected) {
  return tx(w, "configure_task_validation", makeProgram(signer).methods.configureTaskValidation(1, amount(3600), 0, null)
    .accounts({ task: w.task, taskValidationConfig: w.validation, taskAttestorConfig: derive("task_attestor", w.task),
      protocolConfig: w.protocolPda, hireRecord: w.hireRecord, creator: signer.publicKey, systemProgram }),
    signer, [], expected);
}

function recover(w, child, rentRecipient, expected) {
  return tx(w, "reclaim_orphan_task_child", makeProgram(w.crank).methods.reclaimOrphanTaskChild()
    .accounts({ child, parentTask: w.task, workerAgent: w.providerAgent, rentRecipient, authority: w.crank.publicKey }),
    w.crank, [], expected);
}

test("P1 task publication checks attestation, content, creator and stored child rent payer", async () => {
  const w = await world();
  await create(w);
  await configure(w, w.crank, "UnauthorizedTaskAction");
  await configure(w, w.buyer);
  await moderate(w, { signer: w.crank, expected: "UnauthorizedModerationAttestor" });
  await moderator(w, w.buyer);
  await moderate(w, { signer: w.buyer, expected: "ModeratorIsTaskCreator" });
  await moderator(w, w.modAuth);
  await moderate(w, { payer: w.provider, expected: "InvalidModerationRentPayer" });
  await moderate(w, { risk: 101, expected: "InvalidTaskModerationRiskScore" });
  await moderate(w, { status: 6, expected: "InvalidTaskModerationStatus" });
  await moderate(w, { expiry: w.svm.getClock().unixTimestamp, expected: "TaskModerationExpired" });
  await publishSpec(w, { expected: "InvalidModerationRecord" });
  const creator = rent(w, w.creator);
  const mod = rent(w, w.modAuth.publicKey);
  await moderate(w, { payer: w.buyer, status: 2 });
  assert.equal(creator - rent(w, w.creator), rent(w, taskRecord(w)));
  assert.equal(mod - rent(w, w.modAuth.publicKey), 2n * singleSignerFee);
  await publishSpec(w, { expected: "TaskModerationRejected" });
  const old = id32();
  await moderate(w, { hash: old, expiry: w.svm.getClock().unixTimestamp + 1n });
  warpSeconds(w.svm, 2);
  await publishSpec(w, { hash: old, expected: "TaskModerationExpired" });
  await publishSpec(w, { record: taskRecord(w, old), expected: "InvalidModerationRecord" });
  await moderate(w, { status: 4 });
  await publishSpec(w, { signer: w.crank, expected: "UnauthorizedTaskAction" });
  await publishSpec(w, { uri: "", expected: "InvalidTaskJobSpecUri" });
  await block(w, w.jobHash, true);
  await publishSpec(w, { expected: "ContentBlocked" });
  assert.ok(isClosed(w.svm, w.taskJobSpec));
  await block(w, w.jobHash, false);
  await publishSpec(w);
  assert.deepEqual(decode(w.svm, "TaskJobSpec", w.taskJobSpec).job_spec_hash, arr(w.jobHash));
  await block(w, w.jobHash, true);
  await claim(w, { expected: "ContentBlocked" });
  await block(w, w.jobHash, false);
  await claim(w);
  await publishSpec(w, { expected: "TaskValidationImmutableAfterClaim" });
  await submit(w);
  await accept(w);
  paid(w);
  await close(w);
  for (const [child, wallet] of [[taskRecord(w), w.creator], [taskRecord(w, old), w.modAuth.publicKey],
    [w.validation, w.creator], [derive("task_attestor", w.task), w.creator]]) {
    await recover(w, child, w.crank.publicKey, "TaskChildRentRecipientRequired");
    const before = rent(w, wallet);
    const held = rent(w, child);
    const event = onlyEvent(await recover(w, child, wallet), "OrphanTaskChildReclaimed");
    assert.ok(event.recipient.equals(wallet) && event.child.equals(child));
    assert.equal(asUnits(event.reclaimed_lamports), held);
    assert.equal(rent(w, wallet) - before, held);
    assert.ok(held > 0n && isClosed(w.svm, child));
  }
});

function listingDecision(w, { signer = w.modAuth, status = 0, expiry = 0, expected } = {}) {
  const listingModeration = listingModV2Pda(w.listing, w.specHash, signer.publicKey)[0];
  return tx(w, "record_listing_moderation", makeProgram(signer).methods
    .recordListingModeration(arr(w.specHash), status, 0, amount(0), arr(id32()), arr(id32()), amount(expiry))
    .accounts({ moderationConfig: w.modCfg, listing: w.listing, listingModeration,
      moderator: signer.publicKey, moderationAttestor: null, systemProgram }), signer, [], expected);
}

for (const bare of [false, true]) {
  test("P2 " + (bare ? "wallet" : "agent") + " hire enforces listing moderation, pinned spec and fee identities", async () => {
    const w = await world({ listed: true, bare });
    const outsider = { ...w, provider: w.crank, workerAuthority: w.crank.publicKey };
    await listing(outsider, { expected: "UnauthorizedAgent" });
    await listing({ ...w, W: w.B }, { expected: "InvalidTokenEscrow" });
    await listing(w);
    const self = nextTask({ ...w, buyer: w.provider, creator: w.workerAuthority, buyerAgent: w.providerAgent,
      buyerProg: w.providerProg, B: w.W, rateLimit: derive("authority_rate_limit", w.workerAuthority) });
    await hire(self, "SelfTaskNotAllowed");
    if (!bare) await hire({ ...w, buyerAgent: w.providerAgent }, "UnauthorizedAgent");
    await hire({ ...w, listingMod: null }, "TaskModerationRequired");
    const differentHash = id32();
    await listingDecision({ ...w, specHash: differentHash });
    const anotherRecord = listingModV2Pda(w.listing, differentHash, w.modAuth.publicKey)[0];
    await hire({ ...w, listingMod: anotherRecord }, "InvalidModerationRecord");
    await listingDecision(w, { signer: w.crank, expected: "UnauthorizedModerationAttestor" });
    await moderator(w, w.provider);
    await listingDecision(w, { signer: w.provider, expected: "ModeratorIsListingProvider" });
    await moderator(w, w.modAuth);
    await listingDecision(w, { status: 2 });
    await hire(w, "TaskModerationRejected");
    await listingDecision(w, { expiry: w.svm.getClock().unixTimestamp + 1n });
    warpSeconds(w.svm, 2);
    await hire(w, "TaskModerationExpired");
    await listingDecision(w, { status: 4 });
    await block(w, w.specHash, true);
    await hire(w, "ContentBlocked");
    await block(w, w.specHash, false);
    await hire({ ...w, B: w.W }, "InvalidTokenEscrow");
    await hire({ ...w, L: self.L }, "InvalidTokenLedger");
    assert.equal(decode(w.svm, "ServiceListing", w.listing).open_jobs, 0);
    assert.equal(bal(w, w.B), BigInt(units));
    await hire(w);
    const different = id32();
    await moderate(w, { hash: different });
    await publishSpec(w, { hash: different, expected: "HiredTaskJobSpecMismatch" });
    await claim(w, { expected: "AccountNotInitialized" });
    await moderate(w);
    await publishSpec(w);
    await claim(w);
    await submit(w);
    await accept({ ...w, operator: w.referrer }, { expected: "InvalidOperatorAccount" });
    await accept({ ...w, referrer: w.operator }, { expected: "InvalidReferrerAccount" });
    await accept(w, { fees: [w.fees[0], w.fees[0]], expected: "InvalidTokenAccountOwner" });
    await accept(w, { fees: [w.fees[0]], expected: "MissingTokenAccounts" });
    await accept(w);
    paid(w, 30_000n);
    assert.deepEqual(w.fees.map(meta => bal(w, meta.pubkey)), [20_000n, 10_000n]);
    await close(w);
    assert.equal(decode(w.svm, "ServiceListing", w.listing).open_jobs, 0);
  });
}

test("P3 only the creator reviews and only the recorded worker receives collaborative claim rent", async () => {
  const w = await world();
  await create(w, { workers: 2 });
  await configure(w, w.buyer);
  await moderate(w);
  await publishSpec(w);
  await claim(w);
  await submit(w);
  const changes = (actor, error) => tx(w, "request_changes", makeProgram(actor).methods.requestChanges(arr(id32()))
    .accounts({ ...review(w), creator: actor.publicKey }), actor, [], error);
  const rejectResult = (actor, wallet, error) => tx(w, "reject_task_result",
    makeProgram(actor).methods.rejectTaskResult(arr(id32())).accounts({
      ...review(w), worker: w.providerAgent, creator: actor.publicKey, workerAuthority: wallet,
      agentStats: agentStatsPda(w.providerAgent), systemProgram, workerCompletionBond: w.workerBond,
      creatorStats: creatorStatsPda(w.creator),
    }), actor, [], error);
  await changes(w.provider, "UnauthorizedTaskAction");
  await reject({ ...w, buyer: w.crank, creator: w.crank.publicKey }, "UnauthorizedTaskAction");
  await rejectResult(w.crank, w.workerAuthority, "UnauthorizedTaskAction");
  await changes(w.buyer);
  await submit(w);
  await rejectResult(w.buyer, w.crank.publicKey, "UnauthorizedAgent");
  const held = rent(w, w.claim) + rent(w, w.submission);
  const worker = rent(w, w.workerAuthority);
  await rejectResult(w.buyer, w.workerAuthority);
  assert.equal(rent(w, w.workerAuthority) - worker, held);
  assert.equal(bal(w, w.W), starting);
  assert.equal(bal(w, w.V), BigInt(units));
  assert.ok(isClosed(w.svm, w.claim) && isClosed(w.svm, w.submission));
  await cancel(w);
  await close(w);
});
