// Paired worlds for the revision 9 SOL surface and allowlisted classic SPL.
import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  arr, id32, Keypair, SystemProgram, TOKEN_PROGRAM_ID as P, ASSOCIATED_TOKEN_PROGRAM_ID as X,
  makeProgram, freshWorld, configureTestMultisig, setMultisig, send, expectOk, decode, isClosed,
  findEvents, tokenAmount, agentStatsPda, creatorStatsPda, creatorStatsCreationCost, disputeBondPda, moderationBlockPda,
  listingModV2Pda, warpSeconds, setSurfaceRevision, seatTestAuthorityResolver,
} from "./harness.mjs";
import {
  ro, rw, derive, ata, entry, ledger, ingress, custody, claimPrefix, amount, makeMint, policyIx,
  govern, fund, freeze, publish,
} from "./token-task-fixture.mjs";
import { sendChecked } from "./usdc-fixture.mjs";
import { measureOnly, sendBudgeted, singleSignerFee, uri64 } from "./token-packets.mjs";

const systemProgram = SystemProgram.programId;
const units = 2_000_000;
const starting = 1_000_000n;
const deposit = 300_000n;
const bond = 600_000n;
const rent = (w, address) => BigInt(w.svm.getBalance(address) ?? 0);
const bal = (w, address) => tokenAmount(w.svm, address);
const blank = (n, v) => arr(Buffer.alloc(n, v));
const commitment = () => arr(Buffer.concat([id32(), Buffer.alloc(32)]));

function measure(w, label, result) {
  const meta = expectOk(result, label);
  if (process.env.AGENC_USDC_CU) {
    console.log("CU", w.mint ? "USDC" : "SOL", label, String(meta.computeUnitsConsumed()));
  }
  return meta;
}

async function tx(w, label, builder, payer, prefix = [], expected = null, owners = []) {
  const ix = await builder.remainingAccounts([...(w.mint ? prefix : []), ...owners]).instruction();
  // A crank must make the existing recipient writable to return SOL with a credit.
  if (label === "withdraw_token_credit") ix.keys[4].isWritable = true;
  if (expected) return sendChecked(w, label, ix, payer, expected);
  w.svm.expireBlockhash();
  const signers = Array.isArray(payer) ? payer : [payer];
  const result = w.mint ? sendBudgeted(w, label, ix, signers) : send(w.svm, ix, signers);
  return measure(w, label, result);
}

async function world({ token = true, enable = true, listed = false, bare = false } = {}) {
  const w = await freshWorld({ moderationEnabled: true, compareSol: !token });
  await setSurfaceRevision(w.svm, 9);
  if (bare) {
    w.buyer = Keypair.generate();
    w.svm.airdrop(w.buyer.publicKey, 100_000_000_000n);
    w.buyerProg = makeProgram(w.buyer);
  }
  const taskId = id32();
  const creator = w.buyer.publicKey;
  const workerAuthority = w.provider.publicKey;
  const task = derive("task", creator, taskId);
  const escrow = derive("escrow", task);
  const claim = derive("claim", task, w.providerAgent);
  const crank = Keypair.generate();
  w.svm.airdrop(crank.publicKey, 2_000_000_000n);
  const mint = token ? await makeMint(w) : null;
  Object.assign(w, { taskId, task, escrow, creator, workerAuthority, claim, crank, mint, bare,
    reward: token ? units : 100_000_000, jobHash: id32(), taskJobSpec: derive("task_job_spec", task),
    hireRecord: derive("hire", task), validation: derive("task_validation", task),
    submission: derive("task_submission", claim), rateLimit: derive("authority_rate_limit", creator),
    operator: null, referrer: null, fees: [], B: null, W: null, V: null, T: null, F: [], L: ledger(task),
    listing: null, creatorBond: derive("completion_bond", task, creator),
    workerBond: derive("completion_bond", task, workerAuthority) });
  if (mint) {
    if (enable) {
      const ix = await policyIx(w, mint);
      measure(w, "set_reward_mint", sendBudgeted(w, "set_reward_mint", ix, w.testMultisig.approvers));
    }
    w.B = fund(w, mint, w.buyer, units);
    w.W = ata(mint, workerAuthority);
    if (!listed) fund(w, mint, w.provider, starting);
    w.V = ata(mint, escrow);
    w.T = ata(mint, w.admin.publicKey);
    w.F = custody(mint, task);
  }
  return w;
}

function create(w, { policy, reward = w.reward, mint = w.mint, vault = w.V, expected, workers = 1 } = {}) {
  const now = Number(w.svm.getClock().unixTimestamp);
  return tx(w, "create_task", w.buyerProg.methods
    .createTask(arr(w.taskId), amount(1), commitment(), amount(reward), workers, amount(now + 604800),
      workers === 1 ? 0 : 1, null, 0, w.mint, w.referrer, w.referrer ? 50 : 0)
    .accounts({ task: w.task, escrow: w.escrow, protocolConfig: w.protocolPda, creatorAgent: w.buyerAgent,
      authorityRateLimit: w.rateLimit, authority: w.creator, creator: w.creator, systemProgram,
      rewardMint: mint, creatorTokenAccount: w.B, tokenEscrowAta: vault, tokenProgram: mint && P,
      associatedTokenProgram: mint && X }), w.buyer, mint ? [ro(policy ?? entry(w.mint)), rw(w.L)] : [], expected);
}

async function dependentTask(w, workers = 1) {
  const token = !!w.mint;
  const id = id32();
  const task = derive("task", w.creator, id);
  const escrow = derive("escrow", task);
  const vault = token ? ata(w.mint, escrow) : null;
  if (token) fund(w, w.mint, w.buyer, units);
  await tx(w, "create_dependent_task", w.buyerProg.methods
    .createDependentTask(arr(id), amount(1), commitment(), amount(w.reward), workers,
      amount(Number(w.svm.getClock().unixTimestamp) + 3600), workers === 1 ? 0 : 1, null, 3, 0, w.mint)
    .accounts({ task, escrow, parentTask: w.task, protocolConfig: w.protocolPda, creatorAgent: w.buyerAgent,
      authorityRateLimit: w.rateLimit, authority: w.creator, creator: w.creator, systemProgram, rewardMint: w.mint,
      creatorTokenAccount: w.B, tokenEscrowAta: vault, tokenProgram: token ? P : null,
      associatedTokenProgram: token ? X : null }), w.buyer, token ? ingress(w.mint, task) : []);
  return { task, id, escrow, vault };
}

async function open(w, opts) {
  await create(w, opts);
  await tx(w, "configure_task_validation", w.buyerProg.methods.configureTaskValidation(1, amount(3600), 0, null)
    .accounts({ task: w.task, taskValidationConfig: w.validation, taskAttestorConfig: derive("task_attestor", w.task),
      protocolConfig: w.protocolPda, hireRecord: w.hireRecord, creator: w.creator, systemProgram }), w.buyer);
  const { moderation, publication } = await publish(w, w.task, w.jobHash);
  measure(w, "record_task_moderation", moderation);
  measure(w, "set_task_job_spec", publication);
}

function claim(w, { source, expected } = {}) {
  const prefix = w.mint ? claimPrefix(w.mint, w.task, w.workerAuthority) : [];
  if (source) prefix[5] = rw(source);
  return tx(w, w.listing ? "claim_hire" : "claim_task_with_job_spec", w.providerProg.methods.claimTaskWithJobSpec()
    .accounts({ task: w.task, taskJobSpec: w.taskJobSpec, hireRecord: w.hireRecord, legacyListing: null,
      moderationBlock: moderationBlockPda(w.jobHash)[0], claim: w.claim, protocolConfig: w.protocolPda,
      worker: w.providerAgent, authority: w.workerAuthority, systemProgram, workerStats: agentStatsPda(w.providerAgent) }),
    w.provider, prefix, expected, w.parent ? [ro(w.parent)] : []);
}

