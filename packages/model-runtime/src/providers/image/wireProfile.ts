import type { JSONValue } from '@ai-sdk/provider'

import type { CanonicalParamKey } from '@cherrystudio/provider-registry'

import { normalizeAspectRatio } from '../../wire/imageSize'

/**
 * An EXPLICIT-OVERRIDE rule for a param whose wire treatment isn't the plain
 * `wireName(key) → value` default — either an explicit `to` + optional `map`
 * transform, or a `contribute` escape hatch (one-to-many / nested).
 */
export interface WireRule {
  /** Literal wire field name (overrides `wireName(key)`). Omit when using `contribute`. */
  to?: string
  /** Value transform for the `to` field; may read sibling params via `all`. */
  map?: (value: unknown, all: Record<string, unknown>) => JSONValue
  /** One-to-many / nested escape hatch: return a partial body merged into the result. */
  contribute?: (value: unknown, all: Record<string, unknown>) => Record<string, JSONValue>
}

export interface WireProfile {
  /** Plain fields: forwarded as `wireName(key) → value`. */
  forward?: CanonicalParamKey[]
  /** Explicit overrides (irregular wire name / value transform / nested block). */
  fields?: Partial<Record<CanonicalParamKey, WireRule>>
}

/**
 * OpenAI-compatible diffusion family (SiliconFlow / zhipu / deepseek / ppio /
 * openrouter / any unlisted compat provider).
 */
export const DIFFUSION_WIRE_PROFILE: WireProfile = {
  forward: ['negativePrompt', 'seed', 'numInferenceSteps', 'guidanceScale', 'promptEnhancement', 'quality']
}

/** OpenAI image family (gpt-image / dall-e / cherryin / azure / …). */
export const OPENAI_WIRE_PROFILE: WireProfile = {
  forward: ['quality', 'background', 'moderation', 'style', 'complexity'],
  fields: {
    outputFormat: { to: 'outputFormat' },
    frameCount: {
      contribute: (value, all): Record<string, JSONValue> =>
        all.outputFormat === 'gif' ? { frameCount: value as JSONValue } : {}
    },
    frameDurationMs: {
      contribute: (value, all): Record<string, JSONValue> =>
        all.outputFormat === 'gif' ? { frameDurationMs: value as JSONValue } : {}
    }
  }
}

/** aihubmix aggregator: OpenAI image body PLUS `seed`. */
export const AIHUBMIX_WIRE_PROFILE: WireProfile = {
  forward: [...(OPENAI_WIRE_PROFILE.forward ?? []), 'seed']
}

/** OpenRouter's native `/images` JSON body. */
export const OPENROUTER_WIRE_PROFILE: WireProfile = {
  forward: ['resolution', 'quality', 'outputFormat', 'background'],
  fields: {
    outputCompression: {
      contribute: (value, all): Record<string, JSONValue> => {
        if (all.outputFormat === 'jpeg' || all.outputFormat === 'webp') {
          return { output_compression: value as JSONValue }
        }
        return {}
      }
    }
  }
}

/** DashScope native image API (qwen-image / wanx / wan2.5 / qwen-mt-image …). */
export const DASHSCOPE_WIRE_PROFILE: WireProfile = {
  forward: ['negativePrompt', 'seed', 'style']
}

/** Doubao (Volcengine Ark) via `@ai-sdk/bytedance`. */
export const DOUBAO_WIRE_PROFILE: WireProfile = {
  fields: {
    imageResolution: { to: 'size' },
    addWatermark: { to: 'watermark' }
  }
}

const aspectRatioImageConfigRule: WireRule = {
  contribute: (v): Record<string, JSONValue> => {
    const normalized = normalizeAspectRatio(String(v))
    return normalized ? { imageConfig: { aspectRatio: normalized } } : {}
  }
}

const imageResolutionImageConfigRule: WireRule = {
  contribute: (v): Record<string, JSONValue> => (typeof v === 'string' ? { imageConfig: { imageSize: v } } : {})
}

/** `background` -> google `imageConfig.background` (Nano Banana 3). `'auto'` contributes nothing. */
const backgroundImageConfigRule: WireRule = {
  contribute: (v): Record<string, JSONValue> => {
    if (v === 'transparent') return { imageConfig: { background: 'TRANSPARENT' } }
    if (v === 'opaque') return { imageConfig: { background: 'OPAQUE' } }
    return {}
  }
}

/** `outputFormat: 'svg'` -> google `imageConfig.task: 'SVG_LAYERING'` (Nano Banana 3). */
const outputFormatImageConfigRule: WireRule = {
  contribute: (v): Record<string, JSONValue> => (v === 'svg' ? { imageConfig: { task: 'SVG_LAYERING' } } : {})
}

