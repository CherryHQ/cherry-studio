import type { JSONValue } from 'ai'

import {
  IMAGE_PARAM_CATALOG_KEYS,
  type ParamValues,
  parseImageParamValue,
  wireName
} from '@cherrystudio/provider-registry'
import { SEEDREAM_5X_FORBIDDEN_KEYS } from '@shared/ai/seedreamImageContract'
import type { CanonicalParamKey, Model } from '@shared/data/types/model'

import type { WireRegistration } from '../provider/custom/wire/wireProfile'
import { createCustomParamsFetch } from '../runtime/aiSdk'
import { nativeBindingFor } from './aiSdkNativeBindings'
import type { SplitImageParams } from './imageOptions'
import { getCustomParameters } from './reasoning'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PROTECTED_REQUEST_KEYS = new Set(['model', 'prompt', 'image', 'images', 'mask'])
const LOGICAL_SIZE_KEYS = new Set<CanonicalParamKey>(['size', 'imageResolution', 'resolution'])
const NAMESPACE_BLOCKED_COUNT_KEYS = new Set(['n', 'numImages', 'num_images'])
const NAMESPACE_LOGICAL_SIZE_KEYS = new Set(['size', 'imageResolution', 'image_resolution', 'resolution'])
const GIF_TIMING_WIRE_KEYS = new Set(['frameCount', 'frame_count', 'frameDurationMs', 'frame_duration_ms'])
const GIF_FORMAT_WIRE_KEYS = new Set(['outputFormat', 'output_format'])
const SEEDREAM_5X_BLOCKED_WIRE_KEYS = new Set<string>([
  ...SEEDREAM_5X_FORBIDDEN_KEYS,
  'n',
  'num_images',
  'sequential_image_generation',
  'sequential_image_generation_options',
  'max_images',
  'web_search'
])

function buildWireToCanonicalMap(): Map<string, CanonicalParamKey> {
  const map = new Map<string, CanonicalParamKey>()
  // Register canonical names first so `size` maps to `size`, not `imageResolution` (whose wire name is also `size`).
  for (const key of IMAGE_PARAM_CATALOG_KEYS) {
    map.set(key, key)
  }
  for (const key of IMAGE_PARAM_CATALOG_KEYS) {
    const wire = wireName(key)
    if (!map.has(wire)) map.set(wire, key)
  }
  map.set('n', 'numImages')
  map.set('image_resolution', 'imageResolution')
  return map
}

const WIRE_TO_CANONICAL_KEY = buildWireToCanonicalMap()

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isExplicitValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '' && value !== 'auto'
}

function isPresentNonCustom(value: unknown): boolean {
  return isExplicitValue(value) && value !== 'custom'
}

function isGifValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'gif'
}

/** Return true when `params` already resolve a logical size or GIF forces auto size. */
export function hasExplicitLogicalSize(params: ParamValues, lockAutoSize?: boolean): boolean {
  if (lockAutoSize) return true
  for (const key of LOGICAL_SIZE_KEYS) {
    if (isPresentNonCustom(params[key])) return true
  }
  const record = params as Record<string, unknown>
  return isExplicitValue(record.customSize_width) || isExplicitValue(record.customSize_height)
}

function collectKnownNamespaces(
  context: { providerId: string; deliveryKey: string; registration: WireRegistration },
  existingKeys: Iterable<string> = []
): Set<string> {
  const primaryKey = context.registration.key ?? context.deliveryKey
  return new Set<string>([
    primaryKey,
    context.deliveryKey,
    context.providerId,
    ...(context.registration.dualOpenAI ? ['openai'] : []),
    ...(context.registration.also?.map((extra) => extra.key) ?? []),
    ...existingKeys
  ])
}

