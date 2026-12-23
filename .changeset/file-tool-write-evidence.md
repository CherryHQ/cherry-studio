---
'@cherrystudio/agent-runtime': patch
'@cherrystudio/agent-runtime-claude-code': patch
'@cherrystudio/agent-runtime-acp': patch
'@cherrystudio/agent-runtime-opencode-acp': patch
---

Preserve creation and overwrite evidence from Claude Code and ACP harnesses so clients can show verified line counts for file writes. Locate ACP edits using recorded file snapshots when the harness supplies no coordinates.
