import { useEffect, useState } from 'react'

import { loggerService } from '@logger'
import type { ToolContext } from '@renderer/components/composer/tools/types'
import { useScopedMcpServers } from '@renderer/hooks/useMcpServer'
import { TopicType } from '@renderer/types/topic'
import { getEffectiveMcpMode } from '@shared/utils/mcp'

const logger = loggerService.withContext('useComposerMcpCatalog')
const EMPTY: readonly never[] = []

// A new agent subscription on first open would revalidate the entire conversation.
function boundServerIds({ scope, assistant, session }: ToolContext): readonly string[] | 'all' | null {
  if (scope === TopicType.Session) return session?.mcpServerIds ?? EMPTY
  const mode = assistant ? getEffectiveMcpMode(assistant) : 'disabled'
  if (mode === 'disabled') return null
  return mode === 'auto' ? 'all' : (assistant?.mcpServerIds ?? EMPTY)
}

/**
 * Re-read the main process cache on each opening. Servers can change their
 * catalogs without changing bindings. Undefined means pending, an empty list is ready.
 */
export function useComposerMcpCatalog<TItem>(
  context: ToolContext,
  isEnabled: boolean,
  list: (serverId: string) => Promise<TItem[]>
): readonly TItem[] | undefined {
  // Keep receiving server changes after first use. A quick reopen can reuse the
  // cached server list, but changes made while closed are not replayed.
  const [hasOpened, setHasOpened] = useState(isEnabled)
  const boundIds = boundServerIds(context)
  const hasBoundServers = boundIds === 'all' || (boundIds !== null && boundIds.length > 0)
  const { servers, isLoading } = useScopedMcpServers(hasBoundServers ? boundIds : null, {
    enabled: isEnabled || hasOpened
  })
  const [catalog, setCatalog] = useState<{ servers: typeof servers; items: TItem[] }>()

  useEffect(() => {
    if (isEnabled) setHasOpened(true)
  }, [isEnabled])

  useEffect(() => {
    if (!isEnabled || !servers.length) {
      setCatalog(undefined)
      return
    }

    let isCancelled = false
    void Promise.allSettled(servers.map((server) => list(server.id))).then((results) => {
      if (isCancelled) return
      const items = results.flatMap((result, index) => {
        if (result.status === 'fulfilled') return result.value
        logger.warn('Failed to load MCP catalog', { serverId: servers[index].id, error: result.reason })
        return []
      })
      setCatalog({ servers, items })
    })
    return () => {
      isCancelled = true
    }
  }, [isEnabled, list, servers])

  if (!hasBoundServers) return EMPTY
  // The root opens with the closed launchers before its deferred session starts fetching.
  if (!isEnabled) return hasOpened && !isLoading && !servers.length ? EMPTY : undefined
  if (!servers.length) return isLoading ? undefined : EMPTY
  return catalog?.servers === servers ? catalog.items : undefined
}