/** Google native image family (`@ai-sdk/google` gemini-image / Imagen). */
export const GOOGLE_WIRE_PROFILE: WireProfile = {
  fields: {
    personGeneration: { to: 'personGeneration', map: (v) => String(v).toLowerCase() },
    aspectRatio: aspectRatioImageConfigRule,
    imageResolution: imageResolutionImageConfigRule,
    size: { contribute: (v) => ({ imageConfig: { imageSize: v as JSONValue } }) },
    background: backgroundImageConfigRule,
    outputFormat: outputFormatImageConfigRule
  }
}

/** dmxapi multi-backend gateway. */
export const DMXAPI_WIRE_PROFILE: WireProfile = {
  forward: ['negativePrompt', 'seed', 'quality']
}

/** dmxapi's google-routed block: aspectRatio + imageResolution + Nano Banana 3 options into imageConfig. */
export const DMXAPI_GOOGLE_PROFILE: WireProfile = {
  fields: {
    aspectRatio: aspectRatioImageConfigRule,
    imageResolution: imageResolutionImageConfigRule,
    background: backgroundImageConfigRule,
    outputFormat: outputFormatImageConfigRule
  }
}

/** Ollama experimental image-gen models (`x/z-image-turbo`, `x/flux2-klein`). */
export const OLLAMA_WIRE_PROFILE: WireProfile = {
  fields: {
    numInferenceSteps: { to: 'steps' }
  }
}

/** MiniMax image API fields that differ from the canonical catalog names. */
export const MINIMAX_WIRE_PROFILE: WireProfile = {
  fields: {
    addWatermark: { to: 'aigc_watermark' },
    outputFormat: { to: 'response_format' },
    promptEnhancement: { to: 'prompt_optimizer' }
  }
}

/** A provider's engine registration: its body profile + delivery flags. */
export interface WireRegistration {
  readonly profile: WireProfile
  /** Delivery-key override for the primary body (default: the provider id). */
  readonly key?: string
  /** Dual-key the body under `openai` AND the provider id (OpenAI image family). */
  readonly dualOpenAI?: boolean
  /** Forward vendor-bag fields the profile doesn't map (diffusion family). */
  readonly passthrough?: boolean
  /** Additional bodies delivered under sibling provider keys. */
  readonly also?: ReadonlyArray<{ readonly key: string; readonly profile: WireProfile }>
}

/** AI SDK provider id → its engine registration. */
export const WIRE_REGISTRY: Record<string, WireRegistration> = {
  openrouter: { profile: OPENROUTER_WIRE_PROFILE },
  openai: { profile: OPENAI_WIRE_PROFILE, dualOpenAI: true },
  'openai-chat': { profile: OPENAI_WIRE_PROFILE, dualOpenAI: true },
  azure: { profile: OPENAI_WIRE_PROFILE, dualOpenAI: true },
  'azure-responses': { profile: OPENAI_WIRE_PROFILE, dualOpenAI: true },
  huggingface: { profile: OPENAI_WIRE_PROFILE, dualOpenAI: true },
  cherryin: { profile: OPENAI_WIRE_PROFILE, dualOpenAI: true, passthrough: true },
  'cherryin-chat': { profile: OPENAI_WIRE_PROFILE, dualOpenAI: true, key: 'cherryin', passthrough: true },
  newapi: {
    profile: {
      forward: [...(OPENAI_WIRE_PROFILE.forward ?? []), ...(DIFFUSION_WIRE_PROFILE.forward ?? [])]
    },
    passthrough: true
  },
  google: { profile: GOOGLE_WIRE_PROFILE },
  'google-vertex': { profile: GOOGLE_WIRE_PROFILE, key: 'vertex' },
  dashscope: { profile: DASHSCOPE_WIRE_PROFILE, passthrough: true },
  doubao: { profile: DOUBAO_WIRE_PROFILE, key: 'bytedance', passthrough: true },
  aihubmix: { profile: AIHUBMIX_WIRE_PROFILE, dualOpenAI: true, passthrough: true },
  dmxapi: { profile: DMXAPI_WIRE_PROFILE, also: [{ key: 'google', profile: DMXAPI_GOOGLE_PROFILE }] },
  ollama: { profile: OLLAMA_WIRE_PROFILE },
  minimax: { profile: MINIMAX_WIRE_PROFILE }
}

/** Fallback for any provider not in {@link WIRE_REGISTRY}. */
export const DEFAULT_DIFFUSION_REGISTRATION: WireRegistration = {
  profile: DIFFUSION_WIRE_PROFILE,
  passthrough: true
}
