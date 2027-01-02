import { defineCreator } from './types'

// Tencent serves Hunyuan through TokenHub (a multi-vendor gateway that also re-hosts deepseek/glm/kimi/…),
// so there's no clean hunyuan-only API to fetch — listing it would over-claim third-party models. Hand-listed;
// context/output limits + capabilities verified against TokenHub docs (cloud.tencent.com/document/product/1823/130051).
// tokenhub stays the gateway PROVIDER. Pricing isn't published per-model (hy3/a13b get theirs from OpenRouter);
// turbos/t1 context aren't documented there, left unset rather than guessed.
export default defineCreator({
  id: 'tencent',
  name: 'Tencent (Hunyuan)',
  families: ['hunyuan'],
  idPrefixes: ['hunyuan', 'hy'],
  reasoningFamilies: [
    // Only hunyuan-a13b exposes the knob today.
    { pattern: '^hunyuan-a13b', toggle: true },
    { pattern: 'hunyuan-a13b', budget: { min: 0, max: 30720 }, template: true },
    // Membership profiles (no knobs): reasoning SKUs beyond the knob rules above.
    { pattern: 'hunyuan-t1' },
    { pattern: 'hunyuan-a13b' },
    { pattern: '^hy[34]' }
  ],
  models: [
    { id: 'hunyuan-turbos', name: 'Hunyuan TurboS', capabilities: ['function-call'] },
    { id: 'hunyuan-t1', name: 'Hunyuan T1', capabilities: ['reasoning', 'function-call'] },
    {
      id: 'hunyuan-a13b-instruct',
      name: 'Hunyuan A13B Instruct',
      capabilities: ['reasoning', 'function-call'],
      contextWindow: 262144,
      maxOutputTokens: 32768
    },
    {
      id: 'hy3',
      name: 'Hunyuan 3',
      capabilities: ['reasoning', 'function-call'],
      contextWindow: 262144,
      maxInputTokens: 196608,
      maxOutputTokens: 131072
    },
    {
      id: 'hy3-preview',
      name: 'Hunyuan 3 Preview',
      capabilities: ['reasoning', 'function-call'],
      contextWindow: 262144,
      maxInputTokens: 196608,
      maxOutputTokens: 131072
    },
    {
      id: 'hy4',
      name: 'Hunyuan 4',
      capabilities: ['reasoning', 'function-call', 'structured-output', 'image-recognition'],
      inputModalities: ['text', 'image'],
      contextWindow: 1048576,
      maxInputTokens: 983010,
      maxOutputTokens: 65536
    },
    {
      // Flash tier of the Hy4 generation: same window, image input and effort ladder as hy4,
      // only the serving tier differs.
      id: 'hy4-flash',
      name: 'Hunyuan 4 Flash',
      capabilities: ['reasoning', 'function-call', 'structured-output', 'image-recognition'],
      inputModalities: ['text', 'image'],
      contextWindow: 1048576,
      maxInputTokens: 983040,
      maxOutputTokens: 65536
    },
    {
      id: 'hy4.1-flash',
      name: 'Hunyuan 4.1 Flash',
      capabilities: ['reasoning', 'function-call', 'structured-output', 'image-recognition'],
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindow: 1048576,
      // The listed prices apply to the OpenRouter offer.
      pricing: undefined
    },
    {
      id: 'hy4-preview',
      name: 'Hunyuan 4 Preview',
      capabilities: ['reasoning', 'function-call', 'structured-output'],
      contextWindow: 1048576,
      maxInputTokens: 983040,
      maxOutputTokens: 65536
    },
    {
      id: 'hunyuan-2-0-thinking',
      name: 'Hunyuan 2.0 Thinking',
      capabilities: ['reasoning', 'function-call'],
      contextWindow: 196608,
      maxInputTokens: 131072,
      maxOutputTokens: 65536
    },
    {
      id: 'hunyuan-2-0-instruct',
      name: 'Hunyuan 2.0 Instruct',
      capabilities: ['function-call'],
      contextWindow: 147456,
      maxInputTokens: 131072,
      maxOutputTokens: 16384
    },
    { id: 'tc-code', name: 'Tencent Code', capabilities: ['function-call'] },
    { id: 'hy-role', name: 'Hunyuan Role', contextWindow: 32768, maxInputTokens: 28672, maxOutputTokens: 4096 },
    // Latest role-playing SKU served by TokenHub alongside hy-role
    // (cloud.tencent.com/document/product/1823/132252): same 32k envelope.
    {
      id: 'hunyuan-role-latest',
      name: 'Hunyuan Role Latest',
      contextWindow: 32768,
      maxInputTokens: 28672,
      maxOutputTokens: 4096
    },
    { id: 'hy-mt2-pro', name: 'Hunyuan MT2 Pro', contextWindow: 8192, maxOutputTokens: 4096 },
    { id: 'hy-mt2-plus', name: 'Hunyuan MT2 Plus', contextWindow: 8192, maxOutputTokens: 4096 },
    { id: 'hy-mt2-lite', name: 'Hunyuan MT2 Lite', contextWindow: 8192, maxOutputTokens: 4096 },
    // HY-Image painting models (cloud.tencent.com/document/product/1823/130080). v3.0 is text→image AND
    // image→image (async submit/query; `images` array of urls); lite is text→image only (sync). The
    // exact size/aspectRatio enum lives in the sub-API (1668/120721, /124632) — options below approximate it.
    {
      id: 'hy-image-v3-5',
      name: 'Hunyuan Image 3.5',
      capabilities: ['image-generation'],
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            maxInputImages: 5,
            supports: {
              size: {
                type: 'enum',
                options: ['auto', '1024x1024', '1280x768', '768x1280', '1024x768', '768x1024', 'custom'],
                default: 'auto',
                render: 'chips'
              },
              customSize: { type: 'size', minSide: 256, maxSide: 2048, pairedEnumKey: 'size' },
              seed: { type: 'text' }
            }
          }
        }
      }
    },
    {
      id: 'hy-image-v3-0',
      name: 'Hunyuan Image 3.0',
      capabilities: ['image-generation'],
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              aspectRatio: {
                type: 'enum',
                options: ['1:1', '4:3', '3:4', '16:9', '9:16'],
                default: '1:1',
                render: 'chips'
              },
              negativePrompt: { type: 'text', multiline: true },
              addWatermark: { type: 'switch' },
              seed: { type: 'text' }
            }
          }
        }
      }
    },
    {
      id: 'hy-image-lite',
      name: 'Hunyuan Image Lite',
      capabilities: ['image-generation'],
      inputModalities: ['text'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              aspectRatio: {
                type: 'enum',
                options: ['1:1', '4:3', '3:4', '16:9', '9:16'],
                default: '1:1',
                render: 'chips'
              },
              addWatermark: { type: 'switch' },
              seed: { type: 'text' }
            }
          }
        }
      }
    }
  ]
})
