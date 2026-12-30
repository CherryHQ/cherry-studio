import type { JsonValue } from '@earendil-works/chord/json'
import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import type { Extension, ToolNamespace, ToolRegistration } from '@earendil-works/pi-durable'
import type { Schema } from '@earendil-works/pi-schema'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'

import { application } from '@application'
import { repairGenUiInput } from '@cherrystudio/gen-ui-protocol'
import { loggerService } from '@logger'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import { TasksClientExtension } from '@main/ai/mcp/extensions/tasks'
import { MCP_FORWARDING_TIMEOUT_MS } from '@main/ai/mcp/mcpRequestOptions'
import { isAlwaysLoadMcpTool } from '@main/ai/mcp/mcpToolLoading'
import { extractGeneratedImagesMeta } from '@main/ai/mcp/servers/registerImageGenerationTools'
import { consumePiDispatch } from '@main/ai/toolApproval/piToolGate'
import { GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER, type CherryMcpServerId, isCherryMcpServer } from '@shared/ai/tools/cherryToolIdentity'
import { mcpToolTitle } from '@shared/utils/mcp'

import type { AgentMcpServer } from '../agentMcpServers'
import { buildPiMcpNamespace, buildPiMcpToolName } from './piMcpExtension'

const logger = loggerService.withContext('DurableMcp')

export type DurableMcpToolMetadata = Readonly<{
  type: 'mcp'
  title?: string
  name: string
  serverId: string
  serverName: string
  connector?: AgentMcpServer['connector']
}>

export interface CreateDurableMcpOptions {
  interactionContext?: McpInteractionContext
  /** External MCP server IDs whose initial catalog warm has not yet settled. */
  pendingServerIds?: ReadonlySet<string>
  /** Single-flighted warm promises for external servers so failed/empty connects clear `pending`. */
  warmPromises?: ReadonlyMap<string, Promise<void>>
  /** Filter late-arriving tools against active disabled-tool policy before registering them. */
  shouldHideDynamicTool?: (name: string, target: DurableMcpToolMetadata) => boolean
  /** Called whenever the `cherry.mcp` extension updates (tools arrive/change or `pending` clears). */
  onUpdate?: (extension: Extension) => void
}

type ListedMcpTool = Awaited<ReturnType<Client['listTools']>>['tools'][number]

interface MountedServerEntry {
  server: AgentMcpServer
  serverId: string
  cherryBuiltin: boolean
  namespaceName?: string
  client: Client
  tasksExt?: TasksClientExtension
  tools: ListedMcpTool[]
  toolsFingerprint: string
  registeredNames: Set<string>
  toolRegistrations: ToolRegistration[]
}

const TASK_CAPABLE_SERVER_IDS: readonly CherryMcpServerId[] = [
  CHERRY_MCP_SERVER.WORKSPACE,
  CHERRY_MCP_SERVER.FILES,
  CHERRY_MCP_SERVER.IMAGE_GENERATION
]
const TASK_CAPABLE_SERVERS = new Set<string>(TASK_CAPABLE_SERVER_IDS)

async function listAllTools(client: Client): Promise<ListedMcpTool[]> {
  const catalog: ListedMcpTool[] = []
  let cursor: string | undefined
  do {
    const page = await client.listTools(cursor ? { cursor } : {})
    catalog.push(...page.tools)
    cursor = page.nextCursor
  } while (cursor)
  return catalog
}

function sameTarget(left: DurableMcpToolMetadata, right: DurableMcpToolMetadata): boolean {
  return (
    left.name === right.name &&
    left.serverId === right.serverId &&
    left.serverName === right.serverName &&
    left.title === right.title &&
    left.connector === right.connector
  )
}

function describeNamespace(entries: readonly MountedServerEntry[]): string {
  const parts: string[] = []
  const seen = new Set<string>()
  for (const { server } of entries) {
    const label = server.displayName?.trim() || server.name
    const summary = server.description?.trim() ? `${label}: ${server.description.trim()}` : label
    if (seen.has(summary)) continue
    seen.add(summary)
    parts.push(summary)
  }
  return parts.join('; ')
}

