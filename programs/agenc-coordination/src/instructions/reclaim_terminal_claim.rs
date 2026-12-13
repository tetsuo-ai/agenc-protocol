//! Batch 3 WS-CONTEST fix round (FIX 1b): reclaim an unsettled claim stranded on
//! an already-terminal task.
//!
//! A worker who claims but never submits can normally be `expire_claim`-ed, but
//! that path requires a NON-terminal task (it touches the escrow, which every
//! terminal path closes). A contest that settles via accept or ghost-split — or
//! any multi-worker task that completes/cancels — can therefore leave an
//! unsettled claim behind FOREVER: `current_workers > 0` bricks `close_task`
//! (Task PDA rent + child configs strand), and the worker's `active_tasks` slot
//! leaks (10 leaks brick the agent). Completing Collaborative accepts can also
//! leave Rejected or still-Submitted peer records that no non-terminal path can
//! settle.
//!
//! `reclaim_terminal_claim` is the permissionless un-bricker:
//! - requires a TERMINAL task (`Completed`/`Cancelled`), a non-completed claim,
//!   and a canonical submission PDA proving an empty/no-submission record, a
//!   Rejected submission, or a still-Submitted Collaborative straggler after
//!   completion;
//! - closes the claim and any eligible live submission to the worker. Empty and
//!   Rejected forms of a contest claim forfeit its entry deposit to the
//!   treasury; Submitted Collaborative stragglers receive the full claim
//!   balance. Revision 9 (E): any other claim's deposit goes to the creator once
//!   the claim is past its expiry, and back to the worker before it;
//! - decrements `task.current_workers` and the worker's `active_tasks`;
//! - takes NO escrow account (closed by then) and pays NO cleanup reward.
//!
//! Full module only — the canary surface is unchanged.

use crate::errors::CoordinationError;
use crate::events::{ClaimDepositSettled, TerminalClaimReclaimed};
use crate::instructions::claim_deposit_helpers::{
    forfeitable_deposit, posted_claim_deposit_lamports,
};
use crate::instructions::constants::CONTEST_ENTRY_DEPOSIT_LAMPORTS;
use crate::instructions::task_validation_helpers::{
    decrement_pending_submission_count, ensure_validation_config, is_contest_configured_task,
    note_submission_left_review, saturating_dec_counter,
};
use crate::state::{
    AgentRegistration, ProtocolConfig, SubmissionStatus, Task, TaskClaim, TaskStatus,
    TaskSubmission, TaskType, TaskValidationConfig,
};
use crate::utils::version::check_version_compatible_for_exit;
use anchor_lang::prelude::*;

/// Generic terminal-claim cleanup is valid only when the Task still accounts
/// for that live claim. A terminal live claim with `current_workers == 0` is the
/// exact shape left by the deployed dispute resolver for a pending worker slash;
/// before the durable pending bit existed, no stronger omission-proof marker was
/// available on Task. Conservatively reserve that shape for
/// `apply_dispute_slash` so generic reclaim cannot erase its canonical evidence.
/// Peer claims are separately reserved until `settle_dispute_claim` has advanced
/// every peer counter; closing one here would permanently strand the initiator.
fn validate_terminal_claim_not_dispute_reserved(task: &Task) -> Result<()> {
    require!(
        !task.worker_slash_pending() && task.current_workers > 0,
        CoordinationError::ClaimSlashPending
    );
    require!(
        !task.peer_settlement_pending(),
        CoordinationError::ClaimSettlementPending
    );
    Ok(())
}