async function addPeer(w, balance = deposit) {
  const provider = Keypair.generate();
  const workerAuthority = provider.publicKey;
  w.svm.airdrop(workerAuthority, 10_000_000_000n);
  const agentId = id32();
  const providerAgent = derive("agent", agentId);
  const providerProg = makeProgram(provider);
  expectOk(send(w.svm, await providerProg.methods
    .registerAgent(arr(agentId), amount(1), "http://peer.test", null, amount(0))
    .accounts({ agent: providerAgent, protocolConfig: w.protocolPda, authority: workerAuthority, systemProgram })
    .instruction(), [provider]), "peer agent");
  const peerClaim = derive("claim", w.task, providerAgent);
  return { ...w, provider, providerProg, providerAgent, workerAuthority, claim: peerClaim,
    W: w.mint ? fund(w, w.mint, provider, balance) : null,
    workerBond: derive("completion_bond", w.task, workerAuthority),
    submission: derive("task_submission", peerClaim) };
}

function review(w) {
  return { task: w.task, claim: w.claim, taskValidationConfig: w.validation, taskSubmission: w.submission,
    protocolConfig: w.protocolPda };
}

function submit(w) {
  return tx(w, isClosed(w.svm, w.submission) ? "submit_task_result" : "resubmit_task_result", w.providerProg.methods.submitTaskResult(arr(id32()), blank(64, 7))
    .accounts({ ...review(w), worker: w.providerAgent, authority: w.workerAuthority, systemProgram }),
    w.provider, [...w.F, rw(w.W)]);
}

function settlement(w) {
  return { ...review(w), escrow: w.escrow, worker: w.providerAgent, treasury: w.admin.publicKey,
    creator: w.creator, workerAuthority: w.workerAuthority, hireRecord: w.hireRecord, operator: w.operator,
    referrer: w.referrer, creatorCompletionBond: w.creatorBond, workerCompletionBond: w.workerBond,
    workerStats: agentStatsPda(w.providerAgent), creatorStats: creatorStatsPda(w.creator), systemProgram };
}

function accept(w, { auto = false, payee = w.W, expected, fees = w.fees } = {}) {
  const actor = auto ? w.crank : w.buyer;
  const builder = auto ? makeProgram(actor).methods.autoAcceptTaskResult() : w.buyerProg.methods.acceptTaskResult();
  const label = (auto ? "auto_" : "") + (w.listing ? "accept_with_fees" : "accept_task_result");
  return tx(w, label,
    builder.accounts({ ...settlement(w), authority: actor.publicKey, tokenEscrowAta: w.V,
      workerTokenAccount: payee, treasuryTokenAccount: w.T, rewardMint: w.mint, tokenProgram: w.mint && P }),
    actor, [rw(w.L), ...fees], expected);
}

async function close(w) {
  await tx(w, "close_task", w.buyerProg.methods.closeTask().accounts({ task: w.task, taskJobSpec: w.taskJobSpec,
    escrow: w.mint ? w.escrow : null, hireRecord: w.hireRecord, listing: w.listing,
    creatorCompletionBond: w.creatorBond, workerCompletionBond: null, authority: w.creator, protocolConfig: null }), w.buyer);
  assert.equal(w.svm.getAccount(w.task).data.length, 56);
}

function cancel(w, workers = [], trackAgent = false) {
  const label = w.parent ? "cancel_task_multi_dependent" : trackAgent ? "cancel_task_multi_agent"
    : workers.length > 1 ? "cancel_task_multi" : workers.length ? "cancel_task_no_show" : "cancel_task";
  return tx(w, label, w.buyerProg.methods.cancelTask().accounts({ task: w.task, escrow: w.escrow,
    authority: w.creator, protocolConfig: w.protocolPda, systemProgram, tokenEscrowAta: w.V, creatorTokenAccount: w.B,
    rewardMint: w.mint, tokenProgram: w.mint && P, creatorCompletionBond: w.creatorBond,
    workerCompletionBond: w.workerBond, workerBondAuthority: w.workerAuthority,
    creatorAgent: trackAgent ? w.buyerAgent : null, agentStats: trackAgent ? agentStatsPda(w.buyerAgent) : null,
    treasury: null, creatorStats: creatorStatsPda(w.creator) }), w.buyer,
    [rw(w.L), ...workers.map(p => rw(p.W))], null,
    [...(w.parent ? [ro(w.parent)] : []), ...workers.flatMap(p => [rw(p.claim), rw(p.providerAgent), rw(p.workerAuthority)])]);
}

function reject(w) {
  return tx(w, "reject_and_freeze", w.buyerProg.methods.rejectAndFreeze(arr(id32()))
    .accounts({ ...review(w), creator: w.creator, agentStats: agentStatsPda(w.providerAgent),
      creatorStats: creatorStatsPda(w.creator), systemProgram }), w.buyer);
}

function challenge(w, { source = w.W, expected } = {}) {
  return tx(w, "dispute_rejection", w.providerProg.methods.disputeRejection(arr(id32()), uri64("agenc://evidence/"))
    .accounts({ ...review(w), worker: w.providerAgent, disputeBond: disputeBondPda(w.task),
      creatorStats: creatorStatsPda(w.creator), authority: w.workerAuthority, systemProgram }),
    w.provider, [...w.F, rw(source)], expected);
}

async function adjudicate(w, ruling, filed = true) {
  const expired = ruling === null;
  const prefix = [...w.F, rw(w.B), rw(w.W), rw(w.T), ...w.fees];
  const accounts = { ...settlement(w), disputeBond: disputeBondPda(w.task) };
  if (expired) {
    warpSeconds(w.svm, 3 * 86400 + 1);
    return tx(w, w.listing ? "expire_reject_frozen_with_fees" : filed ? "expire_reject_frozen_filed" : "expire_reject_frozen",
      makeProgram(w.crank).methods.expireRejectFrozen().accounts({ ...accounts, authority: w.crank.publicKey }),
      w.crank, prefix);
  }
  const approvals = await configureTestMultisig(w);
  const label = ruling ? "resolve_reject_frozen_worker" : "resolve_reject_frozen_buyer";
  const fees = w.listing ? "_with_fees" : w.referrer ? "_referrer" : "";
  const distinct = approvals.approvers[0] === w.admin ? "" : "_distinct";
  return tx(w, label + fees + distinct,
    makeProgram(approvals.approvers[0]).methods.resolveRejectFrozen(ruling, arr(id32()), uri64("agenc://ruling/"))
      .accounts({ ...accounts, authority: approvals.approvers[0].publicKey }), approvals.approvers, prefix, null, approvals.remainingAccounts);
}

function withdrawal(w, wallet) {
  return makeProgram(w.crank).methods.withdrawTokenCredit().accounts({
    ledger: w.L, escrow: w.escrow, tokenEscrowAta: w.V, rewardMint: w.mint,
    recipient: wallet, recipientTokenAccount: ata(w.mint, wallet), creator: w.creator, tokenProgram: P,
  });
}

function withdraw(w, wallet, expected = null) {
  return tx(w, "withdraw_token_credit", withdrawal(w, wallet), w.crank, [], expected);
}

async function listing(w) {
  const listingId = id32();
  w.listing = derive("service_listing", w.providerAgent, listingId);
  w.specHash = id32();
  const operator = Keypair.generate();
  const referrer = Keypair.generate();
  w.operator = operator.publicKey;
  w.referrer = referrer.publicKey;
  for (const owner of [operator, referrer]) {
    w.svm.airdrop(owner.publicKey, 1_000_000_000n);
    if (w.mint) w.fees.push(rw(fund(w, w.mint, owner, 0)));
  }
  await tx(w, "create_service_listing", w.providerProg.methods
    .createServiceListing(arr(listingId), blank(32, 1), blank(32, 2), blank(64, 3), arr(w.specHash),
      uri64("agenc://job-spec/sha256/"), amount(w.reward), w.mint, amount(1), amount(3600), 2, w.operator, 100)
    .accounts({ listing: w.listing, providerAgent: w.providerAgent, protocolConfig: w.protocolPda,
      authority: w.workerAuthority, systemProgram }), w.provider,
    w.mint ? [ro(entry(w.mint)), ro(w.mint), rw(w.W), ro(P), ro(X)] : []);
  if (w.mint) {
    assert.equal(bal(w, w.W), 0n, "provider ATA created by listing");
    fund(w, w.mint, w.provider, starting);
  }
  w.listingMod = listingModV2Pda(w.listing, w.specHash, w.modAuth.publicKey)[0];
  await tx(w, "record_listing_moderation", makeProgram(w.modAuth).methods
    .recordListingModeration(arr(w.specHash), 0, 0, amount(0), arr(id32()), arr(id32()), amount(0))
    .accounts({ moderationConfig: w.modCfg, listing: w.listing, listingModeration: w.listingMod,
      moderator: w.modAuth.publicKey, moderationAttestor: null, systemProgram }), w.modAuth);
}

