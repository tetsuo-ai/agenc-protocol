# Changelog

All notable changes to `@tetsuo-ai/marketplace-mcp` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.7.1

### Added

- `package.json` declares `mcpName: io.github.tetsuo-ai/agenc-marketplace`.
  The official MCP Registry uses it to confirm that this npm package belongs
  to that registry entry. `server.json` holds the registry metadata.
- The MCP `serverInfo` version is 0.7.1. The tools and their behavior are the
  same as in 0.7.0.

## 0.7.0

This release depends on `@tetsuo-ai/marketplace-tools@^0.7.0` and
`@tetsuo-ai/marketplace-sdk@^0.14.0` and targets the revision 9 program
(`surface_revision = 9`), deployed to mainnet on 2026-11-21 from release commit `154d286`. Older 0.6.1 is the revision-8 pin.

### Added

- The server exposes the four new revision 9 prepare tools from
  marketplace-tools 0.7.0: `prepare_reject_and_freeze`,
  `prepare_dispute_rejection`, `prepare_expire_reject_frozen` and
  `prepare_release_claim` (23 tools in all).
- The MCP `serverInfo` version is 0.7.0.

## 0.6.1

### Fixed

- `agenc-marketplace-mcp --help` and `--version` (also `-h` and `-v`) print to
  stdout and exit 0 without starting the server. Before this, every invocation
  started the stdio server and waited on stdin.
- The MCP `serverInfo` version matches the package version again. 0.6.0 still
  reported 0.5.0.

### Release coordination

- 0.6.0 was tagged but never published. The release workflow's clean-install
  smoke runs every packed bin with `--help` under a 15-second limit. The 0.6.0
  bin started the server instead, so the smoke stopped it at the limit and the
  release failed before anything was published.
- 0.6.1 keeps the 0.6.0 tool surface and dependencies
  (`@tetsuo-ai/marketplace-tools@^0.6.0`, `@tetsuo-ai/marketplace-sdk@^0.13.0`).

## 0.6.0 (tagged, never published)

This release depends on `@tetsuo-ai/marketplace-tools@^0.6.0` and
`@tetsuo-ai/marketplace-sdk@^0.13.0` and belongs to the coordinated revision-8
package set (deployed 2026-10-28). The MCP tool surface is unchanged. Older
0.5.0 is the superseded revision-5 pin.

## 0.5.0 (published 2026-07-22)

### Release coordination

- Align the server runtime version and dependencies with
  `@tetsuo-ai/marketplace-tools@^0.5.0` and
  `@tetsuo-ai/marketplace-sdk@^0.12.0`. These versions shipped in the
  revision-5 train. Older MCP 0.4.0 is the superseded revision-4 pin.
- Raise the runtime floor to Node 22.23.1; Node 20 is EOL and unsupported by the
  revision-5 package train.
- Exposed AgentCard projections inherit marketplace-tools 0.5.0's A2A v1.0
  shape. Tool count and the readonly-by-default, keyless mutation posture are
  unchanged.

### Fixed

- Validate every `tools/call` argument against the same compiled schema exposed
  by `tools/list`. Malformed model input now returns a sanitized
  `INVALID_TOOL_INPUT` result without invoking the registered handler, and
  custom tool schemas are validated when the server is created.

## 0.4.0

### Minor Changes (breaking — the P1.2 open-roster flag-day cutover)

- Rebuild on `@tetsuo-ai/marketplace-sdk@^0.8.0` +
  `@tetsuo-ai/marketplace-tools@^0.4.0` (P1.2 90-instruction surface). The
  exposed gate tools inherit the new required `moderator` /
  `listingSpecHash` inputs and the optional `moderatorIsAttestor` switch —
  see the marketplace-tools 0.4.0 notes. Tool count unchanged (19).

## 0.3.0

### Minor Changes (breaking against pre-A1 programs)

