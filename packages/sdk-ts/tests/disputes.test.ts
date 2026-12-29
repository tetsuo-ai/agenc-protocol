import { findTaskValidationConfigPda } from "../src/generated/index.js";
import { describe, it, expect } from "vitest";
import { AccountRole, address, createNoopSigner } from "@solana/kit";
import {
  // generated sync builders (used as the structural ground truth for account order)
  getInitiateDisputeInstructionDataDecoder,
  // P6.3: `getVoteDisputeInstructionDataDecoder` retired with `vote_dispute`.
  getResolveDisputeInstructionDataDecoder,
  getExpireDisputeInstructionDataDecoder,
  getCancelDisputeInstructionDataDecoder,
  getApplyDisputeSlashInstructionDataDecoder,
  getApplyInitiatorSlashInstructionDataDecoder,
  getResolveRejectFrozenInstructionDataDecoder,
  getExpireRejectFrozenInstructionDataDecoder,
  getAssignDisputeResolverInstructionDataDecoder,
  getRevokeDisputeResolverInstructionDataDecoder,
  getDisputeRejectionInstructionDataDecoder,
  findDisputeBondPda,
  findDisputeRejectionDisputeBondPda,
  findCreatorStatsPda,
  findWorkerStatsPda,
  findClaimPda,
  findDisputePda,
  // PDA helpers (to assert the facade really derived the bond accounts)
  findCreatorCompletionBondPda,
  findWorkerCompletionBondPda,
  findDisputeResolverPda,
  findTaskSubmissionPda,
  findHireRecordPda,
  findBidBookPda,
  AGENC_COORDINATION_PROGRAM_ADDRESS,
} from "../src/index.js";
// Import the facade module directly: the orchestrator wires re-exports into
// facade/index.ts separately, so this test must not depend on that wiring.
import * as facade from "../src/facade/disputes.js";

// Structural tests for the dispute facade: build each instruction through the facade
// and assert the program address, the account order, and that the encoded data
// round-trips through the matching generated decoder. Deterministic, no VM.
//
// Valid base58 placeholders; reused across cases for readability.
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const a = (s: string) => address(s);

