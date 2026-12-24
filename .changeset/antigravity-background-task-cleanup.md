---
"@cherrystudio/agent-runtime-antigravity-acp": patch
---

Clear Antigravity background tasks when transcript `SYSTEM_MESSAGE` lines report canceled/failed/stopped tasks or server restarts, and ignore completed `GENERIC` tool outputs that incidentally quote the background-task banner.
