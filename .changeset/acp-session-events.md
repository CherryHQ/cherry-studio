---
"@cherrystudio/agent-runtime-acp": minor
---

Rename `AcpDesktopEvents` to `AcpSessionEvents`, fold host-agnostic session event and client options into `AcpRuntimeOptions`, and advertise ACP `session` capabilities (`compaction`, `notices`, boolean `configOptions`) uniformly for all `createAcpRuntime` and `connectAcpStdio` callers.
