import { useCallback, useMemo, useRef, useState } from 'react'

import { useMutation } from '@data/hooks/useDataApi'
import { FEATURED_MCP_PRESETS, PRESET_MCP_SERVERS, type McpServerPreset } from '@shared/data/presets/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isBrowserMcpServer } from '@shared/utils/mcp'

import { useIsMcpServerSupported } from './useIsMcpServerSupported'
import { useMcpServers } from './useMcpServer'

const browsablePresets = PRESET_MCP_SERVERS.filter((server) => !isBrowserMcpServer(server)).sort(
  (a, b) => Number(Boolean(a.shouldConfig)) - Number(Boolean(b.shouldConfig))
)

export function useBuiltinMcpCatalog() {
  const { mcpServers: allServers, isLoading, error, refetch } = useMcpServers()
  const isSupported = useIsMcpServerSupported()
  const presets = useMemo(() => browsablePresets.filter(isSupported), [isSupported])
  const mcpServers = useMemo(() => allServers.filter(isSupported), [allServers, isSupported])
  const { trigger: installPreset } = useMutation('POST', '/mcp-servers/install-preset', { refresh: ['/mcp-servers'] })
  const pending = useRef(new Map<string, Promise<McpServer>>())
  const [adding, setAdding] = useState<ReadonlySet<string>>(() => new Set())
  const installedByName = useMemo(() => {
    const map = new Map<string, McpServer>()
    for (const server of mcpServers) {
      if (server.installSource === 'builtin' && !map.has(server.name)) {
        map.set(server.name, server)
      }
    }
    return map
  }, [mcpServers])
  const findInstalled = useCallback((preset: McpServerPreset) => installedByName.get(preset.name), [installedByName])
  const install = (preset: McpServerPreset, activate: boolean): Promise<McpServer> => {
    const running = pending.current.get(preset.name)
    if (running) return running
    const task = installPreset({ body: { name: preset.name, activate } }).finally(() => {
      pending.current.delete(preset.name)
      setAdding(new Set(pending.current.keys()))
    })
    pending.current.set(preset.name, task)
    setAdding(new Set(pending.current.keys()))
    return task
  }
  // Featured: ready to use without configuration and not installed yet.
  const featured = useMemo(
    () => FEATURED_MCP_PRESETS.filter((preset) => isSupported(preset) && !findInstalled(preset)),
    [findInstalled, isSupported]
  )
  return {
    presets,
    featured,
    mcpServers,
    findInstalled,
    add: (preset: McpServerPreset) => install(preset, false),
    installFeatured: (preset: McpServerPreset) => install(preset, true),
    adding,
    isLoading,
    error,
    retry: refetch
  }
}
