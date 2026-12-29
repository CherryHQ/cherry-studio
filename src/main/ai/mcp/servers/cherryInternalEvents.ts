import { McpServer } from '@modelcontextprotocol/server'

import { internalEventRegistry } from '@main/ai/mcp/events/internalEventRegistry'
import { EventsServerExtension } from '@main/ai/mcp/extensions/events'

export const CHERRY_INTERNAL_EVENTS_SERVER_ID = 'cherry-events'
export const CHERRY_INTERNAL_EVENTS_SERVER_NAME = 'Cherry Studio Events'
export const CHERRY_INTERNAL_EVENTS_SERVER_KEY = 'cherry-events:v1'

/** Shared in-process SEP-3415 event bus populated by registered Cherry subsystems. */
export const cherryInternalEventBus = internalEventRegistry.bus

export { internalEventRegistry }

/** Build an in-process SEP-3415 `cherry-events` MCP server exposing internal Cherry Studio signals. */
export function createCherryEventsServer(): McpServer {
  const extension = new EventsServerExtension(cherryInternalEventBus)
  const server = new McpServer({ name: 'cherry-events', version: '1.0.0' }, { extensions: [extension] })
  const prevClose = server.server.onclose
  server.server.onclose = () => {
    extension.close()
    prevClose?.()
  }
  return server
}