function sanitizeJsonValue(value: unknown): JSONValue | undefined {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const result: JSONValue[] = []
    for (const item of value) {
      const sanitized = sanitizeJsonValue(item)
      if (sanitized !== undefined) result.push(sanitized)
    }
    return result
  }
  if (isPlainObject(value)) {
    const result: Record<string, JSONValue> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue
      const sanitized = sanitizeJsonValue(entry)
      if (sanitized !== undefined) result[key] = sanitized
    }
    return result
  }
  return undefined
}

function mergePlainObjects(
  base: Record<string, JSONValue>,
  override: Record<string, JSONValue>
): Record<string, JSONValue> {
  const result: Record<string, JSONValue> = {}
  for (const [key, baseValue] of Object.entries(base)) {
    if (FORBIDDEN_KEYS.has(key)) continue
    result[key] = isPlainObject(baseValue) ? mergePlainObjects(baseValue as Record<string, JSONValue>, {}) : baseValue
  }
  for (const [key, overrideValue] of Object.entries(override)) {
    if (FORBIDDEN_KEYS.has(key)) continue
    const existing = result[key]
    if (isPlainObject(existing) && isPlainObject(overrideValue)) {
      result[key] = mergePlainObjects(existing as Record<string, JSONValue>, overrideValue as Record<string, JSONValue>)
    } else if (isPlainObject(overrideValue)) {
      result[key] = mergePlainObjects({}, overrideValue as Record<string, JSONValue>)
    } else {
      result[key] = overrideValue
    }
  }
  return result
}

function profileMapsKey(registration: WireRegistration | undefined, canonicalKey: CanonicalParamKey): boolean {
  if (!registration) return true
  if (registration.profile.forward?.includes(canonicalKey)) return true
  if (registration.profile.fields?.[canonicalKey]) return true
  return (
    registration.also?.some(
      (extra) => extra.profile.forward?.includes(canonicalKey) || Boolean(extra.profile.fields?.[canonicalKey])
    ) ?? false
  )
}

/**
 * Extract safe, JSON-compatible custom parameters from a model configuration,
 * dropping prototype-pollution keys and image request skeleton keys.
 */
export function extractImageCustomParameters(model: Pick<Model, 'customParameters'>): Record<string, unknown> {
  const raw = getCustomParameters(model)
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(key) || PROTECTED_REQUEST_KEYS.has(key)) continue
    const sanitized = sanitizeJsonValue(value)
    if (sanitized !== undefined) result[key] = sanitized
  }
  return result
}

/**
 * Merge canonical/native fields from `model.customParameters` into request `paramValues`.
 * Explicit single-request values take precedence; missing or `'auto'` values accept custom defaults.
 */
export function mergeImageCustomCanonicalParams(
  paramValues: ParamValues,
  customParams: Record<string, unknown>,
  options?: { registration?: WireRegistration; lockAutoSize?: boolean }
): { params: ParamValues; handledKeys: Set<string> } {
  const merged: Record<string, unknown> = { ...paramValues }
  const handledKeys = new Set<string>()
  let logicalSizeResolved = hasExplicitLogicalSize(merged, options?.lockAutoSize)

  for (const [rawKey, rawValue] of Object.entries(customParams)) {
    if (isPlainObject(rawValue) || Array.isArray(rawValue)) continue
    const canonicalKey = WIRE_TO_CANONICAL_KEY.get(rawKey)
    if (!canonicalKey) continue

    const isLogicalSize = LOGICAL_SIZE_KEYS.has(canonicalKey)
    if (isLogicalSize && logicalSizeResolved) {
      handledKeys.add(rawKey)
      continue
    }

    const shouldLift =
      Boolean(nativeBindingFor(canonicalKey)) ||
      (rawKey === canonicalKey && Boolean(options?.registration?.passthrough)) ||
      profileMapsKey(options?.registration, canonicalKey)

    if (!shouldLift) {
      // Suppress unmapped custom params (snake_case or non-passthrough canonical names) when an explicit UI value is set.
      if (isExplicitValue(merged[canonicalKey])) {
        handledKeys.add(rawKey)
      }
      continue
    }

    handledKeys.add(rawKey)
    if (isExplicitValue(merged[canonicalKey])) continue
    const parsed = parseImageParamValue(canonicalKey, rawValue)
    if (parsed !== undefined && parsed !== null && parsed !== '') {
      merged[canonicalKey] = parsed
      if (isLogicalSize && isPresentNonCustom(parsed)) {
        logicalSizeResolved = true
        // Clear sibling `'auto'` sentinels so validators never see two size sources.
        for (const otherKey of LOGICAL_SIZE_KEYS) {
          if (otherKey !== canonicalKey && merged[otherKey] === 'auto') delete merged[otherKey]
        }
      }
    }
  }

  return { params: merged, handledKeys }
}