#[derive(Accounts)]
pub struct ReclaimTerminalClaim<'info> {
    /// Permissionless caller; pays only the transaction fee.
    pub authority: Signer<'info>,

    #[account(
        mut,
        seeds = [b"task", task.creator.as_ref(), task.task_id.as_ref()],
        bump = task.bump
    )]
    pub task: Box<Account<'info, Task>>,

    #[account(
        mut,
        seeds = [b"claim", task.key().as_ref(), worker.key().as_ref()],
        bump = claim.bump,
        constraint = claim.task == task.key() @ CoordinationError::NotClaimed,
        constraint = claim.worker == worker.key() @ CoordinationError::NotClaimed
    )]
    pub claim: Box<Account<'info, TaskClaim>>,

    /// The derived `["task_submission", claim]` PDA — the unfakeable liveness
    /// probe. It must be system-owned with zero data (no submission was ever
    /// made for this claim, or it was already closed together with the claim by
    /// a settlement path — in which case THIS claim would not exist) OR hold a
    /// REJECTED submission (audit F-3 — then its rent is returned to the worker
    /// and it is tombstoned here, hence `mut`), OR hold a still-SUBMITTED
    /// Collaborative straggler after the task completed (its validation debt is
    /// settled here). A live program-owned submission in any other shape means
    /// the claim is still settleable by the normal paths and must not be
    /// short-circuited.
    /// CHECK: address pinned by seeds; owner/data inspected in the handler.
    #[account(
        mut,
        seeds = [b"task_submission", claim.key().as_ref()],
        bump
    )]
    pub task_submission: UncheckedAccount<'info>,

    /// Validation counters for terminal cleanup of a still-Submitted
    /// Collaborative straggler. Omitted for the historical no-submission and
    /// Rejected-submission cleanup forms.
    #[account(
        mut,
        seeds = [b"task_validation", task.key().as_ref()],
        bump = task_validation_config.bump
    )]
    pub task_validation_config: Option<Box<Account<'info, TaskValidationConfig>>>,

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

    /// CHECK: the protocol treasury, validated against `protocol_config.treasury`.
    /// Receives the forfeited contest entry-deposit surplus (never the creator);
    /// 0 lamports for non-contest claims.
    #[account(
        mut,
        constraint = treasury.key() == protocol_config.treasury @ CoordinationError::ContestForfeitTreasuryRequired
    )]
    pub treasury: UncheckedAccount<'info>,

    /// Receives the eligible claim refund (rent minimum for an empty or Rejected
    /// record; full balance for a Submitted Collaborative straggler) and any
    /// closed submission balance. No caller-supplied-account trust.
    /// CHECK: validated against `worker.authority`; used only as a close/refund recipient.
    #[account(
        mut,
        constraint = rent_recipient.key() == worker.authority @ CoordinationError::InvalidRentRecipient
    )]
    pub rent_recipient: UncheckedAccount<'info>,

    /// Revision 9 (E): receives a non-contest claim deposit once the claim is past
    /// its expiry (the claim ended without a delivery). A Competitive claim
    /// stranded on a Completed task lost the race and keeps it (review R2-6).
    /// CHECK: validated against `task.creator`; used only as a lamport recipient.
    #[account(
        mut,
        constraint = creator.key() == task.creator @ CoordinationError::InvalidCreator
    )]
    pub creator: UncheckedAccount<'info>,
}

/// Revision 9 (E): where the surplus of an empty or Rejected claim goes on
/// terminal cleanup. A contest entry deposit is forfeited to the treasury (as
/// before). Any other surplus is the claim deposit: the creator gets it once the
/// claim is past its expiry, the worker keeps it before (a Collaborative peer
/// stranded on a completed task, design 5.5). A Rejected claim delivered once,
/// so its deposit came back at submit and its surplus is zero in practice.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ReclaimSurplus {
    Treasury,
    Creator,
    Worker,
}

/// Review R1-1: a task a dispute was ever filed on returns the deposit to the
/// worker (the dispute blocked it from delivering). Review R2-6: so does a
/// non-contest Competitive claim stranded on a Completed task, whatever the
/// time: it lost the race, it was not a no-show, and the buyer got its work.
fn reclaim_surplus_recipient(
    contest: bool,
    dispute_filed: bool,
    competitive_loser: bool,
    now: i64,
    claim_expires_at: i64,
) -> ReclaimSurplus {
    if contest {
        ReclaimSurplus::Treasury
    } else if !dispute_filed && !competitive_loser && now > claim_expires_at {
        ReclaimSurplus::Creator
    } else {
        ReclaimSurplus::Worker
    }
}

