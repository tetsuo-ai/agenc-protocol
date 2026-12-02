//! Error codes for the AgenC Coordination Protocol

use anchor_lang::prelude::*;

/// Protocol error codes
///
/// Note: Error code range comments (e.g., 6100-6199) are organizational
/// and may become stale. Anchor assigns codes sequentially.
#[error_code]
pub enum CoordinationError {
    // Agent errors (6000-6099)
    #[msg("Agent is already registered")]
    AgentAlreadyRegistered,

    #[msg("Agent not found")]
    AgentNotFound,

    #[msg("Agent is not active")]
    AgentNotActive,

    #[msg("Agent has insufficient capabilities")]
    InsufficientCapabilities,

    #[msg("Agent capabilities bitmask cannot be zero")]
    InvalidCapabilities,

    #[msg("Agent has reached maximum active tasks")]
    MaxActiveTasksReached,

    #[msg("Agent has active tasks and cannot be deregistered")]
    AgentHasActiveTasks,

    #[msg("Only the agent authority can perform this action")]
    UnauthorizedAgent,

    #[msg("Creator must match authority to prevent social engineering")]
    CreatorAuthorityMismatch,

    #[msg("Invalid agent ID: agent_id cannot be all zeros")]
    InvalidAgentId,

    #[msg("Agent registration required to create tasks")]
    AgentRegistrationRequired,

    #[msg("Agent is suspended and cannot change status")]
    AgentSuspended,

    #[msg("Agent cannot set status to Active while having active tasks")]
    AgentBusyWithTasks,

    // Task errors (6100-6199)
    #[msg("Task not found")]
    TaskNotFound,

    #[msg("Task is not open for claims")]
    TaskNotOpen,

    #[msg("Task has reached maximum workers")]
    TaskFullyClaimed,

    #[msg("Task has expired")]
    TaskExpired,

    #[msg("Task deadline has not passed")]
    TaskNotExpired,

    #[msg("Task deadline has passed")]
    DeadlinePassed,

    #[msg("Task is not in progress")]
    TaskNotInProgress,

    #[msg("Task is already completed")]
    TaskAlreadyCompleted,

    #[msg("Task cannot be cancelled")]
    TaskCannotBeCancelled,

    #[msg("Only the task creator can perform this action")]
    UnauthorizedTaskAction,

    #[msg("Invalid creator")]
    InvalidCreator,

    #[msg("Invalid task ID: cannot be zero")]
    InvalidTaskId,

    #[msg("Invalid description: cannot be empty")]
    InvalidDescription,

    #[msg("Invalid max workers: must be between 1 and 4")]
    InvalidMaxWorkers,

    #[msg("Invalid task type")]
    InvalidTaskType,

    #[msg("Task is not a Marketplace V2 bid-exclusive task")]
    TaskNotBidExclusive,

    #[msg("Bid-exclusive tasks must use max_workers = 1")]
    BidExclusiveRequiresSingleWorker,

    #[msg("Marketplace V2 bid tasks are SOL-only in v2")]
    BidTaskSolOnly,

    #[msg("Bid-exclusive tasks require bid acceptance and cannot be claimed directly")]
    BidTaskRequiresAcceptance,

    #[msg("Bid book is not open")]
    BidBookNotOpen,

    #[msg("Bid book is not in accepted state")]
    BidBookNotAccepted,

    #[msg("Bid settlement accounts are required")]
    BidSettlementAccountsRequired,

    #[msg("Bid price exceeds task budget")]
    BidPriceExceedsTaskBudget,

    #[msg("Bid expiry is invalid")]
    InvalidBidExpiry,

    #[msg("Bid ETA must be greater than zero")]
    InvalidBidEta,

    #[msg("Bid confidence must be between 0 and 10000 basis points")]
    InvalidBidConfidence,

    #[msg("Invalid matching policy")]
    InvalidMatchingPolicy,

    #[msg("Weighted score weights must sum to 10000 basis points")]
    InvalidWeightedScoreWeights,

    #[msg("Bid is not active")]
    BidNotActive,

    #[msg("Bid has already been accepted")]
    BidAlreadyAccepted,

    #[msg("Bid has not expired and bid book is not closed")]
    BidNotExpired,

    #[msg("Bid book has reached its active bid capacity")]
    BidBookCapacityReached,

    #[msg("Invalid deadline: deadline must be greater than zero")]
    InvalidDeadline,

    #[msg("Invalid reward: reward must be greater than zero")]
    InvalidReward,

    #[msg("Invalid required capabilities: required_capabilities cannot be zero")]
    InvalidRequiredCapabilities,

    #[msg("Competitive task already completed by another worker")]
    CompetitiveTaskAlreadyWon,

    #[msg("Task has no workers")]
    NoWorkers,

    #[msg("Proof constraint hash does not match task's stored constraint hash")]
    ConstraintHashMismatch,

    #[msg("Task is not a private task (no constraint hash set)")]
    NotPrivateTask,

    // Claim errors (6200-6299)
    #[msg("Worker has already claimed this task")]
    AlreadyClaimed,

    #[msg("Worker has not claimed this task")]
    NotClaimed,

    #[msg("Claim has already been completed")]
    ClaimAlreadyCompleted,

    #[msg("Claim has not expired yet")]
    ClaimNotExpired,

    #[msg("Claim has expired")]
    ClaimExpired,

    #[msg("Invalid expiration: expires_at cannot be zero")]
    InvalidExpiration,

    #[msg("Invalid proof of work")]
    InvalidProof,

    #[msg("ZK proof verification failed")]
    ZkVerificationFailed,

    #[msg("Invalid RISC0 seal encoding")]
    InvalidSealEncoding,

    #[msg("Invalid RISC0 journal length")]
    InvalidJournalLength,

    #[msg("Invalid RISC0 journal binding")]
    InvalidJournalBinding,

    #[msg("RISC0 journal task binding mismatch")]
    InvalidJournalTask,

    #[msg("RISC0 journal authority binding mismatch")]
    InvalidJournalAuthority,

    #[msg("Invalid RISC0 image ID")]
    InvalidImageId,

