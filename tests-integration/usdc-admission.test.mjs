// Fixed decisions D1-D4. Amounts in mint base units. SOL deltas include the local signature fee.
import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import {
  arr, id32, PID, TOKEN_PROGRAM_ID as P, decode, isClosed, disputeBondPda, sendMany, expectOk,
  createAssociatedTokenAccountInstruction, createMintToInstruction, getAssociatedTokenAddressSync,
} from "./harness.mjs";
import { amount, rw, ata, entry, derive, fund, govern, makeMint, policyIx, publish } from "./token-task-fixture.mjs";
import {
  world, create, open, addPeer, settlement, claim, submit, reject, challenge, adjudicate, cancel, close,
  sendChecked, onlyEvent, rent, rentFloor, bal, asUnits, units, deposit, bond, systemProgram, tx, accept,
} from "./usdc-fixture.mjs";

const u64Max = (1n << 64n) - 1n;
const reward = BigInt(units);

function checkAta(w, address, owner, expected) {
  const account = w.svm.getAccount(address);
  assert.ok(address.equals(ata(w.mint, owner)));
  assert.ok(account.owner.equals(P));
  assert.equal(account.data.length, 165);
  assert.ok(new PublicKey(account.data.subarray(0, 32)).equals(w.mint));
  assert.ok(new PublicKey(account.data.subarray(32, 64)).equals(owner));
  assert.equal(bal(w, address), expected);
}

function checkPolicy(w, enabled, floors) {
  const key = entry(w.mint);
  const account = w.svm.getAccount(key);
  assert.ok(account.owner.equals(PID));
  assert.equal(account.data.length, 67);
  const data = decode(w.svm, "RewardMint", key);
  assert.ok(data.mint.equals(w.mint));
  assert.equal(data.decimals, 6);
  assert.equal(data.bump, PublicKey.findProgramAddressSync([Buffer.from("reward_mint"), w.mint.toBuffer()], PID)[1]);
  assert.equal(data.enabled, enabled);
  assert.deepEqual([data.min_reward, data.min_deposit, data.min_bond].map(asUnits), floors);
  checkAta(w, w.T, w.admin.publicKey, 0n);
}

async function refusedPolicy(w, options, expected) {
  const ix = await policyIx(w, w.mint, options);
  sendChecked(w, "set_reward_mint", ix, w.testMultisig.approvers.slice(0, options.votes), expected);
}

test("G1 mint add, update, disable and re-enable require two owner approvals", async () => {
  const w = await world({ enable: false });
  const first = [1_000_000n, deposit, bond];
  const next = [1_100_000n, 340_001n, 620_002n];
  for (const [action, options, floors] of [
    ["add", { floors: first }, first],
    ["update", { floors: next }, next],
    ["disable", { enabled: false }, next],
    ["restore", { floors: first }, first],
  ]) {
    await refusedPolicy(w, { ...options, votes: 1 }, "MultisigNotEnoughSigners");
    const before = rent(w, w.admin.publicKey);
    const event = onlyEvent(await govern(w, w.mint, options), "RewardMintUpdated");
    const enabled = action !== "disable";
    assert.equal(event.enabled, enabled);
    assert.ok(event.mint.equals(w.mint));
    assert.deepEqual([event.min_reward, event.min_deposit, event.min_bond].map(asUnits), floors);
    checkPolicy(w, enabled, floors);
    const cost = action === "add" ? rentFloor(w, entry(w.mint)) + rentFloor(w, w.T) : 0n;
    assert.equal(before - rent(w, w.admin.publicKey), 10_000n + cost);
  }
  assert.equal(bal(w, w.B), reward);
});

test("G2 zero floors and malformed removal leave mint terms intact", async () => {
  const w = await world({ enable: false });
  await refusedPolicy(w, { enabled: false }, "RewardMintNotAllowed");
  assert.ok(isClosed(w.svm, entry(w.mint)) && isClosed(w.svm, w.T));
  const terms = [1_000_000n, deposit, bond];
  await govern(w, w.mint);
  for (let i = 0; i < 3; i++) {
    await refusedPolicy(w, { floors: terms.with(i, 0n) }, "InvalidInput");
    await refusedPolicy(w, { enabled: false, floors: [0, 0, 0].with(i, 1) }, "InvalidInput");
  }
  checkPolicy(w, true, terms);
  await govern(w, w.mint, { enabled: false });
  await refusedPolicy(w, { enabled: false }, "RewardMintNotAllowed");
  checkPolicy(w, false, terms);
});

