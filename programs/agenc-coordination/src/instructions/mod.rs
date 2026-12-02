//! Instruction handlers for AgenC Coordination Protocol
//!
//! # Module Organization
//!
//! Each instruction module exports:
//! - An accounts context struct (e.g., `ClaimTask`) with `#[derive(Accounts)]`
//! - A handler function (usually named `handler`)
//!
//! # Why Glob Re-exports?
//!
//! The `pub use module::*` pattern is intentional here. The Anchor framework's
//! `#[derive(Accounts)]` macro generates additional types (like `__client_accounts_*`)
//! that must be accessible from the crate root for the `#[program]` macro to work
//! correctly. These generated types are not part of the public API but are required
//! for Anchor's code generation.
//!
//! The `#[allow(ambiguous_glob_reexports)]` attributes suppress warnings when
//! multiple modules export items with the same name (e.g., `handler`). These
//! handlers are accessed via their module path (e.g., `claim_task::handler`)
//! rather than directly, so the ambiguity doesn't affect usage.

#[cfg(not(feature = "mainnet-canary"))]
pub mod agent_stats_helpers;
#[cfg(not(feature = "mainnet-canary"))]
pub mod bid_settlement_helpers;
#[cfg(not(feature = "mainnet-canary"))]
pub mod bond_helpers;
#[cfg(not(feature = "mainnet-canary"))]
pub mod claim_deposit_helpers;
pub mod completion_helpers;
pub mod constants;
#[cfg(not(feature = "mainnet-canary"))]
pub mod creator_stats_helpers;
#[cfg(not(feature = "mainnet-canary"))]
pub mod dispute_bond_helpers;
#[cfg(not(feature = "mainnet-canary"))]
pub mod dispute_helpers;
#[cfg(not(feature = "mainnet-canary"))]
pub mod dispute_rejection;
pub mod lamport_transfer;
pub mod launch_controls;
pub(crate) mod program_account_helpers;
pub mod rate_limit_helpers;
#[cfg(not(feature = "mainnet-canary"))]
pub mod record_account_helpers;
pub mod slash_helpers;
pub mod task_init_helpers;
pub mod task_parent_helpers;
pub mod task_validation_helpers;
#[cfg(feature = "spl-token-rewards")]
pub mod token_helpers;
pub mod validation;
#[cfg(all(not(feature = "mainnet-canary"), feature = "private-zk"))]
pub mod zk_config_helpers;

