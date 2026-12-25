import * as z from 'zod'

const coerceId = (value: unknown) => {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return value
}

const idString = z.preprocess(coerceId, z.string().min(1))

const idStringNullable = z.preprocess((value) => {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value.length ? value : null
  if (typeof value === 'number' && Number.isFinite(value)) {
    const text = String(value)
    return text.length ? text : null
  }
  return value
}, z.string().min(1).nullable())

const timestamp = z.preprocess(
  (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const ms = value < 1e12 ? value * 1000 : value
      const date = new Date(ms)
      if (!Number.isNaN(date.getTime())) return date.toISOString()
      return value
    }
    return value
  },
  z.string().refine((value) => Number.isFinite(Date.parse(value)), 'Invalid timestamp')
)

const searchResult = z
  .object({
    url: z
      .preprocess((value) => (value === undefined ? null : value), z.string().nullable())
      .optional()
      .transform((value) => value ?? null),
    title: z
      .preprocess((value) => {
        if (value === null || value === undefined) return null
        if (typeof value === 'string') return value
        if (typeof value === 'number' && Number.isFinite(value)) return String(value)
        return value
      }, z.string().nullable())
      .optional()
      .transform((value) => value ?? null),
    snippet: z
      .preprocess((value) => {
        if (value === null || value === undefined) return null
        if (typeof value === 'string') return value
        if (typeof value === 'number' && Number.isFinite(value)) return String(value)
        return value
      }, z.string().nullable())
      .optional()
      .transform((value) => value ?? null),
    published_at: z
      .preprocess((value) => (value === undefined ? null : value), z.string().nullable())
      .optional()
      .transform((value) => value ?? null),
    site_name: z
      .preprocess((value) => {
        if (value === null || value === undefined) return null
        if (typeof value === 'string') return value
        if (typeof value === 'number' && Number.isFinite(value)) return String(value)
        return value
      }, z.string().nullable())
      .optional()
      .transform((value) => value ?? null),
    site_icon: z
      .preprocess((value) => (value === undefined ? null : value), z.string().nullable())
      .optional()
      .transform((value) => value ?? null)
  })
  .passthrough()

// Only a real string (or a missing/nullish default) is text. Any other present
// value fails validation so the fragment becomes inert UNKNOWN provenance
// instead of visible "[object Object]" / invented text.
const textContent = z.preprocess((value) => {
  if (value === null || value === undefined) return ''
  return value
}, z.string())

const file = z
  .object({
    id: z.preprocess((value) => {
      if (typeof value === 'string') return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      return value ?? ''
    }, z.string().min(1)),
    file_name: z.preprocess((value) => {
      if (value === null || value === undefined) return ''
      if (typeof value === 'string') return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      return value
    }, z.string().min(1)),
    file_size: z.preprocess((value) => {
      if (typeof value === 'number') return value
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value)
        if (Number.isFinite(parsed)) return parsed
      }
      return value
    }, z.number().int().nonnegative().catch(0)),
    export_path: z.preprocess((value) => {
      if (value === null || value === undefined) return null
      if (typeof value === 'string') return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      return value
    }, z.string().nullable()),
    is_image: z.preprocess((value) => {
      if (typeof value === 'boolean') return value
      if (value === null || value === undefined) return false
      if (typeof value === 'number' && Number.isFinite(value)) return value !== 0
      if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase()
        if (['true', '1', 'yes'].includes(normalized)) return true
        if (['false', '0', 'no', ''].includes(normalized)) return false
      }
      return value
    }, z.boolean())
  })
  .passthrough()

// Status must be a string the source actually reported. Missing, null, or
// wrongly-typed status fails validation (fragment -> inert UNKNOWN) instead
// of inventing FINISHED / output-available completion.
const toolStatus = z.string().min(1)

export const KNOWN_FRAGMENT_TYPES = new Set([
  'REQUEST',
  'RESPONSE',
  'TEMPLATE_RESPONSE',
  'CONTENT_RISK',
  'THINK',
  'FILE',
  'TOOL_OPEN',
  'TOOL_SEARCH',
  'TOOL_IMAGE_SEARCH'
])

const knownFragment = z.union([
  z
    .object({
      type: z.enum(['REQUEST', 'RESPONSE', 'TEMPLATE_RESPONSE', 'CONTENT_RISK']),
      content: textContent
    })
    .passthrough(),
  z
    .object({
      type: z.literal('THINK'),
      content: textContent,
      elapsed_secs: z
        .preprocess((value) => {
          if (value === null || value === undefined) return value
          if (typeof value === 'number') return value
          // Only a non-empty numeric string converts; ''/whitespace (and any
          // other type) fail validation and fall through .catch(null) instead
          // of Number('') === 0 fabricating an elapsed time.
          if (typeof value === 'string' && value.trim() !== '') {
            const parsed = Number(value)
            return Number.isFinite(parsed) ? parsed : value
          }
          return value
        }, z.number().nonnegative().nullish())
        .catch(null)
    })
    .passthrough(),
  z
    .object({
      type: z.literal('FILE'),
      files: z.preprocess((value) => (value === undefined || value === null ? [] : value), z.array(file).default([]))
    })
    .passthrough(),
  searchResult.extend({ type: z.literal('TOOL_OPEN'), status: toolStatus }).passthrough(),
  z
    .object({
      type: z.literal('TOOL_SEARCH'),
      queries: z.preprocess((value) => {
        if (value === undefined || value === null) return []
        return value
      }, z.array(z.string()).default([])),
      results: z.preprocess(
        (value) => (value === undefined || value === null ? [] : value),
        z.array(searchResult).default([])
      ),
      status: toolStatus
    })
    .passthrough(),
  z
    .object({
      type: z.literal('TOOL_IMAGE_SEARCH'),
      results: z.preprocess(
        (value) => (value === undefined || value === null ? [] : value),
        z.array(z.json()).default([])
      ),
      status: toolStatus
    })
    .passthrough()
])

