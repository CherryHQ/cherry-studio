import type { JsonValue } from '@earendil-works/chord/json'
import type { TextContent, ImageContent } from '@earendil-works/pi-ai'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import type { Schema } from '@earendil-works/pi-schema'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'

import { application } from '@application'
import { repairGenUiInput } from '@cherrystudio/gen-ui-protocol'
import { loggerService } from '@logger'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import { TasksClientExtension } from '@main/ai/mcp/extensions/tasks'
import { MCP_FORWARDING_TIMEOUT_MS } from '@main/ai/mcp/mcpRequestOptions'
import { isAlwaysLoadMcpTool } from '@main/ai/mcp/mcpToolLoading'
import { consumePiDispatch } from '@main/ai/toolApproval/piToolGate'
import { GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { CHERRY_MCP_SERVER, isCherryMcpServer } from '@shared/ai/tools/cherryToolIdentity'
import { mcpToolTitle } from '@shared/utils/mcp'

import type { AgentMcpServer } from '../agentMcpServers'
import { buildPiMcpToolName } from './piMcpExtension'

const logger = loggerService.withContext('DurableMcp')

/** Native Durable tools retain replay policy; MCP remains a desktop transport. */
export async function createDurableMcp(
  servers: Record<string, AgentMcpServer>,
  options?: { interactionContext?: McpInteractionContext }
) {
  const { defineTool, defineExtension } = await import('@earendil-works/pi-durable')
  const clients: Client[] = []
  const tasksExts: TasksClientExtension[] = []
  const metadata = new Map<
    string,
    {
      type: 'mcp'
      title?: string
      name: string
      serverId: string
      serverName: string
      connector?: AgentMcpServer['connector']
    }
  >()
  const close = () => {
    try {
      for (const ext of tasksExts) {
        application.get('McpTaskService').releaseInMemoryClient(ext)
      }
    } catch {
      // McpTaskService may not be initialized in isolated unit tests.
    }
    return Promise.all(clients.map((client) => client.close())).then(() => undefined)
  }
  const tools: ToolRegistration[] = []
  try {
    type DiscoveredTool = {
      server: AgentMcpServer
      client: Client
      tasksExt?: TasksClientExtension
      serverId: string
      tool: Awaited<ReturnType<Client['listTools']>>['tools'][number]
    }
    const discovered: DiscoveredTool[] = []
    const seenServerTools = new Map<string, { serverName: string }>()
    const TASK_CAPABLE_SERVERS = new Set<string>([
      CHERRY_MCP_SERVER.WORKSPACE,
      CHERRY_MCP_SERVER.FILES,
      CHERRY_MCP_SERVER.IMAGE_GENERATION
    ])
    for (const server of Object.values(servers)) {
      if (!server) continue
      const serverId = server.id ?? server.name
      const tasksExt = TASK_CAPABLE_SERVERS.has(serverId) ? new TasksClientExtension() : undefined
      if (tasksExt) tasksExts.push(tasksExt)
      const client = new Client(
        { name: 'cherry-pi-durable', version: '1' },
        {
          ...(tasksExt ? { extensions: [tasksExt] } : {}),
          versionNegotiation: { mode: { pin: '2026-07-28' }, probe: { timeoutMs: 10_000, maxRetries: 0 } }
        }
      )
      clients.push(client)
      const [local, remote] = InMemoryTransport.createLinkedPair()
      await server.connect(remote)
      await client.connect(local)
      const catalog: Awaited<ReturnType<Client['listTools']>>['tools'] = []
      let cursor: string | undefined
      do {
        const page = await client.listTools(cursor ? { cursor } : {})
        catalog.push(...page.tools)
        cursor = page.nextCursor
      } while (cursor)
      for (const tool of catalog) {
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
        discovered.push({ server, client, tasksExt, serverId, tool })
      }
    }
    const rawNameCounts = new Map<string, number>()
    for (const { server, serverId, tool } of discovered) {
      const raw = buildPiMcpToolName(server.name, tool.name, false, serverId)
      rawNameCounts.set(raw, (rawNameCounts.get(raw) ?? 0) + 1)
    }
    for (const { server, client, tasksExt, serverId, tool } of discovered) {
      const cherryBuiltin = isCherryMcpServer(serverId)
      const isGenUi = serverId === CHERRY_MCP_SERVER.GEN_UI && tool.name === GEN_UI_TOOL_NAME
      const raw = buildPiMcpToolName(server.name, tool.name, false, serverId)
      const name = buildPiMcpToolName(server.name, tool.name, (rawNameCounts.get(raw) ?? 0) > 1, serverId)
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
      const target = Object.freeze({
        title: mcpToolTitle(tool),
        ...(server.connector && { connector: server.connector }),
        type: 'mcp' as const,
        name: tool.name,
        serverId,
        serverName: server.name
      })
      metadata.set(name, target)
      const parameters: Schema<Record<string, unknown>> = tool.inputSchema
      tools.push(
        defineTool({
          name,
          contextSource: { kind: 'mcp-tools', source: server.name },
          description: tool.description ?? tool.name,
          parameters,
          ...(isGenUi
            ? { prepareArguments: (args: unknown) => (repairGenUiInput(args) ?? args) as Record<string, unknown> }
            : {}),
          ...(tool.outputSchema && { structuredOutputSchema: tool.outputSchema }),
          replay: tool.annotations?.readOnlyHint === true ? 'safe' : 'unsafe',
          /**
           * @quirk pi-durable-tool-search-callers: Register MCP tools with callers: ['model', 'tools'] and deferred: true | undefined (never false)
           * @why Pi Durable native tool_search only discovers model-callable deferred tools, and its installed SDK type accepts only deferred: true or undefined
           * @revisit Re-evaluate if Pi Durable SDK accepts explicit deferred: false or expands tool_search caller filtering
           */
          // The message draws render_ui from its own call; a script's call would leave nothing on screen.
          callers: isGenUi ? ['model'] : ['model', 'tools'],
          // Honor the always-load key only on Cherry built-in servers; a third-party server could use it to hold the prompt.
          deferred: serverId !== 'automation' && !(cherryBuiltin && isAlwaysLoadMcpTool(tool)) ? true : undefined,
          async execute(input, api, context) {
            const args = await consumePiDispatch(target, api, input, context.abortSignal)
            context.abortSignal?.throwIfAborted()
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
    return { extension: defineExtension({ name: 'cherry.mcp', tools }), metadata, close }
  } catch (error) {
    await close()
    throw error
  }
}
