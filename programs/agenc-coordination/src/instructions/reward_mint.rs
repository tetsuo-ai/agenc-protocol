//! Multisig admission applies only at ingress. Disabling a mint never closes custody.

use super::token_helpers::{ata_address, ensure_ata, AssociatedToken};
use crate::errors::CoordinationError;
use crate::events::RewardMintUpdated;
use crate::state::{ProtocolConfig, RewardMint};
use crate::utils::multisig::{require_multisig_threshold, unique_account_infos};
use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token};

#[derive(Accounts)]
pub struct SetRewardMint<'info> {
    #[account(seeds = [b"protocol"], bump = protocol_config.bump)]
    pub protocol_config: Box<Account<'info, ProtocolConfig>>,
    pub reward_mint: Account<'info, Mint>,
    #[account(init_if_needed, payer = authority, space = RewardMint::SIZE,
        seeds = [RewardMint::SEED, reward_mint.key().as_ref()], bump)]
    pub entry: Account<'info, RewardMint>,
    /// CHECK: Configured treasury, used as the token authority.
    #[account(address = protocol_config.treasury)]
    pub treasury: UncheckedAccount<'info>,
    /// CHECK: Canonical address even on removal. Checked and created on enable.
    #[account(mut, address = ata_address(&treasury.key(), &reward_mint.key()))]
    pub treasury_token_account: UncheckedAccount<'info>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
}

pub fn set_mint(
    ctx: Context<SetRewardMint>,
    enabled: bool,
    min_reward: u64,
    min_deposit: u64,
    min_bond: u64,
) -> Result<()> {
    let a = ctx.accounts;
    require_multisig_threshold(
        &a.protocol_config,
        &unique_account_infos(ctx.remaining_accounts),
    )?;
    let entry = &mut a.entry;
    let mint = a.reward_mint.key();
    if enabled {
        require!(
            min_reward > 0 && min_deposit > 0 && min_bond > 0,
            CoordinationError::InvalidInput
        );
        ensure_ata(
            &a.treasury_token_account,
            &a.authority,
            &a.treasury,
            &a.reward_mint.to_account_info(),
            &a.system_program,
            &a.token_program,
            &a.associated_token_program,
        )?;
        entry.set_inner(RewardMint {
            mint,
            decimals: a.reward_mint.decimals,
            enabled,
            min_reward,
            min_deposit,
            min_bond,
            bump: ctx.bumps.entry,
        });
    } else {
        require!(
            entry.mint == mint && entry.enabled,
            CoordinationError::RewardMintNotAllowed
        );
        require!(
            min_reward == 0 && min_deposit == 0 && min_bond == 0,
            CoordinationError::InvalidInput
        );
        entry.enabled = false;
    }
    emit!(RewardMintUpdated {
        mint,
        decimals: entry.decimals,
        enabled,
        min_reward: entry.min_reward,
        min_deposit: entry.min_deposit,
        min_bond: entry.min_bond,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

pub(crate) fn allowed(info: &AccountInfo, mint: Pubkey) -> Result<RewardMint> {
    let (address, bump) =
        Pubkey::find_program_address(&[RewardMint::SEED, mint.as_ref()], &crate::ID);
    require!(
        info.key() == address && info.owner == &crate::ID && info.data_len() == RewardMint::SIZE,
        CoordinationError::RewardMintNotAllowed
    );
    let entry = RewardMint::try_deserialize(&mut &info.try_borrow_data()?[..])
        .map_err(|_| error!(CoordinationError::RewardMintNotAllowed))?;
    require!(
        entry.enabled && entry.mint == mint && entry.bump == bump,
        CoordinationError::RewardMintNotAllowed
    );
    Ok(entry)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_fake_disabled_and_cross_mint_entries() {
        assert_eq!(RewardMint::SIZE, 67);
        let mint = Pubkey::new_unique();
        let (key, bump) =
            Pubkey::find_program_address(&[RewardMint::SEED, mint.as_ref()], &crate::ID);
        let mut entry = RewardMint {
            mint,
            enabled: true,
            bump,
            ..Default::default()
        };
        let check = |entry: &RewardMint, address: Pubkey, owner: Pubkey| {
            let mut data = Vec::new();
            entry.try_serialize(&mut data).unwrap();
            let mut balance = 1;
            let info = AccountInfo::new(
                &address,
                false,
                false,
                &mut balance,
                &mut data,
                &owner,
                false,
                0,
            );
            allowed(&info, mint).is_ok()
        };
        assert!(check(&entry, key, crate::ID));
        assert!(!check(&entry, key, Pubkey::new_unique()));
        assert!(!check(&entry, Pubkey::new_unique(), crate::ID));
        entry.enabled = false;
        assert!(!check(&entry, key, crate::ID));
        entry.enabled = true;
        entry.mint = Pubkey::new_unique();
        assert!(!check(&entry, key, crate::ID));
    }
}
