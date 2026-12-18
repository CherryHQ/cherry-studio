import type { EventDescriptor as SdkDescriptor } from '@modelcontextprotocol/core/ext/events'
import * as z from 'zod'

export { EVENTS_EXTENSION_ID, type EventOccurrence } from '@modelcontextprotocol/core/ext/events'
export const EVENT_LIST_CHANGED_NOTIFICATION_METHOD = 'notifications/events/list_changed'

export const EventsErrorCode = {
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026
} as const

export const MIN_EVENT_POLL_INTERVAL_MS = 1_000
export const DEFAULT_EVENT_POLL_INTERVAL_MS = 5_000

export type EventDescriptor = Partial<SdkDescriptor> & {
  name: string
  title?: string
  defaultPollIntervalMs?: number
}
export const EventListChangedParamsSchema = z.looseObject({})

export type DesktopEventSupport =
  | { supported: true; preferredMode: 'push' | 'poll'; supportedModes: Array<'push' | 'poll'> }
  | { supported: false; preferredMode: null; supportedModes: []; unsupportedReason: string }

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