const unknownFragment = z.object({ type: z.string() }).passthrough()

const fragment = z.union([knownFragment, unknownFragment])

const fragments = z.preprocess((value) => {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return value
  return value
    .filter(
      (item) => typeof item === 'object' && item !== null && typeof (item as { type?: unknown }).type === 'string'
    )
    .map((item) => {
      const raw = item as Record<string, unknown>
      const rawType = raw.type as string
      if (KNOWN_FRAGMENT_TYPES.has(rawType) && !knownFragment.safeParse(raw).success) {
        // Malformed known fragments must not keep an executable type such as FILE or
        // TOOL_SEARCH. Give them a distinct inert type while preserving the raw payload
        // for provenance; downstream attachment and tool handlers only dispatch
        // validated FILE/TOOL_* fragments.
        return { ...raw, type: 'UNKNOWN', originalType: rawType }
      }
      return raw
    })
}, z.array(fragment).default([]))

const role = z.preprocess(
  (value) => (typeof value === 'string' ? value.toUpperCase() : value),
  z.enum(['USER', 'ASSISTANT']).catch('ASSISTANT')
)

const messageStatus = z.preprocess((value) => {
  if (value === null || value === undefined) return 'INCOMPLETE'
  // Non-strings pass through so z.string() fails and .catch('INCOMPLETE')
  // fires, instead of String({}) fabricating an "[OBJECT OBJECT]" status.
  return typeof value === 'string' ? value.toUpperCase() : value
}, z.string().catch('INCOMPLETE'))

const message = z
  .object({
    id: idString,
    parent_id: idStringNullable,
    role,
    status: messageStatus,
    inserted_at: timestamp,
    fragments
  })
  .passthrough()

const conversation = z
  .object({
    id: idString,
    title: z.preprocess((value) => {
      if (value === null || value === undefined) return null
      if (typeof value === 'string') return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      return value
    }, z.string().nullable()),
    current_message_id: idStringNullable,
    inserted_at: timestamp,
    updated_at: timestamp,
    messages: z.preprocess(
      (value) => (value === undefined || value === null ? [] : value),
      z.array(message).max(100_000).default([])
    )
  })
  .passthrough()

export const deepseekIndexSchema = z.preprocess(
  (value) => {
    if (Array.isArray(value)) return value
    if (typeof value === 'object' && value !== null) {
      const record = value as Record<string, unknown>
      if (Array.isArray((record as { sessions?: unknown }).sessions)) return (record as { sessions: unknown }).sessions
      if (Array.isArray((record as { conversations?: unknown }).conversations))
        return (record as { conversations: unknown }).conversations
    }
    return value
  },
  z
    .array(
      z
        .object({
          id: z.preprocess((value) => {
            if (typeof value === 'string') return value
            if (typeof value === 'number' && Number.isFinite(value)) return String(value)
            return value ?? ''
          }, z.string().min(1)),
          // Ignored: counts in the index may be stale or wrongly typed; actual
          // messages are counted from the session files themselves.
          message_count: z.unknown().optional()
        })
        .passthrough()
    )
    .max(10_000)
)
export type DeepseekConversation = z.infer<typeof conversation>
export type DeepseekMessage = z.infer<typeof message>
export type DeepseekFile = z.infer<typeof file>

/** Order parents before children without flattening sibling branches. */
export function parseDeepseekConversation(input: unknown): DeepseekConversation {
  const parsed = conversation.parse(input)
  const byId = new Map(parsed.messages.map((item) => [item.id, item]))
  if (byId.size !== parsed.messages.length) throw new Error('Duplicate DeepSeek message ID')
  if (parsed.current_message_id !== null && !byId.has(parsed.current_message_id))
    throw new Error('Missing DeepSeek selected message')
  if (parsed.messages.length && parsed.current_message_id === null) throw new Error('Missing DeepSeek selected message')
  const children = new Map<string | null, DeepseekMessage[]>()
  for (const item of parsed.messages) {
    if (item.parent_id !== null && !byId.has(item.parent_id)) throw new Error('Missing DeepSeek parent')
    const siblings = children.get(item.parent_id) ?? []
    siblings.push(item)
    children.set(item.parent_id, siblings)
  }
  const ordered = [...(children.get(null) ?? [])]
  for (let i = 0; i < ordered.length; i++) ordered.push(...(children.get(ordered[i].id) ?? []))
  if (ordered.length !== parsed.messages.length) throw new Error('Cyclic DeepSeek message graph')
  return { ...parsed, messages: ordered }
}

export function deepseekFiles(value: DeepseekConversation): DeepseekFile[] {
  return value.messages.flatMap((item) =>
    item.fragments.flatMap((part) =>
      part.type === 'FILE' && 'files' in part && Array.isArray((part as { files?: unknown }).files)
        ? (part as { files: DeepseekFile[] }).files
        : []
    )
  )
}
