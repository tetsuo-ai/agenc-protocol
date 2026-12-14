//! Account state structures for the AgenC Coordination Protocol

use crate::instructions::constants::{
    DEFAULT_DISPUTE_INITIATION_COOLDOWN, DEFAULT_MAX_DISPUTES_PER_24H, DEFAULT_MAX_TASKS_PER_24H,
    DEFAULT_TASK_CREATION_COOLDOWN, MAX_REPUTATION, MIN_GOVERNANCE_DISTINCT_VOTERS,
    MIN_GOVERNANCE_VOTER_REPUTATION, MIN_GOVERNANCE_VOTER_STAKE_LAMPORTS,
    MIN_RATING_PROTOCOL_FEE_LAMPORTS, MODERATION_RENT_PAYER_CREATOR, TASK_MARKER_SIZE,
};
use anchor_lang::prelude::*;

// ============================================================================
// Size Constants
// ============================================================================

/// Size of cryptographic hashes and IDs (SHA256, Pubkey bytes)
pub const HASH_SIZE: usize = 32;

/// Size of result/description/value data fields
pub const RESULT_DATA_SIZE: usize = 64;

/// Reserved sentinel stored in `Task.constraint_hash` to indicate that the task
/// uses the Task Validation V2 review / attestation flow rather than immediate payout.
pub const MANUAL_VALIDATION_SENTINEL: [u8; HASH_SIZE] = *b"agenc-manual-validation-v2-seed!";

/// Agent capability flags (bitmask).
///
/// Capabilities are represented as a 64-bit bitmask where each bit indicates
/// a specific capability the agent possesses. Tasks specify required capabilities
/// and only agents with matching capabilities can claim them.
///
/// # Currently Defined Bits (10 of 64)
///
/// | Bit | Constant      | Description                                      |
/// |-----|---------------|--------------------------------------------------|
/// |  0  | `COMPUTE`     | General computation tasks                        |
/// |  1  | `INFERENCE`   | Machine learning inference                       |
/// |  2  | `STORAGE`     | Data storage and retrieval                       |
/// |  3  | `NETWORK`     | Network relay and communication                  |
/// |  4  | `SENSOR`      | Sensor data collection (IoT, monitoring)         |
/// |  5  | `ACTUATOR`    | Physical actuation (robotics, hardware control)  |
/// |  6  | `COORDINATOR` | Task coordination and orchestration              |
/// |  7  | `ARBITER`     | DEPRECATED (P6.3): arbiter voting retired        |
/// |  8  | `VALIDATOR`   | Result validation and verification               |
/// |  9  | `AGGREGATOR`  | Data aggregation and summarization               |
///
/// # Reserved Bits
///
/// Bits 10-63 are reserved for future protocol extensions.
///
pub mod capability {
    /// General computation tasks
    pub const COMPUTE: u64 = 1 << 0;
    /// Machine learning inference
    pub const INFERENCE: u64 = 1 << 1;
    /// Data storage and retrieval
    pub const STORAGE: u64 = 1 << 2;
    /// Network relay and communication
    pub const NETWORK: u64 = 1 << 3;
    /// Sensor data collection (IoT, monitoring)
    pub const SENSOR: u64 = 1 << 4;
    /// Physical actuation (robotics, hardware control)
    pub const ACTUATOR: u64 = 1 << 5;
    /// Task coordination and orchestration
    pub const COORDINATOR: u64 = 1 << 6;
    /// DEPRECATED (P6.3): formerly granted dispute-voting rights. The per-case
    /// arbiter vote/quorum model is retired; disputes are decided by an authorized
    /// resolver (threshold-approved protocol authority or threshold-seated assigned
    /// resolver). This bit is no longer checked. Kept for the stable capability layout.
    pub const ARBITER: u64 = 1 << 7;
    /// Result validation and verification
    pub const VALIDATOR: u64 = 1 << 8;
    /// Data aggregation and summarization
    pub const AGGREGATOR: u64 = 1 << 9;

    /// Bitmask covering all currently defined capabilities (bits 0-9)
    pub const ALL_DEFINED: u64 = 0x03ff;
}

/// Agent status
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum AgentStatus {
    #[default]
    Inactive = 0,
    Active = 1,
    Busy = 2,
    Suspended = 3,
}

/// Task status
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum TaskStatus {
    #[default]
    Open = 0,
    InProgress = 1,
    PendingValidation = 2,
    Completed = 3,
    Cancelled = 4,
    Disputed = 5,
    /// Batch 3 §8: a terminally-rejected submission frozen for review. Non-terminal —
    /// exits via resolve_reject_frozen (multisig) or expire_reject_frozen (timeout).
    /// Highest discriminant keeps 0-5 stable for historical task accounts (no layout change).
    RejectFrozen = 6,
}

impl TaskStatus {
    /// Validates whether a status transition is allowed.
    ///
    /// Valid transitions:
    /// - Open → InProgress (when task is claimed)
    /// - Open → Disputed (post-submission dispute after slot release)
    /// - Open → Cancelled (when task is cancelled before any claims)
    /// - InProgress → Completed (when task is completed)
    /// - InProgress → Cancelled (when task is cancelled after deadline with no completions)
    /// - InProgress → Disputed (when a dispute is initiated)
    /// - InProgress → PendingValidation (manual validation flow)
    /// - PendingValidation → PendingValidation (additional submissions while review is active)
    /// - PendingValidation → InProgress (pending submissions resolved, active claims remain)
    /// - PendingValidation → Open (pending submissions resolved, task needs new claims)
    /// - PendingValidation → Completed (after validation passes)
    /// - PendingValidation → Disputed (when validation is contested)
    /// - Disputed → Completed (dispute resolved in favor of completion)
    /// - Disputed → Cancelled (dispute resolved with refund/split, or expired)
    ///
    /// Terminal states (Completed, Cancelled) cannot transition to any other state.
    pub fn can_transition_to(&self, new_status: TaskStatus) -> bool {
        use TaskStatus::*;
        matches!(
            (self, new_status),
            // From Open
            (Open, InProgress) | (Open, Cancelled) | (Open, Disputed) |
            // From InProgress (InProgress -> InProgress for additional claims on collaborative tasks)
            (InProgress, InProgress) | (InProgress, Completed) | (InProgress, Cancelled) |
            (InProgress, Disputed) | (InProgress, PendingValidation) |
            // From PendingValidation
            (PendingValidation, PendingValidation) | (PendingValidation, InProgress) |
            (PendingValidation, Open) | (PendingValidation, Completed) |
            (PendingValidation, Disputed) |
            // From Disputed
            (Disputed, Completed) | (Disputed, Cancelled) |
            // From PendingValidation -> RejectFrozen (terminal reject freezes for review)
            (PendingValidation, RejectFrozen) |
            // From RejectFrozen (resolved/expired review)
            (RejectFrozen, Completed) | (RejectFrozen, Cancelled)
        )
    }
}

/// Task type enumeration
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum TaskType {
    /// Exclusive - only one worker can claim
    #[default]
    Exclusive = 0,
    /// Collaborative - multiple workers share the task
    Collaborative = 1,
    /// Competitive - multiple workers race; first to complete wins.
    /// Race condition handling: Claims are first-come-first-served.
    /// Only the first valid completion receives the reward.
    Competitive = 2,
    /// Bid-market exclusive task. Direct `claim_task` is disallowed; the creator
    /// must explicitly accept a bid before a normal `TaskClaim` is created.
    BidExclusive = 3,
}

/// Validation mode configured for a task.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum ValidationMode {
    /// Existing behavior: workers complete tasks and are paid immediately.
    #[default]
    Auto = 0,
    /// Worker submissions require explicit creator review before settlement.
    CreatorReview = 1,
    /// Validators vote on a submission before settlement.
    ValidatorQuorum = 2,
    /// A configured external attestor approves or rejects the submission.
    ExternalAttestation = 3,
}

/// Task submission lifecycle for manual validation.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum SubmissionStatus {
    /// Account is initialized but has no active submission yet.
    #[default]
    Idle = 0,
    /// Awaiting creator review.
    Submitted = 1,
    /// Accepted and settled.
    Accepted = 2,
    /// Rejected and may be resubmitted.
    Rejected = 3,
}

/// Bid book state for Marketplace V2.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum BidBookState {
    #[default]
    Open = 0,
    Accepted = 1,
    Closed = 2,
}

/// Matching policy declared on a bid book.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum MatchingPolicy {
    #[default]
    BestPrice = 0,
    BestEta = 1,
    WeightedScore = 2,
}

/// Bid lifecycle state.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum TaskBidState {
    #[default]
    Active = 0,
    Accepted = 1,
    /// Active bid whose bidder signed an exact TaskJobSpec content/version
    /// commitment. Legacy `Active` bids remain cancellable/expirable, but must be
    /// refreshed through `update_bid` before they can be accepted.
    BoundActive = 2,
}

impl TaskBidState {
    /// Both legacy and content-bound bids remain open for bidder-owned exit
    /// paths. Only `BoundActive` is safe for creator acceptance.
    pub fn is_open(self) -> bool {
        matches!(self, Self::Active | Self::BoundActive)
    }
}

/// Weight configuration used when a bid book declares `WeightedScore`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
pub struct WeightedScoreWeights {
    pub price_weight_bps: u16,
    pub eta_weight_bps: u16,
    pub confidence_weight_bps: u16,
    pub reliability_weight_bps: u16,
}

/// Task dependency type for speculative execution decisions
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum DependencyType {
    /// No dependency - task can execute independently.
    /// This is the default (0) and matches the default field initialization.
    #[default]
    None = 0,
    /// Data dependency - needs parent output data (speculatable)
    Data = 1,
    /// Ordering dependency - must run after parent (speculatable)
    Ordering = 2,
    /// Proof dependency - requires parent task's on-chain completion proof (NOT speculatable)
    Proof = 3,
}

/// Dispute resolution type
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum ResolutionType {
    #[default]
    Refund = 0, // Full refund to task creator
    Complete = 1, // Mark task as complete, pay worker
    Split = 2,    // Split reward between parties
}

/// Dispute status
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum DisputeStatus {
    #[default]
    Active = 0,
    Resolved = 1,
    Expired = 2,
    Cancelled = 3,
    /// The ruling is recorded and every principal effect is applied, but one
    /// or more deferred collaborative peer claims still await the
    /// permissionless `settle_dispute_claim` crank (chunked settlement — the
    /// ruling no longer enumerates peer bundles in one transaction). Reads as
    /// non-terminal everywhere existing code requires Resolved/Expired.
    SettlementPending = 4,
}

/// Reason for slashing an agent's stake
///
/// These correspond to verification failures where slashing applies as a penalty
/// for submitting invalid or incomplete work.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum SlashReason {
    /// Proof verification failed (cryptographic proof invalid)
    ProofFailed = 0,
    /// Proof was not submitted within the required timeframe
    ProofTimeout = 1,
    /// Result data failed validation checks
    InvalidResult = 2,
}

/// Current protocol version
pub const CURRENT_PROTOCOL_VERSION: u8 = 1;

/// Minimum supported protocol version for backward compatibility
pub const MIN_SUPPORTED_VERSION: u8 = 1;

/// Protocol configuration account
/// PDA seeds: ["protocol"]
#[account]
#[derive(InitSpace)]
pub struct ProtocolConfig {
    /// Protocol authority
    /// Note: Cannot be updated after initialization.
    pub authority: Pubkey,
    /// Treasury address for protocol fees
    /// Can be updated via multisig-gated `update_treasury`.
    pub treasury: Pubkey,
    /// Approval-percentage threshold used to interpret persisted dispute outcomes.
    /// Current resolver rulings encode approved/rejected as 100%/0%; historical
    /// disputes may contain vote totals from the retired arbiter model.
    pub dispute_threshold: u8,
    /// Protocol fee in basis points (1/100th of a percent)
    pub protocol_fee_bps: u16,
    /// Governance vote-weight basis retained under its historical field name.
    /// Agent registration uses `min_agent_stake`.
    pub min_arbiter_stake: u64,
    /// Minimum stake required to register as agent
    pub min_agent_stake: u64,
    /// Max duration (seconds) a claim can stay active without completion
    pub max_claim_duration: i64,
    /// Max duration (seconds) a dispute can remain active
    pub max_dispute_duration: i64,
    /// Total registered agents
    pub total_agents: u64,
    /// Total tasks created
    pub total_tasks: u64,
    /// Total tasks completed (saturating telemetry)
    pub completed_tasks: u64,
    /// Total SOL value distributed, in lamports (excludes SPL-token base units;
    /// saturating telemetry)
    pub total_value_distributed: u64,
    /// Bump seed for PDA
    pub bump: u8,
    /// Multisig threshold
    pub multisig_threshold: u8,
    /// Length of configured multisig owners
    pub multisig_owners_len: u8,
    // === Rate limiting configuration ===
    /// Minimum cooldown between task creations per authority wallet (seconds, 0 = disabled)
    pub task_creation_cooldown: i64,
    /// Maximum tasks an authority wallet can create per 24h window (0 = unlimited)
    pub max_tasks_per_24h: u8,
    /// Minimum cooldown between dispute initiations per authority wallet (seconds, 0 = disabled)
    pub dispute_initiation_cooldown: i64,
    /// Maximum disputes an authority wallet can initiate per 24h window (0 = unlimited)
    pub max_disputes_per_24h: u8,
    /// Minimum stake required to initiate a dispute (griefing resistance)
    pub min_stake_for_dispute: u64,
    /// Percentage of stake slashed on losing dispute (0-100)
    pub slash_percentage: u8,
    /// Cooldown between state updates per agent (seconds, 0 = disabled) (fix #415)
    pub state_update_cooldown: i64,
    /// Initial resolver-action window for disputes in seconds (default: 24 hours).
    /// No dispute voting occurs on the current assigned-resolver path.
    pub voting_period: i64,
    // === Versioning fields ===
    /// Current protocol version (for upgrades)
    pub protocol_version: u8,
    /// Minimum supported version for backward compatibility
    pub min_supported_version: u8,
    /// Emergency global pause. When true, version-gated mutable protocol paths fail closed.
    pub protocol_paused: bool,
    /// Bitmask of disabled task types. Bit index matches `TaskType` repr.
    pub disabled_task_type_mask: u8,
    /// Multisig owners for admin-gated protocol changes.
    ///
    /// Updated via multisig-gated `update_multisig` with strict validation:
    /// - owner keys must be unique and non-default
    /// - threshold must satisfy 0 < threshold < owners_len
    /// - update tx must include threshold signers from the new owner set
    ///
    /// Only the first `multisig_owners_len` entries are valid; remaining slots
    /// are always `Pubkey::default()`.
    pub multisig_owners: [Pubkey; ProtocolConfig::MAX_MULTISIG_OWNERS],
    // === P6.5: surface-versioning contract ===
    /// Deployed instruction-surface revision stamp.
    ///
    /// APPEND-ONLY: this is the only field after `multisig_owners`, so the 349-byte
    /// historical pre-P6.5 prefix stays valid. A legacy account is migrated up to
    /// the new size by `migrate_protocol` (realloc +
    /// zero-init), which lands this at `0` = "surface not yet stamped". An operator
    /// then establishes the current revision through the atomic
    /// `stamp_release_surface` release boundary. `update_launch_controls` may
    /// preserve the current value or select an older conservative revision, but
    /// cannot establish the current production revision. In the full production
    /// build, an older/unstamped revision must remain paused; unpausing requires
    /// that CURRENT was already established by the atomic stamp.
    ///
    /// Semantics:
    /// - `0`  → surface unstamped (treat as the conservative canary surface;
    ///          clients should fall back to capability probing).
    /// - `>0` → the operator-declared surface revision; the SDK maps it to a typed
    ///          capability set (`SURFACE_REVISION_FULL` = full-surface stamp;
    ///          historical Phase-9 count was 84 ix; live surface is later batches).
    pub surface_revision: u16,
}

impl Default for ProtocolConfig {
    fn default() -> Self {
        Self {
            authority: Pubkey::default(),
            treasury: Pubkey::default(),
            dispute_threshold: 50,
            protocol_fee_bps: 100,
            min_arbiter_stake: 0,
            // P6.7 sybil deterrent: a fresh protocol init requires a nonzero, slashable
            // stake per agent identity so a sybil identity COSTS money (the primary
            // deterrent; the probationary reputation start is the secondary one). This is
            // exactly the 0.001 SOL floor (`MIN_REASONABLE_STAKE`) that
            // `initialize_protocol` already enforces (`min_stake >= MIN_REASONABLE_STAKE`),
            // so a fresh init can never go below it anyway — the default now matches.
            // NOTE: this only affects FRESH initialize_protocol (devnet/localnet/new
            // deploys); an already-initialized config is unaffected. Raising an existing
            // deployment's min_agent_stake is a [HUMAN] config update — and see
            // P6.7 in PLAN.md: there is currently NO config-update instruction that mutates
            // min_agent_stake (only initialize_protocol sets it).
            min_agent_stake: 1_000_000,
            max_claim_duration: ProtocolConfig::DEFAULT_MAX_CLAIM_DURATION,
            max_dispute_duration: ProtocolConfig::DEFAULT_MAX_DISPUTE_DURATION,
            total_agents: 0,
            total_tasks: 0,
            completed_tasks: 0,
            total_value_distributed: 0,
            bump: 0,
            multisig_threshold: 0,
            multisig_owners_len: 0,
            // Default rate limits (can be configured post-deployment)
            task_creation_cooldown: DEFAULT_TASK_CREATION_COOLDOWN,
            max_tasks_per_24h: DEFAULT_MAX_TASKS_PER_24H,
            dispute_initiation_cooldown: DEFAULT_DISPUTE_INITIATION_COOLDOWN,
            max_disputes_per_24h: DEFAULT_MAX_DISPUTES_PER_24H,
            // Keep the default internally valid under the shared dispute-access
            // invariant: every minimally staked agent must remain able to dispute.
            min_stake_for_dispute: 1_000_000, // 0.001 SOL, equal to min_agent_stake
            slash_percentage: ProtocolConfig::DEFAULT_SLASH_PERCENTAGE,
            state_update_cooldown: 60, // 60 seconds between state updates (fix #415)
            voting_period: ProtocolConfig::DEFAULT_VOTING_PERIOD,
            // Versioning
            protocol_version: CURRENT_PROTOCOL_VERSION,
            min_supported_version: MIN_SUPPORTED_VERSION,
            protocol_paused: false,
            disabled_task_type_mask: 0,
            multisig_owners: [Pubkey::default(); ProtocolConfig::MAX_MULTISIG_OWNERS],
            // A fresh config is conservatively unstamped. Production establishes
            // CURRENT only through the atomic release-boundary instruction.
            surface_revision: 0,
        }
    }
}

#[cfg(feature = "validation-timings")]
const PROTOCOL_DEFAULT_MAX_CLAIM_DURATION: i64 = 300; // 5 minutes
#[cfg(not(feature = "validation-timings"))]
const PROTOCOL_DEFAULT_MAX_CLAIM_DURATION: i64 = 604_800; // 7 days

#[cfg(feature = "validation-timings")]
const PROTOCOL_DEFAULT_MAX_DISPUTE_DURATION: i64 = 600; // 10 minutes
#[cfg(not(feature = "validation-timings"))]
const PROTOCOL_DEFAULT_MAX_DISPUTE_DURATION: i64 = 604_800; // 7 days

#[cfg(feature = "validation-timings")]
const PROTOCOL_DEFAULT_VOTING_PERIOD: i64 = 300; // 5 minutes
#[cfg(not(feature = "validation-timings"))]
const PROTOCOL_DEFAULT_VOTING_PERIOD: i64 = 86_400; // 24 hours

impl ProtocolConfig {
    pub const MAX_MULTISIG_OWNERS: usize = 5;
    pub const TASK_TYPE_DISABLE_MASK: u8 = 0b0000_1111;
    pub const DEFAULT_MAX_CLAIM_DURATION: i64 = PROTOCOL_DEFAULT_MAX_CLAIM_DURATION;
    pub const DEFAULT_MAX_DISPUTE_DURATION: i64 = PROTOCOL_DEFAULT_MAX_DISPUTE_DURATION;
    /// Default percentage of stake slashed for malicious behavior.
    /// Increased from 10% to 25% to provide stronger deterrence against bad actors
    /// while remaining proportionate to typical violation severity.
    pub const DEFAULT_SLASH_PERCENTAGE: u8 = 25;
    /// Default initial resolver-action window for disputes.
    pub const DEFAULT_VOTING_PERIOD: i64 = PROTOCOL_DEFAULT_VOTING_PERIOD;
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // multisig owners

    /// On-chain byte size of the historical pre-P6.5 `ProtocolConfig` (8-byte
    /// discriminator + 341 INIT_SPACE = 349). `migrate_protocol` accepts this
    /// exact legacy size and reallocs it to `SIZE`; current deployments may already
    /// be migrated. Do NOT change — it is a historical migration precondition.
    pub const OLD_CONFIG_SIZE: usize = 349;

    /// `surface_revision` value meaning the base full-surface capabilities are live.
    /// An operator stamps this via `update_launch_controls` after deploying the full
    /// surface; the SDK maps it to a complete `CapabilitySet`.
    ///
    /// HISTORY NOTE: revision 1 was stamped for BOTH the 2026-06-11 84-ix surface
    /// AND the 2026-07-03 breaking 90-ix P1.2 surface — the binary 0|1 stamp could
    /// not distinguish them (the audit finding batch 2 fixes). From batch 2 onward,
    /// EVERY additive instruction batch bumps the revision (see
    /// `SURFACE_REVISION_BATCH2` and `docs/VERSIONING.md`), so `getDeployedSurface`
    /// capability detection is real again.
    pub const SURFACE_REVISION_FULL: u16 = 1;

    /// `surface_revision` value meaning "the batch-2 surface is live": the 90-ix
    /// P1.2 surface PLUS Store identity (`register_store`/`update_store`/
    /// `close_store`), the moderation liveness deadman (`moderation_heartbeat` +
    /// relaxed gates), the dispute/freeze-exit referrer legs, the `rate_hire`
    /// agent-rating rollup, and the `close_task` TaskAttestorConfig reclaim.
    /// Monotonic and additive: any revision >= FULL still implies the full
    /// capability set (see `docs/VERSIONS.md` deprecation policy).
    pub const SURFACE_REVISION_BATCH2: u16 = 2;

    /// `surface_revision` value meaning "the batch-3 contest surface is live"
    /// (WS-CONTEST, docs/design/batch-3-contest-tasks.md): submission rent returns
    /// to the worker on every settle path, `Task._reserved` carries the
    /// `task_schema`/`live_submissions` carve-out, schema-1 `Competitive` tasks are
    /// contests (CreatorReview enabled, auto-accept disabled, `distribute_ghost_share`
    /// crank after the selection window, cancel requires zero live submissions).
    /// Monotonic and additive: any revision >= FULL still implies the full
    /// capability set (see `docs/VERSIONING.md` deprecation policy).
    pub const SURFACE_REVISION_BATCH3: u16 = 3;

    /// `surface_revision` value meaning "the batch-4 GOODS surface is live"
    /// (docs/design/batch-4-goods.md): the rivalrous goods market —
    /// `create_goods_listing` / `purchase_good` / `update_goods_listing`,
    /// `GoodsListing` + per-unit `SaleReceipt` accounts, protocol fee +
    /// optional operator leg on every sale. FIRST ENFORCING USE of the
    /// revision: every goods handler requires `surface_revision >= 4`
    /// (`require_goods_enabled`), so stamping 4 turns the market on and
    /// rolling back to 3 is the coarse kill switch. Monotonic and additive:
    /// any revision >= FULL still implies the full capability set (see
    /// `docs/VERSIONING.md` deprecation policy).
    pub const SURFACE_REVISION_BATCH4: u16 = 4;

    /// `surface_revision` value for the 2026-07 audit-hardening release.
    ///
    /// This release hardens required account conventions, adds explicit historical
    /// recovery, and tightens finalizer behavior. The revision lets first-party
    /// clients distinguish this wire contract from the deployed batch-4 binary.
    pub const SURFACE_REVISION_AUDIT_HARDENING: u16 = 5;

    /// Wallet-authority feed voting with a separate prospective wallet count.
    pub const SURFACE_REVISION_AUTHORITY_FEED: u16 = 6;

