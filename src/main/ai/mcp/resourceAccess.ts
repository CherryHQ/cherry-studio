import { isJSONRPCRequest, isJSONRPCResponse, type Transport, UriTemplate } from '@modelcontextprotocol/client'
import { CancelledNotificationSchema, SubscriptionsListenRequestSchema } from '@modelcontextprotocol/core'
import { SKILLS_EXTENSION_ID } from '@modelcontextprotocol/core/ext/skills'

import type { McpConnection } from './connections/McpConnection'
import { MAX_RESOURCE_OBSERVATIONS } from './connections/ResourceObservations'
import { McpConfigurationError } from './failureFacts'

export function matchesResourceTemplate(uri: string, template: string): boolean {
  try {
    return new UriTemplate(template).match(uri) !== null
  } catch {
    return false
  }
}

export function publicResource(uri: string) {
  return !/^(?:ui|skill):/i.test(uri)
}

export function publicTemplate({ name, uriTemplate }: { name: string; uriTemplate: string }) {
  return name !== SKILLS_EXTENSION_ID && publicResource(uriTemplate)
}

// The SDK also publishes a catch-all template for each Skill source, including custom base URIs.
export function isSkillFile(uri: string, templates: Array<{ name: string; uriTemplate: string }>) {
  return templates.some(
    ({ name, uriTemplate }) => name === SKILLS_EXTENSION_ID && matchesResourceTemplate(uri, uriTemplate)
  )
}

export async function requirePublishedResource(connection: McpConnection, uri: string, signal?: AbortSignal) {
  if (publicResource(uri) && connection.serverCapabilities?.resources) {
    const templates = await connection.listResourceTemplates('use', signal)
    if (
      !isSkillFile(uri, templates) &&
      (templates.some((entry) => publicTemplate(entry) && matchesResourceTemplate(uri, entry.uriTemplate)) ||
        (await connection.listResources('use', signal)).some((entry) => entry.uri === uri))
    )
      return
  }
  throw new McpConfigurationError('MCP resource is not published for direct access')
}

/** serveStdio handles modern listen requests before Server middleware. Admit URIs on the mounted transport, leaving routing and acknowledgements to the SDK. */
export function relayResourceSubscriptions(
  transport: Transport,
  observe: (uri: string, id: string | number) => Promise<void>,
  release: (uri: string, id: string | number) => Promise<void>
) {
  const receive = transport.onmessage
  const send = transport.send
  const subscriptions = new Map<string | number, string[]>()
  const cancel = (id: string | number) => {
    const uris = subscriptions.get(id)
    if (!uris) return
    subscriptions.delete(id)
    for (const uri of uris) void release(uri, id)
  }
  transport.onmessage = (message, extra) => {
    if (isJSONRPCRequest(message) && message.method === 'subscriptions/listen') {
      const parsed = SubscriptionsListenRequestSchema.safeParse(message)
      const notifications = parsed.success && parsed.data.params.notifications
      if (notifications && notifications.resourceSubscriptions?.length) {
        const uris = Array.from(new Set(notifications.resourceSubscriptions)).slice(0, MAX_RESOURCE_OBSERVATIONS)
        const id = message.id
        cancel(id)
        subscriptions.set(id, uris)
        void Promise.allSettled(uris.map((uri) => observe(uri, id))).then((results) => {
          // A cancelled request ID can be reused before its original observations settle.
          if (subscriptions.get(id) !== uris) return
          const admitted = uris.filter((_, i) => results[i].status === 'fulfilled')
          if (admitted.length) subscriptions.set(id, admitted)
          else subscriptions.delete(id)
          receive?.(
            {
              ...message,
              params: { ...message.params, notifications: { ...notifications, resourceSubscriptions: admitted } }
            },
            extra
          )
        })
        return
      }
    }
    if ('method' in message && message.method === 'notifications/cancelled') {
      const cancellation = CancelledNotificationSchema.safeParse(message)
      if (cancellation.success && cancellation.data.params.requestId !== undefined) {
        cancel(cancellation.data.params.requestId)
      }
    }
    receive?.(message, extra)
  }
  transport.send = (message, options) => {
    if (isJSONRPCResponse(message) && message.id !== undefined) cancel(message.id)
    return send.call(transport, message, options)
  }
  return () => {
    subscriptions.clear()
    transport.onmessage = receive
    transport.send = send
  }
}
