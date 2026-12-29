---
"@cherrystudio/agent-runtime": patch
"@cherrystudio/agent-runtime-pi": patch
---

Add optional `retryFrom`/`retryAt` backoff timestamps to `Activity['modelRetry']` in `@cherrystudio/agent-runtime`, and update `@cherrystudio/agent-runtime-pi` to `@earendil-works/pi-coding-agent@1.12.0` with an explicit bounded default timeout (`60_000` ms, overridable via `timeoutMs`) for standalone HTTP MCP `tools/call` requests.
