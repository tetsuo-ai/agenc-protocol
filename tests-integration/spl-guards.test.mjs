// Token review freezes custody until the ruling or timeout. Expiry never spends vault rent.
import { govern, fund, ingress, claimPrefix, custody, rw, ledger, ata } from "./token-task-fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { SystemProgram } from "@solana/web3.js";
import {
  MINT_SIZE, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  createInitializeMintInstruction, createAssociatedTokenAccountInstruction,
  createMintToInstruction, getAssociatedTokenAddressSync,
} from "./spl-token-legacy.mjs";
import {
  enc, arr, pda, id32, coder,
  makeProgram, send, sendMany, expectOk, decode, isClosed, tokenAmount,
  freshWorld, taskModV2Pda, moderationBlockPda,
  BN, Keypair, agentStatsPda,
} from "./harness.mjs";
import { Buffer } from "node:buffer";

const REWARD = 5_000_000;

// Create a mint + funded buyer ATA, then a token-denominated task
// (CreatorReview when manual, AUTO otherwise) with moderation published and the
// provider's claim (+ optional submission).
async function setupTokenTask(w, { submit = false, manual = true } = {}) {
  const mint = Keypair.generate();
  const rent = Number(w.svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE)));
  expectOk(sendMany(w.svm, [
    SystemProgram.createAccount({ fromPubkey: w.admin.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeMintInstruction(mint.publicKey, 0, w.admin.publicKey, null),
  ], [w.admin, mint]), "spl:mint");
  const buyerAta = getAssociatedTokenAddressSync(mint.publicKey, w.buyer.publicKey);
  expectOk(sendMany(w.svm, [
    createAssociatedTokenAccountInstruction(w.admin.publicKey, buyerAta, w.buyer.publicKey, mint.publicKey),
    createMintToInstruction(mint.publicKey, buyerAta, w.admin.publicKey, REWARD),
  ], [w.admin]), "spl:ata+fund");

  await govern(w, mint.publicKey);
  const workerAta = fund(w, mint.publicKey, w.provider, REWARD / 10);
  const taskId = id32();
  const [task] = pda([enc("task"), w.buyer.publicKey.toBuffer(), Buffer.from(taskId)]);
  const [escrow] = pda([enc("escrow"), task.toBuffer()]);
  const [rateLimit] = pda([enc("authority_rate_limit"), w.buyer.publicKey.toBuffer()]);
  const [validation] = pda([enc("task_validation"), task.toBuffer()]);
  const [attestor] = pda([enc("task_attestor"), task.toBuffer()]);
  const [hireRecord] = pda([enc("hire"), task.toBuffer()]);
  const escrowAta = getAssociatedTokenAddressSync(mint.publicKey, escrow, true);
  const now = Number(w.svm.getClock().unixTimestamp);
  const desc = Buffer.alloc(64);
  desc.set(crypto.randomBytes(32), 0);
  expectOk(send(w.svm, await w.buyerProg.methods
    .createTask(arr(taskId), new BN(1), arr(desc), new BN(REWARD), 1, new BN(now + 3600), 0, null, 0, mint.publicKey, null, 0)
    .accounts({ task, escrow, protocolConfig: w.protocolPda, creatorAgent: w.buyerAgent, authorityRateLimit: rateLimit, authority: w.buyer.publicKey, creator: w.buyer.publicKey, systemProgram: SystemProgram.programId, rewardMint: mint.publicKey, creatorTokenAccount: buyerAta, tokenEscrowAta: escrowAta, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID })
    .remainingAccounts(ingress(mint.publicKey, task)).instruction(), [w.buyer]), "token create_task");
  if (manual) {
    expectOk(send(w.svm, await w.buyerProg.methods
      .configureTaskValidation(1, new BN(3600), 0, null)
      .accounts({ task, taskValidationConfig: validation, taskAttestorConfig: attestor, protocolConfig: w.protocolPda, hireRecord, creator: w.buyer.publicKey, systemProgram: SystemProgram.programId })
      .instruction(), [w.buyer]), "token CreatorReview");
  }

  const modProg = makeProgram(w.modAuth);
  const jobHash = id32();
  const [taskMod] = taskModV2Pda(task, jobHash, w.modAuth.publicKey);
  const [jobSpec] = pda([enc("task_job_spec"), task.toBuffer()]);
  expectOk(send(w.svm, await modProg.methods
    .recordTaskModeration(arr(jobHash), 0, 0, new BN(0), arr(Buffer.alloc(32, 1)), arr(Buffer.alloc(32, 2)), new BN(0))
    .accounts({ moderationConfig: w.modCfg, task, taskModeration: taskMod, moderator: w.modAuth.publicKey, moderationAttestor: null, systemProgram: SystemProgram.programId, rentPayer: w.modAuth.publicKey })
    .instruction(), [w.modAuth]), "task-mod");
  expectOk(send(w.svm, await w.buyerProg.methods
    .setTaskJobSpec(arr(jobHash), "agenc://job-spec/sha256/spl", w.modAuth.publicKey)
    .accounts({ protocolConfig: w.protocolPda, task, moderationConfig: w.modCfg, taskModeration: taskMod, moderationAttestor: null, moderationBlock: moderationBlockPda(jobHash)[0], taskJobSpec: jobSpec, creator: w.buyer.publicKey, systemProgram: SystemProgram.programId })
    .instruction(), [w.buyer]), "publish");

  const [claim] = pda([enc("claim"), task.toBuffer(), w.providerAgent.toBuffer()]);
  expectOk(send(w.svm, await w.providerProg.methods
    .claimTaskWithJobSpec()
    .accounts({ task, taskJobSpec: jobSpec,
      hireRecord: pda([enc("hire"), task.toBuffer()])[0], legacyListing: null,
      moderationBlock: moderationBlockPda(jobHash)[0], claim,
      protocolConfig: w.protocolPda, worker: w.providerAgent,
      authority: w.provider.publicKey, systemProgram: SystemProgram.programId })
    .remainingAccounts(claimPrefix(mint.publicKey, task, w.provider.publicKey)).instruction(), [w.provider]), "claim");

  const [submission] = pda([enc("task_submission"), claim.toBuffer()]);
  if (submit) {
    const desc2 = Buffer.alloc(64);
    desc2.set(crypto.randomBytes(32), 0);
    expectOk(send(w.svm, await w.providerProg.methods
      .submitTaskResult(arr(id32()), arr(desc2))
      .accounts({ task, claim, taskValidationConfig: validation, taskSubmission: submission, protocolConfig: w.protocolPda, worker: w.providerAgent, authority: w.provider.publicKey, systemProgram: SystemProgram.programId })
      .remainingAccounts([...custody(mint.publicKey, task), rw(workerAta)]).instruction(), [w.provider]), "submit");
  }

  return { mint, task, escrow, escrowAta, validation, claim, submission };
}

test("F-7: reject_and_freeze preserves token escrow for adjudication", async () => {
  const w = await freshWorld({ moderationEnabled: true });
  const r = await setupTokenTask(w, { submit: true });

  const ataBefore = tokenAmount(w.svm, r.escrowAta);
  expectOk(
    send(w.svm, await w.buyerProg.methods
      .rejectAndFreeze(arr(id32()))
      .accounts({ task: r.task, claim: r.claim, taskValidationConfig: r.validation, taskSubmission: r.submission, protocolConfig: w.protocolPda, creator: w.buyer.publicKey, agentStats: agentStatsPda(w.providerAgent), systemProgram: SystemProgram.programId })
      .instruction(), [w.buyer]),
    "freeze token task",
  );

  assert.ok(decode(w.svm, "Task", r.task).status.RejectFrozen !== undefined);
  assert.equal(tokenAmount(w.svm, r.escrowAta), ataBefore);
});

test("F-4: expire_claim works on a token task and moves NO lamports out of the escrow PDA", async () => {
  const w = await freshWorld({ moderationEnabled: true });
  const r = await setupTokenTask(w, { submit: false, manual: false });

  // Warp past claim expiry + the 60s grace window so a neutral caller can expire.
  const clk = w.svm.getClock();
  clk.unixTimestamp = clk.unixTimestamp + 700_000n;
  w.svm.setClock(clk);

  const cleaner = Keypair.generate();
  w.svm.airdrop(cleaner.publicKey, BigInt(10e9));
  const escrowLamportsBefore = Number(w.svm.getBalance(r.escrow));
  // expire_claim's pure-no-show path requires the (canonical) bond accounts (#71);
  // no bond was posted, so the derived empty PDA no-ops.
  const [workerBond] = pda([enc("completion_bond"), r.task.toBuffer(), w.provider.publicKey.toBuffer()]);

  const expired = expectOk(send(w.svm, await makeProgram(cleaner).methods
    .expireClaim()
    .accounts({ creatorStats: null,
      authority: cleaner.publicKey, task: r.task, escrow: r.escrow, claim: r.claim,
      worker: w.providerAgent, protocolConfig: w.protocolPda, taskValidationConfig: null,
      taskSubmission: null, rentRecipient: w.provider.publicKey,
      workerCompletionBond: workerBond, bondCreator: w.buyer.publicKey,
      treasury: null, systemProgram: SystemProgram.programId, agentStats: null,
    })
    .remainingAccounts([...custody(r.mint.publicKey, r.task), rw(ata(r.mint.publicKey, w.buyer.publicKey)),
      rw(ata(r.mint.publicKey, w.provider.publicKey))]).instruction(), [cleaner]), "expire_claim on a token task (pre-fix: InsufficientFundsForRent)");

  // The cleanup reward was skipped: not one lamport left the rent-only escrow PDA,
  // and the token-denominated distributed counter was not polluted.
  assert.equal(Number(w.svm.getBalance(r.escrow)), escrowLamportsBefore, "escrow PDA lamports unchanged (rent intact)");
  assert.equal(Number(decode(w.svm, "TaskEscrow", r.escrow).distributed), 0, "no lamport pollution of distributed");
  assert.ok(isClosed(w.svm, r.claim), "claim closed");
  assert.equal(decode(w.svm, "Task", r.task).current_workers, 0, "worker count freed");
  const events = expired.logs()
    .filter((line) => line.startsWith("Program data: "))
    .map((line) => coder.events.decode(line.slice("Program data: ".length)))
    .filter((event) => event?.name === "TaskClaimExpired");
  assert.equal(events.length, 1, "one expiry event for a committed token claim expiry");
  assert.equal(events[0].data.task.toBase58(), r.task.toBase58());
  assert.equal(events[0].data.worker.toBase58(), w.providerAgent.toBase58());
  assert.equal(events[0].data.expired_by.toBase58(), cleaner.publicKey.toBase58());
  assert.equal(events[0].data.cleanup_reward.toString(), "0", "token expiry reports no SOL reward");
  assert.equal(events[0].data.task_reopened, true);
});

test("rev9: a token task's no-show cancel pays the claim deposit to the creator and still closes the token escrow", async () => {
  const w = await freshWorld({ moderationEnabled: true });
  const r = await setupTokenTask(w, { manual: false });
  const claimRent = BigInt(w.svm.minimumBalanceForRentExemption(BigInt(w.svm.getAccount(r.claim).data.length)));
  const deposit = BigInt(w.svm.getBalance(r.claim)) - claimRent;
  assert.equal(deposit, 0n, "only rent in the claim");
  const ledgerRent = BigInt(w.svm.getBalance(ledger(r.task)));
  assert.equal(tokenAmount(w.svm, r.escrowAta), BigInt(REWARD + REWARD / 10));

  const clk = w.svm.getClock();
  clk.unixTimestamp = clk.unixTimestamp + 3_700n; // past the task deadline
  w.svm.setClock(clk);
  w.svm.expireBlockhash();

  const buyerAta = getAssociatedTokenAddressSync(r.mint.publicKey, w.buyer.publicKey);
  const escrowRent = BigInt(w.svm.getBalance(r.escrow));
  const ataRent = BigInt(w.svm.getBalance(r.escrowAta));
  const recordRent = BigInt(w.svm.minimumBalanceForRentExemption(129n)); // the creator's first record
  const buyerBefore = BigInt(w.svm.getBalance(w.buyer.publicKey));
  const workerBefore = BigInt(w.svm.getBalance(w.provider.publicKey));
  const bond = (wallet) => pda([enc("completion_bond"), r.task.toBuffer(), wallet.toBuffer()])[0];
  expectOk(send(w.svm, await w.buyerProg.methods
    .cancelTask()
    .accounts({ task: r.task, escrow: r.escrow, authority: w.buyer.publicKey, protocolConfig: w.protocolPda,
      systemProgram: SystemProgram.programId, tokenEscrowAta: r.escrowAta, creatorTokenAccount: buyerAta,
      rewardMint: r.mint.publicKey, tokenProgram: TOKEN_PROGRAM_ID,
      creatorCompletionBond: bond(w.buyer.publicKey), workerCompletionBond: bond(w.provider.publicKey),
      workerBondAuthority: w.provider.publicKey, creatorAgent: null, agentStats: null, treasury: null,
      creatorStats: pda([enc("creator_stats"), w.buyer.publicKey.toBuffer()])[0] })
    .remainingAccounts([rw(ledger(r.task)), rw(ata(r.mint.publicKey, w.provider.publicKey)),
      { pubkey: r.claim, isSigner: false, isWritable: true },
      { pubkey: w.providerAgent, isSigner: false, isWritable: true },
      { pubkey: w.provider.publicKey, isSigner: false, isWritable: true },
    ])
    .instruction(), [w.buyer]), "token no-show cancel");

  assert.equal(tokenAmount(w.svm, buyerAta), BigInt(REWARD + REWARD / 10), "creator receives reward and deposit");
  assert.ok(isClosed(w.svm, r.escrowAta) && isClosed(w.svm, r.escrow) && isClosed(w.svm, r.claim), "token escrow, escrow and claim closed");
  assert.equal(BigInt(w.svm.getBalance(w.buyer.publicKey)) - buyerBefore, escrowRent + ataRent + ledgerRent - 5_000n - recordRent,
    "creator: both escrow rents and ledger rent, less the fee and its first record");
  assert.equal(BigInt(w.svm.getBalance(w.provider.publicKey)) - workerBefore, claimRent, "worker: claim rent only");
});
