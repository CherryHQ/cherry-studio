---
'@cherrystudio/web-search': patch
---

Treat a keyless Exa MCP free-tier rate-limit rejection as a configuration error, so web search stops retrying and points the user at an API key instead of reporting a transient provider failure.