/**
 * Deep-merge provider-namespaced objects from `model.customParameters` into `providerOptions`.
 * Request skeleton keys, namespace counts, and explicit native/canonical fields always win.
 */
export function mergeImageCustomProviderOptions(
  imageProviderOptions: Record<string, Record<string, JSONValue>>,
  customParams: Record<string, unknown>,
  context: {
    providerId: string
    deliveryKey: string
    registration: WireRegistration
    params?: ParamValues
    structured?: SplitImageParams['structured']
    lockAutoSize?: boolean
  }
): { providerOptions: Record<string, Record<string, JSONValue>>; namespaceKeys: Set<string> } {
  const primaryKey = context.registration.key ?? context.deliveryKey
  const knownNamespaces = collectKnownNamespaces(context, Object.keys(imageProviderOptions))
  const namespaceKeys = new Set<string>()
  const result: Record<string, Record<string, JSONValue>> = { ...imageProviderOptions }
  const params = context.params ?? {}
  const structured = context.structured ?? {}
  const hasLogicalSize = hasExplicitLogicalSize(params, context.lockAutoSize) || isPresentNonCustom(structured.size)
  const hasExplicitSeed = structured.seed !== undefined || isExplicitValue(params.seed)
  const hasExplicitAspectRatio = structured.aspectRatio !== undefined || isExplicitValue(params.aspectRatio)

  for (const [key, value] of Object.entries(customParams)) {
    if (!isPlainObject(value) || !knownNamespaces.has(key)) continue
    namespaceKeys.add(key)
    const sanitized = sanitizeJsonValue(value)
    if (!isPlainObject(sanitized)) continue
    const sanitizedRecord = sanitized as Record<string, JSONValue>
    const filteredRecord: Record<string, JSONValue> = {}

    for (const [fieldKey, fieldValue] of Object.entries(sanitizedRecord)) {
      if (
        FORBIDDEN_KEYS.has(fieldKey) ||
        PROTECTED_REQUEST_KEYS.has(fieldKey) ||
        NAMESPACE_BLOCKED_COUNT_KEYS.has(fieldKey)
      ) {
        continue
      }
      if (fieldKey === 'imageConfig' && isPlainObject(fieldValue)) {
        const nextImageConfig: Record<string, JSONValue> = {}
        for (const [configKey, configValue] of Object.entries(fieldValue)) {
          if (FORBIDDEN_KEYS.has(configKey)) continue
          if (hasLogicalSize && configKey === 'imageSize') continue
          if (hasExplicitAspectRatio && configKey === 'aspectRatio') continue
          nextImageConfig[configKey] = configValue as JSONValue
        }
        if (Object.keys(nextImageConfig).length > 0) filteredRecord.imageConfig = nextImageConfig
        continue
      }
      if (hasLogicalSize && NAMESPACE_LOGICAL_SIZE_KEYS.has(fieldKey)) continue
      if (hasExplicitSeed && fieldKey === 'seed') continue
      if (hasExplicitAspectRatio && (fieldKey === 'aspectRatio' || fieldKey === 'aspect_ratio')) continue
      const canonicalKey = WIRE_TO_CANONICAL_KEY.get(fieldKey)
      if (canonicalKey && isExplicitValue(params[canonicalKey])) continue
      filteredRecord[fieldKey] = fieldValue
    }
    if (Object.keys(filteredRecord).length === 0) continue

    const isAlsoKey = context.registration.also?.some((extra) => extra.key === key) ?? false
    const isDualOpenAiKey = Boolean(context.registration.dualOpenAI) && key === 'openai'
    const targetKey =
      key === context.providerId && key !== primaryKey && !Object.hasOwn(result, key) && !isDualOpenAiKey && !isAlsoKey
        ? primaryKey
        : key

    result[targetKey] = mergePlainObjects(filteredRecord, result[targetKey] ?? {})
    if (context.registration.dualOpenAI && targetKey === primaryKey && targetKey !== 'openai') {
      result.openai = mergePlainObjects(filteredRecord, result.openai ?? {})
    }
  }

  return { providerOptions: result, namespaceKeys }
}

