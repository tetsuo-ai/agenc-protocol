//! Task token accounting. Only the canonical escrow ATA holds tokens.
//! Admission is checked once. A blocked payee keeps a wallet-bound credit
//! independent of the Task and TaskEscrow accounts' lifetimes.

use super::claim_deposit_helpers::bps_with_floor;
use super::constants::{CLAIM_DEPOSIT_BPS, DISPUTE_BOND_BPS};
use super::program_account_helpers::{close_program_account, deserialize_program_account};
use super::record_account_helpers::create_record_if_missing;
use super::reward_mint::allowed;
use super::token_helpers::{
    ata_address, close_token_account_account_info, ensure_ata, require_token_program,
    transfer_tokens_from_escrow_account_info, validate_token_escrow_account,
    validate_unchecked_token_mint,
};
use crate::errors::CoordinationError;
use crate::events::{ClaimDepositSettled, TokenCreditDeferred, TokenCreditWithdrawn};
use crate::state::{RewardMint, Task, TokenCredit, TokenLedger};
use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub(crate) fn split_prefix<'a, 'info>(
    remaining: &'a [AccountInfo<'info>],
    count: usize,
) -> Result<(&'a [AccountInfo<'info>], &'a [AccountInfo<'info>])> {
    remaining
        .split_at_checked(count)
        .ok_or_else(|| error!(CoordinationError::MissingTokenAccounts))
}

pub(crate) fn meta<'a, 'info>(
    accounts: &'a [AccountInfo<'info>],
    index: usize,
) -> Result<&'a AccountInfo<'info>> {
    accounts
        .get(index)
        .ok_or_else(|| error!(CoordinationError::MissingTokenAccounts))
}

pub(crate) fn named<'info>(
    account: &Option<impl ToAccountInfo<'info>>,
) -> Result<AccountInfo<'info>> {
    account
        .as_ref()
        .map(ToAccountInfo::to_account_info)
        .ok_or_else(|| error!(CoordinationError::MissingTokenAccounts))
}

pub(crate) fn check_mint(info: &AccountInfo, expected: Pubkey) -> Result<u8> {
    require!(
        info.key() == expected && info.owner == &token::ID,
        CoordinationError::InvalidTokenMint
    );
    let mint = Mint::try_deserialize(&mut &info.try_borrow_data()?[..])
        .map_err(|_| error!(CoordinationError::InvalidTokenMint))?;
    Ok(mint.decimals)
}

fn terms(task: &Task, entry: &RewardMint) -> Result<(u64, u64)> {
    require!(
        task.reward_amount >= entry.min_reward,
        CoordinationError::RewardTooSmall
    );
    let share = task
        .reward_amount
        .checked_div(u64::from(task.required_completions))
        .ok_or(CoordinationError::ArithmeticOverflow)?;
    Ok((
        bps_with_floor(share, CLAIM_DEPOSIT_BPS, entry.min_deposit)?,
        bps_with_floor(share, DISPUTE_BOND_BPS, entry.min_bond)?,
    ))
}

fn post<'info>(
    program: &AccountInfo<'info>,
    mint: &Pubkey,
    wallet: &AccountInfo<'info>,
    source: &AccountInfo<'info>,
    vault: &AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    require!(
        source.key() == ata_address(wallet.key, mint) && wallet.is_signer && source.is_writable,
        CoordinationError::InvalidTokenAccountOwner
    );
    validate_unchecked_token_mint(source, mint, wallet.key)?;
    token::transfer(
        CpiContext::new(
            program.clone(),
            Transfer {
                from: source.clone(),
                to: vault.clone(),
                authority: wallet.clone(),
            },
        ),
        amount,
    )
    .map_err(|_| error!(CoordinationError::TokenTransferFailed))
}

/// Shared by the wallet-only create and both hire instructions. These
/// instructions have no named token accounts on the revision 9 wire.
pub(crate) fn fund_from_prefix<'info>(
    task: &Account<'info, Task>,
    ingress: &[AccountInfo<'info>],
    creator: &AccountInfo<'info>,
    escrow: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
) -> Result<()> {
    fund(
        task,
        ingress,
        creator,
        escrow,
        system,
        meta(ingress, 2)?,
        meta(ingress, 3)?,
        meta(ingress, 4)?,
        meta(ingress, 5)?,
        meta(ingress, 6)?,
    )
}

