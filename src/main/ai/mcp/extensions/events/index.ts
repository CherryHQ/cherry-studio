export { EventsClientExtension, isPermanentEventRpcError } from './client'
export {
  classifyDesktopEventSupport,
  type DesktopEventSupport,
  EVENT_LIST_CHANGED_NOTIFICATION_METHOD,
  type EventDescriptor,
  EventListChangedParamsSchema,
  type EventOccurrence,
  EVENTS_EXTENSION_ID,
  normalizeEventPollMs,
  validateEventArgumentsAgainstSchema
} from './schemas'
export { type EmitEventOptions, EventsServerExtension, InMemoryEventBus } from './server'
