# Allowlisted task rewards

Client contract for the full program at HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK.
Keep the release stamp at **9**. Desktop 0.1.31 and kit 0.1.133 can keep
sending all revision 9 SOL instructions. No existing instruction gains a
required account or changes its discriminator, named account order or args.
Use the revision 9 IDL, including the usual program-ID placeholders for
unused optional accounts. Token extensions below are **remaining accounts**.
Never send a token extension for SOL. Old UIs can mislabel token amounts.
Ship with no entries, update clients, then enable USDC by multisig. Check
the actual entry before offering a currency. No revision probe signals enablement.

## Governance and state

* New full instruction `set_reward_mint(enabled: bool, min_reward: u64,
  min_deposit: u64, min_bond: u64)`. Named accounts in order
  `protocol_config, reward_mint, entry W, treasury, treasury_token_account W,
  authority WS, system_program, token_program, associated_token_program`.
  Append the distinct protocol multisig owner signers as in update_protocol_fee.
  Include authority again if counting it. Threshold validation is the revision
  9 check. Authority funds rent. Add or update with enabled=true and positive
  minima. Creates the treasury ATA if missing. Disable with enabled=false
  and zero arguments to retain the record and its last amounts. No close or
  treasury ATA requirement beyond the address on disable. Re-enable by upsert.
* `RewardMint` PDA A = [UTF8 "reward_mint", mint]. Anchor discriminator
  then mint Pubkey, decimals u8, enabled bool, min_reward u64, min_deposit
  u64, min_bond u64, bump u8. 67 bytes including discriminator. Integers
  little endian, amounts in base units. Validate PDA, program owner, type,
  mint, bump, decimals and enabled flag. Read decimals from the classic mint.
  First add after rollout is EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
  with 6 decimals and 1000000, 300000, 600000. No hardcoded mint list.
  Emit RewardMintUpdated. Invalid inputs fail InvalidInput, InvalidTokenMint,
  RewardMintNotAllowed, InvalidTokenEscrow or existing Multisig errors.
* New `TokenLedger` PDA L = [UTF8 "token_ledger", task]. Creator funds
  this record at task creation. Discriminator, task Pubkey, mint Pubkey,
  creator Pubkey, deposit u64, bond u64, deposits [Pubkey; 4] (outstanding
  worker agents, default means free), deposit_rent [u64; 4] (lamports by
  deposit slot), sealed bool, credits Vec<TokenCredit> (u32 count then
  wallet Pubkey, amount u64 in mint units, rent_lamports u64 in SOL
  lamports). The creator funds 861 bytes including 12 credits. Ledger
  holds accounting and rent only. No deployed layout, reserved bytes or
  seed changes. Use this layout for new token tasks. No backfill on the
  stated zero-token-task deployment. Claims, disputes and exits read the
  snapshotted terms even if disabled or updated later. Minimums apply per
  task at ingress and per worker share for deposits and bonds. Both use
  max(floor(share / 10), respective minimum), share = reward for Exclusive
  or floor(reward / required_completions) for Collaborative.
* SOL still covers transaction fees, all data and token account rent, and
  agent registration stake. D20 applies except that a governed classic mint
  can have a freeze authority. The only custody account is the classic ATA V
  of E = ["escrow", task] for M = task.reward_mint. Rewards, deposits and
  bonds share V. Only reward principal is booked in TaskEscrow.amount.
  Never infer a deposit, bond, or slash from the live balance.

### Growth rent

If L has unpaid credits at claim, reserve one extra 48-byte slot. Quote
`max(0, rent_exempt_minimum(L.data_len + 48) - L.lamports)` in lamports
using the current rent schedule. Otherwise quote zero. The signing worker
pays only this shortfall. Refresh the quote if L changes. The program records
the actual payment in the deposit slot. No exit charges a crank for growth.

