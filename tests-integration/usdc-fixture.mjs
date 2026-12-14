// Shared LiteSVM transactions for the SOL comparison and the token contract tests.
import assert from "node:assert/strict";
import { basename } from "node:path";
import { beforeEach } from "node:test";
import anchor from "@coral-xyz/anchor";
import { budgetedPacket, sendBudgeted, singleSignerFee } from "./token-packets.mjs";
import { arr, id32, Keypair, SystemProgram, TOKEN_PROGRAM_ID as P, ASSOCIATED_TOKEN_PROGRAM_ID as X,
  makeProgram, freshWorld, configureTestMultisig, send, PID, expectFail, expectOk, isClosed,
  findEvents, tokenAmount, agentStatsPda, creatorStatsPda, disputeBondPda, moderationBlockPda,
  listingModV2Pda, warpSeconds, setSurfaceRevision, IDL } from "./harness.mjs";
import { ro, rw, derive, ata, entry, ledger, custody, claimPrefix, amount, makeMint, govern,
  fund, publish } from "./token-task-fixture.mjs";

if (process.env.AGENC_USDC_CU) {
  beforeEach(t => console.log("CASE", JSON.stringify({ file: basename(process.argv[1]), name: t.name })));
}

export const systemProgram = SystemProgram.programId;
export const units = 2_000_000;
export const starting = 1_000_000n;
export const deposit = 300_000n;
export const bond = 600_000n;
export const rent = (w, address) => BigInt(w.svm.getBalance(address) ?? 0);
export const bal = (w, address) => tokenAmount(w.svm, address);
export const blank = (n, v) => arr(Buffer.alloc(n, v));
export const commitment = () => arr(Buffer.concat([id32(), Buffer.alloc(32)]));

export function measure(w, label, result) {
  const meta = expectOk(result, label);
  if (process.env.AGENC_USDC_CU) {
    console.log("CU", w.mint ? "USDC" : "SOL", label, String(meta.computeUnitsConsumed()));
  }
  return meta;
}

export async function tx(w, label, builder, payer, prefix = [], expected = null, owners = []) {
  const ix = await builder.remainingAccounts([...(w.mint ? prefix : []), ...owners]).instruction();
  return sendChecked(w, label, ix, payer, expected);
}

// A rejected instruction may charge the transaction fee. Even account creation,
// ATA transfers and rent already paid earlier in that instruction must roll back.
function assertRollback(w, ix, signers, label, expected) {
  const { packet, legacy, v0 } = budgetedPacket(w, label, ix, signers);
  const message = packet.message;
  const keys = packet.version === 0
    ? message.getAccountKeys({ addressLookupTableAccounts: [w.lookupTable] })
    : message.getAccountKeys();
  const writable = [];
  for (let i = 0; i < keys.length; ++i) {
    if (message.isAccountWritable(i)) writable.push(keys.get(i));
  }
  const lookupWrites = message.addressTableLookups.flatMap(table => table.writableIndexes);
  if (packet.version === 0 && ix.keys.some(meta => meta.isWritable && meta.pubkey.equals(w.T))) {
    assert.ok(lookupWrites.includes(5), "treasury ATA must be checked as a loaded writable account");
  }
  for (const index of lookupWrites) {
    assert.ok(writable.some(key => key.equals(w.lookupTable.state.addresses[index])));
  }
  const before = writable.map(key => w.svm.getAccount(key));
  const result = w.svm.sendTransaction(packet);
  expectFail(result, expected, label);
  const failure = result.err();
  assert.equal(failure.index, message.compiledInstructions.length - 1, label);
  const failedIx = message.compiledInstructions[failure.index];
  assert.ok(keys.get(failedIx.programIdIndex).equals(PID));
  assert.deepEqual(Buffer.from(failedIx.data), ix.data);
  const instruction = IDL.instructions.find(item => ix.data.subarray(0, 8).equals(Buffer.from(item.discriminator)));
  assert.ok(instruction);
  const logs = result.meta().logs();
  let code;
  const spl = expected === "insufficient funds";
  if (spl) {
    code = 1;
    assert.ok(logs.includes("Program log: Error: insufficient funds"));
    assert.ok(logs.includes(`Program ${P} failed: custom program error: 0x1`));
    if (process.env.AGENC_USDC_CU) console.log("SPL_FAILURE", label, JSON.stringify(logs));
  } else {
    code = IDL.errors.find(e => e.name === expected)?.code ?? anchor.LangErrorCode[expected];
    assert.ok(Number.isInteger(code), `unmapped error ${expected}`);
    const error = logs.findLast(line => line.includes("Error Code: "));
    assert.ok(error?.includes(`Error Code: ${expected}. Error Number: ${code}.`), error);
  }
  assert.equal(failure.err().code, code, label);
  assert.ok(logs.includes(`Program ${PID} failed: custom program error: 0x${code.toString(16)}`));
  const fee = Number(singleSignerFee) * message.header.numRequiredSignatures;
  assert.ok(writable[0].equals(signers[0].publicKey));
  for (const [i, key] of writable.entries()) {
    const account = before[i];
    if (i === 0) account.lamports -= fee;
    assert.deepEqual(w.svm.getAccount(key), account, `${label} changed ${key} on ${expected}`);
  }
  if (process.env.AGENC_USDC_CU) {
    console.log("ROLLBACK", JSON.stringify({ file: basename(process.argv[1]), label, instruction: instruction.name,
      index: failure.index, program: String(spl ? P : PID), code, expected, writable: writable.length,
      lookupWrites: lookupWrites.length, fee, legacy, v0 }));
  }
}