// A handful of distinct valid addresses.
const TASK = a("HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK");
const AGENT = a("So11111111111111111111111111111111111111112");
const CREATOR = a("BPFLoaderUpgradeab1e11111111111111111111111");
const WORKER_AGENT = a("Stake11111111111111111111111111111111111111");
const WORKER_WALLET = a("Vote111111111111111111111111111111111111111");
const TREASURY = a("SysvarRent111111111111111111111111111111111");
// P6.3: the ARBITER placeholder is gone with the retired `voteDispute` structural test.
const CLAIM = a("SysvarS1otHashes111111111111111111111111111");
const DISPUTE = a("SysvarStakeHistory1111111111111111111111111");
const AUTHORITY_ADDR = a("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const AUTHORITY = createNoopSigner(AUTHORITY_ADDR);
const MULTISIG_APPROVER_A = createNoopSigner(
  a("LoaderV411111111111111111111111111111111111"),
);
const MULTISIG_APPROVER_B = createNoopSigner(
  a("SysvarC1ock11111111111111111111111111111111"),
);
const PARENT_TASK = a("Config1111111111111111111111111111111111111");
/** The ProtocolConfig owners of these fixtures (review R4-8). */
const OWNERS = [MULTISIG_APPROVER_A.address, MULTISIG_APPROVER_B.address];
const ACCEPTED_BID = a("ComputeBudget111111111111111111111111111111");
const BIDDER_STATE = a("Ed25519SigVerify111111111111111111111111111");

const programOf = (ix: { programAddress: string }) => ix.programAddress;
const order = (ix: { accounts: readonly { address: string }[] }) =>
  ix.accounts.map((acc) => acc.address);

describe("disputes facade (structural)", () => {
  it("initiateDispute: program, account order, data round-trip", async () => {
    const disputeId = new Uint8Array(32).fill(1);
    const taskId = new Uint8Array(32).fill(2);
    const evidenceHash = new Uint8Array(32).fill(3);
    const ix = await facade.initiateDispute({
      task: TASK,
      agent: AGENT,
      authority: AUTHORITY,
      disputeId,
      taskId,
      evidenceHash,
      resolutionType: 1,
      evidence: "ipfs://evidence",
    });

    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);
    // Account order per the generated builder: dispute, task, agent, authorityRateLimit,
    // protocolConfig, initiatorClaim, workerAgent(optional), workerClaim(optional),
    // taskSubmission(optional), authority, systemProgram.
    const accs = order(ix);
    expect(accs[1]).toBe(TASK);
    expect(accs[2]).toBe(AGENT);
    expect(accs[9]).toBe(AUTHORITY_ADDR);
    expect(accs[10]).toBe(SYSTEM_PROGRAM);
    // Revision 9: the filer's bond account, seeded by the dispute.
    const [dispute] = await findDisputePda({ disputeId });
    expect(accs[0]).toBe(dispute);
    const [bond] = await findDisputeBondPda({ dispute });
    expect(accs[11]).toBe(bond);
    expect(ix.accounts[11]?.role).toBe(AccountRole.WRITABLE);
    expect(accs).toHaveLength(12);

    const decoded = getInitiateDisputeInstructionDataDecoder().decode(ix.data);
    expect(decoded.resolutionType).toBe(1);
    expect(decoded.evidence).toBe("ipfs://evidence");
    expect(Array.from(decoded.disputeId)).toEqual(Array.from(disputeId));
    expect(Array.from(decoded.taskId)).toEqual(Array.from(taskId));
    expect(Array.from(decoded.evidenceHash)).toEqual(Array.from(evidenceHash));
  });

  it("initiateDispute detaches every fixed-width commitment before derivation yields", async () => {
    const disputeId = new Uint8Array(32).fill(11);
    const taskId = new Uint8Array(32).fill(12);
    const evidenceHash = new Uint8Array(32).fill(13);
    const instructionPromise = facade.initiateDispute({
      task: TASK,
      agent: AGENT,
      authority: AUTHORITY,
      disputeId,
      taskId,
      evidenceHash,
      resolutionType: 1,
      evidence: "ipfs://stable-evidence",
    });

    disputeId.fill(91);
    taskId.fill(92);
    evidenceHash.fill(93);

    const decoded = getInitiateDisputeInstructionDataDecoder().decode(
      (await instructionPromise).data,
    );
    expect(decoded.disputeId).toEqual(new Uint8Array(32).fill(11));
    expect(decoded.taskId).toEqual(new Uint8Array(32).fill(12));
    expect(decoded.evidenceHash).toEqual(new Uint8Array(32).fill(13));
  });

  // P6.3: the `voteDispute` structural test is removed — the per-case arbiter
  // vote/quorum model is retired. A threshold-approved protocol authority or
  // threshold-seated assigned resolver decides via `resolveDispute`, covered below.

  it("resolveDispute: program, derives + passes both bond PDAs in order, data round-trips", async () => {
    // P6.4 accountable rulings: rationaleHash (32 bytes) + rationaleUri are now REQUIRED.
    const rationaleHash = new Uint8Array(32).fill(5);
    const rationaleUri = "agenc://ruling/sha256/approve";
    const ix = await facade.resolveDispute({
      dispute: DISPUTE,
      task: TASK,
      authority: AUTHORITY,
      approve: true,
      rationaleHash,
      rationaleUri,
      creator: CREATOR,
      workerClaim: CLAIM,
      worker: WORKER_AGENT,
      workerWallet: WORKER_WALLET,
      bondTreasury: TREASURY,
      dependencyParent: PARENT_TASK,
      bidSettlement: {
        acceptedBid: ACCEPTED_BID,
        bidderMarketState: BIDDER_STATE,
      },
      multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
      multisigOwners: OWNERS,
    });

    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);

    const accs = order(ix);
    expect(accs[0]).toBe(DISPUTE);
    expect(accs[1]).toBe(TASK);

    // The bond PDAs must be present and equal to what the facade should have derived.
    const [creatorBond] = await findCreatorCompletionBondPda({
      task: TASK,
      creator: CREATOR,
    });
    const [workerBond] = await findWorkerCompletionBondPda({
      task: TASK,
      workerAuthority: WORKER_WALLET,
    });
    expect(accs).toContain(creatorBond);
    expect(accs).toContain(workerBond);
    expect(accs).toContain(TREASURY);
    const [submission] = await findTaskSubmissionPda({ claim: CLAIM });
    expect(accs).toContain(submission);
    // Revision 9: the defendant's record (required), the bond and the
    // creator's record, at their IDL positions.
    const [defendantRecord] = await findWorkerStatsPda({
      worker: WORKER_AGENT,
    });
    expect(accs[9]).toBe(defendantRecord);
    const [bond] = await findDisputeBondPda({ dispute: DISPUTE });
    expect(accs[26]).toBe(bond);
    const [creatorRecord] = await findCreatorStatsPda({ authority: CREATOR });
    expect(accs[27]).toBe(creatorRecord);
    const [bidBook] = await findBidBookPda({ task: TASK });
    expect(accs.slice(-6)).toEqual([
      PARENT_TASK,
      bidBook,
      ACCEPTED_BID,
      BIDDER_STATE,
      MULTISIG_APPROVER_A.address,
      MULTISIG_APPROVER_B.address,
    ]);
    for (const [index, signer] of [
      MULTISIG_APPROVER_A,
      MULTISIG_APPROVER_B,
    ].entries()) {
      expect(ix.accounts[ix.accounts.length - 2 + index]).toMatchObject({
        role: AccountRole.READONLY_SIGNER,
        signer,
      });
    }

    // P6.4: the reasoned ruling (approve + rationaleHash + rationaleUri) round-trips.
    const decoded = getResolveDisputeInstructionDataDecoder().decode(ix.data);
    expect(decoded.approve).toBe(true);
    expect(Array.from(decoded.rationaleHash)).toEqual(
      Array.from(rationaleHash),
    );
    expect(decoded.rationaleUri).toBe(rationaleUri);
  });

  it("resolveDispute snapshots ruling and settlement records before derivation yields", async () => {
    const rationaleHash = new Uint8Array(32).fill(61);
    const bidSettlement = {
      acceptedBid: ACCEPTED_BID,
      bidderMarketState: BIDDER_STATE,
    };
    const instructionPromise = facade.resolveDispute({
      dispute: DISPUTE,
      task: TASK,
      authority: AUTHORITY,
      approve: true,
      rationaleHash,
      rationaleUri: "agenc://ruling/stable",
      creator: CREATOR,
      workerClaim: CLAIM,
      worker: WORKER_AGENT,
      workerWallet: WORKER_WALLET,
      bondTreasury: TREASURY,
      dependencyParent: PARENT_TASK,
      bidSettlement,
      multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
      multisigOwners: OWNERS,
    });

    rationaleHash.fill(99);
    bidSettlement.acceptedBid = TASK;
    bidSettlement.bidderMarketState = AGENT;

    const ix = await instructionPromise;
    expect(
      getResolveDisputeInstructionDataDecoder().decode(ix.data).rationaleHash,
    ).toEqual(new Uint8Array(32).fill(61));
    const [bidBook] = await findBidBookPda({ task: TASK });
    expect(order(ix).slice(-5, -2)).toEqual([
      bidBook,
      ACCEPTED_BID,
      BIDDER_STATE,
    ]);
  });

  it("expireDispute: program, derives + passes both bond PDAs in order, data round-trips", async () => {
    const ix = await facade.expireDispute({
      dispute: DISPUTE,
      task: TASK,
      creator: CREATOR,
      authority: AUTHORITY,
      workerClaim: CLAIM,
      worker: WORKER_AGENT,
      workerWallet: WORKER_WALLET,
      dependencyParent: PARENT_TASK,
      bidSettlement: {
        acceptedBid: ACCEPTED_BID,
        bidderMarketState: BIDDER_STATE,
      },
    });

    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);

    const accs = order(ix);
    expect(accs[0]).toBe(DISPUTE);
    expect(accs[1]).toBe(TASK);

    const [creatorBond] = await findCreatorCompletionBondPda({
      task: TASK,
      creator: CREATOR,
    });
    const [workerBond] = await findWorkerCompletionBondPda({
      task: TASK,
      workerAuthority: WORKER_WALLET,
    });
    expect(accs).toContain(creatorBond);
    expect(accs).toContain(workerBond);
    const [submission] = await findTaskSubmissionPda({ claim: CLAIM });
    expect(accs).toContain(submission);
    // Revision 9: the bond, the defendant's record (required) and the
    // creator's record, then the system program.
    const [bond] = await findDisputeBondPda({ dispute: DISPUTE });
    expect(accs[21]).toBe(bond);
    const [defendantRecord] = await findWorkerStatsPda({
      worker: WORKER_AGENT,
    });
    expect(accs[22]).toBe(defendantRecord);
    const [creatorRecord] = await findCreatorStatsPda({ authority: CREATOR });
    expect(accs[23]).toBe(creatorRecord);
    expect(accs[24]).toBe(SYSTEM_PROGRAM);
    expect(ix.accounts[5]?.role).toBe(AccountRole.WRITABLE_SIGNER);
    const [bidBook] = await findBidBookPda({ task: TASK });
    expect(accs.slice(-4)).toEqual([
      PARENT_TASK,
      bidBook,
      ACCEPTED_BID,
      BIDDER_STATE,
    ]);
    expect(ix.accounts.slice(-4).map((account) => account.role)).toEqual([
      AccountRole.READONLY,
      AccountRole.WRITABLE,
      AccountRole.WRITABLE,
      AccountRole.WRITABLE,
    ]);

    expect(() =>
      getExpireDisputeInstructionDataDecoder().decode(ix.data),
    ).not.toThrow();
  });

  it("expireDispute snapshots bid settlement records", async () => {
    const bidSettlement = {
      acceptedBid: ACCEPTED_BID,
      bidderMarketState: BIDDER_STATE,
    };
    const instructionPromise = facade.expireDispute({
      dispute: DISPUTE,
      task: TASK,
      creator: CREATOR,
      authority: AUTHORITY,
      workerClaim: CLAIM,
      worker: WORKER_AGENT,
      workerWallet: WORKER_WALLET,
      bidSettlement,
    });

    bidSettlement.acceptedBid = TASK;
    bidSettlement.bidderMarketState = AGENT;

    const ix = await instructionPromise;
    const [bidBook] = await findBidBookPda({ task: TASK });
    expect(order(ix).slice(-3)).toEqual([bidBook, ACCEPTED_BID, BIDDER_STATE]);
  });

  it("cancelDispute: program, revision 9 named accounts, frozen suffix, data round-trip", async () => {
    const ix = await facade.cancelDispute({
      dispute: DISPUTE,
      task: TASK,
      authority: AUTHORITY,
      respondent: CREATOR,
      creator: CREATOR,
      defendant: WORKER_AGENT,
      taskValidationConfig: CLAIM,
    });

    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);
    // protocolConfig, dispute, task, authority (writable: it may pay for
    // records), bond, respondent, defendant record, creator record, system
    // program; then the frozen remaining suffix [defendant, validation].
    const accs = order(ix);
    expect(accs).toHaveLength(11);
    expect(accs[1]).toBe(DISPUTE);
    expect(accs[2]).toBe(TASK);
    expect(accs[3]).toBe(AUTHORITY_ADDR);
    expect(ix.accounts[3]?.role).toBe(AccountRole.WRITABLE_SIGNER);
    const [bond] = await findDisputeBondPda({ dispute: DISPUTE });
    expect(accs[4]).toBe(bond);
    expect(ix.accounts[4]?.role).toBe(AccountRole.WRITABLE);
    expect(accs[5]).toBe(CREATOR);
    expect(ix.accounts[5]?.role).toBe(AccountRole.WRITABLE);
    const [defendantRecord] = await findWorkerStatsPda({
      worker: WORKER_AGENT,
    });
    expect(accs[6]).toBe(defendantRecord);
    const [creatorRecord] = await findCreatorStatsPda({ authority: CREATOR });
    expect(accs[7]).toBe(creatorRecord);
    expect(accs[8]).toBe(SYSTEM_PROGRAM);
    expect(accs[9]).toBe(WORKER_AGENT);
    expect(ix.accounts[9]?.role).toBe(AccountRole.WRITABLE);
    expect(accs[10]).toBe(CLAIM);
    expect(ix.accounts[10]?.role).toBe(AccountRole.WRITABLE);

    expect(() =>
      getCancelDisputeInstructionDataDecoder().decode(ix.data),
    ).not.toThrow();
  });

  it("cancelDispute derives a writable review config when omitted", async () => {
    const ix = await facade.cancelDispute({
      dispute: DISPUTE,
      task: TASK,
      authority: AUTHORITY,
      respondent: WORKER_WALLET,
      creator: CREATOR,
      defendant: WORKER_AGENT,
    });
    const [validation] = await findTaskValidationConfigPda({ task: TASK });
    expect(ix.accounts[10]).toEqual({
      address: validation,
      role: AccountRole.WRITABLE,
    });
  });

  it("cancelDispute needs the task creator to derive the creator record", async () => {
    await expect(
      facade.cancelDispute({
        dispute: DISPUTE,
        task: TASK,
        authority: AUTHORITY,
        respondent: CREATOR,
        defendant: WORKER_AGENT,
      }),
    ).rejects.toThrow(/creator wallet/);
  });

  it("applyDisputeSlash: program, account order, data round-trip", async () => {
    const ix = await facade.applyDisputeSlash({
      dispute: DISPUTE,
      task: TASK,
      workerClaim: CLAIM,
      workerAgent: WORKER_AGENT,
      workerAuthority: CREATOR,
      treasury: TREASURY,
      authority: AUTHORITY,
    });

    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);
    // dispute, task, workerClaim, workerAgent, workerAuthority, protocolConfig, treasury, authority, ...
    const accs = order(ix);
    expect(accs[0]).toBe(DISPUTE);
    expect(accs[1]).toBe(TASK);
    expect(accs[2]).toBe(CLAIM);
    expect(accs[3]).toBe(WORKER_AGENT);
    expect(accs[4]).toBe(CREATOR);
    expect(accs[6]).toBe(TREASURY);
    expect(accs[7]).toBe(AUTHORITY_ADDR);
    // No token settlement requested: the optional token-program slot MUST be
    // Anchor's None placeholder, not Codama's SPL default (which would make the
    // on-chain handler think a partial settlement was requested).
    expect(accs[12]).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);

    expect(() =>
      getApplyDisputeSlashInstructionDataDecoder().decode(ix.data),
    ).not.toThrow();
  });

  it("applyDisputeSlash: requires + appends creator on the complete token path", async () => {
    const ix = await facade.applyDisputeSlash({
      dispute: DISPUTE,
      task: TASK,
      workerClaim: CLAIM,
      workerAgent: WORKER_AGENT,
      workerAuthority: WORKER_WALLET,
      treasury: TREASURY,
      authority: AUTHORITY,
      escrow: AGENT,
      tokenEscrowAta: CREATOR,
      treasuryTokenAccount: TREASURY,
      rewardMint: TASK,
      creator: AUTHORITY_ADDR,
    });
    const accs = order(ix);
    expect(accs[8]).toBe(AGENT);
    expect(accs[9]).toBe(CREATOR);
    expect(accs[10]).toBe(TREASURY);
    expect(accs[11]).toBe(TASK);
    expect(accs[12]).toBe(TOKEN_PROGRAM);
    expect(accs[13]).toBe(AUTHORITY_ADDR);
    expect(ix.accounts[13]?.role).toBe(AccountRole.WRITABLE);
  });

  it("applyDisputeSlash: fails before construction on a partial token account set", async () => {
    await expect(
      facade.applyDisputeSlash({
        dispute: DISPUTE,
        task: TASK,
        workerClaim: CLAIM,
        workerAgent: WORKER_AGENT,
        workerAuthority: WORKER_WALLET,
        treasury: TREASURY,
        authority: AUTHORITY,
        escrow: AGENT,
        tokenEscrowAta: CREATOR,
      } as never),
    ).rejects.toThrow(/token settlement requires/);
  });

  it("applyInitiatorSlash: program, account order, data round-trip", async () => {
    // Audit F-2: the instruction no longer takes the Task account (the stored
    // dispute.task binding is inherent), so a destroyed Task PDA cannot brick it.
    const ix = await facade.applyInitiatorSlash({
      dispute: DISPUTE,
      initiatorAgent: AGENT,
      treasury: TREASURY,
      authority: AUTHORITY,
    });

    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);
    // dispute, initiatorAgent, protocolConfig, treasury, authority (no task — F-2)
    const accs = order(ix);
    expect(accs[0]).toBe(DISPUTE);
    expect(accs[1]).toBe(AGENT);
    expect(accs[3]).toBe(TREASURY);
    expect(accs[4]).toBe(AUTHORITY_ADDR);

    expect(() =>
      getApplyInitiatorSlashInstructionDataDecoder().decode(ix.data),
    ).not.toThrow();
  });

  it("resolveRejectFrozen: derives bonds and includes operator and referrer owners in the approval suffix", async () => {
    const rationaleHash = new Uint8Array(32).fill(44);
    const ix = await facade.resolveRejectFrozen({
      task: TASK,
      claim: CLAIM,
      worker: WORKER_AGENT,
      treasury: TREASURY,
      creator: CREATOR,
      workerAuthority: WORKER_WALLET,
      authority: AUTHORITY,
      approveCompletion: true,
      rationaleHash,
      rationaleUri: "agenc://ruling/turn-down",
      operator: MULTISIG_APPROVER_A.address,
      referrer: MULTISIG_APPROVER_B.address,
      multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
    });

    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);

    const accs = order(ix);
    expect(accs).toHaveLength(21);
    expect(accs[0]).toBe(TASK);
    expect(accs[1]).toBe(CLAIM);
    const [hireRecord] = await findHireRecordPda({ task: TASK });
    expect(accs[9]).toBe(hireRecord);
    expect(accs[10]).toBe(MULTISIG_APPROVER_A.address);
    expect(accs[11]).toBe(MULTISIG_APPROVER_B.address);
    expect(accs[12]).toBe(AUTHORITY_ADDR);
    expect(ix.accounts[12]?.role).toBe(AccountRole.WRITABLE_SIGNER);

    // The generated base ends with both derived bonds + systemProgram; the
    // facade-owned multisig approvals follow as signer remaining accounts.
    const [creatorBond] = await findCreatorCompletionBondPda({
      task: TASK,
      creator: CREATOR,
    });
    const [workerBond] = await findWorkerCompletionBondPda({
      task: TASK,
      workerAuthority: WORKER_WALLET,
    });
    expect(accs[13]).toBe(creatorBond);
    expect(accs[14]).toBe(workerBond);
    expect(accs[15]).toBe(SYSTEM_PROGRAM);
    // Revision 9: the turn-down's bond and both records.
    const [bond] = await findDisputeRejectionDisputeBondPda({ task: TASK });
    expect(accs[16]).toBe(bond);
    const [workerRecord] = await findWorkerStatsPda({ worker: WORKER_AGENT });
    expect(accs[17]).toBe(workerRecord);
    const [creatorRecord] = await findCreatorStatsPda({ authority: CREATOR });
    expect(accs[18]).toBe(creatorRecord);
    expect(accs.slice(-2)).toEqual([
      MULTISIG_APPROVER_A.address,
      MULTISIG_APPROVER_B.address,
    ]);
    for (const [index, signer] of [
      MULTISIG_APPROVER_A,
      MULTISIG_APPROVER_B,
    ].entries()) {
      expect(ix.accounts[19 + index]).toMatchObject({
        role: AccountRole.READONLY_SIGNER,
        signer,
      });
    }

    const decoded = getResolveRejectFrozenInstructionDataDecoder().decode(
      ix.data,
    );
    expect(decoded.approveCompletion).toBe(true);
    expect(decoded.rationaleHash).toEqual(new Uint8Array(32).fill(44));
    expect(decoded.rationaleUri).toBe("agenc://ruling/turn-down");
    // The v2 entry point has its own discriminator.
    expect(Array.from(ix.data.slice(0, 8))).toEqual([
      64, 51, 69, 144, 38, 227, 148, 59,
    ]);
  });

  it("resolveRejectFrozen refuses an all-zero rationale and an over-long URI", async () => {
    const base = {
      task: TASK,
      claim: CLAIM,
      worker: WORKER_AGENT,
      treasury: TREASURY,
      creator: CREATOR,
      workerAuthority: WORKER_WALLET,
      authority: AUTHORITY,
      approveCompletion: false,
      multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
    };
    await expect(
      facade.resolveRejectFrozen({
        ...base,
        rationaleHash: new Uint8Array(32),
        rationaleUri: "",
      }),
    ).rejects.toThrow(/must not be all zeroes/);
    await expect(
      facade.resolveRejectFrozen({
        ...base,
        rationaleHash: new Uint8Array(32).fill(1),
        rationaleUri: "a".repeat(129),
      }),
    ).rejects.toThrow(/at most 128 UTF-8 bytes/);
    await expect(
      facade.resolveRejectFrozen({
        ...base,
        rationaleHash: new Uint8Array(32).fill(1),
        rationaleUri: "a".repeat(128),
      }),
    ).resolves.toBeDefined();
  });

  it("resolveRejectFrozen rejects duplicate multisig approvers", async () => {
    await expect(
      facade.resolveRejectFrozen({
        task: TASK,
        claim: CLAIM,
        worker: WORKER_AGENT,
        treasury: TREASURY,
        creator: CREATOR,
        workerAuthority: WORKER_WALLET,
        authority: AUTHORITY,
        approveCompletion: false,
        rationaleHash: new Uint8Array(32).fill(2),
        rationaleUri: "",
        operator: AGENT,
        referrer: DISPUTE,
        multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_A],
      }),
    ).rejects.toThrow(/duplicate signer address/);
  });

  it("expireRejectFrozen: program, derives bond PDAs, account order, data round-trip", async () => {
    const ix = await facade.expireRejectFrozen({
      task: TASK,
      claim: CLAIM,
      worker: WORKER_AGENT,
      treasury: TREASURY,
      creator: CREATOR,
      workerAuthority: WORKER_WALLET,
      authority: AUTHORITY,
    });

    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);

    const accs = order(ix);
    expect(accs).toHaveLength(19);
    expect(accs[0]).toBe(TASK);
    expect(accs[1]).toBe(CLAIM);
    const [hireRecord] = await findHireRecordPda({ task: TASK });
    expect(accs[9]).toBe(hireRecord);
    expect(accs[10]).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);
    expect(accs[11]).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);
    expect(accs[12]).toBe(AUTHORITY_ADDR);
    // Anyone may send it and pay for a missing record: writable signer.
    expect(ix.accounts[12]?.role).toBe(AccountRole.WRITABLE_SIGNER);

    const [creatorBond] = await findCreatorCompletionBondPda({
      task: TASK,
      creator: CREATOR,
    });
    const [workerBond] = await findWorkerCompletionBondPda({
      task: TASK,
      workerAuthority: WORKER_WALLET,
    });
    expect(accs[13]).toBe(creatorBond);
    expect(accs[14]).toBe(workerBond);
    expect(accs[15]).toBe(SYSTEM_PROGRAM);
    const [bond] = await findDisputeRejectionDisputeBondPda({ task: TASK });
    expect(accs[16]).toBe(bond);
    const [workerRecord] = await findWorkerStatsPda({ worker: WORKER_AGENT });
    expect(accs[17]).toBe(workerRecord);
    const [creatorRecord] = await findCreatorStatsPda({ authority: CREATOR });
    expect(accs[18]).toBe(creatorRecord);

    expect(() =>
      getExpireRejectFrozenInstructionDataDecoder().decode(ix.data),
    ).not.toThrow();
  });

  it("disputeRejection: program, derived claim, bond and creator record, data round-trip", async () => {
    const evidenceHash = new Uint8Array(32).fill(71);
    const ix = await facade.disputeRejection({
      task: TASK,
      worker: WORKER_AGENT,
      creator: CREATOR,
      authority: AUTHORITY,
      evidenceHash,
      evidenceUri: "agenc://evidence/turn-down",
    });
    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);
    const accs = order(ix);
    expect(accs).toHaveLength(9);
    const [claim] = await findClaimPda({ task: TASK, bidder: WORKER_AGENT });
    const [submission] = await findTaskSubmissionPda({ claim });
    const [bond] = await findDisputeRejectionDisputeBondPda({ task: TASK });
    const [creatorRecord] = await findCreatorStatsPda({ authority: CREATOR });
    expect(accs[0]).toBe(TASK);
    expect(accs[1]).toBe(claim);
    expect(accs[2]).toBe(submission);
    expect(accs[3]).toBe(WORKER_AGENT);
    expect(accs[4]).toBe(bond);
    expect(ix.accounts[4]?.role).toBe(AccountRole.WRITABLE);
    expect(accs[5]).toBe(creatorRecord);
    expect(ix.accounts[5]?.role).toBe(AccountRole.WRITABLE);
    expect(accs[7]).toBe(AUTHORITY_ADDR);
    expect(ix.accounts[7]?.role).toBe(AccountRole.WRITABLE_SIGNER);
    expect(accs[8]).toBe(SYSTEM_PROGRAM);

    evidenceHash.fill(0);
    const decoded = getDisputeRejectionInstructionDataDecoder().decode(ix.data);
    expect(decoded.evidenceHash).toEqual(new Uint8Array(32).fill(71));
    expect(decoded.evidenceUri).toBe("agenc://evidence/turn-down");
    expect(Array.from(ix.data.slice(0, 8))).toEqual([
      219, 216, 21, 241, 9, 27, 136, 53,
    ]);
  });

  it("disputeRejection refuses a foreign claim, a zero hash, a long URI and a missing creator", async () => {
    const base = {
      task: TASK,
      worker: WORKER_AGENT,
      creator: CREATOR,
      authority: AUTHORITY,
      evidenceHash: new Uint8Array(32).fill(1),
      evidenceUri: "",
    };
    await expect(
      facade.disputeRejection({ ...base, claim: CLAIM }),
    ).rejects.toThrow(/not the canonical claim/);
    await expect(
      facade.disputeRejection({ ...base, evidenceHash: new Uint8Array(32) }),
    ).rejects.toThrow(/must not be all zeroes/);
    await expect(
      facade.disputeRejection({ ...base, evidenceUri: "x".repeat(257) }),
    ).rejects.toThrow(/at most 256 UTF-8 bytes/);
    const { creator: _creator, ...withoutCreator } = base;
    await expect(facade.disputeRejection(withoutCreator)).rejects.toThrow(
      /creator wallet/,
    );
  });

  it("assignDisputeResolver: program, auto-derives the roster PDA, data round-trips", async () => {
    const ix = await facade.assignDisputeResolver({
      authority: AUTHORITY,
      resolver: AGENT,
      multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
    });
    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);
    const accs = order(ix);
    const [roster] = await findDisputeResolverPda({ resolver: AGENT });
    // protocolConfig(0, derived), disputeResolver(1, derived), authority(2), systemProgram(3)
    expect(accs[1]).toBe(roster);
    expect(accs[2]).toBe(AUTHORITY_ADDR);
    expect(accs[3]).toBe(SYSTEM_PROGRAM);
    expect(accs.slice(4)).toEqual([
      MULTISIG_APPROVER_A.address,
      MULTISIG_APPROVER_B.address,
    ]);
    expect(ix.accounts.slice(4).map((account) => account.role)).toEqual([
      AccountRole.READONLY_SIGNER,
      AccountRole.READONLY_SIGNER,
    ]);

    const decoded = getAssignDisputeResolverInstructionDataDecoder().decode(
      ix.data,
    );
    expect(decoded.resolver).toBe(AGENT);
  });

  it("revokeDisputeResolver: derives the roster PDA from resolver, data round-trips", async () => {
    const ix = await facade.revokeDisputeResolver({
      authority: AUTHORITY,
      resolver: AGENT,
      multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
    });
    const accs = order(ix);
    const [roster] = await findDisputeResolverPda({ resolver: AGENT });
    // protocolConfig(0, derived), disputeResolver(1, facade-derived), authority(2)
    expect(accs[1]).toBe(roster);
    expect(accs[2]).toBe(AUTHORITY_ADDR);
    expect(accs.slice(3)).toEqual([
      MULTISIG_APPROVER_A.address,
      MULTISIG_APPROVER_B.address,
    ]);
    for (const [index, signer] of [
      MULTISIG_APPROVER_A,
      MULTISIG_APPROVER_B,
    ].entries()) {
      expect(ix.accounts[3 + index]).toMatchObject({
        role: AccountRole.READONLY_SIGNER,
        signer,
      });
    }
    expect(() =>
      getRevokeDisputeResolverInstructionDataDecoder().decode(ix.data),
    ).not.toThrow();
  });

  it("revokeDisputeResolver: throws when neither resolver nor disputeResolver is given", async () => {
    await expect(
      facade.revokeDisputeResolver({
        authority: AUTHORITY,
        multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
      }),
    ).rejects.toThrow(/resolver/);
  });

  it("resolver roster multisig suffix rejects duplicate approvers", async () => {
    await expect(
      facade.assignDisputeResolver({
        authority: AUTHORITY,
        resolver: AGENT,
        multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_A],
      }),
    ).rejects.toThrow(/duplicate signer address/);
  });
});

