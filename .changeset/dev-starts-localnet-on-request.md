---
"@tetsuo-ai/agenc-cli": patch
---

`agenc dev` starts a localnet stack only when `--localnet`, `--purge` or
`--env-file` asks for it. For a discovered stack that is down it prints the full
path of its script and the command to type, and uses the in-process sandbox. The
localnet scripts run only from a checkout of agenc-protocol and get a short list
of environment variables. RPC addresses are printed as scheme and host.