When that deposit clears, the worker authority gets its top-up back, even
if the buyer receives the deposit. If the worker has an unpaid credit, one
top-up stays with that wallet's credit until withdrawal. A second reservation
for a wallet with a funded credit returns at deposit settlement. Merged payments keep
the same beneficiary. Removing a paid reservation shrinks L by 48 bytes and
returns exactly its recorded lamports. This works before or after sealing,
in any withdrawal order. The creator receives the base rent, vault rent
and any unsolicited surplus on final close. Keep network fees, worker
record rent and the token deposit separate in the quote.

## Wire notation

W means writable, S signer, otherwise readonly. M is the mint, P the classic
Token program, X the associated token program. B, Wk, T, O, R are writable
classic ATAs for this mint of buyer (task.creator), worker authority,
protocol treasury, operator and referrer respectively. All payee wallets
retain their revision 9 positions and checks. Repeat a meta when two roles
share an address. Each list below is a **prefix** to the old remaining
accounts (quota, dependency parent, worker bundles, owners etc follow it).
All named accounts stay in IDL order before that prefix.

* F = `L writable, E readonly, V writable, M, P`. Repeat E here even if
  named. No TaskEscrow data needed to sign after state escrow closure.
* Fees = append O if operator_fee_bps is positive, then R if referrer_fee_bps
  is positive. No placeholders in remaining accounts. Payee ATAs can be
  prepared idempotently by the fee payer in the same transaction. Source
  ATAs must hold the amount being posted. Create and fund them first if
  needed. Provider listing creates its ATA even without a token balance.
* Named create slots = reward_mint M, creator_token_account B,
  token_escrow_ata V, token_program P, associated_token_program X.
* Named completion slots = token_escrow_ata V, worker_token_account Wk,
  treasury_token_account T, reward_mint M, token_program P.
* Named dispute slots = token_escrow_ata V, creator_token_account B,
  worker_token_account_ata Wk, reward_mint M, token_program P.
  Leave the extra resolve_dispute treasury_token_account null.

## Instructions

All revision 9 status, deadline, dependency, moderation, signatures, rate
limits, review debt, conflict, evidence, reputation and event checks still
apply. Events with monetary fields use the task mint's units except explicit
rent, stake and lamport counters. Match the task via TaskCreated.reward_mint.
SOL volume and rating fee qualification exclude token rewards.

