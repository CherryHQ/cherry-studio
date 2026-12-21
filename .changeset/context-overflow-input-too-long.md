---
'@cherrystudio/ai-core': patch
---

Treat HTTP 400 `Input is too long.` validation errors as a context-length overflow so Work sessions explain the limit and offer trimming context instead of a generic provider failure.
