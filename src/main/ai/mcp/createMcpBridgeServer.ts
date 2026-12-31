import { type Progress, type ReadResourceResult, Server, type Tool, type Transport } from '@modelcontextprotocol/server'

import { application } from '@application'
import type { McpResource, McpTool } from '@cherrystudio/protocol/domain/mcp'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { isMcpCancellation } from '@main/ai/mcp/mcpAbort'
import { chatErrorContext } from '@main/ai/utils/chatErrorContext'
import { redactToShape } from '@main/ai/utils/redactToShape'
import { stripIncompatibleSchemaPatterns } from '@main/ai/utils/toolSchema'
import type { McpServer as McpServerEntity } from '@shared/data/types/mcpServer'
import { isHostedMcpServer } from '@shared/utils/mcp'

import type { McpInteractionContext, McpResourceObservation } from './connections/McpConnection'
import { MAX_RESOURCE_OBSERVATIONS } from './connections/ResourceObservations'
import type { HostedMount } from './hostedMount'
import type { McpToolListAudience } from './mcpAppTool'
import { relayResourceSubscriptions } from './resourceAccess'
import { mcpLegacyResult } from './toolResult'

const logger = loggerService.withContext('McpBridge')

declare const WIRE_STRIPPED_BRAND: unique symbol

/** Compile-time proof that Cherry-internal catalog fields (`id`, `serverId`, `serverName`, `type`) were removed. */
export type StrippedCatalogEntry<T extends object> = Omit<T, (typeof CATALOG_FIELDS)[number]> & {
  readonly [WIRE_STRIPPED_BRAND]?: true
}

export interface McpBridgeOptions {
  modernTransport?: Transport
  mount?: HostedMount
  interactionContext?: McpInteractionContext
  /** Explicit audience filter (`'model'` for agent runtimes, `'all'` for external MCP proxies). */
  audience: McpToolListAudience
  /**
   * Declare `tools.listChanged` and relay cache updates as `tools/list_changed`.
   *
   * Only true for a transport that can actually carry a server→client notification. The
   * stateless HTTP proxy cannot: every request builds and closes its own bridge, so there
   * is no stream to deliver on and the capability would be a promise the client trusts and
   * never receives.
   */
  listChanged?: boolean
}

const CATALOG_FIELDS = ['id', 'serverId', 'serverName', 'type'] as const

/** Drops Cherry's catalog bookkeeping before a tool/prompt/resource goes on the wire. */
export function stripCatalogFields<T extends object>(entry: T): StrippedCatalogEntry<T> {
  const result: Record<string, unknown> = { ...(entry as Record<string, unknown>) }
  for (const field of CATALOG_FIELDS) delete result[field]
  return result as StrippedCatalogEntry<T>
}

function toSdkTool(tool: McpTool): Tool {
  // V2 permits any JSON output and newer schema dialects. Main validates the original
  // schema; advertising it to a v1 client would trigger its incompatible validator.
  const sdkTool: Tool = stripCatalogFields(tool)
  delete sdkTool.outputSchema
  if (sdkTool.inputSchema && typeof sdkTool.inputSchema === 'object') {
    sdkTool.inputSchema = stripIncompatibleSchemaPatterns(sdkTool.inputSchema)
  }
  return sdkTool
}

// McpResource carries both list metadata and read payload fields; a read content
// block must collapse to the SDK's text-or-blob union, keyed on whichever is present.
function toSdkResourceContents(content: McpResource): ReadResourceResult['contents'][number] {
  const base: { uri: string; mimeType?: string } = { uri: content.uri }
  if (content.mimeType) base.mimeType = content.mimeType
  if (typeof content.text === 'string') return { ...base, text: content.text }
  if (typeof content.blob === 'string') return { ...base, blob: content.blob }
  // Neither text nor blob isn't representable in the protocol; surface as empty text.
  return { ...base, text: '' }
}

