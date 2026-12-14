//! Expires a stale claim after its deadline passes.
//!
//! # Grace Period Protection (Issue #421)
//! To prevent griefing attacks where malicious actors race workers to expire
//! their claims exactly at timeout, a grace period is enforced:
//! - During the grace period (60 seconds after expiry), only the worker authority
//!   can call expire_claim on their own claim
//! - After the grace period, anyone can call expire_claim for cleanup
//!
//! This protects workers from MEV attacks and transaction reordering while
//! still allowing permissionless cleanup of truly abandoned claims.
//!
//! # Cleanup Reward
//! Callers receive a small reward (0.000001 SOL) from the task escrow
//! to incentivize timely cleanup of expired claims.

use crate::errors::CoordinationError;
#[cfg(not(feature = "mainnet-canary"))]
use crate::instructions::agent_stats_helpers::Counter;
#[cfg(not(feature = "mainnet-canary"))]
use crate::instructions::bid_settlement_helpers::{
    accepted_bid_no_show_bond_disposition, bid_settlement_offset, settle_accepted_bid,
    AcceptedBidBookDisposition,
};
#[cfg(not(feature = "mainnet-canary"))]
use crate::instructions::bond_helpers::{settle_completion_bond, BondDisposition};
#[cfg(not(feature = "mainnet-canary"))]
use crate::instructions::claim_deposit_helpers::{
    claim_surplus_lamports, forfeit_claim_deposit, forfeitable_deposit,
    posted_claim_deposit_lamports, refund_claim_deposit, take_forfeitable_deposit,
};
#[cfg(not(feature = "mainnet-canary"))]
use crate::instructions::creator_stats_helpers::CreatorCounter;
use crate::instructions::lamport_transfer::transfer_lamports;
#[cfg(not(feature = "mainnet-canary"))]
use crate::instructions::post_completion_bond::dependency_parent_completed;
#[cfg(not(feature = "mainnet-canary"))]
use crate::instructions::program_account_helpers::remaining_account_at;
#[cfg(not(feature = "mainnet-canary"))]
use crate::instructions::record_account_helpers::{
    count_agent_stats, count_creator_stats, ensure_agent_stats,
};
use crate::instructions::task_validation_helpers::{
    ensure_validation_config, is_manual_validation_task, saturating_dec_counter,
    sync_task_validation_status,
};
#[cfg(not(feature = "mainnet-canary"))]
use crate::state::CompletionBond;
#[cfg(not(feature = "mainnet-canary"))]
use crate::state::DependencyType;
#[cfg(not(feature = "mainnet-canary"))]
use crate::state::TaskType;
use crate::state::{
    AgentRegistration, ProtocolConfig, SubmissionStatus, Task, TaskClaim, TaskEscrow, TaskStatus,
    TaskSubmission, TaskValidationConfig,
};
use crate::utils::version::check_version_compatible_for_exit;
use anchor_lang::prelude::*;

/// Small reward for calling expire_claim (0.000001 SOL)
/// Incentivizes third-party cleanup services
const CLEANUP_REWARD: u64 = 1000;

/// Audit F-4: the cleanup reward is paid from the escrow PDA's lamports. On token
/// tasks that PDA holds only its rent (the reward tokens live in the token escrow
/// ATA), so any debit breaks rent exemption and bricks expire_claim — skip the
/// reward there. Pure + revert-sensitive.
fn cleanup_reward_for_task(is_token_task: bool, remaining_funds: u64) -> u64 {
    if is_token_task {
        0
    } else {
        CLEANUP_REWARD.min(remaining_funds)
    }
}

/// Audit F-11: expire_claim must never fire while THIS claim has a live (Submitted)
/// submission. The evidence gate previously covered only the PendingValidation
/// branch, so an InProgress task whose claim somehow carried a live submission
/// could be expired out from under the worker's in-flight review. Unreachable
/// post-H-1; defense-in-depth against future status-machine edits. Pure +
/// revert-sensitive.
fn claim_is_expirable(status: TaskStatus, claim_has_pending_submission: bool) -> bool {
    matches!(
        status,
        TaskStatus::InProgress | TaskStatus::PendingValidation
    ) && !claim_has_pending_submission
}

/// A no-show penalty is valid only when the worker was actually free to perform
/// the task. Independent tasks are always worker-controlled; dependent tasks
/// are worker-controlled only while their canonical parent proves Completed.
#[cfg(not(feature = "mainnet-canary"))]
fn dependency_allows_worker_bond_forfeit(
    dependency_type: DependencyType,
    parent_completed: bool,
) -> bool {
    dependency_type == DependencyType::None || parent_completed
}

