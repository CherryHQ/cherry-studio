---
"@cherrystudio/agent-runtime-openclaw-acp": patch
---

Allow `attachOpenClawGateway` to omit `OPENCLAW_GATEWAY_URL` (clearing any inherited value) when the gateway lease uses config-backed credentials from `OPENCLAW_CONFIG_PATH`.
