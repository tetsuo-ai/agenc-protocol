# Mainnet dispute briefs

Run the operator script from the protocol checkout with Node 26. It writes Markdown to stdout. The script uses the Anchor and Solana readers pinned in the integration dependency lockfile.

```sh
npm ci --prefix tests-integration
scripts/agenc-dispute-brief "$DISPUTE_PDA" > dispute.md
scripts/agenc-dispute-brief --all-open > open-disputes.md
```

Set `DISPUTE_PDA` to the public address from the alert. To choose a mainnet RPC with archival history, set `AGENC_RPC_URL`. The default is the Solana public mainnet endpoint. The script checks genesis and uses finalized reads. It takes no wallet argument and has no transaction path.

A single lookup accepts a task dispute PDA or a rejection bond PDA. A task dispute bond resolves to its parent. The open scan includes active disputes, disputes awaiting peer settlement, and contested rejections with a live bond. A closed rejection bond can be recovered when its filing event remains in the available history.

## Reading the pack

- Check the task, worker, claim and submission addresses. The report names the delivery round and the SHA-256 commitments.
- The spec check hashes the canonical JSON payload and compares it with the envelope declaration and the chain commitment. The reader uses the marketplace registry and the public content store. For an external spec host it looks for a registry copy by digest.
- The delivery check decodes the on-chain result slot. Inline data and published artifacts are checked against the submission proof. File attachments are fetched by hash. Verified text files are included. Binary files have a verified size, type and content address.
- The timeline gives UTC times. A frozen rejection has a separate deadline to contest it. The original review deadline comes from Submit history, or from the submitted time and review configuration when available.
- Each statement identifies its source. The tool checks artifact bytes against the filing or rejection hash. It checks the entire thread envelope against the commitment for that party and round. Other thread messages carry a claimed-role label. A filing URI records what the filer supplied.
- The reader checks up to 32 recent signatures per address. Missing history, private content and unavailable public sources appear in the report. A missing or unverified spec or delivery gives a nonzero exit code in both lookup modes. The batch continues with the remaining cases.
- The rules compare exact text, explicit proof hashes and promised files. A recommendation needs a verified spec and delivery. Missing evidence, mixed results and duties that need judgment produce **No recommendation**. Either party’s statement can be read alongside these checks. Statements carry no weight in the rule result. A rejection bond permits payment or refund. A task dispute can uphold the filed resolution or refund the creator.

## Optional model review

The default provider is `off`. Set `AGENC_DISPUTE_MODEL` to the installed model name and choose a local adapter with `AGENC_DISPUTE_MODEL_PROVIDER`.

| Provider | Local endpoint |
| --- | --- |
| `ollama` | `http://127.0.0.1:11434/api/chat` |
| `openai-compatible` | `http://127.0.0.1:8080/v1/chat/completions` |

The model receives the verified public spec, the verified text delivery, the timeline and the rule checks. It must quote a requirement and a passage from the delivery. Its opinion appears under a separate heading. The rule checks determine the recommendation.

## Replay the sample offline

The fixture replaces network reads for this invocation. Its creator expected green. The committed spec asks for blue, and the worker delivered blue.

```sh
AGENC_RPC_URL=https://rpc.fixture.invalid AGENC_DISPUTE_MODEL_PROVIDER=off \
  node --import ./scripts/test-fixtures/dispute-brief-fetch.mjs scripts/agenc-dispute-brief \
  AqrGiW4jVCPEwy9pozYzYGrGNH5ohaY1VEkKCW9h36fs
```

The sample prints **Pay the worker. Confidence high.** It records the claim at 12:00 UTC, Submit at 12:02, rejection at 12:04 and dispute filing at 12:06 on November 21, 2026.
