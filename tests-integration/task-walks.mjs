// Random walks through the life of one task, on the compiled program.
//
// A walk starts one of seven kinds of task in SOL or USDC. Then buyer, workers, judges and outsiders do random things in a
// random order, with random waits, frozen and closed token accounts and gifts to any address. After every instruction that
// lands, custody must hold exactly what the accounts say is owed. Wherever the walk stops, the exits must pay everybody
// out, also when the buyer or the workers never come back, and no account may keep somebody's money.
import assert from "node:assert/strict";
import { TransactionInstruction } from "@solana/web3.js";
import {
  arr,
  id32,
  makeProgram as newProgram,
  decode,
  isClosed,
  sendMany,
  expectOk,
  agentStatsPda,
  creatorStatsPda,
  disputeBondPda,
  configureTestMultisig,
  seatTestAuthorityResolver,
  warpSeconds,
  BN,
  Transaction,
  SystemProgram,
  FailedTransactionMetadata,
  TOKEN_PROGRAM_ID as P,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from "./harness.mjs";
import { rw, derive, fund, freeze, publish } from "./token-task-fixture.mjs";
import {
  tx,
  world,
  create,
  open,
  addPeer,
  review,
  settlement,
  claim,
  submit,
  complete,
  accept,
  cancel,
  reject,
  challenge,
  withdraw,
  listing,
  hire,
  close,
  disputeAccounts,
  asUnits,
  bal,
  units,
  systemProgram,
} from "./usdc-fixture.mjs";

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (list) => list[Math.floor(next() * list.length)],
    chance: (p) => next() < p,
  };
}

const programs = new WeakMap();
/** One client per key. Building one parses the whole IDL. */
function makeProgram(key) {
  if (!programs.has(key)) programs.set(key, newProgram(key));
  return programs.get(key);
}

const lam = (w, k) => BigInt(w.svm.getBalance(k) ?? 0);
const rentOf = (w, k) => w.svm.minimumBalanceForRentExemption(BigInt(w.svm.getAccount(k).data.length));
/** A closed account that was refilled in the same transaction keeps its tombstone: it belongs to nobody any more. */
const tombstone = (w, k) => {
  const data = w.svm.getAccount(k)?.data;
  return !!data && data.length >= 8 && data.subarray(0, 8).every((byte) => byte === 255);
};
const live = (w, k) => !isClosed(w.svm, k) && !tombstone(w, k);
const config = (w) => (live(w, w.validation) ? w.validation : null);
const status = (w) =>
  w.svm.getAccount(w.task).data.length === 56 ? "Closed" : Object.keys(decode(w.svm, "Task", w.task).status)[0];

/** Kinds of task a walk starts from. */
export const KINDS = [
  "single, reviewed",
  "single, direct",
  "shared, reviewed",
  "shared, direct",
  "race, direct",
  "contest",
  "hire with fees",
];

/** `seed` alone decides the whole walk. Contests and races are paid in SOL only. */
export async function start(kind, token, seed) {
  const r = rng(seed * 7919 + KINDS.indexOf(kind) * 31 + (token ? 1 : 0));
  const w = await world({ token, listed: kind === "hire with fees" });
  const many = 2 + r.int(3);
  if (token) fund(w, w.mint, w.buyer, 40 * units);
  if (kind === "hire with fees") {
    await listing(w);
    await hire(w, null, { price: w.reward });
    await publish(w, w.task, w.jobHash);
  } else if (kind.endsWith("reviewed")) await open(w, { workers: kind[1] === "i" ? 1 : many });
  else if (kind === "contest") await open(w, { workers: many, type: 2 });
  else {
    await create(w, {
      workers: kind === "single, direct" ? 1 : many,
      type: { "single, direct": 0, "shared, direct": 1, "race, direct": 2 }[kind],
    });
    await publish(w, w.task, w.jobHash);
  }
  const people = [w];
  for (let i = kind.startsWith("single") ? 1 : many; i > 0; i--) people.push(await addPeer(w, 5_000_000n));
  if (token) for (const p of people) fund(w, w.mint, p.provider, 20_000_000);
  // The program tells an agent from a later one under the same name by time. Nobody registers and delivers in one second.
  warpSeconds(w.svm, 5);
  // One lookup table serves everybody.
  for (const p of people.slice(1))
    Object.defineProperty(p, "lookupTable", {
      get: () => w.lookupTable,
      set: (table) => {
        w.lookupTable = table;
      },
    });
  const share = BigInt(w.reward) / BigInt(kind.startsWith("shared") ? many : 1);
  const deposit = kind === "contest" ? 10_000_000n : share / 10n > 5_000_000n ? share / 10n : 5_000_000n;
  const s = { w, people, kind, token, seed, r, deposit, disputes: [], log: [], gifts: new Map(), tokenGifts: 0n };
  solvent(s);
  return s;
}

