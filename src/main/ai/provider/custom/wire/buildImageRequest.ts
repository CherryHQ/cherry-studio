import type { JSONValue } from 'ai'

import { IMAGE_PARAM_CATALOG_KEYS, type ParamValues, wireName } from '@cherrystudio/provider-registry'
import { loggerService } from '@logger'
import type { CanonicalParamKey } from '@shared/data/types/model'

import type { ProviderOptionsKey } from '../../../types'
import type { VendorBag } from '../../../utils/imageOptions'
import type { WireProfile, WireRegistration } from './wireProfile'

const logger = loggerService.withContext('imageWireEngine')

function skipValue(value: unknown): boolean {
  return value === undefined || value === '' || value === null
}

function isPlainObject(v: unknown): v is Record<string, JSONValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Merge a `contribute()` result into the body: deep-merge nested plain objects
 * (google's `imageConfig` assembled from `aspectRatio` + `size`) and drop empty
 * leaves (`undefined` / `''`) plus objects that prune to empty. Protocol-specific
 * sentinels such as `auto` must be interpreted by the contributing rule.
 */
function mergeContribution(body: Record<string, JSONValue>, contribution: Record<string, JSONValue>): void {
  for (const [k, v] of Object.entries(contribution)) {
    if (isPlainObject(v)) {
      const target = isPlainObject(body[k]) ? body[k] : {}
      mergeContribution(target, v)
      if (Object.keys(target).length > 0) body[k] = target
    } else if (v !== undefined && v !== '') {
      body[k] = v
    }
  }
}

/**
 * Map a canonical `paramValues` bag to a vendor request body. `forward` keys ride
 * as `wireName(key) → value` (the catalog supplies the snake_case name — one
 * source, no per-profile rename). `fields` carry explicit overrides: a `to`/`map`
 * rule sets one field, a `contribute` rule merges a partial body (one-to-many /
 * nested). Drops only absent values (`undefined` / `''` / `null`); `auto` is a
 * business value whose encoding belongs to its rule. Native params (`n`/`size`/`seed`/
 * `aspectRatio`) are routed elsewhere except where a profile re-declares one in
 * the body (silicon duplicates `seed`; google nests `aspectRatio`/`size`).
 */
export function buildImageRequest(paramValues: ParamValues, profile: WireProfile): Record<string, JSONValue> {
  const body: Record<string, JSONValue> = {}
  for (const key of profile.forward ?? []) {
    const value = paramValues[key]
    if (skipValue(value)) continue
    body[wireName(key)] = value as JSONValue
  }
  for (const [key, rule] of Object.entries(profile.fields ?? {})) {
    if (!rule) continue
    const value = paramValues[key as CanonicalParamKey]
    if (skipValue(value)) continue
    if (rule.contribute) {
      mergeContribution(body, rule.contribute(value, paramValues))
    } else if (rule.to) {
      body[rule.to] = rule.map ? rule.map(value, paramValues) : (value as JSONValue)
    }
  }
  return body
}

/**
 * Forward vendor-bag fields the profile doesn't map (SiliconFlow Qwen-Image's
 * `cfg`, …). The bag may also carry non-JSON callbacks that ride the plugin chain
 * off-band (the polling `onProgress`); skip anything not JSON-serializable rather
 * than leak it into the body. Mirrors imageOptions' `jsonBagFields` so the
 * `passthrough` path is byte-identical to the legacy `diffusion` emitter.
 */
function jsonBag(bag: Record<string, unknown>): Record<string, JSONValue> {
  const out: Record<string, JSONValue> = {}
  for (const [k, v] of Object.entries(bag)) {
    if (typeof v === 'function' || typeof v === 'symbol' || v === undefined) continue
    out[k] = v as JSONValue
  }
  return out
}

const CANONICAL_KEY_SET: ReadonlySet<string> = new Set(IMAGE_PARAM_CATALOG_KEYS)

/**
 * Rename a passthrough bag's catalog keys to their vendor wire spelling
 * (`wireName`: `imageResolution → size`, `addWatermark → watermark`, …) for
 * `passthrough: 'wire'` registrations, whose body goes on the HTTP wire as-is.
 * Non-catalog keys keep their name.
 */
function wireNameBag(bag: Record<string, JSONValue>): Record<string, JSONValue> {
  const out: Record<string, JSONValue> = {}
  for (const [k, v] of Object.entries(bag)) {
    out[CANONICAL_KEY_SET.has(k) ? wireName(k as CanonicalParamKey) : k] = v
  }
  return out
}

/** The vendor-bag entries the profile does NOT map (via `forward` or `fields`) —
 *  what `passthrough` forwards. */
function passthroughExtras(vendorBag: Record<string, unknown>, profile: WireProfile): Record<string, unknown> {
  const mapped = new Set<string>([...(profile.forward ?? []), ...Object.keys(profile.fields ?? {})])
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(vendorBag)) {
    if (!mapped.has(k)) out[k] = v
  }
  return out
}