function hire(w, expected = null) {
  const method = w.bare ? "hireFromListingHumanless" : "hireFromListing";
  return tx(w, w.bare ? "hire_from_listing_humanless" : "hire_from_listing",
    w.buyerProg.methods[method](arr(w.taskId), amount(w.reward), amount(1), amount(3600),
      w.referrer, 50, w.modAuth.publicKey, arr(w.jobHash))
      .accounts({ task: w.task, escrow: w.escrow, hireRecord: w.hireRecord, taskValidationConfig: w.validation,
        listing: w.listing, providerAgent: w.providerAgent, protocolConfig: w.protocolPda,
        moderationConfig: w.modCfg, listingModeration: w.listingMod, moderationAttestor: null,
        moderationBlock: moderationBlockPda(w.specHash)[0], creatorAgent: w.buyerAgent,
        authorityRateLimit: w.rateLimit, authority: w.creator, creator: w.creator, systemProgram }),
    w.buyer, w.mint ? [...ingress(w.mint, w.task), ro(w.mint), rw(w.B), rw(w.V), ro(P), ro(X)] : [], expected);
}

function paid(w, fees = 0n) {
  const treasury = bal(w, w.T);
  assert.ok(treasury > 0n && treasury <= BigInt(units / 100));
  assert.equal(bal(w, w.W), starting + BigInt(units) - treasury - fees);
  assert.equal(bal(w, w.B), 0n);
  assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
}

for (const token of [true, false]) {
  const rail = token ? "USDC" : "SOL";

  test(rail + " reviewed delivery, revision, acceptance, rent and compaction", async () => {
    const w = await world({ token });
    await open(w);
    const posted = await claim(w);
    if (token) {
      assert.equal(bal(w, w.V), BigInt(units) + deposit);
      assert.equal(bal(w, w.W), starting - deposit);
      assert.equal(findEvents(posted, "ClaimDepositPosted").length, 1);
    }
    const delivered = await submit(w);
    assert.equal(findEvents(delivered, "ClaimDepositSettled").length, 1);
    if (token) assert.equal(bal(w, w.W), starting);
    await tx(w, "request_changes", w.buyerProg.methods.requestChanges(arr(id32()))
      .accounts({ ...review(w), creator: w.creator }), w.buyer);
    assert.equal(findEvents(await submit(w), "ClaimDepositSettled").length, 0);
    const before = rent(w, w.creator);
    const rents = token ? rent(w, w.escrow) + rent(w, w.V) + rent(w, w.L) : 0n;
    await accept(w);
    if (token) {
      paid(w);
      assert.equal(rent(w, w.creator) - before, rents - singleSignerFee);
    }
    await close(w);
  });

  test(rail + " crank auto-accepts at deadline", async () => {
    const w = await world({ token });
    await open(w);
    await claim(w);
    await submit(w);
    warpSeconds(w.svm, 3600);
    await accept(w, { auto: true });
    if (token) paid(w);
  });

  for (const bare of [false, true]) {
    test(rail + (bare ? " wallet" : " agent") + " hire, buyer review and both fee payees", async () => {
      const w = await world({ token, listed: true, bare });
      await listing(w);
      await hire(w);
      await publish(w, w.task, w.jobHash);
      await claim(w);
      await submit(w);
      if (token) await accept(w, { fees: w.fees.toReversed(), expected: "InvalidTokenAccountOwner" });
      await accept(w);
      if (token) {
        assert.equal(bal(w, w.fees[0].pubkey), 20_000n);
        assert.equal(bal(w, w.fees[1].pubkey), 10_000n);
        paid(w, 30_000n);
      }
      await close(w);
      assert.equal(decode(w.svm, "ServiceListing", w.listing).open_jobs, 0);
    });
  }

  test(rail + " worker accepts turn-down before the dispute window ends", async () => {
    const w = await world({token});
    await open(w);
    await claim(w);
    await submit(w);
    await reject(w);
    const deadline = decode(w.svm, "TaskSubmission", w.submission).review_deadline_at;
    await tx(w, "accept_turn_down", w.providerProg.methods.acceptTurnDown(deadline).accounts({
      ...settlement(w), disputeBond: disputeBondPda(w.task), authority: w.workerAuthority,
    }), w.provider, [...w.F, rw(w.B), rw(w.W), rw(w.T), ...w.fees]);
    assert.ok([w.escrow, w.submission, w.claim].every(key => isClosed(w.svm, key)));
    assert.equal(Number(decode(w.svm,"AgentRegistration",w.providerAgent).active_tasks), 0);
    if (token) {
      assert.equal(bal(w,w.B),BigInt(units));
      assert.equal(bal(w,w.W),starting);
      assert.equal(bal(w,w.T),0n);
      assert.ok(isClosed(w.svm,w.V) && isClosed(w.svm,w.L));
    }
  });

  for (const [filed, ruling] of [[false, null], [true, null], [true, true], [true, false]]) {
    test(rail + " frozen review, filed=" + filed + ", approval=" + ruling, async () => {
      const w = await world({ token });
      await open(w);
      await claim(w);
      await submit(w);
      await reject(w);
      if (filed) {
        await challenge(w);
        if (token) {
          assert.equal(bal(w, w.W), starting - bond);
          assert.equal(bal(w, w.V), BigInt(units) + bond);
        }
      }
      await adjudicate(w, ruling, filed);
      assert.ok(isClosed(w.svm, disputeBondPda(w.task)));
      if (token) {
        if (ruling) paid(w);
        else {
          const forfeited = ruling === false ? bond : 0n;
          assert.equal(bal(w, w.B), BigInt(units) + forfeited);
          assert.equal(bal(w, w.W), starting - forfeited);
          assert.equal(bal(w, w.T), 0n);
          assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
        }
      }
    });
  }

  for (const exit of ["cancel", "release", "expire"]) {
    test(rail + " " + exit + " before delivery", async () => {
      const w = await world({ token });
      await open(w);
      if (exit === "cancel") {
        await cancel(w);
        if (token) {
          assert.equal(bal(w, w.B), BigInt(units));
          assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
        }
        return;
      }
      await claim(w);
      warpSeconds(w.svm, exit === "release" ? 3599 : 700000);
      const common = { ...review(w), worker: w.providerAgent, systemProgram, workerCompletionBond: w.workerBond };
      const prefix = [...w.F, rw(w.B), rw(w.W)];
      if (exit === "release") {
        await tx(w, "release_claim", w.providerProg.methods.releaseClaim().accounts({ ...common,
          creator: w.creator, workerStats: agentStatsPda(w.providerAgent), authority: w.workerAuthority }), w.provider, prefix);
      } else {
        await tx(w, "expire_claim", makeProgram(w.crank).methods.expireClaim().accounts({ ...common,
          authority: w.crank.publicKey, escrow: w.escrow, rentRecipient: w.workerAuthority, bondCreator: w.creator,
          agentStats: agentStatsPda(w.providerAgent), treasury: w.admin.publicKey, creatorStats: null }), w.crank, prefix);
      }
      assert.ok(isClosed(w.svm, w.claim));
      if (token) {
        assert.equal(bal(w, w.W), starting - (exit === "expire" ? deposit : 0n));
        assert.equal(bal(w, w.B), exit === "expire" ? deposit : 0n);
        assert.equal(bal(w, w.V), BigInt(units));
      }
    });
  }
}

test("admission requires a threshold, a classic mint and a genuine enabled entry", async () => {
  const w = await world({ enable: false });
  await create(w, { expected: "RewardMintNotAllowed" });
  const one = await policyIx(w, w.mint, { votes: 1 });
  sendChecked(w, "one vote", one, w.admin, "MultisigNotEnoughSigners");
  assert.ok(isClosed(w.svm, entry(w.mint)));
  const other = await makeMint(w);
  const token2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  // Same base layout, different owner. No Token-2022 processor needed.
  w.svm.setAccount(other, { ...w.svm.getAccount(other), owner: token2022 });
  sendChecked(w, "extension mint", await policyIx(w, other), w.testMultisig.approvers,
    "AccountOwnedByWrongProgram");
  await govern(w, w.mint);
  assert.equal(bal(w, w.T), 0n, "multisig created treasury ATA");
  assert.equal(decode(w.svm, "RewardMint", entry(w.mint)).decimals, 6);
  const fake = Keypair.generate().publicKey;
  w.svm.setAccount(fake, w.svm.getAccount(entry(w.mint)));
  await create(w, { policy: fake, expected: "RewardMintNotAllowed" });
  await create(w, { reward: 999_999, expected: "RewardTooSmall" });
  await create(w, { mint: await makeMint(w), expected: "InvalidTokenMint" });
  await create(w, { vault: w.W, expected: "InvalidTokenEscrow" });
  measure(w, "disable_reward_mint", await govern(w, w.mint, { enabled: false }));
  await create(w, { expected: "RewardMintNotAllowed" });
  assert.equal(bal(w, w.B), BigInt(units));
  assert.ok(isClosed(w.svm, w.task) && isClosed(w.svm, w.L));
});

