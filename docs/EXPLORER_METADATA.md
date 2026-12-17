# Explorer metadata and the verified build

Issue #199 asked for two on-chain actions that only the upgrade-authority vault
can sign: create the canonical Program Metadata Program (PMP) `security` record
and update the vault's OtterSec verification PDA. Both went live for revision 8
on 2026-10-28. Squads updated the verification PDA on 2026-11-21 and again
for the USDC release on 2026-12-16. The security record still refers to
revision 8. Neither action changes the program executable. This procedure
builds on wenakita's PR #200.

## Live state (USDC release, 2026-12-16)

| Property | Release record |
| --- | --- |
| Program | `HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK` |
| ProgramData | `E5w1ZkgC5ysWWBECHHzqsL4s6dDUoyWBnUMRptm5cEAw` |
| Deployment slot | `482274127` (2026-12-16 16:39:39 UTC, Squads proposal 17, revision 9) |
| Release commit | `f06097030e8d178397fdafe1e4a468ae316f2f8f` (SBPF v3) |
| Upgrade authority | `Cj9dWtovMaAsHUkCFqsEeP7GAS86DouqFerh86Qxtnuf` |
| Custody | Squads v4 `7VNP3JwLede86xgfG13pzyTKhTiuZkirJPxULrTce5DY`, threshold 2. The upgrade used transaction index 17 and the verification update used index 18. |
| Canonical security record | On 2026-11-22, `HBXBGVW5tv59KdM5wLC7ZtTanHts3RP33WZvmj9BW8uw` held 841 bytes of uncompressed UTF-8 JSON as direct data, SHA-256 `e729a01fe966ded0c7e632d80756a5de8f720f70c74f7e902e75b4f2e7f987e9`. It named `source_release` `revision-8` and commit `f39b383…`. |
| Record source | Byte-identical to `programs/agenc-coordination/security.json`, which is also unchanged |
| Record creation | Squads proposal 14 (2026-10-28), approved by `HcecpKXMwkZuaBByA1drmW2t2xxu18iRL6HHTJTLGLqh` and `3HvRz5tYADe92Va435ds2nxgUSWZhv8bHxm1wNfSNznx`, executed in tx `b4sj2V78ddEfN1V6EM9K3krs3LfgTkgSNZxiPT93hbZjZiXgmiKWKa14e9hJgbnZTZBum4rB1PeAkHymVdcrpEZ` at slot 462483846 (12:54:52 UTC) |
| Verification PDA | Squads proposal 18 updated `CVV2Lu42qvCm8PrkzQYaKeHYSvAUjvRc6jBTawtuPfWQ` at slot 482278208 (tx `5vgqratz6ikHFkrXsEekNBjR64K9fncoaNwQUxBUPYj1pHaqEqRGF5R8VLtG4pFRQXYaJeTQedS5ycZ4jvLdcubp`). The record names commit `f06097030e8d178397fdafe1e4a468ae316f2f8f` and deployment slot 482274127. |
| OtterSec registry | The 2026-11-21 result applies to the previous deployment. No registry result for the USDC release is recorded here. |
| Read-only acceptance | `node scripts/explorer-metadata.mjs status` stops at the revision-8 deployment check because it expects slot 462468899. |

The revision-8 observation evidence (record present, registry on revision 8)
stays in `artifacts/explorer-metadata/2026-10-28-revision-8.json`. No
revision-9 observation file is committed yet; it comes with the record update.
The superseded revision-5 observation (2026-10-19, record absent, registry
still on revision 4) stays in
`artifacts/explorer-metadata/2026-10-19-revision-5.json`.

## Revision 9: security record update deferred

Neither revision-9 deployment updated the canonical security record. Solana
Explorer's Security tab and Solscan's Security.txt flag read the revision-8
content, including the GitHub Private Vulnerability Reporting contact,
`source_release` `revision-8` and commit `f39b383…`. The verified-build
badge reads the OtterSec registry separately.

Two things block the update today:

- `export-security` only creates a record. It refuses an existing canonical
  record, so it cannot write a new `security.json` over the live one. A
  revision-9 record needs a new, reviewed PMP update path through the vault.
- The production ceremony in `scripts/explorer-metadata.mjs` is bound to
  revision 8. Its `status`, `preflight`, `export-security` and
  `export-verify-pda` commands reject the current deployment.

The deferral does not affect the program, and it did not block the unpause.

## What explorers read

The hosted RFC 9116 files at `agenc.ag/.well-known/security.txt` and
`agenc.tech/.well-known/security.txt` are separate. Explorers do not read them.

- Solana Explorer reads the PMP canonical `security` record. Its Verified Build
  tab reads the OtterSec registry.
