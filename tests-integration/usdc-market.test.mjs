// Reviewed wallet creation, related tasks and the token marketplace.
import assert from "node:assert/strict";
import test from "node:test";
import {
  arr, id32, decode, isClosed, warpSeconds, TOKEN_PROGRAM_ID as P, ASSOCIATED_TOKEN_PROGRAM_ID as X,
} from "./harness.mjs";
import {
  rw, ro, entry, ata, amount, ingress, govern, publish, fund, freeze, makeMint,
} from "./token-task-fixture.mjs";
import {
  tx, world, nextTask, create, listing, hire, claim, submit, accept, cancel, expire, close, withdraw, addPeer,
  asUnits, bal, rent, rentFloor, commitment, systemProgram, starting, units, onlyEvent,
  open, reject, challenge, adjudicate, directTask, file, bond, deposit,
} from "./usdc-fixture.mjs";

const reward = BigInt(units);
const listingData = w => decode(w.svm, "ServiceListing", w.listing);
const totalRent = (w, keys) => keys.reduce((n, k) => n + rentFloor(w, k), 0n);

function walletTask(w, price, expected,
  prefix = [...ingress(w.mint, w.task), ro(w.mint), rw(w.B), rw(w.V), ro(P), ro(X)]) {
  return tx(w, "create_task_humanless", w.buyerProg.methods.createTaskHumanless(
    arr(w.taskId), amount(1), commitment(), amount(price), amount(w.svm.getClock().unixTimestamp + 3600n),
    0, amount(3600), null, 0).accounts({
    task: w.task, escrow: w.escrow, taskValidationConfig: w.validation, protocolConfig: w.protocolPda,
    authorityRateLimit: w.rateLimit, creator: w.creator, systemProgram,
  }), w.buyer, prefix, expected);
}

function childTask(w, parent, price, expected) {
  return tx(w, "create_dependent_task", w.buyerProg.methods.createDependentTask(
    arr(w.taskId), amount(1), commitment(), amount(price), 1, amount(w.svm.getClock().unixTimestamp + 3600n),
    0, null, 3, 0, w.mint).accounts({
    task: w.task, escrow: w.escrow, parentTask: parent.task, protocolConfig: w.protocolPda,
    creatorAgent: w.buyerAgent, authorityRateLimit: w.rateLimit, authority: w.creator, creator: w.creator,
    systemProgram, rewardMint: w.mint, creatorTokenAccount: w.B, tokenEscrowAta: w.V,
    tokenProgram: P, associatedTokenProgram: X,
  }), w.buyer, [ro(entry(w.mint)), rw(w.L)], expected);
}

function update(w, price, expected) {
  return tx(w, "update_service_listing", w.providerProg.methods
    .updateServiceListing(amount(price), null, null, null, null, null, null, null, null)
    .accounts({ listing: w.listing, providerAgent: w.providerAgent, protocolConfig: w.protocolPda,
      authority: w.workerAuthority }), w.provider, [ro(entry(w.mint))], expected);
}

function state(w, target, expected) {
  return tx(w, "set_service_listing_state", w.providerProg.methods.setServiceListingState(target)
    .accounts({ listing: w.listing, protocolConfig: w.protocolPda, authority: w.workerAuthority }),
    w.provider, target === 0 ? [ro(w.providerAgent)] : [], expected);
}

function reviewed(w, principal) {
  const validation = decode(w.svm, "TaskValidationConfig", w.validation);
  const task = decode(w.svm, "Task", w.task);
  assert.ok(validation.task.equals(w.task) && validation.mode.CreatorReview);
  assert.ok(task.reward_mint.equals(w.mint) && task.creator.equals(w.creator));
  assert.equal(asUnits(task.reward_amount), principal);
  assert.equal(bal(w, w.V), principal);
  assert.equal(rent(w, w.escrow), rentFloor(w, w.escrow));
  assert.equal(asUnits(decode(w.svm, "TaskEscrow", w.escrow).amount), principal);
}