| Instruction | SOL today | Token task and additional metas | Events and checks |
| --- | --- | --- | --- |
| create_task, create_dependent_task | Creator funds reward in E | Set reward_mint argument and named create slots. Prefix A, L writable. Fund V, create it if absent. | TaskCreated or DependentTaskCreated. Enabled A, correct mint, reward >= min_reward, fee caps. BidTaskSolOnly, ContestSolRewardOnly and private guard unchanged. |
| create_task_humanless | Wallet funds E and opens CreatorReview | No mint argument. Pass the seven-account hire prefix A, L writable, M, B, V writable, P, X before the optional quota. Zero or one remaining account retains the SOL wire format. | TaskCreated. Mint from M, same admission and funding checks as create_task. |
| create_service_listing | Price >= MIN_SKILL_PRICE | Set price_mint. Prefix A, M, provider ATA writable, P, X. Provider pays creation. | ServiceListingCreated. Enabled A, price >= min_reward, ListingPriceTooLow. |
| update_service_listing, set_service_listing_state | Price floor and lifecycle | Price update only takes A. Immutable mint. No extra metas for state or metadata. | ServiceListingUpdated, state event. Recheck enabled and floor on price changes and hires. |
| hire_from_listing, hire_from_listing_humanless | Buyer funds E, locks provider, opens CreatorReview | Prefix A, L writable, M, B, V writable, P, X. Buyer funds V. Copy listing mint. | TaskCreated, ServiceListingHired. Same version, price, capacity and moderation checks as SOL plus ingress guards. |
| configure_task_validation, set_task_job_spec, record_task_moderation, record_listing_moderation | Configure review or publication. SOL rent | No additional metas. CreatorReview enabled for token tasks. | Existing events. Bid review, validator and attestation restrictions remain. |
| claim_task_with_job_spec | Worker posts 10% with 5000000 lamport floor on claim | Prefix F, Wk, X. Worker funds ATA and posts ledger deposit into V. | TaskClaimed, ClaimDepositPosted. Designated provider, stake, job spec and agent checked. Bare claim_task remains disabled. |
| submit_task_result | Return deposit on first delivery | Prefix F, Wk. Clear deposit exactly once including on resubmission. | TaskResultSubmitted, ClaimDepositSettled. Same claim deadline. |
| request_changes, reject_task_result, reject_and_freeze | Review state only, single worker freeze opens three-day challenge window | No additional metas. Freeze is a task state transition. | TaskChangesRequested, TaskResultRejected or TaskRejectFrozen. Exclusive CreatorReview and evidence checks on freeze. |
| release_claim, expire_claim | Refund within 3600s inclusive on release, late release or pure no-show to buyer subject to dispute and dependency protections | Prefix F, B, Wk. Same recipient rule. Skip lamport cleanup reward on token expiry. | ClaimReleased or TaskClaimExpired, ClaimDepositSettled if still posted. |
| complete_task, accept_task_result, auto_accept_task_result, validate_task_result approval | Pay worker less reputation-adjusted protocol fee and marketplace fees. Close on final completion. | Named completion slots. Prefix L writable, Fees. Refund still-posted deposit on direct completion. | TaskCompleted, RewardDistributed, OperatorFeePaid, ReferrerFeePaid, review events. Existing actor, timeout, claim and payee checks. |
| cancel_task | Refund remaining reward, settle outstanding claim deposits with revision 9 grace and no-show rules | Named V, B, M, P. Prefix L writable, then one Wk per live worker in bundle order before old remaining metas. | TaskCancelled, ClaimDepositSettled. Same creator, cancellation, submission and worker-bundle constraints. |
| dispute_rejection, initiate_dispute | Filer posts bond above DisputeBond rent with 10000000 lamport floor | Prefix F, filer ATA writable. Post ledger bond in V. Bond.amount records principal. | RejectionDisputed or DisputeBondPosted and dispute event. Subject task or Dispute PDA as before. Single-worker manual jobs use rejection dispute only. |
| resolve_reject_frozen, expire_reject_frozen | Ruling pays worker with fees or refunds buyer. Uncontested or unruled rev9 expiry refunds buyer. | Prefix F, B, Wk, T, Fees before owner signers. Return bond to worker on win or no ruling, to buyer on loss. | RejectFrozenResolved or RejectFrozenExpired, RejectionDisputeSettled, DisputeBondSettled when present. Same three-day ruling window, multisig conflicts and timing errors. |
| cancel_dispute | Restore work and pay respondent bond | Prefix F, B, Wk before defendant and optional validation. | DisputeCancelled, DisputeBondSettled. Initiator only. |
| resolve_dispute | Refund, Complete, Split or denied refund. No protocol fee on adjudication. Marketplace fees on worker portion. Bond to successful filer or respondent. | Named dispute slots. Prefix L writable, Fees. Refund outstanding defendant deposit, except while claim closure deferred. Preserve token slash reserve on worker loss. | DisputeResolved, DisputeBondSettled, fee and deposit events. Resolver or unconflicted multisig. |
| expire_dispute | Refund buyer, return bond, pure pre-filing no-show deposit to buyer, otherwise worker | Named dispute slots. Prefix L writable. | DisputeExpired and settlement events. Same expiry and peer checks. |
| apply_dispute_slash | Finalize worker stake slash and deferred claim | Named E, V, T, M, P and creator when reserve due. Prefix L writable, Wk. Send only reserved principal to T. Return deferred deposit. | ReputationChanged on penalty. Task and dispute bound. Agent stake remains SOL. |
| apply_initiator_slash | Agent stake slash or finalization | Unchanged. No additional metas. | ReputationChanged on penalty. Existing eligibility and stake checks. |
| settle_dispute_claim, reclaim_terminal_claim | Return peer claim rent and deposit or apply terminal no-show rule | Prefix F, Wk for peer or F, B, Wk for reclaim. | DisputePeerClaimSettled, TerminalClaimReclaimed, deposit event. Same pending, worker and terminal guards. |
| close_task, reclaim_orphan_task_child | Return rent, free listing slot, compact task, sweep children | No additional metas. Supply named E on token close even if empty. V and ledger normally close at terminal settlement, rent to creator. | TaskClosed, TaskCompacted. Pending worker/slash/peer guards remain. |

