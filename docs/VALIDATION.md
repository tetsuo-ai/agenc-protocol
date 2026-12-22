# Protocol Validation

This file maps the local validation and CI flow for `agenc-protocol`.

## AGNC-01 transactions through a local validator

`Protocol RPC E2E` builds the production-feature SBF and runs the TypeScript SDK
against `solana-test-validator`. It covers expiry, approved Complete/Split/Refund,
and rejected rulings with three deferred peers. Agents deposit registration stake
through `register_agent`; tasks, moderation records, claims, disputes, peer sweeps,
and retirement all use signed transactions through RPC. Expected failures are
broadcast with preflight disabled, then checked in confirmed transaction metadata.
Assertions cover atomic rollback of exit + premature reclaim, pending-finalizer
and withdrawal rejection, peer counters, claim-rent conservation, and the actual
stake returned to the creator and peers (including the intentional rejection slash).

```bash
cargo build-sbf --manifest-path programs/agenc-coordination/Cargo.toml
npm run build --workspace=@tetsuo-ai/marketplace-sdk
node scripts/localnet-up.mjs --dev-ready --short-disputes
cd packages/sdk-ts
AGENC_RPC_E2E=1 npx vitest run tests-e2e/settlement-pending.rpc.test.ts
cd ../..
node scripts/localnet-down.mjs
```

Use a fresh disposable ledger; stop and purge an existing managed local test
ledger before changing its bootstrap parameters. `--short-disputes` requires
`--dev-ready` and sets the genesis ProtocolConfig resolver window to 300 seconds
and hard expiry to 600 seconds. The test waits for the validator's real Clock to
pass the resolver deadline plus the unchanged 120-second grace period. It does
not warp time, inject live dispute state, or change the program's production
features. The ProtocolConfig genesis fixture is **not** evidence of production
initialization or the release-stamp ceremony, nor is a local run devnet/mainnet
evidence. Production-duration boundaries, historical Competitive layouts,
submission variants, pause, and long-delayed exits also have separate LiteSVM
regressions in `tests-integration/settlement-pending-wedge.test.mjs`.

Every run writes `.localnet/evidence/agnc01-*.json` with source/build/IDL identity,
timing configuration, signed transaction signatures and metadata, and completion
assertions. CI uploads only these JSON files, never test keypairs. Ordinary SDK
unit runs skip the RPC suite; the dedicated workflow enables and runs every case.

The same workflow runs `tests-e2e/moderation-disabled.rpc.test.ts` sequentially
with settlement tests because it changes shared moderation config through signed
authority instructions. Registered and humanless hires must roll back while
moderation is disabled, preserving the buyer's funds apart from the transaction
fee. The test also verifies cancellation refunds and listing-capacity recovery,
the unconditional multisig BLOCK floor, re-enabled publication/claim, and exact
worker/treasury payouts even if moderation is disabled again after the claim.
It waits for the real per-authority creation cooldown. Evidence is saved as
`.localnet/evidence/issue-274-*.json`. The production one-day deadman boundary
and heartbeat re-arming use separate compiled-SBF Clock-warp cases in
`tests-integration/moderation-disabled.test.mjs`, including both `enabled` states
and both hire instructions.

`tests-e2e/claim-expiry.rpc.test.ts` covers issue #82 using automatic Exclusive
and CreatorReview Collaborative tasks, funded and claimed through signed SDK
transactions. It waits for the actual task deadline plus the unchanged production
one-hour completion buffer, then proves worker-only expiry during grace and
permissionless expiry after grace. Its two cases run concurrently on separate
accounts, and need about 63 minutes; the dedicated workflow allows 100 minutes
for all RPC suites. No task/claim injection or Clock warp is used in this suite.
Each emitted `TaskClaimExpired` is decoded by the SDK and compared with task
reopening, counters, rent refunds, escrow debit, and the caller's cleanup reward.
The real polling subscriber must deduplicate overlapping address watches and
exclude the otherwise valid event logged by an atomically reverted transaction.
JSON evidence is saved under `.localnet/evidence/issue-82-*.json`. The compiled-SBF
SPL regression separately proves token expiry emits a zero cleanup reward while
preserving escrow rent; that integration case advances its simulated Clock.