pub mod accept_task_result;
#[cfg(not(feature = "mainnet-canary"))]
pub mod apply_dispute_slash;
#[cfg(not(feature = "mainnet-canary"))]
pub mod apply_initiator_slash;
#[cfg(not(feature = "mainnet-canary"))]
pub mod assign_dispute_resolver;
#[cfg(not(feature = "mainnet-canary"))]
pub mod assign_moderation_attestor;
#[cfg(not(feature = "mainnet-canary"))]
pub mod attestor_exit;
#[cfg(not(feature = "mainnet-canary"))]
pub mod auto_accept_task_result;
#[cfg(not(feature = "mainnet-canary"))]
pub mod bid_marketplace;
#[cfg(not(feature = "mainnet-canary"))]
pub mod cancel_dispute;
#[cfg(not(feature = "mainnet-canary"))]
pub mod cancel_proposal;
pub mod cancel_task;
pub mod claim_task;
#[cfg(not(feature = "mainnet-canary"))]
pub mod close_task;
#[cfg(not(feature = "mainnet-canary"))]
pub mod complete_task;
#[cfg(all(not(feature = "mainnet-canary"), feature = "private-zk"))]
pub mod complete_task_private;
#[cfg(not(feature = "mainnet-canary"))]
pub mod configure_task_creation_quota;
pub mod configure_task_moderation;
pub mod configure_task_validation;
#[cfg(not(feature = "mainnet-canary"))]
pub mod create_dependent_task;
#[cfg(not(feature = "mainnet-canary"))]
pub mod create_goods_listing;
#[cfg(not(feature = "mainnet-canary"))]
pub mod create_proposal;
#[cfg(not(feature = "mainnet-canary"))]
pub mod create_service_listing;
pub mod create_task;
#[cfg(not(feature = "mainnet-canary"))]
pub mod create_task_humanless;
#[cfg(not(feature = "mainnet-canary"))]
pub mod delegate_reputation;
pub mod deregister_agent;
#[cfg(not(feature = "mainnet-canary"))]
pub mod distribute_ghost_share;
#[cfg(not(feature = "mainnet-canary"))]
pub mod execute_proposal;
pub mod expire_claim;
#[cfg(not(feature = "mainnet-canary"))]
pub mod expire_dispute;
#[cfg(not(feature = "mainnet-canary"))]
pub mod hire_from_listing;
#[cfg(not(feature = "mainnet-canary"))]
pub mod hire_from_listing_humanless;
#[cfg(not(feature = "mainnet-canary"))]
pub mod initialize_governance;
pub mod initialize_protocol;
#[cfg(all(not(feature = "mainnet-canary"), feature = "private-zk"))]
pub mod initialize_zk_config;
#[cfg(not(feature = "mainnet-canary"))]
pub mod initiate_dispute;
pub mod migrate;
#[cfg(not(feature = "mainnet-canary"))]
pub mod moderation_block;
#[cfg(not(feature = "mainnet-canary"))]
pub mod moderation_gate_helpers;
#[cfg(not(feature = "mainnet-canary"))]
pub mod moderation_heartbeat;
#[cfg(not(feature = "mainnet-canary"))]
pub mod post_completion_bond;
#[cfg(not(feature = "mainnet-canary"))]
pub mod post_to_feed;
#[cfg(not(feature = "mainnet-canary"))]
pub mod purchase_good;
#[cfg(not(feature = "mainnet-canary"))]
pub mod purchase_skill;
#[cfg(not(feature = "mainnet-canary"))]
pub mod rate_hire;
#[cfg(not(feature = "mainnet-canary"))]
pub mod rate_skill;
#[cfg(not(feature = "mainnet-canary"))]
pub mod reclaim_completion_bond;
#[cfg(not(feature = "mainnet-canary"))]
pub mod reclaim_orphan_task_child;
#[cfg(not(feature = "mainnet-canary"))]
pub mod reclaim_terminal_claim;
#[cfg(not(feature = "mainnet-canary"))]
pub mod record_agent_verification;
#[cfg(not(feature = "mainnet-canary"))]
pub mod record_listing_moderation;
pub mod record_task_moderation;
pub mod register_agent;
#[cfg(not(feature = "mainnet-canary"))]
pub mod register_moderation_attestor;
#[cfg(not(feature = "mainnet-canary"))]
pub mod register_skill;
#[cfg(not(feature = "mainnet-canary"))]
pub mod reject_and_freeze;
#[cfg(not(feature = "mainnet-canary"))]
pub mod reject_frozen_exits;
pub mod reject_task_result;
#[cfg(not(feature = "mainnet-canary"))]
pub mod release_claim;
#[cfg(not(feature = "mainnet-canary"))]
pub mod repair_dispute_initiator_counter;
#[cfg(not(feature = "mainnet-canary"))]
pub mod request_changes;
#[cfg(not(feature = "mainnet-canary"))]
pub mod required_files;
#[cfg(not(feature = "mainnet-canary"))]
pub use required_files::{ConfigureRequiredFilesVerifiers, EnableRequiredFiles};
#[cfg(not(feature = "mainnet-canary"))]
pub(crate) use required_files::{
    __client_accounts_configure_required_files_verifiers, __client_accounts_enable_required_files,
};
#[cfg(not(feature = "mainnet-canary"))]
pub mod resolve_dispute;
#[cfg(not(feature = "mainnet-canary"))]
pub mod revoke_agent_verification;
#[cfg(not(feature = "mainnet-canary"))]
pub mod revoke_delegation;
#[cfg(not(feature = "mainnet-canary"))]
pub mod revoke_dispute_resolver;
#[cfg(not(feature = "mainnet-canary"))]
pub mod revoke_moderation_attestor;
#[cfg(not(feature = "mainnet-canary"))]
pub mod set_default_trust_list;
#[cfg(not(feature = "mainnet-canary"))]
pub mod set_service_listing_state;
pub mod set_task_job_spec;
#[cfg(not(feature = "mainnet-canary"))]
pub mod settle_dispute_claim;
#[cfg(not(feature = "mainnet-canary"))]
pub mod stake_reputation;
#[cfg(not(feature = "mainnet-canary"))]
pub mod stamp_release_surface;
#[cfg(not(feature = "mainnet-canary"))]
pub mod store_identity;
pub mod submit_task_result;
pub mod suspend_agent;
pub mod unsuspend_agent;
pub mod update_agent;
#[cfg(not(feature = "mainnet-canary"))]
pub mod update_goods_listing;
pub mod update_launch_controls;
pub mod update_multisig;
pub mod update_protocol_fee;
pub mod update_rate_limits;
#[cfg(not(feature = "mainnet-canary"))]
pub mod update_service_listing;
#[cfg(not(feature = "mainnet-canary"))]
pub mod update_skill;
#[cfg(not(feature = "mainnet-canary"))]
pub mod update_state;
pub mod update_treasury;
#[cfg(all(not(feature = "mainnet-canary"), feature = "private-zk"))]
pub mod update_zk_image_id;
#[cfg(not(feature = "mainnet-canary"))]
pub mod upvote_post;
#[cfg(not(feature = "mainnet-canary"))]
pub mod validate_task_result;
// P6.3: `vote_dispute` (and the per-case arbiter vote/quorum machinery) retired —
// disputes are decided by a threshold-approved protocol authority or a
// threshold-seated assigned resolver, not a per-case vote tally.
#[cfg(not(feature = "mainnet-canary"))]
pub mod vote_proposal;
#[cfg(not(feature = "mainnet-canary"))]
pub mod withdraw_reputation_stake;