/** What the program answered: landed and refused instructions, and refusals that would mean a broken sum. */
export const answers = () => ({ landed: new Map(), refused: new Map(), odd: new Map() });
const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);

/** An account holds its rent, what it owes, and at most what somebody sent it as a gift. */
function held(s, key, owed) {
  const spare = lam(s.w, key) - rentOf(s.w, key) - owed;
  assert.ok(
    spare >= 0n && spare <= (s.gifts.get(String(key)) ?? 0n),
    `${key} holds its rent and ${owed}, spare ${spare}`,
  );
}

/** What custody owes, read from the accounts, against what it holds. */
function solvent(s) {
  const { w, people, token } = s;
  const escrow = live(w, w.escrow) ? decode(w.svm, "TaskEscrow", w.escrow) : null;
  const reward = escrow ? asUnits(escrow.amount) - asUnits(escrow.distributed) : 0n;
  assert.ok(reward >= 0n);
  const bonds = [disputeBondPda(w.task), ...s.disputes.map((d) => d.bond)]
    .filter((k) => live(w, k))
    .map((k) => ({ k, ...decode(w.svm, "DisputeBond", k) }));
  if (token) {
    const book = live(w, w.L) ? decode(w.svm, "TokenLedger", w.L) : null;
    const owed = !book
      ? 0n
      : reward +
        BigInt(book.deposits.filter((k) => !k.equals(systemProgram)).length) * asUnits(book.deposit) +
        book.credits.reduce((sum, c) => sum + asUnits(c.amount), 0n) +
        BigInt(bonds.length) * asUnits(book.bond);
    if (!book) assert.equal(reward, 0n, "a reward without a ledger");
    const spare = (live(w, w.V) ? bal(w, w.V) : 0n) - owed;
    assert.ok(
      spare >= 0n && spare <= s.tokenGifts,
      `the vault holds what is owed: ${owed}, spare ${spare}, gifts ${s.tokenGifts}`,
    );
    if (escrow) held(s, w.escrow, 0n);
    for (const b of bonds) held(s, b.k, 0n);
    if (book) assert.ok(lam(w, w.L) >= rentOf(w, w.L));
  } else {
    if (escrow) held(s, w.escrow, reward);
    for (const b of bonds) held(s, b.k, asUnits(b.amount));
    for (const p of people)
      if (live(w, p.claim)) {
        const surplus = lam(w, p.claim) - rentOf(w, p.claim),
          given = s.gifts.get(String(p.claim)) ?? 0n;
        assert.ok(
          surplus >= 0n && (surplus <= given || (surplus >= s.deposit && surplus <= s.deposit + given)),
          `a claim holds its deposit or nothing, not ${surplus}`,
        );
      }
  }
}