`tests-e2e/hardening-278.rpc.test.ts` exercises finite/unlimited listing capacity,
atomic rejection of a capacity reduction below funded hires, suspended-worker
entry versus settlement exits, and bid winner demotion/promotion reorderings.
Bid acceptance waits the production five-minute re-promotion grace in real
validator time; the tests compare actual refunds, bond returns, and payouts.
`tests-integration/moderation-config-reserved.test.mjs` supplies deliberately
corrupt config fixtures (unreachable through valid authority instructions) to
verify both unknown tail bytes fail closed on hire, publish, recording, and
config/heartbeat paths, before and after liveness relaxation. The active release
preflight independently rejects these unsupported config bytes before upgrade.

For Marketplace V2 release readiness, local CI is necessary but not sufficient. The protocol-owned
devnet matrix lives in [./MARKETPLACE_V2_DEVNET_READINESS_MATRIX.md](./MARKETPLACE_V2_DEVNET_READINESS_MATRIX.md).

## Toolchain Pins

- Anchor `0.32.1`
- Solana `4.1.0`
- Rust `1.85.0` for reproducible host CI/release builds; the program crate's
  independently tested MSRV is `1.82.0`
- Node `24.18.0` with npm `11.18.0` for reproducible CI/release builds; Node
  `22.23.1` is the independently tested package compatibility floor

Node 20 is EOL and is not a supported revision-5 runtime. Production operators
must remain on an Active or Maintenance LTS Node release.

See `Anchor.toml`, `programs/agenc-coordination/Cargo.toml`, and `.github/workflows/ci.yml`.

## Core Commands

```bash
npm ci
npm ci --prefix tests-integration
npm run audit:tests-integration
cargo fmt --manifest-path programs/agenc-coordination/Cargo.toml --all --check
cargo fmt --manifest-path zkvm/guest/Cargo.toml --all --check
npm run artifacts:check
npm run build
npm run typecheck
npm run pack:smoke
npm run check:idl-reference
npm run test:deployment-scripts

cargo test --manifest-path programs/agenc-coordination/Cargo.toml --all-targets
cargo test --manifest-path programs/agenc-coordination/Cargo.toml --all-targets --features validation-timings
cargo test --manifest-path programs/agenc-coordination/Cargo.toml --all-targets --features private-zk
cargo test --manifest-path programs/agenc-coordination/Cargo.toml --all-targets --no-default-features --features mainnet-canary
cargo test --manifest-path programs/agenc-coordination/fuzz/Cargo.toml --all-targets

# This unnamed feature combination is deliberately rejected: use the default
# full surface, or add --features mainnet-canary for the restricted surface.
cargo check --manifest-path programs/agenc-coordination/Cargo.toml --no-default-features

node --test tests-integration/*.test.mjs
npm test --workspaces --if-present
```

Those are the same gates enforced by normal pull-request CI for Marketplace V2
work; the bare no-default command is an expected compile-fail assertion. CI
additionally builds the program fresh and runs `npm run artifacts:check:built`
(`--require-build`) plus the canary-IDL gate (`.github/workflows/idl-drift.yml`).

Last complete aggregate gate snapshot, measured on 2026-07-19 before the current
revision-5 continuation:

| Gate                             | Result                                                                            |
| -------------------------------- | --------------------------------------------------------------------------------- |
| Rust production/default          | 524 tests                                                                         |
| Rust `validation-timings`        | 524 tests                                                                         |
| Rust explicit `private-zk`       | 549 tests                                                                         |
| Rust restricted `mainnet-canary` | 321 tests                                                                         |
| Model/property suite             | 77 tests                                                                          |
| Compiled-program litesvm         | 408 total: 399 pass, 9 explicit canary-profile skips; separate canary run 11 pass |
| SDK                              | 658 total: 657 pass, one environment-gated skip                                   |
| All npm workspaces               | 1,446 total: 1,444 pass, two environment-gated skips                              |
| Deployment/preflight scripts     | 239 pass                                                                          |
| All `scripts/*.test.mjs`         | 355 pass (includes the deployment/preflight subset above)                         |

Those aggregate totals are historical and must not be combined with the final
revision-5 candidate as if they were one quiescent release run.

Dated local candidate evidence, measured on 2026-07-21 during the
post-cutoff continuation (verified address-lookup-table transport resolver,
canary-profile dead-code gate in `utils/version.rs`). Not a live re-measure:

