---
"@cherrystudio/agent-runtime": minor
"@cherrystudio/agent-runtime-acp": minor
"@cherrystudio/agent-runtime-antigravity-acp": minor
"@cherrystudio/agent-runtime-claude-code": minor
"@cherrystudio/agent-runtime-codex": minor
"@cherrystudio/agent-runtime-copilot-acp": minor
"@cherrystudio/agent-runtime-cursor": minor
"@cherrystudio/agent-runtime-goose-acp": minor
"@cherrystudio/agent-runtime-kimi-acp": minor
"@cherrystudio/agent-runtime-minimax-acp": minor
"@cherrystudio/agent-runtime-pi": minor
"@cherrystudio/agent-runtime-poolside-acp": minor
"@cherrystudio/agent-runtime-qwen-acp": minor
"@cherrystudio/agent-runtime-vibe-acp": minor
"@cherrystudio/agent-runtime-zcode-acp": minor
---

Unify `AgentRuntime` open/create generics and add measured `RuntimeCapabilities` (`refusedOptions`, `resumeSemantics`, `mcpTransports`, `mcpToolsListChanged`) across runtime packages. Unify `AcpThreadHandle`, support call-site `open(thread, configuration?)` with `session/resume` negotiation and `fresh-process-required` guards, add `createPiRuntime()`, remove redundant `startPiSession`, and declare verified capabilities on tested ACP CLI presets.