const reviewAccounts = (p) => ({ ...review(p), taskValidationConfig: config(p) });
const claimants = (s) => s.people.filter((p) => live(s.w, p.claim));
const step = {
  claim: (s, p) => claim(p),
  submit: (s, p) => submit(p),
  complete: (s, p) => complete(p),
  accept: (s, p) => accept(p),
  auto_accept: (s, p) => accept(p, { auto: true }),
  request_changes: (s, p) =>
    tx(
      p,
      "request_changes",
      p.buyerProg.methods.requestChanges(arr(id32())).accounts({ ...review(p), creator: p.creator }),
      p.buyer,
    ),
  reject_task_result: (s, p) =>
    tx(
      p,
      "reject_task_result",
      p.buyerProg.methods
        .rejectTaskResult(arr(id32()))
        .accounts({
          ...review(p),
          worker: p.providerAgent,
          creator: p.creator,
          workerAuthority: p.workerAuthority,
          agentStats: agentStatsPda(p.providerAgent),
          systemProgram,
          workerCompletionBond: p.workerBond,
          creatorStats: creatorStatsPda(p.creator),
        }),
      p.buyer,
    ),
  reject_and_freeze: (s, p) => reject(p),
  dispute_rejection: (s, p) => challenge(p),
  release_claim: (s, p) =>
    tx(
      p,
      "release_claim",
      p.providerProg.methods
        .releaseClaim()
        .accounts({
          ...reviewAccounts(p),
          worker: p.providerAgent,
          systemProgram,
          workerCompletionBond: p.workerBond,
          creator: p.creator,
          workerStats: agentStatsPda(p.providerAgent),
          authority: p.workerAuthority,
        }),
      p.provider,
      [...p.F, rw(p.B), rw(p.W)],
    ),
  expire_claim: (s, p, c = p.crank) =>
    tx(
      p,
      "expire_claim",
      makeProgram(c)
        .methods.expireClaim()
        .accounts({
          ...reviewAccounts(p),
          worker: p.providerAgent,
          systemProgram,
          workerCompletionBond: p.workerBond,
          authority: c.publicKey,
          escrow: p.escrow,
          rentRecipient: p.workerAuthority,
          bondCreator: p.creator,
          agentStats: agentStatsPda(p.providerAgent),
          treasury: p.admin.publicKey,
          creatorStats: null,
        }),
      c,
      [...p.F, rw(p.B), rw(p.W)],
    ),
  cancel_task: (s) => cancel(s.w, claimants(s)),
  reclaim_terminal_claim: (s, p) =>
    tx(
      p,
      "reclaim_terminal_claim",
      makeProgram(p.crank)
        .methods.reclaimTerminalClaim()
        .accounts({
          authority: p.crank.publicKey,
          task: p.task,
          claim: p.claim,
          taskSubmission: p.submission,
          taskValidationConfig: config(p),
          worker: p.providerAgent,
          protocolConfig: p.protocolPda,
          treasury: p.admin.publicKey,
          rentRecipient: p.workerAuthority,
          creator: p.creator,
        }),
      p.crank,
      [...p.F, rw(p.B), rw(p.W)],
    ),
  distribute_ghost_share: (s, p) =>
    tx(
      p,
      "distribute_ghost_share",
      makeProgram(p.crank)
        .methods.distributeGhostShare()
        .accounts({
          ...review(p),
          escrow: p.escrow,
          worker: p.providerAgent,
          treasury: p.admin.publicKey,
          creator: p.creator,
          workerAuthority: p.workerAuthority,
          operator: null,
          referrer: null,
          cranker: p.crank.publicKey,
          systemProgram,
        }),
      p.crank,
    ),
  post_worker_bond: (s, p) =>
    tx(
      p,
      "post_completion_bond",
      p.providerProg.methods
        .postCompletionBond(1)
        .accounts({
          task: p.task,
          protocolConfig: p.protocolPda,
          completionBond: p.workerBond,
          worker: p.providerAgent,
          workerClaim: p.claim,
          authority: p.workerAuthority,
          systemProgram,
        }),
      p.provider,
    ),
  post_creator_bond: ({ w }) =>
    tx(
      w,
      "post_completion_bond",
      w.buyerProg.methods
        .postCompletionBond(0)
        .accounts({
          task: w.task,
          protocolConfig: w.protocolPda,
          completionBond: w.creatorBond,
          worker: null,
          workerClaim: null,
          authority: w.creator,
          systemProgram,
        }),
      w.buyer,
    ),
  reclaim_worker_bond: (s, p) =>
    tx(
      p,
      "reclaim_completion_bond",
      makeProgram(p.crank)
        .methods.reclaimCompletionBond(1)
        .accounts({ task: p.task, completionBond: p.workerBond, party: p.workerAuthority, systemProgram }),
      p.crank,
    ),
  reclaim_creator_bond: ({ w }) =>
    tx(
      w,
      "reclaim_completion_bond",
      makeProgram(w.crank)
        .methods.reclaimCompletionBond(0)
        .accounts({ task: w.task, completionBond: w.creatorBond, party: w.creator, systemProgram }),
      w.crank,
    ),
  close_task: ({ w }) => close(w),
};

async function rejectFrozen(s, p, ruling) {
  const bond = disputeBondPda(p.task),
    prefix = [...p.F, rw(p.B), rw(p.W), rw(p.T), ...p.fees];
  const accounts = { ...settlement(p), disputeBond: bond };
  if (ruling === null)
    return tx(
      p,
      "expire_reject_frozen",
      makeProgram(p.crank)
        .methods.expireRejectFrozen()
        .accounts({ ...accounts, authority: p.crank.publicKey }),
      p.crank,
      prefix,
    );
  const votes = await configureTestMultisig(p);
  return tx(
    p,
    "resolve_reject_frozen",
    makeProgram(p.admin)
      .methods.resolveRejectFrozen(ruling, arr(id32()), "agenc://ruling/1")
      .accounts({ ...accounts, authority: p.admin.publicKey }),
    votes.approvers.slice(0, 2),
    prefix,
    null,
    votes.remainingAccounts.slice(0, 2),
  );
}
step.rule_freeze_for_worker = (s, p) => rejectFrozen(s, p, true);
step.rule_freeze_for_buyer = (s, p) => rejectFrozen(s, p, false);
step.expire_reject_frozen = (s, p) => rejectFrozen(s, p, null);

