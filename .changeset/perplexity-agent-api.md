---
'@cherrystudio/provider-registry': patch
---

Migrate the built-in Perplexity preset to the Agent API. Add an `openai-responses` endpoint and route official-host, namespaced models (for example `perplexity/sonar`) to `POST /v1/responses`, fixing the `403 agent_api_migration_required` failure on verification and chat. Legacy chat routes and the default chat endpoint are unchanged; existing setups keep their original host.
