import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { dataApiService } from '@data/DataApiService'
import { useInvalidateCache } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { UpdateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { PluginMarketplaceParam } from '@shared/types/pluginMarketplace'
import type { BuiltinMcpServerName } from '@shared/utils/mcp'

import type { PluginMarketEntry } from './pluginCatalog'

const logger = loggerService.withContext('usePluginInstaller')

export const paramId = (param: PluginMarketplaceParam) => `${param.in}:${param.key}`

/** Server fields for the values a user typed; a blank optional value leaves the server default. */
export function buildServerConfig(
  params: readonly PluginMarketplaceParam[],
  values: Readonly<Record<string, string>>
): Pick<UpdateMcpServerDto, 'env' | 'args'> {
  const env: Record<string, string> = {}
  const args: string[] = []
  for (const param of params) {
    const value = values[paramId(param)]?.trim()
    if (!value) continue
    if (param.in === 'env') env[param.key] = value
    if (param.in === 'args') args[Number(param.key)] = value
  }
  return {
    ...(params.some((param) => param.in === 'env') && { env }),
    ...(args.length > 0 && { args })
  }
}

export interface PluginInstallChoice {
  readonly name: BuiltinMcpServerName
  readonly values: Readonly<Record<string, string>>
}

/** Installs a server preset, applies its settings, turns it on and starts the sign-in it needs. */
export function usePluginInstaller() {
  const { t } = useTranslation()
  const invalidateCache = useInvalidateCache()
  const pending = useRef(new Set<string>())
  const [installing, setInstalling] = useState<ReadonlySet<string>>(() => new Set())

  const install = useCallback(
    async (entry: PluginMarketEntry, choice?: PluginInstallChoice): Promise<boolean> => {
      const { id, item, name, server: previous } = entry
      if (item.install.kind !== 'builtin' || pending.current.has(id)) return false
      const { params, auth } = item.install
      const values = choice?.values ?? {}
      pending.current.add(id)
      setInstalling(new Set(pending.current))
      let server
      try {
        const created = await dataApiService.post('/mcp-servers/install-preset', {
          body: { name: choice?.name ?? item.install.name, activate: false }
        })
        server = await dataApiService.patch(`/mcp-servers/${created.id}`, {
          body: { ...buildServerConfig(params, values), isActive: true }
        })
        if (previous?.isActive && previous.id !== server.id) {
          await dataApiService.patch(`/mcp-servers/${previous.id}`, { body: { isActive: false } })
          await ipcApi.request('mcp.server.stop', { serverId: previous.id })
        }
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
      const signIn = auth === 'oauth' && !Object.values(values).some((value) => value.trim())
      void ipcApi
        .request(signIn ? 'mcp.server.authorize' : 'mcp.server.refresh_tools', { serverId: server.id })
        .catch((error) => toast.errorFromException(error, { category: 'mcp', mcpServer: server }))
      return true
    },
    [invalidateCache, t]
  )

  return { install, installing }
}
