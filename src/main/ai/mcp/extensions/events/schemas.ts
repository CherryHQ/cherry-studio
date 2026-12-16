import type { ClientCapabilitiesSchema, ServerCapabilitiesSchema } from '@modelcontextprotocol/core'
import * as z from 'zod'

type ClientCapabilities = z.infer<typeof ClientCapabilitiesSchema>
type ServerCapabilities = z.infer<typeof ServerCapabilitiesSchema>

export const EVENTS_EXTENSION_ID = 'io.modelcontextprotocol/events'
export const SUBSCRIPTION_ID_META_KEY = 'io.modelcontextprotocol/subscriptionId'

export const EVENTS_LIST_METHOD = 'events/list'
export const EVENTS_POLL_METHOD = 'events/poll'
export const EVENTS_STREAM_METHOD = 'events/stream'

export const EVENT_ACTIVE_NOTIFICATION_METHOD = 'notifications/events/active'
export const EVENT_OCCURRENCE_NOTIFICATION_METHOD = 'notifications/events/event'
export const EVENT_HEARTBEAT_NOTIFICATION_METHOD = 'notifications/events/heartbeat'
export const EVENT_ERROR_NOTIFICATION_METHOD = 'notifications/events/error'
export const EVENT_TERMINATED_NOTIFICATION_METHOD = 'notifications/events/terminated'
export const EVENT_LIST_CHANGED_NOTIFICATION_METHOD = 'notifications/events/list_changed'

export const EventsErrorCode = {
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026
} as const

export const MIN_EVENT_POLL_INTERVAL_MS = 1_000
export const DEFAULT_EVENT_POLL_INTERVAL_MS = 5_000

const RFC9110_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const HEADER_CONTROL_CHAR_RE = /[\r\n\0]/

export const EventDeliveryMethodSchema = z.enum(['push', 'poll', 'webhook'])
export type EventDeliveryMethod = z.infer<typeof EventDeliveryMethodSchema>

export const EventDescriptorSchema = z.looseObject({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  delivery: z.array(EventDeliveryMethodSchema).optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  payloadSchema: z.record(z.string(), z.unknown()).optional(),
  defaultPollIntervalMs: z.number().int().positive().optional(),
  heartbeatMs: z.number().int().positive().optional(),
  _meta: z.record(z.string(), z.unknown()).optional()
})
export type EventDescriptor = z.infer<typeof EventDescriptorSchema>

export const ListEventsParamsSchema = z.looseObject({
  cursor: z.string().optional(),
  _meta: z.record(z.string(), z.unknown()).optional()
})
export type ListEventsParams = z.infer<typeof ListEventsParamsSchema>

export const ListEventsResultSchema = z.looseObject({
  events: z.array(EventDescriptorSchema),
  nextCursor: z.string().optional(),
  _meta: z.record(z.string(), z.unknown()).optional()
})
export type ListEventsResult = z.infer<typeof ListEventsResultSchema>

export const EventHeaderValueSchema = z.union([z.string(), z.number().finite(), z.boolean()])
export type EventHeaderValue = z.infer<typeof EventHeaderValueSchema>

export const EventOccurrenceSchema = z.looseObject({
  eventId: z.string().min(1),
  name: z.string().min(1),
  timestamp: z.string(),
  data: z.unknown().optional(),
  cursor: z.string().nullable().optional(),
  headers: z.record(z.string(), EventHeaderValueSchema).optional(),
  _meta: z.record(z.string(), z.unknown()).optional()
})
export type EventOccurrence = z.infer<typeof EventOccurrenceSchema>

export const PollEventsParamsSchema = z.looseObject({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
  maxEvents: z.number().int().positive().optional(),
  headers: z.record(z.string(), EventHeaderValueSchema).optional(),
  _meta: z.record(z.string(), z.unknown()).optional()
})
export type PollEventsParams = z.infer<typeof PollEventsParamsSchema>