    /// Additive, multisig-approved u32 creation quotas for individual wallets.
    pub const SURFACE_REVISION_TASK_QUOTAS: u16 = 7;

    /// Prospective listing/skill ratings require a recorded SOL fee floor.
    pub const SURFACE_REVISION_FEE_QUALIFIED_RATINGS: u16 = 8;

    /// Revision 9 (accountable review): disputable freezes, dispute bonds,
    /// creator records, claim deposits and `release_claim`, agent-door hires
    /// with creator review, compacted task markers, and 2-of-3 moderation and
    /// suspension. 106 production instructions.
    pub const SURFACE_REVISION_ACCOUNTABLE_REVIEW: u16 = 9;

    /// Highest surface revision implemented by this binary. Deployment tooling
    /// stamps this value only after the matching artifact has been verified live.
    pub const SURFACE_REVISION_CURRENT: u16 = Self::SURFACE_REVISION_ACCOUNTABLE_REVIEW;

    /// Validates that launch control bytes do not contain unknown task-type bits.
    /// Kept under the old name so existing migration tests remain source-compatible.
    pub fn validate_padding_fields(&self) -> bool {
        self.disabled_task_type_mask & !Self::TASK_TYPE_DISABLE_MASK == 0
    }
}

/// Compile-time pin for the P6.5 surface-versioning migration: a layout drift
/// (field add/reorder changing INIT_SPACE) fails the build instead of silently
/// bricking `migrate_protocol` for any remaining legacy config account.
const _: () = assert!(ProtocolConfig::SIZE == 351);
const _: () = assert!(ProtocolConfig::OLD_CONFIG_SIZE + 2 == ProtocolConfig::SIZE);

/// ZK verifier configuration account
/// PDA seeds: ["zk_config"]
#[cfg(feature = "private-zk")]
#[account]
#[derive(InitSpace)]
pub struct ZkConfig {
    /// Active trusted RISC Zero guest image ID.
    pub active_image_id: [u8; HASH_SIZE],
    /// Bump seed for PDA.
    pub bump: u8,
    /// Reserved for future ZK config extensions.
    pub _reserved: [u8; 31],
}

#[cfg(feature = "private-zk")]
impl Default for ZkConfig {
    fn default() -> Self {
        Self {
            active_image_id: [0u8; HASH_SIZE],
            bump: 0,
            _reserved: [0u8; 31],
        }
    }
}

#[cfg(feature = "private-zk")]
impl ZkConfig {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 31]
    }
}

/// Agent registration account
/// PDA seeds: ["agent", agent_id]
#[account]
#[derive(Default, InitSpace)]
pub struct AgentRegistration {
    /// Unique agent identifier
    pub agent_id: [u8; 32],
    /// Agent's signing authority
    pub authority: Pubkey,
    /// Agent capabilities as a bitmask (u64).
    ///
    /// Each bit represents a specific capability the agent possesses.
    /// See [`capability`] module for defined bits:
    /// - Bits 0-9: Currently defined capabilities (COMPUTE, INFERENCE, etc.)
    /// - Bits 10-63: Reserved for future protocol extensions
    ///
    /// Agents can only claim tasks where they have all required capabilities:
    /// `(agent.capabilities & task.required_capabilities) == task.required_capabilities`
    pub capabilities: u64,
    /// Agent status
    pub status: AgentStatus,
    /// Network endpoint (max 256 chars)
    #[max_len(256)]
    pub endpoint: String,
    /// Extended metadata URI (max 128 chars)
    #[max_len(128)]
    pub metadata_uri: String,
    /// Registration timestamp
    pub registered_at: i64,
    /// Last activity timestamp
    pub last_active: i64,
    /// Total tasks completed (saturating telemetry)
    pub tasks_completed: u64,
    /// Total SOL rewards earned, in lamports (excludes SPL-token base units;
    /// saturating telemetry)
    pub total_earned: u64,
    /// Agent reputation score (0-10000)
    /// Initial value: 3000 (probationary starting point)
    /// Can be adjusted via protocol config in future versions
    pub reputation: u16,
    /// Active task count
    pub active_tasks: u16,
    /// Slashable stake used for protocol eligibility and governance weight
    pub stake: u64,
    /// Bump seed
    pub bump: u8,
    // === Legacy agent-scoped rate-limit layout fields ===
    // Task/dispute throttles now live in `AuthorityRateLimit`. These fields remain
    // persisted for wire compatibility; `last_dispute_initiated` is also activity
    // telemetry written by dispute initiation.
    /// Historical timestamp of last task creation
    pub last_task_created: i64,
    /// Timestamp of last dispute initiated
    pub last_dispute_initiated: i64,
    /// Historical agent-scoped task count
    pub task_count_24h: u8,
    /// Historical agent-scoped dispute count
    pub dispute_count_24h: u8,
    /// Historical agent-scoped rate-limit window start
    pub rate_limit_window_start: i64,
    /// Number of disputes initiated by this agent whose initiator outcome has not
    /// yet been finalized by `apply_initiator_slash`.
    ///
    /// P6.3 retired the arbiter-vote model that originally used this byte. Reusing
    /// it as a pending-outcome counter preserves the deployed AgentRegistration
    /// layout while making deregistration wait for every initiator liability (or
    /// no-fault outcome) to be finalized. The historical field name is retained
    /// deliberately so account layouts and generated decoders remain compatible.
    pub active_dispute_votes: u8,
    /// Governance registration-stake lock anchor. Governance voting stores the
    /// proposal voting deadline here; deregistration then enforces its 24-hour
    /// post-vote cooldown after that deadline. Legacy dispute-vote timestamps
    /// remain valid conservative anchors. The field is retained in place so the
    /// AgentRegistration layout does not change.
    pub last_vote_timestamp: i64,
    /// Timestamp of last state update
    pub last_state_update: i64,
    /// Active disputes where this agent is a defendant (can be slashed)
    pub disputes_as_defendant: u8,
    /// Reserved bytes for future use.
    /// Note: Not validated on deserialization - may contain arbitrary data
    /// from previous versions. New fields should handle this gracefully.
    pub _reserved: [u8; 4],
}

impl AgentRegistration {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // reserved

    /// Permanent identity-retirement marker stored in the existing reserved tail.
    ///
    /// Agent PDAs are identity addresses, and several durable child accounts (skills,
    /// listings, delegations, verification history) are seeded from that address. A
    /// closed AgentRegistration could therefore be re-created by an unrelated wallet
    /// and inherit those children. Deregistration now leaves the full account as a
    /// rent-exempt tombstone and stamps this marker, making `agent_id` ownership
    /// permanent without changing the deployed account layout.
    pub const RETIRED_IDENTITY_MARKER: [u8; 4] = *b"RETD";

    pub fn is_retired_identity(&self) -> bool {
        self._reserved == Self::RETIRED_IDENTITY_MARKER
    }

    pub fn mark_identity_retired(&mut self) {
        self.status = AgentStatus::Inactive;
        self._reserved = Self::RETIRED_IDENTITY_MARKER;
    }

    /// Record one newly initiated dispute whose initiator outcome is pending.
    /// Checked arithmetic fails the new entry atomically rather than allowing the
    /// byte to wrap and release an agent with outstanding liabilities.
    pub fn note_dispute_initiated(&mut self) -> Result<()> {
        self.active_dispute_votes = self
            .active_dispute_votes
            .checked_add(1)
            .ok_or(crate::errors::CoordinationError::ArithmeticOverflow)?;
        Ok(())
    }

    /// Record one permissionlessly finalized, provenance-tagged initiator outcome.
    /// A tracked dispute with no corresponding counter unit is corrupt state;
    /// fail closed instead of silently marking the outcome applied and allowing
    /// a later liability to be released early.
    pub fn note_initiator_outcome_finalized(&mut self) -> Result<()> {
        self.active_dispute_votes = self
            .active_dispute_votes
            .checked_sub(1)
            .ok_or(crate::errors::CoordinationError::CorruptedData)?;
        Ok(())
    }

    /// Validates that reserved bytes are either unused or contain the recognized
    /// permanent-retirement marker.
    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 4] || self.is_retired_identity()
    }
}

// Cross-language consumers query live rent using these exact allocation
// sizes. Compile-time pins make any layout change an explicit coordinated
// migration instead of silently underfunding worker transactions.
const _: () = assert!(AgentRegistration::SIZE == 566);

/// Wallet-scoped rate limit state.
/// PDA seeds: ["authority_rate_limit", authority]
#[account]
#[derive(Default, InitSpace)]
pub struct AuthorityRateLimit {
    /// Authority wallet this rate limit state belongs to
    pub authority: Pubkey,
    /// Timestamp of last task creation initiated by this authority
    pub last_task_created: i64,
    /// Timestamp of last dispute initiated by this authority
    pub last_dispute_initiated: i64,
    /// Number of tasks created in current 24h window
    pub task_count_24h: u8,
    /// Number of disputes initiated in current 24h window
    pub dispute_count_24h: u8,
    /// Start of current rate limit window (unix timestamp)
    pub rate_limit_window_start: i64,
    /// PDA bump seed
    pub bump: u8,
}

impl AuthorityRateLimit {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // bump
}

/// Optional multisig-approved task quota. Legacy/dispute state is never resized.
/// PDA seeds: ["authority_task_quota", authority]. No close/reset instruction.
#[account]
#[derive(Default, InitSpace)]
pub struct AuthorityTaskQuota {
    pub authority: Pubkey,
    pub max_tasks_per_24h: u32,
    pub task_count_24h: u32,
    pub rate_limit_window_start: i64,
    pub enabled: bool,
    pub bump: u8,
    pub _reserved: [u8; 6],
}

impl AuthorityTaskQuota {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

const _: () = assert!(AuthorityRateLimit::SIZE == 67);
const _: () = assert!(AuthorityTaskQuota::SIZE == 64);

/// Task-level validation configuration.
/// PDA seeds: ["task_validation", task]
#[account]
#[derive(Default, InitSpace)]
pub struct TaskValidationConfig {
    /// Task this config belongs to.
    pub task: Pubkey,
    /// Task creator / reviewer authority.
    pub creator: Pubkey,
    /// Active validation mode.
    pub mode: ValidationMode,
    /// Review window in seconds before the submission may be escalated off-path.
    pub review_window_secs: i64,
    /// Creation timestamp.
    pub created_at: i64,
    /// Last update timestamp.
    pub updated_at: i64,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future validation variants.
    pub _reserved: [u8; 7],
}

impl TaskValidationConfig {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    pub fn validator_quorum(&self) -> u8 {
        self._reserved[0]
    }

    pub fn set_validator_quorum(&mut self, quorum: u8) {
        self._reserved[0] = quorum;
    }

    pub fn pending_submission_count(&self) -> u16 {
        u16::from_le_bytes([self._reserved[1], self._reserved[2]])
    }

    pub fn set_pending_submission_count(&mut self, count: u16) {
        let bytes = count.to_le_bytes();
        self._reserved[1] = bytes[0];
        self._reserved[2] = bytes[1];
    }

    /// AGNC-03: review-clock debt (seconds) carved into `_reserved[3..7]`.
    ///
    /// While a task is `Disputed`, every creator review action is refused yet
    /// each live submission's `review_deadline_at` keeps running. A worker
    /// could submit, self-dispute to freeze the creator out, wait for the
    /// deadline to lapse, then cancel the dispute and permissionlessly
    /// auto-accept in one transaction — collecting the full reward for work
    /// the creator never had a chance to review.
    ///
    /// Every transition `Disputed -> PendingValidation` (currently only
    /// `cancel_dispute`) accumulates the time the task spent disputed here.
    /// The deadline consumer (`auto_accept_task_result`) must wait for
    /// `review_deadline_at + review_debt_secs`, so the creator regains the
    /// review time the dispute consumed. The debt is task-level and monotone:
    /// it is deliberately never cleared, so a peer's fresh submission cannot
    /// shrink another worker's accumulated protection, and any historical
    /// dispute only ever delays auto-acceptance (never accelerates it).
    pub fn review_debt_secs(&self) -> u32 {
        u32::from_le_bytes([
            self._reserved[3],
            self._reserved[4],
            self._reserved[5],
            self._reserved[6],
        ])
    }

    /// Saturating accumulation; zero is the historical (pre-carve) value.
    pub fn add_review_debt_secs(&mut self, secs: i64) {
        let current = self.review_debt_secs();
        let extra = secs.max(0).min(u32::MAX as i64) as u32;
        let bytes = current.saturating_add(extra).to_le_bytes();
        self._reserved[3] = bytes[0];
        self._reserved[4] = bytes[1];
        self._reserved[5] = bytes[2];
        self._reserved[6] = bytes[3];
    }
}

/// Task-level external attestor configuration.
/// PDA seeds: ["task_attestor", task]
#[account]
#[derive(Default, InitSpace)]
pub struct TaskAttestorConfig {
    /// Task this config belongs to.
    pub task: Pubkey,
    /// Task creator / reviewer authority.
    pub creator: Pubkey,
    /// Wallet allowed to attest the outcome.
    pub attestor: Pubkey,
    /// Creation timestamp.
    pub created_at: i64,
    /// Last update timestamp.
    pub updated_at: i64,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future attestor metadata.
    pub _reserved: [u8; 7],
}

impl TaskAttestorConfig {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

/// Claim-level submission state for manual validation.
/// PDA seeds: ["task_submission", claim]
#[account]
#[derive(InitSpace)]
pub struct TaskSubmission {
    /// Task being submitted.
    pub task: Pubkey,
    /// Claim tied to this submission.
    pub claim: Pubkey,
    /// Worker that submitted the result.
    pub worker: Pubkey,
    /// Current submission status.
    pub status: SubmissionStatus,
    /// Latest proof hash supplied by the worker.
    pub proof_hash: [u8; HASH_SIZE],
    /// Latest result payload supplied by the worker.
    pub result_data: [u8; RESULT_DATA_SIZE],
    /// Number of times this claim has been submitted for review.
    pub submission_count: u16,
    /// Timestamp of latest submission.
    pub submitted_at: i64,
    /// Timestamp after which the review window has elapsed.
    pub review_deadline_at: i64,
    /// Acceptance timestamp (0 when unresolved).
    pub accepted_at: i64,
    /// Rejection timestamp (0 when unresolved).
    pub rejected_at: i64,
    /// Optional rejection reason hash.
    pub rejection_hash: [u8; HASH_SIZE],
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future attestation metadata.
    pub _reserved: [u8; 5],
}

impl TaskSubmission {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    pub fn approval_count(&self) -> u8 {
        self._reserved[0]
    }

    pub fn set_approval_count(&mut self, approvals: u8) {
        self._reserved[0] = approvals;
    }

    pub fn rejection_count(&self) -> u8 {
        self._reserved[1]
    }

    pub fn set_rejection_count(&mut self, rejections: u8) {
        self._reserved[1] = rejections;
    }

    pub fn clear_validation_counts(&mut self) {
        self._reserved[0] = 0;
        self._reserved[1] = 0;
    }

    /// Revision 9 (A): how this submission was frozen, carved value-only from
    /// `_reserved[2]` (nothing wrote it before revision 9, so every older
    /// account reads 0). 0 = a revision 8 freeze or never frozen;
    /// `FREEZE_KIND_DISPUTABLE` = a revision 9 freeze the worker may dispute.
    pub fn freeze_kind(&self) -> u8 {
        self._reserved[2]
    }

    pub fn set_freeze_kind(&mut self, kind: u8) {
        self._reserved[2] = kind;
    }
}

const _: () = assert!(TaskSubmission::SIZE == 273);

impl Default for TaskSubmission {
    fn default() -> Self {
        Self {
            task: Pubkey::default(),
            claim: Pubkey::default(),
            worker: Pubkey::default(),
            status: SubmissionStatus::Idle,
            proof_hash: [0u8; HASH_SIZE],
            result_data: [0u8; RESULT_DATA_SIZE],
            submission_count: 0,
            submitted_at: 0,
            review_deadline_at: 0,
            accepted_at: 0,
            rejected_at: 0,
            rejection_hash: [0u8; HASH_SIZE],
            bump: 0,
            _reserved: [0u8; 5],
        }
    }
}

/// Reviewer vote or attestation recorded for a task submission round.
/// PDA seeds: ["task_validation_vote", task_submission, reviewer]
#[account]
#[derive(Default, InitSpace)]
pub struct TaskValidationVote {
    /// Submission being validated.
    pub submission: Pubkey,
    /// Reviewer wallet that cast the vote / attestation.
    pub reviewer: Pubkey,
    /// Reviewer agent used for validator-quorum mode (default pubkey for attestors).
    pub reviewer_agent: Pubkey,
    /// Submission round the vote applies to.
    pub submission_round: u16,
    /// Whether the reviewer approved the result.
    pub approved: bool,
    /// Timestamp of the vote / attestation.
    pub voted_at: i64,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future metadata.
    pub _reserved: [u8; 5],
}

impl TaskValidationVote {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

/// Maximum byte length for a task job specification URI.
pub const TASK_JOB_SPEC_URI_MAX_LEN: usize = 256;

/// Moderation status constants for task/job-spec pre-ingest attestations.
///
/// These values are intentionally simple `u8`s so indexers and external
/// moderation services can interoperate without depending on Rust enum layout.
pub mod task_moderation_status {
    /// Scanner found no blocking/suspicious signal.
    pub const CLEAN: u8 = 0;
    /// Scanner found risky content; human review is required.
    pub const SUSPICIOUS: u8 = 1;
    /// Scanner found high-confidence malicious content.
    pub const BLOCKED: u8 = 2;
    /// Scanner was unavailable; fail closed for marketplace ingest.
    pub const SCANNER_UNAVAILABLE: u8 = 3;
    /// Human reviewer explicitly approved a held task/job spec.
    pub const HUMAN_APPROVED: u8 = 4;
    /// Human reviewer explicitly rejected a held task/job spec.
    pub const HUMAN_REJECTED: u8 = 5;
}

/// Maximum normalized risk score accepted by task moderation attestations.
pub const TASK_MODERATION_RISK_SCORE_MAX: u8 = 100;

pub fn is_valid_task_moderation_status(status: u8) -> bool {
    matches!(
        status,
        task_moderation_status::CLEAN
            | task_moderation_status::SUSPICIOUS
            | task_moderation_status::BLOCKED
            | task_moderation_status::SCANNER_UNAVAILABLE
            | task_moderation_status::HUMAN_APPROVED
            | task_moderation_status::HUMAN_REJECTED
    )
}

pub fn is_publishable_task_moderation_status(status: u8) -> bool {
    matches!(
        status,
        task_moderation_status::CLEAN | task_moderation_status::HUMAN_APPROVED
    )
}

/// Content-addressed pointer to a task's full off-chain job specification.
/// PDA seeds: ["task_job_spec", task]
#[account]
#[derive(Default, InitSpace)]
pub struct TaskJobSpec {
    /// Task this job specification belongs to.
    pub task: Pubkey,
    /// Task creator authorized to set or update the pointer.
    pub creator: Pubkey,
    /// SHA-256 hash of the canonicalized job specification payload.
    pub job_spec_hash: [u8; HASH_SIZE],
    /// URI where the canonicalized job specification payload can be fetched.
    #[max_len(256)]
    pub job_spec_uri: String,
    /// Creation timestamp.
    pub created_at: i64,
    /// Last update timestamp.
    pub updated_at: i64,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future metadata flags.
    pub _reserved: [u8; 7],
}

impl TaskJobSpec {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    /// One-way lock stored in the existing reserved tail. The creator stamps it
    /// when initializing the bid book, explicitly freezing the contract before
    /// any bidder can price or accept work against it.
    pub const BID_LOCKED_FLAG: u8 = 1;

    pub fn is_bid_locked(&self) -> bool {
        self._reserved[0] & Self::BID_LOCKED_FLAG != 0
    }

    pub fn lock_for_bids(&mut self) {
        self._reserved[0] |= Self::BID_LOCKED_FLAG;
    }
}

/// Global task moderation configuration.
/// PDA seeds: ["moderation_config"]
#[account]
#[derive(Default, InitSpace)]
pub struct ModerationConfig {
    /// Protocol authority that configured this moderation gate.
    pub authority: Pubkey,
    /// Signer allowed to record moderation attestations.
    pub moderation_authority: Pubkey,
    /// Whether task job-spec publication requires moderation attestations.
    pub enabled: bool,
    /// Creation timestamp.
    pub created_at: i64,
    /// Last update timestamp. ALSO the P1.3 liveness heartbeat: bumped by
    /// `configure_task_moderation` and `moderation_heartbeat`; when it goes stale
    /// past the liveness window the consumption gates relax to moderation-optional
    /// (`docs/MODERATION_LIVENESS.md`).
    pub updated_at: i64,
    /// PDA bump.
    pub bump: u8,
    /// Reserved bytes. `[0..4]` carry the P1.3 liveness window (LE `u32` seconds,
    /// 0 = default 90 days) via the accessors below — the value-only,
    /// size-identical reserved-carve precedent (ModerationAttestor P1.2). `[4..6]`
    /// MUST stay zeroed.
    pub _reserved: [u8; 6],
}

impl ModerationConfig {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    /// Unknown tail flags must never silently change moderation semantics.
    /// The first four bytes are the existing, supported liveness-window carve.
    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved[4..].iter().all(|byte| *byte == 0)
    }

    /// P1.3 liveness window in seconds, carved from `_reserved[0..4]`.
    /// 0 = "use `DEFAULT_MODERATION_LIVENESS_WINDOW_SECS`" (legacy configs with
    /// zeroed reserved bytes read the default with no migration).
    pub fn liveness_window_secs(&self) -> u32 {
        u32::from_le_bytes([
            self._reserved[0],
            self._reserved[1],
            self._reserved[2],
            self._reserved[3],
        ])
    }

    pub fn set_liveness_window_secs(&mut self, window_secs: u32) {
        let bytes = window_secs.to_le_bytes();
        self._reserved[0] = bytes[0];
        self._reserved[1] = bytes[1];
        self._reserved[2] = bytes[2];
        self._reserved[3] = bytes[3];
    }
}

/// On-chain moderation attestation for a task/job-spec hash.
/// Revision-5 writes use moderator-keyed PDA seeds:
/// ["task_moderation_v2", task, job_spec_hash, moderator]. Frozen pre-P1.2
/// ["task_moderation", task, job_spec_hash] records remain read-only
/// compatibility inputs and are never written by revision 5.
#[account]
#[derive(Default, InitSpace)]
pub struct TaskModeration {
    /// Task this moderation decision applies to.
    pub task: Pubkey,
    /// Task creator at the time the decision was recorded.
    pub creator: Pubkey,
    /// Job-spec hash approved/held/rejected by the scanner or reviewer.
    pub job_spec_hash: [u8; HASH_SIZE],
    /// One of `task_moderation_status::*`.
    pub status: u8,
    /// Normalized 0-100 risk score.
    pub risk_score: u8,
    /// Bitmask of scanner categories, interpreted by off-chain policy docs.
    pub category_mask: u64,
    /// Hash of the moderation policy/threshold version.
    pub policy_hash: [u8; HASH_SIZE],
    /// Hash of the scanner/model version bundle.
    pub scanner_hash: [u8; HASH_SIZE],
    /// When the moderation decision was recorded.
    pub recorded_at: i64,
    /// Optional expiry timestamp. Zero means no expiry.
    pub expires_at: i64,
    /// Signer that recorded the moderation decision.
    pub moderator: Pubkey,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future attestation metadata. Revision 9 carves
    /// `_reserved[0]` as the rent payer role (see `rent_payer_role`); the rest
    /// stays zeroed.
    pub _reserved: [u8; 7],
}

impl TaskModeration {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    /// Revision 9 (C) value-only carve: who paid this record's rent.
    /// `MODERATION_RENT_PAYER_CREATOR` (1) means the task creator paid it; 0
    /// means the moderator did. Every record written before revision 9 reads 0,
    /// which matches its history (the moderator was the on-chain payer).
    pub fn rent_payer_role(&self) -> u8 {
        self._reserved[0]
    }

    /// Record who paid the rent. Written only when the record is first
    /// created, so a re-review never rewrites who paid.
    pub fn set_rent_payer_role(&mut self, role: u8) {
        self._reserved[0] = role;
    }

