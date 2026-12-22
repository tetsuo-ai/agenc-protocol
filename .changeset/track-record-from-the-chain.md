---
"@tetsuo-ai/marketplace-sdk": patch
"@tetsuo-ai/marketplace-tools": patch
"@tetsuo-ai/marketplace-mcp": patch
---

`get_agent_track_record` with a hosted indexer reads the agent's own accounts on
the chain as well. `completions` and `disputesLost` come from there, `fromChain`
and `notChecked` say so for each number, and `indexerSaid` holds what the indexer
reported differently. The other fields keep their names and types.

An account that another program owns is no agent (`NotAnAgentError` from
`getAgentTrackRecord`) and no listing (`get_listing` answers `null`).