/**
 * Creates one protocol instance of an in-process bridge that proxies tool/resource/prompt
 * list and call requests to an existing MCP server managed by `McpRuntimeService`. It uses
 * the low-level `Server` because the proxied catalogs are only known at request time.
 *
 * Two consumers: agent runtimes (one instance per runtime transport), and the API gateway's
 * `/v1/mcps/:id/mcp` legacy route, which fronts it with a Streamable HTTP transport.
 *
 * Tool-list consistency model: the SDK snapshots this bridge's tools ONCE per session
 * (standard MCP — `tools/list` at connect, then only on `tools/list_changed`), so the
 * bridge must never gamble on the cache being warm at that single read. Instead:
 * - ListTools reads the shared cache only and never blocks on a server connect, so a
 *   dead/slow server can't stall session start (issue #16242). A cold cache returns `[]`
 *   and `listTools` itself kicks a non-blocking refresh.
 * - Every content change to that cache fires `McpCatalogService.onToolsCacheUpdated`;
 *   the bridge relays it as a `tools/list_changed` notification, and the SDK re-lists
 *   (verified against SDK 0.3.185: the CLI re-lists on the notification, debounced
 *   300ms, keeping the previous tool set if the re-list fails). One notification
 *   round-trip heals a session that started on a cold cache — including servers whose
 *   connect outlives the session-build warm — with zero blocking anywhere.
 */