test("M1 wallet-only create enforces admission, exact price and review", async () => {
  const w = await world({ bare: true, enable: false });
  await walletTask(w, reward, "RewardMintNotAllowed");
  await govern(w, w.mint);
  await walletTask(w, 999_999, "RewardTooSmall");
  const before = rent(w, w.creator);
  await walletTask(w, reward);
  const rentPaid = totalRent(w, [w.task, w.escrow, w.validation, w.rateLimit, w.V, w.L]);
  assert.equal(before - rent(w, w.creator), rentPaid + 5_000n);
  reviewed(w, reward);
  await govern(w, w.mint, { enabled: false });
  await publish(w, w.task, w.jobHash);
  await claim(w);
  await submit(w);
  await accept(w);
  assert.deepEqual([bal(w, w.B), bal(w, w.W), bal(w, w.T)], [0n, starting + 1_980_000n, 20_000n]);
  await close(w);
});

test("M2 parent and dependent task keep distinct records, vaults and refunds", async () => {
  const w = await world();
  await create(w);
  const child = nextTask(w);
  const principal = 1_000_003n;
  fund(w, w.mint, w.buyer, principal);
  const records = [w.task, w.escrow, w.V, w.L];
  const snapshot = records.map(k => w.svm.getAccount(k));
  await childTask(child, w, 999_999, "RewardTooSmall");
  await childTask(child, w, principal);
  assert.ok(decode(w.svm, "Task", child.task).depends_on.equals(w.task));
  assert.ok(decode(w.svm, "TokenLedger", child.L).task.equals(child.task));
  assert.ok(decode(w.svm, "TaskEscrow", child.escrow).task.equals(child.task));
  assert.deepEqual([bal(w, w.B), bal(w, child.V), bal(w, w.V)], [0n, principal, reward]);
  await cancel(child);
  await close(child);
  assert.deepEqual(records.map(k => w.svm.getAccount(k)), snapshot);
  assert.equal(bal(w, w.B), principal);
  assert.ok(isClosed(w.svm, child.V) && isClosed(w.svm, child.L));
  await cancel(w);
  await childTask(nextTask(w), w, principal, "ParentTaskCancelled");
  assert.equal(bal(w, w.B), reward + principal);
  await close(w);
});

test("M3 disabled and low-price listings fail, provider funds listing and canonical ATA", async () => {
  const w = await world({ listed: true, enable: false });
  await listing(w, { expected: "RewardMintNotAllowed" });
  await govern(w, w.mint);
  await listing(w, { price: 999_999, expected: "ListingPriceTooLow" });
  await listing(w, { operatorBps: 2001, expected: "ListingOperatorFeeTooHigh" });
  assert.ok(isClosed(w.svm, w.W) && isClosed(w.svm, w.listing));
  const before = rent(w, w.workerAuthority);
  await listing(w, { price: 1_000_000 });
  // The fixture separately funds the new worker account with two signatures.
  assert.equal(before - rent(w, w.workerAuthority), totalRent(w, [w.W, w.listing]) + 15_000n);
  assert.equal(bal(w, w.W), starting);
  assert.equal(asUnits(listingData(w).price), 1_000_000n);
  assert.ok(listingData(w).price_mint.equals(w.mint));
  await update(w, 999_999, "ListingPriceTooLow");
  await update(w, reward);
  assert.equal(asUnits(listingData(w).version), 2n);
  await state(w, 1);
  await hire(w, "ListingNotActive", { version: 3 });
  await state(w, 0);
  assert.equal(asUnits(listingData(w).version), 4n);
  await govern(w, w.mint, { enabled: false });
  await update(w, reward, "RewardMintNotAllowed");
  await state(w, 2);
  await state(w, 0, "ListingRetired");
  assert.deepEqual([bal(w, w.B), bal(w, w.W), bal(w, w.T)], [reward, starting, 0n]);
});