export function sendChecked(w, label, ix, payer, expected = null) {
  w.svm.expireBlockhash();
  const signers = Array.isArray(payer) ? payer : [payer];
  if (expected) return assertRollback(w, ix, signers, label, expected);
  const result = w.mint ? sendBudgeted(w, label, ix, signers) : send(w.svm, ix, signers);
  return measure(w, label, result);
}

export async function world({
  token = true, enable = true, listed = false, bare = false, workerFunds = starting, registrationStake,
} = {}) {
  const w = await freshWorld({ moderationEnabled: true, compareSol: !token, registrationStake });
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
    if (enable) measure(w, "set_reward_mint", await govern(w, mint));
    w.B = fund(w, mint, w.buyer, units);
    w.W = ata(mint, workerAuthority);
    if (!listed) fund(w, mint, w.provider, workerFunds);
    w.V = ata(mint, escrow);
    w.T = ata(mint, w.admin.publicKey);
    w.F = custody(mint, task);
  }
  return w;
}

export function nextTask(w) {
  const taskId = id32();
  const task = derive("task", w.creator, taskId);
  const escrow = derive("escrow", task);
  const claim = derive("claim", task, w.providerAgent);
  return { ...w, taskId, task, escrow, V: ata(w.mint, escrow), L: ledger(task),
    claim, submission: derive("task_submission", claim), F: custody(w.mint, task),
    taskJobSpec: derive("task_job_spec", task), validation: derive("task_validation", task),
    hireRecord: derive("hire", task), jobHash: id32(),
    creatorBond: derive("completion_bond", task, w.creator),
    workerBond: derive("completion_bond", task, w.workerAuthority) };
}

export function create(w, {
  policy, reward = w.reward, mint = w.mint, vault = w.V, expected, workers = 1,
  type = workers === 1 ? 0 : 1, constraint = null, referrerBps = 0, authority = w.buyer,
  description = commitment(), tokenProgram = mint && P, associatedTokenProgram = mint && X,
} = {}) {
  const now = Number(w.svm.getClock().unixTimestamp);
  return tx(w, "create_task", w.buyerProg.methods
    .createTask(arr(w.taskId), amount(1), description, amount(reward), workers, amount(now + 604800),
      type, constraint, 0, w.mint, w.referrer, referrerBps)
    .accounts({ task: w.task, escrow: w.escrow, protocolConfig: w.protocolPda, creatorAgent: w.buyerAgent,
      authorityRateLimit: derive("authority_rate_limit", authority.publicKey), authority: authority.publicKey,
      creator: w.creator, systemProgram, rewardMint: mint, creatorTokenAccount: w.B, tokenEscrowAta: vault,
      tokenProgram, associatedTokenProgram }),
    authority === w.buyer ? w.buyer : [w.buyer, authority], mint ? [ro(policy ?? entry(w.mint)), rw(w.L)] : [], expected);
}