test("updated floors and removal leave existing deposits, bonds and payouts intact", async () => {
  const w = await world();
  await open(w);
  measure(w, "update_reward_mint", await govern(w, w.mint, { floors: [10_000_000, 900_000, 950_000] }));
  measure(w, "disable_reward_mint", await govern(w, w.mint, { enabled: false }));
  await claim(w);
  assert.equal(bal(w, w.W), starting - deposit);
  await submit(w);
  await reject(w);
  await challenge(w);
  assert.equal(bal(w, w.W), starting - bond);
  await adjudicate(w, true);
  paid(w);
});

test("a removed listing mint cannot fund another hire", async () => {
  const w = await world({ listed: true });
  await listing(w);
  measure(w, "disable_reward_mint", await govern(w, w.mint, { enabled: false }));
  await hire(w, "RewardMintNotAllowed");
  assert.equal(bal(w, w.B), BigInt(units));
});

test("wrong-token deposit and bond cannot replace the task token", async () => {
  const w = await world();
  const wrong = fund(w, await makeMint(w), w.provider, starting);
  await open(w);
  await claim(w, { source: wrong, expected: "InvalidTokenEscrow" });
  assert.ok(isClosed(w.svm, w.claim));
  await claim(w);
  await submit(w);
  await reject(w);
  await challenge(w, { source: wrong, expected: "InvalidTokenAccountOwner" });
  assert.ok(isClosed(w.svm, disputeBondPda(w.task)));
  assert.equal(bal(w, wrong), starting);
  assert.equal(bal(w, w.V), BigInt(units));
});

test("payee substitution and a frozen escrow both fail atomically, thaw allows retry", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  await submit(w);
  await accept(w, { payee: w.B, expected: "InvalidTokenAccountOwner" });
  freeze(w, w.mint, w.V);
  await accept(w, { expected: "TokenEscrowFrozen" });
  assert.equal(bal(w, w.V), BigInt(units));
  assert.equal(bal(w, w.W), starting);
  freeze(w, w.mint, w.V, false);
  await accept(w);
  paid(w);
});