#[inline(never)]
pub(crate) fn fund<'info>(
    task: &Account<'info, Task>,
    ingress: &[AccountInfo<'info>],
    creator: &AccountInfo<'info>,
    escrow: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    buyer: &AccountInfo<'info>,
    vault: &AccountInfo<'info>,
    program: &AccountInfo<'info>,
    associated: &AccountInfo<'info>,
) -> Result<()> {
    let expected = task
        .reward_mint
        .ok_or(CoordinationError::InvalidTokenMint)?;
    let entry = allowed(meta(ingress, 0)?, expected)?;
    require!(
        check_mint(mint, expected)? == entry.decimals,
        CoordinationError::InvalidTokenMint
    );
    let (deposit, bond) = terms(task, &entry)?;
    let key = task.key();
    let ledger = meta(ingress, 1)?;
    let (address, bump) = ledger_address(&key);
    require!(
        ledger.key() == address
            && ledger.is_writable
            && escrow.key() == task.escrow
            && creator.key() == task.creator,
        CoordinationError::InvalidTokenLedger
    );
    require!(
        create_record_if_missing(
            ledger,
            creator,
            system,
            &[TokenLedger::SEED, key.as_ref(), &[bump]],
            TokenLedger::SIZE
        )?,
        CoordinationError::InvalidTokenLedger
    );
    TokenLedger {
        task: key,
        mint: expected,
        creator: task.creator,
        deposit,
        bond,
        ..Default::default()
    }
    .try_serialize(&mut &mut ledger.try_borrow_mut_data()?[..])?;
    ensure_ata(buyer, creator, creator, mint, system, program, associated)?;
    ensure_ata(vault, creator, escrow, mint, system, program, associated)?;
    validate_token_escrow_account(vault, &expected, escrow.key)?;
    post(
        program,
        &expected,
        creator,
        buyer,
        vault,
        task.reward_amount,
    )
}

fn ledger_address(task: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[TokenLedger::SEED, task.as_ref()], &crate::ID)
}

/// A submitted peer already got its deposit back. The last reward can have
/// closed custody before that peer's claim rent is swept. Only the exact
/// empty ledger PDA proves there is no token liability left.
pub(crate) fn has_live_ledger(task: Pubkey, remaining: &[AccountInfo]) -> Result<bool> {
    let record = meta(remaining, 0)?;
    require!(
        record.key() == ledger_address(&task).0,
        CoordinationError::InvalidTokenLedger
    );
    Ok(record.owner != &system_program::ID || !record.data_is_empty())
}

fn add_credit(ledger: &mut TokenLedger, wallet: Pubkey, amount: u64) -> Result<()> {
    if let Some(credit) = ledger.credits.iter_mut().find(|c| c.wallet == wallet) {
        credit.amount = credit
            .amount
            .checked_add(amount)
            .ok_or(CoordinationError::ArithmeticOverflow)?;
    } else {
        ledger.credits.push(TokenCredit {
            wallet,
            amount,
            rent_lamports: 0,
        });
    }
    Ok(())
}

fn destination_ready(ata: &AccountInfo, wallet: &Pubkey, mint: &Pubkey) -> Result<bool> {
    require!(
        ata.key() == ata_address(wallet, mint) && ata.is_writable,
        CoordinationError::InvalidTokenAccountOwner
    );
    if ata.owner == &system_program::ID && ata.data_is_empty() {
        return Ok(false);
    }
    require!(
        ata.owner == &token::ID,
        CoordinationError::InvalidTokenAccountOwner
    );
    let data = TokenAccount::try_deserialize(&mut &ata.try_borrow_data()?[..])
        .map_err(|_| error!(CoordinationError::InvalidTokenAccountOwner))?;
    require!(data.mint == *mint, CoordinationError::InvalidTokenMint);
    // A wallet can reassign its own classic ATA. Keep its credit until it
    // restores ownership. Never transfer to the substituted authority.
    Ok(data.owner == *wallet && !data.is_frozen())
}