test("G3 Token-2022 mint and ATA are ineligible while a classic freezable mint is eligible", async () => {
  const w = await world({ enable: false });
  const program = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  const unsupported = await makeMint(w, program);
  assert.ok(w.svm.getAccount(unsupported).owner.equals(program));
  sendChecked(w, "set_reward_mint", await policyIx(w, unsupported), w.testMultisig.approvers,
    "AccountOwnedByWrongProgram");
  assert.ok(isClosed(w.svm, entry(unsupported)));
  await govern(w, w.mint);
  checkPolicy(w, true, [1_000_000n, deposit, bond]);
  // Use LiteSVM's Token-2022 processor for the wallet's other currency.
  const second = getAssociatedTokenAddressSync(unsupported, w.workerAuthority, false, program);
  expectOk(sendMany(w.svm, [
    createAssociatedTokenAccountInstruction(w.workerAuthority, second, w.workerAuthority, unsupported, program),
    createMintToInstruction(unsupported, second, w.admin.publicKey, deposit, [], program),
  ], [w.provider, w.admin]), "prepare second currency");
  assert.ok(w.svm.getAccount(second).owner.equals(program));
  await open(w);
  await claim(w, { source: second, expected: "InvalidTokenEscrow" });
  await claim(w);
  assert.equal(bal(w, second), deposit);
  assert.equal(bal(w, w.V), reward + deposit);
  await submit(w);
  await accept(w);
  assert.equal(bal(w, second), deposit);
  assert.equal(bal(w, w.W), 2_980_000n);
  await close(w);
});

test("A1 creator funds exactly the minimum, vault and task records in distinct currencies", async () => {
  const w = await world();
  await create(w, { reward: 0, expected: "InvalidReward" });
  await create(w, { mint: null, expected: "MissingTokenAccounts" });
  await create(w, { reward: 999_999, expected: "RewardTooSmall" });
  await create(w, { type: 2, workers: 2, expected: "ContestSolRewardOnly" });
  await create(w, { type: 3, expected: "BidTaskSolOnly" });
  await create(w, { constraint: arr(id32()), expected: "PrivateTaskCreationDisabled" });
  const before = rent(w, w.creator);
  const principal = 1_000_000n;
  const event = onlyEvent(await create(w, { reward: principal }), "TaskCreated");
  assert.ok(event.reward_mint.equals(w.mint));
  assert.equal(asUnits(event.reward_amount), principal);
  const task = decode(w.svm, "Task", w.task);
  const escrow = decode(w.svm, "TaskEscrow", w.escrow);
  const state = decode(w.svm, "TokenLedger", w.L);
  assert.ok(task.creator.equals(w.creator) && task.reward_mint.equals(w.mint));
  assert.ok(task.escrow.equals(derive("escrow", w.task)) && escrow.task.equals(w.task));
  assert.equal(asUnits(escrow.amount), principal);
  assert.equal(asUnits(escrow.distributed), 0n);
  assert.ok(w.L.equals(derive("token_ledger", w.task)));
  assert.ok(w.svm.getAccount(w.L).owner.equals(PID));
  assert.equal(w.svm.getAccount(w.L).data.length, 861);
  assert.ok(state.task.equals(w.task) && state.creator.equals(w.creator) && state.mint.equals(w.mint));
  assert.deepEqual([asUnits(state.deposit), asUnits(state.bond)], [deposit, bond]);
  assert.deepEqual(state.deposits, Array(4).fill(PublicKey.default));
  assert.deepEqual(state.deposit_rent.map(asUnits), Array(4).fill(0n));
  assert.deepEqual(state.credits, []);
  assert.equal(state.sealed, false);
  checkAta(w, w.B, w.creator, reward - principal);
  checkAta(w, w.V, w.escrow, principal);
  let cost = 5_000n;
  for (const key of [w.task, w.escrow, w.rateLimit, w.V, w.L]) {
    assert.equal(rent(w, key), rentFloor(w, key));
    cost += rent(w, key);
  }
  assert.equal(before - rent(w, w.creator), cost);
  await cancel(w);
  checkAta(w, w.B, w.creator, reward);
  await close(w);
});

test("A2 a one-unit shortfall in reward, claim or bond cannot be paid in SOL", async () => {
  const gross = 10_000_019n;
  const due = gross / 10n;
  const w = await world();
  fund(w, w.mint, w.buyer, gross - reward - 1n);
  assert.equal(bal(w, w.B), gross - 1n);
  await create(w, { reward: gross, expected: "insufficient funds" });
  fund(w, w.mint, w.buyer, 1);
  // Make both parties' obligations differ from the default floors.
  await govern(w, w.mint, { floors: [1_000_000n, deposit, due + 1n] });
  await open(w, { reward: gross });
  assert.equal(bal(w, w.V), gross);
  assert.equal(bal(w, w.W), due - 1n);
  await claim(w, { expected: "insufficient funds" });
  fund(w, w.mint, w.provider, 1);
  await claim(w);
  assert.equal(bal(w, w.W), 0n);
  assert.equal(bal(w, w.V), gross + due);
  await submit(w);
  await reject(w);
  assert.equal(bal(w, w.W), due);
  await challenge(w, { expected: "insufficient funds" });
  fund(w, w.mint, w.provider, 1);
  await challenge(w);
  assert.equal(bal(w, w.W), 0n);
  assert.equal(bal(w, w.V), gross + due + 1n);
  await adjudicate(w, false);
  assert.equal(bal(w, w.B), gross + due + 1n);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
  await close(w);
});