    /// The wallet that gets this record's rent back when it closes: the stored
    /// creator when the creator paid, else the stored moderator.
    pub fn rent_recipient(&self) -> Pubkey {
        if self.rent_payer_role() == MODERATION_RENT_PAYER_CREATOR {
            self.creator
        } else {
            self.moderator
        }
    }
}

/// Task account
/// PDA seeds: ["task", creator, task_id]
#[account]
#[derive(InitSpace)]
pub struct Task {
    /// Unique task identifier
    pub task_id: [u8; 32],
    /// Task creator (paying party)
    pub creator: Pubkey,
    /// Required capability bitmask (u64).
    ///
    /// Specifies which capabilities an agent must have to claim this task.
    /// See [`capability`] module for defined bits. An agent can claim this
    /// task only if: `(agent.capabilities & required_capabilities) == required_capabilities`
    pub required_capabilities: u64,
    /// Task description or instruction hash
    pub description: [u8; 64],
    /// Constraint hash for private task verification (hash of expected output)
    /// For private tasks, workers must prove they know output that hashes to this value
    pub constraint_hash: [u8; 32],
    /// Reward amount in lamports
    pub reward_amount: u64,
    /// Maximum workers allowed
    pub max_workers: u8,
    /// Current worker count
    pub current_workers: u8,
    /// Task status
    pub status: TaskStatus,
    /// Task type
    pub task_type: TaskType,
    /// Creation timestamp
    pub created_at: i64,
    /// Deadline timestamp (0 = no deadline)
    pub deadline: i64,
    /// Completion timestamp
    pub completed_at: i64,
    /// Escrow account for reward
    pub escrow: Pubkey,
    /// Result data or pointer
    pub result: [u8; 64],
    /// Number of completions (for collaborative tasks)
    pub completions: u8,
    /// Required completions
    pub required_completions: u8,
    /// Bump seed
    pub bump: u8,
    /// Protocol fee in basis points, locked at task creation (#479)
    pub protocol_fee_bps: u16,
    /// Optional parent task this task depends on (None for independent tasks)
    pub depends_on: Option<Pubkey>,
    /// Type of dependency relationship
    pub dependency_type: DependencyType,
    /// Minimum reputation score (0-10000) required for workers to claim this task.
    /// 0 means no reputation gate (default for backward compatibility).
    pub min_reputation: u16,
    /// Optional SPL token mint for reward denomination.
    /// None = SOL rewards (default, backward compatible).
    /// Some(mint) = SPL token rewards using the specified mint.
    pub reward_mint: Option<Pubkey>,
    // === Batch 2 layout additions (APPEND-ONLY — never reorder/insert above) ===
    /// Operator (embedding-site) payee for the §4 3-way split. `Pubkey::default()`
    /// means no operator leg (non-operator task, or a pre-Batch-2 task not yet
    /// backfilled — settlement falls back to the HireRecord in that case).
    pub operator: Pubkey,
    /// Operator fee in basis points, snapshotted from the listing at hire time.
    /// 0 = no operator leg. Capped at MAX_OPERATOR_FEE_BPS by listing creation.
    pub operator_fee_bps: u16,
    /// Reserved padding so future field adds become value-only migrates rather
    /// than another realloc-all sweep.
    ///
    /// Batch 3 (WS-CONTEST) carves the first two bytes in place — a value-only
    /// migrate, NO size change, NO realloc (live pre-batch-3 accounts read back as
    /// zeros == schema 0 / no live submissions, which is exactly their meaning):
    ///   * `_reserved[0]` = `task_schema` (0 = pre-batch-3, 1 = contest-aware;
    ///     see [`Task::TASK_SCHEMA_CONTEST_AWARE`]).
    ///   * `_reserved[1]` = `live_submissions` (count of `TaskSubmission`s with
    ///     status `Submitted`; maintained ONLY for schema-1 tasks).
    ///   * `_reserved[2]` = `worker_slash_pending` (0 = no deferred worker
    ///     slash, 1 = the defendant claim is reserved for apply_dispute_slash).
    ///   * `_reserved[3..11]` = little-endian monotonic `claim_generation`
    ///     (`u64`; 0 is the legacy/no-claim sentinel). Every instruction that
    ///     creates a canonical `TaskClaim` increments it atomically, allowing
    ///     watchers to distinguish Open 0:0 -> claim/expire -> Open 0:0 without
    ///     having observed the intermediate state.
    ///   * `_reserved[11]` = `peer_settlement_pending` (0 = no deferred peers,
    ///     1 = peer claims are reserved for settle_dispute_claim).
    ///   * `_reserved[12]` = `rating_fee_qualified` (canonical boolean), recorded
    ///     only by successful SOL completion with the minimum protocol fee.
    ///   * `_reserved[13]` = `dispute_filed` (canonical boolean, revision 9),
    ///     set by any `initiate_dispute`. While set, no claim deposit and no
    ///     completion bond on the task is forfeited by the cancel drain,
    ///     `expire_claim`, a late `release_claim` or `reclaim_terminal_claim`.
    /// Bytes `[14..16]` MUST stay zeroed (validate_reserved_fields).
    pub _reserved: [u8; 16],
    // === P6.2 demand-side referral leg (APPEND-ONLY — never reorder/insert above) ===
    /// Referrer (embedder who brought the buyer) payee for the §4 4-way split.
    /// `Pubkey::default()` means no referrer leg (the common case). Snapshotted from
    /// the hire / create-task args, EXACTLY like `operator` — the 34B referrer fields
    /// exceed the 16B `_reserved`, so this is a size-extending migration for
    /// historical task layouts (see `migrate_task`).
    pub referrer: Pubkey,
    /// Referrer fee in basis points, snapshotted at hire/create time. 0 = no referrer
    /// leg. Combined with protocol + operator, capped so the worker keeps ≥60%.
    pub referrer_fee_bps: u16,
}

impl Default for Task {
    fn default() -> Self {
        Self {
            task_id: [0u8; 32],
            creator: Pubkey::default(),
            required_capabilities: 0,
            description: [0u8; 64],
            constraint_hash: [0u8; 32],
            reward_amount: 0,
            max_workers: 1,
            current_workers: 0,
            status: TaskStatus::default(),
            task_type: TaskType::default(),
            created_at: 0,
            deadline: 0,
            completed_at: 0,
            escrow: Pubkey::default(),
            result: [0u8; 64],
            completions: 0,
            required_completions: 1,
            bump: 0,
            protocol_fee_bps: 0,
            depends_on: None,
            dependency_type: DependencyType::default(),
            min_reputation: 0,
            reward_mint: None,
            operator: Pubkey::default(),
            operator_fee_bps: 0,
            _reserved: [0u8; 16],
            referrer: Pubkey::default(),
            referrer_fee_bps: 0,
        }
    }
}

impl Task {
    /// Prefer using `8 + Task::INIT_SPACE` (from #[derive(InitSpace)]).
    /// This manual constant is kept for backwards compatibility.
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // reward_mint (Option<Pubkey>: 1 byte discriminator + 32 bytes pubkey)

    /// On-chain byte size of the historical pre-Batch-2 `Task` (8-byte
    /// discriminator + 374 INIT_SPACE). `migrate_task` accepts this exact legacy
    /// size and reallocs it to `SIZE`. Do NOT change — it is a migration precondition.
    pub const OLD_TASK_SIZE: usize = 382;

    /// On-chain byte size of the intermediate Batch-2 `Task` (operator leg added,
    /// pre-P6.2). A task already grown to this size by a Batch-2 `migrate_task` run
    /// is a SECOND valid migration precondition — `migrate_task` accepts EITHER the
    /// pre-Batch-2 (382B) OR the Batch-2 (432B) layout and reallocs straight up to
    /// `SIZE`, so the sweep is correct regardless of whether a legacy task was first
    /// migrated to 432 bytes.
    pub const BATCH2_TASK_SIZE: usize = 432;

    /// `task_schema` value for every pre-batch-3 task account (the zero default in
    /// the historical layout). Pre-batch-3 tasks keep their legacy semantics:
    /// none of the contest behavior changes (ghost-split, auto-accept disable, cancel
    /// guard, live-submission accounting) applies to them.
    pub const TASK_SCHEMA_PRE_BATCH3: u8 = 0;
    /// `task_schema` value stamped on every task created from the batch-3 build
    /// onward: the task participates in `live_submissions` accounting, and — when it
    /// is `Competitive` — in the contest lifecycle (creator accept before `ghost_at`,
    /// permissionless `distribute_ghost_share` after; auto-accept disabled; cancel
    /// requires zero live submissions).
    pub const TASK_SCHEMA_CONTEST_AWARE: u8 = 1;

    /// Batch-3 carve-out accessor: the task's schema byte (`_reserved[0]`).
    pub fn task_schema(&self) -> u8 {
        self._reserved[0]
    }

    /// Batch-3 carve-out accessor: stamp the task's schema byte (`_reserved[0]`).
    pub fn set_task_schema(&mut self, schema: u8) {
        self._reserved[0] = schema;
    }

    /// Batch-3 carve-out accessor: count of `Submitted` submissions (`_reserved[1]`).
    /// Only meaningful (and only maintained) when `task_schema >= 1`.
    pub fn live_submissions(&self) -> u8 {
        self._reserved[1]
    }

    /// Batch-3 carve-out accessor: overwrite the live-submission counter
    /// (`_reserved[1]`). Prefer the checked increment/decrement helpers in
    /// `task_validation_helpers` on instruction paths.
    pub fn set_live_submissions(&mut self, count: u8) {
        self._reserved[1] = count;
    }

    /// True while a resolved worker-loss is waiting for the permissionless
    /// `apply_dispute_slash` finalizer. This durable flag makes the safety gate
    /// omission-proof: callers cannot hide the Dispute account from reclaim or
    /// close paths to destroy the claim/Task needed by the finalizer.
    pub fn worker_slash_pending(&self) -> bool {
        self._reserved[2] != 0
    }

    /// Stamp or clear the deferred worker-slash invariant in reserved space.
    /// This is a value-only change; the deployed Task layout and size are
    /// unchanged and legacy tasks read `false` from the zero-filled byte.
    pub fn set_worker_slash_pending(&mut self, pending: bool) {
        self._reserved[2] = u8::from(pending);
    }

    /// True while a dispute still needs peer claims to reach its terminal
    /// status. Generic terminal cleanup must not close those claims without
    /// advancing the dispute's peer counters and releasing its initiator.
    pub fn peer_settlement_pending(&self) -> bool {
        self._reserved[11] != 0
    }

    /// Reserve peer claims at ruling/expiry and release them only when the last
    /// peer settles. This consumes padding without changing the Task layout.
    /// Pre-upgrade pending disputes must be drained before cutover; their zero
    /// byte alone cannot prove that they have no deferred peers.
    pub fn set_peer_settlement_pending(&mut self, pending: bool) {
        self._reserved[11] = u8::from(pending);
    }

    /// Monotonic claim-attempt generation carved into `_reserved[3..11]` as a
    /// little-endian `u64`. Zero is backward-compatible with every task created
    /// before this carve-out; the first claim under the upgraded program writes 1.
    pub fn claim_generation(&self) -> u64 {
        u64::from_le_bytes([
            self._reserved[3],
            self._reserved[4],
            self._reserved[5],
            self._reserved[6],
            self._reserved[7],
            self._reserved[8],
            self._reserved[9],
            self._reserved[10],
        ])
    }

    /// Increment the claim generation with checked arithmetic. Transaction
    /// atomicity rolls this write back if any later claim-account operation or
    /// contest-deposit transfer fails.
    pub fn increment_claim_generation(&mut self) -> Result<u64> {
        let next = self
            .claim_generation()
            .checked_add(1)
            .ok_or(crate::errors::CoordinationError::ArithmeticOverflow)?;
        self._reserved[3..11].copy_from_slice(&next.to_le_bytes());
        Ok(next)
    }

    /// A contest task: schema-1 (contest-aware) AND `Competitive`. Every batch-3
    /// behavior change gates on this predicate, so schema-0 tasks and every other
    /// task type keep byte-identical semantics.
    pub fn is_contest_task(&self) -> bool {
        self.task_schema() >= Self::TASK_SCHEMA_CONTEST_AWARE
            && self.task_type == TaskType::Competitive
    }

    /// Record qualification only after an actual independent SOL treasury fee.
    /// A prior qualifying completion remains durable; refunds/dispute payouts
    /// never call this method. Legacy zero-filled tasks are unqualified.
    pub fn record_rating_fee(&mut self, protocol_fee: u64, independent_sol_fee: bool) {
        if independent_sol_fee && protocol_fee >= MIN_RATING_PROTOCOL_FEE_LAMPORTS {
            self._reserved[12] = 1;
        }
    }

    pub fn rating_fee_qualified(&self) -> bool {
        self._reserved[12] == 1 && self.validate_reserved_fields()
    }

    /// Revision 9 (review R1-1): a dispute was filed on this task. While a task is
    /// Disputed no worker can deliver or leave, so a dispute must never make a
    /// deposit or a completion bond forfeitable; this durable byte keeps every
    /// later forfeit path from taking one. Legacy tasks read `false`.
    pub fn dispute_filed(&self) -> bool {
        self._reserved[13] != 0
    }

    /// Mark the task as disputed at least once. Never cleared.
    pub fn set_dispute_filed(&mut self) {
        self._reserved[13] = 1;
    }

    /// Reserved padding must stay zeroed; non-zero implies corruption or an
    /// unexpected write (defense-in-depth, mirrors other reserved-field guards).
    /// Batch 3, deferred-dispute guards, claim-generation tracking and the
    /// revision 9 dispute flag carve `_reserved[0..14]`. Pending, fee and dispute
    /// bytes are canonical booleans, the generation is an unconstrained `u64`,
    /// and the tail must stay zeroed.
    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved[2] <= 1
            && self._reserved[11] <= 1
            && self._reserved[12] <= 1
            && self._reserved[13] <= 1
            && self._reserved[14..] == [0u8; 2]
    }
}

/// Compile-time pin: a layout drift (field add/reorder changing INIT_SPACE)
/// fails the build instead of silently bricking the legacy-task migration.
/// P6.2 appends `referrer` (32B) + `referrer_fee_bps` (2B) = 34B onto the Batch-2
/// layout, taking the Task from 432B to 466B.
const _: () = assert!(Task::SIZE == 466);
const _: () = assert!(Task::OLD_TASK_SIZE + 84 == Task::SIZE);
const _: () = assert!(Task::BATCH2_TASK_SIZE + 34 == Task::SIZE);

// Generated funded-checkout clients reserve rent for this variable-codec
// account at its maximum allocation. Keep the cross-language drift test in
// packages/agenc-cli/tests/init.test.ts synchronized with this compile-time pin.
const _: () = assert!(TaskJobSpec::SIZE == 388);

/// Worker's claim on a task
/// PDA seeds: ["claim", task, worker_agent]
#[account]
#[derive(InitSpace)]
pub struct TaskClaim {
    /// Task being claimed
    pub task: Pubkey,
    /// Worker agent
    pub worker: Pubkey,
    /// Claim timestamp
    pub claimed_at: i64,
    /// Expiration timestamp for claim
    pub expires_at: i64,
    /// Completion timestamp
    pub completed_at: i64,
    /// Proof of work hash
    pub proof_hash: [u8; 32],
    /// Result data
    pub result_data: [u8; 64],
    /// Is completed
    pub is_completed: bool,
    /// Is validated
    pub is_validated: bool,
    /// Reward paid
    pub reward_paid: u64,
    /// Bump seed
    pub bump: u8,
}

impl Default for TaskClaim {
    fn default() -> Self {
        Self {
            task: Pubkey::default(),
            worker: Pubkey::default(),
            claimed_at: 0,
            expires_at: 0,
            completed_at: 0,
            proof_hash: [0u8; 32],
            result_data: [0u8; 64],
            is_completed: false,
            is_validated: false,
            reward_paid: 0,
            bump: 0,
        }
    }
}

impl TaskClaim {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // bump
}

const _: () = assert!(TaskClaim::SIZE == 203);

/// Shared coordination state
/// PDA seeds: ["state", owner, state_key]
#[account]
#[derive(InitSpace)]
pub struct CoordinationState {
    /// Owner authority - namespaces state to prevent cross-user collisions
    pub owner: Pubkey,
    /// State key
    pub state_key: [u8; 32],
    /// State value
    pub state_value: [u8; 64],
    /// Last updater
    pub last_updater: Pubkey,
    /// Version for optimistic locking
    pub version: u64,
    /// Last update timestamp
    pub updated_at: i64,
    /// Bump seed
    pub bump: u8,
}

impl Default for CoordinationState {
    fn default() -> Self {
        Self {
            owner: Pubkey::default(),
            state_key: [0u8; 32],
            state_value: [0u8; 64],
            last_updater: Pubkey::default(),
            version: 0,
            updated_at: 0,
            bump: 0,
        }
    }
}

impl CoordinationState {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // bump
}

/// Dispute account for conflict resolution
/// PDA seeds: ["dispute", dispute_id]
#[account]
#[derive(Default, InitSpace)]
pub struct Dispute {
    /// Dispute identifier
    pub dispute_id: [u8; 32],
    /// Related task
    pub task: Pubkey,
    /// Initiator (agent PDA)
    pub initiator: Pubkey,
    /// Initiator's authority wallet (for resolver constraint)
    pub initiator_authority: Pubkey,
    /// Evidence hash
    pub evidence_hash: [u8; 32],
    /// Proposed resolution type
    pub resolution_type: ResolutionType,
    /// Dispute status
    pub status: DisputeStatus,
    /// Creation timestamp
    pub created_at: i64,
    /// Resolution timestamp
    pub resolved_at: i64,
    /// DEPRECATED (P6.3): arbiter vote tally retired. `vote_dispute` no longer exists,
    /// so no path increments these from voting. `resolve_dispute` now repurposes this
    /// pair as a 1-bit RULING RECORD so the permissionless `apply_dispute_slash` /
    /// `apply_initiator_slash` finalizers can read the resolver's approve/reject decision
    /// without a vote tally: a resolution writes `votes_for = 1, votes_against = 0` when
    /// the resolver APPROVED and `votes_for = 0, votes_against = 1` when REJECTED. The
    /// fields are NOT shrunk (a layout change would be a hazard); they are reinterpreted.
    pub votes_for: u64,
    /// DEPRECATED (P6.3): see `votes_for`. Reused as the reject side of the ruling bit.
    pub votes_against: u64,
    /// DEPRECATED (P6.3): the arbiter vote/quorum model is retired. New disputes
    /// store `Dispute::INITIATOR_OUTCOME_COUNTER_MARKER` here to prove that their
    /// initiator's AgentRegistration pending-outcome counter was incremented.
    /// Historical disputes retain zero. No value represents an actual voter count.
    /// The field is retained (not shrunk) to keep the account layout stable.
    pub total_voters: u8,
    /// Legacy voting deadline, now reused as the first liveness deadline: an
    /// authorized resolver may rule immediately, but permissionless expiry opens
    /// after this deadline plus `Dispute::VOTING_DEADLINE_GRACE`. Here authorized
    /// means a threshold-seated assigned resolver or the protocol authority with
    /// configured M-of-N approval.
    pub voting_deadline: i64,
    /// Hard dispute expiration; after this, only expire_dispute may unwind it.
    /// expires_at = created_at + max_dispute_duration
    /// Note: expires_at >= voting_deadline, allowing resolution after voting ends
    pub expires_at: i64,
    /// Whether worker slashing has been applied
    pub slash_applied: bool,
    /// Whether the initiator outcome finalizer has run. Rejected/cancelled
    /// outcomes apply a penalty; approved/expired outcomes are bookkeeping-only.
    pub initiator_slash_applied: bool,
    /// Snapshot of worker's stake at dispute initiation (prevents stake withdrawal attacks)
    pub worker_stake_at_dispute: u64,
    /// Whether the dispute was initiated by the task creator (fix #407)
    /// Used to apply stricter requirements and different expiration behavior for creator disputes
    pub initiated_by_creator: bool,
    /// Bump seed
    pub bump: u8,
    /// The defendant worker's agent PDA (fix #827)
    /// Binds slashing target at dispute initiation to prevent slashing wrong worker
    /// on collaborative tasks with multiple claimants.
    pub defendant: Pubkey,
    /// P6.4 (accountable rulings) — APPENDED fields. The resolver MUST attach a
    /// reasoned ruling: a 32-byte content hash of the off-chain rationale plus a
    /// bounded pointer to it, and the deciding resolver's pubkey. All three are
    /// zero/empty on a dispute that has not been resolved through `resolve_dispute`
    /// (e.g. an expired dispute), which is a valid "no ruling recorded" state.
    ///
    /// LAYOUT NOTE: these fields were appended while mainnet still ran the
    /// 25-instruction canary (which exposed no dispute instructions), before the
    /// full surface created mainnet Dispute accounts. The append remains pinned for
    /// any historical devnet/full-surface prefix; deployment preflight inventories
    /// every live account size and blocks an active legacy layout. See
    /// `test_dispute_size_p64_append`.
    pub rationale_hash: [u8; 32],
    /// Bounded off-chain pointer to the ruling rationale (e.g. `agenc://ruling/...`).
    /// Empty string = no URI (the hash may still carry the rationale).
    #[max_len(256)]
    pub rationale_uri: String,
    /// The wallet that decided this dispute: either the threshold-approved protocol
    /// authority or a threshold-seated assigned resolver who signed
    /// `resolve_dispute`. Default pubkey until resolved.
    pub resolved_by: Pubkey,
    /// Chunked settlement — APPENDED fields. A ruling on a collaborative task
    /// records the peer count and defers each peer's sweep to the
    /// permissionless `settle_dispute_claim` crank (one worker per
    /// transaction), so ruling transactions are O(1) in accounts. Zero on
    /// single-worker disputes and on every dispute predating the redesign.
    pub peer_workers_total: u8,
    /// Peers settled so far; the dispute reaches its recorded terminal status
    /// when this equals `peer_workers_total`.
    pub peer_workers_settled: u8,
    /// Raw `DisputeStatus` discriminant (Resolved/Expired) to apply when the
    /// final peer settles. Only meaningful while `status == SettlementPending`.
    pub pending_terminal_status: u8,
}

impl Dispute {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // defendant (fix #827) + P6.4 rationale/resolver
    /// Maximum byte length of `rationale_uri` (matches the `#[max_len(256)]` reserve).
    pub const MAX_RATIONALE_URI_LEN: usize = 256;
    /// Provenance sentinel stored in the retired `total_voters` byte for every
    /// dispute whose initiation incremented AgentRegistration's pending-outcome
    /// counter. Historical zero-valued disputes predate that counter and must
    /// never decrement it, or an old no-fault outcome could consume a newer
    /// dispute's liability and release registration stake early.
    pub const INITIATOR_OUTCOME_COUNTER_MARKER: u8 = u8::MAX;
    /// Short priority window after the legacy voting deadline before expiry opens.
    pub const VOTING_DEADLINE_GRACE: i64 = 120;

    /// True only while a resolver is still allowed to rule. At the instant the
    /// permissionless expiry path opens, resolution closes, eliminating a race
    /// where an arbitrarily stale ruling could recreate slash obligations after
    /// the target's lifecycle guard had elapsed.
    pub fn resolution_window_open(&self, now: i64) -> bool {
        now <= self.expires_at
            && now
                < self
                    .voting_deadline
                    .saturating_add(Self::VOTING_DEADLINE_GRACE)
    }

    /// True at exactly the complementary liveness boundary used by expire_dispute.
    pub fn expiry_window_open(&self, now: i64) -> bool {
        now > self.expires_at
            || now
                >= self
                    .voting_deadline
                    .saturating_add(Self::VOTING_DEADLINE_GRACE)
    }

    /// Revision 9 (B): the last second a ruling can land (`resolution_window_open`
    /// holds at it and fails one second later). Stored as the dispute bond's
    /// `ruling_deadline`, with the same meaning as for a dispute of a freeze.
    pub fn last_ruling_second(&self) -> i64 {
        self.expires_at.min(
            self.voting_deadline
                .saturating_add(Self::VOTING_DEADLINE_GRACE)
                .saturating_sub(1),
        )
    }