- Solscan's "Security.txt" flag also reads the PMP canonical `security` record.
  Mainnet programs that have only a PMP record and no `.security.txt` ELF
  section show true, for example
  `4X79YRjz9KNMhdjdxXg2ZNTS3YnMGYdwJkBHnezMJwr3` and
  `GpraCzoKRwVb3WfucGxCStTftB42qkoSJtpRLxshFoGF`. When a program has both,
  Solscan shows the PMP content. A program with only an ELF section still shows
  true from that section.
- The AgenC program has no `.security.txt` ELF section, so the PMP record alone
  set Solscan's flag. Solscan showed true and the record's content shortly
  after proposal 14 executed.
- Only the canonical record counts. A third-party (non-canonical) record is
  ignored. Write the record with JSON format (`--format json`, as below); a
  record stored with format `none` is shown as raw text and the flag stays
  false.

## Reproducibility

Proposal 18 records verifier **0.5.2**, `--arch v3` and the Agave **4.1.0** image
`solanafoundation/solana-verifiable-build@sha256:6468b89ae21d87b8eb002f894ac3f3442dbd8bcf5ea93414051e96e00d03b5ab`
for commit `f06097030e8d178397fdafe1e4a468ae316f2f8f`. Mainnet has rejected
SBPF v0 deployments and upgrades since 2026-12-10 (SIMD-0500).

The 2,106,453-byte ProgramData account contains a 45-byte loader header and
the 2,106,408-byte release ELF. There is no zero padding after the ELF.
The artifact and the full payload therefore share SHA-256
`f3b501b44cfebeb246c71b6b82ca2fcc571c5d39e4d28a0a6ba3509ca3d93d50`.
The verifier strips trailing zero bytes from the ELF itself, giving normalized
SHA-256 `befe3b637cb2cfd979b52046e7c6e3d011e957f580796355f7fc17d951e4017b`.

The RPC drill passes `PINS.agenc` from `scripts/fetch-explorer-drill-programs.mjs`
to `assertDeployedRevision`. The production ceremony uses the separate
`RELEASE_*` defaults in `scripts/explorer-metadata.mjs` for revision 8
(commit `f39b383e416ec5bc511b0ffb781481a658d137d8`, slot 462468899,
ELF `0b450dab…`, payload `ed0e0f11…`, normalized hash `ffb8f3cb…`).
To rebind the ceremony, reproduce the deployed source, capture fresh custody
and slot evidence, update `security.json` and the bindings, and obtain a new
review. Do not weaken the bindings to reuse an obsolete packet.

`programs/agenc-coordination/security.json` names **only GitHub Private
Vulnerability Reporting**, the confirmed contact in `SECURITY.md`. It still
pins the revision-8 commit and expires on 2027-07-18. Renewing it, or moving it
to revision 9, needs a new reviewed record write through the vault.

## Check the live state

Install this checkout's locked dependencies, including the independent web3
preflight graph:

```bash
npm ci
npm ci --prefix tests-integration
node --test scripts/explorer-metadata.test.mjs
node scripts/explorer-metadata.mjs check
node scripts/explorer-metadata.mjs status
```

`check` prints the SHA-256 of `security.json`; it must equal the on-chain
content hash above. `status` reads the loader, custody, PMP executable, the
canonical record and the OtterSec registry. It distinguishes an absent account
from an RPC or decoder error; a transport failure is not reported as missing
metadata. It is read-only.

Until the script is rebound to revision 9, `check` still works, but `status`
and `preflight` stop at the revision-8 deployment binding. The commands below
describe the revision-8 procedure.

To bind a rebuilt binary as well, build the release commit in a separate clean
checkout and run the preflight:

```bash
git worktree add --detach ../agenc-revision-8 f39b383e416ec5bc511b0ffb781481a658d137d8
cd ../agenc-revision-8/programs/agenc-coordination
solana-verify build --url https://api.mainnet-beta.solana.com \
  --library-name agenc_coordination \
  --base-image solanafoundation/solana-verifiable-build@sha256:6468b89ae21d87b8eb002f894ac3f3442dbd8bcf5ea93414051e96e00d03b5ab
cd -
node scripts/explorer-metadata.mjs preflight --artifact /absolute/path/to/rebuilt/agenc_coordination.so
```

Pass `--url` so the verifier does not fall back to the default Solana CLI
config and its key file. The preflight binds the mainnet genesis, loader ownership and ProgramData PDA,
actual executable bytes, deployment slot, current upgrade vault, complete
reviewed Squads membership and threshold, and the deployed PMP binary. A changed
executable, authority, custody configuration, metadata representation or
expired contact document fails closed and needs a fresh review.

## How the revision-8 record was created (2026-10-28)

`explorer-metadata.mjs` only reads or exports unsigned proposal inputs. It has
no key-loading, signing, broadcast or external-job submission mode; the old
`--apply` form is rejected. Funding, buffer handoff, Squads approval and
execution are human gates (`MAINNET_ROLLOUT_RUNBOOK.md` §2.5). The revision-8
record followed these steps:

1. A fresh read-only `preflight` with the rebuilt release ELF.
2. An operator created a standalone staging buffer
   (`4dH8Pq7LPBFuqBW4WK6YnRKFBuz8gKJjwenLE1peosNQ`) from `security.json` with the
   **locked local** PMP CLI, `--compression none --format json`, and handed its
   authority to the vault. The commands printed by
   `node scripts/explorer-metadata.mjs` include these settings.
3. `export-security` checked the buffer owner, discriminator, authority and
   every content byte, and emitted one legacy transaction: exact rent top-up,
   canonical allocation, buffer copy, initialization and buffer close/refund. It
   refuses existing metadata and payloads over 8 KiB, and includes no
   ComputeBudget instruction inside the Squads CPI:

   ```bash
   node scripts/explorer-metadata.mjs export-security \
     --artifact /absolute/path/to/rebuilt/agenc_coordination.so \
     --buffer <BUFFER_PUBLIC_KEY> --rent-return <OPERATOR_PUBLIC_KEY>
   ```

4. The unsigned transaction became Squads proposal 14 (vault index 0). Two
   distinct members approved it and it was executed.
5. `status` then reported `security.matches=true` and `acceptanceMet=true`.

The verification PDA was updated earlier the same day, right after the program
upgrade, through Squads proposals 12 and 13 (see
[`VERIFIABLE_BUILDS.md`](./VERIFIABLE_BUILDS.md)). Proposal 13 added the
`--base-image` pin because OtterSec's build server had picked an older Solana
image for the proposal-12 record. Proposal 16 (2026-11-21) included
`--base-image` from the start. Proposal 18 (2026-12-16) included both
`--base-image` and `--arch v3`. The script's `export-verify-pda` command
still exports a four-argument record that omits both options. Do not use it
to replace the live record. Each re-attestation requires a reviewed base-image
pin.

Do not commit transient proposal blobs or private keys. Acceptance requires
`security.matches=true` and OtterSec `is_verified=true` for the exact commit,
repository and **both** normalized hashes, then a separate check of the
explorer pages.

## Reproduce the actual RPC rehearsal

`Explorer Metadata RPC E2E` downloads only public executable/config data, checks
committed hashes, and boots a fresh default-feature Agave 4.1 validator. Every
key it uses is newly generated and valid only in that disposable genesis.

```bash
node scripts/fetch-explorer-drill-programs.mjs
AGENC_EXPLORER_RPC_E2E=1 SOLANA_VERIFY_BIN=/absolute/path/to/pinned/solana-verify \
  node --test scripts/explorer-metadata.rpc.test.mjs
```

The download checks the program, deployment slot and upgrade vault against the
[2026-12-16 deployment](./MAINNET_MAINLINE.md#usdc-release-ceremony-2026-12-16).
It verifies the unpadded ELF and both the raw and normalized payload hashes.

The disposable validator uses the revision-8 security document to test record
creation. The drill checks two-owner approval, buffer upload and rent refund,
byte-for-byte readback, and rejection of replay and unauthorized execution.
It creates a stale verification PDA through local transactions and updates it
to the USDC release commit `f060970`.

Only Squads' **global fee/config** account is copied at genesis.
Its rent epoch is set to local epoch zero because web3 cannot represent
`u64::MAX` exactly. No multisig, proposal, buffer or metadata lifecycle account
is injected. No production timing constants or validator features are disabled.

Evidence in `.localnet/evidence/issue-199-explorer-metadata.json` includes source
and binary hashes, genesis, signatures, confirmed transaction metadata and
assertions. CI uploads it. The rehearsal runs in the local SVM without using
the mainnet vault or submitting OtterSec jobs. It cannot confirm an explorer
refresh. The last recorded live acceptance was for revision 8 on 2026-10-28.

PMP JavaScript **0.7.0** is pinned in `package-lock.json` because it supports the
repo's Kit 6.9 line; current 0.11 uses Kit 8. The deployed PMP executable is
independently hash-pinned and tested. The limited test-only Squads wire adapter
is checked against SDK 2.1.4 wire output and the real deployed SBF. It avoids
installing that SDK's unused legacy SPL/native `bigint-buffer` graph. The
upstream SDK archive used for comparison has SRI
`sha512-5w+NmwHOzl96nI50R/fjSD6uFydRLNUquhoEmmWbGepS4D9DnQyF2TKcUBfTyxV3sgJt00ypBt7SXB3y8WOzUQ==`.

Primary references: [PMP](https://github.com/solana-program/program-metadata),
[Squads v4](https://github.com/Squads-Protocol/v4), and
[verifier 0.5.2](https://github.com/solana-foundation/solana-verifiable-build/tree/v0.5.2).