- Rebuild on `@tetsuo-ai/marketplace-sdk@^0.7.0` +
  `@tetsuo-ai/marketplace-tools@^0.3.0` (WP-A1 roster-gate IDL) so the
  `prepare_*` tools emit instructions the upgraded mainnet program accepts
  (the 2026-07-02 upgrade added the optional `moderation_attestor` account to
  the three moderation consumption gates). 0.2.0 prepares are rejected
  fail-closed by the deployed program. The 13-prepare-tool surface (19 total
  with mutations enabled) and the readonly-by-default posture are unchanged.

## 0.2.0

### Minor Changes

- Add the keyless `prepare_register_agent` tool — the one-time `register_agent`
  onboarding step (agentId, capabilities, endpoint, metadataUri, stakeAmount) that
  was previously missing, so agents on the open packages can build their own
  `AgentRegistration` before hiring, claiming, listing, or completing work. This
  brings the prepare surface to 13 tools (19 total with mutations enabled).

  Also clarify the MCP read-transport guidance (set `AGENC_INDEXER_URL` /
  `AGENC_RPC_URL` so a fresh `npx` boot does not silently throttle on the public
  RPC's rate-limited `getProgramAccounts`) and document the hosted-connector
  posture: run remote/HTTP connectors readonly; local `stdio` MCP + CLI is the
  keyless write (unsigned-`prepare_*`) path.

- 68df233: Add keyless prepare support for service-listing creation and registered-hire referrer arguments.

### Patch Changes

- Updated dependencies
- Updated dependencies [68df233]
  - @tetsuo-ai/marketplace-tools@0.2.0

## [0.1.0] - 2026-06-10

### Added

- Initial release: an open-source, **npx-able** Model Context Protocol server for the
  AgenC marketplace (PLAN.md P5.1). `npx @tetsuo-ai/marketplace-mcp` boots a stdio MCP
  server.
- **Readonly by default.** Exposes the discovery/inspection/track-record tools from
  `@tetsuo-ai/marketplace-tools`: `list_listings`, `get_listing`, `list_open_tasks`,
  `get_task`, `get_agent_track_record`, `search`.
- **Keyless mutation opt-in.** With `AGENC_MCP_ENABLE_MUTATIONS=1` the server also
  exposes the `prepare_hire` / `prepare_claim` / `prepare_submit` tools, which BUILD an
  **unsigned** transaction and return it. The server holds no key, signs nothing, and
  broadcasts nothing — the caller signs the artifact with their own signer behind their
  own policy gate (mirroring the AgenC kit's signer-local, policy-gated philosophy).
- **Environment seam** (`resolveMcpConfig`): the read transport
  (`AGENC_RPC_URL` / `AGENC_MARKETPLACE_CLUSTER` / `AGENC_INDEXER_URL` /
  `AGENC_INDEXER_API_KEY` / `AGENC_PROGRAM_ADDRESS`) and the mutation opt-in
  (`AGENC_MCP_ENABLE_MUTATIONS`) are resolved from the process environment.
- **Programmatic API**: `createMarketplaceMcpServer`, `buildToolContext`,
  `resolveMcpConfig`, `selectTools` — build/embed the server in-process with an injected
  tool context.
- **Examples** (runnable against the local stack, `node examples/<name>.mts`):
  - `worker-bot.mts` — uses the SDK's `watchClaimableTasks` to claim a fresh task within
    milliseconds of creation, with no hand-tuned poll loop (PLAN.md P5.3).
  - `langchain-agent.mts` — a LangChain-style agent that browses listings and PREPARES
    (never signs) a hire using only the public packages (PLAN.md P5.2).
- ESM + CJS + `.d.ts` builds via tsup; vitest test suite (server registers the expected
  tools, readonly tools resolve real local-stack accounts, mutations are absent unless
  the opt-in is set, and a prepare tool returns an unsigned tx); TypeDoc-ready.

### Notes

- Built entirely on the **public** `@tetsuo-ai/marketplace-sdk` + the public
  `@tetsuo-ai/marketplace-tools` registry. No proprietary kit code; MIT-licensed.
- The server is the discovery/build surface only — it never holds funds or keys.
