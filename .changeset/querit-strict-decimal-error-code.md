---
'@cherrystudio/web-search': patch
---

Reject malformed Querit status codes such as `"0xC8"` in search and page fetch responses. Both operations still accept `200` and `"200"` without optional metadata.