test("frozen worker cannot block refund, bond credit survives compaction and pays once", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  await submit(w);
  await reject(w);
  await challenge(w);
  freeze(w, w.mint, w.W);
  const result = await adjudicate(w, null);
  assert.equal(findEvents(result, "TokenCreditDeferred").length, 1);
  assert.equal(bal(w, w.B), BigInt(units));
  assert.equal(bal(w, w.V), bond);
  await close(w);
  await withdraw(w, w.workerAuthority, "TokenCreditUnavailable");
  freeze(w, w.mint, w.W, false);
  await withdraw(w, w.workerAuthority);
  assert.equal(bal(w, w.W), starting);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

test("missing worker ATA defers deposit and reward, treasury gets paid immediately", async () => {
  const w = await world();
  await open(w);
  // Burn the excess in this local test so the worker can close its empty ATA.
  const workerIx = (data, middle) => new TransactionInstruction({ programId: P,
    keys: [rw(w.W), rw(middle), { ...ro(w.workerAuthority), isSigner: true }], data });
  const burn = Buffer.alloc(9);
  burn[0] = 8;
  burn.writeBigUInt64LE(starting - deposit, 1);
  expectOk(send(w.svm, workerIx(burn, w.mint), [w.provider]), "burn excess");
  await claim(w);
  expectOk(send(w.svm, workerIx(Buffer.from([9]), w.workerAuthority), [w.provider]), "close ATA");
  await submit(w);
  await accept(w);
  const fee = bal(w, w.T);
  assert.ok(fee > 0n);
  assert.equal(bal(w, w.V), BigInt(units) + deposit - fee);
  fund(w, w.mint, w.provider, 0);
  await withdraw(w, w.workerAuthority);
  assert.equal(bal(w, w.W), BigInt(units) + deposit - fee);
  assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
});

async function directTask(token) {
  const w = await world({ token });
  await create(w);
  await publish(w, w.task, w.jobHash);
  await claim(w);
  return w;
}

async function file(w, resolution, held = deposit) {
  if (w.mint) fund(w, w.mint, w.buyer, bond);
  const id = id32();
  w.dispute = derive("dispute", id);
  w.disputeBond = disputeBondPda(w.dispute);
  await tx(w, "initiate_dispute", w.buyerProg.methods
    .initiateDispute(arr(id), arr(w.taskId), arr(id32()), resolution, uri64("agenc://evidence/"))
    .accounts({ dispute: w.dispute, task: w.task, agent: w.buyerAgent, authorityRateLimit: w.rateLimit,
      protocolConfig: w.protocolPda, initiatorClaim: null, workerAgent: w.providerAgent, workerClaim: w.claim,
      taskSubmission: null, authority: w.creator, systemProgram, disputeBond: w.disputeBond }),
    w.buyer, [...w.F, rw(w.B)]);
  if (w.mint) assert.equal(bal(w, w.V), BigInt(units) + held + bond);
}

function disputeAccounts(w) {
  return { dispute: w.dispute, task: w.task, escrow: w.escrow, protocolConfig: w.protocolPda, creator: w.creator,
    workerClaim: w.claim, worker: w.providerAgent, workerWallet: w.workerAuthority,
    hireRecord: w.hireRecord, disputeOperator: null, disputeReferrer: null, tokenEscrowAta: w.V,
    creatorTokenAccount: w.B, workerTokenAccountAta: w.W, rewardMint: w.mint, tokenProgram: w.mint && P,
    creatorCompletionBond: w.creatorBond, workerCompletionBond: w.workerBond, taskSubmission: w.submission,
    taskValidationConfig: null, disputeBond: w.disputeBond, workerStats: agentStatsPda(w.providerAgent),
    creatorStats: creatorStatsPda(w.creator), systemProgram };
}

for (const token of [true, false]) {
  const rail = token ? "USDC" : "SOL";

  test(rail + " direct completion includes deposit", async () => {
    const w = await directTask(token);
    await tx(w, "complete_task", w.providerProg.methods.completeTask(arr(id32()), blank(64, 7))
      .accounts({ ...settlement(w), authority: w.workerAuthority, tokenEscrowAta: w.V, workerTokenAccount: w.W,
        treasuryTokenAccount: w.T, rewardMint: w.mint, tokenProgram: token ? P : null }), w.provider, [rw(w.L)]);
    if (token) paid(w);
  });

  test(rail + " listing update validates the current minimum", async () => {
    const w = await world({ token, listed: true });
    await listing(w);
    const update = (price, expected) => tx(w, "update_service_listing", w.providerProg.methods
      .updateServiceListing(amount(price), arr(w.specHash), uri64("agenc://job-spec/sha256/"), blank(64, 4),
        amount(1), amount(3600), 2, w.operator, 100)
      .accounts({ listing: w.listing, providerAgent: w.providerAgent, protocolConfig: w.protocolPda, authority: w.workerAuthority }),
      w.provider, token ? [ro(entry(w.mint))] : [], expected);
    if (token) await update(999999, "ListingPriceTooLow");
    await update(w.reward * 2);
    assert.equal(Number(decode(w.svm, "ServiceListing", w.listing).price), w.reward * 2);
    if (token) {
      measure(w, "disable_reward_mint", await govern(w, w.mint, { enabled: false }));
      await update(w.reward, "RewardMintNotAllowed");
    }
    await tx(w, "set_service_listing_state", w.providerProg.methods.setServiceListingState(1)
      .accounts({ listing: w.listing, protocolConfig: w.protocolPda, authority: w.workerAuthority }), w.provider);
  });

  for (const [outcome, resolution] of [["cancel", 0], ["expire", 0], ["refund", 0], ["complete", 1],
    ["split", 2], ["deny", 1]]) {
    test(rail + " bonded task dispute " + outcome, async () => {
      const w = await directTask(token);
      await file(w, resolution);
      const common = disputeAccounts(w);
      if (outcome === "cancel") {
        await tx(w, "cancel_dispute", w.buyerProg.methods.cancelDispute().accounts({ ...common,
          authority: w.creator, respondent: w.workerAuthority }), w.buyer, [...w.F, rw(w.B), rw(w.W)], null, [rw(w.providerAgent)]);
        if (token) {
          assert.equal(bal(w, w.W), starting - deposit + bond);
          assert.equal(bal(w, w.V), BigInt(units) + deposit);
        }
      } else if (outcome === "expire") {
        warpSeconds(w.svm, 900000);
        await tx(w, "expire_dispute", makeProgram(w.crank).methods.expireDispute()
          .accounts({ ...common, authority: w.crank.publicKey }), w.crank, [rw(w.L)]);
        if (token) {
          assert.equal(bal(w, w.B), BigInt(units) + bond);
          assert.equal(bal(w, w.W), starting);
        }
      } else {
        const resolverAssignment = await seatTestAuthorityResolver(w);
        await tx(w, "resolve_dispute_" + outcome, makeProgram(w.admin).methods
          .resolveDispute(outcome !== "deny", arr(id32()), uri64("agenc://ruling/"))
          .accounts({ ...common, authority: w.admin.publicKey, resolverAssignment, agentStats: agentStatsPda(w.providerAgent),
            treasuryTokenAccount: null, bondTreasury: w.admin.publicKey }), w.admin, [rw(w.L)]);
        if (outcome === "refund") {
          await tx(w, "apply_dispute_slash", makeProgram(w.crank).methods.applyDisputeSlash()
            .accounts({ ...common, workerAgent: w.providerAgent, workerAuthority: w.workerAuthority, treasury: w.admin.publicKey,
              authority: w.crank.publicKey, escrow: token ? w.escrow : null, treasuryTokenAccount: w.T,
              creator: token ? w.creator : null }), w.crank, [rw(w.L), rw(w.W)]);
        } else if (outcome === "deny") {
          await tx(w, "apply_initiator_slash", makeProgram(w.crank).methods.applyInitiatorSlash()
            .accounts({ dispute: w.dispute, initiatorAgent: w.buyerAgent, protocolConfig: w.protocolPda,
              treasury: w.admin.publicKey, authority: w.crank.publicKey }), w.crank);
        }
        if (token) {
          const worker = { complete: 2_000_000n, refund: 0n, split: 1_000_000n, deny: bond }[outcome];
          const slash = outcome === "refund" ? 1_000_000n : 0n;
          assert.equal(bal(w, w.W), starting + worker);
          assert.equal(bal(w, w.T), slash);
          assert.equal(bal(w, w.B), BigInt(units) + bond - worker - slash);
          assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
        }
      }
      assert.ok(isClosed(w.svm, w.disputeBond));
    });
  }
}

test("frozen operator gets a credit while worker, referrer and treasury get tokens", async () => {
  const w = await world({ listed: true });
  await listing(w);
  await hire(w);
  await publish(w, w.task, w.jobHash);
  await claim(w);
  await submit(w);
  freeze(w, w.mint, w.fees[0].pubkey);
  await accept(w);
  assert.equal(bal(w, w.W), starting + BigInt(units) - 30_000n - bal(w, w.T));
  assert.equal(bal(w, w.fees[1].pubkey), 10_000n);
  assert.equal(bal(w, w.V), 20_000n);
  freeze(w, w.mint, w.fees[0].pubkey, false);
  await withdraw(w, w.operator);
  assert.equal(bal(w, w.fees[0].pubkey), 20_000n);
  paid(w, 30_000n);
});

for (const token of [true, false]) {
  const rail = token ? "USDC" : "SOL";

  test(rail + " wallet-only public create pins review through acceptance", async () => {
    const w = await world({ token, bare: true });
    await tx(w, "create_task_humanless", w.buyerProg.methods.createTaskHumanless(arr(w.taskId), amount(1),
      commitment(), amount(w.reward), amount(Number(w.svm.getClock().unixTimestamp) + 3600), 0, amount(3600), null, 0)
      .accounts({ task: w.task, escrow: w.escrow, taskValidationConfig: w.validation, protocolConfig: w.protocolPda,
        authorityRateLimit: w.rateLimit, creator: w.creator, systemProgram }), w.buyer,
      token ? [...ingress(w.mint, w.task), ro(w.mint), rw(w.B), rw(w.V), ro(P), ro(X)] : []);
    await publish(w, w.task, w.jobHash);
    await claim(w);
    await submit(w);
    await accept(w);
    if (token) paid(w);
  });

  test(rail + " dependent task funds a distinct escrow", async () => {
    const w = await world({ token });
    await create(w);
    const { vault } = await dependentTask(w);
    if (token) {
      assert.equal(bal(w, w.V), BigInt(units));
      assert.equal(bal(w, vault), BigInt(units));
    }
  });

  for (const delivered of [true, false]) {
    test(rail + " dispute expiry preserves peer settlement, delivered=" + delivered, async () => {
      const w = await world({ token });
      await open(w, { workers: 2 });
      const other = await addPeer(w);
      const { provider: peer, providerAgent: worker, claim: peerClaim, submission: peerSubmission, W: peerAta } = other;
      await claim(w);
      await claim(other);
      if (delivered) await submit(other);
      await file(w, 0, delivered ? deposit : 2n * deposit);
      warpSeconds(w.svm, 900000);
      await tx(w, "expire_dispute_with_peer", makeProgram(w.crank).methods.expireDispute()
        .accounts({ ...disputeAccounts(w), taskValidationConfig: w.validation, authority: w.crank.publicKey }),
        w.crank, [rw(w.L)]);
      if (token) {
        assert.equal(bal(w, w.B), BigInt(units) + bond);
        assert.equal(bal(w, w.W), starting);
        assert.equal(isClosed(w.svm, w.L), delivered);
      }
      await tx(w, delivered ? "settle_dispute_claim_delivered" : "settle_dispute_claim",
        makeProgram(w.crank).methods.settleDisputeClaim().accounts({ protocolConfig: w.protocolPda,
          dispute: w.dispute, task: w.task, claim: peerClaim, worker, taskSubmission: peerSubmission,
          taskValidationConfig: w.validation, authority: w.crank.publicKey, workerAuthority: peer.publicKey }),
        w.crank, [...w.F, rw(peerAta)]);
      assert.ok(isClosed(w.svm, peerClaim));
      if (token) {
        assert.equal(bal(w, peerAta), deposit);
        if (!delivered) await withdraw(w, w.creator);
        assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
      }
    });
  }
}

function release(w, label) {
  return tx(w, label, w.providerProg.methods.releaseClaim().accounts({ ...review(w),
    worker: w.providerAgent, systemProgram, workerCompletionBond: w.workerBond, creator: w.creator,
    workerStats: agentStatsPda(w.providerAgent), authority: w.workerAuthority }),
    w.provider, [...w.F, rw(w.B), rw(w.W)]);
}

for (const token of [true, false]) {
  const rail = token ? "USDC" : "SOL";

  test(rail + " post-deadline cancel settles a live no-show", async () => {
    const w = await world({ token });
    await open(w);
    await claim(w);
    warpSeconds(w.svm, 700000);
    await cancel(w, [w]);
    assert.ok(isClosed(w.svm, w.claim));
    if (token) {
      assert.equal(bal(w, w.B), BigInt(units) + deposit);
      assert.equal(bal(w, w.W), starting - deposit);
      assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
    }
  });

  test(rail + " late release pays buyer", async () => {
    const w = await world({ token });
    await open(w);
    await claim(w);
    warpSeconds(w.svm, 3601);
    await release(w, "release_claim_late");
    assert.ok(isClosed(w.svm, w.claim));
    if (token) {
      assert.equal(bal(w, w.B), deposit);
      assert.equal(bal(w, w.W), starting - deposit);
    }
  });

  test(rail + " collaborative rejection releases claim without paying twice", async () => {
    const w = await world({ token });
    await open(w, { workers: 2 });
    await claim(w);
    await submit(w);
    await tx(w, "reject_task_result", w.buyerProg.methods.rejectTaskResult(arr(id32()))
      .accounts({ ...review(w), worker: w.providerAgent, creator: w.creator, workerAuthority: w.workerAuthority,
        agentStats: agentStatsPda(w.providerAgent), systemProgram, workerCompletionBond: w.workerBond,
        creatorStats: creatorStatsPda(w.creator) }), w.buyer);
    assert.ok(isClosed(w.svm, w.claim));
    if (token) {
      assert.equal(bal(w, w.W), starting);
      assert.equal(bal(w, w.V), BigInt(units));
    }
  });

  test(rail + " worker ruling on a service hire includes both marketplace fees", async () => {
    const w = await world({ token, listed: true });
    await listing(w);
    await hire(w);
    await publish(w, w.task, w.jobHash);
    await claim(w);
    await submit(w);
    await reject(w);
    await challenge(w);
    if (token) freeze(w, w.mint, w.B);
    await adjudicate(w, true);
    if (token) {
      assert.equal(bal(w, w.fees[0].pubkey), 20_000n);
      assert.equal(bal(w, w.fees[1].pubkey), 10_000n);
      paid(w, 30_000n);
    }
  });
}

test("a repeat claimant preserves prior credits through ledger growth and cancellation", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  const oldSize = w.svm.getAccount(w.L).data.length;
  const base = rent(w, w.L);
  freeze(w, w.mint, w.W);
  await release(w, "release_claim_deferred");
  freeze(w, w.mint, w.W, false);
  await claim(w);
  assert.equal(w.svm.getAccount(w.L).data.length, oldSize + 48);
  const topup = rent(w, w.L) - base;
  freeze(w, w.mint, w.W);
  await release(w, "release_claim_deferred");
  const prior = rent(w, w.workerAuthority);
  freeze(w, w.mint, w.W, false);
  await claim(w);
  freeze(w, w.mint, w.W);
  await release(w, "release_claim_deferred");
  assert.equal(rent(w, w.L), base + topup);
  assert.equal(rent(w, w.workerAuthority), prior - 2n * singleSignerFee);
  await cancel(w);
  assert.equal(bal(w, w.B), BigInt(units));
  assert.equal(bal(w, w.V), deposit * 3n);
  freeze(w, w.mint, w.W, false);
  await withdraw(w, w.workerAuthority);
  assert.equal(rent(w, w.workerAuthority), prior - 2n * singleSignerFee + topup);
  assert.equal(bal(w, w.W), starting);
  assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
});

