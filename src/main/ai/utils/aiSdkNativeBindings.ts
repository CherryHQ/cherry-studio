/**
 * Canonical param key → its structured request field (+ optional wire
 * normalization). After the `ai.image.generate` payload collapse, the renderer
 * sends one canonical `paramValues` bag; `splitParamValues` (in `imageOptions.ts`)
 * uses this table to partition it into the structured fields the AI SDK
 * `imageParams` consume vs the leftover vendor bag the WireProfile engine
 * forwards, applying each binding's `map` once.
 *
 * `numImages → n` is the only rename; `aspectRatio` carries a `map`
 * (`ASPECT_X_Y → X:Y`, the AI SDK `ImageModelV3CallOptions` shape) so the
 * normalization happens once here instead of scattered across `AiService` + the
 * emitters. The rest are identity. The first four are genuine AI SDK options;
 * the others are diffusion / OpenAI-image knobs that migrate into per-provider
 * WireProfiles in PR4+.
 */
import { normalizeImageSize } from '@shared/ai/imageSize'
import type { CanonicalParamKey } from '@shared/data/types/model'

interface NativeBinding {
  /** The structured field name (the `ParamValues` key, `numImages → n`). */
  readonly option: string
  /** Optional wire normalization applied once during the split. */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Image option bindings receive raw paramValues entries and validate the accepted input before normalization.
  readonly map?: (value: unknown) => string | undefined
}

/**
 * Normalize the painting form's `ASPECT_X_Y` enum (or already-normalized `X:Y`)
 * into the `${number}:${number}` shape the AI SDK image option + Google/Imagen
 * accept. Returns `undefined` for blank / mismatched values so the field is
 * omitted. Idempotent (`X:Y → X:Y`), so emitters may re-apply it safely.
 */
export function normalizeAspectRatio(value: string | undefined): string | undefined {
  if (!value) return undefined
  const stripped = value.replace(/^ASPECT_/i, '').replace('_', ':')

  return /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(stripped) ? stripped : undefined
}

// The genuine AI SDK `ImageModelV3CallOptions` image params (`@ai-sdk/provider`):
// `n` / `size` / `aspectRatio` / `seed` (+ `files`/`mask`, handled separately via
// `request.inputImages`/`mask`). EVERYTHING ELSE — negativePrompt, numInferenceSteps,
// guidanceScale, quality, background, moderation, style, personGeneration, … — is
// NOT a typed SDK option; the SDK's only channel for it is `providerOptions` (the
// vendor body). So those flow through `vendorBag` → the WireProfile engine (SDK
// delivery) / the transports (job delivery), never this table.
export const AI_SDK_NATIVE_BINDINGS = {
  numImages: { option: 'n' },
  size: {
    option: 'size',
    map: (v: unknown) => normalizeImageSize(typeof v === 'string' ? v : undefined)
  },
  seed: { option: 'seed' },
  aspectRatio: {
    option: 'aspectRatio',
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Dynamic image parameters may contain non-strings; only strings can be normalized as aspect ratios.
    map: (v: unknown) => normalizeAspectRatio(typeof v === 'string' ? v : undefined)
  }
} as const satisfies Partial<Record<CanonicalParamKey, NativeBinding>>

/** The binding entry for a canonical `key`, or `undefined` for vendor-bag params. */
export function nativeBindingFor(key: string): NativeBinding | undefined {
  if (!Object.hasOwn(AI_SDK_NATIVE_BINDINGS, key)) return undefined

  // SAFETY: The own-key check restricts the lookup to this finite binding table.
  return AI_SDK_NATIVE_BINDINGS[key as keyof typeof AI_SDK_NATIVE_BINDINGS]
}