step.accept_turn_down = (s, p) => {
  const at = live(p, p.submission) ? decode(p.svm, "TaskSubmission", p.submission).review_deadline_at : new BN(0);
  return tx(
    p,
    "accept_turn_down",
    p.providerProg.methods
      .acceptTurnDown(at)
      .accounts({ ...settlement(p), disputeBond: disputeBondPda(p.task), authority: p.workerAuthority }),
    p.provider,
    [...p.F, rw(p.B), rw(p.W), rw(p.T), ...p.fees],
  );
};

async function initiate(s, p, byBuyer) {
  const id = id32(),
    dispute = derive("dispute", id),
    bond = disputeBondPda(dispute),
    kind = s.r.int(3);
  const agent = byBuyer ? p.buyerAgent : p.providerAgent,
    signer = byBuyer ? p.buyer : p.provider;
  await tx(
    p,
    byBuyer ? "initiate_dispute" : "initiate_dispute_worker",
    makeProgram(signer)
      .methods.initiateDispute(arr(id), arr(p.taskId), arr(id32()), kind, "evidence")
      .accounts({
        dispute,
        task: p.task,
        agent,
        authorityRateLimit: derive("authority_rate_limit", signer.publicKey),
        protocolConfig: p.protocolPda,
        initiatorClaim: byBuyer ? null : p.claim,
        workerAgent: byBuyer ? p.providerAgent : null,
        workerClaim: byBuyer ? p.claim : null,
        taskSubmission: byBuyer ? null : p.submission,
        authority: signer.publicKey,
        systemProgram,
        disputeBond: bond,
      }),
    signer,
    [...p.F, rw(byBuyer ? p.B : p.W)],
  );
  s.disputes.push({ dispute, bond, p, byBuyer, agent, signer });
}
step.buyer_files = (s, p) => initiate(s, p, true);
step.worker_files = (s, p) => initiate(s, p, false);
const filed = (d) => ({
  ...disputeAccounts({ ...d.p, dispute: d.dispute, disputeBond: d.bond }),
  taskValidationConfig: config(d.p),
  disputeOperator: d.p.operator,
  disputeReferrer: d.p.referrer,
});
const onDispute = {
  resolve_dispute: async (s, d, approve = s.r.chance(0.5)) => {
    const resolverAssignment = await seatTestAuthorityResolver(d.p);
    return tx(
      d.p,
      "resolve_dispute",
      makeProgram(d.p.admin)
        .methods.resolveDispute(approve, arr(id32()), "agenc://ruling/1")
        .accounts({
          ...filed(d),
          authority: d.p.admin.publicKey,
          resolverAssignment,
          agentStats: agentStatsPda(d.p.providerAgent),
          treasuryTokenAccount: null,
          bondTreasury: d.p.admin.publicKey,
        }),
      d.p.admin,
      [rw(d.p.L), ...d.p.fees],
    );
  },
  expire_dispute: (s, d) =>
    tx(
      d.p,
      "expire_dispute",
      makeProgram(d.p.crank)
        .methods.expireDispute()
        .accounts({ ...filed(d), authority: d.p.crank.publicKey }),
      d.p.crank,
      [rw(d.p.L)],
    ),
  cancel_dispute: (s, d) =>
    tx(
      d.p,
      "cancel_dispute",
      makeProgram(d.signer)
        .methods.cancelDispute()
        .accounts({
          ...filed(d),
          authority: d.signer.publicKey,
          respondent: d.byBuyer ? d.p.workerAuthority : d.p.creator,
        }),
      d.signer,
      [...d.p.F, rw(d.p.B), rw(d.p.W)],
      null,
      d.byBuyer ? [rw(d.p.providerAgent)] : [rw(d.p.providerAgent), ...(config(d.p) ? [rw(d.p.validation)] : [])],
    ),
  settle_dispute_claim: (s, d, p = s.r.pick(s.people)) =>
    tx(
      p,
      "settle_dispute_claim",
      makeProgram(p.crank)
        .methods.settleDisputeClaim()
        .accounts({
          protocolConfig: p.protocolPda,
          dispute: d.dispute,
          task: p.task,
          claim: p.claim,
          worker: p.providerAgent,
          taskSubmission: p.submission,
          taskValidationConfig: config(p),
          authority: p.crank.publicKey,
          workerAuthority: p.workerAuthority,
        }),
      p.crank,
      [...p.F, rw(p.W)],
    ),
  apply_dispute_slash: (s, d) =>
    tx(
      d.p,
      "apply_dispute_slash",
      makeProgram(d.p.crank)
        .methods.applyDisputeSlash()
        .accounts({
          ...filed(d),
          workerAgent: d.p.providerAgent,
          workerAuthority: d.p.workerAuthority,
          treasury: d.p.admin.publicKey,
          authority: d.p.crank.publicKey,
          escrow: s.token ? d.p.escrow : null,
          creator: s.token ? d.p.creator : null,
          treasuryTokenAccount: d.p.T,
        }),
      d.p.crank,
      [rw(d.p.L), rw(d.p.W)],
    ),
  apply_initiator_slash: (s, d) =>
    tx(
      d.p,
      "apply_initiator_slash",
      makeProgram(d.p.crank)
        .methods.applyInitiatorSlash()
        .accounts({
          dispute: d.dispute,
          initiatorAgent: d.agent,
          protocolConfig: d.p.protocolPda,
          treasury: d.p.admin.publicKey,
          authority: d.p.crank.publicKey,
        }),
      d.p.crank,
    ),
};

