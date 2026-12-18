---
'@cherrystudio/web-search': patch
---

Allow Querit Search and Contents success responses to omit optional `error_msg` and `query_context` fields while strictly rejecting non-200 `error_code` payloads as provider errors even when auxiliary error fields are malformed.
