---
'@cherrystudio/provider-registry': patch
---

Encode the `xhigh` reasoning tier for Ollama and degrade tiers the adapter cannot encode (`minimal` -> `low`, `max` -> `high`) instead of failing the request with `invalid ollama provider options`.
