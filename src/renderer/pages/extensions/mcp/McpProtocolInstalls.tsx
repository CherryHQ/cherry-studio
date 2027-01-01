import { useNavigate, useSearch } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { ProtocolMcpInstallRequest } from '@shared/data/types/mcpProtocolInstall'
import type { McpServer } from '@shared/data/types/mcpServer'

import McpProtocolInstallDialog from './McpProtocolInstallDialog'

const logger = loggerService.withContext('McpProtocolInstalls')

/** Confirms MCP servers that another app asked to install through a `cherrystudio://` link, one request at a time. */
export function McpProtocolInstalls({ onInstalled }: { onInstalled: () => Promise<unknown> }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const search: { protocolInstallRequestId?: string } = useSearch({ strict: false })
  const [protocolInstallQueue, setProtocolInstallQueue] = useState<ProtocolMcpInstallRequest[]>([])
  const protocolInstallQueueRef = useRef<ProtocolMcpInstallRequest[]>([])
  const pendingAutoEnableServerIdRef = useRef<string | null>(null)
  const protocolInstallRequest = protocolInstallQueue[0]
  const [displayedProtocolRequestId, setDisplayedProtocolRequestId] = useState<string | null>(null)
  const displayedProtocolRequest = protocolInstallQueue.find(
    (request) => request.requestId === displayedProtocolRequestId
  )
  const protocolDialog = useExitPresence(displayedProtocolRequest ?? null)

  const updateProtocolInstallQueue = useCallback(
    (update: (queue: ProtocolMcpInstallRequest[]) => ProtocolMcpInstallRequest[]) => {
      const nextQueue = update(protocolInstallQueueRef.current)
      protocolInstallQueueRef.current = nextQueue
      setProtocolInstallQueue(nextQueue)
      return nextQueue
    },
    []
  )

  useEffect(() => {
    void ipcApi.request('mcp.protocol_install.list_pending').then(
      (requests) => updateProtocolInstallQueue(() => requests),
      (error) => logger.error('Failed to list MCP protocol install requests', error as Error)
    )
  }, [search.protocolInstallRequestId, updateProtocolInstallQueue])

  const removeProtocolInstallRequest = useCallback(
    (requestId: string) => {
      return updateProtocolInstallQueue((queue) => queue.filter((request) => request.requestId !== requestId))
    },
    [updateProtocolInstallQueue]
  )

  const openProtocolServer = useCallback(
    (serverId: string) => {
      void navigate({
        to: '/app/marketplace/mcp/$serverId',
        params: { serverId },
        search: { autoEnable: 'true' }
      })
    },
    [navigate]
  )

  useEffect(() => {
    if (protocolDialog.isPresent) return
    setDisplayedProtocolRequestId(protocolInstallRequest?.requestId ?? null)
    if (protocolInstallRequest || !pendingAutoEnableServerIdRef.current) return
    const serverId = pendingAutoEnableServerIdRef.current
    pendingAutoEnableServerIdRef.current = null
    openProtocolServer(serverId)
  }, [openProtocolServer, protocolDialog.isPresent, protocolInstallRequest])

  const handleProtocolInstallClose = useCallback(async () => {
    if (!displayedProtocolRequest) return

    try {
      await ipcApi.request('mcp.protocol_install.cancel', { requestId: displayedProtocolRequest.requestId })
    } catch (error) {
      logger.error('Failed to cancel MCP protocol install request', error as Error)
      return
    }

    removeProtocolInstallRequest(displayedProtocolRequest.requestId)
  }, [displayedProtocolRequest, removeProtocolInstallRequest])

  const handleProtocolInstall = useCallback(async () => {
    if (!displayedProtocolRequest) return

    let createdServers: McpServer[]
    try {
      createdServers = await ipcApi.request('mcp.protocol_install.install', {
        requestId: displayedProtocolRequest.requestId
      })
    } catch (error) {
      logger.error('Failed to install MCP servers from protocol', error as Error)
      toast.error(t('settings.mcp.addError'))
      return
    }

    const lastCreatedServer = createdServers.at(-1)
    if (!lastCreatedServer) return

    void onInstalled().catch((error) =>
      logger.error('Failed to refresh MCP servers after protocol install', error as Error)
    )
    pendingAutoEnableServerIdRef.current = lastCreatedServer.id
    removeProtocolInstallRequest(displayedProtocolRequest.requestId)
    toast.success(t('settings.mcp.addSuccess'))
  }, [displayedProtocolRequest, onInstalled, removeProtocolInstallRequest, t])

  if (!protocolDialog.value) return null
  return (
    <McpProtocolInstallDialog
      key={protocolDialog.value.requestId}
      open={displayedProtocolRequest !== undefined}
      servers={protocolDialog.value.servers}
      onClose={handleProtocolInstallClose}
      onInstall={handleProtocolInstall}
    />
  )
}