| Gate                             | Latest local evidence / current status                                                                                                  |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Rust production/default          | 533/533; strict Clippy and formatting pass                                                                                              |
| Rust `validation-timings`        | 533/533; strict Clippy pass                                                                                                             |
| Rust explicit `private-zk`       | 558/558; strict Clippy pass                                                                                                             |
| Rust restricted `mainnet-canary` | 323/323; strict Clippy pass (required gating the full-surface-only bootstrap version helper out of the canary build)                    |
| Model/property suite             | 77/77 with `PROPTEST_CASES=10000`                                                                                                       |
| Compiled-program LiteSVM         | Two consecutive production passes, each 413 total: 404 pass / 0 fail / 9 explicit canary-only skips; separate canary artifact 11/11     |
| SDK (`@tetsuo-ai/marketplace-sdk`) | Two consecutive Node 24 passes, 884 total: 883 pass / one intentional skip; drift, typecheck, build, examples all pass                |
| Other workspaces (Node 24)       | worker 273/273, CLI 146/146, tools 98/98, React 312 pass + one intentional skip, starter example 36/36                                  |
| Minimum toolchains               | Node 22.23.1 typecheck plus focused client/governance 100/100; Rust 1.82 profile checks unchanged from 2026-07-20                       |
| Deployment/preflight scripts     | 328/328 (expanded suite)                                                                                                                |
| All `scripts/*.test.mjs`         | Two consecutive Node 24 passes at 451/451                                                                                               |
| Package release train            | OPEN as of this 2026-07-21 snapshot; scoped packages published 2026-07-22 (see CHANGELOG) |
| Supply/artifact checks           | npm production audit 0; built artifact sync, IDL reference, stack, and integration dependency audit pass                                |

These local gates do not substitute for protected CI. The 2026-07-21 table is
dated candidate evidence from before the 2026-07-22 deploy; the package train
on that row is no longer OPEN (scoped packages published 2026-07-22). Re-run
the commands before claiming a current local total. Coverage ratchet lives in
`coverage-policy.json` and `.github/workflows/coverage.yml` (not in the table
above).

Deployed revision-5 identities. Revision 5 was deployed 2026-07-22; the deployed
executable is byte-equal to the reviewed revision-5 candidate (thrice-reproduced:
the 2026-07-20 close-task fix build plus two 2026-07-21 rebuilds):

| Artifact       | Current local evidence                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Production SBF | SHA-256 `049a66e30da166c1e02ee379993425c32386f774fd9ff8861153e21900b496f2`, 2,303,608 bytes, deployed 2026-07-22; ProgramData `E5w1ZkgC5ysWWBECHHzqsL4s6dDUoyWBnUMRptm5cEAw` |
| Canonical IDL  | 101 instructions / 43 accounts / 102 events / 405 errors; SHA-256 `f8eb548c6c521a4a327bc2adf1cd8920fdf0f15597ae831fb7a1824bc31efd2e` |

Mainnet now runs deployed revision 5 (executable `049a66…`, 2026-07-22); the
superseded revision-4 artifact was commit `097ded1` (99 instructions / 46
accounts / 104 events / 354 errors). Re-resolve and compare ProgramData against
the deployed executable hash when in doubt.

Non-test Rust builds enforce `deny(unsafe_code)`. Production account handling
contains no lifetime transmute or unsafe block; the two remaining unsafe blocks
are test-only Anchor account-header fixtures.

`check:idl-reference` regenerates the IDL-derived reference docs
(`docs/reference/INSTRUCTIONS.md`, `docs/reference/ERRORS.md`) and fails when the
committed copies drift from `artifacts/anchor/idl/agenc_coordination.json`. After
an intentional IDL change, run `npm run docs:idl-reference` and commit the result.

## AGNC-01 terminal-claim reservation

The candidate fix uses `Task._reserved[11]` to prevent generic terminal cleanup
from deleting claims needed by a `SettlementPending` dispute. Both
`resolve_dispute` and `expire_dispute` set the reservation when they defer peers;
only settlement of the last peer clears it. No account realloc or instruction
wire change is required; the new error is appended without renumbering old ones.

Local regressions run against a freshly compiled program:

