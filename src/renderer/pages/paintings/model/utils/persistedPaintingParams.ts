import { isEqual } from 'es-toolkit/compat'

import { cacheService } from '@data/CacheService'
import { createUniqueModelId } from '@shared/data/types/model'

export const PAINTING_MODEL_PARAMS_CACHE_KEY = 'ui.paintings.model_params' as const
export const MAX_PERSISTED_PAINTING_MODELS = 50

const NON_STICKY_PARAM_KEYS = new Set(['seed'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isSerializableValue(value: unknown): boolean {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return false
  if (typeof value === 'number' && !Number.isFinite(value)) return false
  try {
    return JSON.stringify(value) !== undefined
  } catch {
    return false
  }
}

/**
 * Filter a raw Paintings `params` bag down to JSON-serializable, sticky fields.
 * Excludes ephemeral fields like `seed` while keeping explicit sentinels such as
 * `quality: 'auto'` so resetting back to Auto overwrites an earlier choice.
 */
export function sanitizeParamsForPersistence(params: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!isPlainObject(params)) return {}
  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (NON_STICKY_PARAM_KEYS.has(key) || FORBIDDEN_KEYS.has(key)) continue
    if (!isSerializableValue(value)) continue
    sanitized[key] = value
  }
  return sanitized
}

function readStore(): Record<string, unknown> {
  const raw: unknown = cacheService.getPersist(PAINTING_MODEL_PARAMS_CACHE_KEY)
  return isPlainObject(raw) ? raw : {}
}

/** Read sticky persisted Paintings params for `(providerId, modelId)`. */
export function readPersistedPaintingParams(
  providerId: string | undefined,
  modelId: string | undefined
): Record<string, unknown> | undefined {
  if (!providerId || !modelId) return undefined
  const store = readStore()
  const key = createUniqueModelId(providerId, modelId)
  if (!Object.hasOwn(store, key)) return undefined
  const entry = store[key]
  if (!isPlainObject(entry) || !isPlainObject(entry.params)) return undefined
  const sanitized = sanitizeParamsForPersistence(entry.params)
  return Object.keys(sanitized).length > 0 ? sanitized : undefined
}

/** Persist sticky Paintings params for `(providerId, modelId)` with LRU bounding. */
export function writePersistedPaintingParams(
  providerId: string | undefined,
  modelId: string | undefined,
  params: Record<string, unknown> | undefined
): void {
  if (!providerId || !modelId) return
  const key = createUniqueModelId(providerId, modelId)
  const sanitized = sanitizeParamsForPersistence(params)
  const hasParams = Object.keys(sanitized).length > 0

  cacheService.setPersist(PAINTING_MODEL_PARAMS_CACHE_KEY, (prev) => {
    const current = isPlainObject(prev) ? prev : {}
    if (!hasParams) {
      if (!Object.hasOwn(current, key)) return current
      const next = { ...current }
      delete next[key]
      return next
    }

    const existing = Object.hasOwn(current, key) ? current[key] : undefined
    if (isPlainObject(existing) && isEqual(existing.params, sanitized)) {
      return current
    }

    const next = {
      ...current,
      [key]: { params: sanitized, updatedAt: Date.now() }
    }
    const keys = Object.keys(next)
    if (keys.length <= MAX_PERSISTED_PAINTING_MODELS) return next

    // Prune least recently updated models to keep localStorage bounded.
    const sorted = keys.sort((a, b) => {
      const timeA = isPlainObject(next[a]) && typeof next[a].updatedAt === 'number' ? next[a].updatedAt : 0
      const timeB = isPlainObject(next[b]) && typeof next[b].updatedAt === 'number' ? next[b].updatedAt : 0
      return timeB - timeA
    })
    const trimmed: typeof next = {}
    for (const keptKey of sorted.slice(0, MAX_PERSISTED_PAINTING_MODELS)) {
      trimmed[keptKey] = next[keptKey]
    }
    return trimmed
  })
}
