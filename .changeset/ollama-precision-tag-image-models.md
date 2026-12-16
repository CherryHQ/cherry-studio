---
'@cherrystudio/provider-registry': patch
---

Resolve precision-tagged local Ollama image model ids such as `x/z-image-turbo:fp8`. The tag used to survive normalization, so both the provider override and the catalog lookup missed and the declared `image-generation` capability never reached the paintings picker. Parameter-size tags (`qwen2.5:7b`), other providers' variant folding (`:free`, `:nitro`) and Bedrock revisions stay unchanged.