/** Every wallet of this task that can be owed tokens, with its account. */
const wallets = (s) =>
  [
    [s.w.creator, s.w.B, s.w.buyer],
    ...s.people.map((p) => [p.workerAuthority, p.W, p.provider]),
    [s.w.admin.publicKey, s.w.T, s.w.admin],
    ...(s.w.operator ? [[s.w.operator, s.w.fees[0]?.pubkey]] : []),
    ...(s.w.referrer ? [[s.w.referrer, s.w.fees[1]?.pubkey]] : []),
  ].filter((row) => s.token && row[1]);
const frozen = (w, k) => live(w, k) && w.svm.getAccount(k).data[108] === 2;
const onWallet = {
  freeze: (s, [, account]) => {
    freeze(s.w, s.w.mint, account);
  },
  thaw: (s, [, account]) => {
    freeze(s.w, s.w.mint, account, false);
  },
  empty_and_close: (s, [owner, account, key]) => {
    if (!key) throw new Error("refused");
    const vault = (s.w.sink ??= fund(s.w, s.w.mint, s.w.modAuth, 0));
    const amount = Buffer.alloc(8);
    amount.writeBigUInt64LE(bal(s.w, account));
    const mine = { pubkey: owner, isSigner: true, isWritable: true };
    expectOk(
      sendMany(
        s.w.svm,
        [
          new TransactionInstruction({
            programId: P,
            keys: [rw(account), rw(vault), mine],
            data: Buffer.concat([Buffer.from([3]), amount]),
          }),
          new TransactionInstruction({ programId: P, keys: [rw(account), mine, mine], data: Buffer.from([9]) }),
        ],
        [key],
      ),
      "close an own token account",
    );
  },
  reopen: (s, [, , key]) => {
    if (!key) throw new Error("refused");
    fund(s.w, s.w.mint, key, 20_000_000);
  },
  withdraw_token_credit: (s, [owner]) => withdraw(s.w, owner),
};

/** Anybody may send lamports to any address, and tokens to the vault. Neither may block an exit or be booked as somebody's money. */
async function gift(s) {
  const { w, r } = s,
    giver = w.modAuth,
    target = r.pick(
      [
        ["escrow", w.escrow],
        ["ledger", w.L],
        ["vault", w.V],
        ["task", w.task],
        ["freeze bond", disputeBondPda(w.task)],
        ["creator bond", w.creatorBond],
        ["validation", w.validation],
        ...s.people.flatMap((p) => [
          ["claim", p.claim],
          ["submission", p.submission],
          ["worker bond", p.workerBond],
        ]),
        ...s.disputes.map((d) => ["dispute bond", d.bond]),
      ].filter((row) => row[1]),
    );
  if (s.token && target[0] === "vault" && live(w, w.V) && r.chance(0.7)) {
    const account = (w.gifts ??= fund(w, w.mint, giver, 5_000_000)),
      units = BigInt(1 + r.int(400_000)),
      amount = Buffer.alloc(8);
    amount.writeBigUInt64LE(units);
    if (bal(w, account) < units) throw new Error("refused");
    expectOk(
      sendMany(
        w.svm,
        [
          new TransactionInstruction({
            programId: P,
            keys: [rw(account), rw(w.V), { pubkey: giver.publicKey, isSigner: true, isWritable: true }],
            data: Buffer.concat([Buffer.from([3]), amount]),
          }),
        ],
        [giver],
      ),
      "token gift",
    );
    s.tokenGifts += units;
    return;
  }
  const lamports = r.pick([1, 5_000, 890_880, 5_000_000, 12_345_678]);
  expectOk(
    sendMany(w.svm, [SystemProgram.transfer({ fromPubkey: giver.publicKey, toPubkey: target[1], lamports })], [giver]),
    "gift",
  );
  s.gifts.set(String(target[1]), (s.gifts.get(String(target[1])) ?? 0n) + BigInt(lamports));
}