export const PollEventsResultSchema = z.looseObject({
  events: z.array(EventOccurrenceSchema),
  cursor: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  truncated: z.boolean(),
  hasMore: z.boolean(),
  nextPollMs: z.number().int().nonnegative(),
  _meta: z.record(z.string(), z.unknown()).optional()
})
export type PollEventsResult = z.infer<typeof PollEventsResultSchema>

export const StreamEventsParamsSchema = z.looseObject({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
  heartbeatMs: z.number().int().positive().optional(),
  headers: z.record(z.string(), EventHeaderValueSchema).optional(),
  _meta: z.record(z.string(), z.unknown()).optional()
})
export type StreamEventsParams = z.infer<typeof StreamEventsParamsSchema>

export const StreamMetaSchema = z.looseObject({
  [SUBSCRIPTION_ID_META_KEY]: z.union([z.string(), z.number()])
})

export const StreamEventsResultSchema = z.looseObject({
  _meta: StreamMetaSchema.optional()
})
export type StreamEventsResult = z.infer<typeof StreamEventsResultSchema>

export const EventStreamActiveParamsSchema = z.looseObject({
  cursor: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  truncated: z.boolean(),
  heartbeatMs: z.number().int().positive(),
  _meta: StreamMetaSchema
})
export type EventStreamActiveParams = z.infer<typeof EventStreamActiveParamsSchema>

export const EventStreamOccurrenceParamsSchema = EventOccurrenceSchema.extend({
  _meta: StreamMetaSchema
})
export type EventStreamOccurrenceParams = z.infer<typeof EventStreamOccurrenceParamsSchema>

export const EventStreamHeartbeatParamsSchema = z.looseObject({
  cursor: z.string().nullable().optional(),
  _meta: StreamMetaSchema
})
export type EventStreamHeartbeatParams = z.infer<typeof EventStreamHeartbeatParamsSchema>

export const StreamNotificationErrorObjectSchema = z.looseObject({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional()
})

export const EventStreamErrorParamsSchema = z.looseObject({
  error: StreamNotificationErrorObjectSchema,
  _meta: StreamMetaSchema
})
export type EventStreamErrorParams = z.infer<typeof EventStreamErrorParamsSchema>

export const EventStreamTerminatedParamsSchema = EventStreamErrorParamsSchema
export type EventStreamTerminatedParams = z.infer<typeof EventStreamTerminatedParamsSchema>

export const EventListChangedParamsSchema = z.looseObject({})

export type McpEventStreamNotification =
  | {
      kind: 'active'
      streamId: string
      cursor: string | null
      truncated: boolean
      heartbeatMs: number
    }
  | {
      kind: 'event'
      streamId: string
      event: EventOccurrence
      cursor?: string | null
    }
  | {
      kind: 'heartbeat'
      streamId: string
      cursor?: string | null
    }
  | {
      kind: 'error'
      streamId: string
      code: number
      message: string
      data?: unknown
    }
  | {
      kind: 'terminated'
      streamId: string
      code: number
      message: string
      data?: unknown
    }

export interface OpenEventStreamHandle {
  streamId: string
  cursor: string | null
  truncated: boolean
  heartbeatMs: number
  close: () => void
  done: Promise<void>
}

export function extractSubscriptionId(meta?: Record<string, unknown>): string | null {
  const raw = meta?.[SUBSCRIPTION_ID_META_KEY]
  if (typeof raw === 'string' && raw.length > 0) return raw
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  return null
}

export type DesktopEventSupport =
  | { supported: true; preferredMode: 'push' | 'poll'; supportedModes: Array<'push' | 'poll'> }
  | { supported: false; preferredMode: null; supportedModes: []; unsupportedReason: string }

