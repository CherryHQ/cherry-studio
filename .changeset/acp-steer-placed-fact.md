---
"@cherrystudio/agent-runtime-acp": patch
"@cherrystudio/agent-runtime-omp-acp": patch
"@cherrystudio/agent-runtime-opencode-acp": patch
"@cherrystudio/agent-runtime-qwen-acp": patch
---

Report the `placed` input fact when ACP mid-turn steers are immediately dispatched (`steerWithPrompt`) or injected (`outcome: "injected"` / `craft/drainMidTurnQueue`) so hosts can place them on the session timeline.