/** Native Durable tools retain replay policy; MCP remains a desktop transport. */
export async function createDurableMcp(servers: Record<string, AgentMcpServer>, options?: CreateDurableMcpOptions) {
  const { defineTool, defineExtension } = await import('@earendil-works/pi-durable')
  const clients: Client[] = []
  const tasksExts: TasksClientExtension[] = []
  const metadata = new Map<string, DurableMcpToolMetadata>()
  let closed = false
  let toolsCacheSubscription: { dispose(): void } | undefined

  const close = () => {
    closed = true
    toolsCacheSubscription?.dispose()
    toolsCacheSubscription = undefined
    try {
      for (const ext of tasksExts) {
        application.get('McpTaskService').releaseInMemoryClient(ext)
      }
    } catch {
      // McpTaskService may not be initialized in isolated unit tests.
    }
    return Promise.all(clients.map((client) => client.close())).then(() => undefined)
  }

  try {
    const mountedServers = Object.values(servers).filter((server): server is AgentMcpServer => Boolean(server))

    // Pre-compute sanitized server-prefix collisions across all mounted servers so late-arriving
    // pending servers can never rename tools already registered by another server.
    const sanitizedServerIdCounts = new Map<string, number>()
    const seenServerIds = new Set<string>()
    for (const server of mountedServers) {
      const serverId = server.id ?? server.name
      if (seenServerIds.has(serverId)) continue
      seenServerIds.add(serverId)
      const ns = buildPiMcpNamespace(serverId)
      sanitizedServerIdCounts.set(ns, (sanitizedServerIdCounts.get(ns) ?? 0) + 1)
    }

    const entries: MountedServerEntry[] = await Promise.all(
      mountedServers.map(async (server) => {
        const serverId = server.id ?? server.name
        const cherryBuiltin = isCherryMcpServer(serverId)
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
        const tools = await listAllTools(client)
        return {
          server,
          serverId,
          cherryBuiltin,
          ...(cherryBuiltin ? {} : { namespaceName: buildPiMcpNamespace(serverId) }),
          client,
          tasksExt,
          tools,
          toolsFingerprint: JSON.stringify(tools),
          registeredNames: new Set<string>(),
          toolRegistrations: []
        }
      })
    )

    const entriesByServerId = new Map<string, MountedServerEntry[]>()
    for (const entry of entries) {
      const list = entriesByServerId.get(entry.serverId)
      if (list) list.push(entry)
      else entriesByServerId.set(entry.serverId, [entry])
    }

    const pending = new Set<string>()
    for (const serverId of options?.pendingServerIds ?? []) {
      const matched = entriesByServerId.get(serverId)
      if (!matched || matched.every((entry) => entry.cherryBuiltin || entry.tools.length > 0)) continue
      pending.add(serverId)
    }

    const buildNamespaces = (): { list: ToolNamespace[]; byName: Map<string, ToolNamespace> } => {
      const grouped = new Map<string, MountedServerEntry[]>()
      for (const entry of entries) {
        if (!entry.namespaceName) continue
        const group = grouped.get(entry.namespaceName)
        if (group) group.push(entry)
        else grouped.set(entry.namespaceName, [entry])
      }
      const list: ToolNamespace[] = []
      const byName = new Map<string, ToolNamespace>()
      for (const [name, group] of grouped) {
        const isPending = group.some((entry) => pending.has(entry.serverId))
        const ns: ToolNamespace = {
          name,
          description: describeNamespace(group),
          ...(isPending ? { pending: true } : {})
        }
        list.push(ns)
        byName.set(name, ns)
      }
      return { list, byName }
    }

    const buildToolsForServer = (
      serverId: string,
      namespaceByName: ReadonlyMap<string, ToolNamespace>,
      isDynamic: boolean
    ) => {
      const group = entriesByServerId.get(serverId) ?? []
      const serverCollides = (sanitizedServerIdCounts.get(buildPiMcpNamespace(serverId)) ?? 0) > 1
      const deduped: Array<{ entry: MountedServerEntry; tool: ListedMcpTool }> = []
      const seenTools = new Map<string, { serverName: string }>()
      for (const entry of group) {
        for (const tool of entry.tools) {
          const existing = seenTools.get(tool.name)
          if (existing) {
            logger.warn('Skipping duplicate MCP tool registration', {
              serverId,
              serverName: entry.server.name,
              existingServerName: existing.serverName,
              toolName: tool.name
            })
            continue
          }
          seenTools.set(tool.name, { serverName: entry.server.name })
          deduped.push({ entry, tool })
        }
      }

      const rawNameCounts = new Map<string, number>()
      for (const { tool } of deduped) {
        const raw = buildPiMcpToolName(serverId, tool.name)
        rawNameCounts.set(raw, (rawNameCounts.get(raw) ?? 0) + 1)
      }

      const previousTargets = new Map<string, DurableMcpToolMetadata>()
      for (const entry of group) {
        for (const oldName of entry.registeredNames) {
          const prev = metadata.get(oldName)
          if (prev?.serverId === serverId) {
            previousTargets.set(oldName, prev)
            metadata.delete(oldName)
          }
        }
        entry.registeredNames.clear()
        entry.toolRegistrations = []
      }

      for (const { entry, tool } of deduped) {
        const { server, client, tasksExt, cherryBuiltin, namespaceName } = entry
        const isGenUi = serverId === CHERRY_MCP_SERVER.GEN_UI && tool.name === GEN_UI_TOOL_NAME
        const raw = buildPiMcpToolName(serverId, tool.name)
        const name = buildPiMcpToolName(serverId, tool.name, serverCollides || (rawNameCounts.get(raw) ?? 0) > 1)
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
        const candidate: DurableMcpToolMetadata = Object.freeze({
          title: mcpToolTitle(tool),
          ...(server.connector && { connector: server.connector }),
          type: 'mcp' as const,
          name: tool.name,
          serverId,
          serverName: server.name
        })
        const prev = previousTargets.get(name)
        const target = prev && sameTarget(prev, candidate) ? prev : candidate
        // Keep full catalog identities in metadata for policy resolution (e.g. legacy-dsh: exclusions).
        metadata.set(name, target)
        entry.registeredNames.add(name)
        if (isDynamic && options?.shouldHideDynamicTool?.(name, target)) continue
        const parameters: Schema<Record<string, unknown>> = tool.inputSchema
        const toolNamespace =
          namespaceName && name.startsWith(`${namespaceName}__`) ? namespaceByName.get(namespaceName) : undefined
        entry.toolRegistrations.push(
          defineTool({
            name,
            ...(toolNamespace ? { namespace: toolNamespace } : {}),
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
              // Codemode nested calls have a 64 KiB cap; strip base64 images and keep FileEntry IDs in details.
              const nestedGeneratedImages =
                api.caller === 'tools' &&
                serverId === CHERRY_MCP_SERVER.IMAGE_GENERATION &&
                tool.name === GENERATE_IMAGE_TOOL_NAME &&
                result.isError !== true
                  ? extractGeneratedImagesMeta(result._meta)
                  : undefined
              const content = result.content.flatMap<TextContent | ImageContent>((part) => {
                if (part.type === 'text') return [{ type: 'text' as const, text: part.text }]
                if (part.type === 'image') {
                  return nestedGeneratedImages
                    ? []
                    : [{ type: 'image' as const, data: part.data, mimeType: part.mimeType }]
                }
                return [{ type: 'text' as const, text: JSON.stringify(part) }]
              })
              const details = nestedGeneratedImages
                ? ({ generatedImages: nestedGeneratedImages } as JsonValue)
                : result.structuredContent
                  ? (result.structuredContent as JsonValue)
                  : undefined
              return {
                output: content,
                isError: result.isError === true,
                ...(details !== undefined ? { details } : {}),
                ...(result.structuredContent && tool.outputSchema
                  ? { structuredOutput: result.structuredContent as JsonValue }
                  : {})
              }
            }
          })
        )
      }
    }

    const initialNamespaces = buildNamespaces()
    for (const serverId of entriesByServerId.keys()) {
      buildToolsForServer(serverId, initialNamespaces.byName, false)
    }

    let currentNamespaces = initialNamespaces.list
    const composeExtension = (namespaces: readonly ToolNamespace[]): Extension =>
      defineExtension({
        name: 'cherry.mcp',
        ...(namespaces.length > 0 ? { namespaces } : {}),
        tools: entries.flatMap((entry) => entry.toolRegistrations)
      })
    let currentExtension = composeExtension(currentNamespaces)

    let refreshChain: Promise<void> = Promise.resolve()
    const refreshServer = async (serverId: string, clearPending: boolean) => {
      if (closed) return
      const group = entriesByServerId.get(serverId)
      if (!group || group.every((entry) => entry.cherryBuiltin)) return

      let toolsChanged = false
      let anyTools = false
      for (const entry of group) {
        if (entry.cherryBuiltin) continue
        try {
          const nextTools = await listAllTools(entry.client)
          if (closed) return
          if (nextTools.length > 0) anyTools = true
          const nextFingerprint = JSON.stringify(nextTools)
          if (nextFingerprint !== entry.toolsFingerprint) {
            entry.tools = nextTools
            entry.toolsFingerprint = nextFingerprint
            toolsChanged = true
          }
        } catch (error) {
          if (closed) return
          logger.warn('Failed to refresh durable MCP tools for server', { serverId, error })
        }
      }

      const wasPending = pending.has(serverId)
      if (wasPending && (clearPending || anyTools)) pending.delete(serverId)
      const pendingChanged = wasPending !== pending.has(serverId)

      if (!toolsChanged && !pendingChanged) return

      const nextNamespaces = buildNamespaces()
      if (toolsChanged) buildToolsForServer(serverId, nextNamespaces.byName, true)
      currentNamespaces = nextNamespaces.list
      currentExtension = composeExtension(currentNamespaces)
      if (!closed) options?.onUpdate?.(currentExtension)
    }

    const scheduleRefresh = (serverId: string, clearPending: boolean): Promise<void> => {
      const run = refreshChain.then(() => refreshServer(serverId, clearPending))
      refreshChain = run.catch((error) => {
        logger.warn('Failed to publish durable MCP update', { serverId, error })
      })
      return run
    }

    const hasExternalServers = entries.some((entry) => !entry.cherryBuiltin)
    if (hasExternalServers) {
      try {
        const catalog = application.get('McpCatalogService')
        if (typeof catalog.onToolsCacheUpdated === 'function') {
          toolsCacheSubscription = catalog.onToolsCacheUpdated(({ serverId }) => {
            if (!entriesByServerId.has(serverId)) return
            void scheduleRefresh(serverId, true)
          })
        }
      } catch {
        // McpCatalogService may not be initialized in isolated unit tests.
      }
    }

    for (const serverId of pending) {
      const warm = options?.warmPromises?.get(serverId)
      if (warm) {
        void warm.finally(() => {
          void scheduleRefresh(serverId, true)
        })
      }
    }

    const syncExternalServers = async () => {
      for (const [serverId, group] of entriesByServerId) {
        if (group.every((entry) => entry.cherryBuiltin)) continue
        await scheduleRefresh(serverId, false)
      }
    }

    return {
      get extension() {
        return currentExtension
      },
      metadata,
      getPendingNamespaces: () => currentNamespaces.filter((namespace) => namespace.pending === true),
      syncExternalServers,
      close
    }
  } catch (error) {
    await close()
    throw error
  }
}