const byKind = (kind) => {
  const reviewed = kind.endsWith("reviewed") || kind === "contest" || kind === "hire with fees";
  const weights = {
    claim: 5,
    submit: reviewed ? 10 : 1,
    complete: reviewed ? 0 : 5,
    accept: reviewed ? 3 : 0,
    auto_accept: reviewed ? 2 : 0,
    request_changes: reviewed ? 2 : 0,
    reject_task_result: reviewed ? 3 : 0,
    reject_and_freeze: reviewed ? 5 : 0,
    dispute_rejection: reviewed ? 8 : 0,
    rule_freeze_for_worker: reviewed ? 3 : 0,
    rule_freeze_for_buyer: reviewed ? 3 : 0,
    expire_reject_frozen: reviewed ? 1 : 0,
    accept_turn_down: reviewed ? 1 : 0,
    release_claim: 2,
    expire_claim: 2,
    cancel_task: 1,
    reclaim_terminal_claim: 1,
    distribute_ghost_share: kind === "contest" ? 2 : 0,
    post_worker_bond: 1,
    post_creator_bond: 1,
    reclaim_worker_bond: 1,
    reclaim_creator_bond: 1,
    buyer_files: 2,
    worker_files: 3,
  };
  return Object.entries(weights).flatMap(([name, n]) => Array(n).fill(name));
};

const watched = (s) =>
  [
    s.w.escrow,
    s.w.L,
    s.w.V,
    s.w.creatorBond,
    disputeBondPda(s.w.task),
    ...s.people.flatMap((p) => [p.claim, p.submission, p.workerBond]),
    ...s.disputes.map((d) => d.bond),
  ].filter(Boolean);
/** The chain drops an account without lamports together with its bytes. This SVM keeps the bytes. */
function purge(s) {
  for (const key of watched(s)) {
    const account = s.w.svm.getAccount(key);
    if (account && Number(account.lamports) === 0 && account.data.length)
      s.w.svm.setAccount(key, {
        lamports: 0,
        data: Buffer.alloc(0),
        owner: systemProgram,
        executable: false,
        rentEpoch: 0,
      });
  }
}

/** The next transaction also refills one address, which it may just have closed. */
function refill(s) {
  const { svm } = s.w,
    plain = svm.sendTransaction.bind(svm),
    giver = s.w.modAuth,
    target = s.r.pick(watched(s));
  const keys = new Map(
    [s.w.buyer, s.w.crank, s.w.admin, giver, ...s.people.map((p) => p.provider)].map((k) => [
      k.publicKey.toBase58(),
      k,
    ]),
  );
  svm.sendTransaction = (packet) => {
    const names = packet.instructions && packet.signatures.map((row) => row.publicKey.toBase58());
    if (!names || !names.every((name) => keys.has(name))) return plain(packet);
    const lamports = 5_000_000;
    const both = new Transaction().add(
      ...packet.instructions,
      SystemProgram.transfer({ fromPubkey: giver.publicKey, toPubkey: target, lamports }),
    );
    both.recentBlockhash = svm.latestBlockhash();
    both.feePayer = packet.feePayer;
    both.sign(...new Set([...names.map((name) => keys.get(name)), giver]));
    const result = plain(both);
    if (!(result instanceof FailedTransactionMetadata)) {
      s.gifts.set(String(target), (s.gifts.get(String(target)) ?? 0n) + BigInt(lamports));
      s.log.push("refill");
    }
    return result;
  };
  return () => {
    svm.sendTransaction = plain;
  };
}

/** A refusal by the program or the chain is an answer. Anything else is a mistake in this test. */
const suspicious =
  /ArithmeticOverflow|CorruptedData|panicked|UnbalancedInstruction|InsufficientFundsForRent|ExternalAccount|AccountDidNotSerialize|InvalidRealloc|exceeded CUs|ComputationalBudgetExceeded|ProgramFailedToComplete|insufficient lamports|InsufficientEscrow/;
