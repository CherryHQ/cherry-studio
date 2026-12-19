import type { CallToolResult } from '@modelcontextprotocol/client'
import { type JSONSchema7, type Tool } from 'ai'

import { application } from '@application'
import { loggerService } from '@logger'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import { registerMcpToolResources } from '@main/ai/messages/mcpToolResources'
import { chatMcpDecision, checkChatMcpCall, externalToolAccess } from '@main/ai/toolApproval/mcpAccess'
import { mcpServerService } from '@main/data/services/McpServerService'
import { resolveMcpConnector } from '@shared/ai/tools/mcpConnector'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { McpTool } from '@shared/types/mcp'
import type { McpAppReference } from '@shared/types/mcpApp'
import { mcpToolTitle } from '@shared/utils/mcp'

import { getRequestContext } from '../context'
import { createMcpInputSchema } from '../mcpSchema'
import { registry, type ToolRegistry } from '../registry'
import type { ToolEntry } from '../types'
import { mcpResultToModelOutput, mcpResultToTextSummary } from './utils'

const logger = loggerService.withContext('mcpTools')

const namespaceForServer = (serverId: string) => `mcp:${serverId}`

function resolveActiveServerById(serverId: string): McpServer | undefined {
  // Direct point lookup instead of listing every active server on each tool call.
  let server: McpServer | undefined
  try {
    server = mcpServerService.getById(serverId)
  } catch {
    server = undefined
  }
  return server?.isActive && server.id === serverId ? server : undefined
}

function interactionContext(options: Parameters<NonNullable<Tool['execute']>>[1]): McpInteractionContext | undefined {
  const request = getRequestContext(options)
  if (!request?.windowId || !request.topicId) return undefined

  return {
    windowId: request.windowId,
    topicId: request.topicId,
    model: request.model,
    roots: request.roots
  }
}

/** Build the AI SDK Tool wrapper around a single McpTool. */
function createMcpTool(mcpTool: McpTool, needsApproval: boolean, server: McpServer): Tool {
  const connector = resolveMcpConnector(server)
  const metadata = {
    title: mcpToolTitle(mcpTool),
    description: mcpTool.description,
    name: mcpTool.name,
    serverId: mcpTool.serverId,
    serverName: mcpTool.serverName,
    ...(connector && { connector }),
    type: 'mcp' as const
  }
  return {
    type: 'function',
    description: mcpTool.description || mcpTool.name,
    metadata: { cherry: { tool: metadata } },
    inputSchema: createMcpInputSchema(mcpTool.inputSchema as JSONSchema7),
    needsApproval: async () => {
      const live = resolveActiveServerById(mcpTool.serverId)
      return !live || chatMcpDecision(externalToolAccess(live, mcpTool)) !== 'allow'
    },
    execute: async (args: Record<string, unknown>, options) => {
      const { toolCallId, abortSignal } = options
      const server = resolveActiveServerById(mcpTool.serverId)
      if (!server) {
        throw new Error(`MCP server ${mcpTool.serverId} is not active or no longer registered`)
      }
      checkChatMcpCall(externalToolAccess(server, mcpTool), needsApproval)
      let appReference: McpAppReference | undefined
      const result: CallToolResult = await application.get('McpRuntimeService').callTool({
        serverId: server.id,
        name: mcpTool.name,
        args,
        audience: 'model',
        onAppResult: (reference) => {
          appReference = reference
        },
        callId: toolCallId,
        // Isolation scope for abort-by-id: provider call ids (e.g. "call_0") can collide
        // across topics, and the renderer's abort presents the same topicId.
        scope: getRequestContext(options)?.topicId,
        signal: abortSignal,
        interactionContext: interactionContext(options)
      })

      if (result.isError) {
        throw new Error(mcpResultToTextSummary(result) || 'MCP tool call failed')
      }

      const resources = getRequestContext(options)?.mcpToolResources
      if (resources) registerMcpToolResources(resources, result, metadata)

      // Full CallToolResult for the renderer's ToolUIPart (multimodal
      // parts intact); `toModelOutput` below produces the model's view.
      return {
        ...result,
        metadata: appReference ? { ...metadata, app: appReference, appInput: args } : metadata
      }
    },
    toModelOutput({ output }) {
      // Model and wire capabilities are applied by the request's media routing.
      return mcpResultToModelOutput(output as CallToolResult, mcpTool.serverId)
    }
  }
}

