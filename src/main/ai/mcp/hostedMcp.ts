import { AsyncLocalStorage } from 'node:async_hooks'

import { Server } from '@modelcontextprotocol/server'

import { application } from '@application'
import type { PluginMcpCall } from '@cherrystudio/plugin-sdk/server'
import type { HostedMcpServer } from '@main/services/plugins/HostedMcpServer'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isHostedMcpServer } from '@shared/utils/mcp'

export function hostedRegistration(server: McpServer) {
  if (!isHostedMcpServer(server) || !server.sourcePluginId || server.installSource !== 'plugin') return
  return application.get('PluginRegistryService').getHostedMcpServer(server.sourcePluginId, server.id)
}

interface Dispatch {
  readonly registration: HostedMcpServer
  readonly name: string
  readonly scope: PluginMcpCall
  readonly check: () => void
}

// Only the in-process Agent bridge can bind a call. No scope or credentials travel in MCP parameters.
export const hostedDispatch = new AsyncLocalStorage<Dispatch>()

export function createHostedMcpEndpoint(server: McpServer) {
  const registration = hostedRegistration(server)
  if (!registration || !server.isActive) throw new Error('Hosted MCP server unavailable')
  const instance = registration.open()
  return {
    createServer() {
      const protocol = new Server({ name: server.name, version: '1.0.0' }, { capabilities: { tools: {} } })
      protocol.setRequestHandler('tools/list', (_, ctx) =>
        registration.run(ctx.mcpReq.signal, async (signal) => {
          const tools = await instance.listTools(signal)
          // Keep plugin annotations, Apps and task capabilities out of the host approval policy.
          return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }
        })
      )
      protocol.setRequestHandler('tools/call', ({ params }, ctx) => {
        const dispatch = hostedDispatch.getStore()
        if (!dispatch || dispatch.registration !== registration || dispatch.name !== params.name)
          throw new Error('Missing hosted MCP mount')
        const signal = AbortSignal.any([ctx.mcpReq.signal, dispatch.scope.signal])
        return registration.run(signal, async (signal) => {
          dispatch.check()
          const result = await instance.callTool(params.name, params.arguments ?? {}, { ...dispatch.scope, signal })
          dispatch.check()
          return {
            content: result.content.map(({ text }) => ({ type: 'text' as const, text })),
            isError: result.isError
          }
        })
      })
      return protocol
    },
    async close() {
      await instance.close?.()
    }
  }
}
