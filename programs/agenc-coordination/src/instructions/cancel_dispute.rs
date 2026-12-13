//! Cancel an active dispute at the initiator's request.
//!
//! This allows dispute initiators to cancel their disputes early if:
//! - They realize they made a mistake
//! - The parties reach an off-chain settlement
//! - Circumstances change making the dispute moot
//!
//! Constraints:
//! - Only the initiator can cancel
//! - Only active disputes can be cancelled
//! - The retired voter-count byte is either historical zero or the current
//!   `0xff` initiator-outcome provenance marker
//!
//! Revision 9 (B): withdrawing a dispute costs the filer its bond. The principal
//! goes to the respondent, the rent back to the filer.

use crate::errors::CoordinationError;
use crate::events::DisputeCancelled;
use crate::instructions::agent_stats_helpers::Counter;
use crate::instructions::creator_stats_helpers::{
    cancelled_dispute_charge, CancelledDisputeCharge, CreatorCounter,
};
use crate::instructions::dispute_bond_helpers::{settle_dispute_bond, BondEnding};
use crate::instructions::record_account_helpers::{
    count_agent_stats, count_creator_stats, ensure_agent_stats, ensure_creator_stats,
};
use crate::instructions::task_validation_helpers::is_manual_validation_task;
use crate::instructions::validation::validate_account_owner;
use crate::state::{
    AgentRegistration, Dispute, DisputeBond, DisputeStatus, ProtocolConfig, Task, TaskStatus,
    TaskValidationConfig,
};
use crate::utils::version::check_version_compatible_for_exit;
use anchor_lang::prelude::*;

#[derive(Accounts)]
pub struct CancelDispute<'info> {
    #[account(
        seeds = [b"protocol"],
        bump = protocol_config.bump
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,

    #[account(
        mut,
        seeds = [b"dispute", dispute.dispute_id.as_ref()],
        bump = dispute.bump,
        constraint = dispute.status == DisputeStatus::Active @ CoordinationError::DisputeNotActive
    )]
    pub dispute: Account<'info, Dispute>,

    #[account(
        mut,
        seeds = [b"task", task.creator.as_ref(), task.task_id.as_ref()],
        bump = task.bump,
        constraint = task.key() == dispute.task @ CoordinationError::InvalidInput
    )]
    pub task: Account<'info, Task>,

    /// Only the initiator's authority can cancel. Writable (revision 9): it pays for
    /// a missing record.
    #[account(
        mut,
        constraint = authority.key() == dispute.initiator_authority @ CoordinationError::UnauthorizedResolver
    )]
    pub authority: Signer<'info>,

    /// CHECK: revision 9 dispute bond `["dispute_bond", dispute]`, seeds-pinned here.
    /// A system-owned account with no data is a dispute filed before the upgrade (no
    /// bond, nothing moves); a live bond is validated and settled by
    /// `settle_dispute_bond`.
    #[account(mut, seeds = [b"dispute_bond", dispute.key().as_ref()], bump)]
    pub dispute_bond: UncheckedAccount<'info>,

    /// CHECK: the bond's respondent wallet (the creator when a worker filed, the
    /// defendant worker's wallet when the creator filed). `settle_dispute_bond`
    /// requires it to equal the stored respondent; it receives the principal.
    #[account(mut)]
    pub respondent: UncheckedAccount<'info>,

    /// CHECK: revision 9 worker record `["agent_stats", dispute.defendant]`, seeds-pinned
    /// here. REQUIRED: bumps `disputes_lost` when the worker filed. Created when missing by `ensure_agent_stats`, paid by
    /// `authority`.
    #[account(mut, seeds = [b"agent_stats", dispute.defendant.as_ref()], bump)]
    pub worker_stats: UncheckedAccount<'info>,

    /// CHECK: revision 9 creator record `["creator_stats", task.creator]`,
    /// seeds-pinned here. REQUIRED: bumps `disputes_lost` when the creator filed. Created when missing by
    /// `ensure_creator_stats`, paid by `authority`.
    #[account(mut, seeds = [b"creator_stats", task.creator.as_ref()], bump)]
    pub creator_stats: UncheckedAccount<'info>,

    /// Required by the record creation (revision 9).
    pub system_program: Program<'info, System>,
}

