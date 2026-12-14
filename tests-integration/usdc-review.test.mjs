// Paired worlds for the revision 9 SOL surface and allowlisted classic SPL.
import test from "node:test";
import assert from "node:assert/strict";
import { arr, id32, makeProgram, decode, isClosed, findEvents, agentStatsPda, disputeBondPda, warpSeconds,
  seatTestAuthorityResolver, IDL, readTaskMarker, MARKER_FLAG_FEE_QUALIFIED, injectAgentReputation } from "./harness.mjs";
import { compareWire } from "./sol-parity.mjs";
import { rw, ata, entry, amount, govern, fund, freeze, publish } from "./token-task-fixture.mjs";
import { units, starting, deposit, bond, rent, bal, tx, world, create, open, claim, addPeer, submit,
  accept, close, cancel, reject, challenge, adjudicate, withdraw, listing, hire, paid, directTask, file,
  disputeAccounts, release, asUnits, rentFloor, onlyEvent, workerFiles } from "./usdc-fixture.mjs";

if (process.env.AGENC_SOL_BASELINE_IDL) {
  test("SOL legacy wire definitions are unchanged", () => compareWire(IDL, process.env.AGENC_SOL_BASELINE_IDL));
}

for (const token of [true, false]) {
  const rail = token ? "USDC" : "SOL";

  test(rail + " release at exactly 3600 seconds refunds the entire deposit", async () => {
    const w = await world({ token });
    await open(w);
    const posted = onlyEvent(await claim(w), "ClaimDepositPosted");
    const balance = rent(w, w.workerAuthority);
    const held = rent(w, w.claim);
    assert.equal(asUnits(posted.amount), token ? deposit : 10_000_000n);
    assert.equal(held - rentFloor(w, w.claim), token ? 0n : 10_000_000n);
    warpSeconds(w.svm, 3600);
    const released = await release(w, "release_claim_at_boundary");
    const settled = onlyEvent(released, "ClaimDepositSettled");
    assert.equal(asUnits(settled.amount), asUnits(posted.amount));
    assert.ok(settled.recipient.equals(w.workerAuthority));
    assert.equal(settled.forfeited, false);
    assert.equal(onlyEvent(released, "ClaimReleased").deposit_refunded, true);
    assert.equal(rent(w, w.workerAuthority) - balance, held - 5000n);
    assert.ok(isClosed(w.svm, w.claim));
    if (token) {
      assert.equal(bal(w, w.W), starting);
      assert.equal(bal(w, w.V), BigInt(units));
    }
    await cancel(w);
    await close(w);
  });

  test(rail + " four workers split an uneven reward in completion order", async () => {
    const w = await world({ token });
    const gross = 32_000_399n;
    if (token) fund(w, w.mint, w.buyer, gross - BigInt(units));
    await open(w, { reward: gross, workers: 4 });
    const peers = [w];
    for (let i = 1; i < 4; i++) peers.push(await addPeer(w, starting));
    for (const peer of peers) {
      const posted = onlyEvent(await claim(peer), "ClaimDepositPosted");
      assert.equal(asUnits(posted.amount), token ? gross / 4n / 10n : 5_000_000n);
    }
    if (token) {
      const state = decode(w.svm, "TokenLedger", w.L);
      assert.equal(asUnits(state.deposit), 800_009n);
      assert.equal(asUnits(state.bond), 800_009n);
      assert.deepEqual(state.deposits, peers.map(p => p.providerAgent));
      assert.equal(bal(w, w.V), gross + 4n * 800_009n);
      assert.equal(asUnits(decode(w.svm, "TaskEscrow", w.escrow).amount), gross);
    }
    for (const peer of peers) await submit(peer);
    if (token) assert.equal(bal(w, w.V), gross);
    let remaining = gross;
    let fees = 0n;
    for (const i of [2, 0, 3, 1]) {
      const peer = peers[i];
      const share = i === 1 ? 8_000_099n : 8_000_100n;
      const fee = share / 100n;
      const paid = onlyEvent(await accept(peer), "RewardDistributed");
      assert.ok(paid.recipient.equals(peer.providerAgent));
      assert.equal(asUnits(paid.amount), share - fee);
      assert.equal(asUnits(paid.protocol_fee), fee);
      fees += fee;
      remaining -= share;
      if (token) {
        assert.equal(bal(w, peer.W), starting + share - fee);
        assert.equal(bal(w, w.T), fees);
        assert.equal(bal(w, w.V), remaining);
      }
      if (remaining > 0n) {
        assert.equal(asUnits(decode(w.svm, "TaskEscrow", w.escrow).distributed), gross - remaining);
      }
    }
    assert.ok(isClosed(w.svm, w.escrow));
    const stats = decode(w.svm, "ProtocolConfig", w.protocolPda);
    assert.equal(asUnits(stats.total_value_distributed), token ? 0n : gross);
    if (token) assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
    await close(w);
  });
}