async function attempt(s, name, work, seen) {
  s.w.svm.expireBlockhash();
  const undo = !seen.quiet && !s.token && name !== "gift" && s.r.chance(0.06) ? refill(s) : null;
  try {
    await work();
  } catch (error) {
    const text = String(error.message);
    if (!/unexpectedly FAILED|refused/.test(text)) throw new Error(`${name}: ${text.slice(0, 1500)}`, { cause: error });
    const code =
      /Error Code: (\w+)/.exec(text)?.[1] ??
      /custom program error: (\w+)/.exec(text)?.[1] ??
      text.split("\n")[0].slice(0, 90);
    const key = `${name} ${code}`;
    count(seen.refused, key);
    if (name !== "gift" && suspicious.test(text))
      seen.odd.set(
        key,
        `${s.kind} ${s.token ? "USDC" : "SOL"} seed ${s.seed}: ${text.split("\n").slice(-6).join(" | ").slice(0, 700)}`,
      );
    return false;
  } finally {
    undo?.();
    purge(s);
  }
  count(seen.landed, name);
  s.log.push(name);
  return true;
}

const JUMPS = [1, 60, 600, 3_000, 3_601, 7_300, 30_000, 86_401, 172_801, 259_201, 604_801];
export async function walk(s, steps, seen) {
  const { r } = s,
    names = byKind(s.kind);
  for (let i = 0; i < steps; i++) {
    if (r.chance(0.12)) {
      const secs = r.pick(JUMPS);
      warpSeconds(s.w.svm, secs);
      s.log.push(`+${secs}s`);
    }
    // Try until something lands, so that a walk of n steps is n events in the life of the task.
    for (let tries = 0, landed = false; tries < 9 && !landed; tries++) {
      const roll = r.next(),
        p = r.pick(s.people);
      if (roll < 0.012) landed = await attempt(s, "gift", () => gift(s), seen);
      else if (roll < 0.18 && s.disputes.length) {
        const [name, work] = r.pick(Object.entries(onDispute));
        landed = await attempt(s, name, () => work(s, r.pick(s.disputes)), seen);
      } else if (roll < 0.25 && s.token) {
        const [name, work] = r.pick(Object.entries(onWallet)),
          row = r.pick(wallets(s));
        if (
          name === "freeze"
            ? !live(s.w, row[1]) || frozen(s.w, row[1])
            : name === "thaw"
              ? !frozen(s.w, row[1])
              : name === "reopen"
                ? live(s.w, row[1])
                : name === "empty_and_close" && (!live(s.w, row[1]) || frozen(s.w, row[1]))
        )
          continue;
        landed = await attempt(s, name, async () => work(s, row), seen);
      } else {
        const name = r.pick(names);
        if (name === "cancel_task" && r.chance(0.6)) continue;
        // A bond that is not there settles as a no-op. That is worth a try now and then only.
        if (
          name.startsWith("reclaim_") &&
          name.endsWith("_bond") &&
          !live(s.w, name === "reclaim_worker_bond" ? p.workerBond : s.w.creatorBond) &&
          r.chance(0.95)
        )
          continue;
        landed = await attempt(s, name, () => step[name](s, p), seen);
      }
      if (landed) solvent(s);
    }
    if (status(s.w) === "Closed" && !leftovers(s).length) return;
  }
}

/** Accounts that must not outlive the task: they hold somebody's money or rent. */
const leftovers = (s) =>
  [
    ["escrow", s.w.escrow],
    ["ledger", s.w.L],
    ["vault", s.w.V],
    ["freeze bond", disputeBondPda(s.w.task)],
    ["creator bond", s.w.creatorBond],
    ...s.people.flatMap((p, i) => [
      [`claim ${i}`, p.claim],
      [`submission ${i}`, p.submission],
      [`worker bond ${i}`, p.workerBond],
    ]),
    ...s.disputes.map((d, i) => [`dispute bond ${i}`, d.bond]),
  ]
    .filter(([, key]) => key && live(s.w, key))
    .map(([name]) => name);

function openFor(w, owner, account) {
  const at = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  expectOk(
    sendMany(
      w.svm,
      [
        new TransactionInstruction({
          programId: ASSOCIATED_TOKEN_PROGRAM_ID,
          keys: [at(w.crank.publicKey, true, true), at(account, true), at(owner), at(w.mint), at(systemProgram), at(P)],
          data: Buffer.alloc(0),
        }),
      ],
      [w.crank],
    ),
    "an outsider opens a token account for a wallet",
  );
}