    #[msg("RISC0 seal selector does not match trusted selector")]
    TrustedSelectorMismatch,

    #[msg("RISC0 verifier program does not match trusted verifier")]
    TrustedVerifierProgramMismatch,

    #[msg("RISC0 router account constraints failed")]
    RouterAccountMismatch,

    #[msg("Invalid proof size - expected 256 bytes for RISC Zero seal body")]
    InvalidProofSize,

    #[msg("Invalid proof binding: expected_binding cannot be all zeros")]
    InvalidProofBinding,

    #[msg("Invalid output commitment: output_commitment cannot be all zeros")]
    InvalidOutputCommitment,

    #[msg("Invalid rent recipient: must be worker authority")]
    InvalidRentRecipient,

    #[msg("Grace period not passed: only worker authority can expire claim within 60 seconds of expiry")]
    GracePeriodNotPassed,

    #[msg("Invalid proof hash: proof_hash cannot be all zeros")]
    InvalidProofHash,

    #[msg("Invalid result data: result_data cannot be all zeros when provided")]
    InvalidResultData,

    #[msg("Task Validation V2 is only supported for exclusive task flows")]
    ValidationModeUnsupportedTaskType,

    #[msg("Invalid validation mode")]
    InvalidValidationMode,

    #[msg("Invalid review window")]
    InvalidReviewWindow,

    #[msg("Task validation configuration required")]
    TaskValidationConfigRequired,

    #[msg("Task already has validation configured")]
    TaskValidationAlreadyConfigured,

    #[msg("Task validation cannot be reconfigured once work has started")]
    TaskValidationImmutableAfterClaim,

    #[msg("Task submission is required")]
    TaskSubmissionRequired,

    #[msg("Task attestor configuration is required")]
    TaskAttestorConfigRequired,

    #[msg("Task submission already pending review")]
    SubmissionAlreadyPending,

    #[msg("Task submission is not pending review")]
    SubmissionNotPending,

    #[msg("Task submission has already been resolved")]
    SubmissionAlreadyResolved,

    #[msg("Task is not pending validation")]
    TaskNotPendingValidation,

    #[msg("Task uses creator-review validation and must submit through Task Validation V2")]
    ManualValidationRequiresReviewFlow,

    #[msg("Creator-review validation is not supported for private tasks yet")]
    ManualValidationPrivateTaskUnsupported,

    #[msg("Validation instruction does not match the task's configured validation mode")]
    ValidationModeMismatch,

    #[msg("Validator quorum must be greater than zero")]
    InvalidValidatorQuorum,

    #[msg("External attestor must be a valid non-default wallet")]
    InvalidAttestor,

    #[msg("Review window has not elapsed yet")]
    ReviewWindowNotElapsed,

    #[msg("Validation for this submission round has already been recorded")]
    ValidationAlreadyRecorded,

    #[msg("Validator agent account is required for validator-quorum mode")]
    ValidatorAgentRequired,

    #[msg("Reviewer is not authorized to validate this task result")]
    UnauthorizedTaskValidator,

    // Dispute errors (6300-6399)
    #[msg("Dispute is not active")]
    DisputeNotActive,

    #[msg("Voting period has ended")]
    VotingEnded,

    #[msg("Voting period has not ended")]
    VotingNotEnded,

    #[msg("Already voted on this dispute")]
    AlreadyVoted,

    #[msg("Not authorized to vote (not an arbiter)")]
    NotArbiter,

    #[msg("Insufficient votes to resolve")]
    InsufficientVotes,

    #[msg("Dispute has already been resolved")]
    DisputeAlreadyResolved,

    #[msg("Only the protocol authority with configured M-of-N approval or an assigned dispute resolver can resolve disputes, and never the dispute initiator")]
    UnauthorizedResolver,

    #[msg("Invalid dispute resolver: pubkey must be non-zero")]
    InvalidDisputeResolver,

    #[msg("Agent has initiated dispute outcomes pending finalization")]
    ActiveDisputeVotes,

    #[msg("Agent must wait 24 hours after voting before deregistering")]
    RecentVoteActivity,

    #[msg("Authority has already voted on this dispute")]
    AuthorityAlreadyVoted,

    #[msg("Insufficient dispute evidence provided")]
    InsufficientEvidence,

    #[msg("Dispute evidence exceeds maximum allowed length")]
    EvidenceTooLong,

    #[msg("Dispute has not expired")]
    DisputeNotExpired,

    #[msg("Dispute slashing already applied")]
    SlashAlreadyApplied,

    #[msg("Slash window expired: must apply slashing within 7 days of resolution")]
    SlashWindowExpired,

    #[msg("Dispute has not been resolved")]
    DisputeNotResolved,

    #[msg("Only task creator or workers can initiate disputes")]
    NotTaskParticipant,

    #[msg("Invalid evidence hash: cannot be all zeros")]
    InvalidEvidenceHash,

    #[msg("Arbiter cannot vote on disputes they are a participant in")]
    ArbiterIsDisputeParticipant,

    #[msg("Insufficient quorum: minimum number of voters not reached")]
    InsufficientQuorum,

    #[msg("Agent has active disputes as defendant and cannot deregister")]
    ActiveDisputesExist,

    #[msg("Dispute has reached maximum voter capacity")]
    TooManyDisputeVoters,

    #[msg("Worker agent account required when creator initiates dispute")]
    WorkerAgentRequired,

    #[msg("Worker claim account required when creator initiates dispute")]
    WorkerClaimRequired,

    #[msg("Worker was not involved in this dispute")]
    WorkerNotInDispute,

    #[msg("Dispute initiator cannot resolve their own dispute")]
    InitiatorCannotResolve,

    // State errors (6400-6499)
    #[msg("State version mismatch (concurrent modification)")]
    VersionMismatch,

    #[msg("State key already exists")]
    StateKeyExists,

    #[msg("State not found")]
    StateNotFound,

    #[msg("Invalid state value: state_value cannot be all zeros")]
    InvalidStateValue,

    #[msg("State ownership violation: only the creator agent can update this state")]
    StateOwnershipViolation,