function toEntry(mcpTool: McpTool, server: McpServer): ToolEntry | undefined {
  // The SDK only prompts for inline tools. A deferred call would skip its approval card.
  const decision = chatMcpDecision(externalToolAccess(server, mcpTool))
  if (decision === 'block') return undefined
  const needsApproval = decision === 'ask'
  return {
    name: mcpTool.id,
    namespace: namespaceForServer(server.id),
    namespaceLabel: `mcp:${server.name}`,
    description: mcpTool.description || mcpTool.name,
    defer: needsApproval ? 'never' : 'auto',
    tool: createMcpTool(mcpTool, needsApproval, server),
    applies: (scope) => scope.mcpToolIds.has(mcpTool.id)
  }
}

export interface SyncMcpToolsToRegistryOptions {
  /**
   * Restrict registration to exact selected tool ids. Ownership is resolved
   * from each active server's cache-only catalog; stale-server cleanup still
   * runs globally. Omit for full reconcile (bootstrap / admin).
   */
  readonly selectedToolIds?: ReadonlySet<string>
}

/**
 * Reconcile the registry against the live server snapshot. Adds new
 * tools, replaces existing (so schema changes take effect), drops
 * deactivated — covers server uninstall and `tools/list_changed`
 * without subscribing to events.
 */
export async function syncMcpToolsToRegistry(
  reg: ToolRegistry = registry,
  opts: SyncMcpToolsToRegistryOptions = {}
): Promise<void> {
  const { items: activeServers } = mcpServerService.list({ isActive: true })
  const selectedToolIds = opts.selectedToolIds
  const targetNamespaces = new Set<string>()
  const activeNamespaces = new Set(activeServers.map((server) => namespaceForServer(server.id)))
  // Only namespaces whose `listTools` actually succeeded. A transient connection drop
  // must NOT evict a still-active server's previously-registered tools — without this
  // guard the eviction loop below sees every prior tool as `missing` and deregisters them.
  const refreshedNamespaces = new Set<string>()
  const freshNames = new Set<string>()

  if (selectedToolIds) {
    for (const entry of reg.getAll()) {
      if (selectedToolIds.has(entry.name) && entry.namespace.startsWith('mcp:')) {
        targetNamespaces.add(entry.namespace)
      }
    }
  }

  for (const server of activeServers) {
    // Every selection is accounted for, so no later server can own one — skip the
    // remaining catalog reads (and leave their namespaces out of the eviction scope).
    if (selectedToolIds && freshNames.size === selectedToolIds.size) break
    const namespace = namespaceForServer(server.id)
    try {
      const enabledTools = application.get('McpCatalogService').listTools(server.id, { audience: 'model' })
      const scopedTools = selectedToolIds ? enabledTools.filter((tool) => selectedToolIds.has(tool.id)) : enabledTools
      if (!selectedToolIds || scopedTools.length > 0) targetNamespaces.add(namespace)
      const freshEntries: ToolEntry[] = []
      const freshServerNames = new Set<string>()
      for (const mcpTool of scopedTools) {
        // A wire id encodes serverId + protocol tool name, so a repeat can only be the
        // same identity listed twice by one server. First wins.
        if (freshNames.has(mcpTool.id) || freshServerNames.has(mcpTool.id)) continue
        const entry = toEntry(mcpTool, server)
        if (!entry) continue
        freshEntries.push(entry)
        freshServerNames.add(mcpTool.id)
      }
      for (const entry of freshEntries) {
        reg.register(entry)
        freshNames.add(entry.name)
      }
      refreshedNamespaces.add(namespace)
    } catch (error) {
      logger.error('Failed to list MCP tools for server', {
        serverId: server.id,
        serverName: server.name,
        error
      })
    }
  }

  for (const entry of reg.getAll()) {
    if (!entry.namespace.startsWith('mcp:')) continue
    const serverDeactivated = !activeNamespaces.has(entry.namespace)
    // Gate the in-scope eviction on a successful refresh, so a failed `listTools` leaves
    // the prior snapshot intact. A truly deactivated server is still evicted regardless.
    const inSyncScope = targetNamespaces.has(entry.namespace) && refreshedNamespaces.has(entry.namespace)
    const missing = !freshNames.has(entry.name)
    const missingFromSelectedSync = selectedToolIds ? selectedToolIds.has(entry.name) : true
    if (serverDeactivated || (inSyncScope && missing && missingFromSelectedSync)) {
      reg.deregister(entry.name)
    }
  }
}
