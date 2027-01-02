import { useCallback, useMemo } from 'react'

import { useDataChange, useInvalidateCache, useMutation, useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { CreateMcpServerDto, ListMcpServersQuery } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isHostedMcpServer } from '@shared/utils/mcp'

/**
 * MCP servers list hook — data fetching with optional filters and create mutation.
 */
export const useMcpServers = (query?: ListMcpServersQuery, options: { enabled?: boolean } = {}) => {
  const { data, isLoading, error, mutate, refetch } = useQuery('/mcp-servers', { query, enabled: options.enabled })

  useDataChange(options.enabled === false ? [] : '/mcp-servers', () => void refetch())

  const mcpServers = useMemo(() => data?.items ?? [], [data])

  const { trigger: createMcpServer } = useMutation('POST', '/mcp-servers', {
    refresh: ['/mcp-servers']
  })

  const addMcpServer = useCallback((dto: CreateMcpServerDto) => createMcpServer({ body: dto }), [createMcpServer])

  const { trigger: importTrigger } = useMutation('POST', '/mcp-servers/import', {
    refresh: ['/mcp-servers']
  })

  const importMcpServers = useCallback(
    (servers: CreateMcpServerDto[]) => {
      const idempotencyKey = crypto.randomUUID()
      return importTrigger({ body: { servers, idempotencyKey } })
    },
    [importTrigger]
  )

  const { trigger: reorderTrigger } = useMutation('PATCH', '/mcp-servers', {
    refresh: ['/mcp-servers']
  })

  const reorderMcpServers = useCallback(
    (reorderedList: McpServer[]) => {
      void mutate(data ? { ...data, items: reorderedList } : undefined, false)
      reorderTrigger({ body: { orderedIds: reorderedList.map((s) => s.id) } }).catch((error) => {
        loggerService.withContext('useMcpServer').warn('Failed to reorder MCP servers, reverting', error as Error)
        void mutate()
      })
    },
    [data, mutate, reorderTrigger]
  )

  return {
    mcpServers,
    error,
    // Whether ANY list response has arrived. `mcpServers` falls back to `[]`, so a caller cannot
    // tell a loaded-empty list from a failed first read without this.
    hasData: data !== undefined,
    isLoading,
    addMcpServer,
    importMcpServers,
    reorderMcpServers,
    refetch: mutate
  }
}

/**
 * Prompt and resource sources for one conversation. Only a bound Agent session sees hosted servers.
 * Use `'all'` for auto mode, explicit IDs for manual / Agent bindings and `null` to skip the query.
 *
 * Pass a memoized `boundServerIds` array; it is a dependency of the filter.
 */
export const useScopedMcpServers = (
  boundServerIds: readonly string[] | 'all' | null,
  { enabled = true, agentSession = false }: { enabled?: boolean; agentSession?: boolean } = {}
) => {
  const { mcpServers, isLoading } = useMcpServers(undefined, {
    enabled: enabled && boundServerIds !== null
  })

  const servers = useMemo(() => {
    if (boundServerIds === null) return []
    const bound = boundServerIds === 'all' ? null : new Set(boundServerIds)
    return mcpServers.filter(
      (server) =>
        server.isActive &&
        (!bound || bound.has(server.id)) &&
        (!isHostedMcpServer(server) || (agentSession && bound !== null))
    )
  }, [boundServerIds, mcpServers, agentSession])

  return { servers, isLoading }
}

/**
 * All active MCP servers, or `undefined` while the list loads, so callers predicting request-time
 * MCP tool availability can stay conservative until it is known.
 */
export const useActiveMcpServers = (): McpServer[] | undefined => {
  const { mcpServers, isLoading, error, hasData } = useMcpServers()
  // A FAILED first read is not an empty list: without cached data the hook would otherwise hand
  // back `[]` and callers would treat "no tools" as known while Main can still resolve a linked
  // server. Stay unknown in that case, exactly as while the first request is in flight.
  const unknown = isLoading || (error !== undefined && !hasData)
  return useMemo(() => (unknown ? undefined : mcpServers.filter((server) => server.isActive)), [unknown, mcpServers])
}

/**
 * Single MCP server hook — read + update. Shares the list cache so changes
 * received while the detail is unmounted remain visible on return. Mutations
 * use refresh: ['/mcp-servers'] to auto-invalidate all /mcp-servers caches.
 */
export const useMcpServer = (id: string) => {
  const { data, isLoading, refetch } = useQuery('/mcp-servers', {
    enabled: !!id
  })

  useDataChange(id ? ['/mcp-servers', '/mcp-servers/:id'] : [], (effects) => {
    if (effects.some((effect) => !effect.entityIds || effect.entityIds.includes(id))) void refetch()
  })

  const { updateMcpServer } = useMcpServerMutations(id)

  const server = useMemo(() => data?.items.find((item) => item.id === id), [data, id])

  return { server, isLoading, updateMcpServer }
}

/**
 * Mutation-only hook for a single MCP server — no query, no N+1.
 * Use when server data is already available from a parent (e.g. from useMcpServers list).
 *
 * Removal goes through the `mcp.server.remove` IPC channel (main orchestrates
 * runtime cleanup + row deletion), not DataApi.
 */
export const useMcpServerMutations = (id: string) => {
  const path = `/mcp-servers/${id}` as const

  const { trigger: updateMcpServer } = useMutation('PATCH', path, {
    refresh: ['/mcp-servers', '/mcp-event-subscriptions']
  })

  const invalidateCache = useInvalidateCache()

  const removeMcpServer = useCallback(async () => {
    await ipcApi.request('mcp.server.remove', { serverId: id })
    // The delete is committed once the IPC call returns — a failed cache
    // refresh must not surface as a delete failure.
    await Promise.all([
      invalidateCache('/mcp-servers').catch((error) =>
        loggerService
          .withContext('useMcpServer')
          .warn('Failed to refresh MCP server cache after delete', error as Error)
      ),
      invalidateCache('/mcp-event-subscriptions').catch((error) =>
        loggerService
          .withContext('useMcpServer')
          .warn('Failed to refresh MCP event subscription cache after delete', error as Error)
      )
    ])
  }, [id, invalidateCache])

  return { updateMcpServer, removeMcpServer }
}
