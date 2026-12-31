import type { CanonicalParamKey } from '@cherrystudio/provider-registry'

const PIXEL_SIZE_RE = /^\s*(\d+)\s*[xX×*]\s*(\d+)\s*$/

/**
 * Parse and canonicalize a pixel dimension string (`1536×1024`, `1536*1024`,
 * `1536X1024`, optional whitespace) to `${width}x${height}`. Returns `undefined`
 * for non-pixel strings (such as `'auto'` or `'1K'`) and zero/unsafe dimensions.
 */
export function normalizePixelSize(value: string | undefined): `${number}x${number}` | undefined {
  if (!value) return undefined
  const match = PIXEL_SIZE_RE.exec(value)
  if (!match) return undefined
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return undefined
  }
  return `${width}x${height}`
}

/**
 * Canonicalize pixel dimension strings to `WxH` while preserving non-pixel
 * size values (`'auto'`, `'1K'`, `'2K'`, `'4K'`). Drops blank/whitespace values.
 */
export function normalizeImageSize(value: string | undefined): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return normalizePixelSize(trimmed) ?? trimmed
}

export interface NativeBinding {
  /** The structured field name (the `ParamValues` key, `numImages → n`). */
  readonly option: string
  /** Optional wire normalization applied once during the split. */
  readonly map?: (value: unknown) => unknown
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

export const AI_SDK_NATIVE_BINDINGS = {
  numImages: { option: 'n' },
  size: {
    option: 'size',
    map: (v: unknown) => normalizeImageSize(typeof v === 'string' ? v : undefined)
  },
  seed: { option: 'seed' },
  aspectRatio: {
    option: 'aspectRatio',
    map: (v: unknown) => normalizeAspectRatio(typeof v === 'string' ? v : undefined)
  }
} as const satisfies Partial<Record<CanonicalParamKey, NativeBinding>>

/** The binding entry for a canonical `key`, or `undefined` for vendor-bag params. */
export function nativeBindingFor(key: string): NativeBinding | undefined {
  return Object.hasOwn(AI_SDK_NATIVE_BINDINGS, key)
    ? (AI_SDK_NATIVE_BINDINGS as Record<string, NativeBinding | undefined>)[key]
    : undefined
}