test("token deposits, bond and protocol fee keep integer precision above 2^53", async () => {
  const w = await world();
  const gross = 1_234_567_890_123_456_789n;
  const tenth = gross / 10n;
  fund(w, w.mint, w.buyer, gross - BigInt(units));
  fund(w, w.mint, w.provider, tenth - starting);
  await open(w, { reward: gross });
  assert.equal(rent(w, w.escrow), rentFloor(w, w.escrow));
  const posted = onlyEvent(await claim(w), "ClaimDepositPosted");
  assert.equal(asUnits(posted.amount), tenth);
  assert.equal(bal(w, w.V), gross + tenth);
  assert.equal(rent(w, w.claim), rentFloor(w, w.claim));
  await submit(w);
  assert.equal(bal(w, w.W), tenth);
  await reject(w);
  const event = onlyEvent(await challenge(w), "RejectionDisputed");
  const account = disputeBondPda(w.task);
  assert.equal(asUnits(event.bond_amount), tenth);
  assert.equal(asUnits(decode(w.svm, "DisputeBond", account).amount), tenth);
  assert.equal(rent(w, account), rentFloor(w, account));
  assert.equal(bal(w, w.V), gross + tenth);
  const paid = onlyEvent(await adjudicate(w, true), "RewardDistributed");
  assert.equal(asUnits(paid.protocol_fee), gross / 100n);
  assert.equal(bal(w, w.T), gross / 100n);
  assert.equal(bal(w, w.W), gross - gross / 100n + tenth);
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V) && isClosed(w.svm, account));
});

test("mint re-enable installs new terms while an existing task keeps its snapshot", async () => {
  const w = await world();
  const floors = [1_000_001, 341_999, 671_099];
  await govern(w, w.mint, { floors });
  await open(w);
  const disabled = onlyEvent(await govern(w, w.mint, { enabled: false }), "RewardMintUpdated");
  assert.equal(disabled.enabled, false);
  assert.deepEqual([disabled.min_reward, disabled.min_deposit, disabled.min_bond].map(Number), floors);
  const current = [1_234_567, 401_111, 751_111];
  await govern(w, w.mint, { floors: current });
  const policy = decode(w.svm, "RewardMint", entry(w.mint));
  assert.equal(policy.enabled, true);
  assert.deepEqual([policy.min_reward, policy.min_deposit, policy.min_bond].map(Number), current);
  assert.equal(w.svm.getAccount(entry(w.mint)).data.length, 67);
  assert.equal(Number(onlyEvent(await claim(w), "ClaimDepositPosted").amount), floors[1]);
  await submit(w);
  await reject(w);
  assert.equal(Number(onlyEvent(await challenge(w), "RejectionDisputed").bond_amount), floors[2]);
  await adjudicate(w, null);
  assert.equal(bal(w, w.W), starting);
  assert.equal(bal(w, w.B), BigInt(units));
  assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
});

test("a deposit credit can be paid while the task is still open", async () => {
  const w = await world();
  await open(w);
  await claim(w);
  freeze(w, w.mint, w.W);
  await submit(w);
  const credit = decode(w.svm, "TokenLedger", w.L);
  assert.equal(credit.sealed, false);
  assert.equal(credit.credits.length, 1);
  freeze(w, w.mint, w.W, false);
  await withdraw(w, w.workerAuthority);
  assert.equal(bal(w, w.V), BigInt(units));
  assert.equal(bal(w, w.W), starting);
  assert.equal(decode(w.svm, "TokenLedger", w.L).credits.length, 0);
  await accept(w);
  paid(w);
  await close(w);
});