export async function open(w, opts) {
  await create(w, opts);
  await tx(w, "configure_task_validation", w.buyerProg.methods.configureTaskValidation(1, amount(3600), 0, null)
    .accounts({ task: w.task, taskValidationConfig: w.validation, taskAttestorConfig: derive("task_attestor", w.task),
      protocolConfig: w.protocolPda, hireRecord: w.hireRecord, creator: w.creator, systemProgram }), w.buyer);
  const { moderation, publication } = await publish(w, w.task, w.jobHash);
  measure(w, "record_task_moderation", moderation);
  measure(w, "set_task_job_spec", publication);
}

export function claim(w, {
  source, expected, prefix = w.mint ? claimPrefix(w.mint, w.task, w.workerAuthority) : [],
} = {}) {
  if (source) prefix = prefix.with(5, rw(source));
  return tx(w, w.listing ? "claim_hire" : "claim_task_with_job_spec", w.providerProg.methods.claimTaskWithJobSpec()
    .accounts({ task: w.task, taskJobSpec: w.taskJobSpec, hireRecord: w.hireRecord, legacyListing: null,
      moderationBlock: moderationBlockPda(w.jobHash)[0], claim: w.claim, protocolConfig: w.protocolPda,
      worker: w.providerAgent, authority: w.workerAuthority, systemProgram, workerStats: agentStatsPda(w.providerAgent) }),
    w.provider, prefix, expected, w.parent ? [ro(w.parent)] : []);
}

