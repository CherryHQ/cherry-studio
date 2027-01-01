import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useInvalidateCache } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { BuiltinMcpServerName } from '@shared/utils/mcp'

import type { PluginMarketEntry } from './pluginCatalog'

const logger = loggerService.withContext('usePluginInstaller')

export interface PluginInstallChoice {
  /** Edition to install when the entry has several. */
  readonly name?: BuiltinMcpServerName
  readonly values: Readonly<Record<string, string>>
}

/** Installs an MCP entry through main, which owns its address, and starts the sign-in it needs. */
export function usePluginInstaller() {
  const { t } = useTranslation()
  const invalidateCache = useInvalidateCache()
  const pending = useRef(new Set<string>())
  const [installing, setInstalling] = useState<ReadonlySet<string>>(() => new Set())

  const install = useCallback(
    async (entry: PluginMarketEntry, choice?: PluginInstallChoice): Promise<boolean> => {
      const { id, item, name } = entry
      if (item.install.kind === 'official' || pending.current.has(id)) return false
      const values = choice?.values ?? {}
      pending.current.add(id)
      setInstalling(new Set(pending.current))
      let server: McpServer
      try {
        server = await ipcApi.request('plugin.marketplace.install', { id, name: choice?.name, values })
      } catch (error) {
        logger.error('Failed to install a plugin market entry', error as Error, { id })
        toast.errorFromException(error, { title: t('settings.mcp.addError') })
        return false
      } finally {
        pending.current.delete(id)
        setInstalling(new Set(pending.current))
        await invalidateCache('/mcp-servers').catch((error) =>
          logger.warn('Failed to refresh MCP servers after an install', error as Error)
        )
      }
      toast.success({
        title: t('settings.plugins.installSuccess', { name }),
        action: { label: t('marketplace.plugin.use_in_chat'), onClick: () => openRoute('/app/chat') }
      })
      // A failed connection keeps the entry installed; its row then offers sign-in or shows the error.
      const signIn = item.install.auth === 'oauth' && !Object.values(values).some((value) => value.trim())
      void ipcApi
        .request(signIn ? 'mcp.server.authorize' : 'mcp.server.refresh_tools', { serverId: server.id })
        .catch((error) => toast.errorFromException(error, { category: 'mcp', mcpServer: server }))
      return true
    },
    [invalidateCache, t]
  )

  return { install, installing }
}
