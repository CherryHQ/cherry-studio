---
'@cherrystudio/provider-registry': patch
---

Add Tencent TokenHub `hy-image-v3.5` (`hy-image-v3-5`) image generation model, remove retired `hy-image-v3` and `seedream-image-v5.0-lite` overrides, and bump the remote catalog schema stream to `v6` (`REGISTRY_SCHEMA_VERSION = 6`, `REGISTRY_MIN_APP_VERSION = '2.2.13'`) so older desktop clients (`<= 2.2.12`) do not receive the incompatible TokenHub `/v1/wand/hunyuan-image/generation` wire contract.
