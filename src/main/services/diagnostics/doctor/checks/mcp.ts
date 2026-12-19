import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { isMcpServerSupportedHere } from '@data/services/mcpServerSupport'
import { loggerService } from '@logger'
import type { LaunchResolutionCache } from '@main/ai/mcp/mcpLaunch'
import { resolveStdioLaunch } from '@main/ai/mcp/mcpStdioLaunch'
import { mcpTransportKind } from '@main/ai/mcp/mcpTransportKind'
import { resolveBuiltinExternalMcpServer } from '@main/ai/mcp/servers/factory'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { DoctorEvidenceItem } from '@shared/types/doctor'

import { defineDoctorCheck } from '../types'

const logger = loggerService.withContext('SystemDoctor:Mcp')

/** Every enabled server in a global run; only the subject's servers in a contextual one. */
function enabledServers(subject: { readonly mcpServerIds: readonly string[] } | null): McpServer[] {
  // The runtime treats a server this machine cannot run as disabled, so it has nothing to diagnose.
  const enabled = mcpServerService.list({ isActive: true }).items.filter(isMcpServerSupportedHere)
  if (!subject) return enabled
  const scoped = new Set(subject.mcpServerIds)
  return enabled.filter((server) => scoped.has(server.id))
}

export const mcpServersConnected = defineDoctorCheck({
  id: 'mcp-servers-connected',
  async run(ctx) {
    const servers = enabledServers(ctx.subject)
    if (!application.get('McpRuntimeService').isReady) throw new Error('MCP runtime is not ready')
    const cache = application.get('CacheService')
    const failed = servers.filter((server) => {
      const status = cache.getShared(`mcp.status.${server.id}`)
      return status?.state === 'error'
    })
    const pending = servers.filter((server) => {
      const status = cache.getShared(`mcp.status.${server.id}`)
      return status?.state !== 'connected' && status?.state !== 'error'
    })
    if (failed.length === 0) {
      if (pending.length) throw new Error('Some enabled MCP servers do not have a settled connection status')
      return { status: 'pass' }
    }

    return {
      status: 'warn',
      attribution: 'user-fixable',
      detail: { variant: 'server_errors', params: { count: failed.length } },
      actions: failed.map((server) => ({ kind: 'fix' as const, fixId: 'restart' as const, target: server.id })),
      evidence: [
        { key: 'unsettledCount', value: pending.length, dataClass: 'public' },
        { key: 'serverCount', value: failed.length, dataClass: 'public' },
        { key: 'serverIds', value: failed.map(({ id }) => id).join(', '), dataClass: 'local_only' },
        { key: 'serverNames', value: failed.map(({ name }) => name).join(', '), dataClass: 'local_only' },
        {
          key: 'lastErrors',
          value: failed.map((server) => cache.getShared(`mcp.status.${server.id}`)?.lastError ?? '').join('\n'),
          dataClass: 'consent_required'
        }
      ]
    }
  },
  fixes: {
    async restart({ target }) {
      const server = mcpServerService.getById(target)
      if (!server.isActive) return { status: 'failed', message: 'MCP server is disabled' }
      const runtime = application.get('McpRuntimeService')
      if (!runtime.isReady) throw new Error('MCP runtime is not ready')
      await runtime.restartServer(target)
      let latest: McpServer
      try {
        latest = mcpServerService.getById(target)
      } catch {
        return { status: 'failed', message: 'MCP server was removed' }
      }
      if (!latest.isActive) return { status: 'failed', message: 'MCP server is disabled' }
      const status = application.get('CacheService').getShared(`mcp.status.${target}`)
      if (status?.state !== 'connected') {
        return { status: 'failed', message: status?.lastError ?? 'MCP server restart did not complete' }
      }
      return { status: 'fixed' }
    }
  }
})

export const mcpLaunchCommands = defineDoctorCheck({
  id: 'mcp-launch-commands',
  timeoutMs: 20_000,
  async run({ signal, subject }) {
    // Check what the runtime launches: built-in rows store placeholders that Main resolves at launch.
    const servers = enabledServers(subject)
      .map(resolveBuiltinExternalMcpServer)
      .filter((server) => mcpTransportKind(server) === 'stdio')
    const failed: McpServer[] = []
    const unresolved: { serverId: string; command: string }[] = []
    const errors: DoctorEvidenceItem[] = []
    const resolutionCache: LaunchResolutionCache = new Map()
    for (const server of servers) {
      signal.throwIfAborted()
      try {
        const { launch } = await resolveStdioLaunch({
          server,
          args: [...(server.args ?? [])],
          logger,
          signal,
          resolutionCache
        })
        if (launch.resolution === 'unresolved' && 'lookupError' in launch) {
          throw launch.lookupError
        }
        if (launch.resolution === 'unresolved') {
          failed.push(server)
          unresolved.push({ serverId: server.id, command: launch.command })
        }
      } catch (error) {
        signal.throwIfAborted()
        errors.push({
          key: 'queryError',
          value: JSON.stringify({
            serverId: server.id,
            message: error instanceof Error ? error.message : String(error)
          }),
          dataClass: 'consent_required'
        })
      }
    }
    if (failed.length === 0 && errors.length === 0) return { status: 'pass' }

    return {
      status: errors.length ? 'warn' : 'fail',
      attribution: errors.length ? 'transient' : 'user-fixable',
      detail: {
        variant: errors.length ? 'query_failed' : 'unresolved',
        params: { count: errors.length || failed.length }
      },
      actions: [{ kind: 'navigate', target: '/app/marketplace/mcp' }],
      devMessage: `${failed.length} enabled stdio MCP command(s) could not be resolved`,
      evidence: [
        ...errors,
        { key: 'unresolvedCommands', value: JSON.stringify(unresolved), dataClass: 'local_only' },
        { key: 'serverCount', value: failed.length, dataClass: 'public' },
        { key: 'serverIds', value: failed.map(({ id }) => id).join(', '), dataClass: 'local_only' },
        { key: 'serverNames', value: failed.map(({ name }) => name).join(', '), dataClass: 'local_only' }
      ]
    }
  },
  fixes: {}
})