```bash
cargo-build-sbf --manifest-path programs/agenc-coordination/Cargo.toml --sbf-out-dir programs/agenc-coordination/target/deploy
anchor idl build -p agenc_coordination -o target/idl/agenc_coordination.json -t target/types/agenc_coordination.ts
node --test tests-integration/settlement-pending-wedge.test.mjs scripts/preflight-dispute-scan.test.mjs
```

The suite covers atomic expiry-plus-reclaim rollback, sequential reclaim races,
all resolver outcomes, one to four workers, historical non-contest Competitive
tasks, Submitted/Rejected peer records, validation-counter conservation,
double-settlement rejection, independent worker slashing, and initiator stake
recovery while paused after a five-year clock advance. Existing ordinary terminal
cleanup remains covered by `completing-accept-orphan.test.mjs` and the full
integration suite.

**Cutover prerequisite:** pause new entry and require zero `Active` and zero
`SettlementPending` disputes before upgrading. The old binary can create pending
peers with `_reserved[11] == 0`; an upgrade alone cannot mark those accounts.
`scripts/preflight-dispute-scan.mjs`, also called by the mainnet upgrade rail,
recognizes the 590-byte chunked Dispute layout and blocks every pending peer set,
regardless of the task flag or initiator counter. It retains conservative checks
for the historical 263- and 587-byte layouts. Drain intact peers through
`settle_dispute_claim`, then finalize outstanding outcomes and rerun the scan.

If a peer claim has already been deleted, this preventive patch does **not**
recover the dispute. Keep the cutover blocked and review a separate recovery
procedure against verified historical claim/account evidence. Never compensate
by blindly incrementing peer counters or clearing an initiator's liability.
Follow the existing mainnet runbook and explicit authorization gates; these
local checks are not a deployment or a claim of completed external review.

## Devnet Marketplace Readiness

Use the devnet matrix when the change touches accepted-bid settlement, dispute settlement,
claim-expiry behavior, or any path that depends on appended `remaining_accounts`.

The matrix defines:

- required Marketplace V2 devnet scenarios
- exact settlement account ordering to validate on-chain
- minimum evidence bundle for each run
- release-readiness exit criteria

## Mainnet Release Scope

> Historical note (updated 2026-07-22): the mainnet surface has advanced through
> the full 99-instruction revision-4 surface (`surface_revision = 4`, live
> 2026-07-09 → 2026-07-22) to the **live 101-instruction revision-5 surface**
> (`surface_revision = 5`, deployed 2026-07-22). `complete_task_private` is
> absent from the production ABI. See [./ZK_PRIVATE_FLOW.md](./ZK_PRIVATE_FLOW.md). The
> scope bullets below are the original release-1 definition, kept for reference.

- The first mainnet release includes the public settlement paths and Task Validation V2 review
  flows.
- The first mainnet release does not include `complete_task_private`.
- Keep `DV-03E` and H200-backed prover bring-up tracked as a later-phase readiness item; do not
  block release-1 on private-path proving unless the release scope changes.

The first harness commands are:

```bash
npm run devnet:marketplace:matrix
npm run devnet:marketplace:prepare -- --scenario DV-02 --config scripts/marketplace-devnet.config.example.json
npm run devnet:marketplace:prepare -- --scenario DV-03A --config scripts/marketplace-devnet.config.example.json
npm run devnet:marketplace:capture -- --bundle artifacts/devnet-readiness/DV-03A/<timestamp> --signature <tx_sig>
npm run devnet:marketplace:report
```

`prepare` creates the scenario bundle, writes the ordered `remaining_accounts` registry, and
captures pre-state snapshots. Execute the devnet transactions separately, then use `capture` to
persist post-state, lamport deltas, optional transaction evidence, and `ordering-check.json` for
the terminal instruction when signatures are supplied. `capture` also writes `event-summary.json`
and `verdict.json` so each bundle has a direct pass/fail outcome. `report` aggregates the latest
bundle per scenario into `artifacts/devnet-readiness/readiness-report.json`, including both the
full-matrix summary and the scoped `release1` and `postLaunch` summaries.

For DV-03E rehearsal runs, the scenario runner also accepts config-backed rpc, idl, wallet, and
prover defaults:

`npm run devnet:marketplace:scenario -- --scenario DV-03E --config scripts/marketplace-devnet.config.example.json`

