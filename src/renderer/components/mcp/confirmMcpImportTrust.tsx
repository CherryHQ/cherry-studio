import type { TFunction } from 'i18next'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { toCreateMcpServerDto } from '@renderer/utils/mcpServerDraft'
import type { CreateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'

import { McpImportTrustWarningContent } from './McpTrustWarningContent'

type ManualMcpServerInput = Partial<McpServer> & { url?: string }

export function toManualImportedMcpServerDto(
  serverToAdd: ManualMcpServerInput,
  fallbackName: string,
  installTimestamp: number
): CreateMcpServerDto {
  const dto = toCreateMcpServerDto({
    ...serverToAdd,
    name: serverToAdd.name || fallbackName,
    baseUrl: serverToAdd.baseUrl ?? serverToAdd.url ?? '',
    isActive: false,
    installSource: 'manual' as const,
    isTrusted: false,
    installedAt: installTimestamp
  })
  // Strip package bindings and trust timestamps so JSON imports cannot forge trust or package launches.
  delete dto.dxtPath
  delete dto.dxtVersion
  delete dto.trustedAt
  return dto
}

// A failed connect stays enabled on purpose (#21323): the server card only surfaces the runtime
// error for active servers, so disabling it again would hide why the import did not work.
async function activateTrustedServer(
  server: McpServer,
  trustedAt: number,
  invalidateCache: (key: '/mcp-servers') => Promise<unknown>,
  logger: ReturnType<typeof loggerService.withContext>
): Promise<void> {
  await dataApiService.patch(`/mcp-servers/${server.id}`, {
    body: { isActive: true, isTrusted: true, trustedAt }
  })
  await invalidateCache('/mcp-servers').catch((error) =>
    logger.warn('Failed to refresh MCP server list after import', error as Error)
  )
  await ipcApi.request('mcp.server.refresh_tools', { serverId: server.id })
}

export async function confirmAndActivateImportedMcpServers({
  servers,
  t,
  invalidateCache,
  context
}: {
  servers: McpServer[]
  t: TFunction
  invalidateCache: (key: '/mcp-servers') => Promise<unknown>
  context: string
}): Promise<void> {
  if (servers.length === 0) return

  const logger = loggerService.withContext(context)

  let confirmed = false
  try {
    confirmed = await popup.confirm({
      centered: true,
      title: t('settings.mcp.importTrustWarning.title'),
      content: (
        <McpImportTrustWarningContent message={t('settings.mcp.importTrustWarning.message')} servers={servers} />
      ),
      okText: t('settings.mcp.importTrustWarning.confirm'),
      cancelText: t('common.cancel'),
      okButtonProps: { danger: true }
    })
  } catch (error) {
    logger.warn('MCP import trust confirmation failed', error as Error)
    return
  }

  if (!confirmed) return

  const trustedAt = Date.now()
  for (const createdServer of servers) {
    activateTrustedServer(createdServer, trustedAt, invalidateCache, logger).catch((connError: unknown) => {
      logger.error(`Failed to start imported server ${createdServer.name}:`, connError as Error)
      toast.error(createdServer.name + t('settings.mcp.addServer.importFrom.connectionFailed'))
    })
  }
}