for (const bare of [false, true]) {
  test("M4 " + (bare ? "wallet" : "agent") + " hire checks quote, floor, capacity and designated provider", async () => {
    const w = await world({ bare, listed: true });
    await listing(w, { capacity: 1 });
    await hire(w, "ListingPriceMismatch", { price: reward - 1n });
    await hire(w, "ListingVersionMismatch", { version: 2 });
    await govern(w, w.mint, { floors: [reward + 1n, 300_000, 600_000] });
    await hire(w, "RewardTooSmall");
    await govern(w, w.mint, { enabled: false });
    await hire(w, "RewardMintNotAllowed");
    await govern(w, w.mint);
    const before = rent(w, w.creator);
    await hire(w);
    const cost = totalRent(w, [w.task, w.escrow, w.validation, w.rateLimit, w.V, w.L, w.hireRecord]);
    assert.equal(before - rent(w, w.creator), cost + 5_000n);
    assert.equal(listingData(w).open_jobs, 1);
    reviewed(w, reward);
    await hire(nextTask(w), "ListingCapacityReached");
    await publish(w, w.task, w.jobHash);
    await claim(await addPeer(w), { expected: "UnauthorizedAgent" });
    await govern(w, w.mint, { enabled: false });
    await claim(w);
    await submit(w);
    await accept(w);
    assert.deepEqual([w.B, w.W, w.T, ...w.fees.map(x => x.pubkey)].map(k => bal(w, k)),
      [0n, starting + 1_950_000n, 20_000n, 20_000n, 10_000n]);
    await close(w);
    assert.equal(listingData(w).open_jobs, 0);
    for (const key of [w.V, w.L, w.escrow, w.hireRecord]) assert.ok(isClosed(w.svm, key));
  });
}

for (const deferred of [false, true]) {
  test("M5 one wallet earns two separately rounded fee legs at the combined cap, deferred=" + deferred, async () => {
    const w = await world({ listed: true });
    const price = 2_000_399n;
    w.reward = price;
    fund(w, w.mint, w.buyer, price - reward);
    await listing(w, { operatorBps: 2000 });
    // The contract requires repeated metas when two roles have one owner.
    w.referrer = w.operator;
    w.fees[1] = w.fees[0];
    const account = w.fees[0].pubkey;
    await hire(w, "ReferrerFeeTooHigh", { referrerBps: 2001 });
    await hire(w, "CombinedFeeAboveCap", { referrerBps: 1901 });
    await hire(w, null, { referrerBps: 1900 });
    await publish(w, w.task, w.jobHash);
    await claim(w);
    await submit(w);
    if (deferred) freeze(w, w.mint, account);
    const paid = await accept(w);
    const protocol = price / 100n;
    const operator = price * 2000n / 10_000n;
    const referrer = price * 1900n / 10_000n;
    const due = operator + referrer;
    assert.equal(asUnits(onlyEvent(paid, "OperatorFeePaid").amount), operator);
    assert.equal(asUnits(onlyEvent(paid, "ReferrerFeePaid").amount), referrer);
    assert.equal(bal(w, w.T), protocol);
    assert.equal(bal(w, w.W), starting + price - protocol - due);
    assert.equal(bal(w, w.B), 0n);
    assert.equal(bal(w, account), deferred ? 0n : due);
    assert.equal(bal(w, w.V), deferred ? due : 0n);
    await close(w);
    if (deferred) {
      const ledgerState = decode(w.svm, "TokenLedger", w.L);
      assert.deepEqual(ledgerState.credits.map(c => [c.wallet, asUnits(c.amount)]), [[w.operator, due]]);
      freeze(w, w.mint, account, false);
      await withdraw(w, w.operator);
    }
    assert.equal(bal(w, account), due);
    assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
  });
}

test("G4 two admitted mints on concurrent tasks retain separate decimals, floors and balances", async () => {
  const w = await world();
  await open(w);
  const mint = await makeMint(w, P, 8);
  const floors = [1_900_000n, 411_111n, 622_222n];
  await govern(w, mint, { floors });
  const other = nextTask({ ...w, mint, B: fund(w, mint, w.buyer, reward),
    W: fund(w, mint, w.provider, starting), T: ata(mint, w.admin.publicKey) });
  assert.equal(decode(w.svm, "RewardMint", entry(mint)).decimals, 8);
  await create(other, { reward: floors[0] - 1n, expected: "RewardTooSmall" });
  await open(other);
  await govern(w, mint, { enabled: false });
  await claim(w);
  const held = [w.task, w.L, w.V, w.escrow, w.claim, w.B, w.W, w.T, entry(w.mint)];
  const first = held.map(k => w.svm.getAccount(k));
  assert.equal(bal(w, w.W), starting - 300_000n);
  await claim(other);
  assert.equal(bal(w, other.W), starting - floors[1]);
  await submit(other);
  await reject(other);
  await challenge(other);
  assert.equal(bal(w, other.W), starting - floors[2]);
  await adjudicate(other, false);
  assert.equal(bal(w, other.B), reward + floors[2]);
  await close(other);
  assert.deepEqual(held.map(k => w.svm.getAccount(k)), first);
  await submit(w);
  await accept(w);
  assert.equal(bal(w, w.W), starting + 1_980_000n);
  assert.equal(bal(w, w.T), 20_000n);
  await close(w);
  for (const t of [w, other]) assert.ok(isClosed(t.svm, t.V) && isClosed(t.svm, t.L));
});

