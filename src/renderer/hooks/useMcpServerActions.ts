import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useMcpRuntimeStatus } from '@renderer/hooks/useMcpRuntimeStatus'
import { useMcpServerMutations } from '@renderer/hooks/useMcpServer'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { McpServer } from '@shared/data/types/mcpServer'

/** Asks for whatever consent a server needs before it runs; null means the user declined. */
type EnsureTrusted = (server: McpServer) => Promise<McpServer | null>

/** Enable, sign in to and remove one installed MCP server. */
export function useMcpServerActions(server: McpServer, ensureTrusted?: EnsureTrusted) {
  const { t } = useTranslation()
  const { updateMcpServer, removeMcpServer } = useMcpServerMutations(server.id)
  const status = useMcpRuntimeStatus(server.id, server.isActive)
  const [busy, setBusy] = useState(false)
  const authRequired = server.isActive && status.state === 'error' && Boolean(status.authRequired)

  const run = useCallback(
    async (task: () => Promise<unknown>) => {
      setBusy(true)
      try {
        await task()
      } catch (error) {
        toast.errorFromException(error, { category: 'mcp', mcpServer: server })
      } finally {
        setBusy(false)
      }
    },
    [server]
  )

  const setActive = useCallback(
    async (active: boolean) => {
      if (server.sourcePluginEnabled === false) return
      if (active && ensureTrusted && !(await ensureTrusted(server))) return
      await run(async () => {
        const saved = await updateMcpServer({ body: { isActive: active } })
        if (!active) await ipcApi.request('mcp.server.stop', { serverId: server.id })
        else if (saved.isActive) await ipcApi.request('mcp.server.refresh_tools', { serverId: server.id })
      })
    },
    [ensureTrusted, run, server, updateMcpServer]
  )

  const authorize = useCallback(
    () => run(() => ipcApi.request('mcp.server.authorize', { serverId: server.id })),
    [run, server.id]
  )

  const remove = useCallback(async () => {
    const confirmed = await popup.confirm({
      title: t('settings.mcp.deleteServer'),
      content: t('settings.mcp.deleteServerConfirm'),
      centered: true
    })
    if (!confirmed) return
    try {
      await removeMcpServer()
      toast.success(t('settings.mcp.deleteSuccess'))
    } catch (error) {
      toast.error(`${t('settings.mcp.deleteError')}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }, [removeMcpServer, t])

  return { status, authRequired, busy, setActive, authorize, remove }
}