describe("settleDisputeClaim (revision 9 peer wallet)", () => {
  it("appends the peer's wallet as writable after the authority", async () => {
    const ix = await facade.settleDisputeClaim({
      dispute: DISPUTE,
      task: TASK,
      claim: CLAIM,
      worker: WORKER_AGENT,
      authority: AUTHORITY,
      workerAuthority: WORKER_WALLET,
    });
    expect(programOf(ix)).toBe(AGENC_COORDINATION_PROGRAM_ADDRESS);
    expect(ix.accounts).toHaveLength(9);
    expect(order(ix).slice(2, 5)).toEqual([TASK, CLAIM, WORKER_AGENT]);
    expect(ix.accounts[7]).toMatchObject({
      address: AUTHORITY_ADDR,
      role: AccountRole.READONLY_SIGNER,
    });
    expect(ix.accounts[8]).toEqual({
      address: WORKER_WALLET,
      role: AccountRole.WRITABLE,
    });
  });
});

describe("resolveDispute direct ruling approvals (revision 9, review R4-8)", () => {
  const base = {
    dispute: DISPUTE,
    task: TASK,
    approve: true,
    rationaleHash: new Uint8Array(32).fill(5),
    rationaleUri: "",
    creator: CREATOR,
    workerClaim: CLAIM,
    worker: WORKER_AGENT,
    workerWallet: WORKER_WALLET,
    bondTreasury: TREASURY,
  };

  it("checks the program's rationale hash and 256-byte UTF-8 limit", async () => {
    const input = {
      ...base,
      authority: AUTHORITY,
      multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
      multisigOwners: OWNERS,
    };
    await expect(
      facade.resolveDispute({ ...input, rationaleHash: new Uint8Array(32) }),
    ).rejects.toThrow(/must not be all zeroes/);
    const uri = "é".repeat(128);
    await expect(
      facade.resolveDispute({ ...input, rationaleUri: uri }),
    ).resolves.toBeDefined();
    await expect(
      facade.resolveDispute({ ...input, rationaleUri: uri + "a" }),
    ).rejects.toThrow(/256 UTF-8 bytes/);
  });

  it("a non-owner proposer with two owners leaves only the two owners in remaining accounts", async () => {
    // AUTHORITY proposes and pays; it is not an owner, so even when a caller
    // lists it among the approvals it must not reach the suffix.
    const plain = await facade.resolveDispute({
      ...base,
      authority: AUTHORITY,
      multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
      multisigOwners: OWNERS,
    });
    const withProposer = await facade.resolveDispute({
      ...base,
      authority: AUTHORITY,
      multisigSigners: [AUTHORITY, MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
      multisigOwners: OWNERS,
    });
    expect(order(withProposer)).toEqual(order(plain));
    const suffix = withProposer.accounts.slice(-2);
    expect(suffix.map((account) => account.address)).toEqual(OWNERS);
    expect(
      suffix.every((account) => account.role === AccountRole.READONLY_SIGNER),
    ).toBe(true);
    // The proposer is still the named authority, and only there.
    expect(
      withProposer.accounts.filter((account) => account.address === AUTHORITY_ADDR),
    ).toHaveLength(1);
  });

  it("keeps an owner proposer's own approval, and refuses a direct ruling without the owners", async () => {
    const ix = await facade.resolveDispute({
      ...base,
      authority: MULTISIG_APPROVER_A,
      multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
      multisigOwners: OWNERS,
    });
    expect(ix.accounts.slice(-2).map((account) => account.address)).toEqual(OWNERS);
    await expect(
      facade.resolveDispute({
        ...base,
        authority: AUTHORITY,
        multisigSigners: [MULTISIG_APPROVER_A, MULTISIG_APPROVER_B],
      } as never),
    ).rejects.toThrow(/multisigOwners/);
  });
});
