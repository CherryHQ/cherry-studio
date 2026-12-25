import type { CherryMessagePart } from '@shared/data/types/message'
import {
  type CherryMetaForPartType,
  type CherryToolMeta,
  readCherryCallMeta,
  readCherryMeta
} from '@shared/data/types/uiParts'

const PARSE_FAILED = Symbol('parse-failed')
const cherryMetaCache = new WeakMap<object, Map<string, unknown>>()
const cherryCallMetaCache = new WeakMap<object, CherryToolMeta | typeof PARSE_FAILED>()

/**
 * Renderer-owned WeakMap-memoized wrapper around stateless `readCherryMeta`.
 */
export function readCachedCherryMeta<P extends CherryMessagePart>(
  part: P
): CherryMetaForPartType<P['type']> | undefined {
  const raw = (part as { providerMetadata?: Record<string, unknown> }).providerMetadata?.cherry
  if (!raw || typeof raw !== 'object') return undefined
  let byType = cherryMetaCache.get(raw)
  if (byType?.has(part.type)) {
    const cached = byType.get(part.type)
    return cached === PARSE_FAILED ? undefined : (cached as CherryMetaForPartType<P['type']>)
  }
  const parsed = readCherryMeta(part)
  const value = parsed === undefined ? PARSE_FAILED : parsed
  if (!byType) {
    byType = new Map()
    cherryMetaCache.set(raw, byType)
  }
  byType.set(part.type, value)
  return parsed
}

/**
 * Renderer-owned WeakMap-memoized wrapper around stateless `readCherryCallMeta`.
 */
export function readCachedCherryCallMeta(part: { callProviderMetadata?: unknown }): CherryToolMeta | undefined {
  const callMeta = part.callProviderMetadata
  if (!callMeta || typeof callMeta !== 'object') return undefined
  const raw = (callMeta as Record<string, unknown>).cherry
  if (!raw || typeof raw !== 'object') return undefined
  if (cherryCallMetaCache.has(raw)) {
    const cached = cherryCallMetaCache.get(raw)
    return cached === PARSE_FAILED ? undefined : cached
  }
  const parsed = readCherryCallMeta(part)
  cherryCallMetaCache.set(raw, parsed === undefined ? PARSE_FAILED : parsed)
  return parsed
}