Store non-secret defaults under `scenarioRunner`. Environment variables still override config
values, especially `AGENC_PROVER_ENDPOINT`, `AGENC_PROVER_API_KEY`,
`AGENC_PROVER_HEADERS_JSON`, and `AGENC_PROVER_TIMEOUT_MS`. This repo does not ship live prover
credentials or operator wallets, so DV-03E evidence remains pending until those inputs are
supplied.

When running against a dedicated validation deployment instead of the shared devnet program,
set these root fields in the harness config:

```json
{
  "idlPath": "<path-to-validation-idl>",
  "programId": "<validation-program-id>"
}
```

Before any validation deploy, run the read-only preflight and make sure it passes:

```bash
npm run devnet:validation:preflight -- --program-id <VALIDATION_PROGRAM_ID>
```

The preflight intentionally fails while the repo still points at the shared program ID. That is a
guardrail, not an error in the script. A separate validation deploy is only safe after these
surfaces all match the dedicated validation program ID:

- `programs/agenc-coordination/src/lib.rs`
- `Anchor.toml`
- the validation IDL used by the harness
- the harness `programId` setting

You can also override them directly on the CLI:

```bash
npm run devnet:marketplace:prepare -- \
  --scenario DV-05 \
  --config scripts/marketplace-devnet.config.example.json \
  --idl packages/protocol/src/generated/agenc_coordination.json \
  --program-id <VALIDATION_PROGRAM_ID>

npm run devnet:marketplace:capture -- \
  --bundle artifacts/devnet-readiness/DV-05/<timestamp> \
  --signature <tx_sig> \
  --idl packages/protocol/src/generated/agenc_coordination.json \
  --program-id <VALIDATION_PROGRAM_ID>
```

A bundle names the RPC endpoint by scheme and host only. When `prepare` used an address with a
path or a query, for example one with an API key, `capture` takes the full address from the config
the bundle names, or from `SOLANA_RPC_URL`. Set that variable again before you capture.

Use a validation build when you need short claim, dispute, and voting windows for the remaining
Marketplace V2 red cases:

```bash
anchor build -- --features validation-timings
cargo test test_protocol_timing_profile_matches_build_mode \
  --manifest-path programs/agenc-coordination/Cargo.toml \
  --features validation-timings
```

That build profile keeps shared-devnet behavior unchanged while producing a separate binary with:

- `max_claim_duration = 300`
- `max_dispute_duration = 600`
- `voting_period = 300`

`validation-timings` changes only these timing constants. It does not enable
compute-unit logging, runtime profiling hooks, or a profiling-only Solana
dependency.

## Artifact Commands

- regenerate committed artifacts: `npm run artifacts:refresh`
- verify committed artifacts (no build required): `npm run artifacts:check`
- verify committed artifacts against a fresh build: `npm run artifacts:check:built`

## Optional Local Program Work

```bash
anchor build
```

Use `anchor build` before refreshing artifacts when the on-chain program or IDL changes.

## Fuzz Harness

`programs/agenc-coordination/fuzz/` is an active 77-test model/property regression
suite and a required CI/release gate. Its task, bid, dependency, completion,
dispute, timing, and reputation scenarios model the current single-resolver
dispute lifecycle; the retired `vote_dispute` target has been removed. Treat it
as complementary model coverage, not a replacement for compiled-program litesvm
transactions.

The compiled orphan-recovery suite covers every supported child kind, including
`TaskValidationVote`: exact submission/reviewer/PDA binding, live-parent refusal,
forged address/bump rejection, and rent return to the stored reviewer rather than
the cranker. `scripts/preflight-task-children-scan.mjs` independently mirrors the
vote discriminator/layout/PDA checks and the program's absent-parent semantics,
including dust-funded empty system PDAs.

The release regression suite also parses the workflows themselves. It requires a
successful reusable verifiable-build job before protocol publication, immutable
SHA-pinned external actions, validated executable hashes, and environment-based
shell inputs for tag-derived package/hash values. The release stays a draft until
the hash manifest is attached and npm publication succeeds. Release state
lookups list the repository's releases and match the tag name, because GitHub's
by-tag endpoint returns published releases only. A re-run therefore resumes a
draft left by an earlier attempt instead of trying to create a second one, and
the reinspection before finalization sees the draft that the same run created.
Every external release mutation re-resolves the remote tag to the triggering
commit and exact fetched tag object, including annotated tags. An
already-published npm version is resumed only after its registry integrity and
provenance match the exact repository, workflow, ref, and commit; a mismatch or
unverifiable provenance fails closed.