async function claimBeforeParentClose() {
  const parent = await world();
  await open(parent);
  const child = nextTask(parent);
  child.parent = parent.task;
  fund(parent, parent.mint, parent.buyer, reward);
  await childTask(child, parent, reward);
  await publish(child, child.task, child.jobHash);
  await claim(child, { expected: "ParentTaskNotCompleted" });
  await claim(parent);
  await submit(parent);
  await accept(parent);
  await claim(child);
  const held = rent(child, child.claim);
  const worker = rent(child, child.workerAuthority);
  const tokens = bal(child, child.W);
  // close_task changes the live parent into the canonical Completed marker.
  await close(parent);
  const marker = parent.svm.getAccount(parent.task);
  assert.equal(marker.data.length, 56);
  return { parent, child, held, worker, tokens, marker };
}

for (const evidence of [true, false]) {
  test("M6 dependent cancellation after parent compaction, marker supplied=" + evidence, async () => {
    const { parent, child, held, worker, tokens, marker } = await claimBeforeParentClose();
    warpSeconds(child.svm, 3601);
    await cancel({ ...child, parent: parent.hireRecord }, [child], "ParentTaskAccountRequired");
    await cancel(child, [{ ...child, workerAuthority: child.crank.publicKey }], "InvalidRentRecipient");
    const result = await cancel({ ...child, parent: evidence ? parent.task : null }, [child]);
    const payment = onlyEvent(result, "ClaimDepositSettled");
    assert.equal(payment.forfeited, evidence);
    assert.ok(payment.recipient.equals(evidence ? child.creator : child.workerAuthority));
    assert.equal(asUnits(payment.amount), 300_000n);
    assert.equal(bal(child, child.B), reward + (evidence ? 300_000n : 0n));
    assert.equal(bal(child, child.W) - tokens, evidence ? 0n : 300_000n);
    assert.equal(rent(child, child.workerAuthority) - worker, held);
    assert.ok([child.claim, child.L, child.V, child.escrow].every(k => isClosed(child.svm, k)));
    assert.deepEqual(parent.svm.getAccount(parent.task), marker);
    await close(child);
  });
}

test("M7 wallet, listing and hire prefixes match the admitted mint and task", async () => {
  const w = await world({ bare: true, listed: true });
  const mint = await makeMint(w);
  await govern(w, mint);
  const other = nextTask(w);
  const prefix = [...ingress(w.mint, w.task), ro(w.mint), rw(w.B), rw(w.V), ro(P), ro(X)];
  await walletTask(w, reward, "MissingTokenAccounts", prefix.slice(0, 6));
  for (const [index, account, expected] of [
    [0, ro(entry(mint)), "RewardMintNotAllowed"], [1, rw(other.L), "InvalidTokenLedger"],
    [1, ro(w.L), "InvalidTokenLedger"], [2, ro(mint), "RewardMintNotAllowed"],
    [3, rw(w.T), "InvalidTokenEscrow"], [4, rw(other.V), "InvalidTokenEscrow"],
    [5, ro(X), "InvalidInput"], [6, ro(P), "InvalidInput"],
  ]) await walletTask(w, reward, expected, prefix.with(index, account));
  await walletTask(w, reward);
  const wallet = { ...w };
  await listing(w);
  const outsider = { ...w, provider: w.crank, workerAuthority: w.crank.publicKey };
  await update(outsider, reward, "UnauthorizedAgent");
  await state(outsider, 1, "UnauthorizedAgent");
  await update({ ...w, mint }, reward, "RewardMintNotAllowed");
  assert.equal(asUnits(listingData(w).version), 1n);
  const hireTask = nextTask(w);
  fund(w, w.mint, w.buyer, reward);
  await hire({ ...hireTask, mint }, "RewardMintNotAllowed");
  await hire({ ...hireTask, V: w.V }, "InvalidTokenEscrow");
  await hire(hireTask);
  await publish(hireTask, hireTask.task, hireTask.jobHash);
  await claim(hireTask);
  await submit(hireTask);
  warpSeconds(w.svm, 3600);
  await accept({ ...hireTask, workerAuthority: w.crank.publicKey }, { auto: true, expected: "UnauthorizedAgent" });
  await accept({ ...hireTask, creator: w.crank.publicKey }, { auto: true, expected: "InvalidCreator" });
  await accept({ ...hireTask, L: w.L }, { auto: true, expected: "InvalidTokenLedger" });
  await accept(hireTask, { auto: true });
  await close(hireTask);
  assert.equal(bal(w, w.W), starting + 1_950_000n);
  assert.equal(bal(w, w.V), reward);
  await cancel(wallet);
  await close(wallet);
  assert.equal(bal(w, w.B), reward);
});