test("worker, treasury and both fee credits reconcile independently after a wallet hire", async () => {
  const w = await world({ listed: true, bare: true });
  await listing(w);
  await hire(w);
  await publish(w, w.task, w.jobHash);
  await claim(w);
  const legs = [
    [w.workerAuthority, 1_950_000n + deposit],
    [w.admin.publicKey, 20_000n],
    [w.operator, 20_000n],
    [w.referrer, 10_000n],
  ];
  for (const [wallet] of legs) freeze(w, w.mint, ata(w.mint, wallet));
  await submit(w);
  const accepted = await accept(w);
  assert.equal(findEvents(accepted, "TokenCreditDeferred").length, 4);
  await close(w);
  assert.equal(decode(w.svm, "ServiceListing", w.listing).open_jobs, 0);
  let outstanding = BigInt(units) + deposit;
  const credits = decode(w.svm, "TokenLedger", w.L).credits;
  assert.equal(credits.length, legs.length);
  for (const [wallet, expected] of legs) {
    const account = ata(w.mint, wallet);
    assert.equal(asUnits(credits.find(c => c.wallet.equals(wallet)).amount), expected);
    const before = bal(w, account);
    freeze(w, w.mint, account, false);
    const paid = onlyEvent(await withdraw(w, wallet), "TokenCreditWithdrawn");
    assert.equal(asUnits(paid.amount), expected);
    assert.equal(bal(w, account) - before, expected);
    outstanding -= expected;
    assert.equal(bal(w, w.V), outstanding);
  }
  paid(w, 30_000n);
});

for (const token of [true, false]) {
  const rail = token ? "USDC" : "SOL";

  test(rail + " four live claims cancel at the deadline in one transaction", async () => {
    const w = await world({ token });
    await open(w, { workers: 4 });
    const peers = [w];
    for (let i = 1; i < 4; i++) peers.push(await addPeer(w, starting));
    for (const peer of peers) await claim(peer);
    warpSeconds(w.svm, 604801);
    const settled = findEvents(await cancel(w, peers), "ClaimDepositSettled");
    assert.equal(settled.length, 4);
    for (const peer of peers) {
      const record = settled.find(e => e.claim.equals(peer.claim));
      assert.ok(record.forfeited && record.recipient.equals(w.creator));
      assert.equal(asUnits(record.amount), token ? deposit : 5_000_000n);
      assert.ok(isClosed(w.svm, peer.claim));
      if (token) assert.equal(bal(w, peer.W), starting - deposit);
    }
    if (token) {
      assert.equal(bal(w, w.B), BigInt(units) + 4n * deposit);
      assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    }
    await close(w);
  });

  for (const ruling of ["complete", "split", "denied", "expired", "cancelled"]) {
    test(rail + " worker-filed collaborative dispute " + ruling, async () => {
      const w = await world({ token });
      const gross = 17_000_019n;
      const principal = token ? gross / 2n / 10n : 10_000_000n;
      if (token) fund(w, w.mint, w.buyer, gross - BigInt(units));
      await open(w, { workers: 2, reward: gross });
      await claim(w);
      await submit(w);
      const posted = onlyEvent(await workerFiles(w, ruling === "split" ? 2 : 1), "DisputeBondPosted");
      assert.ok(posted.filer.equals(w.workerAuthority) && posted.respondent.equals(w.creator));
      assert.equal(asUnits(posted.amount), principal);
      const bondRent = rentFloor(w, w.disputeBond);
      assert.equal(rent(w, w.disputeBond), bondRent + (token ? 0n : principal));
      if (token) {
        assert.equal(bal(w, w.V), gross + principal);
        assert.equal(bal(w, w.W), starting - principal);
      }

      const accepted = ruling === "complete" || ruling === "split";
      const returned = accepted || ruling === "expired";
      const common = { ...disputeAccounts(w), taskValidationConfig: w.validation };
      const before = rent(w, w.workerAuthority);
      const claimRent = rent(w, w.claim) + rent(w, w.submission);
      let result;
      if (ruling === "cancelled") {
        result = await tx(w, "cancel_dispute_worker", w.providerProg.methods.cancelDispute()
          .accounts({ ...common, authority: w.workerAuthority, respondent: w.creator }),
          w.provider, [...w.F, rw(w.B), rw(w.W)], null, [rw(w.providerAgent), rw(w.validation)]);
      } else if (ruling === "expired") {
        warpSeconds(w.svm, 900000);
        result = await tx(w, "expire_dispute_worker", makeProgram(w.crank).methods.expireDispute()
          .accounts({ ...common, authority: w.crank.publicKey }), w.crank, [rw(w.L)]);
      } else {
        const resolverAssignment = await seatTestAuthorityResolver(w);
        result = await tx(w, "resolve_dispute_worker_" + ruling, makeProgram(w.admin).methods
          .resolveDispute(accepted, arr(id32()), "agenc://ruling/1")
          .accounts({ ...common, authority: w.admin.publicKey, resolverAssignment, agentStats: agentStatsPda(w.providerAgent),
            treasuryTokenAccount: null, bondTreasury: w.admin.publicKey }), w.admin, [rw(w.L)]);
      }
      const event = onlyEvent(result, "DisputeBondSettled");
      assert.equal(asUnits(event.amount), principal);
      assert.ok(event.recipient.equals(returned ? w.workerAuthority : w.creator));
      assert.ok(isClosed(w.svm, w.disputeBond));
      if (token) {
        const workerPortion = ruling === "complete" ? gross : ruling === "split" ? gross / 2n : 0n;
        const lost = returned ? 0n : principal;
        const pending = ruling === "cancelled" ? gross : 0n;
        assert.equal(bal(w, w.W), starting + workerPortion - lost);
        assert.equal(bal(w, w.B), gross - pending - workerPortion + lost);
        assert.equal(bal(w, w.T), 0n);
        assert.equal(bal(w, w.V), pending);
        if (!pending) {
          assert.equal(rent(w, w.workerAuthority) - before, bondRent + claimRent);
          assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
        }
      }
      if (ruling === "cancelled") {
        await accept(w);
        await cancel(w);
      }
      await close(w);
    });
  }
}