test("frozen buyer receives a later credit without delaying the worker's split payout", async () => {
  const w = await directTask(true);
  await file(w, 2);
  freeze(w, w.mint, w.B);
  const resolverAssignment = await seatTestAuthorityResolver(w);
  await tx(w, "resolve_dispute_split_deferred", makeProgram(w.admin).methods
    .resolveDispute(true, arr(id32()), uri64("agenc://ruling/"))
    .accounts({ ...disputeAccounts(w), authority: w.admin.publicKey, resolverAssignment,
      agentStats: agentStatsPda(w.providerAgent), treasuryTokenAccount: null, bondTreasury: w.admin.publicKey }),
    w.admin, [rw(w.L)]);
  assert.equal(bal(w, w.W), starting + 1_000_000n);
  assert.equal(bal(w, w.B), 0n);
  assert.equal(bal(w, w.V), 1_000_000n + bond);
  freeze(w, w.mint, w.B, false);
  await withdraw(w, w.creator);
  assert.equal(bal(w, w.B), 1_000_000n + bond);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

test("above both floors the deposit and rejection bond are each ten percent", async () => {
  const w = await world();
  const amountDue = 900_000n;
  fund(w, w.mint, w.buyer, 7_000_000);
  await open(w, { reward: 9_000_000 });
  await claim(w);
  assert.equal(bal(w, w.W), starting - amountDue);
  await submit(w);
  assert.equal(bal(w, w.W), starting);
  await reject(w);
  await challenge(w);
  assert.equal(bal(w, w.W), starting - amountDue);
  await adjudicate(w, false);
  assert.equal(bal(w, w.B), 9_000_000n + amountDue);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

async function deferredRelease(w) {
  const peer = await addPeer(w);
  const before = rent(w, peer.workerAuthority);
  const prior = rent(w, w.L);
  await claim(peer);
  const topup = rent(w, w.L) - prior;
  freeze(w, w.mint, peer.W);
  const [credit] = findEvents(await release(peer, "release_claim_deferred"), "TokenCreditDeferred");
  assert.ok(credit.wallet.equals(peer.workerAuthority));
  assert.equal(BigInt(credit.amount.toString()), deposit);
  assert.ok(isClosed(w.svm, peer.claim));
  const net = before - rent(w, agentStatsPda(peer.providerAgent)) - 2n * singleSignerFee; // two signatures
  assert.equal(rent(w, peer.workerAuthority), net - topup);
  return { peer, net, topup };
}

test("thirteen deferred releases refund growth to each claimant out of order after compaction", async () => {
  const w = await world();
  await open(w);
  const initial = rent(w, w.L);
  const baseSize = w.svm.getAccount(w.L).data.length;
  const creatorRent = initial + rent(w, w.V);
  assert.equal(baseSize, 861);
  const workers = [];
  let outstanding = 0n;
  for (let i = 0; i < 13; ++i) {
    const item = await deferredRelease(w);
    assert.equal(item.topup > 0n, i !== 0);
    workers.push(item);
    outstanding += item.topup;
    const size = w.svm.getAccount(w.L).data.length;
    assert.equal(size, baseSize + 48 * i);
    assert.equal(rent(w, w.L), w.svm.minimumBalanceForRentExemption(BigInt(size)));
    const ledgerState = decode(w.svm, "TokenLedger", w.L);
    assert.equal(ledgerState.credits.length, i + 1);
    assert.equal(BigInt(ledgerState.credits[i].rent_lamports.toString()), item.topup);
    assert.equal(bal(w, w.V), BigInt(units) + deposit * BigInt(i + 1));
  }
  await cancel(w);
  await close(w);
  assert.ok(decode(w.svm, "TokenLedger", w.L).sealed);
  assert.equal(bal(w, w.B), BigInt(units));
  assert.equal(rent(w, w.L), initial + outstanding);
  const before = rent(w, w.creator);
  // Remove from the middle, including the base slot before the last paid slot.
  for (const index of [6, 12, 0, 3, 10, 4, 1, 9, 8, 11, 5, 2, 7]) {
    const { peer, net, topup } = workers[index];
    freeze(w, w.mint, peer.W, false);
    const [event] = findEvents(await withdraw(w, peer.workerAuthority), "TokenCreditWithdrawn");
    assert.ok(event.wallet.equals(peer.workerAuthority));
    assert.equal(bal(w, peer.W), deposit);
    assert.equal(rent(w, peer.workerAuthority), net, "claimant must recover its own growth rent");
    outstanding -= topup;
    if (outstanding > 0n) {
      assert.equal(rent(w, w.creator), before);
      assert.equal(rent(w, w.L), initial + outstanding);
      const size = w.svm.getAccount(w.L).data.length;
      assert.ok(size >= baseSize);
      assert.equal(rent(w, w.L), w.svm.minimumBalanceForRentExemption(BigInt(size)));
      const remaining = decode(w.svm, "TokenLedger", w.L).credits;
      assert.ok(remaining.every(c => !c.wallet.equals(peer.workerAuthority)));
      assert.equal(bal(w, w.V), deposit * BigInt(remaining.length));
    }
  }
  assert.equal(rent(w, w.creator) - before, creatorRent);
  for (const { peer, net } of workers) assert.equal(rent(w, peer.workerAuthority), net);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

for (const exit of ["release", "late release", "submit", "cancel"]) {
  test("growth rent returns on " + exit + " even after the earlier credit clears", async () => {
    const w = await world();
    await open(w);
    const { peer } = await deferredRelease(w);
    const base = rent(w, w.L);
    const before = rent(w, w.workerAuthority);
    await claim(w);
    const costs = rent(w, agentStatsPda(w.providerAgent)) + singleSignerFee;
    assert.ok(rent(w, w.L) > base);
    freeze(w, w.mint, peer.W, false);
    await withdraw(w, peer.workerAuthority);
    if (exit === "cancel") {
      warpSeconds(w.svm, 700000);
      const prior = rent(w, w.creator);
      const escrow = rent(w, w.escrow) + rent(w, w.V);
      const record = creatorStatsCreationCost(w.svm, w.creator);
      await cancel(w, [w]);
      assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
      assert.equal(rent(w, w.creator) - prior, base + escrow - record - singleSignerFee);
    } else {
      if (exit === "submit") {
        await submit(w);
      } else {
        if (exit === "late release") {
          warpSeconds(w.svm, 3601);
          freeze(w, w.mint, w.B);
        }
        await release(w, "release_claim");
      }
      assert.equal(rent(w, w.L), base);
    }
    const fee = exit === "cancel" ? 0n : singleSignerFee;
    assert.equal(rent(w, w.workerAuthority), before - costs - rent(w, w.claim) - rent(w, w.submission) - fee);
  });
}

test("pre-funded growth refunds only the shortfall and a crank must supply a writable wallet", async () => {
  const w = await world();
  await open(w);
  const { peer: first } = await deferredRelease(w);
  const initial = rent(w, w.L);
  const subsidy = 123_456n;
  expectOk(send(w.svm, SystemProgram.transfer({ fromPubkey: w.crank.publicKey, toPubkey: w.L,
    lamports: subsidy }), [w.crank]), "partial prefunding");
  const { peer, net, topup } = await deferredRelease(w);
  assert.equal(topup, w.svm.minimumBalanceForRentExemption(909n) - initial - subsidy);
  freeze(w, w.mint, peer.W, false);
  const readonly = await withdrawal(w, peer.workerAuthority).instruction();
  sendChecked(w, "readonly rent destination", readonly, w.crank, "InvalidRentRecipient");
  assert.equal(bal(w, peer.W), 0n);
  assert.equal(rent(w, peer.workerAuthority), net - topup);
  await withdraw(w, peer.workerAuthority);
  assert.equal(rent(w, peer.workerAuthority), net);
  assert.equal(rent(w, w.L), initial + subsidy);
  assert.equal(bal(w, peer.W), deposit);
  await withdraw(w, peer.workerAuthority, "TokenCreditUnavailable");
  assert.equal(rent(w, peer.workerAuthority), net);
  freeze(w, w.mint, first.W, false);
  await withdraw(w, first.workerAuthority);
  const prior = rent(w, w.creator);
  const record = creatorStatsCreationCost(w.svm, w.creator);
  const escrow = rent(w, w.escrow) + rent(w, w.V);
  await cancel(w);
  assert.equal(rent(w, w.creator) - prior, initial + subsidy + escrow - record - singleSignerFee);
});

test("one cancellation returns all four simultaneous growth payments and claim rents", async () => {
  const w = await world();
  await open(w, { workers: 4 });
  const { peer } = await deferredRelease(w);
  const base = rent(w, w.L);
  const workers = [w];
  for (let i = 1; i < 4; ++i) workers.push(await addPeer(w, starting));
  const before = workers.map(p => rent(w, p.workerAuthority));
  for (const p of workers) await claim(p);
  assert.equal(w.svm.getAccount(w.L).data.length, 861 + 4 * 48);
  const ledgerState = decode(w.svm, "TokenLedger", w.L);
  assert.equal(ledgerState.deposit_rent.reduce((sum, n) => sum + BigInt(n.toString()), 0n), rent(w, w.L) - base);
  freeze(w, w.mint, peer.W, false);
  await withdraw(w, peer.workerAuthority);
  warpSeconds(w.svm, 604801);
  const prior = rent(w, w.creator);
  const record = creatorStatsCreationCost(w.svm, w.creator);
  const escrow = rent(w, w.escrow) + rent(w, w.V);
  const events = findEvents(await cancel(w, workers), "ClaimDepositSettled");
  assert.equal(events.length, 4);
  for (const [i, p] of workers.entries()) {
    assert.ok(isClosed(w.svm, p.claim));
    assert.equal(bal(w, p.W), starting - deposit);
    assert.equal(rent(w, p.workerAuthority), before[i] - rent(w, agentStatsPda(p.providerAgent)) - singleSignerFee);
  }
  assert.equal(bal(w, w.B), BigInt(units) + 4n * deposit);
  assert.equal(rent(w, w.creator) - prior, base + escrow - record - singleSignerFee);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

// Packet tests use the same accounts and signers for both serializations.
// Default fixtures alias the treasury and payer. Exercise distinct keys too.
async function distinctApprovers(w) {
  const approvers = [w.crank, w.testMultisig.approvers[1]];
  await setMultisig(w.svm, [...approvers, w.admin].map(p => p.publicKey), 2);
  w.testMultisig = {
    approvers,
    remainingAccounts: approvers.map(signer => ({ ...ro(signer.publicKey), isSigner: true })),
  };
  return w.testMultisig;
}

function addReferral(w) {
  const referrer = Keypair.generate();
  w.svm.airdrop(referrer.publicKey, 1_000_000_000n);
  w.referrer = referrer.publicKey;
  w.fees = [rw(fund(w, w.mint, referrer, 0))];
}

for (const feeCount of [0, 1, 2]) {
  test("v0 frozen ruling with separate treasury and " + feeCount + " fee legs", async () => {
    const w = await world({ listed: feeCount === 2 });
    if (feeCount === 2) {
      await listing(w);
      await hire(w);
      await publish(w, w.task, w.jobHash);
    } else {
      if (feeCount === 1) addReferral(w);
      await open(w);
    }
    await claim(w);
    await submit(w);
    await reject(w);
    await challenge(w);
    await distinctApprovers(w);
    await adjudicate(w, true);
    assert.ok(w.lookupTable);
    if (w.operator) assert.equal(bal(w, ata(w.mint, w.operator)), 20_000n);
    if (w.referrer) assert.equal(bal(w, ata(w.mint, w.referrer)), 10_000n);
    paid(w, [0n, 10_000n, 30_000n][feeCount]);
  });
}

for (const exit of ["auto", "expire", "buyer"]) {
  test("budgeted two-fee hire with " + exit + " exit", async () => {
    const w = await world({ listed: true, bare: true });
    await listing(w);
    await hire(w);
    await publish(w, w.task, w.jobHash);
    await claim(w);
    await submit(w);
    if (exit === "auto") {
      warpSeconds(w.svm, 3600);
      await accept(w, { auto: true });
      paid(w, 30_000n);
    } else {
      await reject(w);
      await challenge(w);
      await adjudicate(w, exit === "expire" ? null : false);
      assert.equal(bal(w, w.B), BigInt(units) + (exit === "expire" ? 0n : bond));
      assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    }
  });
}

async function workerFiles(w) {
  const id = id32();
  w.dispute = derive("dispute", id);
  w.disputeBond = disputeBondPda(w.dispute);
  await tx(w, "initiate_dispute_worker", w.providerProg.methods
    .initiateDispute(arr(id), arr(w.taskId), arr(id32()), 1, uri64("agenc://evidence/"))
    .accounts({ dispute: w.dispute, task: w.task, agent: w.providerAgent,
      authorityRateLimit: derive("authority_rate_limit", w.workerAuthority), protocolConfig: w.protocolPda,
      initiatorClaim: w.claim, workerAgent: null, workerClaim: null, taskSubmission: w.submission,
      authority: w.workerAuthority, systemProgram, disputeBond: w.disputeBond }),
    w.provider, [...w.F, rw(w.W)]);
  assert.equal(bal(w, w.V), BigInt(units) + bond);
}

async function seatCrank(w) {
  const resolver = w.crank.publicKey;
  const entry = derive("dispute_resolver", resolver);
  expectOk(send(w.svm, await makeProgram(w.admin).methods.assignDisputeResolver(resolver)
    .accounts({ protocolConfig: w.protocolPda, disputeResolver: entry, authority: w.admin.publicKey, systemProgram })
    .remainingAccounts(w.testMultisig.remainingAccounts).instruction(), w.testMultisig.approvers), "seat resolver");
  return entry;
}

for (const outcome of ["cancel", "resolver", "multisig", "multisig_referrer", "resolver_referrer"]) {
  test("budgeted worker-filed collaborative dispute via " + outcome, async () => {
    const w = await world();
    if (outcome.endsWith("_referrer")) addReferral(w);
    await open(w, { workers: 2 });
    await claim(w);
    await submit(w);
    await workerFiles(w);
    const common = { ...disputeAccounts(w), taskValidationConfig: w.validation, disputeReferrer: w.referrer };
    if (outcome === "cancel") {
      await tx(w, "cancel_dispute_worker", w.providerProg.methods.cancelDispute()
        .accounts({ ...common, authority: w.workerAuthority, respondent: w.creator }),
        w.provider, [...w.F, rw(w.B), rw(w.W)], null, [rw(w.providerAgent), rw(w.validation)]);
      assert.equal(bal(w, w.B), bond);
      return;
    }
    const direct = outcome.startsWith("multisig");
    const { approvers, remainingAccounts } = direct ? await distinctApprovers(w)
      : { approvers: [w.crank], remainingAccounts: [] };
    const resolverAssignment = direct ? null : await seatCrank(w);
    await tx(w, "resolve_dispute_" + outcome, makeProgram(approvers[0]).methods
      .resolveDispute(true, arr(id32()), uri64("agenc://ruling/"))
      .accounts({ ...common, authority: approvers[0].publicKey, resolverAssignment, agentStats: agentStatsPda(w.providerAgent),
        treasuryTokenAccount: null, bondTreasury: w.admin.publicKey }), approvers, [rw(w.L), ...w.fees], null, remainingAccounts);
    assert.equal(!!w.lookupTable, direct || !!w.referrer);
    if (w.referrer) assert.equal(bal(w, w.fees[0].pubkey), 10_000n);
    assert.equal(bal(w, w.W), starting + BigInt(units) - (w.referrer ? 10_000n : 0n));
    assert.ok(isClosed(w.svm, w.disputeBond) && isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
  });
}

test("v0 cancellation includes all four workers and creator agent records", async () => {
  const w = await world();
  await open(w, { workers: 4 });
  const workers = [w];
  for (let i = 1; i < 4; ++i) workers.push(await addPeer(w));
  for (const p of workers) await claim(p);
  warpSeconds(w.svm, 604801);
  await cancel(w, workers, true);
  assert.ok(w.lookupTable);
  assert.equal(bal(w, w.B), BigInt(units) + 4n * deposit);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

test("v0 cancellation includes all four workers, the parent and creator agent records", async () => {
  const parent = await directTask(true);
  await tx(parent, "complete_task", parent.providerProg.methods.completeTask(arr(id32()), null)
    .accounts({ ...settlement(parent), authority: parent.workerAuthority, tokenEscrowAta: parent.V,
      workerTokenAccount: parent.W, treasuryTokenAccount: parent.T, rewardMint: parent.mint, tokenProgram: P }),
    parent.provider, [rw(parent.L)]);
  const { task, id, escrow, vault } = await dependentTask(parent, 4);
  const w = { ...parent, parent: parent.task, task, taskId: id, escrow, V: vault,
    L: ledger(task), F: custody(parent.mint, task), jobHash: id32(), taskJobSpec: derive("task_job_spec", task),
    hireRecord: derive("hire", task), claim: derive("claim", task, parent.providerAgent),
    creatorBond: derive("completion_bond", task, parent.creator),
    workerBond: derive("completion_bond", task, parent.workerAuthority) };
  await publish(w, w.task, w.jobHash);
  const workers = [w];
  for (let i = 1; i < 4; ++i) workers.push(await addPeer(w));
  for (const p of workers) await claim(p);
  warpSeconds(w.svm, 3601);
  const result = await cancel(w, workers, true);
  assert.ok(w.lookupTable);
  assert.equal(findEvents(result, "ClaimDepositSettled").length, 4);
  assert.equal(bal(w, w.B), BigInt(units) + 4n * deposit);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

test("budgeted orphan cleanup returns validation rent after compaction", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  await submit(w);
  await accept(w);
  await close(w);
  const before = rent(w, w.creator);
  const validationRent = rent(w, w.validation);
  assert.ok(validationRent > 0n);
  await tx(w, "reclaim_orphan_task_child", makeProgram(w.crank).methods.reclaimOrphanTaskChild()
    .accounts({ child: w.validation, parentTask: w.task, workerAgent: w.providerAgent,
      rentRecipient: w.creator, authority: w.crank.publicKey }), w.crank);
  assert.equal(rent(w, w.creator) - before, validationRent);
  assert.ok(isClosed(w.svm, w.validation));
});

test("size retained validation and terminal cleanup wires without opening excluded task modes", async () => {
  const w = await world();
  const validator = await addPeer(w);
  const reviewer = validator.workerAuthority;
  const methods = validator.providerProg.methods;
  const validation = await methods.validateTaskResult(true).accounts({
    ...settlement(w), reviewer, taskAttestorConfig: null, validatorAgent: validator.providerAgent,
    taskValidationVote: derive("task_validation_vote", w.submission, reviewer),
    tokenEscrowAta: w.V, workerTokenAccount: w.W, treasuryTokenAccount: w.T, rewardMint: w.mint, tokenProgram: P,
  }).remainingAccounts([rw(w.L)]).instruction();
  const terminal = await methods.reclaimTerminalClaim().accounts({
    ...review(w), authority: reviewer, worker: w.providerAgent, treasury: w.admin.publicKey,
    rentRecipient: w.workerAuthority, creator: w.creator,
  }).remainingAccounts([...w.F, rw(w.B), rw(w.W)]).instruction();
  for (const [label, ix] of [["validate_task_result", validation], ["reclaim_terminal_claim", terminal]]) {
    measureOnly(w, label, ix, [validator.provider]);
  }
});

for (const exit of ["partial completion", "expiry", "slash"]) {
  test("growth rent clears independently during " + exit, async () => {
    const w = await world();
    await create(w, { workers: exit === "partial completion" ? 2 : 1 });
    await publish(w, w.task, w.jobHash);
    const { peer } = await deferredRelease({ ...w, validation: null });
    const base = rent(w, w.L);
    const before = rent(w, w.workerAuthority);
    await claim(w);
    const topup = rent(w, w.L) - base;
    assert.ok(topup > 0n);
    freeze(w, w.mint, peer.W, false);
    await withdraw(w, peer.workerAuthority);
    let fees = singleSignerFee;
    if (exit === "partial completion") {
      await tx(w, "complete_task", w.providerProg.methods.completeTask(arr(id32()), blank(64, 7))
        .accounts({ ...settlement(w), authority: w.workerAuthority, tokenEscrowAta: w.V,
          workerTokenAccount: w.W, treasuryTokenAccount: w.T, rewardMint: w.mint, tokenProgram: P }),
        w.provider, [rw(w.L)]);
      fees += singleSignerFee;
      assert.equal(rent(w, w.L), base);
      assert.equal(bal(w, w.V), BigInt(units / 2));
    } else {
      await file(w, 0);
      const common = disputeAccounts(w);
      if (exit === "expiry") {
        warpSeconds(w.svm, 900000);
        await tx(w, "expire_dispute", makeProgram(w.crank).methods.expireDispute()
          .accounts({ ...common, authority: w.crank.publicKey }), w.crank, [rw(w.L)]);
      } else {
        const { approvers, remainingAccounts } = await distinctApprovers(w);
        await tx(w, "resolve_dispute_multisig_refund", makeProgram(w.crank).methods
          .resolveDispute(true, arr(id32()), uri64("agenc://ruling/"))
          .accounts({ ...common, authority: w.crank.publicKey, resolverAssignment: null,
            agentStats: agentStatsPda(w.providerAgent), treasuryTokenAccount: null, bondTreasury: w.admin.publicKey }),
          approvers, [rw(w.L)], null, remainingAccounts);
        assert.ok(w.lookupTable);
        assert.equal(rent(w, w.L), base + topup);
        await tx(w, "apply_dispute_slash", makeProgram(w.crank).methods.applyDisputeSlash()
          .accounts({ ...common, workerAgent: w.providerAgent, workerAuthority: w.workerAuthority, treasury: w.admin.publicKey,
            authority: w.crank.publicKey, treasuryTokenAccount: w.T }), w.crank, [rw(w.L), rw(w.W)]);
        assert.equal(bal(w, w.T), 1_000_000n);
      }
      assert.equal(bal(w, w.W), starting);
      assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    }
    assert.equal(rent(w, w.workerAuthority), before - rent(w, agentStatsPda(w.providerAgent)) - rent(w, w.claim) - fees);
  });
}