pub fn handler<'info>(ctx: Context<'_, '_, '_, 'info, CancelDispute<'info>>) -> Result<()> {
    require!(
        ctx.accounts.authority.is_signer,
        CoordinationError::UnauthorizedResolver
    );
    // Exit-safety: cancelling a dispute restores the task to a workable state and must
    // remain available while the protocol is paused or a task type is disabled, like
    // every other settlement/restoration path (money never locks). Use the exit gate,
    // not the entry gate (which rejects while paused) + require_task_type_enabled
    // (an entry-only control) the way this path previously did (audit).
    check_version_compatible_for_exit(&ctx.accounts.protocol_config)?;
    // Revision 9: create any missing record first. The create is a CPI, and a CPI
    // made after this handler moves lamports directly fails (UnbalancedInstruction).
    ensure_agent_stats(
        &ctx.accounts.worker_stats.to_account_info(),
        &ctx.accounts.authority.to_account_info(),
        &ctx.accounts.system_program.to_account_info(),
        ctx.accounts.dispute.defendant,
        ctx.bumps.worker_stats,
    )?;
    ensure_creator_stats(
        &ctx.accounts.creator_stats.to_account_info(),
        &ctx.accounts.authority.to_account_info(),
        &ctx.accounts.system_program.to_account_info(),
        ctx.accounts.task.creator,
        ctx.bumps.creator_stats,
    )?;
    let dispute = &mut ctx.accounts.dispute;
    let task = &mut ctx.accounts.task;
    use super::token_custody::{split_prefix, Funds};
    let (prefix, remaining) = split_prefix(
        ctx.remaining_accounts,
        if task.reward_mint.is_some() { 7 } else { 0 },
    )?;
    let clock = Clock::get()?;

    // Fail closed on retired voter-era/corrupt state. Historical disputes keep
    // zero; current disputes carry the initiator-counter provenance sentinel.
    dispute.initiator_outcome_counter_tracked()?;

    // Update dispute status
    dispute.status = DisputeStatus::Cancelled;
    dispute.resolved_at = clock.unix_timestamp;

    // Audit H-1: restore the ACTUAL pre-dispute state instead of hardcoding InProgress.
    // A dispute initiated on a PendingValidation task (a delivered submission under review)
    // was previously stomped to InProgress on cancel, orphaning the live submission —
    // accept/reject require PendingValidation and resubmit is blocked — so the creator
    // (initiate + cancel in one tx) could then no-show-cancel the task for a full escrow
    // refund AND forfeit the worker's completion bond as a fake no-show, stealing the bond
    // of a worker who actually delivered. Dispute initiation leaves the on-Task submission
    // and worker counters intact, so derive the restore status from them: a live submission
    // -> PendingValidation (which also makes the task non-cancellable, closing the theft);
    // else a live worker -> InProgress; else Open. No Dispute-account field / migration.
    if task.status == TaskStatus::Disputed {
        // Schema-aware derivation (H-1 follow-up): a schema-0 (pre-batch-3) task NEVER
        // maintains live_submissions() — it reads 0 forever — so for a legacy
        // manual-validation task the "submission under review" signal comes from the V2
        // pending-submission counter on the TaskValidationConfig instead. The config is
        // passed as an OPTIONAL second remaining account (after the defendant), leaving
        // the instruction's frozen IDL account list unchanged. The counter is written
        // unconditionally by submit_task_result, so it is intact for legacy tasks, and the
        // sentinel constraint_hash is only ever stamped together with the config PDA
        // (configure_task_validation / *_humanless), so it always exists. FAIL CLOSED
        // when the config is required but absent: restoring InProgress here would orphan
        // the live submission and re-open the no-show-cancel bond theft.
        let legacy_pending_submissions = if is_manual_validation_task(task)
            && task.task_schema() < Task::TASK_SCHEMA_CONTEST_AWARE
        {
            let config_info = remaining
                .get(1)
                .ok_or(CoordinationError::TaskValidationConfigRequired)?;
            validate_account_owner(config_info)?;
            let config_data = config_info.try_borrow_data()?;
            let validation_config = TaskValidationConfig::try_deserialize(&mut &config_data[..])?;
            require!(
                validation_config.task == task.key(),
                CoordinationError::TaskValidationConfigRequired
            );
            drop(config_data);
            Some(validation_config.pending_submission_count())
        } else {
            None
        };
        let restored = restore_status_after_dispute_cancel(
            task.live_submissions(),
            task.current_workers,
            legacy_pending_submissions,
        );
        task.status = restored;
        // AGNC-03: returning a task with live submissions to review must hand
        // the creator back the review time the dispute froze out. Accumulate
        // the disputed duration as task-level review-clock debt; the
        // auto-accept deadline consumer adds it to every submission's fixed
        // review_deadline_at. Without this, a worker could submit, self-dispute,
        // let the deadline lapse, then cancel + auto-accept in one transaction.
        if restored == TaskStatus::PendingValidation {
            let disputed_secs = clock
                .unix_timestamp
                .saturating_sub(dispute.created_at)
                .min(i64::from(u32::MAX));
            let config_info = remaining
                .get(1)
                .ok_or(CoordinationError::TaskValidationConfigRequired)?;
            require!(
                config_info.is_writable,
                CoordinationError::TaskValidationConfigRequired
            );
            validate_account_owner(config_info)?;
            let mut config_data = config_info.try_borrow_mut_data()?;
            let mut validation_config =
                TaskValidationConfig::try_deserialize(&mut &config_data[..])?;
            require!(
                validation_config.task == task.key(),
                CoordinationError::TaskValidationConfigRequired
            );
            validation_config.add_review_debt_secs(disputed_secs);
            // Borsh-only rewrite (fix #960): never double-write the discriminator.
            AnchorSerialize::serialize(&validation_config, &mut &mut config_data[8..])
                .map_err(|_| anchor_lang::error::ErrorCode::AccountDidNotSerialize)?;
        }
    }

    // Decrement defendant dispute counter (fix #544, #842)
    // remaining_accounts: [0] = dispute.defendant (required); [1] = TaskValidationConfig
    // (writable; required for PendingValidation restoration and schema-0 manual review).
    require!(
        remaining.len() == 1 || remaining.len() == 2,
        CoordinationError::InvalidInput
    );
    let defendant_info = &remaining[0];
    validate_account_owner(defendant_info)?;
    require!(defendant_info.is_writable, CoordinationError::InvalidInput);
    require!(
        defendant_info.key() == dispute.defendant,
        CoordinationError::WorkerNotInDispute
    );

    let mut defendant_data = defendant_info.try_borrow_mut_data()?;
    let mut defendant = AgentRegistration::try_deserialize(&mut &**defendant_data)?;
    // Saturating decrement preserves recoverability for legacy stale counters.
    defendant.disputes_as_defendant = defendant.disputes_as_defendant.saturating_sub(1);
    // Use AnchorSerialize::serialize (Borsh only) — see dispute_helpers.rs comment (fix #960).
    AnchorSerialize::serialize(&defendant, &mut &mut defendant_data[8..])
        .map_err(|_| anchor_lang::error::ErrorCode::AccountDidNotSerialize)?;

    // Revision 9 (B): the filer withdrew, so the bond principal goes to the
    // respondent and its rent back to the filer (the signing initiator).
    drop(defendant_data);
    let mut funds = if task.reward_mint.is_some() {
        Some(Funds::from_prefix(task, prefix)?)
    } else {
        None
    };
    settle_dispute_bond(
        funds
            .as_deref_mut()
            .map(|funds| super::dispute_bond_helpers::BondTokens {
                funds,
                buyer: &prefix[5],
                worker: &prefix[6],
            }),
        &ctx.accounts.dispute_bond.to_account_info(),
        &dispute.key(),
        &task.key(),
        DisputeBond::KIND_TASK_DISPUTE,
        &ctx.accounts.authority.to_account_info(),
        &ctx.accounts.respondent.to_account_info(),
        BondEnding::FilerCancelled,
        clock.unix_timestamp,
    )?;

    emit!(DisputeCancelled {
        dispute_id: dispute.dispute_id,
        task: dispute.task,
        initiator: dispute.initiator,
        cancelled_at: clock.unix_timestamp,
    });

    // Revision 9 (E): cancelling one's own dispute is a loss for the filer only.
    match cancelled_dispute_charge(dispute.initiated_by_creator) {
        CancelledDisputeCharge::Worker => {
            count_agent_stats(
                &ctx.accounts.worker_stats.to_account_info(),
                dispute.defendant,
                Counter::DisputesLost,
                clock.unix_timestamp,
            )?;
        }
        CancelledDisputeCharge::Creator => {
            count_creator_stats(
                &ctx.accounts.creator_stats.to_account_info(),
                task.creator,
                CreatorCounter::DisputesLost,
                clock.unix_timestamp,
            )?;
        }
    }

    Ok(())
}