pub(crate) fn settle_claim<'info>(
    task: &Account<'info, Task>,
    prefix: &[AccountInfo<'info>],
    agent: Pubkey,
    wallet: &AccountInfo<'info>,
    forfeit: bool,
    worker_ata_index: usize,
    now: i64,
) -> Result<u64> {
    let mut funds = Funds::from_prefix(task, prefix)?;
    let amount = funds.settle_deposit(
        agent,
        wallet,
        forfeit,
        meta(prefix, if forfeit { 5 } else { worker_ata_index })?,
        now,
    )?;
    funds.refund_rent()?;
    Ok(amount)
}

pub(crate) struct Funds<'info> {
    pub ledger: TokenLedger,
    // Apply after the last SPL CPI. A close passes the ledger, but not the
    // worker, to the token program and must see a balanced instruction.
    rent_refunds: Vec<(AccountInfo<'info>, u64)>,
    record: AccountInfo<'info>,
    escrow: AccountInfo<'info>,
    vault: AccountInfo<'info>,
    program: AccountInfo<'info>,
    bump: u8,
}

impl<'info> Funds<'info> {
    pub fn from_prefix(
        task: &Account<'info, Task>,
        prefix: &[AccountInfo<'info>],
    ) -> Result<Box<Self>> {
        Self::load(
            task,
            meta(prefix, 0)?,
            meta(prefix, 1)?,
            meta(prefix, 2)?,
            meta(prefix, 3)?,
            meta(prefix, 4)?,
        )
    }

    #[inline(never)]
    pub fn load(
        task: &Account<'info, Task>,
        record: &AccountInfo<'info>,
        escrow: &AccountInfo<'info>,
        vault: &AccountInfo<'info>,
        mint: &AccountInfo<'info>,
        program: &AccountInfo<'info>,
    ) -> Result<Box<Self>> {
        let ledger: TokenLedger = deserialize_program_account(record)?;
        require!(
            ledger.task == task.key()
                && ledger.creator == task.creator
                && task.escrow == escrow.key(),
            CoordinationError::InvalidTokenLedger
        );
        require!(
            task.reward_mint == Some(ledger.mint),
            CoordinationError::InvalidTokenMint
        );
        Self::bind(ledger, record, escrow, vault, mint, program)
    }

    fn bind(
        ledger: TokenLedger,
        record: &AccountInfo<'info>,
        escrow: &AccountInfo<'info>,
        vault: &AccountInfo<'info>,
        mint: &AccountInfo<'info>,
        program: &AccountInfo<'info>,
    ) -> Result<Box<Self>> {
        require!(
            ledger_address(&ledger.task).0 == record.key()
                && record.is_writable
                && vault.is_writable,
            CoordinationError::InvalidTokenLedger
        );
        let (address, bump) =
            Pubkey::find_program_address(&[b"escrow", ledger.task.as_ref()], &crate::ID);
        require!(
            address == escrow.key(),
            CoordinationError::InvalidTokenEscrow
        );
        require_token_program(program)?;
        check_mint(mint, ledger.mint)?;
        validate_token_escrow_account(vault, &ledger.mint, &address)?;
        Ok(Box::new(Self {
            ledger,
            rent_refunds: Vec::new(),
            record: record.clone(),
            escrow: escrow.clone(),
            vault: vault.clone(),
            program: program.clone(),
            bump,
        }))
    }

    pub fn save(&self) -> Result<()> {
        self.ledger
            .try_serialize(&mut &mut self.record.try_borrow_mut_data()?[..])
    }

    pub fn post_bond(
        &self,
        wallet: &AccountInfo<'info>,
        source: &AccountInfo<'info>,
    ) -> Result<u64> {
        require!(!self.ledger.sealed, CoordinationError::InvalidTokenLedger);
        post(
            &self.program,
            &self.ledger.mint,
            wallet,
            source,
            &self.vault,
            self.ledger.bond,
        )?;
        Ok(self.ledger.bond)
    }

    pub fn claim(
        &mut self,
        agent: Pubkey,
        wallet: &AccountInfo<'info>,
        source: &AccountInfo<'info>,
        mint: &AccountInfo<'info>,
        system: &AccountInfo<'info>,
        associated: &AccountInfo<'info>,
    ) -> Result<u64> {
        require!(
            !self.ledger.sealed && !self.ledger.deposits.contains(&agent),
            CoordinationError::AlreadyClaimed
        );
        let slot = self
            .ledger
            .deposits
            .iter()
            .position(|slot| *slot == Pubkey::default())
            .ok_or(CoordinationError::TaskFullyClaimed)?;
        self.ledger.deposits[slot] = agent;
        // The creator covers the first cohort and non-worker payees. While
        // earlier credits remain, reserve one independent slot per new claim.
        // Never bill this worker for every earlier credit or charge an exit.
        if !self.ledger.credits.is_empty() {
            let space = self
                .record
                .data_len()
                .checked_add(TokenCredit::INIT_SPACE)
                .ok_or(CoordinationError::ArithmeticOverflow)?;
            let topup = Rent::get()?
                .minimum_balance(space)
                .saturating_sub(self.record.lamports());
            if topup > 0 {
                system_program::transfer(
                    CpiContext::new(
                        system.clone(),
                        system_program::Transfer {
                            from: wallet.clone(),
                            to: self.record.clone(),
                        },
                    ),
                    topup,
                )?;
            }
            self.record.resize(space)?;
            self.ledger.deposit_rent[slot] = topup;
        }
        ensure_ata(
            source,
            wallet,
            wallet,
            mint,
            system,
            &self.program,
            associated,
        )?;
        post(
            &self.program,
            &self.ledger.mint,
            wallet,
            source,
            &self.vault,
            self.ledger.deposit,
        )?;
        self.save()?;
        Ok(self.ledger.deposit)
    }

    /// The caller binds the worker wallet to the registration even on a
    /// forfeiture. Only the token principal can follow the buyer in that case.
    pub fn settle_deposit(
        &mut self,
        agent: Pubkey,
        wallet: &AccountInfo<'info>,
        forfeit: bool,
        ata: &AccountInfo<'info>,
        now: i64,
    ) -> Result<u64> {
        let Some(slot) = self.ledger.deposits.iter().position(|k| *k == agent) else {
            return Ok(0);
        };
        self.ledger.deposits[slot] = Pubkey::default();
        let rent = std::mem::take(&mut self.ledger.deposit_rent[slot]);
        let amount = self.ledger.deposit;
        let recipient = if forfeit {
            self.ledger.creator
        } else {
            wallet.key()
        };
        self.pay(recipient, ata, amount)?;
        if rent > 0 {
            // A bond or reward may already have created this worker's credit.
            // Back at most one slot per wallet. Return duplicate reservations now.
            if let Some(credit) = self
                .ledger
                .credits
                .iter_mut()
                .find(|c| c.wallet == wallet.key() && c.rent_lamports == 0)
            {
                credit.rent_lamports = rent;
            } else {
                self.rent_refunds.push((wallet.clone(), rent));
            }
        }
        let task = self.ledger.task;
        let claim =
            Pubkey::find_program_address(&[b"claim", task.as_ref(), agent.as_ref()], &crate::ID).0;
        emit!(ClaimDepositSettled {
            task,
            claim,
            worker_agent: agent,
            recipient,
            amount,
            forfeited: recipient == self.ledger.creator,
            timestamp: now
        });
        self.save()?;
        Ok(amount)
    }

    /// Release only paid slots. A partial top-up returns only the amount
    /// actually transferred, irrespective of donations or later rent changes.
    pub fn refund_rent(&mut self) -> Result<()> {
        for (wallet, amount) in self.rent_refunds.drain(..) {
            require!(wallet.is_writable, CoordinationError::InvalidRentRecipient);
            let space = self
                .record
                .data_len()
                .checked_sub(TokenCredit::INIT_SPACE)
                .filter(|n| *n >= TokenLedger::SIZE)
                .ok_or(CoordinationError::InvalidTokenLedger)?;
            self.record.resize(space)?;
            self.record.sub_lamports(amount)?;
            wallet.add_lamports(amount)?;
        }
        Ok(())
    }

    pub fn pay(&mut self, wallet: Pubkey, ata: &AccountInfo<'info>, amount: u64) -> Result<()> {
        if amount == 0 {
            return Ok(());
        }
        require!(
            wallet != self.escrow.key(),
            CoordinationError::InvalidTokenAccountOwner
        );
        if destination_ready(ata, &wallet, &self.ledger.mint)? {
            self.send(ata, amount)
        } else {
            add_credit(&mut self.ledger, wallet, amount)?;
            emit!(TokenCreditDeferred {
                task: self.ledger.task,
                mint: self.ledger.mint,
                wallet,
                amount
            });
            self.save()
        }
    }

    fn send(&self, ata: &AccountInfo<'info>, amount: u64) -> Result<()> {
        transfer_tokens_from_escrow_account_info(
            &self.vault,
            ata,
            &self.escrow,
            amount,
            &[b"escrow", self.ledger.task.as_ref(), &[self.bump]],
            &self.program,
        )
    }

    /// Seal only after reward, bond and any slash have all been accounted for.
    pub fn finish(
        &mut self,
        creator: &AccountInfo<'info>,
        dust_wallet: Pubkey,
        dust: &AccountInfo<'info>,
    ) -> Result<()> {
        require!(
            creator.key() == self.ledger.creator,
            CoordinationError::InvalidCreator
        );
        self.ledger.sealed = true;
        if self.ledger.deposits.iter().any(|k| *k != Pubkey::default())
            || !self.ledger.credits.is_empty()
        {
            self.refund_rent()?;
            return self.save();
        }
        let live = token::accessor::amount(&self.vault)?;
        if live > 0 {
            self.pay(dust_wallet, dust, live)?;
            if !self.ledger.credits.is_empty() {
                return self.refund_rent();
            }
        }
        // The creator may already have received bond rent by direct
        // lamport mutation. Passing that wallet to a subsequent CPI would
        // expose only half of the transfer to the runtime. Collect the ATA
        // rent in L and close L to the creator after the last CPI.
        close_token_account_account_info(
            &self.vault,
            &self.record,
            &self.escrow,
            &[b"escrow", self.ledger.task.as_ref(), &[self.bump]],
            &self.program,
        )?;
        self.refund_rent()?;
        close_program_account(&self.record, creator)
    }
}

#[derive(Accounts)]
pub struct WithdrawTokenCredit<'info> {
    #[account(mut, seeds=[TokenLedger::SEED,ledger.task.as_ref()],bump)]
    pub ledger: Box<Account<'info, TokenLedger>>,
    /// CHECK: Validated against the ledger task by Funds::bind.
    pub escrow: UncheckedAccount<'info>,
    #[account(mut)]
    pub token_escrow_ata: Account<'info, TokenAccount>,
    pub reward_mint: Account<'info, Mint>,
    /// CHECK: Must own both the outstanding credit and its canonical ATA.
    // The existing slot must be writable when the credit carries growth rent.
    pub recipient: UncheckedAccount<'info>,
    #[account(mut)]
    pub recipient_token_account: Account<'info, TokenAccount>,
    /// CHECK: Always the original creator.
    #[account(mut,address=ledger.creator)]
    pub creator: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

pub fn withdraw(ctx: Context<WithdrawTokenCredit>) -> Result<()> {
    let a = ctx.accounts;
    let wallet = a.recipient.key();
    let ata = a.recipient_token_account.to_account_info();
    let mut funds = Funds::bind(
        a.ledger.as_ref().clone().into_inner(),
        &a.ledger.to_account_info(),
        &a.escrow,
        &a.token_escrow_ata.to_account_info(),
        &a.reward_mint.to_account_info(),
        &a.token_program,
    )?;
    require!(
        destination_ready(&ata, &wallet, &funds.ledger.mint)?,
        CoordinationError::TokenCreditUnavailable
    );
    if let Some(index) = funds.ledger.credits.iter().position(|c| c.wallet == wallet) {
        let credit = funds.ledger.credits.swap_remove(index);
        let amount = credit.amount;
        if credit.rent_lamports > 0 {
            require!(
                a.recipient.is_writable,
                CoordinationError::InvalidRentRecipient
            );
            funds
                .rent_refunds
                .push((a.recipient.to_account_info(), credit.rent_lamports));
        }
        funds.send(&ata, amount)?;
        emit!(TokenCreditWithdrawn {
            task: funds.ledger.task,
            mint: funds.ledger.mint,
            wallet,
            amount
        });
    } else {
        require!(
            funds.ledger.sealed
                && wallet == funds.ledger.creator
                && funds.ledger.credits.is_empty()
                && funds.ledger.deposits == [Pubkey::default(); 4],
            CoordinationError::TokenCreditUnavailable
        );
    }
    if funds.ledger.sealed {
        funds.finish(&a.creator, wallet, &ata)?;
    } else {
        funds.refund_rent()?;
    }
    a.ledger.set_inner(funds.ledger);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn usdc_floors_and_shared_reward_math() {
        assert_eq!(TokenLedger::SIZE, 861);
        assert_eq!(TokenCredit::INIT_SPACE, 48);
        let entry = RewardMint {
            min_reward: 1_000_000,
            min_deposit: 300_000,
            min_bond: 600_000,
            ..Default::default()
        };
        let mut task = Task {
            required_completions: 1,
            reward_amount: 999_999,
            ..Default::default()
        };
        assert!(terms(&task, &entry).is_err());
        task.reward_amount += 1;
        assert_eq!(terms(&task, &entry).unwrap(), (300_000, 600_000));
        task.reward_amount = 10_000_009;
        assert_eq!(terms(&task, &entry).unwrap(), (1_000_000, 1_000_000));
        task.required_completions = 2;
        assert_eq!(terms(&task, &entry).unwrap(), (500_000, 600_000));
    }

    #[test]
    fn independent_credits_accumulate_only_for_the_recorded_wallet() {
        let mut ledger = TokenLedger::default();
        let wallet = Pubkey::new_unique();
        add_credit(&mut ledger, wallet, 300_000).unwrap();
        add_credit(&mut ledger, Pubkey::new_unique(), 1).unwrap();
        add_credit(&mut ledger, wallet, 600_000).unwrap();
        assert_eq!(ledger.credits.len(), 2);
        assert_eq!(ledger.credits[0].amount, 900_000);
        assert_eq!(ledger.credits[1].amount, 1);
        assert!(add_credit(&mut ledger, wallet, u64::MAX).is_err());
    }

    #[test]
    fn missing_canonical_ata_can_defer_but_substitutes_fail() {
        let wallet = Pubkey::new_unique();
        let mint = Pubkey::new_unique();
        let address = ata_address(&wallet, &mint);
        let mut balance = 0;
        let info = AccountInfo::new(
            &address,
            false,
            true,
            &mut balance,
            &mut [],
            &system_program::ID,
            false,
            0,
        );
        assert!(!destination_ready(&info, &wallet, &mint).unwrap());
        assert!(destination_ready(&info, &Pubkey::new_unique(), &mint).is_err());
        assert!(destination_ready(&info, &wallet, &Pubkey::new_unique()).is_err());
    }

    use crate::instructions::dispute_bond_helpers::{
        bond_principal_goes_to_filer, dispute_bond_address, settle_dispute_bond, BondEnding,
        BondTokens,
    };
    use crate::state::DisputeBond;
    use anchor_lang::solana_program::program_pack::Pack;
    use anchor_spl::token::spl_token::state::{
        Account as SplAccount, AccountState, Mint as SplMint,
    };

    fn info(key: Pubkey, owner: Pubkey, data: Vec<u8>) -> AccountInfo<'static> {
        AccountInfo::new(
            Box::leak(Box::new(key)),
            false,
            true,
            Box::leak(Box::new(1)),
            data.leak(),
            Box::leak(Box::new(owner)),
            key == token::ID,
            0,
        )
    }