test("an odd refund reserves only the rounded slash, even when treasury payment is deferred", async () => {
  const w = await world();
  w.reward = 2_000_001;
  fund(w, w.mint, w.buyer, 1);
  await create(w);
  await publish(w, w.task, w.jobHash);
  await claim(w);
  await file(w, 0);
  const common = disputeAccounts(w);
  const resolverAssignment = await seatTestAuthorityResolver(w);
  await tx(w, "resolve_dispute_odd_refund", makeProgram(w.admin).methods
    .resolveDispute(true, arr(id32()), "agenc://ruling/1")
    .accounts({ ...common, authority: w.admin.publicKey, resolverAssignment, agentStats: agentStatsPda(w.providerAgent),
      treasuryTokenAccount: null, bondTreasury: w.admin.publicKey }), w.admin, [rw(w.L)]);
  const reserved = 1_000_000n;
  assert.equal(bal(w, w.B), 1_000_001n + bond);
  assert.equal(bal(w, w.V), reserved + deposit);
  const escrow = decode(w.svm, "TaskEscrow", w.escrow);
  assert.equal(asUnits(escrow.amount) - asUnits(escrow.distributed), reserved);
  assert.ok(!isClosed(w.svm, w.claim));
  freeze(w, w.mint, w.T);
  const finalized = await tx(w, "apply_dispute_slash_deferred", makeProgram(w.admin).methods.applyDisputeSlash()
    .accounts({ ...common, workerAgent: w.providerAgent, workerAuthority: w.workerAuthority,
      treasury: w.admin.publicKey, authority: w.admin.publicKey, treasuryTokenAccount: w.T }),
    w.admin, [rw(w.L), rw(w.W)]);
  const event = onlyEvent(finalized, "TokenCreditDeferred");
  assert.ok(event.wallet.equals(w.admin.publicKey));
  assert.equal(asUnits(event.amount), reserved);
  assert.equal(bal(w, w.W), starting);
  assert.equal(bal(w, w.V), reserved);
  assert.ok(isClosed(w.svm, w.claim) && isClosed(w.svm, w.escrow));
  await close(w);
  freeze(w, w.mint, w.T, false);
  await withdraw(w, w.admin.publicKey);
  assert.equal(bal(w, w.T), reserved);
  assert.ok(isClosed(w.svm, w.V) && isClosed(w.svm, w.L));
});

for (const token of [true, false]) {
  const rail = token ? "USDC" : "SOL";

  test(rail + " dispute expiry after a pre-filing no-show pays the buyer", async () => {
    const w = await directTask(token);
    const expires = decode(w.svm, "TaskClaim", w.claim).expires_at;
    warpSeconds(w.svm, Number(expires) - Number(w.svm.getClock().unixTimestamp) + 1);
    await file(w, 0);
    warpSeconds(w.svm, 900000);
    const expired = await tx(w, "expire_dispute_no_show", makeProgram(w.crank).methods.expireDispute()
      .accounts({ ...disputeAccounts(w), authority: w.crank.publicKey }), w.crank, [rw(w.L)]);
    const settled = onlyEvent(expired, "ClaimDepositSettled");
    assert.ok(settled.recipient.equals(w.creator) && settled.forfeited);
    assert.equal(asUnits(settled.amount), token ? deposit : 10_000_000n);
    assert.ok(isClosed(w.svm, w.claim) && isClosed(w.svm, w.disputeBond));
    if (token) {
      assert.equal(bal(w, w.B), BigInt(units) + bond + deposit);
      assert.equal(bal(w, w.W), starting - deposit);
      assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    }
    await close(w);
  });

  test(rail + " validation rent is recoverable after compaction", async () => {
    const w = await world({ token });
    await open(w);
    await claim(w);
    await submit(w);
    if (token) freeze(w, w.mint, w.T);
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
    if (token) {
      assert.equal(bal(w, w.V), 20_000n);
      freeze(w, w.mint, w.T, false);
      await withdraw(w, w.admin.publicKey);
      paid(w);
    }
  });
}

