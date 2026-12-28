/**
 * MCP catalog inputs for a Claude Code session build: SDK server specs, tool display metadata
 * (with the alias forms the CLI may use to name a tool), and the bounded tools-cache warm that
 * keeps a cold or dead server from stalling session start (issue #16242).
 */

import type { McpSdkServerConfigWithInstance, McpServerConfig } from '@anthropic-ai/claude-agent-sdk'

import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { type BuiltinMcpContext } from '@main/ai/agents/builtin/builtinMcpContext'
import {
  type AgentNotificationContext,
  buildAgentMcpServers,
  type LinkedChannelSnapshot,
  type McpServerSnapshotMap,
  type McpToolCallAuthorizer
} from '@main/ai/runtime/agentMcpServers'
import { createMountedServerNameClaimer } from '@main/ai/runtime/mountedServerNames'
import { resolveMcpConnector } from '@shared/ai/tools/mcpConnector'
import { toCamelCase } from '@shared/ai/tools/mcpToolName'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { UniqueModelId } from '@shared/data/types/model'
import type { McpTool } from '@shared/types/mcp'
import { isBrowserMcpServer, mcpToolTitle } from '@shared/utils/mcp'

import type { McpToolDisplayMetadata } from './types'

const logger = loggerService.withContext('ClaudeCodeMcpCatalog')

export function buildMcpServers(
  session: AgentSessionEntity,
  agent: AgentEntity,
  mountedServers: ReadonlySet<string>,
  mcpServerSnapshots?: McpServerSnapshotMap,
  linkedChannelSnapshot?: LinkedChannelSnapshot,
  agentDataPath = getSessionWorkingDirectory(session),
  selectedKnowledgeBaseIds: readonly string[] = [],
  notificationContext?: AgentNotificationContext,
  effectiveModelId?: UniqueModelId | null,
  resolvedGuidance?: string,
  builtin?: BuiltinMcpContext,
  authorizeCall?: McpToolCallAuthorizer,
  resolvedGuidanceByServer?: Readonly<Record<string, string>>
): Record<string, McpServerConfig> | undefined {
  const servers = buildAgentMcpServers(
    session,
    agent,
    mountedServers,
    mcpServerSnapshots,
    linkedChannelSnapshot,
    agentDataPath,
    selectedKnowledgeBaseIds,
    notificationContext,
    effectiveModelId,
    undefined,
    resolvedGuidance,
    builtin,
    authorizeCall,
    resolvedGuidanceByServer
  )

  // Claude Code keys SDK tools by this record key, so register under the claimed readable
  // server name (unique per mount, built-ins reserved) instead of the mount reference / UUID.
  return Object.fromEntries(
    Object.values(servers).map(({ name, connect }) => [
      name,
      {
        type: 'sdk',
        name,
        // The SDK only calls `connect` on its own 2025-era transport; v2 serves that era.
        instance: { connect } as unknown as McpSdkServerConfigWithInstance['instance']
      } satisfies McpServerConfig
    ])
  )
}

function addMcpToolMetadataAlias(
  metadataByName: Record<string, McpToolDisplayMetadata>,
  ambiguousKeys: Set<string>,
  key: string | undefined,
  metadata: McpToolDisplayMetadata
): void {
  if (!key) return
  const existing = metadataByName[key]
  if (existing && (existing.serverId !== metadata.serverId || existing.name !== metadata.name)) ambiguousKeys.add(key)
  metadataByName[key] = metadata
}

function addMcpToolMetadataAliases(
  metadataByName: Record<string, McpToolDisplayMetadata>,
  ambiguousKeys: Set<string>,
  server: McpServer,
  tool: McpTool,
  claimedName: string | null
): void {
  const connector = resolveMcpConnector(server)
  const metadata: McpToolDisplayMetadata = {
    ...(connector && { connector }),
    type: 'mcp',
    serverId: server.id,
    serverName: server.name,
    name: tool.name,
    title: mcpToolTitle(tool),
    description: tool.description
  }

  addMcpToolMetadataAlias(metadataByName, ambiguousKeys, tool.id, metadata)
  addMcpToolMetadataAlias(metadataByName, ambiguousKeys, `mcp__${server.id}__${tool.name}`, metadata)
  addMcpToolMetadataAlias(metadataByName, ambiguousKeys, `mcp__${server.id}__${toCamelCase(tool.name)}`, metadata)
  if (claimedName !== null) {
    addMcpToolMetadataAlias(metadataByName, ambiguousKeys, `mcp__${claimedName}__${tool.name}`, metadata)
    // The SDK replaces characters outside [A-Za-z0-9_-] with `_`, so a claimed name like
    // "Docs Tools" surfaces as mcp__Docs_Tools__search; label that form too.
    const normalizeSdkSegment = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_')
    addMcpToolMetadataAlias(
      metadataByName,
      ambiguousKeys,
      `mcp__${normalizeSdkSegment(claimedName)}__${normalizeSdkSegment(tool.name)}`,
      metadata
    )
  }
  // Plain-name aliases only when this mount actually claimed the name; otherwise they would
  // collide with the namesake (or built-in) that did and get dropped as ambiguous. An inactive
  // server claims nothing, but its historical tools still need labels: add the plain forms only
  // where no active mount already owns the key, so it cannot steal or ambiguously drop theirs.
  if (claimedName === server.name || claimedName === null) {
    for (const key of [`mcp__${server.name}__${tool.name}`, `mcp__${toCamelCase(server.name)}__${tool.name}`]) {
      if (claimedName === null && metadataByName[key]) continue
      addMcpToolMetadataAlias(metadataByName, ambiguousKeys, key, metadata)
    }
  }
}