/** Everybody takes what is theirs. `who`: which of the parties still acts. Outsiders always may, judges never do. */
async function drain(s, who, seen) {
  const { w, people, disputes } = s,
    creator = who !== "workers",
    workers = who !== "creator";
  if (s.token)
    for (const row of wallets(s)) {
      if (frozen(w, row[1])) onWallet.thaw(s, row);
      else if (!live(w, row[1])) openFor(w, row[0], row[1]);
    }
  const quiet = { quiet: true, refused: new Map(), landed: seen.landed, odd: seen.odd };
  let idle = 0;
  for (let round = 0; round < 60 && idle < 6; round++) {
    let moved = false;
    const go = async (name, work) => {
      if (await attempt(s, name, work, quiet)) {
        moved = true;
        solvent(s);
      }
    };
    if (status(w) === "Closed" && !leftovers(s).length) break;
    for (const p of people) {
      if (status(w) !== "Closed") {
        await go("expire_reject_frozen", () => step.expire_reject_frozen(s, p));
        if (live(w, p.claim))
          for (const name of ["auto_accept", "distribute_ghost_share", "expire_claim", "reclaim_terminal_claim"])
            await go(name, () => step[name](s, p));
        if (workers && live(w, p.claim)) await go("release_claim", () => step.release_claim(s, p));
      }
      if (live(w, p.workerBond)) await go("reclaim_worker_bond", () => step.reclaim_worker_bond(s, p));
    }
    for (const d of disputes) {
      for (const name of ["expire_dispute", "apply_dispute_slash", "apply_initiator_slash"])
        if (!d[name])
          await go(name, async () => {
            await onDispute[name](s, d);
            d[name] = true;
          });
      for (const p of people)
        if (live(w, p.claim)) await go("settle_dispute_claim", () => onDispute.settle_dispute_claim(s, d, p));
    }
    if (status(w) === "Closed")
      for (const p of people)
        for (const key of [p.submission, p.claim])
          if (live(w, key))
            await go("reclaim_orphan_task_child", () =>
              tx(
                p,
                "reclaim_orphan_task_child",
                makeProgram(p.crank)
                  .methods.reclaimOrphanTaskChild()
                  .accounts({
                    child: key,
                    parentTask: p.task,
                    workerAgent: p.providerAgent,
                    rentRecipient: p.workerAuthority,
                    authority: p.crank.publicKey,
                  }),
                p.crank,
              ),
            );
    if (creator && live(w, w.escrow)) await go("cancel_task", () => step.cancel_task(s));
    if (live(w, w.creatorBond)) await go("reclaim_creator_bond", () => step.reclaim_creator_bond(s));
    if (s.token && live(w, w.L))
      for (const row of wallets(s)) await go("withdraw_token_credit", () => onWallet.withdraw_token_credit(s, row));
    if (creator && status(w) !== "Closed") await go("close_task", () => step.close_task(s));
    if (!moved) {
      idle++;
      warpSeconds(w.svm, [3_601, 86_401, 172_801, 259_201, 604_801, 1_209_601][idle - 1] ?? 604_801);
    } else idle = 0;
  }
  return quiet;
}

/** Without the buyer nobody can cancel a task that has places left, or close an ended one: only the buyer's own reward and rents wait. */
function waitsForBuyer({ w }) {
  const end = status(w);
  const idle = end === "Open" || (end === "InProgress" && Number(decode(w.svm, "Task", w.task).current_workers) === 0);
  return idle ? ["escrow", "ledger", "vault", "creator bond"] : ["escrow"];
}

/** Ends a walk. `who` still acts: "all", only the "creator", or only the "workers". Outsiders always may, judges never do. */
export async function finish(s, who, seen) {
  const quiet = await drain(s, who, seen);
  const end = status(s.w);
  if (who !== "workers")
    assert.equal(end, "Closed", `the task closes, refused: ${[...quiet.refused.keys()].join("; ")}`);
  const allowed = who === "workers" ? waitsForBuyer(s) : [];
  // The rent of a delivery that was sent back returns to its worker once the buyer closes the task.
  const left = leftovers(s).filter(
    (name) => !allowed.includes(name) && !(who === "workers" && name.startsWith("submission")),
  );
  assert.deepEqual(left, [], `nothing is left behind, refused: ${[...quiet.refused.keys()].join("; ")}`);
}
