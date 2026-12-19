import { useCallback } from 'react'
import useSWRImmutable from 'swr/immutable'

import { ipcApi } from '@renderer/ipc'
import type { McpServer } from '@shared/data/types/mcpServer'

const loadUnsupportedPresets = () => ipcApi.request('mcp.preset.list_unsupported')

/**
 * Returns a filter for builtin MCP servers this machine cannot run, as decided by main.
 * Nothing is hidden until main answers, so lists on supported machines never flicker.
 */
export function useIsMcpServerSupported() {
  const { data: unsupported } = useSWRImmutable('mcp/unsupportedPresets', loadUnsupportedPresets)
  return useCallback(
    (server: Pick<McpServer, 'installSource' | 'name'>) =>
      server.installSource !== 'builtin' || !unsupported?.includes(server.name),
    [unsupported]
  )
}
