---
"@tetsuo-ai/marketplace-sdk": patch
"@tetsuo-ai/agenc-cli": patch
---

Messages name an RPC or indexer endpoint by scheme and host only: the errors of
`createIndexerClient` and `createSandboxClient`, and the checklist and the errors
of `agenc promote`. Before, a path was part of them.