/** Enforce SEP-3415 `x-mcp-*` header rules: RFC 9110 token name, `x-mcp-` prefix, safe primitive value. */
export function validateEventHeader(name: string, value: unknown): EventHeaderValue {
  if (!RFC9110_TOKEN_RE.test(name)) {
    throw new Error(`Invalid MCP event header name "${name}": must be an RFC 9110 token`)
  }
  if (!name.toLowerCase().startsWith('x-mcp-')) {
    throw new Error(`Invalid MCP event header name "${name}": must use the x-mcp- prefix`)
  }
  if (typeof value === 'string') {
    if (HEADER_CONTROL_CHAR_RE.test(value)) {
      throw new Error(`Invalid MCP event header value for "${name}": control characters are not allowed`)
    }
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid MCP event header value for "${name}": number must be finite`)
    }
    return value
  }
  if (typeof value === 'boolean') return value
  throw new Error(`Invalid MCP event header value for "${name}": only string, finite number, or boolean allowed`)
}

export function validateEventHeaders(headers?: Record<string, unknown>): Record<string, EventHeaderValue> | undefined {
  if (!headers) return undefined
  const validated: Record<string, EventHeaderValue> = {}
  for (const [key, value] of Object.entries(headers)) {
    validated[key] = validateEventHeader(key, value)
  }
  return validated
}

function isPlainSchemaRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Pre-validate watch arguments against an event descriptor's `inputSchema` before persisting. */
export function validateEventArgumentsAgainstSchema(
  eventName: string,
  inputSchema: Record<string, unknown> | undefined,
  args: Record<string, unknown> | undefined
): void {
  if (!inputSchema) return
  if (Array.isArray(inputSchema.required)) {
    const missing = inputSchema.required.filter(
      (key): key is string => typeof key === 'string' && (!args || args[key] === undefined)
    )
    if (missing.length > 0) {
      throw new Error(`Event "${eventName}" requires argument(s): ${missing.join(', ')}`)
    }
  }
  if (inputSchema.additionalProperties === false && isPlainSchemaRecord(inputSchema.properties) && args) {
    const allowed = inputSchema.properties
    const unknown = Object.keys(args).filter((key) => !(key in allowed))
    if (unknown.length > 0) {
      throw new Error(`Event "${eventName}" does not accept unknown argument(s): ${unknown.join(', ')}`)
    }
  }
}

export function normalizeEventPollMs(pollMs?: number): number {
  if (typeof pollMs !== 'number' || !Number.isFinite(pollMs)) return DEFAULT_EVENT_POLL_INTERVAL_MS
  return Math.max(MIN_EVENT_POLL_INTERVAL_MS, Math.trunc(pollMs))
}

/** Desktop clients have no public webhook ingress; classify push/poll support cleanly. */
export function classifyDesktopEventSupport(descriptor: Pick<EventDescriptor, 'delivery'>): DesktopEventSupport {
  const delivery = descriptor.delivery
  if (!delivery || delivery.length === 0) {
    return { supported: true, preferredMode: 'push', supportedModes: ['push'] }
  }
  const hasPush = delivery.includes('push')
  const hasPoll = delivery.includes('poll')
  if (hasPush) {
    return {
      supported: true,
      preferredMode: 'push',
      supportedModes: hasPoll ? ['push', 'poll'] : ['push']
    }
  }
  if (hasPoll) {
    return { supported: true, preferredMode: 'poll', supportedModes: ['poll'] }
  }
  return {
    supported: false,
    preferredMode: null,
    supportedModes: [],
    unsupportedReason: 'Desktop client does not support webhook-only MCP events; server must advertise push or poll.'
  }
}

export function serverSupportsEvents(capabilities: ServerCapabilities | undefined): boolean {
  return Boolean(capabilities?.extensions && EVENTS_EXTENSION_ID in capabilities.extensions)
}

export function clientSupportsEvents(capabilities: ClientCapabilities | undefined): boolean {
  return Boolean(capabilities?.extensions && EVENTS_EXTENSION_ID in capabilities.extensions)
}