Bid, contest, ghost share, completion bonds and private proof flows cannot
open token task obligations. Goods and skills are independent purchase
instructions, outside this task rail. No canary expansion.

### Client errors by operation

The IDL supplies numeric codes. Existing Anchor account constraints still
run before the handler, including account type, seeds and signer checks.
A wrong token program can fail at this point. Amount checks below apply
after those constraints. All failures roll back account creation and CPIs.

| Operation | Errors that distinguish important cases |
| --- | --- |
| Add, edit or disable | MultisigNotEnoughSigners for insufficient distinct approvals. InvalidInput for malformed floors. RewardMintNotAllowed for a missing or disabled record on removal. |
| Fund or publish | RewardMintNotAllowed for a disabled, missing, fake or cross-mint entry. InvalidTokenLedger for the wrong ledger. RewardTooSmall below the floor. InvalidDescription for a malformed content commitment. ParentTaskCancelled and ParentTaskDisputed on dependency creation. |
| Listing and hire | ListingPriceTooLow, ListingNotActive, ListingVersionMismatch, ListingPriceMismatch, ListingCapacityReached, SelfTaskNotAllowed, TaskModerationRequired. |
| Configure, claim or submit | ValidationModeClosed, CreatorReviewUnsupportedForTask, TaskJobSpecRequired, AlreadyClaimed, TaskFullyClaimed, NotClaimed, ClaimExpired, DeadlinePassed. |
| Review or complete | TaskNotPendingValidation, SubmissionNotPending, SingleWorkerRejectMustFreeze, RejectFrozenSingleWorkerOnly, ManualValidationRequiresReviewFlow, ReviewWindowNotElapsed, InvalidOperatorAccount, InvalidReferrerAccount. |
| Release, expire or cancel | ClaimNotReleasable, ClaimNotExpired, InvalidRentRecipient, TaskCannotBeCancelled. |
| File or rule | DisputeRefusedOnReviewTask, RejectionNotDisputable, RejectionDisputeWindowClosed, MultisigNotEnoughSigners, RulingWindowClosed, RejectionWindowStillOpen, DisputeNotActive, DisputeNotExpired, UnauthorizedResolver, WorkerNotInDispute. |
| Slash, reclaim, compact | DisputeNotResolved, SlashAlreadyApplied, DisputeSettlementNotPending, ClaimSettlementPending, ClaimSlashPending, ClaimReclaimRequiresTerminalTask, TaskNotClosable, TaskNotCompactable. |
| Redeem | TokenCreditUnavailable for an unpaid destination that is still frozen, a missing credit or a premature cleanup. Wrong recipient addresses fail account binding. |

## Failed payments and recovery

Before signing, check the paying account for the full reward, worker deposit
or dispute bond in token base units. Check SOL for rent and fees separately.
A local refusal costs nothing. A landed failure rolls back the payment and
can still cost a SOL fee. Code 1 alone does not identify a token shortfall.
Require the failing classic Token program's Transfer logs to report
insufficient funds inside the relevant payment instruction. Reconcile an
unknown signature and the task state before retrying. After a confirmed
shortfall, fund the paying account and check the quote again.