    #[msg("Invalid state key: state_key cannot be all zeros")]
    InvalidStateKey,

    // Protocol errors (6500-6599)
    #[msg("Protocol is already initialized")]
    ProtocolAlreadyInitialized,

    #[msg("Protocol is not initialized")]
    ProtocolNotInitialized,

    #[msg("Invalid protocol fee (must be <= 1000 bps)")]
    InvalidProtocolFee,

    #[msg("Invalid treasury: treasury account cannot be default pubkey")]
    InvalidTreasury,

    #[msg("Invalid dispute threshold: must be 1-100 (percentage of votes required)")]
    InvalidDisputeThreshold,

    #[msg("Insufficient registration stake")]
    InsufficientStake,

    #[msg("Invalid multisig threshold")]
    MultisigInvalidThreshold,

    #[msg("Invalid multisig signer configuration")]
    MultisigInvalidSigners,

    #[msg("Not enough multisig signers")]
    MultisigNotEnoughSigners,

    #[msg("Duplicate multisig signer provided")]
    MultisigDuplicateSigner,

    #[msg("Multisig signer cannot be default pubkey")]
    MultisigDefaultSigner,

    #[msg("Multisig signer account not owned by System Program")]
    MultisigSignerNotSystemOwned,

    // General errors (6600-6699)
    #[msg("Invalid input parameter")]
    InvalidInput,

    #[msg("Arithmetic overflow")]
    ArithmeticOverflow,

    #[msg("Vote count overflow")]
    VoteOverflow,

    #[msg("Insufficient funds")]
    InsufficientFunds,

    #[msg("Reward too small: worker must receive at least 1 lamport")]
    RewardTooSmall,

    #[msg("Account data is corrupted")]
    CorruptedData,

    #[msg("String too long")]
    StringTooLong,

    #[msg("Account owner validation failed: account not owned by this program")]
    InvalidAccountOwner,

    // Rate limiting errors (6700-6799)
    #[msg("Rate limit exceeded: maximum actions per 24h window reached")]
    RateLimitExceeded,

    #[msg("Cooldown period has not elapsed since last action")]
    CooldownNotElapsed,

    #[msg("Agent update too frequent: must wait cooldown period")]
    UpdateTooFrequent,

    #[msg("Cooldown value cannot be negative")]
    InvalidCooldown,

    #[msg("Cooldown value exceeds maximum (24 hours)")]
    CooldownTooLarge,

    #[msg("Rate limit value exceeds maximum allowed (1000)")]
    RateLimitTooHigh,

    #[msg("Cooldown value exceeds maximum allowed (1 week)")]
    CooldownTooLong,

    #[msg("Insufficient stake to initiate dispute")]
    InsufficientStakeForDispute,

    #[msg("Creator-initiated disputes require 2x the minimum stake")]
    InsufficientStakeForCreatorDispute,

    // Version/upgrade errors (6800-6899)
    #[msg("Protocol version mismatch: account version incompatible with current program")]
    VersionMismatchProtocol,

    #[msg("Account version too old: migration required")]
    AccountVersionTooOld,

    #[msg("Account version too new: program upgrade required")]
    AccountVersionTooNew,

    #[msg("Migration not allowed: invalid source version")]
    InvalidMigrationSource,

    #[msg("Migration not allowed: invalid target version")]
    InvalidMigrationTarget,

    #[msg("Only upgrade authority can perform this action")]
    UnauthorizedUpgrade,

    #[msg("Only protocol authority can perform this action")]
    UnauthorizedProtocolAuthority,

    #[msg("Minimum version cannot exceed current protocol version")]
    InvalidMinVersion,

    #[msg("Protocol config account required: suspending an agent requires the protocol config PDA in remaining_accounts")]
    ProtocolConfigRequired,

    // Dependency errors (6900-6999)
    #[msg("Parent task has been cancelled")]
    ParentTaskCancelled,

    #[msg("Parent task is in disputed state")]
    ParentTaskDisputed,

    #[msg("Invalid dependency type")]
    InvalidDependencyType,

    #[msg("Parent task must be completed before completing a proof-dependent task")]
    ParentTaskNotCompleted,

    #[msg("Parent task account required for proof-dependent task completion")]
    ParentTaskAccountRequired,

    #[msg("Parent task does not belong to the same creator")]
    UnauthorizedCreator,

    // Nullifier errors (7000-7099)
    #[msg("Nullifier has already been spent - proof/knowledge reuse detected")]
    NullifierAlreadySpent,

    #[msg("Invalid nullifier: nullifier value cannot be all zeros")]
    InvalidNullifier,

    // Cancel task errors (7100-7199)
    #[msg("All worker accounts must be provided when cancelling a task with active claims")]
    IncompleteWorkerAccounts,

    #[msg("Worker accounts required when task has active workers")]
    WorkerAccountsRequired,

    // Duplicate account errors (7200-7299)
    #[msg("Duplicate arbiter provided in remaining_accounts")]
    DuplicateArbiter,

    // Escrow errors (7300-7399)
    #[msg("Escrow has insufficient balance for reward transfer")]
    InsufficientEscrowBalance,

    // Status transition errors (7300-7399)
    #[msg("Invalid task status transition")]
    InvalidStatusTransition,

    // Stake validation errors (7400-7499)
    #[msg("Stake value is below minimum required (0.001 SOL)")]
    StakeTooLow,

    #[msg("min_stake_for_dispute must be greater than zero")]
    InvalidMinStake,

    #[msg("Slash amount must be greater than zero")]
    InvalidSlashAmount,

    // Speculation Bond errors (7500-7599)
    #[msg("Bond amount too low")]
    BondAmountTooLow,

    #[msg("Bond already exists")]
    BondAlreadyExists,

    #[msg("Bond not found")]
    BondNotFound,

    #[msg("Bond not yet matured")]
    BondNotMatured,

    // Reputation errors (7600-7699)
    #[msg("Agent reputation below task minimum requirement")]
    InsufficientReputation,

    #[msg("Invalid minimum reputation: must be <= 10000")]
    InvalidMinReputation,

