//! Required-file policy for independently verified CreatorReview deliveries.
use crate::errors::CoordinationError;
use crate::instructions::set_task_job_spec::validate_task_job_spec_mutable;
use crate::instructions::task_validation_helpers::{
    ensure_validation_config, ensure_validation_mode, is_manual_validation_task,
};
use crate::state::{
    ProtocolConfig, RequiredFilesVerifiers, Task, TaskJobSpec, TaskSubmission, TaskType,
    TaskValidationConfig, ValidationMode,
};
use crate::utils::{multisig::require_multisig_threshold, version::check_version_compatible};
use anchor_lang::prelude::*;

#[derive(Accounts)]
pub struct ConfigureRequiredFilesVerifiers<'info> {
    #[account(seeds = [b"protocol"], bump = protocol_config.bump)]
    pub protocol_config: Box<Account<'info, ProtocolConfig>>,
    #[account(
        init_if_needed,
        payer = authority,
        space = RequiredFilesVerifiers::SIZE,
        seeds = [b"required_files_verifiers"],
        bump
    )]
    pub required_files_verifiers: Account<'info, RequiredFilesVerifiers>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

pub fn configure(
    ctx: Context<ConfigureRequiredFilesVerifiers>,
    primary: Pubkey,
    backup: Option<Pubkey>,
) -> Result<()> {
    require_multisig_threshold(&ctx.accounts.protocol_config, ctx.remaining_accounts)?;
    require!(
        primary != Pubkey::default()
            && backup.is_none_or(|key| key != Pubkey::default() && key != primary),
        CoordinationError::InvalidRequiredFilesVerifier
    );
    let verifiers = &mut ctx.accounts.required_files_verifiers;
    verifiers.primary = primary;
    verifiers.backup = backup.unwrap_or_default();
    verifiers.bump = ctx.bumps.required_files_verifiers;
    Ok(())
}

#[derive(Accounts)]
pub struct EnableRequiredFiles<'info> {
    #[account(seeds = [b"protocol"], bump = protocol_config.bump)]
    pub protocol_config: Box<Account<'info, ProtocolConfig>>,
    #[account(
        mut,
        seeds = [b"task", task.creator.as_ref(), task.task_id.as_ref()],
        bump = task.bump,
        has_one = creator @ CoordinationError::UnauthorizedTaskAction
    )]
    pub task: Box<Account<'info, Task>>,
    #[account(seeds = [b"task_job_spec", task.key().as_ref()], bump = task_job_spec.bump)]
    pub task_job_spec: Box<Account<'info, TaskJobSpec>>,
    #[account(
        seeds = [b"task_validation", task.key().as_ref()],
        bump = task_validation_config.bump
    )]
    pub task_validation_config: Box<Account<'info, TaskValidationConfig>>,
    #[account(
        seeds = [b"required_files_verifiers"],
        bump = required_files_verifiers.bump
    )]
    pub required_files_verifiers: Account<'info, RequiredFilesVerifiers>,
    pub creator: Signer<'info>,
}

pub fn enable(ctx: Context<EnableRequiredFiles>, job_spec_hash: [u8; 32]) -> Result<()> {
    let protocol = &ctx.accounts.protocol_config;
    check_version_compatible(protocol)?;
    require!(
        protocol.surface_revision >= ProtocolConfig::SURFACE_REVISION_REQUIRED_FILES,
        CoordinationError::InvalidSurfaceRevision
    );
    let task = &mut ctx.accounts.task;
    let task_key = task.key();
    let spec = &ctx.accounts.task_job_spec;
    validate_task_job_spec_mutable(task)?;
    require!(
        task.claim_generation() == 0
            && matches!(task.task_type, TaskType::Exclusive | TaskType::Competitive)
            && task.reward_mint.is_none()
            && is_manual_validation_task(task),
        CoordinationError::RequiredFilesPolicyUnavailable
    );
    require!(
        spec.task == task_key
            && spec.creator == task.creator
            && spec.job_spec_hash == job_spec_hash
            && !spec.job_spec_uri.is_empty(),
        CoordinationError::TaskJobSpecTaskMismatch
    );
    ensure_validation_config(&ctx.accounts.task_validation_config, &task_key, task)?;
    ensure_validation_mode(
        &ctx.accounts.task_validation_config,
        ValidationMode::CreatorReview,
    )?;
    let verifiers = &ctx.accounts.required_files_verifiers;
    require!(
        verifiers.primary != task.creator
            && (verifiers.backup == Pubkey::default() || verifiers.backup != task.creator),
        CoordinationError::InvalidRequiredFilesVerifier
    );
    task.enable_required_files();
    Ok(())
}

/// The two appended accounts are required only on opted-in tasks, leaving the
/// existing submission wire usable for all grandfathered tasks.
pub(crate) fn verify_submission(
    task: &Task,
    worker_authority: Pubkey,
    proof_hash: &[u8; 32],
    result_data: &[u8; 64],
    accounts: &[AccountInfo<'_>],
) -> Result<bool> {
    if !task.requires_verified_files() {
        return Ok(false);
    }
    let [config, verifier] = accounts else {
        return err!(CoordinationError::RequiredFilesVerificationMissing);
    };
    require!(
        config.owner == &crate::ID
            && config.key()
                == Pubkey::find_program_address(&[b"required_files_verifiers"], &crate::ID).0,
        CoordinationError::InvalidRequiredFilesVerifier
    );
    let config = RequiredFilesVerifiers::try_deserialize(&mut &config.try_borrow_data()?[..])?;
    require!(
        verifier.is_signer
            && verifier.key() != task.creator
            && verifier.key() != worker_authority
            && config.contains(verifier.key()),
        CoordinationError::InvalidRequiredFilesVerifier
    );
    // The verified delivery is fetched from the content-addressed store using
    // this same hash. A different pointer must never accompany the signature.
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for (byte, pair) in proof_hash.iter().zip(result_data.chunks_exact(2)) {
        require!(
            pair == [HEX[(byte >> 4) as usize], HEX[(byte & 15) as usize]],
            CoordinationError::InvalidResultData
        );
    }
    Ok(true)
}

pub(crate) fn require_verified_submission(task: &Task, submission: &TaskSubmission) -> Result<()> {
    require!(
        !task.requires_verified_files() || submission.required_files_verified(),
        CoordinationError::RequiredFilesVerificationMissing
    );
    Ok(())
}