/**
 * Build the AI SDK `providerOptions` map for a registered provider: its engine
 * body keyed by the provider id (and `openai` too when `dualOpenAI`). Returns
 * `{}` when the body is empty — matching the legacy emitter's `under()`/
 * `dualOpenAI()` empty-map behavior so the wire stays byte-identical. This is the
 * Layer-3 delivery adapter: it owns *which key(s)* the body rides under + whether
 * unmapped vendor-bag fields pass through — concerns the profile deliberately
 * doesn't carry.
 *
 * `paramValues` supplies the profile-mapped fields (the native-binding-keyed
 * canonical params); `vendorBag` supplies the `passthrough` fields (the
 * non-binding canonical keys `splitParamValues` partitioned out). Profile-mapped
 * fields win over passthrough on name collision, exactly as the legacy emitter's
 * `{ ...jsonBagFields(bag), ...diffusionBody }` spread did.
 */
export function buildVendorProviderOptions(
  /** `sdkConfig.providerOptionsKey` — branded so `sdkConfig.providerId` no longer compiles here. */
  deliveryKey: ProviderOptionsKey,
  paramValues: ParamValues,
  registration: WireRegistration,
  vendorBag: VendorBag = {}
): Record<string, Record<string, JSONValue>> {
  const mapped = buildImageRequest(paramValues, registration.profile)
  // passthrough forwards vendor-bag fields the profile does NOT map (cfg,
  // imageResolution, …) — never the canonical keys the profile already
  // wire-names, or they'd ride twice (camelCase from the bag + snake from the
  // profile). Native params (n/size/seed/aspectRatio) never reach the bag.
  // `'wire'` passthrough additionally applies the catalog renames (see
  // WireRegistration.passthrough).
  const extras = passthroughExtras(vendorBag, registration.profile)
  const forwarded = registration.passthrough === 'wire' ? wireNameBag(jsonBag(extras)) : jsonBag(extras)
  const body = registration.passthrough ? { ...forwarded, ...mapped } : mapped
  // Without passthrough the whole leftover bag is discarded — the single largest drop
  // point in the image path, and previously a silent one. A key here is a control the
  // registry declared, the form rendered, and the user set, that never reaches the
  // vendor: either the profile needs a rule for it or the registry shouldn't declare it.
  if (!registration.passthrough) {
    const siblingKeys = new Set(
      (registration.also ?? []).flatMap(({ profile }) => [
        ...(profile.forward ?? []),
        ...Object.keys(profile.fields ?? {})
      ])
    )
    const dropped = Object.keys(extras).filter((key) => !siblingKeys.has(key))
    if (dropped.length > 0) {
      logger.warn('Vendor image params dropped: profile maps none of them and passthrough is off', {
        providerOptionsKey: deliveryKey,
        dropped
      })
    }
  }
  const result: Record<string, Record<string, JSONValue>> = {}
  // `deliveryKey` is `sdkConfig.providerOptionsKey` — the namespace the SDK image model reads
  // (`resolveProviderOptionsKey`), which already re-keys the ids whose SDK package
  // hardcodes its own name (google-vertex → vertex, doubao → bytedance, …).
  if (Object.keys(body).length > 0) result[deliveryKey] = body
  // The `openai` mirror carries the CLEAN OpenAI image body (mapped fields only),
  // never the passthrough vendor bag: `@ai-sdk/openai` rejects unknown fields,
  // while the provider's own key (e.g. aihubmix, whose custom model reads the bag)
  // gets the full body. With no passthrough (the openai family) body === mapped, so
  // this is unchanged for them.
  if (registration.dualOpenAI && Object.keys(mapped).length > 0) result.openai = mapped
  // Sibling-key bodies (dmxapi → google.imageConfig), emitted only when non-empty.
  for (const extra of registration.also ?? []) {
    const extraBody = buildImageRequest(paramValues, extra.profile)
    if (Object.keys(extraBody).length > 0) result[extra.key] = extraBody
  }
  return result
}
