---
"@tetsuo-ai/marketplace-tools": patch
"@tetsuo-ai/marketplace-mcp": patch
---

`get_task` and `list_open_tasks` say what a worker is paid. `fees` names who takes a
share of the reward (the marketplace, a listing's operator, a referrer) and how much,
and `rewardAfterFees` is what is left. The existing fields are unchanged.