// Another independently registered worker on the same task.
export async function addPeer(w, balance = deposit) {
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

export function review(w) {
  return { task: w.task, claim: w.claim, taskValidationConfig: w.validation, taskSubmission: w.submission,
    protocolConfig: w.protocolPda };
}

export function submit(w, expected) {
  const label = isClosed(w.svm, w.submission) ? "submit_task_result" : "resubmit_task_result";
  return tx(w, label, w.providerProg.methods.submitTaskResult(arr(id32()), blank(64, 7))
    .accounts({ ...review(w), worker: w.providerAgent, authority: w.workerAuthority, systemProgram }),
    w.provider, [...w.F, rw(w.W)], expected);
}

export function settlement(w) {
  return { ...review(w), escrow: w.escrow, worker: w.providerAgent, treasury: w.admin.publicKey,
    creator: w.creator, workerAuthority: w.workerAuthority, hireRecord: w.hireRecord, operator: w.operator,
    referrer: w.referrer, creatorCompletionBond: w.creatorBond, workerCompletionBond: w.workerBond,
    workerStats: agentStatsPda(w.providerAgent), creatorStats: creatorStatsPda(w.creator), systemProgram };
}

export function complete(w, expected) {
  return tx(w, "complete_task", w.providerProg.methods.completeTask(arr(id32()), null).accounts({
    ...settlement(w), authority: w.workerAuthority, tokenEscrowAta: w.V, workerTokenAccount: w.W,
    treasuryTokenAccount: w.T, rewardMint: w.mint, tokenProgram: P,
  }), w.provider, [rw(w.L)], expected);
}

export function accept(w, { auto = false, payee = w.W, expected, fees = w.fees } = {}) {
  const actor = auto ? w.crank : w.buyer;
  const builder = auto ? makeProgram(actor).methods.autoAcceptTaskResult() : w.buyerProg.methods.acceptTaskResult();
  const label = (auto ? "auto_" : "") + (w.listing ? "accept_with_fees" : "accept_task_result");
  return tx(w, label,
    builder.accounts({ ...settlement(w), authority: actor.publicKey, tokenEscrowAta: w.V,
      workerTokenAccount: payee, treasuryTokenAccount: w.T, rewardMint: w.mint, tokenProgram: w.mint && P }),
    actor, [rw(w.L), ...fees], expected);
}

export async function close(w, { expected, escrow = w.mint ? w.escrow : null } = {}) {
  const taskJobSpec = isClosed(w.svm, w.taskJobSpec) ? null : w.taskJobSpec;
  await tx(w, "close_task", w.buyerProg.methods.closeTask().accounts({ task: w.task, taskJobSpec,
    escrow, hireRecord: w.hireRecord, listing: w.listing,
    creatorCompletionBond: w.creatorBond, workerCompletionBond: null, authority: w.creator, protocolConfig: null }),
    w.buyer, [], expected);
  if (!expected) assert.equal(w.svm.getAccount(w.task).data.length, 56);
}

export function expire(w, expected, payer = w.crank) {
  return tx(w, "expire_claim", makeProgram(payer).methods.expireClaim().accounts({
    ...review(w), worker: w.providerAgent, systemProgram, workerCompletionBond: w.workerBond,
    authority: payer.publicKey, escrow: w.escrow, rentRecipient: w.workerAuthority,
    bondCreator: w.creator, agentStats: agentStatsPda(w.providerAgent), treasury: w.admin.publicKey,
    creatorStats: null,
  }), payer, [...w.F, rw(w.B), rw(w.W)], expected, w.parent ? [ro(w.parent)] : []);
}

export function cancel(w, workers = [], expected) {
  const label = workers.length > 1 ? "cancel_task_multi" : workers.length ? "cancel_task_no_show" : "cancel_task";
  return tx(w, label, w.buyerProg.methods.cancelTask().accounts({ task: w.task, escrow: w.escrow,
    authority: w.creator, protocolConfig: w.protocolPda, systemProgram, tokenEscrowAta: w.V, creatorTokenAccount: w.B,
    rewardMint: w.mint, tokenProgram: w.mint && P, creatorCompletionBond: w.creatorBond,
    workerCompletionBond: w.workerBond, workerBondAuthority: w.workerAuthority,
    creatorAgent: null, agentStats: null, treasury: null, creatorStats: creatorStatsPda(w.creator) }), w.buyer,
    [rw(w.L), ...workers.map(p => rw(p.W))], expected,
    [...(w.parent ? [ro(w.parent)] : []),
      ...workers.flatMap(p => [rw(p.claim), rw(p.providerAgent), rw(p.workerAuthority)])]);
}

export function reject(w, expected) {
  return tx(w, "reject_and_freeze", w.buyerProg.methods.rejectAndFreeze(arr(id32()))
    .accounts({ ...review(w), creator: w.creator, agentStats: agentStatsPda(w.providerAgent),
      creatorStats: creatorStatsPda(w.creator), systemProgram }), w.buyer, [], expected);
}

export function challenge(w, { source = w.W, expected } = {}) {
  return tx(w, "dispute_rejection", w.providerProg.methods.disputeRejection(arr(id32()), "agenc://evidence/1")
    .accounts({ ...review(w), worker: w.providerAgent, disputeBond: disputeBondPda(w.task),
      creatorStats: creatorStatsPda(w.creator), authority: w.workerAuthority, systemProgram }),
    w.provider, [...w.F, rw(source)], expected);
}

export async function adjudicate(w, ruling, filed = true, { expected, advance = true, votes = 2 } = {}) {
  const expired = ruling === null;
  const prefix = [...w.F, rw(w.B), rw(w.W), rw(w.T), ...w.fees];
  const accounts = { ...settlement(w), disputeBond: disputeBondPda(w.task) };
  if (expired) {
    if (advance) warpSeconds(w.svm, 3 * 86400 + 1);
    return tx(w, filed ? "expire_reject_frozen_filed" : "expire_reject_frozen",
      makeProgram(w.crank).methods.expireRejectFrozen().accounts({ ...accounts, authority: w.crank.publicKey }),
      w.crank, prefix, expected);
  }
  const approvals = await configureTestMultisig(w);
  const label = ruling ? "resolve_reject_frozen_worker" : "resolve_reject_frozen_buyer";
  return tx(w, w.listing ? label + "_with_fees" : label,
    makeProgram(w.admin).methods.resolveRejectFrozen(ruling, arr(id32()), "agenc://ruling/1")
      .accounts({ ...accounts, authority: w.admin.publicKey }),
    approvals.approvers.slice(0, votes), prefix, expected, approvals.remainingAccounts.slice(0, votes));
}

export async function withdraw(w, wallet, expected = null, { writable = true, ...accounts } = {}) {
  const ix = await makeProgram(w.crank).methods.withdrawTokenCredit().accounts({
    ledger: w.L, escrow: w.escrow, tokenEscrowAta: w.V, rewardMint: w.mint,
    recipient: wallet, recipientTokenAccount: ata(w.mint, wallet), creator: w.creator, tokenProgram: P, ...accounts,
  }).instruction();
  assert.ok(ix.keys[4].pubkey.equals(wallet) && !ix.keys[4].isSigner);
  ix.keys[4].isWritable = writable;
  return sendChecked(w, "withdraw_token_credit", ix, w.crank, expected);
}

export async function listing(w, {
  prepareFees = true, price = w.reward, operatorBps = 100, capacity = 2, expected,
} = {}) {
  const listingId = id32();
  w.listing = derive("service_listing", w.providerAgent, listingId);
  w.specHash = id32();
  const operator = Keypair.generate();
  const referrer = Keypair.generate();
  w.operator = operator.publicKey;
  w.referrer = referrer.publicKey;
  w.fees = [];
  for (const owner of [operator, referrer]) {
    w.svm.airdrop(owner.publicKey, 1_000_000_000n);
    if (w.mint) w.fees.push(rw(prepareFees ? fund(w, w.mint, owner, 0) : ata(w.mint, owner.publicKey)));
  }
  await tx(w, "create_service_listing", w.providerProg.methods
    .createServiceListing(arr(listingId), blank(32, 1), blank(32, 2), blank(64, 3), arr(w.specHash),
      "agenc://job-spec/sha256/usdc", amount(price), w.mint, amount(1), amount(3600), capacity, w.operator, operatorBps)
    .accounts({ listing: w.listing, providerAgent: w.providerAgent, protocolConfig: w.protocolPda,
      authority: w.workerAuthority, systemProgram }), w.provider,
    w.mint ? [ro(entry(w.mint)), ro(w.mint), rw(w.W), ro(P), ro(X)] : [], expected);
  if (expected) return;
  if (w.mint) {
    assert.equal(bal(w, w.W), 0n, "provider ATA created by listing");
    fund(w, w.mint, w.provider, starting);
  }
  w.listingMod = listingModV2Pda(w.listing, w.specHash, w.modAuth.publicKey)[0];
  await tx(w, "record_listing_moderation", makeProgram(w.modAuth).methods
    .recordListingModeration(arr(w.specHash), 0, 0, amount(0), arr(id32()), arr(id32()), amount(0))
    .accounts({ moderationConfig: w.modCfg, listing: w.listing, listingModeration: w.listingMod,
      moderator: w.modAuth.publicKey, moderationAttestor: null, systemProgram }), w.modAuth);
  return [operator, referrer];
}

export function hire(w, expected = null, { price = w.reward, version = 1, referrerBps = 50 } = {}) {
  const method = w.bare ? "hireFromListingHumanless" : "hireFromListing";
  return tx(w, w.bare ? "hire_from_listing_humanless" : "hire_from_listing",
    w.buyerProg.methods[method](arr(w.taskId), amount(price), amount(version), amount(3600),
      w.referrer, referrerBps, w.modAuth.publicKey, arr(w.jobHash))
      .accounts({ task: w.task, escrow: w.escrow, hireRecord: w.hireRecord, taskValidationConfig: w.validation,
        listing: w.listing, providerAgent: w.providerAgent, protocolConfig: w.protocolPda,
        moderationConfig: w.modCfg, listingModeration: w.listingMod, moderationAttestor: null,
        moderationBlock: moderationBlockPda(w.specHash)[0], creatorAgent: w.buyerAgent,
        authorityRateLimit: w.rateLimit, authority: w.creator, creator: w.creator, systemProgram }),
    w.buyer, w.mint ? [ro(entry(w.mint)), rw(w.L), ro(w.mint), rw(w.B), rw(w.V), ro(P), ro(X)] : [], expected);
}

export function paid(w, fees = 0n) {
  const treasury = bal(w, w.T);
  assert.equal(treasury, BigInt(units / 100));
  assert.equal(bal(w, w.W), starting + BigInt(units) - treasury - fees);
  assert.equal(bal(w, w.B), 0n);
  assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
}

export async function directTask(token) {
  const w = await world({ token });
  await create(w);
  await publish(w, w.task, w.jobHash);
  await claim(w);
  return w;
}

export async function file(w, resolution, held = deposit, expected) {
  if (w.mint) fund(w, w.mint, w.buyer, bond);
  const id = id32();
  w.dispute = derive("dispute", id);
  w.disputeBond = disputeBondPda(w.dispute);
  const result = await tx(w, "initiate_dispute", w.buyerProg.methods
    .initiateDispute(arr(id), arr(w.taskId), arr(id32()), resolution, "buyer evidence")
    .accounts({ dispute: w.dispute, task: w.task, agent: w.buyerAgent, authorityRateLimit: w.rateLimit,
      protocolConfig: w.protocolPda, initiatorClaim: null, workerAgent: w.providerAgent, workerClaim: w.claim,
      taskSubmission: null, authority: w.creator, systemProgram, disputeBond: w.disputeBond }),
    w.buyer, [...w.F, rw(w.B)], expected);
  if (w.mint && !expected) assert.equal(bal(w, w.V), BigInt(w.reward) + held + bond);
  return result;
}

export function disputeAccounts(w) {
  return { dispute: w.dispute, task: w.task, escrow: w.escrow, protocolConfig: w.protocolPda, creator: w.creator,
    workerClaim: w.claim, worker: w.providerAgent, workerWallet: w.workerAuthority,
    hireRecord: w.hireRecord, disputeOperator: null, disputeReferrer: null, tokenEscrowAta: w.V,
    creatorTokenAccount: w.B, workerTokenAccountAta: w.W, rewardMint: w.mint, tokenProgram: w.mint && P,
    creatorCompletionBond: w.creatorBond, workerCompletionBond: w.workerBond, taskSubmission: w.submission,
    taskValidationConfig: null, disputeBond: w.disputeBond, workerStats: agentStatsPda(w.providerAgent),
    creatorStats: creatorStatsPda(w.creator), systemProgram };
}

export function release(w, label, expected) {
  return tx(w, label, w.providerProg.methods.releaseClaim().accounts({ ...review(w),
    worker: w.providerAgent, systemProgram, workerCompletionBond: w.workerBond, creator: w.creator,
    workerStats: agentStatsPda(w.providerAgent), authority: w.workerAuthority }),
    w.provider, [...w.F, rw(w.B), rw(w.W)], expected);
}

export const asUnits = value => value.toArrayLike(Buffer, "le", 8).readBigUInt64LE();
export const rentFloor = (w, key) => w.svm.minimumBalanceForRentExemption(BigInt(w.svm.getAccount(key).data.length));

export function onlyEvent(result, name) {
  const events = findEvents(result, name);
  assert.equal(events.length, 1, name);
  return events[0];
}

export async function workerFiles(w, resolution, expected) {
  const id = id32();
  w.dispute = derive("dispute", id);
  w.disputeBond = disputeBondPda(w.dispute);
  return tx(w, "initiate_dispute_worker", w.providerProg.methods
    .initiateDispute(arr(id), arr(w.taskId), arr(id32()), resolution, "worker evidence")
    .accounts({ dispute: w.dispute, task: w.task, agent: w.providerAgent,
      authorityRateLimit: derive("authority_rate_limit", w.workerAuthority), protocolConfig: w.protocolPda,
      initiatorClaim: w.claim, workerAgent: null, workerClaim: null, taskSubmission: w.submission,
      authority: w.workerAuthority, systemProgram, disputeBond: w.disputeBond }),
    w.provider, [...w.F, rw(w.W)], expected);
}
