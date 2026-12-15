---
'@cherrystudio/ai-sdk-provider': patch
---

Generate unique Gemini parallel `toolCallId` values in `createCherryIn` instead of using a same-millisecond `Date.now()` fallback.