// Session build reads MCP tools from cache-only `listTools` (sync, so a dead server can't stall
// startup — issue #16242). The approval descriptors + tool-card metadata built below therefore
// see nothing for a server whose cache is still cold on a first session. Warm the agent's own
// servers via the single-flighted `warmToolsCache` so fast cache hits can contribute configured
// tools — bounded by a short cache-hit window so a dead/slow server still can't stall session
// start; on timeout we fall back to the empty cache. The in-flight refresh keeps running past the cap and
// then converges BOTH remaining consumers: the caller chains a reconciliation onto `warm` (step 7
// of the build) that rebuilds the session snapshot + metadata, and the cache write it lands fires
// `onToolsCacheUpdated`, which the SDK bridge relays as `tools/list_changed` so the SDK re-lists.
// The warm also carries a liveness duty beyond latency: it is the only path that re-probes a
// warmed-but-empty cache after its retry window (see `warmToolsCache`), letting a previously-dead
// server recover without reconnecting it on every session build.
const MCP_WARM_TIMEOUT_MS = 100

export interface McpWarmResult {
  // False when the bounded race hit the cap with the refresh still in flight.
  completedInTime: boolean
  // The underlying single-flighted refresh; keeps running past the cap.
  warm: Promise<unknown>
}

export async function warmAgentMcpToolCaches(agent: AgentEntity): Promise<McpWarmResult> {
  const mcpIds = agent.mcps
  if (!mcpIds?.length) return { completedInTime: true, warm: Promise.resolve() }

  const mcpService = application.get('McpCatalogService')
  const warm = Promise.allSettled(
    mcpIds.flatMap((mcpId) => {
      const server = mcpServerService.findByIdOrName(mcpId)
      return server ? [mcpService.warmToolsCache(server.id)] : []
    })
  )

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), MCP_WARM_TIMEOUT_MS)
    timer.unref?.()
  })

  const completedInTime = await Promise.race([warm.then(() => true), timeout])
  if (timer) clearTimeout(timer)
  return { completedInTime, warm }
}

export async function buildMcpToolMetadata(
  agent: AgentEntity
): Promise<Record<string, McpToolDisplayMetadata> | undefined> {
  const mcpIds = agent.mcps
  if (!mcpIds?.length) return undefined

  const metadataByName: Record<string, McpToolDisplayMetadata> = {}
  // Servers may share a display name; a name alias claimed by two of them would mislabel tool calls.
  const ambiguousKeys = new Set<string>()
  const mcpService = application.get('McpCatalogService')

  // Same mount-order claiming as registration, so the runtime-name alias matches the SDK key.
  // Inactive servers register nothing and claim no name, but historical tool cards still need
  // their labels (and a rename must reach them), so they contribute id/plain aliases afterwards.
  const claimMountedName = createMountedServerNameClaimer()
  const resolved = mcpIds.flatMap((mcpId) => {
    try {
      const server = mcpServerService.findByIdOrName(mcpId)
      return server ? [{ mcpId, server }] : []
    } catch (error) {
      logger.warn('Failed to build MCP tool display metadata', { mcpId, error })
      return []
    }
  })
  // The legacy browser bridge registers nothing either, so it labels afterwards too and
  // cannot make a `cherry-browser` namesake's plain aliases ambiguous by mount order.
  const claimsName = (server: McpServer) => server.isActive !== false && !isBrowserMcpServer(server)
  for (const { mcpId, server } of [
    ...resolved.filter(({ server }) => claimsName(server)),
    ...resolved.filter(({ server }) => !claimsName(server))
  ]) {
    try {
      // Registration skips the legacy browser bridge unclaimed; label it like an inactive
      // server so it cannot take `cherry-browser` from a server registering under that name.
      const claimedName =
        server.isActive === false || isBrowserMcpServer(server)
          ? null
          : claimMountedName(server.name || mcpId, server.id)

      const tools = mcpService.listTools(server.id, { audience: 'model' })
      for (const tool of tools) {
        addMcpToolMetadataAliases(metadataByName, ambiguousKeys, server, tool, claimedName)
      }
    } catch (error) {
      logger.warn('Failed to build MCP tool display metadata', { mcpId, error })
    }
  }

  for (const key of ambiguousKeys) delete metadataByName[key]

  return Object.keys(metadataByName).length > 0 ? metadataByName : undefined
}
