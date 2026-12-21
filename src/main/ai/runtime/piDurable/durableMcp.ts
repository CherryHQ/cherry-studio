import type { JsonValue } from '@earendil-works/chord/json'
import type { TextContent, ImageContent } from '@earendil-works/pi-ai'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import type { Schema } from '@earendil-works/pi-schema'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { omit } from 'es-toolkit'
import * as z from 'zod'

import { application } from '@application'
import { repairGenUiInput } from '@cherrystudio/gen-ui-protocol'
import { loggerService } from '@logger'
import { coordinatorArtifactsSchema, declarationInputId } from '@main/ai/agentSession/coordinatorDeliverables'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import { TasksClientExtension } from '@main/ai/mcp/extensions/tasks'
import { MCP_FORWARDING_TIMEOUT_MS } from '@main/ai/mcp/mcpRequestOptions'
import { isAlwaysLoadMcpTool } from '@main/ai/mcp/mcpToolLoading'
import { CHERRY_MCP_SERVER } from '@main/ai/toolApproval/builtinToolPolicy'
import { GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { SAVE_ATTACHMENT_TOOL_NAME } from '@main/ai/tools/saveAttachment'
import { READ_FILE_TOOL_NAME, REPORT_ARTIFACTS_TOOL_NAME, TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { isKnownNavigationPath } from '@shared/utils/navigationPath'

import type { AgentMcpServer } from '../agentMcpServers'
import { createDurableCoordinatorMcpAuthority, type DurableCoordinatorMcpHost } from './durableCoordinatorMcp'
import { runWithCoordinatorToolScope } from './durableCoordinatorToolScope'
import { buildPiMcpToolName } from './piMcpExtension'

const logger = loggerService.withContext('DurableMcp')

/** Native Durable tools retain replay policy; MCP remains a desktop transport. */
export async function createDurableMcp(
  servers: Record<string, AgentMcpServer>,
  options?: {
    interactionContext?: McpInteractionContext
    reservedToolNames?: ReadonlySet<string>
    coordinator?: DurableCoordinatorMcpHost
  }
) {
  const native = await import('@earendil-works/pi-durable')
  const { defineTool, defineExtension } = native
  const coordinator = options?.coordinator && createDurableCoordinatorMcpAuthority(native, options.coordinator)
  const deliveryTools = new Set<string>()
  const declarationTools = new Set<string>()
  const clients: Client[] = []
  const tasksExts: TasksClientExtension[] = []
  const metadata = new Map<
    string,
    { type: 'mcp'; name: string; serverId: string; serverName: string; connector?: AgentMcpServer['connector'] }
  >()
  const close = () => {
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
    for (const server of Object.values(servers)) {
      const serverId = server.id ?? server.name
      const tasksExt = serverId === CHERRY_MCP_SERVER.CHERRY_TOOLS ? new TasksClientExtension() : undefined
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
    for (const { serverId, tool } of discovered) {
      const raw = buildPiMcpToolName(serverId, tool.name)
      rawNameCounts.set(raw, (rawNameCounts.get(raw) ?? 0) + 1)
    }
    for (const { server, client, tasksExt, serverId, tool } of discovered) {
      const cherryTool = serverId === CHERRY_MCP_SERVER.CHERRY_TOOLS
      const raw = buildPiMcpToolName(serverId, tool.name)
      const name = buildPiMcpToolName(
        serverId,
        tool.name,
        (rawNameCounts.get(raw) ?? 0) > 1 || options?.reservedToolNames?.has(raw) === true
      )
      if (options?.reservedToolNames?.has(name)) {
        logger.warn('Skipping MCP tool with a reserved native tool name', { name, serverId, toolName: tool.name })
        continue
      }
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
      const builtinCherry =
        server.id === undefined && server.name === CHERRY_MCP_SERVER.CHERRY_TOOLS && servers[server.name] === server
      const builtinFiles =
        server.id === undefined && server.name === CHERRY_MCP_SERVER.ASSISTANT_FILES && servers[server.name] === server
      const report = builtinCherry && tool.name === REPORT_ARTIFACTS_TOOL_NAME
      const navigate =
        server.id === undefined &&
        server.name === CHERRY_MCP_SERVER.ASSISTANT &&
        servers[server.name] === server &&
        tool.name === 'navigate'
      const declaration =
        options?.coordinator?.coordinatorRoot &&
        (report || navigate || (builtinCherry && tool.name === GEN_UI_TOOL_NAME))
      if (declaration) declarationTools.add(name)
      const attachment = builtinFiles && (tool.name === READ_FILE_TOOL_NAME || tool.name === SAVE_ATTACHMENT_TOOL_NAME)
      if (report || attachment || (builtinCherry && tool.name === TO_MARKDOWN_TOOL_NAME)) deliveryTools.add(name)
      metadata.set(name, {
        ...(server.connector && { connector: server.connector }),
        type: 'mcp',
        name: tool.name,
        serverId,
        serverName: server.name
      })
      const parameters: Schema<Record<string, unknown>> = !declaration
        ? tool.inputSchema
        : report
          ? (z.toJSONSchema(coordinatorArtifactsSchema, { target: 'draft-7' }) as Schema<Record<string, unknown>>)
          : {
              ...tool.inputSchema,
              properties: {
                ...tool.inputSchema.properties,
                input_id: z.toJSONSchema(declarationInputId, { target: 'draft-7' })
              }
            }

      tools.push(
        defineTool({
          name,
          contextSource: { kind: 'mcp-tools', source: server.name },
          description:
            declaration && report
              ? 'Deliver finished workspace files or verified results from list_work. On a project assignment, this stages workspace files privately for reply.'
              : (tool.description ?? tool.name),
          parameters,
          ...(cherryTool && tool.name === GEN_UI_TOOL_NAME
            ? {
                prepareArguments: (args: unknown) => {
                  if (declaration && args && typeof args === 'object' && 'input_id' in args) {
                    const fixed = repairGenUiInput(omit(args, ['input_id']))
                    if (fixed) return { ...fixed, input_id: args.input_id }
                  }
                  return (repairGenUiInput(args) ?? args) as Record<string, unknown>
                }
              }
            : {}),
          ...(tool.outputSchema && { structuredOutputSchema: tool.outputSchema }),
          replay: tool.annotations?.readOnlyHint === true ? 'safe' : 'unsafe',
          // The message draws render_ui from its own call; a script's call would leave nothing on screen.
          callers: declaration || (cherryTool && tool.name === GEN_UI_TOOL_NAME) ? ['model'] : ['model', 'tools'],
          // Honor the always-load key only on cherry-tools; a third-party server could use it to hold the prompt.
          deferred: serverId !== 'automation' && !(cherryTool && isAlwaysLoadMcpTool(tool)) ? true : undefined,
          async execute(args, api, context) {
            if (declaration && coordinator) {
              const view = async () => {
                if (navigate) {
                  const path = args.path
                  if (typeof path !== 'string' || !isKnownNavigationPath(path.startsWith('/') ? path : '/' + path))
                    return { text: 'This route is unavailable in Personal Assistant.', isError: true }
                }
                const result = await client.callTool(
                  { name: tool.name, arguments: omit(args, ['input_id']) },
                  { signal: context.abortSignal, timeout: MCP_FORWARDING_TIMEOUT_MS }
                )
                if (!('content' in result) || result.content[0]?.type !== 'text')
                  throw new Error('MCP returned no view')
                return { text: result.content[0].text, isError: result.isError === true }
              }
              return coordinator.declare(name, args, api, context, report ? undefined : view)
            }
            const scope =
              deliveryTools.has(name) && coordinator && (await coordinator.mcpScope(name, api, context, attachment))
            if (coordinator && scope && report)
              return runWithCoordinatorToolScope(scope, () => coordinator.reportArtifacts(args, context))
            let result: Awaited<ReturnType<Client['callTool']>>
            if (scope) {
              result = await runWithCoordinatorToolScope(scope, () =>
                client.callTool(
                  { name: tool.name, arguments: args },
                  { signal: context.abortSignal, timeout: MCP_FORWARDING_TIMEOUT_MS }
                )
              )
              if (!scope.isCurrent()) throw new Error('This delivery is unavailable to the current tool call.')
            } else if (tasksExt?.supported) {
              const outcome = await tasksExt.callToolOrTask(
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
    const extension = defineExtension({
      name: 'cherry.mcp',
      tools,
      ...(coordinator && {
        hooks: [
          native.hook(native.ToolTask, {
            beforeTool: (call, api, context) =>
              deliveryTools.has(call.name) || declarationTools.has(call.name)
                ? coordinator.beforeTool(call, api, context, declarationTools.has(call.name))
                : undefined
          })
        ]
      })
    })
    return { extension, metadata, close }
  } catch (error) {
    await close()
    throw error
  }
}
