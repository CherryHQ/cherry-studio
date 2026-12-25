---
"@cherrystudio/agent-runtime-acp": patch
---

Recognize AskUserQuestion tool names from MCP servers whose names contain underscores by stripping the `mcp__<server>__` prefix up to the first `__` separator.