test("M8 dependent task creation and claim track the parent status and the child's own custody", async () => {
  const w = await world();
  await open(w);
  const child = nextTask(w);
  fund(w, w.mint, w.buyer, reward);
  await childTask({ ...child, buyerAgent: w.providerAgent }, w, reward, "UnauthorizedAgent");
  await childTask({ ...child, L: w.L }, w, reward, "InvalidTokenLedger");
  await childTask({ ...child, V: w.V }, w, reward, "InvalidTokenEscrow");
  await childTask(child, w, reward);
  await publish(child, child.task, child.jobHash);
  await cancel(w);
  await claim({ ...child, parent: w.task }, { expected: "ParentTaskNotCompleted" });
  await close(w);
  await claim({ ...child, parent: w.task }, { expected: "ParentTaskNotCompleted" });
  await cancel({ ...child, parent: w.task });
  assert.equal(bal(w, w.B), 2n * reward);
  await close(child);
});

test("M9 an active dispute blocks dependent funding and leaves the parent obligations intact", async () => {
  const parent = await directTask(true);
  await file(parent, 0);
  const child = nextTask(parent);
  fund(parent, parent.mint, parent.buyer, reward);
  await childTask(child, parent, reward, "ParentTaskDisputed");
  assert.equal(bal(parent, parent.V), reward + deposit + bond);
  assert.equal(bal(parent, parent.B), reward);
  for (const key of [child.task, child.L, child.escrow, child.V]) assert.ok(isClosed(parent.svm, key));
});

test("M10 dependent expiry requires the Completed parent marker after the token prefix", async () => {
  const { parent, child, held, worker, tokens, marker } = await claimBeforeParentClose();
  const end = asUnits(decode(child.svm, "TaskClaim", child.claim).expires_at);
  warpSeconds(child.svm, end + 61n - child.svm.getClock().unixTimestamp);
  // The dependent task uses automatic validation. It has no review config.
  const automatic = { ...child, validation: null };
  await expire({ ...automatic, parent: null }, "ParentTaskAccountRequired");
  await expire({ ...automatic, parent: parent.hireRecord }, "ParentTaskAccountRequired");
  const payment = onlyEvent(await expire(automatic), "ClaimDepositSettled");
  assert.ok(payment.forfeited && payment.recipient.equals(child.creator));
  assert.equal(asUnits(payment.amount), deposit);
  assert.deepEqual([bal(child, child.B), bal(child, child.W), bal(child, child.V)], [deposit, tokens, reward]);
  assert.equal(rent(child, child.workerAuthority) - worker, held);
  assert.ok(isClosed(child.svm, child.claim));
  await cancel(child);
  assert.equal(bal(child, child.B), reward + deposit);
  assert.ok([child.L, child.V, child.escrow].every(k => isClosed(child.svm, k)));
  await close(child);
  assert.deepEqual(child.svm.getAccount(parent.task), marker);
});
