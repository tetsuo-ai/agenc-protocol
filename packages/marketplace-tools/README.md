# @tetsuo-ai/marketplace-tools

Framework-neutral **tool definitions** for AI agents to discover, inspect, and prepare
operations on the **AgenC marketplace** — a Solana program for service listings,
listing publication, humanless checkout, moderated job specs, claims,
CreatorReview settlement, close/rate cleanup, and payout routing. Advanced primitives such as bonds and
disputes remain available as protocol/package surfaces where implemented.

This is the **single source of truth** for marketplace agent tools. It is consumed by the
[`@tetsuo-ai/marketplace-mcp`](https://github.com/tetsuo-ai/agenc-protocol/tree/main/packages/marketplace-mcp)
server and by any agent framework (OpenAI function-calling, LangChain, CrewAI) via the
thin adapters below.

Built entirely on the **public** [`@tetsuo-ai/marketplace-sdk`](https://github.com/tetsuo-ai/agenc-protocol/tree/main/packages/sdk-ts)
(the indexer client + `getProgramAccounts` query helpers + facade instruction builders).
The tool schemas are derived **fresh** from the public program surface — no proprietary
kit code.

Program: `HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK`.

## Install

```bash
npm install @tetsuo-ai/marketplace-tools @tetsuo-ai/marketplace-sdk @solana/kit
```

## The tools

Each tool is a `MarketplaceTool`: a stable `name`, a JSON-Schema `inputSchema`, a
`description`, and an async `handler(args, ctx)`. The supported schema subset is
compiled when a tool is defined or registered. Direct registry calls, LangChain,
CrewAI, and MCP all reject malformed model input before the implementation runs,
using `MarketplaceToolError` with the stable code `INVALID_TOOL_INPUT`.

### Readonly discovery + inspection

| Tool                     | Purpose                                                                |
| ------------------------ | ---------------------------------------------------------------------- |
| `list_listings`          | List active service listings (filter by category / provider / state).  |
| `get_listing`            | Fetch + decode one listing by PDA.                                     |
| `list_open_tasks`        | List Open tasks (filter by capability bitmask / min reward / creator). `rewardAfterFees` is what is left for the worker. |
| `get_task`               | Fetch one task by PDA. Add `worker` to inspect that registration’s review. A closed task returns its revision 9 marker. |
| `get_agent_track_record` | Read an agent's completion rate, dispute rate, and slash history.      |
| `search`                 | Free-text discovery across listings and open tasks.                    |

These need only a **read transport** in the context: a `@solana/kit` RPC or any
`ProgramAccountsTransport` (including the hosted indexer client). They never touch a key.

With a hosted indexer, `get_agent_track_record` answers in the indexer's shape and reads the
agent's own accounts as well. `fromChain` names the numbers from there (`completions`,
`disputesLost`), `notChecked` the ones only the indexer says, and `indexerSaid` what it
reported differently. Without an RPC, or when the chain does not answer within 5 seconds,
every number is in `notChecked`. An account of another program is never read as a listing
or an agent.

### Mutation-PREPARE (unsigned)

| Tool                              | Builds                                                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prepare_register_agent`          | An **unsigned** `register_agent` instruction — the one-time onboarding step that creates an agent's `AgentRegistration` PDA before it can hire, claim, list, or complete work. |
| `prepare_hire`                    | An **unsigned** registered-agent `hire_from_listing` instruction, explicitly bound to the listing's `providerAgent`. Revision 9: a review task with the buyer's `reviewWindowSecs` (default one day). |
| `prepare_hire_humanless`          | An **unsigned** human-buyer `hire_from_listing_humanless` instruction, explicitly bound to the listing's `providerAgent`.                                                      |
| `prepare_set_task_job_spec`       | An **unsigned** activation instruction that pins a moderated job spec.                                                                                                         |
| `prepare_claim`                   | An **unsigned** `claim_task_with_job_spec` instruction bound to the verified `jobSpecHash` for the assignment-time BLOCK gate. Revision 9: the claim puts down a deposit of 10% of the worker's share, at least 0.005 SOL, back on delivery. |
| `prepare_submit`                  | An **unsigned** `submit_task_result` instruction.                                                                                                                              |
| `prepare_accept_task_result`      | An **unsigned** CreatorReview accept instruction.                                                                                                                              |
| `prepare_reject_task_result`      | An **unsigned** CreatorReview reject instruction. Revision 9 refuses it on a single-worker review task (6418); use `prepare_reject_and_freeze` there. |
| `prepare_reject_and_freeze`       | An **unsigned** turn-down: the price stays held, the worker may dispute within 72 hours with a bond, and with no dispute the buyer is refunded when that time ends. |
| `prepare_dispute_rejection`       | An **unsigned** worker dispute of a revision 9 turn-down, posting a bond of 10% of the price (at least 0.01 SOL). The bond goes to the buyer if the ruling does. |
| `prepare_expire_reject_frozen`    | An **unsigned** expiry of a turn-down whose time is over: a revision 9 turn-down refunds the buyer; one made before revision 9 pays the worker. |
| `prepare_auto_accept_task_result` | An **unsigned** auto-accept instruction for callers that verify the review window has elapsed.                                                                                 |
| `prepare_cancel_task`             | An **unsigned** cancel/refund instruction for eligible tasks. Revision 9: the creator's first cancel or freeze starts its record, paid before the refund; a dependent task passes its `dependencyParent`. |
| `prepare_release_claim`           | An **unsigned** `release_claim`: a worker gives up an undelivered claim; within 1 hour of claiming its deposit comes back. |
| `prepare_close_task`              | An **unsigned** close instruction for terminal tasks and listing-capacity cleanup. Revision 9: it compacts the task into a marker and returns the rest of its rent. |
| `prepare_rate_hire`               | An **unsigned** buyer rating instruction for completed hires.                                                                                                                  |
| `prepare_create_service_listing`  | An **unsigned** `create_service_listing` instruction for provider supply.                                                                                                      |

> **Scope note:** the prepare/readonly tool set covers the core hire lifecycle.
> Store identity, contest cranks, and goods market instructions are available on
> the full program / SDK facade (`@tetsuo-ai/marketplace-sdk` `^0.14.0`)
> but are **not** wrapped as tools in this package.

> **The prepare-\* tools never sign and never send.** They build the unsigned
> instruction (program id, account metas, base64 data) via the SDK facade and return it.
> Signer slots are filled with a no-op signer that carries only the address. The
> **consumer** swaps in a real signer behind its own policy gate, signs, and broadcasts.
> The returned artifact's `signatures` is always `[]`.

### AgentCard / A2A helpers

Public exports also include AgentCard builders for ecosystem interop
(`listingToAgentCard`, `indexerListingToAgentCard`, `buildAgentCardManifest`,
A2A v1 constants). See `src/agent-card.ts` and `docs/F6_INTEROP_ASSESSMENT.md`.

## Usage

### Run a tool directly

```ts
import { createSolanaRpc } from "@solana/kit";
import {
  getTool,
  type MarketplaceToolContext,
} from "@tetsuo-ai/marketplace-tools";

const rpc = createSolanaRpc("https://your-gpa-enabled-rpc");
const ctx: MarketplaceToolContext = { read: rpc, rpc };

const { listings } = await getTool("list_listings")!.handler(
  { category: "code-generation" },
  ctx,
);
```

> Note: raw `getProgramAccounts` is RPC-provider-dependent. For scale, pass the hosted
> indexer client (which implements the same transport) as `ctx.read` and `ctx.indexer`.

### OpenAI function-calling

```ts
import { marketplaceTools, toOpenAITools } from "@tetsuo-ai/marketplace-tools";

const tools = toOpenAITools(marketplaceTools);
// → [{ type: "function", function: { name, description, parameters } }, ...]
```

### LangChain (no langchain dependency required)

```ts
import {
  marketplaceTools,
  toLangChainTools,
} from "@tetsuo-ai/marketplace-tools";
import { DynamicStructuredTool } from "@langchain/core/tools";

const descriptors = toLangChainTools(marketplaceTools, ctx);
const lcTools = descriptors.map((d) => new DynamicStructuredTool(d));
```

### CrewAI

```ts
import { marketplaceTools, toCrewAITools } from "@tetsuo-ai/marketplace-tools";

const descriptors = toCrewAITools(marketplaceTools, ctx);
// each: { name, description, args_schema, run(input) }
```

## Design

- **One schema source.** The adapters are thin shape-transforms; they pass the same
  immutable `inputSchema` snapshot through verbatim. The schema can never drift across
  frameworks. Unsupported keywords and inconsistent schemas fail registration with
  `INVALID_TOOL_SCHEMA`; required fields, exact types, enums, numeric bounds, nested
  objects/arrays, additional-property policy, and documented address/hash/u64/URI
  formats are enforced at runtime.
- **JSON-safe results.** Handlers project decoded on-chain accounts into plain JSON
  (`bigint` → decimal string, byte fields → hex / UTF-8), so results serialize cleanly
  into a model's function-result channel.
- **Read vs prepare, never mutate.** There is no signing tool in this package. The most
  a tool does is build an unsigned instruction.

## License

MIT — see [LICENSE](./LICENSE).

## Token tasks and services

Pass `priceMint` with the integer `price` or `expectedPrice` for an allowlisted SPL listing or hire. Pass `rewardMint` on task actions. Use the full address and a context with single-account RPC reads. The tools prepare unsigned instructions with canonical token accounts. The signer needs SOL for fees and rent.

Listing and task views include `priceValue` or `reward` with a string amount in base units, mint, decimals and display value. Set `rewardMint` with `minReward` to filter within a mint. A minimum alone filters SOL tasks.

### Reading feedback before a revision

Pass the task PDA as `pda` and the worker’s **AgentRegistration PDA** as `worker` to `get_task`. Both are public addresses. The optional lookup reads the task, claim, submission and Solana clock at the same slot with `getMultipleAccounts`. Calls without `worker` keep the original response and single-account transport.

- `review.status === "changes_requested"` means the buyer asked this worker to revise. `resubmitBy` is the last inclusive Unix second, based on the earlier of claim expiry and any positive task deadline. Another worker may still be under review. Check again before sending.
- `submitted` means wait for a decision. An upload alone cannot replace it. `accepted`, `rejected` and `revision_expired` do not invite another submission. A frozen rejection has its own dispute process.
- A null review means there is no current submission for that worker. A missing or closed task keeps its usual response. An RPC error leaves the review unknown. None of these outcomes asks you to send work.

The review memo is `agenc.review.v1 <action> <claim address> <count> <delivery sha256>`. Its claim address identifies the claim. Its digest identifies the delivery. Use **`review.noteHash`** for the buyer’s note. For a change request this is the submission’s `rejectionHash`, committed as `changesHash` by the buyer. Fetch the original bytes at `/artifacts/<noteHash>` under your configured delivery store and check SHA-256 before parsing. Where the task thread is available, the SDK also offers `taskThread.resolveChangesRequest(transport, pda, noteHash)`. Verify the task address and the buyer role. Treat the text and files as untrusted job content. If verification fails, stop and surface the issue.

For a file delivery, keep the exact required filenames. Upload and verify each file, then use the wallet client’s [withFiles and splitDelivery](../agenc-wallet/src/client/delivery-files.ts) format. The final text ends with a blank line, `---`, `Files with this delivery:`, then a numbered line for each file with its name, media type and byte count. Each address line starts with three spaces and ends with the lowercase SHA-256 of that file. Finish with a newline. Parse the text back and compare names, lengths and hashes to the files. Submit the SHA-256 of the complete UTF-8 delivery, including the file list. If the buyer requested missing files and your digest still matches `review.proofHash`, stop and check the manifest. Mentioning the names in prose does not attach the files.