test("A3 u64 maximum principal returns intact on cancellation", async () => {
  const w = await world({ workerFunds: 0n });
  fund(w, w.mint, w.buyer, u64Max - reward);
  await create(w, { reward: u64Max });
  assert.equal(bal(w, w.B), 0n);
  assert.equal(bal(w, w.V), u64Max);
  assert.equal(asUnits(decode(w.svm, "TaskEscrow", w.escrow).amount), u64Max);
  await cancel(w);
  assert.equal(bal(w, w.B), u64Max);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
  await close(w);
});

test("A4 largest reward plus ten percent fits during claim and rejection ruling", async () => {
  // For integer g, g + floor(g / 10) = floor(11g / 10).
  const gross = (10n * u64Max + 9n) / 11n;
  const due = gross / 10n;
  assert.ok(gross + due <= u64Max && gross + 1n + (gross + 1n) / 10n > u64Max);
  const w = await world({ workerFunds: due });
  fund(w, w.mint, w.buyer, gross - reward);
  await open(w, { reward: gross });
  await claim(w);
  assert.equal(bal(w, w.V), gross + due);
  assert.equal(rent(w, w.claim), rentFloor(w, w.claim));
  await submit(w);
  assert.equal(bal(w, w.W), due);
  await reject(w);
  await challenge(w);
  const key = disputeBondPda(w.task);
  assert.equal(asUnits(decode(w.svm, "DisputeBond", key).amount), due);
  assert.equal(bal(w, w.V), gross + due);
  assert.equal(rent(w, key), rentFloor(w, key));
  const paid = onlyEvent(await adjudicate(w, true), "RewardDistributed");
  assert.equal(asUnits(paid.protocol_fee), gross / 100n);
  assert.equal(bal(w, w.W), gross + due - gross / 100n);
  assert.equal(bal(w, w.T), gross / 100n);
  assert.equal(bal(w, w.B), 0n);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V) && isClosed(w.svm, key));
  await close(w);
});

test("A5 new token tasks use creator review, moderated claims and no SOL completion bonds", async () => {
  const w = await world();
  await create(w, { type: 0, workers: 2, expected: "InvalidMaxWorkers" });
  await create(w);
  const configure = (mode, expected) => tx(w, "configure_task_validation", w.buyerProg.methods
    .configureTaskValidation(mode, amount(3600), mode === 2 ? 1 : 0, mode === 3 ? w.modAuth.publicKey : null)
    .accounts({ task: w.task, taskValidationConfig: w.validation, taskAttestorConfig: derive("task_attestor", w.task),
      protocolConfig: w.protocolPda, hireRecord: w.hireRecord, creator: w.creator, systemProgram }),
    w.buyer, [], expected);
  await configure(2, "InvalidValidationMode");
  await configure(3, "ValidationModeClosed");
  await configure(1);
  assert.ok(decode(w.svm, "TaskValidationConfig", w.validation).mode.CreatorReview);
  await publish(w, w.task, w.jobHash);
  await tx(w, "claim_task", w.providerProg.methods.claimTask().accounts({
    task: w.task, claim: w.claim, protocolConfig: w.protocolPda, worker: w.providerAgent,
    authority: w.workerAuthority, systemProgram,
  }), w.provider, [], "TaskJobSpecRequired");
  for (const role of [0, 1]) {
    if (role === 1) await claim(w);
    const program = role === 0 ? w.buyerProg : w.providerProg;
    const owner = role === 0 ? w.buyer : w.provider;
    const completionBond = role === 0 ? w.creatorBond : w.workerBond;
    await tx(w, "post_completion_bond", program.methods.postCompletionBond(role).accounts({
      task: w.task, protocolConfig: w.protocolPda, completionBond, authority: owner.publicKey,
      worker: role === 0 ? null : w.providerAgent, workerClaim: role === 0 ? null : w.claim, systemProgram,
    }), owner, [], "BondUnsupportedTaskType");
    assert.ok(isClosed(w.svm, completionBond));
    assert.equal(bal(w, w.V), role === 0 ? reward : reward + deposit);
  }
  await submit(w);
  const validator = await addPeer(w);
  const reviewer = validator.workerAuthority;
  const taskValidationVote = derive("task_validation_vote", w.submission, reviewer);
  for (const [agent, error] of [[w.providerAgent, "UnauthorizedTaskValidator"],
    [validator.providerAgent, "ValidationModeMismatch"]]) {
    await tx(w, "validate_task_result", validator.providerProg.methods.validateTaskResult(true).accounts({
      ...settlement(w), reviewer, taskAttestorConfig: null, validatorAgent: agent, taskValidationVote,
      tokenEscrowAta: w.V, workerTokenAccount: w.W, treasuryTokenAccount: w.T, rewardMint: w.mint, tokenProgram: P,
    }), validator.provider, [rw(w.L)], error);
    assert.ok(isClosed(w.svm, taskValidationVote));
  }
  await accept(w);
  assert.equal(bal(w, w.W), 2_980_000n);
  assert.equal(bal(w, w.T), 20_000n);
  await close(w);
});
