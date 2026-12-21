// Named revision 9 slots. The token prefix starts immediately after these.
export const slots = {
  create_task_humanless:
    "task escrow taskValidationConfig protocolConfig authorityRateLimit creator systemProgram",
  create_task:
    "task escrow protocolConfig creatorAgent authorityRateLimit authority creator systemProgram rewardMint creatorTokenAccount tokenEscrowAta tokenProgram associatedTokenProgram",
  create_dependent_task:
    "task escrow parentTask protocolConfig creatorAgent authorityRateLimit authority creator systemProgram rewardMint creatorTokenAccount tokenEscrowAta tokenProgram associatedTokenProgram",
  create_service_listing:
    "listing providerAgent protocolConfig authority systemProgram",
  update_service_listing: "listing providerAgent protocolConfig authority",
  hire_from_listing:
    "task escrow hireRecord taskValidationConfig listing providerAgent protocolConfig moderationConfig listingModeration moderationAttestor moderationBlock creatorAgent authorityRateLimit authority creator systemProgram",
  hire_from_listing_humanless:
    "task escrow hireRecord taskValidationConfig listing providerAgent protocolConfig moderationConfig listingModeration moderationAttestor moderationBlock authorityRateLimit creator systemProgram",
  claim_task_with_job_spec:
    "task taskJobSpec hireRecord legacyListing moderationBlock claim protocolConfig worker authority systemProgram workerStats",
  submit_task_result:
    "task claim taskValidationConfig taskSubmission protocolConfig worker authority systemProgram",
  settle_dispute_claim:
    "protocolConfig dispute task claim worker taskSubmission taskValidationConfig authority workerAuthority",
  release_claim:
    "task claim worker taskSubmission taskValidationConfig workerCompletionBond creator workerStats protocolConfig authority systemProgram",
  expire_claim:
    "authority task escrow claim worker protocolConfig taskValidationConfig taskSubmission rentRecipient workerCompletionBond bondCreator agentStats treasury systemProgram creatorStats",
  reclaim_terminal_claim:
    "authority task claim taskSubmission taskValidationConfig worker protocolConfig treasury rentRecipient creator",
  cancel_dispute:
    "protocolConfig dispute task authority disputeBond respondent workerStats creatorStats systemProgram",
  complete_task:
    "task claim escrow creator worker protocolConfig treasury authority systemProgram tokenEscrowAta workerTokenAccount treasuryTokenAccount rewardMint tokenProgram hireRecord operator referrer creatorCompletionBond workerCompletionBond",
  accept_task_result:
    "task claim escrow taskValidationConfig taskSubmission worker protocolConfig treasury creator workerAuthority hireRecord operator referrer creatorCompletionBond workerCompletionBond tokenEscrowAta workerTokenAccount treasuryTokenAccount rewardMint tokenProgram systemProgram",
  auto_accept_task_result:
    "task claim escrow taskValidationConfig taskSubmission worker protocolConfig treasury creator workerAuthority hireRecord operator referrer creatorCompletionBond workerCompletionBond authority tokenEscrowAta workerTokenAccount treasuryTokenAccount rewardMint tokenProgram systemProgram",
  validate_task_result:
    "task claim escrow taskValidationConfig taskAttestorConfig taskSubmission taskValidationVote worker protocolConfig validatorAgent treasury creator workerAuthority reviewer tokenEscrowAta workerTokenAccount treasuryTokenAccount rewardMint tokenProgram systemProgram creatorCompletionBond workerCompletionBond",
  cancel_task:
    "task escrow authority protocolConfig systemProgram tokenEscrowAta creatorTokenAccount rewardMint tokenProgram creatorCompletionBond workerCompletionBond workerBondAuthority creatorAgent agentStats treasury creatorStats",
  initiate_dispute:
    "dispute task agent authorityRateLimit protocolConfig initiatorClaim workerAgent workerClaim taskSubmission authority systemProgram disputeBond",
  dispute_rejection:
    "task claim taskSubmission worker disputeBond creatorStats protocolConfig authority systemProgram",
  resolve_reject_frozen:
    "task claim escrow taskSubmission worker protocolConfig treasury creator workerAuthority hireRecord operator referrer authority creatorCompletionBond workerCompletionBond systemProgram disputeBond workerStats creatorStats",
  expire_reject_frozen:
    "task claim escrow taskSubmission worker protocolConfig treasury creator workerAuthority hireRecord operator referrer authority creatorCompletionBond workerCompletionBond systemProgram disputeBond workerStats creatorStats",
  accept_turn_down:
    "task claim escrow taskSubmission worker protocolConfig treasury creator workerAuthority hireRecord operator referrer authority creatorCompletionBond workerCompletionBond systemProgram disputeBond workerStats creatorStats",
  resolve_dispute:
    "dispute task escrow protocolConfig authority resolverAssignment creator workerClaim worker agentStats workerWallet hireRecord disputeOperator disputeReferrer systemProgram tokenEscrowAta creatorTokenAccount workerTokenAccountAta treasuryTokenAccount rewardMint tokenProgram creatorCompletionBond workerCompletionBond bondTreasury taskSubmission taskValidationConfig disputeBond creatorStats",
  expire_dispute:
    "dispute task escrow protocolConfig creator authority workerClaim worker workerWallet hireRecord disputeOperator disputeReferrer tokenEscrowAta creatorTokenAccount workerTokenAccountAta rewardMint tokenProgram creatorCompletionBond workerCompletionBond taskSubmission taskValidationConfig disputeBond workerStats creatorStats systemProgram",
  apply_dispute_slash:
    "dispute task workerClaim workerAgent workerAuthority protocolConfig treasury authority escrow tokenEscrowAta treasuryTokenAccount rewardMint tokenProgram creator",
  close_task:
    "task taskJobSpec escrow hireRecord listing creatorCompletionBond workerCompletionBond authority protocolConfig",
} as const;