pub fn handler<'info>(ctx: Context<'_, '_, '_, 'info, ReclaimTerminalClaim<'info>>) -> Result<()> {
    // Exit/cleanup path: must work even while the protocol is paused — a pause
    // must not keep a stranded claim (and the Task PDA behind it) locked.
    check_version_compatible_for_exit(&ctx.accounts.protocol_config)?;
    let clock = Clock::get()?;
    let task = &mut ctx.accounts.task;
    let worker = &mut ctx.accounts.worker;
    let claim = &ctx.accounts.claim;

    // Only claims stranded on an already-terminal task. Everything earlier in
    // the lifecycle has a real settlement/expiry path (expire_claim, reject,
    // accept, ghost-split, cancel's claim drain) that this must never bypass.
    require!(
        matches!(task.status, TaskStatus::Completed | TaskStatus::Cancelled),
        CoordinationError::ClaimReclaimRequiresTerminalTask
    );
    // A completed claim was settled and closed by its settlement path; if one
    // still exists it is not ours to touch.
    require!(
        !claim.is_completed,
        CoordinationError::ClaimAlreadyCompleted
    );

    // Both reservations live on the required Task account: a caller cannot
    // omit Dispute evidence to bypass either the worker-slash finalizer or
    // peer settlement. Check before closing accounts or changing counters.
    validate_terminal_claim_not_dispute_reserved(task)?;

    // Unfakeable submission-state proof, with three accepted cleanup forms:
    //  1. the seeds-derived submission address is system-owned + zero-data (no
    //     submission was ever made for this claim, or it was already closed with it);
    //  2. it holds a REJECTED submission (bounced via request_changes / quorum-reject).
    //     The review counters were already decremented at bounce time, so this form
    //     touches NEITHER live_submissions nor pending_submission_count — it only
    //     recovers the worker's submission rent below. A bounced worker's claim is
    //     otherwise stranded forever once a peer's completing accept flips the task
    //     terminal (resubmit needs a non-terminal task; expire_claim too).
    //  3. a still-SUBMITTED Collaborative straggler after the task is Completed.
    //     The accepted completions already consumed the escrow; this branch
    //     releases the otherwise permanent claim/submission/counter debt and
    //     refunds all rent/surplus to the worker. It is never available for a
    //     contest, Exclusive task, or merely Cancelled task.
    // A live program-owned submission in any OTHER shape remains unavailable.
    let submission_info = ctx.accounts.task_submission.to_account_info();
    let (close_submission, submitted_straggler) = if submission_info.owner
        == &anchor_lang::system_program::ID
        && submission_info.data_is_empty()
    {
        (false, false)
    } else if submission_info.owner == &crate::ID {
        let submission = {
            let data = submission_info.try_borrow_data()?;
            TaskSubmission::try_deserialize(&mut &data[..])
                .map_err(|_| CoordinationError::ClaimReclaimRequiresNoSubmission)?
        };
        require!(
            submission.task == task.key()
                && submission.claim == claim.key()
                && submission.worker == worker.key(),
            CoordinationError::ClaimReclaimRequiresNoSubmission
        );
        match submission.status {
            SubmissionStatus::Rejected => (true, false),
            SubmissionStatus::Submitted => {
                require!(
                    task.status == TaskStatus::Completed
                        && task.task_type == TaskType::Collaborative,
                    CoordinationError::ClaimReclaimRequiresNoSubmission
                );
                let validation_config = ctx
                    .accounts
                    .task_validation_config
                    .as_mut()
                    .ok_or(CoordinationError::TaskValidationConfigRequired)?;
                ensure_validation_config(validation_config, &task.key(), task)?;
                decrement_pending_submission_count(validation_config)?;
                note_submission_left_review(task)?;
                (true, true)
            }
            _ => {
                return Err(CoordinationError::ClaimReclaimRequiresNoSubmission.into());
            }
        }
    } else {
        return Err(CoordinationError::ClaimReclaimRequiresNoSubmission.into());
    };

    // Free the slot counters — this is what un-bricks close_task
    // (current_workers -> 0) and the worker's active_tasks budget. saturating
    // (audit F-15): the designated un-bricker must not itself brick on drifted
    // legacy counters.
    task.current_workers = saturating_dec_counter(task.current_workers);
    worker.active_tasks = saturating_dec_counter(worker.active_tasks);

    // Split the claim lamports (FIX 4 forfeit rule): rent-exempt minimum back to
    // the worker, any surplus by `reclaim_surplus_recipient`. A contest no-show
    // forfeits its entry deposit to the treasury; revision 9 sends a non-contest
    // claim deposit to the creator after the claim's expiry and leaves it with
    // the worker before, and with a Competitive race loser always. Only
    // submitters are always made whole.
    let claim_info = claim.to_account_info();
    let total = claim_info.lamports();
    let surplus = if submitted_straggler || task.reward_mint.is_some() {
        0
    } else {
        let rent_min = Rent::get()?.minimum_balance(claim_info.data_len());
        total.saturating_sub(rent_min)
    };
    let recipient = reclaim_surplus_recipient(
        is_contest_configured_task(task),
        task.dispute_filed(),
        task.status == TaskStatus::Completed && task.task_type == TaskType::Competitive,
        clock.unix_timestamp,
        claim.expires_at,
    );
    // Review R1-2 / R2-3: a forfeit takes exactly the posted deposit (the entry
    // deposit for a contest), and only when the surplus reaches it; old-rate
    // rent above today's minimum closes to the worker with the claim.
    if task.reward_mint.is_some()
        && super::token_custody::has_live_ledger(task.key(), ctx.remaining_accounts)?
    {
        super::token_custody::settle_claim(
            task,
            ctx.remaining_accounts,
            worker.key(),
            &ctx.accounts.rent_recipient,
            recipient == ReclaimSurplus::Creator,
            6,
            clock.unix_timestamp,
        )?;
    }
    let due = if task.reward_mint.is_some() {
        0
    } else if recipient == ReclaimSurplus::Treasury {
        CONTEST_ENTRY_DEPOSIT_LAMPORTS
    } else {
        posted_claim_deposit_lamports(task)?
    };
    let forfeited = if recipient == ReclaimSurplus::Worker {
        0
    } else {
        forfeitable_deposit(surplus, due)
    };
    if forfeited > 0 {
        let recipient_info = if recipient == ReclaimSurplus::Treasury {
            ctx.accounts.treasury.to_account_info()
        } else {
            ctx.accounts.creator.to_account_info()
        };
        **claim_info.try_borrow_mut_lamports()? = total
            .checked_sub(forfeited)
            .ok_or(CoordinationError::ArithmeticOverflow)?;
        **recipient_info.try_borrow_mut_lamports()? = recipient_info
            .lamports()
            .checked_add(forfeited)
            .ok_or(CoordinationError::ArithmeticOverflow)?;
    }
    // The event reports a real deposit only: a forfeit to the creator, or a
    // surplus that holds the posted deposit going back to the worker.
    let deposit_event = match recipient {
        ReclaimSurplus::Creator if forfeited > 0 => Some((task.creator, forfeited, true)),
        ReclaimSurplus::Worker if surplus > 0 && surplus >= due => {
            Some((ctx.accounts.rent_recipient.key(), surplus, false))
        }
        _ => None,
    };
    if let Some((recipient_key, amount, was_forfeited)) = deposit_event {
        emit!(ClaimDepositSettled {
            task: task.key(),
            claim: claim.key(),
            worker_agent: worker.key(),
            recipient: recipient_key,
            amount,
            forfeited: was_forfeited,
            timestamp: clock.unix_timestamp,
        });
    }
    let worker_refund = claim_info.lamports();

    emit!(TerminalClaimReclaimed {
        task: task.key(),
        claim: claim.key(),
        worker_agent: worker.key(),
        worker_refund,
        forfeited,
        timestamp: clock.unix_timestamp,
    });

    // Close the claim: its remaining eligible balance to the worker authority.
    ctx.accounts
        .claim
        .close(ctx.accounts.rent_recipient.to_account_info())?;

    // Rejected submissions carry no counter debt; Submitted Collaborative
    // stragglers had both counters decremented above. Return the full account
    // balance to the worker and tombstone either form.
    if close_submission {
        let lamports = submission_info.lamports();
        **submission_info.try_borrow_mut_lamports()? = 0;
        **ctx.accounts.rent_recipient.try_borrow_mut_lamports()? = ctx
            .accounts
            .rent_recipient
            .lamports()
            .checked_add(lamports)
            .ok_or(CoordinationError::ArithmeticOverflow)?;
        let mut data = submission_info.try_borrow_mut_data()?;
        data.fill(0);
        data[..8].copy_from_slice(&[255u8; 8]);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_claim_reclaim_reserves_current_and_legacy_slash_shapes() {
        let mut task = Task {
            current_workers: 1,
            ..Task::default()
        };
        assert!(validate_terminal_claim_not_dispute_reserved(&task).is_ok());

        task.set_worker_slash_pending(true);
        assert!(validate_terminal_claim_not_dispute_reserved(&task).is_err());

        task.set_worker_slash_pending(false);
        task.current_workers = 0;
        assert!(validate_terminal_claim_not_dispute_reserved(&task).is_err());
    }

    // Revision 9 (E): a contest deposit stays a treasury forfeit; any other
    // claim deposit goes to the creator strictly after the claim's expiry.
    #[test]
    fn reclaim_surplus_follows_contest_and_claim_expiry() {
        let expires = 1_000;
        assert_eq!(
            reclaim_surplus_recipient(true, false, false, expires - 1, expires),
            ReclaimSurplus::Treasury
        );
        assert_eq!(
            reclaim_surplus_recipient(true, false, false, expires + 1, expires),
            ReclaimSurplus::Treasury
        );
        assert_eq!(
            reclaim_surplus_recipient(false, false, false, expires, expires),
            ReclaimSurplus::Worker
        );
        assert_eq!(
            reclaim_surplus_recipient(false, false, false, expires + 1, expires),
            ReclaimSurplus::Creator
        );
        // Review R1-1: after a dispute filing the deposit stays with the worker.
        assert_eq!(
            reclaim_surplus_recipient(false, true, false, expires + 1, expires),
            ReclaimSurplus::Worker
        );
        // Review R2-6: a Competitive race loser keeps it whatever the time; a
        // contest still forfeits its entry deposit to the treasury.
        assert_eq!(
            reclaim_surplus_recipient(false, false, true, expires + 1, expires),
            ReclaimSurplus::Worker
        );
        assert_eq!(
            reclaim_surplus_recipient(false, false, true, expires, expires),
            ReclaimSurplus::Worker
        );
        assert_eq!(
            reclaim_surplus_recipient(true, false, true, expires + 1, expires),
            ReclaimSurplus::Treasury
        );
    }

    #[test]
    fn terminal_claim_reclaim_reserves_deferred_peer_claims() {
        let mut task = Task {
            current_workers: 3,
            ..Task::default()
        };
        task.set_peer_settlement_pending(true);
        let error = validate_terminal_claim_not_dispute_reserved(&task).unwrap_err();
        assert_eq!(error, error!(CoordinationError::ClaimSettlementPending));
        task.set_peer_settlement_pending(false);
        assert!(validate_terminal_claim_not_dispute_reserved(&task).is_ok());
    }
}