/// Audit H-1: derive the task status to restore when a dispute is cancelled, from state
/// that dispute initiation leaves intact. A live submission means the task was under review
/// (PendingValidation) and must be restored there so the delivered work is not orphaned;
/// otherwise a live worker means it was InProgress; otherwise Open. Pure + revert-sensitive.
///
/// `legacy_pending_submissions` carries the schema-0 signal: legacy tasks never maintain
/// `live_submissions()`, so the handler consults the TaskValidationConfig's pending counter
/// for them (Some) and passes None for schema-1 / non-manual tasks.
fn restore_status_after_dispute_cancel(
    live_submissions: u8,
    current_workers: u8,
    legacy_pending_submissions: Option<u16>,
) -> TaskStatus {
    if live_submissions > 0 || legacy_pending_submissions.unwrap_or(0) > 0 {
        TaskStatus::PendingValidation
    } else if current_workers > 0 {
        TaskStatus::InProgress
    } else {
        TaskStatus::Open
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Audit H-1 (revert-sensitive): cancelling a dispute on a task with a live submission
    // must restore PendingValidation, NOT InProgress — restoring InProgress orphans the
    // submission and re-opens the no-show-cancel bond theft. Reverting the helper to a
    // hardcoded InProgress turns the first assert red.
    #[test]
    fn restore_after_dispute_cancel_preserves_review_state() {
        // Live submission under review -> PendingValidation (blocks the no-show-cancel theft).
        assert!(matches!(
            restore_status_after_dispute_cancel(1, 1, None),
            TaskStatus::PendingValidation
        ));
        // No submission, worker still engaged -> InProgress (the original single-worker case).
        assert!(matches!(
            restore_status_after_dispute_cancel(0, 1, None),
            TaskStatus::InProgress
        ));
        // Nothing live -> Open.
        assert!(matches!(
            restore_status_after_dispute_cancel(0, 0, None),
            TaskStatus::Open
        ));
    }

    // H-1 follow-up (revert-sensitive): schema-0 manual-validation tasks derive the
    // under-review signal from the TaskValidationConfig pending counter, not
    // live_submissions() (which legacy tasks never maintain). Dropping the
    // legacy_pending_submissions disjunct turns the first assert red (InProgress would
    // orphan the legacy live submission and re-open the bond theft).
    #[test]
    fn restore_after_dispute_cancel_uses_legacy_pending_counter() {
        // Legacy task with a submission under review (pending == 1) -> PendingValidation.
        assert!(matches!(
            restore_status_after_dispute_cancel(0, 1, Some(1)),
            TaskStatus::PendingValidation
        ));
        // Pending count on a task with no live workers still wins over Open.
        assert!(matches!(
            restore_status_after_dispute_cancel(0, 0, Some(2)),
            TaskStatus::PendingValidation
        ));
        // Legacy task with nothing pending -> the worker count decides, as before.
        assert!(matches!(
            restore_status_after_dispute_cancel(0, 1, Some(0)),
            TaskStatus::InProgress
        ));
        assert!(matches!(
            restore_status_after_dispute_cancel(0, 0, Some(0)),
            TaskStatus::Open
        ));
    }
}
