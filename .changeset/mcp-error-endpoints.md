---
"@tetsuo-ai/marketplace-mcp": patch
---

Tool errors name the RPC and indexer endpoints by scheme and host also when the
server was built from a configuration given in code, and whatever form of the
address a client prints: with or without a slash at the end, in lower case,
without its login or query. `createMarketplaceMcpServer` takes the resolved
config as `config` for a context that `buildToolContext` did not make.