/// Grace period in seconds after claim expiry during which only the worker
/// authority can expire the claim. This prevents griefing attacks where
/// malicious actors race workers to expire their claims. (Issue #421)
const GRACE_PERIOD: i64 = 60;

#[derive(Accounts)]
pub struct ExpireClaim<'info> {
    /// Caller who triggers the expiration - receives cleanup reward
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        mut,
        seeds = [b"task", task.creator.as_ref(), task.task_id.as_ref()],
        bump = task.bump
    )]
    pub task: Box<Account<'info, Task>>,

    #[account(
        mut,
        seeds = [b"escrow", task.key().as_ref()],
        bump = escrow.bump,
        constraint = escrow.task == task.key() @ CoordinationError::InvalidInput
    )]
    pub escrow: Box<Account<'info, TaskEscrow>>,

    #[account(
        mut,
        close = rent_recipient,
        seeds = [b"claim", task.key().as_ref(), worker.key().as_ref()],
        bump = claim.bump,
        constraint = claim.task == task.key() @ CoordinationError::InvalidInput
    )]
    pub claim: Box<Account<'info, TaskClaim>>,

    #[account(
        mut,
        seeds = [b"agent", worker.agent_id.as_ref()],
        bump = worker.bump
    )]
    pub worker: Box<Account<'info, AgentRegistration>>,

    #[account(
        seeds = [b"protocol"],
        bump = protocol_config.bump
    )]
    pub protocol_config: Box<Account<'info, ProtocolConfig>>,

    #[account(
        seeds = [b"task_validation", task.key().as_ref()],
        bump = task_validation_config.bump
    )]
    pub task_validation_config: Option<Box<Account<'info, TaskValidationConfig>>>,

    /// The derived `["task_submission", claim]` PDA. The address is seeds-pinned
    /// (unfakeable), so what lives AT it is honest evidence: a live program-owned
    /// `TaskSubmission` is deserialized and inspected; a system-owned, zero-data
    /// account at this address PROVES no submission exists for this claim (the
    /// PDA was either never initialized — a no-show — or already closed by a
    /// settlement path that also closed the claim). This is what lets a no-show
    /// claim be expired during `PendingValidation` (another entrant's submission
    /// moved the task there) without reopening the caller-omission attack: the
    /// caller must still PASS the account, and cannot fake its contents.
    /// CHECK: seeds-pinned; owner/data inspected in the handler.
    #[account(
        seeds = [b"task_submission", claim.key().as_ref()],
        bump
    )]
    pub task_submission: Option<UncheckedAccount<'info>>,

    /// CHECK: Receives rent from closed claim account - validated to be worker authority
    #[account(
        mut,
        constraint = rent_recipient.key() == worker.authority @ CoordinationError::InvalidRentRecipient
    )]
    pub rent_recipient: UncheckedAccount<'info>,

    /// CHECK: the worker's completion bond PDA (Batch 3, optional). On a pure no-show
    /// (InProgress expiry) its principal is forfeited to the creator. Fully validated
    /// in the handler by settle_completion_bond (owner, PDA, task, role, party).
    #[account(mut)]
    pub worker_completion_bond: Option<UncheckedAccount<'info>>,

    /// CHECK: forfeit recipient for the worker bond; validated == task.creator.
    #[account(mut)]
    pub bond_creator: Option<UncheckedAccount<'info>>,

    // P6.6 made this record optional; revision 9 requires it, so the caller cannot
    // leave a no-show off the record. Every revision 9 claim creates it, so the
    // permissionless caller pays only for a claim made before the upgrade.
    // Full-surface only: the frozen canary account list is unchanged.
    #[cfg(not(feature = "mainnet-canary"))]
    /// CHECK: revision 9 worker record `["agent_stats", worker.key()]`, seeds-pinned
    /// here. REQUIRED: a pure no-show bumps `claims_expired`. Created when missing by `ensure_agent_stats`, paid by
    /// `authority`.
    #[account(mut, seeds = [b"agent_stats", worker.key().as_ref()], bump)]
    pub agent_stats: UncheckedAccount<'info>,

    /// CHECK: the protocol treasury, validated against `protocol_config.treasury`.
    /// Receives the FORFEITED contest entry-deposit surplus on a no-show expiry
    /// (never the creator). Required whenever the expiring claim carries a
    /// contest deposit; enforced in the handler (non-skippable). Full-surface
    /// only — canary builds are contest-incapable (see
    /// `validate_task_supports_validation_mode`), so the frozen canary account
    /// list for `expire_claim` is unchanged.
    #[cfg(not(feature = "mainnet-canary"))]
    #[account(
        mut,
        constraint = treasury.key() == protocol_config.treasury @ CoordinationError::ContestForfeitTreasuryRequired
    )]
    pub treasury: Option<UncheckedAccount<'info>>,

    pub system_program: Program<'info, System>,

    /// CHECK: revision 9 creator record `["creator_stats", task.creator]`, seeds-pinned
    /// here and OPTIONAL so cranks stay cheap (design 5.3). When it is passed and
    /// exists, a forfeited claim deposit counts `deposits_received`; an omitted or
    /// not-yet-created record writes nothing and is never created here. Full
    /// surface only.
    #[cfg(not(feature = "mainnet-canary"))]
    #[account(mut, seeds = [b"creator_stats", task.creator.as_ref()], bump)]
    pub creator_stats: Option<UncheckedAccount<'info>>,
}