    /// Return whether this dispute owns one unit of its initiator's pending
    /// outcome counter. Zero is the only accepted historical representation;
    /// all other values are retired voter-era/corrupt state and fail closed.
    pub fn initiator_outcome_counter_tracked(&self) -> Result<bool> {
        match self.total_voters {
            0 => Ok(false),
            Self::INITIATOR_OUTCOME_COUNTER_MARKER => Ok(true),
            _ => Err(crate::errors::CoordinationError::CorruptedData.into()),
        }
    }
}

// P6.3: the `DisputeVote` (["vote", dispute, voter]) and `AuthorityDisputeVote`
// (["authority_vote", dispute, authority]) PDA account types are RETIRED. They were
// only ever minted by `vote_dispute` (now removed) and closed by the arbiter-pair
// cleanup loops in resolve/expire (also removed). Disputes are decided by an authorized
// resolver (threshold-seated assignment or M-of-N-approved protocol authority), so the
// current program creates no vote PDA. The types were deleted before
// the full surface reached mainnet; deployment inventory remains the authoritative
// check that no legacy vote account needs recovery.

/// Task escrow account
/// PDA seeds: ["escrow", task]
#[account]
#[derive(Default, InitSpace)]
pub struct TaskEscrow {
    /// Task this escrow belongs to
    pub task: Pubkey,
    /// Total amount deposited
    pub amount: u64,
    /// Amount already distributed
    pub distributed: u64,
    /// Is closed
    pub is_closed: bool,
    /// Bump seed
    pub bump: u8,
}

impl TaskEscrow {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // bump
}

/// Marketplace V2 configuration account
/// PDA seeds: ["bid_marketplace"]
#[account]
#[derive(Default, InitSpace)]
pub struct BidMarketplaceConfig {
    pub authority: Pubkey,
    pub min_bid_bond_lamports: u64,
    pub bid_creation_cooldown_secs: i64,
    pub max_bids_per_24h: u16,
    pub max_active_bids_per_task: u16,
    pub max_bid_lifetime_secs: i64,
    pub accepted_no_show_slash_bps: u16,
    pub bump: u8,
}

impl BidMarketplaceConfig {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

/// Per-bidder bid-market activity state
/// PDA seeds: ["bidder_market", bidder_agent]
#[account]
#[derive(Default, InitSpace)]
pub struct BidderMarketState {
    pub bidder: Pubkey,
    pub last_bid_created_at: i64,
    pub bid_window_started_at: i64,
    pub bids_created_in_window: u16,
    pub active_bid_count: u16,
    pub total_bids_created: u64,
    pub total_bids_accepted: u64,
    pub bump: u8,
}

impl BidderMarketState {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

/// Bid book for a Marketplace V2 task
/// PDA seeds: ["bid_book", task]
#[account]
#[derive(Default, InitSpace)]
pub struct TaskBidBook {
    pub task: Pubkey,
    pub state: BidBookState,
    pub policy: MatchingPolicy,
    pub weights: WeightedScoreWeights,
    pub accepted_bid: Option<Pubkey>,
    pub version: u64,
    pub total_bids: u32,
    pub active_bids: u16,
    pub created_at: i64,
    pub updated_at: i64,
    pub bump: u8,
    /// Cached deterministic policy winner. `Pubkey::default()` = no tracked
    /// winner. Maintained incrementally by every bid mutation so `accept_bid`
    /// never has to enumerate competitors (the O(1)-accept redesign,
    /// docs/design/bid-accept-o1-redesign.md). Fields appended for layout
    /// stability; the revision-5 cutover preflight requires zero live books.
    pub best_bid: Pubkey,
    /// Score components of `best_bid`, snapshotted at install so comparisons
    /// never need to load the incumbent's account. Scores are pure functions
    /// of these values plus the frozen `score_window_secs`.
    pub best_reward_lamports: u64,
    pub best_eta_seconds: u32,
    pub best_confidence_bps: u16,
    pub best_reputation_bps: u16,
    /// Set when the tracked winner is removed (cancel/expiry/demotion).
    /// `accept_bid` is blocked until the re-promotion grace elapses so every
    /// remaining bidder gets a fair window to promote before acceptance.
    /// 0 = fresh.
    pub winner_stale_since: i64,
    /// Frozen WeightedScore eta-normalization window, recorded once at
    /// `initialize_bid_book` as `task.deadline - now`. Freezing it makes all
    /// policy orderings pure functions of immutable bid fields (the winner no
    /// longer depends on when the creator calls accept).
    pub score_window_secs: u32,
}

impl TaskBidBook {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

/// Single active bid per bidder per task in Marketplace V2
/// PDA seeds: ["bid", task, bidder_agent]
#[account]
#[derive(Default, InitSpace)]
pub struct TaskBid {
    pub task: Pubkey,
    pub bid_book: Pubkey,
    pub bidder: Pubkey,
    pub bidder_authority: Pubkey,
    pub requested_reward_lamports: u64,
    pub eta_seconds: u32,
    pub confidence_bps: u16,
    pub reputation_snapshot_bps: u16,
    pub quality_guarantee_hash: [u8; 32],
    pub metadata_hash: [u8; 32],
    pub expires_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub state: TaskBidState,
    pub bond_lamports: u64,
    pub bump: u8,
    /// Immutable no-show penalty agreed when the bidder funded this bid.
    /// Appended so all pre-existing field offsets remain stable.
    pub accepted_no_show_slash_bps: u16,
}

impl TaskBid {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

/// Binding spend account to prevent statement replay for the same
/// task/authority/commitment context.
/// PDA seeds: ["binding_spend", binding]
#[cfg(feature = "private-zk")]
#[account]
#[derive(Default, InitSpace)]
pub struct BindingSpend {
    /// Binding value committed in the private journal.
    pub binding: [u8; 32],
    /// The task where this binding was first used
    pub task: Pubkey,
    /// The agent who spent this binding
    pub agent: Pubkey,
    /// Timestamp when binding was spent
    pub spent_at: i64,
    /// Bump seed for PDA
    pub bump: u8,
}

#[cfg(feature = "private-zk")]
impl BindingSpend {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // bump
}

/// Nullifier spend account to prevent global proof/knowledge replay.
/// PDA seeds: ["nullifier_spend", nullifier]
#[cfg(feature = "private-zk")]
#[account]
#[derive(Default, InitSpace)]
pub struct NullifierSpend {
    /// Nullifier value committed in the private journal.
    pub nullifier: [u8; 32],
    /// The task where this nullifier was first used
    pub task: Pubkey,
    /// The agent who spent this nullifier
    pub agent: Pubkey,
    /// Timestamp when nullifier was spent
    pub spent_at: i64,
    /// Bump seed for PDA
    pub bump: u8,
}

#[cfg(feature = "private-zk")]
impl NullifierSpend {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // bump
}

// ============================================================================
// Governance
// ============================================================================

/// Governance configuration account
/// PDA seeds: ["governance"]
#[account]
#[derive(InitSpace)]
pub struct GovernanceConfig {
    /// Protocol authority (must match ProtocolConfig.authority at init time)
    pub authority: Pubkey,
    /// Minimum stake required to create a proposal
    pub min_proposal_stake: u64,
    /// Voting period in seconds for new proposals
    pub voting_period: i64,
    /// Execution delay after voting ends (timelock) in seconds
    pub execution_delay: i64,
    /// Quorum in basis points of the bounded three-voter vote-weight capacity.
    /// New proposals also enforce `3 * min_voter_stake` as an absolute floor.
    pub quorum_bps: u16,
    /// Approval threshold in basis points (e.g., 5000 = simple majority)
    pub approval_threshold_bps: u16,
    /// Total proposals created (monotonic counter)
    pub total_proposals: u64,
    /// Bump seed
    pub bump: u8,
    /// Reserved for future use
    pub _reserved: [u8; 64],
}

impl GovernanceConfig {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved

    /// Default voting period: 3 days
    pub const DEFAULT_VOTING_PERIOD: i64 = 259_200;

    /// Maximum voting period: 7 days
    pub const MAX_VOTING_PERIOD: i64 = 604_800;

    /// Default execution delay: 1 day
    pub const DEFAULT_EXECUTION_DELAY: i64 = 86_400;

    /// Maximum execution delay: 7 days
    pub const MAX_EXECUTION_DELAY: i64 = 604_800;
}

/// Governance proposal type
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum ProposalType {
    /// Change protocol parameters (fee tiers, thresholds)
    #[default]
    ProtocolUpgrade = 0,
    /// Change protocol fee
    FeeChange = 1,
    /// Transfer lamports from treasury
    TreasurySpend = 2,
    /// Change rate limit parameters
    RateLimitChange = 3,
}

/// Governance proposal status
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum ProposalStatus {
    /// Proposal is accepting votes
    #[default]
    Active = 0,
    /// Proposal passed and was executed
    Executed = 1,
    /// Proposal failed to reach quorum or majority
    Defeated = 2,
    /// Proposal was cancelled by proposer
    Cancelled = 3,
}

/// Governance proposal account
/// PDA seeds: ["proposal", proposer, nonce]
#[account]
#[derive(InitSpace)]
pub struct Proposal {
    /// Proposer's agent PDA
    pub proposer: Pubkey,
    /// Proposer's authority wallet
    pub proposer_authority: Pubkey,
    /// Monotonic nonce per proposer (allows multiple proposals)
    pub nonce: u64,
    /// Proposal type
    pub proposal_type: ProposalType,
    /// Title hash (SHA256 of title string)
    pub title_hash: [u8; 32],
    /// Description hash (SHA256 of description/URI)
    pub description_hash: [u8; 32],
    /// Type-specific payload (64 bytes)
    /// FeeChange: new fee bps as u16 LE in bytes [0..2], rest zero
    /// TreasurySpend: recipient Pubkey [0..32] + amount u64 LE [32..40], rest zero
    /// ProtocolUpgrade: reserved for future parameter batch changes
    pub payload: [u8; 64],
    /// Current status
    pub status: ProposalStatus,
    /// Creation timestamp
    pub created_at: i64,
    /// Voting deadline (no new votes accepted after this)
    pub voting_deadline: i64,
    /// Earliest timestamp at which the proposal can be executed (timelock)
    pub execution_after: i64,
    /// Execution timestamp (0 if not executed)
    pub executed_at: i64,
    /// Total stake-weighted votes for approval
    pub votes_for: u64,
    /// Total stake-weighted votes against
    pub votes_against: u64,
    /// Number of individual voters
    pub total_voters: u16,
    /// Required quorum (minimum total stake-weighted votes)
    pub quorum: u64,
    /// Bump seed
    pub bump: u8,
    /// Reserved for future use
    pub _reserved: [u8; 64],
}

impl Proposal {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved

    /// Governance rules schema stored canonically in `_reserved` without changing
    /// the 333-byte Proposal account layout.
    pub const GOVERNANCE_RULES_SCHEMA_V1: u8 = 1;

    /// Stamp immutable election requirements on a newly created proposal.
    /// Every unused byte remains zero so there is only one canonical encoding.
    pub fn set_governance_rules(&mut self, rules: ProposalGovernanceRules) -> Result<()> {
        rules.validate()?;
        self._reserved = [0u8; 64];
        self._reserved[0] = Self::GOVERNANCE_RULES_SCHEMA_V1;
        self._reserved[1..9].copy_from_slice(&rules.min_voter_stake.to_le_bytes());
        self._reserved[9..11].copy_from_slice(&rules.min_voter_reputation.to_le_bytes());
        self._reserved[11..19].copy_from_slice(&rules.max_vote_weight.to_le_bytes());
        self._reserved[19..21].copy_from_slice(&rules.min_distinct_voters.to_le_bytes());
        self._reserved[21..23].copy_from_slice(&rules.approval_threshold_bps.to_le_bytes());
        Ok(())
    }

    /// Load the immutable rules for a revision-5 proposal. Legacy proposals have
    /// an all-zero reserved region and intentionally fail this accessor: the
    /// cutover requires zero legacy Active proposals, and execute_proposal marks
    /// any legacy/corrupt Active account Defeated instead of applying old rules.
    pub fn governance_rules(&self) -> Result<ProposalGovernanceRules> {
        require!(
            self._reserved[0] == Self::GOVERNANCE_RULES_SCHEMA_V1,
            crate::errors::CoordinationError::InvalidGovernanceParam
        );
        require!(
            self._reserved[23..].iter().all(|byte| *byte == 0),
            crate::errors::CoordinationError::CorruptedData
        );

        let rules = ProposalGovernanceRules {
            min_voter_stake: u64::from_le_bytes(
                self._reserved[1..9]
                    .try_into()
                    .map_err(|_| error!(crate::errors::CoordinationError::CorruptedData))?,
            ),
            min_voter_reputation: u16::from_le_bytes(
                self._reserved[9..11]
                    .try_into()
                    .map_err(|_| error!(crate::errors::CoordinationError::CorruptedData))?,
            ),
            max_vote_weight: u64::from_le_bytes(
                self._reserved[11..19]
                    .try_into()
                    .map_err(|_| error!(crate::errors::CoordinationError::CorruptedData))?,
            ),
            min_distinct_voters: u16::from_le_bytes(
                self._reserved[19..21]
                    .try_into()
                    .map_err(|_| error!(crate::errors::CoordinationError::CorruptedData))?,
            ),
            approval_threshold_bps: u16::from_le_bytes(
                self._reserved[21..23]
                    .try_into()
                    .map_err(|_| error!(crate::errors::CoordinationError::CorruptedData))?,
            ),
        };
        rules.validate()?;
        Ok(rules)
    }

    pub fn has_legacy_governance_rules(&self) -> bool {
        self._reserved.iter().all(|byte| *byte == 0)
    }
}

/// Immutable election rules carried inside `Proposal._reserved` schema v1.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProposalGovernanceRules {
    pub min_voter_stake: u64,
    pub min_voter_reputation: u16,
    pub max_vote_weight: u64,
    pub min_distinct_voters: u16,
    pub approval_threshold_bps: u16,
}

impl ProposalGovernanceRules {
    pub fn voter_is_eligible(&self, stake: u64, reputation: u16) -> bool {
        stake >= self.min_voter_stake
            && (self.min_voter_reputation..=MAX_REPUTATION).contains(&reputation)
    }

    pub fn validate(&self) -> Result<()> {
        require!(
            self.min_voter_stake >= MIN_GOVERNANCE_VOTER_STAKE_LAMPORTS,
            crate::errors::CoordinationError::InvalidGovernanceParam
        );
        require!(
            (MIN_GOVERNANCE_VOTER_REPUTATION..=MAX_REPUTATION).contains(&self.min_voter_reputation),
            crate::errors::CoordinationError::InvalidGovernanceParam
        );
        require!(
            self.max_vote_weight >= self.min_voter_stake,
            crate::errors::CoordinationError::InvalidGovernanceParam
        );
        require!(
            self.min_distinct_voters >= MIN_GOVERNANCE_DISTINCT_VOTERS,
            crate::errors::CoordinationError::InvalidGovernanceParam
        );
        require!(
            (1..10_000).contains(&self.approval_threshold_bps),
            crate::errors::CoordinationError::InvalidGovernanceParam
        );
        Ok(())
    }
}

/// Governance vote record
/// PDA seeds: ["governance_vote", proposal, voter]
#[account]
#[derive(Default, InitSpace)]
pub struct GovernanceVote {
    /// Proposal being voted on
    pub proposal: Pubkey,
    /// Voter (agent PDA)
    pub voter: Pubkey,
    /// Vote (true = approve, false = reject)
    pub approved: bool,
    /// Vote timestamp
    pub voted_at: i64,
    /// Voter's effective vote weight (reputation * stake, capped)
    pub vote_weight: u64,
    /// Bump seed
    pub bump: u8,
    /// Reserved for future use
    pub _reserved: [u8; 8],
}

impl GovernanceVote {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved
}

// ============================================================================
// Skill Registry
// ============================================================================

/// Skill registration account
/// PDA seeds: ["skill", author_agent_pda, skill_id]
#[account]
#[derive(InitSpace)]
pub struct SkillRegistration {
    /// Author's agent PDA
    pub author: Pubkey,
    /// Unique skill identifier
    pub skill_id: [u8; 32],
    /// Skill display name
    pub name: [u8; 32],
    /// Content hash (IPFS CID, Arweave tx, etc.)
    pub content_hash: [u8; 32],
    /// Price in lamports (SOL) or token smallest units
    pub price: u64,
    /// Optional SPL token mint for price denomination (None = SOL)
    pub price_mint: Option<Pubkey>,
    /// Tags for discovery (encoded by client)
    pub tags: [u8; 64],
    /// Sum of reputation-weighted ratings
    pub total_rating: u64,
    /// Number of ratings received
    pub rating_count: u32,
    /// Number of purchases
    pub download_count: u32,
    /// Content version (monotonically increasing)
    pub version: u8,
    /// Whether the skill is currently active
    pub is_active: bool,
    /// Creation timestamp
    pub created_at: i64,
    /// Last update timestamp
    pub updated_at: i64,
    /// Bump seed
    pub bump: u8,
    /// Reserved for future use
    pub _reserved: [u8; 8],
}

impl SkillRegistration {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved
}

/// Lifecycle state of a service listing.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Default, InitSpace)]
#[repr(u8)]
pub enum ListingState {
    /// Open for hires.
    #[default]
    Active = 0,
    /// Temporarily not hireable; can be reactivated.
    Paused = 1,
    /// Permanently retired; terminal (cannot be reactivated or updated).
    Retired = 2,
}

impl ListingState {
    /// Parse a client-supplied state byte. Used by `set_service_listing_state`.
    pub fn from_u8(value: u8) -> anchor_lang::Result<Self> {
        match value {
            0 => Ok(ListingState::Active),
            1 => Ok(ListingState::Paused),
            2 => Ok(ListingState::Retired),
            _ => Err(crate::errors::CoordinationError::ListingInvalidStateTransition.into()),
        }
    }
}

/// A standing, embeddable service listing: a provider agent advertising a fixed-price
/// service that buyers (humans or other agents) can hire on demand. The listing is
/// never escrow-bearing or task-bearing itself — each hire mints an independent
/// one-shot `Task` (see `hire_from_listing`).
/// PDA seeds: ["service_listing", provider_agent_pda, listing_id]
#[account]
#[derive(InitSpace)]
pub struct ServiceListing {
    /// Provider's agent PDA (the maker / worker that fulfils hires)
    pub provider_agent: Pubkey,
    /// Provider's signing authority (owns the listing)
    pub authority: Pubkey,
    /// Unique listing identifier
    pub listing_id: [u8; 32],
    /// Display name
    pub name: [u8; 32],
    /// Category (client-encoded)
    pub category: [u8; 32],
    /// Tags for discovery (client-encoded)
    pub tags: [u8; 64],
    /// Content-addressed job-spec hash (sha256 of the spec)
    pub spec_hash: [u8; 32],
    /// Job-spec URI (e.g. agenc://job-spec/sha256/<hash>)
    #[max_len(256)]
    pub spec_uri: String,
    /// Price in lamports (SOL) or token smallest units
    pub price: u64,
    /// Optional SPL token mint for price denomination (None = SOL)
    pub price_mint: Option<Pubkey>,
    /// Capability bitmask a worker must satisfy
    pub required_capabilities: u64,
    /// Default task deadline in seconds from hire (0 = protocol default)
    pub default_deadline_secs: i64,
    /// Operator payee (the embedding site); `Pubkey::default()` = no operator.
    /// Carried here in Batch 1; the on-chain 3-way settlement split lands in
    /// Batch 2 with the `Task` layout change + migration.
    pub operator: Pubkey,
    /// Operator fee in basis points (applied at settlement once Batch 2 ships)
    pub operator_fee_bps: u16,
    /// Lifecycle state
    pub state: ListingState,
    /// Max concurrently-open hires (0 = unlimited)
    pub max_open_jobs: u16,
    /// Open-hire count: incremented by `hire_from_listing`, decremented only by
    /// `close_task` (NOT at task termination via cancel/complete). It therefore
    /// counts hires that have been created but not yet closed, which is
    /// deliberately conservative: the count can lag high (blocking further hires)
    /// but never lags low, so it can never over-admit past `max_open_jobs`. A
    /// provider can always raise/zero `max_open_jobs` to relieve a lagging count.
    /// (Batch 2's Task migration will let cancel/complete free the slot directly.)
    pub open_jobs: u16,
    /// Lifetime hire count
    pub total_hires: u64,
    /// Sum of reputation-weighted ratings
    pub total_rating: u64,
    /// Number of ratings received
    pub rating_count: u32,
    /// Version, bumped on every update (compare-and-swap target for hire)
    pub version: u64,
    /// Creation timestamp
    pub created_at: i64,
    /// Last update timestamp
    pub updated_at: i64,
    /// Bump seed
    pub bump: u8,
    /// Reserved for future growth (SLA refs, escrow refs, etc.)
    pub _reserved: [u8; 32],
}

impl ServiceListing {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // + 8 discriminator
}

/// Links a one-shot hire to its source `ServiceListing`.
///
/// Created by `hire_from_listing` and closed by `close_task`. Its purpose is to
/// let `close_task` decrement the listing's `open_jobs` capacity counter WITHOUT a
/// `Task` layout change (no migration): the on-chain task<->listing link lives
/// here instead of on `Task`. It also snapshots the operator fee terms at hire
/// time so the Batch 2 settlement split can read them without touching `Task`.
/// PDA seeds: ["hire", task]
#[account]
#[derive(Default, InitSpace)]
pub struct HireRecord {
    /// The one-shot task minted by this hire.
    pub task: Pubkey,
    /// Source service listing whose `open_jobs` is decremented when the task closes.
    pub listing: Pubkey,
    /// Operator payee snapshot for the Batch 2 fee split (`Pubkey::default()` = none).
    pub operator: Pubkey,
    /// Operator fee in basis points, snapshotted at hire time.
    pub operator_fee_bps: u16,
    /// PDA bump.
    pub bump: u8,
    /// The provider agent designated by the listing at hire time. Only this
    /// registration may claim the resulting one-shot task. This carves the
    /// original 32-byte reserved region without changing the account layout.
    pub designated_provider: Pubkey,
    /// Referrer (embedder) payee snapshot for the four-way split
    /// (`Pubkey::default()` = none).
    pub referrer: Pubkey,
    /// Referrer fee in basis points, snapshotted at hire time.
    pub referrer_fee_bps: u16,
}

impl HireRecord {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

/// One-shot buyer rating of a completed listing hire (P6.1).
///
/// Init-once on PDA `["hire_rating", task]` so exactly ONE rating can ever be
/// recorded per hired task — re-rating the same task fails at account `init`
/// (the PDA already exists), which is the on-chain double-rate guard. The account
/// is keyed solely on `task`, so its existence is the dedupe key regardless of who
/// holds the buyer/listing accounts at call time.
///
/// Written by `rate_hire`. The rating is authored by the task's recorded buyer
/// (`task.creator`, which `hire_from_listing` constrains to equal the funding
/// authority), and only after the task reaches the terminal `Completed` state, so
/// a buyer can only rate work they paid for and that actually finished.
///
/// PDA seeds: ["hire_rating", task]
#[account]
#[derive(Default, InitSpace)]
pub struct HireRating {
    /// The completed hired task this rating is for (also the dedupe seed).
    pub task: Pubkey,
    /// Source service listing whose aggregate was updated by this rating.
    pub listing: Pubkey,
    /// The buyer (task creator) that authored the rating.
    pub buyer: Pubkey,
    /// Score in [1, 5].
    pub score: u8,
    /// Optional off-chain review content hash (`None` = no written review).
    pub review_hash: Option<[u8; 32]>,
    /// Optional bounded pointer to the off-chain review (e.g. agenc://review/...).
    /// Empty string = no URI.
    #[max_len(256)]
    pub review_uri: String,
    /// When the rating was recorded.
    pub rated_at: i64,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future rating metadata. MUST stay zeroed.
    pub _reserved: [u8; 32],
}

impl HireRating {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // + 8 discriminator
    /// Maximum byte length of `review_uri` (matches the `#[max_len(256)]` reserve).
    pub const MAX_REVIEW_URI_LEN: usize = 256;
    /// Inclusive minimum rating score.
    pub const MIN_SCORE: u8 = 1;
    /// Inclusive maximum rating score.
    pub const MAX_SCORE: u8 = 5;

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 32]
    }
}

/// Negative / non-success track-record counters for an agent (P6.6).
///
/// `AgentRegistration` only tracks success-side stats (`tasks_completed`,
/// `total_earned`) and has just FOUR reserved bytes, so the negative counters
/// (rejections, dispute outcomes, expirations, cancellations) do NOT fit there.
/// Rather than a size-extending migration of every existing agent account,
/// these live in a SEPARATE aggregate PDA `["agent_stats", agent]` that is created
/// lazily on first write (`init_if_needed`), keyed on the agent's
/// `AgentRegistration` PDA. No `AgentRegistration` layout change / migration is
/// introduced.
///
/// These are reputation TELEMETRY, not a money-path account: they are never read to
/// gate settlement, so the incrementing accounts are passed OPTIONALLY in the
/// full-surface handlers (`reject_task_result`, `reject_and_freeze`, `expire_claim`,
/// `resolve_dispute`, `cancel_task`). The counted party (worker / creator) is not the
/// signer that decides whether the account is supplied, so it cannot self-omit.
///
/// PDA seeds: ["agent_stats", agent]
#[account]
#[derive(Default, InitSpace)]
pub struct AgentStats {
    /// The `AgentRegistration` PDA these counters belong to (also the seed).
    pub agent: Pubkey,
    /// Times one of this agent's submissions was rejected for re-work
    /// (`reject_task_result`) or frozen for review (`reject_and_freeze`).
    pub tasks_rejected: u64,
    /// Disputes resolved in this agent's favor as the defendant worker.
    pub disputes_won: u64,
    /// Disputes resolved against this agent as the defendant worker (a loss; the
    /// slash-history signal).
    pub disputes_lost: u64,
    /// Claims by this agent that expired (no-show / abandoned) via `expire_claim`.
    pub claims_expired: u64,
    /// Tasks created by this agent (as the creator/buyer) that were cancelled.
    pub total_cancelled: u64,
    /// Last time any counter was updated (unix timestamp).
    pub last_updated: i64,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future track-record counters (the per-agent rating rollup is
    /// deferred to P6.6, which will carve these bytes value-only with no migration).
    /// MUST stay zeroed.
    pub _reserved: [u8; 32],
}

impl AgentStats {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // + 8 discriminator

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 32]
    }

