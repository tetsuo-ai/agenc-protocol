# VERSIONING — cross-package support matrix & deprecation contract (WP-D3)

> **STATUS: ACTIVE CONTRACT (written 2026-07-03).** This document is the
> human-maintained source of truth for **which published package versions speak the
> wire of the live mainnet program**, and the release contract every future breaking
> change must follow. It complements [`VERSIONS.md`](./VERSIONS.md) (the P6.5
> _on-chain_ surface-revision mechanism — how a client detects what is deployed);
> this file is the _off-chain_ matrix — which npm versions a consumer may pin, and
> what happens to old pins when the program changes.

Program: `agenc-coordination` — `HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK`,
Solana **mainnet**. Upgradeable (2-of-3 multisig upgrade authority, see
[`UPGRADE_AUTHORITY.md`](./UPGRADE_AUTHORITY.md)); one program ID across every
surface revision, so **the address alone never tells you the wire format** — the
matrix below and `getDeployedSurface` do.

---

## 1. Support matrix

### Revision 9: accountable review (deployed 2026-11-21)

The 2026-12-16 USDC upgrade kept `surface_revision = 9` and the existing wire.
It added the `set_reward_mint` and `withdraw_token_credit` instructions and the
`RewardMint` and `TokenLedger` accounts. See the [deployment record](./MAINNET_MAINLINE.md).

