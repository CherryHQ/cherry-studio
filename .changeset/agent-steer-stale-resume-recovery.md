---
'@cherrystudio/agent-runtime-claude-code': patch
---

Preserve the typed confirmed-missing result from native archive open instead of collapsing it to `native-storage-unavailable`, so cold start can distinguish a gone archive from a transient failure.