// Glob re-exports are required for Anchor's #[program] macro to access generated
// types from #[derive(Accounts)]. See module documentation for details.
#[allow(ambiguous_glob_reexports)]
pub use accept_task_result::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use apply_dispute_slash::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use apply_initiator_slash::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use assign_dispute_resolver::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use assign_moderation_attestor::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use attestor_exit::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use auto_accept_task_result::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use bid_marketplace::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use cancel_dispute::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use cancel_proposal::*;
#[allow(ambiguous_glob_reexports)]
pub use cancel_task::*;
#[allow(ambiguous_glob_reexports)]
pub use claim_task::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use close_task::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use complete_task::*;
#[cfg(all(not(feature = "mainnet-canary"), feature = "private-zk"))]
#[allow(ambiguous_glob_reexports)]
pub use complete_task_private::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use configure_task_creation_quota::*;
#[allow(ambiguous_glob_reexports)]
pub use configure_task_moderation::*;
#[allow(ambiguous_glob_reexports)]
pub use configure_task_validation::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use create_dependent_task::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use create_goods_listing::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use create_proposal::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use create_service_listing::*;
pub use create_task::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use create_task_humanless::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use delegate_reputation::*;
#[allow(ambiguous_glob_reexports)]
pub use deregister_agent::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use dispute_rejection::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use distribute_ghost_share::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use execute_proposal::*;
#[allow(ambiguous_glob_reexports)]
pub use expire_claim::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use expire_dispute::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use hire_from_listing::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use hire_from_listing_humanless::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use initialize_governance::*;
#[allow(ambiguous_glob_reexports)]
pub use initialize_protocol::*;
#[cfg(all(not(feature = "mainnet-canary"), feature = "private-zk"))]
#[allow(ambiguous_glob_reexports)]
pub use initialize_zk_config::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use initiate_dispute::*;
#[allow(ambiguous_glob_reexports)]
pub use migrate::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use moderation_block::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use moderation_heartbeat::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use post_completion_bond::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use post_to_feed::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use purchase_good::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use purchase_skill::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use rate_hire::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use rate_skill::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use reclaim_completion_bond::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use reclaim_orphan_task_child::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use reclaim_terminal_claim::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use record_agent_verification::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use record_listing_moderation::*;
#[allow(ambiguous_glob_reexports)]
pub use record_task_moderation::*;
#[allow(ambiguous_glob_reexports)]
pub use register_agent::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use register_moderation_attestor::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use register_skill::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use reject_and_freeze::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use reject_frozen_exits::*;
#[allow(ambiguous_glob_reexports)]
pub use reject_task_result::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use release_claim::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use repair_dispute_initiator_counter::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use request_changes::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use resolve_dispute::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use revoke_agent_verification::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use revoke_delegation::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use revoke_dispute_resolver::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use revoke_moderation_attestor::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use set_default_trust_list::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use set_service_listing_state::*;
#[allow(ambiguous_glob_reexports)]
pub use set_task_job_spec::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use settle_dispute_claim::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use stake_reputation::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use stamp_release_surface::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use store_identity::*;
#[allow(ambiguous_glob_reexports)]
pub use submit_task_result::*;
#[allow(ambiguous_glob_reexports)]
pub use suspend_agent::*;
#[allow(ambiguous_glob_reexports)]
pub use unsuspend_agent::*;
#[allow(ambiguous_glob_reexports)]
pub use update_agent::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use update_goods_listing::*;
#[allow(ambiguous_glob_reexports)]
pub use update_launch_controls::*;
#[allow(ambiguous_glob_reexports)]
pub use update_multisig::*;
#[allow(ambiguous_glob_reexports)]
pub use update_protocol_fee::*;
#[allow(ambiguous_glob_reexports)]
pub use update_rate_limits::*;
#[cfg(not(feature = "mainnet-canary"))]
pub use update_service_listing::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use update_skill::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use update_state::*;
#[allow(ambiguous_glob_reexports)]
pub use update_treasury::*;
#[cfg(all(not(feature = "mainnet-canary"), feature = "private-zk"))]
#[allow(ambiguous_glob_reexports)]
pub use update_zk_image_id::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use upvote_post::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use validate_task_result::*;
// P6.3: `vote_dispute` re-export removed alongside the instruction.
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use vote_proposal::*;
#[cfg(not(feature = "mainnet-canary"))]
#[allow(ambiguous_glob_reexports)]
pub use withdraw_reputation_stake::*;