Release routing is bound to the package id produced by the validated resolver,
not to a second interpretation of the raw tag prefix. The reusable protocol
verifier is selected only after an earlier trusted resolution job, every
package-specific step uses the resolved id, and every release-train id must map
to exactly one real routed gate step. The selected gate writes a one-time proof
only after its checks succeed; packaging fails closed unless a later workflow
step verifies that proof against the resolved id, name, directory, version, and
tag. The preflight derives completion ids from the actual workflow steps rather
than trusting the separately declared identity list, so adding a train package
and static identity without an implemented gate is rejected. GitHub documents
job outputs through `needs` and permits `needs`/`if` on reusable-workflow jobs:
<https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/pass-job-outputs> and
<https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations>.
The dependency-DAG validator reads
`dependencies`, `optionalDependencies`, and `peerDependencies` independently,
rejects contradictory duplicate first-party ranges, and prohibits `npm:` aliases
to train packages. npm documents those aliases as package specs that can target a
different registry package, so inspecting only dependency keys is insufficient:
<https://docs.npmjs.com/cli/v11/using-npm/package-spec/>.

Both the protocol-tag release job and the IDL-drift job finish all production
artifact/package comparisons before building the shared-path canary SBF, then
build its frozen IDL and run the opt-in canary LiteSVM semantic suite with
`AGENC_CANARY_LITESVM=1`. The normal production wildcard suite can therefore
register its intentional opt-in canary skips from a clean checkout without requiring a
pre-existing ignored canary IDL.

The upgrade preflight separately checks loader-v3 ProgramData capacity and rent
semantics: pinned Solana CLI 4.1.0, genesis-checked RPC rent, mainnet's minimum
extension rule, no implicit auto-extension, and unchanged capacity across deploy.
Immediately before invoking the loader it also re-runs the cutover inventory and
requires explicit zero aggregates for open `TaskBid` accounts (Active or
BoundActive), all live `CompletionBond` principal, and every Task eligible for
deployed revision-4 `post_completion_bond`. The final aggregate covers Exclusive
SOL Tasks in Open, InProgress, or PendingValidation state with automatic or
manual-review completion, because that old custody entry is not pause-gated.
Missing aggregate fields fail closed; `protocol_paused` alone does not freeze
all legacy mutations during a multi-transaction upload.
The release-specific skill-rating rail also requires zero SkillRegistration,
PurchaseRecord, and SkillRating accounts. All three mainnet counts are zero, and
the snapshot is stable because deployed register/purchase/rate paths reject the
paused ProtocolConfig and these accounts have no close/retype path. A permissive
missing-author fallback is intentionally forbidden: legacy state never recorded
the original author wallet, so it cannot enforce the wallet-level self-rating
rule after revision 4 closes that AgentRegistration.
The task-dependency scanner exposes an explicit
`nonterminalDependentCount` plus Data/Ordering/Proof counts, all of which must be
zero. Deployed dependent-task creation is pause-gated, making the snapshot
stable; this prevents revision 4 from closing a Completed parent during upload
and leaving a child that the candidate cannot settle without that live parent.
The same cutover snapshot enumerates every exact-size ReputationStake account
without a discriminator filter, so a corrupted discriminator cannot disappear
from the inventory. It validates the full 74-byte layout, zero reserved bytes,
canonical stake and AgentRegistration PDA bindings, and each account's own rent
plus tracked `staked_amount` backing. Fully backed nonzero stake is compatible;
malformed state, principal without its agent identity, or a per-account deficit
blocks deployment even when aggregate balances appear sufficient.
The revision-5 upgrade (2026-07-22) required a separate 120,384-byte top-level
legacy `ExtendProgram` action in a slot before the binary upgrade. Mainnet never
activated checked extension, and current Agave rejects legacy extension through
CPI, so this action could not be a Squads vault transaction; it was executed via
the pinned `scripts/program-extend-mainnet.mjs` rail with official Agave CLI
4.1.0, an explicitly funded payer, and two independent genesis-checked RPCs.

The SDK drift gate snapshots a deterministic digest of every generated path and
byte, regenerates from the current IDL, and compares the before/after trees. This
still fails a stale clean checkout in CI while allowing a reviewed, intentionally
uncommitted generated tree to prove that a second generation is idempotent.