    fn destination(
        mint: Pubkey,
        wallet: Pubkey,
        state: Option<AccountState>,
    ) -> AccountInfo<'static> {
        let address = ata_address(&wallet, &mint);
        if let Some(state) = state {
            let mut data = vec![0; SplAccount::LEN];
            SplAccount::pack(
                SplAccount {
                    mint,
                    owner: wallet,
                    state,
                    ..Default::default()
                },
                &mut data,
            )
            .unwrap();
            info(address, token::ID, data)
        } else {
            info(address, system_program::ID, vec![])
        }
    }

    fn custody() -> Box<Funds<'static>> {
        let task = Pubkey::new_unique();
        let mint = Pubkey::new_unique();
        let creator = Pubkey::new_unique();
        let escrow = Pubkey::find_program_address(&[b"escrow", task.as_ref()], &crate::ID).0;
        let mut data = vec![0; SplMint::LEN];
        SplMint::pack(
            SplMint {
                is_initialized: true,
                decimals: 6,
                ..Default::default()
            },
            &mut data,
        )
        .unwrap();
        let ledger = TokenLedger {
            task,
            mint,
            creator,
            deposit: 300_000,
            bond: 600_000,
            ..Default::default()
        };
        let record = info(
            ledger_address(&task).0,
            crate::ID,
            vec![0; TokenLedger::SIZE],
        );
        Funds::bind(
            ledger,
            &record,
            &info(escrow, system_program::ID, vec![]),
            &destination(mint, escrow, Some(AccountState::Initialized)),
            &info(mint, token::ID, data),
            &info(token::ID, system_program::ID, vec![]),
        )
        .unwrap()
    }

    #[test]
    fn release_delivery_expiry_and_cancel_settle_each_agent_once() {
        for forfeit in [true, false] {
            let mut funds = custody();
            let wallet = if forfeit {
                funds.ledger.creator
            } else {
                Pubkey::new_unique()
            };
            let ata = destination(funds.ledger.mint, wallet, None);
            let worker = Pubkey::new_unique();
            let authority = info(
                if forfeit {
                    Pubkey::new_unique()
                } else {
                    wallet
                },
                system_program::ID,
                vec![],
            );
            let peer = Pubkey::new_unique();
            funds.ledger.deposits[0] = worker;
            funds.ledger.deposits[1] = peer;
            assert_eq!(
                funds
                    .settle_deposit(worker, &authority, forfeit, &ata, 1)
                    .unwrap(),
                300_000
            );
            assert_eq!(
                funds
                    .settle_deposit(worker, &authority, forfeit, &ata, 2)
                    .unwrap(),
                0
            );
            let stored: TokenLedger = deserialize_program_account(&funds.record).unwrap();
            assert!(stored.deposits.contains(&peer));
            assert!(!stored.deposits.contains(&worker));
            assert_eq!(stored.credits.len(), 1);
            assert_eq!(stored.credits[0].wallet, wallet);
            assert_eq!(stored.credits[0].amount, 300_000);
        }
    }

    #[test]
    fn deferred_operator_referrer_treasury_and_worker_balances_survive_sealing() {
        let mut funds = custody();
        let mint = funds.ledger.mint;
        let creator = info(funds.ledger.creator, system_program::ID, vec![]);
        let buyer = destination(mint, creator.key(), None);
        for amount in [20_000, 10_000, 20_000, 1_950_000] {
            let wallet = Pubkey::new_unique();
            let ata = destination(mint, wallet, Some(AccountState::Frozen));
            assert!(funds.pay(wallet, &buyer, amount).is_err());
            funds.pay(wallet, &ata, amount).unwrap();
        }
        funds.finish(&creator, creator.key(), &buyer).unwrap();
        let stored: TokenLedger = deserialize_program_account(&funds.record).unwrap();
        assert!(stored.sealed);
        assert_eq!(stored.credits.len(), 4);
        assert_eq!(
            stored.credits.iter().map(|c| c.amount).sum::<u64>(),
            2_000_000
        );
        assert!(funds.post_bond(&creator, &buyer).is_err());
    }

    #[test]
    fn token_disputes_route_only_principal_and_return_all_rent_to_filer() {
        for ending in [
            BondEnding::FilerUpheld,
            BondEnding::FilerRejected,
            BondEnding::Unruled,
            BondEnding::FilerCancelled,
        ] {
            for rejection in [true, false] {
                let mut funds = custody();
                let task = funds.ledger.task;
                let creator = funds.ledger.creator;
                let worker = Pubkey::new_unique();
                let subject = if rejection {
                    task
                } else {
                    Pubkey::new_unique()
                };
                let (address, bump) = dispute_bond_address(&subject);
                let (filer, respondent) = if rejection {
                    (worker, creator)
                } else {
                    (creator, worker)
                };
                let kind = if rejection {
                    DisputeBond::KIND_REJECTION
                } else {
                    DisputeBond::KIND_TASK_DISPUTE
                };
                let mut data = Vec::new();
                DisputeBond {
                    subject,
                    task,
                    filer,
                    respondent,
                    amount: 600_000,
                    kind,
                    filed_at: 1,
                    ruling_deadline: 2,
                    bump,
                    _reserved: [0; 24],
                }
                .try_serialize(&mut data)
                .unwrap();
                let bond = info(address, crate::ID, data);
                let filer = info(filer, system_program::ID, vec![]);
                let respondent = info(respondent, system_program::ID, vec![]);
                let buyer = destination(funds.ledger.mint, creator, None);
                let worker = destination(funds.ledger.mint, worker, Some(AccountState::Frozen));
                let tokens = BondTokens {
                    funds: &mut funds,
                    buyer: &buyer,
                    worker: &worker,
                };
                let result = settle_dispute_bond(
                    Some(tokens),
                    &bond,
                    &subject,
                    &task,
                    kind,
                    &filer,
                    &respondent,
                    ending,
                    9,
                )
                .unwrap();
                let expected = if bond_principal_goes_to_filer(ending) {
                    filer.key()
                } else {
                    respondent.key()
                };
                assert_eq!(result.principal_recipient, expected);
                assert_eq!(funds.ledger.credits[0].wallet, expected);
                assert_eq!(funds.ledger.credits[0].amount, 600_000);
                assert_eq!(
                    (bond.lamports(), filer.lamports(), respondent.lamports()),
                    (0, 2, 1)
                );
            }
        }
    }

    #[test]
    fn substituted_mint_vault_program_and_record_are_rejected_before_movement() {
        let funds = custody();
        let fake = info(Pubkey::new_unique(), token::ID, vec![]);
        let mut data = vec![0; SplMint::LEN];
        SplMint::pack(
            SplMint {
                is_initialized: true,
                ..Default::default()
            },
            &mut data,
        )
        .unwrap();
        let mint = info(funds.ledger.mint, token::ID, data);
        let all = [
            &funds.record,
            &funds.escrow,
            &funds.vault,
            &mint,
            &funds.program,
        ];
        for i in 0..all.len() {
            let mut supplied = all;
            supplied[i] = &fake;
            let [l, e, v, m, p] = supplied;
            assert!(Funds::bind(funds.ledger.clone(), l, e, v, m, p).is_err());
        }
        let frozen = destination(
            funds.ledger.mint,
            funds.escrow.key(),
            Some(AccountState::Frozen),
        );
        assert!(Funds::bind(
            funds.ledger.clone(),
            &funds.record,
            &funds.escrow,
            &frozen,
            &mint,
            &funds.program
        )
        .is_err());
    }

    #[test]
    fn submitted_peer_can_reclaim_rent_only_with_the_closed_ledger_address() {
        let funds = custody();
        let task = funds.ledger.task;
        assert!(has_live_ledger(task, &[funds.record.clone()]).unwrap());
        let closed = info(funds.record.key(), system_program::ID, vec![]);
        assert!(!has_live_ledger(task, &[closed.clone()]).unwrap());
        assert!(has_live_ledger(Pubkey::new_unique(), &[closed]).is_err());
        assert!(has_live_ledger(task, &[]).is_err());
    }
}