/** Determine whether request params or custom defaults select GIF output. */
export function isEffectiveGifOutput(
  paramValues: ParamValues,
  customParams: Record<string, unknown>,
  context?: { providerId?: string; deliveryKey?: string; registration?: WireRegistration }
): boolean {
  if (isExplicitValue(paramValues.outputFormat)) return isGifValue(paramValues.outputFormat)
  const flatFormat = customParams.outputFormat ?? customParams.output_format
  if (isExplicitValue(flatFormat)) return isGifValue(flatFormat)
  if (context?.registration && context.providerId && context.deliveryKey) {
    const knownNamespaces = collectKnownNamespaces({
      providerId: context.providerId,
      deliveryKey: context.deliveryKey,
      registration: context.registration
    })
    for (const key of knownNamespaces) {
      const entry = customParams[key]
      if (!isPlainObject(entry)) continue
      const nsFormat = entry.outputFormat ?? entry.output_format
      if (isExplicitValue(nsFormat) && isGifValue(nsFormat)) return true
    }
  }
  return false
}

/** Drop GIF output and animation timing fields from merged canonical params and mark handled wire keys. */
export function stripDisallowedGifCanonicalParams(
  params: ParamValues,
  customParams: Record<string, unknown>,
  handledKeys: Set<string>
): ParamValues {
  const next: Record<string, unknown> = { ...params }
  if (isGifValue(next.outputFormat)) delete next.outputFormat
  delete next.frameCount
  delete next.frameDurationMs
  for (const key of GIF_TIMING_WIRE_KEYS) handledKeys.add(key)
  for (const key of GIF_FORMAT_WIRE_KEYS) {
    if (isGifValue(customParams[key])) handledKeys.add(key)
  }
  return next
}

/** Remove GIF output and animation timing fields from flat body params. */
export function stripDisallowedGifBodyParams(bodyParams: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(bodyParams)) {
    if (GIF_TIMING_WIRE_KEYS.has(key)) continue
    if (GIF_FORMAT_WIRE_KEYS.has(key) && isGifValue(value)) continue
    result[key] = value
  }
  return result
}

function stripProviderOptionsByPredicate(
  providerOptions: Record<string, Record<string, JSONValue>>,
  shouldDrop: (key: string, value: JSONValue) => boolean
): Record<string, Record<string, JSONValue>> {
  const result: Record<string, Record<string, JSONValue>> = {}
  for (const [namespace, bag] of Object.entries(providerOptions)) {
    const nextBag: Record<string, JSONValue> = {}
    for (const [key, value] of Object.entries(bag)) {
      if (shouldDrop(key, value)) continue
      nextBag[key] = value
    }
    if (Object.keys(nextBag).length > 0) result[namespace] = nextBag
  }
  return result
}