/// What the seeds-pinned `["task_submission", claim]` address proves.
enum SubmissionEvidence {
    /// The caller did not pass the account — nothing is proven.
    NotProvided,
    /// System-owned + zero-data at the derived address: no live submission
    /// exists for this claim (never initialized, or closed by settlement).
    Absent,
    /// A live program-owned `TaskSubmission` bound to this claim, with its status.
    Live(SubmissionStatus),
}

/// Expires a stale claim after its deadline passes.
///
/// # Permissionless Design
/// This instruction can be called by anyone. This is intentional:
/// - Prevents claims from blocking task slots indefinitely
/// - Allows third-party cleanup services
/// - No economic risk since only valid expirations succeed
///
/// # Cleanup Reward
/// Callers receive a small reward from the task escrow to incentivize
/// timely cleanup of expired claims.
pub fn handler<'info>(ctx: Context<'_, '_, '_, 'info, ExpireClaim<'info>>) -> Result<()> {
    // Exit path: expiring a stale claim frees the slot and refunds the cleanup
    // caller; it must work even while the protocol is paused (money never locks,
    // spec §7). Type-disable gates entry only, so it is NOT re-checked here.
    check_version_compatible_for_exit(&ctx.accounts.protocol_config)?;
    require!(
        ctx.accounts.authority.is_signer,
        CoordinationError::InvalidInput
    );
    // Revision 9: create any missing record first. The create is a CPI, and a CPI
    // made after this handler moves lamports directly fails (UnbalancedInstruction).
    #[cfg(not(feature = "mainnet-canary"))]
    ensure_agent_stats(
        &ctx.accounts.agent_stats.to_account_info(),
        &ctx.accounts.authority.to_account_info(),
        &ctx.accounts.system_program.to_account_info(),
        ctx.accounts.worker.key(),
        ctx.bumps.agent_stats,
    )?;

    let task = &mut ctx.accounts.task;
    let worker = &mut ctx.accounts.worker;
    let escrow = &mut ctx.accounts.escrow;
    let claim = &ctx.accounts.claim;
    let clock = Clock::get()?;

    // Can only expire incomplete claims
    require!(
        !claim.is_completed,
        CoordinationError::ClaimAlreadyCompleted
    );

    // Claims with expires_at = 0 are invalid (shouldn't exist)
    require!(claim.expires_at > 0, CoordinationError::InvalidExpiration);

    // Check claim has expired
    require!(
        clock.unix_timestamp > claim.expires_at,
        CoordinationError::ClaimNotExpired
    );

    // Claims involved in an active dispute must remain until dispute cleanup.
    // This prevents claim-state desynchronization with dispute bookkeeping.
    require!(
        task.status != TaskStatus::Disputed,
        CoordinationError::InvalidStatusTransition
    );
    // The `["task_submission", claim]` seed pins the supplied account to THIS
    // claim, so whatever lives at the derived address is honest evidence.
    // Trusting a caller-omitted optional account (the old `.unwrap_or(false)`)
    // let an attacker pass `task_submission = None`, read the guard as "no
    // pending submission", and close a claim that actually had live Submitted
    // work — permanently locking escrow. During `PendingValidation` the account
    // therefore MUST be supplied; but (fix round) a system-owned, zero-data
    // account at the derived address PROVES this claim never submitted — a
    // multi-entrant task (contest/Collaborative) sits in PendingValidation on
    // ANOTHER entrant's submission, and this claim's no-show must stay
    // expirable or it strands forever (current_workers > 0 bricks close_task,
    // and the worker's active_tasks slot leaks).
    let submission_evidence = match ctx.accounts.task_submission.as_ref() {
        None => SubmissionEvidence::NotProvided,
        Some(info) => {
            let info = info.to_account_info();
            if info.owner == &crate::ID {
                let data = info.try_borrow_data()?;
                let submission = TaskSubmission::try_deserialize(&mut &data[..])
                    .map_err(|_| error!(CoordinationError::TaskSubmissionRequired))?;
                // Seeds already pin the address; assert the stored back-references
                // anyway (defense in depth against any future seed drift).
                require!(
                    submission.claim == claim.key() && submission.task == task.key(),
                    CoordinationError::TaskSubmissionRequired
                );
                SubmissionEvidence::Live(submission.status)
            } else if info.owner == &anchor_lang::system_program::ID && info.data_is_empty() {
                SubmissionEvidence::Absent
            } else {
                return Err(CoordinationError::TaskSubmissionRequired.into());
            }
        }
    };
    let claim_has_pending_submission = match (task.status, &submission_evidence) {
        (TaskStatus::PendingValidation, SubmissionEvidence::NotProvided) => {
            return Err(CoordinationError::TaskSubmissionRequired.into());
        }
        (_, SubmissionEvidence::Live(status)) => *status == SubmissionStatus::Submitted,
        (_, _) => false,
    };
    require!(
        claim_is_expirable(task.status, claim_has_pending_submission),
        CoordinationError::TaskNotInProgress
    );
    #[cfg(not(feature = "mainnet-canary"))]
    let submission_proven_absent = matches!(submission_evidence, SubmissionEvidence::Absent);

    // Grace period protection (Issue #421):
    // During the grace period after expiry, only the worker authority can expire
    // their own claim. This prevents griefing attacks where malicious actors race
    // workers to expire their claims exactly at timeout.
    let grace_period_ended = clock.unix_timestamp > claim.expires_at.saturating_add(GRACE_PERIOD);
    let is_worker_authority = ctx.accounts.authority.key() == worker.authority;

    require!(
        grace_period_ended || is_worker_authority,
        CoordinationError::GracePeriodNotPassed
    );

    // Transfer cleanup reward from escrow to caller (fix #531)
    let remaining_funds = escrow
        .amount
        .checked_sub(escrow.distributed)
        .ok_or(CoordinationError::ArithmeticOverflow)?;

    // Audit F-4: on token tasks the escrow PDA holds ONLY its rent — the reward
    // tokens live in the token escrow ATA — so debiting even 1000 lamports would
    // break rent exemption (runtime InsufficientFundsForRent) and brick
    // expire_claim for every token task. Skip the reward there (the crank pays for
    // itself with the tx fee) and never pollute the token-denominated `distributed`
    // counter with lamports.
    let reward = cleanup_reward_for_task(task.reward_mint.is_some(), remaining_funds);
    if reward > 0 {
        transfer_lamports(
            &escrow.to_account_info(),
            &ctx.accounts.authority.to_account_info(),
            reward,
        )?;
        escrow.distributed = escrow
            .distributed
            .checked_add(reward)
            .ok_or(CoordinationError::ArithmeticOverflow)?;
    }

    // Decrement task worker count. saturating (audit F-15): this is a recovery path —
    // a checked_sub underflow on a drifted legacy counter would itself brick it.
    task.current_workers = saturating_dec_counter(task.current_workers);

    // A pure no-show is a claim that expired without THIS worker ever submitting:
    // either an InProgress expiry (a live submission would have moved the task to
    // PendingValidation; the request_changes/Revisable edge still counts as a
    // missed deadline, matching pre-fix-round behavior), or (fix round) a
    // PendingValidation expiry whose derived submission PDA is PROVABLY absent —
    // the task is pending on another entrant's work, not this claim's. Capture it
    // BEFORE the status is mutated (the reopen below flips InProgress -> Open).
    #[cfg(not(feature = "mainnet-canary"))]
    let is_pure_noshow = task.status == TaskStatus::InProgress
        || (task.status == TaskStatus::PendingValidation && submission_proven_absent);

    // FIX 4 (anti-slop entry deposit): a contest-configured claim carries
    // CONTEST_ENTRY_DEPOSIT_LAMPORTS as surplus on the claim PDA. Reaching THIS
    // point on a contest claim means the worker never submitted (a Submitted
    // entry is blocked above; contests have no revision rounds, and every
    // settled entry closes its claim) — a no-show. The deposit is FORFEITED to
    // the protocol treasury, never the creator; the claim's own rent still
    // closes to the worker via `close = rent_recipient`. Non-skippable: the
    // absence proof AND the treasury account are both required, so a worker
    // self-expiring in the grace window cannot dodge the forfeit by omitting
    // accounts. Full-surface only: canary builds are contest-incapable by
    // construction, so no canary claim can ever carry a deposit.
    #[cfg(not(feature = "mainnet-canary"))]
    if crate::instructions::task_validation_helpers::is_contest_configured_task(task) {
        require!(
            submission_proven_absent,
            CoordinationError::TaskSubmissionRequired
        );
        // Review R1-2 / R2-3: exactly the entry deposit, never older rent.
        let claim_info = claim.to_account_info();
        let surplus = claim_surplus_lamports(&claim_info)?;
        if forfeitable_deposit(
            surplus,
            crate::instructions::constants::CONTEST_ENTRY_DEPOSIT_LAMPORTS,
        ) > 0
        {
            let treasury = ctx
                .accounts
                .treasury
                .as_ref()
                .ok_or(CoordinationError::ContestForfeitTreasuryRequired)?;
            let amount = take_forfeitable_deposit(
                &claim_info,
                &treasury.to_account_info(),
                crate::instructions::constants::CONTEST_ENTRY_DEPOSIT_LAMPORTS,
            )?;
            emit!(crate::events::ContestDepositForfeited {
                task: task.key(),
                claim: claim.key(),
                worker_agent: worker.key(),
                amount,
                timestamp: clock.unix_timestamp,
            });
        }
    }

    if is_manual_validation_task(task) {
        let validation_config = ctx
            .accounts
            .task_validation_config
            .as_ref()
            .ok_or(CoordinationError::TaskValidationConfigRequired)?;
        ensure_validation_config(validation_config, &task.key(), task)?;
        sync_task_validation_status(task, validation_config);
    } else if task.current_workers == 0 && task.status == TaskStatus::InProgress {
        // Reopen task if no workers left AND task is still in progress
        // (Don't reopen cancelled/completed/disputed tasks - prevents zombie task attack)
        task.status = TaskStatus::Open;
    }

    #[cfg(not(feature = "mainnet-canary"))]
    if task.task_type == TaskType::BidExclusive {
        // Audit F-14: honor the Proof-dependency offset exactly like the accept
        // paths — a uniform-layout client passes [parent, bid…] for those tasks.
        // The accepted bid carries its immutable no-show penalty, so no mutable
        // marketplace-config account is consumed at settlement.
        let offset = bid_settlement_offset(task);
        require!(
            ctx.remaining_accounts.len()
                >= offset
                    .checked_add(4)
                    .ok_or(CoordinationError::ArithmeticOverflow)?,
            CoordinationError::BidSettlementAccountsRequired
        );

        let bid_book_info = remaining_account_at(
            ctx.remaining_accounts,
            offset,
            CoordinationError::BidSettlementAccountsRequired,
        )?;
        let accepted_bid_info = remaining_account_at(
            ctx.remaining_accounts,
            offset
                .checked_add(1)
                .ok_or(CoordinationError::ArithmeticOverflow)?,
            CoordinationError::BidSettlementAccountsRequired,
        )?;
        let bidder_market_state_info = remaining_account_at(
            ctx.remaining_accounts,
            offset
                .checked_add(2)
                .ok_or(CoordinationError::ArithmeticOverflow)?,
            CoordinationError::BidSettlementAccountsRequired,
        )?;
        let creator_info = remaining_account_at(
            ctx.remaining_accounts,
            offset
                .checked_add(3)
                .ok_or(CoordinationError::ArithmeticOverflow)?,
            CoordinationError::BidSettlementAccountsRequired,
        )?;

        require!(
            creator_info.key() == task.creator,
            CoordinationError::InvalidCreator
        );
        let bidder_authority_info = ctx.accounts.rent_recipient.to_account_info();

        settle_accepted_bid(
            &task.key(),
            claim,
            bid_book_info,
            accepted_bid_info,
            bidder_market_state_info,
            bidder_authority_info,
            Some(creator_info.clone()),
            clock.unix_timestamp,
            AcceptedBidBookDisposition::Reopen,
            // Review R3-3: no no-show slash once a dispute was filed on the task
            // (it kept the bidder from delivering), as in the cancel drain.
            accepted_bid_no_show_bond_disposition(!task.dispute_filed()),
        )?;
    }

    // Batch 3 §8: a pure no-show forfeits the worker's completion bond to the creator
    // only if the task was actually executable. A dependent task requires canonical
    // parent evidence at remaining_accounts[0]. Completed means the worker controlled
    // the no-show and forfeits; a live non-Completed or closed parent means dependency
    // failure and refunds the worker. The parent account itself remains mandatory so
    // a worker cannot hide a Completed parent to select the refund branch. Skip
    // BidExclusive (it already slashes a bid bond above — no double-charge).
    //
    // SECURITY (#71): the forfeit is NON-SKIPPABLE. The bond accounts cannot be made
    // required+seeds-fixed in the struct (`ExpireClaim` is shared with the canary
    // `expire_claim`, whose frozen account list carries them as OPTIONAL — see the
    // `agent_stats` cfg comment), so the "cannot be omitted" guarantee is enforced
    // HERE in the full-surface handler instead: on a pure no-show, REQUIRE the worker
    // bond account be present and equal to the canonical ["completion_bond", task,
    // worker_authority] PDA, and the creator recipient be present and == task.creator.
    // Without this, a worker self-expiring inside the grace window could OMIT the bond
    // accounts to dodge the forfeit, then re-claim the reopened task (the bond PDA is
    // keyed to [task, wallet], NOT the claim/epoch, so it survives) and reclaim the bond
    // on completion — denying the creator the no-show penalty (exploit chain #71).
    //
    // The check is STATELESS — it pins the canonical PDA via find_program_address, no
    // new Task/claim flag. settle_completion_bond is a safe no-op when that canonical
    // PDA holds no live bond, so an un-bonded no-show still expires cleanly (the required
    // account is the empty system-owned PDA → no-op), and a DIFFERENT worker expiring a
    // reopened task only ever pins THEIR OWN bond PDA (rent_recipient == their authority).
    //
    // SCOPED TO EXCLUSIVE: completion bonds can ONLY be posted on Exclusive tasks
    // (post_completion_bond requires task_type == Exclusive), so a Collaborative or
    // Competitive no-show can never have a worker bond. Gating on `== Exclusive` (NOT
    // merely `!= BidExclusive`) is load-bearing: the hard `require!(bond present)` below
    // would otherwise MissingCompletionBondAccount-FREEZE every Collaborative/Competitive
    // no-show, permanently stranding the slot. Do not re-widen this guard unless bonds
    // are also permitted on those task types.
    // Review R1-6 part 2: one dependency verdict for both no-show penalties. The
    // bond block sets it; the deposit block below reads it, or computes it with
    // the same mandatory parent evidence when no bond block ran.
    #[cfg(not(feature = "mainnet-canary"))]
    let (token, dependency_accounts) = super::token_custody::split_prefix(
        ctx.remaining_accounts,
        if task.reward_mint.is_some() { 7 } else { 0 },
    )?;
    #[cfg(not(feature = "mainnet-canary"))]
    let mut parent_completed_verdict: Option<bool> = None;
    #[cfg(not(feature = "mainnet-canary"))]
    if is_pure_noshow && task.task_type == TaskType::Exclusive {
        // rent_recipient is constrained == worker.authority by the struct, so it is the
        // worker bond's `party` and the seed component of the canonical bond PDA.
        let worker_wallet_info = ctx.accounts.rent_recipient.to_account_info();
        let (expected_worker_bond, _) = Pubkey::find_program_address(
            &[
                b"completion_bond",
                task.key().as_ref(),
                worker_wallet_info.key().as_ref(),
            ],
            &crate::ID,
        );

        let bond = ctx
            .accounts
            .worker_completion_bond
            .as_ref()
            .ok_or(CoordinationError::MissingCompletionBondAccount)?;
        require!(
            bond.key() == expected_worker_bond,
            CoordinationError::MissingCompletionBondAccount
        );

        let creator = ctx
            .accounts
            .bond_creator
            .as_ref()
            .ok_or(CoordinationError::MissingCompletionBondAccount)?;
        require!(
            creator.key() == task.creator,
            CoordinationError::InvalidCreator
        );

        let creator_info = creator.to_account_info();
        let parent_completed =
            dependency_parent_completed(task, dependency_accounts, ctx.program_id)?;
        parent_completed_verdict = Some(parent_completed);

        // No-op when the canonical PDA holds no live bond (un-bonded task). A live
        // bond is always tombstoned so it cannot be replayed after task reopen.
        // Review R1-1: never after a dispute was filed on the task.
        if dependency_allows_worker_bond_forfeit(task.dependency_type, parent_completed)
            && !task.dispute_filed()
        {
            settle_completion_bond(
                &bond.to_account_info(),
                &worker_wallet_info,
                &task.key(),
                CompletionBond::ROLE_WORKER,
                BondDisposition::Forfeit {
                    recipient: &creator_info,
                },
            )?;
        } else {
            settle_completion_bond(
                &bond.to_account_info(),
                &worker_wallet_info,
                &task.key(),
                CompletionBond::ROLE_WORKER,
                BondDisposition::Refund,
            )?;
        }
    }

    // Revision 9 (E): a non-contest no-show forfeits its claim deposit to the
    // creator before the claim's rent closes to the worker. `bond_creator`
    // (validated == task.creator) is required whenever a deposit exists; this
    // runs after the completion-bond block so an Exclusive no-show reports a
    // missing bond account first, as before. A
    // delivered claim already had its deposit back at submit, and a claim made
    // before the upgrade has none, so both move only rent. Bid claims carry a
    // bid bond instead and are left to their own settlement.
    //
    // Review R1-1: after a dispute was filed on the task the deposit goes back
    // to the worker (the claim closes to its wallet with the rent below).
    #[cfg(not(feature = "mainnet-canary"))]
    if task.reward_mint.is_none()
        && is_pure_noshow
        && !crate::instructions::task_validation_helpers::is_contest_configured_task(task)
        && task.task_type != TaskType::BidExclusive
        && task.dispute_filed()
    {
        refund_claim_deposit(
            &claim.to_account_info(),
            &ctx.accounts.rent_recipient.to_account_info(),
            task,
            task.key(),
            worker.key(),
            clock.unix_timestamp,
        )?;
    }
    #[cfg(not(feature = "mainnet-canary"))]
    if task.reward_mint.is_none()
        && is_pure_noshow
        && !crate::instructions::task_validation_helpers::is_contest_configured_task(task)
        && task.task_type != TaskType::BidExclusive
        && !task.dispute_filed()
    {
        // Review R1-2 / R2-3: only a claim that holds the posted deposit forfeits
        // it (exactly that amount); old-rate rent stays with the worker, so no
        // creator account is needed for it.
        let claim_info = claim.to_account_info();
        if forfeitable_deposit(
            claim_surplus_lamports(&claim_info)?,
            posted_claim_deposit_lamports(task)?,
        ) > 0
        {
            // Review R1-6 part 2: and only on the dependency evidence that
            // forfeits a worker completion bond. A dependent task must show its
            // parent (a worker cannot hide a Completed parent); one that does not
            // prove Completed makes the no-show no fault of the worker, and the
            // deposit goes back with the claim.
            let parent_completed = match parent_completed_verdict {
                Some(verdict) => verdict,
                None => dependency_parent_completed(task, dependency_accounts, ctx.program_id)?,
            };
            if dependency_allows_worker_bond_forfeit(task.dependency_type, parent_completed) {
                let creator = ctx
                    .accounts
                    .bond_creator
                    .as_ref()
                    .ok_or(CoordinationError::ClaimDepositRecipientRequired)?;
                require!(
                    creator.key() == task.creator,
                    CoordinationError::InvalidCreator
                );
                forfeit_claim_deposit(
                    &claim_info,
                    &creator.to_account_info(),
                    task,
                    task.key(),
                    worker.key(),
                    clock.unix_timestamp,
                )?;
                if let Some(record) = ctx.accounts.creator_stats.as_ref() {
                    if record.owner == &crate::ID {
                        count_creator_stats(
                            &record.to_account_info(),
                            task.creator,
                            CreatorCounter::DepositsReceived,
                            clock.unix_timestamp,
                        )?;
                    }
                }
            } else {
                refund_claim_deposit(
                    &claim_info,
                    &ctx.accounts.rent_recipient.to_account_info(),
                    task,
                    task.key(),
                    worker.key(),
                    clock.unix_timestamp,
                )?;
            }
        }
    }

    // Decrement worker active tasks. saturating (audit F-15): legacy counter drift
    // must not brick the designated un-bricking path.
    #[cfg(feature = "spl-token-rewards")]
    if task.reward_mint.is_some() {
        let eligible = is_pure_noshow && !task.dispute_filed();
        let forfeit = if eligible {
            let completed = match parent_completed_verdict {
                Some(verdict) => verdict,
                None => dependency_parent_completed(task, dependency_accounts, ctx.program_id)?,
            };
            dependency_allows_worker_bond_forfeit(task.dependency_type, completed)
        } else {
            false
        };
        let amount = super::token_custody::settle_claim(
            task,
            token,
            worker.key(),
            &ctx.accounts.rent_recipient,
            forfeit,
            6,
            clock.unix_timestamp,
        )?;
        if forfeit && amount > 0 {
            if let Some(record) = ctx
                .accounts
                .creator_stats
                .as_ref()
                .filter(|r| r.owner == &crate::ID)
            {
                count_creator_stats(
                    &record.to_account_info(),
                    task.creator,
                    CreatorCounter::DepositsReceived,
                    clock.unix_timestamp,
                )?;
            }
        }
    }
    worker.active_tasks = saturating_dec_counter(worker.active_tasks);
    #[cfg(not(feature = "mainnet-canary"))]
    let worker_agent_key = worker.key();

    // P6.6 / revision 9: a pure no-show expiry folds into the worker's
    // `claims_expired` (a required record). Telemetry only. Only pure no-shows
    // count: a PendingValidation expiry counts only when THIS claim's submission
    // PDA is provably absent (the task pends on another entrant's work); a claim
    // whose worker actually submitted is never charged.
    #[cfg(not(feature = "mainnet-canary"))]
    if is_pure_noshow {
        count_agent_stats(
            &ctx.accounts.agent_stats.to_account_info(),
            worker_agent_key,
            Counter::ClaimsExpired,
            clock.unix_timestamp,
        )?;
    }

    emit!(crate::events::TaskClaimExpired {
        task: task.key(),
        worker: worker.key(),
        expired_by: ctx.accounts.authority.key(),
        cleanup_reward: reward,
        // Both automatic and manual validation can reopen a task. Report the
        // resulting state, including sync_task_validation_status above.
        task_reopened: task.status == TaskStatus::Open,
        timestamp: clock.unix_timestamp,
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Audit F-4 (revert-sensitive): the cleanup reward must be skipped on token
    // tasks (the escrow PDA holds only rent — debiting it bricks expire_claim via
    // InsufficientFundsForRent). Reverting to an ungated CLEANUP_REWARD.min turns
    // the token-case assert red.
    #[test]
    fn cleanup_reward_is_zero_for_token_tasks() {
        assert_eq!(cleanup_reward_for_task(true, 1_000_000), 0);
        assert_eq!(cleanup_reward_for_task(false, 1_000_000), CLEANUP_REWARD);
        assert_eq!(cleanup_reward_for_task(false, 500), 500);
        assert_eq!(cleanup_reward_for_task(false, 0), 0);
    }

    // Audit F-11 (revert-sensitive): InProgress + live-Submitted must NOT be
    // expirable. Restoring the status-only gate turns the second assert red.
    #[test]
    fn in_progress_with_live_submission_is_not_expirable() {
        assert!(claim_is_expirable(TaskStatus::InProgress, false));
        assert!(!claim_is_expirable(TaskStatus::InProgress, true));
        assert!(claim_is_expirable(TaskStatus::PendingValidation, false));
        assert!(!claim_is_expirable(TaskStatus::PendingValidation, true));
        assert!(!claim_is_expirable(TaskStatus::Open, false));
        assert!(!claim_is_expirable(TaskStatus::Completed, false));
        assert!(!claim_is_expirable(TaskStatus::Cancelled, false));
    }

    // Revert-sensitive: dependency failure is creator-controlled availability,
    // not worker no-show. Data and Ordering are included because the original
    // exploit incorrectly treated only Proof as a real dependency gate.
    #[cfg(not(feature = "mainnet-canary"))]
    #[test]
    fn dependent_worker_bond_refunds_unless_parent_is_completed() {
        for dependency_type in [
            DependencyType::Data,
            DependencyType::Ordering,
            DependencyType::Proof,
        ] {
            assert!(!dependency_allows_worker_bond_forfeit(
                dependency_type,
                false
            ));
            assert!(dependency_allows_worker_bond_forfeit(dependency_type, true));
        }

        assert!(dependency_allows_worker_bond_forfeit(
            DependencyType::None,
            false
        ));
    }
}
