// Account builders for docs/USDC_SPEC.md. All mints and signers are local fixtures.
import { sendBudgeted, uri64 } from "./token-packets.mjs";
import { TransactionInstruction } from "@solana/web3.js";
import {
  arr, enc, pda, id32, BN, Keypair, SystemProgram, MINT_SIZE,
  TOKEN_PROGRAM_ID as P, ASSOCIATED_TOKEN_PROGRAM_ID as X,
  createInitializeMintInstruction, createAssociatedTokenAccountInstruction,
  createMintToInstruction, getAssociatedTokenAddressSync, makeProgram, send,
  sendMany, expectOk, configureTestMultisig, isClosed, taskModV2Pda, moderationBlockPda,
} from "./harness.mjs";

export const ro = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });
export const rw = (pubkey) => ({ ...ro(pubkey), isWritable: true });
export const derive = (seed, ...keys) => pda([enc(seed), ...keys.map(k => k.toBuffer?.() ?? Buffer.from(k))])[0];
export const ata = (mint, wallet) => getAssociatedTokenAddressSync(mint, wallet, true);
export const entry = mint => derive("reward_mint", mint);
export const ledger = task => derive("token_ledger", task);
export const ingress = (mint, task) => [ro(entry(mint)), rw(ledger(task))];
export const custody = (mint, task) => {
  const escrow = derive("escrow", task);
  return [rw(ledger(task)), ro(escrow), rw(ata(mint, escrow)), ro(mint), ro(P)];
};
export const claimPrefix = (mint, task, worker) => [...custody(mint, task), rw(ata(mint, worker)), ro(X)];
export const amount = (n) => new BN(String(n));

export async function makeMint(w, tokenProgram = P, decimals = 6) {
  const mint = Keypair.generate();
  const lamports = Number(w.svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE)));
  // InitializeMint uses a one-byte option tag on the wire, unlike mint account data.
  const init = createInitializeMintInstruction(mint.publicKey, decimals, w.admin.publicKey, w.admin.publicKey, tokenProgram);
  init.data = Buffer.concat([init.data.subarray(0, 35), w.admin.publicKey.toBuffer()]);
  expectOk(sendMany(w.svm, [
    SystemProgram.createAccount({ fromPubkey: w.admin.publicKey, newAccountPubkey: mint.publicKey,
      lamports, space: MINT_SIZE, programId: tokenProgram }),
    init,
  ], [w.admin, mint]), "create local mint with freeze authority");
  return mint.publicKey;
}

export async function policyIx(w, mint, {
  enabled = true, floors = enabled ? [1_000_000, 300_000, 600_000] : [0, 0, 0], votes = 2,
} = {}) {
  const approvals = await configureTestMultisig(w);
  return makeProgram(w.admin).methods
    .setRewardMint(enabled, ...floors.map(amount))
    .accounts({ protocolConfig: w.protocolPda, rewardMint: mint, entry: entry(mint),
      treasury: w.admin.publicKey, treasuryTokenAccount: ata(mint, w.admin.publicKey),
      authority: w.admin.publicKey, systemProgram: SystemProgram.programId, tokenProgram: P,
      associatedTokenProgram: X })
    .remainingAccounts(approvals.remainingAccounts.slice(0, votes)).instruction();
}

export async function govern(w, mint, opts) {
  const ix = await policyIx(w, mint, opts);
  return expectOk(send(w.svm, ix, w.testMultisig.approvers), "set reward mint");
}

export function fund(w, mint, owner, units) {
  const account = ata(mint, owner.publicKey);
  const ixs = [];
  if (isClosed(w.svm, account)) {
    ixs.push(createAssociatedTokenAccountInstruction(owner.publicKey, account, owner.publicKey, mint));
  }
  if (units) ixs.push(createMintToInstruction(mint, account, w.admin.publicKey, units));
  if (ixs.length) expectOk(sendMany(w.svm, ixs, [owner, ...(units && !owner.publicKey.equals(w.admin.publicKey) ? [w.admin] : [])]), "fund ATA");
  return account;
}

export function freeze(w, mint, account, frozen = true) {
  const ix = new TransactionInstruction({ programId: P,
    keys: [rw(account), ro(mint), { ...ro(w.admin.publicKey), isSigner: true }],
    data: Buffer.from([frozen ? 10 : 11]) });
  expectOk(send(w.svm, ix, [w.admin]), "freeze or thaw");
}

export async function publish(w, task, jobHash = id32()) {
  const taskModeration = taskModV2Pda(task, jobHash, w.modAuth.publicKey)[0];
  const taskJobSpec = derive("task_job_spec", task);
  const common = { moderationConfig: w.modCfg, task, taskModeration, moderationAttestor: null, systemProgram: SystemProgram.programId };
  const submit = (label, ix, signers) => w.mint ? sendBudgeted(w, label, ix, signers) : send(w.svm, ix, signers);
  const moderation = expectOk(submit("record_task_moderation", await makeProgram(w.modAuth).methods
    .recordTaskModeration(arr(jobHash), 0, 0, amount(0), arr(id32()), arr(id32()), amount(0))
    .accounts({ ...common, moderator: w.modAuth.publicKey, rentPayer: w.modAuth.publicKey })
    .instruction(), [w.modAuth]), "moderate task");
  const publication = expectOk(submit("set_task_job_spec", await w.buyerProg.methods
    .setTaskJobSpec(arr(jobHash), uri64("agenc://job-spec/sha256/"), w.modAuth.publicKey)
    .accounts({ ...common, protocolConfig: w.protocolPda, moderationBlock: moderationBlockPda(jobHash)[0],
      taskJobSpec, creator: w.buyer.publicKey }).instruction(), [w.buyer]), "publish task");
  return { moderation, publication };
}