/** Remove GIF output and animation timing fields from every providerOptions namespace. */
export function stripDisallowedGifProviderOptions(
  providerOptions: Record<string, Record<string, JSONValue>>
): Record<string, Record<string, JSONValue>> {
  return stripProviderOptionsByPredicate(
    providerOptions,
    (key, value) => GIF_TIMING_WIRE_KEYS.has(key) || (GIF_FORMAT_WIRE_KEYS.has(key) && isGifValue(value))
  )
}

/** Remove Seedream 5.5 blocked fields from flat body params. */
export function stripSeedreamBlockedBodyParams(bodyParams: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(bodyParams)) {
    if (SEEDREAM_5X_BLOCKED_WIRE_KEYS.has(key)) continue
    result[key] = value
  }
  return result
}

/** Remove Seedream 5.5 blocked fields from every providerOptions namespace. */
export function stripSeedreamBlockedProviderOptions(
  providerOptions: Record<string, Record<string, JSONValue>>
): Record<string, Record<string, JSONValue>> {
  return stripProviderOptionsByPredicate(providerOptions, (key) => SEEDREAM_5X_BLOCKED_WIRE_KEYS.has(key))
}

/** Select flat non-canonical, non-namespaced custom parameters for request body forwarding. */
export function selectImageCustomBodyParams(
  customParams: Record<string, unknown>,
  handledKeys: ReadonlySet<string>,
  namespaceKeys: ReadonlySet<string>
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(customParams)) {
    if (handledKeys.has(key) || namespaceKeys.has(key)) continue
    if (FORBIDDEN_KEYS.has(key) || PROTECTED_REQUEST_KEYS.has(key)) continue
    const sanitized = sanitizeJsonValue(value)
    if (sanitized !== undefined) result[key] = sanitized
  }
  return result
}

/**
 * Expose flat custom params under a passthrough providerOptions namespace so
 * `@ai-sdk/openai-compatible` can observe fields like `response_format` before defaulting them.
 */
export function mergePassthroughImageCustomParams(
  providerOptions: Record<string, Record<string, JSONValue>>,
  customBodyParams: Record<string, unknown>,
  primaryKey: string
): Record<string, Record<string, JSONValue>> {
  const entries = Object.entries(customBodyParams)
  if (entries.length === 0) return providerOptions
  const existing = providerOptions[primaryKey] ?? {}
  const nextNamespace: Record<string, JSONValue> = { ...existing }
  let changed = false
  for (const [key, value] of entries) {
    if (Object.hasOwn(existing, key)) continue
    const sanitized = sanitizeJsonValue(value)
    if (sanitized === undefined) continue
    nextNamespace[key] = sanitized
    changed = true
  }
  return changed ? { ...providerOptions, [primaryKey]: nextNamespace } : providerOptions
}

/**
 * Inject flat custom parameters into both JSON (`/v1/images/generations`) and
 * `FormData` (`/v1/images/edits`) POST bodies without overriding SDK-emitted fields.
 */
export function createImageCustomParamsFetch(
  innerFetch: typeof globalThis.fetch,
  customBodyParams: Record<string, unknown>
): typeof globalThis.fetch {
  const entries = Object.entries(customBodyParams).filter(
    ([key, value]) => !FORBIDDEN_KEYS.has(key) && !PROTECTED_REQUEST_KEYS.has(key) && value !== undefined
  )
  if (entries.length === 0) return innerFetch

  const filteredParams = Object.fromEntries(entries)
  const jsonFetch = createCustomParamsFetch(innerFetch, filteredParams)

  return async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method?.toUpperCase() === 'POST' && init.body instanceof FormData) {
      const nextFormData = new FormData()
      init.body.forEach((value, key) => {
        if (value instanceof File) {
          nextFormData.append(key, value, value.name)
        } else {
          nextFormData.append(key, value)
        }
      })
      for (const [key, value] of entries) {
        if (value === null || nextFormData.has(key)) continue
        nextFormData.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
      }
      return innerFetch(input, { ...init, body: nextFormData })
    }
    return jsonFetch(input, init)
  }
}
