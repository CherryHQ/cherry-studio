---
'@cherrystudio/agent-runtime': patch
'@cherrystudio/agent-runtime-claude-code': patch
'@cherrystudio/agent-runtime-acp': patch
'@cherrystudio/agent-runtime-opencode-acp': patch
'@cherrystudio/agent-runtime-amp-acp': patch
'@cherrystudio/agent-runtime-cline-acp': patch
'@cherrystudio/agent-runtime-deepagents-acp': patch
'@cherrystudio/agent-runtime-deepseek-harness-acp': patch
'@cherrystudio/agent-runtime-goose-acp': patch
'@cherrystudio/agent-runtime-hermes-acp': patch
'@cherrystudio/agent-runtime-minimax-acp': patch
'@cherrystudio/agent-runtime-openclaw-acp': patch
'@cherrystudio/agent-runtime-snow-acp': patch
'@cherrystudio/agent-runtime-vibe-acp': patch
---

Preserve creation and overwrite evidence from Claude Code and ACP harnesses so clients can show verified line counts for file writes. Locate ACP edits using recorded file snapshots when the harness supplies no coordinates.
