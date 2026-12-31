import type { McpRequestContext } from '@modelcontextprotocol/server'

import { application } from '@application'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isHostedMcpServer } from '@shared/utils/mcp'

import type { ClientMcpConnection } from './connections/ClientMcpConnection'

export function hostedRegistration(server: McpServer) {
  if (!isHostedMcpServer(server) || !server.sourcePluginId || server.installSource !== 'plugin') return
  return application.get('PluginRegistryService').getHostedMcpServer(server.sourcePluginId, server.id)
}

// Count finite handler work even when its caller aborts. A stream ends with the connection and must not block updates.
const finiteRequests = [
  'tools/list',
  'tools/call',
  'events/list',
  'events/subscribe',
  'events/unsubscribe',
  'events/poll',
  'skills/list',
  'skills/get',
  'tasks/get',
  'tasks/update',
  'tasks/cancel',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'prompts/get'
]

export function createHostedMcpEndpoint(server: McpServer) {
  const registration = hostedRegistration(server)
  if (!registration || !server.isActive) throw new Error('Hosted MCP server unavailable')
  let close: (() => Promise<void>) | undefined
  let closing: Promise<void> | undefined
  return {
    async createServer(context: McpRequestContext, pending: ClientMcpConnection['getPendingRequest']) {
      const instance = await registration.run(registration.signal, async () => {
        const opened = await registration.open(context)
        // serveStdio reports a close failure out of band. Retain the promise for the activation's retryable drain.
        close = opened.close.bind(opened)
        opened.close = () => (closing ??= Promise.resolve().then(close))
        return opened
      })
      const protocol = 'server' in instance ? instance.server : instance

      for (const method of finiteRequests) {
        protocol.use(method, (request, ctx, next) => {
          const active = pending(ctx.mcpReq.id)
          const signal = active ? AbortSignal.any([ctx.mcpReq.signal, active.signal]) : ctx.mcpReq.signal
          return registration.run(signal, async (signal) => {
            if (method === 'tools/call') {
              if (!active?.context.checkTool) throw new Error('Missing hosted MCP mount')
              active.context.checkTool(request.params?.name, request.params?.arguments)
            }
            return next(request, { ...ctx, mcpReq: { ...ctx.mcpReq, signal } })
          })
        })
      }
      return instance
    },
    async close() {
      try {
        await (closing ?? close?.())
      } catch (error) {
        closing = undefined
        throw error
      }
    }
  }
}