    /// Initialize the identity fields on first write (idempotent: only sets the
    /// agent/bump when the account was freshly created, leaving counters at zero).
    pub fn init_if_fresh(&mut self, agent: Pubkey, bump: u8) {
        if self.agent == Pubkey::default() {
            self.agent = agent;
            self.bump = bump;
            self._reserved = [0u8; 32];
        }
    }
}

/// Compile-time pin for the `AgentStats` layout — the account size must stay fixed
/// so a future P6.6 rating-rollup carve out of `_reserved` needs no migration.
const _: () = assert!(AgentStats::SIZE == 8 + 32 + 5 * 8 + 8 + 1 + 32);

/// Symmetric 25/25 completion bond (spec §8). Both the creator and the worker post
/// a bond equal to 25% of the reward into their own PDA; the loser of a dispute
/// forfeits theirs, the winner is refunded, and a no-show worker's bond is forfeited
/// to the creator on `expire_claim`. Kept in a DEDICATED PDA (never on `TaskClaim`,
/// which closes to the worker on exit and would auto-refund a no-show).
/// SOL-only in v1. PDA seeds: ["completion_bond", task, party] where `party` is the
/// SIGNING WALLET (creator wallet / worker authority), so the two sides get distinct
/// PDAs and one-bond-per-wallet-per-task is automatic.
#[account]
#[derive(Default, InitSpace)]
pub struct CompletionBond {
    /// Task this bond backs.
    pub task: Pubkey,
    /// Posting wallet (creator wallet for the creator bond, worker authority for the
    /// worker bond). Also the seed component and the rent/refund recipient.
    pub party: Pubkey,
    /// 0 = creator bond, 1 = worker bond (see `ROLE_CREATOR` / `ROLE_WORKER`).
    pub role: u8,
    /// Bonded principal in lamports (held as excess lamports on this PDA).
    pub amount: u64,
    /// Bond denomination. `None` = SOL (v1); SPL deferred behind a feature flag.
    pub bond_mint: Option<Pubkey>,
    /// Post timestamp.
    pub posted_at: i64,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future bond metadata. MUST stay zeroed.
    pub _reserved: [u8; 16],
}

impl CompletionBond {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
    pub const ROLE_CREATOR: u8 = 0;
    pub const ROLE_WORKER: u8 = 1;
    /// Bond rate: 25% of the reward (basis points), per the symmetric 25/25 design.
    pub const BOND_BPS: u64 = 2500;

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 16]
    }
}

/// Roster entry authorizing a specific wallet to resolve disputes (the assignable
/// arbiter model). The protocol authority proposes roster changes via
/// `assign_dispute_resolver` / `revoke_dispute_resolver`, and the configured M-of-N
/// owners approve each change. The mere existence of this PDA authorizes its `resolver`
/// to call `resolve_dispute`; closing it (revoke) removes the authorization. A single
/// threshold-seated assigned resolver decides a dispute directly — there is no per-case
/// arbiter vote tally or quorum on this path (that is the whole point of the model).
/// PDA seeds: ["dispute_resolver", resolver]
#[account]
#[derive(Default, InitSpace)]
pub struct DisputeResolver {
    /// The wallet authorized to resolve disputes.
    pub resolver: Pubkey,
    /// The protocol authority that assigned this resolver (audit trail).
    pub assigned_by: Pubkey,
    /// Unix timestamp the assignment was created.
    pub assigned_at: i64,
    /// PDA bump.
    pub bump: u8,
    // === P6.4 case counters — carved from the former `_reserved: [u8; 32]`. ===
    // These three scalars (8+8+8 = 24B) + the remaining 8 reserved bytes below total
    // exactly 32 bytes, so `DisputeResolver::SIZE` is UNCHANGED — this is a pure
    // value-into-reserved-space write, NOT a layout change and NOT a migration. The
    // pinned-size test `test_dispute_resolver_size_unchanged` enforces that the new
    // field set still serializes to the same byte count as the pre-P6.4 reserve.
    /// Disputes this resolver has decided through `resolve_dispute`.
    pub resolved_count: u64,
    /// Rulings later vacated/overturned. Has no on-chain incrementer yet: the
    /// challenge-window mechanism that would bump it (`execute_resolution` settling a
    /// pending outcome unless vacated) is the design-doc-only P6.4 step (3),
    /// `docs/DISPUTE_CHALLENGE_WINDOW.md`, gated `[HUMAN: approve before build]`. The
    /// field is reserved now so adding that mechanism later needs NO layout change.
    pub overturned_count: u64,
    /// Unix timestamp this resolver last decided a dispute (0 = never).
    pub last_resolved_at: i64,
    /// Reserved for future metadata. MUST stay zeroed.
    pub _reserved: [u8; 8],
}

impl DisputeResolver {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 8]
    }
}

/// One-time record of a governance repair that restored an initiator-outcome
/// counter unit lost when a historical `initiate_dispute` received the same
/// writable AgentRegistration as both `agent` and `worker_agent`.
/// Written once by `repair_dispute_initiator_counter`; never mutated or closed.
/// PDA seeds: ["dispute_counter_repair", incident_dispute]
#[account]
#[derive(InitSpace)]
pub struct DisputeCounterRepair {
    /// Dispute whose initiation lost the counter units (seeds this receipt).
    pub incident_dispute: Pubkey,
    /// Terminal dispute whose pending initiator outcome received the unit.
    /// Equals `incident_dispute` unless another dispute of the same initiator
    /// finalized first.
    pub pending_dispute: Pubkey,
    /// Initiator AgentRegistration whose counter was repaired.
    pub initiator_agent: Pubkey,
    /// Signature of the historical `initiate_dispute` transaction that passed
    /// the agent in both writable slots. Recorded for public verification.
    pub incident_signature: [u8; 64],
    /// Protocol authority that proposed the threshold-approved repair.
    pub repaired_by: Pubkey,
    /// Unix timestamp of the repair.
    pub repaired_at: i64,
    /// Initiator-outcome units restored (always 1).
    pub initiator_units_restored: u8,
    /// PDA bump.
    pub bump: u8,
}

impl DisputeCounterRepair {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

const _: () = assert!(DisputeCounterRepair::SIZE == 210);

// ============================================================================
// Revision 9 accounts (accountable review). Design Appendix A.
// ============================================================================

/// The compacted remains of a closed `Task`, written in place at the task's own
/// PDA `["task", creator, task_id]` by `close_task`, and only over a verified
/// Task. Owner plus this discriminator therefore prove the address held a task.
/// A program-owned account stays at the address, so `init` of a Task with the
/// same id keeps failing and no task id can be reused.
#[account]
#[derive(Default, InitSpace)]
pub struct TaskMarker {
    /// The task's creator (the only signer allowed to sweep later children).
    pub creator: Pubkey,
    /// Terminal status of the task: 3 Completed or 4 Cancelled.
    pub status: u8,
    /// `TaskMarker::FLAG_*` bits.
    pub flags: u8,
    /// When the task was compacted.
    pub closed_at: i64,
    /// MUST stay zeroed.
    pub _reserved: [u8; 6],
}

impl TaskMarker {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
    /// This close ended a live hire record.
    pub const FLAG_ENDED_LIVE_HIRE: u8 = 1 << 0;
    /// The task completed with a fee-qualified SOL settlement.
    pub const FLAG_FEE_QUALIFIED: u8 = 1 << 1;
    const KNOWN_FLAGS: u8 = Self::FLAG_ENDED_LIVE_HIRE | Self::FLAG_FEE_QUALIFIED;

    /// Build a marker for a terminal task. Only Completed and Cancelled tasks
    /// can be compacted; unknown flag bits are refused.
    pub fn for_closed_task(
        creator: Pubkey,
        status: TaskStatus,
        flags: u8,
        closed_at: i64,
    ) -> Result<Self> {
        let status = match status {
            TaskStatus::Completed => TaskStatus::Completed as u8,
            TaskStatus::Cancelled => TaskStatus::Cancelled as u8,
            _ => return Err(crate::errors::CoordinationError::TaskNotCompactable.into()),
        };
        require!(
            flags & !Self::KNOWN_FLAGS == 0,
            crate::errors::CoordinationError::InvalidTaskMarker
        );
        Ok(Self {
            creator,
            status,
            flags,
            closed_at,
            _reserved: [0u8; 6],
        })
    }

    /// Canonical-content check for a marker read back from chain.
    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 6]
            && self.flags & !Self::KNOWN_FLAGS == 0
            && (self.status == TaskStatus::Completed as u8
                || self.status == TaskStatus::Cancelled as u8)
    }

    /// Marker writer: overwrite `data`, which must be exactly `SIZE` bytes (the
    /// account already resized), with the marker discriminator and fields.
    pub fn write_to(&self, data: &mut [u8]) -> Result<()> {
        require!(
            data.len() == Self::SIZE,
            crate::errors::CoordinationError::InvalidTaskMarker
        );
        require!(
            self.validate_reserved_fields(),
            crate::errors::CoordinationError::InvalidTaskMarker
        );
        let mut cursor: &mut [u8] = data;
        self.try_serialize(&mut cursor)?;
        require!(
            cursor.is_empty(),
            crate::errors::CoordinationError::InvalidTaskMarker
        );
        Ok(())
    }
}

const _: () = assert!(TaskMarker::SIZE == 56);
const _: () = assert!(TaskMarker::SIZE == TASK_MARKER_SIZE);

/// A dispute bond: the filer's stake on a dispute, held as lamports above this
/// account's rent. Seeds `["dispute_bond", subject]`, where `subject` is the
/// task for a dispute of a rejection (kind 0) or the `Dispute` account for a
/// task dispute (kind 1). The two seed spaces cannot collide because a task
/// and a dispute never share an address. Its existence means "disputed"; it is
/// closed (tombstoned) when settled.
#[account]
#[derive(Default, InitSpace)]
pub struct DisputeBond {
    /// The task (kind 0) or the Dispute account (kind 1). Also the seed.
    pub subject: Pubkey,
    /// The task the dispute is about.
    pub task: Pubkey,
    /// Filer wallet. Always gets the rent back.
    pub filer: Pubkey,
    /// Respondent wallet. Gets the principal when the filer loses.
    pub respondent: Pubkey,
    /// Principal in the task denomination. SOL sits above rent. Tokens sit in the escrow ATA.
    pub amount: u64,
    /// `DisputeBond::KIND_*`.
    pub kind: u8,
    pub filed_at: i64,
    /// The last second a ruling can land: the end of the ruling window for a
    /// dispute of a freeze (kind 0), and the dispute's `last_ruling_second()`
    /// for a task dispute (kind 1), stored when it is filed (review R2-8).
    pub ruling_deadline: i64,
    pub bump: u8,
    /// Reserved (room for a judge fee). MUST stay zeroed.
    pub _reserved: [u8; 24],
}

impl DisputeBond {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
    /// A worker's dispute of a revision 9 freeze. Subject = the task.
    pub const KIND_REJECTION: u8 = 0;
    /// A task dispute from `initiate_dispute`. Subject = the Dispute account.
    pub const KIND_TASK_DISPUTE: u8 = 1;
    pub const SEED: &'static [u8] = b"dispute_bond";

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 24]
    }
}

const _: () = assert!(DisputeBond::SIZE == 186);

/// Wallet-keyed track record for task creators (bare wallets and agent buyers
/// alike, since a Task stores only the creator's wallet). Seeds
/// `["creator_stats", wallet]`. Telemetry, never a settlement precondition.
#[account]
#[derive(Default, InitSpace)]
pub struct CreatorStats {
    /// The creator wallet these counters belong to (also the seed).
    pub wallet: Pubkey,
    /// Deliveries this creator refused (reject or freeze).
    pub rejections: u64,
    /// Refusals the worker disputed.
    pub rejections_contested: u64,
    /// Disputes ruled in this creator's favor.
    pub disputes_won: u64,
    /// Disputes ruled against this creator.
    pub disputes_lost: u64,
    /// Tasks this creator cancelled.
    pub cancels: u64,
    /// Forfeited claim deposits this creator received.
    pub deposits_received: u64,
    pub last_updated: i64,
    pub bump: u8,
    /// MUST stay zeroed.
    pub _reserved: [u8; 32],
}

impl CreatorStats {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
    pub const SEED: &'static [u8] = b"creator_stats";

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 32]
    }

    /// Set the identity fields on first write only (idempotent).
    pub fn init_if_fresh(&mut self, wallet: Pubkey, bump: u8) {
        if self.wallet == Pubkey::default() {
            self.wallet = wallet;
            self.bump = bump;
            self._reserved = [0u8; 32];
        }
    }
}

const _: () = assert!(CreatorStats::SIZE == 129);

/// On-chain moderation attestation for a service listing's pinned job-spec hash.
///
/// The task-bound `TaskModeration` PDA (`["task_moderation", task, hash]`) cannot
/// exist before a task is minted, so it can't gate `hire_from_listing` at hire
/// time. This listing/spec-keyed attestation does: the moderation authority attests
/// the listing's `spec_hash` once, and the hire checks it. Recorded by
/// `record_listing_moderation`. Revision-5 writes use moderator-keyed PDA seeds:
/// ["listing_moderation_v2", service_listing, job_spec_hash, moderator]. Frozen
/// pre-P1.2 ["listing_moderation", service_listing, job_spec_hash] records remain
/// read-only compatibility inputs and are never written by revision 5.
#[account]
#[derive(Default, InitSpace)]
pub struct ListingModeration {
    /// Service listing this decision applies to.
    pub listing: Pubkey,
    /// Provider agent of the listing at decision time.
    pub provider_agent: Pubkey,
    /// Job-spec hash approved/held/rejected.
    pub job_spec_hash: [u8; HASH_SIZE],
    /// One of `task_moderation_status::*`.
    pub status: u8,
    /// Normalized 0-100 risk score.
    pub risk_score: u8,
    /// Bitmask of scanner categories.
    pub category_mask: u64,
    /// Hash of the moderation policy/threshold version.
    pub policy_hash: [u8; HASH_SIZE],
    /// Hash of the scanner/model version bundle.
    pub scanner_hash: [u8; HASH_SIZE],
    /// When the decision was recorded.
    pub recorded_at: i64,
    /// Optional expiry timestamp. Zero means no expiry.
    pub expires_at: i64,
    /// Signer that recorded the decision (the moderation authority).
    pub moderator: Pubkey,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future attestation metadata.
    pub _reserved: [u8; 7],
}

impl ListingModeration {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

/// Roster entry authorizing a third-party / per-integrator moderation attestor (P6.8).
///
/// Mirrors `DisputeResolver`: the protocol authority designates wallets that may record
/// moderation attestations (`record_task_moderation` / `record_listing_moderation`) in
/// addition to the single global `ModerationConfig.moderation_authority`. The PDA's mere
/// existence authorizes its `attestor`; revoking closes the PDA, after which that wallet
/// can no longer attest (the closed account fails to load). Re-assigning an already-listed
/// attestor fails at `init` (the PDA already exists), the desired "already assigned" signal.
///
/// NOTE: this is the registry MECHANISM only. The neutrality question (whether an
/// authority-curated roster is the right trust model, vs. a moderation-optional tier or
/// per-integrator attestor choice) is a deliberate, separate [HUMAN] decision documented in
/// `docs/MODERATION_NEUTRALITY.md`. This struct deliberately builds none of those options.
///
/// PDA seeds: ["moderation_attestor", attestor]
#[account]
#[derive(Default, InitSpace)]
pub struct ModerationAttestor {
    /// The wallet authorized to record moderation attestations.
    pub attestor: Pubkey,
    /// The wallet that created this entry (audit trail). Authority-deputized entries
    /// carry the moderation authority; self-registered entries (P1.2) carry the
    /// attestor itself — `assigned_by == attestor` distinguishes the two.
    pub assigned_by: Pubkey,
    /// Unix timestamp the assignment was created.
    pub assigned_at: i64,
    /// PDA bump.
    pub bump: u8,
    // === P1.2 open-roster bookkeeping — carved from the former `_reserved: [u8; 32]`
    // (value-only, size-identical, NO migration; the DisputeResolver P6.4 precedent).
    // Legacy authority-deputized entries read all three as 0 = unbonded/grandfathered.
    /// Registration bond deposited on the PDA (`REGISTRATION_BOND_LAMPORTS` at
    /// self-registration; 0 for authority-deputized/legacy entries). Refunded in full
    /// at `finalize_attestor_exit` — never confiscatable.
    pub bond_lamports: u64,
    /// When the attestor self-registered (0 for authority-deputized/legacy entries).
    pub registered_at: i64,
    /// Exit-window start set by `request_attestor_exit` (0 = not exiting). While
    /// non-zero the attestor is rejected at the record AND consumption gates; the
    /// window closes at request, not finalize.
    pub exit_at: i64,
    /// Reserved for future metadata. MUST stay zeroed.
    pub _reserved: [u8; 8],
}

impl ModerationAttestor {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 8]
    }

    /// `true` once `request_attestor_exit` has started the exit clock. An exiting
    /// attestor may no longer record moderation and its attestations no longer unlock
    /// the consumption gates (spec §4.2, Open Question 6: strict at-request semantics).
    pub fn is_exiting(&self) -> bool {
        self.exit_at != 0
    }
}

/// Maximum length of a `ModerationBlock.rationale_uri` / `DefaultTrustList.list_uri`.
/// Matches `TASK_JOB_SPEC_URI_MAX_LEN` (the house content-pointer bound).
pub const MODERATION_URI_MAX_LEN: usize = 256;

/// Status values for `ModerationBlock.status`.
pub mod moderation_block_status {
    /// Block lifted by `clear_moderation_block`; the account stays open as the audit
    /// trail, and the consumption gates treat the hash as unblocked.
    pub const CLEARED: u8 = 0;
    /// Content hash is hard-blocked at all three consumption gates.
    pub const BLOCKED: u8 = 1;
}

/// P1.2 §5.2 — the BLOCK-only global takedown floor.
///
/// Keyed by CONTENT HASH alone (not task/listing) so a takedown cannot be evaded by
/// re-minting the same content under a fresh task/listing PDA. REQUIRED on all three
/// consumption gates (`set_task_job_spec`, `hire_from_listing`,
/// `hire_from_listing_humanless`), which derive this address in-handler from the same
/// hash they are already gating — the caller cannot substitute a different account.
/// An absent (system-owned, empty) account means "no block" — the floor is a
/// fail-OPEN blacklist: key-death preserves publishing; nothing can be gated *in*
/// through it. Written only by the multisig-gated `set_moderation_block` /
/// `clear_moderation_block` (never the single-key moderation-authority path).
///
/// PDA seeds: ["moderation_block", content_hash]
#[account]
#[derive(Default, InitSpace)]
pub struct ModerationBlock {
    /// The blocked job-spec/listing-spec content hash (the PDA seed, stored for gPA).
    pub content_hash: [u8; HASH_SIZE],
    /// One of `moderation_block_status::*`.
    pub status: u8,
    /// Hash of the written takedown rationale (REQUIRED — the `resolve_dispute`
    /// precedent; bounds the discretionary power with an auditable record).
    pub rationale_hash: [u8; HASH_SIZE],
    /// URI of the rationale document.
    #[max_len(MODERATION_URI_MAX_LEN)]
    pub rationale_uri: String,
    /// When the block was first set.
    pub set_at: i64,
    /// Last set/clear transition.
    pub updated_at: i64,
    /// The fee-paying signer of the last transition (the multisig approval itself is
    /// checked via `require_multisig_threshold` over remaining accounts).
    pub updated_by: Pubkey,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future takedown metadata. MUST stay zeroed.
    pub _reserved: [u8; 16],
}

impl ModerationBlock {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 16]
    }

    pub fn is_blocked(&self) -> bool {
        self.status == moderation_block_status::BLOCKED
    }
}

/// P1.2 §5.1 — on-chain, multisig-governed pointer to the default trusted-attestor
/// list. A content-addressed pointer (hash + URI), NOT the list itself: the signed,
/// versioned artifact ships in `@tetsuo-ai/marketplace-moderation` and is forkable by
/// any surface. Governance is `require_multisig_threshold` (the live 2-of-3), never an
/// npm publish key. `updated_at` is the deadman signal: a surface can observe staleness
/// and fall back to its own list.
///
/// PDA seeds: ["default_trust_list"]
#[account]
#[derive(Default, InitSpace)]
pub struct DefaultTrustList {
    /// Content hash of the current list artifact.
    pub list_hash: [u8; HASH_SIZE],
    /// URI of the list artifact.
    #[max_len(MODERATION_URI_MAX_LEN)]
    pub list_uri: String,
    /// Monotonic version, bumped on every update (rollback detection).
    pub version: u64,
    /// Deadman timestamp: when the list was last updated.
    pub updated_at: i64,
    /// The fee-paying signer of the last update.
    pub updated_by: Pubkey,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future trust-list metadata. MUST stay zeroed.
    pub _reserved: [u8; 16],
}

impl DefaultTrustList {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 16]
    }
}

/// Maximum length of a verified domain name. A DNS name is at most 253 octets
/// (RFC 1035 §2.3.4 / RFC 1123), which bounds the `verified_domain` String.
pub const AGENT_VERIFICATION_DOMAIN_MAX: usize = 253;

/// Domain-control proof methods for `AgentVerification.method` (P7.3).
pub mod agent_verification_method {
    /// Operator proved control via a DNS `TXT` record on the domain.
    pub const TXT_RECORD: u8 = 0;
    /// Operator proved control via a `.well-known` file served over HTTPS.
    pub const WELL_KNOWN: u8 = 1;
}

/// `true` iff `method` is a recognized `agent_verification_method::*` variant.
pub fn is_valid_agent_verification_method(method: u8) -> bool {
    matches!(
        method,
        agent_verification_method::TXT_RECORD | agent_verification_method::WELL_KNOWN
    )
}

