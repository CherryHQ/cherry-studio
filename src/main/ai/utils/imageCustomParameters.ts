import type { JSONValue } from 'ai'

import {
  IMAGE_PARAM_CATALOG_KEYS,
  type ParamValues,
  parseImageParamValue,
  wireName
} from '@cherrystudio/provider-registry'
import type { CanonicalParamKey, Model } from '@shared/data/types/model'

import type { WireRegistration } from '../provider/custom/wire/wireProfile'
import { createCustomParamsFetch } from '../runtime/aiSdk'
import { nativeBindingFor } from './aiSdkNativeBindings'
import { getCustomParameters } from './reasoning'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PROTECTED_REQUEST_KEYS = new Set(['model', 'prompt', 'image', 'images', 'mask'])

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
  options?: { registration?: WireRegistration }
): { params: ParamValues; handledKeys: Set<string> } {
  const merged: Record<string, unknown> = { ...paramValues }
  const handledKeys = new Set<string>()

  for (const [rawKey, rawValue] of Object.entries(customParams)) {
    if (isPlainObject(rawValue) || Array.isArray(rawValue)) continue
    const canonicalKey = WIRE_TO_CANONICAL_KEY.get(rawKey)
    if (!canonicalKey) continue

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
    }
  }

  return { params: merged, handledKeys }
}

/**
 * Deep-merge provider-namespaced objects from `model.customParameters` into `providerOptions`.
 * Existing explicit leaf keys win over custom parameter defaults.
 */
export function mergeImageCustomProviderOptions(
  imageProviderOptions: Record<string, Record<string, JSONValue>>,
  customParams: Record<string, unknown>,
  context: { providerId: string; deliveryKey: string; registration: WireRegistration }
): { providerOptions: Record<string, Record<string, JSONValue>>; namespaceKeys: Set<string> } {
  const primaryKey = context.registration.key ?? context.deliveryKey
  const knownNamespaces = new Set<string>([
    primaryKey,
    context.deliveryKey,
    context.providerId,
    ...(context.registration.dualOpenAI ? ['openai'] : []),
    ...(context.registration.also?.map((extra) => extra.key) ?? []),
    ...Object.keys(imageProviderOptions)
  ])
  const namespaceKeys = new Set<string>()
  const result: Record<string, Record<string, JSONValue>> = { ...imageProviderOptions }

  for (const [key, value] of Object.entries(customParams)) {
    if (!isPlainObject(value) || !knownNamespaces.has(key)) continue
    namespaceKeys.add(key)
    const sanitized = sanitizeJsonValue(value)
    if (!isPlainObject(sanitized)) continue
    const sanitizedRecord = sanitized as Record<string, JSONValue>

    const isAlsoKey = context.registration.also?.some((extra) => extra.key === key) ?? false
    const isDualOpenAiKey = Boolean(context.registration.dualOpenAI) && key === 'openai'
    const targetKey =
      key === context.providerId && key !== primaryKey && !Object.hasOwn(result, key) && !isDualOpenAiKey && !isAlsoKey
        ? primaryKey
        : key

    result[targetKey] = mergePlainObjects(sanitizedRecord, result[targetKey] ?? {})
    if (context.registration.dualOpenAI && targetKey === primaryKey && targetKey !== 'openai') {
      result.openai = mergePlainObjects(sanitizedRecord, result.openai ?? {})
    }
  }

  return { providerOptions: result, namespaceKeys }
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
