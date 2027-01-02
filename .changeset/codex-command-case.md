---
'@cherrystudio/agent-runtime-codex': patch
---

Match Codex commands regardless of case, so an uppercase `/CLEAR` runs the clear command instead of being sent to the model as text with the inline handoff history already suppressed.