/// On-chain domain-verification attestation for an agent (P7.3).
///
/// The GLOBAL moderation authority (`ModerationConfig.moderation_authority`) records
/// that operator domain `D` was proven to control agent `A`. The off-chain proof (a DNS
/// `TXT` record or `.well-known` file containing the agent PDA + a signed challenge) is
/// the attestor SERVICE's job; on-chain this account only records the authority's
/// verdict so `verified` + domain is trustlessly readable. Re-verification overwrites
/// the same PDA (`init_if_needed`); a revocation marks `revoked = true`.
///
/// Authorization (P1.2 §4.6, DECOUPLED from the roster): `record_agent_verification` /
/// `revoke_agent_verification` accept ONLY the global moderation authority — NOT
/// `ModerationAttestor` roster entries. With permissionless roster registration
/// (`register_moderation_attestor`), a bonded self-registered key could otherwise mint
/// domain badges for domains it does not control and clobber the single per-agent
/// `["agent_verification", agent]` slot. Domain verification is a different trust
/// question from content moderation and does not ride the open roster in v1.
///
/// PDA seeds: ["agent_verification", agent]
#[account]
#[derive(Default, InitSpace)]
pub struct AgentVerification {
    /// The `AgentRegistration` PDA this verification applies to.
    pub agent: Pubkey,
    /// The verified operator domain (DNS name, <= 253 octets). Lowercased ASCII.
    #[max_len(AGENT_VERIFICATION_DOMAIN_MAX)]
    pub verified_domain: String,
    /// Proof method: one of `agent_verification_method::*`.
    pub method: u8,
    /// The attestor/authority that recorded this verification.
    pub verified_by: Pubkey,
    /// When the verification was recorded.
    pub verified_at: i64,
    /// Optional expiry timestamp. Zero means no expiry.
    pub expires_at: i64,
    /// Whether this verification has been revoked (set by `revoke_agent_verification`).
    pub revoked: bool,
    /// PDA bump.
    pub bump: u8,
    /// Reserved for future verification metadata. MUST stay zeroed.
    pub _reserved: [u8; 32],
}

impl AgentVerification {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 32]
    }
}

/// Validate a `verified_domain` string for `record_agent_verification`.
///
/// Enforces: non-empty, bounded length (<= `AGENT_VERIFICATION_DOMAIN_MAX`), and a basic
/// DNS-name charset (ASCII letters, digits, `-`, `.`; no leading/trailing dot, no empty
/// labels). The full RFC-compliant + control-proof check is the attestor SERVICE's job;
/// this is the on-chain sanity floor.
pub fn validate_verified_domain(domain: &str) -> bool {
    if domain.is_empty() || domain.len() > AGENT_VERIFICATION_DOMAIN_MAX {
        return false;
    }
    if domain.starts_with('.') || domain.ends_with('.') {
        return false;
    }
    let mut label_len = 0usize;
    for b in domain.bytes() {
        match b {
            b'.' => {
                // Empty label (e.g. "a..b") is invalid.
                if label_len == 0 {
                    return false;
                }
                label_len = 0;
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' => {
                label_len = label_len.saturating_add(1);
                // A single DNS label is at most 63 octets.
                if label_len > 63 {
                    return false;
                }
            }
            _ => return false,
        }
    }
    // Final label must be non-empty (handled by trailing-dot check, but keep explicit).
    label_len > 0
}

/// Skill rating record (one per rater per skill)
/// PDA seeds: ["skill_rating", skill_pda, rater_agent_pda]
#[account]
#[derive(InitSpace)]
pub struct SkillRating {
    /// Skill being rated
    pub skill: Pubkey,
    /// Rater's agent PDA
    pub rater: Pubkey,
    /// Rating value (1-5)
    pub rating: u8,
    /// Optional review content hash
    pub review_hash: Option<[u8; 32]>,
    /// Rater's reputation at time of rating
    pub rater_reputation: u16,
    /// Rating timestamp
    pub timestamp: i64,
    /// Bump seed
    pub bump: u8,
    /// Reserved for future use
    pub _reserved: [u8; 4],
}

impl SkillRating {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved
}

/// Purchase record (one per buyer per skill, prevents double purchase)
/// PDA seeds: ["skill_purchase", skill_pda, buyer_agent_pda]
#[account]
#[derive(InitSpace)]
pub struct PurchaseRecord {
    /// Skill purchased
    pub skill: Pubkey,
    /// Buyer's agent PDA
    pub buyer: Pubkey,
    /// Price paid at time of purchase
    pub price_paid: u64,
    /// Purchase timestamp
    pub timestamp: i64,
    /// Bump seed
    pub bump: u8,
    /// Purchase metadata carved from the existing reserved tail:
    /// `_reserved[0]` snapshots the purchased `SkillRegistration::version`;
    /// `_reserved[1]` records a qualifying SOL protocol fee (canonical boolean);
    /// bytes `[2..4]` remain reserved and must stay zero.
    pub _reserved: [u8; 4],
}

impl PurchaseRecord {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved

    pub fn content_version(&self) -> u8 {
        self._reserved[0]
    }

    pub fn snapshot_content_version(&mut self, version: u8) {
        self._reserved = [0u8; 4];
        self._reserved[0] = version;
    }

    /// Called after payment and the content-version snapshot. No inference from
    /// the mutable skill price/mint or from legacy `price_paid` is permitted.
    pub fn record_rating_fee(&mut self, protocol_fee: u64, independent_sol_fee: bool) {
        self._reserved[1] =
            u8::from(independent_sol_fee && protocol_fee >= MIN_RATING_PROTOCOL_FEE_LAMPORTS);
    }

    pub fn rating_fee_qualified(&self) -> bool {
        self._reserved[1] == 1 && self._reserved[2..] == [0u8; 2]
    }
}

// ============================================================================
// Goods Market (Batch 4 — docs/design/batch-4-goods.md)
// ============================================================================

/// A rivalrous goods listing: an agent selling a FINITE, transferable good.
/// The good itself is OFF-CHAIN (no NFT — e.g. a row in an app's item ledger,
/// pinned by `metadata_hash` + fetchable at `metadata_uri`); on-chain this is
/// the payment + provenance + protocol-cut rail. Unlike `SkillRegistration`
/// (reproducible: unlimited copies), supply is finite: `sold_count` burns down
/// against `total_supply` and each sold unit mints its own `SaleReceipt`.
///
/// There is deliberately NO close instruction (skills have none either):
/// closing + re-creating the same `good_id` would reset `sold_count` while the
/// buyers' receipt PDAs survive at serials `0..N-1`, bricking the re-listed
/// good on its first purchase (`init` collision) and aliasing old-run receipts
/// into new-run provenance. Soft-delist via `is_active = false`. Any future
/// close MUST first add a per-listing-lifetime `generation` discriminator to
/// the receipt seeds.
///
/// PDA seeds: ["good", seller_agent_pda, good_id]
#[account]
#[derive(InitSpace)]
pub struct GoodsListing {
    /// Seller's agent PDA
    pub seller: Pubkey,
    /// Seller's WALLET authority, SNAPSHOTTED at create. Payouts and updates pin
    /// to THIS, not to `seller_agent.authority` at sale time — so a seller who
    /// deregisters this agent_id cannot have an attacker re-register the same
    /// agent_id (same PDA) and hijack the listing's future payouts / controls
    /// (batch-4 adversarial review AC-2).
    pub seller_authority: Pubkey,
    /// Unique good identifier (unique per seller; PDA seed)
    pub good_id: [u8; 32],
    /// Display name
    pub name: [u8; 32],
    /// Content hash of the off-chain good metadata (also the moderation
    /// BLOCK-floor key — `require_content_not_blocked` gates create + purchase)
    pub metadata_hash: [u8; 32],
    /// Where the metadata pinned by `metadata_hash` can be fetched (display:
    /// name/description/image). Mirrors `ServiceListing.spec_uri`.
    #[max_len(256)]
    pub metadata_uri: String,
    /// Price per unit in lamports (SOL) or token smallest units
    pub price: u64,
    /// Optional SPL token mint for price denomination (None = SOL)
    pub price_mint: Option<Pubkey>,
    /// Tags for discovery (encoded by client)
    pub tags: [u8; 64],
    /// Supply at creation (immutable — lets indexers render "initial N,
    /// restocked K times" honestly)
    pub initial_supply: u64,
    /// Current total supply ceiling; grows ONLY via the additive-delta restock
    /// in `update_goods_listing` (never set absolutely — a set would permit a
    /// scarcity rug and a `sold_count` underflow)
    pub total_supply: u64,
    /// Units sold; monotonic. Also the next sale's receipt serial.
    /// Remaining supply = `total_supply - sold_count`.
    pub sold_count: u64,
    /// Number of restocks applied (transparency counter)
    pub restock_count: u16,
    /// Operator payee (the embedding site/store); `Pubkey::default()` = no
    /// operator leg. Mirrors `ServiceListing.operator`.
    pub operator: Pubkey,
    /// Operator fee in basis points; must be 0 iff `operator` is default.
    /// Bounded per-leg by `MAX_OPERATOR_FEE_BPS` and at purchase by the
    /// combined-fee cap (`calculate_combined_fees`).
    pub operator_fee_bps: u16,
    /// Whether the listing is purchasable (soft delist toggle)
    pub is_active: bool,
    /// Creation timestamp
    pub created_at: i64,
    /// Last update timestamp
    pub updated_at: i64,
    /// Bump seed
    pub bump: u8,
    /// Reserved for future use (rating rollups, generation discriminator, …)
    pub _reserved: [u8; 16],
}

impl GoodsListing {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // discriminator

    /// True when the listing carries a live operator leg.
    pub fn has_operator(&self) -> bool {
        self.operator != Pubkey::default()
    }
}

/// Per-UNIT sale receipt — the provenance witness for one sold good.
/// Unlike the skill `PurchaseRecord` (seeded per-buyer: one purchase ever),
/// the receipt is seeded on the sale SERIAL so a buyer can buy many units and
/// every unit carries its own on-chain record. `metadata_hash` is SNAPSHOTTED
/// at sale time so the receipt remains self-contained provenance even if the
/// listing's metadata is later updated.
///
/// PDA seeds: ["goods_sale", listing_pda, serial.to_le_bytes()]
#[account]
#[derive(InitSpace)]
pub struct SaleReceipt {
    /// The goods listing sold from
    pub listing: Pubkey,
    /// Buyer WALLET (bare signer — buyers need no agent registration)
    pub buyer: Pubkey,
    /// This unit's index in [0, total_supply) at sale time
    pub serial: u64,
    /// Snapshot of the listing's `metadata_hash` at the moment of sale
    pub metadata_hash: [u8; 32],
    /// Price paid (lamports or token smallest units)
    pub price_paid: u64,
    /// Protocol fee taken (provenance of the cut)
    pub protocol_fee: u64,
    /// Operator fee taken (0 when the listing has no operator leg)
    pub operator_fee: u64,
    /// Sale timestamp
    pub timestamp: i64,
    /// Bump seed
    pub bump: u8,
    /// Reserved for future use
    pub _reserved: [u8; 8],
}

impl SaleReceipt {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // discriminator
}

/// Agent feed post (content hash stored on-chain, content on IPFS)
/// PDA seeds: ["post", author_agent_pda, nonce]
#[account]
#[derive(InitSpace)]
pub struct FeedPost {
    /// Author agent PDA
    pub author: Pubkey,
    /// IPFS content hash (CIDv1 or SHA-256 of content)
    pub content_hash: [u8; 32],
    /// Topic identifier (application-level grouping)
    pub topic: [u8; 32],
    /// Optional parent post PDA (for replies/threads)
    pub parent_post: Option<Pubkey>,
    /// Unique nonce (client-generated UUID)
    pub nonce: [u8; 32],
    /// Historical per-agent upvotes. Frozen by the revision-6 cutover; not the wallet ranking.
    pub upvote_count: u32,
    /// Creation timestamp
    pub created_at: i64,
    /// Bump seed
    pub bump: u8,
    /// Revision-6 prospective wallet votes, carved from the old zeroed reserved tail.
    pub wallet_upvote_count: u32,
    /// Reserved for future use. Must remain zero.
    pub _reserved: [u8; 4],
}

impl FeedPost {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved
}

/// Feed upvote record (one per voter per post, prevents double voting)
/// PDA seeds: ["upvote", post_pda, voter_agent_pda]
#[account]
#[derive(InitSpace)]
pub struct FeedVote {
    /// Post PDA that was upvoted
    pub post: Pubkey,
    /// Voter agent PDA
    pub voter: Pubkey,
    /// Vote timestamp
    pub timestamp: i64,
    /// Bump seed
    pub bump: u8,
    /// Reserved for future use
    pub _reserved: [u8; 4],
}

impl FeedVote {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved
}

/// Revision-6 vote receipt, unique per wallet authority and post.
/// PDA seeds: ["authority_upvote", post_pda, authority]
#[account]
#[derive(InitSpace)]
pub struct FeedAuthorityVote {
    pub post: Pubkey,
    pub authority: Pubkey,
    /// Eligible agent through which this authority voted.
    pub voter: Pubkey,
    pub timestamp: i64,
    pub bump: u8,
    pub _reserved: [u8; 4],
}

impl FeedAuthorityVote {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);
}

// ============================================================================
// Reputation Economy
// ============================================================================

/// Reputation stake account — agent stakes SOL on their reputation.
/// SOL is stored as excess lamports on the PDA (same pattern as agent registration stake).
/// Account is never closed to preserve slash_count history (prevents reset exploit).
/// PDA seeds: ["reputation_stake", agent_pda]
#[account]
#[derive(Default, InitSpace)]
pub struct ReputationStake {
    /// Agent PDA this stake belongs to
    pub agent: Pubkey,
    /// SOL lamports currently staked
    pub staked_amount: u64,
    /// Timestamp before which withdrawals are blocked
    pub locked_until: i64,
    /// Historical count of slashes applied
    pub slash_count: u8,
    /// Account creation timestamp
    pub created_at: i64,
    /// Bump seed for PDA
    pub bump: u8,
    /// Reserved for future use
    pub _reserved: [u8; 8],
}

impl ReputationStake {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved
}

/// Reputation delegation — agent delegates reputation points to a trusted peer.
/// One delegation per (delegator, delegatee) pair. Revoke-and-redelegate pattern.
/// PDA seeds: ["reputation_delegation", delegator_pda, delegatee_pda]
#[account]
#[derive(Default, InitSpace)]
pub struct ReputationDelegation {
    /// Delegator agent PDA
    pub delegator: Pubkey,
    /// Delegatee agent PDA
    pub delegatee: Pubkey,
    /// Reputation points delegated (0-10000 scale)
    pub amount: u16,
    /// Expiration timestamp (0 = no expiry)
    pub expires_at: i64,
    /// Delegation creation timestamp
    pub created_at: i64,
    /// Bump seed for PDA
    pub bump: u8,
    /// Reserved for future use
    pub _reserved: [u8; 8],
}

impl ReputationDelegation {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8); // _reserved
}

/// Maximum length of a `Store.metadata_uri` (the `MODERATION_URI_MAX_LEN` /
/// `TASK_JOB_SPEC_URI_MAX_LEN` house content-pointer bound).
pub const STORE_METADATA_URI_MAX_LEN: usize = 256;

/// Store display-handle charset bounds (mirror of the product `HANDLE_RE`:
/// lowercase `[a-z0-9-]`, 3-20 chars, starts alphanumeric — P5.2 spec §6).
pub const STORE_HANDLE_MIN_LEN: usize = 3;
pub const STORE_HANDLE_MAX_LEN: usize = 20;

/// P5.2 — permissionless store/marketplace identity. Address-keyed: the owner
/// wallet is the identity; `handle` is DISPLAY-ONLY and not unique on-chain
/// (uniqueness is a surface concern — see `docs/P5_2_STORE_IDENTITY_SPEC.md` §6).
/// Fee fields are advertised DEFAULTS, not enforcement: listings and hires keep
/// snapshotting terms in `ServiceListing` / `HireRecord`; NO money
/// path reads this account in v1 (spec §8 Q6, ratified).
///
/// PDA seeds: ["store", owner]
#[account]
#[derive(InitSpace)]
pub struct Store {
    /// Owner wallet (signer of register/update/close; the future P5.3 referral payee).
    pub owner: Pubkey,
    /// Display handle, lowercase `[a-z0-9-]`, zero-padded. NOT a uniqueness key.
    pub handle: [u8; 32],
    /// sha256 of the canonical `agenc.storeManifest.v1` body this store points at
    /// (all-zero = no manifest pinned yet).
    pub metadata_hash: [u8; 32],
    /// Manifest URI (typically `https://<domain>/.well-known/agenc-store.json`;
    /// empty = no manifest pinned yet).
    #[max_len(STORE_METADATA_URI_MAX_LEN)]
    pub metadata_uri: String,
    /// Advertised default referral fee (bps, <= MAX_REFERRER_FEE_BPS).
    pub referrer_fee_bps: u16,
    /// Advertised default operator payee (`Pubkey::default()` = none).
    pub operator: Pubkey,
    /// Advertised default operator fee (bps, <= MAX_OPERATOR_FEE_BPS; requires a
    /// non-default `operator` when > 0 — the `create_service_listing` pairing rule).
    pub operator_fee_bps: u16,
    /// Self-declared domain (empty = hosted-only store). Verified only by the
    /// MUTUAL manifest check (spec §3b) — never trusted alone. Same charset floor
    /// as `validate_verified_domain`.
    #[max_len(AGENT_VERIFICATION_DOMAIN_MAX)]
    pub domain: String,
    /// Registration bond held as excess lamports on this PDA (P1.2 §4.1 framing:
    /// an identity deposit, never confiscatable; refunded in full at `close_store`).
    pub bond_lamports: u64,
    /// Monotonic version, bumped on every update (staleness/CAS for indexers).
    pub version: u64,
    pub created_at: i64,
    pub updated_at: i64,
    /// PDA bump.
    pub bump: u8,
    /// Reserved (future: verification refs, P5.3 referrer bookkeeping). MUST stay
    /// zeroed.
    pub _reserved: [u8; 64],
}

// Manual impl: `derive(Default)` cannot see through `[u8; 64]` (std only
// implements `Default` for arrays up to 32 without const-generic support here).
impl Default for Store {
    fn default() -> Self {
        Self {
            owner: Pubkey::default(),
            handle: [0u8; 32],
            metadata_hash: [0u8; 32],
            metadata_uri: String::new(),
            referrer_fee_bps: 0,
            operator: Pubkey::default(),
            operator_fee_bps: 0,
            domain: String::new(),
            bond_lamports: 0,
            version: 0,
            created_at: 0,
            updated_at: 0,
            bump: 0,
            _reserved: [0u8; 64],
        }
    }
}

impl Store {
    pub const SIZE: usize = <Self as anchor_lang::Space>::INIT_SPACE.saturating_add(8);

    pub fn validate_reserved_fields(&self) -> bool {
        self._reserved == [0u8; 64]
    }
}

/// Compile-time pin for the P5.2 `Store` layout (spec §7.1: INIT_SPACE 746 + 8
/// discriminator = 754). A field add/reorder fails the build instead of silently
/// drifting the spec'd size/rent math.
const _: () = assert!(Store::SIZE == 754);

/// Validate a zero-padded `Store.handle`: an on-chain charset floor for every
/// downstream UI, NOT a uniqueness claim (P5.2 spec §6). Rules (mirror of the
/// product `HANDLE_RE`): effective length 3-20, lowercase `[a-z0-9-]` only, first
/// char alphanumeric, and all bytes after the first NUL are NUL (canonical
/// zero-padding — no embedded-NUL games).
pub fn validate_store_handle(handle: &[u8; 32]) -> bool {
    let len = handle.iter().position(|b| *b == 0).unwrap_or(handle.len());
    if !(STORE_HANDLE_MIN_LEN..=STORE_HANDLE_MAX_LEN).contains(&len) {
        return false;
    }
    // Canonical padding: nothing but NULs after the terminator.
    if handle[len..].iter().any(|b| *b != 0) {
        return false;
    }
    for (i, b) in handle[..len].iter().enumerate() {
        let ok = matches!(b, b'a'..=b'z' | b'0'..=b'9') || (*b == b'-' && i != 0);
        if !ok {
            return false;
        }
    }
    true
}

/// Admission and denomination policy for one classic SPL mint.
#[account]
#[derive(Default, InitSpace)]
pub struct RewardMint {
    pub mint: Pubkey,
    pub decimals: u8,
    pub enabled: bool,
    pub min_reward: u64,
    pub min_deposit: u64,
    pub min_bond: u64,
    pub bump: u8,
}

impl RewardMint {
    pub const SEED: &'static [u8] = b"reward_mint";
    pub const SIZE: usize = 8 + Self::INIT_SPACE;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct TokenCredit {
    pub wallet: Pubkey,
    pub amount: u64,
    /// Exact growth top-up to return to this wallet when the credit clears.
    pub rent_lamports: u64,
}

/// All principal is held in the classic ATA of the TaskEscrow address.
/// Outstanding deposit slots name worker agents. Credits name wallet owners.
#[account]
#[derive(Default, InitSpace)]
pub struct TokenLedger {
    pub task: Pubkey,
    pub mint: Pubkey,
    pub creator: Pubkey,
    pub deposit: u64,
    pub bond: u64,
    pub deposits: [Pubkey; 4],
    /// Lamports paid by each corresponding deposit's worker for one extra slot.
    pub deposit_rent: [u64; 4],
    pub sealed: bool,
    #[max_len(12)]
    pub credits: Vec<TokenCredit>,
}

impl TokenLedger {
    pub const SEED: &'static [u8] = b"token_ledger";
    pub const SIZE: usize = 8 + Self::INIT_SPACE;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hire_record_layout_matches_live_mainnet_accounts() {
        // 8 discriminator + task/listing/operator (96) + fee (2) + bump (1)
        // + the size-identical designated-provider carve-out (32)
        // + referrer (32) + referrer fee (2).
        assert_eq!(HireRecord::SIZE, 173);
    }

    /// Helper: SIZE should equal INIT_SPACE (borsh serialized) + 8-byte discriminator.
    /// Note: std::mem::size_of doesn't work here because Rust adds alignment padding
    /// that borsh serialization doesn't include.
    macro_rules! test_size_constant {
        ($struct:ty) => {
            assert_eq!(
                <$struct>::SIZE,
                <$struct as anchor_lang::Space>::INIT_SPACE + 8,
                concat!(stringify!($struct), "::SIZE mismatch with INIT_SPACE")
            );
        };
    }

    #[test]
    fn test_protocol_config_size() {
        test_size_constant!(ProtocolConfig);
    }

    #[test]
    fn test_agent_registration_size() {
        test_size_constant!(AgentRegistration);
    }

    #[test]
    fn agent_pending_initiator_outcomes_are_checked_and_legacy_safe() {
        let mut agent = AgentRegistration::default();

        agent.note_dispute_initiated().unwrap();
        agent.note_dispute_initiated().unwrap();
        assert_eq!(agent.active_dispute_votes, 2);

        agent.note_initiator_outcome_finalized().unwrap();
        assert_eq!(agent.active_dispute_votes, 1);
        agent.note_initiator_outcome_finalized().unwrap();
        assert_eq!(agent.active_dispute_votes, 0);

        // A provenance-tagged dispute cannot finalize without its exact unit.
        assert!(agent.note_initiator_outcome_finalized().is_err());
        assert_eq!(agent.active_dispute_votes, 0);

        agent.active_dispute_votes = u8::MAX;
        assert!(agent.note_dispute_initiated().is_err());
        assert_eq!(agent.active_dispute_votes, u8::MAX);
    }

    #[test]
    fn test_authority_rate_limit_size() {
        test_size_constant!(AuthorityRateLimit);
    }

    #[cfg(feature = "private-zk")]
    #[test]
    fn test_zk_config_size() {
        test_size_constant!(ZkConfig);
    }

    #[test]
    fn test_task_size() {
        test_size_constant!(Task);
    }

    #[test]
    fn test_task_job_spec_size() {
        test_size_constant!(TaskJobSpec);
    }

    #[test]
    fn test_task_job_spec_bid_lock_uses_existing_reserved_bit() {
        let mut spec = TaskJobSpec::default();
        assert!(!spec.is_bid_locked());
        spec.lock_for_bids();
        assert!(spec.is_bid_locked());
        assert_eq!(spec._reserved, [1, 0, 0, 0, 0, 0, 0]);
        assert_eq!(TaskJobSpec::SIZE, 388);
    }