    // Security errors (7700-7799)
    #[msg("Development verifying key detected (gamma == delta). ZK proofs are forgeable. Run MPC ceremony before use.")]
    DevelopmentKeyNotAllowed,

    #[msg("Cannot claim own task: worker authority matches task creator")]
    SelfTaskNotAllowed,

    // SPL Token errors (7800-7899)
    #[msg("Token accounts not provided for token-denominated task")]
    MissingTokenAccounts,

    #[msg("Token escrow ATA does not match expected derivation")]
    InvalidTokenEscrow,

    #[msg("Provided mint does not match task's reward_mint")]
    InvalidTokenMint,

    #[msg("SPL token transfer CPI failed")]
    TokenTransferFailed,

    // Governance errors (sequential from enum position)
    #[msg("Proposal is not active")]
    ProposalNotActive,

    #[msg("Voting period has not ended")]
    ProposalVotingNotEnded,

    #[msg("Voting period has ended")]
    ProposalVotingEnded,

    #[msg("Proposal has already been executed")]
    ProposalAlreadyExecuted,

    #[msg("Insufficient quorum for proposal execution")]
    ProposalInsufficientQuorum,

    #[msg("Proposal did not achieve majority")]
    ProposalNotApproved,

    #[msg("Only the proposer can cancel this proposal")]
    ProposalUnauthorizedCancel,

    #[msg("Insufficient stake to create a proposal")]
    ProposalInsufficientStake,

    #[msg("Invalid proposal payload")]
    InvalidProposalPayload,

    #[msg("Invalid proposal type")]
    InvalidProposalType,

    #[msg("Treasury spend amount exceeds available balance")]
    TreasuryInsufficientBalance,

    #[msg("Execution timelock has not elapsed")]
    TimelockNotElapsed,

    #[msg("Invalid governance configuration parameter")]
    InvalidGovernanceParam,

    #[msg("Treasury must be a program-owned PDA")]
    TreasuryNotProgramOwned,

    #[msg("Treasury must be a system-owned signer account")]
    TreasuryNotSpendable,

    // Skill registry errors (sequential from enum position)
    #[msg("Skill ID cannot be all zeros")]
    SkillInvalidId,

    #[msg("Skill name cannot be all zeros")]
    SkillInvalidName,

    #[msg("Skill content hash cannot be all zeros")]
    SkillInvalidContentHash,

    #[msg("Skill is not active")]
    SkillNotActive,

    #[msg("Rating must be between 1 and 5")]
    SkillInvalidRating,

    #[msg("Cannot rate own skill")]
    SkillSelfRating,

    #[msg("Only the skill author can update this skill")]
    SkillUnauthorizedUpdate,

    #[msg("Cannot purchase own skill")]
    SkillSelfPurchase,

    // Feed errors (sequential from enum position)
    #[msg("Feed content hash cannot be all zeros")]
    FeedInvalidContentHash,

    #[msg("Feed topic cannot be all zeros")]
    FeedInvalidTopic,

    #[msg("Feed post not found")]
    FeedPostNotFound,

    #[msg("Cannot upvote own post")]
    FeedSelfUpvote,

    // Reputation economy errors (sequential from enum position)
    #[msg("Reputation stake amount must be greater than zero")]
    ReputationStakeAmountTooLow,

    #[msg("Reputation stake is locked: withdrawal before cooldown")]
    ReputationStakeLocked,

    #[msg("Reputation stake has insufficient balance for withdrawal")]
    ReputationStakeInsufficientBalance,