Reject wrong program, mint, PDA, ATA, authority or payee. Use existing
MissingTokenAccounts, InvalidTokenMint, InvalidTokenEscrow,
InvalidTokenAccountOwner, TokenEscrowFrozen, TokenTransferFailed,
InvalidDisputeBond and RewardTooSmall errors. The old TokenMintFreezeAuthorityEnabled
code stays reserved for wire compatibility. A frozen V blocks SPL movement
until the mint authority thaws it. No SOL fallback. A missing or frozen
canonical destination instead records a credit in L, emits TokenCreditDeferred
and continues the other payments. Never sweep credit, deposit or reserve
amounts as dust. A terminal ledger with liabilities remains redeemable
independently of task compaction. The recipient can recreate an ATA or wait
for thaw. New permissionless `withdraw_token_credit()` takes
`ledger W, escrow, token_escrow_ata W, reward_mint, recipient,
recipient_token_account W, creator W, token_program`. Mark the existing
recipient at index 4 **writable** when rent_lamports is positive. Clients
can set it writable on every withdrawal. It need not sign. The IDL permits
readonly recipients for credits without rent. If the wallet is readonly
when rent is due, InvalidRentRecipient aborts both transfers. Supply its
canonical ATA, optionally preceded by an idempotent ATA creation instruction.
Pay that wallet its recorded tokens and growth rent and emit TokenCreditWithdrawn.
When sealed and empty sweep unsolicited tokens to a checked destination,
close V by PDA signature and return its rent and remaining ledger rent to creator.
A zero-credit cleanup call by any crank naming the creator and B can close
a sealed ledger after the last peer. A submitted peer may have already
recovered its deposit. In that case the exact empty L address proves that
token custody has closed and the claim rent can still be returned.

## Transaction budget

Keep **60 bytes free** in a 1,232-byte packet. Count all signatures. Use
legacy only at **1,172 bytes or less**. Above that, compile a version 0
message with the table below. Sign the new message and check the same
limit again. Simulate the final instructions, accounts and signers. Allow
for variable PDA search costs and SPL transfers. Use a compute limit with
margin over the simulation. A two-fee worker ruling exceeded 200,000 CU.
The fixtures request 350,000 CU. Actual consumption varies with the accounts.

After multisig approval, the protocol operator creates and funds an address
lookup table for this cluster, protocol, mint and treasury. The operator
adds the six addresses below in index order, freezes the table and
publishes its address in the client configuration. The operator can use a
separate funding wallet.

| Index | Address |
| ---: | --- |
| 0 | ProtocolConfig PDA, seed `protocol` under the coordination program |
| 1 | System program |
| 2 | Classic SPL Token program P |
| 3 | Approved reward mint M |
| 4 | Treasury wallet from ProtocolConfig |
| 5 | Treasury's canonical classic ATA T for M |

Wait for a slot after extension before using the table. Verify the table
program owner, active and frozen state, and all six addresses against local
derivations and current configuration. Replace the table if the treasury
changes. Only load referenced non-signers. Preserve the instruction's
account order, repeated indices and writable flags. Leave signers and
invoked program IDs static. The Token and System programs can use lookups
here because the coordination program invokes them by CPI.

Use a required signer as payer where possible. Additional signatures,
longer URIs, quotas, extra accounts or ATA setup can change the choice of
message. If the signed v0 packet still exceeds 1,172 bytes, prepare ATAs
separately and remeasure. If necessary the submitter can fund an additional
table for task-specific non-signers. Verify its contents before signing.
Never omit approvals, required metas or compute instructions to fit.

### Signed token packet sizes

Each row includes one coordination instruction after SetComputeUnitLimit
(350,000) and SetComputeUnitPrice (1,000 micro-lamports per CU). URI and
evidence strings are 64 ASCII bytes wherever accepted. No separate ATA
setup instruction or optional quota is included. Each multisig row has two
owner signatures including the payer. Otherwise there is one signature.
A shared treasury means the payer is also the treasury wallet. A separate
treasury has its own non-signer address. A blank v0 column means legacy
fits the margin. Numbers separated by slashes follow the variant order.