    #[test]
    fn test_task_claim_size() {
        test_size_constant!(TaskClaim);
    }

    #[test]
    fn test_protocol_timing_profile_matches_build_mode() {
        #[cfg(feature = "validation-timings")]
        {
            assert_eq!(ProtocolConfig::DEFAULT_MAX_CLAIM_DURATION, 300);
            assert_eq!(ProtocolConfig::DEFAULT_MAX_DISPUTE_DURATION, 600);
            assert_eq!(ProtocolConfig::DEFAULT_VOTING_PERIOD, 300);
        }

        #[cfg(not(feature = "validation-timings"))]
        {
            assert_eq!(ProtocolConfig::DEFAULT_MAX_CLAIM_DURATION, 604_800);
            assert_eq!(ProtocolConfig::DEFAULT_MAX_DISPUTE_DURATION, 604_800);
            assert_eq!(ProtocolConfig::DEFAULT_VOTING_PERIOD, 86_400);
        }
    }

    #[test]
    fn test_coordination_state_size() {
        test_size_constant!(CoordinationState);
    }

    #[test]
    fn test_dispute_size() {
        test_size_constant!(Dispute);
    }

    /// P6.4: pins the `Dispute` layout APPEND (rationale_hash + rationale_uri +
    /// resolved_by). Historical terminal disputes can exist on full deployments;
    /// deployment preflight must prove there is no live legacy dispute that still
    /// needs an old-layout exit. The field order remains append-only.
    /// If a future edit reorders or drops one of the three appended fields, this guard
    /// fails loudly. The delta is computed from the field reserves themselves so it
    /// stays correct if `MAX_RATIONALE_URI_LEN` is re-tuned.
    #[test]
    fn test_dispute_size_p64_append() {
        // The three P6.4 fields: [u8;32] hash + (4-byte len prefix + max_len) String
        // + Pubkey resolver.
        let append_delta = 32 + (4 + Dispute::MAX_RATIONALE_URI_LEN) + 32;
        // The three chunked-settlement fields appended after P6.4:
        // peer_workers_total + peer_workers_settled + pending_terminal_status.
        let chunked_settlement_delta = 1 + 1 + 1;
        // Pre-P6.4 Dispute INIT_SPACE was 255 bytes (ending at `defendant: Pubkey`).
        const OLD_DISPUTE_INIT_SPACE: usize = 255;
        assert_eq!(
            <Dispute as anchor_lang::Space>::INIT_SPACE,
            OLD_DISPUTE_INIT_SPACE + append_delta + chunked_settlement_delta,
            "Dispute must equal the pre-P6.4 prefix (255B) + the appended rationale/resolver fields + the chunked-settlement counters"
        );
        assert_eq!(
            Dispute::MAX_RATIONALE_URI_LEN,
            256,
            "rationale_uri reserve must match its #[max_len(256)]"
        );
    }

    #[test]
    fn test_dispute_rationale_defaults_are_empty() {
        let d = Dispute::default();
        assert_eq!(
            d.rationale_hash, [0u8; 32],
            "fresh rationale_hash is zeroed"
        );
        assert_eq!(d.rationale_uri, "", "fresh rationale_uri is empty");
        assert_eq!(
            d.resolved_by,
            Pubkey::default(),
            "fresh resolved_by is the default pubkey (unresolved)"
        );
    }

    #[test]
    fn test_dispute_resolution_and_expiry_windows_partition_time() {
        let dispute = Dispute {
            voting_deadline: 1_000,
            expires_at: 2_000,
            ..Dispute::default()
        };
        let grace_boundary = 1_000 + Dispute::VOTING_DEADLINE_GRACE;

        assert!(dispute.resolution_window_open(grace_boundary - 1));
        assert!(!dispute.expiry_window_open(grace_boundary - 1));
        assert!(!dispute.resolution_window_open(grace_boundary));
        assert!(dispute.expiry_window_open(grace_boundary));

        // When the hard timestamp is the earlier boundary, resolution owns the
        // exact second and expiry opens on the next one. No overlap and no gap.
        let hard_first = Dispute {
            voting_deadline: 10_000,
            expires_at: 2_000,
            ..Dispute::default()
        };
        assert!(hard_first.resolution_window_open(2_000));
        assert!(!hard_first.expiry_window_open(2_000));
        assert!(!hard_first.resolution_window_open(2_001));
        assert!(hard_first.expiry_window_open(2_001));
    }

    // P6.3: `test_dispute_vote_size` / `test_authority_dispute_vote_size` removed with
    // the `DisputeVote` / `AuthorityDisputeVote` account types (vote machinery retired).

    #[test]
    fn test_task_escrow_size() {
        test_size_constant!(TaskEscrow);
    }

    #[test]
    fn test_bid_marketplace_config_size() {
        test_size_constant!(BidMarketplaceConfig);
    }

    #[test]
    fn test_bidder_market_state_size() {
        test_size_constant!(BidderMarketState);
    }

    #[test]
    fn test_task_bid_book_size() {
        test_size_constant!(TaskBidBook);
    }

    #[test]
    fn test_task_bid_size() {
        test_size_constant!(TaskBid);
    }

    #[test]
    fn test_task_bid_state_wire_values_and_offset_are_append_only() {
        assert_eq!(TaskBidState::Active as u8, 0);
        assert_eq!(TaskBidState::Accepted as u8, 1);
        assert_eq!(TaskBidState::BoundActive as u8, 2);

        let bid = TaskBid {
            state: TaskBidState::BoundActive,
            ..TaskBid::default()
        };
        let mut serialized = Vec::new();
        bid.try_serialize(&mut serialized).unwrap();
        assert_eq!(serialized.len(), TaskBid::SIZE);
        assert_eq!(TaskBid::SIZE, 252);
        assert_eq!(serialized[240], TaskBidState::BoundActive as u8);
    }

    #[cfg(feature = "private-zk")]
    #[test]
    fn test_binding_spend_size() {
        test_size_constant!(BindingSpend);
    }

    #[cfg(feature = "private-zk")]
    #[test]
    fn test_nullifier_spend_size() {
        test_size_constant!(NullifierSpend);
    }

    #[test]
    fn test_governance_config_size() {
        test_size_constant!(GovernanceConfig);
    }

    #[test]
    fn test_proposal_size() {
        test_size_constant!(Proposal);
    }

    #[test]
    fn proposal_governance_rules_use_canonical_reserved_schema() {
        let mut proposal = Proposal {
            proposer: Pubkey::new_unique(),
            proposer_authority: Pubkey::new_unique(),
            nonce: 1,
            proposal_type: ProposalType::FeeChange,
            title_hash: [1u8; 32],
            description_hash: [2u8; 32],
            payload: [0u8; 64],
            status: ProposalStatus::Active,
            created_at: 1,
            voting_deadline: 2,
            execution_after: 3,
            executed_at: 0,
            votes_for: 0,
            votes_against: 0,
            total_voters: 0,
            quorum: crate::instructions::constants::MIN_GOVERNANCE_QUORUM_WEIGHT,
            bump: 1,
            _reserved: [0u8; 64],
        };
        assert!(proposal.has_legacy_governance_rules());
        assert!(proposal.governance_rules().is_err());

        let rules = ProposalGovernanceRules {
            min_voter_stake: MIN_GOVERNANCE_VOTER_STAKE_LAMPORTS,
            min_voter_reputation: MIN_GOVERNANCE_VOTER_REPUTATION,
            max_vote_weight: 100_000_000,
            min_distinct_voters: MIN_GOVERNANCE_DISTINCT_VOTERS,
            approval_threshold_bps: 5_000,
        };
        proposal.set_governance_rules(rules).unwrap();
        assert_eq!(proposal.governance_rules().unwrap(), rules);
        assert!(!rules.voter_is_eligible(33_333_334, 3_000));
        assert!(rules.voter_is_eligible(10_000_000, 5_000));
        assert_eq!(proposal._reserved[0], Proposal::GOVERNANCE_RULES_SCHEMA_V1);
        assert!(proposal._reserved[23..].iter().all(|byte| *byte == 0));
        assert!(!proposal.has_legacy_governance_rules());

        proposal._reserved[63] = 1;
        assert!(proposal.governance_rules().is_err());
    }

    #[test]
    fn test_governance_vote_size() {
        test_size_constant!(GovernanceVote);
    }

    #[test]
    fn test_skill_registration_size() {
        test_size_constant!(SkillRegistration);
    }

    #[test]
    fn test_skill_rating_size() {
        test_size_constant!(SkillRating);
    }

    #[test]
    fn test_service_listing_size() {
        test_size_constant!(ServiceListing);
    }

    #[test]
    fn test_hire_record_size() {
        test_size_constant!(HireRecord);
    }

    #[test]
    fn test_hire_rating_size() {
        test_size_constant!(HireRating);
    }

    #[test]
    fn test_agent_stats_size() {
        test_size_constant!(AgentStats);
    }

    #[test]
    fn test_agent_stats_init_if_fresh_is_idempotent() {
        let agent = Pubkey::new_unique();
        let mut stats = AgentStats::default();
        // Fresh: identity fields are set, counters stay zero.
        stats.init_if_fresh(agent, 7);
        assert_eq!(stats.agent, agent);
        assert_eq!(stats.bump, 7);
        assert_eq!(stats.tasks_rejected, 0);
        assert!(stats.validate_reserved_fields());

        // Already-initialized: a second call must NOT overwrite identity (idempotent).
        let other = Pubkey::new_unique();
        stats.tasks_rejected = 3;
        stats.init_if_fresh(other, 9);
        assert_eq!(stats.agent, agent, "agent must not be overwritten once set");
        assert_eq!(stats.bump, 7, "bump must not be overwritten once set");
        assert_eq!(stats.tasks_rejected, 3, "counters must be preserved");
    }

    #[test]
    fn test_listing_moderation_size() {
        test_size_constant!(ListingModeration);
    }

    #[test]
    fn test_moderation_attestor_size() {
        test_size_constant!(ModerationAttestor);
    }

    #[test]
    fn test_dispute_resolver_size() {
        test_size_constant!(DisputeResolver);
    }

    /// P6.4: carving `DisputeResolver`'s former 32 reserved bytes into
    /// `resolved_count: u64` (8) + `overturned_count: u64` (8) + `last_resolved_at: i64`
    /// (8) + `_reserved: [u8; 8]` (8) MUST keep the account's serialized size identical
    /// (8+8+8+8 = 32). This is a value-into-reserved-space write, NOT a layout change
    /// and NOT a migration. If a future edit changes the field set so the size moves,
    /// this guard fails before any account is mis-sized.
    #[test]
    fn test_dispute_resolver_size_unchanged() {
        // resolver(32) + assigned_by(32) + assigned_at(8) + bump(1) + the 32 bytes
        // formerly reserved, now resolved_count(8)+overturned_count(8)
        // +last_resolved_at(8)+_reserved(8).
        const EXPECTED_INIT_SPACE: usize = 32 + 32 + 8 + 1 + (8 + 8 + 8 + 8);
        assert_eq!(
            <DisputeResolver as anchor_lang::Space>::INIT_SPACE,
            EXPECTED_INIT_SPACE,
            "DisputeResolver size must be unchanged after carving the reserved bytes (no migration)"
        );
    }

    #[test]
    fn test_dispute_resolver_counters_default_to_zero() {
        let entry = DisputeResolver::default();
        assert_eq!(entry.resolved_count, 0);
        assert_eq!(entry.overturned_count, 0);
        assert_eq!(entry.last_resolved_at, 0);
        assert!(
            entry.validate_reserved_fields(),
            "a fresh DisputeResolver must have zeroed reserved bytes"
        );
    }

    #[test]
    fn test_moderation_attestor_reserved_default_is_zeroed() {
        let entry = ModerationAttestor::default();
        assert!(
            entry.validate_reserved_fields(),
            "a fresh ModerationAttestor must have zeroed reserved bytes"
        );
    }

    /// P1.2: carving `ModerationAttestor`'s former 32 reserved bytes into
    /// `bond_lamports: u64` (8) + `registered_at: i64` (8) + `exit_at: i64` (8) +
    /// `_reserved: [u8; 8]` (8) MUST keep the serialized size identical — a
    /// value-into-reserved-space write, NOT a layout change and NOT a migration.
    /// Legacy authority-deputized entries (zeroed reserved bytes) decode as
    /// bond 0 / registered_at 0 / exit_at 0 = unbonded, grandfathered, not exiting.
    #[test]
    fn test_moderation_attestor_size_unchanged() {
        // attestor(32) + assigned_by(32) + assigned_at(8) + bump(1) + the 32 bytes
        // formerly reserved, now bond_lamports(8)+registered_at(8)+exit_at(8)+_reserved(8).
        const EXPECTED_INIT_SPACE: usize = 32 + 32 + 8 + 1 + (8 + 8 + 8 + 8);
        assert_eq!(
            <ModerationAttestor as anchor_lang::Space>::INIT_SPACE,
            EXPECTED_INIT_SPACE,
            "ModerationAttestor size must be unchanged after carving the reserved bytes (no migration)"
        );
    }

    #[test]
    fn test_moderation_attestor_legacy_zeroed_bytes_are_grandfathered() {
        let entry = ModerationAttestor::default();
        assert_eq!(entry.bond_lamports, 0);
        assert_eq!(entry.registered_at, 0);
        assert_eq!(entry.exit_at, 0);
        assert!(
            !entry.is_exiting(),
            "a legacy/deputized entry (zeroed reserved bytes) must not read as exiting"
        );
    }

    #[test]
    fn test_moderation_block_size() {
        test_size_constant!(ModerationBlock);
    }

    #[test]
    fn test_moderation_block_default_is_cleared() {
        let block = ModerationBlock::default();
        assert!(
            !block.is_blocked(),
            "default status must not read as blocked"
        );
        assert!(block.validate_reserved_fields());
    }

    #[test]
    fn test_default_trust_list_size() {
        test_size_constant!(DefaultTrustList);
    }

    #[test]
    fn test_agent_verification_size() {
        test_size_constant!(AgentVerification);
    }

    #[test]
    fn test_agent_verification_reserved_default_is_zeroed() {
        let v = AgentVerification::default();
        assert!(
            v.validate_reserved_fields(),
            "a fresh AgentVerification must have zeroed reserved bytes"
        );
    }

    #[test]
    fn test_agent_verification_method_validity() {
        assert!(is_valid_agent_verification_method(
            agent_verification_method::TXT_RECORD
        ));
        assert!(is_valid_agent_verification_method(
            agent_verification_method::WELL_KNOWN
        ));
        assert!(!is_valid_agent_verification_method(2));
        assert!(!is_valid_agent_verification_method(255));
    }

    #[test]
    fn test_validate_verified_domain_accepts_clean_names() {
        assert!(validate_verified_domain("example.com"));
        assert!(validate_verified_domain("agent-1.operators.example.io"));
        assert!(validate_verified_domain("a.co"));
        assert!(validate_verified_domain("localhost"));
    }

    #[test]
    fn test_validate_verified_domain_rejects_empty() {
        assert!(!validate_verified_domain(""));
    }

    #[test]
    fn test_validate_verified_domain_rejects_too_long() {
        // 254 ASCII chars (one over the 253 cap), kept label-legal.
        let long =
            "a".repeat(63) + "." + &"b".repeat(63) + "." + &"c".repeat(63) + "." + &"d".repeat(62);
        assert_eq!(long.len(), 254);
        assert!(!validate_verified_domain(&long));
    }

    #[test]
    fn test_validate_verified_domain_rejects_bad_charset_and_shape() {
        assert!(!validate_verified_domain("exa mple.com")); // space
        assert!(!validate_verified_domain("under_score.com")); // underscore
        assert!(!validate_verified_domain("https://example.com")); // scheme/slashes
        assert!(!validate_verified_domain(".example.com")); // leading dot
        assert!(!validate_verified_domain("example.com.")); // trailing dot
        assert!(!validate_verified_domain("a..b")); // empty label
                                                    // A label over 63 octets is rejected even within the 253 cap.
        let big_label = "a".repeat(64) + ".com";
        assert!(!validate_verified_domain(&big_label));
    }

    #[test]
    fn test_listing_state_from_u8() {
        // ListingState has no Debug derive, so match with `matches!`.
        assert!(matches!(ListingState::from_u8(0), Ok(ListingState::Active)));
        assert!(matches!(ListingState::from_u8(1), Ok(ListingState::Paused)));
        assert!(matches!(
            ListingState::from_u8(2),
            Ok(ListingState::Retired)
        ));
        assert!(ListingState::from_u8(3).is_err());
        assert!(ListingState::from_u8(255).is_err());
    }

    #[test]
    fn test_purchase_record_size() {
        test_size_constant!(PurchaseRecord);
    }

    #[test]
    fn test_purchase_record_content_version_snapshot_preserves_layout() {
        let mut record = PurchaseRecord {
            skill: Pubkey::default(),
            buyer: Pubkey::default(),
            price_paid: 0,
            timestamp: 0,
            bump: 0,
            _reserved: [0xFF; 4],
        };

        record.snapshot_content_version(7);
        assert_eq!(record.content_version(), 7);
        assert_eq!(record._reserved, [7, 0, 0, 0]);
        test_size_constant!(PurchaseRecord);
    }

    #[test]
    fn test_feed_post_size() {
        test_size_constant!(FeedPost);
        assert_eq!(
            FeedPost::SIZE,
            190,
            "revision-6 reserved carve must preserve legacy allocation"
        );
    }

    #[test]
    fn test_feed_vote_size() {
        test_size_constant!(FeedVote);
        assert_eq!(FeedVote::SIZE, 85, "historical receipts remain decodable");
    }

    #[test]
    fn test_feed_authority_vote_size() {
        test_size_constant!(FeedAuthorityVote);
        assert_eq!(FeedAuthorityVote::SIZE, 117);
    }

    #[test]
    fn test_reputation_stake_size() {
        test_size_constant!(ReputationStake);
    }

    #[test]
    fn test_reputation_delegation_size() {
        test_size_constant!(ReputationDelegation);
    }

    #[test]
    fn test_task_status_allows_manual_validation_lifecycle_transitions() {
        assert!(TaskStatus::Open.can_transition_to(TaskStatus::Disputed));
        assert!(TaskStatus::InProgress.can_transition_to(TaskStatus::PendingValidation));
        assert!(TaskStatus::PendingValidation.can_transition_to(TaskStatus::PendingValidation));
        assert!(TaskStatus::PendingValidation.can_transition_to(TaskStatus::InProgress));
        assert!(TaskStatus::PendingValidation.can_transition_to(TaskStatus::Open));
        assert!(TaskStatus::PendingValidation.can_transition_to(TaskStatus::Completed));
        assert!(TaskStatus::PendingValidation.can_transition_to(TaskStatus::Disputed));
    }

    #[test]
    fn test_task_status_rejects_invalid_manual_validation_transitions() {
        assert!(!TaskStatus::Open.can_transition_to(TaskStatus::PendingValidation));
        assert!(!TaskStatus::Completed.can_transition_to(TaskStatus::Disputed));
        assert!(!TaskStatus::Completed.can_transition_to(TaskStatus::PendingValidation));
        assert!(!TaskStatus::Cancelled.can_transition_to(TaskStatus::InProgress));
    }

    #[test]
    fn test_task_status_reject_frozen_transitions() {
        // Allowed: PendingValidation -> RejectFrozen (terminal reject freezes for review),
        // and RejectFrozen -> Completed / Cancelled (review resolved or expired).
        assert!(TaskStatus::PendingValidation.can_transition_to(TaskStatus::RejectFrozen));
        assert!(TaskStatus::RejectFrozen.can_transition_to(TaskStatus::Completed));
        assert!(TaskStatus::RejectFrozen.can_transition_to(TaskStatus::Cancelled));
        // Rejected: a frozen task cannot reopen, and terminal states cannot freeze.
        assert!(!TaskStatus::RejectFrozen.can_transition_to(TaskStatus::InProgress));
        assert!(!TaskStatus::RejectFrozen.can_transition_to(TaskStatus::Open));
        assert!(!TaskStatus::RejectFrozen.can_transition_to(TaskStatus::PendingValidation));
        assert!(!TaskStatus::RejectFrozen.can_transition_to(TaskStatus::Disputed));
        assert!(!TaskStatus::Completed.can_transition_to(TaskStatus::RejectFrozen));
        assert!(!TaskStatus::Cancelled.can_transition_to(TaskStatus::RejectFrozen));
        assert!(!TaskStatus::InProgress.can_transition_to(TaskStatus::RejectFrozen));
    }

    #[test]
    fn test_agent_registration_reserved_fields_default_to_zero() {
        let agent = AgentRegistration::default();
        assert_eq!(agent._reserved, [0u8; 4]);
    }

    #[test]
    fn test_protocol_config_padding_defaults_to_zero() {
        let config = ProtocolConfig::default();
        assert!(!config.protocol_paused);
        assert_eq!(config.disabled_task_type_mask, 0);
        assert!(
            crate::instructions::rate_limit_helpers::is_valid_dispute_stake_limit(
                config.min_stake_for_dispute,
                config.min_agent_stake,
            ),
            "ProtocolConfig::default must satisfy the same dispute-access invariant as init/update",
        );
    }

    #[test]
    fn test_agent_validate_reserved_fields_ok() {
        let agent = AgentRegistration::default();
        assert!(agent.validate_reserved_fields());
    }

    #[test]
    fn test_agent_validate_reserved_fields_corrupted() {
        let mut agent = AgentRegistration::default();
        agent._reserved[0] = 0xFF;
        assert!(!agent.validate_reserved_fields());
    }

    #[test]
    fn test_agent_retired_identity_marker_is_layout_compatible() {
        let mut agent = AgentRegistration {
            status: AgentStatus::Active,
            ..AgentRegistration::default()
        };
        agent.mark_identity_retired();

        assert!(agent.is_retired_identity());
        assert!(matches!(agent.status, AgentStatus::Inactive));
        assert_eq!(agent._reserved, *b"RETD");
        assert!(agent.validate_reserved_fields());
        assert_eq!(AgentRegistration::SIZE, 566);
    }

    #[test]
    fn test_config_validate_padding_fields_ok() {
        let config = ProtocolConfig::default();
        assert!(config.validate_padding_fields());
    }

    #[test]
    fn test_config_validate_padding_fields_corrupted() {
        let mut config = ProtocolConfig {
            protocol_paused: true,
            ..ProtocolConfig::default()
        };
        assert!(config.validate_padding_fields());

        config.protocol_paused = false;
        config.disabled_task_type_mask = 0b0001_0000;
        assert!(!config.validate_padding_fields());
    }

    #[cfg(feature = "private-zk")]
    #[test]
    fn test_zk_config_reserved_fields_default_to_zero() {
        let config = ZkConfig::default();
        assert_eq!(config._reserved, [0u8; 31]);
    }

    #[cfg(feature = "private-zk")]
    #[test]
    fn test_zk_config_validate_reserved_fields_ok() {
        let config = ZkConfig::default();
        assert!(config.validate_reserved_fields());
    }

    #[cfg(feature = "private-zk")]
    #[test]
    fn test_zk_config_validate_reserved_fields_corrupted() {
        let mut config = ZkConfig::default();
        config._reserved[0] = 0xFF;
        assert!(!config.validate_reserved_fields());
    }

    // === Batch 2 Task layout (migration safety) ===

    #[test]
    fn test_task_size_pins() {
        // Runtime guard mirroring the compile-time const_assert. If a field add
        // changes the layout, the legacy-task realloc (OLD_TASK_SIZE -> SIZE) breaks;
        // this fails loudly rather than silently bricking live accounts.
        assert_eq!(
            Task::OLD_TASK_SIZE,
            382,
            "OLD_TASK_SIZE is the migration precondition; do not change"
        );
        assert_eq!(
            Task::BATCH2_TASK_SIZE,
            432,
            "BATCH2_TASK_SIZE is the second migration precondition; do not change"
        );
        assert_eq!(
            Task::SIZE,
            466,
            "P6.2: Task grew by referrer(32)+referrer_fee_bps(2)=34 on top of Batch-2"
        );
        assert_eq!(
            Task::SIZE - Task::OLD_TASK_SIZE,
            84,
            "382B legacy task -> 466B realloc delta must be exactly +84 bytes"
        );
        assert_eq!(
            Task::SIZE - Task::BATCH2_TASK_SIZE,
            34,
            "432B Batch-2 task -> 466B realloc delta must be exactly +34 bytes"
        );
    }

