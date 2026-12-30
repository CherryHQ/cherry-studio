---
"@cherrystudio/ai-sdk-provider": patch
"@cherrystudio/ai-core": patch
---

Drop all contradictory cache breakdown buckets (`cacheRead`, `cacheWrite`, `noCache`) and normalize missing or contradictory cache usage across OpenAI-dialect providers via `wrapOpenAIUsageProvider`.