| Instruction | Variant | Legacy bytes | v0 bytes |
| --- | --- | ---: | ---: |
| set_reward_mint | Add, shared treasury | 585 | |
| create_task | Plain / referrer | 822 / 854 | |
| create_task_humanless | Wallet, reviewed | 793 | |
| create_dependent_task | Proof parent | 853 | |
| configure_task_validation | Creator review | 439 | |
| record_task_moderation | Moderator pays | 478 | |
| set_task_job_spec | Creator publishes | 628 | |
| create_service_listing | Operator | 882 | |
| update_service_listing | Price and all metadata | 596 | |
| set_service_listing_state | State change | 297 | |
| record_listing_moderation | Moderator pays | 477 | |
| hire_from_listing | Both fees | 1048 | |
| hire_from_listing_humanless | Both fees | 1014 | |
| claim_task_with_job_spec | Direct or hire / with parent | 759 / 792 | |
| submit_task_result | First delivery or resubmission, 64-byte result | 756 | |
| request_changes | Creator | 427 | |
| reject_task_result | Collaborative | 625 | |
| reject_and_freeze | Exclusive | 526 | |
| release_claim | Auto / reviewed | 759 / 791 | |
| expire_claim | Reviewed, separate crank | 859 | |
| complete_task | Empty / 64-byte result | 826 / 890 | |
| accept_task_result | Plain / both fees | 859 / 989 | |
| auto_accept_task_result | Plain / both fees | 892 / 1022 | |
| validate_task_result | Retained quorum approval, size only | 925 | |
| cancel_task | Zero / one / four live workers | 662 / 762 / 1158 | |
| cancel_task | Four workers and creator agent records | 1222 | 1134 |
| cancel_task | Same plus completed parent | 1255 | 1167 |
| dispute_rejection | Worker files | 792 | |
| expire_reject_frozen | Plain, with or without filing / filed with both fees | 992 / 1122 | |
| resolve_reject_frozen | Shared treasury, no fees, either ruling | 1159 | |
| resolve_reject_frozen | Shared treasury, both fees, either ruling | 1289 | 1170 |
| resolve_reject_frozen | Separate treasury, no fees | 1191 | 1041 |
| resolve_reject_frozen | Separate treasury, referrer | 1256 | 1106 |
| resolve_reject_frozen | Separate treasury, both fees | 1321 | 1171 |
| initiate_dispute | Buyer or worker files | 893 | |
| cancel_dispute | Buyer / worker with validation | 758 / 791 | |
| resolve_dispute | Assigned resolver, shared treasury, no validation, all four outcomes | 1095 | |
| resolve_dispute | Assigned resolver, separate treasury, validation | 1159 | |
| resolve_dispute | Same plus referrer | 1224 | 1105 |
| resolve_dispute | Multisig, separate treasury, refund without validation | 1193 | 1074 |
| resolve_dispute | Multisig, separate treasury, validation | 1225 | 1106 |
| resolve_dispute | Same plus referrer | 1290 | 1171 |
| expire_dispute | Direct / with validation and peer | 959 / 991 | |
| apply_dispute_slash | Deferred claim and reserve | 725 | |
| apply_initiator_slash | Separate caller | 362 | |
| settle_dispute_claim | Delivered or undelivered peer | 692 | |
| reclaim_terminal_claim | With validation, size only | 758 | |
| withdraw_token_credit | Creator / distinct recipient | 461 / 493 | |
| close_task | Direct / listing | 398 / 430 | |
| reclaim_orphan_task_child | Validation rent | 362 | |

The fixtures in `tests-integration/usdc.test.mjs` use the signed serializer
in `token-packets.mjs`. Set `AGENC_USDC_CU=1` to print the byte counts and
consumption. Each `PACKET` line gives the case, signed legacy bytes, signed
v0 bytes and consumed CU. A hyphen means that value does not apply.
LiteSVM executes every v0 row using a table created by the
lookup table program. The retained quorum and terminal cleanup rows measure
signed messages only. New quorum configurations are closed. Competitive
tasks require SOL, so the cleanup fixture only signs the account list.

## Rollout

Keep the allowlist empty until the updated clients ship. Confirm release
capacity using the selected release artifact and toolchain. Development
build sizes do not determine the required release capacity.