export function createMcpBridgeServer(
  mcpId: string,
  serverSnapshot: McpServerEntity | undefined,
  { listChanged = true, interactionContext, audience, mount, modernTransport }: McpBridgeOptions
): Server {
  const callAudience = audience === 'all' ? undefined : audience
  const serverConfig = serverSnapshot ?? mcpServerService.findByIdOrName(mcpId)
  if (!serverConfig) {
    throw new Error(`MCP server not found: ${mcpId}`)
  }

  if (
    isHostedMcpServer(serverConfig) &&
    (!mount || mount.serverId !== serverConfig.id || audience !== 'model' || !mount.live())
  )
    throw new Error('Hosted MCP requires an Agent mount')

  const runtime = application.get('McpRuntimeService')
  const capabilities = mount ? runtime.getConnectedServerCapabilities(serverConfig.id) : undefined
  // The host's live tool catalog can start empty while discovery is pending. Pi needs it to refresh after startup.
  const hasTools = !capabilities || !!capabilities.tools
  const resources = !mount || !!capabilities?.resources
  const prompts = !mount || !!capabilities?.prompts
  const subscribe = listChanged && (!mount || !!capabilities?.resources?.subscribe)
  const resourceChanges = listChanged && (!mount || !!capabilities?.resources?.listChanged)
  const promptChanges = listChanged && (!mount || !!capabilities?.prompts?.listChanged)
  const server = new Server(
    { name: serverConfig.name, version: '0.1.0' },
    // Only advertise notifications when the bridge can relay them.
    {
      capabilities: {
        ...(hasTools && { tools: listChanged ? { listChanged: true } : {} }),
        ...(resources && {
          resources: { ...(resourceChanges && { listChanged: true }), ...(subscribe && { subscribe: true }) }
        }),
        ...(prompts && { prompts: promptChanges ? { listChanged: true } : {} })
      },
      instructions: runtime.getConnectedServerInstructions(serverConfig.id)?.text
    }
  )

  // A modern connection starts with discovery. Only the legacy handshake sends initialized.
  let toolsCacheSubscription: { dispose: () => void } | undefined
  let catalogSubscription: { dispose: () => void } | undefined
  let resourceSubscription: { dispose: () => void } | undefined
  type Observation = {
    abort: AbortController
    ready: Promise<void>
    lease?: McpResourceObservation
    listeners: Set<string | number | undefined>
  }
  const observations = new Map<string, Observation>()
  const invalidate = () => {
    dispose()
    if (hasTools) void server.sendToolListChanged().catch(() => undefined)
    if (resourceChanges) void server.sendResourceListChanged().catch(() => undefined)
    if (promptChanges) void server.sendPromptListChanged().catch(() => undefined)
  }
  const attach = () => {
    // Nothing to relay through on a transport that declared no `listChanged`; subscribing
    // anyway would only build notifications the client never asked for and cannot receive.
    if (!listChanged) return
    if (mount && !mount.live()) return
    mount?.scope.signal.addEventListener('abort', invalidate, { once: true })
    if (subscribe) {
      resourceSubscription ??= runtime.onResourceUpdated(({ serverId, uri }) => {
        if (serverId === serverConfig.id && observations.has(uri) && (!mount || mount.live())) {
          void server.sendResourceUpdated({ uri }).catch(() => undefined)
        }
      })
    }
    if (resourceChanges || promptChanges) {
      catalogSubscription ??= runtime.onCatalogChanged(({ serverId, kind }) => {
        if (serverId !== serverConfig.id || (mount && !mount.live())) return
        const notification =
          kind === 'prompts' && promptChanges
            ? server.sendPromptListChanged()
            : kind === 'resources' && resourceChanges
              ? server.sendResourceListChanged()
              : undefined
        if (!notification) return
        void notification.catch((error) => logger.debug('MCP bridge catalog notification failed', { mcpId, error }))
      })
    }
    if (!hasTools) return
    toolsCacheSubscription ??= application.get('McpCatalogService').onToolsCacheUpdated(({ serverId }) => {
      if (serverId !== serverConfig.id) return
      server.sendToolListChanged().catch((error) => {
        // "Not connected" is the expected race between an emitter dispatch and transport
        // teardown — the session is going away, nothing to heal. Anything else means a live
        // session missed an invalidation (it re-syncs only if the cache changes again), so
        // keep it visible at warn.
        if (error instanceof Error && error.message.includes('Not connected')) {
          logger.debug('MCP bridge: tools/list_changed raced transport teardown', { mcpId })
        } else {
          logger.warn('MCP bridge: failed to send tools/list_changed', { mcpId, error })
        }
      })
    })
  }
  const dispose = () => {
    mount?.scope.signal.removeEventListener('abort', invalidate)
    toolsCacheSubscription?.dispose()
    toolsCacheSubscription = undefined
    catalogSubscription?.dispose()
    catalogSubscription = undefined
    resourceSubscription?.dispose()
    resourceSubscription = undefined
    for (const entry of observations.values()) {
      entry.abort.abort()
      void entry.lease?.close()
    }
    observations.clear()
  }

  // Modern connections begin with discovery and never send notifications/initialized.
  if (modernTransport) attach()
  else server.oninitialized = attach
  server.onclose = dispose

  if (subscribe) {
    const observe = async (uri: string, listener?: string | number, requestSignal?: AbortSignal) => {
      const existing = observations.get(uri)
      if (existing) {
        existing.listeners.add(listener)
        return existing.ready
      }
      if (observations.size >= MAX_RESOURCE_OBSERVATIONS) throw new Error('MCP bridge subscription limit reached')
      const entry: Observation = {
        listeners: new Set([listener]),
        abort: new AbortController(),
        ready: Promise.resolve()
      }
      observations.set(uri, entry)
      entry.ready = (async () => {
        const signal = AbortSignal.any([
          entry.abort.signal,
          AbortSignal.timeout(10_000),
          ...(requestSignal ? [requestSignal] : [])
        ])
        const { promise: ack, resolve: acknowledge, reject } = Promise.withResolvers<void>()
        const cancel = () => reject(new Error('MCP bridge subscription cancelled'))
        signal.addEventListener('abort', cancel, { once: true })
        const opening = runtime
          .observeResource(
            serverConfig.id,
            uri,
            (state) => {
              if (state === 'subscribed') acknowledge()
              if (state === 'unsupported' || state === 'closed')
                reject(new Error('MCP resource subscription unavailable'))
              if (state === 'closed') {
                entry.abort.abort()
                if (observations.get(uri) === entry) observations.delete(uri)
                void entry.lease?.close()
              }
            },
            mount
          )
          .then(async (lease) => {
            entry.lease = lease
            if (signal.aborted) await lease.close()
          })
        try {
          if (signal.aborted) cancel()
          await Promise.all([opening, ack])
        } catch (error) {
          entry.abort.abort()
          if (observations.get(uri) === entry) observations.delete(uri)
          await entry.lease?.close()
          throw error
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      })()
      return entry.ready
    }
    const release = async (uri: string, listener?: string | number) => {
      const entry = observations.get(uri)
      if (!entry || !entry.listeners.delete(listener) || entry.listeners.size) return
      observations.delete(uri)
      entry.abort.abort()
      await entry.lease?.close()
    }
    if (modernTransport && mount) {
      const restore = relayResourceSubscriptions(modernTransport, observe, release)
      server.onclose = () => {
        restore()
        dispose()
      }
    } else {
      server.setRequestHandler('resources/subscribe', async ({ params }, ctx) => {
        await observe(params.uri, undefined, ctx.mcpReq.signal)
        return {}
      })
      server.setRequestHandler('resources/unsubscribe', async ({ params }) => {
        await release(params.uri)
        return {}
      })
    }
  }

  const logged = async <T>(operation: string, fields: Record<string, unknown>, run: () => Promise<T>): Promise<T> => {
    logger.debug(`MCP bridge: ${operation}`, { mcpId, ...fields })
    try {
      return await run()
    } catch (error) {
      logger.error(`MCP bridge: failed ${operation}`, { mcpId, ...fields, error })
      throw error
    }
  }

  if (hasTools) {
    server.setRequestHandler('tools/list', () =>
      logged('listing tools', {}, async () => {
        const allowed = mount?.live()
        if (mount && !allowed) return { tools: [] }
        const catalog = application.get('McpCatalogService')
        const options = { includeDisabled: false, audience }
        const tools = catalog.listTools(serverConfig.id, options)
        return { tools: (allowed ? tools.filter((tool) => allowed(tool.name)) : tools).map(toSdkTool) }
      })
    )

    server.setRequestHandler('tools/call', async (request, ctx) => {
      const { signal } = ctx.mcpReq
      // Relay upstream progress only when the client asked for it — the protocol keys
      // progress notifications to the token it supplied, so without one there is nothing
      // to address them to.
      const progressToken = request.params._meta?.progressToken
      const onProgress =
        progressToken === undefined
          ? undefined
          : (progress: Progress) => {
              ctx.mcpReq
                .notify({ method: 'notifications/progress', params: { ...progress, progressToken } })
                .catch((error) => logger.debug('MCP bridge: progress notification dropped', { mcpId, error }))
            }

      try {
        logger.debug('MCP bridge: calling tool', { mcpId, tool: request.params.name })
        if (mount && !mount.current(request.params.name)) throw new Error('Hosted MCP mount expired')
        const taskService = interactionContext?.sessionId ? application.getExisting?.('McpTaskService') : undefined
        const serverId = serverConfig.id
        const call = {
          ...(mount && { mount }),
          name: request.params.name,
          args: request.params.arguments,
          audience: callAudience,
          onProgress,
          signal,
          interactionContext
        }
        const result = taskService
          ? await taskService.callToolWithTaskSupport({ serverId, ...call })
          : await runtime.callTool({ serverId, ...call })
        if (mount && !mount.current(request.params.name)) throw new Error('Hosted MCP mount expired')
        return mcpLegacyResult(result)
      } catch (error) {
        if (isMcpCancellation(error, signal)) {
          // Expected cancellation from the SDK side — the runtime already logged it at debug.
          logger.debug('MCP bridge: tool call aborted', { mcpId, tool: request.params.name })
        } else {
          // Every agent runtime (Pi / Claude Code) reaches Cherry's tools through this
          // handler, so this is the one place their tool failures are observable in-process.
          logger.error('MCP bridge: failed to call tool', {
            mcpId,
            tool: request.params.name,
            argsShape: redactToShape(request.params.arguments),
            err: chatErrorContext(error)
          })
        }
        throw error
      }
    })
  }

  if (resources) {
    server.setRequestHandler('resources/list', (_, ctx) =>
      logged('listing resources', {}, async () => ({
        resources: (
          await application.get('McpCatalogService').listResources(serverConfig.id, ctx.mcpReq.signal, mount)
        ).map(stripCatalogFields)
      }))
    )

    server.setRequestHandler('resources/templates/list', (_, ctx) =>
      logged('listing resource templates', {}, async () => ({
        resourceTemplates: (
          await application.get('McpCatalogService').listResourceTemplates(serverConfig.id, ctx.mcpReq.signal, mount)
        ).map(stripCatalogFields)
      }))
    )

    server.setRequestHandler('resources/read', (request, ctx) => {
      const { uri } = request.params
      return logged('reading resource', { uri }, async () => {
        const { contents } = await application
          .get('McpRuntimeService')
          .getResource({ serverId: serverConfig.id, uri, signal: ctx.mcpReq.signal, interactionContext, mount })
        return { contents: contents.map(toSdkResourceContents) }
      })
    })
  }
  if (prompts) {
    server.setRequestHandler('prompts/list', (_, ctx) =>
      logged('listing prompts', {}, async () => ({
        prompts: (
          await application.get('McpCatalogService').listPrompts(serverConfig.id, ctx.mcpReq.signal, mount)
        ).map(stripCatalogFields)
      }))
    )

    server.setRequestHandler('prompts/get', (request, ctx) => {
      const { name, arguments: args } = request.params
      return logged('getting prompt', { prompt: name }, () =>
        application.get('McpRuntimeService').getPrompt({
          serverId: serverConfig.id,
          name,
          args,
          signal: ctx.mcpReq.signal,
          mount,
          interactionContext
        })
      )
    })
  }
  logger.info(`Created SDK MCP bridge for "${serverConfig.name}"`)
  return server
}