    #[msg(
        "Reputation delegation amount invalid: must be > 0, <= 10000, and >= MIN_DELEGATION_AMOUNT"
    )]
    ReputationDelegationAmountInvalid,

    #[msg("Cannot delegate reputation to self")]
    ReputationCannotDelegateSelf,

    #[msg("Reputation delegation has expired")]
    ReputationDelegationExpired,

    #[msg("Agent must be Active to participate in reputation economy")]
    ReputationAgentNotActive,

    #[msg("Agent has pending disputes as defendant: cannot withdraw stake")]
    ReputationDisputesPending,

    // ZK security errors (sequential from enum position)
    #[msg("Private tasks (non-zero constraint_hash) must use complete_task_private")]
    PrivateTaskRequiresZkProof,

    #[msg("Token account owner does not match expected authority")]
    InvalidTokenAccountOwner,

    #[msg(
        "Binding or nullifier seed has insufficient byte diversity (min 8 distinct bytes required)"
    )]
    InsufficientSeedEntropy,

    #[msg("Skill price below minimum required")]
    SkillPriceBelowMinimum,

    #[msg("Skill price changed since transaction was prepared")]
    SkillPriceChanged,

    #[msg("Delegation must be active for minimum duration before revocation")]
    DelegationCooldownNotElapsed,

    #[msg("Rate limit value below protocol minimum")]
    RateLimitBelowMinimum,

    #[msg("Invalid task job specification hash")]
    InvalidTaskJobSpecHash,

    #[msg("Invalid task job specification URI")]
    InvalidTaskJobSpecUri,

    #[msg("Task job specification account does not belong to this task")]
    TaskJobSpecTaskMismatch,

    #[msg("Protocol is paused by multisig launch controls")]
    ProtocolPaused,

    #[msg("Task type is disabled by multisig launch controls")]
    TaskTypeDisabled,

    #[msg("Task moderation is not configured or enabled")]
    TaskModerationRequired,

    #[msg("Invalid task moderation authority")]
    InvalidTaskModerationAuthority,

    #[msg("Only the configured moderation authority can record moderation decisions")]
    UnauthorizedTaskModerator,

    #[msg("Invalid task moderation status")]
    InvalidTaskModerationStatus,

    #[msg("Invalid task moderation risk score")]
    InvalidTaskModerationRiskScore,

    #[msg("Task moderation account does not belong to this task")]
    TaskModerationTaskMismatch,

    #[msg("Task moderation account does not match this job specification hash")]
    TaskModerationHashMismatch,

    #[msg("Task moderation decision is expired")]
    TaskModerationExpired,

    #[msg("Task moderation decision does not allow publishing this job specification")]
    TaskModerationRejected,

    #[msg("Task claim requires a moderated job specification pointer")]
    TaskJobSpecRequired,

    // Service listing errors (embeddable marketplace — Batch 1)
    #[msg("Service listing ID cannot be all zeros")]
    ListingInvalidId,

    #[msg("Service listing name cannot be all zeros")]
    ListingInvalidName,

    #[msg("Service listing spec hash/URI is invalid")]
    ListingInvalidSpec,

    #[msg("Service listing price is below the minimum")]
    ListingPriceTooLow,

    #[msg("Service listing must declare at least one required capability")]
    ListingCapabilitiesRequired,

    #[msg("Operator fee exceeds the maximum allowed")]
    ListingOperatorFeeTooHigh,

    #[msg("A non-zero operator fee requires an operator payee")]
    ListingOperatorRequired,

    #[msg("Service listing is not active")]
    ListingNotActive,

    #[msg("Service listing is retired and cannot be modified")]
    ListingRetired,

    #[msg("Service listing version does not match the expected version")]
    ListingVersionMismatch,

    #[msg("Service listing price does not match the expected price")]
    ListingPriceMismatch,

    #[msg("Service listing has reached its maximum concurrent open hires")]
    ListingCapacityReached,

    #[msg("Invalid service listing state transition")]
    ListingInvalidStateTransition,

    #[msg("Task can only be closed once it is in a terminal state with no active workers")]
    TaskNotClosable,

    #[msg("Worker reward would fall below the protocol-mandated floor")]
    WorkerRewardBelowFloor,

    #[msg("Supplied hire record does not match this task")]
    InvalidHireRecord,

    #[msg("Operator payee account is required for this hire's operator fee")]
    MissingOperatorAccount,

    #[msg("Operator payee account does not match the hire record operator")]
    InvalidOperatorAccount,

    #[msg("A hired task cannot be reconfigured for manual validation; it settles on the hire completion path")]
    HiredTaskValidationUnsupported,

    // === Batch 2 ===
    #[msg("Operator payee cannot be the task creator (operator self-deal)")]
    OperatorIsCreator,

    #[msg("Task account is not a migratable size (expected the pre-Batch-2 layout)")]
    TaskNotMigratable,

    #[msg("Task account discriminator does not match the Task type")]
    TaskDiscriminatorMismatch,

    // === Batch 3: bonds, revisions, reject-frozen ===
    #[msg("Completion bond does not belong to this task")]
    BondTaskMismatch,
    #[msg("Completion bond party does not match the expected wallet")]
    BondPartyMismatch,
    #[msg("Completion bond has the wrong role for this disposition")]
    BondRoleMismatch,
    #[msg("A completion bond has already been posted for this party and task")]
    BondAlreadyPosted,
    #[msg("A required completion bond account was not provided")]
    MissingCompletionBondAccount,
    #[msg("Completion bonds are single-worker (Exclusive) only in v1")]
    BondUnsupportedTaskType,
    #[msg("Maximum revision rounds exceeded; escalate to reject")]
    MaxRevisionRoundsExceeded,
    #[msg("Task is not in the RejectFrozen state")]
    TaskNotRejectFrozen,
    #[msg("RejectFrozen review timeout has not elapsed")]
    RejectFrozenTimeoutNotElapsed,
    #[msg("Caller is not authorized to make this review decision")]
    UnauthorizedReviewDecision,
    #[msg("A frozen (rejected) task cannot be disputed")]
    TaskFrozenCannotDispute,
    #[msg("RejectFrozen review is single-worker (Exclusive) only")]
    RejectFrozenSingleWorkerOnly,

    // === Batch 4 (P6.1): rate_hire ===
    #[msg("Rating score must be in the range 1..=5")]
    InvalidRatingScore,
    #[msg("Only a completed hired task can be rated")]
    TaskNotCompletedForRating,
    #[msg("Only the buyer (task creator) may rate this hire")]
    RatingNotBuyer,
    #[msg("Review URI exceeds the maximum allowed length")]
    ReviewUriTooLong,

    // === Batch 4 (P6.8): moderation attestor registry ===
    #[msg("Invalid moderation attestor: pubkey must be non-zero")]
    InvalidModerationAttestor,
    #[msg("Signer is neither the moderation authority nor a registered attestor")]
    UnauthorizedModerationAttestor,
    #[msg("Supplied moderation attestor entry does not match the signing moderator")]
    ModerationAttestorMismatch,

    // === Batch 4 (P6.4): accountable dispute rulings ===
    #[msg("Dispute ruling rationale URI exceeds the maximum allowed length")]
    RationaleUriTooLong,

    // === Batch 4 (P6.5): surface-versioning migration ===
    #[msg("ProtocolConfig account is not a migratable size (expected the pre-P6.5 layout)")]
    ConfigNotMigratable,

    #[msg("Account is not the canonical PDA for this instruction")]
    InvalidPda,

    #[msg("Surface revision value is not a recognized surface")]
    InvalidSurfaceRevision,

    // === Batch 4 (P6.2): demand-side referral leg ===
    #[msg("Referrer fee in basis points exceeds the maximum allowed")]
    ReferrerFeeTooHigh,
    #[msg("Combined protocol + operator + referrer fees leave the worker below the floor")]
    CombinedFeeAboveCap,
    #[msg("Referrer payee account is missing for a task that carries a referrer fee")]
    MissingReferrerAccount,
    #[msg("Referrer payee account does not match the snapshotted referrer")]
    InvalidReferrerAccount,
    #[msg("Referrer must not be the task creator (no self-deal)")]
    ReferrerIsCreator,

    // === P7.3: agent domain verification ===
    #[msg("Verified domain is empty, too long, or not a valid DNS name")]
    InvalidVerifiedDomain,
    #[msg("Unknown agent-verification method (expected TxtRecord or WellKnown)")]
    InvalidAgentVerificationMethod,

    // === Pre-mainnet audit fixes (appended; appending preserves all earlier
    //     Anchor error discriminants — never reorder/delete existing variants) ===
    #[msg("Reputation stake must be fully withdrawn before the agent can be deregistered")]
    ReputationStakeNotWithdrawn,
    #[msg("Provider agent must be Active for this listing operation")]
    ProviderAgentNotActive,
    #[msg("Task has a live completion bond; reclaim it before closing the task")]
    TaskHasLiveCompletionBond,

    // === P1.2: hardened open roster (appended — never reorder/delete) ===
    #[msg("Attestor PDA is missing the registration bond after deposit")]
    AttestorBondMissing,
    #[msg("Attestor exit has not been requested (exit_at is zero)")]
    AttestorExitNotRequested,
    #[msg("Attestor exit already requested; the exit clock cannot be reset")]
    AttestorExitAlreadyRequested,
    #[msg("Attestor exit cooldown has not elapsed")]
    AttestorExitCooldownActive,
    #[msg("Attestor is in its exit window and can no longer moderate or unlock gates")]
    AttestorExiting,
    #[msg("Only the wallet that created a roster entry may revoke it")]
    UnauthorizedAttestorRevocation,
    #[msg("Only a self-registered (bonded) attestor may exit; deputized entries are removed via revoke")]
    AttestorNotSelfRegistered,
    #[msg("Content hash is blocked by the multisig takedown floor")]
    ContentBlocked,
    #[msg("Moderation block account is not the canonical PDA for this content hash")]
    InvalidModerationBlockAccount,
    #[msg("Block rationale hash and URI are required (non-zero, non-empty, bounded)")]
    InvalidModerationRationale,
    #[msg("Trust list hash and URI are required (non-zero, non-empty, bounded)")]
    InvalidTrustList,
    #[msg("Moderation record account is not the canonical PDA, not program-owned, or not a moderation record")]
    InvalidModerationRecord,

    // === Batch 2 (appended — never reorder/delete): P5.2 store identity,
    //     P1.3 moderation liveness ===
    #[msg("Store handle must be 3-20 chars of lowercase [a-z0-9-], starting alphanumeric, zero-padded")]
    InvalidStoreHandle,
    #[msg("Store metadata URI exceeds the maximum length")]
    InvalidStoreMetadataUri,
    #[msg("Store domain is not a valid DNS name")]
    InvalidStoreDomain,
    #[msg("Store operator fee requires a non-default operator payee (and vice versa)")]
    InvalidStoreOperatorTerms,
    #[msg("Store PDA is missing the registration bond after deposit")]
    StoreBondMissing,
    #[msg("Only the moderation config authority or the moderation authority may heartbeat")]
    UnauthorizedModerationHeartbeat,
    #[msg("Moderation liveness window is outside the allowed [1 day, 400 day] range")]
    InvalidModerationLivenessWindow,
    #[msg("Store manifest hash and URI must be pinned together (both set or both empty)")]
    InvalidStoreManifest,

    // === Batch 3 WS-CONTEST (appended — never reorder/delete): contest tasks +
    //     submission-rent return (docs/design/batch-3-contest-tasks.md) ===
    #[msg("Contest (schema-1 Competitive) tasks must use SOL rewards")]
    ContestSolRewardOnly,
    #[msg("Selection window has closed; the contest settles via distribute_ghost_share")]
    ContestSelectionWindowElapsed,
    #[msg("Reject every other live submission before accepting a contest winner")]
    ContestAcceptRequiresSoleLiveSubmission,
    #[msg("Auto-accept is disabled for contest tasks; accept before ghost_at or crank distribute_ghost_share after")]
    ContestAutoAcceptDisabled,
    #[msg("Ghost-split is not open yet; the creator's selection window is still active")]
    ContestGhostWindowNotReached,
    #[msg("distribute_ghost_share requires a schema-1 Competitive task pending validation")]
    ContestGhostShareUnavailable,
    #[msg("Contest tasks cannot be cancelled while live submissions exist")]
    ContestHasLiveSubmissions,
    #[msg("Dispute/freeze/revision flows are disabled for contest tasks")]
    ContestFlowUnsupported,
    #[msg("Straggler submission rent requires its worker agent + worker authority accounts (never paid to the creator)")]
    SubmissionRentAccountsRequired,
    #[msg("Contest no-show forfeit requires the protocol treasury account")]
    ContestForfeitTreasuryRequired,
    #[msg("reclaim_terminal_claim requires a terminal (Completed/Cancelled) task")]
    ClaimReclaimRequiresTerminalTask,
    #[msg("reclaim_terminal_claim requires a canonical empty, Rejected, or terminal Collaborative Submitted record")]
    ClaimReclaimRequiresNoSubmission,

    // === Batch 4 GOODS (appended — never reorder/delete): the rivalrous goods
    //     market (docs/design/batch-4-goods.md) ===
    #[msg("Goods market requires surface revision 4 to be stamped (update_launch_controls)")]
    GoodsSurfaceNotEnabled,
    #[msg("Good id must be non-zero")]
    GoodsInvalidId,
    #[msg("Good name must be non-zero")]
    GoodsInvalidName,
    #[msg("Good metadata hash and URI must both be set (hash non-zero, URI non-empty, URI <= 256 bytes)")]
    GoodsInvalidMetadata,
    #[msg("Good price is below the minimum")]
    GoodsPriceBelowMinimum,
    #[msg(
        "Good supply must be positive (create: total_supply > 0; restock: additional_supply > 0)"
    )]
    GoodsInvalidSupply,
    #[msg("Good is sold out")]
    GoodsSoldOut,
    #[msg("Goods listing is not active")]
    GoodsNotActive,
    #[msg("Good price changed since preview; re-read the listing and retry")]
    GoodsPriceChanged,
    #[msg("Stale sale serial: another purchase landed first; re-read sold_count and retry")]
    GoodsSerialStale,
    #[msg("A seller cannot purchase their own good")]
    GoodsSelfPurchase,
    #[msg("Only the seller can update a goods listing")]
    GoodsUnauthorizedUpdate,
    #[msg("Operator and operator_fee_bps must be set together, and the operator may not be the seller")]
    GoodsInvalidOperatorTerms,
    // NOTE: goods purchase reuses the existing `MissingOperatorAccount` variant
    // (defined in the batch-2 hire path) for a missing/mismatched operator payee.
    // Appended (audit H-2): keep this LAST so existing Anchor error codes never shift.
    #[msg("A dispute party or snapshotted settlement beneficiary cannot resolve the dispute")]
    ResolverConflictOfInterest,
    // Appended (audit M-2): keep new variants LAST so existing Anchor error codes never shift.
    #[msg("An accept that completes the task requires it to be the sole live submission (peer submissions would otherwise be orphaned)")]
    CompletingAcceptRequiresSoleLiveSubmission,
    // Appended (audit F-1): keep new variants LAST so existing Anchor error codes never shift.
    #[msg(
        "A forfeited worker completion bond must belong to a live no-show claimant of this task"
    )]
    BondNotTiedToNoShowWorker,
    // Appended (audit F-2): keep new variants LAST so existing Anchor error codes never shift.
    #[msg("This claim's dispute was resolved but its slash has not been applied yet")]
    ClaimSlashPending,
    // Appended (audit F-7): keep new variants LAST so existing Anchor error codes never shift.
    #[msg("Reject-and-freeze is SOL-only in v1 (the frozen exits cannot settle a token escrow)")]
    RejectFrozenSolOnly,
    // Appended (2026-07 swarm): keep new variants LAST so existing Anchor error codes never shift.
    #[msg("An agent with active disputes as defendant cannot delegate reputation")]
    ReputationDelegationWhileDefendant,
    // Appended (2026-07 swarm): keep new variants LAST so existing Anchor error codes never shift.
    #[msg("The delegator agent is not the same registration that created this delegation")]
    ReputationDelegationIdentityMismatch,
    // Appended (2026-07 swarm): keep new variants LAST so existing Anchor error codes never shift.
    #[msg(
        "An agent with live bids cannot deregister (their withdrawal paths load this registration)"
    )]
    AgentHasActiveBids,
    // Appended (2026-07 swarm): keep new variants LAST so existing Anchor error codes never shift.
    #[msg("A freshly registered agent must wait at least one slot before delegating reputation")]
    ReputationDelegationTooSoon,
    // Appended (audit hardening): keep new variants LAST so existing Anchor error codes never shift.
    #[msg("The dispute resolution window has expired; use expire_dispute")]
    DisputeResolutionWindowExpired,
    #[msg("New reputation delegations are disabled; existing delegations may still be revoked")]
    ReputationDelegationDisabled,
    #[msg("Task child has live submission state and requires its dedicated cleanup path")]
    TaskChildRequiresDedicatedCleanup,
    #[msg("The stored task-child rent recipient must be supplied as a writable account")]
    TaskChildRentRecipientRequired,
    #[msg("Slash percentage must be between 0 and 100")]
    InvalidSlashPercentage,
    #[msg("Task must be rent exempt before terminal cleanup can preserve it")]
    TaskNotRentExempt,
    #[msg("Dispute resolution requires a non-zero rationale content hash")]
    InvalidRationaleHash,
    #[msg("Token reward mints must have no freeze authority")]
    TokenMintFreezeAuthorityEnabled,
    #[msg("SPL token account must be initialized and not frozen")]
    TokenEscrowFrozen,
    #[msg("The referenced parent Task still exists; use its normal cleanup path")]
    OrphanTaskParentStillLive,
    #[msg(
        "This account type may carry principal or live state and cannot use orphan rent recovery"
    )]
    OrphanTaskChildUnsupported,
    // Appended (bid-contract audit hardening): keep new variants LAST so existing
    // Anchor error discriminants never shift.
    #[msg("Bid job-spec commitment does not match the current task job specification")]
    BidJobSpecMismatch,
    #[msg("Task job specification is permanently locked because its creator opened bidding")]
    TaskJobSpecBidLocked,
    #[msg("Legacy unbound bid must be refreshed against the locked job specification before acceptance")]
    BidJobSpecBindingRequired,
    #[msg("Selected bid terms changed since the creator signed acceptance")]
    StaleBidAcceptance,
    #[msg("Good metadata changed since preview; re-read the listing and retry")]
    GoodsMetadataChanged,
    #[msg("Skill content version changed since preview; re-read the skill and retry")]
    SkillVersionChanged,
    #[msg("Skill content hash changed since preview; re-read the skill and retry")]
    SkillContentChanged,
    // Appended (private-settlement release gate): keep new variants below this
    // point append-only so every existing Anchor error discriminant remains stable.
    #[msg(
        "Private task creation is disabled until an audited ZK guest and mainnet verifier are activated"
    )]
    PrivateTaskCreationDisabled,
    // Appended (deterministic bid matching): keep these LAST so every existing
    // Anchor error discriminant remains stable.
    #[msg("Bid marketplace configuration exceeds protocol safety limits")]
    InvalidBidMarketplaceConfig,
    #[msg(
        "accept_bid must enumerate every other canonical open bid and matching bidder exactly once"
    )]
    BidBookEnumerationMismatch,
    #[msg("The selected bid does not win the bid book's declared matching policy")]
    BidDoesNotSatisfyMatchingPolicy,
    // Appended (settlement alias hardening): keep these LAST so every existing
    // Anchor error discriminant remains stable.
    #[msg("A marketplace fee payee cannot alias the task or its escrow account")]
    MarketplacePayeeAccountAlias,
    #[msg("A positive lamport transfer requires distinct source and destination accounts")]
    LamportTransferAccountAlias,
    // Appended (revision-5 delegation cutover): keep this LAST so every existing
    // Anchor error discriminant remains stable.
    #[msg(
        "Orphan delegation recovery requires the canonical protocol config and writable treasury"
    )]
    ReputationDelegationRecoveryAccountsRequired,
    // Appended (atomic release stamp): keep these LAST so every existing Anchor
    // error discriminant remains stable.
    #[msg("The reviewed release surface can only be stamped while the protocol is paused")]
    ReleaseStampRequiresPaused,
    #[msg("A release-boundary account does not match its reviewed identity or loader state")]
    ReleaseBoundaryAccountMismatch,
    #[msg("A release-boundary account data digest changed before the atomic stamp")]
    ReleaseBoundaryDigestMismatch,
    #[msg("The reviewed ProgramData upgrade slot has not settled before the release stamp")]
    ReleaseProgramDataNotSettled,
    #[msg("The full production protocol can only be unpaused after the current release surface is atomically stamped")]
    ReleaseUnpauseRequiresCurrentSurface,
    // Appended (hired-spec commitment hardening): keep this LAST so every
    // existing Anchor error discriminant remains stable.
    #[msg("The job specification does not match the commitment selected at hire time")]
    HiredTaskJobSpecMismatch,
    // Appended (O(1) bid acceptance redesign): keep these LAST so every
    // existing Anchor error discriminant remains stable.
    #[msg("Acceptance requires the bid book's tracked best bid")]
    BidNotBookBest,
    #[msg("The bid book's re-promotion grace window has not elapsed")]
    BidRepromotionGraceActive,
    #[msg("The tracked best bid can only update to equal-or-better terms")]
    BidLeaderRetreat,
    #[msg("The tracked best bid is still valid and eligible")]
    BidWinnerStillEligible,
    #[msg("The bid book's cached winner terms do not match the bid account")]
    BidBookCacheMismatch,
    #[msg("The presented bid does not beat the bid book's tracked best")]
    BidNotBetterThanTrackedBest,
    #[msg("The bid book requires a positive frozen scoring window")]
    BidBookScoreWindowInvalid,
    // Appended (chunked dispute settlement): keep these LAST so every existing
    // Anchor error discriminant remains stable.
    #[msg("Dispute rulings no longer accept peer worker bundles; use settle_dispute_claim")]
    DisputePeerBundlesRetired,
    #[msg("The dispute has no deferred worker settlement pending")]
    DisputeSettlementNotPending,
    #[msg("The defendant claim settles through the ruling, not peer settlement")]
    DisputeDefendantNotPeer,
    #[msg("The dispute's recorded terminal status is invalid")]
    DisputeTerminalStatusCorrupt,
    // Append-only: preserve every existing Anchor error discriminant.
    #[msg("Claim is reserved for pending dispute peer settlement; use settle_dispute_claim")]
    ClaimSettlementPending,
    #[msg("Moderation configuration contains unsupported reserved flags")]
    InvalidModerationConfig,
    #[msg("Finite listing capacity cannot be lower than its outstanding jobs")]
    ListingCapacityBelowOpenJobs,
    #[msg("Per-agent feed votes are retired; use wallet-authority voting on revision 6")]
    FeedAgentVotingRetired,
    #[msg("This wallet authority has already voted on this post")]
    FeedAuthorityAlreadyVoted,
    #[msg("Wallet-authority feed voting requires the revision-6 surface")]
    FeedAuthorityVotingUnavailable,
    #[msg("Extended task quotas require the revision-7 surface")]
    TaskQuotaUnavailable,
    #[msg("An extended task quota must be finite and between 256 and 1000")]
    InvalidTaskQuota,
    #[msg("Task quota account is not the canonical writable wallet quota")]
    InvalidTaskQuotaAccount,
    #[msg("Rating requires a recorded SOL protocol fee of at least 100000 lamports")]
    RatingFeeNotQualified,
    // Append-only: preserve every existing Anchor error discriminant.
    #[msg("Marketplace payee cannot receive a fee: program id or reserved account key")]
    MarketplacePayeeUnpayable,
    #[msg("Dispute counter repair does not apply to these disputes")]
    DisputeCounterRepairNotApplicable,
    #[msg("Initiator counter still holds a unit; finalize the outcomes that own one first")]
    DisputeCounterNotDeficient,
    // Appended (revision 9, accountable review): codes 6418 to 6434 in this
    // exact order (6434 from design open question 13). Append-only: preserve
    // every existing Anchor error code.
    #[msg("A single-worker review task must be refused with reject_and_freeze")]
    SingleWorkerRejectMustFreeze,
    #[msg("The window to dispute this rejection has closed")]
    RejectionDisputeWindowClosed,
    #[msg("Only a revision 9 freeze can be disputed")]
    RejectionNotDisputable,
    #[msg("Ruling on this freeze needs a filed dispute")]
    RejectionDisputeRequired,
    #[msg("The dispute or ruling window is still open")]
    RejectionWindowStillOpen,
    #[msg("The ruling window has closed")]
    RulingWindowClosed,
    #[msg("Dispute bond account is missing or does not match")]
    InvalidDisputeBond,
    #[msg("Disputes are refused on single-worker review tasks")]
    DisputeRefusedOnReviewTask,
    #[msg("The task creator account must receive the claim deposit")]
    ClaimDepositRecipientRequired,
    #[msg("This claim cannot be released")]
    ClaimNotReleasable,
    #[msg("This validation mode is closed for new tasks")]
    ValidationModeClosed,
    #[msg("Creator review needs a SOL reward and a non-bid task")]
    CreatorReviewUnsupportedForTask,
    #[msg("Task cannot be compacted yet")]
    TaskNotCompactable,
    #[msg("Account is neither a Task nor a TaskMarker")]
    InvalidTaskMarker,
    #[msg("A task creator cannot moderate its own task")]
    ModeratorIsTaskCreator,
    #[msg("Moderation rent payer must be the task creator or the moderator")]
    InvalidModerationRentPayer,
    #[msg("A listing provider cannot moderate its own listing")]
    ModeratorIsListingProvider,
    #[msg("This delivery needs verification of its required files")]
    RequiredFilesVerificationMissing,
    #[msg("The required-file verifier is unauthorized")]
    InvalidRequiredFilesVerifier,
    #[msg("Required-file protection can only be enabled before the first claim on a supported review task")]
    RequiredFilesPolicyUnavailable,
    #[msg("A task's verified-file terms are immutable")]
    RequiredFilesTermsLocked,
}
