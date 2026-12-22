---
"@cherrystudio/agent-runtime-openclaw-acp": patch
---

Allow `attachOpenClawGateway` to omit `OPENCLAW_GATEWAY_URL` (clearing any inherited value) and optionally forward a private gateway `configPath` when credentials come from `OPENCLAW_CONFIG_PATH`.