for (const token of [true, false]) {
  const rail = token ? "USDC" : "SOL";

  test(rail + " discounted fees round per payee and only SOL qualifies a hire for ratings", async () => {
    const w = await world({ token, listed: true });
    const gross = 17_000_399n;
    w.reward = Number(gross);
    if (token) fund(w, w.mint, w.buyer, gross - BigInt(units));
    await listing(w);
    if (token) fund(w, w.mint, w.provider, gross / 10n - starting);
    await hire(w);
    await publish(w, w.task, w.jobHash);
    await injectAgentReputation(w.svm, w.providerAgent, 9500);
    await claim(w);
    await submit(w);
    const accepted = await accept(w);
    const protocol = gross * 85n / 10_000n;
    const operator = gross / 100n;
    const referrer = gross / 200n;
    const net = gross - protocol - operator - referrer;
    const reward = onlyEvent(accepted, "RewardDistributed");
    assert.equal(asUnits(reward.protocol_fee), protocol);
    assert.equal(asUnits(reward.amount), net);
    assert.equal(asUnits(onlyEvent(accepted, "OperatorFeePaid").amount), operator);
    assert.equal(asUnits(onlyEvent(accepted, "ReferrerFeePaid").amount), referrer);
    const agent = decode(w.svm, "AgentRegistration", w.providerAgent);
    assert.equal(asUnits(agent.total_earned), token ? 0n : net);
    if (token) {
      assert.equal(bal(w, w.W), gross / 10n + net);
      assert.equal(bal(w, w.T), protocol);
      assert.equal(bal(w, w.fees[0].pubkey), operator);
      assert.equal(bal(w, w.fees[1].pubkey), referrer);
    }
    await close(w);
    const marker = readTaskMarker(w.svm, w.task);
    assert.equal(Boolean(marker.flags & MARKER_FLAG_FEE_QUALIFIED), !token);
  });

  test(rail + " cancellation after partial completion refunds only outstanding principal", async () => {
    const w = await world({ token });
    await open(w, { workers: 2 });
    await claim(w);
    await submit(w);
    const payment = onlyEvent(await accept(w), "RewardDistributed");
    const half = BigInt(w.reward) / 2n;
    assert.equal(asUnits(payment.amount) + asUnits(payment.protocol_fee), half);
    assert.equal(asUnits(decode(w.svm, "TaskEscrow", w.escrow).distributed), half);
    warpSeconds(w.svm, 604801);
    await cancel(w);
    if (token) {
      assert.equal(bal(w, w.B), half);
      assert.equal(bal(w, w.W) + bal(w, w.T), starting + half);
      assert.ok(isClosed(w.svm, w.L) && isClosed(w.svm, w.V));
    }
    await close(w);
  });
}

test("auto-accept with uncreated fee ATAs completes a hire after mint disablement", async () => {
  const w = await world({ listed: true });
  const owners = await listing(w, { prepareFees: false });
  await hire(w);
  await govern(w, w.mint, { enabled: false });
  await publish(w, w.task, w.jobHash);
  await claim(w);
  await submit(w);
  warpSeconds(w.svm, 3600);
  const payer = rent(w, w.crank.publicKey);
  const accepted = await accept(w, { auto: true });
  assert.equal(payer - rent(w, w.crank.publicKey), 5000n);
  assert.equal(findEvents(accepted, "TokenCreditDeferred").length, 2);
  assert.equal(bal(w, w.W), starting + 1_950_000n);
  assert.equal(bal(w, w.T), 20_000n);
  assert.equal(bal(w, w.V), 30_000n);
  await close(w);
  for (const [index, owner] of owners.entries()) {
    const account = w.fees[index].pubkey;
    assert.ok(isClosed(w.svm, account));
    fund(w, w.mint, owner, 0);
    await withdraw(w, owner.publicKey);
    assert.equal(bal(w, account), index === 0 ? 20_000n : 10_000n);
  }
  paid(w, 30_000n);
});
