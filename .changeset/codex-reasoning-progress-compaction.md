---
'@cherrystudio/agent-runtime-codex': patch
---

Emit `reasoning-progress` events for non-empty main-thread reasoning deltas and completed reasoning items, and report in-turn context compaction completion via `compaction-complete` (`compacted: true`) instead of emitting a synthetic text message.