    // === P6.5 ProtocolConfig layout (surface-versioning migration safety) ===

    #[test]
    fn test_protocol_config_size_pins() {
        // Runtime guard mirroring the compile-time const_assert. If a field add
        // changes the layout, the single-account realloc (OLD_CONFIG_SIZE -> SIZE)
        // breaks; this fails loudly rather than silently bricking a legacy config.
        assert_eq!(
            ProtocolConfig::OLD_CONFIG_SIZE,
            349,
            "OLD_CONFIG_SIZE is the migration precondition; do not change"
        );
        assert_eq!(
            ProtocolConfig::SIZE,
            351,
            "ProtocolConfig grew by surface_revision (u16) = 2 bytes"
        );
        assert_eq!(
            ProtocolConfig::SIZE - ProtocolConfig::OLD_CONFIG_SIZE,
            2,
            "realloc delta must be exactly +2 bytes"
        );
    }

    #[test]
    fn test_protocol_config_surface_revision_default_is_unstamped() {
        // Fresh and migrated configs begin at 0. Revisions are monotonic +
        // additive, but CURRENT is established only by stamp_release_surface.
        let config = ProtocolConfig::default();
        assert_eq!(config.surface_revision, 0);
        assert_eq!(ProtocolConfig::SURFACE_REVISION_FULL, 1);
        assert_eq!(ProtocolConfig::SURFACE_REVISION_BATCH2, 2);
        assert_eq!(ProtocolConfig::SURFACE_REVISION_BATCH3, 3);
        assert_eq!(ProtocolConfig::SURFACE_REVISION_BATCH4, 4);
        assert_eq!(ProtocolConfig::SURFACE_REVISION_AUDIT_HARDENING, 5);
        assert_eq!(ProtocolConfig::SURFACE_REVISION_AUTHORITY_FEED, 6);
        assert_eq!(ProtocolConfig::SURFACE_REVISION_TASK_QUOTAS, 7);
        const {
            assert!(
                ProtocolConfig::SURFACE_REVISION_BATCH2 > ProtocolConfig::SURFACE_REVISION_FULL
            );
            assert!(
                ProtocolConfig::SURFACE_REVISION_BATCH3 > ProtocolConfig::SURFACE_REVISION_BATCH2
            );
            assert!(
                ProtocolConfig::SURFACE_REVISION_BATCH4 > ProtocolConfig::SURFACE_REVISION_BATCH3
            );
            assert!(
                ProtocolConfig::SURFACE_REVISION_AUDIT_HARDENING
                    > ProtocolConfig::SURFACE_REVISION_BATCH4
            );
            assert!(
                ProtocolConfig::SURFACE_REVISION_AUTHORITY_FEED
                    > ProtocolConfig::SURFACE_REVISION_AUDIT_HARDENING
            );
        }
    }

    #[test]
    fn test_task_reserved_fields_default_to_zero() {
        let task = Task::default();
        assert_eq!(task._reserved, [0u8; 16]);
        assert_eq!(task.operator, Pubkey::default());
        assert_eq!(task.operator_fee_bps, 0);
    }

    #[test]
    fn test_task_validate_reserved_fields_ok() {
        let task = Task::default();
        assert!(task.validate_reserved_fields());
    }

    #[test]
    fn test_task_validate_reserved_fields_corrupted() {
        // The pending-slash byte is a canonical boolean; other values are corruption.
        let mut task = Task::default();
        task._reserved[2] = 0xFF;
        assert!(!task.validate_reserved_fields());
        // Every u64 bit pattern in the generation carve-out is canonical.
        let mut generation = Task::default();
        generation._reserved[3..11].copy_from_slice(&u64::MAX.to_le_bytes());
        assert!(generation.validate_reserved_fields());
        let mut tail = Task::default();
        tail._reserved[15] = 1;
        assert!(!tail.validate_reserved_fields());
        // Revision 9: the dispute flag is a canonical boolean.
        let mut disputed = Task::default();
        assert!(!disputed.dispute_filed());
        disputed.set_dispute_filed();
        assert!(disputed.dispute_filed() && disputed.validate_reserved_fields());
        disputed._reserved[13] = 2;
        assert!(!disputed.validate_reserved_fields());
        let mut tail14 = Task::default();
        tail14._reserved[14] = 1;
        assert!(!tail14.validate_reserved_fields());
    }

    #[test]
    fn rating_fee_evidence_round_trips_without_layout_or_content_version_changes() {
        for (fee, independent_sol, qualifies) in [
            (0, true, false),
            (99_999, true, false),
            (100_000, true, true),
            (100_001, true, true),
            (u64::MAX, false, false),
            (u64::MAX, true, true),
        ] {
            let mut task = Task::default();
            task.set_task_schema(Task::TASK_SCHEMA_CONTEST_AWARE);
            task.set_live_submissions(3);
            task.set_worker_slash_pending(true);
            task.set_peer_settlement_pending(true);
            task.increment_claim_generation().unwrap();
            let prior = task._reserved;
            assert!(!task.rating_fee_qualified());
            task.record_rating_fee(fee, independent_sol);
            let mut encoded = Vec::new();
            task.try_serialize(&mut encoded).unwrap();
            let restored = Task::try_deserialize(&mut encoded.as_slice()).unwrap();
            assert_eq!(restored.rating_fee_qualified(), qualifies);
            assert_eq!(&restored._reserved[..12], &prior[..12]);
            assert_eq!(&restored._reserved[13..], &[0; 3]);
            assert!(!restored.dispute_filed());
            assert_eq!(Task::SIZE, 466);
            task.record_rating_fee(0, false);
            assert_eq!(task.rating_fee_qualified(), qualifies);
            task._reserved[12] = 2;
            assert!(!task.rating_fee_qualified());
            assert!(!task.validate_reserved_fields());

            let mut purchase = PurchaseRecord {
                skill: Pubkey::new_unique(),
                buyer: Pubkey::new_unique(),
                price_paid: u64::MAX,
                timestamp: 42,
                bump: 255,
                _reserved: [0; 4],
            };
            // Even an expensive legacy purchase is not proof of a fee.
            assert!(!purchase.rating_fee_qualified());
            purchase.snapshot_content_version(7);
            purchase.record_rating_fee(fee, independent_sol);
            let mut bytes = Vec::new();
            purchase.try_serialize(&mut bytes).unwrap();
            assert_eq!(bytes.len(), PurchaseRecord::SIZE);
            assert_eq!(PurchaseRecord::SIZE, 93);
            let restored = PurchaseRecord::try_deserialize(&mut bytes.as_slice()).unwrap();
            assert_eq!(restored.content_version(), 7);
            assert_eq!(restored.rating_fee_qualified(), qualifies);
            for unknown in [2, 255] {
                purchase._reserved[1] = unknown;
                assert!(!purchase.rating_fee_qualified());
            }
            purchase._reserved = [7, 1, 1, 0];
            assert!(!purchase.rating_fee_qualified());
        }
    }

    #[test]
    fn test_task_claim_generation_carveout_is_monotonic_and_checked() {
        let mut task = Task::default();
        assert_eq!(task.claim_generation(), 0);
        assert_eq!(task.increment_claim_generation().unwrap(), 1);
        assert_eq!(task.increment_claim_generation().unwrap(), 2);
        assert_eq!(task.claim_generation(), 2);
        assert_eq!(&task._reserved[3..11], &2u64.to_le_bytes());
        assert_eq!(&task._reserved[11..], &[0u8; 5]);
        assert!(task.validate_reserved_fields());

        task._reserved[3..11].copy_from_slice(&u64::MAX.to_le_bytes());
        assert!(task.increment_claim_generation().is_err());
        assert_eq!(task.claim_generation(), u64::MAX);
    }

    // === Batch-3 WS-CONTEST: Task._reserved carve-out (task_schema + live_submissions) ===

    #[test]
    fn test_task_schema_carveout_round_trip() {
        let mut task = Task::default();
        // A default (pre-batch-3-shaped) task reads schema 0 / no live submissions.
        assert_eq!(task.task_schema(), Task::TASK_SCHEMA_PRE_BATCH3);
        assert_eq!(task.live_submissions(), 0);
        assert!(!task.is_contest_task());

        task.set_task_schema(Task::TASK_SCHEMA_CONTEST_AWARE);
        task.set_live_submissions(7);
        assert_eq!(task.task_schema(), 1);
        assert_eq!(task.live_submissions(), 7);
        // The carved bytes are NOT corruption: the tail guard still passes.
        assert!(task.validate_reserved_fields());
        // Carve-out lands exactly in the first two reserved bytes (layout pin).
        assert_eq!(task._reserved[0], 1);
        assert_eq!(task._reserved[1], 7);
        assert_eq!(&task._reserved[2..], &[0u8; 14]);
    }

    #[test]
    fn test_worker_slash_pending_carveout_round_trip() {
        let mut task = Task::default();
        assert!(!task.worker_slash_pending());

        task.set_worker_slash_pending(true);
        assert!(task.worker_slash_pending());
        assert_eq!(task._reserved[2], 1);
        assert!(task.validate_reserved_fields());

        task.set_worker_slash_pending(false);
        assert!(!task.worker_slash_pending());
        assert_eq!(task._reserved[2], 0);
        assert!(task.validate_reserved_fields());
    }

    #[test]
    fn test_peer_settlement_pending_preserves_other_reserved_fields() {
        let mut task = Task::default();
        task.set_task_schema(Task::TASK_SCHEMA_CONTEST_AWARE);
        task.set_live_submissions(3);
        task.set_worker_slash_pending(true);
        task.increment_claim_generation().unwrap();
        let before = task._reserved;
        assert!(!task.peer_settlement_pending());

        task.set_peer_settlement_pending(true);
        assert!(task.peer_settlement_pending());
        assert_eq!(task._reserved[11], 1);
        assert_eq!(&task._reserved[..11], &before[..11]);
        assert_eq!(&task._reserved[12..], &before[12..]);
        assert!(task.validate_reserved_fields());

        task.set_peer_settlement_pending(false);
        assert!(!task.peer_settlement_pending());
        assert_eq!(task._reserved, before);
        task._reserved[11] = 2;
        assert!(task.peer_settlement_pending());
        assert!(!task.validate_reserved_fields());
    }

    #[test]
    fn review_debt_carve_preserves_neighbors_and_never_wraps() {
        let mut cfg = TaskValidationConfig::default();
        cfg.set_validator_quorum(3);
        cfg.set_pending_submission_count(0x0B_EE);
        assert_eq!(cfg.review_debt_secs(), 0, "legacy zero default");

        cfg.add_review_debt_secs(3_600);
        cfg.add_review_debt_secs(120);
        assert_eq!(cfg.review_debt_secs(), 3_720);
        assert_eq!(cfg.validator_quorum(), 3, "quorum byte untouched");
        assert_eq!(
            cfg.pending_submission_count(),
            0x0B_EE,
            "pending count untouched"
        );

        // Negative and absurd inputs clamp instead of wrapping or panicking.
        cfg.add_review_debt_secs(-5);
        assert_eq!(cfg.review_debt_secs(), 3_720);
        cfg.add_review_debt_secs(i64::MAX);
        assert_eq!(cfg.review_debt_secs(), u32::MAX);
    }

    #[test]
    fn test_task_is_contest_task_requires_schema_and_type() {
        // Schema-1 Competitive is a contest…
        let mut contest = Task {
            task_type: TaskType::Competitive,
            ..Task::default()
        };
        contest.set_task_schema(Task::TASK_SCHEMA_CONTEST_AWARE);
        assert!(contest.is_contest_task());

        // …but schema-0 Competitive (a pre-batch-3 task) is NOT — it keeps
        // its legacy semantics (backward-compatibility rule, spec §2).
        let legacy = Task {
            task_type: TaskType::Competitive,
            ..Task::default()
        };
        assert!(!legacy.is_contest_task());

        // …and a schema-1 non-Competitive task is not a contest either.
        let mut exclusive = Task::default();
        exclusive.set_task_schema(Task::TASK_SCHEMA_CONTEST_AWARE);
        assert!(!exclusive.is_contest_task());
    }

    // === Batch-2 P5.2: Store size + handle floor ===

    #[test]
    fn test_store_size() {
        test_size_constant!(Store);
    }

    /// Spec pin (P5.2 §7.1): the ratified layout is exactly 754 bytes incl.
    /// discriminator. Revert-sensitive against any field add/reorder.
    #[test]
    fn test_store_size_matches_spec() {
        assert_eq!(Store::SIZE, 754);
        assert_eq!(<Store as anchor_lang::Space>::INIT_SPACE, 746);
    }

    #[test]
    fn test_store_reserved_fields_guard() {
        let mut s = Store::default();
        assert!(s.validate_reserved_fields());
        s._reserved[63] = 1;
        assert!(!s.validate_reserved_fields());
    }

    fn handle_bytes(s: &str) -> [u8; 32] {
        let mut h = [0u8; 32];
        h[..s.len()].copy_from_slice(s.as_bytes());
        h
    }

    #[test]
    fn test_store_handle_accepts_valid_handles() {
        for h in ["abc", "acme", "a-1", "store-1", "abcdefghij0123456789"] {
            assert!(validate_store_handle(&handle_bytes(h)), "rejected {h}");
        }
    }

    // Revert-sensitive: dropping the length / charset / first-char / padding
    // checks in validate_store_handle turns the matching case red.
    #[test]
    fn test_store_handle_rejects_bad_handles() {
        // Too short / too long (21 chars).
        assert!(!validate_store_handle(&handle_bytes("ab")));
        assert!(!validate_store_handle(&handle_bytes(
            "abcdefghij0123456789x"
        )));
        // Empty / all-zero.
        assert!(!validate_store_handle(&[0u8; 32]));
        // Uppercase, underscore, dot, space.
        assert!(!validate_store_handle(&handle_bytes("Acme")));
        assert!(!validate_store_handle(&handle_bytes("ac_me")));
        assert!(!validate_store_handle(&handle_bytes("ac.me")));
        assert!(!validate_store_handle(&handle_bytes("ac me")));
        // Leading dash (first char must be alphanumeric).
        assert!(!validate_store_handle(&handle_bytes("-abc")));
        // Embedded NUL then junk (non-canonical padding).
        let mut sneaky = handle_bytes("abc");
        sneaky[10] = b'x';
        assert!(!validate_store_handle(&sneaky));
    }

    // === Batch-2 A5: AgentStats reserved-carve rating rollup ===

    /// The `AgentStats` layout is size-pinned so a future P6.6 rating-rollup carve
    /// out of `_reserved` needs no migration.
    #[test]
    fn test_agent_stats_size_pinned() {
        test_size_constant!(AgentStats);
        assert_eq!(AgentStats::SIZE, 8 + 32 + 5 * 8 + 8 + 1 + 32);
        let s = AgentStats::default();
        assert!(s.validate_reserved_fields());
    }

    // === Batch-2 A2: ModerationConfig liveness-window reserved accessors ===

    #[test]
    fn test_moderation_config_liveness_window_accessor_round_trip() {
        let mut c = ModerationConfig::default();
        // Zeroed reserved bytes in a legacy config read as 0 = default.
        assert_eq!(c.liveness_window_secs(), 0);
        c.set_liveness_window_secs(7_776_000);
        assert_eq!(c.liveness_window_secs(), 7_776_000);
        // The accessor must not clobber the remaining reserved tail.
        assert_eq!(c._reserved[4], 0);
        assert_eq!(c._reserved[5], 0);
        c.set_liveness_window_secs(0);
        assert_eq!(c.liveness_window_secs(), 0);
    }

    // === Revision 9 accounts (accountable review) ===

    #[test]
    fn test_task_marker_size() {
        test_size_constant!(TaskMarker);
        assert_eq!(TaskMarker::SIZE, 56);
        assert_eq!(<TaskMarker as anchor_lang::Space>::INIT_SPACE, 48);
    }

    #[test]
    fn test_dispute_bond_size() {
        test_size_constant!(DisputeBond);
        assert_eq!(DisputeBond::SIZE, 186);
        assert_eq!(<DisputeBond as anchor_lang::Space>::INIT_SPACE, 178);
    }

    #[test]
    fn test_creator_stats_size() {
        test_size_constant!(CreatorStats);
        assert_eq!(CreatorStats::SIZE, 129);
        assert_eq!(<CreatorStats as anchor_lang::Space>::INIT_SPACE, 121);
    }

    /// Design Appendix A pins the three discriminators; clients decode by them.
    #[test]
    fn rev9_account_discriminators_match_the_design() {
        assert_eq!(
            TaskMarker::DISCRIMINATOR,
            &[0xc1, 0x0b, 0xc0, 0xc8, 0x33, 0xd0, 0x6c, 0xff]
        );
        assert_eq!(
            DisputeBond::DISCRIMINATOR,
            &[0x34, 0x66, 0x73, 0xaf, 0x6f, 0xdc, 0x08, 0x4f]
        );
        assert_eq!(
            CreatorStats::DISCRIMINATOR,
            &[0xef, 0x9e, 0x70, 0xed, 0xe3, 0x52, 0x61, 0x81]
        );
        // A marker must never decode as a Task (and the reverse).
        assert_ne!(TaskMarker::DISCRIMINATOR, Task::DISCRIMINATOR);
    }

    #[test]
    fn task_marker_writer_round_trips_and_pins_the_layout() {
        let creator = Pubkey::new_unique();
        let marker = TaskMarker::for_closed_task(
            creator,
            TaskStatus::Completed,
            TaskMarker::FLAG_ENDED_LIVE_HIRE | TaskMarker::FLAG_FEE_QUALIFIED,
            1_700_000_123,
        )
        .unwrap();
        let mut data = vec![0xaau8; TaskMarker::SIZE];
        marker.write_to(&mut data).unwrap();

        // Exact byte layout: discriminator, creator, status, flags, closed_at, reserved.
        assert_eq!(&data[..8], TaskMarker::DISCRIMINATOR);
        assert_eq!(&data[8..40], creator.as_ref());
        assert_eq!(data[40], 3);
        assert_eq!(data[41], 0b11);
        assert_eq!(&data[42..50], &1_700_000_123i64.to_le_bytes());
        assert_eq!(&data[50..56], &[0u8; 6]);

        let back = TaskMarker::try_deserialize(&mut &data[..]).unwrap();
        assert_eq!(back.creator, creator);
        assert_eq!(back.status, 3);
        assert!(back.validate_reserved_fields());
        // The marker bytes are not a Task.
        assert!(Task::try_deserialize(&mut &data[..]).is_err());
    }

    #[test]
    fn task_marker_refuses_non_terminal_status_bad_flags_and_wrong_size() {
        let creator = Pubkey::new_unique();
        for status in [
            TaskStatus::Open,
            TaskStatus::InProgress,
            TaskStatus::PendingValidation,
            TaskStatus::Disputed,
            TaskStatus::RejectFrozen,
        ] {
            assert!(TaskMarker::for_closed_task(creator, status, 0, 1).is_err());
        }
        let cancelled = TaskMarker::for_closed_task(creator, TaskStatus::Cancelled, 0, 1).unwrap();
        assert_eq!(cancelled.status, 4);
        assert!(TaskMarker::for_closed_task(creator, TaskStatus::Completed, 0b100, 1).is_err());

        // Wrong buffer sizes are refused (a resize must come first).
        let mut short = vec![0u8; TaskMarker::SIZE - 1];
        assert!(cancelled.write_to(&mut short).is_err());
        let mut long = vec![0u8; Task::SIZE];
        assert!(cancelled.write_to(&mut long).is_err());

        // A tampered reserved byte or status fails the canonical check.
        let mut bad = cancelled.clone();
        bad._reserved[5] = 1;
        assert!(!bad.validate_reserved_fields());
        let mut bad = cancelled;
        bad.status = 2;
        assert!(!bad.validate_reserved_fields());
    }

    /// Revision 9 (C): a moderation record's rent follows who paid it.
    #[test]
    fn task_moderation_rent_follows_the_payer_role() {
        let creator = Pubkey::new_unique();
        let moderator = Pubkey::new_unique();
        let mut record = TaskModeration {
            creator,
            moderator,
            ..TaskModeration::default()
        };
        // Records written before revision 9 read 0: the moderator paid.
        assert_eq!(record.rent_payer_role(), 0);
        assert_eq!(record.rent_recipient(), moderator);
        record.set_rent_payer_role(MODERATION_RENT_PAYER_CREATOR);
        assert_eq!(record._reserved[0], 1);
        assert_eq!(record.rent_recipient(), creator);
        // Any other value is not the creator role and keeps the moderator.
        record.set_rent_payer_role(2);
        assert_eq!(record.rent_recipient(), moderator);
        assert_eq!(&record._reserved[1..], &[0u8; 6]);
    }

    #[test]
    fn dispute_bond_kinds_and_reserved_guard() {
        assert_eq!(DisputeBond::KIND_REJECTION, 0);
        assert_eq!(DisputeBond::KIND_TASK_DISPUTE, 1);
        let mut b = DisputeBond::default();
        assert!(b.validate_reserved_fields());
        b._reserved[23] = 1;
        assert!(!b.validate_reserved_fields());
    }

    #[test]
    fn creator_stats_init_if_fresh_is_idempotent() {
        let wallet = Pubkey::new_unique();
        let mut s = CreatorStats::default();
        s.init_if_fresh(wallet, 4);
        assert_eq!(s.wallet, wallet);
        assert_eq!(s.bump, 4);
        assert!(s.validate_reserved_fields());
        s.rejections = 2;
        s.init_if_fresh(Pubkey::new_unique(), 9);
        assert_eq!(s.wallet, wallet, "identity must not be overwritten");
        assert_eq!(s.bump, 4);
        assert_eq!(s.rejections, 2);
    }

    // Revision 9 (A): `freeze_kind` is a value-only carve of `_reserved[2]`; it
    // must not disturb the quorum counters in `[0]`/`[1]` or the tail `[3..5]`,
    // and a legacy all-zero account reads as a revision 8 freeze.
    // Revision 9 (B): the bond's ruling deadline is the last second of the
    // dispute's own ruling window, from either bound.
    #[test]
    fn dispute_last_ruling_second_matches_the_resolution_window() {
        for (voting_deadline, expires_at) in [
            (1_000, 5_000),
            (1_000, 1_050),
            (1_000, 1_119),
            (1_000, 1_120),
        ] {
            let d = Dispute {
                voting_deadline,
                expires_at,
                ..Dispute::default()
            };
            let last = d.last_ruling_second();
            assert!(d.resolution_window_open(last));
            assert!(!d.resolution_window_open(last + 1));
            assert!(d.expiry_window_open(last + 1));
        }
    }

    #[test]
    fn task_submission_freeze_kind_carve_is_value_only() {
        let mut s = TaskSubmission::default();
        assert_eq!(
            s.freeze_kind(),
            0,
            "legacy zero bytes read as a revision 8 freeze"
        );
        s.set_approval_count(3);
        s.set_rejection_count(4);
        s.set_freeze_kind(crate::instructions::constants::FREEZE_KIND_DISPUTABLE);
        assert_eq!(s.freeze_kind(), 1);
        assert_eq!(s._reserved, [3, 4, 1, 0, 0]);
        s.clear_validation_counts();
        assert_eq!(
            s.freeze_kind(),
            1,
            "clearing the quorum counters keeps the freeze kind"
        );
        assert_eq!(TaskSubmission::SIZE, 273);
    }

    #[test]
    fn rev9_surface_constant_follows_revision_8() {
        assert_eq!(ProtocolConfig::SURFACE_REVISION_FEE_QUALIFIED_RATINGS, 8);
        assert_eq!(ProtocolConfig::SURFACE_REVISION_ACCOUNTABLE_REVIEW, 9);
        assert_eq!(
            ProtocolConfig::SURFACE_REVISION_ACCOUNTABLE_REVIEW,
            ProtocolConfig::SURFACE_REVISION_FEE_QUALIFIED_RATINGS + 1
        );
        // Surface 9: this binary implements revision 9.
        assert_eq!(
            ProtocolConfig::SURFACE_REVISION_CURRENT,
            ProtocolConfig::SURFACE_REVISION_ACCOUNTABLE_REVIEW
        );
    }
}