Mainnet first deployed revision 9 on 2026-11-21 at commit
`154d286659592c799bd111bf416fdba7ccc704b4` and reopened at 19:19:26 UTC.
Revision 9 changes the wire of existing
instructions (appended accounts on 18 of them, `hire_from_listing` v3, a new
`resolve_reject_frozen` discriminator) and adds `dispute_rejection` and
`release_claim`, so revision-8 clients cannot speak it and revision-9 clients
refuse a revision-8 program. The behavior and its known limits are in
[Revision 9 notes](./PROGRAM_SURFACE.md#revision-9-notes). The generated
instruction and error references describe the November IDL.

The coordinated revision-9 client set (§1.1.3) was published on 2026-11-21,
after the revision-9 stamp and before the unpause. External store-core,
scaffolder, hosted builders and marketplace binary releases still require their
own tested pins and breaking-change announcements under §2. The CLI's reviewed
production matrices are revisions 4, 5, 8 and 9. Revisions 6 and 7 were never
stamped on mainnet on their own and have no matrix.

### Revisions 6 to 8: feed votes, task quotas and fee-qualified ratings (deployed 2026-10-28, superseded 2026-11-21)

Mainnet ran the 104-instruction revision-8 surface from 2026-10-28 to
2026-11-21 (`surface_revision = 8`, release commit
`f39b383e416ec5bc511b0ffb781481a658d137d8`;
see [`MAINNET_MAINLINE.md`](./MAINNET_MAINLINE.md)). It includes the
distinct revision-6 `upvote_post_by_authority` wire and `FeedAuthorityVote` account family,
the revision-7 opt-in `configure_task_creation_quota` capacity policy, and the
threshold-approved one-time `repair_dispute_initiator_counter` with its
`DisputeCounterRepair` receipt account. Revisions 6 and 7 were never stamped on
mainnet on their own. The protocol was reopened on 2026-10-28 at 13:08:08 UTC.
The revision-5 deployment and published package set below are historical
deployment evidence; they do not describe the revision-8 IDL.

The coordinated revision-8 client set on npm is protocol 0.5.2, SDK 0.13.0,
React/tools 0.6.0, MCP 0.6.1, moderation/worker 0.3.0, and CLI 0.4.0. The
unscoped `agenc-cli` alias was not published for revision 8; npm still has
0.2.0. Since 2026-11-21 this set is superseded: SDK 0.13 treats revision 9 as
an unknown surface and fails closed.
Packages are released through the tag-driven release workflow
(`.github/workflows/release.yml`), in dependency order: protocol, then SDK and moderation, then React, tools and worker, then
MCP and the CLI, then the alias.

Breaking change: `facade.upvotePost` now requires the post's `author` registration
and the live `surface` capability set, and requires `feedAuthorityVotes` (revision
6). Legacy `upvote_post` writes have failed closed on mainnet since the
2026-10-28 upgrade; historical
`FeedVote` accounts and events remain readable. Ranking must use
`FeedPost.walletUpvoteCount`; `upvoteCount` becomes the frozen legacy count.
The post allocation/prefix remains unchanged by using four reserved bytes.
This does not migrate or deduplicate historical votes, or identify common
ownership of different wallets. See [the design and acceptance evidence](design/authority-feed-votes.md).

Task quotas add one optional writable suffix, selected by `taskQuotaSurface`
on the five creation facades. Existing callers retain the legacy cap. The
multisig grants individual wallets a finite 256–1,000 maximum; all consumed
usage and the shared cooldown carry across legacy and extended writes.
ProtocolConfig and AuthorityRateLimit layouts remain 351 and 67 bytes. See
[the quota design](design/authority-task-quotas.md) for the policy tradeoff and
real RPC volume/settlement acceptance test. These changes shipped in the
same revision-8 client train above; no intermediate publication is claimed.

Revision 8 changes rating eligibility: each new listing/skill rating needs a
recorded payment of at least 100,000 SOL protocol-fee lamports. Existing receipt
layouts are retained; zero-filled historical evidence is ineligible. Clients
can inspect `feeQualifiedRatings` and the SDK fee-evidence helpers. Existing
aggregates retain their historical entries and must not be presented as wholly
fee-qualified. See [the rating policy](design/fee-qualified-ratings.md).

The paused reviewed upgrade, IDL publication and atomic revision-8 stamp
completed on 2026-10-28; the ceremony record is in
[`MAINNET_MAINLINE.md`](./MAINNET_MAINLINE.md).

### 1.1 Current compatible set (as of 2026-12-16)

The December revision-9 release at commit
`f06097030e8d178397fdafe1e4a468ae316f2f8f` has 108 instructions and 438
program errors (6000 to 6437). The November clients (§1.1.3) remain compatible
with the original 106 instructions. Both deployments use the same client matrix.

Revision 9 supersedes the 104-instruction revision-8 surface
(`surface_revision = 8`, fee-qualified ratings; live 2026-10-28 to 2026-11-21,
release commit `f39b383e416ec5bc511b0ffb781481a658d137d8`, 418 program error
variants), which superseded the 101-instruction revision-5 surface
(`surface_revision = 5`, audit hardening; live 2026-07-22 to 2026-10-28,
executable SHA-256
`049a66e30da166c1e02ee379993425c32386f774fd9ff8861153e21900b496f2`, 405 program
error variants), which superseded the 99-instruction revision-4 surface
(`surface_revision = 4`, batch-4 goods; live 2026-07-09 to
2026-07-22, slot 431918664). Its gate shapes descend from the **P1.2 hardened
open roster** build (deployed 2026-07-03, slot 430491216):
moderation-consumption gates at
**9/14/13 accounts** with a required trailing `moderator: Pubkey` argument.
The **batch-2 upgrade** (2026-07-05, `surface_revision = 2`) was **additive** —
**90 → 94 instructions** (store identity lifecycle + `moderation_heartbeat`) and
the dispute referrer legs — with **no flag-day wire change**: every P1.2-wire
client keeps working, which is why the sdk range below spans several minor lines.
The **batch-3 upgrade** (2026-07-05, `surface_revision = 3`) added the contest
model (**94 → 96 instructions**, submission-rent return + ghost-split +
`reclaim_terminal_claim`) with two narrow additive ABI extensions (optional
accounts appended). The **batch-4 upgrade** (2026-07-09, `surface_revision = 4`)
added the **goods market** (**96 → 99 instructions**: `create_goods_listing`,
`purchase_good`, `update_goods_listing` — rivalrous direct-buy with per-unit
`SaleReceipt` provenance and the protocol fee on every sale), fully additive;
the goods surface is revision-gated, so pre-0.11 SDKs simply do not expose it.
The superseded revision-5 wire artifact had 101 instructions / 43 accounts /
102 events / 405 errors. Its historical workspace IDL SHA-256 is
`f8eb548c6c521a4a327bc2adf1cd8920fdf0f15597ae831fb7a1824bc31efd2e`
(instruction docs only vs the prior `8cfd094d…` hash; ABI unchanged). The
superseded revision-8 IDL, committed at `f39b383`, has 104 instructions / 46
accounts / 108 events / 418 errors and SHA-256
`cab00d4029420c91028914cee46bc78c5b4c026b55d0e4561af9531cc8cdec59`. The
November revision-9 IDL has 106 instructions / 49
accounts / 117 events / 435 errors and SHA-256
`89ed7a9219bffc71178c7111497162efddff4e2bfc6cb2ed43a162bc64bebd8a`. Current
generated references at
[`reference/INSTRUCTIONS.md`](./reference/INSTRUCTIONS.md) and
[`reference/ERRORS.md`](./reference/ERRORS.md) describe that revision-9 IDL.
`npm run check:idl-reference` keeps those
references aligned with the committed IDL.

**The revision-4 published set below has failed closed on changed writes since
the 2026-07-22 revision-5 cutover; the revision-5 client set is in §1.1.1. The
prior revision-4 wire-compatible published set was:**

| Package                             | Compatible range                   | Notes                                                                                                                                                                                                                            |
| ----------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@tetsuo-ai/protocol`               | **0.3.x** (latest 0.3.0)           | generated IDL + types for the 99-ix surface (354 error variants); 0.3.0 shipped with batch-4                                                                                                                                     |
| `@tetsuo-ai/marketplace-sdk`        | **0.8.x – 0.11.x** (latest 0.11.0) | 0.8.0 = the P1.2 wire cutover; 0.9.0 adds the additive batch-2 store surface; 0.10.0 adds the batch-3 contest facade; 0.10.1 decoder hardening; **0.11.0 adds the batch-4 goods facade + the revision-gated `goods` capability** |
| `@tetsuo-ai/marketplace-react`      | **0.4.x** (latest 0.4.1)           |                                                                                                                                                                                                                                  |
| `@tetsuo-ai/marketplace-tools`      | **0.4.x** (latest 0.4.0)           |                                                                                                                                                                                                                                  |
| `@tetsuo-ai/marketplace-mcp`        | **0.4.x** (latest 0.4.0)           |                                                                                                                                                                                                                                  |
| `@tetsuo-ai/marketplace-moderation` | **0.1.x** (latest 0.1.0)           | first published alongside the roster work                                                                                                                                                                                        |
| `@tetsuo-ai/agenc-cli`              | **0.2.x** (latest 0.2.0)           | CLI against the revision-4 99-ix surface                                                                                                                                                                                          |
| `@tetsuo-ai/agenc-worker`           | **0.1.x** (latest 0.1.1)           | worker daemon against the revision-4 99-ix surface                                                                                                                                                                                |
| `@tetsuo-ai/store-core`             | **0.5.x or exactly 0.6.0**         | 0.5.x speaks the same wire; 0.6.0 is additive; 0.6.1 crosses the revision-5 boundary despite sharing this pre-1.0 minor                                                                                                          |
| `create-agenc-store`                | **0.5.x or exactly 0.6.0**         | scaffolds the revision-4 template pins; 0.6.1 is reserved for the coordinated revision-5 cutover                                                                                                                                 |

These rows are wire-admissible version buckets, not a Cartesian product.
Installed packages must also satisfy one another's published dependency and
peer-dependency ranges. For example, SDK 0.11 speaks the revision-4 wire by
itself, but the published React 0.4.1 artifact declares SDK `^0.8.0`; that pair
is not a coherent npm installation and must not pass a production-readiness
check.

Every published major/minor **below** these ranges fails **closed** against mainnet
today (transactions reject at Borsh decode or account resolution — no funds at
risk, but the flow is down). See §1.2 for exactly which upgrade broke which range.

### 1.1.1 Revision-5 coordinated client set

This repository contains the following coordinated revision-5 clients. The
store-core and `create-agenc-store` packages live in their separate
store repositories; they are not agenc-protocol workspace packages.
The revision-5 program cutover executed on 2026-07-22, so these clients, not the
revision-4 pins above, spoke the live wire until the 2026-10-28 revision-8
upgrade. They are now the superseded wire for flows that changed; for example,
legacy `upvote_post` writes fail closed. Scoped packages in this table were
on npm at these versions when checked 2026-08-23:

| Package                                        | Published (2026-07-22 train) | Coordination note                                                                                                               |
| ---------------------------------------------- | ---------------------------: | ------------------------------------------------------------------------------------------------------------------------------- |
| `@tetsuo-ai/protocol`                          |                    **0.4.0** | 101-instruction revision-5 IDL/types                                                                                            |
| `@tetsuo-ai/marketplace-sdk`                   |                   **0.12.0** | revision-5 generated client; its changed hire/activation writes reject revision 4                                               |
| `@tetsuo-ai/marketplace-react`                 |                    **0.5.0** | breaking revision-5 input and SDK-peer cutover                                                                                  |
| `@tetsuo-ai/marketplace-tools`                 |                    **0.5.0** | depends on SDK `^0.12.0`                                                                                                        |
| `@tetsuo-ai/marketplace-mcp`                   |                    **0.5.0** | depends on tools `^0.5.0` and SDK `^0.12.0`                                                                                     |
| `@tetsuo-ai/marketplace-moderation`            |                    **0.2.0** | strict JSON canonicalization plus capability-gated complete semantic-v2 payloads; 0.1.0 remains the immutable legacy-v1 release |
| `@tetsuo-ai/agenc-worker`                      |                    **0.2.0** | depends on SDK `^0.12.0`                                                                                                        |
| `@tetsuo-ai/agenc-cli`                         |                    **0.3.0** | pins SDK `^0.12.0` and worker `^0.2.0`                                                                                          |
| `agenc-cli` (unscoped alias)                   | workspace **0.3.0**; npm **0.2.0** | alias workspace tracks 0.3.0; npm still served 0.2.0 as of 2026-08-23                                                     |
| `@tetsuo-ai/store-core`                        |                    **0.6.2** | external store repo; published 0.6.2 per CHANGELOG 2026-07-22 (npm 2026-08-23)                                                  |
| `create-agenc-store`                           |                    **0.6.1** | external scaffolder; npm still 0.6.1 as of 2026-08-23                                                                           |

Every revision-5 package requires Node **22.23.1 or newer**. Node 20 is EOL and
is intentionally outside this release train's support contract.

`agenc init` and `agenc promote` know this set. `promote` selects it only when
finalized chain evidence reports surface revision 5; revision 4 selects only
the published set above. The sets are never unioned.

`REVIEWED_MAINNET_RELEASES` in [`promote.ts`](../packages/agenc-cli/src/promote.ts)
retains the revision-4 identity. CLI 0.4.0 added revision 8 and CLI 0.5.0 added
the November revision-9 deployment. The list now includes the December upgrade.
All use ProgramData `E5w1ZkgC5ysWWBECHHzqsL4s6dDUoyWBnUMRptm5cEAw` and upgrade
authority `Cj9dWtovMaAsHUkCFqsEeP7GAS86DouqFerh86Qxtnuf`.

| Deployment | Revision | Slot | Normalized executable SHA-256 | Source commit |
| --- | ---: | ---: | --- | --- |
| 2026-12-16 | 9 | 482274127 | `befe3b637cb2cfd979b52046e7c6e3d011e957f580796355f7fc17d951e4017b` | `f06097030e8d178397fdafe1e4a468ae316f2f8f` |
| 2026-11-21 | 9 | 472177819 | `baf5be55c86f0a5c79eb52229a3412121a1a3c5f2a5699f4b24d75c7e8dc3608` | `154d286659592c799bd111bf416fdba7ccc704b4` |
| 2026-10-28 | 8 | 462468899 | `ffb8f3cb4c7abd3ee92e9e2839cf0f6cf0bc6129addf00fb529c8ec4d3995b38` | `f39b383e416ec5bc511b0ffb781481a658d137d8` |
| 2026-07-09 | 4 | 431918664 | `c6ddc7fdc19f59bb1fcd2f0c87582e09fc1959ee3e615f299c909e07854b4199` | `097ded12b03d27e8c89d50ad6ed8813493700129` |

`agenc promote` requires all fields to match one reviewed deployment. It strips
the 45-byte loader header and trailing zero bytes before hashing. The December
ELF fills the payload, so only its own trailing zeros are stripped.

The CLI never added a revision-5 identity. On revision 9, `promote`
selects only the revision-9 set: protocol 0.6.x, SDK 0.14.x, worker 0.4.x,
React, tools and MCP 0.7.x and moderation 0.3.x. On revision 8 it selects only
the revision-8 set: protocol 0.5.x, SDK 0.13.x, worker 0.3.x, React, tools and
MCP 0.6.x and moderation 0.3.x. No reviewed store-core release targets revision
8 or 9 yet, so an installed store-core fails closed there.

### 1.1.2 Coherent installed combinations

`agenc promote` reads these relationships from the installed package manifests
and evaluates them with npm SemVer rules. A package can be absent when the
application does not use it. If it is present, its manifest must be readable,
well-formed, versioned, and coherent with every required first-party dependency
or peer:

| Surface    | Installed source artifact                  | Required coherent first-party peer/dependency |
| ---------- | ------------------------------------------ | --------------------------------------------- |
| revision 4 | React `0.4.1`                              | SDK `^0.8.0`                                  |
| revision 4 | tools `0.4.0`                              | SDK `^0.8.0`                                  |
| revision 4 | MCP `0.4.0`                                | tools `^0.4.0` and SDK `^0.8.0`               |
| revision 4 | worker `0.1.1`                             | SDK `^0.8.2 \|\| ^0.9.0`                      |
| revision 4 | store-core `0.6.0`                         | React `^0.4.0` and SDK `^0.8.0`               |
| revision 5 | React/tools/worker `0.5.0`/`0.5.0`/`0.2.0` | SDK `^0.12.0`                                 |
| revision 5 | MCP `0.5.0`                                | tools `^0.5.0` and SDK `^0.12.0`              |
| revision 5 | external store-core `0.6.2`                | React `^0.5.0` and SDK `^0.12.0`              |
| revision 8 | React/tools/worker `0.6.0`/`0.6.0`/`0.3.0` | SDK `^0.13.0`                                 |
| revision 8 | MCP `0.6.0`                                | tools `^0.6.0` and SDK `^0.13.0`              |
| revision 9 | React/tools/worker `0.7.0`/`0.7.0`/`0.4.0` | SDK `^0.14.0`                                 |
| revision 9 | MCP `0.7.0`                                | tools `^0.7.0` and SDK `^0.14.0`              |

This means a full revision-4 installation containing all published consumers
uses SDK 0.8.2 (or another version admitted by every installed range), even
though SDK 0.9–0.11 remain valid for applications whose installed consumers
declare compatible ranges. Revision 5 had one coordinated combination: SDK
0.12 with the published train in §1.1.1. Revision 8 has one: SDK 0.13 with the
revision-8 train above. Revision 9 has one: SDK 0.14 with the train in §1.1.3.

### 1.1.3 Revision-9 coordinated client set (published 2026-11-21)

Revision 9 launched with 106 instructions on 2026-11-21.
Its coordinated client set was published that day, after the
revision-9 stamp and before the unpause, because SDK 0.13 does not speak the
revision-9 wire. Each package was published from its tag through the
tag-driven release workflow with npm trusted publishing and provenance, and
each npm integrity equals its pin in `release-train.json`. The protocol and SDK
tags are on `4ff3961`, the tools and React tags on `ff8ba1b`, and the worker,
MCP and CLI tags on `d1e8b03`; all three commits carry the program tree of the
November release commit.

| Package                                        | Published (2026-11-21 train, UTC) | Coordination note                                                              |
| ---------------------------------------------- | --------------------------------: | ------------------------------------------------------------------------------ |
| `@tetsuo-ai/protocol`                          |                 **0.6.0** (18:05) | 106-instruction revision-9 IDL/types                                           |
| `@tetsuo-ai/marketplace-sdk`                   |                **0.14.0** (18:34) | revision-9 generated client; reads revision 9 as `accountableReview: true`     |
| `@tetsuo-ai/marketplace-tools`                 |                 **0.7.0** (18:43) | depends on SDK `^0.14.0`                                                       |
| `@tetsuo-ai/marketplace-react`                 |                 **0.7.0** (18:53) | peer SDK `^0.14.0`                                                             |
| `@tetsuo-ai/agenc-worker`                      |                 **0.4.0** (19:01) | depends on SDK `^0.14.0`                                                       |
| `@tetsuo-ai/marketplace-mcp`                   |                 **0.7.0** (19:08) | depends on tools `^0.7.0` and SDK `^0.14.0`                                    |
| `@tetsuo-ai/agenc-cli`                         |                 **0.5.0** (19:18) | pins SDK `^0.14.0` and worker `^0.4.0`. Includes the November identity.          |
| `@tetsuo-ai/marketplace-moderation`            |            **0.3.0** (unchanged) | its policy hash did not change; published 2026-10-29 with the revision-8 train |
| `agenc-cli` (unscoped alias)                   |    workspace **0.5.0**; npm **0.2.0** | not published yet; waits for npm trusted publishing on that package          |

Revision 9 adds required worker and creator records, dispute bonds, claim
deposits, `dispute_rejection`, `release_claim` and a new `resolve_reject_frozen`
wire, so revision-8 writers fail against it and the reverse.

### 1.2 Break-event history (why this document exists)

| Date            | Event                                                                                            | Program surface                                    | Gate shapes                                                                                                                                                                                        | What broke (fails closed since that date)                                                                                                  | Deprecation window given                                                                                                                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-06-11      | **Full-surface upgrade** (Phase 9, [`MAINNET_ROLLOUT_RUNBOOK.md`](./MAINNET_ROLLOUT_RUNBOOK.md)) | 25 ix → **84 ix**, `surface_revision` stamped FULL | —                                                                                                                                                                                                  | sdk **0.3.0** Borsh-broke; templates in the wild still scaffolded that pin                                                                 | **ZERO** — no announcement preceded the deploy                                                                                                                                                                                                                   |
| 2026-07-02      | **WP-A1 roster gates**                                                                           | 84 ix (gate hardening)                             | **8/13/12** accounts                                                                                                                                                                               | sdk **≤0.6.x**, react **≤0.2.x**, tools+mcp **≤0.2.0**                                                                                     | Same-day lockstep republish (sdk 0.7.0, react/tools/mcp 0.3.0, store 0.3.0); no advance notice                                                                                                                                                                   |
| 2026-07-03      | **P1.2 hardened open roster** ([`P1_2_OPEN_ROSTER_SPEC.md`](./P1_2_OPEN_ROSTER_SPEC.md))         | 84 ix → **90 ix**                                  | **9/14/13** accounts + required trailing `moderator` arg                                                                                                                                           | sdk **0.7.x**, react/tools/mcp **0.3.x**, store-core **≤0.4.x**                                                                            | Same-day lockstep republish (§2.6 runbook pattern): sdk 0.8.0, react/tools/mcp 0.4.0, store-core/create 0.4.0                                                                                                                                                    |
| 2026-07-05      | **Batch-2 store + heartbeat**                                                                    | 90 → **94 ix**, `surface_revision = 2`             | additive (no flag-day gate change)                                                                                                                                                                 | none (old pins keep working)                                                                                                               | sdk **0.9.0** additive facade                                                                                                                                                                                                                                    |
| 2026-07-05      | **Batch-3 contest** ([`design/batch-3-contest-tasks.md`](./design/batch-3-contest-tasks.md))     | 94 → **96 ix**, `surface_revision = 3`             | additive optional accounts                                                                                                                                                                         | none                                                                                                                                       | sdk **0.10.0** / **0.10.1** additive facade                                                                                                                                                                                                                      |
| 2026-07-09      | **Batch-4 goods** ([`design/batch-4-goods.md`](./design/batch-4-goods.md))                       | 96 → **99 ix**, `surface_revision = 4`             | goods handlers require rev ≥ 4                                                                                                                                                                     | none for pre-goods flows; goods needs sdk **≥ 0.11.0**                                                                                     | sdk **0.11.0**, protocol **0.3.0**                                                                                                                                                                                                                               |
| 2026-07-22      | **Revision-5 audit hardening** (executed; [`REVISION_5_CUTOVER.md`](./REVISION_5_CUTOVER.md)) | 99 → **101 production ix**, `surface_revision = 5`  | coordinated account/argument hardening across hire, claim, settlement, cancellation, goods, staking, skills, and governance paths; the three hire/activation writes use explicit v2 discriminators; the O(1) bid-accept redesign added `promote_bid` / `demote_ineligible_best` / `settle_dispute_claim` | sdk **≤0.11.x** and the corresponding old first-party clients fail closed on changed writes; v2 clients also reject the revision-4 program | flag-day release: protocol **0.4.0**, sdk **0.12.0**, react **0.5.0**, tools/MCP **0.5.0**, moderation/worker **0.2.0**, CLI **0.3.0**, store-core/create **0.6.1**; every first-party writer and hosted transaction builder staged before the paused cutover |
| 2026-10-28      | **Revision-8 fee-qualified ratings** (executed while paused; includes revisions 6 and 7; [`MAINNET_MAINLINE.md`](./MAINNET_MAINLINE.md)) | 101 → **104 production ix**, `surface_revision = 8` | new `upvote_post_by_authority` and `FeedAuthorityVote`; opt-in `configure_task_creation_quota` with one optional writable suffix on the five creation paths; `demote_ineligible_best` gains two required accounts (AGNC-04); `cancel_dispute` requires the writable validation config when it restores PendingValidation (AGNC-03); new listing and skill ratings need a recorded SOL protocol fee of at least 100,000 lamports; one-time `repair_dispute_initiator_counter` | legacy `upvote_post` writes fail closed; the revision-5 clients (sdk **0.12.x** and its train) are the superseded wire for flows that changed | flag-day release: protocol **0.5.2** (0.5.0 and 0.5.1 tagged, never published), sdk **0.13.0**, react/tools **0.6.0**, MCP **0.6.1** (0.6.0 tagged, never published), moderation/worker **0.3.0**, CLI **0.4.0** (the unscoped alias was not published), through the tag-driven release workflow |
| 2026-11-21      | **Revision-9 accountable review** (executed while paused; [`MAINNET_MAINLINE.md`](./MAINNET_MAINLINE.md)) | 104 → **106 production ix**, `surface_revision = 9` | new `dispute_rejection` and `release_claim`; appended accounts on 18 existing instructions (new `CreatorStats`, `DisputeBond` and the 56-byte `TaskMarker`); `hire_from_listing` v3 and a new `resolve_reject_frozen` discriminator; claim deposits, dispute bonds, and 2-of-3 moderation and suspension | revision-8 clients (sdk **0.13.x** and its train) fail closed: SDK 0.13 treats revision 9 as an unknown surface; revision-9 clients also reject the revision-8 program | flag-day release before the unpause: protocol **0.6.0**, sdk **0.14.0**, react/tools/MCP **0.7.0**, worker **0.4.0**, CLI **0.5.0**, moderation unchanged at **0.3.0**, through the tag-driven release workflow; the unscoped alias 0.5.0 is not published yet |

The 2026-06-11 row is the motivating failure: a flag-day wire change shipped with
no deprecation window while the old sdk pin was still being scaffolded by public
templates. The contract in §2 exists so that never happens again.

---

## 2. The contract going forward

### 2.1 Capability detection is REQUIRED in first-party consumers

Every first-party consumer (react/tools/mcp packages, store-core, the store
templates, agenc.ag, the marketplace kit) MUST gate surface-dependent flows on the
SDK's capability API instead of assuming a deploy state:

- `getDeployedSurface(rpc)` — reads the live `ProtocolConfig.surface_revision`
  size-tolerantly and returns a `CapabilitySet` (never throws on old layouts).
- `capabilitiesForRevision(revision)` — pure mapping, for tests/offline use.
- `assertCapability(surface, capability)` — throws a typed
  `SurfaceNotDeployedError` **before** a transaction that the cluster would reject.

All three are exported from the `@tetsuo-ai/marketplace-sdk` root (implementation:
[`packages/sdk-ts/src/facade/surface.ts`](../packages/sdk-ts/src/facade/surface.ts),
re-exported in [`packages/sdk-ts/src/index.ts`](../packages/sdk-ts/src/index.ts)).
Mechanism details and the revision table: [`VERSIONS.md`](./VERSIONS.md).

### 2.2 Breaking wire changes are announced BEFORE the program deploys

A breaking wire change (instruction args, account order/count, seeds, layout) MUST,
**before** the on-chain deploy:

1. update the §1 support matrix in this file (new row in §1.2, new ranges in §1.1);
2. carry an explicit breaking-change announcement **in the release notes of the npm
   versions** that implement the new wire, **and in the marketplace binary release
   notes** (`tetsuo-ai/agenc-marketplace-releases`).

The model is the P1.2 cutover choreography —
[`MAINNET_ROLLOUT_RUNBOOK.md`](./MAINNET_ROLLOUT_RUNBOOK.md) **§2.6**: packages
regenerated and tested on-branch first, program upgrade, then immediate lockstep
publish to minimize the skew window, then dependent services (attest.agenc.ag)
redeployed on the new client.

### 2.3 Deprecation-window policy

- **Additive changes** (new instruction, appended account field behind a migration,
  new SDK export — e.g. sdk 0.8.1's `settlementReceiptUrl`): **no window needed**.
  Publish as a minor/patch; old clients keep working.
- **Flag-day wire changes** (old clients fail closed, as in all three §1.2 events):
  - ALL first-party packages are republished **the same day** (lockstep), per §2.6
    of the runbook;
  - the old majors/minors are documented as **fail-closed immediately** in §1.2 —
    no grace period is promised for the old wire, because the program cannot serve
    both shapes;
  - the quickstart and the store templates/`create-agenc-store` pins are bumped
    **the same day**, so nothing public scaffolds a dead pin (the 2026-06-11
    failure mode).
- **On-chain account layouts** remain append-only with migrations — that policy
  lives in [`VERSIONS.md`](./VERSIONS.md) ("Deprecation policy") and is unchanged.

### 2.4 Template/starter pins must sit inside the matrix (enforced)

The `agenc-store-templates` repo (source of the three store templates and the
`create-agenc-store` scaffolder) enforces this mechanically: `npm run check:pins`
(`scripts/check-pins.mjs`) asserts every `@tetsuo-ai/marketplace-*` and
`@tetsuo-ai/store-core` pin's minimum resolvable version falls inside the §1.1
ranges, and fails with instructions to update its `SUPPORT_MATRIX` constant
alongside any lockstep republish.

CI is deliberately disabled in these repos (cost), so this check runs as part of
the **pre-release gate** (the local check-script pass before any publish/deploy),
not GitHub Actions. A lockstep republish (§2.3) MUST include: bump template pins →
update the script's `SUPPORT_MATRIX` → `npm run check:pins` green → publish.

---

## 3. Maintenance

Update this file **in the same release window** as any of:

- a program deploy that changes the wire (add a §1.2 row, rewrite §1.1);
- a lockstep npm republish (rewrite §1.1 ranges);
- a coordinated candidate-version change (rewrite §1.1.1 and the CLI matrix);
- a change to the capability-detection exports (§2.1 links).

Related: [`VERSIONS.md`](./VERSIONS.md) (on-chain surface detection),
[`MAINNET_MAINLINE.md`](./MAINNET_MAINLINE.md) (live deployment record),
[`MAINNET_ROLLOUT_RUNBOOK.md`](./MAINNET_ROLLOUT_RUNBOOK.md) (deploy choreography,
§2.6 flag-day pattern), [`P1_2_OPEN_ROSTER_SPEC.md`](./P1_2_OPEN_ROSTER_SPEC.md)
(the current wire's spec).
