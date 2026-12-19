import type { JsonValue } from '@earendil-works/chord/json'
import type { TextContent, ImageContent } from '@earendil-works/pi-ai'
import type { Extension, ToolRegistration } from '@earendil-works/pi-durable'
import type { Schema } from '@earendil-works/pi-schema'
import { Client, InMemoryTransport, type Tool } from '@modelcontextprotocol/client'

import { application } from '@application'
import { repairGenUiInput } from '@cherrystudio/gen-ui-protocol'
import { loggerService } from '@logger'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import { TasksClientExtension } from '@main/ai/mcp/extensions/tasks'
import { MCP_FORWARDING_TIMEOUT_MS } from '@main/ai/mcp/mcpRequestOptions'
import { isAlwaysLoadMcpTool } from '@main/ai/mcp/mcpToolLoading'
import { CHERRY_MCP_SERVER } from '@main/ai/toolApproval/builtinToolPolicy'
import { GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { Sequencer } from '@shared/utils/async'

import type { AgentMcpServer } from '../agentMcpServers'
import { buildPiMcpToolName } from './piMcpExtension'

const logger = loggerService.withContext('DurableMcp')

type McpMetadata = {
  type: 'mcp'
  name: string
  serverId: string
  serverName: string
  connector?: AgentMcpServer['connector']
}

/** Native Durable tools retain replay policy; MCP remains a desktop transport. */
export async function createDurableMcp(
  servers: Record<string, AgentMcpServer>,
  options?: {
    interactionContext?: McpInteractionContext
    onToolsChanged?: (update: { extension: Extension; metadata: ReadonlyMap<string, McpMetadata> }) => void
  }
) {
  const { defineTool, defineExtension } = await import('@earendil-works/pi-durable')
  const clients: Client[] = []
  const tasksExts: TasksClientExtension[] = []
  const metadata = new Map<string, McpMetadata>()
  let closed = false
  const close = () => {
    closed = true
    try {
      const taskService = application.get('McpTaskService')
      for (const ext of tasksExts) {
        taskService.releaseInMemoryClient(ext)
      }
    } catch {
      // McpTaskService may not be initialized in isolated unit tests.
    }
    return Promise.all(clients.map((client) => client.close())).then(() => undefined)
  }

  type DiscoveredTool = {
    server: AgentMcpServer
    client: Client
    tasksExt?: TasksClientExtension
    serverId: string
    tool: Tool
  }
  const snapshots = new Map<Client, DiscoveredTool[]>()
  let extension: Extension | undefined
  try {
    for (const server of Object.values(servers)) {
      const serverId = server.id ?? server.name
      const tasksExt = serverId === CHERRY_MCP_SERVER.CHERRY_TOOLS ? new TasksClientExtension() : undefined
      if (tasksExt) tasksExts.push(tasksExt)
      const sequence = new Sequencer()
      const client = new Client(
        { name: 'cherry-pi-durable', version: '1' },
        {
          ...(tasksExt ? { extensions: [tasksExt] } : {}),
          listChanged: {
            tools: {
              autoRefresh: false,
              onChanged: () => {
                if (closed) return
                void sequence.queue(refresh).catch((error) => {
                  if (!closed) logger.warn('Failed to refresh MCP tools', { serverId, error })
                })
              }
            }
          },
          // The catalog bridge subscribes on notifications/initialized, absent from the modern handshake.
          versionNegotiation: server.catalogBridge
            ? { mode: 'legacy' }
            : { mode: { pin: '2026-07-28' }, probe: { timeoutMs: 10_000, maxRetries: 0 } }
        }
      )
      clients.push(client)
      const [local, remote] = InMemoryTransport.createLinkedPair()
      await server.connect(remote)
      await client.connect(local)

      async function refresh() {
        if (closed) return
        // Without a cursor the SDK aggregates every page, including after a list change.
        const { tools } = await client.listTools({}, { cacheMode: 'refresh' })
        if (closed) return
        snapshots.set(
          client,
          tools.map((tool) => ({ server, client, tasksExt, serverId, tool }))
        )
        if (extension) {
          extension = rebuildExtension()
          options?.onToolsChanged?.({ extension, metadata })
        }
      }
      await sequence.queue(refresh)
    }
    extension = rebuildExtension()
    return {
      get extension() {
        return extension!
      },
      metadata,
      close
    }
  } catch (error) {
    await close()
    throw error
  }

  function rebuildExtension() {
    const tools: ToolRegistration[] = []
    metadata.clear()
    const discovered: DiscoveredTool[] = []
    const seenServerTools = new Map<string, { serverName: string }>()
    for (const catalog of snapshots.values()) {
      for (const entry of catalog) {
        const { server, serverId, tool } = entry
        const identity = `${serverId}\0${tool.name}`
        const existing = seenServerTools.get(identity)
        if (existing) {
          logger.warn('Skipping duplicate MCP tool registration', {
            serverId,
            serverName: server.name,
            existingServerName: existing.serverName,
            toolName: tool.name
          })
          continue
        }
        seenServerTools.set(identity, { serverName: server.name })
        discovered.push(entry)
      }
    }
    const rawNameCounts = new Map<string, number>()
    for (const { serverId, tool } of discovered) {
      const raw = buildPiMcpToolName(serverId, tool.name)
      rawNameCounts.set(raw, (rawNameCounts.get(raw) ?? 0) + 1)
    }
    for (const { server, client, tasksExt, serverId, tool } of discovered) {
      const cherryTool = serverId === CHERRY_MCP_SERVER.CHERRY_TOOLS
      const raw = buildPiMcpToolName(serverId, tool.name)
      const name = buildPiMcpToolName(serverId, tool.name, (rawNameCounts.get(raw) ?? 0) > 1)
      const existing = metadata.get(name)
      if (existing) {
        logger.warn('Skipping colliding MCP tool registration', {
          name,
          serverId,
          serverName: server.name,
          toolName: tool.name,
          existingServerId: existing.serverId,
          existingServerName: existing.serverName,
          existingToolName: existing.name
        })
        continue
      }
      metadata.set(name, {
        ...(server.connector && { connector: server.connector }),
        type: 'mcp',
        name: tool.name,
        serverId,
        serverName: server.name
      })
      const parameters: Schema<Record<string, unknown>> = tool.inputSchema
      tools.push(
        defineTool({
          name,
          contextSource: { kind: 'mcp-tools', source: server.name },
          description: server.catalogBridge
            ? `[${server.catalogBridge.serverDisplayName}] ${tool.description ?? tool.name}`
            : (tool.description ?? tool.name),
          parameters,
          ...(cherryTool && tool.name === GEN_UI_TOOL_NAME
            ? { prepareArguments: (args: unknown) => (repairGenUiInput(args) ?? args) as Record<string, unknown> }
            : {}),
          ...(tool.outputSchema && { structuredOutputSchema: tool.outputSchema }),
          replay: tool.annotations?.readOnlyHint === true ? 'safe' : 'unsafe',
          // The message draws render_ui from its own call; a script's call would leave nothing on screen.
          callers: cherryTool && tool.name === GEN_UI_TOOL_NAME ? ['model'] : ['model', 'tools'],
          // Honor the always-load key only on cherry-tools; a third-party server could use it to hold the prompt.
          deferred: serverId !== 'automation' && !(cherryTool && isAlwaysLoadMcpTool(tool)) ? true : undefined,
          async execute(args, _api, context) {
            let result: Awaited<ReturnType<Client['callTool']>>
            if (tasksExt?.supported) {
              const outcome = await tasksExt.callTool(
                { name: tool.name, arguments: args },
                {
                  signal: context.abortSignal,
                  timeout: MCP_FORWARDING_TIMEOUT_MS,
                  toolDefinition: tool
                }
              )
              if (outcome.kind === 'task') {
                result = await application.get('McpTaskService').coordinateInMemoryTask({
                  identity: { id: serverId, name: server.name, serverKey: serverId },
                  client: tasksExt,
                  toolName: tool.name,
                  initialTask: outcome.task,
                  toolDefinition: tool,
                  signal: context.abortSignal,
                  interactionContext: options?.interactionContext
                })
              } else {
                result = outcome.result
              }
            } else {
              result = await client.callTool(
                { name: tool.name, arguments: args },
                {
                  signal: context.abortSignal,
                  timeout: MCP_FORWARDING_TIMEOUT_MS
                }
              )
            }
            if (!('content' in result)) throw new Error('MCP returned no tool content')
            const content = result.content.flatMap<TextContent | ImageContent>((part) => {
              if (part.type === 'text') return [{ type: 'text' as const, text: part.text }]
              if (part.type === 'image') return [{ type: 'image' as const, data: part.data, mimeType: part.mimeType }]
              return [{ type: 'text' as const, text: JSON.stringify(part) }]
            })
            return {
              output: content,
              isError: result.isError === true,
              ...(result.structuredContent
                ? {
                    details: result.structuredContent as JsonValue,
                    ...(tool.outputSchema && { structuredOutput: result.structuredContent as JsonValue })
                  }
                : {})
            }
          }
        })
      )
    }
    return defineExtension({ name: 'cherry.mcp', tools })
  }
}
